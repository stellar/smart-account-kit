# Wallet-factory connect mode (experimental)

This document defines the security model, configuration contract, and operational rules for connecting to smart accounts deployed by an immutable factory contract via `SmartAccountConfig.walletFactories`.

## Status and scope

> **Experimental.** This mode targets existing immutable 2-arg `(signers, policies)` constructor-args factories that store their pinned 32-byte account WASM hash as the sole `Symbol("wasm")` instance entry and derive child wallet addresses with:
>
> ```text
> signer = ScVec([ScSymbol("External"), ScAddress(webauthnVerifierAddress), ScBytes(pubkey65 || rawCredId)])
> args   = ScVec([ScVec([signer]), ScMap([])])
> salt   = SHA256(args.toXdr())
> id     = contractId(factory, salt, networkPassphrase)
> ```
>
> OpenZeppelin's `v0.8.0` and `main` example factories (`examples/multisig-smart-account/factory/`) use a different storage key (`DataKey::AccountWasmHash`) and salt tuple (`(signers, policies, salt: u32)` or `(name, signers, policies, salt: u32)`) and are **not** supported by this profile. Factory mode may evolve or adopt a separate forward profile in a future release.

Wallet-factory mode is **connect-only**:

- `kit.createWallet()` and `kit.credentials.deploy()` fail fast with `ValidationError` (`INVALID_CONFIG`) before opening a passkey prompt.
- `defaultPolicies` must be empty; v1 verifies empty constructor policies (`ScMap([])`) only.
- `webauthnVerifierAddress` must be a valid Soroban contract address (`C...`).
- At most 16 factories may be configured per `SmartAccountKit` instance.

## Trust root and required configuration

Each entry in `walletFactories` must explicitly pin the factory address, the audited immutable factory WASM hash, and the factory's pinned 32-byte account birth WASM hash:

```typescript
import { Networks } from "@stellar/stellar-sdk";
import { SmartAccountKit } from "smart-account-kit";

const kit = new SmartAccountKit({
  rpcUrl: "https://mainnet.sorobanrpc.com",
  networkPassphrase: Networks.PUBLIC,
  // Still required at the top level to seed the default accepted hash lists.
  // When configuring multiple factories, list every factory's birth account
  // WASM hash in `acceptedBirthWasmHashes`, while keeping `acceptedWasmHashes`
  // restricted to builds you currently allow to execute (a wallet born on a
  // retired hash can still connect after upgrading to an accepted live hash).
  accountWasmHash: "<current-account-wasm-hash>",
  acceptedWasmHashes: [
    "<current-account-wasm-hash>",
  ],
  acceptedBirthWasmHashes: [
    "<current-account-wasm-hash>",
    "<legacy-birth-account-wasm-hash>",
  ],
  webauthnVerifierAddress: "<webauthn-verifier-contract-id>",
  rpId: "app.example.com",
  allowedOrigins: ["https://app.example.com"],
  walletFactories: [
    {
      address: "<factory-contract-id>",
      factoryWasmHash: "<audited-immutable-factory-wasm-hash>",
      accountWasmHash: "<legacy-birth-account-wasm-hash>",
      label: "Primary factory",
    },
  ],
});
```

Why both `factoryWasmHash` and `accountWasmHash` are required:

1. **Factory instance storage alone proves nothing.** A malicious or mutable factory can store an accepted account WASM hash under `Symbol("wasm")` while deploying arbitrary code or pre-seeding wallets with extra signers.
2. **Runtime birth checks cannot rely on historical RPC/Horizon transactions.** Public Stellar RPC endpoints retain ~7 days of transaction history and SDF-hosted Horizon retains ~1 year and is approaching end-of-life. End-user logins therefore check live factory code identity and sole `Symbol("wasm")` storage against the app's pins in a single `getLedgerEntries` batch.
3. **One-time birth verification closes the retrofitted-factory risk.** Because an upgradeable factory could pre-seed wallets and later upgrade itself to an immutable factory WASM, run `verifyFactoryBirth()` once when onboarding a factory and save the verified output before pinning it in your app config.

## Creating a wallet (app-owned deploy flow)

Because factory mode is connect-only, your application owns passkey creation and calling the factory's `deploy` method:

1. Create a passkey with `const cred = await kit.credentials.create({ nickname })` (or your own WebAuthn registration).
2. Optionally predict the deterministic address with `deriveFactoryWalletAddress({ factory, networkPassphrase, webauthnVerifierAddress, publicKey: cred.publicKey, credentialId: cred.credentialId })`.
3. Submit your factory contract's `deploy(signers, policies)` transaction with `[External(webauthnVerifierAddress, pubkey65 || rawCredentialId)]` and empty policies `Map([])`.
4. After the deployment confirms on-chain, connect with `await kit.connectWallet({ credentialId: cred.credentialId })`.

## One-time factory birth verification (operator / CI)

Run this check once per factory when onboarding it (and keep the verified record). RPC typically retains ~7 days of transactions and SDF Horizon retains ~1 year; verifying a factory older than Horizon's window requires a full-history archive endpoint:

```javascript
import { Horizon, Networks, rpc } from "@stellar/stellar-sdk";
import { verifyFactoryBirth } from "smart-account-kit";

const result = await verifyFactoryBirth(
  {
    rpc: new rpc.Server("https://mainnet.sorobanrpc.com"),
    history: new Horizon.Server("https://horizon.stellar.org"),
    networkPassphrase: Networks.PUBLIC,
    acceptedFactoryWasmHashes: ["<audited-immutable-factory-wasm-hash>"],
    acceptedBirthWasmHashes: ["<birth-account-wasm-hash>"],
  },
  {
    factory: "<factory-contract-id>",
    creationTransactionHash: "<64-hex-create-contract-v2-tx-hash>",
  }
);

if (!result.ok) {
  throw new Error(`${result.reason}: ${result.detail}`);
}
console.log(result);
```

`verifyFactoryBirth()` queries RPC (falling back to Horizon when configured), verifies `rpc.getNetwork().passphrase` when `rpc` is provided, confirms a single top-level `CreateContractV2` operation created `factory` with an accepted immutable factory WASM hash and a single 32-byte account WASM constructor argument, and—when `rpc` is configured—confirms live RPC state still matches birth (`liveVerified: true`; history-only verification returns `liveVerified: false` while still cryptographically binding `networkPassphrase` via the transaction hash and contract ID derivation). It never accepts unconfirmed caller-supplied transaction envelopes.

## Runtime verification flow and RPC calls

### Cold connect (`connectWallet({ fresh: true })` or `{ prompt: true }`)

- **`connectWallet({ fresh: true })`** performs **no storage or RPC awaits before `startAuthentication()`**, making it safe to call directly inside Safari/WebKit user gesture handlers (`click` / `touchend`).
- **`connectWallet({ prompt: true })`** attempts silent session restore first (awaiting storage and, if a session exists, RPC verification) before prompting WebAuthn. If the remembered primary wallet fails live ownership, code, or provenance checks after prompting, `{ prompt: true }` falls through to full discovery across all configured factories so the user is not trapped out of another healthy wallet owned by the same passkey.
- **`connectWallet({ credentialId })` and `connectWallet({ contractId, credentialId })`** connect with **zero passkey prompts** when a valid local approval already exists on the device (even if the session expired), matching deployer mode. Pass `fresh: true` to require a fresh passkey assertion.

During cold discovery after WebAuthn authentication:

1. Verifies WebAuthn assertion claims (`challenge`, `rpId`, `allowedOrigins`, `UV`, `rawId` byte-equivalence, canonical base64url `credentialId` of `1..191` bytes).
2. Recovers the candidate secp256r1 uncompressed public key(s) from the assertion signature (or uses the verified cached registration key when present, falling back to recovery if stale) and self-checks every recovered key with WebCrypto.
3. Derives candidate contract addresses across all configured factories and sends **1 `getLedgerEntries` RPC call** containing every active factory instance key and every derived candidate wallet instance key.
4. Verifies each factory's executable WASM hash (`factoryWasmHash`, rejecting SAC and CAP-85 external refs) and sole `Symbol("wasm")` entry (`accountWasmHash`).
5. On a unique match: checks `acceptedWasmHashes`, runs **1 `simulateTransaction` call** (`get_context_rule(0)`, plus ID-hydration reads on older account builds that omit `signer_ids`/`policy_ids`) to verify the passkey is an exact live signer on an unexpired rule (compared against `Math.max(batchLedger, simLedger)`), persists the credential and factory-scoped session, and connects.
6. On a factory or wallet miss, performs a lazy `getNetwork()` passphrase check (cached after first success) so wrong-network RPC endpoints report `INVALID_CONFIG` instead of a silent miss.

### Ambiguity resolution (`WalletAmbiguousError`)

If a passkey matches deployed wallets across more than one configured factory (for example, across factory upgrades or if a third party front-ran a second factory with the same passkey), `connectWallet()` throws `WalletAmbiguousError` with frozen, detached `contractIds`, `credentialId`, and `candidates` (`WalletCandidateSummary[]`).

> **Important:** Because a passkey's public key and credential ID are public on-chain in context rule 0, deploying a wallet for an existing passkey on a second configured factory is permissionless. **Whenever you configure more than one factory in `walletFactories`, your application must handle `WalletAmbiguousError` with a wallet picker**; otherwise a third party can cause cold connects to fail until the user picks a wallet.

Note: `WalletAmbiguousError` is thrown before per-candidate `get_context_rule(0)` ownership checks, so `candidates` can include a wallet whose rule 0 later rotated away from the passkey. Reconnecting to the chosen candidate on a cold device requires a **second passkey prompt**; after that first connect, the device remembers the choice for silent restore.

```typescript
try {
  await kit.connectWallet({ prompt: true });
} catch (error) {
  if (error instanceof WalletAmbiguousError) {
    const chosen = await showWalletPicker(error.candidates);
    // Triggers a targeted second passkey prompt on a cold device.
    await kit.connectWallet({
      contractId: chosen.contractId,
      credentialId: error.credentialId,
    });
  }
}
```

If you only have the chosen `contractId`, `kit.connectWallet({ contractId })` is also supported (attempts silent restore for that contract first, otherwise prompts WebAuthn and narrows discovery to that single factory derivation).

### Silent restore (`connectWallet()`)

Silent restore checks that the stored session matches `provenanceMode === "factory"` and the active `networkPassphrase`, re-derives the contract ID from the stored `factoryApproval` against the current kit configuration (`rpId`, `walletFactories`, `acceptedBirthWasmHashes`, `webauthnVerifierAddress`), fetches `[factoryKey, walletKey]` in **1 `getLedgerEntries` call**, verifies the factory pins and wallet `acceptedWasmHashes`, and runs **1 `simulateTransaction` call** (plus ID-hydration reads on older account builds that omit `signer_ids`/`policy_ids`) to confirm the live context rule.

- If the stored wallet fails ownership, code, or provenance checks, silent restore clears the session, resets matching in-memory connection state (`walletDisconnected`), and returns `null`.
- Malformed RPC responses and **`WalletFactoryError`** (missing or pin-mismatched factory configuration) propagate without wiping valid stored sessions so misconfigurations fail loudly rather than silently logging users out.

## Operational notes

- **Custom `StorageAdapter` requirements:** Custom storage adapters **must** round-trip `session.provenanceMode`, `session.networkId`, and `credential.factoryApproval`. Dropping those fields causes silent restore to ignore saved factory sessions and return `null`.
- **Archived factories and wallets (CAP-62):** Soroban RPC returns archived contract instances intact with `liveUntilLedgerSeq: 0` (or `< latestLedger`), and read-only `simulateTransaction(get_context_rule(0))` succeeds directly on archived smart accounts under CAP-62 (state-mutating transactions still require restoration). Factory mode accepts archived factories and allows discovering/connecting archived wallets (`candidate.archived === true`). Note that factories that only extend their own TTL inside `deploy()` will eventually archive once deployments move to a newer factory.
- **Post-connect reads and `indexerUrl: false`:** Factory connect does not require an indexer. If you set `indexerUrl: false`, post-connect `kit.rules.list()` / `kit.rules.getAll(type)` and signing-time rule discovery fall back to bounded on-chain probing (`contextRuleProbe`).
- **Secondary passkeys:** Adding a secondary passkey via `kit.signers.addPasskey()` persists the wallet's `factoryApproval` locally so the secondary passkey can restore and reconnect on the same device. Fresh-device recovery remains primary-passkey only.
- **Storage isolation:** Deployer-mode and factory-mode sessions are tagged with `provenanceMode` and `networkId` so silent restore and `kit.disconnect()` ignore sessions from another mode or network, and `kit.connectWallet()`, `kit.credentials.sync()`, and `kit.credentials.delete()` never corrupt, overwrite, or delete verified deployed credentials belonging to the opposite mode. Note that built-in `LocalStorageAdapter` and `IndexedDBStorage` store a single session slot per storage namespace (so a successful connect replaces the active session slot) and credentials are keyed by `credentialId` without a `networkId` field; if your app runs deployer and factory (or multi-network) kits simultaneously, pass separate storage prefixes/databases per mode and network.
