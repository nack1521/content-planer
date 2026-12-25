"use client";

import { useActionState } from "react";
import {
  runRuntimeSpikeAction,
  type RuntimeSpikeActionState,
} from "@/app/v1/runtime-spike/actions";

const INITIAL_STATE: RuntimeSpikeActionState = { status: "idle" };

export function SpikeActionForm() {
  const [state, formAction, isPending] = useActionState(
    runRuntimeSpikeAction,
    INITIAL_STATE
  );

  return (
    <form action={formAction} className="mt-4 space-y-3">
      <button
        type="submit"
        disabled={isPending}
        className="rounded-lg bg-[#1D4ED8] px-4 py-2 text-sm font-medium text-white disabled:opacity-60"
      >
        {isPending ? "Running probe..." : "Run D1 / KV / R2 Server Action Probe"}
      </button>

      {state.status === "error" && (
        <p
          role="alert"
          data-spike-action-status={state.httpStatus}
          className="rounded-lg border border-[#D8DEE8] bg-white p-3 text-sm text-[#B91C1C]"
        >
          Action denied ({state.httpStatus}): {state.code}
        </p>
      )}

      {state.status === "ok" && (
        <pre
          data-spike-action-status="200"
          className="overflow-x-auto rounded-lg border border-[#D8DEE8] bg-white p-3 text-xs text-[#17212F]"
        >
          {JSON.stringify(state, null, 2)}
        </pre>
      )}
    </form>
  );
}
