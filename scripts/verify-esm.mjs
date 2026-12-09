#!/usr/bin/env node
/**
 * Node native-ESM import smoke test.
 *
 * Regression gate for a real 0.4.0 bug: `tsc` with `moduleResolution: "bundler"`
 * emitted extensionless relative imports (`from "./kit"`), which Node's native
 * ESM loader rejects (`ERR_UNSUPPORTED_DIR_IMPORT`). The published package then
 * imported fine under a bundler (Vite/webpack) but crashed for any plain Node
 * consumer — a gap the Vite-based demo e2e never exercised.
 *
 * This script imports the built package the way a Node consumer would (by name,
 * via self-reference through package `exports`) and asserts key exports resolve.
 * It runs as part of `pnpm build`, so a regression fails the build (and release).
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const failures = [];

async function check(specifier, expectedExports) {
  try {
    const mod = await import(specifier);
    for (const name of expectedExports) {
      if (!(name in mod)) {
        failures.push(`${specifier}: missing export "${name}"`);
      }
    }
    console.log(`  ok  ${specifier} (${expectedExports.join(", ")})`);
  } catch (err) {
    failures.push(`${specifier}: ${err.code ?? ""} ${String(err.message).split("\n")[0]}`);
    console.log(`  FAIL ${specifier}: ${err.code ?? ""} ${String(err.message).split("\n")[0]}`);
  }
}

console.log("Node ESM import smoke test:");
await check("smart-account-kit", ["SmartAccountKit", "RelayerClient", "Ed25519Signer"]);
await check("smart-account-kit/storage", ["MemoryStorage", "IndexedDBStorage"]);

// Browser-like smoke test: run in a fresh child process with globalThis.Buffer
// deleted BEFORE importing the built package so unguarded Buffer calls fail
// the build (regression gate for #43).
try {
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
        delete globalThis.Buffer;
        if (typeof globalThis.Buffer !== "undefined") {
          throw new Error("Failed to remove globalThis.Buffer");
        }
        const { Address, Keypair, Networks, xdr } = await import("@stellar/stellar-sdk");
        const {
          SmartAccountKit,
          Ed25519Signer,
          MemoryStorage,
          KNOWN_AUTH_DIGEST_SCHEMES,
          computeEntryAuthDigest,
          signAuthEntryWithSigners,
          createEd25519Signer,
          createCreateContractContext,
          generateChallenge,
        } = await import("smart-account-kit");
        await import("smart-account-kit/storage");

        const wasmHash = Object.keys(KNOWN_AUTH_DIGEST_SCHEMES)[0];
        const verifier = Address.contract(new Uint8Array(32).fill(1)).toString();
        const wallet = Address.contract(new Uint8Array(32).fill(2)).toString();
        const target = Address.contract(new Uint8Array(32).fill(3)).toString();

        const kit = new SmartAccountKit({
          rpcUrl: "https://soroban-testnet.stellar.org",
          networkPassphrase: Networks.TESTNET,
          accountWasmHash: wasmHash,
          webauthnVerifierAddress: verifier,
          storage: new MemoryStorage(),
        });
        if (kit.isConnected !== false) throw new Error("Unexpected initial connection state");

        if (generateChallenge().length < 20) throw new Error("Invalid challenge");
        const kp = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(5));
        createEd25519Signer(verifier, kp.rawPublicKey());
        createCreateContractContext(wasmHash);

        const entry = new xdr.SorobanAuthorizationEntry({
          credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
            new xdr.SorobanAddressCredentials({
              address: Address.fromString(wallet).toScAddress(),
              nonce: xdr.Int64.fromString("1"),
              signatureExpirationLedger: 1000,
              signature: xdr.ScVal.scvVoid(),
            })
          ),
          rootInvocation: new xdr.SorobanAuthorizedInvocation({
            function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
              new xdr.InvokeContractArgs({
                contractAddress: Address.fromString(target).toScAddress(),
                functionName: "ping",
                args: [],
              })
            ),
            subInvocations: [],
          }),
        });

        const signer = Ed25519Signer.fromSecret(kp.secret(), verifier);
        for (const scheme of ["legacy-concat", "preimage-v1"]) {
          const digest = computeEntryAuthDigest(Networks.TESTNET, entry, 1000, [0], scheme);
          if (digest.authDigest.length !== 32) throw new Error("Unexpected digest length");
          const signed = await signAuthEntryWithSigners(entry.toXdr("base64"), [signer], {
            networkPassphrase: Networks.TESTNET,
            authDigestScheme: scheme,
            contextRuleIds: [0],
            expiration: 1000,
          });
          if (typeof signed !== "string" || signed.length === 0) {
            throw new Error("Expected base64 signed auth entry");
          }
        }
        if (typeof globalThis.Buffer !== "undefined") {
          throw new Error("Import or execution unexpectedly mutated globalThis.Buffer");
        }
      `,
    ],
    { stdio: "pipe" }
  );
  console.log("  ok  smart-account-kit without globalThis.Buffer (construct + digest + sign)");
} catch (err) {
  const detail = err.stderr?.toString()?.trim() || String(err.message);
  failures.push(`Buffer-free smoke test: ${detail}`);
  console.log(`  FAIL Buffer-free smoke test:\n${detail}`);
}

// Static guard: ensure no compiled JS module under dist/ introduces an
// unguarded global Buffer reference outside the two explicitly guarded sites.
const distDir = fileURLToPath(new URL("../dist", import.meta.url));
const allowedBufferFiles = new Set(["bytes.js", "storage/memory.js"]);
function collectJsFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      results.push(...collectJsFiles(full));
    } else if (entry.endsWith(".js")) {
      results.push(full);
    }
  }
  return results;
}
for (const file of collectJsFiles(distDir)) {
  const rel = relative(distDir, file).replace(/\\/g, "/");
  if (allowedBufferFiles.has(rel)) continue;
  const content = readFileSync(file, "utf8");
  // Strip single-line and multi-line comments before scanning for `\bBuffer\b`.
  const codeOnly = content
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
  if (/\bBuffer\b/.test(codeOnly)) {
    failures.push(`dist/${rel}: unexpected Buffer reference in compiled JS`);
    console.log(`  FAIL dist/${rel}: unexpected Buffer reference in compiled JS`);
  }
}
if (!failures.some((f) => f.includes("unexpected Buffer reference"))) {
  console.log("  ok  dist/**/*.js static Buffer scan (0 unguarded references)");
}

if (failures.length) {
  console.error("\nESM import smoke test FAILED:");
  for (const f of failures) console.error("  - " + f);
  console.error(
    "\nThe built package failed ESM or Buffer-free browser-compatibility verification."
  );
  process.exit(1);
}
console.log("\nESM import smoke test passed.");
