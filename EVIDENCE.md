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

Status: not done

Proof:

## 5. idempotent publishing: same post+platform twice, or retried after a timeout, yields exactly one post

Status: not done

Proof:

## 6. rate limits respected: on 429 the worker honors Retry-After and backs off

Status: not done

Proof:

## 7. scheduling is durable: a crash mid-batch resumes without double-posting

Status: not done

Proof:

## 8. delivery webhooks are signature-verified; forged ones get 400

Status: not done

Proof:

## 9. status changes only after a verified webhook, stored in a SocialPostEntry-shaped record

Status: not done

Proof:

## 10. automated tests cover image dimensions, duplicate-publish prevention, forged-webhook rejection, rate-limit behavior

Status: not done

Proof:

## 11. README + architecture diagram + setup instructions

Status: not done

Proof:
