"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { CommandPalette } from "@/components/v1/shell/CommandPalette";
import {
  useV1Shell,
  V1ShellProvider,
  type V1ShellInitialData,
} from "@/components/v1/shell/V1ShellContext";
import {
  V1CalendarSkeleton,
  V1DashboardSkeleton,
  V1SettingsSkeleton,
  V1TablePageSkeleton,
} from "@/components/v1/ui/V1Skeleton";
import { buildWorkspacePath, type V1WorkspaceSection } from "@/lib/v1/i18n";

const MIN_SIDEBAR_WIDTH = 216;
const MAX_SIDEBAR_WIDTH = 280;
const DEFAULT_SIDEBAR_WIDTH = 240;

function NavIcon({ section }: { section: V1WorkspaceSection }) {
  switch (section) {
    case "summary":
      return (
        <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <rect x="3" y="3" width="6" height="6" rx="1.5" stroke="currentColor" strokeWidth="1.6" />
          <rect x="11" y="3" width="6" height="6" rx="1.5" stroke="currentColor" strokeWidth="1.6" />
          <rect x="3" y="11" width="6" height="6" rx="1.5" stroke="currentColor" strokeWidth="1.6" />
          <rect x="11" y="11" width="6" height="6" rx="1.5" stroke="currentColor" strokeWidth="1.6" />
        </svg>
      );
    case "planner":
      return (
        <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <rect x="3" y="4" width="14" height="12" rx="2" stroke="currentColor" strokeWidth="1.6" />
          <path d="M3 8.5h14M8 8.5V16" stroke="currentColor" strokeWidth="1.6" />
        </svg>
      );
    case "tasks":
      return (
        <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <path d="M4 6.5l1.8 1.8L8.8 5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M11 6.5h5M4 13.5h12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );
    case "calendar":
      return (
        <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <rect x="3" y="4.5" width="14" height="12.5" rx="2" stroke="currentColor" strokeWidth="1.6" />
          <path d="M6.5 2.5v3M13.5 2.5v3M3 8.5h14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );
    case "ideas":
      return (
        <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <path d="M10 3a4.5 4.5 0 0 0-2.6 8.15c.5.36.85.94.85 1.55v.8h3.5v-.8c0-.61.35-1.19.85-1.55A4.5 4.5 0 0 0 10 3Z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
          <path d="M8.2 16.5h3.6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );
    case "jobs":
      return (
        <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <rect x="3" y="6" width="14" height="10.5" rx="2" stroke="currentColor" strokeWidth="1.6" />
          <path d="M7 6V4.8A1.3 1.3 0 0 1 8.3 3.5h3.4A1.3 1.3 0 0 1 13 4.8V6M3 10.2h14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );
    case "items":
      return (
        <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <path d="M10 3 16.5 6.5v7L10 17l-6.5-3.5v-7L10 3Z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
          <path d="M10 10 16.5 6.5M10 10 3.5 6.5M10 10v7" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
        </svg>
      );
    case "expenses":
      return (
        <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <path d="M5 3.5h10v13l-2.2-1.4-2.8 1.4-2.8-1.4L5 16.5v-13Z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
          <path d="M7.5 7.5h5M7.5 10.8h3.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );
    case "finance":
      return (
        <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <rect x="3" y="5" width="14" height="10" rx="2" stroke="currentColor" strokeWidth="1.6" />
          <circle cx="10" cy="10" r="2.2" stroke="currentColor" strokeWidth="1.6" />
          <path d="M6 8v4M14 8v4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
      );
    case "settings":
      return (
        <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <circle cx="10" cy="10" r="2.75" stroke="currentColor" strokeWidth="1.6" />
          <path d="M10 3.2v1.6M10 15.2v1.6M3.2 10h1.6M15.2 10h1.6M5.2 5.2l1.1 1.1M13.7 13.7l1.1 1.1M14.8 5.2l-1.1 1.1M6.3 13.7l-1.1 1.1" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );
  }
}

function getInitials(label: string): string {
  const cleaned = label.trim();
  if (!cleaned) {
    return "G";
  }
  const parts = cleaned.split(/\s+/);
  if (parts.length >= 2) {
    return `${parts[0][0] ?? ""}${parts[1][0] ?? ""}`.toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}

function V1AppShellInner({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const {
    locale,
    messages,
    theme,
    workspace,
    workspaces,
    role,
    modules,
    flags,
    favourites,
    sidebarCollapsed,
    openCommandPalette,
    setTheme,
    switchLocale,
    setSidebarCollapsed,
    switchWorkspace,
    workspaceClearedEpoch,
  } = useV1Shell();

  const [sidebarWidth, setSidebarWidth] = useState(DEFAULT_SIDEBAR_WIDTH);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [tabletOverlayOpen, setTabletOverlayOpen] = useState(false);
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);
  const [resizing, setResizing] = useState(false);
  const [pendingNav, setPendingNav] = useState<{
    fromPath: string;
    section: V1WorkspaceSection;
  } | null>(null);
  const [prevPathname, setPrevPathname] = useState(pathname);
  if (pathname !== prevPathname) {
    setPrevPathname(pathname);
    if (pendingNav !== null) {
      setPendingNav(null);
    }
  }
  const pendingSection =
    pendingNav && pendingNav.fromPath === pathname ? pendingNav.section : null;

  const clearedEpochRef = useRef(workspaceClearedEpoch);
  useEffect(() => {
    if (workspaceClearedEpoch === clearedEpochRef.current) {
      return;
    }
    clearedEpochRef.current = workspaceClearedEpoch;
    const timer = window.setTimeout(() => {
      setSwitcherOpen(false);
      setTabletOverlayOpen(false);
      setMobileMoreOpen(false);
      setPendingNav(null);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [workspaceClearedEpoch]);

  useEffect(() => {
    const clearOnPopState = () => setPendingNav(null);
    window.addEventListener("popstate", clearOnPopState);
    return () => window.removeEventListener("popstate", clearOnPopState);
  }, []);

  useEffect(() => {
    if (!pendingNav) {
      return;
    }
    const timer = window.setTimeout(() => {
      setPendingNav(null);
    }, 12_000);
    return () => window.clearTimeout(timer);
  }, [pendingNav]);

  const switcherRef = useRef<HTMLDivElement | null>(null);
  const mobileMoreTriggerRef = useRef<HTMLButtonElement | null>(null);
  const mobileMoreSheetRef = useRef<HTMLDivElement | null>(null);
  const moreSheetHeadingId = useId();

  const activeSection = useMemo<V1WorkspaceSection>(() => {
    const seg = pathname.split("/").filter(Boolean).pop();
    if (
      seg === "summary" ||
      seg === "planner" ||
      seg === "tasks" ||
      seg === "calendar" ||
      seg === "ideas" ||
      seg === "jobs" ||
      seg === "items" ||
      seg === "expenses" ||
      seg === "finance" ||
      seg === "playground" ||
      seg === "settings"
    ) {
      return seg;
    }
    return "planner";
  }, [pathname]);

  const startPendingNav = useCallback(
    (
      e: React.MouseEvent<HTMLAnchorElement>,
      targetSection: V1WorkspaceSection
    ) => {
      if (
        targetSection === activeSection ||
        e.metaKey ||
        e.ctrlKey ||
        e.shiftKey ||
        e.altKey ||
        e.button !== 0
      ) {
        return;
      }
      setPendingNav({ fromPath: pathname, section: targetSection });
    },
    [activeSection, pathname]
  );

  const isFinancialStaff =
    role === "owner" || role === "manager" || role === "secretary";

  const navItems = useMemo(
    () =>
      [
        {
          section: "summary" as const,
          label: messages.nav.summary,
          visible: modules.summary !== false,
        },
        {
          section: "planner" as const,
          label: messages.nav.planner,
          visible: modules.planner !== false,
        },
        {
          section: "tasks" as const,
          label: messages.nav.tasks,
          visible: modules.tasks !== false,
        },
        {
          section: "calendar" as const,
          label: messages.nav.calendar,
          visible: modules.calendar !== false,
        },
        {
          section: "ideas" as const,
          label: messages.nav.ideas,
          visible: modules.ideas !== false && role !== "kol",
        },
        {
          section: "jobs" as const,
          label: messages.nav.jobs,
          visible: modules.jobs !== false && flags.jobs !== false,
        },
        {
          section: "items" as const,
          label: messages.nav.items,
          visible: modules.items !== false && flags.items !== false,
        },
        {
          section: "expenses" as const,
          label: messages.nav.expenses,
          visible:
            isFinancialStaff &&
            modules.expenses !== false &&
            flags.expenses !== false,
        },
        {
          section: "finance" as const,
          label: messages.nav.finance,
          visible:
            isFinancialStaff &&
            modules.finance !== false &&
            flags.finance !== false,
        },
        {
          section: "settings" as const,
          label: messages.nav.settings,
          visible: true,
        },
      ].filter((item) => item.visible),
    [messages.nav, modules, flags, role, isFinancialStaff]
  );

  // Cmd/Ctrl+B toggles desktop sidebar rail (ignored while IME composing).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) {
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "b") {
        event.preventDefault();
        void setSidebarCollapsed(!sidebarCollapsed);
      }
      if (event.key === "Escape") {
        if (switcherOpen) {
          setSwitcherOpen(false);
        }
        if (tabletOverlayOpen) {
          setTabletOverlayOpen(false);
        }
        if (mobileMoreOpen) {
          setMobileMoreOpen(false);
          mobileMoreTriggerRef.current?.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    sidebarCollapsed,
    setSidebarCollapsed,
    switcherOpen,
    tabletOverlayOpen,
    mobileMoreOpen,
  ]);

  useEffect(() => {
    if (!switcherOpen) {
      return;
    }
    const onClickOutside = (event: MouseEvent) => {
      if (
        switcherRef.current &&
        !switcherRef.current.contains(event.target as Node)
      ) {
        setSwitcherOpen(false);
      }
    };
    document.addEventListener("mousedown", onClickOutside);
    return () => document.removeEventListener("mousedown", onClickOutside);
  }, [switcherOpen]);

  useEffect(() => {
    if (!resizing) {
      return;
    }
    const onMove = (event: MouseEvent) => {
      const clamped = Math.min(
        MAX_SIDEBAR_WIDTH,
        Math.max(MIN_SIDEBAR_WIDTH, event.clientX)
      );
      setSidebarWidth(clamped);
    };
    const onUp = () => setResizing(false);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [resizing]);

  useEffect(() => {
    if (mobileMoreOpen) {
      requestAnimationFrame(() => {
        const firstFocusable = mobileMoreSheetRef.current?.querySelector<HTMLElement>(
          "button, a[href]"
        );
        firstFocusable?.focus();
      });
    }
  }, [mobileMoreOpen]);

  const effectiveThemeIsDark = theme === "dark";

  const renderNavList = (isRail: boolean, closeAfterNav?: () => void) => (
    <div className="space-y-5">
      <div>
        {!isRail && (
          <p className="mb-1.5 px-3 text-xs font-semibold text-[var(--v1-text-muted)]">
            {messages.nav.workspaceSection}
          </p>
        )}
        <ul className="space-y-1">
          {navItems.map((item) => {
            const href = buildWorkspacePath(locale, workspace.id, item.section);
            const active = activeSection === item.section;
            const isPendingItem = pendingSection === item.section;
            return (
              <li key={item.section} className="group relative">
                <Link
                  href={href}
                  aria-current={active ? "page" : undefined}
                  aria-label={isRail ? item.label : undefined}
                  data-v1-nav-pending={isPendingItem ? "true" : undefined}
                  onClick={(e) => {
                    startPendingNav(e, item.section);
                    closeAfterNav?.();
                  }}
                  className={`flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border text-sm transition-colors ${
                    isRail ? "justify-center px-0" : "gap-3 px-3"
                  } ${
                    active || isPendingItem
                      ? "border-[var(--v1-border)] bg-[var(--v1-active-pill)] font-semibold text-[var(--v1-text)]"
                      : "border-transparent text-[var(--v1-text-muted)] hover:bg-[var(--v1-hover-surface)] hover:text-[var(--v1-text)]"
                  }`}
                >
                  <NavIcon section={item.section} />
                  {!isRail && (
                    <>
                      <span className="truncate">{item.label}</span>
                      {active && (
                        <span
                          className="ml-auto inline-flex h-2 w-2 shrink-0 rounded-full bg-[var(--v1-accent)]"
                          aria-hidden="true"
                        />
                      )}
                      {active && (
                        <span className="sr-only">
                          {messages.nav.statusActiveDot}
                        </span>
                      )}
                    </>
                  )}
                </Link>
                {isRail && (
                  <span
                    role="tooltip"
                    className="pointer-events-none invisible absolute top-1/2 left-[calc(100%+8px)] z-40 -translate-y-1/2 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-surface-elevated)] px-2.5 py-1 text-xs font-medium whitespace-nowrap text-[var(--v1-text)] shadow-[var(--v1-shadow-card)] group-focus-within:visible group-hover:visible"
                  >
                    {item.label}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      </div>

      {favourites.length > 0 && (
        <div data-v1-favourites-section="true">
          {!isRail && (
            <p className="mb-1.5 px-3 text-xs font-semibold text-[var(--v1-text-muted)]">
              {messages.nav.favouritesSection}
            </p>
          )}
          <ul className="space-y-1">
            {favourites.map((fav) => {
              const baseHref = buildWorkspacePath(
                locale,
                workspace.id,
                fav.section
              );
              const href = fav.queryDetail
                ? `${baseHref}?detail=${encodeURIComponent(fav.queryDetail)}`
                : baseHref;
              const tagLabel =
                fav.targetType === "view"
                  ? messages.favourites.tagView
                  : fav.targetType === "job"
                    ? messages.favourites.tagJob
                    : messages.favourites.tagContent;
              return (
                <li
                  key={`${fav.targetType}:${fav.targetId}`}
                  className="group relative"
                >
                  <Link
                    href={href}
                    aria-label={isRail ? `${fav.title} (${tagLabel})` : undefined}
                    onClick={closeAfterNav}
                    className={`flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] text-sm text-[var(--v1-text)] transition-colors hover:bg-[var(--v1-hover-surface)] ${
                      isRail ? "justify-center px-0" : "gap-2.5 px-3"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-[var(--v1-border)] bg-[var(--v1-active-pill)] text-[11px] font-semibold text-[var(--v1-text)]"
                    >
                      {getInitials(fav.title)}
                    </span>
                    {!isRail && (
                      <>
                        <span className="min-w-0 flex-1 truncate">
                          {fav.title}
                        </span>
                        <span className="shrink-0 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] px-1.5 py-0.5 text-xs text-[var(--v1-text-muted)]">
                          {tagLabel}
                        </span>
                      </>
                    )}
                  </Link>
                  {isRail && (
                    <span
                      role="tooltip"
                      className="pointer-events-none invisible absolute top-1/2 left-[calc(100%+8px)] z-40 -translate-y-1/2 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] bg-[var(--v1-surface-elevated)] px-2.5 py-1 text-xs font-medium whitespace-nowrap text-[var(--v1-text)] shadow-[var(--v1-shadow-card)] group-focus-within:visible group-hover:visible"
                    >
                      {fav.title}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );

  const renderWorkspaceSwitcher = (compact: boolean) => (
    <div ref={switcherRef} className="relative">
      <button
        type="button"
        aria-expanded={switcherOpen}
        aria-label={messages.nav.switchWorkspace}
        data-v1-workspace-switcher="true"
        onClick={() => setSwitcherOpen((prev) => !prev)}
        className={`flex min-h-[44px] w-full items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] text-left text-sm font-semibold text-[var(--v1-text)] transition-colors hover:bg-[var(--v1-hover-surface)] ${
          compact ? "justify-center px-0" : "justify-between gap-2 px-3"
        }`}
      >
        <span className="inline-flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--v1-active-pill)] text-xs font-semibold text-[var(--v1-text)]"
          >
            {getInitials(workspace.name)}
          </span>
          {!compact && <span className="truncate">{workspace.name}</span>}
        </span>
        {!compact && (
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
            className="shrink-0 text-[var(--v1-text-muted)]"
          >
            <path
              d="M4.5 6.5L8 10l3.5-3.5"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        )}
      </button>

      {switcherOpen && (
        <div
          role="menu"
          className="absolute top-[calc(100%+6px)] left-0 z-40 w-[232px] rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface-elevated)] p-1.5 shadow-[var(--v1-shadow-drawer)]"
        >
          {workspaces.map((ws) => {
            const selected = ws.id === workspace.id;
            const kindBadge =
              ws.kind === "personal"
                ? messages.nav.personalBadge
                : messages.nav.teamBadge;
            return (
              <button
                key={ws.id}
                type="button"
                role="menuitem"
                onClick={() => {
                  setSwitcherOpen(false);
                  setTabletOverlayOpen(false);
                  switchWorkspace(
                    ws.id,
                    activeSection === "playground" ? "playground" : "planner"
                  );
                }}
                className={`flex min-h-[44px] w-full items-center justify-between gap-2 rounded-[var(--v1-radius-control)] px-2.5 text-left text-sm transition-colors ${
                  selected
                    ? "bg-[var(--v1-active-pill)] font-semibold text-[var(--v1-text)]"
                    : "text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
                }`}
              >
                <span className="truncate">{ws.name}</span>
                <span className="shrink-0 text-xs text-[var(--v1-text-muted)]">
                  {kindBadge}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );

  const mobileNavDestinations: Array<{
    key: string;
    label: string;
    section: V1WorkspaceSection;
  }> = [
    { key: "summary", label: messages.nav.mobileSummary, section: "summary" },
    { key: "work", label: messages.nav.mobileWork, section: "planner" },
    {
      key: "calendar",
      label: messages.nav.mobileCalendar,
      section: "calendar",
    },
  ];

  return (
    <div
      className="flex min-h-[100dvh] w-full bg-[var(--v1-bg)] text-[var(--v1-text)]"
      data-v1-shell="true"
      data-v1-workspace-id={workspace.id}
      data-v1-sidebar-collapsed={sidebarCollapsed ? "true" : "false"}
    >
      {pendingSection !== null && (
        <div
          role="progressbar"
          aria-label={messages.app.loading}
          data-v1-nav-progress="true"
          className="pointer-events-none fixed top-0 right-0 left-0 z-50 h-[2px] animate-pulse bg-[var(--v1-accent)] motion-reduce:animate-none"
        />
      )}
      <a
        href="#v1-main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-[var(--v1-radius-control)] focus:bg-[var(--v1-accent)] focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-[var(--v1-on-accent)]"
      >
        {messages.app.skipToContent}
      </a>

      {/* Tablet rail (768px-1023px): default 64px rail with overlay expand button */}
      <aside
        aria-label={messages.nav.workspaceSection}
        className="hidden w-16 shrink-0 flex-col border-r border-[var(--v1-border)] bg-[var(--v1-surface)] px-2 py-3 md:flex lg:hidden"
      >
        <div className="mb-4 flex flex-col items-center gap-2">
          <Link
            href={buildWorkspacePath(locale, workspace.id, "planner")}
            aria-label={messages.app.brand}
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--v1-radius-control)] text-base font-bold tracking-tight text-[var(--v1-text)]"
          >
            g<span className="text-[var(--v1-accent)]">Q</span>
          </Link>
          <button
            type="button"
            aria-expanded={tabletOverlayOpen}
            aria-label={messages.nav.expandSidebar}
            onClick={() => setTabletOverlayOpen(true)}
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
          >
            <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
              <path d="M4 6h12M4 10h12M4 14h12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </button>
        </div>
        <nav className="flex-1">{renderNavList(true)}</nav>
      </aside>

      {/* Tablet overlay sidebar */}
      {tabletOverlayOpen && (
        <div
          className="fixed inset-0 z-40 flex bg-[var(--v1-overlay)] lg:hidden"
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              setTabletOverlayOpen(false);
            }
          }}
        >
          <aside
            role="dialog"
            aria-modal="true"
            aria-label={messages.nav.workspaceSection}
            className="flex h-full w-[260px] flex-col border-r border-[var(--v1-border)] bg-[var(--v1-surface)] p-3 shadow-[var(--v1-shadow-drawer)]"
          >
            <div className="mb-3 flex items-center justify-between gap-2">
              <span className="text-lg font-semibold tracking-tight text-[var(--v1-text)]">
                grid<span className="text-[var(--v1-accent)]">Q</span>
              </span>
              <button
                type="button"
                aria-label={messages.nav.collapseSidebar}
                onClick={() => setTabletOverlayOpen(false)}
                className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                </svg>
              </button>
            </div>
            <div className="mb-4">{renderWorkspaceSwitcher(false)}</div>
            <nav className="flex-1 overflow-y-auto">
              {renderNavList(false, () => setTabletOverlayOpen(false))}
            </nav>
          </aside>
        </div>
      )}

      {/* Desktop sidebar (>=1024px): resizable 216-280px or 64px icon rail */}
      <aside
        aria-label={messages.nav.workspaceSection}
        data-v1-desktop-sidebar="true"
        style={{ width: sidebarCollapsed ? 64 : sidebarWidth }}
        className="relative hidden shrink-0 flex-col border-r border-[var(--v1-border)] bg-[var(--v1-surface)] py-3 lg:flex"
      >
        <div
          className={`mb-3 flex items-center ${
            sidebarCollapsed ? "flex-col gap-2 px-2" : "justify-between px-3"
          }`}
        >
          <Link
            href={buildWorkspacePath(locale, workspace.id, "planner")}
            className="inline-flex min-h-[44px] items-center text-lg font-semibold tracking-tight text-[var(--v1-text)]"
          >
            {sidebarCollapsed ? (
              <>
                g<span className="text-[var(--v1-accent)]">Q</span>
              </>
            ) : (
              <>
                grid<span className="text-[var(--v1-accent)]">Q</span>
              </>
            )}
          </Link>
          <button
            type="button"
            aria-expanded={!sidebarCollapsed}
            aria-label={
              sidebarCollapsed
                ? messages.nav.expandSidebar
                : messages.nav.collapseSidebar
            }
            data-v1-sidebar-toggle="true"
            onClick={() => void setSidebarCollapsed(!sidebarCollapsed)}
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] text-[var(--v1-text)] transition-colors hover:bg-[var(--v1-hover-surface)]"
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              {sidebarCollapsed ? (
                <path d="M6 3.5L10.5 8 6 12.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
              ) : (
                <path d="M10 3.5L5.5 8 10 12.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
              )}
            </svg>
          </button>
        </div>

        <div className={sidebarCollapsed ? "mb-4 px-2" : "mb-4 px-3"}>
          {renderWorkspaceSwitcher(sidebarCollapsed)}
        </div>

        <nav className={`flex-1 ${sidebarCollapsed ? "px-2" : "px-2"}`}>
          {renderNavList(sidebarCollapsed)}
        </nav>

        {!sidebarCollapsed && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={messages.nav.resizeSidebar}
            aria-valuemin={MIN_SIDEBAR_WIDTH}
            aria-valuemax={MAX_SIDEBAR_WIDTH}
            aria-valuenow={sidebarWidth}
            tabIndex={0}
            onMouseDown={() => setResizing(true)}
            onKeyDown={(event) => {
              if (event.key === "ArrowLeft") {
                event.preventDefault();
                setSidebarWidth((w) => Math.max(MIN_SIDEBAR_WIDTH, w - 8));
              } else if (event.key === "ArrowRight") {
                event.preventDefault();
                setSidebarWidth((w) => Math.min(MAX_SIDEBAR_WIDTH, w + 8));
              }
            }}
            className="absolute top-0 right-0 h-full w-1.5 cursor-col-resize hover:bg-[var(--v1-accent)]/30"
          />
        )}
      </aside>

      {/* Main column */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex h-14 shrink-0 items-center justify-between gap-2 border-b border-[var(--v1-border)] bg-[var(--v1-surface)] px-4 lg:px-6">
          <div className="flex min-w-0 items-center gap-2">
            <Link
              href={buildWorkspacePath(locale, workspace.id, "planner")}
              className="inline-flex min-h-[44px] min-w-[44px] items-center text-base font-semibold tracking-tight text-[var(--v1-text)] md:hidden"
            >
              grid<span className="text-[var(--v1-accent)]">Q</span>
            </Link>
            <button
              type="button"
              aria-label={messages.nav.searchTrigger}
              data-v1-command-trigger="true"
              onClick={(event) => openCommandPalette(event.currentTarget)}
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-2 rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-bg)] px-3 text-sm text-[var(--v1-text-muted)] transition-colors hover:bg-[var(--v1-hover-surface)] hover:text-[var(--v1-text)]"
            >
              <svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                <circle cx="9" cy="9" r="5.5" stroke="currentColor" strokeWidth="1.7" />
                <path d="M13.5 13.5L17 17" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
              </svg>
              <span className="hidden sm:inline">{messages.nav.searchTrigger}</span>
              <kbd className="hidden rounded border border-[var(--v1-border)] bg-[var(--v1-surface)] px-1.5 py-0.5 text-xs text-[var(--v1-text-muted)] md:inline">
                {messages.nav.searchShortcut}
              </kbd>
            </button>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <div
              role="group"
              aria-label={messages.nav.languageLabel}
              className="inline-flex items-center gap-1"
            >
              {(["th", "en"] as const).map((option) => {
                const active = locale === option;
                return (
                  <button
                    key={option}
                    type="button"
                    aria-pressed={active}
                    data-v1-locale-switch={option}
                    onClick={() => void switchLocale(option)}
                    className={`inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border px-2.5 text-sm font-semibold transition-colors ${
                      active
                        ? "border-[var(--v1-border-control)] bg-[var(--v1-active-pill)] text-[var(--v1-text)]"
                        : "border-transparent text-[var(--v1-text-muted)] hover:bg-[var(--v1-hover-surface)] hover:text-[var(--v1-text)]"
                    }`}
                  >
                    {option.toUpperCase()}
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              aria-pressed={effectiveThemeIsDark}
              aria-label={messages.nav.themeLabel}
              data-v1-theme-toggle="true"
              onClick={() =>
                void setTheme(effectiveThemeIsDark ? "light" : "dark")
              }
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-2.5 text-sm font-medium text-[var(--v1-text)] transition-colors hover:bg-[var(--v1-hover-surface)]"
            >
              {effectiveThemeIsDark
                ? messages.nav.themeLight
                : messages.nav.themeDark}
            </button>
          </div>
        </header>

        <main
          id="v1-main-content"
          className="min-w-0 flex-1 px-4 pt-4 pb-24 md:p-6"
        >
          {pendingSection ? (
            pendingSection === "summary" ? (
              <V1DashboardSkeleton label={messages.app.loading} />
            ) : pendingSection === "calendar" ? (
              <V1CalendarSkeleton label={messages.app.loading} />
            ) : pendingSection === "settings" ? (
              <V1SettingsSkeleton label={messages.app.loading} />
            ) : (
              <V1TablePageSkeleton label={messages.app.loading} />
            )
          ) : (
            children
          )}
        </main>
      </div>

      {/* Mobile bottom navigation (<768px): min 64px + safe-area */}
      <nav
        aria-label={messages.nav.workspaceSection}
        data-v1-mobile-nav="true"
        className="fixed right-0 bottom-0 left-0 z-30 flex min-h-[64px] items-stretch border-t border-[var(--v1-border)] bg-[var(--v1-surface)] pb-[env(safe-area-inset-bottom)] md:hidden"
      >
        {mobileNavDestinations.map((item) => {
          const href = buildWorkspacePath(locale, workspace.id, item.section);
          const active = activeSection === item.section;
          const isPendingItem = pendingSection === item.section;
          return (
            <Link
              key={item.key}
              href={href}
              aria-current={active ? "page" : undefined}
              onClick={(e) => {
                startPendingNav(e, item.section);
              }}
              className={`flex min-h-[56px] min-w-0 flex-1 flex-col items-center justify-center gap-0.5 px-1 text-xs transition-colors ${
                active || isPendingItem
                  ? "bg-[var(--v1-active-pill)] font-semibold text-[var(--v1-text)]"
                  : "text-[var(--v1-text-muted)] hover:bg-[var(--v1-hover-surface)]"
              }`}
            >
              <NavIcon section={item.section} />
              <span className="truncate">{item.label}</span>
            </Link>
          );
        })}

        <button
          ref={mobileMoreTriggerRef}
          type="button"
          aria-expanded={mobileMoreOpen}
          data-v1-mobile-more-trigger="true"
          onClick={() => setMobileMoreOpen(true)}
          className={`flex min-h-[56px] min-w-0 flex-1 flex-col items-center justify-center gap-0.5 px-1 text-xs transition-colors ${
            mobileMoreOpen ||
            activeSection === "tasks" ||
            activeSection === "ideas" ||
            activeSection === "jobs" ||
            activeSection === "items" ||
            activeSection === "expenses" ||
            activeSection === "finance" ||
            activeSection === "settings"
              ? "bg-[var(--v1-active-pill)] font-semibold text-[var(--v1-text)]"
              : "text-[var(--v1-text-muted)] hover:bg-[var(--v1-hover-surface)]"
          }`}
        >
          <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <circle cx="5" cy="10" r="1.6" fill="currentColor" />
            <circle cx="10" cy="10" r="1.6" fill="currentColor" />
            <circle cx="15" cy="10" r="1.6" fill="currentColor" />
          </svg>
          <span className="truncate">{messages.nav.mobileMore}</span>
        </button>
      </nav>

      {/* Mobile More sheet */}
      {mobileMoreOpen && (
        <div
          className="fixed inset-0 z-40 flex items-end bg-[var(--v1-overlay)] md:hidden"
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              setMobileMoreOpen(false);
              mobileMoreTriggerRef.current?.focus();
            }
          }}
        >
          <div
            ref={mobileMoreSheetRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={moreSheetHeadingId}
            className="max-h-[85dvh] w-full overflow-y-auto rounded-t-[var(--v1-radius-drawer)] border-t border-[var(--v1-border)] bg-[var(--v1-surface)] p-4 pb-[max(16px,env(safe-area-inset-bottom))] shadow-[var(--v1-shadow-drawer)]"
          >
            <div className="mb-3 flex items-center justify-between gap-2">
              <h2
                id={moreSheetHeadingId}
                className="text-base font-semibold text-[var(--v1-text)]"
              >
                {messages.nav.mobileMore}
              </h2>
              <button
                type="button"
                aria-label={messages.nav.closeMenu}
                onClick={() => {
                  setMobileMoreOpen(false);
                  mobileMoreTriggerRef.current?.focus();
                }}
                className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] text-[var(--v1-text)]"
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                </svg>
              </button>
            </div>

            <div className="mb-4">{renderWorkspaceSwitcher(false)}</div>

            {renderNavList(false, () => setMobileMoreOpen(false))}
          </div>
        </div>
      )}

      <CommandPalette key={workspace.id} />
    </div>
  );
}

export function V1AppShell({
  initial,
  children,
}: {
  initial: V1ShellInitialData;
  children: React.ReactNode;
}) {
  return (
    <V1ShellProvider
      key={`${initial.userId}:${initial.workspace.id}`}
      initial={initial}
    >
      <V1AppShellInner>{children}</V1AppShellInner>
    </V1ShellProvider>
  );
}
