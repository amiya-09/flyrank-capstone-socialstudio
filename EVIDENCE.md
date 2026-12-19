# Evidence

One section per Definition-of-Done item.

## 1. image variants have correct dimensions (test asserts it)

Status: not done

Proof:

## 2. captions are platform-aware, composed from shared + platform fragments

Status: not done

Proof:

## 3. one SocialPublisher interface with at least two implementations

Status: not done

Proof:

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
