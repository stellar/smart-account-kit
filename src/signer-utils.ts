import { base64UrlEncode, bytesEqual, bytesToHex } from "./bytes.js";
import type { Signer } from "smart-account-kit-bindings";
import { SECP256R1_PUBLIC_KEY_SIZE } from "./constants.js";

export function getCredentialIdFromSigner(signer: Signer): string | null {
  if (signer.tag !== "External") {
    return null;
  }

  const keyData = signer.values[1];
  if (keyData.length <= SECP256R1_PUBLIC_KEY_SIZE) {
    return null;
  }

  const credentialId = keyData.subarray(SECP256R1_PUBLIC_KEY_SIZE);
  return base64UrlEncode(credentialId);
}

export function signersEqual(a: Signer, b: Signer): boolean {
  if (a.tag !== b.tag) return false;

  if (a.tag === "Delegated" && b.tag === "Delegated") {
    return a.values[0] === b.values[0];
  }

  if (a.tag === "External" && b.tag === "External") {
    const aVerifier = a.values[0] as string;
    const bVerifier = b.values[0] as string;
    return aVerifier === bVerifier && bytesEqual(a.values[1], b.values[1]);
  }

  return false;
}

export function getSignerKey(signer: Signer): string {
  if (signer.tag === "Delegated") {
    return `delegated:${signer.values[0]}`;
  }

  return `external:${signer.values[0]}:${bytesToHex(signer.values[1])}`;
}

export function collectUniqueSigners(signers: Signer[]): Signer[] {
  const signerMap = new Map<string, Signer>();

  for (const signer of signers) {
    const key = getSignerKey(signer);
    if (!signerMap.has(key)) {
      signerMap.set(key, signer);
    }
  }

  return Array.from(signerMap.values());
}
