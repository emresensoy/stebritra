"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { ConfirmDialog } from "@/components/panel/confirm-dialog";
import { primaryButton, secondaryButton, smallButton, textInput, textLink } from "@/components/ui";
import { signWithFreighter } from "@/lib/freighter";
import {
  buildOwnerTx,
  getActivity,
  getWallet,
  submitOwnerTx,
  type ActivityItem,
  type Reception,
  type OwnerAction,
  type WalletView,
} from "@/lib/owner-api";
import {
  describeAction,
  DISPLAY_CURRENCIES,
  explorerAccount,
  explorerTx,
  formatAmount,
  formatUnits,
  limitsError,
  MAX_PAYEES,
  ownerErrorMessage,
  parsePayees,
  parseUnits,
  reasonLabel,
  shortAddress,
  spentPercent,
  TESTNET_PASSPHRASE,
  toUsdcBaseUnits,
  usdcToLocalMinor,
  isAddress,
  type DisplayCurrency,
  type FxRate,
} from "@/lib/panel";

const REFRESH_MS = 10_000;

type Rates = Partial<Record<"TRY" | "CLP", FxRate | null>>;
type Status = { tone: "info" | "ok" | "error"; text: string; txHash?: string } | null;
type Form = "limits" | "payees" | "withdraw" | null;

const rateOf = (c: DisplayCurrency, rates: Rates) => (c === "USDC" ? null : (rates[c] ?? null));

/** USDC and, for a local display currency, its value next to it. */
function Money({ base, currency, rates }: { base: string; currency: DisplayCurrency; rates: Rates }) {
  return (
    <span>
      <span className="font-semibold text-white">{formatUnits(base)} USDC</span>
      {currency !== "USDC" && <span className="ml-1 text-slate">({formatAmount(base, currency, rateOf(currency, rates))})</span>}
    </span>
  );
}

function AddressLink({ address }: { address: string }) {
  return (
    <a href={explorerAccount(address)} target="_blank" rel="noreferrer" className={`${textLink} font-mono text-sm`} title={address}>
      {shortAddress(address)}
      <span className="sr-only"> (opens stellar.expert)</span>
    </a>
  );
}

/**
 * One device wallet: live state (refreshed every 10 s), activity, and, for the owner, the owner
 * actions. Every action goes API build → Freighter signature → API submit.
 */
export function WalletCard({
  walletId,
  initial,
  address,
  currency,
  rates,
  onChanged,
}: {
  walletId: string;
  initial?: WalletView;
  address: string | null;
  currency: DisplayCurrency;
  rates: Rates;
  onChanged: () => void;
}) {
  const [wallet, setWallet] = useState<WalletView | null>(initial ?? null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activity, setActivity] = useState<ActivityItem[] | null>(null);
  const [status, setStatus] = useState<Status>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<Form>(null);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const headingId = useId();

  const refresh = useCallback(async () => {
    const [w, a] = await Promise.all([getWallet(walletId), getActivity(walletId)]);
    if (w.ok) {
      setWallet(w.data.wallet);
      setLoadError(null);
    } else {
      setLoadError(ownerErrorMessage(w.error));
    }
    if (a.ok) setActivity(a.data.items);
  }, [walletId]);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => {
      if (!document.hidden) void refresh();
    }, REFRESH_MS);
    return () => clearInterval(t);
  }, [refresh]);

  async function run(a: OwnerAction, done: string): Promise<boolean> {
    if (!address || busy) return false;
    setBusy(true);
    try {
      setStatus({ tone: "info", text: "Preparing the transaction…" });
      const built = await buildOwnerTx(walletId, address, a);
      if (!built.ok) {
        const reason = typeof built.body?.reason === "string" ? built.body.reason : undefined;
        setStatus({ tone: "error", text: ownerErrorMessage(built.error, reason) });
        return false;
      }
      if (built.data.networkPassphrase !== TESTNET_PASSPHRASE) {
        setStatus({ tone: "error", text: "The server built this transaction for another network. Nothing was signed." });
        return false;
      }
      setStatus({ tone: "info", text: `Check Freighter and confirm: ${describeAction(a, walletId)}.` });
      const signed = await signWithFreighter(built.data.xdr, address, built.data.networkPassphrase);
      if (!signed.ok) {
        setStatus({ tone: "error", text: signed.message });
        return false;
      }
      setStatus({ tone: "info", text: "Sending to the Stellar test network…" });
      const sent = await submitOwnerTx(signed.value);
      if (sent.ok && sent.data.status === "SUCCESS") {
        setStatus({ tone: "ok", text: done, txHash: sent.data.txHash });
        setForm(null);
        await refresh();
        onChanged();
        return true;
      }
      if (sent.ok && sent.data.status === "PENDING") {
        setStatus({ tone: "info", text: "Sent, but not confirmed yet. The wallet refreshes on its own.", txHash: sent.data.txHash });
        return true;
      }
      const txHash = !sent.ok && typeof sent.body?.txHash === "string" ? sent.body.txHash : undefined;
      setStatus({ tone: "error", text: ownerErrorMessage(sent.ok ? "tx_failed" : sent.error), txHash });
      return false;
    } finally {
      setBusy(false);
    }
  }

  if (!wallet) {
    return (
      <article aria-labelledby={headingId} className="rounded-2xl border border-slate/15 bg-navy-2/80 p-5">
        <h2 id={headingId} className="font-mono text-sm">
          {shortAddress(walletId)}
        </h2>
        <p className="mt-2 text-sm text-slate" role={loadError ? "alert" : undefined}>
          {loadError ?? "Loading wallet…"}
        </p>
      </article>
    );
  }

  const isOwner = address !== null && wallet.owner === address;
  const isPendingOwner = address !== null && wallet.pendingOwner === address && !isOwner;
  const pct = spentPercent(wallet.spentToday, wallet.policy.daily);

  return (
    <article aria-labelledby={headingId} className="rounded-2xl border border-slate/15 bg-navy-2/80 p-5 shadow-xl sm:p-6">
      <header className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id={headingId} className="text-lg font-bold">
            {wallet.name}
          </h2>
          <p className="text-sm text-slate">
            Wallet <AddressLink address={wallet.walletId} /> · {wallet.ttnDeviceIds.length === 1 ? "sensor" : "sensors"} {wallet.ttnDeviceIds.join(", ")}
            {wallet.keyType ? ` · ${wallet.keyType === "P256" ? "P-256" : "Ed25519"} key` : ""}
          </p>
        </div>
        <span
          className={
            "rounded-full px-3 py-1 text-xs font-semibold " +
            (wallet.keyActive ? "bg-teal/15 text-teal" : "bg-red-500/15 text-red-200")
          }
        >
          {wallet.keyActive ? "Key active" : "Key revoked"}
        </span>
      </header>

      <p className="mb-4 text-sm text-slate">
        {isOwner ? (
          "You own this wallet."
        ) : (
          <>
            Owner: <AddressLink address={wallet.owner} />
          </>
        )}
        {wallet.pendingOwner && !isPendingOwner && (
          <>
            {" "}
            · Ownership offered to <AddressLink address={wallet.pendingOwner} />
          </>
        )}
      </p>

      {isPendingOwner && (
        <div className="mb-4 rounded-lg border border-teal/40 bg-teal/10 p-4 text-sm">
          <p className="mb-3">The owner offered this wallet to your Freighter account. Accept to become its owner.</p>
          <button type="button" className={primaryButton} disabled={busy} onClick={() => void run({ action: "accept_owner" }, "You are now the owner.")}>
            Accept ownership
          </button>
        </div>
      )}

      <dl className="mb-4 grid gap-4 sm:grid-cols-2">
        <div>
          <dt className="text-xs uppercase tracking-wide text-slate">Balance</dt>
          <dd>{wallet.balance === null ? <span className="text-slate">unavailable</span> : <Money base={wallet.balance} currency={currency} rates={rates} />}</dd>
        </div>
        <div>
          <dt className="text-xs uppercase tracking-wide text-slate">Limits</dt>
          <dd className="text-sm">
            <Money base={wallet.policy.perTx} currency={currency} rates={rates} /> per payment
            <br />
            <Money base={wallet.policy.daily} currency={currency} rates={rates} /> per day (UTC)
          </dd>
        </div>
      </dl>

      <div className="mb-4">
        <p id={`${headingId}-spent`} className="mb-1 text-sm">
          Spent today: <Money base={wallet.spentToday} currency={currency} rates={rates} /> of {formatUnits(wallet.policy.daily)} USDC
        </p>
        <div
          role="progressbar"
          aria-labelledby={`${headingId}-spent`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(pct)}
          className="h-2 w-full overflow-hidden rounded-full bg-navy"
        >
          <div className={`h-full rounded-full ${pct >= 90 ? "bg-red-400" : "bg-teal"}`} style={{ width: `${pct}%` }} />
        </div>
      </div>

      <section className="mb-4" aria-label="Allowed recipients">
        <h3 className="mb-1 text-sm font-semibold">Payees</h3>
        {wallet.policy.payees.length === 0 ? (
          <p className="text-sm text-slate">Any recipient (no payee list).</p>
        ) : (
          <ul className="flex flex-wrap gap-x-4 gap-y-1">
            {wallet.policy.payees.map((p) => (
              <li key={p}>
                <AddressLink address={p} />
              </li>
            ))}
          </ul>
        )}
      </section>

      {isOwner && (
        <section aria-label="Owner actions" className="mb-4 border-t border-slate/15 pt-4">
          <div className="flex flex-wrap gap-2">
            {(
              [
                ["limits", "Edit limits"],
                ["payees", "Edit payees"],
                ["withdraw", "Withdraw"],
              ] as const
            ).map(([f, label]) => (
              <button
                key={f}
                type="button"
                aria-expanded={form === f}
                className={`${smallButton} border border-slate/40 px-3 py-2`}
                onClick={() => setForm(form === f ? null : f)}
              >
                {label}
              </button>
            ))}
            {wallet.keyActive && (
              <button
                type="button"
                className={`${smallButton} border border-red-400/50 px-3 py-2 text-red-200 hover:text-red-100`}
                disabled={busy}
                onClick={() => setConfirmRevoke(true)}
              >
                Revoke device key
              </button>
            )}
            {!wallet.keyActive && (
              <button
                type="button"
                className={`${smallButton} border border-teal/50 px-3 py-2 text-teal`}
                disabled={busy}
                onClick={() => void run({ action: "restore_key" }, "Device key restored. The device can pay again.")}
              >
                Restore device key
              </button>
            )}
          </div>
          {form === "limits" && (
            <LimitsForm
              wallet={wallet}
              initialCurrency={currency}
              rates={rates}
              busy={busy}
              onSubmit={(perTx, daily) =>
                run({ action: "set_policy", args: { perTx, daily, payees: wallet.policy.payees } }, "Limits updated on chain.")
              }
            />
          )}
          {form === "payees" && (
            <PayeesForm
              wallet={wallet}
              busy={busy}
              onSubmit={(payees) =>
                run({ action: "set_policy", args: { perTx: wallet.policy.perTx, daily: wallet.policy.daily, payees } }, "Payee list updated on chain.")
              }
            />
          )}
          {form === "withdraw" && address && (
            <WithdrawForm
              wallet={wallet}
              owner={address}
              busy={busy}
              onSubmit={(amount, to) => run({ action: "withdraw", args: { amount, to } }, "Withdrawal sent.")}
            />
          )}
        </section>
      )}

      <div aria-live="polite" className="min-h-0">
        {status && (
          <p
            className={
              "mb-4 rounded-lg border p-3 text-sm " +
              (status.tone === "error"
                ? "border-red-400/40 bg-red-500/10 text-red-100"
                : status.tone === "ok"
                  ? "border-teal/40 bg-teal/10"
                  : "border-slate/30 text-slate")
            }
          >
            {status.text}{" "}
            {status.txHash && (
              <a href={explorerTx(status.txHash)} target="_blank" rel="noreferrer" className={textLink}>
                View transaction<span className="sr-only"> on stellar.expert</span>
              </a>
            )}
          </p>
        )}
      </div>

      <section aria-label="Activity" className="border-t border-slate/15 pt-4">
        <h3 className="mb-2 text-sm font-semibold">Recent payments</h3>
        {activity === null ? (
          <p className="text-sm text-slate">Loading…</p>
        ) : activity.length === 0 ? (
          <p className="text-sm text-slate">No payments yet.</p>
        ) : (
          <ul className="divide-y divide-slate/10">
            {activity.map((it) => (
              <li key={`${it.kind}-${it.id}`} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2 text-sm">
                <span aria-hidden="true" className={it.kind === "paid" ? "text-teal" : "text-red-300"}>
                  {it.kind === "paid" ? "✓" : "✗"}
                </span>
                <span className="sr-only">{it.kind === "paid" ? "Paid" : "Blocked"}</span>
                <span className="font-medium">{formatUnits(it.amount)} USDC</span>
                <span className="text-slate">
                  to <AddressLink address={it.to} />
                </span>
                <span className={it.kind === "paid" ? "text-slate" : "text-red-200"}>{it.kind === "paid" ? "paid" : reasonLabel(it.reason)}</span>
                <time dateTime={it.at} className="ml-auto text-xs text-slate">
                  {new Date(it.at).toLocaleString()}
                </time>
                {it.txHash && (
                  <a href={explorerTx(it.txHash)} target="_blank" rel="noreferrer" className={`${textLink} text-xs`}>
                    tx {it.txHash.slice(0, 8)}
                    <span className="sr-only"> on stellar.expert</span>
                  </a>
                )}
                {it.kind === "paid" && it.reception && it.reception.length > 0 && <ReceptionLine sensor={it.ttnDeviceId} reception={it.reception} />}
              </li>
            ))}
          </ul>
        )}
      </section>

      <ConfirmDialog
        open={confirmRevoke}
        title="Revoke the device key?"
        confirmLabel="Revoke key"
        onCancel={() => setConfirmRevoke(false)}
        onConfirm={() => {
          setConfirmRevoke(false);
          void run({ action: "revoke_key" }, "Device key revoked. The device can no longer pay.");
        }}
      >
        <p>The wallet forgets the device key. Every payment the device signs is refused from now on, also a copied or stolen device.</p>
        <p>
          It stays revoked until you restore the registered device key with &ldquo;Restore device key&rdquo; (<code>rotate_key</code>). The
          funds stay in the wallet, and you can still withdraw them.
        </p>
      </ConfirmDialog>
    </article>
  );
}

function LimitsForm({
  wallet,
  initialCurrency,
  rates,
  busy,
  onSubmit,
}: {
  wallet: WalletView;
  initialCurrency: DisplayCurrency;
  rates: Rates;
  busy: boolean;
  onSubmit: (perTx: string, daily: string) => Promise<boolean>;
}) {
  const id = useId();
  const [cur, setCur] = useState<DisplayCurrency>(initialCurrency);
  const rate = rateOf(cur, rates);
  const prefill = (base: string, c: DisplayCurrency, r: FxRate | null) =>
    c === "USDC" ? formatUnits(base, 7, 7, false) : r ? formatUnits(usdcToLocalMinor(BigInt(base), r), r.minorUnits, r.minorUnits, false) : "";
  const [perTx, setPerTx] = useState(() => prefill(wallet.policy.perTx, cur, rate));
  const [daily, setDaily] = useState(() => prefill(wallet.policy.daily, cur, rate));

  function changeCurrency(c: DisplayCurrency) {
    const r = rateOf(c, rates);
    setCur(c);
    setPerTx(prefill(wallet.policy.perTx, c, r));
    setDaily(prefill(wallet.policy.daily, c, r));
  }

  const missingRate = cur !== "USDC" && !rate;
  const perTxBase = toUsdcBaseUnits(perTx, cur, rate);
  const dailyBase = toUsdcBaseUnits(daily, cur, rate);
  const error = missingRate ? `The ${cur} rate is not available. Enter the limits in USDC.` : limitsError(perTxBase, dailyBase);

  return (
    <form
      className="mt-4 flex flex-col gap-3 rounded-lg border border-slate/20 p-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!error && perTxBase !== null && dailyBase !== null) void onSubmit(perTxBase.toString(), dailyBase.toString());
      }}
    >
      <fieldset className="flex flex-wrap items-center gap-3 text-sm">
        <legend className="mb-1 font-semibold">Enter limits in</legend>
        {DISPLAY_CURRENCIES.map((c) => (
          <label key={c} className="inline-flex items-center gap-1">
            <input type="radio" name={`${id}-cur`} value={c} checked={cur === c} onChange={() => changeCurrency(c)} />
            {c}
          </label>
        ))}
      </fieldset>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="text-sm">
          Per payment ({cur})
          <input className={`${textInput} mt-1`} inputMode="decimal" required value={perTx} onChange={(e) => setPerTx(e.target.value)} />
        </label>
        <label className="text-sm">
          Per day ({cur})
          <input className={`${textInput} mt-1`} inputMode="decimal" required value={daily} onChange={(e) => setDaily(e.target.value)} />
        </label>
      </div>
      <div className="text-sm text-slate" aria-live="polite">
        {error ? (
          <p className="text-red-200">{error}</p>
        ) : (
          <p>
            Stored on chain: <strong className="text-white">{formatUnits(perTxBase!)} USDC</strong> per payment and{" "}
            <strong className="text-white">{formatUnits(dailyBase!)} USDC</strong> per day (rounded down).
          </p>
        )}
        {rate && (
          <p>
            Rate: 1 {cur} = {rate.usdcPerUnit} USDC (1 USDC = {rate.unitsPerUsdc} {cur}), Reflector, as of{" "}
            <time dateTime={rate.asOf}>{new Date(rate.asOf).toLocaleTimeString()}</time>. The chain stores USDC only, so the {cur} value
            moves with the rate.
          </p>
        )}
      </div>
      <button type="submit" className={primaryButton} disabled={busy || error !== null}>
        Sign and save limits
      </button>
    </form>
  );
}

function PayeesForm({ wallet, busy, onSubmit }: { wallet: WalletView; busy: boolean; onSubmit: (payees: string[]) => Promise<boolean> }) {
  const id = useId();
  const [text, setText] = useState(wallet.policy.payees.join("\n"));
  const { payees, invalid } = parsePayees(text);
  const error =
    invalid.length > 0
      ? `Not a Stellar address: ${invalid.map((x) => shortAddress(x)).join(", ")}`
      : payees.length > MAX_PAYEES
        ? `At most ${MAX_PAYEES} payees.`
        : null;

  return (
    <form
      className="mt-4 flex flex-col gap-3 rounded-lg border border-slate/20 p-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!error) void onSubmit(payees);
      }}
    >
      <label htmlFor={`${id}-payees`} className="text-sm font-semibold">
        Allowed recipients (G… or C… addresses, one per line)
      </label>
      <textarea
        id={`${id}-payees`}
        aria-describedby={`${id}-help`}
        className={`${textInput} min-h-28 font-mono text-sm`}
        spellCheck={false}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <p id={`${id}-help`} className="text-sm text-slate" aria-live="polite">
        {error ? (
          <span className="text-red-200">{error}</span>
        ) : payees.length === 0 ? (
          "An empty list allows payments to any recipient (within the limits)."
        ) : (
          `${payees.length} of at most ${MAX_PAYEES} payees.`
        )}
      </p>
      <button type="submit" className={primaryButton} disabled={busy || error !== null}>
        Sign and save payees
      </button>
    </form>
  );
}

function WithdrawForm({
  wallet,
  owner,
  busy,
  onSubmit,
}: {
  wallet: WalletView;
  owner: string;
  busy: boolean;
  onSubmit: (amount: string, to: string) => Promise<boolean>;
}) {
  const [amount, setAmount] = useState("");
  const [to, setTo] = useState(owner);
  const base = parseUnits(amount);
  const dest = to.trim().toUpperCase();
  const balance = wallet.balance === null ? null : BigInt(wallet.balance);
  const error =
    amount.trim() === ""
      ? null
      : base === null || base <= BigInt(0)
        ? "Enter an amount above zero."
        : balance !== null && base > balance
          ? "The amount is above the wallet balance."
          : !isAddress(dest)
            ? "Enter a G… or C… address as the destination."
            : null;

  return (
    <form
      className="mt-4 flex flex-col gap-3 rounded-lg border border-slate/20 p-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!error && base !== null && base > BigInt(0)) void onSubmit(base.toString(), dest);
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="text-sm">
          Amount (USDC)
          <input className={`${textInput} mt-1`} inputMode="decimal" required value={amount} onChange={(e) => setAmount(e.target.value)} />
        </label>
        <label className="text-sm">
          Destination
          <input className={`${textInput} mt-1 font-mono text-sm`} spellCheck={false} required value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
      </div>
      <div className="flex flex-wrap gap-3 text-sm">
        {balance !== null && (
          <button type="button" className={smallButton} onClick={() => setAmount(formatUnits(balance, 7, 7, false))}>
            Use full balance ({formatUnits(balance)} USDC)
          </button>
        )}
        {to !== owner && (
          <button type="button" className={smallButton} onClick={() => setTo(owner)}>
            Send to my account
          </button>
        )}
      </div>
      <p className="text-sm text-slate" aria-live="polite">
        {error ? <span className="text-red-200">{error}</span> : "Owner withdrawals are not limited by the device limits."}
      </p>
      <button type="submit" className={secondaryButton} disabled={busy || error !== null || base === null}>
        Sign and withdraw
      </button>
    </form>
  );
}

/**
 * Which gateways heard a paid press and which one paid (fleet arbitration: the strongest fleet
 * receiver pays). Gateways outside the fleet are counted, not named.
 */
function ReceptionLine({ sensor, reception }: { sensor?: string; reception: Reception[] }) {
  const named = reception.filter((r) => r.gateway !== null);
  const others = reception.length - named.length;
  const signal = (r: Reception) => (r.rssi === null ? "" : ` ${Math.round(r.rssi)} dBm`);
  return (
    <p className="w-full text-xs text-slate">
      {sensor ? `${sensor} heard by ` : "Heard by "}
      {named.map((r, i) => (
        <span key={i}>
          {i > 0 && ", "}
          <span className={r.paid ? "font-medium text-teal" : undefined}>
            {r.gateway}
            {signal(r)}
            {r.paid && " (paid)"}
          </span>
        </span>
      ))}
      {others > 0 && `${named.length > 0 ? ", " : ""}${others} gateway${others === 1 ? "" : "s"} outside the fleet`}
    </p>
  );
}
