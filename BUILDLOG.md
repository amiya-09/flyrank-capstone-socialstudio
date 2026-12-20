# Build log

This is how the project actually got built, and where AI fit into it. The short
version is that I spent November working out the design in Notion, then built
the code over two long days in December (19 and 20) with Claude Code doing most
of the typing. My part in those two days was deciding what each piece should do,
reading what came back, pushing back when something looked off, and merging it.
There are 12 merged pull requests and 294 passing tests at the end, and I want
this file to be honest about which parts of that were me and which were the tool.

## November: the design, before any code

I didn't want to start with code. I wanted to understand why "publish each post
exactly once" is hard, so I wrote the design in Notion first and used AI as
someone to argue with. I'd write down how I thought something should work, and
it would ask questions until I found the hole myself, or point at it when I
didn't.

A lot of my first ideas were wrong, and that's most of what the Problems &
Solutions page from that month is. I first had a random idempotency key on every
retry, which just creates a new post each time. Then I had the server generating
the key, which dedupes nothing because only the client knows two requests are
the same action. I wanted to keep keys in Redis until I realised a restart would
forget them. I had keys unique across all users, so user B could get back user
A's saved response. I had a separate publish_jobs table that disagreed with the
post's own status. Each of those got fixed on paper, and the final rules in
CLAUDE.md (the two idempotency layers, the database as the source of truth,
"published" only after a signed webhook) came out of that month.

## 19 December: the fake platform and the first half of the app

This was PRs 1 to 8: the fake platform with OAuth tokens, idempotent publishing,
fault injection and signed webhooks, then the app's skeleton, image variants,
captions, the two publishers and encrypted tokens.

The way we worked was the same for every piece. The AI explained in plain words
what it was about to build, I said go or asked for changes, it wrote the code
and ran the tests, and it had to paste the real test output before calling
anything done. I read the PR and merged it.

It got things wrong, and some of it was the boring kind. It installed the latest
TypeScript, which turned out to be version 7, and ts-jest didn't support it yet.
Later it installed Prisma and got an 8.0 release candidate next to a 7.x client.
Both times the fix was pinning versions, but neither would have happened if it
had checked compatibility first.

One moment I liked: the test setup used `prisma migrate reset`, and Prisma
refused to run because it detected an AI agent and wanted a human to confirm
dropping the database. The AI didn't try to get around that. It switched to
`migrate deploy` plus emptying the tables between tests, and added a check that
the test database name ends in `_test`. That is a better setup anyway.

Some mistakes were real bugs. The webhook service passed a method around as a
callback and would have lost `this`, so every new post would have crashed. That
was caught before the tests even ran. The caption trimmer passed all 23 tests
but still produced an X caption ending in "key,…", which only showed up when we
ran it on a realistic blog post and read the output. That one taught me that
tests only check what you thought to check.

A design gap came up in token encryption. Plain AES-GCM hides the token, but an
encrypted token copied into another user's row would still decrypt fine, and
their posts would go out on the wrong account. So every value is now tied to its
user, platform and column, and the tests prove a copied value fails.

The Docker build for the fake platform couldn't run in the cloud sandbox because
it has no registry access. The AI said so instead of pretending it worked, so I
checked it myself on my MacBook on 20 December. The image built in about 40
seconds and the container started on port 4010. My first check,
`curl localhost:4010/health`, got a 404, which worried me for a second, but the
fake platform simply has no /health route. `curl localhost:4010/__control/faults`
answered `{"faults":[]}`, so the container was fine.

## 20 December: campaigns, the worker, webhooks and the docs

PRs 9 to 12. This was the hard day, because it's where the reliability actually
lives.

The crash test was the most useful thing we wrote. It freezes one worker in the
middle of a batch, lets a second worker take over after the lease runs out, then
releases the first one. The first version of the worker failed it: the "dead"
worker woke up and carried on sending posts it no longer owned. The fix is a
fencing check, where every write must match the attempt number that worker
claimed, so a late worker's writes simply change nothing. I wouldn't have
thought of that from reading about leases. I needed to see it fail.

The same test also caught a smaller assumption, that `UPDATE ... RETURNING`
gives rows back in order. Postgres doesn't promise that. And a few worker tests
failed only because the test posts were scheduled one millisecond in the future,
so they weren't due yet. The worker was right. The test was wrong.

The webhook work had the trickiest bug of the project. The fake platform can
send its "published" webhook before its HTTP answer reaches our worker, so the
receiver looks for a post that doesn't know its platform id yet. Storing early
webhooks as pending wasn't enough on its own, because two transactions at the
same instant can still miss each other. We ended up with an advisory lock that
both sides take. We wrote a race test that runs it 20 times, and checked that it
fails 2 runs out of 3 with the lock removed, so I know the lock is doing the
work and not luck.

Two smaller ones from that day: the signature has to be checked on the exact
bytes received, not on JSON that has been parsed and turned back into text. And
a 10 MB image becomes about 13 MB in base64, which didn't fit the 1 MB body
limit.

The last thing was the README. When we actually followed it from a clean start,
the demo couldn't run, because nothing created a user with connected accounts.
Only the tests did that. So we added `npm run seed` and ran the full walkthrough
for real before marking the docs done.

One thing I chose to leave alone: when Instagram's publish call hangs, X waits
behind it, so a 429 can wait a bit longer than Retry-After asks. Nothing gets
posted twice and Retry-After is a minimum anyway, so I documented it rather than
make the worker more complicated this late.

At the end of the day I ran the whole thing on my own MacBook, following the
README step by step: Postgres in Docker, the fake platform, the API, the four
migrations, `npm run seed`, one campaign, then the worker. The worker accepted
both posts on the first try, and when I checked the campaign both were
`published` with one attempt each. Instagram got "Link in bio." and X got the
real link, exactly as the caption rules say. One thing tripped me up: my first
`POST /v1/campaigns` came back 404 "Route not found", even though the API said
it was listening. Another node process was already holding port 4000, so my
request went to the wrong server. Once I stopped it, the same request returned
201. I added a tip about this to the README so nobody else loses time on it.

## What I'd say about using AI on this

It wrote most of the code, and it was fast. But it was only as good as the rules
I gave it and the questions I asked. The parts I'm proudest of, like the
fencing check and the webhook race test, came from insisting on tests that try
to break things and then reading the failures properly. The rule that it must
show real test output before saying something works mattered more than any
other. Every time something looked done but wasn't, that rule or actually
running the thing is what caught it.

## Session summary

| Date | What AI helped with | Where AI was wrong | What I changed |
| --- | --- | --- | --- |
| November | Questioned my design until the holes showed: idempotency keys, Redis, per-user keys, one source of truth. | Not much wrong here, since it was mostly questions, but it was my answers that needed fixing. | Rewrote the design: deterministic keys per post, Postgres instead of Redis for keys, keys unique per user, no publish_jobs table. |
| 19 Dec | Built the fake platform, app skeleton, image variants, captions, publishers and token encryption (PRs 1 to 8). | Installed TypeScript 7 and a Prisma release candidate. A webhook callback would have lost `this`. Caption trim left "key,…". Docker build couldn't be checked in its sandbox. | Pinned versions. Fixed the callback. Added a test against trailing punctuation. Tied encrypted tokens to their row so they can't be swapped. Built and ran the Docker image myself on my Mac. |
| 20 Dec | Built the campaign API, publish worker, webhook receiver, README, design doc and seed script (PRs 9 to 12). | First worker let a "dead" worker overwrite the new one. Assumed RETURNING keeps order. Missed the webhook-before-worker race at first. README demo couldn't run. | Added fencing on the attempt number, sorted rows in code, added pending webhooks with an advisory lock and a race test, added `npm run seed` and ran the walkthrough for real, in the sandbox and then on my Mac (after freeing port 4000). |
