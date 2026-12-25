import { NextResponse } from "next/server";
import { resolveVerifiedIdentity } from "@/lib/v1/auth/identity-adapter";
import { runBindingsRoundTripProbe } from "@/lib/v1/runtime/probe";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store",
} as const;

export async function GET(request: Request): Promise<NextResponse> {
  const resolution = await resolveVerifiedIdentity(request.headers);
  if (!resolution.ok) {
    return NextResponse.json(
      resolution.code === "RUNTIME_BINDING_MISSING"
        ? { ok: false, code: resolution.code, missing: resolution.missing }
        : { ok: false, code: resolution.code },
      {
        status: resolution.status,
        headers: NO_STORE_HEADERS,
      }
    );
  }

  return NextResponse.json(
    {
      ok: true,
      cpEnv: resolution.bindings.cpEnv,
      identity: {
        issuer: resolution.identity.issuer,
        subject: resolution.identity.subject,
        email: resolution.identity.email,
        emailVerified: resolution.identity.emailVerified,
        domainUserId: resolution.identity.domainUserId,
      },
    },
    {
      status: 200,
      headers: NO_STORE_HEADERS,
    }
  );
}

export async function POST(request: Request): Promise<NextResponse> {
  const resolution = await resolveVerifiedIdentity(request.headers);
  if (!resolution.ok) {
    return NextResponse.json(
      resolution.code === "RUNTIME_BINDING_MISSING"
        ? { ok: false, code: resolution.code, missing: resolution.missing }
        : { ok: false, code: resolution.code },
      {
        status: resolution.status,
        headers: NO_STORE_HEADERS,
      }
    );
  }

  const probe = await runBindingsRoundTripProbe(
    resolution.bindings,
    resolution.identity.subject
  );

  return NextResponse.json(
    {
      ok: probe.d1Ok && probe.kvOk && probe.r2Ok,
      identity: {
        issuer: resolution.identity.issuer,
        subject: resolution.identity.subject,
        email: resolution.identity.email,
      },
      probe,
    },
    {
      status: 200,
      headers: NO_STORE_HEADERS,
    }
  );
}
