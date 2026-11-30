# Public guest mode

Goal (owner's words, 2026-11-30): "I need everyone to access Saathi ... our code should be safe and secured, with Saathi directly opening and others being able to access it."

So: the hosted app opens straight into a live chat for anyone, with no key, while the backend, the owner's linked WhatsApp account and Instinct stay protected. The owner's API key keeps unlocking the full product.

## Who is who

- **Owner**: request carries a valid `x-api-key`. Full behaviour as today.
- **Guest**: request has no `x-api-key` header (or an empty one). Limited as below.
- **Wrong key**: a non-empty `x-api-key` that doesn't match -> `401 {"error":"unauthorized"}` as today (an owner's typo must be visible, not silently downgraded).

## What guests can do

| Route | Guest rule |
|---|---|
| `POST /users` | Allowed. The user is stored with `guest: true`. Rate limited per IP (see limits). |
| `PUT /users/{userId}/profile` | Only for a guest user (`guest: true`); an owner's user id -> 404. |
| `POST /conversations` | Only with a guest user id (owner's user -> 404). Conversation stored with `guest: true`. Rate limited per IP. |
| `POST /conversations/{id}/messages` | Only on a guest conversation (owner's -> 404). Rate limited per IP and globally (before anything is saved or invoked; over the limit -> `429 {"error":"rate limited"}` ). The api Lambda passes the caller's IP to the process Lambda as `guestIp`. |
| `GET /conversations/{id}/messages` | Only on a guest conversation (owner's -> 404). |
| `GET /jobs/{jobId}`, `GET /jobs/{jobId}/events` | Only for a job with `guest: true`; any other job id (owner's jobs, UNASSIGNED, DEDUP, QUOTA, unknown) -> `404 {"error":"job not found"}` (the same body the app's connection check expects for an unknown id). Owner jobs can hold screenshots of filled forms: guests must never read them. |

Owners can read and use everything, including guest records (for support).

## What a guest task may do

Owner's decision (2026-11-30): visitors should be able to do "challan" style checks with their own details, not only pure lookups. The line that matters: the owner's accounts, logins and vault (Aadhaar) are never used for a visitor.

- **Checks with the visitor's own details are allowed**: e-challan status by vehicle or challan number, application/complaint status by reference number, bill status by consumer number, helplines, office details, how to apply. In planning (engine) a guest's ready plan is accepted only if:
  - task_type is `INFO` or `STATUS_CHECK`, and
  - its flow contains none of `LOGIN_PASSWORD`, `LOGIN_OTP`, `SUBMIT`, `UPLOAD` (`PAY_HANDOFF` is allowed: the visitor pays themselves through the official link), and
  - fields_needed contains no vault-only field (Aadhaar, PAN, passport, voter ID, driving licence, incl. aliases): the vault holds the owner's IDs.
  Otherwise no job is created and the user gets the `guest_lookup_only` template. Clarify / out_of_scope answers work as for owners. Details a visitor types (e.g. a vehicle number) are saved on their own guest profile like any user's.
- **Defence in depth during the job.** If Instinct sends `NEED_INPUT[OTP]`, `NEED_INPUT[CONSENT]` or `NEED_INPUT[CONFIRM_SUBMIT]` on a guest job (including an OTP request detected under another label), the job ends `ABORTED` with failure code `GUEST_LIMIT`, Instinct is told to stop, and the user gets `guest_lookup_only`. `NEED_INPUT[CAPTCHA]` is allowed (the visitor reads it). `NEED_INPUT[PAYMENT]` / `PAYMENT_READY` are allowed and handled exactly as for owners: a payment handoff message with the official link; nobody pays on the visitor's behalf.
- Jobs carry `guest: true` (copied from the user at job creation).

## Limits (code constants in packages/shared/src/constants.ts, `GUEST_LIMITS`)

Counted per UTC day with `Store.consumeQuota(key, limit, at)`: an atomic conditional increment that returns false once the count reached the limit. Keys look like `2026-11-30#ip#203.0.113.7#messages` and `2026-11-30#all#jobs`.

| What | Per IP per day | All guests per day |
|---|---|---|
| New guest users | 10 | 300 |
| New guest conversations | 20 | 500 |
| Guest messages | 40 | 600 |
| Guest jobs (tasks sent to Instinct) | 3 | 30 |

- Over a message / user / conversation limit: HTTP `429 {"error":"rate limited"}` from the api Lambda; nothing saved, nothing invoked.
- Over a job limit: no job; the user gets the `guest_limit` template.
- The IP is `requestContext.http.sourceIp` from API Gateway (not a header the client can set). It is stored only inside quota keys (needed to count), never in logs or responses.

Quota items live in the `govagent-job-events` table under the pseudo job id `QUOTA` (like `DEDUP`).

## New fixed user messages (packages/shared/src/extra-templates.ts)

- `guest_lookup_only` (en): "In this public demo I can look things up and check things for you on government websites, like a challan, an application status or a helpline number. Filing, logging in to accounts and anything needing Aadhaar or other ID numbers aren't available here." Hinglish: "Is public demo mein main government websites pe cheezein check kar sakta hoon, jaise challan, application status ya helpline number. Filing, account login aur Aadhaar ya doosre ID numbers wale kaam yahan available nahi hain."
- `guest_limit` (en): "The public demo has reached today's limit. Please try again tomorrow." Hinglish: "Public demo ki aaj ki limit poori ho gayi hai. Kal phir try karna."

Both must pass the leak check (there is a test that renders every fixed template).

## Frontend (web/)

- With no key configured (no `VITE_GOVAGENT_API_KEY`, nothing saved), the app connects as a **live guest** automatically: no Connect screen. `HttpApi` omits the `x-api-key` header when the key is empty.
- Settings keeps a way to switch: "Owner access" (paste a key; stored in this browser only, as today), "Use the public version" (drop the key), and "Try the offline demo".
- The guest experience says what it can do: a short line near the composer or in the empty state, in the three UI languages, e.g. "Public demo: I can look up information on government websites. Filing, logins and payments need the owner's version." Example prompts suited to lookups.
- Show `429 rate limited` as a friendly "Too many messages for now, please try again later" instead of a generic error.
- No API key anywhere in the repo or the built site.
