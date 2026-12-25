import { randomUUID } from "node:crypto";
import type {
  EmailAdapter,
  EmailSendResult,
  OtpEmailMessage,
  VerificationEmailMessage,
  WorkspaceInviteEmailMessage,
} from "@/lib/v1/email/types";

export interface LocalMockEmailRecord {
  id: string;
  kind: "otp" | "verification" | "workspace_invite";
  to: string;
  otp?: string;
  url?: string;
  meta: Record<string, unknown>;
  sentAt: number;
}

export const LOCAL_MOCK_EMAIL_OUTBOX_PREFIX = "v1:local-mock-email:";
export const LOCAL_MOCK_FAIL_RECIPIENT_MARKER = "+fail-email@";

export interface LocalMockEmailAdapterOptions {
  cpEnv: string;
  allowLocalMockProviders: boolean;
  db: D1Database;
  forceFail?: boolean;
}

/**
 * Local/test-only email adapter that persists captured dispatches in local D1
 * for deterministic test inspection without printing OTP codes/tokens/links to stdout.
 * Strictly blocked outside CP_ENV === 'local' | 'test'.
 */
export class LocalMockEmailAdapter implements EmailAdapter {
  readonly provider = "local-mock" as const;
  private readonly db: D1Database;
  private readonly forceFail: boolean;

  constructor(options: LocalMockEmailAdapterOptions) {
    if (
      (options.cpEnv !== "local" && options.cpEnv !== "test") ||
      options.allowLocalMockProviders !== true
    ) {
      throw new Error("LocalMockEmailAdapter is forbidden outside local/test environments");
    }
    this.db = options.db;
    this.forceFail = options.forceFail === true;
  }

  private shouldSimulateFailure(recipient: string): boolean {
    return (
      this.forceFail ||
      recipient.toLowerCase().includes(LOCAL_MOCK_FAIL_RECIPIENT_MARKER)
    );
  }

  private async record(record: LocalMockEmailRecord): Promise<EmailSendResult> {
    if (this.shouldSimulateFailure(record.to)) {
      return {
        ok: false,
        provider: "local-mock",
        code: "EMAIL_PROVIDER_ERROR",
        retryable: true,
        status: 502,
      };
    }

    const nowIso = new Date(record.sentAt).toISOString();
    const expiresIso = new Date(record.sentAt + 60 * 60 * 1000).toISOString();
    const identifier = `${LOCAL_MOCK_EMAIL_OUTBOX_PREFIX}${record.to.trim().toLowerCase()}`;

    await this.db
      .prepare(
        `INSERT INTO auth_verification (id, identifier, value, expiresAt, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(
        record.id,
        identifier,
        JSON.stringify(record),
        expiresIso,
        nowIso,
        nowIso
      )
      .run();

    return {
      ok: true,
      provider: "local-mock",
      messageId: record.id,
    };
  }

  async sendOtpEmail(message: OtpEmailMessage): Promise<EmailSendResult> {
    return this.record({
      id: randomUUID(),
      kind: "otp",
      to: message.to.trim().toLowerCase(),
      otp: message.otp,
      meta: {
        expiresInMinutes: message.expiresInMinutes,
        locale: message.locale ?? "th",
      },
      sentAt: Date.now(),
    });
  }

  async sendVerificationEmail(
    message: VerificationEmailMessage
  ): Promise<EmailSendResult> {
    return this.record({
      id: randomUUID(),
      kind: "verification",
      to: message.to.trim().toLowerCase(),
      url: message.verifyUrl,
      meta: {
        displayName: message.displayName,
        expiresInMinutes: message.expiresInMinutes,
      },
      sentAt: Date.now(),
    });
  }

  async sendWorkspaceInviteEmail(
    message: WorkspaceInviteEmailMessage
  ): Promise<EmailSendResult> {
    return this.record({
      id: randomUUID(),
      kind: "workspace_invite",
      to: message.to.trim().toLowerCase(),
      url: message.acceptUrl,
      meta: {
        workspaceName: message.workspaceName,
        inviterName: message.inviterName,
        role: message.role,
        expiresInDays: message.expiresInDays,
      },
      sentAt: Date.now(),
    });
  }
}

export async function readLocalMockEmailsForRecipient(
  db: D1Database,
  email: string
): Promise<LocalMockEmailRecord[]> {
  const identifier = `${LOCAL_MOCK_EMAIL_OUTBOX_PREFIX}${email.trim().toLowerCase()}`;
  const result = await db
    .prepare(
      `SELECT value FROM auth_verification
       WHERE identifier = ?
       ORDER BY createdAt ASC`
    )
    .bind(identifier)
    .all<{ value: string }>();

  return (result.results ?? []).map((row) => JSON.parse(row.value) as LocalMockEmailRecord);
}
