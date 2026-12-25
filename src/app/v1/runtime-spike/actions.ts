"use server";

import { headers } from "next/headers";
import { resolveVerifiedIdentity } from "@/lib/v1/auth/identity-adapter";
import {
  runBindingsRoundTripProbe,
  type RuntimeProbeResult,
} from "@/lib/v1/runtime/probe";

export type RuntimeSpikeActionState =
  | {
      status: "idle";
    }
  | {
      status: "error";
      httpStatus: 401 | 403 | 503;
      code: string;
    }
  | {
      status: "ok";
      httpStatus: 200;
      code: "OK";
      subject: string;
      probe: RuntimeProbeResult;
    };

export async function runRuntimeSpikeAction(
  _previousState: RuntimeSpikeActionState,
  _formData: FormData
): Promise<RuntimeSpikeActionState> {
  void _previousState;
  void _formData;

  const requestHeaders = await headers();
  const resolution = await resolveVerifiedIdentity(requestHeaders);

  if (!resolution.ok) {
    return {
      status: "error",
      httpStatus: resolution.status,
      code: resolution.code,
    };
  }

  const probe = await runBindingsRoundTripProbe(
    resolution.bindings,
    resolution.identity.subject
  );

  return {
    status: "ok",
    httpStatus: 200,
    code: "OK",
    subject: resolution.identity.subject,
    probe,
  };
}
