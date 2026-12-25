import type { Metadata } from "next";
import { SettingsClient } from "@/components/v1/settings/SettingsClient";
import { V1PageErrorCard } from "@/components/v1/ui/ModuleStateCard";
import { getV1Messages, isV1Locale } from "@/lib/v1/i18n";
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

  if (guard.kind === "error") {
    const messages = getV1Messages(guard.locale);
    return (
      <V1PageErrorCard
        locale={guard.locale}
        title={messages.settings.title}
        code={guard.code}
        requestId={guard.requestId}
      />
    );
  }

  return <SettingsClient />;
}
