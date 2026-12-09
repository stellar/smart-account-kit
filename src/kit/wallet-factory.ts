/**
 * Experimental immutable wallet-factory configuration, address derivation,
 * strict ledger instance decoding, and single-batch candidate discovery.
 *
 * Current profile: immutable 2-arg `(signers, policies)` constructor-args
 * factories storing their pinned 32-byte account WASM hash as the sole
 * `Symbol("wasm")` instance entry, with child salt
 * `sha256(xdr(ScVec([ScVec([External(verifier, pk65 || rawCredId)]), ScMap([])])))`.
 *
 * Note: OpenZeppelin's `v0.8.0` / `main` example factory uses a different
 * storage key (`DataKey::AccountWasmHash`) and salt tuple and is not supported
 * by this profile.
 */

import { Address, StrKey, hash, xdr } from "@stellar/stellar-sdk";
import type { Api, Server } from "@stellar/stellar-sdk/rpc";
import {
  bytesEqual,
  bytesToHex,
  concatBytes,
  hexToBytes,
  utf8ToBytes,
} from "../bytes.js";
import {
  MAX_EXTERNAL_KEY_SIZE,
  SECP256R1_PUBLIC_KEY_SIZE,
  UNCOMPRESSED_PUBKEY_PREFIX,
} from "../constants.js";
import {
  SmartAccountError,
  SmartAccountErrorCode,
  ValidationError,
  WalletFactoryError,
  WalletProvenanceError,
} from "../errors.js";
import type {
  PolicyConfig,
  StoredCredential,
  StoredFactoryApproval,
  WalletCandidateSummary,
  WalletFactoryConfig,
} from "../types.js";
import {
  contractIdFromSalt,
  decodeCanonicalBase64Url,
  normalizeHashHex,
} from "../utils.js";

/** Maximum factories per kit instance (16 factories × (1 factory + up to 4 candidate keys) = 80 keys, well under RPC's 200-key limit). */
export const MAX_WALLET_FACTORIES = 16;

/** Maximum raw credential ID bytes allowed in a Soroban WebAuthn External signer (256 - 65 = 191). */
export const MAX_FACTORY_CREDENTIAL_ID_BYTES =
  MAX_EXTERNAL_KEY_SIZE - SECP256R1_PUBLIC_KEY_SIZE;

export interface NormalizedWalletFactory {
  readonly address: string;
  readonly factoryWasmHash: string;
  readonly accountWasmHash: string;
  readonly label?: string;
}

export interface DerivedFactoryWallet {
  readonly contractId: string;
  readonly salt: Uint8Array;
  readonly constructorArgs: xdr.ScVal[];
}

export interface DecodedInstanceEntry {
  readonly contractId: string;
  readonly instance: xdr.ScContractInstance;
  readonly executableWasmHash?: string;
  readonly archived: boolean;
  readonly lastModifiedLedger: number;
}

export interface VerifiedFactoryInstance {
  readonly factory: NormalizedWalletFactory;
  readonly archived: boolean;
  readonly lastModifiedLedger: number;
}

export interface FactoryCandidateMatch {
  readonly summary: WalletCandidateSummary;
  readonly factory: VerifiedFactoryInstance;
  readonly publicKey: Uint8Array;
  readonly publicKeyHex: string;
  readonly contractId: string;
  readonly salt: Uint8Array;
}

/** Lowercase hex SHA-256 of the Stellar network passphrase. */
export function networkIdHex(networkPassphrase: string): string {
  return bytesToHex(hash(utf8ToBytes(networkPassphrase)));
}

/** Build the persistent contract-instance ledger key for a contract ID. */
export function instanceLedgerKey(contractId: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(contractId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    })
  );
}

/**
 * Validate and normalize wallet-factory mode configuration eagerly at kit
 * construction. Returns `undefined` when `walletFactories` is omitted (deployer mode).
 */
export function normalizeWalletFactoryConfig(input: {
  walletFactories?: readonly WalletFactoryConfig[];
  webauthnVerifierAddress: string;
  acceptedWasmHashes: readonly string[];
  acceptedBirthWasmHashes: readonly string[];
  defaultPolicies?: readonly PolicyConfig[];
}): readonly NormalizedWalletFactory[] | undefined {
  if (input.walletFactories === undefined) {
    return undefined;
  }

  if (!Array.isArray(input.walletFactories) || input.walletFactories.length === 0) {
    throw new ValidationError(
      "walletFactories must be a non-empty array when provided; omit it for deployer mode",
      SmartAccountErrorCode.INVALID_CONFIG,
      { field: "walletFactories" }
    );
  }

  if (input.walletFactories.length > MAX_WALLET_FACTORIES) {
    throw new ValidationError(
      `walletFactories supports at most ${MAX_WALLET_FACTORIES} factories per kit instance (got ${input.walletFactories.length})`,
      SmartAccountErrorCode.INVALID_CONFIG,
      { field: "walletFactories", count: input.walletFactories.length }
    );
  }

  if (input.defaultPolicies && input.defaultPolicies.length > 0) {
    throw new ValidationError(
      "defaultPolicies must be empty in wallet-factory mode (v1 verifies empty constructor policies only)",
      SmartAccountErrorCode.INVALID_CONFIG,
      { field: "defaultPolicies" }
    );
  }

  if (!StrKey.isValidContract(input.webauthnVerifierAddress)) {
    throw new ValidationError(
      "webauthnVerifierAddress must be a valid Soroban contract address (C...) in wallet-factory mode",
      SmartAccountErrorCode.INVALID_CONFIG,
      { field: "webauthnVerifierAddress" }
    );
  }

  for (const h of input.acceptedWasmHashes) {
    if (!normalizeHashHex(h)) {
      throw new ValidationError(
        `acceptedWasmHashes entry must be a 32-byte hex hash (got "${h}")`,
        SmartAccountErrorCode.INVALID_CONFIG,
        { field: "acceptedWasmHashes", wasmHash: h }
      );
    }
  }

  const normalizedBirthHashes = new Set<string>();
  for (const h of input.acceptedBirthWasmHashes) {
    const normalized = normalizeHashHex(h);
    if (!normalized) {
      throw new ValidationError(
        `acceptedBirthWasmHashes entry must be a 32-byte hex hash (got "${h}")`,
        SmartAccountErrorCode.INVALID_CONFIG,
        { field: "acceptedBirthWasmHashes", wasmHash: h }
      );
    }
    normalizedBirthHashes.add(normalized);
  }

  const seen = new Set<string>();
  const factories: NormalizedWalletFactory[] = [];

  for (const raw of input.walletFactories) {
    if (!raw || typeof raw !== "object" || typeof raw.address !== "string") {
      throw new ValidationError(
        "Each walletFactories entry must be a { address, factoryWasmHash, accountWasmHash, label? } object",
        SmartAccountErrorCode.INVALID_CONFIG,
        { field: "walletFactories" }
      );
    }
    if (!StrKey.isValidContract(raw.address)) {
      throw new ValidationError(
        "Invalid wallet factory address: must be a valid Soroban contract address (C...)",
        SmartAccountErrorCode.INVALID_CONFIG,
        { field: "walletFactories", address: raw.address.slice(0, 10) + "..." }
      );
    }
    if (seen.has(raw.address)) {
      throw new ValidationError(
        `Duplicate wallet factory address in walletFactories: ${raw.address}`,
        SmartAccountErrorCode.INVALID_CONFIG,
        { field: "walletFactories", address: raw.address }
      );
    }
    seen.add(raw.address);

    const factoryWasmHash =
      typeof raw.factoryWasmHash === "string"
        ? normalizeHashHex(raw.factoryWasmHash)
        : undefined;
    if (!factoryWasmHash) {
      throw new ValidationError(
        `walletFactories[${raw.address}].factoryWasmHash must be a 32-byte hex hash`,
        SmartAccountErrorCode.INVALID_CONFIG,
        { field: "walletFactories", address: raw.address }
      );
    }

    const accountWasmHash =
      typeof raw.accountWasmHash === "string"
        ? normalizeHashHex(raw.accountWasmHash)
        : undefined;
    if (!accountWasmHash) {
      throw new ValidationError(
        `walletFactories[${raw.address}].accountWasmHash must be a 32-byte hex hash`,
        SmartAccountErrorCode.INVALID_CONFIG,
        { field: "walletFactories", address: raw.address }
      );
    }
    if (!normalizedBirthHashes.has(accountWasmHash)) {
      throw new ValidationError(
        `walletFactories[${raw.address}].accountWasmHash (${accountWasmHash}) must be in acceptedBirthWasmHashes`,
        SmartAccountErrorCode.INVALID_CONFIG,
        { field: "walletFactories", address: raw.address, accountWasmHash }
      );
    }

    if (raw.label !== undefined && typeof raw.label !== "string") {
      throw new ValidationError(
        `walletFactories[${raw.address}].label must be a string when provided`,
        SmartAccountErrorCode.INVALID_CONFIG,
        { field: "walletFactories", address: raw.address }
      );
    }

    factories.push({
      address: raw.address,
      factoryWasmHash,
      accountWasmHash,
      ...(raw.label !== undefined ? { label: raw.label } : {}),
    });
  }

  return factories;
}

/**
 * Derive the deterministic smart-account address, 32-byte salt, and XDR
 * constructor arguments for an immutable 2-arg `(signers, policies)` factory:
 *
 * ```text
 * signer = ScVec([ScSymbol("External"), ScAddress(verifier), ScBytes(pubkey65 || rawCredId)])
 * args   = ScVec([ScVec([signer]), ScMap([])])
 * salt   = SHA256(args.toXdr())
 * id     = contractId(factory, salt, networkPassphrase)
 * ```
 */
export function deriveFactoryWalletAddress(input: {
  factory: string;
  networkPassphrase: string;
  webauthnVerifierAddress: string;
  publicKey: Uint8Array;
  credentialId: string | Uint8Array;
}): DerivedFactoryWallet {
  if (!StrKey.isValidContract(input.factory)) {
    throw new ValidationError(
      "factory must be a valid Soroban contract address (C...)",
      SmartAccountErrorCode.INVALID_ADDRESS,
      { field: "factory" }
    );
  }
  if (!StrKey.isValidContract(input.webauthnVerifierAddress)) {
    throw new ValidationError(
      "webauthnVerifierAddress must be a valid Soroban contract address (C...)",
      SmartAccountErrorCode.INVALID_ADDRESS,
      { field: "webauthnVerifierAddress" }
    );
  }
  if (
    input.publicKey.length !== SECP256R1_PUBLIC_KEY_SIZE ||
    input.publicKey[0] !== UNCOMPRESSED_PUBKEY_PREFIX
  ) {
    throw new ValidationError(
      "publicKey must be a 65-byte uncompressed secp256r1 key (0x04 prefix)",
      SmartAccountErrorCode.INVALID_INPUT,
      { field: "publicKey", length: input.publicKey.length }
    );
  }

  const rawCredentialId =
    typeof input.credentialId === "string"
      ? decodeCanonicalBase64Url(input.credentialId, {
          minBytes: 1,
          maxBytes: MAX_FACTORY_CREDENTIAL_ID_BYTES,
        })
      : input.credentialId.length >= 1 &&
          input.credentialId.length <= MAX_FACTORY_CREDENTIAL_ID_BYTES
        ? input.credentialId
        : undefined;
  if (!rawCredentialId) {
    throw new ValidationError(
      `credentialId must decode to 1..${MAX_FACTORY_CREDENTIAL_ID_BYTES} bytes (canonical base64url when string)`,
      SmartAccountErrorCode.INVALID_INPUT,
      { field: "credentialId" }
    );
  }

  const keyData = concatBytes(input.publicKey, rawCredentialId);
  const signerScVal = xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol("External"),
    Address.fromString(input.webauthnVerifierAddress).toScVal(),
    xdr.ScVal.scvBytes(keyData),
  ]);
  // Explicitly use present empty ScMap([]) — never absent null form.
  const constructorArgs: xdr.ScVal[] = [
    xdr.ScVal.scvVec([signerScVal]),
    xdr.ScVal.scvMap([]),
  ];
  const saltBuf = hash(xdr.ScVal.scvVec(constructorArgs).toXdr());
  const salt = new Uint8Array(saltBuf);
  const contractId = contractIdFromSalt(
    input.factory,
    salt,
    input.networkPassphrase
  );

  return { contractId, salt, constructorArgs };
}

function malformedRpcResponse(detail: string, context?: Record<string, unknown>): SmartAccountError {
  // Deliberately NOT WalletProvenanceError so malformed RPC responses propagate
  // as transport/protocol errors instead of wiping valid stored sessions.
  return new SmartAccountError(
    `Malformed RPC getLedgerEntries response: ${detail}`,
    SmartAccountErrorCode.TRANSACTION_SIMULATION_FAILED,
    { context }
  );
}

export function serializeXdrBase64(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as {
    toXdr?: (format?: "base64") => unknown;
    toXDR?: (format?: "base64") => unknown;
  };
  let out: unknown;
  try {
    if (typeof candidate.toXdr === "function") {
      out = candidate.toXdr("base64");
    } else if (typeof candidate.toXDR === "function") {
      out = candidate.toXDR("base64");
    } else {
      return undefined;
    }
  } catch {
    return undefined;
  }
  if (typeof out === "string") return out;
  if (out instanceof Uint8Array) return xdr.encodeBytes(out, "base64");
  return undefined;
}

/**
 * Strictly decode and validate a `getLedgerEntries` response for persistent
 * contract-instance keys. Shared across discovery, silent restore, and
 * `verifyFactoryBirth`.
 */
export function decodeBatchInstanceEntries(
  response: Api.GetLedgerEntriesResponse,
  expectedKeys: ReadonlyMap<string, string>
): { latestLedger: number; entries: Map<string, DecodedInstanceEntry> } {
  const latestLedger = response?.latestLedger;
  if (!Number.isSafeInteger(latestLedger) || latestLedger < 1) {
    throw malformedRpcResponse("invalid latestLedger", { latestLedger });
  }

  if (response.entries !== undefined && !Array.isArray(response.entries)) {
    throw malformedRpcResponse("entries is not an array");
  }

  const entries = new Map<string, DecodedInstanceEntry>();
  for (const raw of response.entries ?? []) {
    const keyXdr = serializeXdrBase64(raw.key);
    if (!keyXdr) {
      throw malformedRpcResponse("malformed ledger key");
    }
    const expectedContractId = expectedKeys.get(keyXdr);
    if (!expectedContractId) {
      throw malformedRpcResponse("unexpected ledger key returned");
    }
    if (entries.has(expectedContractId)) {
      throw malformedRpcResponse("duplicate contract instance entry returned", {
        contractId: expectedContractId,
      });
    }

    if (
      typeof raw.liveUntilLedgerSeq !== "number" ||
      !Number.isSafeInteger(raw.liveUntilLedgerSeq) ||
      raw.liveUntilLedgerSeq < 0
    ) {
      throw malformedRpcResponse("malformed liveUntilLedgerSeq", {
        contractId: expectedContractId,
      });
    }
    if (
      typeof raw.lastModifiedLedgerSeq !== "number" ||
      !Number.isSafeInteger(raw.lastModifiedLedgerSeq) ||
      raw.lastModifiedLedgerSeq < 0
    ) {
      throw malformedRpcResponse("malformed lastModifiedLedgerSeq", {
        contractId: expectedContractId,
      });
    }

    // Re-decode foreign XDR objects (e.g. CJS or another @stellar/stellar-sdk
    // copy) onto native SDK 17 ESM instances via wire bytes.
    let entryVal: xdr.LedgerEntryData = raw.val;
    if (!(entryVal instanceof xdr.LedgerEntryData)) {
      const valXdr = serializeXdrBase64(entryVal);
      if (!valXdr) {
        throw malformedRpcResponse("failed to serialize foreign contractData XDR", {
          contractId: expectedContractId,
        });
      }
      try {
        entryVal = xdr.LedgerEntryData.fromXdr(valXdr, "base64");
      } catch {
        throw malformedRpcResponse("failed to decode contractData XDR", {
          contractId: expectedContractId,
        });
      }
    }

    if (entryVal.type !== "contractData") {
      throw malformedRpcResponse("entry value is not contractData", {
        contractId: expectedContractId,
      });
    }
    const data = entryVal.contractData;
    const persistent = xdr.ContractDataDurability.persistent;
    if (
      data.durability?.name !== persistent.name ||
      data.durability?.value !== persistent.value
    ) {
      throw malformedRpcResponse("contract instance entry is not persistent", {
        contractId: expectedContractId,
      });
    }
    if (data.key.type !== "scvLedgerKeyContractInstance") {
      throw malformedRpcResponse("inner contractData key is not contract instance", {
        contractId: expectedContractId,
      });
    }
    let actualContractId: string;
    try {
      actualContractId = Address.fromScAddress(data.contract).toString();
    } catch {
      throw malformedRpcResponse("invalid contract address in contractData entry", {
        contractId: expectedContractId,
      });
    }
    if (actualContractId !== expectedContractId) {
      throw malformedRpcResponse(
        `contract instance payload belongs to ${actualContractId} instead of ${expectedContractId}`,
        { expectedContractId, actualContractId }
      );
    }
    if (data.val.type !== "scvContractInstance") {
      throw malformedRpcResponse("contract instance payload is not scvContractInstance", {
        contractId: expectedContractId,
      });
    }

    const instance = data.val.instance;
    const executable = instance.executable;
    const executableWasmHash =
      executable.type === "contractExecutableWasm"
        ? xdr.encodeBytes(executable.wasmHash.toBytes(), "hex")
        : undefined;
    const archived =
      raw.liveUntilLedgerSeq === 0 || raw.liveUntilLedgerSeq < latestLedger;

    entries.set(expectedContractId, {
      contractId: expectedContractId,
      instance,
      executableWasmHash,
      archived,
      lastModifiedLedger: raw.lastModifiedLedgerSeq,
    });
  }

  return { latestLedger, entries };
}

/**
 * Extract the 32-byte account WASM hash stored as the sole `Symbol("wasm")`
 * instance entry on a factory contract.
 */
export function extractFactoryAccountWasmHash(
  factoryAddress: string,
  instance: xdr.ScContractInstance
): string {
  const storage = instance.storage ?? [];
  if (storage.length !== 1) {
    throw new WalletFactoryError(
      factoryAddress,
      "unexpected_storage",
      `Expected exactly 1 instance storage entry (Symbol("wasm")), found ${storage.length}`,
      { storageLength: storage.length }
    );
  }
  const entry = storage[0]!;
  if (entry.key.type !== "scvSymbol" || entry.key.sym.toString() !== "wasm") {
    throw new WalletFactoryError(
      factoryAddress,
      "missing_wasm_key",
      `Expected instance storage key Symbol("wasm")`,
      { keyType: entry.key.type }
    );
  }
  if (entry.val.type !== "scvBytes") {
    throw new WalletFactoryError(
      factoryAddress,
      "invalid_wasm_value",
      `Expected Symbol("wasm") value to be 32-byte ScBytes`,
      { valType: entry.val.type }
    );
  }
  const rawBytes = entry.val.bytes.toBytes();
  if (rawBytes.length !== 32) {
    throw new WalletFactoryError(
      factoryAddress,
      "invalid_wasm_length",
      `Expected Symbol("wasm") value to be 32 bytes (got ${rawBytes.length})`,
      { length: rawBytes.length }
    );
  }
  return xdr.encodeBytes(rawBytes, "hex");
}

/** Verify a decoded factory instance entry against its configured immutable pins. */
export function verifyDecodedFactory(
  factory: NormalizedWalletFactory,
  decoded: DecodedInstanceEntry | undefined
): VerifiedFactoryInstance {
  if (!decoded) {
    throw new WalletFactoryError(
      factory.address,
      "missing",
      "The factory contract instance was not found on-chain"
    );
  }
  if (!decoded.executableWasmHash) {
    throw new WalletFactoryError(
      factory.address,
      "not_wasm",
      "The factory executable is not a direct WASM contract (SAC and external references are rejected)"
    );
  }
  if (decoded.executableWasmHash !== factory.factoryWasmHash) {
    throw new WalletFactoryError(
      factory.address,
      "factory_wasm_pin_mismatch",
      `Factory WASM hash ${decoded.executableWasmHash} does not match pinned ${factory.factoryWasmHash}`,
      {
        actual: decoded.executableWasmHash,
        expected: factory.factoryWasmHash,
      }
    );
  }

  const accountWasmHash = extractFactoryAccountWasmHash(
    factory.address,
    decoded.instance
  );
  if (accountWasmHash !== factory.accountWasmHash) {
    throw new WalletFactoryError(
      factory.address,
      "account_wasm_pin_mismatch",
      `Factory pinned account WASM ${accountWasmHash} does not match configured ${factory.accountWasmHash}`,
      {
        actual: accountWasmHash,
        expected: factory.accountWasmHash,
      }
    );
  }

  return {
    factory,
    archived: decoded.archived,
    lastModifiedLedger: decoded.lastModifiedLedger,
  };
}

/**
 * Derive all candidate wallet addresses across the requested factories and
 * candidate public keys, verify the factories and inspect all occupied
 * candidate wallet instances in a single `getLedgerEntries` RPC call.
 *
 * Calls `verifyRpcNetwork()` lazily only when a factory is missing or zero
 * wallets match, avoiding an extra RPC round trip on the happy path.
 */
export async function discoverFactoryCandidates(deps: {
  rpc: Pick<Server, "getLedgerEntries">;
  networkPassphrase: string;
  webauthnVerifierAddress: string;
  factories: readonly NormalizedWalletFactory[];
  acceptedWasmHashes: readonly string[];
  verifyRpcNetwork?: () => Promise<void>;
  credentialId: string;
  publicKeys: readonly Uint8Array[];
  targetContractId?: string;
}): Promise<{
  latestLedger: number;
  checked: readonly { readonly factory: string; readonly contractId: string }[];
  matches: readonly FactoryCandidateMatch[];
}> {
  interface DerivedProbe {
    factory: NormalizedWalletFactory;
    publicKey: Uint8Array;
    publicKeyHex: string;
    derived: DerivedFactoryWallet;
  }

  const allProbes: DerivedProbe[] = [];
  for (const factory of deps.factories) {
    for (const publicKey of deps.publicKeys) {
      const derived = deriveFactoryWalletAddress({
        factory: factory.address,
        networkPassphrase: deps.networkPassphrase,
        webauthnVerifierAddress: deps.webauthnVerifierAddress,
        publicKey,
        credentialId: deps.credentialId,
      });
      allProbes.push({
        factory,
        publicKey,
        publicKeyHex: bytesToHex(publicKey),
        derived,
      });
    }
  }

  // When an explicit targetContractId is supplied, narrow probes locally first
  // so an unrelated misconfigured factory cannot veto a valid explicit choice.
  const activeProbes = deps.targetContractId
    ? allProbes.filter((p) => p.derived.contractId === deps.targetContractId)
    : allProbes;

  if (deps.targetContractId && activeProbes.length === 0) {
    throw new WalletProvenanceError(
      deps.targetContractId,
      "The specified contractId does not match any address derived from the configured wallet factories for this passkey.",
      { reason: "address_mismatch" }
    );
  }

  const activeFactories: NormalizedWalletFactory[] = [];
  const seenFactory = new Set<string>();
  for (const p of activeProbes) {
    if (!seenFactory.has(p.factory.address)) {
      seenFactory.add(p.factory.address);
      activeFactories.push(p.factory);
    }
  }

  const keys: xdr.LedgerKey[] = [];
  const expectedKeys = new Map<string, string>();
  const addKey = (contractId: string): void => {
    const key = instanceLedgerKey(contractId);
    const keyB64 = key.toXdr("base64");
    if (!expectedKeys.has(keyB64)) {
      expectedKeys.set(keyB64, contractId);
      keys.push(key);
    }
  };

  for (const factory of activeFactories) {
    addKey(factory.address);
  }
  for (const probe of activeProbes) {
    addKey(probe.derived.contractId);
  }

  const batchResponse = await deps.rpc.getLedgerEntries(...keys);
  const { latestLedger, entries } = decodeBatchInstanceEntries(
    batchResponse,
    expectedKeys
  );

  // If any factory entry is missing, check RPC network passphrase lazily first
  // so a wrong-network endpoint surfaces a clear INVALID_CONFIG error.
  if (activeFactories.some((f) => !entries.has(f.address)) && deps.verifyRpcNetwork) {
    await deps.verifyRpcNetwork();
  }

  const verifiedFactories = new Map<string, VerifiedFactoryInstance>();
  for (const factory of activeFactories) {
    const verified = verifyDecodedFactory(factory, entries.get(factory.address));
    verifiedFactories.set(factory.address, verified);
  }

  const matchesByContract = new Map<string, FactoryCandidateMatch>();
  for (const probe of activeProbes) {
    const walletEntry = entries.get(probe.derived.contractId);
    if (!walletEntry) continue;

    if (matchesByContract.has(probe.derived.contractId)) {
      throw new WalletProvenanceError(
        probe.derived.contractId,
        "Multiple factory derivations collided on the same wallet contract address",
        { reason: "derivation_collision" }
      );
    }

    const factory = verifiedFactories.get(probe.factory.address)!;
    const currentWasmHash = walletEntry.executableWasmHash;
    const codeAccepted =
      currentWasmHash !== undefined &&
      deps.acceptedWasmHashes.includes(currentWasmHash);

    matchesByContract.set(probe.derived.contractId, {
      factory,
      publicKey: probe.publicKey,
      publicKeyHex: probe.publicKeyHex,
      contractId: probe.derived.contractId,
      salt: probe.derived.salt,
      summary: {
        contractId: probe.derived.contractId,
        provenance: "factory",
        factory: factory.factory.address,
        ...(factory.factory.label !== undefined
          ? { factoryLabel: factory.factory.label }
          : {}),
        factoryWasmHash: factory.factory.factoryWasmHash,
        birthWasmHash: factory.factory.accountWasmHash,
        ...(currentWasmHash !== undefined ? { currentWasmHash } : {}),
        codeAccepted,
        publicKey: probe.publicKeyHex,
        archived: walletEntry.archived,
        lastModifiedLedger: walletEntry.lastModifiedLedger,
      },
    });
  }

  const matches = [...matchesByContract.values()];
  if (matches.length === 0 && deps.verifyRpcNetwork) {
    await deps.verifyRpcNetwork();
  }

  return {
    latestLedger,
    checked: activeProbes.map((p) => ({
      factory: p.factory.address,
      contractId: p.derived.contractId,
    })),
    matches,
  };
}

/**
 * Validate that a stored credential carries a complete, self-consistent,
 * locally re-derivable factory approval matching the active kit config.
 */
export function validateStoredFactoryApproval(input: {
  credential: StoredCredential | null;
  contractId: string;
  networkPassphrase: string;
  webauthnVerifierAddress: string;
  rpId?: string;
  factories: readonly NormalizedWalletFactory[];
  acceptedBirthWasmHashes: readonly string[];
}):
  | { valid: true; approval: StoredFactoryApproval; factory: NormalizedWalletFactory }
  | { valid: false; reason: string } {
  const { credential } = input;
  if (!credential || !credential.factoryApproval) {
    return { valid: false, reason: "no stored factory approval" };
  }
  if (
    credential.deploymentStatus !== "deployed" ||
    credential.contractId !== input.contractId
  ) {
    return { valid: false, reason: "stored credential does not match deployed contractId" };
  }

  const approval = credential.factoryApproval;
  if (typeof approval.rpId !== "string" || approval.rpId.length === 0) {
    return { valid: false, reason: "stored factory approval is missing rpId" };
  }
  if (!input.rpId || approval.rpId !== input.rpId) {
    return { valid: false, reason: "stored factory approval rpId does not match kit rpId" };
  }

  const factory = input.factories.find((f) => f.address === approval.factoryId);
  if (!factory) {
    return { valid: false, reason: "stored factoryId is no longer configured" };
  }
  if (approval.factoryWasmHash !== factory.factoryWasmHash) {
    return { valid: false, reason: "stored factoryWasmHash does not match configured factory pin" };
  }
  if (approval.accountWasmHash !== factory.accountWasmHash) {
    return { valid: false, reason: "stored accountWasmHash does not match configured factory pin" };
  }
  if (!input.acceptedBirthWasmHashes.includes(approval.accountWasmHash)) {
    return { valid: false, reason: "stored accountWasmHash is no longer in acceptedBirthWasmHashes" };
  }

  if (!/^[0-9a-f]{130}$/.test(approval.primaryPublicKeyHex)) {
    return { valid: false, reason: "stored primaryPublicKeyHex is malformed" };
  }
  if (!(credential.publicKey instanceof Uint8Array)) {
    return { valid: false, reason: "stored credential publicKey is malformed" };
  }
  const primaryPubkey = hexToBytes(approval.primaryPublicKeyHex);
  if (
    credential.isPrimary !== false &&
    (approval.primaryCredentialId !== credential.credentialId ||
      !bytesEqual(credential.publicKey, primaryPubkey))
  ) {
    return { valid: false, reason: "primary credential does not match stored birth primary" };
  }

  let rederived: DerivedFactoryWallet;
  try {
    rederived = deriveFactoryWalletAddress({
      factory: factory.address,
      networkPassphrase: input.networkPassphrase,
      webauthnVerifierAddress: input.webauthnVerifierAddress,
      publicKey: primaryPubkey,
      credentialId: approval.primaryCredentialId,
    });
  } catch {
    return { valid: false, reason: "stored factory approval could not be re-derived" };
  }

  if (rederived.contractId !== input.contractId) {
    return { valid: false, reason: "re-derived factory contractId does not match stored approval" };
  }

  return { valid: true, approval, factory };
}
