import { redirectToDefaultWorkspace } from "@/lib/v1/shell/workspace-page-guard";

export const dynamic = "force-dynamic";

export default async function V1RootPage() {
  await redirectToDefaultWorkspace();
}
