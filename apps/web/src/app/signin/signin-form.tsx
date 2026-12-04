"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { primaryButton, secondaryButton, textInput, textLink } from "@/components/ui";
import { apiPost } from "@/lib/api";
import { googleStartHref, safeNextPath } from "@/lib/next-path";

/** Messages for `/signin?error=…`, set by the API when Google sign-in fails, is rate-limited or is off. */
const ERROR_MESSAGES: Record<string, string> = {
  google: "Google sign-in is not available right now. Use an email link instead, or try Google again later.",
  google_link:
    "An account with this email already exists, and Google cannot confirm that address for it. " +
    "Sign in with an email link instead.",
};

type State =
  | { kind: "idle" }
  | { kind: "pending" }
  | { kind: "sent"; email: string }
  | { kind: "error"; message: string; invalidEmail?: boolean };

export function SignInForm() {
  const params = useSearchParams();
  const next = safeNextPath(params.get("next"));
  const errorCode = params.get("error");
  const callbackError = errorCode ? (ERROR_MESSAGES[errorCode] ?? ERROR_MESSAGES.google) : null;

  const [email, setEmail] = useState("");
  const [state, setState] = useState<State>({ kind: "idle" });
  const sentHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (state.kind === "sent") sentHeading.current?.focus();
  }, [state.kind]);

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const address = email.trim();
    if (!address || state.kind === "pending") return;
    setState({ kind: "pending" });
    const res = await apiPost("/auth/email/start", next ? { email: address, next } : { email: address });
    if (res.ok) {
      setState({ kind: "sent", email: address });
    } else if (res.status === 0) {
      setState({ kind: "error", message: "Could not reach SteBriTra. Check your connection and try again." });
    } else if (res.status === 429) {
      setState({ kind: "error", message: "Too many sign-in requests. Wait a few minutes and try again." });
    } else if (res.status === 400) {
      setState({ kind: "error", message: "Enter a valid email address.", invalidEmail: true });
    } else {
      setState({ kind: "error", message: "Something went wrong. Try again in a moment." });
    }
  }

  if (state.kind === "sent") {
    return (
      <div aria-live="polite">
        <h2 ref={sentHeading} tabIndex={-1} className="mb-3 text-lg font-semibold text-teal outline-none">
          Check your inbox
        </h2>
        <p className="mb-6 text-slate">
          If <span className="font-medium text-white">{state.email}</span> can sign in, we sent a sign-in link
          to it. The link works once and expires in 15 minutes.
        </p>
        <button type="button" className={secondaryButton} onClick={() => setState({ kind: "idle" })}>
          Use a different email
        </button>
      </div>
    );
  }

  const pending = state.kind === "pending";
  return (
    <div className="flex flex-col gap-6">
      {callbackError && (
        <p role="alert" className="rounded-lg border border-red-400/40 bg-red-500/10 p-3 text-sm text-red-100">
          {callbackError}
        </p>
      )}

      <form onSubmit={onSubmit} className="flex flex-col gap-4">
        <div className="flex flex-col gap-2">
          <label htmlFor="email" className="text-sm font-medium">
            Email address
          </label>
          <input
            id="email"
            name="email"
            type="email"
            inputMode="email"
            autoComplete="email"
            autoCapitalize="none"
            spellCheck={false}
            required
            maxLength={254}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            aria-describedby="email-status"
            aria-invalid={(state.kind === "error" && state.invalidEmail) || undefined}
            className={textInput}
            placeholder="you@example.com"
          />
        </div>
        <button type="submit" className={primaryButton} disabled={pending} aria-disabled={pending}>
          {pending ? "Sending…" : "Email me a sign-in link"}
        </button>
        <p id="email-status" aria-live="polite" className="min-h-5 text-sm text-red-200">
          {state.kind === "error" ? state.message : ""}
        </p>
      </form>

      <div className="flex items-center gap-3 text-sm text-slate" aria-hidden="true">
        <span className="h-px flex-1 bg-slate/25" />
        or
        <span className="h-px flex-1 bg-slate/25" />
      </div>

      <a href={googleStartHref(next)} className={secondaryButton}>
        Continue with Google
      </a>

      <p className="text-center text-sm text-slate">
        No password needed. New here? Signing in creates your account.{" "}
        <Link href="/" className={textLink}>
          Back to home
        </Link>
      </p>
    </div>
  );
}
