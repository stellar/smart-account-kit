/**
 * Runtime-neutral byte encoding and manipulation helpers.
 *
 * All SDK internals operate on `Uint8Array` and standard Web APIs so the
 * package runs in browsers, Cloudflare Workers, and Node without requiring a
 * global `Buffer` polyfill. Public APIs that still declare `Buffer` in 0.11.x
 * wrap their returned bytes through {@link toCompatBuffer}.
 *
 * @internal
 */

const textEncoder = new TextEncoder();
const textDecoderStrict = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

const HEX_TABLE: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, "0")
);

const BASE64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const BASE64_DECODE_TABLE = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < 26; i += 1) {
    table[65 + i] = i; // A-Z
    table[97 + i] = i + 26; // a-z
  }
  for (let i = 0; i < 10; i += 1) {
    table[48 + i] = i + 52; // 0-9
  }
  table[43] = 62; // +
  table[45] = 62; // -
  table[47] = 63; // /
  table[95] = 63; // _
  return table;
})();

/**
 * Wrap bytes in a Node/polyfilled `Buffer` when `globalThis.Buffer` exists, or
 * return a fresh `Uint8Array` copy when running without a global `Buffer`.
 *
 * Keeps 0.11.x public return and callback contracts intact on Node and
 * polyfilled browsers while avoiding `ReferenceError: Buffer is not defined` in
 * unpolyfilled browser environments.
 */
export function toCompatBuffer(bytes: Uint8Array): Buffer {
  if (typeof globalThis.Buffer === "function") {
    return globalThis.Buffer.from(bytes);
  }
  return new Uint8Array(bytes) as unknown as Buffer;
}

/** Return a fresh `Uint8Array` view/copy from any `Uint8Array` (including `Buffer`). */
export function toUint8Array(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Copy bytes into a fresh standalone `Uint8Array`. */
export function copyBytes(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(bytes);
}

/** Encode a UTF-8 string into bytes. */
export function utf8ToBytes(value: string): Uint8Array {
  return textEncoder.encode(value);
}

/** Count UTF-8 bytes of a string without relying on `Buffer.byteLength`. */
export function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

/**
 * Decode UTF-8 bytes strictly without stripping a leading BOM.
 *
 * Rejects malformed UTF-8 sequences and preserves a leading U+FEFF so JSON
 * parsing matches Node's `Buffer#toString("utf8")` rejection of BOM-prefixed
 * `clientDataJSON`.
 */
export function bytesToUtf8Strict(bytes: Uint8Array): string {
  return textDecoderStrict.decode(bytes);
}

/** Encode bytes as lowercase hex. */
export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += HEX_TABLE[bytes[i]!]!;
  }
  return out;
}

/**
 * Decode a hex string into bytes.
 *
 * Strict: requires an even number of `[0-9a-fA-F]` characters.
 */
export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new Error("Invalid hex string");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** Concatenate byte slices into a fresh `Uint8Array`. */
export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) {
    total += part.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Byte-for-byte equality between two `Uint8Array` values. */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Unsigned lexicographic comparison of two byte sequences (shorter prefix sorts
 * first), matching `Buffer.compare` and Rust slice `Ord`.
 */
export function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const diff = a[i]! - b[i]!;
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  if (a.length === b.length) return 0;
  return a.length < b.length ? -1 : 1;
}

/**
 * Encode bytes or a UTF-8 string to unpadded RFC 4648 base64url.
 */
export function base64UrlEncode(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? utf8ToBytes(input) : input;
  const len = bytes.length;
  if (len === 0) return "";

  const chunks: string[] = [];
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const triple = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    chunks.push(
      BASE64URL_ALPHABET[(triple >>> 18) & 0x3f]! +
        BASE64URL_ALPHABET[(triple >>> 12) & 0x3f]! +
        BASE64URL_ALPHABET[(triple >>> 6) & 0x3f]! +
        BASE64URL_ALPHABET[triple & 0x3f]!
    );
  }

  const remaining = len - i;
  if (remaining === 1) {
    const b0 = bytes[i]!;
    chunks.push(
      BASE64URL_ALPHABET[(b0 >>> 2) & 0x3f]! +
        BASE64URL_ALPHABET[(b0 << 4) & 0x3f]!
    );
  } else if (remaining === 2) {
    const b0 = bytes[i]!;
    const b1 = bytes[i + 1]!;
    chunks.push(
      BASE64URL_ALPHABET[(b0 >>> 2) & 0x3f]! +
        BASE64URL_ALPHABET[((b0 << 4) | (b1 >>> 4)) & 0x3f]! +
        BASE64URL_ALPHABET[(b1 << 2) & 0x3f]!
    );
  }

  return chunks.join("");
}

/**
 * Decode unpadded base64url, padded base64url, or standard base64 into bytes.
 *
 * Matches the byte output of Node's `Buffer.from(..., "base64")` /
 * `base64url.toBuffer(...)` (accepting `-`/`_` and `+`/`/`, stopping at `=`,
 * ignoring non-base64 characters, and ignoring a lone trailing sextet) so
 * derived contract addresses and credential IDs stay byte-for-byte identical
 * to 0.11.0 without requiring a global `Buffer`.
 */
export function base64UrlDecode(input: string): Uint8Array {
  if (input.length === 0) return new Uint8Array(0);

  // Collect valid 6-bit sextets up to the first '=' padding character.
  const sextets = new Uint8Array(input.length);
  let count = 0;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code === 61 /* '=' */) {
      break;
    }
    if (code < 128) {
      const val = BASE64_DECODE_TABLE[code]!;
      if (val !== -1) {
        sextets[count++] = val;
      }
    }
  }

  const fullGroups = Math.floor(count / 4);
  const remainder = count % 4;
  const outLength = fullGroups * 3 + (remainder === 2 ? 1 : remainder === 3 ? 2 : 0);
  const out = new Uint8Array(outLength);

  let outIdx = 0;
  let inIdx = 0;
  for (let g = 0; g < fullGroups; g += 1) {
    const c0 = sextets[inIdx++]!;
    const c1 = sextets[inIdx++]!;
    const c2 = sextets[inIdx++]!;
    const c3 = sextets[inIdx++]!;
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    out[outIdx++] = (triple >>> 16) & 0xff;
    out[outIdx++] = (triple >>> 8) & 0xff;
    out[outIdx++] = triple & 0xff;
  }

  if (remainder === 2) {
    const c0 = sextets[inIdx++]!;
    const c1 = sextets[inIdx++]!;
    out[outIdx++] = ((c0 << 2) | (c1 >>> 4)) & 0xff;
  } else if (remainder === 3) {
    const c0 = sextets[inIdx++]!;
    const c1 = sextets[inIdx++]!;
    const c2 = sextets[inIdx++]!;
    out[outIdx++] = ((c0 << 2) | (c1 >>> 4)) & 0xff;
    out[outIdx++] = ((c1 << 4) | (c2 >>> 2)) & 0xff;
  }

  return out;
}

/**
 * Decode standard or URL-safe base64 into bytes, matching Node's
 * `Buffer.from(str, "base64")`.
 */
export function base64Decode(input: string): Uint8Array {
  return base64UrlDecode(input);
}
