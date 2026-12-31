import type { Metadata } from "next";
import { headers } from "next/headers";
import { SettingsClient } from "@/components/v1/settings/SettingsClient";
import { V1PageErrorCard } from "@/components/v1/ui/ModuleStateCard";
import { resolveVerifiedIdentity } from "@/lib/v1/auth/identity-adapter";
import {
  getUserPreferences,
  listScopedPillars,
  listScopedStakeholders,
  listScopedTemplates,
  listWorkspaceMembersAndInvites,
  type StakeholderDto,
} from "@/lib/v1/dal";
import { getV1Messages, isV1Locale } from "@/lib/v1/i18n";
import { getWorkspaceContext } from "@/lib/v1/services/tenancy";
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
}: {
  params: Promise<{ locale: string; workspaceId: string }>;
}) {
  const { locale, workspaceId } = await params;
  const guard = await guardWorkspacePage({
    rawLocale: locale,
    workspaceId,
    section: "settings",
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

  const requestHeaders = await headers();
  const identityRes = await resolveVerifiedIdentity(requestHeaders, {
    mode: "strict",
    bindings: guard.scope.bindings,
  });

  const canReadStakeholders =
    guard.scope.role === "owner" ||
    guard.scope.role === "manager" ||
    guard.scope.role === "secretary";

  const [wsContext, userPrefs, pillars, templates, membership, stakeholders] =
    await Promise.all([
      getWorkspaceContext(guard.scope),
      identityRes.ok
        ? getUserPreferences(
            identityRes.identity,
            guard.scope.bindings,
            guard.scope.requestId
          )
        : Promise.resolve({
            locale: guard.locale,
            theme: "light" as const,
            defaultPlatforms: [],
            version: 1,
          }),
      listScopedPillars(guard.scope),
      listScopedTemplates(guard.scope),
      listWorkspaceMembersAndInvites(guard.scope),
      canReadStakeholders
        ? listScopedStakeholders(guard.scope, { includeArchived: true })
        : Promise.resolve([] as StakeholderDto[]),
    ]);

  return (
    <SettingsClient
      initialDefaultPlatforms={userPrefs.defaultPlatforms}
      initialWorkspaceVersion={wsContext.workspace.version}
      initialPillars={pillars}
      initialTemplates={templates}
      initialMembers={membership.members}
      initialPendingInvites={membership.pendingInvites}
      initialStakeholders={stakeholders}
    />
  );
}
