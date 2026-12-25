import type { Metadata } from "next";
import { Suspense } from "react";
import { PlannerShellClient } from "@/components/v1/planner/PlannerShellClient";
import {
  V1ModuleDisabledCard,
  V1PageErrorCard,
} from "@/components/v1/ui/ModuleStateCard";
import type { ContentItemDto } from "@/lib/v1/dal/dto";
import { DalError } from "@/lib/v1/dal/errors";
import { listScopedContentItems } from "@/lib/v1/dal/query";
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
  return { title: messages.planner.title };
}

export default async function V1PlannerPage({
  params,
}: {
  params: Promise<{ locale: string; workspaceId: string }>;
}) {
  const { locale, workspaceId } = await params;
  const guard = await guardWorkspacePage({
    rawLocale: locale,
    workspaceId,
    section: "planner",
    moduleKey: "planner",
  });

  if (guard.kind === "module-disabled") {
    return (
      <V1ModuleDisabledCard
        locale={guard.locale}
        workspaceId={guard.workspaceId}
      />
    );
  }
  if (guard.kind === "error") {
    const messages = getV1Messages(guard.locale);
    return (
      <V1PageErrorCard
        locale={guard.locale}
        title={messages.planner.loadError}
        code={guard.code}
        requestId={guard.requestId}
      />
    );
  }

  let items: ContentItemDto[] = [];
  let loadError: { code: string; requestId: string } | null = null;
  try {
    const result = await listScopedContentItems(guard.scope, { limit: 25 });
    items = result.items;
  } catch (error) {
    if (error instanceof DalError) {
      loadError = { code: error.code, requestId: error.requestId };
    } else {
      loadError = {
        code: "SERVICE_UNAVAILABLE",
        requestId: guard.scope.requestId,
      };
    }
  }

  return (
    <Suspense fallback={null}>
      <PlannerShellClient items={items} loadError={loadError} />
    </Suspense>
  );
}
