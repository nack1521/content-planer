import { headers } from "next/headers";
import { resolveVerifiedIdentity } from "@/lib/v1/auth/identity-adapter";
import { SpikeActionForm } from "@/app/v1/runtime-spike/SpikeActionForm";

export const dynamic = "force-dynamic";

export default async function RuntimeSpikePage() {
  const requestHeaders = await headers();
  const resolution = await resolveVerifiedIdentity(requestHeaders);

  if (!resolution.ok) {
    return (
      <main
        className="mx-auto max-w-xl p-6"
        data-runtime-spike-state="denied"
        data-runtime-spike-status={resolution.status}
        data-runtime-spike-code={resolution.code}
      >
        <h1 className="text-2xl font-semibold text-[#17212F]">
          U01 Runtime Spike — Access Denied
        </h1>
        <p className="mt-2 text-sm text-[#526174]">
          Fail-closed guard rejected this request ({resolution.status}: {resolution.code}).
        </p>
      </main>
    );
  }

  return (
    <main
      className="mx-auto max-w-xl p-6"
      data-runtime-spike-state="verified"
      data-runtime-spike-env={resolution.bindings.cpEnv}
    >
      <h1 className="text-2xl font-semibold text-[#17212F]">
        U01 Runtime Spike — Verified Workers SSR
      </h1>
      <dl className="mt-4 space-y-1 rounded-xl border border-[#D8DEE8] bg-white p-4 text-sm">
        <div>
          <dt className="inline font-medium">Issuer:</dt>{" "}
          <dd className="inline">{resolution.identity.issuer}</dd>
        </div>
        <div>
          <dt className="inline font-medium">Subject:</dt>{" "}
          <dd className="inline">{resolution.identity.subject}</dd>
        </div>
        <div>
          <dt className="inline font-medium">Email:</dt>{" "}
          <dd className="inline">{resolution.identity.email}</dd>
        </div>
        <div>
          <dt className="inline font-medium">Environment:</dt>{" "}
          <dd className="inline">{resolution.bindings.cpEnv}</dd>
        </div>
      </dl>

      <SpikeActionForm />
    </main>
  );
}
