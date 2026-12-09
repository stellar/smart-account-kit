/**
 * Credential Manager
 *
 * Manages WebAuthn credentials (passkeys) including creation, storage,
 * deployment, and synchronization with on-chain state.
 */

import { base64UrlDecode, toCompatBuffer } from "../bytes.js";
import { xdr } from "@stellar/stellar-sdk";
import type { contract, rpc } from "@stellar/stellar-sdk";
import type { AuthenticatorTransportFuture } from "@simplewebauthn/browser";
import type { SmartAccountEventEmitter } from "../events.js";
import type { PolicyConfig, StorageAdapter, StoredCredential, SubmissionMethod, SubmissionOptions, TransactionResult } from "../types.js";
import {
  describeDeploymentBirth,
  prepareDeploymentArtifacts,
  type DeployTransaction,
  type RelayerDeploymentPayload,
} from "../kit/deploy-ops.js";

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
    const credential = await this.deps.storage.get(credentialId);
    if (!credential) {
      throw new Error(`Credential ${credentialId} not found in storage`);
    }

    const credentialIdBytes = toCompatBuffer(base64UrlDecode(credentialId));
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

  /**
   * Sync a credential with on-chain state.
   * Occupancy without verified local birth data never becomes a deployment.
   */
  async sync(credentialId: string): Promise<boolean> {
    const credential = await this.deps.storage.get(credentialId);
    if (!credential) {
      throw new Error(`Credential ${credentialId} not found in storage`);
    }

    try {
      const derivedContractId = this.deps.deriveContractAddress(
        toCompatBuffer(base64UrlDecode(credentialId))
      );
      await this.deps.rpc.getContractData(
        credential.contractId || derivedContractId,
        xdr.ScVal.scvLedgerKeyContractInstance()
      );
      const hasVerifiedBirth =
        credential.deploymentStatus === "deployed" &&
        credential.birthWasmHash !== undefined &&
        credential.creationTransactionHash !== undefined &&
        credential.creationLedger !== undefined &&
        credential.birthConstructorArgsHash !== undefined;
      if (!hasVerifiedBirth) {
        await this.deps.storage.update(credentialId, {
          deploymentStatus: "occupied",
          deploymentError:
            "The derived address is occupied, but wallet birth is unverified.",
        });
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Sync all stored credentials with on-chain state.
   */
  async syncAll(): Promise<{ deployed: number; pending: number; failed: number }> {
    const all = await this.deps.storage.getAll();
    let deployed = 0;
    let pending = 0;
    let failed = 0;

    for (const credential of all) {
      const exists = await this.sync(credential.credentialId);
      if (exists) {
        deployed++;
      } else if (credential.deploymentStatus === "failed") {
        failed++;
      } else {
        pending++;
      }
    }

    return { deployed, pending, failed };
  }

  /**
   * Delete a pending credential.
   */
  async delete(credentialId: string): Promise<void> {
    const credential = await this.deps.storage.get(credentialId);
    if (!credential) {
      throw new Error(`Credential ${credentialId} not found in storage`);
    }

    const isDeployed = await this.sync(credentialId);
    if (isDeployed) {
      throw new Error("Cannot delete a deployed credential. The wallet exists on-chain.");
    }

    await this.deps.storage.delete(credentialId);
  }
}
