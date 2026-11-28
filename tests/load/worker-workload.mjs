// Worker workload and crash-recovery measurement against a running local
// stack (API + storage + queue + PostgreSQL), with workers started here.
//
//   node --env-file=.env tests/load/worker-workload.mjs mixed
//     Fixed workload: two 75 s 1080p clips and four 6 s 720p clips submitted
//     together in the order L S S L S S to one worker (concurrency 1). Reports
//     per-video queue wait and processing time from job state transitions,
//     makespan, throughput, system CPU and worker+FFmpeg memory, failures.
//
//   node --env-file=.env tests/load/worker-workload.mjs crash
//     One 75 s 1080p clip. The worker process tree (Node + FFmpeg) is killed
//     while FFmpeg runs; a replacement worker must reclaim the job after the
//     lease expires and publish exactly one authoritative rendition set under
//     a new attempt prefix.
//
// Synthetic content, one local machine; not a capacity or cloud estimate.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import db from "@streamforge/db";

const mode = process.argv[2] ?? "mixed";
assert.ok(["mixed", "crash"].includes(mode), "mode is mixed or crash");
const apiOrigin = process.env.API_PUBLIC_URL ?? "http://localhost:4000";
assert.match(apiOrigin, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/);
const api = `${apiOrigin}/api/v1`;
const prisma = new db.PrismaClient();
const clipsDir = "artifacts/workload";
let cookie;

async function request(path, method = "GET", body) {
  const response = await fetch(api + path, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
  return { response, data: text ? JSON.parse(text) : null };
}

function clip(name, seconds, size) {
  const file = join(clipsDir, `${name}.mp4`);
  const result = spawnSync(
    "ffmpeg",
    [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      `testsrc2=size=${size}:rate=30`,
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000",
      "-t",
      String(seconds),
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      file,
    ],
    { stdio: "inherit" },
  );
  assert.equal(result.status, 0, `ffmpeg could not create ${file}`);
  return { name, file, seconds, size };
}

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function startWorker(label) {
  const port = await freePort();
  const scratch = await mkdtemp(join(tmpdir(), `streamforge-${label}-`));
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: "apps/worker",
    windowsHide: true,
    stdio: "ignore",
    env: {
      ...process.env,
      WORKER_HEALTH_PORT: String(port),
      WORKER_TEMP_DIR: scratch,
      WORKER_CONCURRENCY: "1",
      WORKER_LEASE_SECONDS: "30",
      WORKER_FFMPEG_THREADS: "2",
    },
  });
  for (let i = 0; i < 200; i += 1) {
    if (child.exitCode !== null) throw new Error(`${label} exited early`);
    const ok = await fetch(`http://127.0.0.1:${port}/ready`).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) return { child, scratch, label, startedAt: Date.now() };
    await pause(150);
  }
  throw new Error(`${label} did not become ready`);
}

function killTree(pid) {
  spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
    stdio: "ignore",
  });
}

function ffmpegPids() {
  const out = spawnSync(
    "tasklist.exe",
    ["/FI", "IMAGENAME eq ffmpeg.exe", "/FO", "CSV", "/NH"],
    { encoding: "utf8" },
  ).stdout;
  return out
    .split(/\r?\n/)
    .map((l) => l.split('","')[1])
    .filter((p) => p && /^\d+$/.test(p))
    .map(Number);
}

// One PowerShell sampler: system CPU (WMI, locale independent) and the
// working set of the worker process plus every FFmpeg process, each second.
function startSampler(getWorkerPid) {
  const samples = [];
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
while ($true) {
  $cpu = (Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'").PercentProcessorTime
  $ff = @(Get-Process -Name ffmpeg)
  $line = [Console]::In.ReadLine()
  $ids = @([int]$line) + @($ff | ForEach-Object { $_.Id })
  $ws = (Get-Process -Id $ids | Measure-Object WorkingSet64 -Sum).Sum
  Write-Output ("{0} {1} {2}" -f $cpu, $ws, $ff.Count)
  Start-Sleep -Milliseconds 900
}`;
  const ps = spawn("powershell.exe", ["-NoProfile", "-Command", script], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  let buffer = "";
  ps.stdout.on("data", (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const [cpu, ws, ffmpeg] = buffer
        .slice(0, i)
        .trim()
        .split(" ")
        .map(Number);
      buffer = buffer.slice(i + 1);
      if (Number.isFinite(cpu))
        samples.push({ t: Date.now(), cpu, ws, ffmpeg });
    }
  });
  const tick = setInterval(
    () => ps.stdin.write(`${getWorkerPid() ?? 0}\n`),
    1000,
  );
  ps.stdin.write(`${getWorkerPid() ?? 0}\n`);
  return {
    stop() {
      clearInterval(tick);
      ps.kill();
      const busy = samples.filter((s) => s.ffmpeg > 0);
      const avg = (rows) =>
        rows.length
          ? Number(
              (rows.reduce((n, s) => n + s.cpu, 0) / rows.length).toFixed(1),
            )
          : null;
      return {
        samples: samples.length,
        systemCpuAvgPercentWhileEncoding: avg(busy),
        systemCpuAvgPercent: avg(samples),
        peakWorkerPlusFfmpegMiB: samples.length
          ? Math.round(Math.max(...samples.map((s) => s.ws || 0)) / 1048576)
          : null,
        maxConcurrentFfmpeg: samples.length
          ? Math.max(...samples.map((s) => s.ffmpeg))
          : null,
      };
    },
  };
}

async function upload(item) {
  const size = (await stat(item.file)).size;
  const { data: session } = await request("/uploads", "POST", {
    filename: `${item.name}.mp4`,
    size,
    mimeType: "video/mp4",
    requestKey: randomUUID(),
  });
  const numbers = Array.from({ length: session.partCount }, (_, i) => i + 1);
  for (let offset = 0; offset < numbers.length; offset += 3) {
    const { data } = await request(`/uploads/${session.id}/parts`, "POST", {
      partNumbers: numbers.slice(offset, offset + 3),
    });
    await Promise.all(
      data.urls.map(async ({ partNumber, url }) => {
        const start = (partNumber - 1) * session.partSize;
        const end = Math.min(start + session.partSize, size) - 1;
        const response = await fetch(url, {
          method: "PUT",
          body: createReadStream(item.file, { start, end }),
          duplex: "half",
          headers: { "Content-Length": String(end - start + 1) },
        });
        assert.ok(response.ok, await response.text());
      }),
    );
  }
  const { data } = await request(`/uploads/${session.id}/complete`, "POST");
  return { ...item, videoId: data.id, bytes: size, submittedAt: Date.now() };
}

async function track(items, deadlineMs, onTick) {
  const state = new Map(
    items.map((i) => [
      i.videoId,
      { ...i, startedAt: null, finishedAt: null, status: null },
    ]),
  );
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const rows = await prisma.video.findMany({
      where: { id: { in: [...state.keys()] } },
      include: { job: true },
    });
    const now = Date.now();
    for (const row of rows) {
      const s = state.get(row.id);
      s.status = row.status;
      s.jobStatus = row.job?.status ?? null;
      s.attempts = row.job?.attempts ?? 0;
      if (
        !s.startedAt &&
        (row.job?.status === "RUNNING" || row.status === "READY")
      )
        s.startedAt = now;
      if (!s.finishedAt && ["READY", "FAILED"].includes(row.status))
        s.finishedAt = now;
    }
    if (onTick) await onTick(state);
    if ([...state.values()].every((s) => s.finishedAt)) break;
    await pause(250);
  }
  return [...state.values()];
}

const pct = (values, p) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[
    Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  ];
};
const sec = (ms) => (ms === null ? null : Number((ms / 1000).toFixed(2)));

await mkdir(clipsDir, { recursive: true });
const auth = await request("/auth/login", "POST", {
  email: process.env.DEMO_EMAIL ?? "demo@streamforge.local",
  password: process.env.DEMO_PASSWORD ?? "StreamForge-local-demo-2026!",
});
cookie = auth.response.headers.get("set-cookie").split(";")[0];

const workers = [];
try {
  if (mode === "mixed") {
    const long = [
      clip("long-1", 75, "1920x1080"),
      clip("long-2", 75, "1920x1080"),
    ];
    const short = [1, 2, 3, 4].map((n) => clip(`short-${n}`, 6, "1280x720"));
    const order = [long[0], short[0], short[1], long[1], short[2], short[3]];
    workers.push(await startWorker("worker"));
    const sampler = startSampler(() => workers[0].child.pid);
    const t0 = Date.now();
    const submitted = [];
    for (const item of order) submitted.push(await upload(item));
    const done = await track(submitted, 20 * 60 * 1000);
    const resources = sampler.stop();
    const makespan =
      Math.max(...done.map((d) => d.finishedAt ?? Date.now())) - t0;
    const rows = done.map((d) => ({
      name: d.name,
      sourceSeconds: d.seconds,
      size: d.size,
      bytes: d.bytes,
      status: d.status,
      attempts: d.attempts,
      waitSeconds: sec(d.startedAt - d.submittedAt),
      processingSeconds: sec(d.finishedAt - d.startedAt),
      totalSeconds: sec(d.finishedAt - d.submittedAt),
    }));
    const of = (kind) => rows.filter((r) => r.name.startsWith(kind));
    const ready = rows.filter((r) => r.status === "READY");
    const report = {
      kind: "mixed-workload",
      workerConcurrency: 1,
      ffmpegThreads: 2,
      submissionOrder: order.map((o) => o.name),
      videos: rows,
      failures: rows.filter((r) => r.status !== "READY").length,
      makespanSeconds: sec(makespan),
      videosPerMinute: Number((ready.length / (makespan / 60000)).toFixed(2)),
      sourceSecondsPerWallSecond: Number(
        (
          ready.reduce((n, r) => n + r.sourceSeconds, 0) /
          (makespan / 1000)
        ).toFixed(3),
      ),
      shortWaitSeconds: {
        mean: sec(
          of("short").reduce((n, r) => n + r.waitSeconds * 1000, 0) /
            of("short").length,
        ),
        p95: pct(
          of("short").map((r) => r.waitSeconds),
          95,
        ),
        max: Math.max(...of("short").map((r) => r.waitSeconds)),
      },
      longWaitSeconds: {
        mean: sec(
          of("long").reduce((n, r) => n + r.waitSeconds * 1000, 0) /
            of("long").length,
        ),
        max: Math.max(...of("long").map((r) => r.waitSeconds)),
      },
      shortProcessingSeconds: {
        mean: sec(
          of("short").reduce((n, r) => n + r.processingSeconds * 1000, 0) /
            of("short").length,
        ),
      },
      longProcessingSeconds: {
        mean: sec(
          of("long").reduce((n, r) => n + r.processingSeconds * 1000, 0) /
            of("long").length,
        ),
      },
      resources,
    };
    console.log("EVIDENCE_JSON " + JSON.stringify(report));
    assert.equal(report.failures, 0, "every video should reach READY");
  } else {
    const item = clip("crash-long", 75, "1920x1080");
    workers.push(await startWorker("worker-a"));
    const first = workers[0];
    const submitted = await upload(item);
    // Wait until FFmpeg has been encoding this job for a few seconds.
    let encodingSince = null;
    for (let i = 0; i < 600; i += 1) {
      const job = await prisma.processingJob.findUnique({
        where: { videoId: submitted.videoId },
      });
      const running = job?.status === "RUNNING" && ffmpegPids().length > 0;
      if (running && !encodingSince) encodingSince = Date.now();
      if (encodingSince && Date.now() - encodingSince > 4000) break;
      await pause(250);
    }
    assert.ok(encodingSince, "the job never started encoding");
    const before = await prisma.processingJob.findUniqueOrThrow({
      where: { videoId: submitted.videoId },
    });
    const killedAt = Date.now();
    const ffmpegBefore = ffmpegPids().length;
    killTree(first.child.pid);
    await pause(1500);
    const ffmpegAfterKill = ffmpegPids().length;
    const interrupted = await prisma.processingJob.findUniqueOrThrow({
      where: { videoId: submitted.videoId },
    });
    workers.push(await startWorker("worker-b"));
    const replacementStartedAt = Date.now();
    const [result] = await track([submitted], 10 * 60 * 1000);
    const video = await prisma.video.findUniqueOrThrow({
      where: { id: submitted.videoId },
      include: { job: true, assets: true },
    });
    const report = {
      kind: "worker-crash-recovery",
      source: {
        seconds: item.seconds,
        size: item.size,
        bytes: submitted.bytes,
      },
      killedAfterEncodingSeconds: sec(killedAt - encodingSince),
      ffmpegProcessesBeforeKill: ffmpegBefore,
      ffmpegProcessesAfterKill: ffmpegAfterKill,
      jobAtKill: {
        status: interrupted.status,
        attempts: interrupted.attempts,
        leaseHeld: Boolean(interrupted.leaseToken),
      },
      leaseSeconds: 30,
      replacementStartedAfterKillSeconds: sec(replacementStartedAt - killedAt),
      readyAfterKillSeconds: sec((result.finishedAt ?? Date.now()) - killedAt),
      final: {
        videoStatus: video.status,
        jobStatus: video.job?.status,
        attempts: video.job?.attempts,
        assets: video.assets.length,
        mediaPrefixUsesNewAttempt:
          Boolean(video.mediaPrefix) &&
          !video.mediaPrefix.includes(before.leaseToken ?? "none"),
      },
    };
    console.log("EVIDENCE_JSON " + JSON.stringify(report));
    assert.equal(video.status, "READY");
    assert.equal(video.job?.attempts, 2);
    assert.ok(
      report.final.mediaPrefixUsesNewAttempt,
      "the stale attempt must not be the published prefix",
    );
  }
} finally {
  for (const w of workers) {
    if (w.child.exitCode === null) killTree(w.child.pid);
    await rm(w.scratch, { recursive: true, force: true, maxRetries: 5 }).catch(
      () => {},
    );
  }
  await prisma.$disconnect();
}
