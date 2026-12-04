import Link from "next/link";
import { SiteHeader } from "@/components/site-header";
import { textLink } from "@/components/ui";

export default function Home() {
  return (
    <>
      <SiteHeader />
      <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col items-start gap-6 px-6 py-16 sm:py-24">
        <h1 className="text-3xl font-extrabold tracking-tight sm:text-4xl">
          Wallets for machines. <span className="text-teal">The device signs, the owner sets the limits.</span>
        </h1>
        <p className="text-slate">
          A gateway pays its own costs in USDC from a Soroban smart wallet, signed by its secure element.
          Payments over the owner&apos;s limits or to unknown payees are rejected on-chain. Testnet preview.
        </p>
        <Link href="/panel" className={textLink}>
          Open the owner panel
        </Link>
      </main>
    </>
  );
}
