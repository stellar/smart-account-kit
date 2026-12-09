/**
 * One-time operator / CI helper to verify a wallet-factory contract's own
 * immutable `CreateContractV2` birth transaction before pinning its descriptor
 * in `SmartAccountConfig.walletFactories`.
 */

import {
  Address,
  FeeBumpTransaction,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import type { Horizon } from "@stellar/stellar-sdk";
import { Api, type Server } from "@stellar/stellar-sdk/rpc";
import { normalizeHashHex } from "../utils.js";
import {
  decodeBatchInstanceEntries,
  extractFactoryAccountWasmHash,
  instanceLedgerKey,
  serializeXdrBase64,
} from "./wallet-factory.js";
import { contractIdFromCreateV2 } from "./wallet-provenance.js";

export type FactoryBirthFailure =
  | "invalid_input"
  | "network_mismatch"
  | "transaction_not_found"
  | "transaction_failed"
  | "transaction_hash_mismatch"
  | "ledger_mismatch"
  | "contract_not_created"
  | "ambiguous_creation"
  | "factory_wasm_mismatch"
  | "constructor_mismatch"
  | "account_wasm_not_accepted"
  | "live_state_mismatch";

export type FactoryBirthResult =
  | {
      readonly ok: true;
      readonly factory: string;
      readonly factoryWasmHash: string;
      readonly accountWasmHash: string;
      readonly creationTransactionHash: string;
      readonly creationLedger: number;
      readonly deployer: string;
      readonly liveVerified: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: FactoryBirthFailure;
      readonly detail: string;
    };

/**
 * Verify a factory contract's immutable `CreateContractV2` birth transaction
 * against confirmed RPC and/or Horizon history (never unconfirmed caller-supplied
 * envelopes) and optionally confirm live RPC state matches birth.
 *
 * Closes the retrofitted-factory attack (a contract born mutable that later
 * upgraded itself into an immutable factory WASM) without coupling end-user
 * logins to RPC or Horizon retention windows.
 */
export async function verifyFactoryBirth(
  deps: {
    rpc?: Pick<Server, "getTransaction" | "getLedgerEntries"> &
      Partial<Pick<Server, "getNetwork">>;
    history?: Pick<Horizon.Server, "transactions">;
    networkPassphrase: string;
    /** Expected audited immutable factory WASM hash(es) (32-byte hex). */
    acceptedFactoryWasmHashes: readonly string[];
    /** Expected account WASM hash(es) (32-byte hex). */
    acceptedBirthWasmHashes: readonly string[];
  },
  claim: {
    factory: string;
    creationTransactionHash: string;
    /** Optional expected creation ledger to assert against confirmed history. */
    expectedCreationLedger?: number;
  }
): Promise<FactoryBirthResult> {
  const fail = (reason: FactoryBirthFailure, detail: string): FactoryBirthResult => ({
    ok: false,
    reason,
    detail,
  });

  if (!deps.rpc && !deps.history) {
    return fail("invalid_input", "At least one of rpc or history is required");
  }
  if (!StrKey.isValidContract(claim.factory)) {
    return fail("invalid_input", "factory must be a valid contract address (C...)");
  }
  const txHash = normalizeHashHex(claim.creationTransactionHash);
  if (!txHash) {
    return fail("invalid_input", "creationTransactionHash must be a 32-byte hex hash");
  }
  if (
    claim.expectedCreationLedger !== undefined &&
    (!Number.isSafeInteger(claim.expectedCreationLedger) ||
      claim.expectedCreationLedger < 1)
  ) {
    return fail(
      "invalid_input",
      "expectedCreationLedger must be a positive safe integer"
    );
  }

  const acceptedFactoryHashes = new Set<string>();
  for (const h of deps.acceptedFactoryWasmHashes) {
    const normalized = normalizeHashHex(h);
    if (!normalized) {
      return fail(
        "invalid_input",
        `acceptedFactoryWasmHashes entry is not a 32-byte hex hash: "${h}"`
      );
    }
    acceptedFactoryHashes.add(normalized);
  }
  if (acceptedFactoryHashes.size === 0) {
    return fail(
      "invalid_input",
      "acceptedFactoryWasmHashes must contain at least one 32-byte hex hash"
    );
  }

  const acceptedAccountHashes = new Set<string>();
  for (const h of deps.acceptedBirthWasmHashes) {
    const normalized = normalizeHashHex(h);
    if (!normalized) {
      return fail(
        "invalid_input",
        `acceptedBirthWasmHashes entry is not a 32-byte hex hash: "${h}"`
      );
    }
    acceptedAccountHashes.add(normalized);
  }
  if (acceptedAccountHashes.size === 0) {
    return fail(
      "invalid_input",
      "acceptedBirthWasmHashes must contain at least one 32-byte hex hash"
    );
  }

  // Verify RPC network identity eagerly when RPC is configured so Horizon/RPC
  // network mismatches cannot produce a false positive.
  if (deps.rpc && typeof deps.rpc.getNetwork === "function") {
    let network: { passphrase: string };
    try {
      network = await deps.rpc.getNetwork();
    } catch (error) {
      return fail(
        "live_state_mismatch",
        `RPC getNetwork failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    if (network.passphrase !== deps.networkPassphrase) {
      return fail(
        "network_mismatch",
        `RPC passphrase "${network.passphrase}" does not match expected "${deps.networkPassphrase}"`
      );
    }
  }

  let envelopeXdr: string | xdr.TransactionEnvelope | undefined;
  let creationLedger: number | undefined;
  let found = false;

  if (deps.rpc) {
    try {
      const rpcTx = await deps.rpc.getTransaction(txHash);
      if (rpcTx.status === Api.GetTransactionStatus.SUCCESS) {
        envelopeXdr = rpcTx.envelopeXdr;
        creationLedger = rpcTx.ledger;
        found = true;
      } else if (rpcTx.status === Api.GetTransactionStatus.FAILED) {
        return fail("transaction_failed", "the factory creation transaction failed on-chain");
      }
    } catch (error) {
      // Fall back to history if configured; otherwise surface the lookup failure.
      if (!deps.history) {
        return fail(
          "transaction_not_found",
          `RPC getTransaction failed: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  }

  if (!found && deps.history) {
    try {
      const historical = await deps.history
        .transactions()
        .transaction(txHash)
        .call();
      if (!historical.successful) {
        return fail(
          "transaction_failed",
          "the historical factory creation transaction failed"
        );
      }
      if (historical.hash.toLowerCase() !== txHash) {
        return fail(
          "transaction_hash_mismatch",
          "the history service returned a different transaction hash"
        );
      }
      envelopeXdr = historical.envelope_xdr;
      creationLedger = historical.ledger_attr;
      found = true;
    } catch (error) {
      const status =
        typeof error === "object" && error !== null && "response" in error
          ? (error as { response?: { status?: number } }).response?.status
          : undefined;
      if (status !== 404) {
        return fail(
          "transaction_not_found",
          `Horizon transaction lookup failed: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  }

  if (!found || envelopeXdr === undefined) {
    return fail(
      "transaction_not_found",
      "the factory creation transaction is unavailable from RPC and history"
    );
  }
  if (
    typeof creationLedger !== "number" ||
    !Number.isSafeInteger(creationLedger) ||
    creationLedger < 1
  ) {
    return fail(
      "ledger_mismatch",
      "the history/RPC response returned a malformed creation ledger"
    );
  }
  if (
    claim.expectedCreationLedger !== undefined &&
    creationLedger !== claim.expectedCreationLedger
  ) {
    return fail(
      "ledger_mismatch",
      `creation ledger ${creationLedger} does not equal expected ${claim.expectedCreationLedger}`
    );
  }

  let parsed: ReturnType<typeof TransactionBuilder.fromXdr>;
  try {
    const envelopeBase64 =
      typeof envelopeXdr === "string"
        ? envelopeXdr
        : serializeXdrBase64(envelopeXdr);
    if (!envelopeBase64) {
      return fail(
        "invalid_input",
        "the factory creation transaction envelope could not be decoded"
      );
    }
    parsed = TransactionBuilder.fromXdr(envelopeBase64, deps.networkPassphrase);
  } catch {
    return fail("invalid_input", "the factory creation transaction envelope could not be decoded");
  }
  if (xdr.encodeBytes(parsed.hash(), "hex") !== txHash) {
    return fail(
      "transaction_hash_mismatch",
      "the decoded transaction envelope hash does not match creationTransactionHash"
    );
  }

  const transaction =
    parsed instanceof FeeBumpTransaction ? parsed.innerTransaction : parsed;

  const matches: xdr.CreateContractArgsV2[] = [];
  for (const op of transaction.operations) {
    if (
      op.type !== "invokeHostFunction" ||
      op.func.type !== "hostFunctionTypeCreateContractV2"
    ) {
      continue;
    }
    const create = op.func.createContractV2;
    let derivedId: string | undefined;
    try {
      derivedId = contractIdFromCreateV2(deps.networkPassphrase, create);
    } catch {
      continue;
    }
    if (derivedId === claim.factory) {
      matches.push(create);
    }
  }

  if (matches.length === 0) {
    return fail(
      "contract_not_created",
      "the transaction did not directly create the factory contract via CreateContractV2"
    );
  }
  if (matches.length > 1) {
    return fail(
      "ambiguous_creation",
      "the transaction contains multiple matching CreateContractV2 operations"
    );
  }

  const create = matches[0]!;
  if (create.contractIdPreimage.type !== "contractIdPreimageFromAddress") {
    return fail(
      "contract_not_created",
      "the factory creation did not use a fromAddress preimage"
    );
  }
  const deployer = Address.fromScAddress(
    create.contractIdPreimage.fromAddress.address
  ).toString();

  if (create.executable.type !== "contractExecutableWasm") {
    return fail(
      "factory_wasm_mismatch",
      "the factory creation executable is not a direct WASM hash"
    );
  }
  const factoryWasmHash = xdr.encodeBytes(
    create.executable.wasmHash.toBytes(),
    "hex"
  );
  if (!acceptedFactoryHashes.has(factoryWasmHash)) {
    return fail(
      "factory_wasm_mismatch",
      `factory birth WASM ${factoryWasmHash} is not in acceptedFactoryWasmHashes`
    );
  }

  const args = create.constructorArgs;
  if (args.length !== 1 || args[0]?.type !== "scvBytes") {
    return fail(
      "constructor_mismatch",
      "the factory constructor must take exactly one 32-byte ScBytes account WASM hash argument"
    );
  }
  const argBytes = args[0].bytes.toBytes();
  if (argBytes.length !== 32) {
    return fail(
      "constructor_mismatch",
      `the factory constructor argument must be 32 bytes (got ${argBytes.length})`
    );
  }
  const accountWasmHash = xdr.encodeBytes(argBytes, "hex");
  if (!acceptedAccountHashes.has(accountWasmHash)) {
    return fail(
      "account_wasm_not_accepted",
      `factory constructor account WASM ${accountWasmHash} is not in acceptedBirthWasmHashes`
    );
  }

  let liveVerified = false;
  if (deps.rpc) {
    try {
      const key = instanceLedgerKey(claim.factory);
      const expectedKeys = new Map([[key.toXdr("base64"), claim.factory]]);
      const batch = await deps.rpc.getLedgerEntries(key);
      const { entries } = decodeBatchInstanceEntries(batch, expectedKeys);
      const live = entries.get(claim.factory);
      if (!live) {
        return fail(
          "live_state_mismatch",
          "the factory contract instance was not found on RPC"
        );
      }
      if (live.executableWasmHash !== factoryWasmHash) {
        return fail(
          "live_state_mismatch",
          `live factory WASM ${live.executableWasmHash ?? "non-wasm"} does not match birth WASM ${factoryWasmHash}`
        );
      }
      const liveAccountWasm = extractFactoryAccountWasmHash(
        claim.factory,
        live.instance
      );
      if (liveAccountWasm !== accountWasmHash) {
        return fail(
          "live_state_mismatch",
          `live factory pinned account WASM ${liveAccountWasm} does not match birth constructor arg ${accountWasmHash}`
        );
      }
      liveVerified = true;
    } catch (error) {
      return fail(
        "live_state_mismatch",
        error instanceof Error ? error.message : "live factory verification failed"
      );
    }
  }

  return {
    ok: true,
    factory: claim.factory,
    factoryWasmHash,
    accountWasmHash,
    creationTransactionHash: txHash,
    creationLedger,
    deployer,
    liveVerified,
  };
}
