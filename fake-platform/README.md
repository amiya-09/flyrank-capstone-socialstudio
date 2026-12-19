# fake-platform

A fake social platform server (a **test double**) that behaves like a small
Instagram / X API. The main app talks to it over HTTP so we can test
publishing without ever touching a real social account.

It has OAuth tokens, idempotent publishing, signed delivery webhooks, and a
control API that injects faults (429, 5xx, timeouts) on demand.

## Run

```bash
cp .env.example .env     # then edit the values
npm install
npm run dev              # watch mode (tsx), reads .env
npm test                 # Jest + supertest, no port is opened
npm run build && npm start
```

Docker:

```bash
docker build -t fake-platform .
docker run --rm -p 4010:4010 -e CLIENT_ID=demo -e CLIENT_SECRET=demo fake-platform
```

The container runs as the non-root `node` user and shuts down gracefully on
`SIGTERM` (stops accepting connections, lets in-flight requests finish).

## Environment variables

| Name | Default | Meaning |
| --- | --- | --- |
| `PORT` | `4010` | Port to listen on |
| `CLIENT_ID` | (required) | OAuth client id our app must send |
| `CLIENT_SECRET` | (required) | OAuth client secret our app must send |
| `TOKEN_TTL_SECONDS` | `3600` | Access token lifetime |
| `PROCESSING_DELAY_MS` | `0` | Artificial delay inside publish, to test concurrent requests |
| `WEBHOOK_URL` | (unset = off) | Where delivery webhooks are POSTed |
| `WEBHOOK_SECRET` | (required if `WEBHOOK_URL` set, min 16 chars) | HMAC key shared with the app |
| `WEBHOOK_MAX_ATTEMPTS` | `5` | Attempts per webhook, first try included |
| `WEBHOOK_RETRY_BASE_MS` | `500` | Backoff base: wait before retry n is base × 2^(n-1) |
| `WEBHOOK_TIMEOUT_MS` | `5000` | Timeout for one attempt |

All values are validated with Zod at startup. A bad value stops the server.
All state lives in memory (`src/state.ts`) and is lost on restart.

## Errors

Every error has the same shape:

```json
{ "error": { "code": "invalid_request", "message": "caption is 281 characters; the limit for x is 280" } }
```

## Endpoints

### `POST /oauth/token`

Body as JSON or `application/x-www-form-urlencoded`. Both grants require
`client_id` and `client_secret`.

| grant_type | Extra fields | Result |
| --- | --- | --- |
| `authorization_code` | `code` (any non-empty string) | New token pair for a **new** account |
| `refresh_token` | `refresh_token` | New token pair for the **same** account. The old refresh token stops working (rotation) |

Success `200` (with `Cache-Control: no-store`):

```json
{ "access_token": "…", "refresh_token": "…", "token_type": "Bearer", "expires_in": 3600 }
```

| Status | Code | When |
| --- | --- | --- |
| 400 | `invalid_request` | `grant_type`, `code` or `refresh_token` missing |
| 400 | `unsupported_grant_type` | Any other `grant_type` |
| 400 | `invalid_grant` | Refresh token unknown or already used |
| 401 | `invalid_client` | Wrong or missing client credentials |

### `POST /v1/:platform/posts`

`platform` is `instagram` or `x` (anything else is `404 not_found`).

Headers: `Authorization: Bearer <access_token>`, `Idempotency-Key: <string, 1-255 chars>`.
Body: `{ "caption": string, "media_base64": string }`.
Caption limit (in characters): `x` 280, `instagram` 2200.

Success `201`:

```json
{ "id": "post_…", "status": "accepted", "created_at": "2026-12-19T11:29:23.815Z" }
```

Steps, in order (separate functions in `src/services/publish.ts`):
`authenticate → validate → checkIdempotency → createPost → respond`.

Idempotency is scoped per account and `Idempotency-Key`. The request hash is
sha256 of the canonical JSON of `{platform, caption, media_base64}`.

| Situation | Response |
| --- | --- |
| New key | Post created, `201`, response stored |
| Same key, same body, finished | Stored response replayed, header `Idempotent-Replayed: true`, no new post |
| Same key, different body | `422 idempotency_key_reuse` |
| Same key, first request still running | `409 request_in_progress` |

| Status | Code | When |
| --- | --- | --- |
| 400 | `invalid_request` | Missing `Idempotency-Key`, bad body, caption too long, malformed JSON |
| 401 | `invalid_token` | Missing, malformed or unknown access token |
| 401 | `token_expired` | Access token past its lifetime |
| 404 | `not_found` | Unknown platform |
| 409 | `request_in_progress` | See above |
| 422 | `idempotency_key_reuse` | See above |
| 429 / 5xx | various | Only when a fault is queued (see below) |

Auth and validation failures are **not** stored as idempotency results, so the
client can fix the request and retry with the same key.

## Fault injection (control API)

Tests queue faults, then call the publish endpoint as usual. The publish flow
checks the queue at three points between its steps:

```
authenticate -> [after_authenticate] -> validate -> [after_validate]
  -> checkIdempotency -> createPost -> [after_create] -> respond
```

At each point, the **first** queued fault (FIFO) whose `stage` and `platform`
match fires once. Faults only fire on authenticated requests, and a request
that fails validation never reaches `after_validate`.

> **Test only.** The control API has no auth. Never expose this server
> outside a test environment.

### Fault types

| `type` | Extra field (default) | What the caller sees | Default `stage` |
| --- | --- | --- | --- |
| `rate_limit` | `retry_after_seconds` (1), 0-3600 | `429 rate_limited` + `Retry-After` header | `after_authenticate` |
| `server_error` | `status` (503): 500, 502, 503, 504 | That status, codes `internal_error`, `bad_gateway`, `service_unavailable`, `gateway_timeout` | `after_validate` |
| `timeout` | `hang_ms` (30000), 0-300000 | No response. The connection is held for `hang_ms`, then closed without a status line | `after_create` |

Fields every fault takes: `stage` (optional, see above), `count` (how many
times it fires, default 1, max 1000), `platform` (`instagram` or `x`; omit for
any). Unknown fields are rejected.

### What the stage means for idempotency

| Stage | Post created? | Key stored? | Retry with the same `Idempotency-Key` |
| --- | --- | --- | --- |
| `after_authenticate` | no | no | Runs for real, `201` |
| `after_validate` | no | no | Runs for real, `201` |
| `after_create` | **yes** | **yes** (the `201`) | Replays the original post, `Idempotent-Replayed: true`, no duplicate |

`after_create` is the case that matters most: the platform did the work but
the caller never found out (timeout or late 5xx). A correct client retries
with the same key and gets the same post id back.

### Endpoints

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| `POST` | `/__control/faults` | One fault, or `{ "faults": [ ... ] }` (1-100) | `201 { "queued": [fault, ...] }`, `400 invalid_request` if invalid |
| `GET` | `/__control/faults` | | `200 { "faults": [fault, ...] }` in firing order |
| `DELETE` | `/__control/faults` | | `204`; clears faults only |
| `POST` | `/__control/reset` | | `204`; clears tokens, posts, idempotency keys, faults, webhook deliveries, and closes held requests |

Example: the next X publish gets a 429, the one after that times out after the
post is created.

```bash
curl -X POST localhost:4010/__control/faults -H 'Content-Type: application/json' -d '{
  "faults": [
    { "type": "rate_limit", "retry_after_seconds": 2, "platform": "x" },
    { "type": "timeout", "hang_ms": 5000, "platform": "x" }
  ]
}'
```

A fault as returned by the API:

```json
{ "id": "fault_…", "type": "timeout", "stage": "after_create", "remaining": 1, "platform": "x", "hang_ms": 5000 }
```

## Delivery webhooks

After a **new** post is accepted (not on an idempotent replay), the server
POSTs to `WEBHOOK_URL` in the background. The `201` does not wait for it.

Body: only the event and the platform's post id. The receiver looks up the rest.

```json
{"event":"post.published","post_id":"post_…"}
```

| Header | Value |
| --- | --- |
| `X-Webhook-Id` | `whd_…`, the same on every retry of one delivery (use it to drop duplicates) |
| `X-Webhook-Timestamp` | Unix seconds when this attempt was signed |
| `X-Webhook-Signature` | `v1=` + hex HMAC-SHA256(`WEBHOOK_SECRET`, `"<timestamp>.<raw body>"`) |

**How the receiver (our app) should verify** (reference: `verifyWebhook` in `src/lib/signature.ts`):

1. Read the **raw** body bytes (before JSON parsing).
2. Reject if a header is missing, or the timestamp is more than 300 s from now (replay protection).
3. Compute the expected signature and compare with a constant-time compare.
4. Any failure: `400`. Only then trust `post_id`.

**Retries.** Network error, timeout, `5xx`, `408` or `429`: wait
`WEBHOOK_RETRY_BASE_MS × 2^(attempt-1)` and try again, up to `WEBHOOK_MAX_ATTEMPTS`.
Any other non-2xx (for example `400` for a bad signature) stops at once. Each
retry is signed again with a fresh timestamp, so a late retry is not mistaken
for a replay. There is no jitter, so tests stay deterministic.

The secret and the signature are never logged; logs carry the delivery id,
post id, attempt number and status only.

## Control API: webhooks (test only)

No auth: this server is a test double and must never be exposed beyond a test
environment. All three return `409 webhooks_disabled` if `WEBHOOK_URL` is not set.

| Endpoint | Body | Result |
| --- | --- | --- |
| `POST /__control/webhooks/trigger` | `{ "post_id": "post_…" }` | `202` + delivery record. Sends a real signed webhook (with retries). `404` if the post doesn't exist |
| `POST /__control/webhooks/forge` | `{ "post_id": "…", "mode": "…" }` | `200 { mode, body, headers, receiver: { statusCode } }`. Sends **one** broken webhook, no retry, no delivery record. The post need not exist |
| `GET /__control/webhooks/deliveries` | | `{ deliveries: [{ id, postId, event, status, attempts: [{ at, statusCode?, error? }] }] }` |

Forge modes, each of which a correct receiver must reject with `400`:

| `mode` | What is wrong |
| --- | --- |
| `bad_signature` | Signature is `v1=000…0` |
| `wrong_secret` | Signed with a random secret |
| `stale_timestamp` | Correctly signed, but the timestamp is 1 hour old |
| `missing_signature` | No `X-Webhook-Signature` header |
| `tampered_body` | Signed for the real body, then `post_id` was changed |

## Layout

```
src/
  app.ts              createApp(): builds Express app, no listen()
  server.ts           listen + graceful shutdown
  config.ts           Zod-validated env
  logger.ts           Pino (no bodies, tokens redacted)
  errors.ts           AppError + one error handler
  state.ts            all in-memory state (incl. fault queue, webhook deliveries) + reset()
  routes/             HTTP only (oauth, posts, control, webhooks-control)
  services/           tokens.ts, publish.ts, faults.ts, webhooks.ts (the logic)
  lib/                hash, random, clock, sleep, signature (HMAC sign/verify)
tests/                Jest + supertest
```
