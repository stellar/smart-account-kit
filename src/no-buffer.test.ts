import { afterEach, describe, expect, it, vi } from "vitest";
import { Address, Keypair, Networks, hash, xdr } from "@stellar/stellar-sdk";
import { SmartAccountKit } from "./kit.js";
import { MemoryStorage } from "./storage/memory.js";
import {
  createCreateContractContext,
  createEd25519Signer,
  createExternalSigner,
  createWebAuthnSigner,
  describeSignerType,
  formatContextType,
  formatSignerForDisplay,
} from "./builders.js";
import {
  getCredentialIdFromSigner,
  getSignerKey,
  signersEqual,
} from "./signer-utils.js";
import {
  Ed25519Signer,
  computeEntryAuthDigest,
  signAuthEntryWithSigners,
  type AuthDigestSigner,
} from "./signers.js";
import { ExternalSignerManager } from "./external-signers.js";
import { validateContextRuleName, validateSigner } from "./validation.js";
import {
  buildKeyData,
  compactSignature,
  deriveContractAddress,
  generateChallenge,
} from "./utils.js";
import {
  KNOWN_AUTH_DIGEST_SCHEMES,
  assertUpgradeTarget,
  buildAuthDigestSchemeTable,
} from "./kit/auth-digest-scheme.js";
import {
  rawIdMatchesId,
  signerMatchesCredential,
  verifyAssertionClaims,
} from "./kit/wallet-provenance.js";
import { buildWebAuthnSignatureBytes } from "./kit/auth-payload.js";
import { base64UrlEncode, bytesToHex, concatBytes, utf8ToBytes } from "./bytes.js";

const LEGACY_WASM_HASH = Object.keys(KNOWN_AUTH_DIGEST_SCHEMES)[0]!;
const VERIFIER_ADDRESS = Address.contract(new Uint8Array(32).fill(0x22)).toString();
const WALLET_ADDRESS = Address.contract(new Uint8Array(32).fill(0x33)).toString();
const TARGET_CONTRACT = Address.contract(new Uint8Array(32).fill(0x44)).toString();

function makeAuthEntry(contractId: string): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(contractId).toScAddress(),
        nonce: xdr.Int64.fromString("42"),
        signatureExpirationLedger: 12345,
        signature: xdr.ScVal.scvVoid(),
      })
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: Address.fromString(TARGET_CONTRACT).toScAddress(),
          functionName: "transfer",
          args: [],
        })
      ),
      subInvocations: [],
    }),
  });
}

function makeDerSignature(rBytes: Uint8Array, sBytes: Uint8Array): Uint8Array {
  const encodeInt = (bytes: Uint8Array): Uint8Array => {
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
    const trimmed = bytes.subarray(start);
    const needsPad = (trimmed[0]! & 0x80) !== 0;
    const body = needsPad ? concatBytes(new Uint8Array([0]), trimmed) : trimmed;
    return concatBytes(new Uint8Array([0x02, body.length]), body);
  };
  const rPart = encodeInt(rBytes);
  const sPart = encodeInt(sBytes);
  return concatBytes(new Uint8Array([0x30, rPart.length + sPart.length]), rPart, sPart);
}

describe("browser environments without global Buffer (#43)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("constructs SmartAccountKit and runs core SDK flows with globalThis.Buffer undefined", async () => {
    const keypair = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(7));
    const entry = makeAuthEntry(WALLET_ADDRESS);
    const credBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const credId = base64UrlEncode(credBytes);
    const pubkey65 = new Uint8Array(65);
    pubkey65[0] = 0x04;
    pubkey65.fill(0x11, 1);

    // Baseline digests computed with Node's Buffer present
    const baselineLegacy = computeEntryAuthDigest(
      Networks.TESTNET,
      entry,
      12345,
      [0],
      "legacy-concat"
    );
    const baselinePreimage = computeEntryAuthDigest(
      Networks.TESTNET,
      entry,
      12345,
      [0],
      "preimage-v1"
    );
    const baselineDerived = deriveContractAddress(
      credBytes,
      keypair.publicKey(),
      Networks.TESTNET
    );
    const baselineSigned = await signAuthEntryWithSigners(
      entry.toXdr("base64"),
      [new Ed25519Signer(keypair, VERIFIER_ADDRESS)],
      {
        networkPassphrase: Networks.TESTNET,
        authDigestScheme: "preimage-v1",
        contextRuleIds: [0],
        expiration: 12345,
      }
    );

    // Now simulate an unpolyfilled browser runtime.
    vi.stubGlobal("Buffer", undefined);
    expect(typeof globalThis.Buffer).toBe("undefined");

    // 1. Default-deployer constructor (first failure reported in #43)
    const kit = new SmartAccountKit({
      rpcUrl: "https://soroban-testnet.stellar.org",
      networkPassphrase: Networks.TESTNET,
      accountWasmHash: LEGACY_WASM_HASH,
      webauthnVerifierAddress: VERIFIER_ADDRESS,
      storage: new MemoryStorage(),
    });
    expect(kit.isConnected).toBe(false);

    // 2. Utils: challenge, keyData, address derivation, compactSignature
    expect(generateChallenge().length).toBeGreaterThan(20);
    expect(
      deriveContractAddress(credBytes, keypair.publicKey(), Networks.TESTNET)
    ).toBe(baselineDerived);

    const keyData = buildKeyData(pubkey65, credId);
    expect(keyData.length).toBe(65 + credBytes.length);

    const rBytes = new Uint8Array(32).fill(0x12);
    const sBytes = new Uint8Array(32).fill(0x34);
    const compact = compactSignature(makeDerSignature(rBytes, sBytes));
    expect(compact.length).toBe(64);
    expect(compact.subarray(0, 32)).toEqual(rBytes);
    expect(compact.subarray(32, 64)).toEqual(sBytes);

    // 3. Builders, signer utils, validation
    const webauthnSigner = createWebAuthnSigner(VERIFIER_ADDRESS, pubkey65, credId);
    const ed25519SignerObj = createEd25519Signer(VERIFIER_ADDRESS, keypair.rawPublicKey());
    const extSigner = createExternalSigner(VERIFIER_ADDRESS, new Uint8Array([1, 2, 3, 4]));
    expect(getCredentialIdFromSigner(webauthnSigner)).toBe(credId);
    expect(signersEqual(webauthnSigner, createWebAuthnSigner(VERIFIER_ADDRESS, pubkey65, credBytes))).toBe(true);
    expect(getSignerKey(ed25519SignerObj)).toContain(bytesToHex(keypair.rawPublicKey()));
    expect(describeSignerType(webauthnSigner)).toBe("Passkey (WebAuthn)");
    expect(describeSignerType(ed25519SignerObj)).toBe("Ed25519");
    expect(formatSignerForDisplay(ed25519SignerObj).display).toBe(
      `key:${bytesToHex(keypair.rawPublicKey()).slice(0, 8)}...`
    );
    expect(formatSignerForDisplay(extSigner).type).toBe("External");

    const createCtx = createCreateContractContext(LEGACY_WASM_HASH);
    expect(formatContextType(createCtx)).toContain(LEGACY_WASM_HASH.slice(0, 8));
    expect(() => createCreateContractContext("z".repeat(64))).toThrow(/WASM hash/i);

    validateContextRuleName("Primary 🚀");
    validateSigner(webauthnSigner, WALLET_ADDRESS);

    // 4. Upgrade target validation
    const schemeTable = buildAuthDigestSchemeTable();
    const checkedHash = assertUpgradeTarget(
      { acceptedWasmHashes: [LEGACY_WASM_HASH], authDigestSchemes: schemeTable },
      LEGACY_WASM_HASH
    );
    expect(bytesToHex(checkedHash)).toBe(LEGACY_WASM_HASH);
    expect(() =>
      assertUpgradeTarget(
        { acceptedWasmHashes: [LEGACY_WASM_HASH], authDigestSchemes: schemeTable },
        "g".repeat(64)
      )
    ).toThrow(/32-byte hex hash/i);

    // 5. ExternalSignerManager + Ed25519Signer + computeEntryAuthDigest + signAuthEntryWithSigners
    const extMgr = new ExternalSignerManager(
      Networks.TESTNET,
      undefined,
      undefined,
      VERIFIER_ADDRESS
    );
    const added = extMgr.addEd25519FromSecret(keypair.secret());
    expect(added.publicKey).toBe(bytesToHex(keypair.rawPublicKey()));
    expect(extMgr.canSignEd25519(keypair.rawPublicKey())).toBe(true);

    const noBufLegacy = computeEntryAuthDigest(
      Networks.TESTNET,
      entry,
      12345,
      [0],
      "legacy-concat"
    );
    const noBufPreimage = computeEntryAuthDigest(
      Networks.TESTNET,
      entry,
      12345,
      [0],
      "preimage-v1"
    );
    expect(bytesToHex(noBufLegacy.signaturePayload)).toBe(
      bytesToHex(baselineLegacy.signaturePayload)
    );
    expect(bytesToHex(noBufLegacy.authDigest)).toBe(bytesToHex(baselineLegacy.authDigest));
    expect(bytesToHex(noBufPreimage.authDigest)).toBe(bytesToHex(baselinePreimage.authDigest));

    const noBufSigned = await signAuthEntryWithSigners(
      entry.toXdr("base64"),
      [new Ed25519Signer(keypair, VERIFIER_ADDRESS)],
      {
        networkPassphrase: Networks.TESTNET,
        authDigestScheme: "preimage-v1",
        contextRuleIds: [0],
        expiration: 12345,
      }
    );
    expect(noBufSigned).toBe(baselineSigned);

    // 6. Provenance helpers without Buffer (including BOM rejection & rawId check)
    expect(rawIdMatchesId(credId, credId)).toBe(true);
    expect(signerMatchesCredential(webauthnSigner, VERIFIER_ADDRESS, pubkey65, credId)).toBe(true);

    const bomClientData = concatBytes(
      new Uint8Array([0xef, 0xbb, 0xbf]),
      utf8ToBytes(
        JSON.stringify({
          type: "webauthn.get",
          challenge: "test-challenge",
          origin: "https://example.com",
        })
      )
    );
    const rpHash = hash(utf8ToBytes("example.com"));
    const authData = concatBytes(rpHash, new Uint8Array([0x05, 0, 0, 0, 1]));
    const bomResult = verifyAssertionClaims(
      {
        id: credId,
        rawId: credId,
        type: "public-key",
        response: {
          clientDataJSON: base64UrlEncode(bomClientData),
          authenticatorData: base64UrlEncode(authData),
          signature: base64UrlEncode(makeDerSignature(rBytes, sBytes)),
        },
        clientExtensionResults: {},
      },
      {
        expectedChallenge: "test-challenge",
        rpId: "example.com",
        allowedOrigins: ["https://example.com"],
        requireUserVerification: true,
      }
    );
    expect(bomResult.ok).toBe(false);
    if (!bomResult.ok) {
      expect(bomResult.reason).toBe("client_data");
    }

    // 7. WebAuthn signature-bytes encoding without Buffer
    const sigBytes = buildWebAuthnSignatureBytes({
      authenticator_data: new Uint8Array([1, 1, 1, 1]),
      client_data: new Uint8Array([2, 2, 2, 2]),
      signature: new Uint8Array(64).fill(3),
    });
    expect(sigBytes).toBeInstanceOf(Uint8Array);
    expect(bytesToHex(sigBytes)).toContain("61757468656e74696361746f725f64617461");
  });

  it("returns plain Uint8Array (not Buffer) on public outputs and signer callbacks even when global Buffer exists (#48)", async () => {
    const keypair = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(9));
    const signer = new Ed25519Signer(keypair, VERIFIER_ADDRESS);
    expect(signer.publicKey).toBeInstanceOf(Uint8Array);
    expect(Buffer.isBuffer(signer.publicKey)).toBe(false);
    expect(bytesToHex(signer.publicKey)).toBe(bytesToHex(keypair.rawPublicKey()));

    const entry = makeAuthEntry(WALLET_ADDRESS);
    const digest = computeEntryAuthDigest(
      Networks.TESTNET,
      entry,
      12345,
      [0],
      "preimage-v1"
    );
    expect(digest.signaturePayload).toBeInstanceOf(Uint8Array);
    expect(Buffer.isBuffer(digest.signaturePayload)).toBe(false);
    expect(digest.authDigest).toBeInstanceOf(Uint8Array);
    expect(Buffer.isBuffer(digest.authDigest)).toBe(false);

    const sig = signer.signAuthDigest(digest.authDigest);
    expect(sig).toBeInstanceOf(Uint8Array);
    expect(Buffer.isBuffer(sig)).toBe(false);

    let receivedHex = "";
    const customSigner: AuthDigestSigner = {
      signer: signer.signer,
      signAuthDigest(authDigest: Uint8Array) {
        expect(authDigest).toBeInstanceOf(Uint8Array);
        expect(Buffer.isBuffer(authDigest)).toBe(false);
        receivedHex = bytesToHex(authDigest);
        return signer.signAuthDigest(authDigest);
      },
    };
    await signAuthEntryWithSigners(entry, [customSigner], {
      networkPassphrase: Networks.TESTNET,
      authDigestScheme: "preimage-v1",
      contextRuleIds: [0],
      expiration: 12345,
    });
    expect(receivedHex).toBe(bytesToHex(digest.authDigest));
  });
});
