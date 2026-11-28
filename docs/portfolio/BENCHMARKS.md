# StreamForge measurements (29 November 2026)

One Windows 11 laptop: Intel Core i7-1355U, 12 logical CPUs, 16 GB RAM, FFmpeg 8.0. Docker Compose ran PostgreSQL 16, Silo (S3-compatible) and ElasticMQ; API, web and worker ran on the host. Content is synthetic FFmpeg test patterns. Each row is one run, so read the numbers as local observations, not capacity or cloud estimates. Raw records: [evidence/streamforge-release.json](evidence/streamforge-release.json).

## Resumable upload integrity (1 GiB, 128 parts of 8 MiB)

| Run                                       | Parts sent | Bytes sent |                       Stored parts reused | Bytes saved | Parts retransmitted | Throughput |
| ----------------------------------------- | ---------: | ---------: | ----------------------------------------: | ----------: | ------------------: | ---------: |
| First process, interrupted after 32 parts |         32 |    256 MiB |                                         0 |           0 |                   0 | 83.7 MiB/s |
| New process, resumed                      |         96 |    768 MiB | 32 (all MD5-verified against local bytes) |     256 MiB |                   0 | 71.7 MiB/s |

After completion the stored original was read back from storage. Its SHA-256 equals the local file's: `8cb8662f…3970d5ed4`. [Script](../../tests/load/large-upload.mjs)

## Worker killed mid-encode (live, 75 s 1080p clip)

| Step                     | Observation                                                                                                                 |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Kill                     | Worker Node process and its FFmpeg child (1 → 0 processes), 4.4 s into encoding                                             |
| Job at kill              | `RUNNING`, attempt 1, lease held                                                                                            |
| Replacement worker ready | 5.4 s after the kill                                                                                                        |
| Published                | 77.3 s after the kill: 30 s lease expiry, then a full re-encode                                                             |
| Result                   | Video `READY`, job `SUCCEEDED` on attempt 2, 5 assets, media prefix of the new attempt (the killed attempt never published) |

The automated suite repeats this with SQS redelivery and also covers lease fencing: 10 duplicate claims produce one winner, and a fenced worker can neither renew nor publish (17/17 worker tests). [Workload script](../../tests/load/worker-workload.mjs) · [crash test](../../apps/worker/tests/crash.integration.test.ts) · [fencing test](../../apps/worker/tests/job.integration.test.ts)

## Fixed short/long workload (one worker, concurrency 1, 2 FFmpeg threads)

Submitted together in this order: long-1, short-1, short-2, long-2, short-3, short-4. Long clips are 75 s at 1080p (about 54 MB); short clips are 6 s at 720p.

| Video   | Queue wait | Processing |   Total |
| ------- | ---------: | ---------: | ------: |
| long-1  |      4.2 s |     54.6 s |  58.8 s |
| short-1 |     58.6 s |      1.8 s |  60.4 s |
| short-2 |     60.1 s |      1.9 s |  62.0 s |
| long-2  |     62.7 s |     52.4 s | 115.1 s |
| short-3 |     60.7 s |      1.9 s |  62.5 s |
| short-4 |    114.9 s |      1.6 s | 116.5 s |

- **Overall:** makespan 119.5 s, 0 failures, 3.0 videos per minute, 1.46 seconds of source video encoded per wall-clock second.
- **Resources:** system CPU averaged 48% while encoding, peak worker plus FFmpeg memory was 416 MiB, and at most one FFmpeg ran at a time.
- **Finding:** head-of-line blocking. A 1.8-second job waited up to 114.9 s (about 64 times its own processing time) behind long encodes. SQS also didn't preserve submission order (short-3 ran before long-2).

This is recorded as important backlog, not changed in this release. The fix is a separate short-job lane or a duration-aware priority, worth adding if this workload matters in deployment.
