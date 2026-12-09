/**
 * Credential Manager
 *
 * Manages WebAuthn credentials (passkeys) including creation, storage,
 * deployment, and synchronization with on-chain state.
 */

import { base64UrlDecode } from "../bytes.js";
import { StrKey, xdr } from "@stellar/stellar-sdk";
import type { contract, rpc } from "@stellar/stellar-sdk";
import type { AuthenticatorTransportFuture } from "@simplewebauthn/browser";
import type { SmartAccountEventEmitter } from "../events.js";
import { SmartAccountErrorCode, ValidationError } from "../errors.js";
import type { PolicyConfig, StorageAdapter, StoredCredential, SubmissionMethod, SubmissionOptions, TransactionResult } from "../types.js";
import {
  describeDeploymentBirth,
  prepareDeploymentArtifacts,
  type DeployTransaction,
  type RelayerDeploymentPayload,
} from "../kit/deploy-ops.js";
import {
  decodeBatchInstanceEntries,
  deriveFactoryWalletAddress,
  instanceLedgerKey,
  validateStoredFactoryApproval,
  verifyDecodedFactory,
  type NormalizedWalletFactory,
} from "../kit/wallet-factory.js";

/** Dependencies required by CredentialManager */
export interface CredentialManagerDeps {
  /** Storage adapter for credentials */
  storage: StorageAdapter;
  /** RPC server for checking on-chain state */
  rpc: rpc.Server;
  /** Event emitter */
  events: SmartAccountEventEmitter;
  /** Relying party name for WebAuthn */
  rpName: string;
  /** Get current contract ID (if connected) */
  getContractId: () => string | undefined;
  /** Set contract ID and credential ID after deployment */
  setConnectedState: (contractId: string, credentialId: string) => void;
  /** Initialize wallet client for a contract */
  initializeWallet: (contractId: string) => void;
  /** Create a passkey via WebAuthn */
  createPasskey: (appName: string, userName: string) => Promise<{
    rawResponse: { response: { transports?: AuthenticatorTransportFuture[] } };
    credentialId: string;
    publicKey: Uint8Array;
  }>;
  /**
   * Build a deploy transaction. `policies` are the constructor policies to
   * install on the new wallet's default context rule; when omitted the kit's
   * `config.defaultPolicies` are used (wired in the dependency closure).
   */
  buildDeployTransaction: (
    credentialIdBuffer: Uint8Array,
    publicKey: Uint8Array,
    policies?: PolicyConfig[]
  ) => Promise<DeployTransaction>;
  /** Sign a custom-deployer transaction envelope. */
  signWithDeployer: (tx: contract.AssembledTransaction<null>) => Promise<void>;
  /** Submit deployment transaction */
  submitDeploymentTx: (tx: DeployTransaction, credentialId: string, options?: SubmissionOptions) => Promise<TransactionResult>;
  /** Derive contract address from credential ID */
  deriveContractAddress: (credentialIdBuffer: Uint8Array) => string;
  /** Test seam for extracting the exact deployment descriptor. */
  describeDeploymentBirth?: typeof describeDeploymentBirth;
  /** Configured wallet factories when running in connect-only factory mode. */
  walletFactories?: readonly NormalizedWalletFactory[];
  /** Network passphrase (used for factory address derivation during sync). */
  networkPassphrase?: string;
  /** WebAuthn verifier contract address (used for factory sync). */
  webauthnVerifierAddress?: string;
  /** Configured RP ID (used to validate stored factory approvals). */
  rpId?: string;
  /** Accepted immutable birth account WASM hashes (used for factory sync). */
  acceptedBirthWasmHashes?: readonly string[];
  /** Verify RPC network passphrase before destructive absence decisions. */
  verifyRpcNetwork?: () => Promise<void>;
}

/**
 * Manages WebAuthn credentials for smart accounts.
 */
export class CredentialManager {
  constructor(private deps: CredentialManagerDeps) {}

  /**
   * Get all stored credentials.
   */
  async getAll(): Promise<StoredCredential[]> {
    return this.deps.storage.getAll();
  }

  /**
   * Get credentials for the current wallet.
   */
  async getForWallet(): Promise<StoredCredential[]> {
    const contractId = this.deps.getContractId();
    if (!contractId) {
      return [];
    }
    return this.deps.storage.getByContract(contractId);
  }

  /** Get unresolved credentials that still require user attention. */
  async getPending(): Promise<StoredCredential[]> {
    const all = await this.deps.storage.getAll();
    return all.filter(
      (credential) =>
        credential.deploymentStatus === "pending" ||
        credential.deploymentStatus === "failed" ||
        credential.deploymentStatus === "occupied"
    );
  }

  /**
   * Create a new passkey and save it to storage.
   */
  async create(options?: {
    nickname?: string;
    appName?: string;
  }): Promise<StoredCredential> {
    const now = new Date();
    const nickname = options?.nickname || `Passkey ${now.toLocaleDateString()}`;
    const appName = options?.appName || this.deps.rpName;

    const { rawResponse, credentialId, publicKey } = await this.deps.createPasskey(
      appName,
      nickname
    );

    const storedCredential: StoredCredential = {
      credentialId,
      publicKey,
      contractId: "",
      nickname,
      createdAt: Date.now(),
      transports: rawResponse?.response?.transports,
      isPrimary: true,
      deploymentStatus: "pending",
    };

    await this.deps.storage.save(storedCredential);
    this.deps.events.emit("credentialCreated", { credential: storedCredential });

    return storedCredential;
  }

  /**
   * Save a credential to storage.
   */
  async save(credential: {
    credentialId: string;
    publicKey: Uint8Array;
    nickname?: string;
    contractId?: string;
    isPrimary?: boolean;
  }): Promise<StoredCredential> {
    const storedCredential: StoredCredential = {
      credentialId: credential.credentialId,
      publicKey: credential.publicKey,
      contractId: credential.contractId || "",
      nickname: credential.nickname,
      createdAt: Date.now(),
      isPrimary:
        credential.isPrimary ?? (credential.contractId ? undefined : true),
      deploymentStatus: "pending",
    };

    await this.deps.storage.save(storedCredential);
    return storedCredential;
  }

  /**
   * Deploy a wallet using an existing pending credential.
   *
   * The manager connects only after a successful automatic submission. A
   * manual caller must connect after its own submission confirms.
   *
   * @param options.policies - Constructor policies to install on the new
   *   wallet's default context rule. Overrides `config.defaultPolicies` when
   *   provided; when omitted, `config.defaultPolicies` are honored (matching
   *   {@link SmartAccountKit.createWallet}).
   */
  async deploy(
    credentialId: string,
    options?: { autoSubmit?: boolean; forceMethod?: SubmissionMethod; policies?: PolicyConfig[] }
  ): Promise<{
    contractId: string;
    signedTransaction?: string;
    relayerPayload?: RelayerDeploymentPayload;
    submitResult?: TransactionResult;
  }> {
    if (this.deps.walletFactories) {
      throw new ValidationError(
        "credentials.deploy() is not supported when walletFactories is configured (factory mode is connect-only)",
        SmartAccountErrorCode.INVALID_CONFIG,
        { mode: "factory", operation: "credentials.deploy" }
      );
    }

    const credential = await this.deps.storage.get(credentialId);
    if (!credential) {
      throw new Error(`Credential ${credentialId} not found in storage`);
    }
    if (credential.factoryApproval !== undefined) {
      throw new ValidationError(
        `Cannot deploy credential ${credentialId} in deployer mode because it is managed by wallet-factory mode`,
        SmartAccountErrorCode.INVALID_CONFIG,
        { mode: "deployer", operation: "credentials.deploy", credentialId }
      );
    }

    const credentialIdBytes = base64UrlDecode(credentialId);
    const contractId = this.deps.deriveContractAddress(credentialIdBytes);

    const deployTx = await this.deps.buildDeployTransaction(
      credentialIdBytes,
      credential.publicKey,
      options?.policies
    );
    await this.deps.storage.update(
      credentialId,
      (this.deps.describeDeploymentBirth ?? describeDeploymentBirth)(deployTx)
    );

    const submissionOpts = { forceMethod: options?.forceMethod };
    const deploymentArtifacts = await prepareDeploymentArtifacts(
      deployTx,
      this.deps.signWithDeployer
    );

    const submitResult = options?.autoSubmit
      ? await this.deps.submitDeploymentTx(deployTx, credentialId, submissionOpts)
      : undefined;

    // A derived address is not a wallet connection until its deployment has
    // succeeded. Manual callers can connect after their own submission confirms.
    if (submitResult?.success) {
      this.deps.setConnectedState(contractId, credentialId);
      this.deps.initializeWallet(contractId);
      this.deps.events.emit("walletConnected", { contractId, credentialId });
    }

    return {
      contractId,
      ...deploymentArtifacts,
      submitResult,
    };
  }

  private async classifyCredentialSync(
    credential: StoredCredential
  ): Promise<"deployed" | "absent" | "occupied" | "foreign" | "unverified" | "error"> {
    const factories = this.deps.walletFactories;

    if (!factories) {
      // Deployer mode: leave factory-managed credentials untouched.
      if (credential.factoryApproval !== undefined) {
        return "foreign";
      }

      let targetContractId: string;
      try {
        const derivedContractId = this.deps.deriveContractAddress(
          base64UrlDecode(credential.credentialId)
        );
        targetContractId = credential.contractId || derivedContractId;
      } catch {
        return "error";
      }

      let existsOnChain = false;
      if (
        typeof this.deps.rpc.getLedgerEntries === "function" &&
        StrKey.isValidContract(targetContractId)
      ) {
        try {
          const key = instanceLedgerKey(targetContractId);
          const expectedKeys = new Map<string, string>([
            [key.toXdr("base64"), targetContractId],
          ]);
          const batch = await this.deps.rpc.getLedgerEntries(key);
          const { entries } = decodeBatchInstanceEntries(batch, expectedKeys);
          existsOnChain = entries.has(targetContractId);
        } catch {
          return "error";
        }
      } else {
        try {
          await this.deps.rpc.getContractData(
            targetContractId,
            xdr.ScVal.scvLedgerKeyContractInstance()
          );
          existsOnChain = true;
        } catch (err) {
          const code =
            typeof err === "object" && err !== null && "code" in err
              ? (err as { code?: unknown }).code
              : undefined;
          if (code === 404) {
            return "absent";
          }
          return "error";
        }
      }

      if (!existsOnChain) {
        return "absent";
      }

      const hasVerifiedBirth =
        credential.deploymentStatus === "deployed" &&
        credential.birthWasmHash !== undefined &&
        credential.creationTransactionHash !== undefined &&
        credential.creationLedger !== undefined &&
        credential.birthConstructorArgsHash !== undefined;
      if (!hasVerifiedBirth) {
        try {
          await this.deps.storage.update(credential.credentialId, {
            deploymentStatus: "occupied",
            deploymentError:
              "The derived address is occupied, but wallet birth is unverified.",
          });
        } catch {
          return "error";
        }
        return "occupied";
      }
      return "deployed";
    }

    // Factory mode: never mutate or delete foreign deployer records.
    if (
      credential.factoryApproval === undefined &&
      (credential.creationTransactionHash !== undefined ||
        credential.creationLedger !== undefined ||
        credential.birthConstructorArgsHash !== undefined)
    ) {
      return "foreign";
    }

    const networkPassphrase = this.deps.networkPassphrase;
    const webauthnVerifierAddress = this.deps.webauthnVerifierAddress;
    if (!networkPassphrase || !webauthnVerifierAddress) {
      return "error";
    }

    if (credential.factoryApproval !== undefined) {
      const checked = validateStoredFactoryApproval({
        credential,
        contractId: credential.contractId,
        networkPassphrase,
        webauthnVerifierAddress,
        rpId: this.deps.rpId,
        factories,
        acceptedBirthWasmHashes: this.deps.acceptedBirthWasmHashes ?? [],
      });
      if (!checked.valid) {
        return "unverified";
      }

      try {
        const factoryKey = instanceLedgerKey(checked.factory.address);
        const walletKey = instanceLedgerKey(credential.contractId);
        const expectedKeys = new Map<string, string>([
          [factoryKey.toXdr("base64"), checked.factory.address],
          [walletKey.toXdr("base64"), credential.contractId],
        ]);
        const batch = await this.deps.rpc.getLedgerEntries(factoryKey, walletKey);
        const { entries } = decodeBatchInstanceEntries(batch, expectedKeys);
        try {
          verifyDecodedFactory(checked.factory, entries.get(checked.factory.address));
        } catch {
          return "unverified";
        }
        return entries.has(credential.contractId) ? "deployed" : "absent";
      } catch {
        return "error";
      }
    }

    // Deployed row without factoryApproval (e.g., legacy or external record):
    // treat as unverified without corrupting its status.
    if (credential.deploymentStatus === "deployed") {
      return "unverified";
    }

    // Pending / failed / occupied credential: check all derived factory addresses
    // (plus any stored contractId) in a single batch.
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

    try {
      for (const factory of factories) {
        const derived = deriveFactoryWalletAddress({
          factory: factory.address,
          networkPassphrase,
          webauthnVerifierAddress,
          publicKey: credential.publicKey,
          credentialId: credential.credentialId,
        });
        addKey(derived.contractId);
      }
    } catch {
      return "unverified";
    }

    if (credential.contractId && StrKey.isValidContract(credential.contractId)) {
      addKey(credential.contractId);
    }

    if (keys.length === 0) {
      return "unverified";
    }

    try {
      const batch = await this.deps.rpc.getLedgerEntries(...keys);
      const { entries } = decodeBatchInstanceEntries(batch, expectedKeys);
      if (entries.size > 0) {
        if (credential.deploymentStatus !== "occupied") {
          await this.deps.storage.update(credential.credentialId, {
            deploymentStatus: "occupied",
            deploymentError:
              "A derived factory address already exists on-chain; call connectWallet({ credentialId }) to verify and connect it.",
          });
        }
        return "occupied";
      }
      return "absent";
    } catch {
      return "error";
    }
  }

  /**
   * Sync a credential with on-chain state.
   * Occupancy without verified local birth data never becomes a deployment.
   */
  async sync(credentialId: string): Promise<boolean> {
    const credential = await this.deps.storage.get(credentialId);
    if (!credential) {
      throw new Error(`Credential ${credentialId} not found in storage`);
    }

    return (await this.classifyCredentialSync(credential)) === "deployed";
  }

  /**
   * Sync all stored credentials with on-chain state.
   */
  async syncAll(): Promise<{
    deployed: number;
    pending: number;
    failed: number;
    errors?: number;
  }> {
    const all = await this.deps.storage.getAll();
    let deployed = 0;
    let pending = 0;
    let failed = 0;
    let errors = 0;

    for (const credential of all) {
      const status = await this.classifyCredentialSync(credential);
      if (status === "deployed") {
        deployed++;
        continue;
      }
      if (status === "foreign") {
        continue;
      }
      if (status === "error") {
        errors++;
        continue;
      }
      const current = (await this.deps.storage.get(credential.credentialId)) ?? credential;
      if (status === "unverified" && current.deploymentStatus === "deployed") {
        // Do not misclassify unverified deployed rows as pending.
        continue;
      }
      if (current.deploymentStatus === "failed") {
        failed++;
      } else {
        pending++;
      }
    }

    return { deployed, pending, failed, ...(errors > 0 ? { errors } : {}) };
  }

  /**
   * Delete a pending credential.
   */
  async delete(credentialId: string): Promise<void> {
    const credential = await this.deps.storage.get(credentialId);
    if (!credential) {
      throw new Error(`Credential ${credentialId} not found in storage`);
    }

    const status = await this.classifyCredentialSync(credential);
    if (status === "deployed") {
      throw new Error("Cannot delete a deployed credential. The wallet exists on-chain.");
    }
    if (status === "foreign") {
      throw new Error(
        "Cannot delete a credential managed by another provenance mode."
      );
    }
    if (status === "error") {
      throw new Error(
        "Cannot delete credential because on-chain state could not be verified."
      );
    }
    if (this.deps.walletFactories) {
      const deletableUnapproved =
        credential.factoryApproval === undefined &&
        (credential.deploymentStatus === "pending" ||
          credential.deploymentStatus === "failed" ||
          credential.deploymentStatus === "occupied") &&
        (status === "absent" || status === "occupied");
      if (!deletableUnapproved) {
        throw new Error(
          "Cannot delete a non-pending or unverified credential in wallet-factory mode."
        );
      }
    }

    if (status === "absent" && this.deps.verifyRpcNetwork) {
      await this.deps.verifyRpcNetwork();
    }

    await this.deps.storage.delete(credentialId);
  }
}
