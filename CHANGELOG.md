# Changelog

All reviews in this changelog are internal engineering reviews unless a linked report states otherwise.

## Unreleased

### Breaking changes

- Migrated all remaining public `Buffer` types and outputs to `Uint8Array` and removed the `0.11.x` `toCompatBuffer()` compatibility shim (#48): `EntryAuthDigest` (`signaturePayload`, `authDigest`), `AuthDigestSigner.signAuthDigest`, `Ed25519Signer.publicKey`, `Ed25519Signer.signAuthDigest`, `ExternalSignerManager.signEd25519Digest`, `WebAuthnSigData`, `MemoryStorage`, and builder/kit inputs (`upgrade`, `createExternalSigner`, `createWebAuthnSigner`, `createEd25519Signer`, `createCreateContractContext`, `validateExternalKeySize`). `smart-account-kit` now emits zero `Buffer` references in compiled JS and `.d.ts` declarations (`tsconfig.json` uses `"types": []`).
  - **Migration note:** Custom `AuthDigestSigner` implementations whose `signAuthDigest(authDigest)` previously called `Buffer`-only methods such as `.toString("hex")` or `.equals(...)` must switch to `Uint8Array` helpers (e.g., `xdr.encodeBytes(authDigest, "hex")` from `@stellar/stellar-sdk`); TypeScript method parameter bivariance will not flag a `Buffer` parameter annotation automatically, and `Uint8Array#toString("hex")` returns comma-separated decimal bytes.

### Added

- **Experimental connect-only wallet-factory mode** (`SmartAccountConfig.walletFactories`): connect to smart accounts deployed by immutable 2-arg `(signers, policies)` factory contracts (storing their pinned 32-byte account WASM hash as the sole `Symbol("wasm")` instance entry) without an indexer or per-wallet creation-tx lookup. Uses `@noble/curves/nist.js` (`@noble/curves` `^2.5.0`) for audited P-256 public-key recovery with WebCrypto re-verification. See [`docs/security-wallet-factories.md`](./docs/security-wallet-factories.md).
  - New exports: `deriveFactoryWalletAddress`, `verifyFactoryBirth`, `WalletFactoryError`, `WalletNotFoundError`, `SmartAccountErrorCode.WALLET_FACTORY_UNVERIFIED`, and types `WalletFactoryConfig`, `StoredFactoryApproval`, `WalletCandidateSummary`, `ConnectWalletOptions`, `DerivedFactoryWallet`, `FactoryBirthFailure`, `FactoryBirthResult`.
  - New optional fields on `StoredSession` (`provenanceMode`, `networkId`) and `StoredCredential` (`factoryApproval`). Custom `StorageAdapter` implementations must round-trip these fields to preserve silent restore and mode isolation.

### Fixed

- `CredentialManager.sync()` and `delete()` no longer treat RPC transport/network errors as on-chain contract absence, preventing accidental deletion of deployed credentials during RPC outages.
- `SignerManager.addPasskey()` now assembles the `add_signer` transaction before persisting the new credential locally.

## 0.11.1 — 2026-12-09

This release keeps `smart-account-kit-bindings@0.6.0` unchanged.

### Fixed

- `resolveAuthDigestScheme` now enforces `acceptedWasmHashes` before looking up the authorization digest scheme during signing, throwing `WalletCodeNotAcceptedError` if the wallet's live executable is not an accepted WASM hash (including non-WASM executables, which previously threw `AuthDigestSchemeError`). Passing an explicit internal `authDigestScheme` override skips this live check.
- `connectWithCredentials` now always verifies a supplied WebAuthn `proof` (including for locally approved credentials on `connectWallet({ prompt: true })` or `{ fresh: true }`), requiring `rpId` and `allowedOrigins` whenever a fresh assertion is verified.
- `decodeContractError` now passes through existing `ContractError` instances, and `connectWithCredentials` maps missing context rules (`Error(Contract, #3000)` / `ContextRuleNotFound`) to `WalletOwnershipError` so expired or removed rules end silent restore cleanly with `null`.
- Failed or expired silent session restores now clear matching in-memory connection state (`kit.isConnected = false`) and emit `walletDisconnected`.
- `connectWithCredentials` now persists the credential and session before updating in-memory state and emitting `walletConnected`, and rebuilds `StoredCredential` cleanly when switching wallets while preserving `deploymentTransactionHash` and `lastUsedAt` for pending rows (`contractId: ""`).
- `verifyAssertionClaims` and `authenticateCredential` now guard malformed JSON `"null"` `clientDataJSON`, check `type === "public-key"`, cap pre-decode payload lengths, wrap `crypto.subtle.verify` errors, and verify `rawId` byte-equivalence with `id` (preserving padded base64url and standard base64 `rawId` values from custom adapters).
- `SignerManager.addPasskey` now prefers the currently connected credential when looking up a verified credential for the wallet.
- `MemoryStorage` now avoids assuming a global `Buffer` when deep-cloning stored credentials.
- Removed all unguarded `Buffer` globals and the CommonJS `base64url` dependency across the SDK, replacing internal byte/hex/UTF-8/base64url operations with runtime-neutral `Uint8Array` helpers so `smart-account-kit` works in browsers without a `Buffer` polyfill (#43, #46). Public APIs that declare `Buffer` in 0.11.x still return `Buffer` instances when `globalThis.Buffer` is present and fall back to `Uint8Array` when absent. Removed the workaround `Buffer` polyfill from `indexer/demo`, and added a `Buffer`-free smoke check plus static `dist/**/*.js` scan to `scripts/verify-esm.mjs`.

### Chore

- Bumped workspace `ws` overrides (`7.5.14` and `8.23.1`) for `GHSA-37g9-w4hg-h9qr` and documented the scoped optional-peer `zod` audit ignore (`GHSA-mrhx-c7xc-m3w5`, #35) in `SECURITY.md` (#44).

## 0.11.0 — 2026-11-27

This release ships alongside `smart-account-kit-bindings@0.6.0`. Redeploy the relayer proxy to get
its changes; the proxy does not ship in the npm package.

### Breaking changes

- Migrated `smart-account-kit`, `smart-account-kit-bindings`, `relayer-proxy`, `demo`, and `indexer/demo` to `@stellar/stellar-sdk` `^17.4.0` (#34). All XDR values now use `@stellar/js-xdr` v5 discriminated unions (`.type`, readonly property accessors, `toXdr`/`fromXdr`) and `Uint8Array` byte returns. Kept `@stellar/stellar-sdk` in `dependencies` (not `peerDependencies`) so SDK 17 apps share a single copy cleanly while preserving the base64 XDR auth-entry boundary from #31.
- Raised `engines.node` to `>=22.12.0` to match `@stellar/stellar-sdk` 17.
- Regenerated `smart-account-kit-bindings` (`0.6.0`) with `@stellar/stellar-sdk`'s `stellar-contract-bindings-typescript` generator (native `Uint8Array` types, `peerDependencies: { "@stellar/stellar-sdk": "^17.4.0" }`, `Option<u32>` as `number | null`, void methods returning `AssembledTransaction<void>`).
- `computeEntryAuthDigest` and `buildSignaturePayload` no longer mutate the caller's `xdr.SorobanAuthorizationEntry` in place (XDR v5 credentials are immutable).
- Updated `@openzeppelin/relayer-plugin-channels` to `^0.21.1` in `relayer-proxy` and tightened `@creit-tech/stellar-wallets-kit` optional peer range to `>=2.6.0 <3.0.0` (using `2.6.0` in dev/demo).

### Added

- CAP-84 muxed contract address (`W…`) support for transfer recipients in `kit.transfer()`, `kit.multiSigners.transfer()`, `validateAddress(..., { allowMuxed: true })`, and `demo` (#34). Non-muxed contexts (`tokenContract`, verifiers, policy keys, delegated signers) continue to reject `W…` addresses.

### Fixed

- `LocalStorageAdapter` now namespaces saved sessions by `storageKey` (`smart-account-kit:session:<storageKey>`) instead of sharing a global key across custom adapters (#36, #38). The default adapter keeps the legacy `smart-account-kit:session` key; apps already using a custom `storageKey` will perform a one-time reconnect on upgrade. `clear()` now guards undefined `localStorage` in SSR environments, and reserved session key prefixes are rejected in the constructor.
- `verifyWalletBirth` now converts unexpected XDR envelope and deployer-address decode failures into typed `WalletBirthResult` failures (`invalid_candidate` / `deployer_mismatch`) so malformed history responses fail closed instead of escaping silent session restore.
- `connectWithCredentials` now requires `credential.contractId === contractId` before treating a stored credential as locally approved.
- `connectWallet` now honors `fresh: true` even when `credentialId` or `contractId` is supplied, enforces `requireUserVerification: true` during fresh WebAuthn ownership verification, and scopes `authenticateCredential` with `allowCredentials` for the expected passkey.
- `compactSignature` now rejects negative ASN.1 DER integers and non-minimal leading `0x00` padding.

### Chore

- Removed the unused `deploy:production` script from `relayer-proxy/package.json` to match the testnet-only relayer proxy policy.

## 0.10.0 — 2026-10-26

This release keeps `smart-account-kit-bindings@0.5.0` unchanged. Redeploy the relayer proxy to get
its changes; the proxy does not ship in the npm package. See #29 for the review and audit notes.

### Breaking changes

- The kit now needs `@stellar/stellar-sdk` `^16.4.1`. 16.4.0 adds the protocol 30 XDR, and 16.4.1
  fixes an axios advisory.
- `@stellar/stellar-sdk` is no longer a peer dependency. The kit installs its own 16.x copy. Before,
  pnpm linked an app's SDK 17 into the kit, and every kit call failed. An app on SDK 16 should use
  `^16.4.1`, so that the app and the kit share one copy. An app on an older 16.x gets a second copy
  without a warning, and TypeScript then rejects SDK objects that the app passes to the kit. Check
  with `npm ls @stellar/stellar-sdk` or `pnpm why @stellar/stellar-sdk`.
- `ReturnType<typeof signAuthEntryWithSigners>` and `ReturnType<SmartAccountKit["signAuthEntry"]>`
  now resolve to `string | xdr.SorobanAuthorizationEntry`. Calls with an object or an `any` value
  keep the old return type.
- The signing paths throw `ValidationError` (`INVALID_INPUT`) for an address type that the SDK
  cannot convert, such as a CAP-84 muxed contract address (`W…`). Before, they threw a plain
  `Error`.

### Added

- Apps on Stellar SDK 17 can use the kit. `signAuthEntry`, `signAuthEntryWithSigners`, and
  `computeEntryAuthDigest` accept a base64 `SorobanAuthorizationEntry` XDR string. A string input
  returns a string. The kit also re-decodes an auth entry object from another SDK copy. The string
  must be canonical base64. See "Using the kit from an app on Stellar SDK 17" in the README.
- Custom policy `installParams` can be an `xdr.ScVal` from another `@stellar/stellar-sdk` copy. The
  kit re-decodes it through its bytes.
- The new `AuthEntryInput` type.

### Security

- The relayer proxy simulates signed `xdr` deployments before it reads the API key. It refuses a
  failed or restore-needed simulation (400) and a fee above the ceiling (413). It also compares
  the declared Soroban data with the simulation: the footprint must cover every simulated key, and
  the declared resource fee must be at most `2 * minResourceFee + 10000` stroops. The proxy does
  not compare instruction or byte counts, because they change between simulations.
  `MAX_TOTAL_FEE_STROOPS` and the rate limits still bound the loss from an envelope that declares
  too little.
- The relayer proxy refuses a deployment whose verifier or policy keys are not contract addresses
  (403). An `xdr` deployment must have exactly one source-account auth entry that matches the
  operation. With SDK 16.4.1, these inputs could carry CAP-84 muxed contract addresses that the
  constructor rejects on chain after the sponsor pays.
- The relayer proxy returns 403, not 500, for an unsupported address type. A sponsored token
  transfer must come from a contract (403). Before, a `G…` source got a 503 that clients could
  retry forever.

## 0.9.1 — 2026-10-25

This release keeps `smart-account-kit-bindings@0.5.0` unchanged.

### Security

- Add the relayer proxy `ALLOWED_DEPLOY_WASM_HASHES` setting. It lists the account builds that a
  sponsored deployment may install. An empty or omitted value uses `ALLOWED_ACCOUNT_WASM_HASHES`.
  The default allows only the stellar-accounts v0.8.0 build (`c514d35e…`), so the proxy no longer
  sponsors new `1b5f4534…` wallets. Wallets on `1b5f4534…` and `203e2970…` keep fee sponsorship.
- Fix the relayer proxy `ALLOWED_ORIGINS` default. The hosted demo runs at
  `https://smart-account-kit.pages.dev`, not `https://smart-account-kit-demo.pages.dev`.

### Fixed

- The relayer proxy failed every Channels submission with `Unsupported cache mode: default`.
  axios 1.20 sets that fetch cache mode, and the Workers runtime rejects it. The proxy now sets
  the Channels client cache mode to `no-store`.
- `fundWallet()` now submits through RPC by default, also when a relayer is configured. The
  temporary Friendbot account pays its own fee. The relayer proxy sponsors only calls from
  allowlisted wallets, so it refused this transfer. Pass `forceMethod` to override.
- The relayer proxy refused every wallet call and direct token transfer with
  `Only address-bound V2 wallet credentials are allowed`. RPC simulation returns V1 address
  credentials for smart accounts, and the SDK signs them as returned. The proxy now accepts V1
  and V2 address credentials for wallet auth. It still refuses source-account and delegated
  credentials. The wallet's `__check_auth` verifies the signature on chain in both cases.

## 0.9.0 — 2026-10-25

### Security

- Restrict direct relayer transfers to Stellar Asset Contracts or custom tokens in `ALLOWED_TOKEN_CONTRACT_IDS`.
  Require exactly one matching authorization entry from an allowlisted wallet.
  Reject transfers when RPC cannot verify the token contract.
  Operators that sponsor custom SEP-41 token transfers must list those tokens in
  `ALLOWED_TOKEN_CONTRACT_IDS`.

### Breaking security changes

- `signAuthEntry` and `signAuthEntryWithSigners` require caller-selected `contextRuleIds`, also for
  partially signed entries. They no longer read the rule IDs from a supplied AuthPayload. A dApp
  could pre-fill those IDs to select an uncapped rule and bypass a spending-limit policy.
- Every signing path refuses an entry whose existing AuthPayload rule IDs differ from the selected
  rules, before it signs.
- Admin signing methods refuse a raw `upgrade` call unless the target WASM hash is in
  `acceptedWasmHashes` and has a known authorization digest scheme, the same rule as `kit.upgrade()`.
- `MultiSignerManager` dependencies now require `acceptedWasmHashes` and `authDigestSchemes`.
  Code that constructs the manager directly must pass both.
- `signers.addDelegated` accepts only G-addresses, matching `createDelegatedSigner`.
- Reject a Delegated signer that is the wallet itself in `rules.add`, `signers.addDelegated`, and
  `signers.addBatch`, and refuse to sign an admin transaction that adds one, mirroring
  stellar-accounts `SelfDelegatedSigner` (#3018). Wallets running `1b5f4534…` do not enforce it
  on-chain
  ([GHSA-jpg9-m7w4-c7wc](https://github.com/OpenZeppelin/stellar-contracts/security/advisories/GHSA-jpg9-m7w4-c7wc)).
- Reject every Delegated signer that is a contract (C-address) in `rules.add`,
  `signers.addBatch`, and admin transactions. A Delegated contract signer allows mutual and
  caller delegation, and wallets running `1b5f4534…` have no on-chain guard against either.
- Signing fails closed with `AuthDigestSchemeError` when the wallet runs code that is not in the
  digest scheme table. Wallets on a self-built account WASM must add their hash with the
  `authDigestSchemes` option.
- The regenerated bindings add a `CreateContractExternalRef` case to `ContextRuleType`. An
  exhaustive `switch` over it must handle the new case.
- `kit.upgrade()` refuses a target that is missing from `acceptedWasmHashes` or has no known
  authorization digest scheme, and wallet deployment refuses an `accountWasmHash` without one.
- `computeEntryAuthDigest` takes a required digest scheme and also returns the delegated
  `__check_auth` arguments.

### Added

- Support the stellar-accounts v0.8.0 `AuthDigestPreimage` digest (`preimage-v1`) next to the
  deployed `legacy-concat` digest. The SDK picks the scheme from the wallet's current WASM hash
  before every signature.
- Add the `authDigestSchemes` config option. Built-in entries cover `1b5f4534…` and
  stellar-accounts v0.7.3 (`203e2970…`) as `legacy-concat`, and v0.8.0 (`c514d35e…`) as
  `preimage-v1`.
- Support `CreateContractExternalRef(owner, tag)` context rules for CAP-85 executable-reference
  deployments, with `createCreateContractExternalRefContext` and display formatting.
- `signAuthEntryWithSigners()`: sign one authorization entry with local
  `AuthDigestSigner`s (for example `Ed25519Signer`) and return it without
  submitting. It needs no browser, passkey, connected kit, or RPC. It refuses
  smart-account mutations and binds `contextRuleIds` into the auth digest. The caller passes the
  wallet's `authDigestScheme`, because the helper does not read chain state.
  Closes [#13](https://github.com/stellar/smart-account-kit/issues/13).
- Decode contract errors `DelegatedSignerIsContextContract` (#3017) and `SelfDelegatedSigner`
  (#3018).

### Maintenance

- Regenerate the bindings from the stellar-accounts v0.8.0 account build (`c514d35e…`) and
  release them as `smart-account-kit-bindings@0.5.0`.
- Add the stellar-accounts v0.7.3 and v0.8.0 deployment manifest
  ([`docs/deployments-stellar-accounts-0.8-2026-10-25.md`](docs/deployments-stellar-accounts-0.8-2026-10-25.md)).
  It records the build hashes, the testnet and mainnet deployments, and the testnet rehearsal.
- Deploy the v0.8.0 threshold, weighted-threshold, and spending-limit policies to testnet and
  mainnet. The 1e513890 policies cannot install on `CreateContractExternalRef` rules. The
  verifiers do not change.
- The demo and the indexer demo now default to the v0.8.0 account build (`c514d35e…`) and the
  v0.8.0 testnet policies.
- The demo accepts all three account builds as current wallet code. It accepts only wallets born
  on `1b5f4534…` or `c514d35e…`. It keeps its IndexedDB store name, so saved credentials stay
  visible.
- The demo and the indexer demo read the 1e513890 policies that earlier rules use. The demo does
  not offer them for new rules. The indexer demo also reads the v0.8.0 mainnet policies.
- The relayer proxy `ALLOWED_ACCOUNT_WASM_HASHES` default lists `c514d35e…`, `203e2970…`, and
  `1b5f4534…`. This one list controls wallet calls and sponsored deployments. Upgraded wallets
  keep fee sponsorship.
- The README recommends `c514d35e…` and the v0.8.0 policies for new wallets. It shows how to keep
  `1b5f4534…` wallets in `acceptedWasmHashes` and `acceptedBirthWasmHashes`.

## 0.8.0 — 2026-09-08

### Breaking security changes

- Require `@stellar/stellar-sdk@^16.3.0` across the SDK, bindings, demos, and relayer proxy.
- Require `@creit-tech/stellar-wallets-kit` below `2.6.0` while the kit targets Stellar SDK 16.
- Require WebAuthn user verification for registration and every authentication ceremony.
- Require the browser to return `response.publicKey` during passkey registration.
- Make generic signing methods reject smart-account execution, upgrades, and configuration changes.
- Add `signAdmin()`, `signAndSubmitAdmin()`, and `multiSigners.adminOperation()` for account mutations.
- Bind each admin authorization root to the exact transaction host function before signing.
- Reject public JavaScript attempts to inject internal signer or admin authorization options.
- Require explicit relayer success responses and valid 32-byte transaction hashes.

### Fixed

- Sort constructor policy maps and signer maps with Soroban host ordering.
- Report invalid policy addresses through the typed validation error path.
- Report foreign smart-account authorization entries through the typed validation error path.
- Decode `CreateContract` and `CreateContractV2` authorization contexts with SDK 16 accessors.
- Reject malformed or off-curve WebAuthn public keys instead of slicing invalid attestation data.
- Reject the shared deterministic deployer as a delegated signer.
- Preserve existing authorization expiry values and clamp generated values to `u32`.
- Add a total transaction-fee limit to the relayer proxy.
- Validate missing-account messages before the relayer uses Friendbot.
- Allow required SDK client headers in relayer CORS preflight responses.
- Remove a polynomial-time trailing-slash expression from the relayer client.

### Maintenance

- Update the demo, test runner, build tools, wallet kit, relayer tools, and patched transitive dependencies.
- Add dependency-audit and binding-parity checks to CI.
- Pin every CI action to an immutable commit.
- Update README examples to use the dedicated admin signing methods.
- Remove the obsolete relayer lockfile after adding the relayer to the root workspace.
- Add the relayer proxy's portable Worker type check to CI.
- Configure secret scanning to recognize public Stellar contract addresses and
  published verifier WASM hashes without hiding private-key formats.

## 0.7.1 — 2026-09-08

- Added typed schema-2 incomplete reasons and the historical signer-data label.
- Matched collision validation to derived and non-derived candidate coexistence.
- Kept `smart-account-kit-bindings@0.4.0` unchanged.
- Kept the contracts and deployed services unchanged.

## 0.7.0 — 2026-09-04

This release changes the SDK, demos, documentation, and relayer proxy.
It does not change or deploy smart contracts.
It keeps `smart-account-kit-bindings@0.4.0` unchanged.
See the [v0.7.0 migration guide](docs/migration-v0.7.0.md) before updating.

### Breaking security changes

- `connectWallet` now rejects every wallet without verified immutable birth,
  accepted current code, and one exact live signer.
- Fresh-device connections require a complete schema-2 indexer response.
  The SDK rejects legacy credential lookup responses.
- Stored sessions no longer bypass current-code, birth, or signer checks.
  The SDK clears a session that cannot pass those checks.
- `acceptedWasmHashes` now applies to every connection, including stored sessions.
  Add each approved current upgrade hash before this release.
- Fresh-device recovery accepts only the immutable primary passkey.
  A verified local secondary association remains usable on the same device.
- `credentials.sync()` no longer treats address occupancy as a successful deployment.
  It retains the record with the `occupied` status.
- `credentials.getPending()` now includes `occupied` records.
- Successful deployments remain in credential storage with verified birth metadata.
- The relayer deployment endpoint now rejects constructors outside the SDK shape.
  It requires one External signer and a credential-derived salt.

### Added

- Added a private vulnerability-reporting policy without publishing issue details.
- Included the security policy in future SDK package artifacts.
- Added immutable wallet-birth verification before every untrusted connection.
- Added fresh WebAuthn ownership checks and exact live-signer matching.
- Required an accepted WebAuthn origin for every fresh ownership proof.
- Retained confirmed birth metadata instead of deleting deployed credentials.
- Changed credential sync so address occupancy never counts as deployment.
- Added the fail-closed schema-2 indexer response contract.
- Removed demo fallback and automatic connection for unverified candidates.
- Verified the confirmed deployment envelope before trusting relayer results.
- Retained known transaction hashes for pending deployment submissions.
- Added relayer constructor-shape checks as deployment-spam protection.
- Added `WalletProvenanceError`, `WalletOwnershipError`, and `WalletAmbiguousError`.
- Added typed schema-2 wallet candidate responses to the public indexer API.
- Added an indexer-ledger freshness check before candidate selection.

### Fixed

- Rejected malformed DER ECDSA signatures before compact-signature conversion.
- Rejected expired context rules during connection and signer discovery.
- Removed stale demo statements about derived-address fallback and direct-RPC shared deployments.
- Removed automatic candidate selection from the standalone indexer demo.
- Removed internal deployment labels and temporary provider incidents from public deployment records.
- Cleaned `dist` before builds and excluded test helpers from npm package contents.
- Removed a deprecated Vite dependency-optimization option from the demo build.

### Migration

- Deploy the schema-2 credential lookup response before enabling fresh-device recovery.
- Configure `acceptedWasmHashes` with every approved current wallet implementation.
- Keep `acceptedBirthWasmHashes` limited to constructor-compatible wallet implementations.
- Expect legacy local records to remain disconnected until birth verification succeeds.
- Update interfaces that assume successful sync deletes a credential record.

## 0.6.2 — 2026-08-19

- Improved browser compatibility for authorization nonce generation.
  Nonce encoding now uses `DataView` without Buffer BigInt accessors.
- Hardened the indexer demo rendering for external metadata.
- Added an explicit security status and mainnet value warning.
- Reduced unnecessary security implementation details in public documentation and comments.
- Released `smart-account-kit-bindings@0.4.0` with the same security status.
  This release requires `@stellar/stellar-sdk` version `16.0.0` or later.

## 0.6.1 — 2026-08-19

- Hardened connection handling for predicted wallet addresses.
  Pending and failed deployment predictions remain disconnected until deployment confirmation.
  Confirm a manual submission before you call `connectWallet()`.

## 0.6.0 — 2026-08-04

- **Added code identity checks to the connection path.**
  `connectWithCredentials` checks untrusted addresses against
  `acceptedWasmHashes`. This option defaults to `[accountWasmHash]`.

  **Breaking for one case:** connecting to an account running code that is not on
  the allowlist, from an untrusted path, now throws `WalletCodeNotAcceptedError`
  instead of succeeding. Accounts resolved from trusted local storage are **not**
  checked, so returning users with legitimately upgraded accounts are unaffected.
  If you have upgraded accounts reachable by derivation or discovery, list their
  hashes in `acceptedWasmHashes`.

  See [`docs/security-deterministic-deployer.md`](./docs/security-deterministic-deployer.md).

## 0.5.2 — 2026-08-04

- **Fixed contract error handling.** Contract failures now produce documented
  typed errors instead of continuing as return values. Transport failures still
  propagate unchanged.

## 0.5.1 — 2026-08-04

- **Fixed secondary passkey association storage.** Connection and synchronization
  now preserve confirmed wallet mappings. Pending-credential cleanup remains
  unchanged.

## 0.5.0 — 2026-08-03

- **Breaking: the shared deployer is sign-only.** `createWallet()` and
  `credentials.deploy()` now return `relayerPayload: { func, auth }` for the
  shared default deployer; `signedTransaction` is optional and is returned only
  for custom `deployerSecret` deployments. The shared deployer signs the
  CreateContractV2 authorization entry and never supplies a transaction source,
  sequence, or fee. *Building* that payload requires no relayer — with
  `autoSubmit: false` you get `{ func, auth }` and may submit it through any
  funded source you control. *Submitting* through the SDK's own auto-submit path
  requires a configured relayer and never falls back to RPC. Remove
  `forceMethod: "rpc"` from shared-deployer flows; no config re-enables a
  direct-RPC shared deployment.
- **Token transfers are signed as direct token invocations** (`transfer` and
  `multiSigners.transfer`) instead of being wrapped in the account's
  `execute`, so `CallContract` rules scoped to the token (and their policies,
  e.g. spending limits) now match and enforce on transfers. Rules scoped to
  the account's own address no longer match transfers; `Default` rules are
  unaffected. New `buildDirectTokenTransfer` export for clients that build
  transfer authorizations themselves, and `transfer` now accepts a
  `resolveContextRuleIds` override like `multiSigners.transfer`.
- **Context-rule auto-resolution prefers a rule scoped to the invoked contract
  over a `Default` fallback** when both match the selected signers. Before
  this change, automatic resolution could select the `Default` rule instead.
  The new selection keeps scoped policies active.

## 0.4.2 — 2026-07-11

SDK usage review: the kit now leans on `@stellar/stellar-sdk` primitives where
it previously re-implemented them.

**Compatibility:** the `@stellar/stellar-sdk` peer requirement is now
`>=16.0.0` (was `>=15.1.0`). The kit targets Protocol 27 smart accounts, which
pre-16 SDKs cannot express (no V2 address credentials, no P27 auth preimages) —
the runtime feature-detection shims that papered over older SDKs are removed.
No other breaking changes.

- **Uses stellar-sdk primitives** instead of local re-implementations: auth
  preimages call the SDK's `buildAuthorizationEntryPreimage` directly (the
  manual fallback and Protocol 27 credential-shim casts are deleted), deployer
  signing uses `contract.basicNodeSigner`, `buildI128ScVal` delegates to
  `nativeToScVal`, and `BASE_FEE` is re-exported from the SDK (the local copy
  in `constants.ts` is removed; it remains importable from the package root).
- **Builder address validation is checksum-verified via `StrKey`.**
  `createDelegatedSigner`, `createExternalSigner`, and
  `createCallContractContext` previously accepted any 56-character
  `G...`/`C...` string, including ones with corrupted checksums. Error message
  text changed accordingly.

## 0.4.1 — 2026-07-11

Packaging fix plus a post-release API-surface review. No breaking changes.

- **Fixed: the published package was unimportable from Node's native ESM loader.**
  `tsconfig` used `moduleResolution: "bundler"`, so `tsc` emitted extensionless
  relative imports (`from "./kit"`) that Node rejects with
  `ERR_UNSUPPORTED_DIR_IMPORT`. `0.4.0` therefore worked only under a bundler
  (Vite/webpack/esbuild) and crashed for any plain Node consumer (backends,
  scripts, tests) — a gap the Vite-based demo e2e never exercised. The build now
  targets `NodeNext` with explicit `.js` import extensions, and a Node-ESM import
  smoke test (`scripts/verify-esm.mjs`) runs as part of `pnpm build` so this
  cannot regress. Also added a `base64url` interop shim (`src/base64url.ts`) for
  the CommonJS package under NodeNext.
- **Verified the OpenZeppelin Relayer Channels integration live** on both testnet
  and mainnet (fee-bump and `func`+`auth` submission modes). In every case the
  relayer's channel account paid the fee and our accounts paid zero — previously
  only covered by a mocked unit test.
- **Added missing entry-point exports** that `0.4.0`'s docs promised but did not
  ship: type exports `SignOptions`, `SubmitOptions`, `SignAndSubmitOptions`,
  `ResolveContextRuleIds`, `SpendingLimitData`, `SpendingEntry`; value exports
  `signerToScVal`, `parseSignerScVal`, `buildI128ScVal`, `signFeePayer`,
  `resimulateAndAssemble`.
- **`kit.convertPolicyParams` return type tightened** from `unknown` to
  `xdr.ScVal` (runtime behavior unchanged), and its stale JSDoc ("returns the
  original params if conversion fails") corrected — it throws `ValidationError`.
- **`kit.buildPoliciesScVal` throws `WalletNotConnectedError`** when
  disconnected instead of a plain `Error` (same message).
- **`fundWallet`'s temp-account auth nonce is cryptographically random**
  (shared `randomAuthEntryNonce` helper) instead of `Date.now()`, matching the
  delegated-auth nonce fix from `0.4.0`.
- **Docs:** README `TransactionFailure` examples no longer reference the removed
  `result.code`; migration-guide corrections (bindings byte-identical to
  `0.3.0`, `@internal` Ed25519 helpers, residual plain-`Error` guard paths,
  minor logging changes, removed reference-worker REST endpoints without a
  Mercury equivalent).

## 0.4.0 — 2026-07-10

Ground-up review and overhaul against the OpenZeppelin smart account contracts
([`stellar-contracts@1e513890`](https://github.com/OpenZeppelin/stellar-contracts/commit/1e513890ecf79833c9d6e7ef38a9358001c0b111),
the exact commit behind the Protocol 27 deployments). Breaking release; see
[`docs/migration-v0.4.0.md`](docs/migration-v0.4.0.md) for the complete
migration guide.

### SDK (`smart-account-kit@0.4.0`)

- **Full contract parity.** Every smart-account entry point is now wrapped:
  `kit.rules.count()`, `kit.signers.addBatch()`, `kit.signers.idOf()`,
  `kit.policies.idOf()`, and `kit.upgrade()`. `kit.wallet` remains as a raw
  escape hatch, but nothing is intentionally unwrapped anymore.
- **Typed policy clients.** `kit.policyClients` exposes threshold,
  weighted-threshold, and spending-limit clients with live getters
  (simulation) and setters routed through the account's `execute()` flow. The
  embedded base64 spec blobs are gone; conversion goes through the bindings
  spec.
- **Ed25519 signers end-to-end.** New `Ed25519Signer` signs the auth digest
  with a local keypair against the deployed Ed25519 verifier; configurable via
  `ed25519VerifierAddress`.
- **One signing pipeline.** The passkey, multi-signer, and funding flows share
  a single auth-digest/signature core
  (`auth_digest = sha256(signature_payload || context_rule_ids.to_xdr())`),
  eliminating three divergent implementations.
- **Unified error model.** Everything throws typed errors except submission
  methods, which return a discriminated `TransactionResult`. Contract failure
  codes (3000–3016 smart account, 3110–3119 WebAuthn, 3200–3227 policies) are
  decoded into `ContractError` with enum names.
- **Constructor policies.** `defaultPolicies` is now honored — new wallets can
  deploy with policies installed via constructor args.
- **Client-side limit validation.** `MAX_SIGNERS=15`, `MAX_POLICIES=5`,
  `MAX_NAME_SIZE=20` bytes, `MAX_EXTERNAL_KEY_SIZE=256` enforced before
  submission with clear errors.
- **Config additions.** `deployerSecret`, `externalSignerStorage`,
  `ed25519VerifierAddress`; probe defaults single-sourced; indexer URL
  resolution via `IndexerClient.forNetwork`.
- **Dead code removed** across the SDK; test suite grew from 117 to 325+ tests
  with every runtime module covered, including auth-digest and WebAuthn
  signature vectors.

### Review follow-up fixes

A verified code-review pass over the release branch. See
[`docs/migration-v0.4.0.md`](docs/migration-v0.4.0.md#review-follow-up-fixes) for
details and upgrade notes.

- **Host-order `ScMap` sort.** Signer maps (weighted-threshold params and the
  auth-payload signer map) sort by the Soroban host's key order (element-wise
  byte comparison), not the length-major XDR encoding — fixing occasional
  `InvalidInput` rejections for two same-verifier signers with different-length
  key data.
- **`kit.credentials.deploy()` honors policies** (`options.policies ??
  config.defaultPolicies`), matching `createWallet`; previously it silently
  deployed with no constructor policies.
- **Constructor policies validate before the passkey ceremony** in
  `createWallet`, so bad configs no longer orphan a created passkey.
- **`TransactionFailure.code` removed** — branch on `result.error.code`.
- **Policy params accept numeric strings** for u32/i128 fields, matching the
  spec; out-of-range/non-numeric strings throw.
- **Custom policy conversion hard-fails** instead of shipping a `Void` ScVal.
- **Wallet cancellation heuristic narrowed** to specific user-action phrases, so
  extension crashes / allowlist rejections surface as errors instead of being
  swallowed as a silent `null`.
- **`fundWallet()`** guards on the exact testnet passphrase (Futurenet no longer
  slips through) and reads the temp account's real native balance instead of a
  fabricated 10,000 XLM default.
- **Update-path validation** (`updateName`/`updateExpiration`), an optional
  `existingSignerCount` pre-check on `addBatch`, cryptographically random
  delegated auth nonces, a loud warning when an unsignable Ed25519 signer is
  dropped, and reduced redundant context-rule enumeration on signing/connect.

### Bindings (`smart-account-kit-bindings@0.3.0`)

- Regenerated from the canonical deployed testnet WASM
  (`1b5f4534…`); `pnpm verify:bindings` now checks the checked-in bindings
  against that hash and fails on drift. `build.sh` no longer silently sources
  a stale local `demo/.env`.

### Indexer & relayer proxy

- **Mercury is now the default indexer.** `DEFAULT_INDEXER_URLS` (and
  `IndexerClient.forNetwork`) resolve to Mercury's hosted `smart-account-indexer`
  REST service — testnet `https://testnet.mercurydata.app/rest/smart-account-indexer`,
  mainnet `https://mainnet.mercurydata.app/rest/smart-account-indexer`. Mercury's
  read endpoints are public and cover live + historical activity for every
  smart-account-kit contract (global backfill, no per-contract catch-up), so
  discovery works **zero-config with no token**. `indexerAuthToken` is now
  optional (gated/admin operations or a provider that requires it).
- **Self-hosted indexer stack removed.** The bespoke Goldsky Turbo pipeline
  (`indexer/goldsky/`) and the reference Cloudflare Worker (`indexer/handler/`,
  including its optional bearer-token gate) are gone — too expensive to operate,
  and Mercury indexes the same events as a managed service. The prior stack
  remains in git history. `indexer/demo/` stays and now targets Mercury.
- **Relayer proxy moved to the repo top level** (`relayer-proxy/`, was
  `indexer/relayer-proxy/`), reflecting that transaction submission is a distinct
  concern from indexing. It keeps its first test suite (22 tests), submit-path
  dedup, and docs for `/fee-usage` and `/status`, plus a new standalone README.

### Demo

- Rebuilt on the new API: `App.tsx` decomposed into hooks + panels, rule
  builder modularized, Ed25519 signer flows, live policy inspection/editing
  via the typed policy clients, batch signer add, and an advanced upgrade
  path. The indexer demo reads policy state through the same clients.
