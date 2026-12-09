import "fake-indexeddb/auto";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/browser";
import { Address, Keypair, Networks, StrKey, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { base64UrlDecode, base64UrlEncode } from "../bytes.js";
import {
  SmartAccountError,
  SmartAccountErrorCode,
  ValidationError,
  WalletAmbiguousError,
  WalletCodeNotAcceptedError,
  WalletFactoryError,
  WalletNotFoundError,
  WalletOwnershipError,
  WalletProvenanceError,
} from "../errors.js";
import { SmartAccountKit } from "../kit.js";
import {
  IndexedDBStorage,
  LocalStorageAdapter,
  MemoryStorage,
} from "../storage/index.js";
import type { StorageAdapter, StoredCredential } from "../types.js";
import { deriveFactoryWalletAddress, instanceLedgerKey } from "./wallet-factory.js";

const VERIFIER = StrKey.encodeContract(Buffer.alloc(32, 0x11));
const FACTORY_A = StrKey.encodeContract(Buffer.alloc(32, 0x22));
const FACTORY_B = StrKey.encodeContract(Buffer.alloc(32, 0x33));
const FACTORY_WASM_A = "aa".repeat(32);
const FACTORY_WASM_B = "bb".repeat(32);
const ACCOUNT_WASM_A = "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1";
const ACCOUNT_WASM_B = "203e2970d9fed24fb5fca2e0aeebb3c1e4648b76dd6601567178e6474c9fec6f";
const UNACCEPTED_WASM = "ff".repeat(32);
const RP_ID = "app.example.com";
const ORIGIN = "https://app.example.com";

interface MockPasskey {
  credentialId: string;
  rawId: Uint8Array;
  publicKey: Uint8Array;
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"];
}

function generatePasskey(seedTag: string): MockPasskey {
  const kp = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = kp.publicKey.export({ format: "der", type: "spki" });
  const publicKey = new Uint8Array(spki.subarray(spki.length - 65));
  const rawId = new Uint8Array(createHash("sha256").update(seedTag).digest().subarray(0, 24));
  const credentialId = base64UrlEncode(rawId);
  return { credentialId, rawId, publicKey, privateKey: kp.privateKey };
}

function buildAssertion(
  passkey: MockPasskey,
  options: PublicKeyCredentialRequestOptionsJSON,
  overrides: {
    rpId?: string;
    origin?: string;
    signWith?: MockPasskey["privateKey"];
    userVerified?: boolean;
  } = {}
): AuthenticationResponseJSON {
  const rpId = overrides.rpId ?? options.rpId ?? RP_ID;
  const origin = overrides.origin ?? ORIGIN;
  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: "webauthn.get",
      challenge: options.challenge,
      origin,
    })
  );
  const rpHash = createHash("sha256").update(rpId).digest();
  const flags = Buffer.from([overrides.userVerified === false ? 0x01 : 0x05]);
  const signCount = Buffer.alloc(4);
  const authenticatorData = Buffer.concat([rpHash, flags, signCount]);
  const clientDataHash = createHash("sha256").update(clientDataJSON).digest();
  const signedBytes = Buffer.concat([authenticatorData, clientDataHash]);
  const derSig = cryptoSign(
    "sha256",
    signedBytes,
    overrides.signWith ?? passkey.privateKey
  );

  return {
    id: passkey.credentialId,
    rawId: passkey.credentialId,
    type: "public-key",
    response: {
      clientDataJSON: base64UrlEncode(clientDataJSON),
      authenticatorData: base64UrlEncode(authenticatorData),
      signature: base64UrlEncode(derSig),
    },
    clientExtensionResults: {},
  };
}

function makeInstanceEntry(params: {
  contractId: string;
  keyContractId?: string;
  wasmHash: string;
  storage?: xdr.ScMapEntry[];
  liveUntilLedgerSeq?: number;
  lastModifiedLedgerSeq?: number;
}) {
  return {
    key: instanceLedgerKey(params.keyContractId ?? params.contractId),
    val: xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: xdr.ExtensionPoint.v0(),
        contract: Address.fromString(params.contractId).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent,
        val: xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableWasm(
              Buffer.from(params.wasmHash, "hex")
            ),
            storage: params.storage ?? [],
          })
        ),
      })
    ),
    liveUntilLedgerSeq: params.liveUntilLedgerSeq ?? 20_000,
    lastModifiedLedgerSeq: params.lastModifiedLedgerSeq ?? 10_000,
  };
}

function makeFactoryStorage(accountWasmHash: string): xdr.ScMapEntry[] {
  return [
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("wasm"),
      val: xdr.ScVal.scvBytes(Buffer.from(accountWasmHash, "hex")),
    }),
  ];
}

function encodeContextRuleScVal(params: {
  id: number;
  signers: { publicKey: Uint8Array; credentialId: string }[];
  validUntil?: number;
}): xdr.ScVal {
  const signerVals = params.signers.map((s) => {
    const keyData = Buffer.concat([
      Buffer.from(s.publicKey),
      base64UrlDecode(s.credentialId),
    ]);
    return xdr.ScVal.scvVec([
      xdr.ScVal.scvSymbol("External"),
      Address.fromString(VERIFIER).toScVal(),
      xdr.ScVal.scvBytes(keyData),
    ]);
  });

  // Keys sorted bytewise to match Soroban struct ScMap encoding.
  const entries = [
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("context_type"),
      val: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Default")]),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("id"),
      val: xdr.ScVal.scvU32(params.id),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("name"),
      val: xdr.ScVal.scvString("default"),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("policies"),
      val: xdr.ScVal.scvVec([]),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("policy_ids"),
      val: xdr.ScVal.scvVec([]),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("signer_ids"),
      val: xdr.ScVal.scvVec(params.signers.map((_, i) => xdr.ScVal.scvU32(i))),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("signers"),
      val: xdr.ScVal.scvVec(signerVals),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("valid_until"),
      val:
        params.validUntil !== undefined
          ? xdr.ScVal.scvU32(params.validUntil)
          : xdr.ScVal.scvVoid(),
    }),
  ];
  return xdr.ScVal.scvMap(entries);
}

interface MockChainState {
  passphrase: string;
  batchLedger: number;
  simLedger: number;
  instances: Map<string, ReturnType<typeof makeInstanceEntry>>;
  rules: Map<string, Map<number, { signers: { publicKey: Uint8Array; credentialId: string }[]; validUntil?: number }>>;
}

function attachMockRpc(kit: SmartAccountKit, state: MockChainState) {
  const getNetwork = vi
    .spyOn(kit.rpc, "getNetwork")
    .mockImplementation(async () => ({ passphrase: state.passphrase }) as never);
  const getLatestLedger = vi
    .spyOn(kit.rpc, "getLatestLedger")
    .mockImplementation(async () => ({ sequence: state.simLedger }) as never);
  const getLedgerEntries = vi
    .spyOn(kit.rpc, "getLedgerEntries")
    .mockImplementation(async (...keys: xdr.LedgerKey[]) => {
      const entries = [];
      for (const key of keys) {
        const b64 = key.toXdr("base64");
        for (const entry of state.instances.values()) {
          if (entry.key.toXdr("base64") === b64) {
            entries.push(entry);
          }
        }
      }
      return { latestLedger: state.batchLedger, entries } as never;
    });
  const simulateTransaction = vi
    .spyOn(kit.rpc, "simulateTransaction")
    .mockImplementation(async (tx: unknown) => {
      const typedTx = tx as {
        operations: Array<{ type: string; func?: xdr.HostFunction }>;
      };
      const op = typedTx.operations[0];
      if (
        op?.type === "invokeHostFunction" &&
        op.func?.type === "hostFunctionTypeInvokeContract"
      ) {
        const invoke = op.func.invokeContract;
        const contractId = Address.fromScAddress(invoke.contractAddress).toString();
        const fnName = invoke.functionName.toString();
        if (fnName === "get_context_rule") {
          const ruleId = invoke.args[0]!.u32;
          const rule = state.rules.get(contractId)?.get(ruleId);
          if (!rule) {
            return {
              latestLedger: state.simLedger,
              error: "HostError: Error(Contract, #3000)",
            } as never;
          }
          return {
            latestLedger: state.simLedger,
            result: {
              retval: encodeContextRuleScVal({
                id: ruleId,
                signers: rule.signers,
                validUntil: rule.validUntil,
              }),
              auth: [],
            },
            transactionData: new xdr.SorobanTransactionData({
              ext: xdr.ExtensionPoint.v0(),
              resources: new xdr.SorobanResources({
                footprint: new xdr.LedgerFootprint({ readOnly: [], readWrite: [] }),
                instructions: 100,
                diskReadBytes: 0,
                writeBytes: 0,
              }),
              resourceFee: xdr.Int64.fromString("100"),
            }),
            minResourceFee: "100",
            events: [],
          } as never;
        }
      }
      return { latestLedger: state.simLedger, error: "unexpected simulation call" } as never;
    });

  return { getNetwork, getLatestLedger, getLedgerEntries, simulateTransaction };
}

function createKitWithFactory(params: {
  storage?: StorageAdapter;
  factories?: Array<{
    address: string;
    factoryWasmHash: string;
    accountWasmHash: string;
    label?: string;
  }>;
  passkeys: MockPasskey[];
  activePasskey?: () => MockPasskey;
  rpId?: string;
  networkPassphrase?: string;
  acceptedWasmHashes?: string[];
  acceptedBirthWasmHashes?: string[];
  onStartAuth?: (optionsJSON: PublicKeyCredentialRequestOptionsJSON) => AuthenticationResponseJSON;
  onStartReg?: () => RegistrationResponseJSON;
}) {
  const storage = params.storage ?? new MemoryStorage();
  const networkPassphrase = params.networkPassphrase ?? Networks.TESTNET;
  const factories = params.factories ?? [
    {
      address: FACTORY_A,
      factoryWasmHash: FACTORY_WASM_A,
      accountWasmHash: ACCOUNT_WASM_A,
      label: "Factory A",
    },
  ];
  const startAuthentication = vi.fn(
    async ({ optionsJSON }: { optionsJSON: PublicKeyCredentialRequestOptionsJSON }) => {
      if (params.onStartAuth) return params.onStartAuth(optionsJSON);
      const chosen = params.activePasskey
        ? params.activePasskey()
        : optionsJSON.allowCredentials?.[0]
          ? params.passkeys.find((p) => p.credentialId === optionsJSON.allowCredentials![0]!.id) ??
            params.passkeys[0]!
          : params.passkeys[0]!;
      return buildAssertion(chosen, optionsJSON, { rpId: params.rpId ?? RP_ID });
    }
  );
  const startRegistration = vi.fn(async () => {
    if (params.onStartReg) return params.onStartReg();
    throw new Error("unexpected startRegistration");
  });

  const kit = new SmartAccountKit({
    rpcUrl: "https://soroban-testnet.stellar.org",
    networkPassphrase,
    accountWasmHash: ACCOUNT_WASM_A,
    acceptedWasmHashes: params.acceptedWasmHashes ?? [ACCOUNT_WASM_A, ACCOUNT_WASM_B],
    acceptedBirthWasmHashes: params.acceptedBirthWasmHashes ?? [ACCOUNT_WASM_A, ACCOUNT_WASM_B],
    webauthnVerifierAddress: VERIFIER,
    rpId: "rpId" in params ? params.rpId : RP_ID,
    allowedOrigins: [ORIGIN],
    indexerUrl: false,
    horizonUrl: false,
    storage,
    walletFactories: factories,
    webAuthn: {
      startAuthentication: startAuthentication as never,
      startRegistration: startRegistration as never,
    },
  });

  return { kit, storage, startAuthentication, startRegistration };
}

describe("wallet-factory mode end-to-end", () => {
  it("fails fast on createWallet() and credentials.deploy() before opening a passkey prompt", async () => {
    const pk = generatePasskey("connect-only");
    const { kit, startRegistration } = createKitWithFactory({ passkeys: [pk] });

    await expect(kit.createWallet("App", "alice")).rejects.toMatchObject({
      code: SmartAccountErrorCode.INVALID_CONFIG,
    });
    expect(startRegistration).not.toHaveBeenCalled();

    await kit.credentials.save({
      credentialId: pk.credentialId,
      publicKey: pk.publicKey,
    });
    await expect(kit.credentials.deploy(pk.credentialId)).rejects.toMatchObject({
      code: SmartAccountErrorCode.INVALID_CONFIG,
    });
  });

  it("connects across all 6 connectWallet shapes and restores silently in 1 batch + 1 simulation", async () => {
    const pk = generatePasskey("six-shapes");
    const derived = deriveFactoryWalletAddress({
      factory: FACTORY_A,
      networkPassphrase: Networks.TESTNET,
      webauthnVerifierAddress: VERIFIER,
      publicKey: pk.publicKey,
      credentialId: pk.credentialId,
    });

    const state: MockChainState = {
      passphrase: Networks.TESTNET,
      batchLedger: 10_000,
      simLedger: 10_001,
      instances: new Map([
        [
          FACTORY_A,
          makeInstanceEntry({
            contractId: FACTORY_A,
            wasmHash: FACTORY_WASM_A,
            storage: makeFactoryStorage(ACCOUNT_WASM_A),
          }),
        ],
        [
          derived.contractId,
          makeInstanceEntry({
            contractId: derived.contractId,
            wasmHash: ACCOUNT_WASM_A,
          }),
        ],
      ]),
      rules: new Map([
        [
          derived.contractId,
          new Map([
            [0, { signers: [{ publicKey: pk.publicKey, credentialId: pk.credentialId }] }],
          ]),
        ],
      ]),
    };

    const { kit, storage, startAuthentication } = createKitWithFactory({
      passkeys: [pk],
    });
    const rpc = attachMockRpc(kit, state);

    // 1. {} with empty storage -> null, no prompt, no RPC
    await expect(kit.connectWallet()).resolves.toBeNull();
    expect(startAuthentication).not.toHaveBeenCalled();
    expect(rpc.getLedgerEntries).not.toHaveBeenCalled();

    // 2. { prompt: true } -> cold connect
    const prompted = await kit.connectWallet({ prompt: true });
    expect(prompted?.contractId).toBe(derived.contractId);
    expect(prompted?.credentialId).toBe(pk.credentialId);
    expect(kit.isConnected).toBe(true);
    expect(rpc.getLedgerEntries).toHaveBeenCalledTimes(1);
    expect(rpc.simulateTransaction).toHaveBeenCalledTimes(1);
    expect(rpc.getNetwork).not.toHaveBeenCalled();
    const saved = await storage.get(pk.credentialId);
    expect(saved?.factoryApproval).toEqual({
      factoryId: FACTORY_A,
      factoryWasmHash: FACTORY_WASM_A,
      accountWasmHash: ACCOUNT_WASM_A,
      primaryCredentialId: pk.credentialId,
      primaryPublicKeyHex: Buffer.from(pk.publicKey).toString("hex"),
      rpId: RP_ID,
    });
    expect(saved?.creationTransactionHash).toBeUndefined();
    expect(saved?.birthConstructorArgsHash).toBeUndefined();

    // 3. {} silent restore -> 0 prompts, 1 batch ([factoryKey, walletKey]), 1 simulation
    rpc.getLedgerEntries.mockClear();
    rpc.simulateTransaction.mockClear();
    startAuthentication.mockClear();
    const restored = await kit.connectWallet();
    expect(restored?.contractId).toBe(derived.contractId);
    expect(startAuthentication).not.toHaveBeenCalled();
    expect(rpc.getLedgerEntries).toHaveBeenCalledTimes(1);
    expect(rpc.getLedgerEntries.mock.calls[0]).toHaveLength(2);
    expect(rpc.simulateTransaction).toHaveBeenCalledTimes(1);

    // 4. { credentialId } -> zero-prompt restore when locally approved
    startAuthentication.mockClear();
    const byCred = await kit.connectWallet({ credentialId: pk.credentialId });
    expect(byCred?.contractId).toBe(derived.contractId);
    expect(startAuthentication).not.toHaveBeenCalled();

    // 5. { contractId, credentialId } -> zero-prompt restore when locally approved
    const byBoth = await kit.connectWallet({
      contractId: derived.contractId,
      credentialId: pk.credentialId,
    });
    expect(byBoth?.contractId).toBe(derived.contractId);
    expect(startAuthentication).not.toHaveBeenCalled();

    // 6. { contractId } only -> restores matching session, or prompts when no session
    await storage.clearSession();
    const byContractOnly = await kit.connectWallet({ contractId: derived.contractId });
    expect(byContractOnly?.contractId).toBe(derived.contractId);
    expect(startAuthentication).toHaveBeenCalledTimes(1);

    // 7. { fresh: true } -> always prompts, defers storage.get until after startAuthentication
    const callOrder: string[] = [];
    const origGet = storage.get.bind(storage);
    vi.spyOn(storage, "get").mockImplementation(async (id) => {
      callOrder.push("storage.get");
      return origGet(id);
    });
    startAuthentication.mockImplementationOnce(async ({ optionsJSON }) => {
      callOrder.push("startAuthentication");
      return buildAssertion(pk, optionsJSON);
    });
    const fresh = await kit.connectWallet({ fresh: true });
    expect(fresh?.contractId).toBe(derived.contractId);
    expect(callOrder[0]).toBe("startAuthentication");
  });

  it("throws WalletAmbiguousError with frozen detached candidates (no selection handle) and connects on targeted retry", async () => {
    const pk = generatePasskey("ambiguous");
    const derivedA = deriveFactoryWalletAddress({
      factory: FACTORY_A,
      networkPassphrase: Networks.TESTNET,
      webauthnVerifierAddress: VERIFIER,
      publicKey: pk.publicKey,
      credentialId: pk.credentialId,
    });
    const derivedB = deriveFactoryWalletAddress({
      factory: FACTORY_B,
      networkPassphrase: Networks.TESTNET,
      webauthnVerifierAddress: VERIFIER,
      publicKey: pk.publicKey,
      credentialId: pk.credentialId,
    });

    const state: MockChainState = {
      passphrase: Networks.TESTNET,
      batchLedger: 10_000,
      simLedger: 10_000,
      instances: new Map([
        [
          FACTORY_A,
          makeInstanceEntry({
            contractId: FACTORY_A,
            wasmHash: FACTORY_WASM_A,
            storage: makeFactoryStorage(ACCOUNT_WASM_A),
          }),
        ],
        [
          FACTORY_B,
          makeInstanceEntry({
            contractId: FACTORY_B,
            wasmHash: FACTORY_WASM_B,
            storage: makeFactoryStorage(ACCOUNT_WASM_B),
          }),
        ],
        [
          derivedA.contractId,
          makeInstanceEntry({ contractId: derivedA.contractId, wasmHash: ACCOUNT_WASM_A }),
        ],
        [
          derivedB.contractId,
          makeInstanceEntry({ contractId: derivedB.contractId, wasmHash: ACCOUNT_WASM_B }),
        ],
      ]),
      rules: new Map([
        [
          derivedB.contractId,
          new Map([[0, { signers: [{ publicKey: pk.publicKey, credentialId: pk.credentialId }] }]]),
        ],
      ]),
    };

    const { kit } = createKitWithFactory({
      passkeys: [pk],
      factories: [
        { address: FACTORY_A, factoryWasmHash: FACTORY_WASM_A, accountWasmHash: ACCOUNT_WASM_A, label: "Old" },
        { address: FACTORY_B, factoryWasmHash: FACTORY_WASM_B, accountWasmHash: ACCOUNT_WASM_B, label: "New" },
      ],
    });
    attachMockRpc(kit, state);

    let caught: unknown;
    try {
      await kit.connectWallet({ prompt: true });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(WalletAmbiguousError);
    const err = caught as WalletAmbiguousError;
    expect(err.contractIds).toEqual([derivedA.contractId, derivedB.contractId]);
    expect(err.credentialId).toBe(pk.credentialId);
    expect(err.candidates).toHaveLength(2);
    expect("selection" in err).toBe(false);
    expect(Object.isFrozen(err.contractIds)).toBe(true);
    expect(Object.isFrozen(err.candidates)).toBe(true);
    expect(Object.isFrozen(err.candidates![0])).toBe(true);
    expect(() => err.toDetailedString()).not.toThrow();

    // Targeted retry resolves cleanly
    const connected = await kit.connectWallet({
      contractId: derivedB.contractId,
      credentialId: err.credentialId,
    });
    expect(connected?.contractId).toBe(derivedB.contractId);
  });

  it("compares rule valid_until against Math.max(batchLedger, simLedger) and handles silent restore edge cases", async () => {
    const pk = generatePasskey("restore-checks");
    const derived = deriveFactoryWalletAddress({
      factory: FACTORY_A,
      networkPassphrase: Networks.TESTNET,
      webauthnVerifierAddress: VERIFIER,
      publicKey: pk.publicKey,
      credentialId: pk.credentialId,
    });

    const state: MockChainState = {
      passphrase: Networks.TESTNET,
      batchLedger: 10_000,
      simLedger: 10_005, // Newer than batchLedger!
      instances: new Map([
        [
          FACTORY_A,
          makeInstanceEntry({
            contractId: FACTORY_A,
            wasmHash: FACTORY_WASM_A,
            storage: makeFactoryStorage(ACCOUNT_WASM_A),
          }),
        ],
        [
          derived.contractId,
          makeInstanceEntry({ contractId: derived.contractId, wasmHash: ACCOUNT_WASM_A }),
        ],
      ]),
      rules: new Map([
        [
          derived.contractId,
          new Map([
            [
              0,
              {
                signers: [{ publicKey: pk.publicKey, credentialId: pk.credentialId }],
                validUntil: 10_002, // Valid at batchLedger=10_000, EXPIRED at simLedger=10_005!
              },
            ],
          ]),
        ],
      ]),
    };

    const { kit, storage } = createKitWithFactory({ passkeys: [pk] });
    const rpc = attachMockRpc(kit, state);

    await expect(kit.connectWallet({ prompt: true })).rejects.toThrow(
      WalletOwnershipError
    );

    // Fix expiration and connect
    state.rules.get(derived.contractId)!.get(0)!.validUntil = 20_000;
    await kit.connectWallet({ prompt: true });
    expect(kit.isConnected).toBe(true);

    // Malformed RPC during silent restore throws SmartAccountError and preserves session
    rpc.getLedgerEntries.mockResolvedValueOnce({
      latestLedger: 0,
      entries: [],
    });
    await expect(kit.connectWallet()).rejects.toThrow(SmartAccountError);
    expect(await storage.getSession()).not.toBeNull();

    // Wallet code downgraded to unaccepted -> silent restore clears session AND in-memory kit.isConnected
    state.instances.set(
      derived.contractId,
      makeInstanceEntry({ contractId: derived.contractId, wasmHash: UNACCEPTED_WASM })
    );
    await expect(kit.connectWallet()).resolves.toBeNull();
    expect(await storage.getSession()).toBeNull();
    expect(kit.isConnected).toBe(false);

    // Missing kit.rpId fails closed on silent restore
    state.instances.set(
      derived.contractId,
      makeInstanceEntry({ contractId: derived.contractId, wasmHash: ACCOUNT_WASM_A })
    );
    await kit.connectWallet({ prompt: true });
    const { kit: noRpIdKit } = createKitWithFactory({
      storage,
      passkeys: [pk],
      rpId: undefined,
    });
    attachMockRpc(noRpIdKit, state);
    await expect(noRpIdKit.connectWallet()).resolves.toBeNull();
  });

  it("recovers when cached publicKey is wrong/empty (no lockout) and preserves WalletOwnershipError on zero matches", async () => {
    const pk = generatePasskey("prefer-stored-key");
    const wrongPk = generatePasskey("wrong-key");
    const derived = deriveFactoryWalletAddress({
      factory: FACTORY_A,
      networkPassphrase: Networks.TESTNET,
      webauthnVerifierAddress: VERIFIER,
      publicKey: pk.publicKey,
      credentialId: pk.credentialId,
    });

    const state: MockChainState = {
      passphrase: Networks.TESTNET,
      batchLedger: 10_000,
      simLedger: 10_000,
      instances: new Map([
        [
          FACTORY_A,
          makeInstanceEntry({
            contractId: FACTORY_A,
            wasmHash: FACTORY_WASM_A,
            storage: makeFactoryStorage(ACCOUNT_WASM_A),
          }),
        ],
        [
          derived.contractId,
          makeInstanceEntry({ contractId: derived.contractId, wasmHash: ACCOUNT_WASM_A }),
        ],
      ]),
      rules: new Map([
        [
          derived.contractId,
          new Map([[0, { signers: [{ publicKey: pk.publicKey, credentialId: pk.credentialId }] }]]),
        ],
      ]),
    };

    const { kit, storage } = createKitWithFactory({ passkeys: [pk] });
    attachMockRpc(kit, state);

    // Corrupted cached key in storage -> fallback to P-256 recovery succeeds!
    await storage.save({
      credentialId: pk.credentialId,
      publicKey: wrongPk.publicKey,
      contractId: "",
      createdAt: 1,
      deploymentStatus: "pending",
    });
    const recovered = await kit.connectWallet({ prompt: true });
    expect(recovered?.contractId).toBe(derived.contractId);
    expect(Buffer.from(recovered!.credential.publicKey)).toEqual(Buffer.from(pk.publicKey));

    // Empty cached key -> fallback to P-256 recovery succeeds!
    await storage.clear();
    await storage.save({
      credentialId: pk.credentialId,
      publicKey: new Uint8Array(0),
      contractId: "",
      createdAt: 1,
      deploymentStatus: "pending",
    });
    const recoveredEmpty = await kit.connectWallet({ prompt: true });
    expect(recoveredEmpty?.contractId).toBe(derived.contractId);

    // Wrong signer when NO wallet matches recovered key -> preserves WalletOwnershipError (not WalletNotFoundError)
    await storage.clear();
    await storage.save({
      credentialId: pk.credentialId,
      publicKey: pk.publicKey,
      contractId: "",
      createdAt: 1,
      deploymentStatus: "pending",
    });
    const { kit: forgedKit } = createKitWithFactory({
      storage,
      passkeys: [pk],
      onStartAuth: (opts) => buildAssertion(pk, opts, { signWith: wrongPk.privateKey }),
    });
    attachMockRpc(forgedKit, state);
    await expect(forgedKit.connectWallet({ prompt: true })).rejects.toThrow(
      WalletOwnershipError
    );

    // Nonexistent wallet with no stale cached key -> WalletNotFoundError
    const unknownPk = generatePasskey("unknown-wallet");
    const { kit: notFoundKit } = createKitWithFactory({ passkeys: [unknownPk] });
    attachMockRpc(notFoundKit, state);
    await expect(notFoundKit.connectWallet({ prompt: true })).rejects.toThrow(
      WalletNotFoundError
    );
  });

  it("self-heals stale stored approvals across { prompt }, { credentialId }, and { contractId, credentialId }", async () => {
    const pk = generatePasskey("stale-heal");
    const derived = deriveFactoryWalletAddress({
      factory: FACTORY_A,
      networkPassphrase: Networks.TESTNET,
      webauthnVerifierAddress: VERIFIER,
      publicKey: pk.publicKey,
      credentialId: pk.credentialId,
    });
    const state: MockChainState = {
      passphrase: Networks.TESTNET,
      batchLedger: 10_000,
      simLedger: 10_000,
      instances: new Map([
        [
          FACTORY_A,
          makeInstanceEntry({
            contractId: FACTORY_A,
            wasmHash: FACTORY_WASM_A,
            storage: makeFactoryStorage(ACCOUNT_WASM_A),
          }),
        ],
        [
          derived.contractId,
          makeInstanceEntry({ contractId: derived.contractId, wasmHash: ACCOUNT_WASM_A }),
        ],
      ]),
      rules: new Map([
        [
          derived.contractId,
          new Map([[0, { signers: [{ publicKey: pk.publicKey, credentialId: pk.credentialId }] }]]),
        ],
      ]),
    };

    const seedStale = async (storage: StorageAdapter) => {
      await storage.clear();
      await storage.save({
        credentialId: pk.credentialId,
        publicKey: pk.publicKey,
        contractId: derived.contractId,
        createdAt: 1,
        isPrimary: true,
        deploymentStatus: "deployed",
        factoryApproval: {
          factoryId: FACTORY_A,
          factoryWasmHash: FACTORY_WASM_A,
          accountWasmHash: ACCOUNT_WASM_A,
          primaryCredentialId: pk.credentialId,
          primaryPublicKeyHex: Buffer.from(pk.publicKey).toString("hex"),
          rpId: "old.example.com", // stale rpId!
        },
      });
    };

    for (const opts of [
      { prompt: true },
      { credentialId: pk.credentialId },
      { contractId: derived.contractId, credentialId: pk.credentialId },
    ]) {
      const storage = new MemoryStorage();
      await seedStale(storage);
      const { kit } = createKitWithFactory({ storage, passkeys: [pk] });
      attachMockRpc(kit, state);
      const connected = await kit.connectWallet(opts);
      expect(connected?.contractId).toBe(derived.contractId);
      expect((await storage.get(pk.credentialId))?.factoryApproval?.rpId).toBe(RP_ID);
    }
  });

  it("isolates foreign-network and foreign-mode sessions and protects credentials reciprocally", async () => {
    const pk = generatePasskey("isolation");
    const derived = deriveFactoryWalletAddress({
      factory: FACTORY_A,
      networkPassphrase: Networks.TESTNET,
      webauthnVerifierAddress: VERIFIER,
      publicKey: pk.publicKey,
      credentialId: pk.credentialId,
    });
    const state: MockChainState = {
      passphrase: Networks.TESTNET,
      batchLedger: 10_000,
      simLedger: 10_000,
      instances: new Map([
        [
          FACTORY_A,
          makeInstanceEntry({
            contractId: FACTORY_A,
            wasmHash: FACTORY_WASM_A,
            storage: makeFactoryStorage(ACCOUNT_WASM_A),
          }),
        ],
        [
          derived.contractId,
          makeInstanceEntry({ contractId: derived.contractId, wasmHash: ACCOUNT_WASM_A }),
        ],
      ]),
      rules: new Map([
        [
          derived.contractId,
          new Map([[0, { signers: [{ publicKey: pk.publicKey, credentialId: pk.credentialId }] }]]),
        ],
      ]),
    };

    const storage = new MemoryStorage();
    const { kit: factoryKit } = createKitWithFactory({ storage, passkeys: [pk] });
    const rpc = attachMockRpc(factoryKit, state);
    await factoryKit.connectWallet({ prompt: true });
    const factorySession = await storage.getSession();
    expect(factorySession?.provenanceMode).toBe("factory");

    // 1. Foreign network factory kit ignores session without clearing it
    const { kit: mainnetFactoryKit } = createKitWithFactory({
      storage,
      passkeys: [pk],
      networkPassphrase: Networks.PUBLIC,
    });
    attachMockRpc(mainnetFactoryKit, { ...state, passphrase: Networks.PUBLIC });
    await expect(mainnetFactoryKit.connectWallet()).resolves.toBeNull();
    expect(await storage.getSession()).toEqual(factorySession);

    // 2. Deployer kit sharing storage ignores factory session, never corrupts factory credential on sync/syncAll, and refuses delete
    const deployerKit = new SmartAccountKit({
      rpcUrl: "https://soroban-testnet.stellar.org",
      networkPassphrase: Networks.TESTNET,
      accountWasmHash: ACCOUNT_WASM_A,
      webauthnVerifierAddress: VERIFIER,
      rpId: RP_ID,
      allowedOrigins: [ORIGIN],
      indexerUrl: false,
      horizonUrl: false,
      storage,
    });
    vi.spyOn(deployerKit.rpc, "getContractData").mockResolvedValue({} as never);
    vi.spyOn(deployerKit.rpc, "getLatestLedger").mockResolvedValue({ sequence: 10_000 } as never);
    await expect(deployerKit.connectWallet()).resolves.toBeNull();
    expect(await storage.getSession()).toEqual(factorySession);
    await expect(deployerKit.credentials.sync(pk.credentialId)).resolves.toBe(false);
    await deployerKit.credentials.syncAll();
    expect((await storage.get(pk.credentialId))?.deploymentStatus).toBe("deployed");
    await expect(deployerKit.credentials.delete(pk.credentialId)).rejects.toThrow(
      /another provenance mode/i
    );

    // 3. Factory kit protects foreign deployer rows, occupied rows, unverified rows, and RPC errors from deletion
    const deployerCred: StoredCredential = {
      credentialId: base64UrlEncode("deployer-cred-1"),
      publicKey: new Uint8Array(65).fill(0x04),
      contractId: StrKey.encodeContract(Buffer.alloc(32, 0x55)),
      createdAt: 1,
      deploymentStatus: "deployed",
      birthWasmHash: ACCOUNT_WASM_A,
      creationTransactionHash: "11".repeat(32),
      creationLedger: 500,
      birthConstructorArgsHash: "22".repeat(32),
    };
    await storage.save(deployerCred);
    await expect(factoryKit.credentials.sync(deployerCred.credentialId)).resolves.toBe(false);
    await expect(factoryKit.credentials.delete(deployerCred.credentialId)).rejects.toThrow(
      /another provenance mode/i
    );
    expect((await storage.get(deployerCred.credentialId))?.deploymentStatus).toBe("deployed");

    // Pending credential whose derived address IS absent can be deleted; if RPC errors, refused!
    const pendingPk = generatePasskey("pending-deletable");
    await storage.save({
      credentialId: pendingPk.credentialId,
      publicKey: pendingPk.publicKey,
      contractId: "",
      createdAt: 2,
      deploymentStatus: "pending",
    });
    rpc.getLedgerEntries.mockRejectedValueOnce(new Error("rpc down"));
    await expect(factoryKit.credentials.delete(pendingPk.credentialId)).rejects.toThrow(
      /could not be verified/i
    );
    await factoryKit.credentials.delete(pendingPk.credentialId);
    expect(await storage.get(pendingPk.credentialId)).toBeNull();
  });

  it("supports real signers.addPasskey() secondary restore on same device and rejects fresh-device secondary connect", async () => {
    const primary = generatePasskey("primary-signer");
    const secondary = generatePasskey("secondary-signer");
    const derived = deriveFactoryWalletAddress({
      factory: FACTORY_A,
      networkPassphrase: Networks.TESTNET,
      webauthnVerifierAddress: VERIFIER,
      publicKey: primary.publicKey,
      credentialId: primary.credentialId,
    });

    const state: MockChainState = {
      passphrase: Networks.TESTNET,
      batchLedger: 10_000,
      simLedger: 10_000,
      instances: new Map([
        [
          FACTORY_A,
          makeInstanceEntry({
            contractId: FACTORY_A,
            wasmHash: FACTORY_WASM_A,
            storage: makeFactoryStorage(ACCOUNT_WASM_A),
          }),
        ],
        [
          derived.contractId,
          makeInstanceEntry({ contractId: derived.contractId, wasmHash: ACCOUNT_WASM_A }),
        ],
      ]),
      rules: new Map([
        [
          derived.contractId,
          new Map([
            [0, { signers: [{ publicKey: primary.publicKey, credentialId: primary.credentialId }] }],
          ]),
        ],
      ]),
    };

    let currentPasskey = primary;
    const storage = new MemoryStorage();
    const { kit } = createKitWithFactory({
      storage,
      passkeys: [primary, secondary],
      activePasskey: () => currentPasskey,
    });
    attachMockRpc(kit, state);
    // Stub private createPasskey for deterministic real addPasskey() exercise
    vi.spyOn(kit as unknown as { createPasskey: () => Promise<unknown> }, "createPasskey").mockResolvedValue({
      rawResponse: { response: { transports: ["internal"] } },
      credentialId: secondary.credentialId,
      publicKey: secondary.publicKey,
    });

    await kit.connectWallet({ prompt: true });
    vi.spyOn(kit.wallet!, "add_signer").mockResolvedValue({
      result: 99,
    } as never);
    // Real SignerManager.addPasskey() call!
    const added = await kit.signers.addPasskey(0, "App", "backup-key");
    expect(added.credentialId).toBe(secondary.credentialId);
    const storedSecondary = await storage.get(secondary.credentialId);
    expect(storedSecondary?.isPrimary).toBe(false);
    expect(storedSecondary?.associationVerified).toBe(true);
    expect(storedSecondary?.factoryApproval?.primaryCredentialId).toBe(primary.credentialId);
    expect(storedSecondary?.creationTransactionHash).toBeUndefined();

    // Add secondary signer to live on-chain rule 0
    state.rules.get(derived.contractId)!.get(0)!.signers.push({
      publicKey: secondary.publicKey,
      credentialId: secondary.credentialId,
    });

    // Same-device secondary restore works via { credentialId } and via { prompt: true }
    const restoredSec = await kit.connectWallet({ credentialId: secondary.credentialId });
    expect(restoredSec?.contractId).toBe(derived.contractId);
    expect(restoredSec?.credentialId).toBe(secondary.credentialId);

    await storage.clearSession();
    currentPasskey = secondary;
    const promptedSec = await kit.connectWallet({ prompt: true });
    expect(promptedSec?.contractId).toBe(derived.contractId);
    expect(promptedSec?.credentialId).toBe(secondary.credentialId);

    // Fresh device (empty storage): secondary passkey is rejected even with explicit contractId
    const { kit: freshDeviceKit } = createKitWithFactory({
      storage: new MemoryStorage(),
      passkeys: [secondary],
    });
    attachMockRpc(freshDeviceKit, state);
    await expect(
      freshDeviceKit.connectWallet({ contractId: derived.contractId })
    ).rejects.toThrow(WalletProvenanceError);
  });

  it("persists factoryApproval and sessions across MemoryStorage (even without Buffer global), LocalStorageAdapter, and IndexedDBStorage", async () => {
    const pk = generatePasskey("storage-adapters");
    const derived = deriveFactoryWalletAddress({
      factory: FACTORY_A,
      networkPassphrase: Networks.TESTNET,
      webauthnVerifierAddress: VERIFIER,
      publicKey: pk.publicKey,
      credentialId: pk.credentialId,
    });
    const state: MockChainState = {
      passphrase: Networks.TESTNET,
      batchLedger: 10_000,
      simLedger: 10_000,
      instances: new Map([
        [
          FACTORY_A,
          makeInstanceEntry({
            contractId: FACTORY_A,
            wasmHash: FACTORY_WASM_A,
            storage: makeFactoryStorage(ACCOUNT_WASM_A),
          }),
        ],
        [
          derived.contractId,
          makeInstanceEntry({ contractId: derived.contractId, wasmHash: ACCOUNT_WASM_A }),
        ],
      ]),
      rules: new Map([
        [
          derived.contractId,
          new Map([[0, { signers: [{ publicKey: pk.publicKey, credentialId: pk.credentialId }] }]]),
        ],
      ]),
    };

    // Mock browser localStorage
    const lsMap = new Map<string, string>();
    const fakeLS = {
      getItem: (k: string) => lsMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        lsMap.set(k, v);
      },
      removeItem: (k: string) => {
        lsMap.delete(k);
      },
      clear: () => lsMap.clear(),
      key: (i: number) => [...lsMap.keys()][i] ?? null,
      get length() {
        return lsMap.size;
      },
    };
    vi.stubGlobal("localStorage", fakeLS);

    const idb = new IndexedDBStorage("sak-factory-e2e");
    const adapters: StorageAdapter[] = [
      new MemoryStorage(),
      new LocalStorageAdapter("sak-factory-test"),
      idb,
    ];

    try {
      for (const adapter of adapters) {
        const { kit } = createKitWithFactory({ storage: adapter, passkeys: [pk] });
        attachMockRpc(kit, state);
        const connected = await kit.connectWallet({ prompt: true });
        expect(connected?.contractId).toBe(derived.contractId);

        const { kit: kit2 } = createKitWithFactory({ storage: adapter, passkeys: [pk] });
        attachMockRpc(kit2, state);
        const restored = await kit2.connectWallet();
        expect(restored?.contractId).toBe(derived.contractId);
        expect(restored?.credential.factoryApproval?.factoryId).toBe(FACTORY_A);
      }

      // Verify MemoryStorage works without global Buffer (browser without polyfill)
      const mem = new MemoryStorage();
      const savedBuffer = globalThis.Buffer;
      vi.stubGlobal("Buffer", undefined);
      try {
        await mem.save({
          credentialId: pk.credentialId,
          publicKey: new Uint8Array(pk.publicKey),
          contractId: derived.contractId,
          createdAt: 1,
          factoryApproval: {
            factoryId: FACTORY_A,
            factoryWasmHash: FACTORY_WASM_A,
            accountWasmHash: ACCOUNT_WASM_A,
            primaryCredentialId: pk.credentialId,
            primaryPublicKeyHex: "04".padEnd(130, "a"),
            rpId: RP_ID,
          },
        });
        const got = await mem.get(pk.credentialId);
        expect(got?.factoryApproval?.factoryId).toBe(FACTORY_A);
        got!.factoryApproval!.factoryId = "mutated";
        expect((await mem.get(pk.credentialId))?.factoryApproval?.factoryId).toBe(FACTORY_A);
      } finally {
        vi.stubGlobal("Buffer", savedBuffer);
      }
    } finally {
      vi.unstubAllGlobals();
      await idb.close();
    }
  });

  it("falls through to discovery on { prompt: true } when a remembered primary wallet fails live ownership or acceptedWasmHashes", async () => {
    const pk = generatePasskey("prompt-escape-trap");
    const derivedA = deriveFactoryWalletAddress({
      factory: FACTORY_A,
      networkPassphrase: Networks.TESTNET,
      webauthnVerifierAddress: VERIFIER,
      publicKey: pk.publicKey,
      credentialId: pk.credentialId,
    });
    const derivedB = deriveFactoryWalletAddress({
      factory: FACTORY_B,
      networkPassphrase: Networks.TESTNET,
      webauthnVerifierAddress: VERIFIER,
      publicKey: pk.publicKey,
      credentialId: pk.credentialId,
    });

    const state: MockChainState = {
      passphrase: Networks.TESTNET,
      batchLedger: 10_000,
      simLedger: 10_000,
      instances: new Map([
        [
          FACTORY_A,
          makeInstanceEntry({
            contractId: FACTORY_A,
            wasmHash: FACTORY_WASM_A,
            storage: makeFactoryStorage(ACCOUNT_WASM_A),
          }),
        ],
        [
          FACTORY_B,
          makeInstanceEntry({
            contractId: FACTORY_B,
            wasmHash: FACTORY_WASM_B,
            storage: makeFactoryStorage(ACCOUNT_WASM_B),
          }),
        ],
        [
          derivedA.contractId,
          makeInstanceEntry({ contractId: derivedA.contractId, wasmHash: ACCOUNT_WASM_A }),
        ],
        [
          derivedB.contractId,
          makeInstanceEntry({ contractId: derivedB.contractId, wasmHash: ACCOUNT_WASM_B }),
        ],
      ]),
      rules: new Map([
        [
          derivedA.contractId,
          new Map([[0, { signers: [{ publicKey: pk.publicKey, credentialId: pk.credentialId }] }]]),
        ],
        [
          derivedB.contractId,
          new Map([[0, { signers: [{ publicKey: pk.publicKey, credentialId: pk.credentialId }] }]]),
        ],
      ]),
    };

    const storage = new MemoryStorage();
    const factories = [
      { address: FACTORY_A, factoryWasmHash: FACTORY_WASM_A, accountWasmHash: ACCOUNT_WASM_A, label: "Old" },
      { address: FACTORY_B, factoryWasmHash: FACTORY_WASM_B, accountWasmHash: ACCOUNT_WASM_B, label: "New" },
    ];
    const { kit } = createKitWithFactory({ storage, passkeys: [pk], factories });
    attachMockRpc(kit, state);

    // Connect to A so the device remembers A
    await kit.connectWallet({ contractId: derivedA.contractId, credentialId: pk.credentialId });

    // Case 1: Signer is rotated off wallet A's rule 0
    state.rules.get(derivedA.contractId)!.get(0)!.signers = [];
    // { prompt: true } clears bad session, prompts, and falls through to discovery -> WalletAmbiguousError (NOT trapped on WalletOwnershipError!)
    await expect(kit.connectWallet({ prompt: true })).rejects.toBeInstanceOf(
      WalletAmbiguousError
    );

    // Case 2: App drops A's account WASM from acceptedWasmHashes (keeping it in acceptedBirthWasmHashes)
    state.rules.get(derivedA.contractId)!.get(0)!.signers = [
      { publicKey: pk.publicKey, credentialId: pk.credentialId },
    ];
    const { kit: migratedKit } = createKitWithFactory({
      storage,
      passkeys: [pk],
      factories,
      acceptedWasmHashes: [ACCOUNT_WASM_B],
      acceptedBirthWasmHashes: [ACCOUNT_WASM_A, ACCOUNT_WASM_B],
    });
    attachMockRpc(migratedKit, state);
    await expect(migratedKit.connectWallet({ prompt: true })).rejects.toBeInstanceOf(
      WalletAmbiguousError
    );
  });

  it("propagates WalletFactoryError on silent restore without wiping the stored session, and supports occupied credential sync/delete cleanly", async () => {
    const pk = generatePasskey("factory-err-and-occupied");
    const derived = deriveFactoryWalletAddress({
      factory: FACTORY_A,
      networkPassphrase: Networks.TESTNET,
      webauthnVerifierAddress: VERIFIER,
      publicKey: pk.publicKey,
      credentialId: pk.credentialId,
    });
    const state: MockChainState = {
      passphrase: Networks.TESTNET,
      batchLedger: 10_000,
      simLedger: 10_000,
      instances: new Map([
        [
          FACTORY_A,
          makeInstanceEntry({
            contractId: FACTORY_A,
            wasmHash: FACTORY_WASM_A,
            storage: makeFactoryStorage(ACCOUNT_WASM_A),
          }),
        ],
        [
          derived.contractId,
          makeInstanceEntry({ contractId: derived.contractId, wasmHash: ACCOUNT_WASM_A }),
        ],
      ]),
      rules: new Map([
        [
          derived.contractId,
          new Map([[0, { signers: [{ publicKey: pk.publicKey, credentialId: pk.credentialId }] }]]),
        ],
      ]),
    };

    const storage = new MemoryStorage();
    const { kit } = createKitWithFactory({ storage, passkeys: [pk] });
    attachMockRpc(kit, state);
    await kit.connectWallet({ prompt: true });

    // Remove factory from RPC -> WalletFactoryError propagates and session is preserved
    state.instances.delete(FACTORY_A);
    await expect(kit.connectWallet()).rejects.toBeInstanceOf(WalletFactoryError);
    expect(await storage.getSession()).not.toBeNull();

    // Restore factory, test occupied pending credential sync, accurate syncAll counts, and deletion
    state.instances.set(
      FACTORY_A,
      makeInstanceEntry({
        contractId: FACTORY_A,
        wasmHash: FACTORY_WASM_A,
        storage: makeFactoryStorage(ACCOUNT_WASM_A),
      })
    );
    const occupiedPk = generatePasskey("occupied-pending");
    const occupiedDerived = deriveFactoryWalletAddress({
      factory: FACTORY_A,
      networkPassphrase: Networks.TESTNET,
      webauthnVerifierAddress: VERIFIER,
      publicKey: occupiedPk.publicKey,
      credentialId: occupiedPk.credentialId,
    });
    state.instances.set(
      occupiedDerived.contractId,
      makeInstanceEntry({ contractId: occupiedDerived.contractId, wasmHash: UNACCEPTED_WASM })
    );
    await storage.save({
      credentialId: occupiedPk.credentialId,
      publicKey: occupiedPk.publicKey,
      contractId: "",
      createdAt: 2,
      deploymentStatus: "pending",
    });
    // Also save a foreign deployed deployer credential to confirm syncAll does not miscount it as pending
    await storage.save({
      credentialId: base64UrlEncode("foreign-deployer-cred"),
      publicKey: new Uint8Array(65).fill(0x04),
      contractId: StrKey.encodeContract(Buffer.alloc(32, 0x66)),
      createdAt: 3,
      deploymentStatus: "deployed",
      birthWasmHash: ACCOUNT_WASM_A,
      creationTransactionHash: "33".repeat(32),
      creationLedger: 123,
      birthConstructorArgsHash: "44".repeat(32),
    });

    const summary = await kit.credentials.syncAll();
    expect(summary).toEqual({ deployed: 1, pending: 1, failed: 0 });
    expect((await storage.get(occupiedPk.credentialId))?.deploymentStatus).toBe("occupied");

    // Unapproved occupied row can be cleaned up via delete()
    await kit.credentials.delete(occupiedPk.credentialId);
    expect(await storage.get(occupiedPk.credentialId)).toBeNull();
  });

  it("prevents a stale failed factory silent restore from clearing a newer session or disconnecting a newer connection", async () => {
    const pk = generatePasskey("factory-stale-overlap");
    const derived = deriveFactoryWalletAddress({
      factory: FACTORY_A,
      networkPassphrase: Networks.TESTNET,
      webauthnVerifierAddress: VERIFIER,
      publicKey: pk.publicKey,
      credentialId: pk.credentialId,
    });
    const state: MockChainState = {
      passphrase: Networks.TESTNET,
      batchLedger: 10_000,
      simLedger: 10_000,
      instances: new Map([
        [
          FACTORY_A,
          makeInstanceEntry({
            contractId: FACTORY_A,
            wasmHash: FACTORY_WASM_A,
            storage: makeFactoryStorage(ACCOUNT_WASM_A),
          }),
        ],
        [
          derived.contractId,
          makeInstanceEntry({ contractId: derived.contractId, wasmHash: ACCOUNT_WASM_A }),
        ],
      ]),
      rules: new Map([
        [
          derived.contractId,
          new Map([[0, { signers: [{ publicKey: pk.publicKey, credentialId: pk.credentialId }] }]]),
        ],
      ]),
    };

    const storage = new MemoryStorage();
    const { kit } = createKitWithFactory({ storage, passkeys: [pk] });
    const rpc = attachMockRpc(kit, state);

    // Connect initially so a valid session and credential exist
    await kit.connectWallet({ prompt: true });
    const disconnected = vi.fn();
    kit.events.on("walletDisconnected", disconnected);

    // Hold the first silent restore's rule simulation while a fresh reconnect succeeds
    let releaseStale!: () => void;
    let staleHitSim!: () => void;
    const staleHitSimPromise = new Promise<void>((resolve) => {
      staleHitSim = resolve;
    });
    const staleGate = new Promise<void>((resolve) => {
      releaseStale = resolve;
    });
    const origSim = rpc.simulateTransaction.getMockImplementation()!;
    rpc.simulateTransaction.mockImplementationOnce(async () => {
      staleHitSim();
      await staleGate;
      return {
        latestLedger: 10_000,
        error: "HostError: Error(Contract, #3000)",
      } as never;
    });

    const restore1 = kit.connectWallet();
    await staleHitSimPromise;

    // Second connect succeeds cleanly for the exact same wallet & credential
    rpc.simulateTransaction.mockImplementation(origSim);
    const reconnected = await kit.connectWallet({ fresh: true });
    expect(reconnected?.contractId).toBe(derived.contractId);

    // Release stale failure -> MUST NOT wipe session or disconnect
    releaseStale();
    await expect(restore1).resolves.toBeNull();
    expect(kit.isConnected).toBe(true);
    expect(kit.contractId).toBe(derived.contractId);
    expect(await storage.getSession()).not.toBeNull();
    expect(disconnected).not.toHaveBeenCalled();
  });

  it("aborts a stale successful silent restore if disconnect() happened in flight", async () => {
    const pk = generatePasskey("stale-success-race");
    const derived = deriveFactoryWalletAddress({
      factory: FACTORY_A,
      networkPassphrase: Networks.TESTNET,
      webauthnVerifierAddress: VERIFIER,
      publicKey: pk.publicKey,
      credentialId: pk.credentialId,
    });
    const state: MockChainState = {
      passphrase: Networks.TESTNET,
      batchLedger: 10_000,
      simLedger: 10_000,
      instances: new Map([
        [
          FACTORY_A,
          makeInstanceEntry({
            contractId: FACTORY_A,
            wasmHash: FACTORY_WASM_A,
            storage: makeFactoryStorage(ACCOUNT_WASM_A),
          }),
        ],
        [
          derived.contractId,
          makeInstanceEntry({ contractId: derived.contractId, wasmHash: ACCOUNT_WASM_A }),
        ],
      ]),
      rules: new Map([
        [
          derived.contractId,
          new Map([[0, { signers: [{ publicKey: pk.publicKey, credentialId: pk.credentialId }] }]]),
        ],
      ]),
    };

    const storage = new MemoryStorage();
    const { kit } = createKitWithFactory({ storage, passkeys: [pk] });
    const rpc = attachMockRpc(kit, state);

    await kit.connectWallet({ prompt: true });
    const connected = vi.fn();
    kit.events.on("walletConnected", connected);

    let releaseRestore!: () => void;
    let restoreInFlight!: () => void;
    const inFlightPromise = new Promise<void>((resolve) => {
      restoreInFlight = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });
    const origSim = rpc.simulateTransaction.getMockImplementation()!;
    rpc.simulateTransaction.mockImplementationOnce(async (tx) => {
      restoreInFlight();
      await gate;
      return origSim(tx);
    });

    const staleRestore = kit.connectWallet();
    await inFlightPromise;

    await kit.disconnect();
    expect(kit.isConnected).toBe(false);
    expect(await storage.getSession()).toBeNull();

    releaseRestore();
    await expect(staleRestore).resolves.toBeNull();
    expect(kit.isConnected).toBe(false);
    expect(await storage.getSession()).toBeNull();
    expect(connected).not.toHaveBeenCalled();
  });

  it("scopes disconnect() to mode/network and refuses cross-mode credential overwrite", async () => {
    const pk = generatePasskey("cross-mode-guard");
    const derived = deriveFactoryWalletAddress({
      factory: FACTORY_A,
      networkPassphrase: Networks.TESTNET,
      webauthnVerifierAddress: VERIFIER,
      publicKey: pk.publicKey,
      credentialId: pk.credentialId,
    });
    const state: MockChainState = {
      passphrase: Networks.TESTNET,
      batchLedger: 10_000,
      simLedger: 10_000,
      instances: new Map([
        [
          FACTORY_A,
          makeInstanceEntry({
            contractId: FACTORY_A,
            wasmHash: FACTORY_WASM_A,
            storage: makeFactoryStorage(ACCOUNT_WASM_A),
          }),
        ],
        [
          derived.contractId,
          makeInstanceEntry({ contractId: derived.contractId, wasmHash: ACCOUNT_WASM_A }),
        ],
      ]),
      rules: new Map([
        [
          derived.contractId,
          new Map([[0, { signers: [{ publicKey: pk.publicKey, credentialId: pk.credentialId }] }]]),
        ],
      ]),
    };

    const storage = new MemoryStorage();
    const { kit: factoryKit } = createKitWithFactory({ storage, passkeys: [pk] });
    attachMockRpc(factoryKit, state);
    await factoryKit.connectWallet({ prompt: true });
    const savedFactorySession = await storage.getSession();
    expect(savedFactorySession?.provenanceMode).toBe("factory");

    // Deployer kit sharing the same storage adapter: disconnect() must NOT clear factory session
    const deployerKit = new SmartAccountKit({
      rpcUrl: "https://soroban-testnet.stellar.org",
      networkPassphrase: Networks.TESTNET,
      accountWasmHash: ACCOUNT_WASM_A,
      webauthnVerifierAddress: VERIFIER,
      rpId: RP_ID,
      allowedOrigins: [ORIGIN],
      indexerUrl: false,
      horizonUrl: false,
      storage,
    });
    await deployerKit.disconnect();
    expect(await storage.getSession()).toEqual(savedFactorySession);

    // Deployer kit trying to connect using a verified factory-mode credentialId must fail closed
    await expect(
      deployerKit.connectWallet({ credentialId: pk.credentialId })
    ).rejects.toBeInstanceOf(ValidationError);

    // Conversely, factory kit must refuse to overwrite a verified deployed deployer-mode credential
    const deployerStorage = new MemoryStorage();
    await deployerStorage.save({
      credentialId: pk.credentialId,
      publicKey: pk.publicKey,
      contractId: StrKey.encodeContract(Buffer.alloc(32, 0x77)),
      createdAt: 1,
      deploymentStatus: "deployed",
      birthWasmHash: ACCOUNT_WASM_A,
      creationTransactionHash: "33".repeat(32),
      creationLedger: 100,
      birthConstructorArgsHash: "44".repeat(32),
    });
    const { kit: factoryKit2 } = createKitWithFactory({
      storage: deployerStorage,
      passkeys: [pk],
    });
    attachMockRpc(factoryKit2, state);
    await expect(factoryKit2.connectWallet({ fresh: true })).rejects.toBeInstanceOf(
      ValidationError
    );
    expect((await deployerStorage.get(pk.credentialId))?.creationTransactionHash).toBe(
      "33".repeat(32)
    );
  });

  it("verifies RPC network before deleting an absent credential", async () => {
    const pk = generatePasskey("wrong-network-delete");
    const storage = new MemoryStorage();
    await storage.save({
      credentialId: pk.credentialId,
      publicKey: pk.publicKey,
      contractId: "",
      createdAt: 1,
      deploymentStatus: "pending",
    });

    const { kit } = createKitWithFactory({ storage, passkeys: [pk] });
    attachMockRpc(kit, {
      passphrase: Networks.PUBLIC, // wrong network!
      batchLedger: 10_000,
      simLedger: 10_000,
      instances: new Map(),
      rules: new Map(),
    });

    await expect(kit.credentials.delete(pk.credentialId)).rejects.toBeInstanceOf(
      ValidationError
    );
    expect(await storage.get(pk.credentialId)).not.toBeNull();
  });
});
