import Link from "next/link";
import {
  LoginOtpClient,
  V1SignOutButton,
} from "@/app/v1/login/LoginOtpClient";
import type { V1LoginPageState } from "@/lib/v1/auth/login-page";

export function V1LoginView({ state }: { state: V1LoginPageState }) {
  if (state.kind === "unavailable") {
    return (
      <main
        className="mx-auto max-w-lg px-6 py-12"
        data-v1-page="login"
        data-v1-login-state="unavailable"
        data-v1-login-code={state.code}
      >
        <section className="rounded-2xl border border-[#D8DEE8] bg-white p-6 shadow-sm">
          <p className="text-xs font-semibold uppercase tracking-wide text-[#526174]">
            gridQ · Sign In
          </p>
          <h1 className="mt-1 text-2xl font-semibold text-[#17212F]">
            ระบบเข้าสู่ระบบยังไม่พร้อมใช้งาน
          </h1>
          <div className="mt-4 rounded-xl border border-[#F1C4C4] bg-[#FFF5F5] p-4 text-sm text-[#8F1D1D]">
            <p className="font-medium">
              ไม่สามารถเชื่อมต่อบริการพื้นฐานได้ในขณะนี้ ({state.code})
            </p>
            <p className="mt-1 text-xs text-[#A43A3A]">
              Authentication is temporarily unavailable due to missing runtime bindings ({state.code}).
            </p>
          </div>
        </section>
      </main>
    );
  }

  if (state.kind === "authenticated") {
    return (
      <main
        className="mx-auto max-w-lg px-6 py-12"
        data-v1-page="login"
        data-v1-login-state="authenticated"
      >
        <section className="rounded-2xl border border-[#D8DEE8] bg-white p-6 shadow-sm">
          <p className="text-xs font-semibold uppercase tracking-wide text-[#526174]">
            gridQ · Signed In
          </p>
          <h1 className="mt-1 text-2xl font-semibold text-[#17212F]">
            เข้าสู่ระบบอยู่แล้ว
          </h1>
          <p className="mt-1 text-sm text-[#526174]">
            Signed in as{" "}
            <span className="font-semibold text-[#17212F] break-all">
              {state.email}
            </span>
          </p>

          <div className="mt-5 space-y-3">
            <Link
              href={state.nextPath}
              className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl bg-[#17212F] px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-[#243247]"
            >
              ไปยัง {state.nextPath} / Continue
            </Link>
            <V1SignOutButton />
          </div>
        </section>
      </main>
    );
  }

  return (
    <main
      className="mx-auto max-w-lg px-6 py-12"
      data-v1-page="login"
      data-v1-login-state="unauthenticated"
    >
      <section className="rounded-2xl border border-[#D8DEE8] bg-white p-6 shadow-sm">
        <p className="text-xs font-semibold uppercase tracking-wide text-[#526174]">
          gridQ · Passwordless Sign In
        </p>
        <h1 className="mt-1 text-2xl font-semibold text-[#17212F]">
          เข้าสู่ระบบด้วยอีเมล
        </h1>
        <p className="mt-1 text-sm text-[#526174]">
          รับรหัสยืนยัน 6 หลักทางอีเมลโดยไม่ต้องใช้รหัสผ่าน · Sign in with a 6-digit email code, no password required.
        </p>

        <LoginOtpClient
          turnstileSiteKey={state.turnstileSiteKey}
          isLocalMock={state.isLocalMock}
          googleEnabled={state.googleEnabled}
          initialError={state.initialError}
          nextPath={state.nextPath}
        />
      </section>
    </main>
  );
}
