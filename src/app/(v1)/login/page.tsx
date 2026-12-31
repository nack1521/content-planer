import type { Metadata } from "next";
import { headers } from "next/headers";
import { V1LoginView } from "@/components/v1/auth/V1LoginView";
import { resolveV1LoginPageState } from "@/lib/v1/auth/login-page";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "เข้าสู่ระบบ",
};

interface LoginPageProps {
  searchParams: Promise<{
    next?: string | string[];
    error?: string | string[];
  }>;
}

export default async function LoginPage({ searchParams }: LoginPageProps) {
  const [requestHeaders, params] = await Promise.all([headers(), searchParams]);
  const state = await resolveV1LoginPageState({
    requestHeaders,
    rawNext: params.next,
    rawError: params.error,
  });

  return <V1LoginView state={state} />;
}
