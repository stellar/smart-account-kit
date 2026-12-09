import { Address, Keypair, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import type { ContextRule, ContextRuleType, Signer } from "smart-account-kit-bindings";
import { Client as SmartAccountClient } from "smart-account-kit-bindings";
import {
  readContextRule,
  buildInvocationContextTypes,
  contextRuleTypeKey,
  contextRuleTypeMatches,
  findWebAuthnSignerForCredential,
  listContextRules,
  resolveContextRuleIdsForEntry,
} from "./context-rules";
import { buildTokenTransferHostFunction } from "./tx-ops";
import { buildKeyData } from "../utils";
import { SmartAccountErrorCode, ValidationError } from "../errors";

/** The generated contract spec, used by the RPC read path to decode rules. */
const CONTRACT_SPEC = new SmartAccountClient({
  contractId: "CDANWYENKH6PTTY6GDTMDAMYRHMU4SBRPX5NUDYDMTYVOIF32ASZFU4Y",
  rpcUrl: "https://soroban-testnet.stellar.org",
  networkPassphrase: "Test SDF Network ; September 2015",
}).spec;

function makeRule(
  id: number,
  contextType: ContextRuleType,
  signers: Signer[],
  policies: string[] = []
): ContextRule {
  return {
    id,
    context_type: contextType,
    name: `rule-${id}`,
    signers,
    signer_ids: signers.map((_signer, index) => index),
    policies,
    policy_ids: policies.map((_policy, index) => index),
    valid_until: null,
  };
}

function makeAccount(seedByte: number): string {
  return Keypair.fromRawEd25519Seed(Buffer.alloc(32, seedByte)).publicKey();
}

function makeWallet(rules: Record<number, ContextRule>) {
  return {
    async get_context_rule({ context_rule_id }: { context_rule_id: number }) {
      const result = rules[context_rule_id];
      if (!result) {
        throw new Error(`Rule ${context_rule_id} not found`);
      }
      return { result };
    },
  };
}

function makeExternalSigner(
  verifier: string,
  publicKeySeed: number,
  credentialSeed: number
): Signer {
  return {
    tag: "External",
    values: [
      verifier,
      buildKeyData(Buffer.alloc(65, publicKeySeed), Buffer.alloc(20, credentialSeed)),
    ],
  };
}

function makeAuthEntry(contractId: string): xdr.SorobanAuthorizationEntry {
  const invocation = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(contractId).toScAddress(),
        functionName: "transfer",
        args: [],
      })
    ),
    subInvocations: [],
  });

  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(
          makeAccount(3)
        ).toScAddress(),
        nonce: xdr.Int64.fromString("1"),
        signatureExpirationLedger: 1,
        signature: xdr.ScVal.scvVoid(),
      })
    ),
    rootInvocation: invocation,
  });
}

describe("context-rules", () => {
  it("builds invocation context types from contract calls", () => {
    const entry = makeAuthEntry(
      "CDANWYENKH6PTTY6GDTMDAMYRHMU4SBRPX5NUDYDMTYVOIF32ASZFU4Y"
    );

    expect(buildInvocationContextTypes(entry)).toEqual([
      {
        tag: "CallContract",
        values: ["CDANWYENKH6PTTY6GDTMDAMYRHMU4SBRPX5NUDYDMTYVOIF32ASZFU4Y"],
      },
    ]);
  });

  it("extracts the WASM hash from a CreateContractV2 context", () => {
    const wasmHash = Buffer.alloc(32, 9);
    const deployer = makeAccount(4);
    const args = new xdr.CreateContractArgsV2({
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: Address.fromString(deployer).toScAddress(),
          salt: Buffer.alloc(32, 3),
        })
      ),
      executable: xdr.ContractExecutable.contractExecutableWasm(wasmHash),
      constructorArgs: [],
    });
    const entry = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function:
          xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(
            args
          ),
        subInvocations: [],
      }),
    });

    expect(buildInvocationContextTypes(entry)).toEqual([
      { tag: "CreateContract", values: [new Uint8Array(wasmHash)] },
    ]);
  });

  it("lists active rules by exact ids discovered from the indexer", async () => {
    const delegated: Signer = {
      tag: "Delegated",
      values: ["GDQP2KPQGKIHYJGXNUIYOMHARUARCA6E6KGUWKZ4S6T7ZTZ4Q7SMX5VA"],
    };
    const rule1 = makeRule(7, { tag: "Default", values: undefined }, [delegated]);
    const rule2 = makeRule(11, { tag: "Default", values: undefined }, [delegated]);
    const wallet = makeWallet({
      7: rule1,
      11: rule2,
    });

    const rules = await listContextRules(wallet, {
      getContractDetailsFromIndexer: async () =>
        ({
          contractId: "C...",
          summary: {
            contract_id: "C...",
            context_rule_count: 2,
            external_signer_count: 0,
            delegated_signer_count: 1,
            native_signer_count: 0,
            first_seen_ledger: 1,
            last_seen_ledger: 2,
            context_rule_ids: [7, 11],
          },
          contextRules: [
            { context_rule_id: 11, signers: [], policies: [] },
            { context_rule_id: 7, signers: [], policies: [] },
          ],
        }),
    });

    expect(rules.map((rule) => rule.id)).toEqual([7, 11]);
  });

  it("refuses to list rules without an indexer or enabled on-chain probe", async () => {
    const wallet = makeWallet({});

    await expect(listContextRules(wallet)).rejects.toThrow(/requires an indexer or an enabled on-chain probe/i);
  });

  it("probes low rule ids directly when enabled and the indexer has not caught up yet", async () => {
    const delegated: Signer = {
      tag: "Delegated",
      values: [makeAccount(8)],
    };
    const wallet = makeWallet({
      0: makeRule(0, { tag: "Default", values: undefined }, [delegated]),
    });

    const rules = await listContextRules(wallet, {
      probeRuleIds: {
        maxRuleId: 4,
        maxConsecutiveMisses: 2,
      },
    });

    expect(rules.map((rule) => rule.id)).toEqual([0]);
  });

  it("falls back to direct probing when the best-effort indexer fails", async () => {
    const delegated: Signer = {
      tag: "Delegated",
      values: [makeAccount(8)],
    };
    const wallet = makeWallet({
      0: makeRule(0, { tag: "Default", values: undefined }, [delegated]),
    });

    const rules = await listContextRules(wallet, {
      getContractDetailsFromIndexer: async () => {
        throw new Error("Indexer request failed: 500");
      },
      probeRuleIds: {
        maxRuleId: 4,
        maxConsecutiveMisses: 2,
      },
    });

    expect(rules.map((rule) => rule.id)).toEqual([0]);
  });

  it("merges probed rule ids with stale indexer ids when probing is enabled", async () => {
    const delegated: Signer = {
      tag: "Delegated",
      values: [makeAccount(8)],
    };
    const wallet = makeWallet({
      0: makeRule(0, { tag: "Default", values: undefined }, [delegated]),
      1: makeRule(1, { tag: "CallContract", values: [makeAccount(9)] }, [delegated]),
    });

    const rules = await listContextRules(wallet, {
      getContractDetailsFromIndexer: async () =>
        ({
          contractId: "C...",
          summary: {
            contract_id: "C...",
            context_rule_count: 1,
            external_signer_count: 0,
            delegated_signer_count: 1,
            native_signer_count: 0,
            first_seen_ledger: 1,
            last_seen_ledger: 1,
            context_rule_ids: [0],
          },
          contextRules: [
            { context_rule_id: 0, signers: [], policies: [] },
          ],
        }),
      probeRuleIds: {
        maxRuleId: 3,
        maxConsecutiveMisses: 2,
      },
    });

    expect(rules.map((rule) => rule.id)).toEqual([0, 1]);
  });

  it("filters out stale rule ids that no longer exist on-chain", async () => {
    const delegated: Signer = {
      tag: "Delegated",
      values: [makeAccount(8)],
    };
    const wallet = makeWallet({
      0: makeRule(0, { tag: "Default", values: undefined }, [delegated]),
    });

    const rules = await listContextRules(wallet, {
      getContractDetailsFromIndexer: async () =>
        ({
          contractId: "C...",
          summary: {
            contract_id: "C...",
            context_rule_count: 2,
            external_signer_count: 0,
            delegated_signer_count: 1,
            native_signer_count: 0,
            first_seen_ledger: 1,
            last_seen_ledger: 2,
            context_rule_ids: [0, 1],
          },
          contextRules: [
            { context_rule_id: 0, signers: [], policies: [] },
            { context_rule_id: 1, signers: [], policies: [] },
          ],
        }),
    });

    expect(rules.map((rule) => rule.id)).toEqual([0]);
  });

  it("filters out context rules that expired before the current ledger", async () => {
    const delegated: Signer = {
      tag: "Delegated",
      values: [makeAccount(8)],
    };
    const expired = {
      ...makeRule(0, { tag: "Default", values: undefined }, [delegated]),
      valid_until: 99,
    };
    const current = {
      ...makeRule(1, { tag: "Default", values: undefined }, [delegated]),
      valid_until: 100,
    };
    const wallet = makeWallet({ 0: expired, 1: current });

    const rules = await listContextRules(wallet, {
      rpc: {
        getLatestLedger: async () => ({ sequence: 100 }),
      } as never,
      getContractDetailsFromIndexer: async () =>
        ({
          contractId: "C...",
          summary: {
            contract_id: "C...",
            context_rule_count: 2,
            external_signer_count: 0,
            delegated_signer_count: 1,
            native_signer_count: 0,
            first_seen_ledger: 1,
            last_seen_ledger: 2,
            context_rule_ids: [0, 1],
          },
          contextRules: [
            { context_rule_id: 0, signers: [], policies: [] },
            { context_rule_id: 1, signers: [], policies: [] },
          ],
        }),
    });

    expect(rules.map((rule) => rule.id)).toEqual([1]);
  });

  it("resolves a unique context rule by exact signer set", async () => {
    const contractId = "CDANWYENKH6PTTY6GDTMDAMYRHMU4SBRPX5NUDYDMTYVOIF32ASZFU4Y";
    const signerA: Signer = {
      tag: "Delegated",
      values: [makeAccount(4)],
    };
    const signerB: Signer = {
      tag: "Delegated",
      values: [makeAccount(5)],
    };
    const wallet = makeWallet({
      2: makeRule(2, { tag: "CallContract", values: [contractId] }, [signerA]),
      5: makeRule(5, { tag: "CallContract", values: [contractId] }, [signerA, signerB]),
    });

    const contextRuleIds = await resolveContextRuleIdsForEntry(
      wallet,
      makeAuthEntry(contractId),
      [signerA, signerB],
      {
        getContractDetailsFromIndexer: async () =>
          ({
            contractId: "C...",
            summary: {
              contract_id: "C...",
              context_rule_count: 2,
              external_signer_count: 0,
              delegated_signer_count: 2,
              native_signer_count: 0,
              first_seen_ledger: 1,
              last_seen_ledger: 2,
              context_rule_ids: [2, 5],
            },
            contextRules: [
              { context_rule_id: 2, signers: [], policies: [] },
              { context_rule_id: 5, signers: [], policies: [] },
            ],
          }),
      }
    );

    expect(contextRuleIds).toEqual([5]);
  });

  it("finds the unique WebAuthn signer for a credential across active rules", async () => {
    const verifier = "CBSHV66WG7UV6FQVUTB67P3DZUEJ2KJ5X6JKQH5MFRAAFNFJUAJVXJYV";
    const signer = makeExternalSigner(verifier, 9, 4);
    const wallet = makeWallet({
      0: makeRule(0, { tag: "Default", values: undefined }, [signer]),
      1: makeRule(1, { tag: "CallContract", values: [makeAccount(9)] }, [signer]),
    });

    const resolvedSigner = await findWebAuthnSignerForCredential(
      wallet,
      Buffer.alloc(20, 4).toString("base64url"),
      {
        probeRuleIds: {
          maxRuleId: 3,
          maxConsecutiveMisses: 2,
        },
      }
    );

    expect(resolvedSigner).toEqual(signer);
  });

  it("decodes real on-chain context rule XDR via the bindings spec (missing id fields injected)", async () => {
    // Golden XDR captured from the deployed contract's get_context_rule, which
    // omits signer_ids/policy_ids. The RPC read path injects empty id vectors so
    // the generated spec can decode the remaining (nested) fields.
    const retval = xdr.ScVal.fromXdr(
      "AAAAEQAAAAEAAAAGAAAADwAAAAxjb250ZXh0X3R5cGUAAAAQAAAAAQAAAAEAAAAPAAAAB0RlZmF1bHQAAAAADwAAAAJpZAAAAAAAAwAAAAAAAAAPAAAABG5hbWUAAAAOAAAACG11bHRpc2lnAAAADwAAAAhwb2xpY2llcwAAABAAAAABAAAAAAAAAA8AAAAHc2lnbmVycwAAAAAQAAAAAQAAAAEAAAAQAAAAAQAAAAMAAAAPAAAACEV4dGVybmFsAAAAEgAAAAFkevvWN+lfFhWkw++/Y80InSk9v5KoH6wsQAK0qaATWwAAAA0AAABVBGpkWd9ATmaxASDAotqYT29IUVJTQQZAHUSdBt4RcvRvfInCDIUr0yJMoNJshArXwXmy01MrFLXLzsb6BQhcTEcy3/P5n6TiIqVBkIn8/K2hsVx+oQAAAAAAAA8AAAALdmFsaWRfdW50aWwAAAAAAQ==",
      "base64"
    );

    // No get_signer_id/get_policy_id -> hydration leaves the injected ids empty.
    const wallet = {
      spec: CONTRACT_SPEC,
      async get_context_rule() {
        throw new Error("rpc read path should be used");
      },
    };
    const rpcClient = {
      async simulateTransaction() {
        return { result: { retval } };
      },
    };

    const rule = await readContextRule(wallet as never, 0, {
      rpc: rpcClient as never,
      contractId: "CDANWYENKH6PTTY6GDTMDAMYRHMU4SBRPX5NUDYDMTYVOIF32ASZFU4Y",
      networkPassphrase: "Test SDF Network ; September 2015",
    });

    expect(rule).toMatchObject({
      context_type: { tag: "Default" },
      id: 0,
      name: "multisig",
      policies: [],
      policy_ids: [],
      signer_ids: [],
      valid_until: null,
    });
    expect(rule.signers).toHaveLength(1);
    expect(rule.signers[0].tag).toBe("External");
    expect(rule.signers[0].values[0]).toBe(
      "CBSHV66WG7UV6FQVUTB67P3DZUEJ2KJ5X6JKQH5MFRAAFNFJUAJVXJYV"
    );
  });

  it("hydrates signer_ids and policy_ids for RPC-decoded rules when omitted from XDR", async () => {
    const verifier = "CBSHV66WG7UV6FQVUTB67P3DZUEJ2KJ5X6JKQH5MFRAAFNFJUAJVXJYV";
    const signer = makeExternalSigner(verifier, 9, 4);
    const policyAddress = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
    const contractId = "CDANWYENKH6PTTY6GDTMDAMYRHMU4SBRPX5NUDYDMTYVOIF32ASZFU4Y";
    const wallet = {
      spec: CONTRACT_SPEC,
      async get_policy_id() {
        return { result: 41 };
      },
      async get_signer_id() {
        return { result: 29 };
      },
    };

    const retval = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("context_type"),
        val: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Default")]),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("id"),
        val: xdr.ScVal.scvU32(0),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("name"),
        val: xdr.ScVal.scvString("multisig"),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("policies"),
        val: xdr.ScVal.scvVec([
          xdr.ScVal.scvAddress(Address.fromString(policyAddress).toScAddress()),
        ]),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("signers"),
        val: xdr.ScVal.scvVec([
          xdr.ScVal.scvVec([
            xdr.ScVal.scvSymbol("External"),
            xdr.ScVal.scvAddress(Address.fromString(verifier).toScAddress()),
            xdr.ScVal.scvBytes(Buffer.from(signer.values[1])),
          ]),
        ]),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("valid_until"),
        val: xdr.ScVal.scvVoid(),
      }),
    ]);

    const rpcClient = {
      async simulateTransaction() {
        return {
          result: {
            retval,
          },
        };
      },
    };

    const rule = await readContextRule(wallet as any, 0, {
      rpc: rpcClient as any,
      contractId,
      networkPassphrase: "Test SDF Network ; September 2015",
    });

    expect(rule.policy_ids).toEqual([41]);
    expect(rule.signer_ids).toEqual([29]);
  });
});

describe("direct token transfer entries", () => {
  const token = "CDANWYENKH6PTTY6GDTMDAMYRHMU4SBRPX5NUDYDMTYVOIF32ASZFU4Y";
  const account = makeAccount(3);
  const recipient = makeAccount(4);

  // Entry shaped exactly like the auth produced for buildDirectTokenTransfer:
  // root invocation is transfer(from, to, amount) on the token contract,
  // authorized by the smart account's address credentials. Built from the real
  // host-function builder so encoder drift shows up here.
  function makeDirectTransferEntry(): xdr.SorobanAuthorizationEntry {
    const hostFn = buildTokenTransferHostFunction(token, account, recipient, 15_000_000n);
    if (hostFn.type !== "hostFunctionTypeInvokeContract") {
      throw new Error("Expected invokeContract host function");
    }
    const invocation = new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        hostFn.invokeContract
      ),
      subInvocations: [],
    });
    return new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({
          address: Address.fromString(account).toScAddress(),
          nonce: xdr.Int64.fromString("1"),
          signatureExpirationLedger: 1,
          signature: xdr.ScVal.scvVoid(),
        })
      ),
      rootInvocation: invocation,
    });
  }

  const signer: Signer = {
    tag: "Delegated",
    values: ["GDQP2KPQGKIHYJGXNUIYOMHARUARCA6E6KGUWKZ4S6T7ZTZ4Q7SMX5VA"],
  };

  it("resolves a direct transfer entry to the token-scoped rule", async () => {
    const entry = makeDirectTransferEntry();

    expect(buildInvocationContextTypes(entry)).toEqual([
      { tag: "CallContract", values: [token] },
    ]);

    // Token-scoped rule and an account-scoped rule: the transfer entry must
    // resolve to the token-scoped one.
    const tokenRule = makeRule(2, { tag: "CallContract", values: [token] }, [signer]);
    const accountRule = makeRule(3, { tag: "CallContract", values: [account] }, [signer]);
    const wallet = makeWallet({ 2: tokenRule, 3: accountRule });

    await expect(
      resolveContextRuleIdsForEntry(wallet, entry, [signer], undefined, [tokenRule, accountRule])
    ).resolves.toEqual([2]);
  });

  it("prefers the token-scoped policy rule over the Default rule with the same signer", async () => {
    const entry = makeDirectTransferEntry();

    // The standard deployed-wallet shape: a Default rule holding the connected
    // signer (created by the contract constructor) plus a token-scoped rule
    // carrying a spending-limit policy. The transfer must resolve to the
    // token-scoped rule — the resolved id is committed into the signed digest,
    // so selecting the Default rule would skip the spending limit entirely.
    const defaultRule = makeRule(0, { tag: "Default", values: undefined }, [signer]);
    const tokenRule = makeRule(
      2,
      { tag: "CallContract", values: [token] },
      [signer],
      ["spending-limit-policy"]
    );
    const wallet = makeWallet({ 0: defaultRule, 2: tokenRule });

    await expect(
      resolveContextRuleIdsForEntry(wallet, entry, [signer], undefined, [defaultRule, tokenRule])
    ).resolves.toEqual([2]);
  });
});

describe("CAP-85 external executable references", () => {
  const owner = "CDANWYENKH6PTTY6GDTMDAMYRHMU4SBRPX5NUDYDMTYVOIF32ASZFU4Y";
  const deployer = makeAccount(5);
  const signer: Signer = {
    tag: "Delegated",
    values: ["GDQP2KPQGKIHYJGXNUIYOMHARUARCA6E6KGUWKZ4S6T7ZTZ4Q7SMX5VA"],
  };

  function externalRef(tag: string): xdr.ContractExecutable {
    return xdr.ContractExecutable.contractExecutableExternalRef(
      new xdr.ContractExecutableExternalRef({
        executableOwner: Address.fromString(owner).toScAddress(),
        tag,
      })
    );
  }

  function contractIdPreimage(): xdr.ContractIdPreimage {
    return xdr.ContractIdPreimage.contractIdPreimageFromAddress(
      new xdr.ContractIdPreimageFromAddress({
        address: Address.fromString(deployer).toScAddress(),
        salt: Buffer.alloc(32, 3),
      })
    );
  }

  function entryFor(fn: xdr.SorobanAuthorizedFunction): xdr.SorobanAuthorizationEntry {
    return new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: fn,
        subInvocations: [],
      }),
    });
  }

  function createV2Entry(tag: string): xdr.SorobanAuthorizationEntry {
    return entryFor(
      xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(
        new xdr.CreateContractArgsV2({
          contractIdPreimage: contractIdPreimage(),
          executable: externalRef(tag),
          constructorArgs: [xdr.ScVal.scvU32(1)],
        })
      )
    );
  }

  it("maps a constructor deployment from a reference to CreateContractExternalRef", () => {
    expect(buildInvocationContextTypes(createV2Entry("account-v1"))).toEqual([
      { tag: "CreateContractExternalRef", values: [owner, "account-v1"] },
    ]);
  });

  it("maps a deployment without constructor from a reference to CreateContractExternalRef", () => {
    const entry = entryFor(
      xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractHostFn(
        new xdr.CreateContractArgs({
          contractIdPreimage: contractIdPreimage(),
          executable: externalRef("account-v1"),
        })
      )
    );

    expect(buildInvocationContextTypes(entry)).toEqual([
      { tag: "CreateContractExternalRef", values: [owner, "account-v1"] },
    ]);
  });

  it("keys every context rule type distinctly", () => {
    const types: ContextRuleType[] = [
      { tag: "Default", values: undefined },
      { tag: "CallContract", values: [owner] },
      { tag: "CreateContract", values: [Buffer.alloc(32, 1)] },
      { tag: "CreateContractExternalRef", values: [owner, "a"] },
      { tag: "CreateContractExternalRef", values: [owner, "b"] },
      { tag: "CreateContractExternalRef", values: [owner, "a:b"] },
      { tag: "CreateContractExternalRef", values: [deployerContract(), "a"] },
    ];

    const keys = types.map(contextRuleTypeKey);
    expect(new Set(keys).size).toBe(types.length);
    expect(contextRuleTypeKey({ tag: "CreateContractExternalRef", values: [owner, "a"] })).toBe(
      `CreateContractExternalRef:${owner}:a`
    );
  });

  it("rejects an unknown context rule type instead of keying it as CreateContract", () => {
    expect(() =>
      contextRuleTypeKey({ tag: "FutureVariant", values: [] } as unknown as ContextRuleType)
    ).toThrow("Unknown context rule type: FutureVariant");
  });

  it("matches a reference only by its own rule or a Default rule", () => {
    const required: ContextRuleType = {
      tag: "CreateContractExternalRef",
      values: [owner, "account-v1"],
    };

    expect(contextRuleTypeMatches(required, required)).toBe(true);
    expect(contextRuleTypeMatches({ tag: "Default", values: undefined }, required)).toBe(true);
    expect(
      contextRuleTypeMatches(
        { tag: "CreateContractExternalRef", values: [owner, "account-v2"] },
        required
      )
    ).toBe(false);
    expect(
      contextRuleTypeMatches({ tag: "CreateContract", values: [Buffer.alloc(32, 1)] }, required)
    ).toBe(false);
  });

  it("resolves a reference deployment to the rule for that owner and tag", async () => {
    const defaultRule = makeRule(0, { tag: "Default", values: undefined }, [signer]);
    const wasmRule = makeRule(1, { tag: "CreateContract", values: [Buffer.alloc(32, 1)] }, [signer]);
    const refRule = makeRule(
      2,
      { tag: "CreateContractExternalRef", values: [owner, "account-v1"] },
      [signer]
    );
    const otherTagRule = makeRule(
      3,
      { tag: "CreateContractExternalRef", values: [owner, "account-v2"] },
      [signer]
    );
    const rules = [defaultRule, wasmRule, refRule, otherTagRule];
    const wallet = makeWallet({ 0: defaultRule, 1: wasmRule, 2: refRule, 3: otherTagRule });

    await expect(
      resolveContextRuleIdsForEntry(wallet, createV2Entry("account-v1"), [signer], undefined, rules)
    ).resolves.toEqual([2]);
  });

  function deployerContract(): string {
    return Address.contract(Buffer.alloc(32, 7)).toString();
  }
});

describe("CAP-84 muxed contract addresses in context types", () => {
  const wallet = "CDANWYENKH6PTTY6GDTMDAMYRHMU4SBRPX5NUDYDMTYVOIF32ASZFU4Y";
  const walletScAddress = Address.fromString(wallet).toScAddress();
  if (walletScAddress.type !== "scAddressTypeContract") {
    throw new Error("Expected contract ScAddress");
  }
  const muxed = xdr.ScAddress.scAddressTypeMuxedContract(
    new xdr.MuxedContract({
      id: xdr.Uint64.fromString("42"),
      contractId: walletScAddress.contractId,
    })
  );

  function entryFor(
    fn: xdr.SorobanAuthorizedFunction,
    subInvocations: xdr.SorobanAuthorizedInvocation[] = []
  ): xdr.SorobanAuthorizationEntry {
    return new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({ function: fn, subInvocations }),
    });
  }

  function expectInvalidInput(run: () => unknown, field: string) {
    let thrown: unknown;
    try {
      run();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ValidationError);
    expect((thrown as ValidationError).code).toBe(SmartAccountErrorCode.INVALID_INPUT);
    expect((thrown as ValidationError).message).toBe(
      `${field} has an unsupported address type: scAddressTypeMuxedContract`
    );
  }

  it("refuses a muxed sub-invocation target with a ValidationError", () => {
    const callWallet = xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(wallet).toScAddress(),
        functionName: "execute",
        args: [],
      })
    );
    const callMuxed = xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: muxed, functionName: "transfer", args: [] })
    );
    const entry = entryFor(callWallet, [
      new xdr.SorobanAuthorizedInvocation({ function: callMuxed, subInvocations: [] }),
    ]);
    expectInvalidInput(() => buildInvocationContextTypes(entry), "Authorized invocation target");
  });

  it("refuses a muxed executable reference owner with a ValidationError", () => {
    const entry = entryFor(
      xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(
        new xdr.CreateContractArgsV2({
          contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
            new xdr.ContractIdPreimageFromAddress({
              address: Address.fromString(makeAccount(6)).toScAddress(),
              salt: Buffer.alloc(32, 3),
            })
          ),
          executable: xdr.ContractExecutable.contractExecutableExternalRef(
            new xdr.ContractExecutableExternalRef({ executableOwner: muxed, tag: "account-v1" })
          ),
          constructorArgs: [],
        })
      )
    );
    expectInvalidInput(() => buildInvocationContextTypes(entry), "Executable reference owner");
  });
});
