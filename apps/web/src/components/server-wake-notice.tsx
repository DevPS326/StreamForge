"use client";

import { useEffect, useState } from "react";

// The free demo API sleeps when idle and takes about a minute to wake. Ping it as soon as
// the page opens; if it is slow to answer, say so instead of leaving the visitor guessing.
// Any HTTP answer (even 401 for a signed-out visitor) means the API is awake.
export function ServerWakeNotice() {
  const [state, setState] = useState<"checking" | "waking" | "awake" | "down">(
    "checking",
  );
  useEffect(() => {
    let settled = false;
    const slow = setTimeout(() => {
      if (!settled) setState("waking");
    }, 2500);
    fetch("/api/v1/auth/me", {
      cache: "no-store",
      credentials: "include",
      signal: AbortSignal.timeout(120_000),
    })
      .then(() => setState("awake"))
      .catch(() => setState("down"))
      .finally(() => {
        settled = true;
        clearTimeout(slow);
      });
    return () => {
      settled = true;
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
        ? "Waking the free demo server. It sleeps when idle, so the first request can take about a minute."
        : "The demo server did not answer. Please try again in a minute, or watch the recorded walkthrough below."}
    </p>
  );
}
