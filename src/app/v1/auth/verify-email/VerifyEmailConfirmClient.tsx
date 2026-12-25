"use client";

import { useState } from "react";

interface VerifyEmailConfirmClientProps {
  hasToken: boolean;
}

type ConfirmState =
  | { status: "idle" }
  | { status: "submitting" }
  | { status: "verified"; userId: string; personalWorkspaceId: string }
  | { status: "error"; code: string };

const ERROR_LABELS: Record<string, string> = {
  INVALID_TOKEN: "ลิงก์ยืนยันไม่ถูกต้อง / Invalid verification link.",
  TOKEN_EXPIRED: "ลิงก์ยืนยันหมดอายุแล้ว กรุณาขอลิงก์ใหม่ / Verification link has expired.",
  TOKEN_ALREADY_USED: "ลิงก์นี้ถูกใช้ยืนยันไปแล้ว / This verification link was already used.",
  CSRF_ORIGIN_DENIED: "ไม่สามารถยืนยันต้นทางคำขอได้ / Origin verification failed.",
};

export function VerifyEmailConfirmClient({ hasToken }: VerifyEmailConfirmClientProps) {
  const [state, setState] = useState<ConfirmState>({ status: "idle" });

  async function handleConfirm(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (state.status === "submitting") {
      return;
    }

    const token = new URLSearchParams(window.location.search).get("token")?.trim() ?? "";
    if (!token) {
      setState({ status: "error", code: "INVALID_TOKEN" });
      return;
    }

    setState({ status: "submitting" });
    try {
      const response = await fetch("/api/v1/auth/verify-email", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ token }),
      });
      const data = (await response.json().catch(() => null)) as {
        ok?: boolean;
        verified?: boolean;
        userId?: string;
        personalWorkspaceId?: string;
        code?: string;
      } | null;

      if (response.ok && data?.ok && data.verified) {
        setState({
          status: "verified",
          userId: data.userId ?? "",
          personalWorkspaceId: data.personalWorkspaceId ?? "",
        });
        return;
      }

      setState({
        status: "error",
        code: data?.code ?? "SERVICE_UNAVAILABLE",
      });
    } catch {
      setState({ status: "error", code: "SERVICE_UNAVAILABLE" });
    }
  }

  if (!hasToken) {
    return (
      <div
        className="mt-4 rounded-xl border border-[#F1C4C4] bg-[#FFF5F5] p-4 text-sm text-[#8F1D1D]"
        data-v1-verify-state="missing-token"
      >
        ไม่พบโทเคนยืนยันอีเมลในลิงก์นี้ / Missing verification token in URL.
      </div>
    );
  }

  if (state.status === "verified") {
    return (
      <div
        className="mt-4 rounded-xl border border-[#B7E4C7] bg-[#F1FAF5] p-4 text-sm text-[#1B4332]"
        data-v1-verify-state="verified"
      >
        <p className="font-semibold">
          ยืนยันอีเมลเรียบร้อยแล้ว / Email verified successfully.
        </p>
        <p className="mt-1">
          บัญชีและ Personal Workspace ของคุณพร้อมใช้งานแล้ว สามารถเข้าสู่ระบบได้ทันที
        </p>
      </div>
    );
  }

  return (
    <form
      onSubmit={handleConfirm}
      method="POST"
      action="/api/v1/auth/verify-email"
      className="mt-5 space-y-4"
      data-v1-verify-form="true"
    >
      <p className="text-sm text-[#526174]">
        กดปุ่มด้านล่างเพื่อยืนยันอีเมลและเปิดใช้งานบัญชีของคุณ (การเปิดลิงก์นี้เพียงอย่างเดียวจะยังไม่ใช้โทเคนเพื่อความปลอดภัย)
      </p>
      <p className="text-xs text-[#6B7A8C]">
        Click below to confirm your email and activate your account. Opening this link alone does not consume the token.
      </p>

      {state.status === "error" && (
        <div
          className="rounded-xl border border-[#F1C4C4] bg-[#FFF5F5] p-3 text-sm text-[#8F1D1D]"
          data-v1-verify-error={state.code}
        >
          {ERROR_LABELS[state.code] ?? `เกิดข้อผิดพลาด (${state.code})`}
        </div>
      )}

      <button
        type="submit"
        disabled={state.status === "submitting"}
        className="inline-flex w-full items-center justify-center rounded-xl bg-[#17212F] px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-[#243247] disabled:opacity-60"
      >
        {state.status === "submitting"
          ? "กำลังยืนยัน... / Verifying..."
          : "ยืนยันอีเมล / Confirm Email"}
      </button>
    </form>
  );
}
