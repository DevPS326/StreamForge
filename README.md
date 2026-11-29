# StreamForge

StreamForge turns private video uploads into adaptive HLS streams. It gives each account a searchable library, resumable uploads, a browser player, and revocable unlisted links.

## Portfolio release (recovery proof)

| Guarantee                                     | Measured on 29 Nov 2026 (local, synthetic media)                                                                                                      | Evidence                                      |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Resumable upload without resending data       | 1 GiB, 32 of 128 parts sent, then resumed in a new process: 96 sent, 256 MiB saved, 0 retransmitted, SHA-256 of the stored original equals the source | [Benchmarks](docs/portfolio/BENCHMARKS.md)    |
| One authoritative result after a worker crash | Worker killed mid-FFmpeg; replacement published on attempt 2; the fenced worker cannot renew or publish                                               | [Recovery design](docs/portfolio/RECOVERY.md) |
| Private, revocable HLS                        | Manifest and segment requests are authorized; revoking a share stops playback                                                                         | [Demo](docs/portfolio/DEMO.md)                |
| Behaviour under a mixed workload              | 6 videos on one worker: 0 failures, 119.5 s makespan, measured head-of-line blocking for short jobs                                                   | [Benchmarks](docs/portfolio/BENCHMARKS.md)    |

Interview preparation: [interview defense](docs/portfolio/INTERVIEW_DEFENSE.md) · [resume evidence](docs/portfolio/RESUME_EVIDENCE.md) · [raw records](docs/portfolio/evidence/streamforge-release.json).

**Attribution.** StreamForge is designed and owned by its author (DevPS326). The November 2026 release verification (resume integrity checks, live crash and workload measurements, the sign-out race fix) was carried out with an AI coding assistant (Claude Code) under the author's direction. Every claim above is tied to a recorded run.

## Run locally

Use Node.js 22 LTS, pnpm 11, Docker Compose, and FFmpeg with `libx264` and `ffprobe`. The local services require no cloud account.

```sh
pnpm install --frozen-lockfile
cp .env.example .env
docker compose up -d
pnpm dev
```

On PowerShell, use `Copy-Item .env.example .env` in place of `cp` for a new checkout. The development command applies pending migrations and checks service readiness. Open the web app and register. Run `pnpm sample` to generate `artifacts/sample.mp4` for an upload. Open the video when it reaches **Ready**, then select a quality, seek, or create and revoke a share link. [Web app](http://localhost:3000)

## Screenshots

![StreamForge library with a processed FFmpeg sample](docs/screenshots/library.png)

[Adaptive player](docs/screenshots/watch.png) · [Mobile upload recovery](docs/screenshots/uploads-mobile.png)

## Architecture

```mermaid
flowchart LR
    Browser["Next.js web and hls.js"]
    API["NestJS REST API"]
    DB["PostgreSQL · Prisma"]
    Store["Private S3 · local Silo"]
    Q["SQS · local ElasticMQ"]
    DLQ["Dead-letter queue"]
    Worker["Node.js · FFmpeg and FFprobe"]
    CDN["CloudFront · signed segments"]
    Browser -->|session and multipart control| API
    Browser -->|presigned parts| Store
    API -->|verify objects and authorize playback| Store
    API -->|video state and outbox transaction| DB
    API -->|dispatch durable outbox| Q
    Q -->|lease and redelivery| Worker
    Q -->|receive limit| DLQ
    Worker -->|attempt-scoped media| Store
    Worker -->|verified publish transaction| DB
    Store -->|private origin access| CDN
    Browser -->|authorized manifests and local media| API
    Browser -->|production playback| CDN
```

The pnpm and Turborepo workspace contains separate web, API, worker, and Prisma packages. The API verifies parts in storage before committing a job. A transactional outbox keeps the completion event durable through queue outages. Processing leases fence duplicate workers, and validated outputs become visible only after the database commits publication. Users see Uploading, Processing, Ready, and Failed.

## Checks and deployment

```sh
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
pnpm build
pnpm test:integration
pnpm exec playwright install chromium
pnpm test:e2e
```

Run the integration and browser commands while the local stack is running. See the [testing guide](docs/TESTING.md) for the database, DLQ, and load scenarios and their recorded results.

Production artifacts deploy the web app to Vercel and run the API and worker on ECS Fargate. Terraform prepares private S3, SQS and its DLQ, signed CloudFront delivery, an HTTPS load balancer, and IAM. This repository includes the deployment configuration and local development workflow. See [deployment prerequisites and rollback](docs/DEPLOYMENT.md).

- [Architecture and engineering tradeoffs](ARCHITECTURE.md)
- [Local development and troubleshooting](docs/LOCAL_DEVELOPMENT.md)
- [REST API](docs/API.md)
- [Security and privacy](docs/SECURITY.md)
- [Release verification and measurements](docs/RELEASE_CHECKLIST.md)
- [Monthly AWS cost model](docs/COST.md)

## Free public demo

Sign in, choose **Join demo queue**, and use a clip up to 20 MiB, 45 seconds, and 720p. The demo encodes one output up to 480p. The two-minute window begins after the output and its HLS artifacts are verified. Preview the stream and use the one-use private download to retrieve the original. [Code](https://github.com/DevPS326/StreamForge) · [Live demo](https://stream-forge-flame.vercel.app/demo)

[Free-demo lifecycle, testing, and billing limits](docs/FREE_DEMO.md)

**Hosted verification (2026-11-29, release `dcbcae7`).** The web app is on Vercel. The API and FFmpeg worker run in one free Render service, with free Render PostgreSQL and S3-compatible object storage. Two checks ran against the live site:
- `scripts/live-smoke.mjs` passed: registration, demo queue, multipart upload, worker transcode, HLS master, variant and segment, the one-use download, and a blocked second download.
- `tests/live/hosted-playback.mjs` uploaded an 8-second 720p clip, which went PROCESSING → READY in 22 s. In a real browser the clip played and seeked to 0:06, and the player listed the 480p rendition. Anonymous reads were refused with 401.

Hosted capacity is deliberately small: one 480p output, 20 MiB, 45 s, one user at a time, and the free service sleeps when idle, so the first request can take about a minute. The 1 GiB resumable-upload and worker-crash results in the portfolio table were measured on the local stack. They are not claims about this free hosted tier.
