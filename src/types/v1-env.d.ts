declare global {
  interface CloudflareEnv {
    BETTER_AUTH_SECRET?: string;
    BETTER_AUTH_URL?: string;
    TURNSTILE_SITE_KEY?: string;
    TURNSTILE_SECRET_KEY?: string;
    RESEND_API_KEY?: string;
    EMAIL_FROM?: string;
    GOOGLE_CLIENT_ID?: string;
    GOOGLE_CLIENT_SECRET?: string;
    V1_ALLOW_LOCAL_MOCK_PROVIDERS?: string;
    TRUSTED_ORIGINS?: string;
  }
}

export {};
