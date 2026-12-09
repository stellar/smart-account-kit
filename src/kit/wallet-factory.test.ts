import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import {
  Address,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  hash,
  xdr,
} from "@stellar/stellar-sdk";
import { Api } from "@stellar/stellar-sdk/rpc";
import { base64UrlEncode } from "../bytes.js";
import {
  SmartAccountError,
  SmartAccountErrorCode,
  ValidationError,
  WalletFactoryError,
  WalletProvenanceError,
} from "../errors.js";
import { contractIdFromSalt, deriveContractAddress } from "../utils.js";
import {
  decodeBatchInstanceEntries,
  deriveFactoryWalletAddress,
  discoverFactoryCandidates,
  extractFactoryAccountWasmHash,
  instanceLedgerKey,
  normalizeWalletFactoryConfig,
  validateStoredFactoryApproval,
  verifyDecodedFactory,
  type NormalizedWalletFactory,
} from "./wallet-factory.js";
import { verifyFactoryBirth } from "./factory-birth.js";

const MAINNET_VERIFIER =
  "CB7HENHJ7NF34I5FFXQK7D5I3WWQRGB5O5XO77D3NXMT7LM7LOKRQ5YR";
const FACTORY_V1_WASM =
  "4db7ee0b0a1d6a2d0de0e51a5a14ce05bbc5d567643ca198a97e5b51aaa8606f";
const FACTORY_V002_WASM =
  "a7f32705c1ceeda07496520a3b16a1c6a64f1d68e4425752e892633d6009f035";
const ACCOUNT_V080_WASM =
  "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1";
const ACCOUNT_V073_WASM =
  "203e2970d9fed24fb5fca2e0aeebb3c1e4648b76dd6601567178e6474c9fec6f";
const ACCOUNT_LEGACY_WASM =
  "1b5f4534a76322da2ad7c745f6900857a6802b0ca79850c35a03561df997785a";

const GOLDEN_VECTORS = [
  {
    name: "v1.0.0 factory -> v0.8.0 account",
    wallet: "CBIJ6JQJ5WNNFMSYDWBOO7RDRE7T4GTIYLYLQEGR24TP5JLQLZDUT2TM",
    factory: "CACARV5DNC6UIHDWD3SO56LIUMJ7WDGJNFG4347TSQ44IRMOZANZDBIM",
    factoryWasmHash: FACTORY_V1_WASM,
    accountWasmHash: ACCOUNT_V080_WASM,
    credHex:
      "335007847600a5c99c4c8518a6421f7e2e6dfec99514515bd74aff5499bc2f35a455c3cb94",
    pkHex:
      "044d99daeced2202ccf8d283941708c3c366797921f860364bdf7fc30962ce576a5d2c528aac8c73e11e0b49ea01bbdf79196d2082485a2127e19f57df731fd14c",
    preimageBase64:
      "AAAAEAAAAAEAAAACAAAAEAAAAAEAAAABAAAAEAAAAAEAAAADAAAADwAAAAhFeHRlcm5hbAAAABIAAAABfnI06ftLviOlLeCvj6jdrQiYPXdu7/x7bdk/rZ9blRgAAAANAAAAZgRNmdrs7SICzPjSg5QXCMPDZnl5IfhgNkvff8MJYs5Xal0sUoqsjHPhHgtJ6gG733kZbSCCSFohJ+GfV99zH9FMM1AHhHYApcmcTIUYpkIffi5t/smVFFFb10r/VJm8LzWkVcPLlAAAAAAAEQAAAAEAAAAA",
    saltHex:
      "f2fc9b39e4d9abfa1d2d873e052bd6edb2df88dfc0e3ca6fa3848f2ebf3999b3",
  },
  {
    name: "v1.0.0 factory -> v0.7.3 account",
    wallet: "CAZ74BHLL3WGJ6T527OC4D5KRLZNOSMKGDKFNIVSUDJHBG47QS4XPSAF",
    factory: "CD7CBMLDXJNXOGJPAPSE62WIHMKGNSXPY4CW6Z5UWNDTBUDEYWMWNHHQ",
    factoryWasmHash: FACTORY_V1_WASM,
    accountWasmHash: ACCOUNT_V073_WASM,
    credHex: "6f73980f63613e066d29506086090d21",
    pkHex:
      "04ef269a1d38f9ae8165d390716716af321e1ab181d5747d4a05d06c06b7c288b9a053239c1ae8d68b7397b715ca396db0a2ae7817671dc120b2719cc237867668",
    preimageBase64:
      "AAAAEAAAAAEAAAACAAAAEAAAAAEAAAABAAAAEAAAAAEAAAADAAAADwAAAAhFeHRlcm5hbAAAABIAAAABfnI06ftLviOlLeCvj6jdrQiYPXdu7/x7bdk/rZ9blRgAAAANAAAAUQTvJpodOPmugWXTkHFnFq8yHhqxgdV0fUoF0GwGt8KIuaBTI5wa6NaLc5e3Fco5bbCirngXZx3BILJxnMI3hnZob3OYD2NhPgZtKVBghgkNIQAAAAAAABEAAAABAAAAAA==",
    saltHex:
      "e58989a0b859f3c9cef46eee1cb9a41a0ce8fd82502cb8fa751e4d04e6fe616e",
  },
  {
    name: "v0.0.2 factory -> legacy account",
    wallet: "CAN74WVI7FSUYPMPZ5OVWHYDASKFLRTU4KRWKVKBYWN7SADCP7JS4F76",
    factory: "CBOKFCC24264FHSAK2PZ5U6VYMDMJWU55FORXE7ZT6EWBOLVK3TBLAOI",
    factoryWasmHash: FACTORY_V002_WASM,
    accountWasmHash: ACCOUNT_LEGACY_WASM,
    credHex: "2e38a2c8fda7fe26826cf43dd2ccb1dd",
    pkHex:
      "0492151ef6788ee9596712bea2c2831146e857e264ba23322dec85ebb2cc2d114e00bf4ae82cd9c491d4f6d39c9e5dfe5b57714802ebe7aee85ccca53aedc7d3ba",
    preimageBase64:
      "AAAAEAAAAAEAAAACAAAAEAAAAAEAAAABAAAAEAAAAAEAAAADAAAADwAAAAhFeHRlcm5hbAAAABIAAAABfnI06ftLviOlLeCvj6jdrQiYPXdu7/x7bdk/rZ9blRgAAAANAAAAUQSSFR72eI7pWWcSvqLCgxFG6FfiZLojMi3sheuyzC0RTgC/Sugs2cSR1PbTnJ5d/ltXcUgC6+eu6FzMpTrtx9O6LjiiyP2n/iaCbPQ90syx3QAAAAAAABEAAAABAAAAAA==",
    saltHex:
      "5636c9e53d3687f7bd06708de0f6fa8a6fd2dd9c7cfc0a501a70fb5b611aaf68",
  },
] as const;

function makeInstanceEntry(params: {
  contractId: string;
  keyContractId?: string;
  wasmHash?: string;
  executable?: xdr.ContractExecutable;
  storage?: xdr.ScMapEntry[];
  liveUntilLedgerSeq?: number;
  lastModifiedLedgerSeq?: number;
  durability?: xdr.ContractDataDurability;
  innerKey?: xdr.ScVal;
}) {
  const key = instanceLedgerKey(params.keyContractId ?? params.contractId);
  const executable =
    params.executable ??
    xdr.ContractExecutable.contractExecutableWasm(
      Buffer.from(params.wasmHash ?? ACCOUNT_V080_WASM, "hex")
    );
  const val = xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: Address.fromString(params.contractId).toScAddress(),
      key: params.innerKey ?? xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: params.durability ?? xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvContractInstance(
        new xdr.ScContractInstance({
          executable,
          storage: params.storage ?? [],
        })
      ),
    })
  );
  return {
    key,
    val,
    liveUntilLedgerSeq: params.liveUntilLedgerSeq ?? 70_000_000,
    lastModifiedLedgerSeq: params.lastModifiedLedgerSeq ?? 65_655_795,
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

function buildFactoryCreateTx(params: {
  deployer: Keypair;
  salt: Uint8Array;
  factoryWasmHash: string;
  constructorArgs: xdr.ScVal[];
  networkPassphrase: string;
  feeBump?: boolean;
}) {
  const preimage = xdr.ContractIdPreimage.contractIdPreimageFromAddress(
    new xdr.ContractIdPreimageFromAddress({
      address: Address.fromString(params.deployer.publicKey()).toScAddress(),
      salt: Buffer.from(params.salt),
    })
  );
  const derivedFactoryId = contractIdFromSalt(
    params.deployer.publicKey(),
    params.salt,
    params.networkPassphrase
  );
  const func = xdr.HostFunction.hostFunctionTypeCreateContractV2(
    new xdr.CreateContractArgsV2({
      contractIdPreimage: preimage,
      executable: xdr.ContractExecutable.contractExecutableWasm(
        Buffer.from(params.factoryWasmHash, "hex")
      ),
      constructorArgs: params.constructorArgs,
    })
  );
  const account = {
    accountId: () => params.deployer.publicKey(),
    sequenceNumber: () => "1",
    incrementSequenceNumber: () => {},
  };
  const inner = new TransactionBuilder(account as never, {
    fee: "100",
    networkPassphrase: params.networkPassphrase,
  })
    .addOperation(Operation.invokeHostFunction({ func, auth: [] }))
    .setTimeout(0)
    .build();
  inner.sign(params.deployer);

  if (params.feeBump) {
    const sponsor = Keypair.random();
    const bump = TransactionBuilder.buildFeeBumpTransaction(
      sponsor,
      "200",
      inner,
      params.networkPassphrase
    );
    bump.sign(sponsor);
    return {
      factoryId: derivedFactoryId,
      txHash: xdr.encodeBytes(bump.hash(), "hex"),
      envelopeXdr: bump.toXDR(),
    };
  }

  return {
    factoryId: derivedFactoryId,
    txHash: xdr.encodeBytes(inner.hash(), "hex"),
    envelopeXdr: inner.toXDR(),
  };
}

describe("wallet-factory derivation and golden vectors", () => {
  it("matches all 3 live mainnet golden vectors byte-for-byte", () => {
    for (const v of GOLDEN_VECTORS) {
      const credBytes = new Uint8Array(Buffer.from(v.credHex, "hex"));
      const credB64Url = base64UrlEncode(credBytes);
      const pkBytes = new Uint8Array(Buffer.from(v.pkHex, "hex"));

      const fromString = deriveFactoryWalletAddress({
        factory: v.factory,
        networkPassphrase: Networks.PUBLIC,
        webauthnVerifierAddress: MAINNET_VERIFIER,
        publicKey: pkBytes,
        credentialId: credB64Url,
      });
      const fromBytes = deriveFactoryWalletAddress({
        factory: v.factory,
        networkPassphrase: Networks.PUBLIC,
        webauthnVerifierAddress: MAINNET_VERIFIER,
        publicKey: pkBytes,
        credentialId: credBytes,
      });

      expect(fromString.contractId).toBe(v.wallet);
      expect(fromBytes.contractId).toBe(v.wallet);
      expect(Buffer.from(fromString.salt).toString("hex")).toBe(v.saltHex);
      expect(
        xdr.ScVal.scvVec(fromString.constructorArgs).toXdr("base64")
      ).toBe(v.preimageBase64);
    }
  });

  it("uses present empty ScMap([]) rather than null map and agrees with deriveContractAddress", () => {
    const deployer = Keypair.random().publicKey();
    const credBuf = Buffer.from("salt-check");
    expect(
      contractIdFromSalt(deployer, hash(credBuf), Networks.TESTNET)
    ).toBe(deriveContractAddress(credBuf, deployer, Networks.TESTNET));

    expect(xdr.ScVal.scvMap([]).toXdr("base64")).not.toBe(
      xdr.ScVal.scvMap(null as unknown as xdr.ScMapEntry[]).toXdr("base64")
    );
  });

  it("rejects OpenZeppelin v0.8.0 factory storage (DataKey::AccountWasmHash) as unsupported", () => {
    const ozV080FactoryAddress = StrKey.encodeContract(Buffer.alloc(32, 0x80));
    const ozV080Instance = new xdr.ScContractInstance({
      executable: xdr.ContractExecutable.contractExecutableWasm(
        Buffer.from(FACTORY_V1_WASM, "hex")
      ),
      storage: [
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("AccountWasmHash")]),
          val: xdr.ScVal.scvBytes(Buffer.from(ACCOUNT_V080_WASM, "hex")),
        }),
      ],
    });

    let thrown: unknown;
    try {
      extractFactoryAccountWasmHash(ozV080FactoryAddress, ozV080Instance);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(WalletFactoryError);
    expect((thrown as WalletFactoryError).reason).toBe("missing_wasm_key");
  });
});

describe("normalizeWalletFactoryConfig", () => {
  const baseFactory = {
    address: GOLDEN_VECTORS[0].factory,
    factoryWasmHash: FACTORY_V1_WASM,
    accountWasmHash: ACCOUNT_V080_WASM,
    label: "Main",
  };

  it("returns undefined when walletFactories is omitted", () => {
    expect(
      normalizeWalletFactoryConfig({
        webauthnVerifierAddress: "CEXAMPLE",
        acceptedWasmHashes: [ACCOUNT_V080_WASM],
        acceptedBirthWasmHashes: [ACCOUNT_V080_WASM],
      })
    ).toBeUndefined();
  });

  it("normalizes uppercase hashes consistently across factory pins and acceptedBirthWasmHashes", () => {
    const normalized = normalizeWalletFactoryConfig({
      walletFactories: [
        {
          address: baseFactory.address,
          factoryWasmHash: FACTORY_V1_WASM.toUpperCase(),
          accountWasmHash: ACCOUNT_V080_WASM.toUpperCase(),
        },
      ],
      webauthnVerifierAddress: MAINNET_VERIFIER,
      acceptedWasmHashes: [ACCOUNT_V080_WASM.toUpperCase()],
      acceptedBirthWasmHashes: [ACCOUNT_V080_WASM.toUpperCase()],
    });
    expect(normalized).toEqual([
      {
        address: baseFactory.address,
        factoryWasmHash: FACTORY_V1_WASM,
        accountWasmHash: ACCOUNT_V080_WASM,
      },
    ]);
  });

  it("rejects empty array, > 16 factories, duplicates, defaultPolicies, invalid verifier, and unaccepted pins", () => {
    expect(() =>
      normalizeWalletFactoryConfig({
        walletFactories: [],
        webauthnVerifierAddress: MAINNET_VERIFIER,
        acceptedWasmHashes: [ACCOUNT_V080_WASM],
        acceptedBirthWasmHashes: [ACCOUNT_V080_WASM],
      })
    ).toThrow(ValidationError);

    expect(() =>
      normalizeWalletFactoryConfig({
        walletFactories: Array.from({ length: 17 }, (_, i) => ({
          address: StrKey.encodeContract(Buffer.alloc(32, i + 1)),
          factoryWasmHash: FACTORY_V1_WASM,
          accountWasmHash: ACCOUNT_V080_WASM,
        })),
        webauthnVerifierAddress: MAINNET_VERIFIER,
        acceptedWasmHashes: [ACCOUNT_V080_WASM],
        acceptedBirthWasmHashes: [ACCOUNT_V080_WASM],
      })
    ).toThrow(ValidationError);

    expect(() =>
      normalizeWalletFactoryConfig({
        walletFactories: [baseFactory, baseFactory],
        webauthnVerifierAddress: MAINNET_VERIFIER,
        acceptedWasmHashes: [ACCOUNT_V080_WASM],
        acceptedBirthWasmHashes: [ACCOUNT_V080_WASM],
      })
    ).toThrow(ValidationError);

    expect(() =>
      normalizeWalletFactoryConfig({
        walletFactories: [baseFactory],
        webauthnVerifierAddress: MAINNET_VERIFIER,
        acceptedWasmHashes: [ACCOUNT_V080_WASM],
        acceptedBirthWasmHashes: [ACCOUNT_V080_WASM],
        defaultPolicies: [
          {
            address: StrKey.encodeContract(Buffer.alloc(32, 9)),
            type: "threshold",
            installParams: { threshold: 2 },
          },
        ],
      })
    ).toThrow(ValidationError);

    expect(() =>
      normalizeWalletFactoryConfig({
        walletFactories: [baseFactory],
        webauthnVerifierAddress: "CEXAMPLE",
        acceptedWasmHashes: [ACCOUNT_V080_WASM],
        acceptedBirthWasmHashes: [ACCOUNT_V080_WASM],
      })
    ).toThrow(ValidationError);

    expect(() =>
      normalizeWalletFactoryConfig({
        walletFactories: [
          { ...baseFactory, accountWasmHash: ACCOUNT_V073_WASM },
        ],
        webauthnVerifierAddress: MAINNET_VERIFIER,
        acceptedWasmHashes: [ACCOUNT_V080_WASM],
        acceptedBirthWasmHashes: [ACCOUNT_V080_WASM],
      })
    ).toThrow(ValidationError);
  });
});

describe("decodeBatchInstanceEntries and discoverFactoryCandidates", () => {
  const v0 = GOLDEN_VECTORS[0];
  const v1 = GOLDEN_VECTORS[1];
  const factory0: NormalizedWalletFactory = {
    address: v0.factory,
    factoryWasmHash: v0.factoryWasmHash,
    accountWasmHash: v0.accountWasmHash,
    label: "Factory 0",
  };
  const factory1: NormalizedWalletFactory = {
    address: v1.factory,
    factoryWasmHash: v1.factoryWasmHash,
    accountWasmHash: v1.accountWasmHash,
    label: "Factory 1",
  };

  it("accepts archived factories and archived wallets (liveUntilLedgerSeq: 0)", async () => {
    const verifyRpcNetwork = vi.fn().mockResolvedValue(undefined);
    const rpc = {
      getLedgerEntries: vi.fn().mockResolvedValue({
        latestLedger: 66_000_000,
        entries: [
          makeInstanceEntry({
            contractId: factory0.address,
            wasmHash: factory0.factoryWasmHash,
            storage: makeFactoryStorage(factory0.accountWasmHash),
            liveUntilLedgerSeq: 0,
            lastModifiedLedgerSeq: 65_655_795,
          }),
          makeInstanceEntry({
            contractId: v0.wallet,
            wasmHash: ACCOUNT_V080_WASM,
            liveUntilLedgerSeq: 0,
            lastModifiedLedgerSeq: 65_655_800,
          }),
        ],
      }),
    };

    const result = await discoverFactoryCandidates({
      rpc,
      networkPassphrase: Networks.PUBLIC,
      webauthnVerifierAddress: MAINNET_VERIFIER,
      factories: [factory0],
      acceptedWasmHashes: [ACCOUNT_V080_WASM],
      verifyRpcNetwork,
      credentialId: base64UrlEncode(Buffer.from(v0.credHex, "hex")),
      publicKeys: [new Uint8Array(Buffer.from(v0.pkHex, "hex"))],
    });

    expect(rpc.getLedgerEntries).toHaveBeenCalledTimes(1);
    expect(verifyRpcNetwork).not.toHaveBeenCalled();
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]!.summary.archived).toBe(true);
    expect(result.matches[0]!.summary.codeAccepted).toBe(true);
  });

  it("calls lazy verifyRpcNetwork on factory miss or zero wallet matches", async () => {
    const verifyRpcNetwork = vi
      .fn()
      .mockRejectedValue(
        new ValidationError("wrong net", SmartAccountErrorCode.INVALID_CONFIG)
      );
    const rpc = {
      getLedgerEntries: vi.fn().mockResolvedValue({
        latestLedger: 100,
        entries: [
          makeInstanceEntry({
            contractId: factory0.address,
            wasmHash: factory0.factoryWasmHash,
            storage: makeFactoryStorage(factory0.accountWasmHash),
          }),
        ],
      }),
    };

    await expect(
      discoverFactoryCandidates({
        rpc,
        networkPassphrase: Networks.PUBLIC,
        webauthnVerifierAddress: MAINNET_VERIFIER,
        factories: [factory0],
        acceptedWasmHashes: [ACCOUNT_V080_WASM],
        verifyRpcNetwork,
        credentialId: base64UrlEncode(Buffer.from(v0.credHex, "hex")),
        publicKeys: [new Uint8Array(Buffer.from(v0.pkHex, "hex"))],
      })
    ).rejects.toThrow(ValidationError);
    expect(verifyRpcNetwork).toHaveBeenCalledTimes(1);
  });

  it("rejects non-WASM (SAC and CAP-85 external ref) executables on both factory and wallet", async () => {
    const nonWasmExecutables = [
      xdr.ContractExecutable.contractExecutableStellarAsset(),
      xdr.ContractExecutable.contractExecutableExternalRef(
        new xdr.ContractExecutableExternalRef({
          executableOwner: Address.fromString(MAINNET_VERIFIER).toScAddress(),
          tag: "smart-account",
        })
      ),
    ];

    for (const nonWasmExec of nonWasmExecutables) {
      const factoryRpc = {
        getLedgerEntries: vi.fn().mockResolvedValue({
          latestLedger: 100,
          entries: [
            makeInstanceEntry({
              contractId: factory0.address,
              executable: nonWasmExec,
              storage: makeFactoryStorage(factory0.accountWasmHash),
            }),
          ],
        }),
      };

      await expect(
        discoverFactoryCandidates({
          rpc: factoryRpc,
          networkPassphrase: Networks.PUBLIC,
          webauthnVerifierAddress: MAINNET_VERIFIER,
          factories: [factory0],
          acceptedWasmHashes: [ACCOUNT_V080_WASM],
          credentialId: base64UrlEncode(Buffer.from(v0.credHex, "hex")),
          publicKeys: [new Uint8Array(Buffer.from(v0.pkHex, "hex"))],
        })
      ).rejects.toMatchObject({ reason: "not_wasm" });

      const walletRpc = {
        getLedgerEntries: vi.fn().mockResolvedValue({
          latestLedger: 100,
          entries: [
            makeInstanceEntry({
              contractId: factory0.address,
              wasmHash: factory0.factoryWasmHash,
              storage: makeFactoryStorage(factory0.accountWasmHash),
            }),
            makeInstanceEntry({
              contractId: v0.wallet,
              executable: nonWasmExec,
            }),
          ],
        }),
      };
      const found = await discoverFactoryCandidates({
        rpc: walletRpc,
        networkPassphrase: Networks.PUBLIC,
        webauthnVerifierAddress: MAINNET_VERIFIER,
        factories: [factory0],
        acceptedWasmHashes: [ACCOUNT_V080_WASM],
        credentialId: base64UrlEncode(Buffer.from(v0.credHex, "hex")),
        publicKeys: [new Uint8Array(Buffer.from(v0.pkHex, "hex"))],
      });
      expect(found.matches[0]!.summary.codeAccepted).toBe(false);
      expect(found.matches[0]!.summary.currentWasmHash).toBeUndefined();
    }
  });

  it("rejects extra factory storage entries and factory pin mismatches", () => {
    const extraStorageEntry = {
      contractId: factory0.address,
      instance: new xdr.ScContractInstance({
        executable: xdr.ContractExecutable.contractExecutableWasm(
          Buffer.from(factory0.factoryWasmHash, "hex")
        ),
        storage: [
          ...makeFactoryStorage(factory0.accountWasmHash),
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvSymbol("owner"),
            val: xdr.ScVal.scvU32(1),
          }),
        ],
      }),
      executableWasmHash: factory0.factoryWasmHash,
      archived: false,
      lastModifiedLedger: 100,
    };

    expect(() => verifyDecodedFactory(factory0, extraStorageEntry)).toThrow(
      WalletFactoryError
    );

    const wrongCodeEntry = {
      ...extraStorageEntry,
      executableWasmHash: FACTORY_V002_WASM,
    };
    expect(() => verifyDecodedFactory(factory0, wrongCodeEntry)).toThrow(
      WalletFactoryError
    );
  });

  it("throws non-WalletProvenanceError SmartAccountError on malformed RPC responses", () => {
    const key = instanceLedgerKey(factory0.address);
    const expected = new Map([[key.toXdr("base64"), factory0.address]]);

    // Mismatched inner contract ID
    const mismatched = {
      latestLedger: 100,
      entries: [
        makeInstanceEntry({
          contractId: v0.wallet,
          keyContractId: factory0.address,
        }),
      ],
    };
    try {
      decodeBatchInstanceEntries(mismatched as never, expected);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(SmartAccountError);
      expect(error).not.toBeInstanceOf(WalletProvenanceError);
    }

    // Wrong durability (temporary)
    const wrongDurability = {
      latestLedger: 100,
      entries: [
        makeInstanceEntry({
          contractId: factory0.address,
          durability: xdr.ContractDataDurability.temporary,
        }),
      ],
    };
    expect(() =>
      decodeBatchInstanceEntries(wrongDurability as never, expected)
    ).toThrow(SmartAccountError);

    // Invalid latestLedger
    expect(() =>
      decodeBatchInstanceEntries({ latestLedger: 0, entries: [] } as never, expected)
    ).toThrow(SmartAccountError);

    // Non-array entries and throwing foreign XDR serializer
    expect(() =>
      decodeBatchInstanceEntries({ latestLedger: 100, entries: {} } as never, expected)
    ).toThrow(SmartAccountError);
    expect(() =>
      decodeBatchInstanceEntries(
        {
          latestLedger: 100,
          entries: [
            {
              key: {
                toXdr() {
                  throw new Error("boom");
                },
              },
              val: {},
              liveUntilLedgerSeq: 200,
              lastModifiedLedgerSeq: 100,
            },
          ],
        } as never,
        expected
      )
    ).toThrow(SmartAccountError);
  });

  it("narrows probes locally when targetContractId is supplied so an unrelated broken factory cannot veto", async () => {
    const rpc = {
      getLedgerEntries: vi.fn().mockResolvedValue({
        latestLedger: 100,
        entries: [
          makeInstanceEntry({
            contractId: factory0.address,
            wasmHash: factory0.factoryWasmHash,
            storage: makeFactoryStorage(factory0.accountWasmHash),
          }),
          makeInstanceEntry({
            contractId: v0.wallet,
            wasmHash: ACCOUNT_V080_WASM,
          }),
        ],
      }),
    };

    const result = await discoverFactoryCandidates({
      rpc,
      networkPassphrase: Networks.PUBLIC,
      webauthnVerifierAddress: MAINNET_VERIFIER,
      factories: [factory0, factory1], // factory1 is missing on RPC!
      acceptedWasmHashes: [ACCOUNT_V080_WASM],
      credentialId: base64UrlEncode(Buffer.from(v0.credHex, "hex")),
      publicKeys: [new Uint8Array(Buffer.from(v0.pkHex, "hex"))],
      targetContractId: v0.wallet,
    });

    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]!.contractId).toBe(v0.wallet);
    // Only 2 keys queried: factory0 + v0.wallet (factory1 never queried)
    expect(rpc.getLedgerEntries.mock.calls[0]).toHaveLength(2);
  });

  it("rejects stored factory approval when kit rpId is omitted", () => {
    const res = validateStoredFactoryApproval({
      credential: {
        credentialId: base64UrlEncode(Buffer.from(v0.credHex, "hex")),
        publicKey: new Uint8Array(Buffer.from(v0.pkHex, "hex")),
        contractId: v0.wallet,
        createdAt: 1,
        isPrimary: true,
        deploymentStatus: "deployed",
        factoryApproval: {
          factoryId: factory0.address,
          factoryWasmHash: factory0.factoryWasmHash,
          accountWasmHash: factory0.accountWasmHash,
          primaryCredentialId: base64UrlEncode(Buffer.from(v0.credHex, "hex")),
          primaryPublicKeyHex: v0.pkHex,
          rpId: "app.example.com",
        },
      },
      contractId: v0.wallet,
      networkPassphrase: Networks.PUBLIC,
      webauthnVerifierAddress: MAINNET_VERIFIER,
      rpId: undefined,
      factories: [factory0],
      acceptedBirthWasmHashes: [ACCOUNT_V080_WASM],
    });
    expect(res.valid).toBe(false);
  });

  it("returns invalid without throwing when stored credential publicKey is malformed", () => {
    const res = validateStoredFactoryApproval({
      credential: {
        credentialId: base64UrlEncode(Buffer.from(v0.credHex, "hex")),
        publicKey: "corrupt-not-bytes" as unknown as Uint8Array,
        contractId: v0.wallet,
        createdAt: 1,
        deploymentStatus: "deployed",
        factoryApproval: {
          factoryId: factory0.address,
          factoryWasmHash: factory0.factoryWasmHash,
          accountWasmHash: factory0.accountWasmHash,
          primaryCredentialId: base64UrlEncode(Buffer.from(v0.credHex, "hex")),
          primaryPublicKeyHex: v0.pkHex,
          rpId: "app.example.com",
        },
      },
      contractId: v0.wallet,
      networkPassphrase: Networks.PUBLIC,
      webauthnVerifierAddress: MAINNET_VERIFIER,
      rpId: "app.example.com",
      factories: [factory0],
      acceptedBirthWasmHashes: [ACCOUNT_V080_WASM],
    });
    expect(res.valid).toBe(false);
  });
});

describe("verifyFactoryBirth", () => {
  const deployer = Keypair.random();
  const salt = new Uint8Array(32).fill(0x42);

  it("verifies a confirmed RPC CreateContractV2 birth and matching live instance", async () => {
    const built = buildFactoryCreateTx({
      deployer,
      salt,
      factoryWasmHash: FACTORY_V1_WASM,
      constructorArgs: [xdr.ScVal.scvBytes(Buffer.from(ACCOUNT_V080_WASM, "hex"))],
      networkPassphrase: Networks.TESTNET,
    });

    const rpc = {
      getNetwork: vi.fn().mockResolvedValue({ passphrase: Networks.TESTNET }),
      getTransaction: vi.fn().mockResolvedValue({
        status: Api.GetTransactionStatus.SUCCESS,
        envelopeXdr: built.envelopeXdr,
        ledger: 12345,
      }),
      getLedgerEntries: vi.fn().mockResolvedValue({
        latestLedger: 12400,
        entries: [
          makeInstanceEntry({
            contractId: built.factoryId,
            wasmHash: FACTORY_V1_WASM,
            storage: makeFactoryStorage(ACCOUNT_V080_WASM),
          }),
        ],
      }),
    };

    const result = await verifyFactoryBirth(
      {
        rpc: rpc as never,
        networkPassphrase: Networks.TESTNET,
        acceptedFactoryWasmHashes: [FACTORY_V1_WASM],
        acceptedBirthWasmHashes: [ACCOUNT_V080_WASM],
      },
      {
        factory: built.factoryId,
        creationTransactionHash: built.txHash,
        expectedCreationLedger: 12345,
      }
    );

    expect(result).toEqual({
      ok: true,
      factory: built.factoryId,
      factoryWasmHash: FACTORY_V1_WASM,
      accountWasmHash: ACCOUNT_V080_WASM,
      creationTransactionHash: built.txHash,
      creationLedger: 12345,
      deployer: deployer.publicKey(),
      liveVerified: true,
    });
  });

  it("supports FeeBumpTransaction and falls back to Horizon on transient RPC error", async () => {
    const built = buildFactoryCreateTx({
      deployer,
      salt: new Uint8Array(32).fill(0x77),
      factoryWasmHash: FACTORY_V1_WASM,
      constructorArgs: [xdr.ScVal.scvBytes(Buffer.from(ACCOUNT_V080_WASM, "hex"))],
      networkPassphrase: Networks.PUBLIC,
      feeBump: true,
    });

    const rpc = {
      getNetwork: vi.fn().mockResolvedValue({ passphrase: Networks.PUBLIC }),
      getTransaction: vi.fn().mockRejectedValue(new Error("rpc 503")),
      getLedgerEntries: vi.fn().mockResolvedValue({
        latestLedger: 70_000_000,
        entries: [
          makeInstanceEntry({
            contractId: built.factoryId,
            wasmHash: FACTORY_V1_WASM,
            storage: makeFactoryStorage(ACCOUNT_V080_WASM),
          }),
        ],
      }),
    };
    const history = {
      transactions: () => ({
        transaction: () => ({
          call: vi.fn().mockResolvedValue({
            successful: true,
            hash: built.txHash,
            envelope_xdr: built.envelopeXdr,
            ledger_attr: 65_655_795,
          }),
        }),
      }),
    };

    const result = await verifyFactoryBirth(
      {
        rpc: rpc as never,
        history: history as never,
        networkPassphrase: Networks.PUBLIC,
        acceptedFactoryWasmHashes: [FACTORY_V1_WASM],
        acceptedBirthWasmHashes: [ACCOUNT_V080_WASM],
      },
      {
        factory: built.factoryId,
        creationTransactionHash: built.txHash,
      }
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.liveVerified).toBe(true);
      expect(result.creationLedger).toBe(65_655_795);
    }
  });

  it("rejects network_mismatch, wrong constructor shapes, malformed hashes, and retrofitted live state", async () => {
    const built = buildFactoryCreateTx({
      deployer,
      salt: new Uint8Array(32).fill(0x99),
      factoryWasmHash: FACTORY_V1_WASM,
      constructorArgs: [xdr.ScVal.scvBytes(Buffer.from(ACCOUNT_V080_WASM, "hex"))],
      networkPassphrase: Networks.TESTNET,
    });

    // Network mismatch
    const wrongNet = await verifyFactoryBirth(
      {
        rpc: {
          getNetwork: vi.fn().mockResolvedValue({ passphrase: Networks.PUBLIC }),
          getTransaction: vi.fn(),
          getLedgerEntries: vi.fn(),
        } as never,
        networkPassphrase: Networks.TESTNET,
        acceptedFactoryWasmHashes: [FACTORY_V1_WASM],
        acceptedBirthWasmHashes: [ACCOUNT_V080_WASM],
      },
      { factory: built.factoryId, creationTransactionHash: built.txHash }
    );
    expect(wrongNet).toMatchObject({ ok: false, reason: "network_mismatch" });

    // Malformed acceptedBirthWasmHashes
    const badHash = await verifyFactoryBirth(
      {
        rpc: { getTransaction: vi.fn(), getLedgerEntries: vi.fn() } as never,
        networkPassphrase: Networks.TESTNET,
        acceptedFactoryWasmHashes: [FACTORY_V1_WASM],
        acceptedBirthWasmHashes: ["not-a-hash"],
      },
      { factory: built.factoryId, creationTransactionHash: built.txHash }
    );
    expect(badHash).toMatchObject({ ok: false, reason: "invalid_input" });

    // Wrong constructor shape (scvU32 / 16-byte bytes / 2 args)
    for (const badArgs of [
      [xdr.ScVal.scvU32(42)],
      [xdr.ScVal.scvBytes(Buffer.alloc(16, 1))],
      [
        xdr.ScVal.scvBytes(Buffer.from(ACCOUNT_V080_WASM, "hex")),
        xdr.ScVal.scvU32(0),
      ],
    ]) {
      const badBuilt = buildFactoryCreateTx({
        deployer,
        salt: new Uint8Array(32).fill(0x55),
        factoryWasmHash: FACTORY_V1_WASM,
        constructorArgs: badArgs,
        networkPassphrase: Networks.TESTNET,
      });
      const res = await verifyFactoryBirth(
        {
          history: {
            transactions: () => ({
              transaction: () => ({
                call: vi.fn().mockResolvedValue({
                  successful: true,
                  hash: badBuilt.txHash,
                  envelope_xdr: badBuilt.envelopeXdr,
                  ledger_attr: 100,
                }),
              }),
            }),
          } as never,
          networkPassphrase: Networks.TESTNET,
          acceptedFactoryWasmHashes: [FACTORY_V1_WASM],
          acceptedBirthWasmHashes: [ACCOUNT_V080_WASM],
        },
        { factory: badBuilt.factoryId, creationTransactionHash: badBuilt.txHash }
      );
      expect(res).toMatchObject({ ok: false, reason: "constructor_mismatch" });
    }

    // Retrofitted live state mismatch (live storage points to different account WASM)
    const retrofitted = await verifyFactoryBirth(
      {
        rpc: {
          getNetwork: vi.fn().mockResolvedValue({ passphrase: Networks.TESTNET }),
          getTransaction: vi.fn().mockResolvedValue({
            status: Api.GetTransactionStatus.SUCCESS,
            envelopeXdr: built.envelopeXdr,
            ledger: 12345,
          }),
          getLedgerEntries: vi.fn().mockResolvedValue({
            latestLedger: 12400,
            entries: [
              makeInstanceEntry({
                contractId: built.factoryId,
                wasmHash: FACTORY_V1_WASM,
                storage: makeFactoryStorage(ACCOUNT_V073_WASM),
              }),
            ],
          }),
        } as never,
        networkPassphrase: Networks.TESTNET,
        acceptedFactoryWasmHashes: [FACTORY_V1_WASM],
        acceptedBirthWasmHashes: [ACCOUNT_V080_WASM],
      },
      { factory: built.factoryId, creationTransactionHash: built.txHash }
    );
    expect(retrofitted).toMatchObject({
      ok: false,
      reason: "live_state_mismatch",
    });
  });

  it("handles CJS @stellar/stellar-sdk LedgerEntryData and TransactionEnvelope across dual-package boundaries", async () => {
    const cjsSdk = createRequire(import.meta.url)("@stellar/stellar-sdk") as typeof import("@stellar/stellar-sdk");

    for (const feeBump of [false, true]) {
      const built = buildFactoryCreateTx({
        deployer,
        salt: new Uint8Array(32).fill(feeBump ? 0x62 : 0x61),
        factoryWasmHash: FACTORY_V1_WASM,
        constructorArgs: [xdr.ScVal.scvBytes(Buffer.from(ACCOUNT_V080_WASM, "hex"))],
        networkPassphrase: Networks.TESTNET,
        feeBump,
      });

      // Build XDR instances from the CJS copy of @stellar/stellar-sdk so
      // `durability !== esm.xdr.ContractDataDurability.persistent` by reference!
      const cjsKey = cjsSdk.xdr.LedgerKey.contractData(
        new cjsSdk.xdr.LedgerKeyContractData({
          contract: cjsSdk.Address.fromString(built.factoryId).toScAddress(),
          key: cjsSdk.xdr.ScVal.scvLedgerKeyContractInstance(),
          durability: cjsSdk.xdr.ContractDataDurability.persistent,
        })
      );
      const cjsVal = cjsSdk.xdr.LedgerEntryData.contractData(
        new cjsSdk.xdr.ContractDataEntry({
          ext: cjsSdk.xdr.ExtensionPoint.v0(),
          contract: cjsSdk.Address.fromString(built.factoryId).toScAddress(),
          key: cjsSdk.xdr.ScVal.scvLedgerKeyContractInstance(),
          durability: cjsSdk.xdr.ContractDataDurability.persistent,
          val: cjsSdk.xdr.ScVal.scvContractInstance(
            new cjsSdk.xdr.ScContractInstance({
              executable: cjsSdk.xdr.ContractExecutable.contractExecutableWasm(
                Buffer.from(FACTORY_V1_WASM, "hex")
              ),
              storage: [
                new cjsSdk.xdr.ScMapEntry({
                  key: cjsSdk.xdr.ScVal.scvSymbol("wasm"),
                  val: cjsSdk.xdr.ScVal.scvBytes(Buffer.from(ACCOUNT_V080_WASM, "hex")),
                }),
              ],
            })
          ),
        })
      );
      expect(cjsSdk.xdr.ContractDataDurability.persistent).not.toBe(
        xdr.ContractDataDurability.persistent
      );

      const cjsEnvelope = cjsSdk.xdr.TransactionEnvelope.fromXdr(
        built.envelopeXdr,
        "base64"
      );

      const res = await verifyFactoryBirth(
        {
          rpc: {
            getNetwork: vi.fn().mockResolvedValue({ passphrase: Networks.TESTNET }),
            getTransaction: vi.fn().mockResolvedValue({
              status: Api.GetTransactionStatus.SUCCESS,
              envelopeXdr: cjsEnvelope,
              ledger: 9999,
            }),
            getLedgerEntries: vi.fn().mockResolvedValue({
              latestLedger: 10000,
              entries: [
                {
                  key: cjsKey,
                  val: cjsVal,
                  liveUntilLedgerSeq: 20000,
                  lastModifiedLedgerSeq: 9999,
                },
              ],
            }),
          } as never,
          networkPassphrase: Networks.TESTNET,
          acceptedFactoryWasmHashes: [FACTORY_V1_WASM],
          acceptedBirthWasmHashes: [ACCOUNT_V080_WASM],
        },
        { factory: built.factoryId, creationTransactionHash: built.txHash }
      );
      expect(res).toMatchObject({
        ok: true,
        factory: built.factoryId,
        liveVerified: true,
      });
    }
  });
});
