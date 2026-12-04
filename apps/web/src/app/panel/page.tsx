import type { Metadata } from "next";
import { OwnerPanel } from "@/components/panel/owner-panel";
import { SiteHeader } from "@/components/site-header";

export const metadata: Metadata = {
  title: "Owner panel · Stebritra",
  description: "Set the spending limits of your machines' wallets on Stellar.",
};

export default function PanelPage() {
  return (
    <>
      <SiteHeader />
      <OwnerPanel />
    </>
  );
}
