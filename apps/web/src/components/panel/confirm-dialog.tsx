"use client";

import { useEffect, useId, useRef } from "react";
import { smallButton } from "@/components/ui";

/**
 * Modal confirmation on the native <dialog> (focus is trapped and Escape closes it). Focus starts on
 * "Cancel", so Enter does not confirm a destructive action by accident.
 */
export function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  children: React.ReactNode;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const bodyId = useId();

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      onCancel={(e) => {
        e.preventDefault();
        onCancel();
      }}
      className="m-auto w-[min(28rem,calc(100%-2rem))] rounded-2xl border border-slate/30 bg-navy-2 p-6 text-white shadow-2xl backdrop:bg-black/60"
    >
      <h2 id={titleId} className="mb-3 text-lg font-bold">
        {title}
      </h2>
      <div id={bodyId} className="mb-6 space-y-2 text-sm text-slate">
        {children}
      </div>
      <div className="flex flex-wrap justify-end gap-3">
        <button type="button" autoFocus className={`${smallButton} border border-slate/40 px-4 py-2`} onClick={onCancel}>
          Cancel
        </button>
        <button
          type="button"
          className="rounded-md bg-red-500 px-4 py-2 text-sm font-semibold text-white hover:bg-red-400 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal"
          onClick={onConfirm}
        >
          {confirmLabel}
        </button>
      </div>
    </dialog>
  );
}
