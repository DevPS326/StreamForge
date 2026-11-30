// Record a real walkthrough of the hosted demo: demo page, join the queue, upload through the
// UI, processing on the live worker, playback and seek. Frames are captured every 500 ms and
// assembled at 4 fps (2x speed) with the system ffmpeg into an H.264 MP4. No editing.
//   SMOKE_ORIGIN=https://stream-forge-flame.vercel.app node tests/live/record-walkthrough.mjs <out.mp4>
// Registers a throwaway account through the API (no form typing) and deletes the video afterwards.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";

const origin = (
  process.env.SMOKE_ORIGIN || "https://stream-forge-flame.vercel.app"
).replace(/\/$/, "");
const target = process.argv[2];
if (!target) throw new Error("usage: record-walkthrough.mjs <out.mp4>");
const scratch = mkdtempSync(join(tmpdir(), "sf-rec-"));
const clip = join(scratch, "streamforge-demo-clip.mp4");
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
  "10",
  "-c:v",
  "libx264",
  "-pix_fmt",
  "yuv420p",
  "-preset",
  "veryfast",
  "-c:a",
  "aac",
  "-shortest",
  clip,
]);

let cookie = "";
const res = await fetch(origin + "/api/v1/auth/register", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    email: `walkthrough-${Date.now()}@example.invalid`,
    password: randomBytes(24).toString("base64url"),
    displayName: "Demo walkthrough",
  }),
  signal: AbortSignal.timeout(120_000),
});
for (const v of res.headers.getSetCookie?.() || [])
  if (v.startsWith("sf_session=")) cookie = v.split(";")[0];
if (!res.ok || !cookie) throw new Error("register failed " + res.status);

const browser = await chromium.launch({
  channel: process.env.E2E_BROWSER_CHANNEL || undefined,
});
const context = await browser.newContext({
  viewport: { width: 1200, height: 760 },
});
const page = await context.newPage();
let frame = 0;
let recording = true;
const recorder = (async () => {
  while (recording) {
    const t0 = Date.now();
    await page
      .screenshot({
        path: join(scratch, `frame_${String(frame++).padStart(5, "0")}.png`),
      })
      .catch(() => {});
    await new Promise((r) =>
      setTimeout(r, Math.max(0, 500 - (Date.now() - t0))),
    );
  }
})();
let videoId = "";
try {
  await page.goto(origin + "/demo", { waitUntil: "networkidle" });
  await page.waitForTimeout(2500);
  const [name, value] = cookie.split("=");
  await context.addCookies([
    { name, value, url: origin, httpOnly: true, secure: true, sameSite: "Lax" },
  ]);
  await page.goto(origin + "/upload", { waitUntil: "networkidle" });
  const join = page.getByRole("button", { name: "Join demo queue" });
  if (await join.isVisible().catch(() => false)) await join.click();
  const input = page.locator('input[type="file"]').last();
  await input.waitFor({ state: "attached", timeout: 120_000 });
  await page.waitForTimeout(1200);
  await input.setInputFiles(clip);
  const view = page.getByRole("link", { name: "View video" }).first();
  await view.waitFor({ timeout: 180_000 });
  await page.waitForTimeout(1500);
  const href = await view.getAttribute("href");
  videoId = href.split("/").pop();
  await view.click();
  await page
    .getByText("Ready", { exact: true })
    .first()
    .waitFor({ timeout: 180_000 });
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
  await page.waitForTimeout(4000);
  await page.evaluate(() => {
    document.querySelector("video").currentTime = 7;
  });
  await page.waitForTimeout(3000);
  console.log("recorded walkthrough for video", videoId);
} finally {
  recording = false;
  await recorder;
  await context.close();
  await browser.close();
  if (frame > 4)
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-framerate",
      "4",
      "-i",
      join(scratch, "frame_%05d.png"),
      "-vf",
      "scale=1200:-2",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-crf",
      "30",
      "-movflags",
      "+faststart",
      target,
    ]);
  console.log("frames", frame);
  if (videoId)
    await fetch(origin + "/api/v1/videos/" + videoId, {
      method: "DELETE",
      headers: { Cookie: cookie },
    }).catch(() => {});
  await fetch(origin + "/api/v1/demo/leave", {
    method: "DELETE",
    headers: { Cookie: cookie },
  }).catch(() => {});
  rmSync(scratch, { recursive: true, force: true });
}
