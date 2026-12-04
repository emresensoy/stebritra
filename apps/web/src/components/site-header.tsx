"use client";

import Image from "next/image";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { smallButton, textLink } from "@/components/ui";
import { apiGet, apiPost, type PublicUser } from "@/lib/api";

type Session =
  | { kind: "loading" }
  | { kind: "anonymous" }
  | { kind: "signed-in"; user: PublicUser };

/** Top bar: signed-in state from /api/auth/me, sign-out actions, or a sign-in link. */
export function SiteHeader() {
  const [session, setSession] = useState<Session>({ kind: "loading" });
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState("");
  const [focusSignIn, setFocusSignIn] = useState(false);
  const signInLink = useRef<HTMLAnchorElement>(null);

  // After sign-out the focused button disappears: put focus on the "Sign in" link instead.
  useEffect(() => {
    if (focusSignIn && session.kind === "anonymous") {
      signInLink.current?.focus();
      setFocusSignIn(false);
    }
  }, [focusSignIn, session.kind]);

  useEffect(() => {
    let cancelled = false;
    void apiGet<{ user: PublicUser }>("/auth/me").then((res) => {
      if (cancelled) return;
      // 401 means no session; on other failures show the sign-in link rather than nothing.
      setSession(res.ok ? { kind: "signed-in", user: res.data.user } : { kind: "anonymous" });
    });
    return () => {
      cancelled = true;
    };
  }, []);

  async function signOut(everywhere: boolean) {
    if (pending) return;
    setPending(true);
    setStatus("");
    const res = await apiPost<{ revoked: number }>(everywhere ? "/auth/logout-all" : "/auth/logout");
    setPending(false);
    // 401 on logout-all: the session is already gone, which is what the user wanted.
    if (res.ok || res.status === 401) {
      setSession({ kind: "anonymous" });
      setFocusSignIn(true);
      setStatus(everywhere ? "Signed out on all devices." : "Signed out.");
    } else {
      setStatus("Sign-out failed. Try again.");
    }
  }

  return (
    <header className="border-b border-slate/15">
      <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
        <Link
          href="/"
          className="rounded-sm focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-teal"
        >
          <Image src="/logo.svg" alt="Stebritra home" width={113} height={40} priority />
        </Link>
        <nav aria-label="Main" className="mr-auto text-sm">
          <Link href="/panel" className={textLink}>
            Panel
          </Link>
        </nav>
        <nav aria-label="Account" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
          {session.kind === "loading" && <span className="text-slate">…</span>}
          {session.kind === "anonymous" && (
            <Link ref={signInLink} href="/signin" className={textLink}>
              Sign in
            </Link>
          )}
          {session.kind === "signed-in" && (
            <>
              <span className="max-w-48 truncate font-medium" title={session.user.email}>
                {session.user.displayName || session.user.email}
              </span>
              <button type="button" className={smallButton} disabled={pending} onClick={() => signOut(false)}>
                Sign out
              </button>
              <button type="button" className={smallButton} disabled={pending} onClick={() => signOut(true)}>
                Sign out of all devices
              </button>
            </>
          )}
        </nav>
      </div>
      <p aria-live="polite" className="sr-only">
        {status}
      </p>
    </header>
  );
}
