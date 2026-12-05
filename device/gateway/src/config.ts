import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";

export const SEC1_HEX = /^04[0-9a-f]{128}$/;

const contractId = z.string().refine((s) => StrKey.isValidContract(s), "must be a C… contract address");
const accountId = z.string().refine((s) => StrKey.isValidEd25519PublicKey(s), "must be a G… account address");
/** TTN gateway and end device id syntax: lowercase letters, digits and single inner dashes, 3–36 characters. */
export const TTN_GATEWAY_ID_RE = /^(?=.{3,36}$)[a-z0-9](?:-?[a-z0-9])+$/;
const int = (min: number, max: number, def: number) => z.coerce.number().int().min(min).max(max).default(def);

const EnvSchema = z.object({
  // The Things Network (MQTT). TTN_REGION_HOST is accepted as an alias (name used in ttn.env).
  TTN_HOST: z.string().min(1).default("eu1.cloud.thethings.network"),
  TTN_PORT: int(1, 65535, 8883),
  /** Application ID, with or without the `@ttn` tenant suffix. */
  TTN_APP_ID: z.string().min(1).default("wl55-buton"),
  /**
   * TTN end devices (sensors) this gateway serves, comma-separated. Every one of them must be on
   * the wallet's sensor list in the service (`device:register --ttn`).
   */
  TTN_DEVICE_IDS: z.string().trim().default("heltec-ab02s"),
  TTN_API_KEY: z.string().min(1),
  /**
   * Fleet mode (several SteBriTra gateways receive the same sensor; the one with the strongest
   * reception pays): this board's TTN gateway id, and the ids of all fleet gateways (comma-separated,
   * this one included). Both unset (or empty): every press is handled. Checked in fleetConfig().
   */
  TTN_GATEWAY_ID: z.string().trim().optional(),
  FLEET_GATEWAY_IDS: z.string().trim().optional(),

  // SteBriTra data service (gateway-api.md).
  SERVICE_URL: z.url().default("https://app.stebritra.com/api"),
  SERVICE_TIMEOUT_MS: int(1000, 120_000, 10_000),
  /** The relay waits for the transaction (≤ 30 s), so its timeout is longer. */
  RELAY_TIMEOUT_MS: int(1000, 120_000, 45_000),

  // Stellar (testnet only).
  STELLAR_RPC_URL: z.url().default("https://soroban-testnet.stellar.org"),
  NETWORK_PASSPHRASE: z.string().default("Test SDF Network ; September 2015"),
  WALLET_ID: contractId,
  USDC_SAC: contractId,
  /** "Attacker" payee for the type 2 (hacked firmware) demo. Must not be on the wallet's payee list. */
  ATTACKER_ACCOUNT: accountId,
  /**
   * Source account for simulations only (public key; never signs, never pays). Any funded account
   * works; the gateway holds no XLM. Defaults to the SteBriTra relayer account.
   */
  SIM_SOURCE_ACCOUNT: accountId.default("GAEPX4JTCCF4HNBWWTMCE57NE5YLKRKFW5OMBZ3QGKX7BREMWV6RHTWB"),
  RPC_TIMEOUT_MS: int(1000, 60_000, 15_000),
  /** Signature expiration = latest ledger + this. The relay accepts at most +120. */
  AUTH_EXPIRATION_LEDGERS: int(10, 120, 60),
  /** Largest quote the gateway accepts without operator action, USDC base units (default 1 USDC). */
  MAX_QUOTE_AMOUNT: z.string().regex(/^[0-9]{1,20}$/).default("10000000"),

  // Signer.
  SIGNER: z.enum(["chip", "software"]).default("chip"),
  /** SEC1 uncompressed P-256 public key (hex) of the wallet's device key. */
  DEVICE_PUBLIC_KEY: z
    .string()
    .transform((s) => s.replace(/\s+/g, "").toLowerCase())
    .pipe(z.string().regex(SEC1_HEX, "must be 65-byte uncompressed SEC1 hex")),
  HW_BIN: z.string().default("/opt/stebritra/bin/stebritra-hw"),
  /** Key slot passed as `--slot`; omitted = the CLI default. */
  HW_SLOT: z.coerce.number().int().min(0).max(15).optional(),
  HW_TIMEOUT_MS: int(500, 30_000, 10_000),
  /** SoftwareSigner only: file with the P-256 secret key as 64 hex chars (dev/tests). */
  SOFTWARE_KEY_FILE: z.string().optional(),

  // De-duplication.
  /**
   * A press with the same (type, counter) within this window is a duplicate and is never paid
   * again (seconds, default 10 min). The firmware counter restarts at 1 after a reboot.
   */
  DEDUP_WINDOW_SEC: int(60, 86400, 600),
  /** A press not finished by then is answered with ERROR (never signs or relays after it). */
  PRESS_DEADLINE_MS: int(10_000, 300_000, 60_000),
  /** "1": handle uplinks injected with TTN's simulate API (end-to-end tests). */
  ACCEPT_SIMULATED: z.enum(["0", "1"]).default("0").transform((v) => v === "1"),

  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal", "silent"]).default("info"),
});

/** Fleet mode settings: `self` is one of `members`. */
export interface FleetConfig {
  self: string;
  members: string[];
}

export type GatewayConfig = z.infer<typeof EnvSchema> & {
  /** `<app>@<tenant>`: MQTT username and topic prefix. */
  ttnAppFull: string;
  /** TTN_DEVICE_IDS, parsed. */
  ttnDeviceIds: string[];
  /** Undefined when fleet mode is off. */
  fleet: FleetConfig | undefined;
  simSource: string;
  dryRun: boolean;
};

/** Validates the environment. Secrets are never echoed in errors. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, opts: { dryRun?: boolean } = {}): GatewayConfig {
  // Renamed: an old single-device setting must not be ignored silently.
  if (env.TTN_DEVICE_ID !== undefined) throw new Error("invalid configuration: TTN_DEVICE_ID was renamed to TTN_DEVICE_IDS (comma-separated)");
  const input = { ...env, TTN_HOST: env.TTN_HOST ?? env.TTN_REGION_HOST };
  const parsed = EnvSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`invalid configuration: ${issues}`);
  }
  const cfg = parsed.data;
  if (cfg.SIGNER === "software" && !cfg.SOFTWARE_KEY_FILE) throw new Error("invalid configuration: SIGNER=software needs SOFTWARE_KEY_FILE");
  if (cfg.WALLET_ID === cfg.USDC_SAC) throw new Error("invalid configuration: WALLET_ID equals USDC_SAC");
  const ttnAppFull = cfg.TTN_APP_ID.includes("@") ? cfg.TTN_APP_ID : `${cfg.TTN_APP_ID}@ttn`;
  const ttnDeviceIds = idList("TTN_DEVICE_IDS", cfg.TTN_DEVICE_IDS);
  if (ttnDeviceIds.length === 0) throw new Error("invalid configuration: TTN_DEVICE_IDS is empty");
  const fleet = fleetConfig(cfg.TTN_GATEWAY_ID || undefined, cfg.FLEET_GATEWAY_IDS || undefined);
  return { ...cfg, ttnAppFull, ttnDeviceIds, fleet, simSource: cfg.SIM_SOURCE_ACCOUNT, dryRun: opts.dryRun ?? false };
}

/** A comma-separated list of TTN ids: syntax checked, no empty or duplicate entries. */
function idList(name: string, list: string): string[] {
  if (list === "") return [];
  const ids = list.split(",").map((id) => id.trim());
  for (const id of ids) {
    if (id === "") throw new Error(`invalid configuration: ${name} has an empty entry`);
    if (!TTN_GATEWAY_ID_RE.test(id)) throw new Error(`invalid configuration: ${name}: ${JSON.stringify(id)} is not a TTN id (lowercase letters, digits and dashes, 3-36 characters)`);
  }
  if (new Set(ids).size !== ids.length) throw new Error(`invalid configuration: ${name} has a duplicate entry`);
  return ids;
}

/** TTN_GATEWAY_ID / FLEET_GATEWAY_IDS: both unset, or both set with this gateway in the list. */
function fleetConfig(self: string | undefined, list: string | undefined): FleetConfig | undefined {
  if (self === undefined && list === undefined) return undefined;
  const fail = (msg: string): never => {
    throw new Error(`invalid configuration: ${msg}`);
  };
  const syntax = "lowercase letters, digits and dashes, 3-36 characters";
  if (self === undefined || list === undefined) return fail("TTN_GATEWAY_ID and FLEET_GATEWAY_IDS must be set together");
  if (!TTN_GATEWAY_ID_RE.test(self)) fail(`TTN_GATEWAY_ID is not a TTN gateway id (${syntax})`);
  const members = list.split(",").map((id) => id.trim());
  for (const id of members) {
    if (id === "") fail("FLEET_GATEWAY_IDS has an empty entry");
    if (!TTN_GATEWAY_ID_RE.test(id)) fail(`FLEET_GATEWAY_IDS: ${JSON.stringify(id)} is not a TTN gateway id (${syntax})`);
  }
  // TTS names every Packet Broker reception "packetbroker": it never stands for a fleet gateway.
  if (members.includes("packetbroker")) fail("FLEET_GATEWAY_IDS must not contain packetbroker");
  if (new Set(members).size !== members.length) fail("FLEET_GATEWAY_IDS has a duplicate entry");
  if (!members.includes(self)) fail("FLEET_GATEWAY_IDS must include TTN_GATEWAY_ID");
  return { self, members };
}
