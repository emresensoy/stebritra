import Image from "next/image";
import { PRICE_CURRENCIES } from "@stebritra/shared";

// Placeholder home page until the marketplace screens land.
export default function Home() {
  return (
    <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col items-start gap-6 px-6 py-24">
      <Image src="/logo.svg" alt="Stebritra" width={180} height={48} priority />
      <h1 className="text-3xl font-semibold tracking-tight">
        Buy and sell safely. Payment waits in escrow until delivery.
      </h1>
      <p className="text-zinc-600 dark:text-zinc-400">
        Testnet preview. Prices in {PRICE_CURRENCIES.length} currencies, settled in USDC on Stellar.
      </p>
    </main>
  );
}
