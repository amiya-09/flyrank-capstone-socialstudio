# fake-platform

A fake social platform server (a **test double**) that behaves like a small
Instagram / X API. The main app talks to it over HTTP so we can test
publishing without ever touching a real social account.

It has OAuth tokens, idempotent publishing, and a control API that injects
faults (429, 5xx, timeouts) on demand. Signed webhooks come later.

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
| `POST` | `/__control/reset` | | `204`; clears tokens, posts, idempotency keys, faults, and closes held requests |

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

## Layout

```
src/
  app.ts              createApp(): builds Express app, no listen()
  server.ts           listen + graceful shutdown
  config.ts           Zod-validated env
  logger.ts           Pino (no bodies, tokens redacted)
  errors.ts           AppError + one error handler
  state.ts            all in-memory state (incl. fault queue) + reset()
  routes/             HTTP only (oauth, posts, control)
  services/           tokens.ts, publish.ts, faults.ts (the logic)
  lib/                hash, random, clock, sleep
tests/                Jest + supertest
```
