import type {
  EmailAdapter,
  EmailSendResult,
  VerificationEmailMessage,
  WorkspaceInviteEmailMessage,
} from "@/lib/v1/email/types";

const RESEND_API_URL = "https://api.resend.com/emails";
const RESEND_TIMEOUT_MS = 8000;

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function buildVerificationEmailContent(message: VerificationEmailMessage) {
  const safeName = escapeHtml(message.displayName || "there");
  const safeUrl = escapeHtml(message.verifyUrl);
  const subject = "Verify your Content Planner email / ยืนยันอีเมล Content Planner";
  const text = [
    `Hello ${message.displayName || "there"},`,
    "",
    "Please verify your email address to activate your Content Planner account:",
    message.verifyUrl,
    "",
    `This link expires in ${message.expiresInMinutes} minutes and can only be used once.`,
    "If you did not request this, you can safely ignore this email.",
  ].join("\n");
  const html = [
    `<p>Hello ${safeName},</p>`,
    `<p>Please verify your email address to activate your Content Planner account:</p>`,
    `<p><a href="${safeUrl}">Verify email address</a></p>`,
    `<p>This link expires in ${message.expiresInMinutes} minutes and can only be used once.</p>`,
    `<p>If you did not request this, you can safely ignore this email.</p>`,
  ].join("");
  return { subject, text, html };
}

function buildInviteEmailContent(message: WorkspaceInviteEmailMessage) {
  const safeWorkspace = escapeHtml(message.workspaceName);
  const safeInviter = escapeHtml(message.inviterName);
  const safeRole = escapeHtml(message.role);
  const safeUrl = escapeHtml(message.acceptUrl);
  const subject = `Invitation to join ${message.workspaceName} on Content Planner`;
  const text = [
    `${message.inviterName} invited you to join "${message.workspaceName}" as ${message.role}.`,
    "",
    "Accept your invitation:",
    message.acceptUrl,
    "",
    `This invitation expires in ${message.expiresInDays} days and is restricted to ${message.to}.`,
  ].join("\n");
  const html = [
    `<p>${safeInviter} invited you to join <strong>${safeWorkspace}</strong> as <strong>${safeRole}</strong>.</p>`,
    `<p><a href="${safeUrl}">Accept invitation</a></p>`,
    `<p>This invitation expires in ${message.expiresInDays} days and is restricted to ${escapeHtml(message.to)}.</p>`,
  ].join("");
  return { subject, text, html };
}

export interface ResendAdapterOptions {
  apiKey?: string;
  emailFrom?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Resend transactional email adapter.
 * Never logs API keys, verification tokens, or signed/invite links.
 */
export class ResendEmailAdapter implements EmailAdapter {
  readonly provider = "resend" as const;
  private readonly apiKey?: string;
  private readonly emailFrom?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ResendAdapterOptions) {
    this.apiKey = options.apiKey;
    this.emailFrom = options.emailFrom;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async dispatch(payload: {
    to: string;
    subject: string;
    text: string;
    html: string;
  }): Promise<EmailSendResult> {
    if (!this.apiKey || !this.emailFrom) {
      return {
        ok: false,
        provider: "resend",
        code: "EMAIL_CONFIG_MISSING",
        retryable: false,
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RESEND_TIMEOUT_MS);

    let response: Response;
    try {
      response = await this.fetchImpl(RESEND_API_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: this.emailFrom,
          to: [payload.to],
          subject: payload.subject,
          text: payload.text,
          html: payload.html,
        }),
        signal: controller.signal,
      });
    } catch {
      return {
        ok: false,
        provider: "resend",
        code: "EMAIL_PROVIDER_ERROR",
        retryable: true,
      };
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      return {
        ok: false,
        provider: "resend",
        code: "EMAIL_PROVIDER_ERROR",
        retryable: response.status === 429 || response.status >= 500,
        status: response.status,
      };
    }

    let body: { id?: string } | null = null;
    try {
      body = (await response.json()) as { id?: string };
    } catch {
      body = null;
    }

    return {
      ok: true,
      provider: "resend",
      messageId: typeof body?.id === "string" && body.id.length > 0 ? body.id : "resend-accepted",
    };
  }

  async sendVerificationEmail(
    message: VerificationEmailMessage
  ): Promise<EmailSendResult> {
    const content = buildVerificationEmailContent(message);
    return this.dispatch({
      to: message.to,
      ...content,
    });
  }

  async sendWorkspaceInviteEmail(
    message: WorkspaceInviteEmailMessage
  ): Promise<EmailSendResult> {
    const content = buildInviteEmailContent(message);
    return this.dispatch({
      to: message.to,
      ...content,
    });
  }
}
