import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { p256 } from "@noble/curves/nist.js";
import { z } from "zod";

/** Order of the P-256 group. */
export const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const HALF_N = P256_N >> 1n;

const toBig = (b: Uint8Array) => BigInt(`0x${Buffer.from(b).toString("hex") || "0"}`);
const to32 = (n: bigint) => Buffer.from(n.toString(16).padStart(64, "0"), "hex");

/** Raw r||s with s replaced by n − s when s > n/2 (Soroban's secp256r1_verify rejects high-S). */
export function normalizeLowS(sig: Uint8Array): Buffer {
  if (sig.length !== 64) throw new SignerError("bad_signature", "signature must be 64 bytes (r||s)");
  const r = toBig(sig.subarray(0, 32));
  const s = toBig(sig.subarray(32));
  if (r <= 0n || r >= P256_N || s <= 0n || s >= P256_N) throw new SignerError("bad_signature", "signature scalar out of range");
  return s > HALF_N ? Buffer.concat([Buffer.from(sig.subarray(0, 32)), to32(P256_N - s)]) : Buffer.from(sig);
}

export function isLowS(sig: Uint8Array): boolean {
  return sig.length === 64 && toBig(sig.subarray(32)) <= HALF_N;
}

/** Verifies a raw r||s signature over a 32-byte digest (no prehash). */
export function verifyDigest(publicKey: Uint8Array, digest: Uint8Array, sig: Uint8Array): boolean {
  try {
    return p256.verify(sig, digest, publicKey, { prehash: false, lowS: false });
  } catch {
    return false;
  }
}

export class SignerError extends Error {
  override name = "SignerError";
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface Signer {
  readonly kind: "chip" | "software";
  /** SEC1 uncompressed public key (65 bytes). */
  readonly publicKey: Buffer;
  /** Signs a 32-byte digest. Returns raw r||s, 64 bytes, low-S. */
  sign(digest: Uint8Array): Promise<Buffer>;
}

/** Runs one task at a time, in call order. */
export class SerialQueue {
  #tail: Promise<unknown> = Promise.resolve();
  run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(task);
    this.#tail = next.catch(() => undefined);
    return next;
  }
}

function checkDigest(digest: Uint8Array): string {
  if (digest.length !== 32) throw new SignerError("bad_digest", "digest must be 32 bytes");
  return Buffer.from(digest).toString("hex");
}

/** Software P-256 key for development and tests. The key file holds 64 hex chars. */
export class SoftwareSigner implements Signer {
  readonly kind = "software";
  readonly publicKey: Buffer;
  readonly #secret: Uint8Array;

  constructor(secret: Uint8Array) {
    if (secret.length !== 32) throw new SignerError("bad_key", "P-256 secret key must be 32 bytes");
    this.#secret = Uint8Array.from(secret);
    this.publicKey = Buffer.from(p256.getPublicKey(this.#secret, false));
  }

  static fromFile(path: string): SoftwareSigner {
    const hex = readFileSync(path, "utf8").replace(/\s+/g, "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hex)) throw new SignerError("bad_key", `${path}: expected 64 hex chars`);
    return new SoftwareSigner(Buffer.from(hex, "hex"));
  }

  async sign(digest: Uint8Array): Promise<Buffer> {
    checkDigest(digest);
    const sig = p256.sign(digest, this.#secret, { prehash: false, lowS: true });
    return normalizeLowS(sig);
  }
}

const SignOut = z.object({
  ok: z.literal(true),
  digest: z.string().regex(/^[0-9A-Fa-f]{64}$/),
  signature: z.string().regex(/^[0-9A-Fa-f]{128}$/),
  publicKey: z.string().regex(/^[0-9A-Fa-f]{130}$/),
  selfVerified: z.literal(true),
});

const PubkeyOut = z.object({ ok: z.literal(true), publicKey: z.string().regex(/^[0-9A-Fa-f]{130}$/) });

export interface ExecResult {
  code: number;
  stdout: string;
  timedOut: boolean;
}
export type ExecFn = (file: string, args: string[], timeoutMs: number) => Promise<ExecResult>;

/** execFile without a shell; never rejects. */
export const defaultExec: ExecFn = (file, args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(file, args, { shell: false, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 16 * 1024, windowsHide: true }, (err, stdout) => {
      const e = err as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
      const code = e ? (typeof e.code === "number" ? e.code : -1) : 0;
      resolve({ code, stdout: String(stdout ?? ""), timedOut: Boolean(e?.killed) });
    });
  });

export interface ChipSignerOptions {
  binary: string;
  /** Passed as `--slot N` when set; otherwise the CLI default slot. */
  slot?: number | undefined;
  timeoutMs: number;
  /** Expected SEC1 public key (hex); every signature must come from this key. */
  publicKeyHex: string;
  exec?: ExecFn;
  /** Pause before the single retry after a transient bus/device error (exit 3/4). */
  retryDelayMs?: number;
}

/**
 * ATECC608A signer through `stebritra-hw sign-digest`. The key never leaves the chip.
 * Calls are serialized: the I2C bus is shared with the PMIC. At most one retry, after a pause,
 * and only for transient device errors.
 */
export class ChipSigner implements Signer {
  readonly kind = "chip";
  readonly publicKey: Buffer;
  readonly #opts: ChipSignerOptions;
  readonly #exec: ExecFn;
  readonly #queue = new SerialQueue();

  constructor(opts: ChipSignerOptions) {
    const pub = opts.publicKeyHex.toLowerCase();
    if (!/^04[0-9a-f]{128}$/.test(pub)) throw new SignerError("bad_key", "configured public key must be SEC1 uncompressed hex");
    this.#opts = opts;
    this.#exec = opts.exec ?? defaultExec;
    this.publicKey = Buffer.from(pub, "hex");
  }

  sign(digest: Uint8Array): Promise<Buffer> {
    const hex = checkDigest(digest);
    return this.#queue.run(() => this.#signOnce(hex, digest));
  }

  /** Startup check: `stebritra-hw pubkey` must report the configured key. */
  checkPublicKey(): Promise<void> {
    return this.#queue.run(async () => {
      const args = ["pubkey", ...(this.#opts.slot === undefined ? [] : ["--slot", String(this.#opts.slot)])];
      const out = await this.#exec(this.#opts.binary, args, this.#opts.timeoutMs);
      if (out.timedOut) throw new SignerError("hw_timeout", `stebritra-hw pubkey timed out after ${this.#opts.timeoutMs} ms`);
      let data: unknown;
      try {
        data = JSON.parse(out.stdout.trim().split("\n").pop() ?? "");
      } catch {
        throw new SignerError("hw_bad_output", `stebritra-hw pubkey: unparseable output (exit ${out.code})`);
      }
      const p = PubkeyOut.safeParse(data);
      if (out.code !== 0 || !p.success) throw new SignerError("hw_failed", `stebritra-hw pubkey failed (exit ${out.code})`);
      if (p.data.publicKey.toLowerCase() !== this.publicKey.toString("hex")) throw new SignerError("hw_wrong_key", "chip key differs from DEVICE_PUBLIC_KEY");
    });
  }

  async #signOnce(hex: string, digest: Uint8Array): Promise<Buffer> {
    const args = ["sign-digest", ...(this.#opts.slot === undefined ? [] : ["--slot", String(this.#opts.slot)]), hex];
    let last: SignerError | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, this.#opts.retryDelayMs ?? 1000));
      const out = await this.#exec(this.#opts.binary, args, this.#opts.timeoutMs);
      try {
        return this.#check(out, hex, digest);
      } catch (err) {
        last = err instanceof SignerError ? err : new SignerError("hw_failed", String(err));
        // Retry only transient device errors (3 = init/lock, 4 = operation); never on timeout or bad output.
        if (out.timedOut || (out.code !== 3 && out.code !== 4)) break;
      }
    }
    throw last ?? new SignerError("hw_failed", "unreachable");
  }

  #check(out: ExecResult, hex: string, digest: Uint8Array): Buffer {
    if (out.timedOut) throw new SignerError("hw_timeout", `stebritra-hw timed out after ${this.#opts.timeoutMs} ms`);
    let data: unknown;
    try {
      data = JSON.parse(out.stdout.trim().split("\n").pop() ?? "");
    } catch {
      throw new SignerError("hw_bad_output", `stebritra-hw: unparseable output (exit ${out.code})`);
    }
    const parsed = SignOut.safeParse(data);
    if (out.code !== 0 || !parsed.success) {
      const e = (data ?? {}) as { error?: unknown };
      throw new SignerError("hw_failed", `stebritra-hw sign-digest failed (exit ${out.code}${typeof e.error === "string" ? `, ${e.error}` : ""})`);
    }
    const res = parsed.data;
    if (res.digest.toLowerCase() !== hex) throw new SignerError("hw_wrong_digest", "chip signed a different digest");
    if (res.publicKey.toLowerCase() !== this.publicKey.toString("hex")) throw new SignerError("hw_wrong_key", "chip key differs from DEVICE_PUBLIC_KEY");
    const sig = normalizeLowS(Buffer.from(res.signature, "hex"));
    // Independent check before the signature leaves this process.
    if (!verifyDigest(this.publicKey, digest, sig)) throw new SignerError("hw_bad_signature", "chip signature failed software verification");
    return sig;
  }
}
