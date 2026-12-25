export interface OtpEmailMessage {
  to: string;
  otp: string;
  expiresInMinutes: number;
  locale?: "th" | "en";
}

export interface VerificationEmailMessage {
  to: string;
  displayName: string;
  verifyUrl: string;
  expiresInMinutes: number;
  locale?: "th" | "en";
}

export interface WorkspaceInviteEmailMessage {
  to: string;
  workspaceName: string;
  inviterName: string;
  role: string;
  acceptUrl: string;
  expiresInDays: number;
  locale?: "th" | "en";
}

export type EmailSendResult =
  | {
      ok: true;
      provider: "resend" | "local-mock";
      messageId: string;
    }
  | {
      ok: false;
      provider: "resend" | "local-mock";
      code: "EMAIL_PROVIDER_ERROR" | "EMAIL_CONFIG_MISSING";
      retryable: boolean;
      status?: number;
    };

export interface EmailAdapter {
  readonly provider: "resend" | "local-mock";
  sendOtpEmail(message: OtpEmailMessage): Promise<EmailSendResult>;
  sendVerificationEmail(message: VerificationEmailMessage): Promise<EmailSendResult>;
  sendWorkspaceInviteEmail(message: WorkspaceInviteEmailMessage): Promise<EmailSendResult>;
}
