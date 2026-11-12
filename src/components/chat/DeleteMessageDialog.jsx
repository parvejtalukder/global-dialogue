"use client";

import { useEffect } from "react";
import { LoaderCircle, Trash2, X } from "lucide-react";
import { DELETED_MESSAGE_PLACEHOLDER } from "@/lib/shared/messages";

// Confirmation before the destructive action. Deleting a message cannot be undone from
// the UI, so the dialog names the CONSEQUENCE (both sides see the placeholder) instead
// of asking a bare "Are you sure?". Escape / backdrop click cancel, but never while the
// request is in flight - the user must not be able to close a dialog that is still busy.
const DeleteMessageDialog = ({ open, busy = false, onCancel, onConfirm }) => {
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event) => {
      if (event.key === "Escape" && !busy) onCancel?.();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, busy, onCancel]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onCancel?.();
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-message-title"
        className="w-full max-w-sm rounded-2xl border border-slate-200 bg-white p-5 text-slate-800 shadow-2xl"
      >
        <header className="relative pr-8">
          <div className="mb-3 flex size-12 items-center justify-center rounded-xl bg-red-50 text-red-600">
            <Trash2 className="size-6" />
          </div>

          <h2 id="delete-message-title" className="text-lg font-semibold">
            Delete this message?
          </h2>

          <p className="mt-1 text-sm text-slate-500">
            {`You and the recipient will both see "${DELETED_MESSAGE_PLACEHOLDER}" in its
            place. This cannot be undone.`}
          </p>

          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            aria-label="Close delete confirmation"
            className="absolute right-0 top-0 rounded-lg p-2 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <X className="size-5" />
          </button>
        </header>

        <footer className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Cancel
          </button>

          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            className="flex items-center gap-2 rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy && <LoaderCircle className="size-4 animate-spin" />}
            Delete
          </button>
        </footer>
      </section>
    </div>
  );
};

export default DeleteMessageDialog;
