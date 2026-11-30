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
| `GET /jobs/{jobId}`, `GET /jobs/{jobId}/events` | Only for a job with `guest: true` **and** with `?conversationId=<the job's conversation>`: job ids are short (J + 5 characters) and guessable, conversation ids are random UUIDs only that visitor's browser holds. Anything else (no or another conversationId, owner's jobs, UNASSIGNED, DEDUP, QUOTA, unknown) -> `404 {"error":"job not found"}`. |

Owners can read and use everything, including guest records (for support).

## What a guest task may do

Owner's decisions (2026-11-30): visitors must be able to do real tasks with their own details ("challan, electricity complaint ... if it's not working for people then what's the use"), "maybe not for Aadhaar". The line that matters: the owner's vault (Aadhaar, PAN, ...), passwords and accounts are never used for a visitor, and a visitor's text never reaches Instinct as instructions.

**Allowed:** e-challan checks by vehicle number, complaints (e.g. electricity), application/complaint status by reference number, bill checks by consumer number, helplines, how to apply. OTPs go to the visitor's own phone (the visitor typed the mobile number); captchas; consent and submit confirmations answered by the visitor; payment handoff (the visitor pays through the official link, nobody pays for them).

**Planning (engine).** A guest's ready plan is accepted only if:
- task_type is `INFO`, `STATUS_CHECK`, `COMPLAINT` or `APPLICATION` (not `UPDATE_DETAILS`), and
- its flow contains neither `LOGIN_PASSWORD` nor `UPLOAD`, and
- fields_needed contains no vault-only field (Aadhaar, PAN, passport, voter ID, driving licence, incl. aliases), and
- none of goal, steps, free_text (labels and values) or expected_output mentions the vault or an ID (`vault`, Aadhaar, PAN, EPIC, passport, voter ID, driving licence, "saved id"): the planner copies the visitor's wording into those, so "the EPIC saved in your vault" must not get through.

Otherwise no job is created and the user gets `guest_lookup_only`. Clarify / out_of_scope answers work as for owners.

**One guest job at a time.** If the Instinct lock holder or any QUEUED job is a guest job, a new guest plan gets `guest_busy` and no job (no quota taken). Owner jobs always start before queued guest jobs.

**During a guest job.**
- Every task message carries `GUEST_VAULT_RULE` ("VAULT: do not use anything saved in your vault for this job ...").
- OTP / captcha replies are forwarded as the **bare code only** (`extractCode`: OTP = exactly one 4-8 digit number; captcha = one short alphanumeric word, or exactly one code token). Anything else is never forwarded: the prompt stays open and the user gets `guest_code_only`. (Owners' replies are forwarded as before.)
- `NEED_INPUT[CONFIRM_SUBMIT]` becomes a CONSENT prompt to the visitor (`guest_confirm_submit`, quoting Instinct's summary); their yes/no is forwarded as the fixed consent sentence. No LLM call.
- A supervisor `reply_to_agent` that uses a vault field or mentions the vault ends the guest job with `guest_lookup_only`.
- A guest job waiting on the visitor times out after 5 minutes (`GUEST_WAITING_USER_MS`), not 15: it holds the owner's only Instinct.
- Jobs carry `guest: true` (copied at job creation).

**Residual risk (accepted for Round 1):** a visitor's free-text answer to a router question goes through the supervisor LLM, which may paraphrase it to Instinct; the vault check above and the rulebook guardrails apply. Instinct runs on a spare account of the owner's (owner, 2026-11-30), not their personal one, so its vault does not hold the owner's personal IDs; the code rules above still keep visitors away from it.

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

- `guest_lookup_only` (en): "In the public version I can't do this one: it needs an ID number like Aadhaar, a password login or a document upload. I can check a challan, file a complaint or check a status using your own details." (+ Hinglish)
- `guest_confirm_submit`: 'Before I submit, please check these details: "{text}". Reply yes to submit, or no to stop.' (+ Hinglish)
- `guest_code_only`: "Please send only the code, with no other words." (+ Hinglish)
- `guest_busy`: "The public version is busy with another visitor's request right now. Please try again in a few minutes." (+ Hinglish)
- `guest_limit` (en): "The public demo has reached today's limit. Please try again tomorrow." Hinglish: "Public demo ki aaj ki limit poori ho gayi hai. Kal phir try karna."

Both must pass the leak check (there is a test that renders every fixed template).

## Frontend (web/)

- With no key configured (no `VITE_GOVAGENT_API_KEY`, nothing saved), the app connects as a **live guest** automatically: no Connect screen. `HttpApi` omits the `x-api-key` header when the key is empty.
- Settings keeps a way to switch: "Owner access" (paste a key; stored in this browser only, as today), "Use the public version" (drop the key), and "Try the offline demo".
- The guest experience says what it can do (`guest_hint`, three UI languages): challans, complaints and status checks with the visitor's own details; nothing needing an ID number, a password login or an upload. Example prompts include a challan check.
- Guest chats are private without a login: user and conversation ids are random UUIDs kept only in that browser (`saathi.guest.*` in localStorage), and job reads send `?conversationId=`. Clearing the browser's site data loses the chats.
- Show `429 rate limited` as a friendly "Too many messages for now, please try again later" instead of a generic error.
- No API key anywhere in the repo or the built site.
