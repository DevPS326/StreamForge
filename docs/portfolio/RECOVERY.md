# StreamForge recovery design

## Upload state

A multipart session lives in PostgreSQL. The storage provider's part list (`ListParts`) is canonical when a client resumes: the API returns `partNumber`, `etag` and `size` for each stored part. Completion re-reads the parts, checks count and sizes, and rejects a session whose parts changed. A resuming client compares each stored ETag with the MD5 of the same local byte range before skipping that part. After completion, the stored original's SHA-256 can be checked against the source.

## Job lifecycle and fencing

```mermaid
stateDiagram-v2
    [*] --> PENDING: upload completed (outbox to SQS)
    PENDING --> RUNNING: claim sets leaseToken + leaseExpiresAt (attempt n)
    RUNNING --> RUNNING: heartbeat renews lease (only with the current token)
    RUNNING --> PENDING: worker died, lease expired, message redelivered
    RUNNING --> SUCCEEDED: publish in one transaction (token must match)
    RUNNING --> FAILED: attempts exhausted or unsupported media
    SUCCEEDED --> [*]
    FAILED --> [*]
```

- **One claim wins.** Concurrent deliveries of the same message race for the claim, and exactly one gets the lease.
- **Fencing.** A new claim after lease expiry replaces the token. The old worker's `renew` and `publish` both check the token, fail, and change nothing.
- **Attempt-scoped output.** Each attempt writes renditions under its own prefix. Publication sets `mediaPrefix`, the asset rows and `READY` in one transaction, so a stale attempt's files are never referenced.
- **Redelivery.** If a worker dies holding a message, SQS makes it visible again after the visibility timeout. The replacement claims it once the lease expires.

## What this guarantees, and what it doesn't

Work is executed at least once; a killed encode is redone. What's guaranteed is exactly one authoritative published result per video. A crash mid-encode can leave the killed attempt's partial files in storage under its own prefix until retention cleanup removes them; they are never served.
