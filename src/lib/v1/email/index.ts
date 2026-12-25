import {
  isLocalMockProviderAllowed,
  type V1RuntimeBindings,
} from "@/lib/v1/runtime/cloudflare";
import { LocalMockEmailAdapter } from "@/lib/v1/email/local-mock";
import { ResendEmailAdapter } from "@/lib/v1/email/resend";
import type { EmailAdapter } from "@/lib/v1/email/types";

export * from "@/lib/v1/email/types";
export * from "@/lib/v1/email/resend";
export * from "@/lib/v1/email/local-mock";

export function createEmailAdapter(
  bindings: V1RuntimeBindings,
  options?: { fetchImpl?: typeof fetch; forceMockFailure?: boolean }
): EmailAdapter {
  if (isLocalMockProviderAllowed(bindings) && !bindings.resendApiKey) {
    return new LocalMockEmailAdapter({
      cpEnv: bindings.cpEnv,
      allowLocalMockProviders: true,
      db: bindings.db,
      forceFail: options?.forceMockFailure,
    });
  }

  return new ResendEmailAdapter({
    apiKey: bindings.resendApiKey,
    emailFrom: bindings.emailFrom,
    fetchImpl: options?.fetchImpl,
  });
}
