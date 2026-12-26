"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useV1Shell } from "@/components/v1/shell/V1ShellContext";
import type { ScopedSearchResultDto } from "@/lib/v1/dal/search";
import { buildWorkspacePath, type V1WorkspaceSection } from "@/lib/v1/i18n";

interface PaletteItem {
  key: string;
  group: "navigate" | "result";
  title: string;
  meta: string | null;
  href: string;
}

type AccessState = "checking" | "verified" | "revoked" | "error";

export function CommandPalette() {
  const {
    workspace,
    commandPaletteOpen,
    openCommandPalette,
    closeCommandPalette,
  } = useV1Shell();

  const [queryState, setQueryState] = useState<{
    workspaceId: string;
    value: string;
  }>({
    workspaceId: workspace.id,
    value: "",
  });

  const query =
    queryState.workspaceId === workspace.id ? queryState.value : "";

  const setQuery = useCallback(
    (nextValue: string) => {
      setQueryState({ workspaceId: workspace.id, value: nextValue });
    },
    [workspace.id]
  );

  // Global Cmd/Ctrl+K shortcut; ignored during Thai/CJK IME composition.
  useEffect(() => {
    const onGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) {
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (commandPaletteOpen) {
          closeCommandPalette();
        } else {
          openCommandPalette();
        }
      }
    };
    window.addEventListener("keydown", onGlobalKeyDown);
    return () => window.removeEventListener("keydown", onGlobalKeyDown);
  }, [commandPaletteOpen, openCommandPalette, closeCommandPalette]);

  if (!commandPaletteOpen) {
    return null;
  }

  return (
    <CommandPaletteDialog
      key={workspace.id}
      query={query}
      onQueryChange={setQuery}
    />
  );
}

function CommandPaletteDialog({
  query,
  onQueryChange,
}: {
  query: string;
  onQueryChange: (nextValue: string) => void;
}) {
  const router = useRouter();
  const {
    locale,
    messages,
    workspace,
    role,
    modules,
    flags,
    closeCommandPalette,
    clearWorkspaceClientState,
  } = useV1Shell();

  const dialogId = useId();
  const inputId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const activeWorkspaceIdRef = useRef(workspace.id);
  const revalidateAbortRef = useRef<AbortController | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);

  const [accessState, setAccessState] = useState<AccessState>("checking");
  const [results, setResults] = useState<ScopedSearchResultDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorRequestId, setErrorRequestId] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    activeWorkspaceIdRef.current = workspace.id;
  }, [workspace.id]);

  // Focus input when palette mounts.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  // Revalidate workspace membership/context immediately on every open (SEC08).
  // Never display unverified cached search results before access is confirmed.
  useEffect(() => {
    const requestWorkspaceId = workspace.id;
    const controller = new AbortController();
    revalidateAbortRef.current = controller;

    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(requestWorkspaceId)}/context`,
          {
            method: "GET",
            cache: "no-store",
            credentials: "same-origin",
            signal: controller.signal,
          }
        );

        if (cancelled || activeWorkspaceIdRef.current !== requestWorkspaceId) {
          return;
        }

        if (res.status === 401 || res.status === 403 || res.status === 404) {
          clearWorkspaceClientState(requestWorkspaceId);
          setResults([]);
          setAccessState("revoked");
          const errPayload = (await res.json().catch(() => null)) as {
            requestId?: string;
          } | null;
          setErrorMessage(messages.command.accessRevoked);
          setErrorRequestId(errPayload?.requestId ?? null);
          return;
        }

        if (!res.ok) {
          setResults([]);
          setAccessState("error");
          const errPayload = (await res.json().catch(() => null)) as {
            requestId?: string;
          } | null;
          setErrorMessage(messages.command.searchError);
          setErrorRequestId(errPayload?.requestId ?? null);
          return;
        }

        setAccessState("verified");
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        if (!cancelled && activeWorkspaceIdRef.current === requestWorkspaceId) {
          setResults([]);
          setAccessState("error");
          setErrorMessage(messages.command.searchError);
        }
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
      if (revalidateAbortRef.current === controller) {
        revalidateAbortRef.current = null;
      }
    };
  }, [
    workspace.id,
    messages.command.accessRevoked,
    messages.command.searchError,
    clearWorkspaceClientState,
  ]);

  // Debounced scoped search (250ms) with AbortController, no-store, and revocation cleanup.
  useEffect(() => {
    if (accessState !== "verified") {
      searchAbortRef.current?.abort();
      return;
    }

    const trimmed = query.trim();
    if (trimmed.length === 0) {
      searchAbortRef.current?.abort();
      return;
    }

    const requestWorkspaceId = workspace.id;
    const timer = window.setTimeout(async () => {
      searchAbortRef.current?.abort();
      const controller = new AbortController();
      searchAbortRef.current = controller;

      // Never display optimistic cached results before live /search verifies
      // current assignments, module toggles, and KV flags (T-024 / SEC08).
      setResults([]);
      setLoading(true);
      setErrorMessage(null);
      setErrorRequestId(null);

      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(requestWorkspaceId)}/search?q=${encodeURIComponent(trimmed)}&limit=20`,
          {
            method: "GET",
            cache: "no-store",
            credentials: "same-origin",
            signal: controller.signal,
          }
        );

        if (activeWorkspaceIdRef.current !== requestWorkspaceId) {
          return;
        }

        if (res.status === 401 || res.status === 403 || res.status === 404) {
          clearWorkspaceClientState(requestWorkspaceId);
          setResults([]);
          setAccessState("revoked");
          const errPayload = (await res.json().catch(() => null)) as {
            requestId?: string;
          } | null;
          setErrorMessage(messages.command.accessRevoked);
          setErrorRequestId(errPayload?.requestId ?? null);
          return;
        }

        if (!res.ok) {
          setResults([]);
          const errPayload = (await res.json().catch(() => null)) as {
            requestId?: string;
          } | null;
          setErrorMessage(messages.command.searchError);
          setErrorRequestId(errPayload?.requestId ?? null);
          return;
        }

        const data = (await res.json()) as {
          ok?: boolean;
          workspaceId?: string;
          items?: ScopedSearchResultDto[];
        };

        if (
          activeWorkspaceIdRef.current !== requestWorkspaceId ||
          data.workspaceId !== requestWorkspaceId
        ) {
          return;
        }

        const nextItems = Array.isArray(data.items) ? data.items : [];
        setResults(nextItems);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        if (activeWorkspaceIdRef.current === requestWorkspaceId) {
          setResults([]);
          setErrorMessage(messages.command.searchError);
        }
      } finally {
        if (activeWorkspaceIdRef.current === requestWorkspaceId) {
          setLoading(false);
        }
      }
    }, 250);

    return () => {
      window.clearTimeout(timer);
      searchAbortRef.current?.abort();
    };
  }, [
    accessState,
    query,
    workspace.id,
    messages.command.accessRevoked,
    messages.command.searchError,
    clearWorkspaceClientState,
  ]);

  const isFinancialStaff =
    role === "owner" || role === "manager" || role === "secretary";

  const navDestinations = useMemo<PaletteItem[]>(() => {
    const candidates: Array<{
      section: V1WorkspaceSection;
      label: string;
      enabled: boolean;
    }> = [
      {
        section: "summary",
        label: messages.nav.summary,
        enabled: modules.summary !== false,
      },
      {
        section: "planner",
        label: messages.nav.planner,
        enabled: modules.planner !== false,
      },
      {
        section: "tasks",
        label: messages.nav.tasks,
        enabled: modules.tasks !== false,
      },
      {
        section: "calendar",
        label: messages.nav.calendar,
        enabled: modules.calendar !== false,
      },
      {
        section: "ideas",
        label: messages.nav.ideas,
        enabled: modules.ideas !== false && role !== "kol",
      },
      {
        section: "jobs",
        label: messages.nav.jobs,
        enabled: modules.jobs !== false && flags.jobs !== false,
      },
      {
        section: "items",
        label: messages.nav.items,
        enabled: modules.items !== false && flags.items !== false,
      },
      {
        section: "expenses",
        label: messages.nav.expenses,
        enabled:
          isFinancialStaff &&
          modules.expenses !== false &&
          flags.expenses !== false,
      },
      {
        section: "finance",
        label: messages.nav.finance,
        enabled:
          isFinancialStaff &&
          modules.finance !== false &&
          flags.finance !== false,
      },
      {
        section: "settings",
        label: messages.nav.settings,
        enabled: true,
      },
    ];

    const normalized = query.trim().toLowerCase();
    return candidates
      .filter((item) => item.enabled)
      .filter(
        (item) =>
          normalized.length === 0 ||
          item.label.toLowerCase().includes(normalized) ||
          item.section.includes(normalized)
      )
      .map((item) => ({
        key: `nav:${item.section}`,
        group: "navigate" as const,
        title: item.label,
        meta: null,
        href: buildWorkspacePath(locale, workspace.id, item.section),
      }));
  }, [locale, messages.nav, modules, flags, query, role, isFinancialStaff, workspace.id]);

  const resultItems = useMemo<PaletteItem[]>(() => {
    if (accessState !== "verified") {
      return [];
    }
    const typeLabelMap: Record<ScopedSearchResultDto["entityType"], string> = {
      content: messages.command.typeContent,
      task: messages.command.typeTask,
      job: messages.command.typeJob,
      item: messages.command.typeItem,
      expense: messages.command.typeExpense,
      finance: messages.command.typeFinance,
    };

    return results.map((item) => {
      const baseHref = buildWorkspacePath(locale, workspace.id, item.section);
      const href = item.queryDetail
        ? `${baseHref}?detail=${encodeURIComponent(item.queryDetail)}`
        : baseHref;
      return {
        key: `res:${item.entityType}:${item.id}`,
        group: "result" as const,
        title: item.title,
        meta: item.code
          ? `${typeLabelMap[item.entityType]} · ${item.code}`
          : typeLabelMap[item.entityType],
        href,
      };
    });
  }, [accessState, locale, messages.command, results, workspace.id]);

  const allItems = useMemo(
    () => [...navDestinations, ...resultItems],
    [navDestinations, resultItems]
  );

  const boundedActiveIndex =
    allItems.length > 0 ? Math.min(activeIndex, allItems.length - 1) : 0;

  const selectItem = useCallback(
    (item: PaletteItem) => {
      closeCommandPalette();
      router.push(item.href);
    },
    [closeCommandPalette, router]
  );

  const handleDialogKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
      return;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      closeCommandPalette();
      return;
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (allItems.length > 0) {
        setActiveIndex((prev) => (prev + 1) % allItems.length);
      }
      return;
    }

    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (allItems.length > 0) {
        setActiveIndex((prev) => (prev - 1 + allItems.length) % allItems.length);
      }
      return;
    }

    if (event.key === "Enter" && allItems.length > 0) {
      const selected = allItems[boundedActiveIndex] ?? allItems[0];
      if (selected) {
        event.preventDefault();
        selectItem(selected);
      }
      return;
    }

    if (event.key === "Tab" && dialogRef.current) {
      const focusables = Array.from(
        dialogRef.current.querySelectorAll<HTMLElement>(
          'input:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      );
      if (focusables.length === 0) {
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  };

  const isSearchingOrChecking = loading || accessState === "checking";

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-[var(--v1-overlay)] px-4 pt-16 sm:pt-24"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          closeCommandPalette();
        }
      }}
    >
      <div
        ref={dialogRef}
        id={dialogId}
        role="dialog"
        aria-modal="true"
        aria-label={messages.command.dialogLabel}
        data-v1-command-palette="true"
        data-v1-command-access={accessState}
        onKeyDown={handleDialogKeyDown}
        className="w-full max-w-[560px] overflow-hidden rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface-elevated)] text-[var(--v1-text)] shadow-[var(--v1-shadow-drawer)]"
      >
        <div className="flex items-center gap-2 border-b border-[var(--v1-border)] px-3 py-2">
          <label htmlFor={inputId} className="sr-only">
            {messages.command.dialogLabel}
          </label>
          <input
            ref={inputRef}
            id={inputId}
            type="search"
            value={query}
            onChange={(event) => {
              const nextValue = event.target.value;
              onQueryChange(nextValue);
              setActiveIndex(0);
              searchAbortRef.current?.abort();
              setResults([]);
              if (nextValue.trim().length === 0) {
                setLoading(false);
                if (accessState !== "revoked") {
                  setErrorMessage(null);
                  setErrorRequestId(null);
                }
              }
            }}
            placeholder={messages.command.placeholder}
            autoComplete="off"
            aria-autocomplete="list"
            className="min-h-[44px] w-full bg-transparent px-2 text-base text-[var(--v1-text)] placeholder:text-[var(--v1-text-muted)]"
          />
          <button
            type="button"
            onClick={closeCommandPalette}
            className="inline-flex min-h-[44px] shrink-0 items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-3 text-sm font-medium text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
          >
            {messages.app.close}
          </button>
        </div>

        <div className="max-h-[60dvh] overflow-y-auto p-2" role="listbox">
          {errorMessage && (
            <div
              role="alert"
              data-v1-command-error="true"
              className="mb-2 rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3 py-2 text-sm text-[var(--v1-danger)]"
            >
              <p>{errorMessage}</p>
              {errorRequestId && (
                <p className="mt-1 text-xs">
                  {messages.app.requestRef}: {errorRequestId}
                </p>
              )}
            </div>
          )}

          {navDestinations.length > 0 && (
            <div className="mb-2">
              <p className="px-2.5 py-1 text-xs font-semibold text-[var(--v1-text-muted)]">
                {messages.command.navigateGroup}
              </p>
              {navDestinations.map((item, idx) => {
                const isActive = idx === boundedActiveIndex;
                return (
                  <button
                    key={item.key}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => selectItem(item)}
                    className={`flex min-h-[44px] w-full items-center justify-between rounded-[var(--v1-radius-control)] px-3 text-left text-sm transition-colors ${
                      isActive
                        ? "bg-[var(--v1-active-pill)] font-semibold text-[var(--v1-text)]"
                        : "text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                    }`}
                  >
                    <span>{item.title}</span>
                  </button>
                );
              })}
            </div>
          )}

          <div>
            <p className="px-2.5 py-1 text-xs font-semibold text-[var(--v1-text-muted)]">
              {messages.command.resultsGroup}
            </p>
            {isSearchingOrChecking && (
              <p className="px-3 py-2 text-sm text-[var(--v1-text-muted)]">
                {messages.command.searching}
              </p>
            )}
            {!isSearchingOrChecking &&
              accessState === "verified" &&
              query.trim().length === 0 && (
                <p className="px-3 py-2 text-sm text-[var(--v1-text-muted)]">
                  {messages.command.emptyHint}
                </p>
              )}
            {!isSearchingOrChecking &&
              accessState === "verified" &&
              query.trim().length > 0 &&
              resultItems.length === 0 &&
              !errorMessage && (
                <p className="px-3 py-2 text-sm text-[var(--v1-text-muted)]">
                  {messages.command.noResults}
                </p>
              )}
            {resultItems.map((item, resultIdx) => {
              const globalIdx = navDestinations.length + resultIdx;
              const isActive = globalIdx === boundedActiveIndex;
              return (
                <button
                  key={item.key}
                  type="button"
                  role="option"
                  aria-selected={isActive}
                  data-v1-search-result="true"
                  onMouseEnter={() => setActiveIndex(globalIdx)}
                  onClick={() => selectItem(item)}
                  className={`flex min-h-[44px] w-full items-center justify-between gap-3 rounded-[var(--v1-radius-control)] px-3 text-left text-sm transition-colors ${
                    isActive
                      ? "bg-[var(--v1-active-pill)] font-semibold text-[var(--v1-text)]"
                      : "text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                  }`}
                >
                  <span className="truncate">{item.title}</span>
                  {item.meta && (
                    <span className="shrink-0 text-xs text-[var(--v1-text-muted)]">
                      {item.meta}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
