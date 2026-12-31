import { V1LoginCard } from "@/components/v1/auth/LoginOtpClient";
import type { V1LoginPageState } from "@/lib/v1/auth/login-page";

export function V1LoginView({ state }: { state: V1LoginPageState }) {
  return (
    <main
      className="flex min-h-[100dvh] w-full flex-col items-center justify-center px-4 py-8 sm:px-6 sm:py-12"
      data-v1-page="login"
      data-v1-login-state={state.kind}
      data-v1-login-code={state.kind === "unavailable" ? state.code : undefined}
    >
      <V1LoginCard state={state} />
    </main>
  );
}
