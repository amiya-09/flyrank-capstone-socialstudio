# Design

The architecture diagram and run steps are in the root [README](../README.md).
This page explains why the system is shaped the way it is. Per-endpoint and
per-variable detail lives in [`app/README.md`](../app/README.md) and
[`fake-platform/README.md`](../fake-platform/README.md).

## Problem

A blog post is published. Marketing wants it on Instagram and X at a set
time, with an image sized and a caption written for each platform. That part
is easy. The hard part is that publishing is a side effect on someone else's
system, over a network that fails in the worst possible way: the platform can
create the post and then the connection drops, so we never hear about it.

So the real requirements are about reliability:

1. **Exactly one post per platform.** A resent request, a retried call or a
   crashed worker must never produce a duplicate.
2. **Respect rate limits.** On `429`, wait as long as the platform says.
3. **Survive crashes.** A worker can die at any line; the schedule must carry on.
4. **Know what is really live.** "The HTTP call returned 201" is not proof.
   Only the platform's signed delivery webhook is.
5. **Keep users apart and tokens secret.** One user never sees another's data;
   OAuth tokens are never readable in the database or the logs.

Everything is tested against our own fake platform (`/fake-platform`), which
can be told to fail on demand. We never connect to a real social account.

## Data model

Postgres is the source of truth. Every user-owned table has `user_id`.

```mermaid
erDiagram
    users ||--o{ campaigns : owns
    users ||--o{ social_posts : owns
    users ||--o{ idempotency_keys : owns
    users ||--o{ social_accounts : owns
    campaigns ||--|{ social_posts : "one per platform"
    social_posts |o--o{ webhook_events : "matched by external_post_id"

    users {
        uuid id PK
        string email UK
    }
    campaigns {
        uuid id PK
        uuid user_id FK
        string link
        timestamptz scheduled_at
    }
    social_posts {
        uuid id PK
        uuid user_id FK
        uuid campaign_id FK
        enum platform "instagram | x"
        string caption
        bytes media "resized JPEG"
        enum status "queued | publishing | published | failed"
        int revision "part of the platform idempotency key"
        string external_post_id UK "per platform, set on accept"
        timestamptz next_attempt_at
        int attempts "also the fencing token"
        timestamptz lease_expires_at
        string last_error
    }
    idempotency_keys {
        uuid id PK
        uuid user_id FK
        string key "unique with user_id"
        string request_hash "sha256 of canonical body"
        int response_status
        json response_body
    }
    social_accounts {
        uuid id PK
        uuid user_id FK
        enum platform "unique with user_id"
        string access_token_encrypted "v1:iv:tag:ciphertext"
        string refresh_token_encrypted
        timestamptz access_token_expires_at
    }
    webhook_events {
        uuid id PK
        string webhook_id UK "platform X-Webhook-Id"
        string event
        string external_post_id
        uuid social_post_id "null until matched"
        timestamptz applied_at "null = pending"
    }
```

Choices worth calling out:

- **`social_posts` is the job.** There is no separate jobs table and no queue.
  The row's `status`, `next_attempt_at`, `attempts` and `lease_expires_at` are
  the whole scheduling state, so nothing can drift between "the queue" and
  "the database".
- **`attempts` doubles as a fencing token.** A worker remembers the attempt
  number it claimed, and every later write requires it to still match. A
  worker that was presumed dead and wakes up late finds its writes rejected.
- **`revision`** is in the platform idempotency key (`{id}:{revision}`). Today
  it is always 1; a future "edit post" would bump it so the edited version is
  a new publish rather than a replay of the old one.
- **`webhook_events` is not user-owned.** It is written only by the signed
  webhook route and read by no user-facing API. Its unique `webhook_id` is
  what makes duplicate deliveries harmless.
- **Tokens are encrypted in the repository.** `socialAccountRepository` is
  the only code that sees the encrypted columns. Each value is bound (AAD) to
  its user, platform and column, so copying a ciphertext elsewhere breaks it.

## API surface

Our API (`/app`, port 4000):

| Method | Path | Who calls it | Purpose |
| --- | --- | --- | --- |
| GET | `/health` | ops | database up or down |
| POST | `/v1/campaigns` | client | create a campaign; needs `X-User-Id` and `Idempotency-Key` |
| GET | `/v1/campaigns/:id` | client | campaign and each post's status; other users' campaigns are `404` |
| POST | `/webhooks/platform` | the platform | signed delivery webhook; the only way a post becomes `published` |

The fake platform (`/fake-platform`, port 4010) offers `POST /oauth/token`,
`POST /v1/:platform/posts` and a test-only control API under `/__control`
(fault injection, webhook trigger and forgery, reset).

All errors use one shape: `{ "error": { "code": "...", "message": "..." } }`.

## Layers

Each package is layered the same way, and the two share no code or database.

```
routes/        HTTP only: parse and validate (Zod), call a service, send the response
middleware/    authenticateUser (the X-User-Id placeholder)
services/      the logic: campaignService, publishWorker, webhookService,
               captionComposer, imageVariants, demoSeed
repositories/  the only code that talks to Prisma; every user-data method takes userId
publishers/    SocialPublisher interface + InstagramPublisher, XPublisher (adapters)
crypto/, lib/  token cipher, request hash, webhook signature, Retry-After parsing
```

Entry points: `server.ts` (API), `worker.ts` (publish worker, run any number),
`seed.ts` (demo user).

### The flow and its safety nets

1. **Create** (`campaignService`). Validate, resize the image for each
   platform, compose each caption, then in **one transaction** save the
   campaign, one `queued` post per platform, and the idempotency record (key,
   request hash, response). A crash leaves all of it or none of it. A repeat
   with the same key and body replays; a different body is `422`; concurrent
   repeats are serialised by the unique `(user_id, key)` index.
2. **Claim** (`publishJobRepository.claimDue`). One statement,
   `UPDATE ... WHERE id IN (SELECT ... FOR UPDATE SKIP LOCKED)`, takes due
   `queued` posts, plus `publishing` posts whose lease ran out and that have
   no `external_post_id`. It sets `publishing`, `attempts + 1` and a lease.
   Two workers can never get the same row.
3. **Publish** (`HttpSocialPublisher`). One HTTP call with
   `Idempotency-Key: {id}:{revision}`, the same on every retry. The answer is
   turned into a result value (`accepted`, `rate_limited`, `auth_expired`,
   `retryable_error`, `permanent_error`); the publisher never retries itself.
4. **Decide** (`publishWorker`). `accepted`: save the platform post id and
   stay `publishing`. `rate_limited`: requeue at now + `Retry-After`, refund
   the attempt, pause that platform. `retryable_error`: exponential backoff
   with jitter. `auth_expired`: refresh the token (rotated pair saved
   encrypted), retry with the same key. `permanent_error` or too many
   attempts: `failed` with the reason.
5. **Confirm** (`webhookService`). Verify the HMAC over the raw bytes before
   parsing; store the event once by `X-Webhook-Id`; move the post from
   `publishing` to `published` with a conditional update. If the webhook beats
   the worker's write, it waits as `pending` and the worker applies it in the
   same transaction that saves the platform id, under a shared advisory lock.

### Why no queue (Redis/BullMQ)

The database already has to be the source of truth, and `SKIP LOCKED` plus
leases give safe work-sharing between many workers. A queue would add a
second place where "what still needs doing" lives, and a way for the two to
disagree, in exchange for faster wake-ups. Polling every second is plenty for
scheduled social posts. If load grew, the first step would be Postgres
`LISTEN/NOTIFY` to wake workers, still with the table as the truth.

### Why the webhook carries only the post id

The platform's webhook says "post X is live" and nothing else. The receiver
looks everything up itself. That way a forged or replayed webhook cannot
inject data, and the signature (plus the 5-minute timestamp window and the
`X-Webhook-Id` dedupe) is all that needs to be trusted.

## Explicit non-goal

**Never connect to a real social account.** No real Instagram or X API,
credentials or network calls, in code, tests or demos. The only platform is
our fake one, whose base URL is configuration (`PLATFORM_BASE_URL`) and
defaults to `http://localhost:4010`.

Also out of scope: real user login (the `X-User-Id` header is a placeholder),
editing or cancelling campaigns, object storage for images, and deployment.
See the README's Limitations section.
