/**
 * Smart Account Kit Type Definitions
 *
 * This module defines the core types used throughout the SDK for managing
 * smart accounts with WebAuthn passkey authentication.
 */

import type {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
  AuthenticatorTransportFuture,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import type { xdr } from "@stellar/stellar-sdk";
import type { SmartAccountError } from "./errors.js";
import type { WalletStorage } from "./external-signers.js";
import type { AuthDigestScheme } from "./kit/auth-digest-scheme.js";

// ============================================================================
// Credential Storage Types
// ============================================================================

/**
 * Deployment status for a stored credential.
 * Verified deployments remain stored with their immutable birth metadata.
 */
export type CredentialDeploymentStatus =
  | "pending"
  | "failed"
  | "deployed"
  | "occupied";

/**
 * Stored session data for auto-reconnect functionality.
 * Tracks the most recently connected wallet.
 */
export interface StoredSession {
  /** Smart account contract address */
  contractId: string;

  /** Base64URL encoded credential ID (for passkey wallets) */
  credentialId: string;

  /** Unix timestamp when the session was created */
  connectedAt: number;

  /** Unix timestamp when the session expires (optional) */
  expiresAt?: number;

  /** Provenance mode that established this session (omitted in legacy deployer sessions). */
  provenanceMode?: "deployer" | "factory";

  /** Lowercase hex SHA-256 of the network passphrase that established this session. */
  networkId?: string;
}

/**
 * Configuration for one immutable wallet factory contract (experimental).
 *
 * Requires explicit per-factory pins (`factoryWasmHash` and `accountWasmHash`)
 * audited once via `verifyFactoryBirth()`. The current profile supports
 * immutable 2-arg `(signers, policies)` constructor-args factories storing
 * their pinned account WASM hash as the sole `Symbol("wasm")` instance entry.
 */
export interface WalletFactoryConfig {
  /** Factory contract address (`C...`). */
  readonly address: string;

  /** Audited lowercase 32-byte hex WASM hash of the immutable factory binary. */
  readonly factoryWasmHash: string;

  /**
   * Expected 32-byte hex account WASM hash pinned by this factory's constructor.
   * Must also be present in `acceptedBirthWasmHashes`.
   */
  readonly accountWasmHash: string;

  /** Optional human-readable label echoed in candidate metadata (e.g., `"v0.8.0"`). */
  readonly label?: string;
}

/**
 * Scoped local birth and approval descriptor for a factory-deployed wallet.
 *
 * Stored alongside `StoredCredential.isPrimary`, `contextRuleId`, and
 * `associationVerified`. On every restore the kit re-derives the wallet address
 * from `(factoryId, primaryCredentialId, primaryPublicKeyHex)` under its active
 * `networkPassphrase` and `webauthnVerifierAddress` and verifies the factory
 * instance live.
 */
export interface StoredFactoryApproval {
  /** Immutable factory contract address (`C...`). */
  readonly factoryId: string;
  /** Lowercase hex WASM hash of the immutable factory binary. */
  readonly factoryWasmHash: string;
  /** Lowercase hex account WASM hash pinned by the factory (wallet birth code). */
  readonly accountWasmHash: string;
  /** Canonical base64url credential ID of the wallet's birth primary passkey. */
  readonly primaryCredentialId: string;
  /** Lowercase hex of the 65-byte uncompressed P-256 public key of the birth primary passkey. */
  readonly primaryPublicKeyHex: string;
  /** WebAuthn Relying Party ID under which this device approved the wallet. */
  readonly rpId: string;
}

/**
 * Discovery metadata for one factory-derived wallet candidate returned on
 * `WalletAmbiguousError`.
 */
export interface WalletCandidateSummary {
  readonly contractId: string;
  readonly provenance: "factory";
  readonly factory: string;
  readonly factoryLabel?: string;
  readonly factoryWasmHash: string;
  /** Account WASM hash pinned by the factory (the wallet's immutable birth code). */
  readonly birthWasmHash: string;
  /** Current executable WASM hash of the wallet instance, or undefined if non-WASM. */
  readonly currentWasmHash?: string;
  /** Whether `currentWasmHash` is in the kit's `acceptedWasmHashes`. */
  readonly codeAccepted: boolean;
  /** Lowercase hex of the 65-byte uncompressed P-256 public key that derived this candidate. */
  readonly publicKey: string;
  /** True when the wallet's contract instance entry is archived (`liveUntilLedgerSeq === 0` or `< latestLedger`). */
  readonly archived: boolean;
  /** Last modification ledger of the wallet's instance entry (a display hint, not a creation proof). */
  readonly lastModifiedLedger: number;
}

/**
 * Options for `kit.connectWallet(...)`.
 */
export interface ConnectWalletOptions {
  /** Use specific credential ID */
  credentialId?: string;
  /** Use specific contract ID */
  contractId?: string;
  /** Ignore stored session, always prompt user */
  fresh?: boolean;
  /** Prompt user if no stored session (default: false) */
  prompt?: boolean;
}

/**
 * Represents a stored WebAuthn credential with associated smart account data.
 *
 * The credential ID (rawId) is essential for identifying which passkey to use
 * during authentication. Without it, the passkey cannot be used again.
 */
export interface StoredCredential {
  /** Base64URL encoded credential ID (rawId) - unique identifier for the passkey */
  credentialId: string;

  /** 65-byte secp256r1 uncompressed public key (0x04 prefix + x + y coordinates) */
  publicKey: Uint8Array;

  /** Smart account contract address this credential is associated with */
  contractId: string;

  /** User-friendly name for this passkey */
  nickname?: string;

  /** Unix timestamp when the credential was created */
  createdAt: number;

  /** Unix timestamp when the credential was last used */
  lastUsedAt?: number;

  /** Authenticator transports (how the browser can communicate with the authenticator) */
  transports?: AuthenticatorTransportFuture[];

  /** Device type: 'singleDevice' (security key) or 'multiDevice' (synced passkey) */
  deviceType?: "singleDevice" | "multiDevice";

  /** Whether the passkey is backed up/synced */
  backedUp?: boolean;

  /** Which context rule ID this signer belongs to (if any) */
  contextRuleId?: number;

  /**
   * Whether this was the primary passkey used to deploy the wallet.
   * An omitted value does not prove a secondary association.
   */
  isPrimary?: boolean;

  /**
   * Deployment status:
   * - "pending": Credential created locally, deployment not yet attempted or in progress
   * - "failed": Deployment was attempted but failed
   * - "deployed": Deployment and immutable birth are verified
   * - "occupied": The predicted address exists, but its birth is not verified
   */
  deploymentStatus?: CredentialDeploymentStatus;

  /** Error message if deployment failed */
  deploymentError?: string;

  /** Lowercase WASM hash from the verified creation transaction. */
  birthWasmHash?: string;

  /** Hash of the successful transaction that created the wallet. */
  creationTransactionHash?: string;

  /** Hash returned for the latest deployment submission attempt. */
  deploymentTransactionHash?: string;

  /** Ledger that contains the successful creation transaction. */
  creationLedger?: number;

  /** Hash of the complete immutable constructor argument vector. */
  birthConstructorArgsHash?: string;

  /** A secondary association created from a wallet with verified birth. */
  associationVerified?: boolean;

  /**
   * Scoped factory-mode birth and device approval record.
   * Present only for wallets verified through configured immutable wallet factories;
   * per-wallet `creationTransactionHash` and `creationLedger` are intentionally omitted.
   */
  factoryApproval?: StoredFactoryApproval;
}

// ============================================================================
// Configuration Types
// ============================================================================

/**
 * Configuration for the SmartAccountKit client
 */
export interface SmartAccountConfig {
  /** Stellar RPC URL */
  rpcUrl: string;

  /** Network passphrase (e.g., 'Test SDF Network ; September 2015') */
  networkPassphrase: string;

  /** Smart account WASM hash for deployment */
  accountWasmHash: string;

  /**
   * Current code identities accepted for every wallet connection.
   * Defaults to `[accountWasmHash]`.
   *
   * This check complements immutable birth and live signer verification.
   *
   * A list rather than a single value because a legitimately upgraded account
   * runs different code. Add each accepted hash as upgrades roll out.
   * Every connection checks current code, including local session restores.
   */
  acceptedWasmHashes?: string[];

  /**
   * WASM hashes accepted at immutable wallet birth.
   *
   * This list is more restrictive than `acceptedWasmHashes`. Add only code
   * whose constructor shape this SDK verifies. The default is
   * `[accountWasmHash]`.
   */
  acceptedBirthWasmHashes?: string[];

  /**
   * Authorization digest scheme per account WASM hash (hex).
   *
   * Signers commit to a digest whose format depends on the code a wallet runs.
   * The SDK reads the wallet's current WASM hash before every signature and
   * refuses to sign for a hash it cannot map. Built-in entries cover the
   * canonical deployments; entries here are merged over them.
   *
   * - `legacy-concat`: stellar-contracts builds before the `AuthDigestPreimage`
   *   change (#868).
   * - `preimage-v1`: builds that include it.
   */
  authDigestSchemes?: Record<string, AuthDigestScheme>;

  /**
   * Horizon URL for immutable transaction history after RPC retention expires.
   * Known public networks use the official Horizon service by default.
   * Set `false` to disable the history fallback.
   */
  horizonUrl?: string | false;

  /** Origins accepted during fresh WebAuthn ownership verification. */
  allowedOrigins?: string[];

  /** Deployed WebAuthn verifier contract address */
  webauthnVerifierAddress: string;

  /**
   * Deployed Ed25519 verifier contract address (optional).
   *
   * Required only when using Ed25519 external signers
   * ({@link kit.externalSigners.addEd25519FromSecret}); passkey-only
   * deployments can omit it.
   */
  ed25519VerifierAddress?: string;

  /** Default policy contract addresses (optional) */
  defaultPolicies?: PolicyConfig[];

  /** Transaction timeout in seconds (default: 30) */
  timeoutInSeconds?: number;

  /** Signature expiration in ledgers from current ledger (default: 720 = ~1 hour) */
  signatureExpirationLedgers?: number;

  /** Custom storage adapter for credential persistence */
  storage?: StorageAdapter;

  /**
   * Optional secret key (S...) for a deployer account you control, which then
   * sources and pays for its own deployments.
   *
   * Defaults to a deterministic keypair derived from a fixed, well-known seed
   * (`DEFAULT_DEPLOYER_SEED`), which makes smart-account addresses reproducible
   * across clients from a credential ID alone. The deployer only salts the
   * deploy. A custom deployer can source fees; the shared default cannot.
   *
   * The default deployer's key is public, and every default-configured
   * integrator shares the account. It must not hold value or pay fees.
   * The SDK uses it only to sign the deploy authorization entry.
   * A relayer or channel account supplies the transaction source and fees.
   * Configure a `relayerUrl`, or set your own `deployerSecret`
   * (note: a custom deployer changes the derived contract addresses).
   */
  deployerSecret?: string;

  /**
   * Optional key-value storage for external (wallet) signer connection
   * persistence. Defaults to browser `localStorage` when available. This is
   * separate from the credential {@link StorageAdapter}.
   */
  externalSignerStorage?: WalletStorage;

  /** WebAuthn Relying Party ID (domain) - defaults to current domain */
  rpId?: string;

  /** WebAuthn Relying Party name (displayed to user) */
  rpName?: string;

  /** Custom WebAuthn implementation (for testing) */
  webAuthn?: {
    startRegistration: (options: {
      optionsJSON: PublicKeyCredentialCreationOptionsJSON;
      useAutoRegister?: boolean;
    }) => Promise<RegistrationResponseJSON>;
    startAuthentication: (options: {
      optionsJSON: PublicKeyCredentialRequestOptionsJSON;
      useBrowserAutofill?: boolean;
      verifyBrowserAutofillInput?: boolean;
    }) => Promise<AuthenticationResponseJSON>;
  };

  /** Session expiration time in milliseconds (default: 7 days) */
  sessionExpiryMs?: number;

  /**
   * Optional external wallet adapter for multi-signer support.
   * Use this to integrate external wallets (Freighter, Lobstr, etc.)
   * for delegated signer operations.
   *
   * @example
   * ```typescript
   * import { Networks } from '@stellar/stellar-sdk';
   * import { StellarWalletsKitAdapter } from 'smart-account-kit';
   *
   * const externalWallet = new StellarWalletsKitAdapter({
   *   network: Networks.TESTNET,
   * });
   * await externalWallet.init();
   *
   * const kit = new SmartAccountKit({
   *   // ... other config
   *   externalWallet,
   * });
   * ```
   */
  externalWallet?: ExternalWalletAdapter;

  /**
   * Optional indexer URL for contract discovery.
   * The indexer enables reverse lookups from signer credentials to contracts.
   *
   * If not provided, the default Mercury endpoint is used for known networks
   * (testnet/mainnet). Mercury's read endpoints are public, so discovery works
   * with no token configured. Override this to point at any wire-compatible
   * provider, or set to `false` to disable indexer integration entirely.
   *
   * @example
   * ```typescript
   * const kit = new SmartAccountKit({
   *   // ... other config
   *   indexerUrl: 'https://testnet.mercurydata.app/rest/smart-account-indexer',
   *   indexerAuthToken: 'your-indexer-token',
   * });
   *
   * // Discover all contracts for a credential ID
   * const contracts = await kit.discoverContractsByCredential(credentialId);
   * ```
   */
  indexerUrl?: string | false;

  /**
   * Optional provider token sent to the configured indexer as
   * `Authorization: Bearer <token>`.
   *
   * Not needed for the default Mercury provider (its read endpoints are
   * anonymous); supply one only for a provider that requires it. Browser
   * applications expose this value to end users; never use a privileged token
   * or account credential here.
   */
  indexerAuthToken?: string;

  /**
   * Optional on-chain probing configuration for current context-rule discovery.
   *
   * The SDK still prefers indexer-backed rule ids. When the indexer has not
   * caught up yet, this probe can enumerate a small low-id range directly from
   * the contract so freshly deployed current-version wallets can render their
   * initial rules in UI flows.
   */
  contextRuleProbe?: {
    /** Enable direct low-id probing when indexer-backed discovery is unavailable. Defaults to true. */
    enabled?: boolean;
    /** Highest rule id to probe directly on-chain. Defaults to 8. */
    maxRuleId?: number;
    /** Stop probing after this many consecutive misses. Defaults to 3. */
    maxConsecutiveMisses?: number;
  };

  /**
   * Optional Relayer proxy URL for fee-sponsored transaction submission.
   * When configured, the SDK posts `{ func, auth }` for invokeHostFunction
   * flows and `{ xdr }` for signed transactions, enabling gasless submissions.
   *
   * @example
   * ```typescript
   * const kit = new SmartAccountKit({
   *   // ... other config
   *   relayerUrl: 'https://my-relayer-proxy.example.com',
   * });
   *
   * // Transactions will automatically use the Relayer if configured
   * const result = await kit.signAndSubmit(transaction);
   * ```
   */
  relayerUrl?: string;

  /**
   * Experimental: enable connect-only immutable wallet-factory mode for the
   * listed factory deployments.
   *
   * Each entry explicitly pins `{ address, factoryWasmHash, accountWasmHash }`
   * for an immutable factory storing its pinned account WASM hash as the sole
   * `Symbol("wasm")` instance entry and salting wallets via
   * `sha256(xdr(ScVec([ScVec([External(verifier, pk65 || rawCredId)]), ScMap([])])))`.
   * Verify each factory's own `CreateContractV2` birth transaction once with
   * `verifyFactoryBirth()` before pinning its descriptor.
   *
   * Passing an empty array `[]` throws `ValidationError` (`INVALID_CONFIG`)
   * instead of silently falling back to deployer mode.
   */
  walletFactories?: readonly WalletFactoryConfig[];
}


/**
 * Configuration for policy contracts to include when creating wallets
 */
export interface PolicyConfig {
  /** Policy contract address */
  address: string;

  /**
   * Policy type, used to convert {@link installParams} into the correct ScVal.
   *
   * For the three example policies use the matching type. For `"custom"` (or
   * when omitted), {@link installParams} must already be an `xdr.ScVal`.
   */
  type?: "threshold" | "spending_limit" | "weighted_threshold" | "custom";

  /** Installation parameters for the policy */
  installParams: unknown;
}

// ============================================================================
// Storage Adapter Interface
// ============================================================================

/**
 * Interface for credential storage adapters.
 *
 * Implementations can store credentials in various backends:
 * - IndexedDB (recommended for web apps)
 * - localStorage (simple fallback)
 * - Server/database (for cross-device sync)
 * - Memory (for testing)
 */
export interface StorageAdapter {
  /** Save a new credential or update existing */
  save(credential: StoredCredential): Promise<void>;

  /** Get a credential by its ID */
  get(credentialId: string): Promise<StoredCredential | null>;

  /** Get all credentials for a specific contract */
  getByContract(contractId: string): Promise<StoredCredential[]>;

  /** Get all stored credentials */
  getAll(): Promise<StoredCredential[]>;

  /** Delete a credential by its ID */
  delete(credentialId: string): Promise<void>;

  /** Update credential metadata */
  update(
    credentialId: string,
    updates: Partial<Omit<StoredCredential, "credentialId" | "publicKey">>
  ): Promise<void>;

  /** Clear all stored credentials */
  clear(): Promise<void>;

  // Session management

  /** Save the current session (last connected wallet) */
  saveSession(session: StoredSession): Promise<void>;

  /** Get the stored session (if any) */
  getSession(): Promise<StoredSession | null>;

  /** Clear the stored session */
  clearSession(): Promise<void>;
}

// ============================================================================
// Result Types
// ============================================================================

/**
 * Result of creating a new wallet
 */
export interface CreateWalletResult {
  /** The raw WebAuthn registration response */
  rawResponse: RegistrationResponseJSON;

  /** Base64URL encoded credential ID */
  credentialId: string;

  /** 65-byte secp256r1 public key */
  publicKey: Uint8Array;

  /** Smart account contract address */
  contractId: string;

  /** Signed deployment transaction for a custom deployer. */
  signedTransaction?: string;

  /** Signed auth-entry payload for the shared deployer's relayer-only route. */
  relayerPayload?: {
    func: string;
    auth: string[];
  };
}

/**
 * Result of connecting to an existing wallet
 */
export interface ConnectWalletResult {
  /** Raw WebAuthn authentication response (if authentication was performed) */
  rawResponse?: AuthenticationResponseJSON;

  /** Base64URL encoded credential ID */
  credentialId: string;

  /** Smart account contract address */
  contractId: string;

  /** Stored credential data (if found in storage) */
  credential?: StoredCredential;
}

/**
 * Successful result of a submission operation.
 */
export interface TransactionSuccess {
  success: true;
  /** Transaction hash */
  hash: string;
  /** Ledger the transaction was included in */
  ledger?: number;
}

/**
 * Failed result of a submission operation.
 *
 * Submission methods never throw for expected on-chain/relayer failures; they
 * return this shape with a typed {@link SmartAccountError} (a
 * {@link ContractError} when an on-chain contract code was decoded). All other
 * SDK methods throw typed errors directly.
 */
export interface TransactionFailure {
  success: false;
  /** The typed error describing the failure. Branch on `error.code`. */
  error: SmartAccountError;
  /** Transaction hash, when one was assigned before the failure. */
  hash?: string;
}

/**
 * Result of a submission operation: a discriminated union on `success`.
 */
export type TransactionResult = TransactionSuccess | TransactionFailure;

/**
 * Submission method for transactions
 */
export type SubmissionMethod = "relayer" | "rpc";

/**
 * Resolves the context rule ids that bind an auth entry's digest.
 *
 * Given an auth entry and its index within the transaction, returns the context
 * rule ids to bind into the P27 auth digest.
 */
export type ResolveContextRuleIds = (
  entry: xdr.SorobanAuthorizationEntry,
  index: number
) => number[] | Promise<number[]>;

/**
 * Options controlling how smart-account auth entries are signed.
 */
export interface SignOptions {
  /** Credential ID to sign with (defaults to the connected credential). */
  credentialId?: string;
  /** Signature expiration ledger (defaults to the configured window). */
  expiration?: number;
  /** Override how context rule ids are resolved for each auth entry. */
  resolveContextRuleIds?: ResolveContextRuleIds;
}

/**
 * Options controlling transaction submission.
 */
export interface SubmitOptions {
  /**
   * Force a specific submission method, bypassing the default.
   * "relayer" uses the Relayer proxy (fails if not configured); "rpc" submits
   * directly. Defaults to relayer when configured, else rpc.
   */
  forceMethod?: SubmissionMethod;
}

/**
 * Combined signing + submission options.
 */
export interface SignAndSubmitOptions extends SignOptions, SubmitOptions {}

/**
 * Options for transaction submission.
 *
 * By default, transactions are submitted via Relayer if configured,
 * otherwise directly via RPC.
 */
export interface SubmissionOptions {
  /**
   * Force a specific submission method, bypassing the default.
   *
   * - "relayer": Use Relayer proxy (fails if not configured)
   * - "rpc": Submit directly via RPC (always available)
   *
   * When not specified, uses Relayer if configured, otherwise RPC.
   */
  forceMethod?: SubmissionMethod;
}

// ============================================================================
// External Wallet Adapter Types
// ============================================================================

/**
 * Info about a connected external wallet (e.g., Freighter, Lobstr)
 */
export interface ConnectedWallet {
  /** Stellar G-address of the connected wallet */
  address: string;
  /** Wallet identifier (e.g., 'freighter', 'lobstr') */
  walletId: string;
  /** Human-readable wallet name */
  walletName: string;
}

/**
 * Interface for external wallet adapters.
 *
 * Implementations can integrate with various Stellar wallet extensions:
 * - Stellar Wallets Kit (SWK) - recommended
 * - Freighter directly
 * - Custom wallet integrations
 *
 * @example
 * ```typescript
 * // Using with Stellar Wallets Kit
 * const walletAdapter: ExternalWalletAdapter = {
 *   connect: () => StellarWalletsKit.authModal(),
 *   disconnect: () => StellarWalletsKit.disconnect(),
 *   signAuthEntry: (authEntryXdr, opts) =>
 *     StellarWalletsKit.signAuthEntry(authEntryXdr, opts),
 *   getConnectedWallets: () => connectedWallets,
 *   canSignFor: (address) => connectedWallets.some(w => w.address === address),
 * };
 * ```
 */
export interface ExternalWalletAdapter {
  /**
   * Connect an external wallet (typically shows a modal).
   * @returns The connected wallet info, or null if cancelled
   */
  connect(): Promise<ConnectedWallet | null>;

  /**
   * Disconnect all external wallets
   */
  disconnect(): Promise<void>;

  /**
   * Sign an authorization entry with an external wallet.
   *
   * The auth entry is an XDR-encoded HashIdPreimage that the wallet
   * should sign with Ed25519.
   *
   * @param authEntryXdr - Base64 encoded HashIdPreimage XDR
   * @param opts - Signing options
   * @returns The raw Ed25519 signature as base64
   */
  signAuthEntry(
    authEntryXdr: string,
    opts?: {
      /** Network passphrase for signing */
      networkPassphrase?: string;
      /** Specific address to sign with (if multiple wallets connected) */
      address?: string;
    }
  ): Promise<{ signedAuthEntry: string; signerAddress?: string }>;

  /**
   * Get all currently connected wallets
   */
  getConnectedWallets(): ConnectedWallet[];

  /**
   * Check if a specific address has a connected wallet that can sign for it
   */
  canSignFor(address: string): boolean;

  /**
   * Get wallet info for a specific address
   */
  getWalletForAddress?(address: string): ConnectedWallet | undefined;

  /**
   * Reconnect to a previously connected wallet by ID.
   * Used for restoring connections on page reload.
   * @param walletId - The wallet ID to reconnect to (e.g., 'freighter', 'lobstr')
   * @returns Connected wallet info, or null if reconnection failed
   */
  reconnect?(walletId: string): Promise<ConnectedWallet | null>;
}

// ============================================================================
// Multi-Signer Types
// ============================================================================

/**
 * Represents a signer selected for a multi-signature operation
 */
export interface SelectedSigner {
  /**
   * Signer type: 'passkey' for WebAuthn, 'wallet' for a Delegated external
   * wallet, 'ed25519' for a local Ed25519 External signer.
   */
  type: "passkey" | "wallet" | "ed25519";
  /** Credential ID for passkey signers (base64url encoded) */
  credentialId?: string;
  /** G-address for wallet signers */
  walletAddress?: string;
  /** Hex-encoded 32-byte key data for ed25519 signers */
  ed25519PublicKey?: string;
  /** Human-readable label for display (optional) */
  label?: string;
  /** The original contract Signer object (optional, for advanced use cases) */
  signer?: unknown;
}
