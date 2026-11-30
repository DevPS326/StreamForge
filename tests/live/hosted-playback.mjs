// Hosted end-to-end check in a real browser against the deployed demo.
//   SMOKE_ORIGIN=https://stream-forge-flame.vercel.app node tests/live/hosted-playback.mjs [screenshot-dir]
// Registers a throwaway account through the API (no form typing), takes a demo turn, uploads a
// generated 8-second 720p clip through the multipart flow, waits for the worker, then opens the
// watch page with that session in a browser: plays, seeks, lists renditions, takes screenshots.
// Also checks private-access rules: anonymous and other-account reads of the video are refused.
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "@playwright/test";

const origin = (
  process.env.SMOKE_ORIGIN || "https://stream-forge-flame.vercel.app"
).replace(/\/$/, "");
const shots = process.argv[2];
const scratch = mkdtempSync(join(tmpdir(), "sf-hosted-"));
const file = join(scratch, "clip.mp4");
const results = {};

function client() {
  let cookie = "";
  return {
    get cookie() {
      return cookie;
    },
    async call(path, { body, method = "GET", expect = true } = {}) {
      const headers = new Headers();
      if (cookie) headers.set("Cookie", cookie);
      if (body !== undefined) headers.set("Content-Type", "application/json");
      const res = await fetch(origin + "/api/v1" + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(100_000),
      });
      for (const v of res.headers.getSetCookie?.() || [])
        if (v.startsWith("sf_session=")) cookie = v.split(";")[0];
      const data = await res.json().catch(() => null);
      if (expect && !res.ok)
        throw new Error(
          `${method} ${path} HTTP ${res.status} ${JSON.stringify(data).slice(0, 200)}`,
        );
      return { status: res.status, data };
    },
  };
}

async function register(c) {
  await c.call("/auth/register", {
    method: "POST",
    body: {
      email: `hosted-${Date.now()}-${randomBytes(3).toString("hex")}@example.invalid`,
      password: randomBytes(24).toString("base64url"),
      displayName: "Hosted browser check",
    },
  });
  if (!c.cookie) throw new Error("no session cookie");
}

const owner = client();
let videoId = "";
const browser = await chromium.launch({
  channel: process.env.E2E_BROWSER_CHANNEL || undefined,
});
try {
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=1280x720:r=24",
    "-f",
    "lavfi",
    "-i",
    "sine=f=440:r=48000",
    "-t",
    "8",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-preset",
    "veryfast",
    "-c:a",
    "aac",
    "-shortest",
    file,
  ]);
  const bytes = readFileSync(file);
  results.sourceBytes = bytes.length;
  await register(owner);
  let turn = (await owner.call("/demo/join", { method: "POST" })).data;
  for (let i = 0; turn.state === "queued" && i < 110; i++) {
    await sleep(3000);
    turn = (await owner.call("/demo/status")).data;
  }
  if (turn.state !== "active")
    throw new Error("no demo turn: " + JSON.stringify(turn));
  const session = (
    await owner.call("/uploads", {
      method: "POST",
      body: {
        filename: "hosted-check.mp4",
        mimeType: "video/mp4",
        size: bytes.length,
        requestKey: randomUUID(),
      },
    })
  ).data;
  videoId = session.videoId;
  const signed = (
    await owner.call(`/uploads/${session.id}/parts`, {
      method: "POST",
      body: { partNumbers: [1] },
    })
  ).data;
  const put = await fetch(signed.urls[0].url, {
    method: "PUT",
    headers: { "Content-Length": String(bytes.length) },
    body: bytes,
    signal: AbortSignal.timeout(60_000),
  });
  if (!put.ok) throw new Error("multipart PUT " + put.status);
  await owner.call(`/uploads/${session.id}/complete`, { method: "POST" });
  const t0 = Date.now();
  const statuses = [];
  let video;
  for (let i = 0; i < 90; i++) {
    video = (await owner.call(`/videos/${videoId}`)).data;
    if (statuses.at(-1) !== video.status) statuses.push(video.status);
    if (["READY", "FAILED"].includes(video.status)) break;
    await sleep(2000);
  }
  results.statusSequence = statuses;
  results.processingSeconds = (Date.now() - t0) / 1000;
  if (video.status !== "READY") throw new Error("not READY: " + video.status);

  // private access: anonymous and another account
  results.anonymousVideoRead = (
    await client().call(`/videos/${videoId}`, { expect: false })
  ).status;
  const other = client();
  await register(other);
  results.otherAccountVideoRead = (
    await other.call(`/videos/${videoId}`, { expect: false })
  ).status;
  if (results.anonymousVideoRead < 400 || results.otherAccountVideoRead < 400)
    throw new Error("private video readable by others");

  // browser playback with the owner's session
  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
  });
  const [name, value] = owner.cookie.split("=");
  await context.addCookies([
    { name, value, url: origin, httpOnly: true, secure: true, sameSite: "Lax" },
  ]);
  const page = await context.newPage();
  await page.goto(`${origin}/videos/${videoId}`, {
    waitUntil: "domcontentloaded",
  });
  const player = page.locator("video");
  await player.waitFor({ timeout: 60_000 });
  await page.waitForFunction(
    () => {
      const v = document.querySelector("video");
      return v && v.readyState >= 2;
    },
    null,
    { timeout: 60_000 },
  );
  await page.evaluate(async () => {
    const v = document.querySelector("video");
    v.muted = true;
    await v.play();
  });
  await page.waitForFunction(
    () => document.querySelector("video").currentTime > 1,
    null,
    { timeout: 30_000 },
  );
  results.playedTo = await page.evaluate(
    () => document.querySelector("video").currentTime,
  );
  await page.evaluate(() => {
    const v = document.querySelector("video");
    v.currentTime = 6;
  });
  await page.waitForFunction(
    () => document.querySelector("video").currentTime >= 6,
    null,
    { timeout: 20_000 },
  );
  results.seekedTo = await page.evaluate(
    () => document.querySelector("video").currentTime,
  );
  results.duration = await page.evaluate(
    () => document.querySelector("video").duration,
  );
  const quality = page.getByLabel("Playback quality");
  results.renditions = (await quality.count())
    ? await quality.locator("option").allInnerTexts()
    : [];
  if (shots)
    await page.screenshot({
      path: `${shots}/streamforge-watch-${Date.now()}.png`,
    });
  await page.goto(`${origin}/`, { waitUntil: "networkidle" });
  if (shots)
    await page.screenshot({
      path: `${shots}/streamforge-library-${Date.now()}.png`,
    });
  await context.close();
  console.log(
    "EVIDENCE_JSON " +
      JSON.stringify({
        kind: "streamforge-hosted-playback",
        origin,
        ...results,
      }),
  );
  console.log("PASS");
} catch (error) {
  console.error("FAIL:", error.message);
  process.exitCode = 1;
} finally {
  if (videoId)
    await owner
      .call(`/videos/${videoId}`, { method: "DELETE", expect: false })
      .catch(() => {});
  await owner
    .call("/demo/leave", { method: "DELETE", expect: false })
    .catch(() => {});
  await browser.close();
  rmSync(scratch, { recursive: true, force: true });
}
