import {
  Address,
  Keypair,
  buildAuthorizationEntryPreimage,
  buildWithDelegatesEntry,
  hash,
  xdr,
} from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import type { AuthPayload, Signer } from "smart-account-kit-bindings";
import {
  buildLegacyAuthDigest,
  buildAddressSignatureScVal,
  buildSignaturePreimage,
  buildSignaturePayload,
  buildWebAuthnSignatureBytes,
  assertWalletMutationIntent,
  compareScVal,
  createAddressCredentials,
  getAddressCredentials,
  getAuthEntryAddress,
  parseSignerScVal,
  readAuthPayload,
  scAddressToString,
  signerToScVal,
  upsertAuthPayloadSigner,
  withUpdatedAddressCredentials,
  writeAuthPayload,
} from "./auth-payload";
import { SmartAccountErrorCode, ValidationError } from "../errors";

describe("buildWebAuthnSignatureBytes", () => {
  it("encodes WebAuthnSigData to the pinned ScVal XDR (sorted authenticator_data/client_data/signature)", () => {
    const bytes = buildWebAuthnSignatureBytes({
      authenticator_data: Buffer.alloc(4, 1),
      client_data: Buffer.alloc(4, 2),
      signature: Buffer.alloc(64, 3),
    });
    expect(xdr.encodeBytes(bytes, "hex")).toBe(
      "0000001100000001000000030000000f0000001261757468656e74696361746f725f6461746100000000000d00000004010101010000000f0000000b636c69656e745f64617461000000000d00000004020202020000000f000000097369676e61747572650000000000000d0000004003030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303"
    );
  });
});

function makeDelegatedSigner(address: string): Signer {
  return {
    tag: "Delegated",
    values: [address],
  };
}

function makeAccount(seedByte: number): string {
  return Keypair.fromRawEd25519Seed(Buffer.alloc(32, seedByte)).publicKey();
}

function makeAuthEntry(address: string): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: createAddressCredentials(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(address).toScAddress(),
        nonce: xdr.Int64.fromString("7"),
        signatureExpirationLedger: 1,
        signature: xdr.ScVal.scvVoid(),
      })
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: Address.contract(
            hash(Buffer.from("contract"))
          ).toScAddress(),
          functionName: "do_it",
          args: [],
        })
      ),
      subInvocations: [],
    }),
  });
}

function makeContractInvocation(
  contractId: string,
  functionName: string,
  subInvocations: xdr.SorobanAuthorizedInvocation[] = [],
  args: xdr.ScVal[] = []
): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(contractId).toScAddress(),
        functionName,
        args,
      })
    ),
    subInvocations,
  });
}

function withRootInvocation(
  entry: xdr.SorobanAuthorizationEntry,
  rootInvocation: xdr.SorobanAuthorizedInvocation
): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: entry.credentials,
    rootInvocation,
  });
}

function contractFnOf(invocation: xdr.SorobanAuthorizedInvocation): xdr.InvokeContractArgs {
  if (invocation.function.type !== "sorobanAuthorizedFunctionTypeContractFn") {
    throw new Error(`Expected contractFn, got ${invocation.function.type}`);
  }
  return invocation.function.contractFn;
}

describe("auth-payload", () => {
  describe("upgrade targets on the admin path", () => {
    const wallet = Address.contract(hash(Buffer.from("wallet-admin"))).toString();
    const mapped = "ab".repeat(32);
    const unmapped = "cd".repeat(32);
    const policy = {
      acceptedWasmHashes: [mapped, unmapped],
      authDigestSchemes: new Map([[mapped, "preimage-v1" as const]]),
    };

    const walletOperator = xdr.ScVal.scvAddress(Address.fromString(wallet).toScAddress());

    function assertUpgrade(target: xdr.ScVal[], withPolicy = true, operator = walletOperator) {
      const root = makeContractInvocation(wallet, "upgrade", [], [...target, operator]);
      const entry = withRootInvocation(makeAuthEntry(wallet), root);
      assertWalletMutationIntent(
        entry,
        wallet,
        xdr.HostFunction.hostFunctionTypeInvokeContract(contractFnOf(root)),
        withPolicy ? policy : undefined
      );
    }

    it("refuses unaccepted hashes even when their digest scheme is mapped", () => {
      policy.authDigestSchemes.set("ef".repeat(32), "preimage-v1");
      expect(() => assertUpgrade([xdr.ScVal.scvBytes(Buffer.alloc(32, 0xef))])).toThrow(
        "acceptedWasmHashes"
      );
    });

    it("refuses accepted hashes without a digest scheme", () => {
      expect(() => assertUpgrade([xdr.ScVal.scvBytes(Buffer.from(unmapped, "hex"))])).toThrow(
        "no known authorization digest scheme"
      );
    });

    it("accepts mapped and accepted hashes", () => {
      expect(() => assertUpgrade([xdr.ScVal.scvBytes(Buffer.from(mapped, "hex"))])).not.toThrow();
    });

    it("refuses an operator other than the wallet", () => {
      const other = xdr.ScVal.scvAddress(
        Address.contract(hash(Buffer.from("other-operator"))).toScAddress()
      );
      expect(() =>
        assertUpgrade([xdr.ScVal.scvBytes(Buffer.from(mapped, "hex"))], true, other)
      ).toThrow("operator must be the wallet");
    });

    it("refuses upgrades without the target policy", () => {
      expect(() => assertUpgrade([xdr.ScVal.scvBytes(Buffer.from(mapped, "hex"))], false)).toThrow(
        "requires an upgrade target policy"
      );
    });

    it("refuses missing, non-byte, and incorrectly sized targets", () => {
      expect(() => assertUpgrade([])).toThrow("32-byte");
      expect(() => assertUpgrade([xdr.ScVal.scvSymbol("hash")])).toThrow("32-byte");
      expect(() => assertUpgrade([xdr.ScVal.scvBytes(Buffer.alloc(31))])).toThrow("32-byte");
    });
  });

  it("refuses a wallet mutation on a generic signing path", () => {
    const wallet = Address.contract(hash(Buffer.from("wallet-admin"))).toString();
    const entry = withRootInvocation(
      makeAuthEntry(makeAccount(22)),
      makeContractInvocation(wallet, "add_signer")
    );

    expect(() => assertWalletMutationIntent(entry, wallet)).toThrow(
      "Use the dedicated admin signing method"
    );
  });

  it("accepts one root wallet mutation only when it matches the host function", () => {
    const wallet = Address.contract(hash(Buffer.from("wallet-admin"))).toString();
    const root = makeContractInvocation(wallet, "remove_policy", [], [
      xdr.ScVal.scvU32(3),
    ]);
    const entry = withRootInvocation(makeAuthEntry(makeAccount(23)), root);
    const hostFunction = xdr.HostFunction.hostFunctionTypeInvokeContract(
      contractFnOf(root)
    );

    expect(() =>
      assertWalletMutationIntent(entry, wallet, hostFunction)
    ).not.toThrow();
  });

  it("refuses nested and multiple wallet mutations on the admin path", () => {
    const wallet = Address.contract(hash(Buffer.from("wallet-admin"))).toString();
    const nestedMutation = makeContractInvocation(wallet, "upgrade");
    const nested = withRootInvocation(
      makeAuthEntry(makeAccount(24)),
      makeContractInvocation(
        Address.contract(hash(Buffer.from("target"))).toString(),
        "call",
        [nestedMutation]
      )
    );
    const nestedHostFunction = xdr.HostFunction.hostFunctionTypeInvokeContract(
      contractFnOf(nested.rootInvocation)
    );

    expect(() =>
      assertWalletMutationIntent(nested, wallet, nestedHostFunction)
    ).toThrow("nested or multiple");

    const root = makeContractInvocation(wallet, "execute", [nestedMutation]);
    const multiple = withRootInvocation(makeAuthEntry(makeAccount(25)), root);
    const multipleHostFunction = xdr.HostFunction.hostFunctionTypeInvokeContract(
      contractFnOf(root)
    );

    expect(() =>
      assertWalletMutationIntent(multiple, wallet, multipleHostFunction)
    ).toThrow("nested or multiple");
  });

  it("refuses an admin host function that differs from the authorization root", () => {
    const wallet = Address.contract(hash(Buffer.from("wallet-admin"))).toString();
    const root = makeContractInvocation(wallet, "add_context_rule", [], [
      xdr.ScVal.scvU32(1),
    ]);
    const entry = withRootInvocation(makeAuthEntry(makeAccount(26)), root);
    const otherHostFunction = xdr.HostFunction.hostFunctionTypeInvokeContract(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(wallet).toScAddress(),
        functionName: "add_context_rule",
        args: [xdr.ScVal.scvU32(2)],
      })
    );

    expect(() =>
      assertWalletMutationIntent(entry, wallet, otherHostFunction)
    ).toThrow("does not match the transaction host function");
  });

  describe("signers added on the admin path", () => {
    const wallet = Address.contract(hash(Buffer.from("wallet-admin"))).toString();
    const self = signerToScVal(makeDelegatedSigner(wallet));
    const other = signerToScVal(makeDelegatedSigner(makeAccount(28)));

    function assertAdmin(functionName: string, args: xdr.ScVal[]) {
      const root = makeContractInvocation(wallet, functionName, [], args);
      const entry = withRootInvocation(makeAuthEntry(makeAccount(27)), root);
      const hostFunction = xdr.HostFunction.hostFunctionTypeInvokeContract(
        contractFnOf(root)
      );
      assertWalletMutationIntent(entry, wallet, hostFunction);
    }

    function contextRuleArgs(signers: xdr.ScVal[]): xdr.ScVal[] {
      return [
        xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Default")]),
        xdr.ScVal.scvString("rule"),
        xdr.ScVal.scvVoid(),
        xdr.ScVal.scvVec(signers),
        xdr.ScVal.scvMap([]),
      ];
    }

    it("refuses a mutation that makes the wallet its own delegated signer", () => {
      expect(() => assertAdmin("add_signer", [xdr.ScVal.scvU32(0), self])).toThrow(
        "cannot be its own delegated signer"
      );
      expect(() =>
        assertAdmin("batch_add_signer", [xdr.ScVal.scvU32(0), xdr.ScVal.scvVec([other, self])])
      ).toThrow("cannot be its own delegated signer");
      expect(() => assertAdmin("add_context_rule", contextRuleArgs([other, self]))).toThrow(
        "cannot be its own delegated signer"
      );
    });

    it("refuses a mutation that adds another contract as a delegated signer", () => {
      const peer = Address.contract(hash(Buffer.from("wallet-peer"))).toString();
      const contract = signerToScVal(makeDelegatedSigner(peer));
      expect(() => assertAdmin("add_signer", [xdr.ScVal.scvU32(0), contract])).toThrow(
        "must be a Stellar account"
      );
      expect(() =>
        assertAdmin("batch_add_signer", [xdr.ScVal.scvU32(0), xdr.ScVal.scvVec([other, contract])])
      ).toThrow("must be a Stellar account");
      expect(() => assertAdmin("add_context_rule", contextRuleArgs([other, contract]))).toThrow(
        "must be a Stellar account"
      );
    });

    it("accepts a mutation that adds other signers", () => {
      expect(() => assertAdmin("add_signer", [xdr.ScVal.scvU32(0), other])).not.toThrow();
      expect(() =>
        assertAdmin("batch_add_signer", [xdr.ScVal.scvU32(0), xdr.ScVal.scvVec([other])])
      ).not.toThrow();
      expect(() => assertAdmin("add_context_rule", contextRuleArgs([other]))).not.toThrow();
    });
  });

  it("round-trips AuthPayload with signer map and context rule ids", () => {
    const signer = makeDelegatedSigner(
      makeAccount(1)
    );
    const payload: AuthPayload = {
      context_rule_ids: [3, 9],
      signers: new Map([[signer, Buffer.from("deadbeef", "hex")]]),
    };

    const encoded = writeAuthPayload(payload);
    const decoded = readAuthPayload(encoded);

    expect(decoded.context_rule_ids).toEqual([3, 9]);
    expect(decoded.signers.size).toBe(1);

    const [decodedSigner, decodedSignature] = Array.from(decoded.signers.entries())[0];
    expect(decodedSigner).toEqual(signer);
    expect(decodedSignature).toEqual(xdr.decodeBytes("deadbeef", "hex"));
  });

  it("replaces an existing signer entry instead of duplicating it", () => {
    const signer = makeDelegatedSigner(
      makeAccount(2)
    );
    const payload: AuthPayload = {
      context_rule_ids: [],
      signers: new Map([[signer, Buffer.from("aa", "hex")]]),
    };

    upsertAuthPayloadSigner(payload, signer, Buffer.from("bb", "hex"));

    expect(payload.signers.size).toBe(1);
    expect(Array.from(payload.signers.values())[0]).toEqual(Buffer.from("bb", "hex"));
  });

  it("binds context rule ids into the legacy auth digest", () => {
    const signaturePayload = Buffer.from(hash(Buffer.from("payload")));

    const digestA = buildLegacyAuthDigest(signaturePayload, [1]);
    const digestB = buildLegacyAuthDigest(signaturePayload, [2]);

    expect(xdr.encodeBytes(digestA, "hex")).not.toBe(xdr.encodeBytes(digestB, "hex"));

    const expected = hash(
      Buffer.concat([
        signaturePayload,
        xdr.ScVal.scvVec([xdr.ScVal.scvU32(1)]).toXdr(),
      ])
    );
    expect(digestA).toEqual(expected);
  });

  it("builds a canonical address-signature ScVal envelope", () => {
    const publicKey = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3)).rawPublicKey();
    const signature = Buffer.from("deadbeef", "hex");

    const scVal = buildAddressSignatureScVal(publicKey, signature);
    expect(scVal.type).toBe("scvVec");
    if (scVal.type !== "scvVec") throw new Error("Expected scvVec");
    const items = scVal.vec ?? [];
    expect(items).toHaveLength(1);

    const first = items[0];
    expect(first.type).toBe("scvMap");
    if (first.type !== "scvMap") throw new Error("Expected scvMap");
    const entries = first.map ?? [];
    expect(entries).toHaveLength(2);
    expect(entries[0].key.type === "scvSymbol" && entries[0].key.sym.toString()).toBe("public_key");
    expect(
      entries[0].val.type === "scvBytes" ? Buffer.from(entries[0].val.bytes.toBytes()) : null
    ).toEqual(Buffer.from(publicKey));
    expect(entries[1].key.type === "scvSymbol" && entries[1].key.sym.toString()).toBe("signature");
    expect(
      entries[1].val.type === "scvBytes" ? Buffer.from(entries[1].val.bytes.toBytes()) : null
    ).toEqual(signature);
  });

  it("unwraps address credentials through the shared helper", () => {
    const account = makeAccount(4);
    const entry = makeAuthEntry(account);
    const credentials = getAddressCredentials(entry.credentials);

    expect(entry.credentials.type).toBe("sorobanCredentialsAddress");
    expect(credentials.nonce.toString()).toBe("7");
    expect(Address.fromScAddress(credentials.address).toString()).toBe(account);
  });

  it("always builds V1 ADDRESS credentials (classic G-account authorizers)", () => {
    const credentials = getAddressCredentials(makeAuthEntry(makeAccount(5)).credentials);

    expect(createAddressCredentials(credentials).type).toBe(
      "sorobanCredentialsAddress"
    );
  });

  it("matches the SDK auth preimage helper for legacy ADDRESS credentials", () => {
    const networkPassphrase = "Test SDF Network ; September 2015";
    const entry = makeAuthEntry(makeAccount(7));
    const expectedEntry = xdr.SorobanAuthorizationEntry.fromXdr(entry.toXdr());
    const preimage = buildSignaturePreimage(networkPassphrase, entry, 123);
    const expected = buildAuthorizationEntryPreimage(expectedEntry, 123, networkPassphrase);

    expect(preimage.toXdr()).toEqual(expected.toXdr());
    expect(preimage.type).toBe("envelopeTypeSorobanAuthorization");
    if (preimage.type === "envelopeTypeSorobanAuthorization") {
      expect(preimage.sorobanAuthorization.signatureExpirationLedger).toBe(123);
    }
    expect(getAddressCredentials(entry.credentials).signatureExpirationLedger).toBe(1);
  });

  it("matches the SDK auth preimage helper for ADDRESS_V2 credentials", () => {
    const networkPassphrase = "Test SDF Network ; September 2015";
    const baseEntry = makeAuthEntry(makeAccount(8));
    // V2 credentials are never built by the SDK — they come back from
    // simulation for smart-account (contract) authorizers — so construct one
    // directly to pin that the preimage helper still handles them.
    const entry = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
        getAddressCredentials(baseEntry.credentials)
      ),
      rootInvocation: baseEntry.rootInvocation,
    });
    const expectedEntry = xdr.SorobanAuthorizationEntry.fromXdr(entry.toXdr());
    const preimage = buildSignaturePreimage(networkPassphrase, entry, 123);
    const expected = buildAuthorizationEntryPreimage(expectedEntry, 123, networkPassphrase);

    expect(preimage.toXdr()).toEqual(expected.toXdr());
    expect(preimage.type).toBe("envelopeTypeSorobanAuthorizationWithAddress");
    if (preimage.type === "envelopeTypeSorobanAuthorizationWithAddress") {
      expect(preimage.sorobanAuthorizationWithAddress.signatureExpirationLedger).toBe(123);
    }
    expect(buildSignaturePayload(networkPassphrase, entry, 123)).toHaveLength(32);
    expect(getAddressCredentials(entry.credentials).signatureExpirationLedger).toBe(1);
  });

  it("matches the SDK auth preimage helper for ADDRESS_WITH_DELEGATES credentials", () => {
    const networkPassphrase = "Test SDF Network ; September 2015";
    const delegatedEntry = buildWithDelegatesEntry({
      entry: makeAuthEntry(makeAccount(14)),
      validUntilLedgerSeq: 123,
      delegates: [{ address: makeAccount(15) }],
    });
    const expectedEntry = xdr.SorobanAuthorizationEntry.fromXdr(delegatedEntry.toXdr());
    const preimage = buildSignaturePreimage(networkPassphrase, delegatedEntry, 123);
    const expected = buildAuthorizationEntryPreimage(expectedEntry, 123, networkPassphrase);

    expect(delegatedEntry.credentials.type).toBe(
      "sorobanCredentialsAddressWithDelegates"
    );
    expect(preimage.toXdr()).toEqual(expected.toXdr());
    expect(preimage.type).toBe("envelopeTypeSorobanAuthorizationWithAddress");
  });

  it("binds the requested expiration into the signed payload without mutating the entry", () => {
    const entry = makeAuthEntry(makeAccount(16));
    const preimage = buildSignaturePreimage("Test SDF Network ; September 2015", entry, 123);
    const payload = buildSignaturePayload("Test SDF Network ; September 2015", entry, 123);
    const updated = withUpdatedAddressCredentials(entry, { signatureExpirationLedger: 123 });

    expect(payload).toHaveLength(32);
    expect(preimage.type).toBe("envelopeTypeSorobanAuthorization");
    if (preimage.type === "envelopeTypeSorobanAuthorization") {
      expect(preimage.sorobanAuthorization.signatureExpirationLedger).toBe(123);
    }
    expect(payload).toEqual(
      buildSignaturePayload("Test SDF Network ; September 2015", updated, 123)
    );
    expect(getAddressCredentials(entry.credentials).signatureExpirationLedger).toBe(1);
    expect(getAddressCredentials(updated.credentials).signatureExpirationLedger).toBe(123);
  });

  it("rounds fractional signature expirations up before XDR serialization", () => {
    const entry = makeAuthEntry(makeAccount(17));
    const preimage = buildSignaturePreimage("Test SDF Network ; September 2015", entry, 123.2);
    const payload = buildSignaturePayload("Test SDF Network ; September 2015", entry, 123.2);

    expect(payload).toHaveLength(32);
    expect(preimage.type).toBe("envelopeTypeSorobanAuthorization");
    if (preimage.type === "envelopeTypeSorobanAuthorization") {
      expect(preimage.sorobanAuthorization.signatureExpirationLedger).toBe(124);
    }
    expect(payload).toEqual(
      buildSignaturePayload("Test SDF Network ; September 2015", entry, 124)
    );
    expect(getAddressCredentials(entry.credentials).signatureExpirationLedger).toBe(1);
  });

  it("rejects non-finite signature expirations without mutating the entry", () => {
    const entry = makeAuthEntry(makeAccount(18));

    expect(() =>
      buildSignaturePayload("Test SDF Network ; September 2015", entry, Number.NaN)
    ).toThrow("Signature expiration ledger must be a finite number");
    expect(getAddressCredentials(entry.credentials).signatureExpirationLedger).toBe(1);
  });

  it("rejects out-of-range signature expirations without mutating the entry", () => {
    const negativeEntry = makeAuthEntry(makeAccount(19));
    const negativeFractionEntry = makeAuthEntry(makeAccount(21));
    const oversizedEntry = makeAuthEntry(makeAccount(20));

    expect(() =>
      buildSignaturePayload("Test SDF Network ; September 2015", negativeEntry, -1)
    ).toThrow("Signature expiration ledger must fit in u32");
    expect(getAddressCredentials(negativeEntry.credentials).signatureExpirationLedger).toBe(1);

    expect(() =>
      buildSignaturePayload("Test SDF Network ; September 2015", negativeFractionEntry, -0.5)
    ).toThrow("Signature expiration ledger must fit in u32");
    expect(
      getAddressCredentials(negativeFractionEntry.credentials).signatureExpirationLedger
    ).toBe(1);

    expect(() =>
      buildSignaturePayload("Test SDF Network ; September 2015", oversizedEntry, 0x1_0000_0000)
    ).toThrow("Signature expiration ledger must fit in u32");
    expect(getAddressCredentials(oversizedEntry.credentials).signatureExpirationLedger).toBe(1);
  });
});

describe("compareScVal (Soroban host key order)", () => {
  // A shared webauthn verifier: two passkey signers on one contract carry the
  // same verifier address, so their Signer keys differ only in the trailing
  // variable-length keyData Bytes — exactly where host order and XDR order can
  // diverge.
  const VERIFIER = "CCF65VXVORNOZBRR3EG3GZYSFS3ALDG44CDYN5T5KRWKYX6RXLKLXER4";

  function externalKey(keyData: Buffer): xdr.ScVal {
    return signerToScVal({ tag: "External", values: [VERIFIER, keyData] });
  }

  it("orders same-verifier keys by keyData content, diverging from XDR-hex length order", () => {
    // keyData chosen so XDR-hex (length-major) and host (content-major) disagree:
    // 81 bytes of 0x02 vs 97 bytes of 0x01. buildKeyData (65-byte pubkey +
    // variable-length credential id) makes such mixed-length pairs realistic.
    const shorterHigher = Buffer.alloc(81, 0x02);
    const longerLower = Buffer.alloc(97, 0x01);
    const keyA = externalKey(shorterHigher);
    const keyB = externalKey(longerLower);

    // XDR-hex order (the old sort) is length-major: the 4-byte length prefix
    // 0x00000051 (81) < 0x00000061 (97), so the shorter key sorts first
    // regardless of content.
    const xdrOrder = [keyA, keyB].sort((a, b) =>
      a.toXdr("hex").localeCompare(b.toXdr("hex"))
    );
    expect(xdrOrder[0]).toBe(keyA);

    // Host order compares keyData content first: 0x01 < 0x02, so the longer,
    // content-lower key sorts FIRST — the opposite order. The host would reject
    // an ScMap ordered the old (XDR-hex) way.
    const hostOrder = [keyA, keyB].sort(compareScVal);
    expect(hostOrder[0]).toBe(keyB);

    // The comparator reduces to a content comparison of the keyData bytes.
    expect(Buffer.compare(shorterHigher, longerLower)).toBe(1);
    expect(compareScVal(keyA, keyB)).toBe(1);
  });

  it("treats a shorter keyData that prefixes a longer one as smaller (Rust slice order)", () => {
    const prefix = Buffer.alloc(81, 0x05);
    const longer = Buffer.concat([Buffer.alloc(81, 0x05), Buffer.alloc(16, 0x05)]);
    expect(compareScVal(externalKey(prefix), externalKey(longer))).toBeLessThan(0);
  });

  it("orders the Delegated variant before External by the variant symbol", () => {
    const delegated = signerToScVal({ tag: "Delegated", values: [makeAccount(4)] });
    expect(compareScVal(delegated, externalKey(Buffer.alloc(65, 1)))).toBeLessThan(0);
  });

  it("writeAuthPayload emits the signer map in ascending host order", () => {
    const signerA: Signer = { tag: "External", values: [VERIFIER, Buffer.alloc(81, 0x02)] };
    const signerB: Signer = { tag: "External", values: [VERIFIER, Buffer.alloc(97, 0x01)] };

    // Insert in XDR-hex order [A, B]; the encoder must re-sort to host order.
    const payload: AuthPayload = {
      context_rule_ids: [],
      signers: new Map([
        [signerA, Buffer.from("aa", "hex")],
        [signerB, Buffer.from("bb", "hex")],
      ]),
    };

    const encoded = writeAuthPayload(payload);
    expect(encoded.type).toBe("scvMap");
    if (encoded.type !== "scvMap") throw new Error("Expected scvMap");
    const signersEntry = (encoded.map ?? []).find(
      (entry) => entry.key.type === "scvSymbol" && entry.key.sym.toString() === "signers"
    );
    const signerKeys = (
      signersEntry?.val.type === "scvMap" ? signersEntry.val.map ?? [] : []
    ).map((entry) => entry.key);

    // Host order puts the content-lower (longer) key first.
    expect(signerKeys[0].toXdr("hex")).toBe(signerToScVal(signerB).toXdr("hex"));
    expect(signerKeys[1].toXdr("hex")).toBe(signerToScVal(signerA).toXdr("hex"));
    expect(compareScVal(signerKeys[0], signerKeys[1])).toBeLessThan(0);
  });
});

describe("CAP-84 muxed contract addresses", () => {
  const wallet = Address.contract(hash(Buffer.from("wallet-muxed"))).toString();
  const walletScVal = xdr.ScVal.scvAddress(Address.fromString(wallet).toScAddress());
  // A muxed contract address (`W…`) over another contract id. `Address.fromScAddress`
  // cannot convert it, so our wrapper refuses it with a `ValidationError`.
  const muxedTargetScAddress = Address.contract(
    hash(Buffer.from("muxed-target"))
  ).toScAddress();
  if (muxedTargetScAddress.type !== "scAddressTypeContract") {
    throw new Error("Expected contract ScAddress");
  }
  const muxed = xdr.ScAddress.scAddressTypeMuxedContract(
    new xdr.MuxedContract({
      id: xdr.Uint64.fromString("42"),
      contractId: muxedTargetScAddress.contractId,
    })
  );
  const muxedScVal = xdr.ScVal.scvAddress(muxed);
  const policy = {
    acceptedWasmHashes: ["ab".repeat(32)],
    authDigestSchemes: new Map([["ab".repeat(32), "preimage-v1" as const]]),
  };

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

  function adminEntry(functionName: string, args: xdr.ScVal[]) {
    const root = makeContractInvocation(wallet, functionName, [], args);
    return {
      entry: withRootInvocation(makeAuthEntry(wallet), root),
      hostFunction: xdr.HostFunction.hostFunctionTypeInvokeContract(contractFnOf(root)),
    };
  }

  it("keeps account and contract conversions unchanged", () => {
    const account = makeAccount(40);
    expect(scAddressToString(Address.fromString(account).toScAddress(), "x")).toBe(account);
    expect(scAddressToString(Address.fromString(wallet).toScAddress(), "x")).toBe(wallet);
  });

  it("refuses a muxed sub-invocation target with a ValidationError", () => {
    const root = makeContractInvocation(wallet, "__check_auth", [
      new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({ contractAddress: muxed, functionName: "transfer", args: [] })
        ),
        subInvocations: [],
      }),
    ]);
    const entry = withRootInvocation(makeAuthEntry(wallet), root);
    expectInvalidInput(
      () => assertWalletMutationIntent(entry, wallet),
      "Authorized invocation target"
    );
  });

  it("refuses a muxed upgrade operator with a ValidationError", () => {
    const { entry, hostFunction } = adminEntry("upgrade", [
      xdr.ScVal.scvBytes(Buffer.from("ab".repeat(32), "hex")),
      muxedScVal,
    ]);
    expectInvalidInput(
      () => assertWalletMutationIntent(entry, wallet, hostFunction, policy),
      "Upgrade operator"
    );
  });

  it("refuses a muxed credential address with a ValidationError", () => {
    const baseEntry = makeAuthEntry(wallet);
    const baseCreds = getAddressCredentials(baseEntry.credentials);
    const entry = new xdr.SorobanAuthorizationEntry({
      credentials: createAddressCredentials(
        new xdr.SorobanAddressCredentials({
          address: muxed,
          nonce: baseCreds.nonce,
          signatureExpirationLedger: baseCreds.signatureExpirationLedger,
          signature: baseCreds.signature,
        })
      ),
      rootInvocation: baseEntry.rootInvocation,
    });
    expectInvalidInput(() => getAuthEntryAddress(entry), "Auth entry credential address");
  });

  it("refuses muxed Delegated and External signer addresses with a ValidationError", () => {
    const delegated = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Delegated"), muxedScVal]);
    const external = xdr.ScVal.scvVec([
      xdr.ScVal.scvSymbol("External"),
      muxedScVal,
      xdr.ScVal.scvBytes(Buffer.alloc(65, 4)),
    ]);
    expectInvalidInput(() => parseSignerScVal(delegated), "Delegated signer address");
    expectInvalidInput(() => parseSignerScVal(external), "External signer verifier address");

    const { entry, hostFunction } = adminEntry("add_signer", [xdr.ScVal.scvU32(0), delegated]);
    expectInvalidInput(
      () => assertWalletMutationIntent(entry, wallet, hostFunction),
      "Delegated signer address"
    );

    const muxedStr = Address.fromScAddress(muxed).toString();
    expect(() =>
      signerToScVal({ tag: "Delegated", values: [muxedStr] })
    ).toThrow(ValidationError);
    expect(() =>
      signerToScVal({
        tag: "External",
        values: [muxedStr, Buffer.alloc(65, 4)],
      })
    ).toThrow(ValidationError);
    expect(() =>
      signerToScVal({
        tag: "External",
        values: [makeAccount(8), Buffer.alloc(65, 4)],
      })
    ).toThrow(ValidationError);
  });

  it("still accepts the wallet as the upgrade operator", () => {
    const { entry, hostFunction } = adminEntry("upgrade", [
      xdr.ScVal.scvBytes(Buffer.from("ab".repeat(32), "hex")),
      walletScVal,
    ]);
    expect(() =>
      assertWalletMutationIntent(entry, wallet, hostFunction, policy)
    ).not.toThrow();
  });
});
