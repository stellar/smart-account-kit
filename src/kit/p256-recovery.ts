/**
 * Audited secp256r1 (NIST P-256) public key recovery from an ECDSA signature
 * `(r, s)` and 32-byte digest `z`, backed by `@noble/curves/nist.js`.
 *
 * SECURITY:
 * - Operates exclusively on public inputs `(digest, r, s)` — no secrets are
 *   handled here.
 * - A recovered public key verifies its own signature by construction. Callers
 *   MUST NOT treat signature verification under a recovered key as standalone
 *   authentication, and MUST NOT use recovery alone on a remote server against
 *   an untrusted prover who can choose `(r, s)` and register the recovered key
 *   after receiving a challenge.
 * - Always re-verify every recovered point through WebCrypto (`subtle.importKey`
 *   + `subtle.verify`) and bind it to an independently committed on-chain
 *   contract address.
 */

import { p256 } from "@noble/curves/nist.js";
import { bytesToHex } from "../bytes.js";

const P =
  0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const N =
  0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const P_MINUS_N = P - N;

/**
 * Recover every valid uncompressed 65-byte SEC1 secp256r1 public key under
 * which `compactSignature` (`r || s`, 64 bytes) verifies for `digest` (32 bytes).
 *
 * Typically returns 2 keys; can return up to 4 when `r < p - n`, or fewer if a
 * candidate point is off-curve or at infinity.
 *
 * Accepts both low-S and high-S compact signatures — `(r, s)` and `(r, n - s)`
 * recover the exact same candidate key set.
 */
export function recoverP256PublicKeys(
  digest: Uint8Array,
  compactSignature: Uint8Array
): Uint8Array[] {
  if (digest.length !== 32) {
    throw new RangeError(`digest must be 32 bytes (got ${digest.length})`);
  }
  if (compactSignature.length !== 64) {
    throw new RangeError(
      `compactSignature must be 64 bytes (got ${compactSignature.length})`
    );
  }

  let sig: ReturnType<typeof p256.Signature.fromBytes>;
  try {
    sig = p256.Signature.fromBytes(compactSignature, "compact");
  } catch (err) {
    throw new RangeError(
      err instanceof Error
        ? err.message
        : "ECDSA signature scalars r and s must be in [1, n - 1]"
    );
  }

  const recoveryBits = sig.r < P_MINUS_N ? [0, 1, 2, 3] : [0, 1];
  const results: Uint8Array[] = [];
  const seen = new Set<string>();

  for (const bit of recoveryBits) {
    try {
      // Instance method `recoverPublicKey(digest)` accepts the already-hashed
      // 32-byte digest directly (no double-hashing) and accepts both low-S and
      // high-S scalars.
      const point = sig.addRecoveryBit(bit).recoverPublicKey(digest);
      const uncompressed = point.toBytes(false);
      const key = bytesToHex(uncompressed);
      if (!seen.has(key)) {
        seen.add(key);
        results.push(uncompressed);
      }
    } catch {
      // Candidate x = r (or r + n) is off-curve or yields point at infinity.
    }
  }

  return results;
}
