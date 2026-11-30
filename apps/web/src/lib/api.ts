export interface User {
  id: string;
  email: string;
  displayName: string | null;
  createdAt: string;
}

export type VideoStatus = "UPLOADING" | "PROCESSING" | "READY" | "FAILED";
export type Sort = "newest" | "oldest" | "title" | "largest";

export interface Video {
  id: string;
  title: string;
  status: VideoStatus;
  size: number;
  mimeType: string;
  createdAt: string;
  updatedAt: string;
  duration: number | null;
  width: number | null;
  height: number | null;
  playbackUrl: string | null;
  thumbnailUrl: string | null;
  shared: boolean;
  sharingEnabled: boolean;
}

export interface VideoList {
  items: Video[];
  nextCursor: string | null;
}

export interface UploadPart {
  partNumber: number;
  size: number;
  etag: string;
}

export interface UploadSession {
  id: string;
  videoId: string;
  filename: string;
  mimeType: string;
  title: string;
  size: number;
  partSize: number;
  partCount: number;
  parts: UploadPart[];
  status: string;
  expiresAt: string;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly reason?: string,
    public readonly retryAt?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

const origin = (process.env.NEXT_PUBLIC_API_ORIGIN || "").replace(/\/+$/, "");

export function mediaUrl(value: string | null): string | undefined {
  if (!value) return undefined;
  return value.startsWith("/") ? origin + value : value;
}

// The free demo API sleeps when idle and takes about a minute to wake. While it wakes, the
// Vercel proxy in front of it answers 502/503/504 instead of waiting.
const GATEWAY_STATUSES = new Set([502, 503, 504]);
const WAKING_MESSAGE =
  "The free demo server is still waking up. Please try again in a minute.";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Poll the API until it answers with something other than a gateway error (any real answer,
 * even 401 for a signed-out visitor, means it is awake). Returns false if it never wakes.
 */
export async function waitForApi(
  maxMs = 100_000,
  signal?: AbortSignal,
): Promise<boolean> {
  const until = Date.now() + maxMs;
  while (Date.now() < until && !signal?.aborted) {
    try {
      const timeout = AbortSignal.timeout(
        Math.max(1_000, Math.min(30_000, until - Date.now())),
      );
      const response = await fetch(origin + "/api/v1/auth/me", {
        cache: "no-store",
        credentials: "include",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (!GATEWAY_STATUSES.has(response.status)) return true;
    } catch {
      // Network error or timeout while the server boots: keep polling.
    }
    if (Date.now() + 3_000 < until) await sleep(3_000);
    else break;
  }
  return false;
}

// Safe to send again after the server wakes: reads, and sign-in/sign-up (a repeated sign-up
// can only answer "email already registered"; it never creates a second account).
function retryable(path: string, method: string) {
  return (
    method === "GET" || path === "/auth/login" || path === "/auth/register"
  );
}

export async function api<T>(
  path: string,
  { body, ...options }: Omit<RequestInit, "body"> & { body?: unknown } = {},
): Promise<T> {
  const headers = new Headers(options.headers);
  headers.set("Accept", "application/json");
  if (body !== undefined) headers.set("Content-Type", "application/json");
  const method = (options.method || "GET").toUpperCase();

  let attempt = 0;
  for (;;) {
    attempt += 1;
    const deadline = AbortSignal.timeout(30_000);
    const signal = options.signal
      ? AbortSignal.any([options.signal, deadline])
      : deadline;
    let response: Response;
    try {
      response = await fetch(origin + "/api/v1" + path, {
        ...options,
        signal,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: "no-store",
        credentials: "include",
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (
        attempt === 1 &&
        retryable(path, method) &&
        (await waitForApi(100_000, options.signal ?? undefined))
      )
        continue;
      if (deadline.aborted)
        throw new ApiError(
          0,
          "StreamForge took too long to respond. Try again.",
        );
      throw new ApiError(
        0,
        "Could not reach StreamForge. Check your connection and try again.",
      );
    }
    if (GATEWAY_STATUSES.has(response.status)) {
      if (
        attempt === 1 &&
        retryable(path, method) &&
        (await waitForApi(100_000, options.signal ?? undefined))
      )
        continue;
      throw new ApiError(response.status, WAKING_MESSAGE);
    }
    const data = await response.json().catch(() => null);
    if (deadline.aborted)
      throw new ApiError(0, "StreamForge took too long to respond. Try again.");
    if (options.signal?.aborted) throw options.signal.reason;
    if (!response.ok) {
      if (
        response.status === 401 &&
        !["/auth/me", "/auth/login", "/auth/register"].includes(path) &&
        typeof window !== "undefined"
      ) {
        window.dispatchEvent(new Event("streamforge:session-ended"));
      }
      const message = data?.message;
      const fallback =
        response.status === 401
          ? "Your session has ended. Sign in again."
          : "StreamForge could not complete that request.";
      throw new ApiError(
        response.status,
        Array.isArray(message)
          ? message.join(" ")
          : typeof message === "string"
            ? message
            : fallback,
        typeof data?.reason === "string" ? data.reason : undefined,
        typeof data?.retryAt === "string" ? data.retryAt : undefined,
      );
    }
    return data as T;
  }
}

export function message(error: unknown): string {
  return error instanceof Error
    ? error.message
    : "Something went wrong. Please try again.";
}
