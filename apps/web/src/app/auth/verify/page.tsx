import type { Metadata } from "next";
import { Suspense } from "react";
import { AuthShell, LoadingText } from "@/components/auth-shell";
import { VerifyCard } from "./verify-card";

// The URL of this page holds the sign-in token: no Referer to anyone (next.config.ts also sends
// the Referrer-Policy header), no indexing, and no third-party resources on the page.
export const metadata: Metadata = {
  title: "Confirm sign-in · SteBriTra",
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

export default function VerifyPage() {
  return (
    <AuthShell title="Confirm sign-in">
      <Suspense fallback={<LoadingText />}>
        <VerifyCard />
      </Suspense>
    </AuthShell>
  );
}
