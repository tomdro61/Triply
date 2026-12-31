# Review lessons — what our reviews keep finding

**Read this before you open a PR, and have your Claude check the diff against it.** Every rule below comes
from a real finding in a review of our own PRs. Most were caught before merge, at the cost of 2–8 review
rounds each. Checking these yourself first is cheaper.

How to use it:
1. Before `gh pr create`, ask Claude: *"Check this diff against docs/review-lessons.md — for each
   lesson, does the diff hit it? Show me where."*
2. Say in the PR body which lessons you checked ("Lessons checked: 1–12").
3. When a review of your PR finds something, it gets a line in the **Log** at the bottom. If it's a new
   kind of mistake, it becomes a new lesson.

---

## The lessons

### 1. Every sentence a customer, a bank or Google reads must be true for every case the code can reach

If it is true only for most bookings, it is false. When unsure, say less, or leave the field blank for
a human.
- **#149:** dispute evidence said "Charged $X" from `grand_total`, which is the lot's total: wrong for
  every booking with our fee, Park Guard or a pay-at-lot part. It also said "no refund was due" on
  refunded bookings, and named the account holder instead of the person who checked out. Stripe takes
  ONE evidence submission, so a false line can lose a dispute we'd win.
- **#156:** auto-replies promised "we'll make the change", "our team has been alerted right now", and
  self-cancel when it was switched off.
- **#152:** an FAQ said off-airport lots cost less than the cheapest on-airport lot; live prices
  contradicted it at ORD, MCO and ATL.
- **#150:** evidence said "the customer ticked the terms box". We can prove the gate (Pay is disabled
  until it's ticked), not the act.
- **How to check:** for each new customer-facing sentence, name the data that proves it and the case
  where it would be false.

### 2. Never claim a figure or a fact the current source doesn't hold

- **Hub posts, Nov 5:** the Atlanta Thanksgiving line said 82% vs the Hourly Deck. The index had been
  corrected to 57% vs the Daily decks on Nov 2.
- **#143:** hand-written prose carried other sites' lot prices that went stale on every refresh.
- **Rule:** figures come from the live source at write time (the index, the data file, live search),
  never from memory or an older draft.
- **Rule:** never name or price a lot we don't sell, never print a rival's promo code, and never link a
  competitor as if it were us.
- **Rule:** read a money figure AFTER the operation that can change it (#132: the "hold" label came
  from a snapshot taken before fulfilment).

### 3. Mark something "sent" or "done" only AFTER it succeeded

- **#149 / #150:** the alert was marked sent before calling Resend, so one hung send meant the alert was
  lost forever, with every retry seeing "already sent".
- **Fix pattern:** a short lease while the send is in flight, then `sent_at` written after success. The
  worst case becomes a duplicate, never a missing alert.

### 4. Every network call on a request, webhook or cron path has a timeout, and the total fits `maxDuration`

- **#156:** a DB lookup with no limit ran before the message was saved, so a hang lost the customer's
  message.
- **#149:** Stripe and Resend calls had no timeout.
- **#49:** a ResLab call could outlive the route.
- **Rule:** a "fail open" that depends on a catch block doesn't fail open when the function is killed.
- **Bounds we use:** DB `.abortSignal(AbortSignal.timeout(3000))`; Resend in a `Promise.race`; Stripe
  steps capped. Count the worst case against the route's `maxDuration`.
- **A tight timeout on a cold function's first call fails the first customer** after a deploy
  (TRIPLY-40: a 4 s lot read at payment). Money-path reads retry once on a transient failure.

### 5. A partial, failed or fallback answer is never treated as complete

- **#160:** search answers flagged `directUnavailable` were accepted, so a CMS outage would have marked
  The Parking Point JFK unsellable. An all-empty answer would have marked every lot gone.
- **#125 and others:** PostgREST returns at most 1,000 rows; a `.limit(N)` above that is silently
  capped. Page with `.range()`.
- **Rule:** when a source can be partial, refuse to write from it, and say so in the output. "No data"
  is not "nothing exists".

### 6. Weak evidence never writes data that later code trusts as strong

- **#160:** name, token and address matches wrote ResLab ids. From then on both tools match by id first,
  so a wrong id sticks. Two products at one address (SAN Aladdin Airport and Aladdin Port) could swap.
- **Rule:** weak evidence goes in a report for a human. Never overwrite an established id on weaker
  evidence.

### 7. One owner per field

- **#160:** lot-sync wrote a one-date price (a stay starting the day after Thanksgiving) over
  refresh-rates' 3-date median.
- **#158:** chart captions and data files held different on-airport rates (MCO, BNA).
- **Rule:** if two tools can write the same field, decide which one owns it and make the other report,
  not write.

### 8. Know which environment's data you are touching

- Staging and production share ONE database, so a staging test writes real rows. Filter by `livemode`.
- Staging uses a SEPARATE ResLab account: different ids, and the test lots aren't hidden.
- **#160:** `TRIPLY_SITE_URL` could point lot-sync at a preview and write staging ids into production
  files. `--apply` now refuses anything but production.
- **#156:** staging test tickets would have landed in the production inbox and pinged `@here`.

### 9. A public endpoint must not reveal private facts, through its content or its timing

- **#156:** the contact form waited on a Discord alert only when the booking matched and the trip was
  today. Response time revealed whether someone was travelling. That work now runs after the response
  (`after()`).
- **#146:** a new link key went to GA4 and Clarity, the very tools it was meant to keep the email out
  of.
- **How to check:** ask what each tool RECORDS (GA4, Clarity, Sentry headers and spans, referrers), not
  only what the diff changes.

### 10. A switched-off feature behaves exactly like today

- **#156:** with the flag off, the contact page still showed tips promising the urgent workflow.
- **Rule:** flag off means byte-for-byte today's behaviour. A flag read in a static page needs a
  redeploy to change, so say so in the PR.

### 11. Live content (the production CMS) is changed only with a shown, approved change

- **Nov 5:** a script saved all 25 airport hub posts with no review, and one figure was wrong (lesson 2).
- **Steps:**
  1. Show the exact change.
  2. Get Tom's OK.
  3. Take a backup.
  4. Refuse to write if the post changed since the backup.
  5. Re-read to verify.
  6. Ping IndexNow.
- The engine writes drafts. Publishing is a separate, reviewed step.

### 12. Provider contracts are not what you'd guess — read them

- **Resend:** rejects a reused idempotency key with a different payload (#156); a key built from message
  text blocked a customer's second message. Free plan: 100 emails a day.
- **Supabase Auth and Resend** return `{ error }` and never throw, so a try/catch alone catches nothing.
- **PostgREST:** rejects `.or()` on UPDATE; use two conditional updates.
- **Stripe metadata:** setting a key to `""` deletes the key. Store a value that can be empty as
  `"none"`, and read it back that way.
- **stripe-node at `maxNetworkRetries: 0`:** sends no idempotency key yet still retries a first
  ECONNRESET, and its own retries can sleep 60 s. Pass your own key.
- **Stripe disputes:** one evidence submission per dispute.
- **ResLab:** prices Canadian lots in CAD. Extra fields are mandatory; `flight_number` is validated.
- **Stripe PaymentIntents:** book what the PaymentIntent was charged (its metadata), never the client
  payload or a staged row. Branch on `pi.status`, never `capture_method`. A payment that is already
  captured must book; only one still just authorized can be stopped.
- **Sentry:** drops an error object it has already captured (a cached rethrow adds no event).
  Warning-level events never page. Two levels sharing one fingerprint take the first one's priority.

### 13. A test must be able to fail

- **#160:** an `every(...)` assertion passed on an empty map.
- **#158:** a test could not fail.
- **How to check:** for each test of a fix, remove the fix and watch the test fail.
- **A fake must reject what the real thing rejects.** A fake database that accepted `.or()` on an
  UPDATE let code pass its tests that the real database refuses (lesson 12).
- **Vitest runs a function returned from `beforeEach` as teardown.** `beforeEach(() => mock.mockReset())`
  returns one; write braces: `beforeEach(() => { mock.mockReset() })`.

### 14. A commit (and generated data) matches its message and the final code

- **#160:** the data files came from an earlier version of the code. That run had applied weak matches
  the final code refuses. Re-run the final code to produce the data you commit.
- **#141:** a `&&` patch chain stopped early and left claimed edits unapplied.
- **How to check:** `git show --stat` each commit against its message before pushing.

### 15. Every fix gets reviewed again

- In nearly every multi-round review (#143 took 8 rounds, #149 4, #156 4), the next round found bugs in
  the previous round's fixes.
- A fix adds branches. Ask: *what does this new branch do when its own operation fails?*
- A review's scope is the system the diff touches, not only the diff (#144: reviewing a data file
  found TEST lots bookable in production). Re-run the live probe after every fix to a third-party
  query (#102/#103: a review fix added a GA4 sort that GA4 answers with HTTP 500).

### 16. When the codebase already computes a figure, reuse its definition

- **#161:** "last touch" was read as `attr.last`. The cookie writes `last` only on a later visit, so a
  one-visit booking's last touch IS its first, and `classifyChannel` already uses `attr.last ?? attr.first`.
  Every single-visit booking was missing from the page's last-touch numbers.
- **Rule:** before writing a new metric, grep for the existing one (channel, airport, live/test,
  `excludeTestBookings`, net take) and call it, or copy its exact rule and say where it came from.

### 17. A permanent redirect must land on the page that shows exactly that item, and names itself canonical

- **#181:** old lot URLs were 308'd to the airport that owns the lot, but the destination page picks
  among same-name lots by its own rule (one the airport owns first, then the nearest). With two lots
  of the same name, an old URL, with its search history and its visitors, could be handed to a
  different business. With the kill switch off, or at the cruise port (which claims every lot), the
  distance check was skipped, so `park-for-u-yyz` would have landed on the JFK lot.
- Browsers cache a 308 and Google treats it as permanent, so a wrong one is hard to take back.
- **Rule:** compute the target with the same function the destination page uses (share it, don't
  re-implement it). Check that the destination shows exactly that item and names itself canonical.
  When you can't prove it, render as before.

### 18. Anything on `bookings` is readable by the customer; private data gets its own table

- **#47:** an admin note ("never shown to the customer") was one PostgREST call away from the customer:
  the RLS policy "Users can view own bookings" has no column restriction.
- **048:** a `SELECT … USING (true)` policy with no `TO` clause let the public key list every promo
  code. It had survived a sweep of the write policies.
- **Rule:** private data goes in a service-role-only table. When sweeping policies, sweep the SELECT
  policies too. Column-level REVOKE is brittle.

### 19. Nothing that can throw sits between a third party's answer and the idempotency write

- **Direct lots 4a plan:** converting the ResLab reservation ran before `recordReslabNumber`. A throw
  there leaves the number unrecorded, and the next caller books a second reservation.
- **Rule:** record the third party's identifier first, then convert, enrich or email.

### 20. A migration is verified by running it, and a constraint applies sooner than you think

- **040:** a SQL function passed `CREATE` and the source check, then failed on every call.
- **022:** a `NOT VALID` CHECK is still enforced on every UPDATE, so rows written during the deploy
  window had to be repaired BEFORE adding it, in the same transaction.
- **Rule:** execute a function migration (PGlite or a transaction that rolls back). Repair rows first.
  PostgREST loads a new function a moment after the migration commits: wait before calling it a failure.

### 21. Count the supplier calls, and never make them during the build

- **#68:** `next build` prerendered ~85 airport pages and burst hundreds of ResLab calls; failures baked
  empty pages for an hour after every deploy.
- **#15 / #17:** a "55 calls, then 0" measurement of one function was presented as system-wide; ResLab's
  own logs showed the volume unchanged, from a second uncached caller.
- **Rule:** a build makes zero rate-limited third-party calls. Count the calls a UI re-fetch makes
  before adding one. A claim about a third party's call volume is verified from THEIR logs.

### 22. A deploy can be rolled back, so new request fields must survive an older server

- **#168:** a new body key would have been refused by a rolled-back deploy's `.strict()` schema. It went
  in a request header, which an older server ignores.
- **#167 → #168, #185 → #186:** readers ship before writers, so every deployment a rollback can land on
  already understands the data that exists.
- **Rule:** before adding a field or a new kind of row, ask what the previous deployment does with it.

---

## Log

One entry per reviewed PR: what the review found, by lesson number. Newest first.

- **Booking truth, #175 (Vin; self-review Dec 28, Tom's review Dec 30, our fixes Dec 30):**
  - Dec 28, lesson 1: checkout promised free cancellation by the visitor's calendar when the lot's cutoff had passed; a "24/7" label on a shuttle that skips Sundays; "No Shuttle Service" read as unknown.
  - Lesson 13 (High): checkout read the lot's airport to find its time zone, but checkout's ResLab lots carry no airport, so every one showed the vague line. The tests built their own window and never a lot the way checkout gets one. The lot now carries its own zone; tests take the lot from the ResLab answer to the rule, and check that each page passes it.
  - Lesson 7 (High): two shuttle parsers, and the card asked the airport page's only when it was itself unsure, so a card said "24/7" for a shuttle that had stopped. Now the airport page's parser can veto the card's, and the two are compared on every string in both test files.
  - Lesson 1: a browser west of the lot picked the second 1:30 AM on the night clocks go back, an hour later than the server; the server-rendered lot page could print a cutoff already past; phones never saw the line; the Park Guard caveat showed where Park Guard isn't sold.
  - Our review of those fixes, lesson 1 (High): the card still turned an exception into hours ("Not running 12 AM - 4 AM" → "Shuttle midnight–4 AM"), part of the week into daily hours, and the parking's or phone's 24/7 into the shuttle's. It took four passes: each one fixed by listing bad words let new ones through, until the card accepted only the plain forms real lots use. All made-up wordings, none among the 281 live summaries. Any exception, day or other subject now means the card says nothing, and what each live summary shows is a snapshot.
  - Same review: falling back to the airport's zone promised a cutoff the server refuses when the lot has no zone (removed); a phone in map view got a blank map, with no way back, when a search found no lots.
- **Blog-engine airport data, Dec 14 refresh, #234 (Vin; our data review Dec 18, his must-fixes, our fixes and a pass 2 Dec 29):** data files only; reviewed for what reaches the writer's prompt (`write.ts`, `write-v2.ts`), not for JSON shape.
  - Lesson 2: figures the prompt printed that no current source holds: a lot note calling a pre-tax rate "all-in", savings rows on old rates (MCI, SEA, SAN), closed terminals printed as "Name ()", research markers ("verify", "TBD") printed as facts, closures that ended with 2026.
  - Lessons 14 and 15: our own fix commit said "the savings rows and summary follow" the new SEA rates; pass 2 found the summary's second sentence and four rows still on $222, a removed SAN lot still in the shuttle line, and LGA Terminal A's closure gone from everything the writer sees. When a fact is removed or a rate changes, grep the whole file for the old figure and the old name before committing.

- **Admin cancel: one clear refund choice (Tom, Dec 20):** plan reviewed by two Opus agents first (both: a row-based figure on the button would read as the refund, lesson 2; taken as "about $X" estimates plus the route's actual `refundedNow`). Full sweep (10 Opus reviewers + Codex): no Critical or High. Fixed on the branch: a cancel's result (now with a dollar figure) could show on another booking's dialog if Close was pressed mid-request (lesson 1: scoped by booking id, Close disabled while cancelling); `refundedNow` turned a refund call that threw into a definite $0 (Codex; lesson 2: now null, "outcome unknown, check Stripe"); a non-JSON 504 body was reported as a network error (lesson 1); the flag builder's throw escaped the click handler unseen; the within-24 h line didn't cover a check-in that has passed. Mutation check: 4 of 18 mutants survived (a $0-fee Park Guard booking could pre-select refund everything; a negative estimate; the figure on a 207 after the refund went out; the released-hold flag, since dropped): each now has a test that fails on it, plus a route test tying each dialog estimate to the route's refund (lessons 13, 16). `/sketch-flow` was owed before the first build and run late, before the fixes.
- **Trip emails + contact sync, #236 (Vin; our full sweep Dec 15–16, his round-1 fixes, our pass 2 Dec 18):** Round 1: 16 items; 9 of 26 mutants survived. Must-fix: the live review and recovery crons tolerated a missing opt-out table for good (an opt-out list read that fails open, lessons 5 and 10); the clean-up saw only `synced` rows; Resend calls were unpaced; disputes were matched per booking, not per address. Also: a guest whose address support corrected was emailed at the old one; five readers kept their own copy of the opt-out lists (now one view, `email_optouts`); the contact sync's time reserve exceeded the run, so every job was deferred and the run looked green (found by the tests, not by reading); the pre-trip cancellation line was wrong for check-ins before 18:00 (most of them) and on DST nights; nothing kept automated email below Resend's daily quota, which confirmations share (new shared budget, fails closed). Pass 2 (11 Opus reviewers + Codex; 0 Critical/High): the live recovery cron re-read the budget before its deadline test and kept looping past the deadline; the pre-trip line ignored the self-cancel switch; an earlier-dated second booking moved a contact back to the wrong segment; a retry overwrote the segment a contact was recorded in; the migration's rollback note dropped a table the live budget reads; 8 of 27 mutants survived (each now killed by a test). 053 was applied twice to a local Postgres (PGlite): views, constraints, grants, re-run safe. Pass 3 on our fixes (Opus, mutation run): 0 Critical/High; the deadline-before-re-check order and the unknown-segment rule had no test (now pinned), and an earlier trip mid-cancellation could still pick the segment.
- **Blog live prices + sticky bar, #210, Tom's review (Dec 18):** full sweep (10 Opus reviewers + Codex), no Critical; two Highs triaged Medium after reading Next 16.4.6's own code (a late `unstable_cache` write does land: `after()` callbacks run inside `withExecuteRevalidates`; and cross-instance misses at a window change are bounded per airport). Fixed on the branch: the page had no `maxDuration` though its `after()` load reaches the 40 s location sweep (REVIEW-FINDINGS rated the airport page's version High); the per-instance last good answer is now read first, so a slow airport is searched once per window per instance even if a write is lost (lesson 21: proven with a cache fake that drops late writes, 20 searches before, 1 after), and a late older load can no longer bring back a price a newer "nothing priced" withdrew (lesson 15); the reader's wait is 1 s, not 3 s (a hit is a cache read; a cold sweep took longer than 3 s on the preview anyway); timeout warnings are throttled to one per 10 minutes (lesson 5); the cache key carries the deploy, so a hide-a-lot PR reaches blog cards at once; the page-level US$ label follows the airport page's any-lot rule (lesson 2); "starting tomorrow" was UTC tomorrow, now the airport page's "a sample 7-day trip". Lesson 13: the page wiring, the bar's US$, the card's lot-row US$ and the 3 s cap were untested (14 of 38 mutants survived); all now pinned, and the US$ source scan walks `lib/blog` and `money(`. The test gained an exposure event (`blog_price_shown`, both arms) because nothing recorded which arm a reader saw.

- **Merge 2,486 overlapping blog posts into 686, #237 (Dec 16):** Tom's full sweep (10 reviewers + Codex, Codex approved) found no Critical; request changes. Fixed on the branch, then a silent-failure pass on the fixes (passes 2 and 3).
  - Lesson 17 (about a dozen map entries): a merge must land on a page that answers the same search. Height-clearance posts were sent to a coupon page, YYC block-heater "plug-in" parking to EV charging, named lots (Kurtz, US Airport Parking Denver) to pages that never name them, and Pearson 3-day to 2-week posts to a one-month post. Retargeted or removed.
  - Lesson 1 (comments): "other posts stay cached (revalidate)" was false: the route renders on every request. Worse, it invited making the route ISR, which turns every merged URL into a 500. The comment now says so, with a warning.
  - Lesson 13: no test covered the page wiring (deleting either redirect call, moving it below the post fetch, or dropping the query all passed CI), and the link rewrite was never tested on the engine's real link shape (`fields.url`, no top-level `url`). Added both; 8 of 8 mutants caught.
  - Lesson 5: breadcrumbs built from `parentSlug`/`hubSlug` would point at a 308 and then vanish once merged posts are drafted; now resolved through the map. A survivor that isn't published now alerts Sentry (throttled) instead of 404ing silently.
  - Pass 2 (lesson 15, High): Tom's "remove these entries" for Park & Zoom and MasterPark would have brought back two posts about lots we can't sell, which main had redirected on purpose on 20 Nov. Restored, with a test that every redirect live before the merge stays in the map. Check a map entry's git history before removing it.
  - Lesson 11 (rollout): drafting the 2,486 posts is a bulk production CMS write: back up ids and status, dry run, Tom's OK, refuse any survivor slug. After drafting, roll forward only.
  - Tom's pass 2 on the fixes (0 Critical/High), two Mediums fixed on the branch: the missing-survivor alert used one Sentry fingerprint per slug, so a CMS-wide 4xx or a bad drafting run would open hundreds of issues (lesson 5: one issue, the slug as a tag); and no test covered the breadcrumb layouts (lesson 13: reverting either survived CI; now 5 of 5 mutants caught). Drafting must use the final map's keys only, and refuse a slug that is not one (Calgary plug-in was dropped from the map and would 404 silently).

- **Denver and Boston hub copy, #230 (Dec 15):** light review, one fix on the branch: the DEN tip heading said "61st & Pena Lot" while the page's other two mentions say "Peña"; a proper name in prose is a fact too (lesson 2). Left for Vin, not changed: the draft BOS and DEN comparison pages in `src/data/comparison/index.ts` still carry the old DEN rates ($17 and $28 a day); update them before either is published (lesson 2).

- **Never call ResLab twice for one payment: the re-drive guard (Dec 14):** about 700 lines, full sweep: eight reviewers + Codex, then a silent-failure pass on the fixes. No Critical. Mutation check: 38 of 38 after three rounds of fixes (one test compared the fake's live row object with itself until a copy was taken).
  - Lesson 4 (Codex High, triaged Medium): three tries of the number's write after a 30 s create can run past the route's 60 s. Nothing is lost when it does (the log line, a Sentry event from the first failed try, and the guard holding the payment), so the real fix, starting the create only when enough time is left, is its own PR. A retry loop after a slow third-party call spends the same 60 s: count it.
  - Lesson 3 (four reviewers, Medium): an aborted write can still commit. The parking write's reply could be lost after it saved, and then the hand-back matched nothing and no caller ever alerted. When the write that sends the alert may have saved silently, alert from the claimed row in the catch.
  - Lesson 15 (Codex + two): the guard's own failed write handed the row back with a new `last_error`, which dropped the only copy of a created reservation's number. A fallback write must not replace the evidence it is protecting.
  - Lesson 13 (High): no test proved the guard runs after the claim; a webhook arriving mid-create would have been held. Added a nested call inside the create mock. The fake ignored `abortSignal`, so removing a timeout survived; it now records which queries are bounded.
  - Concurrency (Low): clearing the attempt mark on a hand-back is pinned to this caller's `claimed_at`, as `handBackWhileSettling` already was.
  - Pass 2 (lesson 4, Medium): an alert sent with `after()` goes only once the route answers. Two unbounded writes followed the new alerts, so a stalled database held the route to the 60 s kill and the alert never left. Every write after an `after()` alert needs a deadline.
  - Pass 2 (lesson 15, Medium): putting a timeout on the mark's write meant the hand-back could reach the database before the abandoned write, which then landed on the handed-back row. Once a write can be abandoned, a later write can overtake it: pin both to the claim.
  - Pass 3 (lesson 4, Medium, in #232 code): the "system seems down" path had the same gap (an unbounded row write and cart release after its `after()` alert); bounded. The fake compares `claimed_at` as text, so a read-only probe through supabase-js confirmed the pin matches the real database (10 of 10 rows) before relying on it on every booking.
- **Never take money without a reservation, PR 2: ResLab's fast "system seems down" 500 releases the payment (Dec 13):** about 1,000 lines, full sweep: ten reviewers + Codex, then a silent-failure pass on the fixes. Two Highs, both fixed. (a) A retry after an earlier attempt whose outcome was never recorded could get this answer and release the money while that attempt's reservation may exist; Codex and the ResLab reviewer found it independently. A new "definite no" must ask whether an EARLIER attempt was resolved, not just what this answer says; the release now needs a first attempt. (b) The Discord line said "and emailed" before the send finished (3); the email now goes first and the line reports its outcome. Mediums fixed: the failure type carried a customer message true for only one money outcome, and it reached `last_error` on refunded rows (1); helpers exported from a module that 12 test files mock, and a body parser that `reslab/refusal.ts` already had (16); a later caller's generic "start again" answer; alert failures folded into one Sentry issue across payments. Pass 2 found the release-then-write-failure path answering "please don't rebook"; fixed (15). Mutation checks: 10/10, 13/13, 2/2.
- **Airport guides near page one, #213, round 2 (Dec 9, Tom's pass):** the round-1 list was fixed; the three-state rule agrees with the hand labels on all 384 live lots, and a mutation check killed 19 of 22 breakages (round 1: 2 of 17). Lesson 1 (Medium): "none" was the unguarded direction, found in parallel with Vin's passes 8-10. His `alsoRuns` still read "none" for ten wordings that run a shuttle (em-dash and 24-hour hours, "on the hour", "24/7 shuttle", "Complimentary airport shuttle. Shuttle not available for oversized vehicles."); added, each with a test that fails without it. Lesson 2: ResLab's structured `shuttle_available` still flags 9 suspended or no-shuttle lots as having one, so it is not a better source than the text.
- **Airport guides near page one, #213, Tom's review round (Dec 8):** the shuttle rule got 23 of 381 real lots wrong and read "unknown" as "no shuttle", so walk-to and AirTrain lots got rideshare advice (1, 13: it was tested on made-up wordings only); guides claimed a fixed set of lots, metas read as Triply's prices, SJC rates and several dates were stale or unsourced (2); grammar broke for one lot or one runner (1). Fixed with a three-state rule tested on every live wording (281 cases) and a same-day fact check. Seven re-review passes then kept finding invented wordings the regexes read as "runs" ("Shuttle retired", "suspended after 11 PM 12/1", cruise-only and paid shuttles) plus three copy branches with a dangling or repeated line (15). A free-text reader can't be patched word by word: "runs" now needs every word to come from the real summaries, and anything else is "unknown" (neutral copy). Passes 8-10 (Dec 9) found the other direction: a part-time shuttle ("No shuttle Sundays") read as "none", and a new "listings don't say" FAQ line that denied it (1, 15). An unclear lot now gets copy that claims nothing either way.
- **Never take money without a reservation, PR 1: Link held; truthful answers after a release (Dec 4):** about 760 lines, full sweep: ten reviewers + Codex, then a silent-failure pass on the fixes. No Critical or High; the Mediums were fixed on the branch. Mutation checks: 14/14 on the first build and 14/14 on the fixes (one test only failed after its address was moved onto the cut).
  - Lesson 1 (three reviewers, Medium): the claim holder cancels the hold, then writes `released_*`. Another caller in between saw a cancelled hold and a `processing` row, answered "This payment was refunded", and wrote `refunded_after_capture` over the holder's row. When a status write follows a money move, the gap is a state of its own: answer it (`in_progress` under a fresh claim) and never write over a live claim. The webhook's `payment_intent.canceled` handler had the same gap.
  - Lesson 1: decide by the money when it is certain. A `canceled` PaymentIntent was never captured, so "not charged" holds whatever the row says. The refund figure is not that test: Stripe refunds a cancelled hold's uncaptured amount, so its charge reads fully refunded.
  - Lesson 4: the new row read that only picks the wording had no deadline, so its fallback would not run on a hang. Bounded at 3 s.
  - Lesson 15: the fix "cut ResLab's body to 2,000 before redacting" could keep the start of a long address that no pattern matches. Bound the input at twice the limit, redact, then cut.
  - Codex: the new Sentry reports fire from the Stripe webhook, whose body holds the customer's email in metadata. New reports now use `ownDataOnly`; the question for every other report is still TRIPLY-3X.
  - Lesson 13: a status-to-answer map listed by hand meant a new status fell through to the old wrong sentence. It is now exhaustive, with a `never` guard and a test over `PENDING_STATUS`.

- **Resend 6.9.4 + js-cookie 3.0.8, security alerts (Dec 3, #225):** plan reviewed by two reviewers; the PR by a code reviewer, a silent-failure reviewer and Codex (lighter than the sweep: the diff is the lock file, two version numbers and a test). No Critical, High or Medium. Both reviewers diffed the old and new tarballs: Resend's send path is byte-identical; js-cookie changed only no-argument `get()` and `assign()`.
  - Lesson 13: the GA4 / Clarity opt-out test built its cookie with `encodeURIComponent(JSON)`, a form the consent banner never stores. A test of a reader uses the exact value the writer produces; added one with the stored form.

- **Hide ARB Parking Philadelphia, lot 274 (Dec 3, #224):** 9 lines, one reviewer. No Critical or High; every consumer of the hidden list checked, and no path for existing bookings reads it.
  - Lesson 1 (Medium, outside the diff): the PHL airport guide and its FAQ structured data still call ARB the "closest bookable lot" and count it among four shuttle lots. Hiding a lot leaves the airport copy that names it: grep `src/data/airport-content/` for the lot's name on every hide.

- **Support ticket booking card, full review (Nov 30, #218):** the diff was 907 lines, so the full sweep: nine reviewers + Codex. No Critical; one High and five Mediums, fixed on the branch.
  - Lesson 8 (High; four reviewers): the panel read neither `livemode` nor the lot id, so a ticket number that reaches a staging or test-lot row showed it as a real, paid booking, with a link to a Bookings list that hides test rows. A single-row admin view needs the test rule too: show it (a badge), don't filter it out.
  - Lesson 1 (Codex + three reviewers): "Cancelled and refunded" was shown for a refund made in the Stripe dashboard, which cancels nothing at the lot (`cancelled_by = system` is written only by the `charge.refunded` webhook). "Paid online" sat beside a refund that is usually smaller, and on a `payment_failed` booking nothing was captured. Words staff repeat to a customer must hold for every status the row can have.
  - Lesson 4 (Codex): four database reads had no deadline; the sibling `tickets.ts` bounds every read at 3 s.
  - Lesson 13 (test reviewer, 13 of 18 mutations survived): the fake recorded `.eq` on one table only and no select strings. Now it records table, columns, filters and deadline for every query; 24 of 24 mutations caught. A fake that returns the fixture whatever is selected cannot catch a dropped column: a second test ties the fixture's fields to the select string.
  - Lesson 12 / Sentry: events carried no ticket or booking id and no fingerprint. A UI message said "Refresh" for a button that didn't reload the panel.
  - Lesson 15 (passes 2 and 3, on our own fixes): the first wording fix said an admin cancel had released the lot (the cancel route refunds even when ResLab's cancel fails), and the next said "A chargeback is open" (nothing moves a booking off `disputed` when the dispute closes). A status names what happened once, not what is true now: say only what the row records.
- **Support ticket booking card (Nov 25, #218):** three reviewers, then two passes on the fixes. One Critical, four Highs, all fixed before the PR.
  - Lesson 18 (two reviewers): the booking query asked `bookings` for `cancellation_note`, but the staff note lives in the private `booking_cancellation_notes` table. PostgREST would have rejected every lookup, so the card would have shown an error on every ticket. Read private booking data from its own table with the service-role client.
  - Lesson 13: the route test's fake ignored the column list, so it could never have caught that. A fake query builder records what was selected, and a test checks it.
  - Lesson 5: a 200 that wasn't a booking answer, and a missing `grand_total`, would have shown as "No booking found" and "Paid online $0.00". The client now checks the answer with zod, and an unreadable total says "not recorded".
  - Lesson 15 (pass 2): the fix for that checked for a negative sum before rounding to cents, so a sum that should be exactly 0 came out at -4e-16 and showed "not recorded". Round first, then check.
  - Lesson 16: a status of "refunded" is a cancelled booking: a cancel that refunds money sets it, and so does a full refund made in Stripe (which leaves the lot reservation in place). Match the Bookings modal's `cancelled || refunded`.
- **Password reset pages (Nov 23, #217):** plan reviewed by two reviewers, the diff by eight + Codex. No Critical; the Highs below were found before merge.
  - Lesson 9 (four reviewers + Codex): a new secret in a URL was not in the recorder list. The reset link's `token_hash` is never on a rendered page, but its own request is traced, and `RECORDED_URL_SECRET_PARAMS` did not name it. Codex also showed the cookie holding the token is attached to server events. A new link parameter or cookie that works like a password goes into the list and the scrubber in the same commit, with a test through `scrubEventCredentials`.
  - Third-party contract, read from the source not assumed (three reviewers): supabase-js reports "no session" as status 400 with no code. Sorting failures by status alone told a customer whose session had gone to "choose a different password", for ever, with nothing in Sentry. Decide on the error's code and class; the tests had pinned a status/code pair Supabase never sends.
  - Codex (High): a form that names an account must check it is still that account before it saves. `updateUser` acts on whatever session the browser holds now, and another tab can change it.
  - Lesson 12: an info notice and a real failure built from one `new Error()` call share a stack, so they share a Sentry issue and the failure never alerts. Each report has its own fingerprint. A rate-limit answer that is shown as success is reported at warning, because a used-up project limit looks the same.
  - Lesson 13 (test reviewer, 5 of 9 mutations survived): `/Max-Age=600/` also matches 6000; three regexes over a joined `set-cookie` string need not match the same cookie; a "no email in the report" test ran on a path with no email in reach. Read cookies as parsed attributes (`res.cookies.get`).
  - Lesson 1: the new help copy said a guest "has no account yet", false for someone who has one and checked out signed out.

- **A refused Canadian price leaves the lot out without degrading the search (Nov 22, #216):** plan reviewed by two reviewers, the diff by eight + Codex. No Critical or High.
  - Codex (Medium), and one reviewer: a reason was returned before the input was validated. `convertReservation` answered `discount` for any discount that was not `0`, including the text `"0"` and a discount beside a missing amount. Harmless while every refusal was treated alike; once search treated "the lot has a discount" differently from "the answer is malformed", a malformed answer could be cached as a complete result. When a new caller starts to read a reason, re-check the order the reasons are decided in.
  - Lessons 10 and 14 (five reviewers): "exactly as before" was false for one record. Writing `degraded` on every 502 changed the `search_events` row for a US search that the own-airport filter had kept clean. Every test used a test airport, which is exempt from that filter. Reproduce the old value from the old inputs, and test one case on an airport the filter applies to.
  - Lesson 12, at plan time: the lot's own report was planned at `warning`. The one alert rule is for high-priority issues, so it would have told no one.
  - Lesson 13: a flag named `unconvertible` was false for a lot whose price could not be converted (a malformed amount), and its comment said the opposite of the code. Named for what it decides (`priceRefused`). A list of string reasons is now a typed table (`satisfies Record<Reason, boolean>`), so a renamed or new reason cannot land on a side by accident.
  - Tests: three wrong versions passed (one throttle key for every lot, `return` for `continue`, reporting only the first lot) until a test had two refused lots in one search.

- **Hide Toronto lot 242, whose price will not convert (Nov 21):** plan reviewed by two reviewers, the 24-line diff by two more. No Critical, High or Medium.
  - Lesson 13: a new assertion could never fail. `JSON.stringify(mock.calls)` drops an `Error`'s message, so `.not.toContain("pricing degraded")` passed whatever was reported. Read the message (`String(e)`) and find the call.
  - Lesson 8: a hidden-lot id is a production ResLab id, and the list also applies on previews, where the staging account's ids differ. Checked that no test lot or fixture uses the id.

- **Airport guides for 9 pages just off page 1, template shuttle copy (Nov 19, #213, first draft):** a fact-check agent against each airport's own site, three reviewers, then a pass on the fixes. Codex not installed on this machine (SKIPPED). No Critical.
  - Lesson 1 (High, two reviewers): the copy said "no shuttle" for Norfolk's suspended lot while the rates table and lot card under it still said "Shuttle: Yes". Changing what a page says about a field means changing every place on that page that shows it.
  - Lesson 1: free-text summaries need negation and partial-hours cases in the tests ("No free shuttle", "12:00 AM - 5:00 AM: No shuttle.", "Call 757-555-1234"); a digit-dash-digit is not a time range.
  - Lesson 2: the fact-check found 6 wrong and about 30 unconfirmed claims in the first draft (a garage opening date, a premium rate, a closure date). Every figure in a guide is checked against the airport's own page by a second agent before review.
  - Lesson 1: a rounded "from $8/day" sat next to "$8.40/day"; when a range collapses, show the cents. Lot counts in headings ("Five Hotel Lots") go stale with inventory: describe, don't count.

- **Report-only payment comparison at fulfilment (Nov 19, #211):** five reviewers + Codex, then a pass on the fixes. No Critical. The "decides nothing" claim held (a reviewer removed each call-site guard in turn and the tests failed each time); everything found was in what the reports say.
  - Lesson 12 (two reviewers): one outcome carried two levels and two meanings: a fee difference and an unreadable fee were tags on `match`. A result that is not a match gets its own outcome and its own issue, or "no differs issue" is read as "nothing differed".
  - Lesson 1 / 13: a test named "a match at every site" passed while one site reported `differs`: the fixture had no dates and the test asserted two of the tags. Assert the outcome and the whole tag set. A second value was compared with itself: the payload's fee had already been set from the payment on stamped payments.
  - New, Sentry privacy (found by Codex with the real SDK): removing `event.request` is not enough. An event also inherits breadcrumbs (console output and outgoing URLs from earlier in the same invocation, across bookings in a cron), the user, `extra` and contexts. An event that must carry no customer data is cut down to an allow-list in a scope event processor, and tested on the event that reaches `beforeSend` with those channels seeded.
  - Third party's contract (investigation rule 3): the first version compared reservation dates with their clock time; ResLab can return midnight whatever was booked (`docs/triply_reslab_integration.md`), so nearly every booking would have reported a mismatch. Fixtures with invented supplier values hid it.
  - Mutation run: 69 mutations, 68 caught, the survivor (a one-cent tolerance on one side of a comparison) closed with a test.

- **Checkout details step, before typing (#212, Nov 19, move 3):** four reviewers (bugs, silent failures, tests and comments, conversion). No Critical or High. Codex skipped (plugin not installed on this machine).
  - Lesson 16 (two reviewers): the new trip strip copied the order summary's total-label rule by hand. Both now call `totalRowLabel` in `src/lib/checkout/total-label.ts`, and the strip's whole price comes from the tested `tripStripPrice`.
  - Lesson 1: the strip showed the card charge alone on a lot that also collects at drop-off ("Charged today" with no at-lot amount, or "Total" with no due-now split). A price shown on its own must carry every payment the summary shows next to it.
  - Not a lesson yet, worth knowing: moving the full trust list above the form pushed the first field a screen down on phones (measured 486px before, ~820 estimated after). Short chips put it at 644px. Measure the first field's position whenever content goes above a form.
  - Full sweep, Dec 29 (nine reviewers + Codex, which approved): no Critical or High. Fixed on the branch:
    - Lesson 1: the strip took `costData != null` as a price, but the checkout GET's fallback (the search estimate, when ResLab's cost call fails) is also non-null. It now uses `isPricedLoad`, as the funnel events do. The route's comment says the POST refuses that load; it doesn't (the POST re-prices from ResLab), so the strip and pass 2 nearly repeated it: read the code a comment describes before relying on it.
    - Lesson 13: no test compared the strip's total with the summary's (every fixture had total = due now), and the strip printed its own sign and ignored the label it was given. Fixtures now make total, due now and at the lot differ; the strip prints `money()` text; a mutation run caught 4 of 5 (the survivor needs a converted direct lot, which can't exist).
    - The US$ guard didn't scan `src/lib/checkout`, so the strip was the one price surface it never saw. It scans it now, renders the strip for a converted lot and pins the form's wiring.
    - The chip "Free cancellation (24h)" read as 24 hours after booking: now "up to 24h before check-in".
    - Measured on the preview (Dec 29), first field's top on a 360×640 phone: 486px on `main`, 676px with this PR (the 644px above was an estimate), 694px on a lot with an at-the-lot line. Phone-only spacing (page and card padding, heading, step and form gaps) brings it to 596px; on 375×667 the whole field is on the first screen. Measure on the preview at the smallest common phone, not in a sketch.

- **Live prices + sticky "Check prices" bar on blog posts (Nov 18, feat/blog-price-bar):** five reviewers (Codex not installed on this machine: SKIPPED), then four narrow passes on the fixes. No Critical.
  - Lesson 1: a card printed "No shuttle" whenever shuttle data was missing. Missing data is not a negative fact; show only the claim the data supports (as lot-grid does).
  - The post page renders on every request (it was never ISR, despite `revalidate`), so every cache miss puts the price wait in front of a reader and a crawler, and a late result is not guaranteed to reach `unstable_cache` (its save is collected at render end): slow airports could silently never show prices. Fix: a short timeout (3s) with `after()` keeping the load alive, one Sentry warning per in-flight load, and a per-instance last-good snapshot bounded by when ResLab was asked (`fetchedAt`), not when the cache was read. (Corrected 12-18: the first version assumed ISR and a generous 10s timeout.)
  - A fallback must forget an old answer when the newest answer is "nothing priced", or it serves a price the latest data no longer supports.
  - Lesson 21: `unstable_cache` doesn't merge simultaneous misses, and an hour-aligned key makes every airport expire at :00. Merge in-flight loads per key and offset each airport's window.
- **US$ labels on converted lots, before paying (Nov 17, #205):** six reviewers + Codex, then a second pass. No Critical or High.
  - Lesson 1 (found by Codex and four reviewers): a "label every amount" change missed the amounts that are built as text far from the page: a promo refusal's "needs at least $25", the abandoned-checkout email, the assistant's price strings. The scan test only walked the component folders; it now walks those too. When the rule is "every X", grep the message builders and emails, not only the JSX.
  - Lesson 2 / the #150 pattern: the stamp saying which sentence the checkout showed was written from the server's constant. A stamp that records what a page showed must be sent by the page (as `termsVersion` is) and checked.
  - Layout is part of the change: "US$" is two characters wider. On a phone it wrapped the Reserve button beside the sticky price and squeezed the sort control. A reviewer reading class names found both before any browser did.
  - Lesson 13: 77 of 87 mutations killed. The misses that mattered were on the US side (a US pay-at-lot button turning "US$" passed) and a sentence that could be reworded without its version changing.
- **Accounting for Canadian-dollar reservations (Nov 17, #207):** plan review (two reviewers), then ten Opus reviewers + Codex, then two more passes on the fixes. No Critical. No US-month figure changed at any point (a snapshot from `main` and a read-only run over every month since launch).
- **Canadian rate-expiry warning + estimated net take (Nov 18, #208):** plan review (two reviewers), then eight Opus reviewers + Codex (approve, no findings). No Critical. One High from the mutation run: no test that an expired or unusable rate reaches the digest (only "expiring" was tested), so the one alert that lots had stopped selling could be dropped unseen. Medium, found by five reviewers at once: "no rate" was a magic id (`unset`) beside real ids while the comment still said a past date turns the rate off, so a rate PR following the comment would ship lots still hidden with every check green; fixed by making the setting `null` and pinning the shipped status in a test. Also: two optionals plus a runtime throw replaced by one object (`net: { byId, estimatedIds }`); a cached JSON result is shape-checked, not assumed.
  - A default that is right on the old path is a silent failure on the new one. `num()` reads a missing ResLab figure as 0, which is correct for a US row; on a converted row the same read gave a confident wrong revenue figure (Codex). It took four passes to get every reader: the settlement figures, then each fee line, then a failed read on a marked row, then a fee list in the wrong shape. When a new path must be strict, list EVERY read on it first.
  - Lesson 5: a result type must be able to say "incomplete". The invoice comparison was a number with a hole in it (bookings that could not be priced) until it carried a count of what it left out and returned null when that count was not zero. The page then repeated the mistake one row down.
  - Lesson 16, kept on purpose: accounting reads ResLab's history with a reader that accepts numeric strings; fulfilment's does not. One parser is shared, the leniency is not, and the comment says so.
  - New code hid two existing warnings (the headline's "net cash unavailable" and "refunded but ResLab still bills it") by putting its own branch in front of them. Add to a message; do not replace it.
  - Lesson 13: 115 mutants, 37 survived. Every fixture had `due_at_location_total: 0`, so seven mutants in the owed arithmetic lived. Each term in a money formula needs one fixture where it is not zero.
  - A difference must be computed at one granularity on both sides. Rounding each part on one side and the total on the other showed a cent of rounding as an "exchange difference"; the first fix moved the mismatch from parts to rows, and its test used an amount that converts to an exact cent, so it could not fail (lesson 13).
  - A failed read is not a data fault. Tagging an unread Canadian booking as a "currency problem ResLab still bills" was wrong twice over; it has its own kind and says "run the report again".
  - A script that refuses must refuse before its first write (`update-reservation.mjs` changed ResLab, then refused the database half).
- **US$ labels on the booking record (Nov 17, #206):** ten Opus reviewers + Codex. No Critical or High.
  - "Byte-identical" was pinned with the wrong renderer. The baseline used `renderToStaticMarkup`; emails are sent with `@react-email/render`, which writes a `<!-- -->` marker between adjacent text nodes, so two US emails changed by an invisible marker and no test saw it. Pin output with the renderer production uses, and capture the baseline from `main` (a scratch worktree), not from the branch.
  - Lesson 1 again, twice: the plan said the page after card verification "already prints USD" (it printed "$"), and dispute evidence quoted the US-dollar notice directly under its own bare "$" figures. A plan line that says "already fine" needs the same grep as the rest.
  - Evidence must claim only what the record backs (found by Codex and a reviewer): a stamp of the notice version proves which wording the paying page sent, not that the customer read it or that every other amount carried the label (wallet sheets format their own).
  - A versioned sentence quoted later must be stored as its own literal per version (as `terms-acceptance.ts` does), not as a pointer to today's constant.
  - A client schema of `z.literal(true).optional()` breaks the whole response the day the server sends `false`. Parse the wider type, act on `=== true`.
  - Lesson 14: a snapshot regenerated in its own commit BEFORE the code that changes it is a red commit in `main`'s history. Regenerate in the same commit, or after.
- **CAD to USD conversion, dark (Nov 17):** full sweep (10 reviewers + Codex), then a second pass. No finding could charge a customer a different amount; the gaps were all in what is shown and in fail-open paths.
  - Lessons 1 / 2 (the Nov 3 bug class, found by five reviewers and Codex): the "this lot is converted" marker lived inside `lot.pricing`, which does not exist when a lot loads without a price, so that lot's live quote came back in Canadian dollars under a "$". The marker is on the lot now, and the quote route refuses a non-USD lot quoted without it.
  - Lesson 5: the page's price check compared the parts but not the total, so a changed long-stay discount passed (Codex). The check before the card is confirmed ran only when another check's lookup succeeded, so the off switch failed open on a ResLab timeout.
  - Lesson 10: the confirmation route selected the new columns, so the migration had to be applied before the branch reached a preview (previews read the production database). The header said "safe to apply before", which read as optional.
  - Lesson 20: the dry run tested the constraint with real inserts and found it accepted a rate with no currency (`NULL = 'CAD'` is NULL, and a CHECK passes on NULL). Evaluating the expression by hand had not shown it.
  - Lesson 13: 100 of 115 mutations were killed. The misses: a refusal that only worked because another guard happened to fire first, the already-captured branch, a resume with an unusable stamp, and rounding edges the property test's generator never drew.
  - Lesson 15 (second pass): a "tidy-up" to the create response changed five golden snapshots for US bookings and was reverted; a quote for a US lot had started waiting on a list read and now only looks at memory.
  - Types: a default parameter (`currency = lotCurrency(location)`, `fx = null`) let a caller forget the one value that matters and still type-check. Required now.
- **Direct lots in the accounting report (Nov 16, #203):**
  - Lessons 1 / 2: two sentences on the page were false as written ("the sections further down are ResLab lots only", with two direct sections below; "left out of the direct and total columns", when the collected row included them). A tooltip said "the same figure as the payout statement" for rows the statement never shows.
  - Lesson 5: "Collected online" added two different sets of bookings (Codex): the ResLab figure leaves disputed bookings out, the direct one counted them. Same scope now, and the page says what happens to a disputed booking.
  - Lesson 4: the optional reads had a timeout per request but none overall, so many slow chunks could outlast the route and lose the whole report (Codex). One budget for the three reads.
  - Silent failure: a catch with no binding threw away why the strict Stripe reading failed, where the function it was split from kept the error label.
  - Lesson 13: 21 of 53 mutations survived. The new `owedCents` argument was never tested with a value different from the rule, each half of the dispute guard was untested alone, and nothing tested what reconcile hands to the detail (the stand-in threw before it got there). A pass-through spy on the detail function covers the wiring.
- **Direct-lot statement totals (Nov 16, #202):**
  - Lessons 1 / 2: the tooltip and the doc comment said a cancelled booking shows "the service fee kept". Only a standard admin cancel keeps the fee; a self-cancel and a policy refund return it, so the usual figure is minus the Stripe fee. The plan carried the same wrong sentence. The maths was right; the words were not.
  - Lesson 5: the totals row said "for the rows shown" while three columns left rows out by rule, and the refunded total printed a figure with no "n of m" when a Stripe read had failed (Codex). Each column now says what it leaves out.
  - Lesson 12: Stripe reports a released hold as fully refunded with nothing received. The test fixture used refunded 0, so the branch that guards it was untested, and the refunded total would have counted money that never moved.
  - Lesson 13: 10 of 26 one-line mutations passed every test (tax taken off a cancelled row, an unknown fee read as $0 on cancelled rows, negative margins dropped from the sum). Tests added for each.
- **Checkout smoke test (Nov 13, #199):**
  - Lesson 13: the "no writes before Pay" test listed the writes it knew (15 of 35 deliberate writes got past it: `auth.*`, a write behind a found row, the session client, a branch never driven). It is now a list of allowed reads, and it runs the real lot lookup.
  - Lesson 15: the fix for "a browser-followed redirect skips the network guard" fetched requests from Node, and Playwright's error text for a failed fetch lists every request header, the access token included, in a public CI log. Found in pass 1's security review; the pass-2 review then found that same fetch had a hidden 15 s limit.
  - Lesson 5: a job that labels its failures must not let the label hide them. Any 5xx was "UPSTREAM", a retry took its label from the first attempt, and a skipped test left the job green.
- **Funnel events mean what they say (Nov 12, #193):**
  - Lesson 2: the standard GA4 events did not hold what reports claimed from them. `begin_checkout` fired at the payment step, `view_item` only on the full lot page (most people use the panel on search), and `search` said nothing of what was shown. A funnel page built on them read "85% of checkouts finish" (39%) and "97.7% never open a lot". An event's name is a claim: check where it fires before quoting it.
  - Lesson 5: the first version reported a search as "partial" off a server flag that is also set when a hidden other-airport lot fails to price, and reported zero lots from an unreachable supplier as "empty". The outcome now follows what the page showed (review, 3 reviewers).
  - Lesson 13: the first tests pinned call sites by counting matches: 4 of 19 deliberate call-site breaks failed a test. The decisions moved into pure functions with tests, and the remaining source checks pin arguments and position.
  - Lesson 15: the pass-1 fix (the tracker builds its own params) pulled the ranking and price helpers into the JavaScript of every page, through the shared analytics module. Found in pass 2; the search sender now has its own module.
  - Plan review: a guard test (`hotels/import-guard`) refused a type import from the server's search module that a reviewer had suggested. A repo guard outranks a review suggestion.

- **Claude Code hooks in the repo (Nov 12, #191):**
  - Lesson 5: the guard read a command with a plain apostrophe in its message (`"Tom's go" && gh pr merge 1`) as nothing to ask about, because quotes were stripped in two passes. Same family: text after a heredoc marker on its own line, continued lines, `-n` before `;`. In the pre-commit hook a failed `git diff --cached` (over 1 MiB of paths) read as "nothing staged", and a renamed file's old path was not listed. Fixed over three passes.
  - Lesson 13: the first tests only pinned the forms the author thought of; 14 of 15 deliberate breaks still passed. The end-to-end test added in review (real commits in a throwaway repo) caught a real fail-open at once: a nested `node --test` exits 0 on a failing test while `NODE_TEST_CONTEXT` is inherited.
  - Lesson 15: pass 2 and pass 3 each found a High introduced by the previous pass's fix (an escaped quote inside `bash -c "…"`; a quoted config key hidden by the new placeholder). A text-matching guard needs a regression list run against the previous version after every change.

- **The welcome code is $5 off (Nov 11, PR B of the $5 welcome switch):**
  - Lesson 5: with `PROMO_FIXED_ENABLED` off the route mints the old 10% code, and the only signal was a once-per-instance Sentry *warning*. A typo (`1`, `yes`, unset) also switches off all 23 airport codes, and the only alert rule pages on high-priority issues. Now an error for anything but exactly `false`, with the raw value in the event.
  - Lesson 15: the round-1 fix still shared one Sentry fingerprint between the warning and the error, so a rollback's warning would have created the issue at medium priority and a later typo would group into it unseen. Each case is now its own issue (pass 2).
  - Lesson 1: the boxes promised "unsubscribe anytime" (there is no newsletter unsubscribe), "5,000+ travelers" and "weekly deals". Removed. A re-signup re-sends the original code, so the small print says "one code per email address" (Codex). During a rollback the boxes still say $5 while new codes are 10%; documented in runbook § 41, not plumbed.
  - Lesson 13: `flag.ts` had no test of which values read as on; pinned.
 (Nov 11, PR A of the $5 welcome switch):**
  - Lesson 13: the test fake returned whole `promo_codes` rows whatever the select named and enforced none of 049's CHECKs, so a mint writing both kinds (a 503 on every real signup) or a select dropping `min_subtotal` (a $5 code emailed without its $25 minimum) passed every test. The fake now projects `promo_codes` selects and enforces the kind CHECKs; the route requires every column present.
  - Lesson 2: the email said "Valid for 30 days" on re-sends of codes minted days earlier. It now states the row's `expires_at` (ET).
  - Lesson 10: a re-send of a held $5 code while `PROMO_FIXED_ENABLED` is off would have emailed a code checkout refuses. It is held, not sent.
  - Lesson 15: the unreadable-row Sentry event was deduped per instance, so a second affected subscriber was invisible. Now one per subscriber, with a counter.

- **#181 lot URLs: real 404s and 308s (Nov 10):**
  - Lesson 17 (new): 308s went to the lot's owning airport, not to where the page would actually show that lot. With two same-name lots, an old URL could go to a different business. With the kill switch off, or at the cruise port, the distance check was skipped (`park-for-u-yyz` → the JFK lot). Every 308 is now checked against the destination page's own choice and canonical; unproven → render as before.
  - Lesson 1: the "lot owned by another airport" 308 also caught our own search cards. When an airport is sold out, search shows another airport's lots under the searched airport's URL, so a JFK customer would have been bounced to an LGA page. Removed: the canonical already tells Google.
  - Lesson 5: a numeric id missing from the cached list got a hard 404, though that list can be 10–24 h old and the page reads ids from ResLab directly (Codex). An absent id renders as before; only an id the list holds as hidden 404s.
  - Lesson 4: the new check runs before the first byte, with no deadline of its own. It now has one (10 s), and a throw reaches Sentry instead of only the console.
  - Lesson 15: every round found something in the previous round's fixes. The round-1 fix picked the nearest same-name lot, which broke the owned-first rule; round 3 found that range has to be checked before the choice.
  - Lesson 13: each new guard has a test, and removing any one of them fails a test (mutation-checked).

- **#180 airport pages indexed + no-lots guides (Nov 10):**
  - Lesson 1: every guide answered "What is the cheapest parking at X?" from the airport's own parking only; at YYZ, Pearson itself calls a different lot its most affordable. The questions now ask for the airport's own lowest rate.
  - Lesson 1: copy that turns false on a known date: RSW's Thanksgiving lot (Nov 23–29) and the YOW and YYC rate rises (Jan 1). Rates now read "until 31 December … from 1 January …"; the RSW lot carries `showUntil` and drops off by itself; meta descriptions carry no dated figure.
  - Lesson 2: a fact-check against the airports' and transit agencies' own pages found these errors:
    - LeeTran's hours were outdated;
    - the YUL valet billing rule was wrong;
    - the DFW distance had no source;
    - RSW's exits were said to take cash, but they are card-only;
    - YYZ's garage rooftop is uncovered.
    Fares now say "November 2026".
  - Lesson 1: pages that sell nothing were about to be indexed with three claims they can't back:
    - the title "Cheap X Parking Rates";
    - the "Free Cancellation · Instant Confirmation" badges;
    - "Coming Soon — we're expanding our inventory".
    All three changed.
  - Lesson 5: the sitemap was about to list 11 blog hubs with no posts ("No articles for X yet").
  - Lesson 13: no test covered the page's own choices (guide or lots, structured data, badges). A page test now does, mutation-checked.

- **#183 deleted-post redirects (Nov 10):** clean. All 82 old URLs 404 live, all 73 destinations return 200, and none is a hub or at a pilot airport.

- **ResLab price-failure reasons (Nov 10):**
  - Lesson 13: the first version also shared one ResLab sign-in between concurrent calls, and its tests still passed with the "clear after success" line broken, which would have left an instance on an expired token. The shared sign-in was dropped: it also let one stalled sign-in fail every waiting call, a booking included, and handed each the same error object, which Sentry reports only once.
  - Lesson 2: "pricing unavailable for all 10" listed reasons for the one lot that failed (the rest were sold out). The message now says how many failed.
  - Lesson 15: the review of the rework found that breaking the re-sign-in after a 401 failed no test. Two tests added.

- **#165 promo codes in blog copy (Nov 9):**
  - Lesson 2: all 23 code entries said "max 500 uses"; the rows allow 100. A source note is a source too: copy it from the record, not from the plan.
  - Lesson 2: the $5 / $25 allowance first covered the whole edit, then all of the edit's fields together, so a code named in one place let a matching figure through anywhere else (another paragraph, the title, another FAQ answer), and as a per-day price. It is now per block and per field, and never per day.
  - Lesson 1: nothing tied a code to its own airport's posts, so an EWR post could name DFW5 and the booking would be credited to DFW. Entries carry their airport; another airport's code sources nothing and is a warning.
  - Lesson 1: the list had no expiry, so after Jan 31 the blog would keep quoting codes checkout refuses. Entries carry `expiresAt`, and an expired entry is ignored.
  - Lesson 2: JFK5 and EWR5 were already Rightway Parking's 5%-off codes in our own airport data files. Check a new code's name against the data before approving it. Tom kept both names: a small overlap in their uses.
  - Lesson 13: removing the field allowance, the word boundary or the loader checks failed no test. Tests were added; each fix reverted fails one, and a real-list test shows the intended DFW5 copy clears every gate.

- **Guest booking key + email-path limit (Nov 9):**
  - Lesson 9: a wrong email on a real booking cost one more read than a number that isn't one, so response time showed which numbers are bookings (found while building). Refusals now answer no sooner than a fixed floor after the take, on the guest path and, in round 2, the signed-in path.
  - Lesson 9: a failed staged read gave the try back after the main email had already been compared, a free guess during a database fault (round 1). It now costs the try.
  - Lesson 1: a direct booking opened by key could show the account holder's contact details when the guest's own couldn't be read (Codex). It now answers 500.
  - Lesson 5: giving back a take that timed out could refund a take the database had refused (round 2). A timeout keeps its try used.
  - Lesson 13: the mutation check found 16 of 70 breaks passing, including a length-only secret comparison and a refund on every wrong guess. The test harness never ran `after()` work and every wrong secret had a different length. Tests were added and the breaks re-run.

- **Booking-link privacy guards (Nov 8):**
  - Lesson 9: Sentry matched the new link param only by its literal name, so `booking%5Fkey=`, which the page reads exactly like `booking_key=`, kept its value (Codex). Names are now compared as `URLSearchParams` decodes them.
  - Lesson 15: that fix's regex consumed whole param values, so a secret nested unencoded inside another param (`?next=/confirmation/n?booking_key=…`) went unchecked, which the old literal regex had caught (pass 2). It became a scan that consumes only names.
  - Lesson 13: the mutation check found tests missing for a `query_string` that starts with a secret, lowercase `%3f…%3d`, and storage that accepts a write but keeps nothing. The page's arrival and header logic moved into tested helpers.

- **Sign-in return paths (Nov 8):**
  - Lesson 1: the helper's comment said "running it twice gives the same result", but its length cap was checked on the raw value. Percent-encoding grows a path, so the callback's second pass could refuse what the login page accepted (Codex, and a Claude reviewer). The cap now applies to the value returned.
  - Lesson 13: a callback test with a raw tab in the URL could never fail, because the URL parser strips it (plan review). Bad values are built with `URLSearchParams`, and each test first asserts the route sees the raw value. The mutation check added rows for DEL, the length boundary and the normalised output, and pinned the source scan by file.

- **Promo PR 2: fixed-amount codes at checkout (Nov 7):**
  - Lesson 1 / 10: a checkout tab loaded before the deploy priced a capped percent code itself, so its Pay button could show less than the payment held (Codex). Pages now send a pricing version; a code without it is refused as a stale page before any payment.
  - Lesson 7: the browser's finishing call carried the page-load service fee, and it wins over the staged row, so the booking row and a later cancel used a fee Stripe never charged. The engine now applies the charged fee whichever path finishes.
  - Lesson 1: an old "couldn't check your code" error could show under "Payment Error" on a payment that was fine.
  - Lesson 5: a code the page accepted but the server refused on price was not reported; "your code wasn't applied" was hidden once the widget locked.
  - Lesson 4: one database blip blocked Continue.
  - **Round 2 (lesson 15):**
    - a rolled-back deploy would refuse the new body field (`.strict()`) and book from rows holding the page fee (Codex) — the version moved to a header, and the row carries the charged fee too;
    - the retry's per-attempt bound was tighter than the cold-start precedent, a recovered retry was silent, and misconfigurations were retried.
  - All fixed.

- **Promo D3: promo discounts in the accounting (Nov 7):**
  - Plan review (lesson 16 / 7): v1 missed the readers of the P&L components (the /admin and /admin/numbers breakdowns would stop adding up), legacy rows where a percent code ate the fee, a second meaning of "gross", and that the GA4 page never received the discount.
  - Lesson 5: older promo rows derive their discount from the charge, so the two existing checks passed by construction and a wrong charge would have been booked as a "promo discount" — a new check #3 measures it against the code's percent.
  - Lesson 2: check #3's first version built "expected $0.00" from a missing ResLab subtotal; it now reuses the confirmation page's helpers, which leave an unknown unknown.
  - Lesson 1: copy that no longer matched the maths (profit formulas, "what customers paid", a skipped-checks notice naming two of three).
  - **Rounds 2–3 (lesson 15):** the "recorded from" cutoff was the day, not the deploy; "not checked" rows were counted as mismatches.
  - All fixed.

- **#159 apply-edit replace mode (Nov 6):**
  - Lesson 2: replacing a post's last section deleted the trailing booking CTA (about 3,700 posts have it).
  - Lesson 2: a rival promo code in new text passed when the sentence didn't say "promo code".
  - Lesson 5: an inline image or link in new HTML was dropped by the converter with no refusal.
  - Lesson 2: a source link in a neighbouring block exempted an invented price.
  - Lesson 3 / 5: settle compared text only, so a failed structural edit could report success.
  - **Round 2 (lesson 15):**
    - the new unsold-lot check blocked ordinary words ("airlines", "deal", "fine");
    - any booking-linked last paragraph counted as the CTA;
    - a foreign URL satisfied the booking-link check;
    - inline HTML was garbled.
  - **Round 3 (lesson 15):** "THE …" lot names and a bolded CTA anchor slipped through.
  - All fixed.

- **#161 blog-bookings admin page (Nov 6):**
  - Lesson 16: last touch ignored the `last ?? first` rule, undercounting single-visit bookings.
  - Lesson 5: a CMS outage showed 0 Google clicks per airport; partial net take read as complete.
  - Lesson 4: net take's ResLab reads had no timeout inside a 60 s route.
  - Lesson 13: a paging test that couldn't fail; no 401/403 tests.
  - **Round 2 (lesson 15):**
    - Next's cache served an expired net figure and swallowed refresh failures;
    - timed-out sections kept fetching after the response;
    - a 92-day net range could never finish.
  - All fixed.

- **#160 lot-sync (Nov 6):**
  - Lesson 5: a direct-lot outage was accepted as a complete answer.
  - Lesson 6: weak matches re-pointed ids, and a shared address could swap products.
  - Lesson 7: lot-sync overwrote refresh-rates' prices with a Thanksgiving-weekend sample.
  - Lesson 1 / 2: cruise and downtown lots were still named and priced on airport pages and hub tables.
  - Lesson 8: `--apply` could write from a preview.
  - Lesson 13: a test passed on an empty map.
  - Lesson 14: the data came from an earlier code version.
  - Fixed on the branch, and the data was rebuilt.
  - **Round 2 (on our fixes, lesson 15):**
    - Lesson 7: a one-date price was still stamped `rateVerified`, so the hub table would publish it.
    - Lesson 6: a name listed twice kept the cheaper listing over the one the file pins.
    - The chart ignored the new cruise note's wording.
    - All fixed.
  - **Round 3 (Codex, on round 2):** the valet exemption matched the bare word "valet" (onsite valet ≠ airport transport). Narrowed.
- **Hub posts (Nov 5, live CMS, no PR):**
  - Lesson 11: 25 posts edited without review.
  - Lesson 2: ATL said 82% vs the Hourly Deck; the index says 57% vs the Daily decks.
- **#158 price gate (Nov 5):**
  - Lesson 7: chart captions came from a separate table.
  - Lesson 13: a test that couldn't fail.
  - 4 gaps left open while the gate is off.
- **#156 support inbox (Nov 5):**
  - Lesson 9: response timing.
  - Lesson 4: unbounded steps.
  - Lesson 10: the flag-off page differed from today.
  - Lesson 1: reply wording.
  - Lesson 12: Resend key reuse.
  - Lesson 8: staging tickets.
- **#150 disputes 2 (Nov 5):**
  - Lesson 1: "the customer ticked".
  - Lesson 3: fraud-alert lease.
  - Lesson 1: the fraud email advised a Stripe-only refund, which leaves the ResLab reservation live.
- **#149 disputes 1 (Nov 5):**
  - Lesson 1: amount, refund, contact and policy claims.
  - Lesson 3: alert marked sent before sending.
  - Lesson 4: no timeouts.
  - Lesson 12: stripe-node retries.
- **#233 tool pages (Dec 28):**
  - Lesson 1: totals left out Newark's cheapest lot, called rates "all-in", and compared days times one rate where day 2 costs more.
  - Lesson 2: dates typed into a page instead of read from its data.
  - Lesson 5: a tool whose script or data failed showed nothing and reported nothing.
  - Lesson 13: the listener and stale-output checks had no test that could fail.
  - Pass 2 (Dec 29, our fixes on the branch): lesson 15, the data rebuild script read EWR P6's pre-book
    rate as "$21/day" text, and #234 had made it the number 21, so the script could no longer run (now
    tested); lesson 5, an error after a tool had loaded left its last result on screen with no word to
    the reader; lesson 14, the tipping method text still said skycap bags after the shuttle-driver tip
    switched to the bags you check.
  - Our own after-load fix (lessons 12 and 13): it recognised the tool's errors by the page address. Its
    tests passed, but on the preview Sentry's wrapper rethrows every handler's error from its own file,
    so it never matched. The browser walk caught it, not the tests. Now `//# sourceURL` (Chrome,
    Firefox; Safari keeps the page address and is left out on purpose).
- **#152 hub copy (Nov 5):**
  - Lesson 1: off-airport-is-cheaper claims contradicted live.
  - Lesson 2: BWI Clarion described wrongly.
- **#146 guest email (Nov 3):** lesson 9, the new key went to the analytics it was meant to avoid.
- **#143 airport data (Nov 2):** lesson 2, stale lot prices in prose. It took 8 rounds, each finding
  bugs in the last round's fixes (lesson 15).

*Updated November 12, 2026: additions to lessons 12 (Stripe empty metadata) and 13 (fakes, the Vitest `beforeEach` trap). November 11, 2026: lessons 18–22 and additions to 2, 4, 12 and 15, carried over from the old wrapper CLAUDE.md history; Log entries for the two $5 welcome PRs. November 10, 2026: lesson 17 (redirects, #181) and the #180 / #181 / #183 Log entries.*

*Created November 6, 2026 (lesson 16 added the same day, #161) — from REVIEW-FINDINGS.md (wrapper repo) and the reviews of #143–#160.*
