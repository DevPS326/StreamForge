# StreamForge resume evidence

All numbers are single local runs on one laptop with synthetic media and local S3, SQS and PostgreSQL services.

- **Built resumable direct-to-storage video uploads (NestJS, PostgreSQL, S3 multipart).** A 1 GiB upload interrupted after 32 of 128 parts resumed in a new process: 256 MiB not resent, 0 parts retransmitted, every reused part MD5-verified, and the stored original's SHA-256 identical to the source. [Benchmarks](BENCHMARKS.md)
- **Made FFmpeg processing crash-safe with lease-fenced, attempt-scoped publication.** Killing the worker mid-encode led to a replacement publishing exactly one rendition set on attempt 2, 77 s later, and the dead worker could neither renew nor publish (17/17 worker service tests, including SQS redelivery and DLQ redrive). [Recovery design](RECOVERY.md)

Supporting facts for interviews:

- **Mixed workload:** 6 videos, 0 failures, 119.5 s makespan on one worker. The run measured head-of-line blocking (short jobs waited up to 115 s), recorded as backlog.
- **Browser suite:** register, upload recovery after refresh, private adaptive HLS playback, share, revoke, delete. One sign-out redirect race was found and fixed during this release.

The November 2026 portfolio hardening was carried out with AI coding assistants (Claude Code) under the author's direction; see the README.
