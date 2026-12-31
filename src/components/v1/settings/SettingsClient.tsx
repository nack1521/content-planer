"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { useV1Shell } from "@/components/v1/shell/V1ShellContext";
import { isWorkspaceAccessLossStatus } from "@/lib/v1/shell/workspace-cache";
import {
  MODULE_KEYS,
  TEMPLATE_AUDIENCES,
  TEMPLATE_MODULES,
  V1_PLATFORMS,
  type ModuleKey,
  type TemplateAudience,
  type TemplateModuleKey,
  type V1Platform,
  type V1Theme,
} from "@/lib/v1/dal/constants";
import {
  PILLAR_COLOR_TOKENS,
  type PillarColorToken,
} from "@/lib/v1/dal/validation";
import type { StakeholderDto } from "@/lib/v1/dal/stakeholders";
import type { TemplateDto } from "@/lib/v1/dal/views-templates";
import type {
  ContentPillarDto,
  PendingInviteItemDto,
  WorkspaceMemberItemDto,
} from "@/lib/v1/dal/workspace-settings";
import type { V1Locale } from "@/lib/v1/i18n";
import { createIdempotencyKeyManager } from "@/lib/v1/ui/idempotency";

interface SettingsClientProps {
  initialDefaultPlatforms: V1Platform[];
  initialWorkspaceVersion: number;
  initialPillars: ContentPillarDto[];
  initialTemplates: TemplateDto[];
  initialMembers: WorkspaceMemberItemDto[];
  initialPendingInvites: PendingInviteItemDto[];
  initialStakeholders: StakeholderDto[];
}

export function SettingsClient({
  initialDefaultPlatforms,
  initialWorkspaceVersion,
  initialPillars,
  initialTemplates,
  initialMembers,
  initialPendingInvites,
  initialStakeholders,
}: SettingsClientProps) {
  const router = useRouter();
  const {
    locale,
    messages,
    theme,
    userId,
    user,
    workspace,
    role,
    modules,
    sidebarCollapsed,
    setTheme,
    switchLocale,
    setSidebarCollapsed,
    clearWorkspaceClientState,
    clearAllClientSessionState,
    workspaceClearedEpoch,
  } = useV1Shell();

  const isOwner = role === "owner";
  const canManageTeamMeta = role === "owner" || role === "manager";
  const canManageStakeholders =
    role === "owner" || role === "manager" || role === "secretary";
  const isTeam = workspace.kind === "team";

  const localeSelectId = useId();
  const themeSelectId = useId();
  const sidebarCheckboxId = useId();
  const wsNameId = useId();
  const stkNameId = useId();
  const stkRoleId = useId();
  const stkNoteId = useId();

  // Personal UI prefs
  const [selectedLocale, setSelectedLocale] = useState<V1Locale>(locale);
  const [selectedTheme, setSelectedTheme] = useState<V1Theme>(theme);
  const [defaultPlatforms, setDefaultPlatforms] = useState<V1Platform[]>(
    initialDefaultPlatforms
  );
  const [selectedCollapsed, setSelectedCollapsed] =
    useState<boolean>(sidebarCollapsed);
  const [savingPrefs, setSavingPrefs] = useState(false);

  // Workspace settings (Owner)
  const [wsName, setWsName] = useState(workspace.name);
  const [wsVersion, setWsVersion] = useState(initialWorkspaceVersion);
  const [wsModules, setWsModules] = useState<Record<ModuleKey, boolean>>(modules);
  const [savingWs, setSavingWs] = useState(false);

  // Content Pillars
  const [pillars, setPillars] = useState<ContentPillarDto[]>(initialPillars);
  const [pillarTh, setPillarTh] = useState("");
  const [pillarEn, setPillarEn] = useState("");
  const [pillarColor, setPillarColor] = useState<PillarColorToken>("blue");

  // Templates
  const [templates, setTemplates] = useState<TemplateDto[]>(initialTemplates);
  const [tplName, setTplName] = useState("");
  const [tplModule, setTplModule] = useState<TemplateModuleKey>("content");
  const [tplAudience, setTplAudience] = useState<TemplateAudience>("creator");
  const [tplPrefix, setTplPrefix] = useState("");

  // Team members & invites
  const [members, setMembers] = useState<WorkspaceMemberItemDto[]>(initialMembers);
  const [pendingInvites, setPendingInvites] =
    useState<PendingInviteItemDto[]>(initialPendingInvites);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<
    "manager" | "secretary" | "kol" | "viewer"
  >("kol");

  // Workspace Stakeholders (Personal & Team)
  const [stakeholders, setStakeholders] =
    useState<StakeholderDto[]>(initialStakeholders);
  const [showArchivedStakeholders, setShowArchivedStakeholders] =
    useState(false);
  const [stkName, setStkName] = useState("");
  const [stkRoleLabel, setStkRoleLabel] = useState("");
  const [stkNote, setStkNote] = useState("");
  const [editingStkId, setEditingStkId] = useState<string | null>(null);
  const [editStkName, setEditStkName] = useState("");
  const [editStkRole, setEditStkRole] = useState("");
  const [editStkNote, setEditStkNote] = useState("");
  const [stkBusy, setStkBusy] = useState(false);
  const [stakeholderFeedback, setStakeholderFeedback] = useState<{
    kind: "success" | "error";
    text: string;
  } | null>(null);
  useEffect(() => {
    if (!stakeholderFeedback) return;
    const button = document.querySelector("[data-v1-stakeholder-add-btn]");
    const nav = document.querySelector("[data-v1-mobile-nav]");
    if (!button || !nav || !nav.getClientRects().length) return;
    const rect = button.getBoundingClientRect();
    const bottom = nav.getBoundingClientRect().top;
    if (rect.top >= 0 && rect.bottom > bottom - 8) {
      button.scrollIntoView({ block: "center", behavior: "instant" });
    }
  }, [stakeholderFeedback]);

  const [idemManager] = useState(() => createIdempotencyKeyManager());

  const [signingOut, setSigningOut] = useState(false);
  const [feedback, setFeedback] = useState<{
    kind: "success" | "error";
    text: string;
  } | null>(null);
  const clearedEpochRef = useRef(workspaceClearedEpoch);

  useEffect(() => {
    if (workspaceClearedEpoch === clearedEpochRef.current) {
      return;
    }
    clearedEpochRef.current = workspaceClearedEpoch;
    setWsName("");
    setPillars([]);
    setPillarTh("");
    setPillarEn("");
    setTemplates([]);
    setTplName("");
    setTplPrefix("");
    setMembers([]);
    setPendingInvites([]);
    setInviteEmail("");
    setStakeholders([]);
    setStkName("");
    setStkRoleLabel("");
    setStkNote("");
    setEditingStkId(null);
    setEditStkName("");
    setEditStkRole("");
    setEditStkNote("");
  }, [workspaceClearedEpoch]);

  const handleWorkspaceAccessLoss = (status: number): boolean => {
    if (!isWorkspaceAccessLossStatus(status)) {
      return false;
    }
    clearWorkspaceClientState();
    setWsName("");
    setPillars([]);
    setPillarTh("");
    setPillarEn("");
    setTemplates([]);
    setTplName("");
    setTplPrefix("");
    setMembers([]);
    setPendingInvites([]);
    setInviteEmail("");
    setStakeholders([]);
    setStkName("");
    setStkRoleLabel("");
    setStkNote("");
    setEditingStkId(null);
    setEditStkName("");
    setEditStkRole("");
    setEditStkNote("");
    setFeedback({ kind: "error", text: messages.settings.saveError });
    return true;
  };

  const toggleDefaultPlatform = (pl: V1Platform) => {
    setDefaultPlatforms((prev) =>
      prev.includes(pl) ? prev.filter((p) => p !== pl) : [...prev, pl]
    );
  };

  async function handleSavePersonal(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (savingPrefs) return;
    setSavingPrefs(true);
    setFeedback(null);
    try {
      const prefRes = await fetch("/api/v1/preferences", {
        method: "PATCH",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          theme: selectedTheme,
          locale: selectedLocale,
          defaultPlatforms,
        }),
      });
      await setTheme(selectedTheme);
      const sidebarOk = await setSidebarCollapsed(selectedCollapsed);
      const localeOk =
        selectedLocale !== locale
          ? await switchLocale(selectedLocale)
          : true;

      if (prefRes.ok && sidebarOk && localeOk) {
        setFeedback({ kind: "success", text: messages.settings.saveSuccess });
      } else {
        setFeedback({ kind: "error", text: messages.settings.saveError });
      }
    } catch {
      setFeedback({ kind: "error", text: messages.settings.saveError });
    } finally {
      setSavingPrefs(false);
    }
  }

  async function handleSaveWorkspace(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!isOwner || savingWs) return;
    setSavingWs(true);
    setFeedback(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/settings`,
        {
          method: "PATCH",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: wsName.trim(),
            expectedVersion: wsVersion,
            modules: wsModules,
          }),
        }
      );
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        workspace?: { version: number; name: string };
        modules?: Record<ModuleKey, boolean>;
      } | null;
      if (handleWorkspaceAccessLoss(res.status)) return;
      if (res.ok && data?.workspace) {
        setWsVersion(data.workspace.version);
        if (data.modules) setWsModules(data.modules);
        setFeedback({ kind: "success", text: messages.settings.saveSuccess });
        router.refresh();
      } else {
        setFeedback({ kind: "error", text: messages.settings.saveError });
      }
    } finally {
      setSavingWs(false);
    }
  }

  async function handleAddPillar(event: React.FormEvent) {
    event.preventDefault();
    if (!canManageTeamMeta || !pillarTh.trim() || !pillarEn.trim()) return;
    setFeedback(null);
    const res = await fetch(
      `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/pillars`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          nameTh: pillarTh.trim(),
          nameEn: pillarEn.trim(),
          colorToken: pillarColor,
        }),
      }
    );
    const data = (await res.json().catch(() => null)) as {
      ok?: boolean;
      pillar?: ContentPillarDto;
    } | null;
    if (handleWorkspaceAccessLoss(res.status)) return;
    if (res.ok && data?.pillar) {
      setPillars((prev) => [...prev, data.pillar!]);
      setPillarTh("");
      setPillarEn("");
      setFeedback({ kind: "success", text: messages.settings.saveSuccess });
    } else {
      setFeedback({ kind: "error", text: messages.settings.saveError });
    }
  }

  async function handleArchivePillar(p: ContentPillarDto) {
    if (!canManageTeamMeta) return;
    const res = await fetch(
      `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/pillars/${encodeURIComponent(p.id)}`,
      {
        method: "DELETE",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedVersion: p.version }),
      }
    );
    if (handleWorkspaceAccessLoss(res.status)) return;
    if (res.ok) {
      setPillars((prev) => prev.filter((item) => item.id !== p.id));
    }
  }

  async function handleAddTemplate(event: React.FormEvent) {
    event.preventDefault();
    if (!canManageTeamMeta || !tplName.trim()) return;
    setFeedback(null);
    const defaults: Record<string, unknown> = {};
    if (tplPrefix.trim()) defaults.titlePrefix = tplPrefix.trim();
    const res = await fetch(
      `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/templates`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          moduleKey: tplModule,
          audience: tplAudience,
          name: tplName.trim(),
          defaults,
        }),
      }
    );
    const data = (await res.json().catch(() => null)) as {
      ok?: boolean;
      template?: TemplateDto;
    } | null;
    if (handleWorkspaceAccessLoss(res.status)) return;
    if (res.ok && data?.template) {
      setTemplates((prev) => [...prev, data.template!]);
      setTplName("");
      setTplPrefix("");
      setFeedback({ kind: "success", text: messages.settings.saveSuccess });
    } else {
      setFeedback({ kind: "error", text: messages.settings.saveError });
    }
  }

  async function handleArchiveTemplate(t: TemplateDto) {
    if (!canManageTeamMeta) return;
    const res = await fetch(
      `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/templates/${encodeURIComponent(t.id)}`,
      {
        method: "DELETE",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedVersion: t.version }),
      }
    );
    if (handleWorkspaceAccessLoss(res.status)) return;
    if (res.ok) {
      setTemplates((prev) => prev.filter((item) => item.id !== t.id));
    }
  }

  async function handleSendInvite(event: React.FormEvent) {
    event.preventDefault();
    if (!isTeam || !isOwner || !inviteEmail.trim()) return;
    setFeedback(null);
    const res = await fetch(
      `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/invites`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: inviteEmail.trim(),
          role: inviteRole,
        }),
      }
    );
    const data = (await res.json().catch(() => null)) as {
      ok?: boolean;
      invite?: PendingInviteItemDto;
    } | null;
    if (handleWorkspaceAccessLoss(res.status)) return;
    if (res.ok && data?.invite) {
      setPendingInvites((prev) => [data.invite!, ...prev]);
      setInviteEmail("");
      setFeedback({ kind: "success", text: messages.settings.saveSuccess });
    } else {
      setFeedback({ kind: "error", text: messages.settings.saveError });
    }
  }

  async function handleRevokeInvite(inviteId: string) {
    const res = await fetch(
      `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/invites/${encodeURIComponent(inviteId)}`,
      {
        method: "DELETE",
        credentials: "same-origin",
      }
    );
    if (handleWorkspaceAccessLoss(res.status)) return;
    if (res.ok) {
      setPendingInvites((prev) => prev.filter((i) => i.id !== inviteId));
    }
  }

  async function handleChangeMemberRole(
    member: WorkspaceMemberItemDto,
    nextRole: string
  ) {
    const res = await fetch(
      `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/members/${encodeURIComponent(member.userId)}`,
      {
        method: "PATCH",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: nextRole, expectedVersion: member.version }),
      }
    );
    if (handleWorkspaceAccessLoss(res.status)) return;
    if (res.ok) {
      setMembers((prev) =>
        prev.map((m) =>
          m.userId === member.userId
            ? {
                ...m,
                role: nextRole as WorkspaceMemberItemDto["role"],
                version: m.version + 1,
              }
            : m
        )
      );
    }
  }

  async function handleRemoveMember(member: WorkspaceMemberItemDto) {
    const res = await fetch(
      `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/members/${encodeURIComponent(member.userId)}`,
      {
        method: "DELETE",
        credentials: "same-origin",
      }
    );
    if (handleWorkspaceAccessLoss(res.status)) return;
    if (res.ok) {
      setMembers((prev) => prev.filter((m) => m.userId !== member.userId));
    }
  }

  async function handleTransferOwner(member: WorkspaceMemberItemDto) {
    if (!isOwner || !isTeam) return;
    setFeedback(null);
    const res = await fetch(
      `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/transfer-owner`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          newOwnerUserId: member.userId,
          demotePreviousOwnerTo: "manager",
        }),
      }
    );
    if (handleWorkspaceAccessLoss(res.status)) return;
    if (res.ok) {
      setFeedback({ kind: "success", text: messages.settings.saveSuccess });
      router.refresh();
    } else {
      setFeedback({ kind: "error", text: messages.settings.saveError });
    }
  }

  async function handleAddStakeholder(event: React.FormEvent) {
    event.preventDefault();
    if (!canManageStakeholders || !stkName.trim() || stkBusy) return;
    setStkBusy(true);
    setStakeholderFeedback(null);
    const payload = {
      name: stkName.trim(),
      roleLabel: stkRoleLabel.trim() || null,
      note: stkNote.trim() || null,
    };
    const idempotencyKey = idemManager.getOrCreateKey(
      "settings:stakeholder:create",
      payload
    );
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/stakeholders`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify(payload),
        }
      );
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        stakeholder?: StakeholderDto;
      } | null;
      if (handleWorkspaceAccessLoss(res.status)) {
        setStakeholderFeedback({
          kind: "error",
          text: messages.settings.saveError,
        });
        return;
      }
      if (res.ok && data?.stakeholder) {
        const created = data.stakeholder;
        idemManager.clear("settings:stakeholder:create");
        setStakeholders((prev) =>
          prev.some((item) => item.id === created.id)
            ? prev.map((item) => (item.id === created.id ? created : item))
            : [...prev, created]
        );
        setStkName("");
        setStkRoleLabel("");
        setStkNote("");
        setStakeholderFeedback({
          kind: "success",
          text: messages.stakeholders.saveSuccess,
        });
      } else {
        setStakeholderFeedback({
          kind: "error",
          text:
            res.status === 409
              ? messages.stakeholders.duplicateError
              : messages.settings.saveError,
        });
      }
    } catch {
      setStakeholderFeedback({
        kind: "error",
        text: messages.settings.saveError,
      });
    } finally {
      setStkBusy(false);
    }
  }

  async function handleSaveEditStakeholder(stk: StakeholderDto) {
    if (!canManageStakeholders || !editStkName.trim() || stkBusy) return;
    setStkBusy(true);
    setStakeholderFeedback(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/stakeholders/${encodeURIComponent(stk.id)}`,
        {
          method: "PATCH",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            expectedVersion: stk.version,
            name: editStkName.trim(),
            roleLabel: editStkRole.trim() || null,
            note: editStkNote.trim() || null,
          }),
        }
      );
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        stakeholder?: StakeholderDto;
      } | null;
      if (handleWorkspaceAccessLoss(res.status)) {
        setStakeholderFeedback({
          kind: "error",
          text: messages.settings.saveError,
        });
        return;
      }
      if (res.ok && data?.stakeholder) {
        setStakeholders((prev) =>
          prev.map((item) =>
            item.id === stk.id ? data.stakeholder! : item
          )
        );
        setEditingStkId(null);
        setStakeholderFeedback({
          kind: "success",
          text: messages.stakeholders.saveSuccess,
        });
      } else {
        setStakeholderFeedback({
          kind: "error",
          text:
            res.status === 409
              ? messages.stakeholders.duplicateError
              : messages.settings.saveError,
        });
      }
    } catch {
      setStakeholderFeedback({
        kind: "error",
        text: messages.settings.saveError,
      });
    } finally {
      setStkBusy(false);
    }
  }

  async function handleArchiveStakeholder(stk: StakeholderDto) {
    if (!canManageStakeholders || stkBusy) return;
    setStkBusy(true);
    setStakeholderFeedback(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/stakeholders/${encodeURIComponent(stk.id)}`,
        {
          method: "DELETE",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ expectedVersion: stk.version }),
        }
      );
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        stakeholder?: StakeholderDto;
      } | null;
      if (handleWorkspaceAccessLoss(res.status)) {
        setStakeholderFeedback({
          kind: "error",
          text: messages.settings.saveError,
        });
        return;
      }
      if (res.ok && data?.stakeholder) {
        setStakeholders((prev) =>
          prev.map((item) =>
            item.id === stk.id ? data.stakeholder! : item
          )
        );
        setStakeholderFeedback({
          kind: "success",
          text: messages.stakeholders.saveSuccess,
        });
      } else {
        setStakeholderFeedback({
          kind: "error",
          text: messages.settings.saveError,
        });
      }
    } catch {
      setStakeholderFeedback({
        kind: "error",
        text: messages.settings.saveError,
      });
    } finally {
      setStkBusy(false);
    }
  }

  async function handleRestoreStakeholder(stk: StakeholderDto) {
    if (!canManageStakeholders || stkBusy) return;
    setStkBusy(true);
    setStakeholderFeedback(null);
    try {
      const res = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/stakeholders/${encodeURIComponent(stk.id)}`,
        {
          method: "PATCH",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            expectedVersion: stk.version,
            restore: true,
          }),
        }
      );
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        stakeholder?: StakeholderDto;
      } | null;
      if (handleWorkspaceAccessLoss(res.status)) {
        setStakeholderFeedback({
          kind: "error",
          text: messages.settings.saveError,
        });
        return;
      }
      if (res.ok && data?.stakeholder) {
        setStakeholders((prev) =>
          prev.map((item) =>
            item.id === stk.id ? data.stakeholder! : item
          )
        );
        setStakeholderFeedback({
          kind: "success",
          text: messages.stakeholders.saveSuccess,
        });
      } else {
        setStakeholderFeedback({
          kind: "error",
          text:
            res.status === 409
              ? messages.stakeholders.duplicateError
              : messages.settings.saveError,
        });
      }
    } catch {
      setStakeholderFeedback({
        kind: "error",
        text: messages.settings.saveError,
      });
    } finally {
      setStkBusy(false);
    }
  }

  async function handleSignOut() {
    if (signingOut) return;
    setSigningOut(true);
    try {
      clearAllClientSessionState();
      const res = await fetch("/api/v1/auth/sign-out", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      if (res.ok) {
        clearAllClientSessionState();
        router.push("/login");
        router.refresh();
        return;
      }
      setFeedback({ kind: "error", text: messages.settings.saveError });
    } catch {
      setFeedback({ kind: "error", text: messages.settings.saveError });
    } finally {
      setSigningOut(false);
    }
  }

  const roleMap = messages.roles as Record<string, string>;
  const platformMap = messages.platforms as Record<string, string>;
  const roleLabel = roleMap[role] ?? role;
  const kindLabel =
    workspace.kind === "personal"
      ? messages.nav.personalBadge
      : messages.nav.teamBadge;
  const stakeholderPresets = [
    messages.stakeholders.presetInfluencer,
    messages.stakeholders.presetManager,
    messages.stakeholders.presetCentral,
    messages.stakeholders.presetProduction,
  ];
  const visibleStakeholders = stakeholders.filter((s) =>
    showArchivedStakeholders ? true : s.archivedAt === null
  );

  return (
    <div className="max-w-3xl space-y-6" data-v1-page="settings">
      <h1 className="text-2xl leading-8 font-semibold tracking-tight text-[var(--v1-text)]">
        {messages.settings.title}
      </h1>

      {feedback && (
        <div
          role={feedback.kind === "error" ? "alert" : "status"}
          className={
            feedback.kind === "success"
              ? "rounded-[var(--v1-radius-control)] border border-[var(--v1-success-border)] bg-[var(--v1-success-bg)] px-4 py-3 text-sm text-[var(--v1-success)]"
              : "rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-4 py-3 text-sm text-[var(--v1-danger)]"
          }
        >
          {feedback.text}
        </div>
      )}

      {/* 1. Personal preferences */}
      <form
        onSubmit={handleSavePersonal}
        className="space-y-5 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-5 shadow-[var(--v1-shadow-card)] sm:p-6"
      >
        <h2 className="text-base font-semibold text-[var(--v1-text)]">
          {messages.settings.preferencesSection}
        </h2>

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label
              htmlFor={localeSelectId}
              className="block text-sm font-medium text-[var(--v1-text)]"
            >
              {messages.settings.localeLabel}
            </label>
            <select
              id={localeSelectId}
              value={selectedLocale}
              onChange={(e) => setSelectedLocale(e.target.value as V1Locale)}
              className="v1-select mt-1.5 block w-full"
            >
              <option value="th">ไทย (TH)</option>
              <option value="en">English (EN)</option>
            </select>
          </div>

          <div>
            <label
              htmlFor={themeSelectId}
              className="block text-sm font-medium text-[var(--v1-text)]"
            >
              {messages.settings.themeLabel}
            </label>
            <select
              id={themeSelectId}
              value={selectedTheme}
              onChange={(e) => setSelectedTheme(e.target.value as V1Theme)}
              className="v1-select mt-1.5 block w-full"
            >
              <option value="light">{messages.nav.themeLight}</option>
              <option value="dark">{messages.nav.themeDark}</option>
              <option value="system">{messages.nav.themeSystem}</option>
            </select>
          </div>
        </div>

        <div>
          <span className="block text-sm font-medium text-[var(--v1-text)]">
            {messages.settings.defaultPlatformsLabel}
          </span>
          <div className="mt-1.5 flex flex-wrap gap-2">
            {V1_PLATFORMS.map((pl) => {
              const active = defaultPlatforms.includes(pl);
              return (
                <button
                  key={pl}
                  type="button"
                  aria-pressed={active}
                  onClick={() => toggleDefaultPlatform(pl)}
                  className={`inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border px-3 text-xs font-medium ${
                    active
                      ? "border-[var(--v1-accent)] bg-[var(--v1-active-pill)] text-[var(--v1-text)]"
                      : "border-[var(--v1-border-control)] text-[var(--v1-text-muted)]"
                  }`}
                >
                  {platformMap[pl] ?? pl}
                </button>
              );
            })}
          </div>
        </div>

        <label
          htmlFor={sidebarCheckboxId}
          className="flex min-h-[44px] items-center gap-3 text-sm text-[var(--v1-text)]"
        >
          <input
            id={sidebarCheckboxId}
            type="checkbox"
            checked={selectedCollapsed}
            onChange={(e) => setSelectedCollapsed(e.target.checked)}
            className="h-5 w-5 accent-[var(--v1-accent)]"
          />
          <span>{messages.settings.sidebarCollapsedLabel}</span>
        </label>

        <button
          type="submit"
          disabled={savingPrefs}
          className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-5 text-sm font-semibold text-[var(--v1-on-accent)] disabled:opacity-60"
        >
          {savingPrefs ? messages.app.saving : messages.app.save}
        </button>
      </form>

      {/* 2. Workspace Settings & Modules */}
      <form
        onSubmit={handleSaveWorkspace}
        className="space-y-5 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-5 shadow-[var(--v1-shadow-card)] sm:p-6"
      >
        <h2 className="text-base font-semibold text-[var(--v1-text)]">
          {messages.settings.workspaceSection}
        </h2>

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label
              htmlFor={wsNameId}
              className="block text-sm font-medium text-[var(--v1-text)]"
            >
              {messages.settings.workspaceName}
            </label>
            <input
              id={wsNameId}
              type="text"
              disabled={!isOwner}
              value={wsName}
              onChange={(e) => setWsName(e.target.value)}
              className="v1-input mt-1.5 block w-full"
            />
          </div>
          <dl className="grid grid-cols-2 gap-2 text-sm">
            <div>
              <dt className="text-xs text-[var(--v1-text-muted)]">
                {messages.settings.workspaceKind}
              </dt>
              <dd className="font-medium text-[var(--v1-text)]">{kindLabel}</dd>
            </div>
            <div>
              <dt className="text-xs text-[var(--v1-text-muted)]">
                {messages.settings.workspaceRole}
              </dt>
              <dd className="font-medium text-[var(--v1-text)]">{roleLabel}</dd>
            </div>
            <div>
              <dt className="text-xs text-[var(--v1-text-muted)]">
                {messages.settings.workspaceTimezone}
              </dt>
              <dd className="v1-tabular font-medium text-[var(--v1-text)]">
                {workspace.timezone}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-[var(--v1-text-muted)]">
                {messages.settings.workspaceCurrency}
              </dt>
              <dd className="v1-tabular font-medium text-[var(--v1-text)]">
                {workspace.currency}
              </dd>
            </div>
          </dl>
        </div>

        <div className="space-y-2 border-t border-[var(--v1-border)] pt-4">
          <h3 className="text-sm font-semibold text-[var(--v1-text)]">
            {messages.settings.modulesSection}
          </h3>
          <p className="text-xs text-[var(--v1-text-muted)]">
            {messages.settings.modulesDependencyNote}
          </p>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {MODULE_KEYS.map((mk) => (
              <label
                key={mk}
                className="flex min-h-[44px] items-center gap-2 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] px-3 text-sm text-[var(--v1-text)]"
              >
                <input
                  type="checkbox"
                  disabled={!isOwner}
                  checked={wsModules[mk] === true}
                  onChange={(e) =>
                    setWsModules((prev) => ({
                      ...prev,
                      [mk]: e.target.checked,
                    }))
                  }
                  className="h-4 w-4 accent-[var(--v1-accent)]"
                />
                <span className="capitalize">{mk}</span>
              </label>
            ))}
          </div>
        </div>

        {isOwner && (
          <button
            type="submit"
            disabled={savingWs}
            className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] disabled:opacity-60"
          >
            {messages.settings.saveWorkspace}
          </button>
        )}
      </form>

      {/* 2.5 Workspace Stakeholders (Personal & Team) */}
      {canManageStakeholders && (
        <section
          data-v1-settings-stakeholders="true"
          className="space-y-4 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-5 shadow-[var(--v1-shadow-card)] sm:p-6"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-semibold text-[var(--v1-text)]">
                {messages.stakeholders.sectionTitle}
              </h2>
              <p className="mt-0.5 text-xs text-[var(--v1-text-muted)]">
                {messages.stakeholders.sectionHint}
              </p>
            </div>
            <label className="inline-flex min-h-[44px] items-center gap-2 text-xs text-[var(--v1-text)]">
              <input
                type="checkbox"
                checked={showArchivedStakeholders}
                onChange={(e) => setShowArchivedStakeholders(e.target.checked)}
                className="h-4 w-4 accent-[var(--v1-accent)]"
              />
              <span>{messages.stakeholders.showArchived}</span>
            </label>
          </div>

          {visibleStakeholders.length === 0 ? (
            <p className="text-sm text-[var(--v1-text-muted)]">
              {messages.stakeholders.emptyTitle}
            </p>
          ) : (
            <ul className="divide-y divide-[var(--v1-border)]">
              {visibleStakeholders.map((stk) => {
                const isArchived = stk.archivedAt !== null;
                const isEditing = editingStkId === stk.id;
                return (
                  <li
                    key={stk.id}
                    data-v1-stakeholder-row={stk.id}
                    className="py-3 text-sm"
                  >
                    {isEditing ? (
                      <div className="space-y-2">
                        <div className="grid gap-2 sm:grid-cols-3">
                          <input
                            type="text"
                            maxLength={80}
                            value={editStkName}
                            onChange={(e) => setEditStkName(e.target.value)}
                            aria-label={messages.stakeholders.nameLabel}
                            className="v1-input w-full"
                          />
                          <input
                            type="text"
                            maxLength={60}
                            value={editStkRole}
                            onChange={(e) => setEditStkRole(e.target.value)}
                            placeholder={messages.stakeholders.roleLabel}
                            aria-label={messages.stakeholders.roleLabel}
                            className="v1-input w-full"
                          />
                          <input
                            type="text"
                            maxLength={300}
                            value={editStkNote}
                            onChange={(e) => setEditStkNote(e.target.value)}
                            placeholder={messages.stakeholders.noteLabel}
                            aria-label={messages.stakeholders.noteLabel}
                            className="v1-input w-full"
                          />
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            disabled={stkBusy || editStkName.trim().length === 0}
                            onClick={() => void handleSaveEditStakeholder(stk)}
                            className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] disabled:opacity-50"
                          >
                            {messages.app.save}
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingStkId(null)}
                            className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-3 text-sm text-[var(--v1-text)]"
                          >
                            {messages.app.cancel}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <p className="font-medium text-[var(--v1-text)]">
                            {stk.name}
                            {stk.roleLabel ? (
                              <span className="ml-2 text-xs font-normal text-[var(--v1-text-muted)]">
                                ({stk.roleLabel})
                              </span>
                            ) : null}
                            {isArchived ? (
                              <span className="ml-2 rounded-[var(--v1-radius-control)] border border-[var(--v1-border)] px-1.5 py-0.5 text-xs text-[var(--v1-text-muted)]">
                                {messages.stakeholders.archivedTag}
                              </span>
                            ) : null}
                          </p>
                          {stk.note && (
                            <p className="mt-0.5 text-xs text-[var(--v1-text-muted)]">
                              {stk.note}
                            </p>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {!isArchived ? (
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingStkId(stk.id);
                                  setEditStkName(stk.name);
                                  setEditStkRole(stk.roleLabel ?? "");
                                  setEditStkNote(stk.note ?? "");
                                }}
                                className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-3 text-xs font-medium text-[var(--v1-text)]"
                              >
                                {messages.stakeholders.editButton}
                              </button>
                              <button
                                type="button"
                                disabled={stkBusy}
                                onClick={() => void handleArchiveStakeholder(stk)}
                                className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-3 text-xs font-medium text-[var(--v1-danger)]"
                              >
                                {messages.stakeholders.archiveButton}
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              disabled={stkBusy}
                              onClick={() => void handleRestoreStakeholder(stk)}
                              className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-3 text-xs font-medium text-[var(--v1-text)]"
                            >
                              {messages.stakeholders.restoreButton}
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          <form
            onSubmit={handleAddStakeholder}
            className="space-y-3 border-t border-[var(--v1-border)] pt-4"
          >
            <div className="grid gap-2 sm:grid-cols-3">
              <div>
                <label
                  htmlFor={stkNameId}
                  className="mb-1 block text-xs font-medium text-[var(--v1-text)]"
                >
                  {messages.stakeholders.nameLabel}
                </label>
                <input
                  id={stkNameId}
                  type="text"
                  maxLength={80}
                  value={stkName}
                  onChange={(e) => setStkName(e.target.value)}
                  placeholder={messages.stakeholders.namePlaceholder}
                  data-v1-stakeholder-name-input="true"
                  className="v1-input w-full"
                />
              </div>
              <div>
                <label
                  htmlFor={stkRoleId}
                  className="mb-1 block text-xs font-medium text-[var(--v1-text)]"
                >
                  {messages.stakeholders.roleLabel}
                </label>
                <input
                  id={stkRoleId}
                  type="text"
                  maxLength={60}
                  value={stkRoleLabel}
                  onChange={(e) => setStkRoleLabel(e.target.value)}
                  placeholder={messages.stakeholders.rolePlaceholder}
                  className="v1-input w-full"
                />
              </div>
              <div>
                <label
                  htmlFor={stkNoteId}
                  className="mb-1 block text-xs font-medium text-[var(--v1-text)]"
                >
                  {messages.stakeholders.noteLabel}
                </label>
                <input
                  id={stkNoteId}
                  type="text"
                  maxLength={300}
                  value={stkNote}
                  onChange={(e) => setStkNote(e.target.value)}
                  className="v1-input w-full"
                />
              </div>
            </div>

            {stakeholderFeedback && (
              <div
                role={stakeholderFeedback.kind === "error" ? "alert" : "status"}
                data-v1-stakeholder-feedback={stakeholderFeedback.kind}
                className={
                  stakeholderFeedback.kind === "success"
                    ? "rounded-[var(--v1-radius-control)] border border-[var(--v1-success-border)] bg-[var(--v1-success-bg)] px-3.5 py-2.5 text-sm text-[var(--v1-success)]"
                    : "rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] bg-[var(--v1-danger-bg)] px-3.5 py-2.5 text-sm text-[var(--v1-danger)]"
                }
              >
                {stakeholderFeedback.text}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-1.5">
                {stakeholderPresets.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    aria-pressed={stkRoleLabel === preset}
                    onClick={() => setStkRoleLabel(preset)}
                    className={`inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border px-3 text-xs font-medium ${
                      stkRoleLabel === preset
                        ? "border-[var(--v1-accent)] bg-[var(--v1-active-pill)] text-[var(--v1-text)]"
                        : "border-[var(--v1-border-control)] bg-[var(--v1-surface)] text-[var(--v1-text-muted)]"
                    }`}
                  >
                    {preset}
                  </button>
                ))}
              </div>
              <button
                type="submit"
                disabled={stkBusy || stkName.trim().length === 0}
                data-v1-stakeholder-add-btn="true"
                className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)] disabled:opacity-50"
              >
                {messages.stakeholders.addButton}
              </button>
            </div>
          </form>
        </section>
      )}

      {/* 3. Content Pillars */}
      <section className="space-y-4 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-5 shadow-[var(--v1-shadow-card)] sm:p-6">
        <h2 className="text-base font-semibold text-[var(--v1-text)]">
          {messages.settings.pillarsSection}
        </h2>
        {pillars.length > 0 && (
          <ul className="divide-y divide-[var(--v1-border)]">
            {pillars.map((p) => (
              <li
                key={p.id}
                className="flex items-center justify-between gap-2 py-2 text-sm"
              >
                <span className="text-[var(--v1-text)]">
                  {p.nameTh} / {p.nameEn}
                </span>
                {canManageTeamMeta && (
                  <button
                    type="button"
                    onClick={() => void handleArchivePillar(p)}
                    className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-2.5 text-xs text-[var(--v1-danger)]"
                  >
                    {messages.app.archive}
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
        {canManageTeamMeta && (
          <form onSubmit={handleAddPillar} className="grid gap-2 sm:grid-cols-4">
            <input
              type="text"
              value={pillarTh}
              onChange={(e) => setPillarTh(e.target.value)}
              placeholder={messages.settings.pillarNameTh}
              className="v1-input w-full"
            />
            <input
              type="text"
              value={pillarEn}
              onChange={(e) => setPillarEn(e.target.value)}
              placeholder={messages.settings.pillarNameEn}
              className="v1-input w-full"
            />
            <select
              aria-label={messages.settings.pillarColor}
              value={pillarColor}
              onChange={(e) => setPillarColor(e.target.value as PillarColorToken)}
              className="v1-select w-full"
            >
              {PILLAR_COLOR_TOKENS.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
            <button
              type="submit"
              className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-3 text-sm font-semibold text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
            >
              {messages.settings.addPillar}
            </button>
          </form>
        )}
      </section>

      {/* 4. Templates */}
      <section className="space-y-4 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-5 shadow-[var(--v1-shadow-card)] sm:p-6">
        <h2 className="text-base font-semibold text-[var(--v1-text)]">
          {messages.settings.templatesSection}
        </h2>
        {templates.length > 0 && (
          <ul className="divide-y divide-[var(--v1-border)]">
            {templates.map((t) => (
              <li
                key={t.id}
                className="flex items-center justify-between gap-2 py-2 text-sm"
              >
                <span className="text-[var(--v1-text)]">
                  {t.name} ({t.moduleKey} · {t.audience})
                </span>
                {canManageTeamMeta && (
                  <button
                    type="button"
                    onClick={() => void handleArchiveTemplate(t)}
                    className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-2.5 text-xs text-[var(--v1-danger)]"
                  >
                    {messages.app.archive}
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
        {canManageTeamMeta && (
          <form onSubmit={handleAddTemplate} className="grid gap-2 sm:grid-cols-5">
            <input
              type="text"
              value={tplName}
              onChange={(e) => setTplName(e.target.value)}
              placeholder={messages.settings.templateName}
              data-v1-template-name="true"
              className="v1-input w-full"
            />
            <select
              aria-label={messages.settings.templateModule}
              value={tplModule}
              onChange={(e) => setTplModule(e.target.value as TemplateModuleKey)}
              className="v1-select w-full"
            >
              {TEMPLATE_MODULES.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
            <select
              aria-label={messages.settings.templateAudience}
              value={tplAudience}
              onChange={(e) => setTplAudience(e.target.value as TemplateAudience)}
              className="v1-select w-full"
            >
              {TEMPLATE_AUDIENCES.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
            <input
              type="text"
              value={tplPrefix}
              onChange={(e) => setTplPrefix(e.target.value)}
              placeholder={messages.settings.templatePrefix}
              className="v1-input w-full"
            />
            <button
              type="submit"
              data-v1-template-add="true"
              className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-3 text-sm font-semibold text-[var(--v1-text)] hover:bg-[var(--v1-hover-surface)]"
            >
              {messages.settings.addTemplate}
            </button>
          </form>
        )}
      </section>

      {/* 5. Members & Invites */}
      <section className="space-y-4 rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-5 shadow-[var(--v1-shadow-card)] sm:p-6">
        <h2 className="text-base font-semibold text-[var(--v1-text)]">
          {messages.settings.membersSection}
        </h2>
        {!isTeam ? (
          <p className="text-sm text-[var(--v1-text-muted)]">
            {messages.settings.personalNoInvite}
          </p>
        ) : (
          <div className="space-y-4">
            <ul className="divide-y divide-[var(--v1-border)] text-sm">
              {members.map((m) => (
                <li
                  key={m.userId}
                  className="flex flex-wrap items-center justify-between gap-2 py-2.5"
                >
                  <div className="min-w-0">
                    <p className="font-medium text-[var(--v1-text)]">
                      {m.displayName}
                    </p>
                    <p className="truncate text-xs text-[var(--v1-text-muted)]">
                      {m.email}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    {isOwner && m.userId !== userId && m.role !== "owner" ? (
                      <>
                        <select
                          aria-label={messages.settings.inviteRole}
                          value={m.role}
                          onChange={(e) =>
                            void handleChangeMemberRole(m, e.target.value)
                          }
                          className="v1-select"
                        >
                          {(["manager", "secretary", "kol", "viewer"] as const).map(
                            (r) => (
                              <option key={r} value={r}>
                                {roleMap[r] ?? r}
                              </option>
                            )
                          )}
                        </select>
                        <button
                          type="button"
                          onClick={() => void handleTransferOwner(m)}
                          className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-2.5 text-xs text-[var(--v1-text)]"
                        >
                          {messages.settings.transferOwner}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleRemoveMember(m)}
                          className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-danger-border)] px-2.5 text-xs text-[var(--v1-danger)]"
                        >
                          {messages.settings.removeMember}
                        </button>
                      </>
                    ) : (
                      <span className="text-xs font-medium text-[var(--v1-text-muted)]">
                        {roleMap[m.role] ?? m.role}
                      </span>
                    )}
                  </div>
                </li>
              ))}
            </ul>

            {isOwner && (
              <form
                onSubmit={handleSendInvite}
                className="grid gap-2 border-t border-[var(--v1-border)] pt-4 sm:grid-cols-3"
              >
                <input
                  type="email"
                  required
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  placeholder={messages.settings.inviteEmail}
                  className="v1-input w-full"
                />
                <select
                  aria-label={messages.settings.inviteRole}
                  value={inviteRole}
                  onChange={(e) =>
                    setInviteRole(
                      e.target.value as "manager" | "secretary" | "kol" | "viewer"
                    )
                  }
                  className="v1-select w-full"
                >
                  {(["manager", "secretary", "kol", "viewer"] as const).map(
                    (r) => (
                      <option key={r} value={r}>
                        {roleMap[r] ?? r}
                      </option>
                    )
                  )}
                </select>
                <button
                  type="submit"
                  className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] bg-[var(--v1-accent)] px-4 text-sm font-semibold text-[var(--v1-on-accent)]"
                >
                  {messages.settings.sendInvite}
                </button>
              </form>
            )}

            {isOwner && pendingInvites.length > 0 && (
              <div className="space-y-2 border-t border-[var(--v1-border)] pt-3">
                <h3 className="text-xs font-semibold text-[var(--v1-text-muted)]">
                  {messages.settings.pendingInvitesTitle}
                </h3>
                <ul className="divide-y divide-[var(--v1-border)] text-sm">
                  {pendingInvites.map((inv) => (
                    <li
                      key={inv.id}
                      className="flex items-center justify-between gap-2 py-2"
                    >
                      <span className="truncate text-[var(--v1-text)]">
                        {inv.emailNormalized} ({roleMap[inv.role] ?? inv.role})
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleRevokeInvite(inv.id)}
                        className="inline-flex min-h-[44px] items-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] px-2.5 text-xs text-[var(--v1-danger)]"
                      >
                        {messages.settings.revokeInvite}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </section>

      {/* 6. Account & Sign Out */}
      <section className="rounded-[var(--v1-radius-card)] border border-[var(--v1-border)] bg-[var(--v1-surface)] p-5 shadow-[var(--v1-shadow-card)] sm:p-6">
        <h2 className="text-base font-semibold text-[var(--v1-text)]">
          {messages.settings.accountSection}
        </h2>
        <p className="mt-2 break-all text-sm text-[var(--v1-text-muted)]">
          {user.displayName} ({user.email})
        </p>
        <div className="mt-4">
          <button
            type="button"
            disabled={signingOut}
            onClick={handleSignOut}
            className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--v1-radius-control)] border border-[var(--v1-border-control)] bg-[var(--v1-surface)] px-4 text-sm font-semibold text-[var(--v1-text)] transition-colors hover:bg-[var(--v1-hover-surface)] disabled:opacity-60"
          >
            {signingOut ? messages.nav.signingOut : messages.nav.signOut}
          </button>
        </div>
      </section>
    </div>
  );
}
