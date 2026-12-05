"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { primaryButton, secondaryButton, smallButton, textInput, textLink } from "@/components/ui";
import {
  buildTrustline,
  cashoutErrorMessage,
  getCashoutAccount,
  getChallenge,
  getKycLink,
  getOrder,
  getOrders,
  getQuote,
  linkGaian,
  openSession,
  placeOrder,
  SANDBOX_VIETQR,
  submitCashout,
  TERMINAL_ORDER,
  type CashoutAccount,
  type CashoutOrder,
  type CashoutQuote,
} from "@/lib/cashout-api";
import { signMessageWithFreighter, signWithFreighter } from "@/lib/freighter";
import { explorerTx, formatUnits, TESTNET_PASSPHRASE } from "@/lib/panel";

type Status = { tone: "info" | "ok" | "error"; text: string; txHash?: string } | null;
type ApiFailure = { ok: false; error: string; body?: Record<string, unknown> };

const ORDER_POLL_MS = 3_000;

function failureText(r: ApiFailure): string {
  return cashoutErrorMessage(r.error, typeof r.body?.detail === "string" ? r.body.detail : undefined);
}

function orderTone(o: CashoutOrder): string {
  if (o.status === 10) return "text-teal";
  if (o.status >= 20) return "text-red-200";
  return "text-slate";
}

/**
 * Cash-out with Gaian (D-024): the owner turns USDC on their own Stellar account into local
 * currency paid to the beneficiary of a payment QR. Sign-in, the USDC trustline and the payment are
 * all signed in Freighter; Gaian's identity check happens on Gaian's own page.
 */
export function CashoutCard({ address }: { address: string }) {
  const id = useId();
  const [token, setToken] = useState<string | null>(null);
  const [account, setAccount] = useState<CashoutAccount | null>(null);
  const [orders, setOrders] = useState<CashoutOrder[]>([]);
  const [status, setStatus] = useState<Status>(null);
  const [busy, setBusy] = useState(false);
  const [qr, setQr] = useState("");
  const [amount, setAmount] = useState("");
  const [quote, setQuote] = useState<CashoutQuote | null>(null);
  const [watching, setWatching] = useState<string | null>(null);

  // A new Freighter account needs its own sign-in.
  useEffect(() => {
    setToken(null);
    setAccount(null);
    setOrders([]);
    setQuote(null);
    setStatus(null);
  }, [address]);

  const reload = useCallback(
    async (t: string) => {
      const [a, o] = await Promise.all([getCashoutAccount(t), getOrders(t)]);
      if (!a.ok) {
        if (a.error === "session_required") setToken(null);
        setStatus({ tone: "error", text: failureText(a) });
        return;
      }
      setAccount(a.data);
      if (o.ok) setOrders(o.data.orders);
    },
    [],
  );

  // Follows an order until Gaian reports a final state.
  useEffect(() => {
    if (!token || !watching) return;
    const t = setInterval(async () => {
      const r = await getOrder(token, watching);
      if (!r.ok) return;
      setOrders((list) => [r.data.order, ...list.filter((o) => o.orderId !== watching)]);
      if (TERMINAL_ORDER.has(r.data.order.status)) {
        setWatching(null);
        void reload(token);
        setStatus(
          r.data.order.status === 10
            ? { tone: "ok", text: `Gaian paid ${Number(r.data.order.fiatAmount).toLocaleString("en-US")} ${r.data.order.fiatCurrency} to the beneficiary.`, txHash: r.data.order.txHash ?? undefined }
            : { tone: "error", text: `Gaian reports the order as ${r.data.order.statusLabel}.` },
        );
      }
    }, ORDER_POLL_MS);
    return () => clearInterval(t);
  }, [token, watching, reload]);

  async function guarded(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  }

  const signIn = () =>
    guarded(async () => {
      setStatus({ tone: "info", text: "Check Freighter: sign the short sign-in text. It is not a transaction and costs nothing." });
      const ch = await getChallenge(address);
      if (!ch.ok) return setStatus({ tone: "error", text: failureText(ch) });
      const sig = await signMessageWithFreighter(ch.data.message, address);
      if (!sig.ok) return setStatus({ tone: "error", text: sig.message });
      const s = await openSession(address, ch.data.message, sig.value);
      if (!s.ok) return setStatus({ tone: "error", text: failureText(s) });
      setToken(s.data.token);
      setStatus(null);
      await reload(s.data.token);
    });

  const enableUsdc = () =>
    guarded(async () => {
      if (!token) return;
      setStatus({ tone: "info", text: "Preparing the USDC trustline…" });
      const built = await buildTrustline(token);
      if (!built.ok) return setStatus({ tone: "error", text: failureText(built) });
      if (built.data.networkPassphrase !== TESTNET_PASSPHRASE) return setStatus({ tone: "error", text: "Wrong network. Nothing was signed." });
      setStatus({ tone: "info", text: "Check Freighter and confirm: add a USDC trustline to your account." });
      const signed = await signWithFreighter(built.data.xdr, address, built.data.networkPassphrase);
      if (!signed.ok) return setStatus({ tone: "error", text: signed.message });
      const sent = await submitCashout(token, { kind: "trustline", signedXdr: signed.value });
      if (!sent.ok) return setStatus({ tone: "error", text: failureText(sent) });
      setStatus({ tone: sent.data.status === "SUCCESS" ? "ok" : "info", text: sent.data.status === "SUCCESS" ? "USDC is enabled on your account." : "Sent; not confirmed yet.", txHash: sent.data.txHash });
      await reload(token);
    });

  const link = () =>
    guarded(async () => {
      if (!token) return;
      setStatus({ tone: "info", text: "Creating your Gaian account…" });
      const r = await linkGaian(token);
      if (!r.ok) return setStatus({ tone: "error", text: failureText(r) });
      setAccount(r.data);
      setStatus(null);
    });

  const kyc = () =>
    guarded(async () => {
      if (!token) return;
      const r = await getKycLink(token);
      if (!r.ok) return setStatus({ tone: "error", text: failureText(r) });
      window.open(r.data.url, "_blank", "noopener,noreferrer");
      setStatus({ tone: "info", text: "Gaian's identity check opened in a new tab. Come back and reload when it is done." });
    });

  const askQuote = (e: React.FormEvent) => {
    e.preventDefault();
    return guarded(async () => {
      if (!token) return;
      const n = Number(amount.replace(/[\s,]/g, ""));
      if (!qr.trim() || !Number.isFinite(n) || n <= 0) return setStatus({ tone: "error", text: "Paste a payment QR and enter the amount in its local currency." });
      setQuote(null);
      setStatus({ tone: "info", text: "Asking Gaian for a quote…" });
      const r = await getQuote(token, { qrString: qr.trim(), amount: n });
      if (!r.ok) return setStatus({ tone: "error", text: failureText(r) });
      setQuote(r.data);
      setStatus(null);
    });
  };

  const pay = () =>
    guarded(async () => {
      if (!token || !quote) return;
      setStatus({ tone: "info", text: "Placing the order with Gaian…" });
      const o = await placeOrder(token, quote.quoteId);
      setQuote(null);
      if (!o.ok) return setStatus({ tone: "error", text: failureText(o) });
      if (o.data.networkPassphrase !== TESTNET_PASSPHRASE) return setStatus({ tone: "error", text: "Wrong network. Nothing was signed." });
      setStatus({ tone: "info", text: `Check Freighter and confirm: pay ${formatUnits(o.data.order.amount)} USDC to Gaian (memo ${o.data.memo}).` });
      const signed = await signWithFreighter(o.data.xdr, address, o.data.networkPassphrase);
      if (!signed.ok) return setStatus({ tone: "error", text: signed.message });
      setStatus({ tone: "info", text: "Sending the payment and asking Gaian to verify it…" });
      const sent = await submitCashout(token, { kind: "payment", orderId: o.data.order.orderId, signedXdr: signed.value });
      if (!sent.ok) return setStatus({ tone: "error", text: failureText(sent) });
      if (sent.data.order) setOrders((list) => [sent.data.order!, ...list.filter((x) => x.orderId !== sent.data.order!.orderId)]);
      setStatus({ tone: "info", text: "Paid on Stellar. Waiting for Gaian to settle…", txHash: sent.data.txHash });
      setWatching(o.data.order.orderId);
      setQr("");
      setAmount("");
    });

  const gaian = account?.gaian;
  const approved = gaian?.linked ? Object.entries(gaian.markets).filter(([, m]) => m.status === "APPROVED").map(([c]) => c) : [];
  const ready = !!account && account.usdc.trustline && !!gaian?.linked && approved.length > 0;

  return (
    <section aria-labelledby={`${id}-h`} className="rounded-2xl border border-slate/15 bg-navy-2/80 p-5 sm:p-6">
      <h2 id={`${id}-h`} className="text-lg font-bold">
        Cash out with Gaian
      </h2>
      <p className="mt-1 text-sm text-slate">
        Turn USDC on your own account into local currency, paid to the beneficiary of a payment QR. To cash out a machine&apos;s balance, first use
        Withdraw on its wallet. Gaian pays out in Vietnam, the Philippines, Brazil, Argentina, Peru, Thailand, Indonesia and Colombia (not yet
        Türkiye or Chile). On the test network Gaian pays a test beneficiary: no real money moves.
      </p>

      {!token ? (
        <button type="button" className={`${secondaryButton} mt-4 sm:w-auto`} disabled={busy} onClick={() => void signIn()}>
          Sign in to cash out (Freighter)
        </button>
      ) : !account ? (
        <p className="mt-4 text-sm text-slate">Loading…</p>
      ) : (
        <div className="mt-4 flex flex-col gap-4">
          <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_1fr]">
            <dt className="text-slate">USDC on your account</dt>
            <dd>
              {account.usdc.trustline ? (
                <span className="font-semibold">{formatUnits(account.usdc.balance ?? "0")} USDC</span>
              ) : (
                <span className="flex flex-wrap items-center gap-2">
                  Not enabled.
                  <button type="button" className={`${smallButton} border border-slate/40`} disabled={busy || !account.usdc.accountExists} onClick={() => void enableUsdc()}>
                    Enable USDC
                  </button>
                </span>
              )}
            </dd>
            <dt className="text-slate">Gaian account</dt>
            <dd>
              {!account.enabled || !gaian ? (
                "Not available on this server."
              ) : !gaian.linked ? (
                <button type="button" className={`${smallButton} border border-slate/40`} disabled={busy} onClick={() => void link()}>
                  Create Gaian account
                </button>
              ) : (
                <span className="flex flex-wrap items-center gap-2">
                  Identity check: {gaian.kycStatus.toLowerCase().replace(/_/g, " ")}
                  {approved.length > 0 && <span className="text-slate">· open markets: {approved.join(", ")}</span>}
                  {gaian.kycStatus !== "APPROVED" && (
                    <button type="button" className={`${smallButton} border border-slate/40`} disabled={busy} onClick={() => void kyc()}>
                      Verify identity with Gaian
                    </button>
                  )}
                </span>
              )}
            </dd>
          </dl>

          {ready && (
            <form onSubmit={(e) => void askQuote(e)} className="flex flex-col gap-3" noValidate>
              <div>
                <label htmlFor={`${id}-qr`} className="text-sm font-semibold">
                  Payment QR (text)
                </label>
                <textarea
                  id={`${id}-qr`}
                  className={`${textInput} mt-1 font-mono text-xs`}
                  rows={2}
                  spellCheck={false}
                  value={qr}
                  onChange={(e) => setQr(e.target.value)}
                />
                <button type="button" className={`${smallButton} mt-1`} onClick={() => setQr(SANDBOX_VIETQR)}>
                  Use Gaian&apos;s test VietQR
                </button>
              </div>
              <div>
                <label htmlFor={`${id}-amt`} className="text-sm font-semibold">
                  Amount in the QR&apos;s local currency
                </label>
                <input id={`${id}-amt`} inputMode="decimal" className={`${textInput} mt-1`} placeholder="e.g. 50000 (VND)" value={amount} onChange={(e) => setAmount(e.target.value)} />
              </div>
              <button type="submit" className={`${secondaryButton} sm:w-auto`} disabled={busy}>
                Get quote
              </button>
            </form>
          )}

          {quote && (
            <div className="rounded-lg border border-teal/40 bg-teal/5 p-4 text-sm">
              <p>
                The beneficiary receives{" "}
                <strong>
                  {quote.fiatAmount.toLocaleString("en-US")} {quote.fiatCurrency}
                </strong>
                {quote.beneficiary.name && (
                  <>
                    : {quote.beneficiary.name}
                    {quote.beneficiary.bank && `, ${quote.beneficiary.bank}`}
                    {quote.beneficiary.account && ` ${quote.beneficiary.account}`}
                  </>
                )}
                .
              </p>
              <p className="mt-1">
                You pay <strong>{quote.settlementAmount} USDC</strong> (Gaian fee included: at least {quote.minimumFeeUsd} USD). Valid until{" "}
                {new Date(quote.expiresAt).toLocaleTimeString()}.
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button type="button" className={`${primaryButton} sm:w-auto`} disabled={busy} onClick={() => void pay()}>
                  Confirm and sign in Freighter
                </button>
                <button type="button" className={smallButton} disabled={busy} onClick={() => setQuote(null)}>
                  Cancel
                </button>
              </div>
            </div>
          )}

          {orders.length > 0 && (
            <section aria-label="Cash-out orders">
              <h3 className="mb-2 text-sm font-semibold">Your cash-outs</h3>
              <ul className="flex flex-col gap-1 text-sm">
                {orders.map((o) => (
                  <li key={o.orderId} className="flex flex-wrap gap-x-3">
                    <span className="text-slate">{new Date(o.createdAt).toLocaleString()}</span>
                    <span>
                      {Number(o.fiatAmount).toLocaleString("en-US")} {o.fiatCurrency} for {formatUnits(o.amount)} USDC
                    </span>
                    <span className={orderTone(o)}>{o.statusLabel.replace(/_/g, " ")}</span>
                    {o.txHash && (
                      <a href={explorerTx(o.txHash)} target="_blank" rel="noreferrer" className={textLink}>
                        tx<span className="sr-only"> on stellar.expert</span>
                      </a>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}

          <button type="button" className={`${smallButton} self-start`} disabled={busy} onClick={() => void reload(token)}>
            Reload
          </button>
        </div>
      )}

      <div aria-live="polite">
        {status && (
          <p
            role={status.tone === "error" ? "alert" : undefined}
            className={
              "mt-4 rounded-lg border p-3 text-sm " +
              (status.tone === "error" ? "border-red-400/40 bg-red-500/10 text-red-100" : status.tone === "ok" ? "border-teal/40 bg-teal/10" : "border-slate/30 text-slate")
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
    </section>
  );
}
