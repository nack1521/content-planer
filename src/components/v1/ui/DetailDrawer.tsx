"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { V1Messages } from "@/lib/v1/i18n";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container) {
    return [];
  }
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.hasAttribute("disabled") && el.offsetParent !== null
  );
}

export interface V1DetailDrawerProps {
  open: boolean;
  title: string;
  subtitle?: string;
  isDirty: boolean;
  onClose: () => void;
  onDiscardAndClose: () => void;
  returnFocusToRef?: React.RefObject<HTMLElement | null>;
  messages: V1Messages;
  footer?:
    | React.ReactNode
    | ((helpers: { requestClose: () => void }) => React.ReactNode);
  children: React.ReactNode;
}

export function V1DetailDrawer({
  open,
  title,
  subtitle,
  isDirty,
  onClose,
  onDiscardAndClose,
  returnFocusToRef,
  messages,
  footer,
  children,
}: V1DetailDrawerProps) {
  const headingId = useId();
  const dirtyHeadingId = useId();
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const dirtyDialogRef = useRef<HTMLDivElement | null>(null);
  const previousActiveRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  const [viewportBottomInset, setViewportBottomInset] = useState(0);

  const restoreFocus = useCallback(() => {
    const target = returnFocusToRef?.current ?? previousActiveRef.current;
    if (target && typeof target.focus === "function" && target.isConnected) {
      requestAnimationFrame(() => {
        target.focus();
      });
    }
  }, [returnFocusToRef]);

  useEffect(() => {
    if (wasOpenRef.current && !open) {
      restoreFocus();
    }
    wasOpenRef.current = open;
  }, [open, restoreFocus]);

  const requestClose = useCallback(() => {
    if (isDirty) {
      setConfirmDiscardOpen(true);
      return;
    }
    onClose();
    restoreFocus();
  }, [isDirty, onClose, restoreFocus]);

  const requestCloseFromFooter = useCallback(() => {
    if (isDirty) {
      setConfirmDiscardOpen(true);
      return;
    }
    onClose();
  }, [isDirty, onClose]);

  const confirmDiscard = useCallback(() => {
    setConfirmDiscardOpen(false);
    onDiscardAndClose();
    restoreFocus();
  }, [onDiscardAndClose, restoreFocus]);

  useEffect(() => {
    if (!open) {
      return;
    }
    previousActiveRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

    const frame = requestAnimationFrame(() => {
      const focusables = getFocusableElements(drawerRef.current);
      if (focusables.length > 0) {
        focusables[0].focus();
      } else {
        drawerRef.current?.focus();
      }
    });

    return () => {
      cancelAnimationFrame(frame);
    };
  }, [open]);

  useEffect(() => {
    if (!open || !confirmDiscardOpen) {
      return;
    }
    const frame = requestAnimationFrame(() => {
      const focusables = getFocusableElements(dirtyDialogRef.current);
      if (focusables.length > 0) {
        focusables[0].focus();
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [open, confirmDiscardOpen]);

  // Adjust mobile bottom-sheet inset when on-screen keyboard shrinks visualViewport.
  useEffect(() => {
    if (!open || typeof window === "undefined" || !window.visualViewport) {
      return;
    }
    const vv = window.visualViewport;
    const handleViewport = () => {
      const keyboardHeight = Math.max(
        0,
        window.innerHeight - vv.height - vv.offsetTop
      );
      setViewportBottomInset(keyboardHeight);
    };
    handleViewport();
    vv.addEventListener("resize", handleViewport);
    vv.addEventListener("scroll", handleViewport);
    return () => {
      vv.removeEventListener("resize", handleViewport);
      vv.removeEventListener("scroll", handleViewport);
      setViewportBottomInset(0);
    };
  }, [open]);

  useEffect(() => {
    if (!open) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) {
        return;
      }

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (confirmDiscardOpen) {
          setConfirmDiscardOpen(false);
          const focusables = getFocusableElements(drawerRef.current);
          focusables[0]?.focus();
        } else {
          requestClose();
        }
        return;
      }

      if (event.key === "Tab") {
        const container = confirmDiscardOpen
          ? dirtyDialogRef.current
          : drawerRef.current;
        const focusables = getFocusableElements(container);
        if (focusables.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;

        if (event.shiftKey) {
          if (!active || active === first || !container?.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !container?.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [open, confirmDiscardOpen, requestClose]);

  if (!open) {
    return null;
  }

  return (
    <div
      className="fixed inset-0 z-40 flex items-end justify-end md:items-stretch"
      data-v1-drawer-backdrop="true"
    >
      <div
        className="fixed inset-0 bg-[var(--v1-overlay)]"
        aria-hidden="true"
        onClick={requestClose}
      />

      <div
        ref={drawerRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        tabIndex={-1}
        data-v1-detail-drawer="true"
        data-v1-drawer-dirty={isDirty ? "true" : "false"}
        style={
          viewportBottomInset > 0
            ? { paddingBottom: `${viewportBottomInset}px` }
            : undefined
        }
        className="relative z-10 flex max-h-[90dvh] w-full flex-col rounded-t-[var(--v1-radius-drawer)] border-t border-[var(--v1-border)] bg-[var(--v1-surface)] text-[var(--v1-text)] shadow-[var(--v1-shadow-drawer)] md:h-full md:max-h-none md:w-[480px] md:max-w-[calc(100vw-80px)] md:rounded-t-none md:rounded-l-[var(--v1-radius-drawer)] md:border-t-0 md:border-l"
        onFocus={(event) => {
          const target = event.target;
          if (
            target instanceof HTMLInputElement ||
            target instanceof HTMLTextAreaElement ||
            target instanceof HTMLSelectElement
          ) {
            target.scrollIntoView({ block: "nearest" });
          }
        }}
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-[var(--v1-border)] px-5 py-4">
          <div className="min-w-0">
            <h2
              id={headingId}
              className="truncate text-lg leading-7 font-semibold text-[var(--v1-text)]"
            >
              {title}
            </h2>
            {subtitle && (
              <p className="mt-0.5 truncate text-sm text-[var(--v1-text-muted)]">
                {subtitle}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={requestClose}
            aria-label={messages.drawer.closeLabel}
            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] text-[var(--v1-text)] transition-colors hover:bg-[var(--v1-hover-surface)] active:bg-[var(--v1-active-pill)]"
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 20 20"
              fill="none"
              aria-hidden="true"
            >
              <path
                d="M5 5l10 10M15 5L5 15"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4">
          {children}
        </div>

        {footer && (
          <div className="shrink-0 border-t border-[var(--v1-border)] bg-[var(--v1-surface)] px-5 pt-3 pb-[max(12px,env(safe-area-inset-bottom))]">
            {typeof footer === "function"
              ? footer({ requestClose: requestCloseFromFooter })
              : footer}
          </div>
        )}
      </div>

      {confirmDiscardOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--v1-overlay)] p-4"
          data-v1-dirty-dialog="true"
        >
          <div
            ref={dirtyDialogRef}
            role="alertdialog"
            aria-modal="true"
            aria-labelledby={dirtyHeadingId}
            className="w-full max-w-[380px] rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface-elevated)] p-5 shadow-[var(--v1-shadow-drawer)]"
          >
            <h3
              id={dirtyHeadingId}
              className="text-base leading-6 font-semibold text-[var(--v1-text)]"
            >
              {messages.drawer.dirtyTitle}
            </h3>
            <p className="mt-2 text-sm leading-5 text-[var(--v1-text-muted)]">
              {messages.drawer.dirtyBody}
            </p>
            <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <button
                type="button"
                onClick={() => {
                  setConfirmDiscardOpen(false);
                  const focusables = getFocusableElements(drawerRef.current);
                  focusables[0]?.focus();
                }}
                className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-4 text-sm font-medium text-[var(--v1-text)] transition-colors hover:bg-[var(--v1-hover-surface)]"
              >
                {messages.drawer.dirtyKeep}
              </button>
              <button
                type="button"
                onClick={confirmDiscard}
                className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-4 text-sm font-semibold text-[var(--v1-danger)] transition-colors hover:opacity-90"
              >
                {messages.drawer.dirtyDiscard}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
