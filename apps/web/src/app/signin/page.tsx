import type { Metadata } from "next";
import { Suspense } from "react";
import { AuthShell, LoadingText } from "@/components/auth-shell";
import { SignInForm } from "./signin-form";

export const metadata: Metadata = {
  title: "Sign in · Stebritra",
};

export default function SignInPage() {
  return (
    <AuthShell title="Sign in">
      <Suspense fallback={<LoadingText />}>
        <SignInForm />
      </Suspense>
    </AuthShell>
  );
}
