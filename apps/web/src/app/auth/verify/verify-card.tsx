"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { primaryButton, textLink } from "@/components/ui";
import { apiPost, type PublicUser } from "@/lib/api";
import { safeNextPath, signinHref } from "@/lib/next-path";

type State =
  | { kind: "checking" }
  | { kind: "confirm"; email: string; pending: boolean; error?: string }
  | { kind: "invalid" }
  | { kind: "failed"; message: string }
  | { kind: "done" };

const NETWORK_ERROR = "Could not reach Stebritra. Check your connection and try again.";
const RATE_LIMITED = "Too many attempts. Wait a few minutes and try again.";

/**
 * Magic-link confirm step. Loading the page only peeks (mail scanners pre-fetch links); the token
 * is consumed only when the user clicks "Sign in". The token is never logged or sent elsewhere.
 */
export function VerifyCard() {
  const params = useSearchParams();
  const token = params.get("token") ?? "";
  const next = safeNextPath(params.get("next"));
  const [state, setState] = useState<State>(token ? { kind: "checking" } : { kind: "invalid" });

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    void apiPost<{ email: string }>("/auth/email/peek", { token }).then((res) => {
      if (cancelled) return;
      if (res.ok) setState({ kind: "confirm", email: res.data.email, pending: false });
      else if (res.status === 400) setState({ kind: "invalid" });
      else setState({ kind: "failed", message: res.status === 429 ? RATE_LIMITED : NETWORK_ERROR });
    });
    return () => {
      cancelled = true;
    };
  }, [token]);

  async function signIn() {
    if (state.kind !== "confirm" || state.pending) return;
    setState({ ...state, pending: true, error: undefined });
    const res = await apiPost<{ user: PublicUser; redirect: string }>(
      "/auth/email/verify",
      next ? { token, next } : { token },
    );
    if (res.ok) {
      setState({ kind: "done" });
      // Full navigation so every page re-reads the new session.
      window.location.assign(safeNextPath(res.data.redirect) ?? "/");
    } else if (res.status === 400) {
      setState({ kind: "invalid" });
    } else {
      const message = res.status === 429 ? RATE_LIMITED : res.status === 0 ? NETWORK_ERROR : "Sign-in failed. Try again.";
      setState({ ...state, pending: false, error: message });
    }
  }

  return (
    <div aria-live="polite" className="flex flex-col gap-4">
      {state.kind === "checking" && <p className="text-slate">Checking your sign-in link…</p>}

      {state.kind === "confirm" && (
        <>
          <p className="text-lg">
            Sign in as <span className="font-semibold text-teal">{state.email}</span>?
          </p>
          <button
            type="button"
            className={primaryButton}
            onClick={signIn}
            disabled={state.pending}
            aria-disabled={state.pending}
          >
            {state.pending ? "Signing in…" : "Sign in"}
          </button>
          {state.error && (
            <p role="alert" className="text-sm text-red-200">
              {state.error}
            </p>
          )}
          <p className="text-sm text-slate">
            Not you?{" "}
            <Link href={signinHref(next)} className={textLink}>
              Use a different email
            </Link>
          </p>
        </>
      )}

      {state.kind === "invalid" && (
        <>
          <p role="alert">This sign-in link is invalid or has expired. Links work once and expire after 15 minutes.</p>
          <Link href={signinHref(next)} className={textLink}>
            Request a new link
          </Link>
        </>
      )}

      {state.kind === "failed" && (
        <>
          <p role="alert">{state.message}</p>
          <button type="button" className={primaryButton} onClick={() => window.location.reload()}>
            Try again
          </button>
        </>
      )}

      {state.kind === "done" && <p>Signed in. Redirecting…</p>}
    </div>
  );
}
