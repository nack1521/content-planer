"use client";

import { usePathname, useRouter } from "next/navigation";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { EffectiveFlags } from "@/lib/v1/dal/flags";
import type {
  ReauthorizedFavouriteDto,
  V1Theme,
} from "@/lib/v1/dal/preferences";
import type { ModuleKey, WorkspaceRole } from "@/lib/v1/dal/scope";
import type { ScopedSearchResultDto } from "@/lib/v1/dal/search";
import {
  buildWorkspacePath,
  getV1Messages,
  replaceLocaleInV1Path,
  type V1Locale,
  type V1Messages,
  type V1WorkspaceSection,
} from "@/lib/v1/i18n";
import type { WorkspaceSummaryDto } from "@/lib/v1/services/tenancy";
import {
  buildDraftStorageKey,
  purgeAllDraftKeys,
  purgeForeignUserDraftKeys,
  readUserWorkspaceDrafts,
  writeUserWorkspaceDrafts,
} from "@/lib/v1/shell/draft-storage";

export interface V1ContentDraft {
  title: string;
  objective?: string;
  platforms?: string[];
  format?: string;
  goal?: string;
  contentType?: string;
  mediaKind?: string;
  pillarId?: string;
  progress?: number;
  notes: string;
  status: string;
  publishDate: string;
  publishTimeKnown?: boolean;
  publishTime?: string;
  productReceivedDate?: string;
  acceptedDate?: string;
  shootDate?: string;
  editDate?: string;
  hook?: string;
  productionDetail?: string;
  caption?: string;
  cta?: string;
  hashtagsText?: string;
  links?: Array<{
    linkType: "idea_source" | "asset" | "published" | "note";
    platform: string;
    url: string;
    label: string;
  }>;
  updatedAt: number;
}

export interface V1ShellInitialData {
  locale: V1Locale;
  theme: V1Theme;
  userId: string;
  user: {
    displayName: string;
    email: string;
  };
  workspace: {
    id: string;
    kind: "personal" | "team";
    name: string;
    timezone: string;
    currency: string;
  };
  workspaces: WorkspaceSummaryDto[];
  role: WorkspaceRole;
  modules: Record<ModuleKey, boolean>;
  flags: EffectiveFlags;
  favourites: ReauthorizedFavouriteDto[];
  sidebarCollapsed: boolean;
}

interface SearchCacheEntry {
  userId: string;
  workspaceId: string;
  query: string;
  items: ScopedSearchResultDto[];
}

interface V1ShellContextValue {
  locale: V1Locale;
  messages: V1Messages;
  theme: V1Theme;
  userId: string;
  user: V1ShellInitialData["user"];
  workspace: V1ShellInitialData["workspace"];
  workspaces: WorkspaceSummaryDto[];
  role: WorkspaceRole;
  modules: Record<ModuleKey, boolean>;
  flags: EffectiveFlags;
  favourites: ReauthorizedFavouriteDto[];
  sidebarCollapsed: boolean;
  commandPaletteOpen: boolean;
  commandPaletteTriggerRef: React.MutableRefObject<HTMLElement | null>;
  openCommandPalette: (triggerEl?: HTMLElement | null) => void;
  closeCommandPalette: () => void;
  setTheme: (nextTheme: V1Theme) => Promise<boolean>;
  switchLocale: (nextLocale: V1Locale) => Promise<boolean>;
  setSidebarCollapsed: (nextCollapsed: boolean) => Promise<boolean>;
  switchWorkspace: (
    nextWorkspaceId: string,
    section?: V1WorkspaceSection
  ) => void;
  clearWorkspaceClientState: (targetWorkspaceId?: string) => void;
  clearAllClientSessionState: () => void;
  readSearchCache: (query: string) => ScopedSearchResultDto[] | null;
  writeSearchCache: (query: string, items: ScopedSearchResultDto[]) => void;
  getDraft: (draftKey: string) => V1ContentDraft | null;
  setDraft: (draftKey: string, draft: V1ContentDraft) => void;
  clearDraft: (draftKey: string) => void;
  hasAnyDraft: boolean;
}

const V1ShellContext = createContext<V1ShellContextValue | null>(null);

function readDraftsFromBrowserStorage(
  userId: string,
  workspaceId: string
): Record<string, V1ContentDraft> {
  if (typeof window === "undefined") {
    return {};
  }
  try {
    return readUserWorkspaceDrafts<V1ContentDraft>(
      window.sessionStorage,
      userId,
      workspaceId
    );
  } catch {
    return {};
  }
}

function writeDraftsToBrowserStorage(
  userId: string,
  workspaceId: string,
  drafts: Record<string, V1ContentDraft>
): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    writeUserWorkspaceDrafts(window.sessionStorage, userId, workspaceId, drafts);
  } catch {
    // Ignore storage quota errors in private browsing modes.
  }
}

export function V1ShellProvider({
  initial,
  children,
}: {
  initial: V1ShellInitialData;
  children: React.ReactNode;
}) {
  const router = useRouter();
  const pathname = usePathname();

  const [themeOverride, setThemeOverride] = useState<{
    base: V1Theme;
    value: V1Theme;
  } | null>(null);
  const theme =
    themeOverride && themeOverride.base === initial.theme
      ? themeOverride.value
      : initial.theme;

  const [sidebarCollapsed, setSidebarCollapsedState] = useState<boolean>(
    initial.sidebarCollapsed
  );
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, V1ContentDraft>>(() => {
    if (typeof window !== "undefined") {
      try {
        purgeForeignUserDraftKeys(window.sessionStorage, initial.userId);
      } catch {
        // Ignore storage errors.
      }
    }
    return readDraftsFromBrowserStorage(initial.userId, initial.workspace.id);
  });

  const initialDocLangRef = useRef("th");
  const initialThemeRef = useRef("light");
  const commandPaletteTriggerRef = useRef<HTMLElement | null>(null);
  const searchCacheRef = useRef<SearchCacheEntry | null>(null);

  // Purge drafts belonging to any other user (and legacy unscoped keys) and reset in-memory search cache on mount or user change.
  useEffect(() => {
    searchCacheRef.current = null;
    try {
      purgeForeignUserDraftKeys(window.sessionStorage, initial.userId);
    } catch {
      // Ignore storage errors.
    }
  }, [initial.userId]);

  // Sync <html lang> and [data-v1-root][data-v1-theme] cleanly, restoring on unmount.
  useEffect(() => {
    initialDocLangRef.current = document.documentElement.lang || "th";
    const rootEl = document.querySelector<HTMLElement>("[data-v1-root]");
    initialThemeRef.current =
      rootEl?.getAttribute("data-v1-theme") || "light";

    return () => {
      document.documentElement.lang = initialDocLangRef.current;
      const cleanupRoot = document.querySelector<HTMLElement>("[data-v1-root]");
      if (cleanupRoot) {
        cleanupRoot.setAttribute("data-v1-theme", initialThemeRef.current);
      }
    };
  }, []);

  useEffect(() => {
    document.documentElement.lang = initial.locale;
  }, [initial.locale]);

  useEffect(() => {
    const rootEl = document.querySelector<HTMLElement>("[data-v1-root]");
    if (rootEl) {
      rootEl.setAttribute("data-v1-theme", theme);
    }
  }, [theme]);

  const clearWorkspaceClientState = useCallback(
    (targetWorkspaceId?: string) => {
      const wsId = targetWorkspaceId ?? initial.workspace.id;
      searchCacheRef.current = null;
      if (typeof window !== "undefined") {
        try {
          window.sessionStorage.removeItem(
            buildDraftStorageKey(initial.userId, wsId)
          );
        } catch {
          // ignore
        }
      }
      if (wsId === initial.workspace.id) {
        setDrafts({});
      }
    },
    [initial.userId, initial.workspace.id]
  );

  const clearAllClientSessionState = useCallback(() => {
    searchCacheRef.current = null;
    if (typeof window !== "undefined") {
      try {
        purgeAllDraftKeys(window.sessionStorage);
      } catch {
        // ignore
      }
    }
    setDrafts({});
  }, []);

  const setTheme = useCallback(
    async (nextTheme: V1Theme): Promise<boolean> => {
      setThemeOverride({ base: initial.theme, value: nextTheme });
      try {
        const res = await fetch("/api/v1/preferences", {
          method: "PATCH",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ theme: nextTheme }),
        });
        return res.ok;
      } catch {
        return false;
      }
    },
    [initial.theme]
  );

  const switchLocale = useCallback(
    async (nextLocale: V1Locale): Promise<boolean> => {
      if (nextLocale === initial.locale) {
        return true;
      }
      writeDraftsToBrowserStorage(initial.userId, initial.workspace.id, drafts);
      const queryStr =
        typeof window !== "undefined"
          ? window.location.search.replace(/^\?/, "")
          : "";
      const nextUrl = replaceLocaleInV1Path(pathname, nextLocale, queryStr);

      let persisted = true;
      try {
        const res = await fetch("/api/v1/preferences", {
          method: "PATCH",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ locale: nextLocale }),
        });
        persisted = res.ok;
      } catch {
        persisted = false;
      }

      router.push(nextUrl);
      return persisted;
    },
    [
      drafts,
      initial.locale,
      initial.userId,
      initial.workspace.id,
      pathname,
      router,
    ]
  );

  const setSidebarCollapsed = useCallback(
    async (nextCollapsed: boolean): Promise<boolean> => {
      setSidebarCollapsedState(nextCollapsed);
      try {
        const res = await fetch(
          `/api/v1/workspaces/${encodeURIComponent(initial.workspace.id)}/preferences`,
          {
            method: "PATCH",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sidebarCollapsed: nextCollapsed }),
          }
        );
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          clearWorkspaceClientState(initial.workspace.id);
        }
        return res.ok;
      } catch {
        return false;
      }
    },
    [clearWorkspaceClientState, initial.workspace.id]
  );

  const switchWorkspace = useCallback(
    (nextWorkspaceId: string, section: V1WorkspaceSection = "planner") => {
      if (nextWorkspaceId === initial.workspace.id) {
        return;
      }
      clearWorkspaceClientState(initial.workspace.id);
      router.push(buildWorkspacePath(initial.locale, nextWorkspaceId, section));
    },
    [clearWorkspaceClientState, initial.locale, initial.workspace.id, router]
  );

  const openCommandPalette = useCallback((triggerEl?: HTMLElement | null) => {
    if (triggerEl) {
      commandPaletteTriggerRef.current = triggerEl;
    } else if (document.activeElement instanceof HTMLElement) {
      commandPaletteTriggerRef.current = document.activeElement;
    }
    setCommandPaletteOpen(true);
  }, []);

  const closeCommandPalette = useCallback(() => {
    setCommandPaletteOpen(false);
    const trigger = commandPaletteTriggerRef.current;
    window.setTimeout(() => {
      if (trigger && trigger.isConnected) {
        trigger.focus();
        return;
      }
      const fallback = document.querySelector<HTMLElement>(
        '[data-v1-command-trigger="true"]'
      );
      fallback?.focus();
    }, 0);
  }, []);

  const readSearchCache = useCallback(
    (query: string): ScopedSearchResultDto[] | null => {
      const entry = searchCacheRef.current;
      if (
        entry &&
        entry.userId === initial.userId &&
        entry.workspaceId === initial.workspace.id &&
        entry.query === query
      ) {
        return entry.items;
      }
      return null;
    },
    [initial.userId, initial.workspace.id]
  );

  const writeSearchCache = useCallback(
    (query: string, items: ScopedSearchResultDto[]) => {
      searchCacheRef.current = {
        userId: initial.userId,
        workspaceId: initial.workspace.id,
        query,
        items,
      };
    },
    [initial.userId, initial.workspace.id]
  );

  const getDraft = useCallback(
    (draftKey: string): V1ContentDraft | null => drafts[draftKey] ?? null,
    [drafts]
  );

  const setDraft = useCallback(
    (draftKey: string, draft: V1ContentDraft) => {
      setDrafts((prev) => {
        const next = { ...prev, [draftKey]: draft };
        writeDraftsToBrowserStorage(initial.userId, initial.workspace.id, next);
        return next;
      });
    },
    [initial.userId, initial.workspace.id]
  );

  const clearDraft = useCallback(
    (draftKey: string) => {
      setDrafts((prev) => {
        if (!(draftKey in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[draftKey];
        writeDraftsToBrowserStorage(initial.userId, initial.workspace.id, next);
        return next;
      });
    },
    [initial.userId, initial.workspace.id]
  );

  const messages = useMemo(
    () => getV1Messages(initial.locale),
    [initial.locale]
  );

  const value = useMemo<V1ShellContextValue>(
    () => ({
      locale: initial.locale,
      messages,
      theme,
      userId: initial.userId,
      user: initial.user,
      workspace: initial.workspace,
      workspaces: initial.workspaces,
      role: initial.role,
      modules: initial.modules,
      flags: initial.flags,
      favourites: initial.favourites,
      sidebarCollapsed,
      commandPaletteOpen,
      commandPaletteTriggerRef,
      openCommandPalette,
      closeCommandPalette,
      setTheme,
      switchLocale,
      setSidebarCollapsed,
      switchWorkspace,
      clearWorkspaceClientState,
      clearAllClientSessionState,
      readSearchCache,
      writeSearchCache,
      getDraft,
      setDraft,
      clearDraft,
      hasAnyDraft: Object.keys(drafts).length > 0,
    }),
    [
      initial.locale,
      messages,
      theme,
      initial.userId,
      initial.user,
      initial.workspace,
      initial.workspaces,
      initial.role,
      initial.modules,
      initial.flags,
      initial.favourites,
      sidebarCollapsed,
      commandPaletteOpen,
      openCommandPalette,
      closeCommandPalette,
      setTheme,
      switchLocale,
      setSidebarCollapsed,
      switchWorkspace,
      clearWorkspaceClientState,
      clearAllClientSessionState,
      readSearchCache,
      writeSearchCache,
      getDraft,
      setDraft,
      clearDraft,
      drafts,
    ]
  );

  return (
    <V1ShellContext.Provider value={value}>{children}</V1ShellContext.Provider>
  );
}

export function useOptionalV1Shell(): V1ShellContextValue | null {
  return useContext(V1ShellContext);
}

export function useV1Shell(): V1ShellContextValue {
  const ctx = useContext(V1ShellContext);
  if (!ctx) {
    throw new Error("useV1Shell must be used inside V1ShellProvider");
  }
  return ctx;
}
