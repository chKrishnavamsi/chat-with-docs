'use client';

import { useEffect, useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/** A modal dialog, open for as long as it is rendered. The browser traps focus and handles Escape. */
export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useEffect(() => {
    const dialog = ref.current!;
    const before = document.activeElement as HTMLElement | null;
    dialog.showModal();
    return () => {
      dialog.close();
      before?.focus();
    };
  }, []);
  // On the body, so that it shows even when the pane that asked is the hidden one on a phone.
  return createPortal(
    <dialog
      ref={ref}
      aria-labelledby={heading}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      className="border-line w-[min(26rem,calc(100vw-2rem))] rounded-2xl border p-5 shadow-xl"
    >
      <h2 id={heading} className="mb-2 text-base font-semibold">
        {title}
      </h2>
      {children}
    </dialog>,
    document.body,
  );
}
