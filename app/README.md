# app (main service)

The main service of the Multi-Platform Social Campaign Publisher. This is the
scaffold: config, logging, error handling, the database schema, the data layer
and the `SocialPublisher` interface. Campaign endpoints, the worker and the
platform adapters come in later phases.

## Layers

```
routes/        HTTP only: parse the request, call a service, send the response
services/      logic: decides what happens
repositories/  data: the only code that talks to Prisma
publishers/    the SocialPublisher interface (adapters for each platform come later)
media/         platform image specs (sizes and format), the single source of truth
```

Every repository method that touches user data takes `userId` as a required
argument and filters on it. Another user's row looks the same as a missing row.

## Image variants (src/services/imageVariants.ts)

`createImageVariants(source)` turns one original image into one JPEG per
platform, sized by `src/media/platformImageSpecs.ts`:

| Platform | Size |
| --- | --- |
| Instagram | 1080x1080 |
| X | 1600x900 |

- "Cover" crop: scaled to fill the box, edges trimmed, centre kept. Never
  stretched, no bars. Small originals are scaled up.
- Applies the EXIF orientation (phone photos come out upright), fills
  transparency with white, and strips metadata (EXIF, GPS).
- Accepts JPEG, PNG and WebP up to 10 MB. Anything else throws an `AppError`:
  `400 invalid_image` or `413 image_too_large`.
- Pure function: nothing is saved yet. Storage comes with campaign creation.

## Captions (src/services/captionComposer.ts)

`composeCaption(fragments, platform)` builds one caption per platform from
shared fragments (`hook`, `link`, `hashtags`) and optional per-platform
fragments (`body`, `hashtags`), in the order hook, body, link, hashtags.
Rules come from `src/media/platformCaptionSpecs.ts`:

| Platform | Max length | Hashtags | Link |
| --- | --- | --- | --- |
| Instagram | 2200 | 5 | "Link in bio." |
| X | 280 | 2 | the URL |

- Length is counted in code points, the same as the fake platform (an emoji
  is one character).
- Too long: only the body is trimmed, on a word boundary, ending in "…". If
  hook + link + hashtags alone don't fit: `422 caption_too_long`.
- Hashtags are cleaned (no `#`, spaces or punctuation, case-insensitive
  dedupe), platform tags first, then capped per platform.
- Empty hook or non-http(s) link: `400 invalid_caption_input`.
- Pure function: nothing is saved yet. Storage comes with campaign creation.

## Data model (prisma/schema.prisma)

| Table | Key columns |
| --- | --- |
| `users` | `id`, `email` (unique) |
| `social_posts` | `user_id`, `platform` (instagram, x), `caption`, `status` (queued, publishing, published, failed; default queued), `revision` (default 1), `external_post_id` (null until the platform accepts; unique per platform) |
| `idempotency_keys` | `user_id`, `key`, `request_hash`, `response_status`, `response_body`; **unique (`user_id`, `key`)** |

## Run locally

```bash
docker compose up -d          # Postgres 16 on :5432, creates socialstudio and socialstudio_test
cp .env.example .env
npm install                   # also runs `prisma generate`
npm run db:deploy             # apply migrations to DATABASE_URL
npm run dev                   # http://localhost:4000/health
```

## Environment variables

| Name | Default | Notes |
| --- | --- | --- |
| `PORT` | `4000` | |
| `LOG_LEVEL` | `info` | Pino level |
| `DATABASE_URL` | (required) | `postgresql://...` |
| `TEST_DATABASE_URL` | (tests only) | Database name must end in `_test`; tests empty its tables |

## Endpoints

| Method | Path | Response |
| --- | --- | --- |
| GET | `/health` | `200 {"status":"ok","database":"up"}`, or `503 {"status":"degraded","database":"down"}` |

Errors always use `{ "error": { "code": "...", "message": "..." } }`.

## Tests

```bash
npm run test:unit         # no database needed
npm run test:integration  # needs TEST_DATABASE_URL; applies migrations first
npm test                  # both
```

## Scripts

`dev`, `build`, `start`, `typecheck`, `test`, `db:generate`, `db:migrate`
(create a new migration in development), `db:deploy` (apply migrations).
