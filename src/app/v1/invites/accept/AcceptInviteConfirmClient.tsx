"use client";

import { useState } from "react";

interface AcceptInviteConfirmClientProps {
  hasToken: boolean;
}

type InviteState =
  | { status: "idle" }
  | { status: "submitting" }
  | { status: "accepted"; workspaceId: string; role: string }
  | { status: "error"; code: string };

const ERROR_LABELS: Record<string, string> = {
  UNAUTHENTICATED:
    "กรุณาเข้าสู่ระบบด้วยอีเมลที่ได้รับเชิญก่อนกดรับคำเชิญ / Please sign in with the invited email before accepting.",
  EMAIL_UNVERIFIED:
    "กรุณายืนยันอีเมลของคุณก่อนรับคำเชิญ / Please verify your email before accepting.",
  INVITE_EMAIL_MISMATCH:
    "อีเมลที่เข้าสู่ระบบไม่ตรงกับคำเชิญนี้ / Signed-in email does not match this invite.",
  INVITE_EXPIRED: "คำเชิญนี้หมดอายุแล้ว / This invite has expired.",
  INVITE_REVOKED: "คำเชิญนี้ถูกยกเลิกแล้ว / This invite was revoked.",
  INVITE_ALREADY_USED: "คำเชิญนี้ถูกตอบรับไปแล้ว / This invite was already accepted.",
  NOT_FOUND: "ไม่พบคำเชิญที่ใช้งานได้ / Invite not found.",
  CSRF_ORIGIN_DENIED: "ไม่สามารถยืนยันต้นทางคำขอได้ / Origin verification failed.",
};

export function AcceptInviteConfirmClient({
  hasToken,
}: AcceptInviteConfirmClientProps) {
  const [state, setState] = useState<InviteState>({ status: "idle" });

  async function handleAccept(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (state.status === "submitting") {
      return;
    }

    const token = new URLSearchParams(window.location.search).get("token")?.trim() ?? "";
    if (!token) {
      setState({ status: "error", code: "INVALID_INPUT" });
      return;
    }

    setState({ status: "submitting" });
    try {
      const response = await fetch("/api/v1/invites/accept", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ token }),
      });
      const data = (await response.json().catch(() => null)) as {
        ok?: boolean;
        workspaceId?: string;
        role?: string;
        code?: string;
      } | null;

      if (response.ok && data?.ok && data.workspaceId) {
        setState({
          status: "accepted",
          workspaceId: data.workspaceId,
          role: data.role ?? "",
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
        data-v1-invite-state="missing-token"
      >
        ไม่พบโทเคนคำเชิญในลิงก์นี้ / Missing invite token in URL.
      </div>
    );
  }

  if (state.status === "accepted") {
    return (
      <div
        className="mt-4 rounded-xl border border-[#B7E4C7] bg-[#F1FAF5] p-4 text-sm text-[#1B4332]"
        data-v1-invite-state="accepted"
      >
        <p className="font-semibold">
          เข้าร่วมทีมเรียบร้อยแล้ว / Workspace invite accepted.
        </p>
        <p className="mt-1">
          สิทธิ์ของคุณในทีมนี้คือ <span className="font-medium">{state.role}</span> และ Personal Workspace ของคุณยังคงแยกเป็นส่วนตัวเช่นเดิม
        </p>
      </div>
    );
  }

  return (
    <form
      onSubmit={handleAccept}
      method="POST"
      action="/api/v1/invites/accept"
      className="mt-5 space-y-4"
      data-v1-invite-form="true"
    >
      <p className="text-sm text-[#526174]">
        กดปุ่มด้านล่างเพื่อตอบรับคำเชิญเข้าร่วม Team Workspace ด้วยบัญชีที่เข้าสู่ระบบอยู่ (การเปิดหน้านี้เพียงอย่างเดียวจะยังไม่ใช้โทเคน)
      </p>
      <p className="text-xs text-[#6B7A8C]">
        Click below to accept this workspace invitation with your signed-in account. Opening this link alone does not consume the invite.
      </p>

      {state.status === "error" && (
        <div
          className="rounded-xl border border-[#F1C4C4] bg-[#FFF5F5] p-3 text-sm text-[#8F1D1D]"
          data-v1-invite-error={state.code}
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
          ? "กำลังตอบรับ... / Accepting..."
          : "รับคำเชิญเข้าทีม / Accept Invite"}
      </button>
    </form>
  );
}
