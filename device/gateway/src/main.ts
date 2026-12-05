// Gateway daemon: `node src/main.ts [--dry-run]`. Configuration comes from the environment
// (systemd EnvironmentFile=/etc/stebritra/gateway.env); see README.md.
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { parseArgs } from "node:util";
import pino, { type Logger } from "pino";
import { Chain } from "./chain.ts";
import { loadConfig, rpcHeaders, type GatewayConfig } from "./config.ts";
import { FleetSource } from "./fleet.ts";
import { Gateway } from "./gateway.ts";
import { ServiceClient } from "./service.ts";
import { ChipSigner, SoftwareSigner, type Signer } from "./signer.ts";
import { TtnClient } from "./ttn.ts";

export function makeSigner(cfg: GatewayConfig): Signer {
  if (cfg.SIGNER === "software") {
    const signer = SoftwareSigner.fromFile(cfg.SOFTWARE_KEY_FILE!);
    if (signer.publicKey.toString("hex") !== cfg.DEVICE_PUBLIC_KEY) throw new Error("SOFTWARE_KEY_FILE does not match DEVICE_PUBLIC_KEY");
    return signer;
  }
  return new ChipSigner({ binary: cfg.HW_BIN, slot: cfg.HW_SLOT, timeoutMs: cfg.HW_TIMEOUT_MS, publicKeyHex: cfg.DEVICE_PUBLIC_KEY });
}

/**
 * Refuses to start unless (1) the chip reports DEVICE_PUBLIC_KEY, (2) the wallet's key() is that key,
 * and (3) the wallet rejects ATTACKER_ACCOUNT as a payee, so the type 2 demo can only fail.
 * A revoked key passes (2) and (3) with a warning, so the demo can show KEY REVOKED.
 * RPC errors are fatal too; systemd restarts the daemon.
 */
export async function startupChecks(o: { chain: Pick<Chain, "walletKey" | "preflight">; signer: Signer; devicePublicKey: string; attacker: string; wallet: string; log: Logger }): Promise<void> {
  if (o.signer instanceof ChipSigner) await o.signer.checkPublicKey();
  const key = await o.chain.walletKey();
  if (key !== null && key.toString("hex") !== o.devicePublicKey) throw new Error("wallet key() differs from DEVICE_PUBLIC_KEY");
  const pre = await o.chain.preflight(o.attacker, 1n);
  if (key === null || (!pre.ok && pre.reason === "KeyRevoked")) {
    o.log.warn({ wallet: o.wallet }, "wallet device key is revoked; payments will be rejected");
    return;
  }
  if (pre.ok || pre.reason !== "PayeeNotAllowed") {
    throw new Error(`ATTACKER_ACCOUNT must be rejected as a payee (preflight: ${pre.ok ? "ok" : pre.reason})`);
  }
}

async function main(): Promise<void> {
  process.umask(0o077);
  // Node gives each address 250 ms to connect (happy eyeballs), then fails with ETIMEDOUT. Slow
  // links (a home network to the RPC's CDN: 0.5–3 s) need longer; the request timeouts still apply.
  setDefaultAutoSelectFamilyAttemptTimeout(5_000);
  const { values } = parseArgs({ options: { "dry-run": { type: "boolean", default: false } } });
  const cfg = loadConfig(process.env, { dryRun: values["dry-run"] });
  const log = pino({ level: cfg.LOG_LEVEL, base: { svc: "stebritra-gateway" } });
  const signer = makeSigner(cfg);
  const chain = new Chain({
    rpcUrl: cfg.STELLAR_RPC_URL,
    networkPassphrase: cfg.NETWORK_PASSPHRASE,
    wallet: cfg.WALLET_ID,
    token: cfg.USDC_SAC,
    simSource: cfg.simSource,
    expirationLedgers: cfg.AUTH_EXPIRATION_LEDGERS,
    rpcTimeoutMs: cfg.RPC_TIMEOUT_MS,
    rpcHeaders: rpcHeaders(cfg),
  });

  await startupChecks({ chain, signer, devicePublicKey: cfg.DEVICE_PUBLIC_KEY, attacker: cfg.ATTACKER_ACCOUNT, wallet: cfg.WALLET_ID, log });

  const service = new ServiceClient({ baseUrl: cfg.SERVICE_URL, timeoutMs: cfg.SERVICE_TIMEOUT_MS, relayTimeoutMs: cfg.RELAY_TIMEOUT_MS });
  // Without the service no press can be paid anyway; a failure here is fatal (systemd restarts).
  const fleet = new FleetSource(await service.fleet(cfg.WALLET_ID), () => service.fleet(cfg.WALLET_ID), log);
  setInterval(() => void fleet.refresh(), cfg.FLEET_REFRESH_SEC * 1000).unref();
  const ttn = new TtnClient({ host: cfg.TTN_HOST, port: cfg.TTN_PORT, appId: cfg.ttnAppFull, deviceIds: cfg.ttnDeviceIds, apiKey: cfg.TTN_API_KEY }, log);
  const gateway = new Gateway({
    settings: {
      wallet: cfg.WALLET_ID,
      token: cfg.USDC_SAC,
      attacker: cfg.ATTACKER_ACCOUNT,
      expirationLedgers: cfg.AUTH_EXPIRATION_LEDGERS,
      maxQuoteAmount: BigInt(cfg.MAX_QUOTE_AMOUNT),
      dedupWindowMs: cfg.DEDUP_WINDOW_SEC * 1000,
      pressDeadlineMs: cfg.PRESS_DEADLINE_MS,
      acceptSimulated: cfg.ACCEPT_SIMULATED,
      dryRun: cfg.dryRun,
      fleet: (deviceId) => fleet.forDevice(deviceId),
    },
    chain,
    signer,
    service,
    publish: (payload, deviceId) => ttn.publishDownlink(deviceId, payload),
    log,
  });
  ttn.onUplink((up) => {
    gateway.handle(up).catch((err) => log.error({ err: err instanceof Error ? err.message : String(err) }, "uplink handling failed"));
  });
  log.info(
    { wallet: cfg.WALLET_ID, token: cfg.USDC_SAC, signer: signer.kind, devices: cfg.ttnDeviceIds, app: cfg.ttnAppFull, service: cfg.SERVICE_URL, dryRun: cfg.dryRun, fleet: fleet.view.self === null ? "off" : fleet.view },
    "gateway started",
  );

  const stop = async (signal: string) => {
    log.info({ signal }, "shutting down");
    await ttn.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("SIGINT", () => void stop("SIGINT"));
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(JSON.stringify({ level: "fatal", msg: "gateway failed to start", error: err instanceof Error ? err.message : String(err) }));
    process.exit(1);
  });
}
