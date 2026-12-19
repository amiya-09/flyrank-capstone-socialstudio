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

## Publishers (src/publishers/)

`SocialPublisher` is the one interface the worker talks to. It has two
implementations, `InstagramPublisher` and `XPublisher`, both thin subclasses
of `HttpSocialPublisher`, which holds the shared logic. `createPublishers()`
builds one of each.

`publish()` sends exactly one `POST {PLATFORM_BASE_URL}/v1/{platform}/posts`
with `Authorization: Bearer <token>` and `Idempotency-Key: {social_posts.id}:{revision}`,
then returns a result value (it never throws for an expected problem).
Retrying, waiting and token refresh are the worker's job.

| Platform answer | Result |
| --- | --- |
| 201 (`Idempotent-Replayed: true` -> `replayed: true`) | `accepted` with the platform post id. Not "published" yet: that needs the webhook |
| 429 | `rate_limited`, seconds from `Retry-After` (number or HTTP date; missing or unreadable -> 60) |
| 401 `token_expired` | `auth_expired` (refresh, then retry with the same key) |
| 401 other | `permanent_error` |
| 408, 409 `request_in_progress`, 5xx, our timeout, network error | `retryable_error` (retry with the same key) |
| 201 without a post id | `retryable_error` `invalid_response` (a same-key retry replays the original) |
| 400, 404, 422 `idempotency_key_reuse`, other 4xx | `permanent_error` |

- A caption over the platform limit (from `platformCaptionSpecs.ts`, counted
  in code points) is rejected as `permanent_error caption_too_long` without
  any HTTP call.
- The timeout (`PUBLISH_TIMEOUT_MS`) covers the whole call, including a body
  that starts but never finishes.
- Logs contain post id, platform, outcome and code only: never the token,
  caption or image.

## Data model (prisma/schema.prisma)

| Table | Key columns |
| --- | --- |
| `users` | `id`, `email` (unique) |
| `social_posts` | `user_id`, `platform` (instagram, x), `caption`, `status` (queued, publishing, published, failed; default queued), `revision` (default 1), `external_post_id` (null until the platform accepts; unique per platform) |
| `idempotency_keys` | `user_id`, `key`, `request_hash`, `response_status`, `response_body`; **unique (`user_id`, `key`)** |
| `social_accounts` | `user_id`, `platform`, `access_token_encrypted`, `refresh_token_encrypted`, `access_token_expires_at`; **unique (`user_id`, `platform`)** |

## OAuth tokens at rest (src/crypto/tokenCipher.ts)

Platform access and refresh tokens are never stored in plain text.

- AES-256-GCM with the 32-byte `TOKEN_ENCRYPTION_KEY`. Every value gets a fresh
  random 12-byte IV, so the same token never encrypts to the same text twice.
  The 16-byte auth tag makes any edit to the stored value fail on decrypt.
- Stored as one string: `v1:<iv>:<tag>:<ciphertext>` (base64 parts). `v1` is the
  key version, for a future key rotation.
- Each value is bound (as AAD) to `social_accounts:<user_id>:<platform>:<access|refresh>`,
  so a ciphertext copied to another user's row, or to the other column, will not decrypt.
- `socialAccountRepository` is the only code that encrypts or decrypts. `saveTokens`
  returns a summary with no token fields; `getTokens` returns plain tokens in memory only.
- Tokens, encrypted columns and the key are on the logger's redact list, and
  decrypt and config errors never include them.

## Run locally

```bash
docker compose up -d          # Postgres 16 on :5432, creates socialstudio and socialstudio_test
cp .env.example .env          # then set TOKEN_ENCRYPTION_KEY to the output of: openssl rand -base64 32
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
| `PLATFORM_BASE_URL` | `http://localhost:4010` | Our fake platform. Never a real social account |
| `PUBLISH_TIMEOUT_MS` | `10000` | Per publish call, 100 to 120000 |
| `TOKEN_ENCRYPTION_KEY` | (required) | 32 random bytes, base64 (`openssl rand -base64 32`). Locks OAuth tokens at rest. Never commit it |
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
