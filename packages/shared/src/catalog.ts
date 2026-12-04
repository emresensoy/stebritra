import { z } from "zod";
import { PRICE_CURRENCIES, minorUnits, type PriceCurrency } from "./currencies.js";
import { MoneyFormatError, parseDecimal } from "./money.js";
import { SHIP_DAYS_DEFAULT, SHIP_DAYS_MAX, SHIP_DAYS_MIN } from "./orders.js";

export const CATEGORIES = [
  "electronics",
  "fashion",
  "home",
  "handmade",
  "collectibles",
  "books-media",
  "sports-outdoors",
  "other",
] as const;
export type Category = (typeof CATEGORIES)[number];

export const LISTING_VISIBILITY = ["public", "unlisted"] as const;
export const LISTING_STATUS = ["active", "paused", "soldOut", "hidden"] as const;

export const ListingInput = z
  .object({
    title: z.string().trim().min(3).max(120),
    description: z.string().trim().min(1).max(5000),
    category: z.enum(CATEGORIES),
    priceAmount: z.string().max(40),
    priceCurrency: z.enum(PRICE_CURRENCIES as [PriceCurrency, ...PriceCurrency[]]),
    stock: z.number().int().min(1).max(10_000),
    visibility: z.enum(LISTING_VISIBILITY).default("public"),
    shipFromCountry: z.string().regex(/^[A-Z]{2}$/, "ISO 3166-1 alpha-2"),
    shipDays: z.number().int().min(SHIP_DAYS_MIN).max(SHIP_DAYS_MAX).default(SHIP_DAYS_DEFAULT),
  })
  .strict()
  .superRefine((v, ctx) => {
    try {
      if (parseDecimal(v.priceAmount, minorUnits(v.priceCurrency)) <= 0n) {
        ctx.addIssue({ code: "custom", path: ["priceAmount"], message: "price must be positive" });
      }
    } catch (e) {
      if (!(e instanceof MoneyFormatError)) throw e;
      ctx.addIssue({ code: "custom", path: ["priceAmount"], message: e.message });
    }
  });
export type ListingInput = z.infer<typeof ListingInput>;
