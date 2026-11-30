"use client";

import { useEffect, useState } from "react";
import { waitForApi } from "@/lib/api";

// The free demo API sleeps when idle and takes about a minute to wake. Ping it as soon as
// the page opens; if it is slow to answer, say so instead of leaving the visitor guessing.
// While it wakes, the proxy answers 502/503/504, so only a real API answer counts as awake.
export function ServerWakeNotice() {
  const [state, setState] = useState<"checking" | "waking" | "awake" | "down">(
    "checking",
  );
  useEffect(() => {
    const controller = new AbortController();
    const slow = setTimeout(
      () => setState((s) => (s === "checking" ? "waking" : s)),
      2500,
    );
    waitForApi(120_000, controller.signal).then((awake) => {
      clearTimeout(slow);
      if (!controller.signal.aborted) setState(awake ? "awake" : "down");
    });
    return () => {
      controller.abort();
      clearTimeout(slow);
    };
  }, []);
  if (state === "checking" || state === "awake") return null;
  return (
    <p
      role="status"
      aria-live="polite"
      className="rounded-xl border border-line bg-surface px-4 py-3 text-sm"
    >
      {state === "waking"
        ? "Waking the free demo server. It sleeps when idle, so the first request can take about a minute. You can fill in the form meanwhile; it will go through once the server is up."
        : "The demo server did not answer. Please try again in a minute, or watch the recorded walkthrough on the demo page."}
    </p>
  );
}
