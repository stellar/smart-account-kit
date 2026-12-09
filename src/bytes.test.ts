import { describe, expect, it, vi, afterEach } from "vitest";
import {
  base64Decode,
  base64UrlDecode,
  base64UrlEncode,
  bytesEqual,
  bytesToHex,
  bytesToUtf8Strict,
  compareBytes,
  concatBytes,
  hexToBytes,
  toCompatBuffer,
  utf8ByteLength,
  utf8ToBytes,
} from "./bytes.js";

describe("bytes helpers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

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

  describe("toCompatBuffer", () => {
    it("returns a fresh Buffer when globalThis.Buffer exists", () => {
      const src = new Uint8Array([1, 2, 3]);
      const result = toCompatBuffer(src);
      expect(Buffer.isBuffer(result)).toBe(true);
      expect(result.toString("hex")).toBe("010203");
      src[0] = 99;
      expect(result[0]).toBe(1);
    });

    it("returns a fresh Uint8Array copy when globalThis.Buffer is undefined", () => {
      vi.stubGlobal("Buffer", undefined);
      const src = new Uint8Array([1, 2, 3]);
      const result = toCompatBuffer(src);
      expect(result).toBeInstanceOf(Uint8Array);
      expect(Array.from(result)).toEqual([1, 2, 3]);
      src[0] = 99;
      expect(result[0]).toBe(1);
    });

    it("handles non-zero byteOffset views and large inputs cleanly", () => {
      const backing = new Uint8Array(12);
      for (let i = 0; i < backing.length; i += 1) backing[i] = i + 1;
      const slice = backing.subarray(3, 8); // [4, 5, 6, 7, 8]

      expect(bytesToHex(slice)).toBe("0405060708");
      expect(base64UrlEncode(slice)).toBe(Buffer.from(slice).toString("base64url"));
      expect(toCompatBuffer(slice)).toEqual(Buffer.from([4, 5, 6, 7, 8]));
      expect(bytesEqual(slice, new Uint8Array([4, 5, 6, 7, 8]))).toBe(true);
      expect(compareBytes(slice, new Uint8Array([4, 5, 6, 7, 9]))).toBe(-1);

      vi.stubGlobal("Buffer", undefined);
      const copied = toCompatBuffer(slice);
      expect(Array.from(copied)).toEqual([4, 5, 6, 7, 8]);
      backing[3] = 0xff;
      expect(copied[0]).toBe(4);

      const large = new Uint8Array(65_536);
      for (let i = 0; i < large.length; i += 1) large[i] = i & 0xff;
      const encoded = base64UrlEncode(large);
      expect(base64UrlDecode(encoded)).toEqual(large);
    });
  });
});
