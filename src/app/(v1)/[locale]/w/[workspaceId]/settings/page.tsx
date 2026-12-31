import type { Metadata } from "next";
import { SettingsClient } from "@/components/v1/settings/SettingsClient";
import { V1PageErrorCard } from "@/components/v1/ui/ModuleStateCard";
import {
  listScopedPillars,
  listScopedStakeholders,
  listScopedTemplates,
  listWorkspaceMembersAndInvites,
  type StakeholderDto,
} from "@/lib/v1/dal";
import { getV1Messages, isV1Locale } from "@/lib/v1/i18n";
import {
  getRequestUserPreferences,
  getRequestWorkspaceContext,
} from "@/lib/v1/shell/request-context";
import { guardWorkspacePage } from "@/lib/v1/shell/workspace-page-guard";

export const dynamic = "force-dynamic";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const messages = getV1Messages(isV1Locale(locale) ? locale : "th");
  return { title: messages.settings.title };
}

export default async function V1SettingsPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string; workspaceId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ locale, workspaceId }, resolvedSearchParams] = await Promise.all([
    params,
    searchParams,
  ]);
  const guard = await guardWorkspacePage({
    rawLocale: locale,
    workspaceId,
    section: "settings",
    searchParams: resolvedSearchParams,
  });

  if (guard.kind !== "ok") {
    const messages = getV1Messages(guard.locale);
    return (
      <V1PageErrorCard
        locale={guard.locale}
        title={messages.settings.title}
        code={guard.kind === "error" ? guard.code : "MODULE_DISABLED"}
        requestId={guard.kind === "error" ? guard.requestId : "-"}
      />
    );
  }

  const canReadStakeholders =
    guard.scope.role === "owner" ||
    guard.scope.role === "manager" ||
    guard.scope.role === "secretary";

  const [wsContext, userPrefs, pillars, templates, membership, stakeholders] =
    await Promise.all([
      getRequestWorkspaceContext(workspaceId),
      getRequestUserPreferences(workspaceId),
      listScopedPillars(guard.scope),
      listScopedTemplates(guard.scope),
      listWorkspaceMembersAndInvites(guard.scope),
      canReadStakeholders
        ? listScopedStakeholders(guard.scope, { includeArchived: true })
        : Promise.resolve([] as StakeholderDto[]),
    ]);

  return (
    <SettingsClient
      initialDefaultPlatforms={userPrefs?.defaultPlatforms ?? []}
      initialWorkspaceVersion={wsContext?.workspace.version ?? 1}
      initialPillars={pillars}
      initialTemplates={templates}
      initialMembers={membership.members}
      initialPendingInvites={membership.pendingInvites}
      initialStakeholders={stakeholders}
    />
  );
}
