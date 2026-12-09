/**
 * Experimental connect-only wallet-factory connection, silent restore, and
 * clean credential persistence.
 */

import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import { StrKey } from "@stellar/stellar-sdk";
import type { rpc } from "@stellar/stellar-sdk";
import type { ContextRule } from "smart-account-kit-bindings";
import {
  SECP256R1_PUBLIC_KEY_SIZE,
  UNCOMPRESSED_PUBKEY_PREFIX,
  WEBAUTHN_TIMEOUT_MS,
} from "../constants.js";
import { decodeContractError } from "../contract-errors.js";
import {
  SmartAccountErrorCode,
  ValidationError,
  WalletAmbiguousError,
  WalletCodeNotAcceptedError,
  WalletNotFoundError,
  WalletOwnershipError,
  WalletProvenanceError,
} from "../errors.js";
import type { SmartAccountEventEmitter } from "../events.js";
import type {
  ConnectWalletOptions,
  ConnectWalletResult,
  StorageAdapter,
  StoredCredential,
  StoredFactoryApproval,
  StoredSession,
} from "../types.js";
import { sessionsMatch } from "./wallet-ops.js";
import { decodeCanonicalBase64Url, generateChallenge } from "../utils.js";
import { recoverP256PublicKeys } from "./p256-recovery.js";
import {
  MAX_FACTORY_CREDENTIAL_ID_BYTES,
  decodeBatchInstanceEntries,
  discoverFactoryCandidates,
  instanceLedgerKey,
  networkIdHex,
  validateStoredFactoryApproval,
  verifyDecodedFactory,
  type FactoryCandidateMatch,
  type NormalizedWalletFactory,
} from "./wallet-factory.js";
import {
  signerMatchesCredential,
  verifyAssertionClaims,
  verifyAssertionSignature,
  type VerifiedAssertionClaims,
} from "./wallet-provenance.js";

export interface FactoryConnectDeps {
  storage: StorageAdapter;
  rpc: Pick<rpc.Server, "getLedgerEntries">;
  networkPassphrase: string;
  sessionExpiryMs: number;
  acceptedWasmHashes: readonly string[];
  acceptedBirthWasmHashes: readonly string[];
  webauthnVerifierAddress: string;
  rpId?: string;
  allowedOrigins?: readonly string[];
  factories: readonly NormalizedWalletFactory[];
  webAuthn: {
    startAuthentication: (args: {
      optionsJSON: PublicKeyCredentialRequestOptionsJSON;
    }) => Promise<AuthenticationResponseJSON>;
  };
  readContextRuleWithLedger: (
    contractId: string,
    contextRuleId: number
  ) => Promise<{ rule: ContextRule; latestLedger?: number }>;
  verifyRpcNetwork: () => Promise<void>;
  events: SmartAccountEventEmitter;
  setConnectedState: (contractId: string, credentialId: string) => void;
  getConnectionSeq?: () => number;
  clearConnectedStateIfMatches: (
    contractId: string,
    credentialId: string,
    expectedSeq?: number
  ) => void;
}

function assertCanonicalFactoryCredentialId(credentialId: string): void {
  const decoded = decodeCanonicalBase64Url(credentialId, {
    minBytes: 1,
    maxBytes: MAX_FACTORY_CREDENTIAL_ID_BYTES,
  });
  if (!decoded) {
    throw new ValidationError(
      `credentialId must be canonical base64url decoding to 1..${MAX_FACTORY_CREDENTIAL_ID_BYTES} bytes`,
      SmartAccountErrorCode.INVALID_INPUT,
      { field: "credentialId" }
    );
  }
}

function assertValidContractId(contractId: string): void {
  if (!StrKey.isValidContract(contractId)) {
    throw new ValidationError(
      "contractId must be a valid Soroban contract address (C...)",
      SmartAccountErrorCode.INVALID_ADDRESS,
      { field: "contractId" }
    );
  }
}

function assertWebAuthnPolicyReady(deps: FactoryConnectDeps): {
  rpId: string;
  allowedOrigins: readonly string[];
} {
  if (!deps.rpId || !deps.allowedOrigins?.length) {
    throw new WalletOwnershipError(
      "rpId and allowedOrigins are required for fresh WebAuthn verification in wallet-factory mode"
    );
  }
  return { rpId: deps.rpId, allowedOrigins: deps.allowedOrigins };
}

function isValidUncompressedP256Key(key: Uint8Array | undefined): key is Uint8Array {
  return (
    key !== undefined &&
    key.length === SECP256R1_PUBLIC_KEY_SIZE &&
    key[0] === UNCOMPRESSED_PUBKEY_PREFIX
  );
}

/**
 * Batch-read both the pinned factory instance and the wallet instance in one
 * `getLedgerEntries` call using the shared strict instance decoder. Malformed
 * RPC responses throw a non-WalletProvenanceError so silent restore never wipes
 * a valid session on RPC protocol glitches.
 */
async function readAndCheckFactoryAndWallet(
  deps: FactoryConnectDeps,
  factory: NormalizedWalletFactory,
  contractId: string
): Promise<{ latestLedger: number; currentWasmHash: string }> {
  const factoryKey = instanceLedgerKey(factory.address);
  const walletKey = instanceLedgerKey(contractId);
  const expectedKeys = new Map<string, string>([
    [factoryKey.toXdr("base64"), factory.address],
    [walletKey.toXdr("base64"), contractId],
  ]);

  const batch = await deps.rpc.getLedgerEntries(factoryKey, walletKey);
  const { latestLedger, entries } = decodeBatchInstanceEntries(
    batch,
    expectedKeys
  );

  if (!entries.has(factory.address)) {
    await deps.verifyRpcNetwork();
  }
  verifyDecodedFactory(factory, entries.get(factory.address));

  const walletEntry = entries.get(contractId);
  if (!walletEntry) {
    await deps.verifyRpcNetwork();
    throw new WalletProvenanceError(
      contractId,
      "Smart account contract instance was not found on-chain",
      { reason: "contract_not_found" }
    );
  }

  const currentWasmHash = walletEntry.executableWasmHash;
  if (!currentWasmHash) {
    throw new WalletCodeNotAcceptedError(
      contractId,
      "not-a-wasm-contract",
      deps.acceptedWasmHashes
    );
  }
  if (!deps.acceptedWasmHashes.includes(currentWasmHash)) {
    throw new WalletCodeNotAcceptedError(
      contractId,
      currentWasmHash,
      deps.acceptedWasmHashes
    );
  }

  return { latestLedger, currentWasmHash };
}

/**
 * Verify live context-rule signer membership and non-expiration against the
 * newer of the instance batch ledger and the simulation's own latestLedger.
 */
async function verifyLiveRuleOwnership(
  deps: FactoryConnectDeps,
  input: {
    contractId: string;
    credentialId: string;
    publicKey: Uint8Array;
    contextRuleId: number;
    batchLedger: number;
  }
): Promise<void> {
  let liveRule: ContextRule;
  let simLedger: number | undefined;
  try {
    const result = await deps.readContextRuleWithLedger(
      input.contractId,
      input.contextRuleId
    );
    liveRule = result.rule;
    simLedger = result.latestLedger;
  } catch (error) {
    if (decodeContractError(error)?.contractCode === 3000) {
      throw new WalletOwnershipError(
        `Context rule ${input.contextRuleId} no longer exists on wallet ${input.contractId}`,
        {
          contractId: input.contractId,
          credentialId: input.credentialId,
          contextRuleId: input.contextRuleId,
          reason: "context_rule_not_found",
        }
      );
    }
    throw error;
  }

  const effectiveLedger =
    simLedger !== undefined
      ? Math.max(input.batchLedger, simLedger)
      : input.batchLedger;

  if (
    liveRule.valid_until !== undefined &&
    liveRule.valid_until !== null &&
    liveRule.valid_until < effectiveLedger
  ) {
    throw new WalletOwnershipError(
      "The passkey signer belongs to an expired context rule",
      {
        contractId: input.contractId,
        credentialId: input.credentialId,
        contextRuleId: input.contextRuleId,
        validUntil: liveRule.valid_until,
      }
    );
  }

  const liveMatches = liveRule.signers.filter((signer) =>
    signerMatchesCredential(
      signer,
      deps.webauthnVerifierAddress,
      input.publicKey,
      input.credentialId
    )
  );
  if (liveMatches.length !== 1) {
    throw new WalletOwnershipError(
      "The passkey is not one exact live signer on the expected context rule",
      {
        contractId: input.contractId,
        credentialId: input.credentialId,
        contextRuleId: input.contextRuleId,
      }
    );
  }
}

/**
 * Rebuild a `StoredCredential` cleanly on factory connection commit. Preserves
 * passkey-identity metadata only and strips prior wallet/deployer/secondary
 * fields whenever `contractId` changes.
 */
function buildVerifiedFactoryCredential(input: {
  existing: StoredCredential | null;
  credentialId: string;
  publicKey: Uint8Array;
  contractId: string;
  approval: StoredFactoryApproval;
  isPrimary: boolean;
  contextRuleId?: number;
  associationVerified?: boolean;
}): StoredCredential {
  const { existing, contractId } = input;
  if (
    existing &&
    existing.factoryApproval === undefined &&
    existing.deploymentStatus === "deployed" &&
    existing.creationTransactionHash !== undefined &&
    existing.creationLedger !== undefined &&
    existing.birthConstructorArgsHash !== undefined
  ) {
    throw new ValidationError(
      `Cannot overwrite verified deployer-mode credential ${input.credentialId} in wallet-factory mode; use separate storage namespaces for deployer and factory kits`,
      SmartAccountErrorCode.INVALID_CONFIG,
      { credentialId: input.credentialId, mode: "factory" }
    );
  }
  const sameWallet = existing !== null && existing.contractId === contractId;

  return {
    credentialId: input.credentialId,
    publicKey: new Uint8Array(input.publicKey),
    contractId,
    createdAt: existing?.createdAt ?? Date.now(),
    ...(existing?.nickname !== undefined ? { nickname: existing.nickname } : {}),
    ...(existing?.transports !== undefined ? { transports: [...existing.transports] } : {}),
    ...(existing?.deviceType !== undefined ? { deviceType: existing.deviceType } : {}),
    ...(existing?.backedUp !== undefined ? { backedUp: existing.backedUp } : {}),
    isPrimary: input.isPrimary,
    ...(input.contextRuleId !== undefined ? { contextRuleId: input.contextRuleId } : {}),
    ...(input.associationVerified !== undefined
      ? { associationVerified: input.associationVerified }
      : {}),
    deploymentStatus: "deployed",
    deploymentError: undefined,
    birthWasmHash: input.approval.accountWasmHash,
    // Intentionally omit deployer-only fields in factory mode.
    creationTransactionHash: undefined,
    creationLedger: undefined,
    birthConstructorArgsHash: undefined,
    ...(sameWallet && existing.lastUsedAt !== undefined
      ? { lastUsedAt: existing.lastUsedAt }
      : {}),
    factoryApproval: { ...input.approval },
  };
}

async function commitFactoryConnection(
  deps: FactoryConnectDeps,
  credential: StoredCredential,
  rawResponse?: AuthenticationResponseJSON
): Promise<ConnectWalletResult>;
async function commitFactoryConnection(
  deps: FactoryConnectDeps,
  credential: StoredCredential,
  rawResponse: AuthenticationResponseJSON | undefined,
  expectedSeq: number | undefined
): Promise<ConnectWalletResult | null>;
async function commitFactoryConnection(
  deps: FactoryConnectDeps,
  credential: StoredCredential,
  rawResponse?: AuthenticationResponseJSON,
  expectedSeq?: number
): Promise<ConnectWalletResult | null> {
  const isStale = (): boolean =>
    expectedSeq !== undefined &&
    deps.getConnectionSeq !== undefined &&
    deps.getConnectionSeq() !== expectedSeq;

  if (isStale()) return null;
  await deps.storage.save(credential);

  if (isStale()) return null;
  const now = Date.now();
  await deps.storage.saveSession({
    contractId: credential.contractId,
    credentialId: credential.credentialId,
    connectedAt: now,
    expiresAt: now + deps.sessionExpiryMs,
    provenanceMode: "factory",
    networkId: networkIdHex(deps.networkPassphrase),
  });

  if (isStale()) return null;
  deps.setConnectedState(credential.contractId, credential.credentialId);
  deps.events.emit("walletConnected", {
    contractId: credential.contractId,
    credentialId: credential.credentialId,
  });

  return {
    credentialId: credential.credentialId,
    contractId: credential.contractId,
    credential,
    ...(rawResponse !== undefined ? { rawResponse } : {}),
  };
}

async function restoreApprovedFactoryCredential(
  deps: FactoryConnectDeps,
  credential: StoredCredential,
  contractId: string,
  rawResponse?: AuthenticationResponseJSON
): Promise<ConnectWalletResult>;
async function restoreApprovedFactoryCredential(
  deps: FactoryConnectDeps,
  credential: StoredCredential,
  contractId: string,
  rawResponse: AuthenticationResponseJSON | undefined,
  expectedSeq: number | undefined
): Promise<ConnectWalletResult | null>;
async function restoreApprovedFactoryCredential(
  deps: FactoryConnectDeps,
  credential: StoredCredential,
  contractId: string,
  rawResponse?: AuthenticationResponseJSON,
  expectedSeq?: number
): Promise<ConnectWalletResult | null> {
  const checked = validateStoredFactoryApproval({
    credential,
    contractId,
    networkPassphrase: deps.networkPassphrase,
    webauthnVerifierAddress: deps.webauthnVerifierAddress,
    rpId: deps.rpId,
    factories: deps.factories,
    acceptedBirthWasmHashes: deps.acceptedBirthWasmHashes,
  });
  if (!checked.valid) {
    throw new WalletProvenanceError(
      contractId,
      `Stored factory approval is invalid: ${checked.reason}`,
      { reason: "birth_mismatch" }
    );
  }

  const isSecondary = credential.isPrimary === false;
  if (
    isSecondary &&
    (credential.associationVerified !== true ||
      credential.contextRuleId === undefined)
  ) {
    throw new WalletOwnershipError(
      "The local secondary passkey association is incomplete or unverified",
      { contractId, credentialId: credential.credentialId }
    );
  }
  const contextRuleId = isSecondary ? credential.contextRuleId! : 0;

  // Batch-read both the pinned factory and the wallet instance in one RPC call.
  const { latestLedger } = await readAndCheckFactoryAndWallet(
    deps,
    checked.factory,
    contractId
  );
  await verifyLiveRuleOwnership(deps, {
    contractId,
    credentialId: credential.credentialId,
    publicKey: credential.publicKey,
    contextRuleId,
    batchLedger: latestLedger,
  });

  const rebuilt = buildVerifiedFactoryCredential({
    existing: credential,
    credentialId: credential.credentialId,
    publicKey: credential.publicKey,
    contractId,
    approval: checked.approval,
    isPrimary: !isSecondary,
    contextRuleId: isSecondary ? contextRuleId : undefined,
    associationVerified: isSecondary ? true : undefined,
  });
  return commitFactoryConnection(deps, rebuilt, rawResponse, expectedSeq);
}

async function promptAndVerifyClaims(
  deps: FactoryConnectDeps,
  expectedCredentialId?: string
): Promise<{
  rawResponse: AuthenticationResponseJSON;
  claims: VerifiedAssertionClaims;
  rpId: string;
}> {
  const { rpId, allowedOrigins } = assertWebAuthnPolicyReady(deps);
  const challenge = generateChallenge();
  const optionsJSON: PublicKeyCredentialRequestOptionsJSON = {
    challenge,
    rpId,
    userVerification: "required",
    timeout: WEBAUTHN_TIMEOUT_MS,
    ...(expectedCredentialId
      ? { allowCredentials: [{ id: expectedCredentialId, type: "public-key" }] }
      : {}),
  };

  const rawResponse = await deps.webAuthn.startAuthentication({ optionsJSON });

  // Factory mode requires canonical base64url credential IDs (1..191 bytes)
  // because the string keys storage and its raw bytes are hashed into the salt.
  // Validate eagerly before verifyAssertionClaims to reject oversized/malformed IDs fast.
  if (
    typeof rawResponse?.id !== "string" ||
    !decodeCanonicalBase64Url(rawResponse.id, {
      minBytes: 1,
      maxBytes: MAX_FACTORY_CREDENTIAL_ID_BYTES,
    })
  ) {
    throw new WalletOwnershipError(
      `Assertion credentialId must be canonical base64url of 1..${MAX_FACTORY_CREDENTIAL_ID_BYTES} bytes`,
      { credentialId: expectedCredentialId ?? rawResponse?.id, reason: "key_id" }
    );
  }

  const claimsResult = verifyAssertionClaims(rawResponse, {
    expectedChallenge: challenge,
    expectedCredentialId,
    rpId,
    allowedOrigins,
    requireUserVerification: true,
  });
  if (!claimsResult.ok) {
    throw new WalletOwnershipError(
      `Fresh WebAuthn ownership verification failed: ${claimsResult.detail}`,
      {
        credentialId: expectedCredentialId ?? rawResponse?.id,
        reason: claimsResult.reason,
      }
    );
  }

  return { rawResponse, claims: claimsResult.claims, rpId };
}

async function recoverAndSelfCheckKeys(
  claims: VerifiedAssertionClaims
): Promise<Uint8Array[]> {
  let candidates: Uint8Array[];
  try {
    candidates = recoverP256PublicKeys(claims.digest, claims.compactSignature);
  } catch (error) {
    throw new WalletOwnershipError(
      `P-256 public key recovery failed: ${error instanceof Error ? error.message : String(error)}`,
      { credentialId: claims.credentialId, reason: "signature" }
    );
  }
  if (candidates.length === 0) {
    throw new WalletOwnershipError(
      "Could not recover a valid P-256 public key from the WebAuthn assertion",
      { credentialId: claims.credentialId, reason: "signature" }
    );
  }
  for (const key of candidates) {
    const check = await verifyAssertionSignature(
      claims.signedBytes,
      claims.compactSignature,
      key
    );
    if (!check.ok) {
      throw new WalletOwnershipError(
        `Recovered P-256 public key failed WebCrypto verification: ${check.detail}`,
        { credentialId: claims.credentialId, reason: check.reason }
      );
    }
  }
  return candidates;
}

async function finalizeSingleFactoryMatch(
  deps: FactoryConnectDeps,
  input: {
    match: FactoryCandidateMatch;
    batchLedger: number;
    credentialId: string;
    existing: StoredCredential | null;
    rpId: string;
    rawResponse: AuthenticationResponseJSON;
  }
): Promise<ConnectWalletResult> {
  const { match } = input;
  const contractId = match.contractId;

  if (!match.summary.codeAccepted) {
    throw new WalletCodeNotAcceptedError(
      contractId,
      match.summary.currentWasmHash ?? "not-a-wasm-contract",
      deps.acceptedWasmHashes
    );
  }

  await verifyLiveRuleOwnership(deps, {
    contractId,
    credentialId: input.credentialId,
    publicKey: match.publicKey,
    contextRuleId: 0,
    batchLedger: input.batchLedger,
  });

  const approval: StoredFactoryApproval = {
    factoryId: match.factory.factory.address,
    factoryWasmHash: match.factory.factory.factoryWasmHash,
    accountWasmHash: match.factory.factory.accountWasmHash,
    primaryCredentialId: input.credentialId,
    primaryPublicKeyHex: match.publicKeyHex,
    rpId: input.rpId,
  };

  const credential = buildVerifiedFactoryCredential({
    existing: input.existing,
    credentialId: input.credentialId,
    publicKey: match.publicKey,
    contractId,
    approval,
    isPrimary: true,
  });

  return commitFactoryConnection(deps, credential, input.rawResponse);
}

async function discoverAndConnectFromClaims(
  deps: FactoryConnectDeps,
  input: {
    claims: VerifiedAssertionClaims;
    rawResponse: AuthenticationResponseJSON;
    rpId: string;
    existing: StoredCredential | null;
    targetContractId?: string;
  }
): Promise<ConnectWalletResult> {
  // Fast path: if storage holds a valid 65-byte uncompressed P-256 key that
  // verifies this assertion, use it directly without key recovery. If the
  // cached key is invalid or fails verification (stale import / credentials.save),
  // fall back to P-256 recovery so a corrupted cache can never hard-lock the passkey.
  let publicKeys: Uint8Array[];
  let cachedKeyFailed: { detail: string; reason: string } | undefined;

  if (isValidUncompressedP256Key(input.existing?.publicKey)) {
    const sigCheck = await verifyAssertionSignature(
      input.claims.signedBytes,
      input.claims.compactSignature,
      input.existing.publicKey
    );
    if (sigCheck.ok) {
      publicKeys = [input.existing.publicKey];
    } else {
      cachedKeyFailed = { detail: sigCheck.detail, reason: sigCheck.reason };
      publicKeys = await recoverAndSelfCheckKeys(input.claims);
    }
  } else {
    publicKeys = await recoverAndSelfCheckKeys(input.claims);
  }

  const discovery = await discoverFactoryCandidates({
    rpc: deps.rpc,
    networkPassphrase: deps.networkPassphrase,
    webauthnVerifierAddress: deps.webauthnVerifierAddress,
    factories: deps.factories,
    acceptedWasmHashes: deps.acceptedWasmHashes,
    verifyRpcNetwork: deps.verifyRpcNetwork,
    credentialId: input.claims.credentialId,
    publicKeys,
    targetContractId: input.targetContractId,
  });

  if (discovery.matches.length === 0) {
    // If a syntactically valid local registration key existed and failed
    // verification AND recovery found no wallet for the signing key, preserve
    // WalletOwnershipError instead of masking it as WalletNotFoundError.
    if (cachedKeyFailed) {
      throw new WalletOwnershipError(
        `Fresh WebAuthn ownership verification failed: ${cachedKeyFailed.detail}`,
        {
          credentialId: input.claims.credentialId,
          reason: cachedKeyFailed.reason,
        }
      );
    }
    throw new WalletNotFoundError(
      input.targetContractId
        ? `Smart account ${input.targetContractId} was not found on-chain`
        : `No deployed wallet found for credential ${input.claims.credentialId} across configured factories`,
      {
        credentialId: input.claims.credentialId,
        checked: discovery.checked,
      }
    );
  }

  if (discovery.matches.length > 1) {
    throw new WalletAmbiguousError(
      discovery.matches.map((m) => m.contractId),
      {
        credentialId: input.claims.credentialId,
        candidates: discovery.matches.map((m) => m.summary),
      }
    );
  }

  return finalizeSingleFactoryMatch(deps, {
    match: discovery.matches[0]!,
    batchLedger: discovery.latestLedger,
    credentialId: input.claims.credentialId,
    existing: input.existing,
    rpId: input.rpId,
    rawResponse: input.rawResponse,
  });
}

async function trySilentRestoreSession(
  deps: FactoryConnectDeps,
  expectedContractId?: string
): Promise<ConnectWalletResult | null> {
  const startSeq = deps.getConnectionSeq?.();
  const session = await deps.storage.getSession();
  if (!session) return null;

  // Strict mode & network isolation: ignore foreign sessions without wiping them.
  const sessionMode = session.provenanceMode ?? "deployer";
  const expectedNetworkId = networkIdHex(deps.networkPassphrase);
  if (sessionMode !== "factory" || session.networkId !== expectedNetworkId) {
    return null;
  }
  if (expectedContractId && session.contractId !== expectedContractId) {
    return null;
  }

  const invalidateStaleSession = async (
    target: StoredSession,
    emitExpired: boolean
  ): Promise<void> => {
    if (startSeq !== undefined && deps.getConnectionSeq?.() !== startSeq) {
      return;
    }
    const currentSession = await deps.storage.getSession();
    if (startSeq !== undefined && deps.getConnectionSeq?.() !== startSeq) {
      return;
    }
    if (!sessionsMatch(currentSession, target)) {
      return;
    }
    if (emitExpired) {
      deps.events.emit("sessionExpired", {
        contractId: target.contractId,
        credentialId: target.credentialId,
      });
    }
    await deps.storage.clearSession();
    deps.clearConnectedStateIfMatches(
      target.contractId,
      target.credentialId,
      startSeq
    );
  };

  if (session.expiresAt && Date.now() > session.expiresAt) {
    await invalidateStaleSession(session, true);
    return null;
  }

  try {
    const credential = await deps.storage.get(session.credentialId);
    if (!credential) {
      throw new WalletProvenanceError(
        session.contractId,
        "Stored credential for session was not found"
      );
    }
    return await restoreApprovedFactoryCredential(
      deps,
      credential,
      session.contractId,
      undefined,
      startSeq
    );
  } catch (error) {
    if (
      error instanceof WalletProvenanceError ||
      error instanceof WalletOwnershipError ||
      error instanceof WalletCodeNotAcceptedError
    ) {
      await invalidateStaleSession(session, false);
      return null;
    }
    throw error;
  }
}

/**
 * Unified connect pipeline for experimental wallet-factory mode covering all 6
 * `connectWallet` option shapes: `{}`, `{ prompt }`, `{ fresh }`,
 * `{ credentialId }`, `{ contractId, credentialId }`, and `{ contractId }`.
 */
export async function connectFactoryWallet(
  deps: FactoryConnectDeps,
  options?: ConnectWalletOptions
): Promise<ConnectWalletResult | null> {
  const targetContractId = options?.contractId;
  const requestedCredentialId = options?.credentialId;
  const fresh = Boolean(options?.fresh);
  const prompt = Boolean(options?.prompt);

  if (targetContractId !== undefined) {
    assertValidContractId(targetContractId);
  }
  if (requestedCredentialId !== undefined) {
    assertCanonicalFactoryCredentialId(requestedCredentialId);
  }

  // Step 1: Zero-prompt restore attempts (skipped when `fresh: true`).
  if (!fresh) {
    if (requestedCredentialId) {
      const existing = await deps.storage.get(requestedCredentialId);
      const restoreTarget = targetContractId ?? existing?.contractId;
      if (existing && restoreTarget) {
        const precheck = validateStoredFactoryApproval({
          credential: existing,
          contractId: restoreTarget,
          networkPassphrase: deps.networkPassphrase,
          webauthnVerifierAddress: deps.webauthnVerifierAddress,
          rpId: deps.rpId,
          factories: deps.factories,
          acceptedBirthWasmHashes: deps.acceptedBirthWasmHashes,
        });
        if (precheck.valid) {
          return restoreApprovedFactoryCredential(deps, existing, restoreTarget);
        }
      }
    } else {
      const restored = await trySilentRestoreSession(deps, targetContractId);
      if (restored) return restored;
      if (!targetContractId && !prompt) {
        return null;
      }
    }
  }

  // Step 2: Prompt WebAuthn (targeted if credentialId given, discoverable otherwise).
  // When `fresh: true`, no storage reads precede startAuthentication().
  const { rawResponse, claims, rpId } = await promptAndVerifyClaims(
    deps,
    requestedCredentialId
  );
  const existing = await deps.storage.get(claims.credentialId);

  // Step 3: Check whether a valid scoped local approval should be honored directly.
  // - Same-device secondary: always honored when matching the target (or no target),
  //   since secondaries cannot be cold-discovered from factory salts.
  // - Local primary preference: honored on `{ prompt: true }` (without target/fresh)
  //   so returning users are insulated from 2nd-factory griefing; skipped on
  //   `{ fresh: true }` so "Switch Wallet" re-enumerates all configured factories.
  if (existing && existing.contractId && existing.factoryApproval) {
    const isVerifiedSecondary =
      existing.isPrimary === false &&
      existing.associationVerified === true &&
      existing.contextRuleId !== undefined;
    const targetMatches =
      targetContractId === undefined || existing.contractId === targetContractId;
    const shouldReuseLocal =
      targetMatches &&
      (isVerifiedSecondary || (!fresh && targetContractId === undefined));

    if (shouldReuseLocal) {
      const precheck = validateStoredFactoryApproval({
        credential: existing,
        contractId: existing.contractId,
        networkPassphrase: deps.networkPassphrase,
        webauthnVerifierAddress: deps.webauthnVerifierAddress,
        rpId: deps.rpId,
        factories: deps.factories,
        acceptedBirthWasmHashes: deps.acceptedBirthWasmHashes,
      });
      if (precheck.valid) {
        const sigCheck = await verifyAssertionSignature(
          claims.signedBytes,
          claims.compactSignature,
          existing.publicKey
        );
        if (sigCheck.ok) {
          if (isVerifiedSecondary) {
            return restoreApprovedFactoryCredential(
              deps,
              existing,
              existing.contractId,
              rawResponse
            );
          }
          try {
            return await restoreApprovedFactoryCredential(
              deps,
              existing,
              existing.contractId,
              rawResponse
            );
          } catch (error) {
            // If the remembered primary wallet rotated this signer or was
            // dropped from acceptedWasmHashes, fall through to full discovery
            // so `{ prompt: true }` never traps the user out of another healthy
            // wallet owned by the same passkey.
            if (
              !(error instanceof WalletOwnershipError) &&
              !(error instanceof WalletCodeNotAcceptedError) &&
              !(error instanceof WalletProvenanceError)
            ) {
              throw error;
            }
          }
        }
        if (isVerifiedSecondary && !sigCheck.ok) {
          throw new WalletOwnershipError(
            `Fresh WebAuthn ownership verification failed: ${sigCheck.detail}`,
            {
              contractId: existing.contractId,
              credentialId: claims.credentialId,
              reason: sigCheck.reason,
            }
          );
        }
      }
    }
  }

  // Step 4: Factory discovery (all factories, or narrowed to `targetContractId`).
  return discoverAndConnectFromClaims(deps, {
    claims,
    rawResponse,
    rpId,
    existing,
    targetContractId,
  });
}
