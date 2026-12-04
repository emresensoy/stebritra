import { PRICE_CURRENCIES } from "@stebritra/shared";
import { SiteHeader } from "@/components/site-header";

// Placeholder home page until the marketplace screens land.
export default function Home() {
  return (
    <>
      <SiteHeader />
      <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col items-start gap-6 px-6 py-16 sm:py-24">
        <h1 className="text-3xl font-extrabold tracking-tight sm:text-4xl">
          Buy and sell safely. <span className="text-teal">Payment waits in escrow</span> until delivery.
        </h1>
        <p className="text-slate">
          Testnet preview. Prices in {PRICE_CURRENCIES.length} currencies, settled in USDC on Stellar.
        </p>
      </main>
    </>
  );
}
