import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { compactSignature } from "../utils.js";
import { recoverP256PublicKeys } from "./p256-recovery.js";

const N =
  0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const P =
  0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const P_MINUS_N = P - N;
const GX =
  0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n;

function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function bigIntTo32(v: bigint): Uint8Array {
  return new Uint8Array(Buffer.from(v.toString(16).padStart(64, "0"), "hex"));
}

function makeCompact(r: bigint, s: bigint): Uint8Array {
  const out = new Uint8Array(64);
  out.set(bigIntTo32(r), 0);
  out.set(bigIntTo32(s), 32);
  return out;
}

async function webCryptoVerify(
  publicKey: Uint8Array,
  compactSig: Uint8Array,
  message: Uint8Array
): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(publicKey),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"]
  );
  return crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    new Uint8Array(compactSig),
    new Uint8Array(message)
  );
}

describe("recoverP256PublicKeys", () => {
  it("recovers the true key for WebCrypto signatures and matches low-S / high-S sets identically", async () => {
    for (let i = 0; i < 12; i++) {
      const kp = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const spki = kp.publicKey.export({ format: "der", type: "spki" });
      // Last 65 bytes of P-256 SPKI DER are the uncompressed 0x04 || X || Y point.
      const truePubKey = new Uint8Array(spki.subarray(spki.length - 65));
      expect(truePubKey[0]).toBe(0x04);

      const message = new Uint8Array(
        Buffer.from(`smart-account-kit-p256-recovery-test-${i}`)
      );
      const digest = new Uint8Array(createHash("sha256").update(message).digest());
      const derSig = cryptoSign("sha256", message, kp.privateKey);
      const compactLowS = compactSignature(derSig);

      const r = BigInt("0x" + toHex(compactLowS.subarray(0, 32)));
      const sLow = BigInt("0x" + toHex(compactLowS.subarray(32, 64)));
      const sHigh = N - sLow;
      expect(sLow).toBeLessThanOrEqual(N / 2n);
      expect(sHigh).toBeGreaterThan(N / 2n);
      const compactHighS = makeCompact(r, sHigh);

      const recoveredLow = recoverP256PublicKeys(digest, compactLowS);
      const recoveredHigh = recoverP256PublicKeys(digest, compactHighS);

      expect(recoveredLow.length).toBe(2);
      const lowHex = recoveredLow.map(toHex).sort();
      const highHex = recoveredHigh.map(toHex).sort();
      expect(highHex).toEqual(lowHex);
      expect(lowHex).toContain(toHex(truePubKey));

      for (const candidate of recoveredLow) {
        await expect(
          webCryptoVerify(candidate, compactLowS, message)
        ).resolves.toBe(true);
      }
    }
  });

  it("handles Uint8Array views with nonzero byteOffset", async () => {
    const kp = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const spki = kp.publicKey.export({ format: "der", type: "spki" });
    const truePubKey = new Uint8Array(spki.subarray(spki.length - 65));

    const message = new Uint8Array(Buffer.from("nonzero-byte-offset-test"));
    const digest = new Uint8Array(createHash("sha256").update(message).digest());
    const compact = compactSignature(cryptoSign("sha256", message, kp.privateKey));

    const backing = new Uint8Array(128).fill(0xaa);
    backing.set(digest, 7);
    backing.set(compact, 45);
    const digestView = backing.subarray(7, 39);
    const sigView = backing.subarray(45, 109);

    const recovered = recoverP256PublicKeys(digestView, sigView);
    expect(recovered.map(toHex)).toContain(toHex(truePubKey));
  });

  it("handles the rare r < p - n branch when x = r is off-curve and x = r + n is on-curve (r = 3)", async () => {
    const message = new Uint8Array(Buffer.from("r-plus-n-only-branch"));
    const digest = new Uint8Array(createHash("sha256").update(message).digest());
    const sig = makeCompact(3n, 1n);

    const keys = recoverP256PublicKeys(digest, sig);
    expect(keys.length).toBe(2);
    for (const key of keys) {
      await expect(webCryptoVerify(key, sig, message)).resolves.toBe(true);
    }
  });

  it("recovers all 4 distinct keys when both x = r and x = r + n are on-curve (r = 6)", async () => {
    const message = new Uint8Array(Buffer.from("four-candidate-keys-branch"));
    const digest = new Uint8Array(createHash("sha256").update(message).digest());
    const sig = makeCompact(6n, 1n);

    const keys = recoverP256PublicKeys(digest, sig);
    expect(keys.length).toBe(4);
    expect(new Set(keys.map(toHex)).size).toBe(4);
    for (const key of keys) {
      await expect(webCryptoVerify(key, sig, message)).resolves.toBe(true);
    }
  });

  it("strictly excludes x = r + n at the boundary r = p - n (since r + n = p is out of field)", async () => {
    const message = new Uint8Array(Buffer.from("p-minus-n-boundary"));
    const digest = new Uint8Array(createHash("sha256").update(message).digest());
    const sig = makeCompact(P_MINUS_N, 1n);

    const keys = recoverP256PublicKeys(digest, sig);
    expect(keys.length).toBeLessThanOrEqual(2);
    for (const key of keys) {
      await expect(webCryptoVerify(key, sig, message)).resolves.toBe(true);
    }
  });

  it("handles point-at-infinity (A = -B), doubling (A = B), and zero digest (z = 0) cleanly", () => {
    const r = GX % N;

    const keysInf = recoverP256PublicKeys(bigIntTo32(1n), makeCompact(r, 1n));
    expect(keysInf.length).toBe(1);
    expect(keysInf[0]![0]).toBe(0x04);

    const keysDouble = recoverP256PublicKeys(
      bigIntTo32(N - 1n),
      makeCompact(r, 1n)
    );
    expect(keysDouble.length).toBe(1);
    expect(keysDouble[0]![0]).toBe(0x04);

    const keysZero = recoverP256PublicKeys(bigIntTo32(0n), makeCompact(r, 1n));
    expect(keysZero.length).toBe(2);
  });

  it("rejects out-of-range scalars and wrong byte lengths", () => {
    const z = new Uint8Array(32);
    const sig = makeCompact(1n, 1n);

    expect(() => recoverP256PublicKeys(new Uint8Array(31), sig)).toThrow(RangeError);
    expect(() => recoverP256PublicKeys(z, new Uint8Array(63))).toThrow(RangeError);
    expect(() => recoverP256PublicKeys(z, makeCompact(0n, 1n))).toThrow(RangeError);
    expect(() => recoverP256PublicKeys(z, makeCompact(N, 1n))).toThrow(RangeError);
    expect(() => recoverP256PublicKeys(z, makeCompact(1n, 0n))).toThrow(RangeError);
    expect(() => recoverP256PublicKeys(z, makeCompact(1n, N))).toThrow(RangeError);
  });
});
