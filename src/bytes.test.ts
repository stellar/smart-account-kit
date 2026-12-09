import { describe, expect, it } from "vitest";
import {
  base64Decode,
  base64UrlDecode,
  base64UrlDecodeStrict,
  base64UrlEncode,
  bytesEqual,
  bytesToHex,
  bytesToUtf8Strict,
  compareBytes,
  concatBytes,
  hexToBytes,
  utf8ByteLength,
  utf8ToBytes,
} from "./bytes.js";
import { decodeCanonicalBase64Url } from "./utils.js";

describe("bytes helpers", () => {

  describe("base64url / base64", () => {
    it("encodes bytes and UTF-8 strings identically to Node Buffer base64url", () => {
      const inputs: Uint8Array[] = [
        new Uint8Array([]),
        new Uint8Array([0]),
        new Uint8Array([0, 1]),
        new Uint8Array([0, 1, 2]),
        new Uint8Array([0xfb, 0xff, 0xfe, 0x3f, 0x80, 0x01]),
        Uint8Array.from({ length: 256 }, (_, i) => i),
      ];
      for (const input of inputs) {
        expect(base64UrlEncode(input)).toBe(Buffer.from(input).toString("base64url"));
        expect(base64UrlDecode(base64UrlEncode(input))).toEqual(input);
      }

      const str = "user:🚀:passkey-123";
      expect(base64UrlEncode(str)).toBe(Buffer.from(str, "utf8").toString("base64url"));
      expect(base64UrlDecode(base64UrlEncode(str))).toEqual(
        new Uint8Array(Buffer.from(str, "utf8"))
      );
    });

    it("decodes padded base64url, standard base64, and legacy strings like Buffer.from(..., 'base64')", () => {
      const bytes = new Uint8Array([0xfb, 0xef, 0xbe, 0xff, 0x01]);
      const unpadded = Buffer.from(bytes).toString("base64url");
      const standard = Buffer.from(bytes).toString("base64");
      const paddedUrl = standard.replace(/\+/g, "-").replace(/\//g, "_");

      expect(base64UrlDecode(unpadded)).toEqual(bytes);
      expect(base64UrlDecode(standard)).toEqual(bytes);
      expect(base64UrlDecode(paddedUrl)).toEqual(bytes);
      expect(base64Decode(`  ${standard}\n`)).toEqual(bytes);

      // Legacy synthetic strings (including len % 4 === 1) stay byte-for-byte
      // identical to Node's Buffer.from(..., "base64") / base64url.toBuffer().
      for (const sample of ["credential-failed", "abcde", "a", ""]) {
        const expected = new Uint8Array(
          Buffer.from(sample.replace(/-/g, "+").replace(/_/g, "/"), "base64")
        );
        expect(base64UrlDecode(sample)).toEqual(expected);
      }
    });

    it("strictly validates canonical unpadded base64url inputs", () => {
      // Valid round-trips across mod-3 lengths return owned plain Uint8Array
      for (const len of [0, 1, 2, 3, 16, 191, 192]) {
        const bytes = Uint8Array.from({ length: len }, (_, i) => (i * 37) & 0xff);
        const encoded = base64UrlEncode(bytes);
        const decoded = base64UrlDecodeStrict(encoded);
        expect(decoded).toBeInstanceOf(Uint8Array);
        expect(Buffer.isBuffer(decoded)).toBe(false);
        expect(decoded).toEqual(bytes);
      }

      // Rejects non-canonical or invalid inputs
      const invalidCases = [
        "AA=", // padding
        "AA==", // double padding
        "ab+c", // standard base64 '+'
        "ab/c", // standard base64 '/'
        " ab", // leading whitespace
        "ab ", // trailing whitespace
        "a\nb", // embedded newline
        "a", // len % 4 === 1
        "abcde", // len % 4 === 1
        "AB", // non-zero trailing 4 bits (canonical for [0x00] is "AA")
        "AAB", // non-zero trailing 2 bits (canonical for [0x00, 0x00] is "AAA")
      ];
      for (const bad of invalidCases) {
        expect(base64UrlDecodeStrict(bad), `expected undefined for ${JSON.stringify(bad)}`).toBeUndefined();
      }

      // Enforces 1..191 byte boundary in decodeCanonicalBase64Url
      const bytes191 = new Uint8Array(191).fill(0x5a);
      const bytes192 = new Uint8Array(192).fill(0x5a);
      expect(
        decodeCanonicalBase64Url(base64UrlEncode(bytes191), { minBytes: 1, maxBytes: 191 })
      ).toEqual(bytes191);
      expect(
        decodeCanonicalBase64Url(base64UrlEncode(bytes192), { minBytes: 1, maxBytes: 191 })
      ).toBeUndefined();
      expect(
        decodeCanonicalBase64Url("", { minBytes: 1, maxBytes: 191 })
      ).toBeUndefined();
    });
  });

  describe("hex", () => {
    it("round-trips lowercase and uppercase hex", () => {
      const bytes = new Uint8Array([0x00, 0x0a, 0xab, 0xcd, 0xef, 0xff]);
      expect(bytesToHex(bytes)).toBe("000aabcdefff");
      expect(hexToBytes("000aabcdefff")).toEqual(bytes);
      expect(hexToBytes("000AABCDEFFF")).toEqual(bytes);
      expect(hexToBytes("")).toEqual(new Uint8Array(0));
    });

    it("rejects odd-length and non-hex strings", () => {
      expect(() => hexToBytes("abc")).toThrow(/Invalid hex/i);
      expect(() => hexToBytes("zzzz")).toThrow(/Invalid hex/i);
      expect(() => hexToBytes("0xabcd")).toThrow(/Invalid hex/i);
    });
  });

  describe("compareBytes / bytesEqual / concatBytes", () => {
    it("matches Buffer.compare unsigned lexicographic and prefix-first ordering", () => {
      const cases: [Uint8Array, Uint8Array][] = [
        [new Uint8Array([]), new Uint8Array([])],
        [new Uint8Array([1, 2]), new Uint8Array([1, 2, 0])],
        [new Uint8Array([0x7f]), new Uint8Array([0x80])],
        [new Uint8Array([0xff]), new Uint8Array([0x00])],
        [new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4])],
      ];
      for (const [a, b] of cases) {
        expect(compareBytes(a, b)).toBe(Buffer.compare(Buffer.from(a), Buffer.from(b)));
        expect(compareBytes(b, a)).toBe(Buffer.compare(Buffer.from(b), Buffer.from(a)));
      }
    });

    it("checks equality and concatenates cleanly", () => {
      const a = new Uint8Array([1, 2]);
      const b = new Uint8Array([3, 4, 5]);
      expect(bytesEqual(a, new Uint8Array([1, 2]))).toBe(true);
      expect(bytesEqual(a, b)).toBe(false);
      expect(concatBytes(a, new Uint8Array(0), b)).toEqual(new Uint8Array([1, 2, 3, 4, 5]));
    });
  });

  describe("UTF-8 helpers", () => {
    it("counts UTF-8 bytes and rejects BOM-prefixed JSON and invalid UTF-8", () => {
      expect(utf8ByteLength("hello")).toBe(5);
      expect(utf8ByteLength("é")).toBe(2);
      expect(utf8ByteLength("🚀")).toBe(4);
      expect(utf8ToBytes("abc")).toEqual(new Uint8Array([97, 98, 99]));

      // Preserves leading UTF-8 BOM (EF BB BF) so JSON.parse rejects it.
      const bomJson = concatBytes(
        new Uint8Array([0xef, 0xbb, 0xbf]),
        utf8ToBytes('{"type":"webauthn.get"}')
      );
      const decoded = bytesToUtf8Strict(bomJson);
      expect(decoded.charCodeAt(0)).toBe(0xfeff);
      expect(() => JSON.parse(decoded)).toThrow();

      // Rejects invalid UTF-8 sequences.
      expect(() => bytesToUtf8Strict(new Uint8Array([0xff, 0xfe]))).toThrow();
    });
  });

  describe("views and large inputs", () => {
    it("handles non-zero byteOffset views and large inputs cleanly", () => {
      const backing = new Uint8Array(12);
      for (let i = 0; i < backing.length; i += 1) backing[i] = i + 1;
      const slice = backing.subarray(3, 8); // [4, 5, 6, 7, 8]

      expect(bytesToHex(slice)).toBe("0405060708");
      expect(base64UrlEncode(slice)).toBe(Buffer.from(slice).toString("base64url"));
      expect(bytesEqual(slice, new Uint8Array([4, 5, 6, 7, 8]))).toBe(true);
      expect(compareBytes(slice, new Uint8Array([4, 5, 6, 7, 9]))).toBe(-1);

      const large = new Uint8Array(65_536);
      for (let i = 0; i < large.length; i += 1) large[i] = i & 0xff;
      const encoded = base64UrlEncode(large);
      expect(base64UrlDecode(encoded)).toEqual(large);
    });
  });
});
