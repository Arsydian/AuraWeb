/**
 * Sheets and confirmations, built on the native <dialog> element: it traps
 * focus, closes on Escape and is announced as a dialog by screen readers.
 * Styled as a bottom sheet on phones and a centered glass card on wider
 * screens (see dialog.sheet in styles.css).
 */
import type { ComponentChildren } from "preact";
import { useEffect, useId, useRef, useState } from "preact/hooks";
import { Icon } from "./icons";
import { InlineError } from "./ui";

interface SheetProps {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ComponentChildren;
}

/** A modal sheet. Clicking the dimmed backdrop or pressing Escape closes it. */
export function Sheet({ open, onClose, title, children }: SheetProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal?.();
    else if (!open && dialog.open) dialog.close?.();
  }, [open]);

  return (
    <dialog
      ref={ref}
      class="sheet"
      aria-labelledby={titleId}
      onClose={onClose}
      // The dialog element itself only receives clicks on its backdrop
      // (the inner div covers the whole card).
      onClick={(event) => event.target === ref.current && onClose()}
    >
      {open && (
        <div class="flex max-h-[85dvh] flex-col">
          <div class="flex items-center justify-between gap-4 px-6 pb-2 pt-5">
            <h2 id={titleId} class="title-md">
              {title}
            </h2>
            <button type="button" class="btn-icon -mr-2" onClick={onClose} aria-label="Close">
              <Icon name="close" />
            </button>
          </div>
          <div class="overflow-y-auto px-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-2">{children}</div>
        </div>
      )}
    </dialog>
  );
}

interface ConfirmProps {
  open: boolean;
  onClose: () => void;
  title: string;
  /** Text of the confirming button, e.g. "Sign out device". */
  confirmLabel: string;
  /** Called on confirm; the sheet closes when it resolves, or shows the error. */
  onConfirm: () => Promise<unknown> | void;
  destructive?: boolean;
  children?: ComponentChildren;
}

/** "Are you sure?" with a busy state and inline error. */
export function Confirm({ open, onClose, title, confirmLabel, onConfirm, destructive, children }: ConfirmProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (open) setError(null);
  }, [open]);

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      onClose();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet open={open} onClose={onClose} title={title}>
      <div class="flex flex-col gap-5">
        {children && <div class="text-dim">{children}</div>}
        <InlineError error={error} />
        <div class="flex flex-wrap justify-end gap-3">
          <button type="button" class="btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            class={destructive ? "btn-glow text-error [--accent-a:var(--color-pink)]" : "btn-glow"}
            onClick={confirm}
            disabled={busy}
          >
            {busy ? "Working…" : confirmLabel}
          </button>
        </div>
      </div>
    </Sheet>
  );
}
