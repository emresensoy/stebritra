"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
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
const GENERIC_ERROR = "Something went wrong. Try again.";

function failureMessage(status: number): string {
  if (status === 0) return NETWORK_ERROR;
  if (status === 429) return RATE_LIMITED;
  return GENERIC_ERROR;
}

/**
 * Magic-link confirm step. Loading the page only peeks (mail scanners pre-fetch links); the token
 * is consumed only when the user clicks "Sign in". The token is read from the URL once, kept in
 * component state, and removed from the address bar and history. It is never logged.
 */
export function VerifyCard() {
  const params = useSearchParams();
  // Read once: after replaceState below, the URL no longer holds the token.
  const [token] = useState(() => params.get("token") ?? "");
  const [next] = useState(() => safeNextPath(params.get("next")));
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<State>(token ? { kind: "checking" } : { kind: "invalid" });

  const buttonRef = useRef<HTMLButtonElement>(null);
  const linkRef = useRef<HTMLAnchorElement>(null);

  useEffect(() => {
    if (!token) return;
    const url = next ? `/auth/verify?next=${encodeURIComponent(next)}` : "/auth/verify";
    window.history.replaceState(window.history.state, "", url);
  }, [token, next]);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    void apiPost<{ email: string }>("/auth/email/peek", { token }).then((res) => {
      if (cancelled) return;
      if (res.ok) setState({ kind: "confirm", email: res.data.email, pending: false });
      else if (res.status === 400) setState({ kind: "invalid" });
      else setState({ kind: "failed", message: failureMessage(res.status) });
    });
    return () => {
      cancelled = true;
    };
  }, [token, attempt]);

  // Move focus to the action of each new state (the button is disabled, so loses focus, while pending).
  const focusKey =
    state.kind === "confirm" ? (state.pending ? "pending" : `confirm:${state.error ?? ""}`) : state.kind;
  useEffect(() => {
    if (focusKey === "pending" || focusKey === "checking" || focusKey === "done") return;
    (buttonRef.current ?? linkRef.current)?.focus();
  }, [focusKey]);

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
      setState({ ...state, pending: false, error: failureMessage(res.status) });
    }
  }

  function retry() {
    setState({ kind: "checking" });
    setAttempt((n) => n + 1);
  }

  return (
    <div className="flex flex-col gap-4">
      {state.kind === "checking" && <p className="text-slate">Checking your sign-in link…</p>}

      {state.kind === "confirm" && (
        <>
          <p id="verify-question" className="text-lg">
            Sign in as <span className="font-semibold text-teal">{state.email}</span>?
          </p>
          <button
            ref={buttonRef}
            type="button"
            className={primaryButton}
            onClick={signIn}
            disabled={state.pending}
            aria-describedby="verify-question"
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
          <Link ref={linkRef} href={signinHref(next)} className={textLink}>
            Request a new link
          </Link>
        </>
      )}

      {state.kind === "failed" && (
        <>
          <p role="alert">{state.message}</p>
          <button ref={buttonRef} type="button" className={primaryButton} onClick={retry}>
            Try again
          </button>
        </>
      )}

      {state.kind === "done" && <p role="status">Signed in. Redirecting…</p>}
    </div>
  );
}
