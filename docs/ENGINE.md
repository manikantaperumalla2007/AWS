# Job engine specification

How the backend turns chat messages and Instinct replies into jobs. This is PRD.md Sections 3-5 made exact, plus the decisions in DECISIONS.md. Code lives in `services/api/src/engine/`; it only uses the interfaces in `services/api/src/lib/ports.ts` and helpers from `@govagent/shared`.

## Ground rules

- **Privacy.** The LLM never sees profile values or vault-only fields, and never sees OTP, CAPTCHA, CONSENT or PAYMENT events (use `buildPlanningInput` / `buildSupervisorInput`, which enforce this). Job events never hold filled messages: log the `{{field}}` template; log user OTP/captcha replies as `OTP: [hidden]` / `Captcha text: [hidden]` with `meta.sensitive = true`. Never log outbound message text or profile values to CloudWatch.
- **Every assistant message** goes through `sayToUser()`: leak check (`checkLeak`) first; if blocked, save `leak_fallback` in the user's language instead and log a `system` event `LEAK_BLOCKED` with the original text in `meta.original` and `meta.matches`. Fixed templates also go through it (they pass).
- **Language** for templates: `conversation.language` (set from each planning result); default `en`. `hi` uses Hinglish.
- **Time**: always `deps.clock.now()`; ISO strings. Sort keys: `newSortKey(now)`.
- **Concurrency.** process, inbound and sweeper Lambdas can touch the same job at once. Use conditional writes for every status change (`updateJob(..., expectStatus)`); if one fails, re-read and decide again or stop quietly (another invocation got there first). Inbound is a FIFO queue with one message group, so Instinct messages are handled one at a time, in order.
- **No hidden failures.** Catch errors per step, log a `system` event `ERROR` (`meta.where`, `meta.message`) and a structured log line. LLM failures (`LlmError`, `LlmJsonError`) never crash a Lambda in a way that makes SQS redeliver forever: inbound catches them, logs, and returns normally.

## Event kinds (govagent-job-events)

| from | kind | when |
|---|---|---|
| instinct | `STATUS` `IMPROVISED` `PAYMENT_READY` `DONE` `FAILED` `NEED_INPUT` `UNTAGGED` | each parsed event; `text` = raw text; `meta` = parsed fields (`needType`, `code`, `knownCode`, `reason`, `done`), plus `waMessageId` |
| instinct | `IMAGE` | screenshot received; `meta.s3Key` |
| router | `PLAN` | job created; `text` = goal; `meta` = `{ task_type, site_id, flow, fields_needed, attempts }` |
| router | `SUPERVISOR` | every supervisor decision; `text` = reason; `meta` = `{ action, verified, attempts, forced? }` |
| router | `REPLY_TO_AGENT` | text = to_agent **unfilled** |
| router | `ASK_USER` `FINAL_TO_USER` `ABORT` | text = to_user (as saved, after leak check) |
| system | `TASK_SENT` | text = task template with `{{field}}` placeholders |
| system | `QUEUED` `LOCK_ACQUIRED` `LOCK_RELEASED` `STAGE` `LEAK_BLOCKED` `TIMEOUT` `LIMIT_FORCED` `STOP_SENT` `FORWARDED` `PAYMENT_HANDOFF` `ERROR` `IGNORED` | as named; `FORWARDED.meta.type` = OTP / CAPTCHA / CONSENT |
| user | `USER_REPLY` | answer to a pending OTP/CAPTCHA/CONSENT (OTP and captcha text hidden) |
| user | `USER_ANSWER` | answer to a ROUTER_QUESTION (full text) |
| user | `USER_WHILE_RUNNING` | message while the job is busy (holding reply sent) |

Instinct messages that arrive while no job holds the lock are logged under jobId `UNASSIGNED` with kind `IGNORED`.

## Outbound to Instinct

`sendToInstinct(job, kind, filledText, logKind, logText)`: send `OutboundMessage { v:1, jobId, kind, text, createdAt }`, then log `logKind` with `logText` (never the filled text when it differs). Kinds: `TASK`, `REPLY`, `OTP`, `CAPTCHA`, `CONSENT`, `STOP`.

- Stop message (abort, timeouts, user declined stop): `Please stop this job.`
- Supervisor replies: `fillPlaceholders(to_agent, profile)`. If `missing` is non-empty, do **not** send: ask the user with `need_details` (labels via `fieldLabel`/`joinLabels`) and set `pending = ROUTER_QUESTION`.

## process Lambda: `handleUserMessage({ conversationId, messageSk })`

The api Lambda has already saved the user message and invoked this asynchronously.

1. Load conversation, user, and the message. Missing → log and return.
2. If `conversation.activeJobId` is set, load the job:
   - Job missing or terminal (DONE / FAILED / ABORTED): `releaseConversation(id, jobId, undefined)` and continue to step 3.
   - `WAITING_USER`: handle the reply (below).
   - `QUEUED`, `SENT`, `RUNNING`, `VERIFYING`: save `holding`, log `USER_WHILE_RUNNING`, set `lastUserAt`. Stop.
3. **Planning** (no active job):
   - Conversation = `lastMessages(conversationId, 20, { afterSk: conversation.contextStartSk ?? undefined })` as `{role, text}`.
   - Sites = `store.listSites()`; profile from the user.
   - `callJson(llm, { system: PLANNING_SYSTEM_PROMPT, input: buildPlanningInput(...), schema: PlanningOutputSchema })`. LLM failure → save `error` template, return.
   - `setConversationLanguage(plan.language)`.
   - `clarify` / `out_of_scope`: `sayToUser(message_to_user)`. Stop.
   - `ready`:
     a. Missing fields (computed by code): `fields_needed` that aren't vault-only and have no non-empty profile value.
     b. If any are missing: run the extractor (`EXTRACT_SYSTEM_PROMPT`, `ExtractOutputSchema`, `buildExtractInput(conversation, missing)`), keep `acceptExtractedValues(...)`, `patchProfile`, recompute. Extractor failure = nothing extracted.
     c. Still missing → `sayToUser(need_details with joinLabels(labels))`. Stop (no job).
     d. Create the job: `newJobId()` (retry on collision, max 5), status `QUEUED`, `plan`, `counters` 0, `chatStartSk = conversation.contextStartSk`, everything else null/empty. `claimConversation`; if that fails (another message raced us), mark the job `ABORTED` with failure `{ code: "SUPERSEDED" }`, save `holding`, stop. Log `PLAN`.
     e. `tryStartJob(job)`; if the lock is busy: log `QUEUED`, save `queued` template.

### Replies while `WAITING_USER` (Section 5.5)

Switch on `job.pending.type`; set `lastUserAt`; then `updateJob(status RUNNING, pending null, expect [WAITING_USER])`. If that conditional fails, re-read and treat as step 2 again (once).

| pending | send to Instinct | log |
|---|---|---|
| `OTP` | `OTP: <text>` (kind OTP) | `USER_REPLY` text `OTP: [hidden]`, sensitive; `FORWARDED` |
| `CAPTCHA` | `Captcha text: <text>` (kind CAPTCHA) | `USER_REPLY` text `Captcha text: [hidden]`, sensitive; `FORWARDED` |
| `CONSENT` | `isConsentAgreement(text)` ? `The user agrees. Continue.` : `The user does not agree. Stop and reply FAILED: USER_DECLINED.` (kind CONSENT) | `USER_REPLY` with the user's text; `FORWARDED` |
| `ROUTER_QUESTION` | nothing directly | `USER_ANSWER` with the text; then run the supervisor with `latest_event` = that `USER_ANSWER` event |

## Starting jobs and ending jobs

`tryStartJob(job)`:
1. `acquireLock(jobId)`; false → return false.
2. Re-read the user's profile; `renderInstinctTask(jobId, plan, profile)`. If `missing` is non-empty (profile changed): end the job `FAILED` `{ code: "MISSING_DETAILS" }` with `need_details` to the user; return true.
3. `updateJob(status SENT, sentAt now, expect [QUEUED])`; null → release the lock, return false.
4. Send `TASK` (filled message); log `TASK_SENT` with the template; log `LOCK_ACQUIRED`.
5. Stage `started`: `markStageSent` then `sayToUser(stage.started)`.
6. Send failure: end the job `FAILED` `{ code: "SEND_FAILED" }` with the `error` template.

`endJob(job, status, { toUser?, attachments?, failure?, result?, stopInstinct? })` (DONE / FAILED / ABORTED):
1. `updateJob(status, pending null, failure/result, expect [non-terminal statuses])`; null → someone else ended it, return.
2. If `stopInstinct`: send `Please stop this job.` (kind STOP), log `STOP_SENT`.
3. If `toUser`: `sayToUser(toUser, attachments)`; remember the saved message's sk.
4. `releaseLock(jobId)` (log `LOCK_RELEASED` if it was held); `releaseConversation(conversationId, jobId, finalSk ?? latest message sk)`.
5. `startNextQueued()`: while the lock is free, take `jobsByStatus("QUEUED", 5)` oldest first and `tryStartJob`; skip jobs whose conversation no longer points at them (end those `ABORTED` `SUPERSEDED`, no message).

## inbound Lambda: `handleInstinctMessage(msg: InboundMessage)`

SQS FIFO, batch size 1. Validate with `InboundMessageSchema`; invalid → log and drop.

1. Active job = `getLockHolder()` → `getJob`. None (or terminal) → log `IGNORED` under `UNASSIGNED`, return.
2. `lastInstinctAt = now`; if status `SENT` → `RUNNING` (conditional on SENT).
3. **Image**: `addScreenshot` (always, whatever the text, Section 5.1); log `IMAGE`.
   - If `pending.type = CAPTCHA` and `pending.needsImage`: `sayToUser(captcha template, attachments [s3Key])`; clear `needsImage`.
   - If status `VERIFYING` and screenshot count ≥ expected (DONE JSON `screenshots` length, at least 1) → run the supervisor on the stored DONE event now.
4. **Text** (or caption): `parseInstinctMessage(text)`; for each event in order: log it, then route:

| event | action |
|---|---|
| `STATUS` | `nextStageToSend(event, stagesSent)` → `markStageSent` + `sayToUser(stage.*)`. Never forward STATUS text. |
| `IMPROVISED` | if `plan.site_id`: `appendImprovisation(site_id, { at, jobId, text })` |
| `NEED_INPUT[OTP]` | stage `logging_in` (if allowed); `sayToUser(otp, { last4: extractLast4(text) })`; `pending = { type: OTP, promptToUser, askedAt }`; status `WAITING_USER` |
| `NEED_INPUT[CAPTCHA]` | `sayToUser(captcha, attachments: [latest screenshot] if one arrived in the last 2 minutes)`; else `needsImage = true`; pending CAPTCHA; `WAITING_USER` |
| `NEED_INPUT[CONSENT]` | `sayToUser(consent, { text: event text })` (quote is truncated to 500 chars); pending CONSENT; `WAITING_USER` |
| `NEED_INPUT[PAYMENT]`, `PAYMENT_READY` | `extractPaymentDetails`; with amount and link → `payment` template, else `payment_no_details` (+ ` Reference: <ref>.` if a ref was found); log `PAYMENT_HANDOFF`; `endJob(DONE, result { paymentHandoff: true, ...details }, attachments: all screenshots)` |
| `NEED_INPUT[CONFIRM_SUBMIT]` | stage `submitting` (if allowed); supervisor |
| `NEED_INPUT[INFO / CHOICE / HELP]` | `HELP`: `incrementCounter(helpCount)`; if it is now ≥ 3, send `Please stop and reply FAILED: UNKNOWN with what you tried.` (kind REPLY), log `LIMIT_FORCED`, no supervisor. Otherwise supervisor. |
| `FAILED` | supervisor |
| `DONE` | store `result` = `DoneResultSchema` parse of `event.done` (or `{ raw: text }`); status `VERIFYING`, `verifyingSince = now`; if screenshots ≥ expected → supervisor now; else wait (sweeper after 60 s, or step 3 when images arrive) |
| `UNTAGGED` | supervisor |

The code-handled rows (OTP, CAPTCHA, CONSENT, PAYMENT, PAYMENT_READY) must never call the supervisor; `buildSupervisorInput` throws if they do.

## Supervisor: `runSupervisor(job, latestEvent)`

1. Load fresh job, conversation, user; `chat = lastMessages(conversationId, 10, { afterSk: job.chatStartSk })`; `events = listEvents(jobId)`.
2. `callJson(llm, { system: SUPERVISOR_SYSTEM_PROMPT, input: buildSupervisorInput({...}), schema: SupervisorOutputSchema })`. Failure → log `ERROR`; if the latest event was `DONE` leave the job in `VERIFYING` (the sweeper retries after its 60 s check, at most 3 tries via `counters.retryCount`, then ends `FAILED` with the `error` template); otherwise leave the job as is.
3. Log `SUPERVISOR`.
4. **Code-enforced limits** (Section 5.3), before applying:
   - `reply_to_agent` when `routerExchanges ≥ 8` → force `ask_user` with `to_user` = the `stuck` template (log `LIMIT_FORCED`).
5. Apply:

| action | effect |
|---|---|
| `reply_to_agent` | fill placeholders (missing → `need_details` + pending ROUTER_QUESTION); send kind REPLY; log `REPLY_TO_AGENT` (unfilled); `incrementCounter(routerExchanges)`; status → `RUNNING` if it was `VERIFYING` or `WAITING_USER` |
| `ask_user` | `sayToUser(to_user)`; log `ASK_USER`; `pending = { type: ROUTER_QUESTION, promptToUser, askedAt }`; status `WAITING_USER` |
| `final_to_user` | status = `FAILED` if `verified` is false and the latest event is `FAILED` (failure `{ code, reason }` from it), else `DONE` (result kept); `endJob(..., toUser: to_user, attachments: all screenshots)`; log `FINAL_TO_USER` |
| `abort` | `endJob(ABORTED, toUser: to_user, stopInstinct: true)`; log `ABORT` |
| `none` | nothing (already logged) |

For a `FAILED` event with code `SITE_DOWN` or `UNKNOWN`, if the supervisor sends `reply_to_agent` (try once more), `incrementCounter(retryCount)`.

## sweeper Lambda: `sweep()` (every minute)

1. Holder = `getLockHolder()`. If it points at a missing or terminal job: `releaseLock`, log `LOCK_RELEASED` on that job (if it exists).
2. For the active job:
   - `SENT`/`RUNNING` and `now - (lastInstinctAt ?? sentAt) > 10 min` → log `TIMEOUT`; `endJob(FAILED, failure { code: "TIMEOUT", reason: "No reply from the website agent for 10 minutes" }, toUser: timeout_instinct, stopInstinct: true)`.
   - `WAITING_USER` and `now - pending.askedAt > 15 min` → log `TIMEOUT`; `endJob(FAILED, failure { code: "USER_TIMEOUT" }, toUser: timeout_user, stopInstinct: true)`.
   - `VERIFYING` and `now - verifyingSince ≥ 60 s` → run the supervisor with the job's latest `DONE` event (from the job log). Each sweeper attempt increments `retryCount`; after 3 failed attempts end `FAILED` with `error`.
   - `RUNNING` and `now - (lastStageAt ?? sentAt) ≥ 3 min` and `slow` not yet sent → `markStageSent(slow)` + `sayToUser(stage.slow)`.
3. `startNextQueued()`.

## HTTP API (api Lambda)

See `services/api/src/lib/api-types.ts` for shapes. Auth: header `x-api-key` compared in constant time to SSM SecureString `/govagent/api-key` (cached 5 minutes per container). CORS `*`. Validation with the zod body schemas from `@govagent/shared`. `POST .../messages`: 404 if the conversation is missing; save the user message (`newSortKey`), `touchConversation`, `ProcessInvoker.invoke({ conversationId, messageSk })`, return 202 within ~1 s. Attachments are returned as presigned URLs (1 hour). `GET /jobs/{id}/events` returns events as stored (they never hold secrets).
