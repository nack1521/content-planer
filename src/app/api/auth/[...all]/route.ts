import { NextResponse } from "next/server";
import { createV1Auth } from "@/lib/v1/auth/better-auth";
import { getV1RuntimeBindings } from "@/lib/v1/runtime/cloudflare";

export const dynamic = "force-dynamic";

async function handleAuthRequest(request: Request): Promise<Response> {
  const bindingResult = await getV1RuntimeBindings();
  if (!bindingResult.ok) {
    return NextResponse.json(
      {
        error: bindingResult.code,
        missing: bindingResult.missing,
      },
      {
        status: 503,
        headers: {
          "Cache-Control": "private, no-store",
        },
      }
    );
  }

  const auth = createV1Auth(bindingResult.bindings);
  const response = await auth.handler(request);
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "private, no-store");

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function GET(request: Request): Promise<Response> {
  return handleAuthRequest(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleAuthRequest(request);
}
