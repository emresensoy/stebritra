// Shared Tailwind class strings (no UI kit). Focus rings are always visible for keyboard users.

const focusRing =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal";

export const primaryButton =
  "inline-flex w-full items-center justify-center rounded-lg bg-teal px-4 py-3 font-semibold text-navy " +
  "transition-colors hover:bg-teal/85 disabled:cursor-not-allowed disabled:opacity-60 " +
  focusRing;

export const secondaryButton =
  "inline-flex w-full items-center justify-center gap-2 rounded-lg border border-slate/40 px-4 py-3 font-semibold " +
  "text-white transition-colors hover:border-teal hover:text-teal aria-disabled:pointer-events-none " +
  "aria-disabled:opacity-60 disabled:cursor-not-allowed disabled:opacity-60 " +
  focusRing;

export const textInput =
  "w-full rounded-lg border border-slate/40 bg-navy px-3 py-3 text-white placeholder:text-slate/70 " +
  "focus:border-teal focus:outline-2 focus:outline-offset-0 focus:outline-teal";

export const textLink = "font-medium text-teal underline-offset-4 hover:underline " + focusRing + " rounded-sm";

export const smallButton =
  "rounded-md px-2 py-1 text-sm text-slate transition-colors hover:text-teal disabled:cursor-not-allowed " +
  "disabled:opacity-60 " +
  focusRing;
