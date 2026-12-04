// Order lifecycle (architecture §6.1) and deadlines (§6.3, D-010).

export const ORDER_STATES = [
  "PENDING_PAYMENT",
  "FUNDED",
  "SHIPPED",
  "COMPLETED",
  "DISPUTED",
  "RESOLVED",
  "CANCELLED",
] as const;
export type OrderState = (typeof ORDER_STATES)[number];

export const ORDER_TRANSITIONS: Readonly<Record<OrderState, readonly OrderState[]>> = {
  PENDING_PAYMENT: ["FUNDED", "CANCELLED"],
  FUNDED: ["SHIPPED", "DISPUTED"],
  SHIPPED: ["COMPLETED", "DISPUTED"],
  DISPUTED: ["RESOLVED"],
  COMPLETED: [],
  RESOLVED: [],
  CANCELLED: [],
};

export const TERMINAL_ORDER_STATES: readonly OrderState[] = ["COMPLETED", "RESOLVED", "CANCELLED"];

export function canTransition(from: OrderState, to: OrderState): boolean {
  return ORDER_TRANSITIONS[from].includes(to);
}

export const PAY_WINDOW_MS = 30 * 60 * 1000; // payBy = checkout + 30 min
export const SHIP_DAYS_MIN = 1;
export const SHIP_DAYS_MAX = 14;
export const SHIP_DAYS_DEFAULT = 5;
export const CONFIRM_WINDOW_MS = 14 * 24 * 60 * 60 * 1000; // confirmBy = shipped + 14 days
const DAY_MS = 24 * 60 * 60 * 1000;

export const payBy = (checkoutAt: Date) => new Date(checkoutAt.getTime() + PAY_WINDOW_MS);
export const shipBy = (fundedAt: Date, shipDays: number) => new Date(fundedAt.getTime() + shipDays * DAY_MS);
export const confirmBy = (shippedAt: Date) => new Date(shippedAt.getTime() + CONFIRM_WINDOW_MS);

/**
 * Who may open a dispute in a given state at a given time (§6.3: missed deadlines unlock the
 * dispute button for the waiting party; the arbiter decides, money never moves automatically).
 */
export function mayOpenDispute(
  role: "buyer" | "seller",
  state: OrderState,
  now: Date,
  deadlines: { shipBy?: Date | null; confirmBy?: Date | null },
): boolean {
  if (state === "FUNDED") return role === "buyer" && !!deadlines.shipBy && now > deadlines.shipBy;
  if (state === "SHIPPED") {
    if (role === "buyer") return true; // buyer reports a problem
    return !!deadlines.confirmBy && now > deadlines.confirmBy;
  }
  return false;
}
