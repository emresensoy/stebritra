"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { CashoutCard } from "@/components/panel/cashout-card";
import { WalletCard } from "@/components/panel/wallet-card";
import { primaryButton, smallButton, textInput, textLink } from "@/components/ui";
import { connectFreighter } from "@/lib/freighter";
import { getFx, getOwnedWallets, getWallet, type WalletView } from "@/lib/owner-api";
import { DISPLAY_CURRENCIES, isContractId, ownerErrorMessage, shortAddress, type DisplayCurrency, type FxRate } from "@/lib/panel";

type Rates = Partial<Record<"TRY" | "CLP", FxRate | null>>;
type Connection = { kind: "idle" } | { kind: "connecting" } | { kind: "connected"; address: string };
type Listing = { kind: "none" } | { kind: "loading" } | { kind: "error"; message: string } | { kind: "ready"; wallets: WalletView[]; pending: WalletView[]; unavailable: number; truncated: boolean };

const FX_REFRESH_MS = 60_000;
const CURRENCY_KEY = "stebritra.panel.currency";

/** Owner panel (D-023): connect Freighter, list owned wallets, open one by C-address. */
export function OwnerPanel() {
  const [conn, setConn] = useState<Connection>({ kind: "idle" });
  const [connError, setConnError] = useState<string | null>(null);
  const [listing, setListing] = useState<Listing>({ kind: "none" });
  const [opened, setOpened] = useState<string[]>([]);
  const [openInput, setOpenInput] = useState("");
  const [openError, setOpenError] = useState<string | null>(null);
  const [currency, setCurrency] = useState<DisplayCurrency>("USDC");
  const [rates, setRates] = useState<Rates>({});
  const [fxNote, setFxNote] = useState<string | null>(null);
  const id = useId();
  const listHeading = useRef<HTMLHeadingElement>(null);

  const address = conn.kind === "connected" ? conn.address : null;

  useEffect(() => {
    const saved = window.localStorage.getItem(CURRENCY_KEY);
    if (saved === "USDC" || saved === "TRY" || saved === "CLP") setCurrency(saved);
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      const [t, c] = await Promise.all([getFx("TRY"), getFx("CLP")]);
      if (cancelled) return;
      setRates({ TRY: t.ok ? t.data : null, CLP: c.ok ? c.data : null });
      const failed = [t, c].find((r) => !r.ok);
      setFxNote(failed && !failed.ok ? `Local currency values are not available right now: ${ownerErrorMessage(failed.error)}` : null);
    }
    void load();
    const timer = setInterval(() => void load(), FX_REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  const loadWallets = useCallback(async (addr: string) => {
    setListing((l) => (l.kind === "ready" ? l : { kind: "loading" }));
    const res = await getOwnedWallets(addr);
    setListing(res.ok ? { kind: "ready", ...res.data, truncated: res.data.truncated === true } : { kind: "error", message: ownerErrorMessage(res.error) });
  }, []);

  async function connect() {
    setConnError(null);
    setConn({ kind: "connecting" });
    const res = await connectFreighter();
    if (!res.ok) {
      setConn({ kind: "idle" });
      setConnError(res.message);
      return;
    }
    setConn({ kind: "connected", address: res.value.address });
    await loadWallets(res.value.address);
    listHeading.current?.focus();
  }

  function disconnect() {
    setConn({ kind: "idle" });
    setListing({ kind: "none" });
  }

  async function openWallet(e: React.FormEvent) {
    e.preventDefault();
    const w = openInput.trim().toUpperCase();
    if (!isContractId(w)) {
      setOpenError("Enter a wallet contract address (C…, 56 characters).");
      return;
    }
    setOpenError(null);
    const res = await getWallet(w);
    if (!res.ok) {
      setOpenError(ownerErrorMessage(res.error));
      return;
    }
    setOpened((o) => (o.includes(w) ? o : [w, ...o]));
    setOpenInput("");
  }

  function chooseCurrency(c: DisplayCurrency) {
    setCurrency(c);
    window.localStorage.setItem(CURRENCY_KEY, c);
  }

  const listed = listing.kind === "ready" ? [...listing.pending, ...listing.wallets] : [];
  const listedIds = new Set(listed.map((w) => w.walletId));
  const extra = opened.filter((w) => !listedIds.has(w));

  return (
    <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-6 px-4 py-8 sm:px-6 sm:py-12">
      <div>
        <h1 className="text-3xl font-extrabold tracking-tight">Owner panel</h1>
        <p className="mt-2 text-slate">
          Set what your machines may spend. Limits are enforced by the wallet contract on the Stellar test network; you sign every change
          in Freighter, and SteBriTra never holds your key.
        </p>
      </div>

      <section aria-labelledby={`${id}-conn`} className="rounded-2xl border border-slate/15 bg-navy-2/80 p-5 sm:p-6">
        <h2 id={`${id}-conn`} className="mb-3 text-lg font-bold">
          Freighter
        </h2>
        {address ? (
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <span>
              Connected: <span className="font-mono" title={address}>{shortAddress(address)}</span> (testnet)
            </span>
            <button type="button" className={smallButton} onClick={() => void loadWallets(address)}>
              Reload wallets
            </button>
            <button type="button" className={smallButton} onClick={disconnect}>
              Disconnect
            </button>
          </div>
        ) : (
          <>
            <button type="button" className={primaryButton} disabled={conn.kind === "connecting"} onClick={() => void connect()}>
              {conn.kind === "connecting" ? "Waiting for Freighter…" : "Connect Freighter"}
            </button>
            <p className="mt-3 text-sm text-slate">
              Need Freighter?{" "}
              <a href="https://www.freighter.app/" target="_blank" rel="noreferrer" className={textLink}>
                Install it
              </a>{" "}
              and switch it to the test network.
            </p>
          </>
        )}
        {connError && (
          <p role="alert" className="mt-3 rounded-lg border border-red-400/40 bg-red-500/10 p-3 text-sm text-red-100">
            {connError}
          </p>
        )}
      </section>

      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <form onSubmit={(e) => void openWallet(e)} className="flex flex-1 flex-col gap-2" noValidate>
          <label htmlFor={`${id}-open`} className="text-sm font-semibold">
            Open a wallet by address
          </label>
          <div className="flex gap-2">
            <input
              id={`${id}-open`}
              className={`${textInput} font-mono text-sm`}
              placeholder="C…"
              spellCheck={false}
              autoComplete="off"
              aria-invalid={openError ? true : undefined}
              aria-describedby={openError ? `${id}-open-error` : undefined}
              value={openInput}
              onChange={(e) => setOpenInput(e.target.value)}
            />
            <button type="submit" className={`${smallButton} shrink-0 border border-slate/40 px-4`}>
              Open
            </button>
          </div>
          {openError && (
            <p id={`${id}-open-error`} role="alert" className="text-sm text-red-200">
              {openError}
            </p>
          )}
        </form>
        <fieldset className="flex items-center gap-1 text-sm">
          <legend className="mb-2 font-semibold">Show amounts in</legend>
          {DISPLAY_CURRENCIES.map((c) => (
            <label
              key={c}
              className={
                "cursor-pointer rounded-md border px-3 py-2 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-teal " +
                (currency === c ? "border-teal text-teal" : "border-slate/40 text-slate")
              }
            >
              <input type="radio" className="sr-only" name={`${id}-currency`} value={c} checked={currency === c} onChange={() => chooseCurrency(c)} />
              {c}
            </label>
          ))}
        </fieldset>
      </div>
      {fxNote && currency !== "USDC" && <p className="text-sm text-slate">{fxNote}</p>}

      <section aria-labelledby={`${id}-wallets`} className="flex flex-col gap-4">
        <h2 id={`${id}-wallets`} ref={listHeading} tabIndex={-1} className="text-lg font-bold outline-none">
          Wallets
        </h2>
        {listing.kind === "none" && extra.length === 0 && (
          <p className="text-slate">Connect Freighter to see the wallets you own, or open a wallet by its address.</p>
        )}
        {listing.kind === "loading" && <p className="text-slate">Loading wallets…</p>}
        {listing.kind === "error" && (
          <p role="alert" className="text-red-200">
            {listing.message}
          </p>
        )}
        {listing.kind === "ready" && listed.length === 0 && (
          <p className="text-slate">No registered wallet is owned by this account.</p>
        )}
        {listing.kind === "ready" && listing.truncated && (
          <p className="text-sm text-slate">Only the first 200 registered wallets were checked; some of yours may be missing.</p>
        )}
        {listing.kind === "ready" && listing.unavailable > 0 && (
          <p className="text-sm text-slate">{listing.unavailable} wallet(s) could not be read from the network right now.</p>
        )}
        {[...extra, ...listed.map((w) => w.walletId)].map((walletId) => (
          <WalletCard
            key={walletId}
            walletId={walletId}
            initial={listed.find((w) => w.walletId === walletId)}
            address={address}
            currency={currency}
            rates={rates}
            onChanged={() => {
              if (address) void loadWallets(address);
            }}
          />
        ))}
      </section>

      {address && <CashoutCard address={address} />}
    </main>
  );
}
