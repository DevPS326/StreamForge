import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, stat, writeFile, unlink } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { performance } from "node:perf_hooks";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";

// Resumable multipart upload through the real API and signed storage URLs.
// Run once with LOAD_STOP_AFTER_PARTS to interrupt, then again to resume.
// Integrity proof:
//   - before a stored part is reused, its ETag must equal the MD5 of the same
//     local byte range (otherwise it is uploaded again and reported);
//   - every run records the parts it sent, so a retransmitted part is visible;
//   - after completion the stored original is read back from storage and its
//     SHA-256 must equal the local file's.

const apiOrigin = process.env.API_PUBLIC_URL ?? "http://localhost:4000";
assert.match(apiOrigin, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/);
const api = `${apiOrigin}/api/v1`;
const file = process.argv[2];
assert.ok(
  file,
  "Pass a local MP4 file created with pnpm sample or scripts/pad-sample.mjs.",
);
const state = process.env.LOAD_UPLOAD_STATE ?? "artifacts/large-upload.json";
const stopAfter = Number(process.env.LOAD_STOP_AFTER_PARTS ?? 0);
const fileStat = await stat(file);
const started = performance.now();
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

async function digest(algorithm, start, end) {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(
    file,
    start === undefined ? {} : { start, end },
  ))
    hash.update(chunk);
  return hash.digest("hex");
}

const auth = await request("/auth/login", "POST", {
  email: process.env.DEMO_EMAIL ?? "demo@streamforge.local",
  password: process.env.DEMO_PASSWORD ?? "StreamForge-local-demo-2026!",
});
cookie = auth.response.headers.get("set-cookie").split(";")[0];

let resume;
try {
  resume = JSON.parse(await readFile(state, "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
if (!resume) {
  const { data } = await request("/uploads", "POST", {
    filename: basename(file),
    size: fileStat.size,
    mimeType: "video/mp4",
    requestKey: randomUUID(),
  });
  resume = {
    id: data.id,
    file,
    size: fileStat.size,
    mtime: fileStat.mtimeMs,
    sentParts: [],
  };
  await mkdir(dirname(state), { recursive: true });
  await writeFile(state, JSON.stringify(resume), { mode: 0o600 });
}
assert.deepEqual(
  [resume.file, resume.size, resume.mtime],
  [file, fileStat.size, fileStat.mtimeMs],
  "Use the same file during resume.",
);
const { data: upload } = await request(`/uploads/${resume.id}`);
const sessionPath = `/uploads/${resume.id}`;
const rangeOf = (partNumber) => {
  const start = (partNumber - 1) * upload.partSize;
  const end = Math.min(start + upload.partSize, fileStat.size) - 1;
  return { start, end, length: end - start + 1 };
};

// Verify every stored part against the local bytes before trusting it.
const reused = new Set();
const corrupt = [];
for (const part of upload.parts) {
  const { start, end } = rangeOf(part.partNumber);
  const local = await digest("md5", start, end);
  if (String(part.etag).replaceAll('"', "") === local)
    reused.add(part.partNumber);
  else corrupt.push(part.partNumber);
}
const missing = Array.from(
  { length: upload.partCount },
  (_, index) => index + 1,
).filter((number) => !reused.has(number));
const parts = stopAfter ? missing.slice(0, stopAfter) : missing;
const previouslySent = new Set(resume.sentParts ?? []);
let transferred = 0;
for (let offset = 0; offset < parts.length; offset += 3) {
  const { data } = await request(`${sessionPath}/parts`, "POST", {
    partNumbers: parts.slice(offset, offset + 3),
  });
  await Promise.all(
    data.urls.map(async ({ partNumber, url }) => {
      const { start, end, length } = rangeOf(partNumber);
      const response = await fetch(url, {
        method: "PUT",
        body: createReadStream(file, { start, end }),
        duplex: "half",
        headers: { "Content-Length": String(length) },
      });
      assert.ok(response.ok, await response.text());
      assert.ok(response.headers.get("etag"));
      transferred += length;
    }),
  );
}
const retransmittedParts = parts.filter((n) => previouslySent.has(n));
resume.sentParts = [...new Set([...(resume.sentParts ?? []), ...parts])];
await writeFile(state, JSON.stringify(resume), { mode: 0o600 });
const elapsed = (performance.now() - started) / 1000;
const savedBytes = [...reused].reduce((n, p) => n + rangeOf(p).length, 0);

const report = {
  fileBytes: fileStat.size,
  partSize: upload.partSize,
  partCount: upload.partCount,
  partsReused: reused.size,
  reusedPartsVerifiedByMd5: reused.size,
  storedPartsRejected: corrupt.length,
  partsUploaded: parts.length,
  transferredBytes: transferred,
  savedBytes,
  retransmittedParts: retransmittedParts.length,
  seconds: Number(elapsed.toFixed(2)),
  mibPerSecond: Number((transferred / 1048576 / elapsed).toFixed(2)),
};

if (parts.length === missing.length) {
  const { data } = await request(`${sessionPath}/complete`, "POST");
  await unlink(state);
  // Read the stored original back from storage and compare whole-file SHA-256.
  const storage = new S3Client({
    region: process.env.S3_REGION ?? "us-east-1",
    endpoint: process.env.S3_ENDPOINT,
    forcePathStyle: true,
  });
  const object = await storage.send(
    new GetObjectCommand({
      Bucket: process.env.S3_BUCKET ?? "streamforge-media",
      Key: `originals/${data.id}/source`,
    }),
  );
  const stored = createHash("sha256");
  for await (const chunk of object.Body) stored.update(chunk);
  storage.destroy();
  const localSha256 = await digest("sha256");
  Object.assign(report, {
    completedVideoId: data.id,
    status: data.status,
    localSha256,
    storedSha256: stored.digest("hex"),
  });
  report.sha256Match = report.localSha256 === report.storedSha256;
  assert.ok(report.sha256Match, "Stored original differs from the local file");
}
console.log("STREAMFORGE_UPLOAD " + JSON.stringify(report));
