"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { V1LoginPageState } from "@/lib/v1/auth/login-page";

export type LoginLocale = "th" | "en";

const TURNSTILE_SCRIPT_SRC =
  "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

const SIMPLE_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface TurnstileRenderOptions {
  sitekey: string;
  theme?: "light" | "dark" | "auto";
  callback?: (token: string) => void;
  "expired-callback"?: () => void;
  "error-callback"?: () => void;
}

interface TurnstileApi {
  render: (
    container: HTMLElement,
    options: TurnstileRenderOptions
  ) => string;
  reset: (widgetId?: string) => void;
  remove: (widgetId: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let turnstileScriptPromise: Promise<TurnstileApi> | null = null;

function loadTurnstileApi(): Promise<TurnstileApi> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("Turnstile requires a browser context"));
  }
  if (window.turnstile) {
    return Promise.resolve(window.turnstile);
  }
  if (turnstileScriptPromise) {
    return turnstileScriptPromise;
  }

  turnstileScriptPromise = new Promise<TurnstileApi>((resolve, reject) => {
    const finishIfReady = () => {
      if (window.turnstile) {
        resolve(window.turnstile);
        return true;
      }
      return false;
    };

    const existing = document.querySelector<HTMLScriptElement>(
      'script[data-v1-turnstile-script="true"]'
    );
    if (existing) {
      if (finishIfReady()) {
        return;
      }
      existing.addEventListener("load", () => {
        if (!finishIfReady()) {
          turnstileScriptPromise = null;
          reject(new Error("Turnstile API unavailable after script load"));
        }
      });
      existing.addEventListener("error", () => {
        turnstileScriptPromise = null;
        reject(new Error("Failed to load Cloudflare Turnstile script"));
      });
      return;
    }

    const script = document.createElement("script");
    script.src = TURNSTILE_SCRIPT_SRC;
    script.async = true;
    script.defer = true;
    script.dataset.v1TurnstileScript = "true";
    script.onload = () => {
      if (!finishIfReady()) {
        turnstileScriptPromise = null;
        reject(new Error("Turnstile API unavailable after script load"));
      }
    };
    script.onerror = () => {
      turnstileScriptPromise = null;
      reject(new Error("Failed to load Cloudflare Turnstile script"));
    };
    document.head.appendChild(script);
  });

  return turnstileScriptPromise;
}

function generateLocalMockTurnstileToken(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `mock-turnstile-ok-${crypto.randomUUID()}`;
  }
  return `mock-turnstile-ok-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

const LOGIN_COPY: Record<
  LoginLocale,
  {
    languageGroupLabel: string;
    headingSignIn: string;
    headingAuthenticated: string;
    headingUnavailable: string;
    unavailableMessage: (code: string) => string;
    signedInAs: string;
    verifiedMessage: string;
    continueLabel: string;
    signOut: string;
    signingOut: string;
    emailLabel: string;
    emailPlaceholder: string;
    sendCode: string;
    sendingCode: string;
    turnstileUnconfigured: string;
    turnstileAriaLabel: string;
    turnstileWidgetError: string;
    localMockLabel: string;
    localMockGenerate: string;
    codeSentPrefix: string;
    codeExpires: (minutes: number) => string;
    changeEmail: string;
    otpLabel: string;
    displayNameLabel: string;
    displayNamePlaceholder: string;
    verifyCode: string;
    verifyingCode: string;
    googleContinue: string;
    googleRedirecting: string;
    googleDisabled: string;
  }
> = {
  th: {
    languageGroupLabel: "เลือกภาษา",
    headingSignIn: "เข้าสู่ระบบ",
    headingAuthenticated: "เข้าสู่ระบบอยู่แล้ว",
    headingUnavailable: "เข้าสู่ระบบไม่ได้ชั่วคราว",
    unavailableMessage: (code: string) =>
      `ระบบยังไม่พร้อมให้บริการในขณะนี้ (${code})`,
    signedInAs: "บัญชีที่ใช้งาน",
    verifiedMessage: "ยืนยันตัวตนสำเร็จแล้ว",
    continueLabel: "ดำเนินการต่อ",
    signOut: "ออกจากระบบ",
    signingOut: "กำลังออกจากระบบ...",
    emailLabel: "อีเมล",
    emailPlaceholder: "you@example.com",
    sendCode: "ส่งรหัส 6 หลัก",
    sendingCode: "กำลังส่งรหัส...",
    turnstileUnconfigured:
      "ยังไม่ได้ตั้งค่าการยืนยันตัวตน จึงปิดการส่งรหัสชั่วคราว",
    turnstileAriaLabel: "การยืนยันตัวตน Cloudflare Turnstile",
    turnstileWidgetError:
      "โหลดตัวตรวจสอบไม่สำเร็จ กรุณารีเฟรชหน้าแล้วลองใหม่",
    localMockLabel: "โทเค็นทดสอบในเครื่อง",
    localMockGenerate: "สร้างโทเค็น",
    codeSentPrefix: "ส่งรหัสไปที่",
    codeExpires: (minutes: number) => `หมดอายุใน ${minutes} นาที`,
    changeEmail: "เปลี่ยนอีเมล",
    otpLabel: "รหัส 6 หลัก",
    displayNameLabel: "ชื่อที่แสดง (ไม่บังคับ)",
    displayNamePlaceholder: "ชื่อของคุณ",
    verifyCode: "ยืนยันรหัส",
    verifyingCode: "กำลังยืนยัน...",
    googleContinue: "เข้าสู่ระบบด้วย Google",
    googleRedirecting: "กำลังเชื่อมต่อ Google...",
    googleDisabled: "Google ยังไม่เปิดใช้งาน",
  },
  en: {
    languageGroupLabel: "Language",
    headingSignIn: "Sign in",
    headingAuthenticated: "Already signed in",
    headingUnavailable: "Sign-in unavailable",
    unavailableMessage: (code: string) =>
      `Authentication is temporarily unavailable (${code}).`,
    signedInAs: "Signed in as",
    verifiedMessage: "Verification complete.",
    continueLabel: "Continue",
    signOut: "Sign out",
    signingOut: "Signing out...",
    emailLabel: "Email",
    emailPlaceholder: "you@example.com",
    sendCode: "Send 6-digit code",
    sendingCode: "Sending code...",
    turnstileUnconfigured:
      "Verification is not configured. Sending codes is disabled.",
    turnstileAriaLabel: "Cloudflare Turnstile verification",
    turnstileWidgetError:
      "Failed to load verification. Reload the page and try again.",
    localMockLabel: "Local mock token",
    localMockGenerate: "Generate token",
    codeSentPrefix: "Code sent to",
    codeExpires: (minutes: number) => `Expires in ${minutes} min`,
    changeEmail: "Change email",
    otpLabel: "6-digit code",
    displayNameLabel: "Display name (optional)",
    displayNamePlaceholder: "Your name",
    verifyCode: "Verify code",
    verifyingCode: "Verifying...",
    googleContinue: "Continue with Google",
    googleRedirecting: "Redirecting to Google...",
    googleDisabled: "Google sign-in unavailable",
  },
};

const ERROR_MESSAGES: Record<string, { th: string; en: string }> = {
  TURNSTILE_FAILED: {
    th: "การยืนยันตัวตนไม่ผ่านหรือหมดอายุ กรุณาลองใหม่",
    en: "Verification failed or expired. Complete the check again.",
  },
  RATE_LIMITED: {
    th: "ทำรายการบ่อยเกินไป กรุณารออย่างน้อย 60 วินาทีแล้วลองใหม่",
    en: "Too many requests. Wait at least 60 seconds and try again.",
  },
  EMAIL_DELIVERY_FAILED: {
    th: "ส่งอีเมลรหัสยืนยันไม่สำเร็จ กรุณาลองใหม่ในอีกสักครู่",
    en: "Could not send the verification email. Try again shortly.",
  },
  INVALID_OTP: {
    th: "รหัส 6 หลักไม่ถูกต้อง กรุณาตรวจสอบและกรอกใหม่",
    en: "The 6-digit code is incorrect. Check your email and try again.",
  },
  OTP_EXPIRED: {
    th: "รหัส 6 หลักหมดอายุแล้ว กรุณาขอรหัสใหม่",
    en: "This code has expired. Request a new code.",
  },
  TOO_MANY_ATTEMPTS: {
    th: "กรอกรหัสผิดเกินจำนวนครั้งที่กำหนด กรุณาขอรหัสใหม่",
    en: "Too many incorrect attempts. Request a new code.",
  },
  USER_SUSPENDED: {
    th: "บัญชีนี้ถูกระงับการใช้งาน ไม่สามารถเข้าสู่ระบบได้",
    en: "This account is suspended and cannot sign in.",
  },
  EMAIL_UNVERIFIED: {
    th: "อีเมลนี้ยังไม่ได้ยืนยัน กรุณาเข้าสู่ระบบด้วยรหัส 6 หลัก",
    en: "This email is not verified. Sign in with a 6-digit code.",
  },
  CONFLICT: {
    th: "พบข้อมูลบัญชีซ้ำซ้อนสำหรับอีเมลนี้ กรุณาติดต่อผู้ดูแลระบบ",
    en: "An account conflict exists for this email. Contact support.",
  },
  CSRF_ORIGIN_DENIED: {
    th: "ตรวจสอบต้นทางคำขอไม่ผ่าน กรุณารีเฟรชหน้าแล้วลองใหม่",
    en: "Request origin check failed. Reload the page and try again.",
  },
  INVALID_INPUT: {
    th: "ข้อมูลไม่ถูกต้อง กรุณาตรวจสอบอีเมลหรือรหัส 6 หลักอีกครั้ง",
    en: "Invalid input. Check your email address or 6-digit code.",
  },
  SERVICE_UNAVAILABLE: {
    th: "ระบบขัดข้องชั่วคราว กรุณาลองใหม่ในอีกสักครู่",
    en: "Service is temporarily unavailable. Try again in a moment.",
  },
  PROVIDER_NOT_CONFIGURED: {
    th: "Google ยังไม่เปิดใช้งานในสภาพแวดล้อมนี้",
    en: "Google sign-in is not configured in this environment.",
  },
  ACCOUNT_NOT_LINKED: {
    th: "ไม่สามารถเชื่อมบัญชี Google กับอีเมลนี้ได้",
    en: "Could not link this Google account to your email.",
  },
  OAUTH_ERROR: {
    th: "การเข้าสู่ระบบด้วย Google ไม่สำเร็จ กรุณาลองใหม่",
    en: "Google sign-in did not complete. Try again.",
  },
};

function getErrorCopy(code: string, locale: LoginLocale): string {
  const entry = ERROR_MESSAGES[code];
  if (entry) {
    return entry[locale];
  }
  return locale === "th"
    ? `เกิดข้อผิดพลาด (${code}) กรุณาลองใหม่อีกครั้ง`
    : `Something went wrong (${code}). Try again.`;
}

function V1CardHeader({
  locale,
  onLocaleChange,
}: {
  locale: LoginLocale;
  onLocaleChange: (next: LoginLocale) => void;
}) {
  const copy = LOGIN_COPY[locale];

  return (
    <header className="flex items-center justify-between gap-4">
      <span className="text-lg font-semibold tracking-tight text-[#17212F]">
        grid<span className="text-[#1D4ED8]">Q</span>
      </span>
      <div
        role="group"
        aria-label={copy.languageGroupLabel}
        className="inline-flex items-center gap-1.5"
      >
        {(["th", "en"] as const).map((option) => {
          const active = locale === option;
          return (
            <button
              key={option}
              type="button"
              aria-pressed={active}
              onClick={() => onLocaleChange(option)}
              className={
                active
                  ? "inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg border border-[#768396] bg-[#E9EDF3] px-3 text-sm font-semibold text-[#17212F] transition-[color,background-color,border-color]"
                  : "inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg border border-transparent bg-transparent px-3 text-sm font-medium text-[#526174] transition-[color,background-color,border-color] hover:bg-[#F7F8FA] hover:text-[#17212F] active:bg-[#E9EDF3]"
              }
            >
              {option.toUpperCase()}
            </button>
          );
        })}
      </div>
    </header>
  );
}

export function V1SignOutButton({
  locale = "th",
  onSignedOut,
}: {
  locale?: LoginLocale;
  onSignedOut?: () => void;
}) {
  const router = useRouter();
  const [signingOut, setSigningOut] = useState(false);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const copy = LOGIN_COPY[locale];

  async function handleSignOut() {
    if (signingOut) {
      return;
    }
    setSigningOut(true);
    setErrorCode(null);
    try {
      const response = await fetch("/api/v1/auth/sign-out", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      if (response.ok) {
        onSignedOut?.();
        router.push("/v1/login");
        router.refresh();
        return;
      }
      const data = (await response.json().catch(() => null)) as {
        code?: string;
      } | null;
      setErrorCode(data?.code ?? "SERVICE_UNAVAILABLE");
    } catch {
      setErrorCode("SERVICE_UNAVAILABLE");
    } finally {
      setSigningOut(false);
    }
  }

  const errorMessage = errorCode ? getErrorCopy(errorCode, locale) : null;

  return (
    <div className="space-y-3">
      <button
        type="button"
        onClick={handleSignOut}
        disabled={signingOut}
        className="inline-flex min-h-[44px] w-full items-center justify-center rounded-lg border border-[#768396] bg-white px-4 py-2.5 text-sm font-semibold text-[#17212F] transition-[color,background-color,border-color] hover:bg-[#F7F8FA] active:bg-[#E9EDF3] disabled:border-[#D8DEE8] disabled:bg-[#F7F8FA] disabled:text-[#526174]"
      >
        {signingOut ? copy.signingOut : copy.signOut}
      </button>
      {errorMessage && (
        <div
          role="alert"
          className="rounded-lg border border-[#C93B3B] bg-[#FFF5F5] px-4 py-3 text-sm text-[#B91C1C]"
        >
          {errorMessage}
        </div>
      )}
    </div>
  );
}

export interface LoginOtpClientProps {
  turnstileSiteKey: string | null;
  isLocalMock: boolean;
  googleEnabled: boolean;
  initialError: string | null;
  nextPath: string;
  locale?: LoginLocale;
}

type LoginStep = "email" | "otp" | "verified";

interface VerifiedSessionInfo {
  email: string;
  personalWorkspaceId: string;
}

export function LoginOtpClient({
  turnstileSiteKey,
  isLocalMock,
  googleEnabled,
  initialError,
  nextPath,
  locale = "th",
}: LoginOtpClientProps) {
  const emailInputId = useId();
  const mockTokenInputId = useId();
  const displayNameInputId = useId();
  const otpInputId = useId();
  const alertId = useId();

  const [step, setStep] = useState<LoginStep>("email");
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [otp, setOtp] = useState("");
  const [expiresInSeconds, setExpiresInSeconds] = useState(300);
  const [turnstileToken, setTurnstileToken] = useState("");
  const [turnstileWidgetError, setTurnstileWidgetError] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [googleSubmitting, setGoogleSubmitting] = useState(false);
  const [errorCode, setErrorCode] = useState<string | null>(initialError);
  const [verifiedInfo, setVerifiedInfo] = useState<VerifiedSessionInfo | null>(
    null
  );

  const turnstileContainerRef = useRef<HTMLDivElement | null>(null);
  const widgetIdRef = useRef<string | null>(null);

  const copy = LOGIN_COPY[locale];
  const useRealTurnstile = Boolean(turnstileSiteKey);
  const useLocalMockTurnstile = !useRealTurnstile && isLocalMock;
  const turnstileUnavailable = !useRealTurnstile && !useLocalMockTurnstile;

  const resetTurnstileState = useCallback(() => {
    setTurnstileToken("");
    if (
      widgetIdRef.current &&
      typeof window !== "undefined" &&
      window.turnstile
    ) {
      try {
        window.turnstile.reset(widgetIdRef.current);
      } catch {
        // Widget may already be unmounted.
      }
    }
  }, []);

  useEffect(() => {
    if (step !== "email" || !turnstileSiteKey) {
      return;
    }

    let cancelled = false;

    loadTurnstileApi()
      .then((api) => {
        if (cancelled || !turnstileContainerRef.current) {
          return;
        }
        setTurnstileWidgetError(false);
        if (widgetIdRef.current) {
          try {
            api.remove(widgetIdRef.current);
          } catch {
            // Ignore cleanup errors for unmounted widgets.
          }
          widgetIdRef.current = null;
        }

        const widgetId = api.render(turnstileContainerRef.current, {
          sitekey: turnstileSiteKey,
          theme: "light",
          callback: (token: string) => {
            if (!cancelled) {
              setTurnstileToken(token);
              setTurnstileWidgetError(false);
            }
          },
          "expired-callback": () => {
            if (!cancelled) {
              setTurnstileToken("");
            }
          },
          "error-callback": () => {
            if (!cancelled) {
              setTurnstileToken("");
              setTurnstileWidgetError(true);
            }
          },
        });
        widgetIdRef.current = widgetId;
      })
      .catch(() => {
        if (!cancelled) {
          setTurnstileToken("");
          setTurnstileWidgetError(true);
        }
      });

    return () => {
      cancelled = true;
      if (
        widgetIdRef.current &&
        typeof window !== "undefined" &&
        window.turnstile
      ) {
        try {
          window.turnstile.remove(widgetIdRef.current);
        } catch {
          // Ignore cleanup errors on unmount.
        }
        widgetIdRef.current = null;
      }
    };
  }, [step, turnstileSiteKey]);

  async function handleSendOtp(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting || turnstileUnavailable) {
      return;
    }

    const trimmedEmail = email.trim();
    const tokenToSend = turnstileToken.trim();
    if (!SIMPLE_EMAIL_PATTERN.test(trimmedEmail)) {
      setErrorCode("INVALID_INPUT");
      return;
    }
    if (!tokenToSend) {
      setErrorCode("TURNSTILE_FAILED");
      return;
    }

    setSubmitting(true);
    setErrorCode(null);

    try {
      const response = await fetch("/api/v1/auth/otp/send", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          email: trimmedEmail,
          turnstileToken: tokenToSend,
        }),
      });
      const data = (await response.json().catch(() => null)) as {
        ok?: boolean;
        sent?: boolean;
        expiresInSeconds?: number;
        code?: string;
      } | null;

      if (response.ok && data?.ok && data.sent) {
        setEmail(trimmedEmail);
        setExpiresInSeconds(
          typeof data.expiresInSeconds === "number"
            ? data.expiresInSeconds
            : 300
        );
        setOtp("");
        setStep("otp");
        return;
      }

      setErrorCode(data?.code ?? "SERVICE_UNAVAILABLE");
    } catch {
      setErrorCode("SERVICE_UNAVAILABLE");
    } finally {
      resetTurnstileState();
      setSubmitting(false);
    }
  }

  async function handleVerifyOtp(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) {
      return;
    }

    const cleanedOtp = otp.replace(/\D/g, "").slice(0, 6);
    if (!/^\d{6}$/.test(cleanedOtp)) {
      setErrorCode("INVALID_INPUT");
      return;
    }

    setSubmitting(true);
    setErrorCode(null);

    const payload: Record<string, string> = {
      email: email.trim(),
      otp: cleanedOtp,
    };
    const trimmedName = displayName.trim();
    if (trimmedName.length > 0) {
      payload.name = trimmedName;
    }

    try {
      const response = await fetch("/api/v1/auth/otp/verify", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });
      const data = (await response.json().catch(() => null)) as {
        ok?: boolean;
        personalWorkspaceId?: string;
        user?: { email?: string };
        code?: string;
      } | null;

      if (response.ok && data?.ok && data.personalWorkspaceId) {
        setVerifiedInfo({
          email: data.user?.email ?? email.trim().toLowerCase(),
          personalWorkspaceId: data.personalWorkspaceId,
        });
        setStep("verified");
        return;
      }

      setErrorCode(data?.code ?? "INVALID_OTP");
    } catch {
      setErrorCode("SERVICE_UNAVAILABLE");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleGoogleSignIn() {
    if (!googleEnabled || googleSubmitting) {
      return;
    }

    setGoogleSubmitting(true);
    setErrorCode(null);

    try {
      const response = await fetch("/api/v1/auth/google", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          callbackURL: nextPath,
          errorCallbackURL: "/v1/login",
          disableRedirect: true,
        }),
      });
      const data = (await response.json().catch(() => null)) as {
        url?: string;
        code?: string;
      } | null;

      if (
        response.ok &&
        typeof data?.url === "string" &&
        (data.url.startsWith("https://") || data.url.startsWith("/"))
      ) {
        window.location.assign(data.url);
        return;
      }

      setErrorCode(data?.code ?? "OAUTH_ERROR");
    } catch {
      setErrorCode("SERVICE_UNAVAILABLE");
    } finally {
      setGoogleSubmitting(false);
    }
  }

  const errorMessage = errorCode ? getErrorCopy(errorCode, locale) : null;

  if (step === "verified" && verifiedInfo) {
    return (
      <div
        className="mt-6 space-y-4"
        data-v1-login-state="verified"
        data-v1-workspace-id={verifiedInfo.personalWorkspaceId}
      >
        <div
          role="status"
          className="rounded-lg border border-[#15803D] bg-[#F1FAF5] px-4 py-3 text-sm text-[#166534]"
        >
          <p className="font-semibold">{copy.verifiedMessage}</p>
          <p className="mt-1 break-all text-[#17212F]">{verifiedInfo.email}</p>
        </div>

        <div className="space-y-3">
          <Link
            href={nextPath}
            className="inline-flex min-h-[44px] w-full items-center justify-center rounded-lg bg-[#1D4ED8] px-4 py-2.5 text-sm font-semibold text-white transition-[color,background-color,border-color] hover:bg-[#1E40AF] active:bg-[#1E3A8A]"
          >
            {copy.continueLabel}
          </Link>

          <V1SignOutButton
            locale={locale}
            onSignedOut={() => {
              setVerifiedInfo(null);
              setOtp("");
              setStep("email");
              setErrorCode(null);
            }}
          />
        </div>
      </div>
    );
  }

  const expiryMinutes = Math.max(1, Math.round(expiresInSeconds / 60));

  return (
    <div className="mt-6 space-y-5">
      {errorMessage && (
        <div
          id={alertId}
          role="alert"
          aria-live="polite"
          data-v1-login-error={errorCode ?? undefined}
          className="rounded-lg border border-[#C93B3B] bg-[#FFF5F5] px-4 py-3 text-sm text-[#B91C1C]"
        >
          {errorMessage}
        </div>
      )}

      {step === "email" ? (
        <form
          onSubmit={handleSendOtp}
          className="space-y-4"
          data-v1-login-form="otp-send"
          noValidate
        >
          <div>
            <label
              htmlFor={emailInputId}
              className="block text-sm font-medium text-[#17212F]"
            >
              {copy.emailLabel}
            </label>
            <input
              id={emailInputId}
              name="email"
              type="email"
              autoComplete="email"
              required
              aria-invalid={errorCode === "INVALID_INPUT" ? "true" : undefined}
              aria-describedby={
                errorCode === "INVALID_INPUT" ? alertId : undefined
              }
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder={copy.emailPlaceholder}
              className="mt-1.5 block min-h-[44px] w-full rounded-lg border border-[#768396] bg-white px-3.5 py-2.5 text-base text-[#17212F] placeholder:text-[#526174] focus:border-[#1D4ED8]"
            />
          </div>

          {turnstileUnavailable && (
            <div
              role="alert"
              data-v1-turnstile-state="unconfigured"
              className="rounded-lg border border-[#C93B3B] bg-[#FFF5F5] px-4 py-3 text-sm text-[#B91C1C]"
            >
              {copy.turnstileUnconfigured}
            </div>
          )}

          {useRealTurnstile && (
            <div className="space-y-2" data-v1-turnstile-state="widget">
              <div
                ref={turnstileContainerRef}
                className="min-h-[65px]"
                aria-label={copy.turnstileAriaLabel}
              />
              {turnstileWidgetError && (
                <p className="text-sm text-[#B91C1C]" role="alert">
                  {copy.turnstileWidgetError}
                </p>
              )}
            </div>
          )}

          {useLocalMockTurnstile && (
            <div className="space-y-2" data-v1-turnstile-state="local-mock">
              <label
                htmlFor={mockTokenInputId}
                className="block text-sm font-medium text-[#17212F]"
              >
                {copy.localMockLabel}
              </label>
              <div className="flex flex-col gap-2.5 sm:flex-row">
                <input
                  id={mockTokenInputId}
                  type="text"
                  value={turnstileToken}
                  onChange={(event) => setTurnstileToken(event.target.value)}
                  placeholder="mock-turnstile-ok-..."
                  className="min-h-[44px] min-w-0 flex-1 rounded-lg border border-[#768396] bg-white px-3.5 py-2 text-sm text-[#17212F] placeholder:text-[#526174] focus:border-[#1D4ED8]"
                />
                <button
                  type="button"
                  onClick={() => {
                    setTurnstileToken(generateLocalMockTurnstileToken());
                    setErrorCode(null);
                  }}
                  className="min-h-[44px] shrink-0 rounded-lg border border-[#768396] bg-white px-4 py-2 text-sm font-semibold text-[#17212F] transition-[color,background-color,border-color] hover:bg-[#F7F8FA] active:bg-[#E9EDF3]"
                >
                  {copy.localMockGenerate}
                </button>
              </div>
            </div>
          )}

          <button
            type="submit"
            disabled={
              submitting ||
              turnstileUnavailable ||
              email.trim().length === 0 ||
              turnstileToken.trim().length === 0
            }
            className="inline-flex min-h-[44px] w-full items-center justify-center rounded-lg bg-[#1D4ED8] px-4 py-2.5 text-sm font-semibold text-white transition-[color,background-color,border-color] hover:bg-[#1E40AF] active:bg-[#1E3A8A] disabled:border disabled:border-[#D8DEE8] disabled:bg-[#E9EDF3] disabled:text-[#526174]"
          >
            {submitting ? copy.sendingCode : copy.sendCode}
          </button>
        </form>
      ) : (
        <form
          onSubmit={handleVerifyOtp}
          className="space-y-4"
          data-v1-login-form="otp-verify"
          noValidate
        >
          <div className="space-y-1">
            <p className="text-sm leading-6 text-[#526174]">
              {copy.codeSentPrefix}{" "}
              <span className="font-semibold text-[#17212F] break-all">
                {email}
              </span>
              {" · "}
              {copy.codeExpires(expiryMinutes)}
            </p>
            <button
              type="button"
              onClick={() => {
                setStep("email");
                setOtp("");
                setErrorCode(null);
                setTurnstileWidgetError(false);
                resetTurnstileState();
              }}
              className="inline-flex min-h-[44px] items-center rounded-lg text-sm font-medium text-[#1D4ED8] underline underline-offset-4 transition-[color,background-color,border-color] hover:text-[#1E40AF] active:text-[#1E3A8A]"
            >
              {copy.changeEmail}
            </button>
          </div>

          <div>
            <label
              htmlFor={otpInputId}
              className="block text-sm font-medium text-[#17212F]"
            >
              {copy.otpLabel}
            </label>
            <input
              id={otpInputId}
              name="otp"
              type="text"
              inputMode="numeric"
              pattern="[0-9]{6}"
              maxLength={6}
              autoComplete="one-time-code"
              required
              aria-invalid={
                errorCode === "INVALID_INPUT" || errorCode === "INVALID_OTP"
                  ? "true"
                  : undefined
              }
              aria-describedby={
                errorCode === "INVALID_INPUT" || errorCode === "INVALID_OTP"
                  ? alertId
                  : undefined
              }
              value={otp}
              onChange={(event) =>
                setOtp(event.target.value.replace(/\D/g, "").slice(0, 6))
              }
              placeholder="000000"
              className="mt-1.5 block min-h-[44px] w-full rounded-lg border border-[#768396] bg-white px-3.5 py-2.5 text-center font-mono tabular-nums text-lg tracking-[0.3em] text-[#17212F] placeholder:text-[#526174] focus:border-[#1D4ED8]"
            />
          </div>

          <div>
            <label
              htmlFor={displayNameInputId}
              className="block text-sm font-medium text-[#17212F]"
            >
              {copy.displayNameLabel}
            </label>
            <input
              id={displayNameInputId}
              name="displayName"
              type="text"
              autoComplete="name"
              maxLength={120}
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              placeholder={copy.displayNamePlaceholder}
              className="mt-1.5 block min-h-[44px] w-full rounded-lg border border-[#768396] bg-white px-3.5 py-2.5 text-base text-[#17212F] placeholder:text-[#526174] focus:border-[#1D4ED8]"
            />
          </div>

          <button
            type="submit"
            disabled={submitting || otp.length !== 6}
            className="inline-flex min-h-[44px] w-full items-center justify-center rounded-lg bg-[#1D4ED8] px-4 py-2.5 text-sm font-semibold text-white transition-[color,background-color,border-color] hover:bg-[#1E40AF] active:bg-[#1E3A8A] disabled:border disabled:border-[#D8DEE8] disabled:bg-[#E9EDF3] disabled:text-[#526174]"
          >
            {submitting ? copy.verifyingCode : copy.verifyCode}
          </button>
        </form>
      )}

      <div className="border-t border-[#D8DEE8] pt-5">
        {googleEnabled ? (
          <button
            type="button"
            onClick={handleGoogleSignIn}
            disabled={googleSubmitting}
            className="inline-flex min-h-[44px] w-full items-center justify-center rounded-lg border border-[#768396] bg-white px-4 py-2.5 text-sm font-semibold text-[#17212F] transition-[color,background-color,border-color] hover:bg-[#F7F8FA] active:bg-[#E9EDF3] disabled:border-[#D8DEE8] disabled:bg-[#F7F8FA] disabled:text-[#526174]"
          >
            {googleSubmitting ? copy.googleRedirecting : copy.googleContinue}
          </button>
        ) : (
          <p
            className="text-center text-sm text-[#526174]"
            data-v1-google-state="disabled"
          >
            {copy.googleDisabled}
          </p>
        )}
      </div>
    </div>
  );
}

export function V1LoginCard({ state }: { state: V1LoginPageState }) {
  const [locale, setLocale] = useState<LoginLocale>("th");
  const initialDocLangRef = useRef("th");
  const copy = LOGIN_COPY[locale];

  useEffect(() => {
    initialDocLangRef.current = document.documentElement.lang || "th";
    return () => {
      document.documentElement.lang = initialDocLangRef.current;
    };
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const cardClassName =
    "w-full max-w-[420px] rounded-xl border border-[#D8DEE8] bg-white p-6 shadow-[0_2px_8px_rgb(15_23_42/0.06)] sm:p-8";

  if (state.kind === "unavailable") {
    return (
      <section lang={locale} className={cardClassName}>
        <V1CardHeader locale={locale} onLocaleChange={setLocale} />
        <h1 className="mt-6 text-2xl leading-8 font-semibold tracking-tight text-[#17212F]">
          {copy.headingUnavailable}
        </h1>
        <div
          role="alert"
          className="mt-5 rounded-lg border border-[#C93B3B] bg-[#FFF5F5] px-4 py-3 text-sm text-[#B91C1C]"
        >
          {copy.unavailableMessage(state.code)}
        </div>
      </section>
    );
  }

  if (state.kind === "authenticated") {
    return (
      <section lang={locale} className={cardClassName}>
        <V1CardHeader locale={locale} onLocaleChange={setLocale} />
        <h1 className="mt-6 text-2xl leading-8 font-semibold tracking-tight text-[#17212F]">
          {copy.headingAuthenticated}
        </h1>
        <p className="mt-2 text-sm leading-6 text-[#526174]">
          {copy.signedInAs}{" "}
          <span className="font-semibold text-[#17212F] break-all">
            {state.email}
          </span>
        </p>

        <div className="mt-6 space-y-3">
          <Link
            href={state.nextPath}
            className="inline-flex min-h-[44px] w-full items-center justify-center rounded-lg bg-[#1D4ED8] px-4 py-2.5 text-sm font-semibold text-white transition-[color,background-color,border-color] hover:bg-[#1E40AF] active:bg-[#1E3A8A]"
          >
            {copy.continueLabel}
          </Link>
          <V1SignOutButton locale={locale} />
        </div>
      </section>
    );
  }

  return (
    <section lang={locale} className={cardClassName}>
      <V1CardHeader locale={locale} onLocaleChange={setLocale} />
      <h1 className="mt-6 text-2xl leading-8 font-semibold tracking-tight text-[#17212F]">
        {copy.headingSignIn}
      </h1>

      <LoginOtpClient
        turnstileSiteKey={state.turnstileSiteKey}
        isLocalMock={state.isLocalMock}
        googleEnabled={state.googleEnabled}
        initialError={state.initialError}
        nextPath={state.nextPath}
        locale={locale}
      />
    </section>
  );
}
