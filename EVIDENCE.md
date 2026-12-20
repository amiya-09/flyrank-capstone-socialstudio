# Evidence

One section per Definition-of-Done item.

## 1. image variants have correct dimensions (test asserts it)

Status: done

Proof: `app/src/services/imageVariants.ts` makes one JPEG per platform with
sharp, using the sizes in `app/src/media/platformImageSpecs.ts` (Instagram
1080x1080, X 1600x900). `app/tests/unit/imageVariants.test.ts` (16 tests)
opens the real output and asserts width, height and format for landscape,
portrait, tiny and WebP inputs, plus the input checks
(`cd app && npm run test:unit`).

## 2. captions are platform-aware, composed from shared + platform fragments

Status: done

Proof: `app/src/services/captionComposer.ts` builds each caption from shared
fragments (hook, link, hashtags) and per-platform fragments (body, hashtags),
using the rules in `app/src/media/platformCaptionSpecs.ts` (X 280 chars, 2
hashtags, URL; Instagram 2200 chars, 5 hashtags, "Link in bio.").
`app/tests/unit/captionComposer.test.ts` (23 tests) checks the exact output
for both platforms, trimming on a word boundary, emoji counting and the
422/400 errors (`cd app && npm run test:unit`).

## 3. one SocialPublisher interface with at least two implementations

Status: done

Proof: `app/src/publishers/SocialPublisher.ts` defines the interface;
`InstagramPublisher` and `XPublisher` implement it through the shared
`HttpSocialPublisher`. `app/tests/unit/publishers.test.ts` runs the same
checks against both and maps 201, replay, 429 + Retry-After, 401, 409, 5xx,
4xx, timeouts and network errors to the interface's results
(`cd app && npm run test:unit`).

## 4. OAuth tokens encrypted at rest with random IV, never logged

Status: done

Proof: `app/src/crypto/tokenCipher.ts` encrypts each token with AES-256-GCM,
a fresh random 12-byte IV per value and a 16-byte auth tag, stored as
`v1:<iv>:<tag>:<ciphertext>` and bound to its row and column as AAD.
`app/src/repositories/socialAccountRepository.ts` is the only code that
encrypts or decrypts the `social_accounts` token columns. The key
(`TOKEN_ENCRYPTION_KEY`) is required and validated at startup.
`app/tests/unit/tokenCipher.test.ts` (24 tests) checks round trip, a different
IV on every one of 50 encryptions, rejection of tampered IV/tag/ciphertext,
wrong key and wrong context, and that no error message contains a token or
key. `app/tests/integration/socialAccountRepository.test.ts` (8 tests) reads
the row with raw SQL and asserts no plain token is stored, and that another
user cannot read or reuse the ciphertext. `app/tests/unit/logger.test.ts`
asserts tokens, encrypted columns and the key are redacted from logs
(`cd app && npm test`).

## 5. idempotent publishing: same post+platform twice, or retried after a timeout, yields exactly one post

Status: done

Proof: two layers.
- Client -> our API: `POST /v1/campaigns` needs an `Idempotency-Key`; the key,
  a hash of the canonical body and the response are saved in the same
  transaction as the campaign (`app/src/repositories/campaignRepository.ts`).
  `app/tests/integration/campaignsApi.test.ts` shows a repeat is replayed with
  no new rows, a different body gets 422, and 10 concurrent requests with one
  key create exactly one campaign.
- Worker -> platform: every attempt for a post sends
  `Idempotency-Key: {social_posts.id}:{revision}`
  (`app/src/services/publishWorker.ts`). In
  `app/tests/integration/publishWorker.test.ts` a timeout after the platform
  created the post is retried with the same key and the platform's post count
  stays at 1. `app/tests/e2e/publishFlow.e2e.test.ts` does the same against
  the real fake platform with a `timeout` fault at `after_create`: the retry
  comes back `Idempotent-Replayed` with the original post id
  (`cd app && npm test && npm run test:e2e`).

## 6. rate limits respected: on 429 the worker honors Retry-After and backs off

Status: done

Proof: on `rate_limited` the worker sets the post's `next_attempt_at` to
now + Retry-After, does not count it as a failed attempt, and pauses the whole
platform until then: other posts for it in the batch are not sent and new ones
are not claimed (`app/src/services/publishWorker.ts`). Other errors back off
exponentially with jitter (`backoffDelayMs`). Tests: `publishWorker.test.ts`
(429 with Retry-After 30 s: nothing for X is claimed at 29 s, published at
30 s; exponential waits 1.5 s / 3 s / 6 s then `failed`),
`publishWorkerBackoff.test.ts`, and the e2e test with a real `rate_limit`
fault (`cd app && npm test && npm run test:e2e`).

## 7. scheduling is durable: a crash mid-batch resumes without double-posting

Status: done

Proof: the database is the source of truth. The worker claims posts with one
atomic `UPDATE ... WHERE id IN (SELECT ... FOR UPDATE SKIP LOCKED)` that sets
`publishing`, `attempts + 1` and a lease
(`app/src/repositories/publishJobRepository.ts`). A post left in `publishing`
with no `external_post_id` after its lease expired is claimed again and sent
with the same key. Every later write checks the claimed attempt number, so a
stale worker cannot overwrite a newer one. In `publishWorker.test.ts` a worker
dies on the 3rd of 5 posts after the platform created it; a second worker
claims nothing before the lease ends, then finishes the 3 unfinished posts:
5 posts, 5 platform posts, the 3rd replayed. Four workers claiming 20 posts at
once never get the same post (`cd app && npm run test:integration`).

## 8. delivery webhooks are signature-verified; forged ones get 400

Status: done

Proof: `POST /webhooks/platform` checks
`X-Webhook-Signature: v1=<HMAC-SHA256(WEBHOOK_SECRET, "<timestamp>.<raw body>")>`
over the raw bytes, in constant time, with a 300 s timestamp window, before
the body is parsed (`app/src/lib/webhookSignature.ts`,
`app/src/services/webhookService.ts`). Any failure is
`400 invalid_signature` and nothing is stored or changed. In
`webhookFlow.e2e.test.ts` the real fake platform's control API forges all
five kinds (`bad_signature`, `wrong_secret`, `stale_timestamp`,
`missing_signature`, `tampered_body`): each gets 400 from our app and the
post stays `publishing`. Also `webhookSignature.test.ts` (unit) and
`webhooks.test.ts` (integration) (`cd app && npm test && npm run test:e2e`).

## 9. status changes only after a verified webhook, stored in a SocialPostEntry-shaped record

Status: done

Proof: the worker never sets `published`; after a successful publish call the
post stays `publishing` with its `external_post_id`. Only a verified webhook
moves the `social_posts` row (our SocialPostEntry-shaped record: user,
campaign, platform, caption, status, external post id, attempts, last error)
from `publishing` to `published`, with a conditional update that never moves
a `failed` post. Each verified webhook is stored once in `webhook_events`
(unique `X-Webhook-Id`), so a retried delivery is a no-op. A webhook that
arrives before the worker saved the platform post id waits as `pending` and is
applied in the worker's own transaction, under a shared advisory lock
(`app/src/repositories/webhookEventRepository.ts`). Tests: `webhooks.test.ts`
("without any webhook, accepting does NOT publish", duplicate delivery,
early webhook, webhook and worker at the same instant x20) and
`webhookFlow.e2e.test.ts` (campaign -> worker -> real signed webhooks -> both
posts `published`, visible through `GET /v1/campaigns/:id`).

## 10. automated tests cover image dimensions, duplicate-publish prevention, forged-webhook rejection, rate-limit behavior

Status: done

Proof: all four are covered by automated tests that pass (294 tests in total:
app unit 134, app integration 68, app e2e 10, fake-platform 82).
- Image dimensions: `app/tests/unit/imageVariants.test.ts` opens the real
  output and asserts 1080x1080 (Instagram) and 1600x900 (X), JPEG, for
  landscape, portrait, tiny and WebP inputs.
- Duplicate-publish prevention: `app/tests/integration/campaignsApi.test.ts`
  (same key replays, different body 422, 10 concurrent requests -> one
  campaign); `app/tests/integration/publishWorker.test.ts` (timeout after
  create retried with the same key, crash mid-batch, two workers never claim
  the same post); `app/tests/e2e/publishFlow.e2e.test.ts` (real fake platform,
  `timeout` fault at `after_create`, retry comes back `Idempotent-Replayed`).
- Forged-webhook rejection: `app/tests/unit/webhookSignature.test.ts`,
  `app/tests/integration/webhooks.test.ts`, and
  `app/tests/e2e/webhookFlow.e2e.test.ts`, where the fake platform forges all
  five kinds (`bad_signature`, `wrong_secret`, `stale_timestamp`,
  `missing_signature`, `tampered_body`) and each gets 400 with no change.
- Rate-limit behavior: `app/tests/integration/publishWorker.test.ts` (waits
  exactly Retry-After, attempt not counted, platform paused),
  `app/tests/unit/retryAfter.test.ts`, `app/tests/unit/publishWorkerBackoff.test.ts`
  and the e2e test with a real `rate_limit` fault.

Run: `cd app && npm test && npm run test:e2e` and `cd fake-platform && npm test`.

## 11. README + architecture diagram + setup instructions

Status: done

Proof: `README.md` has what the project does, an architecture diagram and a
post-lifecycle diagram (Mermaid, rendered by GitHub), a table linking each
reliability problem to its proof here, step-by-step run and seed
instructions, the test commands and the limitations. `docs/design.md` covers
the problem, the data model (ER diagram), the API surface, the layers and the
non-goal. `npm run seed` (`app/src/seed.ts`, logic in
`app/src/services/demoSeed.ts`, tested in
`app/tests/integration/demoSeed.test.ts`) creates the demo user and connects
its accounts so the README's curl walkthrough works. The walkthrough was run
end to end against a local Postgres and the fake platform: both posts reached
`published` through signed webhooks, the repeated request was replayed, and
the 429 / timeout fault demo published each post exactly once.
It was then run again on a MacBook (macOS, Docker Desktop) on 20 December:
`prisma migrate deploy` applied all 4 migrations, `npm run seed` connected
Instagram and X, `POST /v1/campaigns` returned `201` with two `queued` posts,
the worker logged `claimed 2, accepted 2, failed 0`, and
`GET /v1/campaigns/:id` showed both posts `published` with `attempts: 1` and a
platform post id. On the same machine the fake platform's Docker image built
(`docker build -t fake-platform fake-platform`) and the container answered
`curl localhost:4010/__control/faults` with `{"faults":[]}`.
`capstone.yaml` lists the run, seed and test commands and endpoints.
