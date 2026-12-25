"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useRef, useState } from "react";

const TURNSTILE_SCRIPT_SRC =
  "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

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

const ERROR_MESSAGES: Record<string, { th: string; en: string }> = {
  TURNSTILE_FAILED: {
    th: "การยืนยันตัวตนป้องกันบอตไม่ผ่านหรือหมดอายุ กรุณาลองใหม่อีกครั้ง",
    en: "Bot verification failed or expired. Please complete Turnstile again.",
  },
  RATE_LIMITED: {
    th: "คุณทำรายการบ่อยเกินไป กรุณารอสักครู่ (อย่างน้อย 60 วินาที) แล้วลองใหม่",
    en: "Too many requests. Please wait a moment (at least 60 seconds) and try again.",
  },
  EMAIL_DELIVERY_FAILED: {
    th: "ไม่สามารถส่งอีเมลรหัส OTP ได้ในขณะนี้ กรุณาลองใหม่อีกครั้ง",
    en: "Unable to deliver the OTP email right now. Please try again shortly.",
  },
  INVALID_OTP: {
    th: "รหัส OTP 6 หลักไม่ถูกต้อง กรุณาตรวจสอบและกรอกใหม่",
    en: "The 6-digit OTP code is invalid. Please check your email and try again.",
  },
  OTP_EXPIRED: {
    th: "รหัส OTP หมดอายุแล้ว กรุณากดขอรหัสใหม่",
    en: "Your OTP code has expired. Please request a new code.",
  },
  TOO_MANY_ATTEMPTS: {
    th: "กรอกรหัสผิดเกินจำนวนครั้งที่กำหนด กรุณาขอรหัส OTP ใหม่",
    en: "Too many incorrect attempts. Please request a new OTP code.",
  },
  USER_SUSPENDED: {
    th: "บัญชีนี้ถูกระงับการใช้งาน ไม่สามารถเข้าสู่ระบบได้",
    en: "This account is suspended and cannot sign in.",
  },
  EMAIL_UNVERIFIED: {
    th: "อีเมลนี้ยังไม่ได้รับการยืนยัน กรุณาเข้าสู่ระบบด้วยรหัส OTP",
    en: "This email is not verified. Please sign in using Email OTP.",
  },
  CONFLICT: {
    th: "พบข้อมูลบัญชีซ้ำซ้อนสำหรับอีเมลนี้ กรุณาติดต่อผู้ดูแลระบบ",
    en: "An account conflict occurred for this email. Please contact support.",
  },
  CSRF_ORIGIN_DENIED: {
    th: "ไม่สามารถยืนยันต้นทางของคำขอได้ กรุณารีเฟรชหน้าแล้วลองใหม่",
    en: "Request origin check failed. Please refresh the page and try again.",
  },
  INVALID_INPUT: {
    th: "ข้อมูลที่กรอกไม่ถูกต้อง กรุณาตรวจสอบอีเมลหรือรหัส 6 หลักอีกครั้ง",
    en: "Invalid input. Please check your email address or 6-digit code.",
  },
  SERVICE_UNAVAILABLE: {
    th: "ระบบขัดข้องชั่วคราว กรุณาลองใหม่อีกครั้งในอีกสักครู่",
    en: "Service is temporarily unavailable. Please try again in a moment.",
  },
  PROVIDER_NOT_CONFIGURED: {
    th: "การเข้าสู่ระบบด้วย Google ยังไม่ได้เปิดใช้งานในสภาพแวดล้อมนี้",
    en: "Google sign-in is not configured in this environment.",
  },
  ACCOUNT_NOT_LINKED: {
    th: "ไม่สามารถเชื่อมบัญชี Google กับอีเมลนี้ได้ เนื่องจากสถานะการยืนยันอีเมลไม่ครบถ้วน",
    en: "Unable to link this Google account because verified email ownership could not be confirmed.",
  },
  OAUTH_ERROR: {
    th: "การเข้าสู่ระบบด้วย Google ไม่สำเร็จ กรุณาลองใหม่อีกครั้ง",
    en: "Google sign-in did not complete. Please try again.",
  },
};

function getErrorCopy(code: string): { th: string; en: string } {
  return (
    ERROR_MESSAGES[code] ?? {
      th: `เกิดข้อผิดพลาด (${code}) กรุณาลองใหม่อีกครั้ง`,
      en: `Something went wrong (${code}). Please try again.`,
    }
  );
}

export function V1SignOutButton({ onSignedOut }: { onSignedOut?: () => void }) {
  const router = useRouter();
  const [signingOut, setSigningOut] = useState(false);
  const [errorCode, setErrorCode] = useState<string | null>(null);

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

  const errCopy = errorCode ? getErrorCopy(errorCode) : null;

  return (
    <div className="space-y-2">
      <button
        type="button"
        onClick={handleSignOut}
        disabled={signingOut}
        className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl border border-[#D8DEE8] bg-white px-4 py-2.5 text-sm font-semibold text-[#17212F] transition hover:bg-[#F5F7FA] disabled:opacity-60"
      >
        {signingOut
          ? "กำลังออกจากระบบ... / Signing out..."
          : "ออกจากระบบ / Sign Out"}
      </button>
      {errCopy && (
        <div
          role="alert"
          className="rounded-xl border border-[#F1C4C4] bg-[#FFF5F5] p-3 text-xs text-[#8F1D1D]"
        >
          <p>{errCopy.th}</p>
          <p className="mt-0.5 text-[#A43A3A]">{errCopy.en}</p>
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
}: LoginOtpClientProps) {
  const emailInputId = useId();
  const mockTokenInputId = useId();
  const displayNameInputId = useId();
  const otpInputId = useId();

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

  const useRealTurnstile = Boolean(turnstileSiteKey);
  const useLocalMockTurnstile = !useRealTurnstile && isLocalMock;
  const turnstileUnavailable = !useRealTurnstile && !useLocalMockTurnstile;

  const resetTurnstileState = useCallback(() => {
    setTurnstileToken("");
    if (widgetIdRef.current && typeof window !== "undefined" && window.turnstile) {
      try {
        window.turnstile.reset(widgetIdRef.current);
      } catch {
        // Widget may already be unmounted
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
            // ignore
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
      if (widgetIdRef.current && typeof window !== "undefined" && window.turnstile) {
        try {
          window.turnstile.remove(widgetIdRef.current);
        } catch {
          // ignore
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
    if (!trimmedEmail) {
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
          typeof data.expiresInSeconds === "number" ? data.expiresInSeconds : 300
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

  const errCopy = errorCode ? getErrorCopy(errorCode) : null;

  if (step === "verified" && verifiedInfo) {
    return (
      <div
        className="mt-5 space-y-4"
        data-v1-login-state="verified"
      >
        <div className="rounded-xl border border-[#B7E4C7] bg-[#F1FAF5] p-4 text-sm text-[#1B4332]">
          <p className="font-semibold">
            เข้าสู่ระบบสำเร็จแล้ว / Signed in successfully
          </p>
          <dl className="mt-2 space-y-1 text-xs">
            <div>
              <dt className="inline font-medium">อีเมล / Email:</dt>{" "}
              <dd className="inline break-all">{verifiedInfo.email}</dd>
            </div>
            <div>
              <dt className="inline font-medium">Personal Workspace:</dt>{" "}
              <dd className="inline font-mono">
                {verifiedInfo.personalWorkspaceId}
              </dd>
            </div>
          </dl>
        </div>

        <Link
          href={nextPath}
          className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl bg-[#17212F] px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-[#243247]"
        >
          ดำเนินการต่อ / Continue to {nextPath}
        </Link>

        <V1SignOutButton
          onSignedOut={() => {
            setVerifiedInfo(null);
            setOtp("");
            setStep("email");
            setErrorCode(null);
          }}
        />
      </div>
    );
  }

  return (
    <div className="mt-5 space-y-5">
      {errCopy && (
        <div
          role="alert"
          aria-live="polite"
          data-v1-login-error={errorCode ?? undefined}
          className="rounded-xl border border-[#F1C4C4] bg-[#FFF5F5] p-3.5 text-sm text-[#8F1D1D]"
        >
          <p className="font-medium">{errCopy.th}</p>
          <p className="mt-1 text-xs text-[#A43A3A]">{errCopy.en}</p>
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
              อีเมล / Email address
            </label>
            <input
              id={emailInputId}
              name="email"
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="name@example.com"
              className="mt-1.5 block min-h-[44px] w-full rounded-xl border border-[#CBD5E1] bg-white px-3.5 py-2.5 text-base text-[#17212F] placeholder:text-[#94A3B8] focus:border-[#17212F] focus:outline-none"
            />
          </div>

          {turnstileUnavailable && (
            <div
              role="alert"
              data-v1-turnstile-state="unconfigured"
              className="rounded-xl border border-[#F1C4C4] bg-[#FFF5F5] p-3 text-xs text-[#8F1D1D]"
            >
              <p className="font-medium">
                ยังไม่ได้ตั้งค่า Cloudflare Turnstile สำหรับหน้านี้ จึงปิดการส่งรหัส OTP ชั่วคราว
              </p>
              <p className="mt-1 text-[#A43A3A]">
                Cloudflare Turnstile site key is not configured. Sending OTP is disabled (fail-closed).
              </p>
            </div>
          )}

          {useRealTurnstile && (
            <div className="space-y-2" data-v1-turnstile-state="widget">
              <div
                ref={turnstileContainerRef}
                className="min-h-[65px]"
                aria-label="Cloudflare Turnstile verification"
              />
              {turnstileWidgetError && (
                <p className="text-xs text-[#8F1D1D]" role="alert">
                  โหลดวิดเจ็ต Turnstile ไม่สำเร็จ กรุณารีเฟรชหน้าแล้วลองใหม่ / Failed to load Turnstile widget. Please reload and try again.
                </p>
              )}
            </div>
          )}

          {useLocalMockTurnstile && (
            <div
              className="space-y-2 rounded-xl border border-[#D8DEE8] bg-[#F8FAFC] p-3"
              data-v1-turnstile-state="local-mock"
            >
              <label
                htmlFor={mockTokenInputId}
                className="block text-xs font-medium text-[#334155]"
              >
                Local Mock Turnstile Token (สำหรับพัฒนาในเครื่องเท่านั้น / Local dev only)
              </label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  id={mockTokenInputId}
                  type="text"
                  value={turnstileToken}
                  onChange={(event) => setTurnstileToken(event.target.value)}
                  placeholder="mock-turnstile-ok-..."
                  className="min-h-[44px] flex-1 rounded-xl border border-[#CBD5E1] bg-white px-3 py-2 text-sm text-[#17212F] placeholder:text-[#94A3B8] focus:border-[#17212F] focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => {
                    setTurnstileToken(generateLocalMockTurnstileToken());
                    setErrorCode(null);
                  }}
                  className="min-h-[44px] shrink-0 rounded-xl border border-[#CBD5E1] bg-white px-3.5 py-2 text-xs font-semibold text-[#17212F] transition hover:bg-[#F1F5F9]"
                >
                  สร้าง Mock Token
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
            className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl bg-[#17212F] px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-[#243247] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {submitting
              ? "กำลังส่งรหัส 6 หลัก... / Sending 6-digit code..."
              : "ส่งรหัส OTP 6 หลักทางอีเมล / Send 6-digit Email OTP"}
          </button>
        </form>
      ) : (
        <form
          onSubmit={handleVerifyOtp}
          className="space-y-4"
          data-v1-login-form="otp-verify"
          noValidate
        >
          <div className="rounded-xl border border-[#D8DEE8] bg-[#F8FAFC] p-3.5 text-sm text-[#334155]">
            <p>
              ส่งรหัส 6 หลักไปที่{" "}
              <span className="font-semibold text-[#17212F] break-all">
                {email}
              </span>{" "}
              แล้ว (มีอายุ {Math.max(1, Math.round(expiresInSeconds / 60))} นาที)
            </p>
            <p className="mt-1 text-xs text-[#64748B]">
              We sent a 6-digit code to {email} (valid for{" "}
              {Math.max(1, Math.round(expiresInSeconds / 60))} minutes).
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
              className="mt-2 inline-flex min-h-[44px] items-center text-xs font-semibold text-[#17212F] underline underline-offset-4 hover:text-[#334155]"
            >
              เปลี่ยนอีเมลหรือขอรหัสใหม่ / Change email or request a new code
            </button>
          </div>

          <div>
            <label
              htmlFor={otpInputId}
              className="block text-sm font-medium text-[#17212F]"
            >
              รหัสยืนยัน 6 หลัก / 6-digit OTP code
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
              value={otp}
              onChange={(event) =>
                setOtp(event.target.value.replace(/\D/g, "").slice(0, 6))
              }
              placeholder="000000"
              className="mt-1.5 block min-h-[44px] w-full rounded-xl border border-[#CBD5E1] bg-white px-3.5 py-2.5 text-center font-mono text-lg tracking-[0.35em] text-[#17212F] placeholder:text-[#94A3B8] focus:border-[#17212F] focus:outline-none"
            />
          </div>

          <div>
            <label
              htmlFor={displayNameInputId}
              className="block text-sm font-medium text-[#17212F]"
            >
              ชื่อแสดงผล (ไม่บังคับ) / Display name (optional)
            </label>
            <input
              id={displayNameInputId}
              name="displayName"
              type="text"
              autoComplete="name"
              maxLength={120}
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              placeholder="ใช้สำหรับสร้างบัญชีครั้งแรก / Used for first-time setup"
              className="mt-1.5 block min-h-[44px] w-full rounded-xl border border-[#CBD5E1] bg-white px-3.5 py-2.5 text-base text-[#17212F] placeholder:text-[#94A3B8] focus:border-[#17212F] focus:outline-none"
            />
          </div>

          <button
            type="submit"
            disabled={submitting || otp.length !== 6}
            className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl bg-[#17212F] px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-[#243247] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {submitting
              ? "กำลังยืนยันรหัส... / Verifying code..."
              : "ยืนยันและเข้าสู่ระบบ / Verify & Sign In"}
          </button>
        </form>
      )}

      <div className="border-t border-[#E2E8F0] pt-4">
        {googleEnabled ? (
          <button
            type="button"
            onClick={handleGoogleSignIn}
            disabled={googleSubmitting}
            className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl border border-[#CBD5E1] bg-white px-4 py-2.5 text-sm font-semibold text-[#17212F] transition hover:bg-[#F8FAFC] disabled:opacity-60"
          >
            {googleSubmitting
              ? "กำลังเชื่อมต่อ Google... / Redirecting to Google..."
              : "เข้าสู่ระบบด้วย Google / Continue with Google"}
          </button>
        ) : (
          <p
            className="text-center text-xs text-[#6B7A8C]"
            data-v1-google-state="disabled"
          >
            การเข้าสู่ระบบด้วย Google ปิดไว้ชั่วคราวสำหรับ Preview รอบนี้ · Google sign-in is disabled for this Preview rollout.
          </p>
        )}
      </div>
    </div>
  );
}
