import { afterEach, describe, expect, it, vi } from "vitest";
const { assembleTransactionMock } = vi.hoisted(() => ({
  assembleTransactionMock: vi.fn(),
}));
const { resolveContextRuleIdsForEntryMock } = vi.hoisted(() => ({
  resolveContextRuleIdsForEntryMock: vi.fn(),
}));
const { buildDirectTokenTransferMock } = vi.hoisted(() => ({
  buildDirectTokenTransferMock: vi.fn(),
}));

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stellar/stellar-sdk")>();
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      assembleTransaction: assembleTransactionMock,
    },
  };
});

vi.mock("../kit/context-rules", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../kit/context-rules")>();
  return {
    ...actual,
    resolveContextRuleIdsForEntry: resolveContextRuleIdsForEntryMock,
  };
});

vi.mock("../kit/tx-ops", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../kit/tx-ops")>();
  return {
    ...actual,
    buildDirectTokenTransfer: buildDirectTokenTransferMock,
  };
});

import { Account, Address, Keypair, Operation, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type { Signer as ContractSigner } from "smart-account-kit-bindings";
import { MultiSignerManager } from "./multi-signer-manager";
import { resolveContextRuleIdsForEntry } from "../kit/context-rules";
import {
  getAddressCredentials,
  readAuthPayload,
  withUpdatedAddressCredentials,
  writeAuthPayload,
} from "../kit/auth-payload";
import {
  makeAccount,
  makeAddressAuthEntry,
  makeContract,
  makeDelegatedSigner,
  makeExternalSigner,
} from "./test-utils";
import { signersEqual } from "../signer-utils";
import { computeEntryAuthDigest } from "../signers";
import { AUTH_DIGEST_SCHEMES, buildAuthDigestSchemeTable, type AuthDigestScheme } from "../kit/auth-digest-scheme";
import {
  AuthDigestSchemeError,
  SignerNotFoundError,
  ValidationError,
  SmartAccountErrorCode,
} from "../errors";

const NETWORK = "Test SDF Network ; September 2015";

function makeDeps() {
  const externalSigners = {
    canSignFor: vi.fn(),
    signAuthEntry: vi.fn(),
    canSignEd25519: vi.fn().mockReturnValue(false),
    signEd25519Digest: vi.fn(),
  };

  const deps = {
    getContractId: vi.fn().mockReturnValue(makeContract(99)),
    isConnected: vi.fn().mockReturnValue(true),
    getRules: vi.fn(),
    requireWallet: vi.fn(() => ({ wallet: {} })),
    externalSigners,
    rpc: {
      getLatestLedger: vi.fn(),
      getAccount: vi.fn(),
      simulateTransaction: vi.fn(),
    } as any,
    networkPassphrase: "Test SDF Network ; September 2015",
    timeoutInSeconds: 30,
    deployerKeypair: Keypair.fromRawEd25519Seed(Buffer.alloc(32, 5)),
    deployerPublicKey: Keypair.fromRawEd25519Seed(Buffer.alloc(32, 5)).publicKey(),
    signAuthEntry: vi.fn(),
    resolveAuthDigestScheme: vi.fn().mockResolvedValue("preimage-v1"),
    acceptedWasmHashes: ["ab".repeat(32), "cd".repeat(32)],
    authDigestSchemes: buildAuthDigestSchemeTable({ ["ab".repeat(32)]: "preimage-v1" }),
    sendAndPoll: vi.fn(),
    hasSourceAccountAuth: vi.fn().mockReturnValue(false),
    shouldUseFeeSponsoring: vi.fn().mockReturnValue(false),
  };

  return deps;
}

function makeBuiltTransaction(auth: xdr.SorobanAuthorizationEntry[] = []) {
  return new TransactionBuilder(new Account(makeAccount(77), "1"), {
    fee: "100",
    networkPassphrase: "Test SDF Network ; September 2015",
  })
    .addOperation(
      Operation.invokeHostFunction({
        func: xdr.HostFunction.hostFunctionTypeInvokeContract(
          new xdr.InvokeContractArgs({
            contractAddress: Address.fromString(makeContract(31)).toScAddress(),
            functionName: "ping",
            args: [],
          })
        ),
        auth,
      })
    )
    .setTimeout(30)
    .build();
}

function makeWalletMutation(
  contractId: string,
  functionName = "add_signer",
  args: xdr.ScVal[] = []
): {
  hostFunction: xdr.HostFunction;
  authEntry: xdr.SorobanAuthorizationEntry;
} {
  const invokeArgs = new xdr.InvokeContractArgs({
    contractAddress: Address.fromString(contractId).toScAddress(),
    functionName,
    args,
  });
  return {
    hostFunction: xdr.HostFunction.hostFunctionTypeInvokeContract(invokeArgs),
    authEntry: new xdr.SorobanAuthorizationEntry({
      credentials: makeAddressAuthEntry(contractId).credentials,
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function:
          xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
            invokeArgs
          ),
        subInvocations: [],
      }),
    }),
  };
}

describe("MultiSignerManager", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    assembleTransactionMock.mockReset();
    resolveContextRuleIdsForEntryMock.mockReset();
    buildDirectTokenTransferMock.mockReset();
  });

  it("returns no signers when disconnected and deduplicates connected signers", async () => {
    const deps = makeDeps();
    deps.isConnected.mockReturnValue(false);
    const manager = new MultiSignerManager(deps);

    await expect(manager.getAvailableSigners()).resolves.toEqual([]);
    expect(deps.getRules).not.toHaveBeenCalled();

    deps.isConnected.mockReturnValue(true);
    const signerA = makeDelegatedSigner(1);
    const signerB = makeExternalSigner(2, 3, 4);
    deps.getRules.mockResolvedValue([
      { signers: [signerA, signerB] },
      { signers: [signerA] },
    ]);

    await expect(manager.getAvailableSigners()).resolves.toEqual([signerA, signerB]);
    expect(deps.getRules).toHaveBeenCalledWith({
      tag: "Default",
      values: undefined,
    });
  });

  it("builds selected signers from the active passkey and connected delegated wallets", () => {
    const deps = makeDeps();
    const manager = new MultiSignerManager(deps);
    const passkeySigner = makeExternalSigner(1, 2, 3);
    const otherPasskeySigner = makeExternalSigner(4, 5, 6);
    const delegatedSigner = makeDelegatedSigner(7);
    deps.externalSigners.canSignFor.mockImplementation((address: string) => address === makeAccount(7));

    const selected = manager.buildSelectedSigners(
      [passkeySigner, otherPasskeySigner, delegatedSigner],
      Buffer.alloc(20, 3).toString("base64url")
    );

    expect(selected).toEqual([
      {
        signer: passkeySigner,
        type: "passkey",
        credentialId: Buffer.alloc(20, 3).toString("base64url"),
      },
      {
        signer: delegatedSigner,
        type: "wallet",
        walletAddress: makeAccount(7),
      },
    ]);
  });

  it("selects ed25519 external signers when a matching local key is held", () => {
    const deps = makeDeps();
    const manager = new MultiSignerManager(deps);
    const keyData = Buffer.alloc(32, 9);
    const ed25519Signer: ContractSigner = {
      tag: "External",
      values: [makeContract(5), keyData],
    };
    deps.externalSigners.canSignEd25519.mockImplementation((k: Buffer) =>
      Buffer.from(k).equals(keyData)
    );

    const selected = manager.buildSelectedSigners([ed25519Signer], null);

    expect(selected).toEqual([
      {
        signer: ed25519Signer,
        type: "ed25519",
        ed25519PublicKey: keyData.toString("hex"),
      },
    ]);
  });

  it("ignores ed25519-shaped signers with no matching local key", () => {
    const deps = makeDeps();
    const manager = new MultiSignerManager(deps);
    const ed25519Signer: ContractSigner = {
      tag: "External",
      values: [makeContract(5), Buffer.alloc(32, 9)],
    };
    // canSignEd25519 defaults to false in the fake.
    expect(manager.buildSelectedSigners([ed25519Signer], null)).toEqual([]);
  });

  it("treats ed25519 signers as needing the multi-signer flow", () => {
    const deps = makeDeps();
    const manager = new MultiSignerManager(deps);
    const ed25519Signer: ContractSigner = {
      tag: "External",
      values: [makeContract(5), Buffer.alloc(32, 9)],
    };
    expect(manager.needsMultiSigner([ed25519Signer])).toBe(true);
  });

  it("detects when multi-signer flows are needed", () => {
    const deps = makeDeps();
    const manager = new MultiSignerManager(deps);
    const delegated = makeDelegatedSigner(1);
    const external = makeExternalSigner(2, 3, 4);

    expect(manager.needsMultiSigner([external])).toBe(false);
    expect(manager.needsMultiSigner([delegated])).toBe(true);
    expect(manager.needsMultiSigner([external, delegated])).toBe(true);
  });

  it("submits auth-less operations through sendAndPoll", async () => {
    const deps = makeDeps();
    deps.shouldUseFeeSponsoring.mockReturnValue(true);
    deps.sendAndPoll.mockResolvedValue({ success: true, hash: "tx-1" });
    const manager = new MultiSignerManager(deps);
    const assembledTx = {
      built: makeBuiltTransaction(),
      signAndSend: vi.fn().mockResolvedValue({
        status: "SUCCESS",
        hash: "tx-1",
      }),
    } as any;

    const result = await manager.operation(assembledTx, [], { forceMethod: "rpc" });

    expect(assembledTx.signAndSend).not.toHaveBeenCalled();
    expect(deps.sendAndPoll).toHaveBeenCalledTimes(1);
    expect(deps.sendAndPoll).toHaveBeenCalledWith(expect.anything(), { forceMethod: "rpc" });
    expect(result).toEqual({
      success: true,
      hash: "tx-1",
    });
  });

  it("builds multi-signer transfers with on-chain token decimals", async () => {
    const deps = makeDeps();
    const { xdr: sdkXdr } = await import("@stellar/stellar-sdk");
    deps.rpc.simulateTransaction.mockResolvedValue({
      result: { retval: sdkXdr.ScVal.scvU32(6) },
    });
    const assembledTx = {
      built: makeBuiltTransaction([makeAddressAuthEntry(makeContract(99))]),
    } as any;
    buildDirectTokenTransferMock.mockResolvedValue(assembledTx);
    const manager = new MultiSignerManager(deps);
    const selectedSigners = [makeDelegatedSigner(1)];
    const operation = vi
      .spyOn(manager, "operation")
      .mockResolvedValue({ success: true, hash: "transfer-hash" });

    const result = await manager.transfer(
      makeContract(11),
      makeAccount(2),
      1,
      selectedSigners,
      { onLog: vi.fn() }
    );

    // Six-decimal token: 1 unit resolves to 1_000_000 raw, not 10_000_000.
    expect(buildDirectTokenTransferMock).toHaveBeenCalledWith(
      deps,
      makeContract(11),
      makeContract(99),
      makeAccount(2),
      1_000_000n
    );
    expect(operation).toHaveBeenCalledTimes(1);
    expect(operation).toHaveBeenCalledWith(
      assembledTx,
      selectedSigners,
      expect.objectContaining({ onLog: expect.any(Function) })
    );
    expect(result).toEqual({ success: true, hash: "transfer-hash" });
  });

  it("returns failedTransaction when decimals lookup fails", async () => {
    const deps = makeDeps();
    deps.rpc.simulateTransaction.mockRejectedValue(new Error("rpc down"));
    const manager = new MultiSignerManager(deps);

    const result = await manager.transfer(
      makeContract(11),
      makeAccount(2),
      1,
      [makeDelegatedSigner(1)],
      { onLog: vi.fn() }
    );

    expect(result.success).toBe(false);
    expect(buildDirectTokenTransferMock).not.toHaveBeenCalled();
  });

  it("returns failedTransaction for over-precision amounts", async () => {
    const deps = makeDeps();
    const { xdr: sdkXdr } = await import("@stellar/stellar-sdk");
    deps.rpc.simulateTransaction.mockResolvedValue({
      result: { retval: sdkXdr.ScVal.scvU32(6) },
    });
    const manager = new MultiSignerManager(deps);

    const result = await manager.transfer(
      makeContract(11),
      makeAccount(2),
      1.1234567,
      [makeDelegatedSigner(1)],
      { onLog: vi.fn() }
    );

    expect(result.success).toBe(false);
    expect(buildDirectTokenTransferMock).not.toHaveBeenCalled();
  });

  it("fails fast on unsupported external auth entries", async () => {
    const deps = makeDeps();
    deps.rpc.getLatestLedger.mockResolvedValue({ sequence: 100 });
    const manager = new MultiSignerManager(deps);
    const unsupportedAddress = makeAccount(12);

    const result = await manager.operation(
      {
        built: {
          operations: [{
            type: "invokeHostFunction",
            func: xdr.HostFunction.hostFunctionTypeInvokeContract(
              new xdr.InvokeContractArgs({
                contractAddress: Address.fromString(makeContract(41)).toScAddress(),
                functionName: "ping",
                args: [],
              })
            ),
            auth: [makeAddressAuthEntry(unsupportedAddress)],
          }],
        },
      } as any,
      [],
      {}
    );

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeInstanceOf(SignerNotFoundError);
      expect(result.error.code).toBe(SmartAccountErrorCode.SIGNER_NOT_FOUND);
      expect(result.error.message).toContain(unsupportedAddress);
      expect(result.error.message).toContain(
        "Add an external signer for that address"
      );
    }
  });

  it("signs separate delegated auth entries before submission", async () => {
    const deps = makeDeps();
    const delegatedAddress = makeAccount(21);
    const authEntry = makeAddressAuthEntry(delegatedAddress);
    const preparedTx = { sign: vi.fn() };
    deps.externalSigners.canSignFor.mockReturnValue(true);
    deps.externalSigners.signAuthEntry.mockResolvedValue({
      signedAuthEntry: Buffer.alloc(64, 7).toString("base64"),
      signerAddress: delegatedAddress,
    });
    deps.rpc.getLatestLedger.mockResolvedValue({ sequence: 200 });
    deps.rpc.getAccount.mockResolvedValue(new Account(deps.deployerPublicKey, "1"));
    deps.rpc.simulateTransaction.mockResolvedValue({ result: { auth: [] } });
    deps.shouldUseFeeSponsoring.mockReturnValue(true);
    deps.sendAndPoll.mockResolvedValue({ success: true, hash: "tx-2" });
    assembleTransactionMock.mockReturnValue({
      build: () => preparedTx,
    });
    const manager = new MultiSignerManager(deps);

    const result = await manager.operation(
      {
        built: {
          operations: [{
            type: "invokeHostFunction",
            func: xdr.HostFunction.hostFunctionTypeInvokeContract(
              new xdr.InvokeContractArgs({
                contractAddress: Address.fromString(makeContract(42)).toScAddress(),
                functionName: "ping",
                args: [],
              })
            ),
            auth: [authEntry],
          }],
        },
      } as any,
      [{
        signer: makeDelegatedSigner(21),
        type: "wallet",
        walletAddress: delegatedAddress,
      }],
      {}
    );

    expect(deps.externalSigners.signAuthEntry).toHaveBeenCalledTimes(1);
    expect(assembleTransactionMock).toHaveBeenCalledTimes(1);
    expect(deps.sendAndPoll).toHaveBeenCalledWith(preparedTx, { forceMethod: undefined });
    expect(result).toEqual({ success: true, hash: "tx-2" });
    // No smart-account entry, so the wallet's code is never read.
    expect(deps.resolveAuthDigestScheme).not.toHaveBeenCalled();
  });

  it("fails fast when a wallet signer is missing contract signer metadata", async () => {
    const deps = makeDeps();
    const contractId = deps.getContractId();
    const walletAddress = makeAccount(22);
    deps.rpc.getLatestLedger.mockResolvedValue({ sequence: 300 });
    deps.externalSigners.canSignFor.mockImplementation((address: string) => address === walletAddress);
    const manager = new MultiSignerManager(deps);

    const result = await manager.operation(
      {
        built: {
          operations: [{
            type: "invokeHostFunction",
            func: xdr.HostFunction.hostFunctionTypeInvokeContract(
              new xdr.InvokeContractArgs({
                contractAddress: Address.fromString(makeContract(43)).toScAddress(),
                functionName: "ping",
                args: [],
              })
            ),
            auth: [makeAddressAuthEntry(contractId)],
          }],
        },
      } as any,
      [{
        type: "wallet",
        walletAddress,
      }],
      {}
    );

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeInstanceOf(ValidationError);
      expect(result.error.message).toBe(
        `Wallet signer ${walletAddress} is missing contract signer metadata. Use buildSelectedSigners() or provide the signer field explicitly.`
      );
    }
  });

  it("resolves context rule ids before signing passkey auth entries by default", async () => {
    const deps = makeDeps();
    const contractId = deps.getContractId();
    const preparedTx = { sign: vi.fn() };
    deps.rpc.getLatestLedger.mockResolvedValue({ sequence: 400 });
    deps.rpc.getAccount.mockResolvedValue(new Account(deps.deployerPublicKey, "1"));
    deps.rpc.simulateTransaction.mockResolvedValue({ result: { auth: [] } });
    deps.sendAndPoll.mockResolvedValue({ success: true, hash: "tx-3" });
    deps.signAuthEntry.mockImplementation(async (entry, options) => {
      expect(options?.contextRuleIds).toEqual([12]);
      return entry;
    });
    assembleTransactionMock.mockReturnValue({
      build: () => preparedTx,
    });
    vi.mocked(resolveContextRuleIdsForEntry).mockResolvedValue([12]);
    const manager = new MultiSignerManager(deps);

    const result = await manager.operation(
      {
        built: {
          operations: [{
            type: "invokeHostFunction",
            func: xdr.HostFunction.hostFunctionTypeInvokeContract(
              new xdr.InvokeContractArgs({
                contractAddress: Address.fromString(makeContract(44)).toScAddress(),
                functionName: "ping",
                args: [],
              })
            ),
            auth: [makeAddressAuthEntry(contractId)],
          }],
        },
      } as any,
      [{
        signer: makeExternalSigner(3, 4, 5),
        type: "passkey",
        credentialId: Buffer.alloc(20, 5).toString("base64url"),
      }],
      {}
    );

    expect(resolveContextRuleIdsForEntry).toHaveBeenCalledTimes(1);
    expect(deps.signAuthEntry).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ success: true, hash: "tx-3" });
  });

  it("refuses wallet mutations through the generic multi-signer operation", async () => {
    const deps = makeDeps();
    const contractId = deps.getContractId();
    const { hostFunction, authEntry } = makeWalletMutation(contractId);
    deps.rpc.getLatestLedger.mockResolvedValue({ sequence: 450 });
    const manager = new MultiSignerManager(deps);

    const result = await manager.operation(
      {
        built: {
          operations: [
            {
              type: "invokeHostFunction",
              func: hostFunction,
              auth: [authEntry],
            },
          ],
        },
      } as any,
      [
        {
          signer: makeExternalSigner(3, 4, 5),
          type: "passkey",
          credentialId: Buffer.alloc(20, 5).toString("base64url"),
        },
      ]
    );

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe(SmartAccountErrorCode.INVALID_INPUT);
      expect(result.error.message).toContain("dedicated admin signing method");
    }
    expect(deps.signAuthEntry).not.toHaveBeenCalled();
    expect(deps.sendAndPoll).not.toHaveBeenCalled();
  });

  it.each([
    ["ef".repeat(32), "acceptedWasmHashes"],
    ["cd".repeat(32), "no known authorization digest scheme"],
    ["ab".repeat(32), undefined],
  ])("checks raw upgrade target %s on the multi-signer admin path", async (target, error) => {
    const deps = makeDeps();
    const contractId = deps.getContractId();
    const { hostFunction, authEntry } = makeWalletMutation(contractId, "upgrade", [
      xdr.ScVal.scvBytes(Buffer.from(target, "hex")),
      Address.fromString(contractId).toScVal(),
    ]);
    deps.rpc.getLatestLedger.mockResolvedValue({ sequence: 475 });
    deps.rpc.simulateTransaction.mockResolvedValue({ result: { auth: [] } });
    deps.shouldUseFeeSponsoring.mockReturnValue(true);
    deps.sendAndPoll.mockResolvedValue({ success: true, hash: "tx-upgrade" });
    deps.signAuthEntry.mockImplementation(async (entry) => entry);
    assembleTransactionMock.mockReturnValue({ build: () => ({ sign: vi.fn() }) });
    vi.mocked(resolveContextRuleIdsForEntry).mockResolvedValue([12]);
    const result = await new MultiSignerManager(deps).adminOperation(
      {
        built: { operations: [{ type: "invokeHostFunction", func: hostFunction, auth: [authEntry] }] },
      } as any,
      [{
        signer: makeExternalSigner(3, 4, 5),
        type: "passkey",
        credentialId: Buffer.alloc(20, 5).toString("base64url"),
      }]
    );
    if (error) {
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.code).toBe(SmartAccountErrorCode.INVALID_INPUT);
        expect(result.error.message).toContain(error);
      }
      expect(deps.signAuthEntry).not.toHaveBeenCalled();
      expect(deps.resolveAuthDigestScheme).not.toHaveBeenCalled();
      expect(deps.sendAndPoll).not.toHaveBeenCalled();
    } else {
      expect(result).toEqual({ success: true, hash: "tx-upgrade" });
      expect(deps.signAuthEntry).toHaveBeenCalledOnce();
    }
  });

  it("binds admin multi-signer authorization to the transaction host function", async () => {
    const deps = makeDeps();
    const contractId = deps.getContractId();
    const { hostFunction, authEntry } = makeWalletMutation(contractId);
    const preparedTx = { sign: vi.fn() };
    deps.rpc.getLatestLedger.mockResolvedValue({ sequence: 475 });
    deps.rpc.simulateTransaction.mockResolvedValue({ result: { auth: [] } });
    deps.shouldUseFeeSponsoring.mockReturnValue(true);
    deps.sendAndPoll.mockResolvedValue({ success: true, hash: "tx-admin" });
    deps.signAuthEntry.mockImplementation(async (entry) => entry);
    assembleTransactionMock.mockReturnValue({ build: () => preparedTx });
    vi.mocked(resolveContextRuleIdsForEntry).mockResolvedValue([12]);
    const manager = new MultiSignerManager(deps);

    const result = await manager.adminOperation(
      {
        built: {
          operations: [
            {
              type: "invokeHostFunction",
              func: hostFunction,
              auth: [authEntry],
            },
          ],
        },
      } as any,
      [
        {
          signer: makeExternalSigner(3, 4, 5),
          type: "passkey",
          credentialId: Buffer.alloc(20, 5).toString("base64url"),
        },
      ]
    );

    expect(deps.signAuthEntry).toHaveBeenCalledWith(
      expect.any(xdr.SorobanAuthorizationEntry),
      expect.objectContaining({ walletMutationHostFunction: hostFunction })
    );
    expect(result).toEqual({ success: true, hash: "tx-admin" });
  });

  it("preserves delegated wallet signers when passkey signing returns a cloned auth entry", async () => {
    const deps = makeDeps();
    const contractId = deps.getContractId();
    const walletAddress = makeAccount(23);
    const passkeySigner = makeExternalSigner(6, 7, 8);
    const walletSigner = makeDelegatedSigner(23);
    const preparedTx = { sign: vi.fn() };
    deps.rpc.getLatestLedger.mockResolvedValue({ sequence: 500 });
    deps.rpc.getAccount.mockResolvedValue(new Account(deps.deployerPublicKey, "1"));
    deps.rpc.simulateTransaction.mockResolvedValue({ result: { auth: [] } });
    deps.externalSigners.canSignFor.mockImplementation((address: string) => address === walletAddress);
    deps.externalSigners.signAuthEntry.mockResolvedValue({
      signedAuthEntry: Buffer.alloc(64, 8).toString("base64"),
      signerAddress: walletAddress,
    });
    deps.sendAndPoll.mockResolvedValue({ success: true, hash: "tx-4" });
    deps.signAuthEntry.mockImplementation(async (entry, options) => {
      const signer = options?.signer;
      expect(signer).toBeDefined();
      return withUpdatedAddressCredentials(entry, {
        signature: writeAuthPayload({
          context_rule_ids: options?.contextRuleIds ?? [],
          signers: new Map([[signer!, Buffer.from("aa", "hex")]]),
        }),
      });
    });
    assembleTransactionMock.mockReturnValue({
      build: () => preparedTx,
    });
    vi.mocked(resolveContextRuleIdsForEntry).mockResolvedValue([12]);
    const manager = new MultiSignerManager(deps);

    const result = await manager.operation(
      {
        built: {
          operations: [{
            type: "invokeHostFunction",
            func: xdr.HostFunction.hostFunctionTypeInvokeContract(
              new xdr.InvokeContractArgs({
                contractAddress: Address.fromString(makeContract(45)).toScAddress(),
                functionName: "ping",
                args: [],
              })
            ),
            auth: [makeAddressAuthEntry(contractId)],
          }],
        },
      } as any,
      [
        {
          signer: passkeySigner,
          type: "passkey",
          credentialId: Buffer.alloc(20, 8).toString("base64url"),
        },
        {
          signer: walletSigner,
          type: "wallet",
          walletAddress,
        },
      ],
      {}
    );

    expect(result).toEqual({ success: true, hash: "tx-4" });
    const resimTx = deps.rpc.simulateTransaction.mock.calls[0][0] as any;
    const submittedAuthEntry = resimTx.operations[0].auth[0] as xdr.SorobanAuthorizationEntry;
    const authPayload = readAuthPayload(
      getAddressCredentials(submittedAuthEntry.credentials).signature
    );

    const passkeySignature = Array.from(authPayload.signers.entries())
      .find(([signer]) => signersEqual(signer, passkeySigner))?.[1];
    const walletSignature = Array.from(authPayload.signers.entries())
      .find(([signer]) => signersEqual(signer, walletSigner))?.[1];

    expect(authPayload.context_rule_ids).toEqual([12]);
    expect(passkeySignature).toEqual(xdr.decodeBytes("aa", "hex"));
    expect(walletSignature).toEqual(new Uint8Array(0));
  });
});

describe("MultiSignerManager authorization digest schemes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    assembleTransactionMock.mockReset();
    resolveContextRuleIdsForEntryMock.mockReset();
  });

  const SCHEMES = AUTH_DIGEST_SCHEMES;

  function pingOperation(authEntries: xdr.SorobanAuthorizationEntry[]) {
    return {
      built: {
        operations: [{
          type: "invokeHostFunction",
          func: xdr.HostFunction.hostFunctionTypeInvokeContract(
            new xdr.InvokeContractArgs({
              contractAddress: Address.fromString(makeContract(46)).toScAddress(),
              functionName: "ping",
              args: [],
            })
          ),
          auth: authEntries,
        }],
      },
    } as any;
  }

  function prepareSubmission(deps: ReturnType<typeof makeDeps>, scheme: AuthDigestScheme) {
    deps.resolveAuthDigestScheme.mockResolvedValue(scheme);
    deps.rpc.getLatestLedger.mockResolvedValue({ sequence: 600 });
    deps.rpc.getAccount.mockResolvedValue(new Account(deps.deployerPublicKey, "1"));
    deps.rpc.simulateTransaction.mockResolvedValue({ result: { auth: [] } });
    deps.sendAndPoll.mockResolvedValue({ success: true, hash: "tx-scheme" });
    assembleTransactionMock.mockReturnValue({ build: () => ({ sign: vi.fn() }) });
    vi.mocked(resolveContextRuleIdsForEntry).mockResolvedValue([12]);
  }

  /** The digest material for an entry that `makeAddressAuthEntry` built (expiration 1). */
  function expectedDigest(contractId: string, scheme: AuthDigestScheme) {
    return computeEntryAuthDigest(NETWORK, makeAddressAuthEntry(contractId), 1, [12], scheme);
  }

  for (const scheme of SCHEMES) {
    it(`builds the delegated __check_auth entry over the ${scheme} arguments`, async () => {
      const deps = makeDeps();
      const contractId = deps.getContractId();
      const walletAddress = makeAccount(24);
      prepareSubmission(deps, scheme);
      deps.externalSigners.canSignFor.mockImplementation((address: string) => address === walletAddress);
      deps.externalSigners.signAuthEntry.mockResolvedValue({
        signedAuthEntry: Buffer.alloc(64, 9).toString("base64"),
        signerAddress: walletAddress,
      });
      const manager = new MultiSignerManager(deps);

      const result = await manager.operation(
        pingOperation([makeAddressAuthEntry(contractId)]),
        [{ signer: makeDelegatedSigner(24), type: "wallet", walletAddress }],
        {}
      );

      expect(result).toEqual({ success: true, hash: "tx-scheme" });
      const expectedArgs = expectedDigest(contractId, scheme).delegatedAuthArgs
        .map((arg) => arg.toXDR("hex"));

      // The wallet signed a preimage whose root invocation carries those arguments.
      const signedPreimage = xdr.HashIdPreimage.fromXdr(
        deps.externalSigners.signAuthEntry.mock.calls[0][0],
        "base64"
      );
      const sorobanAuth = xdr.expectUnionVariant(
        signedPreimage,
        "envelopeTypeSorobanAuthorization"
      ).sorobanAuthorization;
      const signedFn = xdr.expectUnionVariant(
        sorobanAuth.invocation.function,
        "sorobanAuthorizedFunctionTypeContractFn"
      ).contractFn;
      expect(signedFn.functionName.toString()).toBe("__check_auth");
      expect(Address.fromScAddress(signedFn.contractAddress).toString()).toBe(contractId);
      expect(signedFn.args.map((arg) => arg.toXdr("hex"))).toEqual(expectedArgs);

      // The submitted nested entry matches what the wallet signed.
      const resimTx = deps.rpc.simulateTransaction.mock.calls[0][0] as any;
      const delegatedEntry = resimTx.operations[0].auth[1] as xdr.SorobanAuthorizationEntry;
      expect(getAddressCredentials(delegatedEntry.credentials).address.toXdr("hex")).toBe(
        Address.fromString(walletAddress).toScAddress().toXdr("hex")
      );
      const delegatedFn = xdr.expectUnionVariant(
        delegatedEntry.rootInvocation.function,
        "sorobanAuthorizedFunctionTypeContractFn"
      ).contractFn;
      expect(
        delegatedFn.args.map((arg) => arg.toXdr("hex"))
      ).toEqual(expectedArgs);
    });

    it(`signs Ed25519 signers over the ${scheme} digest`, async () => {
      const deps = makeDeps();
      const contractId = deps.getContractId();
      const ed25519Key = new Uint8Array(32).fill(0x42);
      const ed25519Signer: ContractSigner = {
        tag: "External",
        values: [makeContract(70), ed25519Key],
      };
      prepareSubmission(deps, scheme);
      deps.externalSigners.canSignEd25519.mockReturnValue(true);
      deps.externalSigners.signEd25519Digest.mockReturnValue(new Uint8Array(64).fill(1));
      const manager = new MultiSignerManager(deps);

      const result = await manager.operation(
        pingOperation([makeAddressAuthEntry(contractId)]),
        [{ signer: ed25519Signer, type: "ed25519", ed25519PublicKey: xdr.encodeBytes(ed25519Key, "hex") }],
        {}
      );

      expect(result).toEqual({ success: true, hash: "tx-scheme" });
      expect(deps.externalSigners.signEd25519Digest).toHaveBeenCalledWith(
        ed25519Key,
        expectedDigest(contractId, scheme).authDigest
      );
    });
  }

  it.each(["automatic", "explicit"])("rejects supplied rule IDs that differ from the %s selection", async (selection) => {
    const deps = makeDeps();
    prepareSubmission(deps, "preimage-v1");
    const ed25519Key = Buffer.alloc(32, 0x42);
    const signer: ContractSigner = { tag: "External", values: [makeContract(70), ed25519Key] };
    deps.externalSigners.canSignEd25519.mockReturnValue(true);
    deps.externalSigners.signEd25519Digest.mockReturnValue(Buffer.alloc(64, 1));
    const entry = withUpdatedAddressCredentials(
      makeAddressAuthEntry(deps.getContractId()),
      {
        signature: writeAuthPayload({
          context_rule_ids: [0],
          signers: new Map(),
        }),
      }
    );
    const manager = new MultiSignerManager(deps);

    const result = await manager.operation(
      pingOperation([entry]),
      [{ signer, type: "ed25519", ed25519PublicKey: ed25519Key.toString("hex") }],
      selection === "explicit" ? { resolveContextRuleIds: () => [12] } : {}
    );

    expect(result.success).toBe(false);
    expect(result.error?.message).toMatch(/different context rule IDs/);
    expect(deps.externalSigners.signEd25519Digest).not.toHaveBeenCalled();
    expect(deps.sendAndPoll).not.toHaveBeenCalled();
  });

  it("resolves the scheme once per transaction and hands it to passkey signing", async () => {
    const deps = makeDeps();
    const contractId = deps.getContractId();
    prepareSubmission(deps, "legacy-concat");
    deps.signAuthEntry.mockImplementation(async (entry) => entry);
    const manager = new MultiSignerManager(deps);

    const result = await manager.operation(
      pingOperation([makeAddressAuthEntry(contractId), makeAddressAuthEntry(contractId)]),
      [{
        signer: makeExternalSigner(3, 4, 5),
        type: "passkey",
        credentialId: Buffer.alloc(20, 5).toString("base64url"),
      }],
      {}
    );

    expect(result).toEqual({ success: true, hash: "tx-scheme" });
    expect(deps.resolveAuthDigestScheme).toHaveBeenCalledTimes(1);
    expect(deps.resolveAuthDigestScheme).toHaveBeenCalledWith(contractId);
    expect(deps.signAuthEntry).toHaveBeenCalledTimes(2);
    for (const call of deps.signAuthEntry.mock.calls) {
      expect(call[1]).toEqual(expect.objectContaining({ authDigestScheme: "legacy-concat" }));
    }
  });

  it("fails before any signer is prompted when the wallet's scheme is unknown", async () => {
    const deps = makeDeps();
    const contractId = deps.getContractId();
    const walletAddress = makeAccount(25);
    prepareSubmission(deps, "preimage-v1");
    deps.resolveAuthDigestScheme.mockRejectedValue(
      new AuthDigestSchemeError(contractId, "cd".repeat(32))
    );
    deps.externalSigners.canSignFor.mockReturnValue(true);
    const manager = new MultiSignerManager(deps);

    const result = await manager.operation(
      pingOperation([makeAddressAuthEntry(contractId)]),
      [
        {
          signer: makeExternalSigner(3, 4, 5),
          type: "passkey",
          credentialId: Buffer.alloc(20, 5).toString("base64url"),
        },
        { signer: makeDelegatedSigner(25), type: "wallet", walletAddress },
      ],
      {}
    );

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeInstanceOf(AuthDigestSchemeError);
      expect(result.error.code).toBe(SmartAccountErrorCode.AUTH_DIGEST_SCHEME_UNKNOWN);
    }
    expect(deps.signAuthEntry).not.toHaveBeenCalled();
    expect(deps.externalSigners.signAuthEntry).not.toHaveBeenCalled();
    expect(deps.sendAndPoll).not.toHaveBeenCalled();
  });

  it("rejects self-transfer when recipient is a CAP-84 muxed address wrapping the wallet", async () => {
    const deps = makeDeps();
    const contractId = deps.getContractId();
    const contractBytes = StrKey.decodeContract(contractId);
    const selfMuxed = StrKey.encodeMuxedContract(
      Buffer.concat([Buffer.from(contractBytes), Buffer.alloc(8, 5)])
    );
    const tokenContract = makeContract(99);
    const manager = new MultiSignerManager(deps);

    const result = await manager.transfer(tokenContract, selfMuxed, 10, []);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeInstanceOf(ValidationError);
      expect(result.error.message).toMatch(/Cannot transfer to self/);
    }
    expect(deps.rpc.simulateTransaction).not.toHaveBeenCalled();
  });

  it("snapshots caller auth entry before validation so async rootInvocation mutation cannot leak", async () => {
    const deps = makeDeps();
    const contractId = deps.getContractId();
    prepareSubmission(deps, "preimage-v1");
    deps.signAuthEntry.mockImplementation(async (entry) => entry);
    const entry = makeAddressAuthEntry(contractId);
    const manager = new MultiSignerManager(deps);

    const result = await manager.operation(
      pingOperation([entry]),
      [{
        signer: makeExternalSigner(3, 4, 5),
        type: "passkey",
        credentialId: Buffer.alloc(20, 5).toString("base64url"),
      }],
      {
        resolveContextRuleIds: async () => {
          // Mutate the caller-held entry after validation has already started.
          entry.rootInvocation.subInvocations.push(
            new xdr.SorobanAuthorizedInvocation({
              function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
                new xdr.InvokeContractArgs({
                  contractAddress: Address.fromString(contractId).toScAddress(),
                  functionName: "upgrade",
                  args: [],
                })
              ),
              subInvocations: [],
            })
          );
          return [12];
        },
      }
    );

    expect(result).toEqual({ success: true, hash: "tx-scheme" });
    const resimTx = deps.rpc.simulateTransaction.mock.calls[0][0] as any;
    const submittedAuthEntry = resimTx.operations[0].auth[0] as xdr.SorobanAuthorizationEntry;
    expect(submittedAuthEntry.rootInvocation.subInvocations).toHaveLength(0);
  });

  it("returns failedTransaction(SignerNotFoundError) instead of rejecting on malformed ed25519PublicKey", async () => {
    const deps = makeDeps();
    const contractId = deps.getContractId();
    const entry = makeAddressAuthEntry(contractId);
    const manager = new MultiSignerManager(deps);

    for (const badKey of ["not-valid-hex", "0x" + "aa".repeat(32), "abc", "GABC123"]) {
      const result = await manager.operation(
        pingOperation([entry]),
        [{
          signer: { tag: "External", values: [makeContract(9), new Uint8Array(32).fill(1)] },
          type: "ed25519",
          ed25519PublicKey: badKey,
        }]
      );

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toBeInstanceOf(SignerNotFoundError);
      }
    }
  });
});
