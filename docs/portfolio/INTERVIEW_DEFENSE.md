# StreamForge interview defense

## Architecture in one minute

The browser uploads directly to S3-compatible storage with presigned multipart URLs. The NestJS API owns the session in PostgreSQL and treats the storage part list as canonical. Completing an upload writes an outbox row in the same transaction as the video state change, and a dispatcher sends it to SQS. A TypeScript worker claims the job with a lease token, runs FFmpeg into an attempt-specific prefix, and publishes the renditions, asset rows and `READY` in one transaction guarded by that token. Playback goes through the API, which authorizes each HLS manifest and segment request. [Recovery design](RECOVERY.md)

## One important decision

**Fence by lease token at publication, not by trying to stop duplicate execution.** SQS delivery is at least once, and a worker can stall or die at any point. Preventing duplicate execution would need distributed locks that still fail on a partition. Instead every attempt writes to its own prefix, and only the holder of the current token can publish, in a single transaction. Duplicate work costs CPU but can't corrupt the result.

## One tested failure story

I killed the worker's process tree (Node and FFmpeg) 4.4 s into encoding a 75-second 1080p clip. The job stayed `RUNNING` with the dead worker's lease. A replacement worker started 5.4 s later, claimed the job after the 30 s lease expired, re-encoded it, and published on attempt 2, 77 s after the kill. The video was `READY` with 5 assets under the new attempt's prefix. The automated test repeats this through SQS redelivery. A separate test proves the old token can neither renew nor publish once fenced.

## Measured results (local, synthetic media)

- **Resumable upload:** 1 GiB in 128 parts. The interrupted run sent 32 parts; the resumed process reused all 32 after MD5 checks and sent 96. That saved 256 MiB with 0 parts retransmitted, and the stored and local SHA-256 match.
- **Crash recovery:** published exactly once on attempt 2. The stale attempt never published, and the lease-fencing, rollback and DLQ tests pass (17/17 worker tests).
- **Mixed workload:** one worker, two 75 s and four 6 s clips. 119.5 s makespan, 0 failures, 48% average system CPU while encoding, 416 MiB peak. Short jobs waited up to 115 s behind long ones.

## Limitations and trade-offs

- Live AWS (S3, SQS, CloudFront), Vercel and Safari's native HLS are unverified. Everything ran on local Compose services.
- Work runs at least once: a crash mid-encode repeats the encode, and partial files of the killed attempt remain until retention cleanup.
- One-worker FIFO-ish scheduling shows measured head-of-line blocking. A short-job lane is the proposed fix, not implemented.
- The upload integrity proof is in the reference client and load test. The API checks part sizes and ETag presence, not content (it never sees the bytes).
- These are single local runs on one laptop.

## Five hard questions

1. **What stops two workers from publishing the same video?** The lease token. Publication is one transaction that updates the job only if `leaseToken` still matches, and sets the media prefix and assets. After a lease expiry and re-claim, the old token matches nothing, so the old worker's `publish` returns false and writes nothing (tested).
2. **Why didn't the stale worker's files leak into playback?** Each attempt writes under `media/<video>/<attempt token>/`. The video only points at the published prefix, and the API serves manifests and segments by authorizing against that prefix.
3. **How do you know a resumed upload isn't silently corrupt?** The client verifies each stored part's ETag against the MD5 of its own bytes before skipping it. After completion, the stored original is read back and its SHA-256 compared. The API also rejects completion if the parts changed between listing and completing.
4. **Why did recovery take 77 seconds, and how would you shorten it?** It's a 30-second lease plus a full re-encode. A shorter lease means faster recovery, but needs more frequent heartbeats and risks false expiry under CPU pressure. Checkpointing per rendition would avoid redoing finished renditions. I chose correctness over speed here.
5. **Your benchmark shows short jobs waiting 115 seconds. Is that a bug?** It's head-of-line blocking from one worker on one roughly FIFO queue. I measured it and left it as backlog, because the release goal was correctness. The fix is a separate short-job queue or a duration-aware claim order, judged by the short-job p95 wait.

[Benchmarks](BENCHMARKS.md) · [Demo](DEMO.md)
