// Polyfill global Buffer for optional @creit-tech/stellar-wallets-kit hardware/external
// wallet modules (Hot Wallet, Trezor, Ledger) that expect a global Buffer.
// smart-account-kit itself does not require a Buffer polyfill.
import { Buffer } from "buffer";

(globalThis as typeof globalThis & { Buffer: typeof Buffer }).Buffer = Buffer;
