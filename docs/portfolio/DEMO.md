# StreamForge release demo

## Run it locally

```powershell
pnpm install --frozen-lockfile
Copy-Item .env.example .env
docker compose up -d
pnpm dev
```

The demo was validated with remapped host ports under the Compose project `streamforge-portfolio`: `POSTGRES_HOST_PORT=55432`, `S3_HOST_PORT=59000`, `SQS_HOST_PORT=59324`, with `.env` pointing at those ports.

| Step                      | Command                                                                                                                                             | What it shows                                                                                               |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Upload, interrupt, resume | `$env:LOAD_STOP_AFTER_PARTS=32; node --env-file=.env tests/load/large-upload.mjs artifacts/one-gib.mp4`, then the same command without the variable | 32 of 128 parts first, then 96 more in a new process; stored parts MD5-verified; whole-file SHA-256 equal   |
| Kill a worker mid-encode  | `node --env-file=.env tests/load/worker-workload.mjs crash` (stop `pnpm dev`'s worker first)                                                        | Job reclaimed on attempt 2; the stale attempt never publishes                                               |
| Browser journey           | `$env:E2E_BROWSER_CHANNEL='msedge'; pnpm test:e2e`                                                                                                  | Register, resume an upload after refresh, private HLS playback with quality and seek, share, revoke, delete |

## 90-second script

| Time    | Show                                                                                                                                  | Say                                                                                                                                       |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 0–20 s  | Upload page; pause a large upload; refresh; resume ([mobile upload recovery](../screenshots/uploads-mobile.png))                      | "Upload state is server-side. The storage part list is canonical, so a refresh or a new device resumes without resending finished parts." |
| 20–40 s | Terminal: the interrupted and resumed runs (32 + 96 parts, 256 MiB saved, SHA-256 equal)                                              | "Each reused part is checked against the local bytes, and the stored original is hashed after completion."                                |
| 40–65 s | Terminal: the worker killed mid-FFmpeg; the replacement publishes on attempt 2                                                        | "Work runs at least once, and the lease token fences the dead worker out. Only one attempt can publish, in one transaction."              |
| 65–90 s | Library and player ([library](../screenshots/library.png), [watch](../screenshots/watch.png)): quality switch, seek, share and revoke | "Playlists and segments are authorized per request, so revoking a share link stops playback."                                             |

## Screenshots (from the validated browser run at `cbebb44`)

![Library](../screenshots/library.png)

![Private adaptive player](../screenshots/watch.png)

![Upload recovery on mobile](../screenshots/uploads-mobile.png)
