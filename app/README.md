# app (main service)

The main service of the Multi-Platform Social Campaign Publisher. It has
config, logging, error handling, the database schema and data layer, image
variants, captions, the platform publishers, encrypted OAuth tokens, the
campaign API, the publish worker and the signed delivery webhook receiver
(the only thing that marks posts `published`).

## Layers

```
routes/        HTTP only: parse the request, call a service, send the response
middleware/    HTTP helpers that run before routes (authenticateUser)
services/      logic: decides what happens
repositories/  data: the only code that talks to Prisma
publishers/    the SocialPublisher interface + InstagramPublisher, XPublisher, PlatformTokenClient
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

## Campaign API (src/services/campaignService.ts)

`POST /v1/campaigns` turns one blog post into a campaign: one `queued`
social_post per platform, each with its composed caption and resized JPEG.

```json
{
  "captions": {
    "shared": { "hook": "Five ways to ship faster", "link": "https://blog.example.com/ship-faster", "hashtags": ["dev"] },
    "platforms": { "instagram": { "body": "A longer story for Instagram." } }
  },
  "image_base64": "<plain base64 JPEG/PNG/WebP, up to 10 MB>",
  "platforms": ["instagram", "x"],
  "scheduled_at": "2026-12-24T09:00:00Z"
}
```

`platforms` defaults to both; `scheduled_at` (ISO 8601 with a time zone)
defaults to now. Each post's `next_attempt_at` starts at `scheduled_at`.

**Who is calling (placeholder).** Every `/v1` route needs an `X-User-Id`
header naming an existing user, else `401 unauthenticated`. Real login is out
of scope; this only gives each request a user so isolation can be tested.

**Idempotency (client -> our API).** The `Idempotency-Key` header is required
(1-255 visible ASCII characters). The key, a sha256 of the canonical request
body (keys sorted, so key order does not matter), and the 201 response are
saved **in the same transaction** as the campaign and its posts: all of it or
none of it, so a crash cannot leave a half-made campaign or a stuck key.

| Situation | Result |
| --- | --- |
| New key | `201`, campaign created |
| Same key, same body | `201` with the original body and `Idempotent-Replayed: true`. Nothing new saved |
| Same key, different body | `422 idempotency_key_reuse` |
| Many requests with the same key at once | The unique `(user_id, key)` index lets one commit; the rest wait on it, roll back, and get the replay |
| Same key from a different user | A separate campaign (keys are per user) |
| Request fails validation (400/413/422) | Nothing stored, so it can be fixed and resent with the same key |

`GET /v1/campaigns/:id` returns the campaign and each post's `status`,
`attempts`, `next_attempt_at`, `external_post_id` and `last_error`. Another
user's campaign, a missing one and a malformed id all return `404 not_found`.
Image bytes are never returned.

## Publish worker (src/services/publishWorker.ts, src/worker.ts)

A separate process (`npm run worker`) that publishes due posts. The database
is the source of truth; the worker polls it (`WORKER_POLL_INTERVAL_MS`), and
any number of workers can run at once.

```
queued --claim--> publishing --accepted--> publishing + external_post_id   (published only after the verified webhook)
                      |--429---------------> queued, next_attempt_at = now + Retry-After (attempt not counted)
                      |--timeout/5xx/409---> queued, next_attempt_at = now + backoff
                      |--token expired-----> refresh + save rotated tokens, queued now
                      |--permanent error / too many attempts --> failed (last_error says why)
                      '--worker dies-------> lease expires --> claimed again, same key
```

- **Claim** (`publishJobRepository.claimDue`): one atomic
  `UPDATE ... WHERE id IN (SELECT ... FOR UPDATE SKIP LOCKED)` takes up to
  `WORKER_BATCH_SIZE` posts that are `queued` and due, or stuck in
  `publishing` with an expired lease and no `external_post_id`. It sets
  `publishing`, `attempts + 1` and `lease_expires_at`. Two workers never get
  the same post.
- **Same key every time**: `Idempotency-Key: {social_posts.id}:{revision}`.
  A retry after a timeout or a crash gets the platform's original post back.
- **Fencing**: every write after the claim checks `attempts` still equals the
  attempt it claimed, so a slow or "dead" worker that wakes up late cannot
  overwrite the worker that took over. A worker also won't start a post whose
  lease has already run out.
- **429**: the post waits exactly `Retry-After`, the attempt is refunded, and
  the whole platform is paused in this worker: the rest of that platform's
  batch is rescheduled without being sent, and its posts are not claimed until
  the pause ends. Other platforms carry on.
- **Backoff**: `RETRY_BASE_DELAY_MS * 2^(attempt-1)`, capped at
  `RETRY_MAX_DELAY_MS`, with equal jitter (50-100% of that). After
  `WORKER_MAX_ATTEMPTS` the post is `failed`.
- **Tokens**: each post uses its own user's account. Expiring within 60 s, or
  a `token_expired` answer: refresh at `/oauth/token` (`PlatformTokenClient`),
  save the rotated pair encrypted, retry with the same key. A rejected refresh
  token fails the post with `reauth_required` (after re-reading in case
  another worker just rotated it).
- **Shutdown**: on SIGTERM the worker finishes the batch in progress, then
  exits. Anything cut off is picked up after its lease.
- Logs: post id, platform, attempt, outcome. Never tokens, captions or images.

## Delivery webhooks (src/services/webhookService.ts, src/routes/webhooks.ts)

`POST /webhooks/platform` is how the platform tells us a post is live. It is
the **only** way a post becomes `published`: a successful publish call leaves
it in `publishing`.

- **No user login**: the caller is the platform, and the HMAC signature is its
  credential. The route keeps the raw request bytes (`express.raw`), because
  the signature covers exactly what was sent.
- **Signature** (`src/lib/webhookSignature.ts`, our own copy: no code shared
  with the fake platform): `X-Webhook-Signature: v1=<hex HMAC-SHA256(WEBHOOK_SECRET, "<X-Webhook-Timestamp>.<raw body>")>`,
  compared in constant time. The timestamp is part of the signed text and must
  be within `WEBHOOK_TOLERANCE_SECONDS` (300) of now, either way.
- **Checked first**: missing header, bad or stale timestamp, wrong signature,
  or an edited body -> `400 invalid_signature`, before the body is even
  parsed. Nothing is stored or changed. One generic code for all of them (the
  real reason goes to our log, never the signature or secret).
- Then the body must be `{ "event": "post.published", "post_id": "..." }` and
  `X-Webhook-Id` must be present, else `400 invalid_webhook`.
- **Stored once** in `webhook_events`, unique on `X-Webhook-Id` (the same on
  every retry of a delivery). A repeat answers `200 {"outcome":"duplicate"}`
  and changes nothing, so the platform stops retrying.
- **Applied** with a conditional update: only a post still `publishing` can
  become `published`. A `failed` post is never moved.
- **Webhook before the worker's write**: the platform can send the webhook
  before its HTTP answer reaches the worker, so no post has that platform id
  yet. The event is kept as `pending` (200). When the worker saves the id
  (`publishJobRepository.markAccepted`) it applies any waiting event in the
  same transaction. Both sides take a Postgres advisory lock on the platform
  post id, so if they run at the same instant one always sees the other.

| Outcome (200) | Meaning |
| --- | --- |
| `published` | the post moved `publishing` -> `published` |
| `already_published` | a second, different delivery for a published post |
| `pending` | no post has this platform id yet; the worker applies it |
| `ignored` | the post is in a state a webhook must not change (`failed`) |
| `duplicate` | this `X-Webhook-Id` was already stored |

## Demo seed (src/seed.ts, src/services/demoSeed.ts)

`npm run seed` finds or creates the user `demo@socialstudio.test`, connects an
Instagram and an X account for it through the fake platform's
`authorization_code` grant (`PlatformTokenClient.exchangeCode`), and saves
the tokens encrypted. It prints `DEMO_USER_ID=<uuid>` for the `X-User-Id`
header, never a token. Safe to re-run; re-run it after restarting the fake
platform, which keeps tokens in memory. It reads the worker's settings
(`DATABASE_URL`, `TOKEN_ENCRYPTION_KEY`, `PLATFORM_BASE_URL`,
`PLATFORM_CLIENT_ID`, `PLATFORM_CLIENT_SECRET`).

## Data model (prisma/schema.prisma)

| Table | Key columns |
| --- | --- |
| `users` | `id`, `email` (unique) |
| `campaigns` | `user_id`, `link`, `scheduled_at` |
| `social_posts` | `user_id`, `campaign_id`, `platform` (instagram, x), `caption`, `media` (the resized JPEG), `status` (queued, publishing, published, failed; default queued), `revision` (default 1), `external_post_id` (null until the platform accepts; unique per platform), `scheduled_at`, `next_attempt_at`, `attempts`, `lease_expires_at`, `last_error`. Index on (`status`, `next_attempt_at`) for the worker |
| `idempotency_keys` | `user_id`, `key`, `request_hash`, `response_status`, `response_body`; **unique (`user_id`, `key`)** |
| `social_accounts` | `user_id`, `platform`, `access_token_encrypted`, `refresh_token_encrypted`, `access_token_expires_at`; **unique (`user_id`, `platform`)** |
| `webhook_events` | `webhook_id` (**unique**, the platform's `X-Webhook-Id`), `event`, `external_post_id` (indexed), `social_post_id` (null until matched), `applied_at` (null = waiting), `received_at`. Written only after the signature checks out. Not user-owned: no user-facing API reads it |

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
cp .env.example .env          # then set TOKEN_ENCRYPTION_KEY (openssl rand -base64 32) and WEBHOOK_SECRET (openssl rand -hex 32)
npm install                   # also runs `prisma generate`
npm run db:deploy             # apply migrations to DATABASE_URL
npm run dev                   # http://localhost:4000/health
npm run worker                # the publish worker (needs PLATFORM_CLIENT_ID/SECRET)
npm run seed                  # demo user + connected Instagram/X accounts (needs the fake platform running)
# Point the fake platform's WEBHOOK_URL at http://localhost:4000/webhooks/platform,
# with the same WEBHOOK_SECRET, so its delivery webhooks reach the app.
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
| `WEBHOOK_SECRET` | (server: required) | At least 16 characters (`openssl rand -hex 32`). Must equal the fake platform's `WEBHOOK_SECRET`. Never commit or log it |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` | Server only. Older (or further in the future) webhook timestamps are rejected as replays |
| `PLATFORM_CLIENT_ID`, `PLATFORM_CLIENT_SECRET` | (worker: required) | OAuth client credentials for token refresh. Same values as the fake platform's `CLIENT_ID`/`CLIENT_SECRET` |
| `WORKER_POLL_INTERVAL_MS` | `1000` | Worker only |
| `WORKER_BATCH_SIZE` | `10` | Worker only |
| `WORKER_LEASE_MS` | `120000` | Worker only. Must be longer than `PUBLISH_TIMEOUT_MS` |
| `WORKER_MAX_ATTEMPTS` | `8` | Worker only. 429s don't count |
| `RETRY_BASE_DELAY_MS`, `RETRY_MAX_DELAY_MS` | `2000`, `300000` | Worker backoff |
| `TEST_DATABASE_URL` | (tests only) | Database name must end in `_test`; tests empty its tables |

## Endpoints

| Method | Path | Response |
| --- | --- | --- |
| GET | `/health` | `200 {"status":"ok","database":"up"}`, or `503 {"status":"degraded","database":"down"}` |
| POST | `/v1/campaigns` | `201` campaign with its posts. Needs `X-User-Id` and `Idempotency-Key`. Errors: 400 `invalid_request` / `missing_idempotency_key` / `invalid_idempotency_key` / `invalid_image` / `invalid_caption_input`, 401 `unauthenticated`, 413 `image_too_large` / `payload_too_large`, 422 `idempotency_key_reuse` / `caption_too_long` |
| GET | `/v1/campaigns/:id` | `200` campaign with each post's status. Needs `X-User-Id`. 404 `not_found` for other users' campaigns |
| POST | `/webhooks/platform` | Platform delivery webhook. No `X-User-Id`; needs `X-Webhook-Id`, `X-Webhook-Timestamp`, `X-Webhook-Signature`. `200 {"received":true,"outcome":"..."}`. Errors: 400 `invalid_signature` / `invalid_webhook` |

Errors always use `{ "error": { "code": "...", "message": "..." } }`.

## Tests

```bash
npm run test:unit         # no database needed
npm run test:integration  # needs TEST_DATABASE_URL; applies migrations first
npm test                  # both
npm run test:e2e          # also needs `npm install` in /fake-platform: starts the real fake
                          # platform as its own process and injects faults through its control API
```

## Scripts

`dev`, `build`, `start`, `worker`, `start:worker`, `seed`, `start:seed`, `typecheck`, `test:e2e`, `test`, `db:generate`, `db:migrate`
(create a new migration in development), `db:deploy` (apply migrations).
