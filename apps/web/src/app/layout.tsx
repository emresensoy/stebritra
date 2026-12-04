import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Stebritra",
  description: "Wallets for machines: device wallets on Stellar with owner-set spending limits.",
};

export const viewport: Viewport = {
  themeColor: "#101D2D",
  colorScheme: "dark",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className="h-full antialiased">
      <body className="flex min-h-full flex-col">{children}</body>
    </html>
  );
}
