# Multi-Platform Social Campaign Publisher

## What it does

You give it one published blog post (a hook, a link, hashtags and one image)
and a time. It turns that into a scheduled social campaign: an Instagram post
(1080x1080 image, "Link in bio.", up to 5 hashtags) and an X post (1600x900
image, the URL, up to 2 hashtags), each with a caption written for that
platform. At the scheduled time a background worker publishes both through
one `SocialPublisher` interface, and each post goes out **exactly once**, even
when the client resends the request, the platform times out or rate-limits,
or a worker crashes halfway. A post only counts as `published` when the
platform confirms it with a signed webhook.

Everything runs against our own fake platform in [`/fake-platform`](fake-platform/README.md).
It never connects to a real social account.

## Architecture

```mermaid
flowchart LR
    client(["Client<br/>(curl, a CMS)"])

    subgraph app["/app (main service)"]
        direction TB
        api["API server<br/>Express<br/>POST /v1/campaigns<br/>GET /v1/campaigns/:id"]
        hook["Webhook receiver<br/>POST /webhooks/platform<br/>verifies HMAC signature"]
        worker["Publish worker<br/>(run 1 or many)<br/>claims due posts"]
        pub["SocialPublisher<br/>InstagramPublisher | XPublisher"]
        db[("PostgreSQL<br/>source of truth<br/>campaigns, social_posts,<br/>idempotency_keys,<br/>social_accounts (encrypted),<br/>webhook_events")]
        worker --> pub
    end

    subgraph fake["/fake-platform (test double)"]
        platform["Fake Instagram / X API<br/>OAuth tokens<br/>Idempotency-Key<br/>fault injection"]
    end

    client -- "1. create campaign<br/>Idempotency-Key" --> api
    api -- "2. campaign + one queued<br/>post per platform<br/>(one transaction)" --> db
    worker -- "3. atomic claim<br/>(lease, SKIP LOCKED)" --> db
    pub -- "4. publish<br/>Idempotency-Key: postId:revision" --> platform
    platform -- "5. 201 + platform post id" --> pub
    worker -- "6. save platform post id<br/>(still publishing)" --> db
    platform -- "7. signed webhook<br/>{post_id} only" --> hook
    hook -- "8. publishing to published" --> db
    client -. "poll status" .-> api
```

How to read it: the API only writes rows; it never calls the platform. The
worker is the only thing that publishes to the platform. The webhook receiver is the
only thing that marks a post `published`. Postgres sits in the middle, and
because every step's state lives there, any process can crash and the next
one carries on.

Life of one post (`social_posts.status`):

```mermaid
stateDiagram-v2
    [*] --> queued: campaign created
    queued --> publishing: worker claims it (attempts + 1, lease)
    publishing --> queued: 429 (wait Retry-After) or timeout / 5xx (backoff)
    publishing --> publishing: lease expired, no platform post id, claimed again with the SAME key
    publishing --> published: signature-verified webhook
    publishing --> failed: permanent error, or too many attempts
    published --> [*]
    failed --> [*]
```

More detail on the design, data model and layers: [`docs/design.md`](docs/design.md).

## How each reliability problem is handled

| Problem | What we do | Proof |
| --- | --- | --- |
| Client sends the same request twice | `Idempotency-Key` header, stored per user with a hash of the body, in the same transaction as the campaign. Same key + same body replays the first answer; same key + different body is `422` | [EVIDENCE 5](EVIDENCE.md#5-idempotent-publishing-same-postplatform-twice-or-retried-after-a-timeout-yields-exactly-one-post) |
| Platform times out after it already made the post | Every attempt for a post sends the same key, `{social_posts.id}:{revision}`, so the platform hands back the original post instead of making a second one | [EVIDENCE 5](EVIDENCE.md#5-idempotent-publishing-same-postplatform-twice-or-retried-after-a-timeout-yields-exactly-one-post) |
| Platform says 429 | Wait exactly `Retry-After` and pause that platform; other errors back off exponentially with jitter | [EVIDENCE 6](EVIDENCE.md#6-rate-limits-respected-on-429-the-worker-honors-retry-after-and-backs-off) |
| Worker crashes mid-batch | Posts are claimed with an atomic `UPDATE` and a lease. A post stuck in `publishing` with no platform post id is claimed again after the lease, with the same key | [EVIDENCE 7](EVIDENCE.md#7-scheduling-is-durable-a-crash-mid-batch-resumes-without-double-posting) |
| Someone forges a "published" webhook | HMAC-SHA256 over timestamp + raw body, constant-time compare, 5-minute window. Anything wrong is `400` and changes nothing | [EVIDENCE 8](EVIDENCE.md#8-delivery-webhooks-are-signature-verified-forged-ones-get-400) |
| "HTTP 201" is mistaken for "it's live" | The worker never sets `published`; only a verified webhook does. Duplicate webhooks are stored once and ignored | [EVIDENCE 9](EVIDENCE.md#9-status-changes-only-after-a-verified-webhook-stored-in-a-socialpostentry-shaped-record) |
| Tokens leak from the database or logs | AES-256-GCM with a random IV per value, bound to its row; tokens are on the logger's redact list | [EVIDENCE 4](EVIDENCE.md#4-oauth-tokens-encrypted-at-rest-with-random-iv-never-logged) |

## Run and seed steps

You need Node 20+ and Docker (for Postgres). Use three terminals.

**1. Postgres** (creates `socialstudio` and `socialstudio_test`):

```bash
cd app
docker compose up -d
```

**2. Configuration.** Each package has its own `.env`. Two pairs of values
must match between them (see the root [`.env.example`](.env.example)):

```bash
# from the repo root
cp app/.env.example app/.env
cp fake-platform/.env.example fake-platform/.env
openssl rand -base64 32   # put this in app/.env as TOKEN_ENCRYPTION_KEY
openssl rand -hex 32      # put this in BOTH files as WEBHOOK_SECRET
```

Then, in `fake-platform/.env`, set `WEBHOOK_URL=http://localhost:4000/webhooks/platform`
and pick a `CLIENT_ID` / `CLIENT_SECRET`; copy the same two values into
`app/.env` as `PLATFORM_CLIENT_ID` / `PLATFORM_CLIENT_SECRET`.

**3. Terminal 1: the fake platform** (port 4010):

```bash
cd fake-platform
npm install
npm run dev          # check: curl localhost:4010/__control/faults  ->  {"faults":[]}
```

The fake platform has no `/health` route, so `curl localhost:4010/health` is a
`404`; use `/__control/faults` to check it is up. It can also run from its
Docker image (`docker build -t fake-platform fake-platform`, then
`docker run --rm -p 4010:4010 --env-file fake-platform/.env fake-platform`). Inside
the container `localhost` is the container itself, so for the full demo set
`WEBHOOK_URL=http://host.docker.internal:4000/webhooks/platform`.

**4. Terminal 2: the API server** (port 4000):

```bash
cd app
npm install
npm run db:deploy    # apply database migrations
npm run dev          # check: curl localhost:4000/health  ->  {"status":"ok","database":"up"}
```

**5. Seed the demo user** (any terminal, in `app/`). This creates
`demo@socialstudio.test` and connects its Instagram and X accounts through
the fake platform's OAuth, storing the tokens encrypted. It prints the id to
use as `X-User-Id`. Safe to run again. Run it again after restarting the fake
platform, which forgets its tokens.

```bash
npm run seed
# ...
# DEMO_USER_ID=20e6f652-3d50-471f-9e80-3222e78ca83d
export USER_ID=<the id it printed>
```

**6. Create a campaign** (in `app/`). This makes a sample image and sends it:

```bash
node -e "
require('sharp')({ create: { width: 1200, height: 800, channels: 3, background: '#2288aa' } }).png().toBuffer().then((img) => {
  process.stdout.write(JSON.stringify({
    captions: { shared: { hook: 'Five ways to ship faster', link: 'https://blog.example.com/ship-faster', hashtags: ['dev', 'shipping'] } },
    image_base64: img.toString('base64'),
  }));
});" > /tmp/campaign.json

curl -i -X POST localhost:4000/v1/campaigns \
  -H 'Content-Type: application/json' -H "X-User-Id: $USER_ID" -H 'Idempotency-Key: demo-1' \
  --data @/tmp/campaign.json
```

You get `201` with two `queued` posts. Send the exact same command again: you
get the same body back with `Idempotent-Replayed: true`, and nothing new is
created. Add `"scheduled_at": "2026-12-24T09:00:00Z"` to the JSON to schedule
it for later (the default is now).

**7. Terminal 3: the worker** (in `app/`):

```bash
npm run worker
```

Within a second it publishes both posts. Check the campaign (use the `id`
from step 6):

```bash
curl -s localhost:4000/v1/campaigns/<campaign id> -H "X-User-Id: $USER_ID"
# both posts: "status":"published", "attempts":1, "external_post_id":"post_..."
```

**Try the failure cases.** The fake platform's control API injects faults.
Queue a 429 for X and a timeout (after the post is created) for Instagram,
then create a campaign with a new key:

```bash
curl -X POST localhost:4010/__control/faults -H 'Content-Type: application/json' -d '{
  "faults": [
    { "type": "rate_limit", "retry_after_seconds": 5, "platform": "x" },
    { "type": "timeout", "hang_ms": 15000, "platform": "instagram" }
  ]
}'
curl -s -X POST localhost:4000/v1/campaigns -H 'Content-Type: application/json' \
  -H "X-User-Id: $USER_ID" -H 'Idempotency-Key: demo-2' --data @/tmp/campaign.json
```

X waits out the `Retry-After` (its attempt is not counted). Instagram's call
times out after 10 s, is retried with the same key, and the platform replays
the original post (`"replayed":true` in the worker log): both end up
`published` with exactly one platform post each. To send a forged webhook:

```bash
curl -s -X POST localhost:4010/__control/webhooks/forge -H 'Content-Type: application/json' \
  -d '{"post_id":"post_anything","mode":"tampered_body"}'
# "receiver":{"statusCode":400}
```

**Troubleshooting: `404 Route not found: POST /v1/campaigns`.** Another
program is already using port 4000, so your request reached it instead of the
API. Find it with `lsof -nP -iTCP:4000 -sTCP:LISTEN` and stop it, or move the
API to a free port: set `PORT` in `app/.env` and the same port in
`WEBHOOK_URL` in `fake-platform/.env`, then restart both. The same check works
for port 4010.

Endpoint reference: [`app/README.md`](app/README.md#endpoints) and
[`fake-platform/README.md`](fake-platform/README.md#endpoints).

## Tests

| Command (run inside the folder) | Needs | Covers |
| --- | --- | --- |
| `app`: `npm run test:unit` | nothing | image sizes, captions, publishers (every platform answer), token encryption, webhook signatures, Retry-After parsing, backoff, config, log redaction |
| `app`: `npm run test:integration` | Postgres (`TEST_DATABASE_URL`) | campaign API and its idempotency (including 10 concurrent requests), the worker (claims, leases, crash recovery, 429, backoff, token refresh), webhook receiver, multi-user isolation |
| `app`: `npm test` | Postgres | unit + integration |
| `app`: `npm run test:e2e` | Postgres, `npm install` in `fake-platform` | starts the real fake platform as its own process: duplicate requests, timeout after create, 429, 503, real signed webhooks, all five forged-webhook kinds |
| `fake-platform`: `npm test` | nothing | OAuth, idempotent publish, fault injection, webhook signing and retries |

The integration and e2e tests empty the tables of `TEST_DATABASE_URL`, whose
database name must end in `_test`.

## Limitations

These are deliberate scope cuts for the capstone, not hidden bugs.

- **Login is a placeholder.** Each request names its user in an `X-User-Id`
  header. That is enough to test multi-user isolation (other users' campaigns
  are `404`), but anyone who knows a user id can act as that user. A real
  deployment would put real authentication in front.
- **No real platforms.** Only the fake platform is supported. Real Instagram
  and X APIs differ (media upload steps, app review, different rate-limit
  headers) and would each need their own publisher.
- **The fake platform keeps everything in memory.** Restarting it forgets
  tokens and posts, so re-run `npm run seed` after a restart. Its control API
  has no auth and must never be exposed outside a test setup.
- **No Redis or BullMQ.** The plan allowed for a queue, but the worker simply
  polls Postgres (every second by default). The database is the source of
  truth anyway, and `FOR UPDATE SKIP LOCKED` already lets many workers share
  the work safely, so a queue would only make wake-ups faster. At very high
  volume, a queue (or Postgres `LISTEN/NOTIFY`) would cut polling load.
- **Images are stored in Postgres** as the resized JPEGs (`social_posts.media`),
  up to 10 MB per upload. Fine for a demo; a real system would use object
  storage and keep only a reference.
- **No edit, cancel or retry endpoints.** A campaign can be created and read.
  `revision` exists in the schema (and in the idempotency key) so that editing
  a post later would publish it as a new version, but there is no endpoint for
  it yet. A `failed` post stays failed.
- **Only one webhook event.** The receiver handles `post.published`. There is
  no "post rejected" or "post deleted" event, and no reconciliation job that
  asks the platform about a post whose webhook never arrives (it stays
  `publishing` with its platform post id).
- **One encryption key version.** Stored tokens are tagged `v1:` for a future
  key rotation, but rotation itself is not built.
- **Not deployed.** It runs locally (the fake platform also has a
  Dockerfile). There is no hosted demo, CI pipeline or metrics.
