import { describe, expect, it, vi } from "vitest";
import {
  Address,
  Keypair,
  Networks,
  Operation,
  hash,
  xdr,
} from "@stellar/stellar-sdk";
import { SmartAccountKit } from "./kit";
import { MemoryStorage } from "./storage/memory";
import { SmartAccountErrorCode, ValidationError } from "./errors";
import { MemoryStorage } from "./storage/memory";
import { buildAuthDigestSchemeTable } from "./kit/auth-digest-scheme";
import { withUpdatedAddressCredentials } from "./kit/auth-payload";
import {
  ForeignXdrObject,
  makeAddressAuthEntry,
  makeContract,
} from "./managers/test-utils";

const LEGACY_HASH = "1b5f4534a76322da2ad7c745f6900857a6802b0ca79850c35a03561df997785a";
const PATCHED_LEGACY_HASH = "203e2970d9fed24fb5fca2e0aeebb3c1e4648b76dd6601567178e6474c9fec6f";
const PREIMAGE_HASH = "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1";

function makeAuthEntry(): xdr.SorobanAuthorizationEntry {
  const invocation = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9))
          .xdrAccountId()
          .toScAddress?.() ?? xdr.ScAddress.scAddressTypeAccount(
            Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).xdrAccountId()
          ),
        functionName: "transfer",
        args: [],
      }),
    ),
    subInvocations: [],
  });

  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: xdr.ScAddress.scAddressTypeAccount(
          Keypair.fromRawEd25519Seed(Buffer.alloc(32, 8)).xdrAccountId(),
        ),
        nonce: xdr.Int64.fromString("1"),
        signatureExpirationLedger: 1,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: invocation,
  });
}

describe("SmartAccountKit top-level surface", () => {
  it("createWallet wires storage, events, and deploy signing", async () => {
    const storage = {
      save: vi.fn(async () => undefined),
      update: vi.fn(async () => undefined),
      saveSession: vi.fn(async () => undefined),
    };
    const events = { emit: vi.fn() };
    const createOperation = Operation.createCustomContract({
      address: Address.fromString(Keypair.random().publicKey()),
      wasmHash: Buffer.from("ab".repeat(32), "hex"),
      salt: hash(Buffer.from("kit-test")),
      constructorArgs: [xdr.ScVal.scvVec([]), xdr.ScVal.scvMap([])],
    });
    if (createOperation.body.type !== "invokeHostFunction") {
      throw new Error("Expected invokeHostFunction operation");
    }
    const deployTx = {
      built: {
        operations: [
          {
            type: "invokeHostFunction",
            func: createOperation.body.invokeHostFunctionOp.hostFunction,
          },
        ],
      },
      signed: { toXdr: () => "SIGNED_XDR" },
    };
    const setConnectedState = vi.fn();
    const createPasskey = vi.fn(async () => ({
      rawResponse: { response: { transports: ["internal"] } },
      credentialId: "cred-123",
      publicKey: Uint8Array.from([4, ...new Array(64).fill(1)]),
    }));

    const result = await SmartAccountKit.prototype.createWallet.call(
      {
        storage,
        events,
        accountWasmHash: LEGACY_HASH,
        authDigestSchemes: buildAuthDigestSchemeTable(),
        deployerKeypair: Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)),
        networkPassphrase: Networks.TESTNET,
        sessionExpiryMs: 60_000,
        createPasskey,
        buildDeployTransaction: vi.fn(async () => deployTx),
        signWithDeployer: vi.fn(async () => undefined),
        submitDeploymentTx: vi.fn(async () => ({ success: true, hash: "abc" })),
        fundWallet: vi.fn(async () => ({ success: true, hash: "fund" })),
        setConnectedState,
      } as unknown as SmartAccountKit,
      "My App",
      "user@example.com",
      { autoSubmit: true },
    );

    expect(createPasskey).toHaveBeenCalledWith("My App", "user@example.com", undefined);
    expect(storage.save).toHaveBeenCalledTimes(1);
    expect(storage.saveSession).toHaveBeenCalledTimes(1);
    expect(events.emit).toHaveBeenCalledWith(
      "walletConnected",
      expect.objectContaining({ credentialId: "cred-123" }),
    );
    expect(setConnectedState).toHaveBeenCalledTimes(1);
    expect(result.credentialId).toBe("cred-123");
    expect(result.signedTransaction).toBe("SIGNED_XDR");
  });

  it("createWallet refuses code with no digest scheme before the passkey ceremony", async () => {
    const createPasskey = vi.fn();

    await expect(
      SmartAccountKit.prototype.createWallet.call(
        {
          accountWasmHash: "ab".repeat(32),
          authDigestSchemes: buildAuthDigestSchemeTable(),
          createPasskey,
        } as unknown as SmartAccountKit,
        "My App",
        "user@example.com",
      )
    ).rejects.toThrow(
      expect.objectContaining({ code: SmartAccountErrorCode.INVALID_CONFIG })
    );
    expect(createPasskey).not.toHaveBeenCalled();
  });

  describe("upgrade", () => {
    function makeUpgradeKit(acceptedWasmHashes: string[]) {
      const wallet = { upgrade: vi.fn(async () => ({ built: true })) };
      const kit = {
        requireWallet: () => ({ wallet, contractId: "CWALLET" }),
        acceptedWasmHashes,
        authDigestSchemes: buildAuthDigestSchemeTable({ ["ab".repeat(32)]: "preimage-v1" }),
      } as unknown as SmartAccountKit;
      return { kit, wallet };
    }

    it("builds the upgrade to accepted code with a known digest scheme", async () => {
      const { kit, wallet } = makeUpgradeKit([LEGACY_HASH, PATCHED_LEGACY_HASH, PREIMAGE_HASH]);

      await SmartAccountKit.prototype.upgrade.call(kit, PREIMAGE_HASH.toUpperCase());

      expect(wallet.upgrade).toHaveBeenCalledWith({
        new_wasm_hash: Buffer.from(PREIMAGE_HASH, "hex"),
        operator: "CWALLET",
      });
    });

    it("refuses a target missing from acceptedWasmHashes", async () => {
      const { kit, wallet } = makeUpgradeKit([LEGACY_HASH]);

      await expect(
        SmartAccountKit.prototype.upgrade.call(kit, PATCHED_LEGACY_HASH)
      ).rejects.toThrow("acceptedWasmHashes");
      expect(wallet.upgrade).not.toHaveBeenCalled();
    });

    it("refuses accepted code with no known digest scheme", async () => {
      const unmapped = "cd".repeat(32);
      const { kit, wallet } = makeUpgradeKit([LEGACY_HASH, unmapped]);

      await expect(
        SmartAccountKit.prototype.upgrade.call(kit, Buffer.from(unmapped, "hex"))
      ).rejects.toThrow(
        expect.objectContaining({ code: SmartAccountErrorCode.INVALID_INPUT })
      );
      expect(wallet.upgrade).not.toHaveBeenCalled();
    });
  });

  it("authenticatePasskey delegates to the configured WebAuthn client", async () => {
    const startAuthentication = vi.fn(async () => ({
      id: "cred-456",
      response: {},
    }));

    const result = await SmartAccountKit.prototype.authenticatePasskey.call(
      {
        rpId: "example.com",
        rpName: "My App",
        webAuthn: { startAuthentication },
      } as unknown as SmartAccountKit,
    );

    expect(startAuthentication).toHaveBeenCalledTimes(1);
    expect(result.credentialId).toBe("cred-456");
  });

  it("connects through the three walletProvenance hooks", async () => {
    const located = Address.contract(hash(Buffer.from("located"))).toString();
    const locateWallet = vi.fn().mockResolvedValue(located);
    const lookupWalletCandidates = vi.fn().mockResolvedValue({
      schema: 2,
      complete: true,
      indexedThroughLedger: 100,
      candidates: [
        {
          contractId: located,
          birthWasmHash: LEGACY_HASH,
          creationTransactionHash: "12".repeat(32),
          creationLedger: 90,
          currentWasmHash: LEGACY_HASH,
          derivedAddress: false,
          collision: false,
        },
      ],
    });
    const verifyBirth = vi.fn().mockResolvedValue({
      ok: false,
      reason: "contract_not_created",
      detail: "not a factory wallet",
    });
    const kit = new SmartAccountKit({
      rpcUrl: "https://rpc.example",
      networkPassphrase: Networks.TESTNET,
      accountWasmHash: LEGACY_HASH,
      webauthnVerifierAddress: Address.contract(
        hash(Buffer.from("verifier"))
      ).toString(),
      storage: new MemoryStorage(),
      walletProvenance: { locateWallet, lookupWalletCandidates, verifyBirth },
    });
    vi.spyOn(kit.rpc, "getContractData").mockResolvedValue({
      val: {
        contractData: () => ({
          val: () => ({
            instance: () => ({
              executable: () => ({
                switch: () => ({ name: "contractExecutableWasm" }),
                wasmHash: () => Buffer.from(LEGACY_HASH, "hex"),
              }),
            }),
          }),
        }),
      },
    } as never);
    vi.spyOn(kit.rpc, "getLatestLedger").mockResolvedValue({
      sequence: 100,
    } as never);

    // The app's birth check has the last word, here a refusal.
    await expect(kit.connectWallet({ credentialId: "cred-1" })).rejects.toThrow(
      /not a factory wallet/i
    );

    expect(locateWallet).toHaveBeenCalledWith("cred-1", undefined);
    expect(lookupWalletCandidates).toHaveBeenCalledWith("cred-1");
    expect(verifyBirth.mock.calls[0]![1]).toMatchObject({ contractId: located });
  });

  it("connectWallet routes explicit credentials through connectWithCredentials", async () => {
    const connectWithCredentials = vi.fn(async () => ({
      credentialId: "cred-789",
      contractId: "CABC",
    }));

    const result = await SmartAccountKit.prototype.connectWallet.call(
      {
        storage: {},
        events: {},
        rpId: "example.com",
        webAuthn: { startAuthentication: vi.fn() },
        connectWithCredentials,
      } as unknown as SmartAccountKit,
      { credentialId: "cred-789" },
    );

    expect(connectWithCredentials).toHaveBeenCalledWith(
      "cred-789",
      undefined,
      undefined,
      true
    );
    expect(result).toEqual({
      credentialId: "cred-789",
      contractId: "CABC",
    });
  });

  it("connectWallet forwards fresh: true when explicit credentials are supplied", async () => {
    const connectWithCredentials = vi.fn(async () => ({
      credentialId: "cred-789",
      contractId: "CABC",
    }));

    await SmartAccountKit.prototype.connectWallet.call(
      {
        storage: {},
        events: {},
        rpId: "example.com",
        webAuthn: { startAuthentication: vi.fn() },
        connectWithCredentials,
      } as unknown as SmartAccountKit,
      { credentialId: "cred-789", fresh: true },
    );

    expect(connectWithCredentials).toHaveBeenCalledWith(
      "cred-789",
      undefined,
      undefined,
      true,
      true
    );
  });

  it("disconnect clears session and emits walletDisconnected", async () => {
    const storage = {
      clearSession: vi.fn(async () => undefined),
    };
    const events = { emit: vi.fn() };
    const clearConnectedState = vi.fn();

    await SmartAccountKit.prototype.disconnect.call(
      {
        storage,
        events,
        clearConnectedState,
        _contractId: "CXYZ",
      } as unknown as SmartAccountKit,
    );

    expect(clearConnectedState).toHaveBeenCalledTimes(1);
    expect(storage.clearSession).toHaveBeenCalledTimes(1);
    expect(events.emit).toHaveBeenCalledWith("walletDisconnected", {
      contractId: "CXYZ",
    });
  });

  it("sign forwards credential resolution into signAuthEntry", async () => {
    const authEntry = makeAuthEntry();
    const signAuthEntry = vi.fn(async (entry) => entry);
    const resolveConnectedContextRuleIds = vi.fn(async () => [3]);
    const transaction = {
      built: {
        operations: [
          {
            type: "invokeHostFunction",
            func: xdr.HostFunction.hostFunctionTypeUploadContractWasm(
              Buffer.alloc(32)
            ),
          },
        ],
      },
      simulationData: {
        result: {
          auth: [authEntry],
        },
      },
      signAuthEntries: vi.fn(async ({ authorizeEntry }) => {
        await authorizeEntry(authEntry);
      }),
    };

    await SmartAccountKit.prototype.sign.call(
      {
        _contractId: "CABC",
        _credentialId: "cred-1",
        signAuthEntryInternal: signAuthEntry,
        resolveConnectedContextRuleIds,
      } as unknown as SmartAccountKit,
      transaction,
      { allowWalletMutation: true } as any
    );

    expect(transaction.signAuthEntries).toHaveBeenCalledTimes(1);
    expect(signAuthEntry).toHaveBeenCalledWith(
      expect.any(xdr.SorobanAuthorizationEntry),
      expect.objectContaining({
        credentialId: "cred-1",
        expiration: undefined,
        contextRuleIds: [3],
        walletMutationHostFunction: undefined,
      }),
    );
    expect(resolveConnectedContextRuleIds).toHaveBeenCalledWith(expect.any(xdr.SorobanAuthorizationEntry), undefined, expect.anything());
  });

  it("sign defaults context rule resolution to the connected credential", async () => {
    const authEntry = makeAuthEntry();
    const signAuthEntry = vi.fn(async (entry) => entry);
    const resolveConnectedContextRuleIds = vi.fn(async () => [4]);
    const transaction = {
      simulationData: {
        result: {
          auth: [authEntry],
        },
      },
      signAuthEntries: vi.fn(async ({ authorizeEntry }) => {
        await authorizeEntry(authEntry);
      }),
    };

    await SmartAccountKit.prototype.sign.call(
      {
        _contractId: "CABC",
        _credentialId: "cred-1",
        signAuthEntryInternal: signAuthEntry,
        resolveConnectedContextRuleIds,
      } as unknown as SmartAccountKit,
      transaction,
    );

    expect(resolveConnectedContextRuleIds).toHaveBeenCalledWith(expect.any(xdr.SorobanAuthorizationEntry), undefined, expect.anything());
    expect(signAuthEntry).toHaveBeenCalledWith(
      expect.any(xdr.SorobanAuthorizationEntry),
      expect.objectContaining({
        contextRuleIds: [4],
      }),
    );
  });

  for (const method of ["signAdmin", "signAndSubmitAdmin"] as const) {
    it.each([
      ["ef".repeat(32), "acceptedWasmHashes"],
      ["cd".repeat(32), "no known authorization digest scheme"],
    ])(`${method} refuses raw upgrade target %s before signing`, async (target, message) => {
      const contractId = Address.contract(hash(Buffer.from("upgrade-wallet"))).toString();
      const kit = new SmartAccountKit({
        rpcUrl: "https://rpc.example",
        networkPassphrase: Networks.TESTNET,
        accountWasmHash: LEGACY_HASH,
        acceptedWasmHashes: [LEGACY_HASH, "cd".repeat(32)],
        authDigestSchemes: { ["ef".repeat(32)]: "preimage-v1" },
        webauthnVerifierAddress: contractId,
      });
      Object.assign(kit, { _contractId: contractId, wallet: {} });
      const startAuthentication = vi.spyOn((kit as any).webAuthn, "startAuthentication");
      const sendAndPoll = vi.spyOn(kit as any, "sendAndPoll");
      const args = new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(contractId).toScAddress(),
        functionName: "upgrade",
        args: [xdr.ScVal.scvBytes(Buffer.from(target, "hex")), Address.fromString(contractId).toScVal()],
      });
      const entry = new xdr.SorobanAuthorizationEntry({
        credentials: makeAddressAuthEntry(contractId).credentials,
        rootInvocation: new xdr.SorobanAuthorizedInvocation({
          function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(args),
          subInvocations: [],
        }),
      });
      const transaction = {
        built: {
          operations: [{ type: "invokeHostFunction", func: xdr.HostFunction.hostFunctionTypeInvokeContract(args) }],
        },
        simulationData: { result: { auth: [entry] } },
        signAuthEntries: vi.fn(async ({ authorizeEntry }) => authorizeEntry(entry)),
      };
      const result = kit[method](transaction as any, {
        credentialId: "credential",
        resolveContextRuleIds: () => [0],
      });
      if (method === "signAdmin") {
        await expect(result).rejects.toThrow(message);
      } else {
        const submitted = await result;
        expect(submitted).toMatchObject({
          success: false,
          error: { code: SmartAccountErrorCode.INVALID_INPUT, message: expect.stringContaining(message) },
        });
      }
      expect(startAuthentication).not.toHaveBeenCalled();
      expect(sendAndPoll).not.toHaveBeenCalled();
    });
  }

  it("signAdmin binds wallet mutation signing to the transaction host function", async () => {
    const authEntry = makeAuthEntry();
    const hostFunction = xdr.HostFunction.hostFunctionTypeInvokeContract(
      new xdr.InvokeContractArgs({
        contractAddress: Address.contract(hash(Buffer.from("admin-wallet"))).toScAddress(),
        functionName: "add_signer",
        args: [],
      })
    );
    const signAuthEntryInternal = vi.fn(async (entry) => entry);
    const transaction = {
      built: {
        operations: [
          {
            type: "invokeHostFunction",
            func: hostFunction,
          },
        ],
      },
      simulationData: { result: { auth: [authEntry] } },
      signAuthEntries: vi.fn(async ({ authorizeEntry }) => {
        await authorizeEntry(authEntry);
      }),
    };

    await SmartAccountKit.prototype.signAdmin.call(
      {
        _contractId: "CABC",
        _credentialId: "cred-1",
        signAuthEntryInternal,
        resolveConnectedContextRuleIds: vi.fn(async () => [6]),
      } as unknown as SmartAccountKit,
      transaction as any
    );

    expect(signAuthEntryInternal).toHaveBeenCalledWith(
      expect.any(xdr.SorobanAuthorizationEntry),
      expect.objectContaining({ walletMutationHostFunction: hostFunction })
    );
  });

  it("signAuthEntry removes internal options supplied by a JavaScript caller", async () => {
    const signAuthEntryInternal = vi.fn(async (entry) => entry);
    const entry = makeAuthEntry();

    await SmartAccountKit.prototype.signAuthEntry.call(
      { signAuthEntryInternal } as unknown as SmartAccountKit,
      entry,
      {
        credentialId: "cred-1",
        expiration: 123,
        contextRuleIds: [4],
        signer: { tag: "Delegated", values: ["GATTACKER"] },
        walletMutationHostFunction: xdr.HostFunction.hostFunctionTypeUploadContractWasm(
          Buffer.alloc(32)
        ),
        authDigestScheme: "legacy-concat",
      } as any
    );

    expect(signAuthEntryInternal).toHaveBeenCalledWith(entry, {
      credentialId: "cred-1",
      expiration: 123,
      contextRuleIds: [4],
    });
  });

  it("signAuthEntry accepts base64 XDR and returns base64 XDR", async () => {
    const entry = makeAuthEntry();
    // Stand-in for the WebAuthn path: mark the entry as signed.
    const signAuthEntryInternal = vi.fn(async (input: xdr.SorobanAuthorizationEntry) =>
      withUpdatedAddressCredentials(input, { signatureExpirationLedger: 777 })
    );
    const kit = { signAuthEntryInternal } as unknown as SmartAccountKit;
    const options = { credentialId: "cred-1", expiration: 777, contextRuleIds: [4] };

    const fromString = await SmartAccountKit.prototype.signAuthEntry.call(
      kit,
      entry.toXdr("base64"),
      options
    );
    const fromObject = await SmartAccountKit.prototype.signAuthEntry.call(kit, entry, options);

    expect(typeof fromString).toBe("string");
    expect(fromObject).toBeInstanceOf(xdr.SorobanAuthorizationEntry);
    expect(fromString).toBe(fromObject.toXdr("base64"));
    // The decoded string reaches the signer as the kit's own XDR type.
    const [decodedInput, decodedOptions] = signAuthEntryInternal.mock.calls[0];
    expect(decodedInput).toBeInstanceOf(xdr.SorobanAuthorizationEntry);
    expect(decodedInput.toXdr("base64")).toBe(entry.toXdr("base64"));
    expect(decodedOptions).toEqual(options);
  });

  it("signAuthEntry rejects malformed base64 before it asks for a passkey", async () => {
    const signAuthEntryInternal = vi.fn(async (entry) => entry);

    const result = SmartAccountKit.prototype.signAuthEntry.call(
      { signAuthEntryInternal } as unknown as SmartAccountKit,
      "not base64!!",
      { contextRuleIds: [4] }
    );

    await expect(result).rejects.toBeInstanceOf(ValidationError);
    await expect(result).rejects.toMatchObject({
      code: SmartAccountErrorCode.INVALID_INPUT,
    });
    expect(signAuthEntryInternal).not.toHaveBeenCalled();
  });

  it("signAuthEntry re-decodes a foreign-SDK XDR object and returns a kit object", async () => {
    const entry = makeAuthEntry();
    const signAuthEntryInternal = vi.fn(
      async (input: xdr.SorobanAuthorizationEntry) =>
        xdr.SorobanAuthorizationEntry.fromXdr(input.toXdr())
    );
    const kit = { signAuthEntryInternal } as unknown as SmartAccountKit;
    const foreign = new ForeignXdrObject(entry.toXdr());

    const result = await SmartAccountKit.prototype.signAuthEntry.call(
      kit,
      foreign as unknown as xdr.SorobanAuthorizationEntry,
      { contextRuleIds: [4] }
    );

    expect(signAuthEntryInternal).toHaveBeenCalledOnce();
    const [decodedInput] = signAuthEntryInternal.mock.calls[0];
    expect(decodedInput).toBeInstanceOf(xdr.SorobanAuthorizationEntry);
    expect(decodedInput).not.toBe(foreign);
    expect(decodedInput.toXdr("base64")).toBe(entry.toXdr("base64"));
    expect(typeof result).toBe("object");
    expect(result).toBeInstanceOf(xdr.SorobanAuthorizationEntry);
    expect((result as xdr.SorobanAuthorizationEntry).toXdr("base64")).toBe(
      entry.toXdr("base64")
    );
  });

  it("signAuthEntry refuses another wallet's entry the same way for every input form", async () => {
    // A real kit: signAuthEntry runs the real signAuthEntryInternal and the
    // WebAuthn-ops refusal, not a stub.
    const connected = makeContract(1);
    const kit = new SmartAccountKit({
      rpcUrl: "https://rpc.example",
      networkPassphrase: Networks.TESTNET,
      accountWasmHash: PREIMAGE_HASH,
      webauthnVerifierAddress: makeContract(9),
    });
    Object.assign(kit, { _contractId: connected, _credentialId: "cred-1", wallet: {} });
    const startAuthentication = vi.spyOn((kit as any).webAuthn, "startAuthentication");
    const otherWalletEntry = makeAddressAuthEntry(makeContract(2));
    const options = { credentialId: "cred-1", contextRuleIds: [0] };

    const inputs = {
      object: otherWalletEntry,
      base64: otherWalletEntry.toXdr("base64"),
      foreign: new ForeignXdrObject(otherWalletEntry.toXdr()),
    };
    const errors: Record<string, unknown> = {};
    for (const [form, input] of Object.entries(inputs)) {
      errors[form] = await kit
        .signAuthEntry(input as xdr.SorobanAuthorizationEntry, options)
        .then(
          () => {
            throw new Error(`Expected the ${form} entry to be refused`);
          },
          (error: unknown) => error
        );
    }

    for (const error of Object.values(errors)) {
      expect(error).toBeInstanceOf(ValidationError);
      expect(error).toMatchObject({
        code: SmartAccountErrorCode.INVALID_INPUT,
        message: "The authorization entry is not for the connected smart account",
        context: { contractId: connected },
      });
    }
    expect(errors.base64).toEqual(errors.object);
    expect(errors.foreign).toEqual(errors.object);
    expect(startAuthentication).not.toHaveBeenCalled();
  });

  it("discovery methods pass through to the configured indexer", async () => {
    const discoverContractsByCredential = vi.fn(async () => ({ contracts: [{ contract_id: "C1" }] }));
    const discoverContractsByAddress = vi.fn(async () => ({ contracts: [{ contract_id: "C2" }] }));
    const getContractDetailsFromIndexer = vi.fn(async () => ({ contractId: "C3" }));

    const fake = {
      indexer: {},
    } as unknown as SmartAccountKit;

    const credentialResult = await SmartAccountKit.prototype.discoverContractsByCredential.call(
      Object.assign(fake, {
        indexer: {
          lookupByCredentialId: discoverContractsByCredential,
        },
      }),
      "cred",
    );

    const addressResult = await SmartAccountKit.prototype.discoverContractsByAddress.call(
      Object.assign(fake, {
        indexer: {
          lookupByAddress: discoverContractsByAddress,
        },
      }),
      "GABC",
    );

    const detailsResult = await SmartAccountKit.prototype.getContractDetailsFromIndexer.call(
      Object.assign(fake, {
        indexer: {
          getContractDetails: getContractDetailsFromIndexer,
        },
      }),
      "C3",
    );

    expect(credentialResult).toEqual([{ contract_id: "C1" }]);
    expect(addressResult).toEqual([{ contract_id: "C2" }]);
    expect(detailsResult).toEqual({ contractId: "C3" });
  });

  it("transfer resolves token decimals before building the invocation", async () => {
    const contractId = "CDANWYENKH6PTTY6GDTMDAMYRHMU4SBRPX5NUDYDMTYVOIF32ASZFU4Y";
    const recipient = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 6)).publicKey();
    const transaction = { built: {} };
    const buildTokenTransfer = vi.fn(async () => transaction);
    const signAndSubmit = vi.fn(async () => ({ success: true, hash: "transfer-hash" }));
    const resolveConnectedContextRuleIds = vi.fn(async () => [7]);

    const result = await SmartAccountKit.prototype.transfer.call(
      {
        _contractId: contractId,
        requireWallet: vi.fn(() => ({ wallet: {} })),
        buildTokenTransfer,
        signAndSubmit,
        resolveConnectedContextRuleIds,
        rpc: {
          simulateTransaction: vi.fn(async () => ({
            result: { retval: (await import("@stellar/stellar-sdk")).xdr.ScVal.scvU32(6) },
          })),
        },
        networkPassphrase: "Test SDF Network ; September 2015",
        timeoutInSeconds: 30,
      } as unknown as SmartAccountKit,
      "CDANWYENKH6PTTY6GDTMDAMYRHMU4SBRPX5NUDYDMTYVOIF32ASZFU4Y",
      recipient,
      1,
    );

    // Six-decimal token: 1 unit resolves to 1_000_000 raw, not 10_000_000.
    expect(buildTokenTransfer).toHaveBeenCalledWith(
      "CDANWYENKH6PTTY6GDTMDAMYRHMU4SBRPX5NUDYDMTYVOIF32ASZFU4Y",
      contractId,
      recipient,
      1_000_000n
    );
    expect(signAndSubmit).toHaveBeenCalledWith(
      transaction,
      expect.objectContaining({
        credentialId: undefined,
        forceMethod: undefined,
        resolveContextRuleIds: expect.any(Function),
      })
    );
    const [, signOptions] = signAndSubmit.mock.calls[0];
    await expect(signOptions.resolveContextRuleIds(makeAuthEntry(), 0)).resolves.toEqual([7]);
    expect(resolveConnectedContextRuleIds).toHaveBeenCalledWith(expect.any(xdr.SorobanAuthorizationEntry), undefined, expect.anything());
    expect(result).toEqual({ success: true, hash: "transfer-hash" });
  });

  it("transfer rejects amounts with more precision than the token supports", async () => {
    const contractId = "CDANWYENKH6PTTY6GDTMDAMYRHMU4SBRPX5NUDYDMTYVOIF32ASZFU4Y";
    const recipient = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 6)).publicKey();
    const { xdr: sdkXdr } = await import("@stellar/stellar-sdk");

    const result = await SmartAccountKit.prototype.transfer.call(
      {
        _contractId: contractId,
        requireWallet: vi.fn(() => ({ wallet: {} })),
        buildTokenTransfer: vi.fn(),
        signAndSubmit: vi.fn(),
        resolveConnectedContextRuleIds: vi.fn(),
        rpc: {
          simulateTransaction: vi.fn(async () => ({
            result: { retval: sdkXdr.ScVal.scvU32(6) },
          })),
        },
        networkPassphrase: "Test SDF Network ; September 2015",
        timeoutInSeconds: 30,
      } as unknown as SmartAccountKit,
      "CDANWYENKH6PTTY6GDTMDAMYRHMU4SBRPX5NUDYDMTYVOIF32ASZFU4Y",
      recipient,
      1.1234567,
    );

    expect(result.success).toBe(false);
  });

  it("transfer propagates credential overrides into context rule resolution", async () => {
    const contractId = "CDANWYENKH6PTTY6GDTMDAMYRHMU4SBRPX5NUDYDMTYVOIF32ASZFU4Y";
    const recipient = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 8)).publicKey();
    const transaction = { built: {} };
    const buildTokenTransfer = vi.fn(async () => transaction);
    const signAndSubmit = vi.fn(async () => ({ success: true, hash: "transfer-hash" }));
    const resolveConnectedContextRuleIds = vi.fn(async () => [11]);
    const { xdr: sdkXdr } = await import("@stellar/stellar-sdk");

    await SmartAccountKit.prototype.transfer.call(
      {
        _contractId: contractId,
        requireWallet: vi.fn(() => ({ wallet: {} })),
        buildTokenTransfer,
        signAndSubmit,
        resolveConnectedContextRuleIds,
        rpc: {
          simulateTransaction: vi.fn(async () => ({
            result: { retval: sdkXdr.ScVal.scvU32(7) },
          })),
        },
        networkPassphrase: "Test SDF Network ; September 2015",
        timeoutInSeconds: 30,
      } as unknown as SmartAccountKit,
      contractId,
      recipient,
      2,
      { credentialId: "cred-override" }
    );

    const [, signOptions] = signAndSubmit.mock.calls[0];
    await expect(signOptions.resolveContextRuleIds(makeAuthEntry(), 0)).resolves.toEqual([11]);
    expect(resolveConnectedContextRuleIds).toHaveBeenCalledWith(
      expect.any(xdr.SorobanAuthorizationEntry),
      "cred-override",
      expect.anything()
    );
  });

  it("signAndSubmit defaults context rule resolution to the requested credential", async () => {
    const authEntry = makeAuthEntry();
    const transaction = {
      built: {
        operations: [
          {
            type: "invokeHostFunction",
            func: xdr.HostFunction.hostFunctionTypeInvokeContract(
              new xdr.InvokeContractArgs({
                contractAddress: Address.fromString("CDANWYENKH6PTTY6GDTMDAMYRHMU4SBRPX5NUDYDMTYVOIF32ASZFU4Y").toScAddress(),
                functionName: "set_config",
                args: [],
              })
            ),
          },
        ],
      },
      simulationData: {
        result: {
          auth: [authEntry],
        },
      },
    };
    const txResult = { success: true, hash: "tx-hash" };
    const resolveConnectedContextRuleIds = vi.fn(async () => [9]);
    const preparedTx = {
      sign: vi.fn(),
    };
    const signResimulateAndPrepare = vi.fn(async (_func, _auth, signOptions) => {
      await signOptions.resolveContextRuleIds(authEntry, 0);
      return preparedTx;
    });
    const sendAndPoll = vi.fn(async () => txResult);

    const result = await SmartAccountKit.prototype.signAndSubmit.call(
      {
        _contractId: "CABC",
        signResimulateAndPrepare,
        shouldUseFeeSponsoring: vi.fn(() => false),
        hasSourceAccountAuth: vi.fn(() => false),
        sendAndPoll,
        deployerKeypair: Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)),
        resolveConnectedContextRuleIds,
      } as unknown as SmartAccountKit,
      transaction as any,
      {
        credentialId: "cred-override",
        allowWalletMutation: true,
      } as any
    );

    expect(result).toEqual(txResult);
    expect(resolveConnectedContextRuleIds).toHaveBeenCalledWith(expect.any(xdr.SorobanAuthorizationEntry), "cred-override", expect.anything());
    expect(signResimulateAndPrepare).toHaveBeenCalledTimes(1);
    expect(signResimulateAndPrepare.mock.calls[0][2]).toHaveProperty(
      "allowWalletMutation",
      undefined
    );
    expect(sendAndPoll).toHaveBeenCalledWith(preparedTx, { forceMethod: undefined });
  });

  it("validates authDigestSchemes when the kit is constructed", () => {
    const config = {
      rpcUrl: "https://rpc.example",
      networkPassphrase: Networks.TESTNET,
      accountWasmHash: "00".repeat(32),
      webauthnVerifierAddress: "CEXAMPLE",
    };

    expect(
      () => new SmartAccountKit({
        ...config,
        authDigestSchemes: { ["ab".repeat(32)]: "preimage-v1" },
      })
    ).not.toThrow();
    expect(
      () => new SmartAccountKit({
        ...config,
        authDigestSchemes: { "not-a-hash": "preimage-v1" },
      })
    ).toThrow(ValidationError);
    expect(
      () => new SmartAccountKit({
        ...config,
        authDigestSchemes: { ["ab".repeat(32)]: "concat" as never },
      })
    ).toThrow(ValidationError);
  });

  it("clears in-memory connection and emits walletDisconnected when silent restore expires", async () => {
    const storage = new MemoryStorage();
    await storage.saveSession({
      contractId: "CACTIVE123",
      credentialId: "cred-active",
      connectedAt: 1,
      expiresAt: 10,
    });
    const kit = new SmartAccountKit({
      rpcUrl: "https://soroban-testnet.stellar.org",
      networkPassphrase: Networks.TESTNET,
      accountWasmHash: PREIMAGE_HASH,
      webauthnVerifierAddress: "CEXAMPLE",
      storage,
      indexerUrl: false,
      horizonUrl: false,
    });
    (kit as unknown as { _contractId?: string; _credentialId?: string })._contractId =
      "CACTIVE123";
    (kit as unknown as { _contractId?: string; _credentialId?: string })._credentialId =
      "cred-active";
    const disconnected = vi.fn();
    kit.events.on("walletDisconnected", disconnected);

    expect(kit.isConnected).toBe(true);
    await expect(kit.connectWallet()).resolves.toBeNull();
    expect(kit.isConnected).toBe(false);
    expect(disconnected).toHaveBeenCalledWith({ contractId: "CACTIVE123" });
  });

  it("prefers the currently connected credential in SignerManager.addPasskey()", async () => {
    const storage = new MemoryStorage();
    const contractId = "CWALLET123";
    const baseCred = {
      publicKey: new Uint8Array(65).fill(4),
      contractId,
      createdAt: 1,
      deploymentStatus: "deployed" as const,
      birthWasmHash: "aa".repeat(32),
      creationTransactionHash: "11".repeat(32),
      creationLedger: 100,
    };
    await storage.save({
      ...baseCred,
      credentialId: "cred-other",
      birthConstructorArgsHash: "other-hash",
    });
    await storage.save({
      ...baseCred,
      credentialId: "cred-connected",
      birthConstructorArgsHash: "connected-hash",
    });

    const kit = new SmartAccountKit({
      rpcUrl: "https://soroban-testnet.stellar.org",
      networkPassphrase: Networks.TESTNET,
      accountWasmHash: PREIMAGE_HASH,
      webauthnVerifierAddress: "CEXAMPLE",
      storage,
      indexerUrl: false,
      horizonUrl: false,
    });
    (kit as unknown as { _contractId?: string; _credentialId?: string })._contractId =
      contractId;
    (kit as unknown as { _contractId?: string; _credentialId?: string })._credentialId =
      "cred-connected";
    (kit as unknown as { wallet: unknown }).wallet = {
      add_signer: vi.fn().mockResolvedValue({ result: 1 }),
    };
    vi.spyOn(
      kit as unknown as { createPasskey: () => Promise<unknown> },
      "createPasskey"
    ).mockResolvedValue({
      rawResponse: { response: { transports: ["internal"] } },
      credentialId: "cred-new-secondary",
      publicKey: new Uint8Array(65).fill(4),
    });

    await kit.signers.addPasskey(0, "App", "alice");
    const saved = await storage.get("cred-new-secondary");
    expect(saved?.birthConstructorArgsHash).toBe("connected-hash");
  });

  it("prevents a stale failed silent restore from erasing a newer session or disconnecting a newer connection (both different and same wallet/ms)", async () => {
    const now = Date.now();
    for (const sameWallet of [false, true]) {
      const storage = new MemoryStorage();
      const initialSession = {
        contractId: "CWALLET_A",
        credentialId: "cred-a",
        connectedAt: now,
        expiresAt: now + 60_000,
      };
      await storage.saveSession(initialSession);

      const kit = new SmartAccountKit({
        rpcUrl: "https://soroban-testnet.stellar.org",
        networkPassphrase: Networks.TESTNET,
        accountWasmHash: PREIMAGE_HASH,
        webauthnVerifierAddress: "CEXAMPLE",
        storage,
        indexerUrl: false,
        horizonUrl: false,
      });

      const disconnected = vi.fn();
      kit.events.on("walletDisconnected", disconnected);

      let rejectStale!: (err: unknown) => void;
      let staleStarted!: () => void;
      const staleStartedPromise = new Promise<void>((resolve) => {
        staleStarted = resolve;
      });
      const stalePromise = new Promise<never>((_resolve, reject) => {
        rejectStale = reject;
      });
      const connectSpy = vi
        .spyOn(
          kit as unknown as {
            connectWithCredentials: (...args: unknown[]) => Promise<unknown>;
          },
          "connectWithCredentials"
        )
        .mockImplementationOnce(() => {
          staleStarted();
          return stalePromise;
        })
        .mockImplementationOnce(async () => {
          const targetContract = sameWallet ? "CWALLET_A" : "CWALLET_B";
          const targetCred = sameWallet ? "cred-a" : "cred-b";
          // Intentionally use the exact same `now` timestamp to exercise the
          // same-millisecond session-equality edge case.
          await storage.saveSession({
            contractId: targetContract,
            credentialId: targetCred,
            connectedAt: now,
            expiresAt: now + 60_000,
          });
          (
            kit as unknown as {
              setConnectedState: (c: string, id: string) => void;
            }
          ).setConnectedState(targetContract, targetCred);
          return {
            contractId: targetContract,
            credentialId: targetCred,
            credential: {
              credentialId: targetCred,
              publicKey: new Uint8Array(65).fill(4),
              contractId: targetContract,
              createdAt: now,
            },
          };
        });

      const restore1 = kit.connectWallet();
      await staleStartedPromise;
      // Start and finish a newer explicit connection while restore1 is still in flight
      const newer = await kit.connectWallet({
        contractId: sameWallet ? "CWALLET_A" : "CWALLET_B",
        credentialId: sameWallet ? "cred-a" : "cred-b",
      });
      expect(newer?.contractId).toBe(sameWallet ? "CWALLET_A" : "CWALLET_B");

      // Now release restore1's stale ownership failure
      const { WalletOwnershipError } = await import("./errors");
      rejectStale(new WalletOwnershipError("stale rule 3000"));
      await expect(restore1).resolves.toBeNull();

      // Newer connection and newer saved session MUST remain intact, with zero disconnect event
      expect(kit.isConnected).toBe(true);
      expect(kit.contractId).toBe(sameWallet ? "CWALLET_A" : "CWALLET_B");
      expect(await storage.getSession()).toEqual({
        contractId: sameWallet ? "CWALLET_A" : "CWALLET_B",
        credentialId: sameWallet ? "cred-a" : "cred-b",
        connectedAt: now,
        expiresAt: now + 60_000,
      });
      expect(disconnected).not.toHaveBeenCalled();
      connectSpy.mockRestore();
    }
  });
});
