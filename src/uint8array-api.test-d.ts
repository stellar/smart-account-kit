import { describe, expectTypeOf, it } from "vitest";
import type {
  AuthDigestSigner,
  Ed25519Signer,
  EntryAuthDigest,
  ExternalSignerManager,
  WebAuthnSigData,
} from "./index.js";

describe("Uint8Array public byte API types (#48)", () => {
  it("exposes Uint8Array across EntryAuthDigest, Ed25519Signer, AuthDigestSigner, ExternalSignerManager, and WebAuthnSigData", () => {
    expectTypeOf<EntryAuthDigest["signaturePayload"]>().toEqualTypeOf<Uint8Array>();
    expectTypeOf<EntryAuthDigest["authDigest"]>().toEqualTypeOf<Uint8Array>();
    expectTypeOf<Ed25519Signer["publicKey"]>().toEqualTypeOf<Uint8Array>();
    expectTypeOf<ReturnType<Ed25519Signer["signAuthDigest"]>>().toEqualTypeOf<Uint8Array>();
    expectTypeOf<Parameters<AuthDigestSigner["signAuthDigest"]>[0]>().toEqualTypeOf<Uint8Array>();
    expectTypeOf<ReturnType<AuthDigestSigner["signAuthDigest"]>>().toEqualTypeOf<
      Promise<Uint8Array> | Uint8Array
    >();
    expectTypeOf<
      ReturnType<ExternalSignerManager["signEd25519Digest"]>
    >().toEqualTypeOf<Uint8Array>();
    expectTypeOf<WebAuthnSigData["authenticator_data"]>().toEqualTypeOf<Uint8Array>();
    expectTypeOf<WebAuthnSigData["client_data"]>().toEqualTypeOf<Uint8Array>();
    expectTypeOf<WebAuthnSigData["signature"]>().toEqualTypeOf<Uint8Array>();
  });
});
