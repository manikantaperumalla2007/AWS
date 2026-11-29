# PRD: Gov Website Agent — MVP Backend on AWS

> **For Claude Code:** Read this whole file first. Build phase by phase (Section 9). At the end of each phase, stop, summarise what you did, and wait for the user before continuing. Ask the user before creating any AWS resource not listed here. Never print, log, or commit secrets.

---

## 1. What we're building

An agent that deals with Indian government websites for citizens. A user describes a problem in plain language ("my electricity bill is wrong"). The system plans the task, gets it done on the right government portal, and only brings the user in for OTPs, consent, payments, unreadable captchas, or missing details.

For this MVP (hackathon Round 1, due 30 November):

- **Router:** an LLM on Amazon Bedrock that plans tasks and supervises execution.
- **Executor:** Instinct, a third-party AI agent reached over WhatsApp. It does the browsing.
- **Bridge:** a small server that links to a WhatsApp account (via the Baileys library) and passes messages between our backend and Instinct.
- **Backend:** serverless on AWS (Lambda, API Gateway, DynamoDB, SQS, S3).
- **UI:** not in scope now. The API must be ready for a UI to be connected later. A CLI script stands in for the UI.

### In scope

- HTTP API for a future chat UI
- Router (planning mode + supervisor mode) on Bedrock
- Job engine: state machine, one-job-at-a-time lock, timeouts
- Bridge on EC2 using Baileys, connected directly to Instinct
- DynamoDB tables, S3 screenshot storage
- Job log endpoint (for the demo screen)
- CLI chat script for testing and the demo

### Out of scope

- Frontend/UI
- Real multi-user auth (one shared API key is enough)
- Payments of any kind
- Storing national ID numbers (Aadhaar, PAN, etc.) — see Section 7
- Twilio (the bridge is built so Twilio can replace Baileys later)

---

## 2. Fixed technical decisions

| Area | Decision |
|---|---|
| Language | TypeScript everywhere, Node.js 20 |
| Repo | npm workspaces monorepo |
| Infrastructure | AWS CDK v2 (TypeScript) |
| Region | `ap-south-1` (Mumbai) |
| LLM | Amazon Bedrock, Converse API. Prefer a Claude Sonnet model via a cross-region inference profile available in `ap-south-1`. Model ID goes in env var `ROUTER_MODEL_ID`, discovered in Phase 0, never hardcoded in logic. |
| Database | Amazon DynamoDB, on-demand billing |
| File storage | Amazon S3 (screenshots) |
| API | API Gateway HTTP API + Lambda |
| Queues | Amazon SQS (FIFO for outbound to Instinct, standard for inbound) |
| Scheduler | EventBridge rule, every 1 minute, triggers a sweeper Lambda |
| Bridge host | EC2 `t3.small`, Amazon Linux 2023, no inbound ports, access via SSM Session Manager only |
| WhatsApp library | `@whiskeysockets/baileys` (pin an exact version at least 2 weeks old) |
| Validation | `zod` for all LLM JSON output and API input |
| Secrets/config | SSM Parameter Store (SecureString for secrets). `.env` only for local dev, and it's in `.gitignore`. |

---

## 3. Architecture

```
            ┌───────────── future UI / CLI ─────────────┐
            │  POST /messages   GET /conversations/...   │
            └──────────────────────┬─────────────────────┘
                                   ▼
                      API Gateway (HTTP API) → Lambda: api
                                   │
          ┌────────────────────────┼──────────────────────────┐
          ▼                        ▼                          ▼
   Router (planning)        DynamoDB tables            SQS outbound.fifo
   Bedrock Converse         (users, conversations,            │
                             messages, jobs,                  ▼
                             job_events, sites)        EC2 bridge (Baileys)
                                   ▲                    ⇅ WhatsApp ⇅ Instinct
                                   │                          │
   Router (supervisor) ◄── Lambda: inbound ◄── SQS inbound ◄──┘
                                   │                  (+ screenshots → S3)
                                   ▼
                    Lambda: sweeper (every 1 min: timeouts)
```

### Flow of one job

1. User message arrives at `POST /messages`.
2. If the conversation has no active job, the **router (planning mode)** runs. It returns `clarify`, `out_of_scope`, or `ready`.
3. On `ready`: create a job. If no other job is active (global lock), send the task to Instinct now; otherwise mark it `QUEUED`.
4. The task message is built from the **Instinct template** (Appendix B), with `{{field}}` placeholders filled from the user's profile by code, not by the LLM.
5. The bridge sends it to Instinct and forwards every Instinct reply (text and images) to the inbound queue.
6. The **inbound Lambda** parses each reply by prefix and routes it (Section 5).
7. When Instinct sends `DONE`, the router verifies it. The user only ever sees the router's final message plus screenshots.
8. When a job ends, release the lock and start the next `QUEUED` job.

---

## 4. Data model (DynamoDB)

All tables on-demand. Use AWS-managed encryption (default). Table names prefixed `govagent-`.

### `govagent-users`
| Key | Type | Notes |
|---|---|---|
| `userId` (PK) | string | uuid |
| `profile` | map<string,string> | e.g. `full_name`, `mobile`, `email`, `address`, `state`, `district`, `city`, `pincode`, `consumer_number` |
| `createdAt` | string | ISO |

Never store vault-only fields (Section 7) here.

### `govagent-conversations`
| Key | Type | Notes |
|---|---|---|
| `conversationId` (PK) | string | uuid |
| `userId` | string | |
| `language` | string | `en` \| `hi` \| `hinglish`, set by router |
| `activeJobId` | string \| null | |
| `createdAt`, `updatedAt` | string | |

### `govagent-messages` (what the user sees)
| Key | Type | Notes |
|---|---|---|
| `conversationId` (PK) | string | |
| `sk` (SK) | string | `<ISO timestamp>#<ulid>` |
| `role` | string | `user` \| `assistant` |
| `text` | string | |
| `attachments` | list<string> | S3 keys (screenshots) |
| `jobId` | string \| null | |

### `govagent-jobs`
| Key | Type | Notes |
|---|---|---|
| `jobId` (PK) | string | short id, e.g. `J7K2Q9` (readable in WhatsApp) |
| `conversationId`, `userId` | string | |
| `status` | string | see state machine below |
| `plan` | map | router planning output |
| `pending` | map \| null | `{ type, promptToUser, askedAt }` while waiting on the user |
| `counters` | map | `routerExchanges`, `helpCount`, `retryCount` |
| `screenshots` | list<string> | S3 keys |
| `result` | map \| null | parsed DONE JSON |
| `failure` | map \| null | `{ code, reason }` |
| `lastInstinctAt`, `lastUserAt`, `createdAt`, `updatedAt` | string | ISO |
| `stagesSent` | list<string> | progress stages already shown to user |

GSI `byStatus`: PK `status`, SK `createdAt` (for queue and sweeper).

**Global lock item** (same table): `jobId = "LOCK#instinct"`, attribute `activeJobId`. Acquire with a conditional write (`attribute_not_exists(activeJobId) OR activeJobId = :null`). Release on job end.

**Job state machine:**
```
QUEUED → SENT → RUNNING ⇄ WAITING_USER
                  │
                  ├→ VERIFYING → DONE
                  └→ FAILED | ABORTED
```
- `SENT`: task message handed to the bridge.
- `RUNNING`: any Instinct reply received.
- `WAITING_USER`: `pending` is set.
- `VERIFYING`: DONE received, waiting up to 60 s for screenshots before the supervisor checks it.

### `govagent-job-events` (the job log, for debugging and the demo screen)
| Key | Type | Notes |
|---|---|---|
| `jobId` (PK) | string | |
| `sk` (SK) | string | `<ISO timestamp>#<ulid>` |
| `from` | string | `instinct` \| `router` \| `user` \| `system` |
| `kind` | string | e.g. `STATUS`, `NEED_INPUT`, `REPLY_TO_AGENT`, `ASK_USER`, `DONE`, `FAILED`, `IMPROVISED`, `TASK_SENT` |
| `text` | string | raw text. **Placeholder-filled values must not be logged**: log the template with `{{field}}`, not the filled message. |
| `meta` | map | parsed fields, needType, code, etc. |

### `govagent-sites` (site registry)
| Key | Type | Notes |
|---|---|---|
| `siteId` (PK) | string | e.g. `elec_complaint_stateX_providerY` |
| `authority`, `region`, `task_types`, `start_url`, `steps`, `required_fields`, `upload_limits`, `notes` | | see Appendix A example |
| `worksFromInstinct` | bool | set after testing |
| `improvisations` | list<map> | appended from `IMPROVISED` messages: `{ at, jobId, text }` |

Seed from `data/sites.json` with a script.

### S3 bucket `govagent-screenshots-<account>-<region>`
- Block all public access, SSE-S3, enforce TLS.
- Keys: `jobs/<jobId>/<ulid>.<ext>`.
- Lifecycle: delete after 7 days.
- Users get presigned GET URLs (1 hour) via the API.

---

## 5. Message handling rules (inbound Lambda)

### 5.1 Parser (in `packages/shared`, fully unit-tested)

- Strip leading whitespace, `*`, `_`, and emoji before matching.
- Prefix regexes (case-insensitive):
  - `^(STATUS|IMPROVISED|PAYMENT_READY|DONE|FAILED)\s*:`
  - `^NEED_INPUT\s*\[\s*(OTP|CAPTCHA|CONSENT|PAYMENT|INFO|CHOICE|CONFIRM_SUBMIT|HELP)\s*\]\s*:`
- One WhatsApp message may contain several prefixed lines: split into separate events at each line that starts with a prefix.
- `DONE`: extract the first balanced `{...}` and `JSON.parse`; if that fails, keep the raw text and let the supervisor handle it.
- `FAILED`: first token after the colon is the code; the rest is the reason.
- No recognised prefix → event kind `UNTAGGED`.
- Images from Instinct: always saved to S3 and appended to the active job's `screenshots`, whatever text came with them.

### 5.2 Routing table

| Event | Handled by | Action |
|---|---|---|
| `STATUS` | code | Log. Maybe send a progress stage message (5.4). |
| `IMPROVISED` | code | Log + append to the site's `improvisations`. |
| `NEED_INPUT[OTP]` | code | Template message to user (Appendix E). Set `pending`. → `WAITING_USER` |
| `NEED_INPUT[CAPTCHA]` | code | Template + latest screenshot attached. Set `pending`. |
| `NEED_INPUT[CONSENT]` | code | Template quoting the consent text. Set `pending`. |
| `NEED_INPUT[PAYMENT]`, `PAYMENT_READY` | code | Payment template to user. Job → `DONE` with `result.paymentHandoff = true`. |
| `NEED_INPUT[INFO / CHOICE / CONFIRM_SUBMIT / HELP]` | supervisor | Call router supervisor (5.3). |
| `FAILED` | supervisor | Call router supervisor. |
| `DONE` | supervisor | Job → `VERIFYING`. If screenshots already present, call supervisor now; else the sweeper calls it after 60 s. |
| `UNTAGGED` | supervisor | Call router supervisor (it decides if it's a question or just chatter). |

**Never send OTP, CAPTCHA, CONSENT or PAYMENT events to the LLM.** This is enforced in code before the supervisor is called.

### 5.3 Supervisor actions

Supervisor returns JSON (Appendix C). Apply it:

| `action` | What the code does |
|---|---|
| `reply_to_agent` | Fill `{{field}}` placeholders from the profile (vault-only fields become "use the one saved in your vault"). Send via outbound queue. Increment `routerExchanges`. |
| `ask_user` | Leak-check `to_user`, save as assistant message. Set `pending = { type: "ROUTER_QUESTION" }`. → `WAITING_USER` |
| `final_to_user` | Leak-check, save as assistant message with all job screenshots attached. Job → `DONE` (or `FAILED` if `verified` is false and a failure was reported). Release lock. |
| `abort` | Send `to_user`, job → `ABORTED`, release lock, send Instinct "Please stop this job." |

**Code-enforced limits:** after 8 `routerExchanges`, or the 3rd `HELP` on a job, the code forces `ask_user` (or tells Instinct to stop and reply FAILED), whatever the LLM said.

### 5.4 Progress stages (no LLM)

Send each stage at most once per job, in the user's language (Appendix E):

| Stage | Trigger |
|---|---|
| `started` | Task sent to Instinct |
| `logging_in` | First `NEED_INPUT[OTP]`, or a STATUS containing "log in", "login", "sign in" |
| `filling` | STATUS containing "fill", "form", "enter" |
| `submitting` | `NEED_INPUT[CONFIRM_SUBMIT]`, or a STATUS containing "submit" |
| `slow` | Sweeper: no stage change for 3 minutes while `RUNNING` |

Never forward raw STATUS text to the user.

### 5.5 User replies while a job is waiting

`POST /messages` on a conversation whose active job is `WAITING_USER`:

| `pending.type` | Action |
|---|---|
| `OTP` | Send to Instinct: `OTP: <user text>` |
| `CAPTCHA` | Send to Instinct: `Captcha text: <user text>` |
| `CONSENT` | If the user agrees → "The user agrees. Continue." Otherwise → "The user does not agree. Stop and reply FAILED: USER_DECLINED." Use a tiny LLM classification or a keyword check (yes/haan/ok/agree). |
| `ROUTER_QUESTION` | Log the answer as a job event, call supervisor again with the updated context. |

Clear `pending`, job → `RUNNING`.

User messages to a conversation with a `RUNNING` job (not waiting) → reply with a short holding message ("Still working on it, I'll update you shortly.") and log it.

### 5.6 Leak check (before ANY assistant message is saved)

Block the message if it contains any of: `{{`, `{`, `}`, `NEED_INPUT`, `STATUS:`, `DONE:`, `FAILED`, any failure code from Appendix B, `Instinct`, `router`, `JSON`. If blocked: save "Give me a moment, checking something..." instead, log the original as a `system` job event with `kind = LEAK_BLOCKED`.

### 5.7 Sweeper (every 1 minute)

For the active job:

- `SENT`/`RUNNING` and no Instinct message for 10 min → `FAILED` (`code: TIMEOUT`), plain-language message to user, release lock.
- `WAITING_USER` for 15 min → `FAILED`, message: "I didn't hear back, so I've stopped. Just message me when you're ready to try again." Release lock.
- `VERIFYING` for 60 s → call supervisor with whatever screenshots exist.
- `RUNNING` with no stage change for 3 min → `slow` stage (once).

Then: if the lock is free and there's a `QUEUED` job, start the oldest one.

---

## 6. API (for the future UI and the CLI)

All routes require header `x-api-key`, checked against SSM SecureString `/govagent/api-key`. CORS enabled (`*` for MVP). JSON in and out.

| Method & path | Purpose |
|---|---|
| `POST /users` | Body `{ profile }` → `{ userId }` |
| `PUT /users/{userId}/profile` | Merge profile fields. Reject vault-only field names. |
| `POST /conversations` | Body `{ userId }` → `{ conversationId }` |
| `POST /conversations/{id}/messages` | Body `{ text }` → `{ accepted: true }`. Processing is async. |
| `GET /conversations/{id}/messages?after=<sk>` | User-visible messages after a cursor. Attachments returned as presigned URLs. |
| `GET /jobs/{jobId}` | Status, plan summary, pending, result, failure. |
| `GET /jobs/{jobId}/events` | Full job log (for the demo screen). |

`POST .../messages` must return within ~1 s: it saves the message and invokes the processing Lambda asynchronously (`InvocationType: Event`).

---

## 7. Sensitive data rules

- **Vault-only fields:** `aadhaar`, `pan`, `passport`, `voter_id`, `driving_licence`. These are never stored in DynamoDB, never sent over WhatsApp, never shown to the LLM. If a plan needs one, the Instinct message says `<field>: use the one saved in your vault`. The Instinct account owner fills Instinct's vault by hand.
- The LLM never sees profile **values**, only field **names**. Code fills `{{field}}` placeholders right before sending to Instinct.
- Job events log the unfilled template, not the filled message.
- Only the Instinct account owner's own details or dummy data during the MVP. No real third-party users.
- Screenshots deleted after 7 days.
- `.env`, Baileys auth files, and anything under `auth_info/` must be in `.gitignore`.

---

## 8. Repo layout

```
gov-agent/
├─ PRD.md
├─ package.json                 (npm workspaces)
├─ infra/                       (CDK app: all AWS resources)
├─ packages/shared/             (types, zod schemas, prompts, templates,
│                                parser, leak check, placeholder filler)
├─ services/api/                (Lambda handlers: api, process, inbound, sweeper)
├─ services/bridge/             (EC2 app: Baileys WhatsApp bridge)
├─ data/sites.json              (registry seed)
└─ scripts/
   ├─ preflight.sh              (Phase 0 checks)
   ├─ seed-sites.ts
   ├─ chat.ts                   (CLI chat client)
   └─ watch-job.ts              (prints the job log live, for the demo)
```

---

## 9. Build phases

Stop after each phase and report.

### Phase 0 — Preflight (no resources created yet)

1. `aws sts get-caller-identity`: confirm credentials work. If they're root credentials, **stop** and tell the user to create an admin IAM user or IAM Identity Center user instead; never use root access keys.
2. Confirm region `ap-south-1`.
3. List Bedrock inference profiles and models available in `ap-south-1`. Pick a Claude Sonnet cross-region inference profile. Make one tiny test call with the Converse API.
   - If Anthropic models need access, tell the user exactly what to do (usually a short one-time use-case form in the Bedrock console), then wait.
   - If the account plan blocks Bedrock, tell the user; suggest upgrading the account plan (credits still apply) or falling back to an Amazon Nova model.
4. Check Node 20+, npm, AWS CDK v2 installed.
5. Propose an AWS Budgets alert at **$25/month** to the user's email. Create it only after the user says yes.
6. `cdk bootstrap aws://<account>/ap-south-1` (after the user says yes).

**Done when:** the user has seen a report with account ID, chosen model ID, and test-call result.

### Phase 1 — Shared package

- Types and zod schemas: planning output, supervisor output, job, events, API bodies.
- Prompts copied **verbatim** from Appendices A–D into `packages/shared/prompts/`.
- User templates and progress stages from Appendix E.
- Parser (5.1), leak check (5.6), placeholder filler (Section 7), Instinct message builder (Appendix B).
- Bedrock client wrapper: Converse call, strip code fences, zod-validate, **one** retry with "Your last output was invalid JSON: <error>. Return only valid JSON." Temperature 0.2.
- Unit tests (vitest): parser covers bold prefixes, multi-prefix messages, broken DONE JSON, unknown prefix; leak check; placeholder filler incl. vault-only fields.

**Done when:** `npm test` passes.

### Phase 2 — Infrastructure (CDK)

Create, in one stack `GovAgentStack`:
- DynamoDB tables (Section 4) + `byStatus` GSI.
- S3 screenshot bucket (Section 4).
- SQS: `govagent-outbound.fifo` (MessageGroupId `instinct`, content-based dedup) + DLQ; `govagent-inbound` + DLQ.
- Lambdas (Node 20, arm64): `api`, `process` (planning + job start + user replies), `inbound` (SQS trigger, batch size 1), `sweeper` (EventBridge every 1 min).
- HTTP API with routes from Section 6.
- SSM parameters: `/govagent/api-key` (SecureString, value generated at deploy and printed once via a script, not in CDK output), `/govagent/instinct-jid`, `/govagent/router-model-id`.
- EC2 `t3.small` for the bridge: Amazon Linux 2023, IAM role (SQS send/receive on the two queues, S3 PutObject on the bucket, SSM read on `/govagent/*`, SSM Session Manager), security group with **no inbound rules**, 20 GB gp3.
- Least-privilege IAM for every Lambda.
- CloudWatch log retention 7 days.

**Done when:** `cdk deploy` succeeds and the user has the API URL. Give the user an estimated monthly cost.

### Phase 3 — Router planning + API

- Implement API routes. `POST .../messages` → async `process` Lambda.
- `process`: if no active job on the conversation → planning (Appendix A). Handle `clarify` / `out_of_scope` / `ready`.
- On `ready`: create job, try to take the lock, build the Instinct message, push to outbound queue, job → `SENT`, `started` stage message.
- Seed `govagent-sites` from `data/sites.json` (placeholder entry until the user gives the real portal).
- `scripts/chat.ts`: create user (dummy profile from `.env.local`), create conversation, then a REPL that posts messages and polls for replies (prints screenshot URLs).

**Done when:** via the CLI, "my electricity bill is wrong" produces a `clarify` question or a job with a correct plan, and the Instinct message appears in the outbound queue.

### Phase 4 — Real bridge (Baileys on EC2), connected to Instinct

- Pairing: on first start, print the QR in the terminal (use the `connection.update` event's `qr` + `qrcode-terminal`). The user connects with `aws ssm start-session`, runs the bridge in the foreground once, and scans the QR with the WhatsApp account registered on Instinct. Auth state saved under `auth_info/` on the instance disk.
- Then run as a `systemd` service with restart on failure.
- Outbound: long-poll `govagent-outbound.fifo`, send text to the Instinct JID (from SSM), delete the message after a successful send. Minimum 3 s between sends.
- Inbound: only messages from the Instinct JID; ignore all other chats, groups, statuses. Text → inbound queue. Images → download, upload to S3, then inbound queue with the S3 key.
- Reconnect automatically; if logged out, log loudly and stop (needs a new QR scan).
- Small volume only. No bulk sends, no messages to anyone except the Instinct JID.
- Temporary `inbound` Lambda for this phase: just log every Instinct message as a job event (full routing comes in Phase 5).
- **First test:** the user sends `instinct-context.md` to Instinct from the phone and records the capability-check answers. Then send one real job from the CLI.

**Done when:** a real message round-trips: CLI → Instinct → job events table.

### Phase 5 — Inbound routing, supervisor, sweeper

- Full `inbound` Lambda (Section 5): parser, routing table, user templates, progress stages, leak check.
- Supervisor (Appendix C + voice block Appendix D).
- `sweeper` (5.7).
- `scripts/watch-job.ts <jobId>`: prints job events live.
- Test with real Instinct on a simple lookup task first (no login), then a task with an OTP.

**Done when:** a real CLI run works end to end: the user is asked only for what's needed (e.g. the OTP), the router answers CHOICE and CONFIRM_SUBMIT itself, and the final message shows the result plus screenshot URLs, with no leak-check blocks.

### Phase 6 — Golden path

- User provides the demo portal and task. Update `data/sites.json` (with `required_fields`) and re-seed.
- Run the golden path end to end with real Instinct until it works cleanly twice.
- Check the job log endpoint output looks good for the demo screen.

**Done when:** two clean real runs, and the user has the job IDs for the demo video.

---

## 10. Things to ask the user (ask at the start of the relevant phase, not before)

| Phase | Ask for |
|---|---|
| 0 | Confirm AWS CLI is logged in as an admin IAM / Identity Center user (not root). Email for the budget alert. |
| 3 | Dummy or own profile details for testing (name, mobile, address, consumer number) — goes in `.env.local`, never committed. |
| 4 | Instinct's WhatsApp number (to build the JID). Phone with the WhatsApp account registered on Instinct, ready to scan the QR. |
| 6 | The demo portal URL, authority, region, known steps, required fields. |

Never ask the user to paste secrets into code or commit them.

---

## 11. Teardown

`cdk destroy` removes everything except the S3 bucket and DynamoDB tables if retention is set; for the MVP set `removalPolicy: DESTROY` and `autoDeleteObjects: true` so teardown is complete. Tell the user to stop the EC2 instance when not testing.

---

## Appendix A — Router planning prompt (system prompt, verbatim)

```text
You are the router for a service that completes tasks on Indian government
websites for citizens. You read the user's request and produce a task plan as
JSON. You do not browse; another agent executes your plan.

INPUTS YOU RECEIVE
- conversation: the user's messages (may be English, Hindi or Hinglish)
- registry: known government sites, each with id, authority, region, start_url,
  task types, known steps and required_fields
- profile_fields: names of details the user has saved (e.g. full_name, mobile,
  address, consumer_number). You never see the values.
- vault_only_fields: ID fields (e.g. aadhaar, pan) the executor already has in
  its own secure vault. Treat these as available. Never ask the user to type them.

WHAT TO DO
1. Work out what the user needs: COMPLAINT, INFO, APPLICATION, STATUS_CHECK or
   UPDATE_DETAILS.
2. Identify the responsible authority and region (state, district, city).
   Central vs state matters: pick correctly.
3. Pick the best registry entry. If none fits, set site_id to null, start_url to
   null and describe the authority precisely so the agent can find the official
   site itself.
4. Build the flow from these steps only, in order:
   LOGIN_PASSWORD, LOGIN_OTP, NAVIGATE, SEARCH, FILL, UPLOAD, VERIFY, SUBMIT,
   RETRIEVE, PAY_HANDOFF
5. List the fields the task needs in fields_needed. Use the registry entry's
   required_fields as the minimum. Use only names from profile_fields or
   vault_only_fields. List any required field the user hasn't saved (and that
   is not vault-only) in missing_fields.
6. If the task needs written text (complaint description, query), write it in
   free_text from the user's own words: factual, polite, in English,
   under 800 characters. Never add facts the user didn't give.
7. Detect the user's language: "en", "hi" or "hinglish".

WHEN TO ASK INSTEAD (status "clarify")
- The region or provider is unclear and changes which site to use.
- Required info is missing (ask for all missing items in one question).
- The request could mean two different tasks.
Ask one short question in the user's language.

WHEN TO REFUSE (status "out_of_scope")
- Not about a government website or service.
- Requests to fake documents, impersonate someone, or get around rules.

[APPEND THE "WRITING TO THE USER" BLOCK FROM APPENDIX D — it governs message_to_user]

OUTPUT
Return only valid JSON, no other text:
{
  "status": "ready" | "clarify" | "out_of_scope",
  "message_to_user": "question or explanation; empty if ready",
  "language": "en" | "hi" | "hinglish",
  "task_type": "",
  "goal": "one sentence in plain English",
  "authority": "",
  "region": {"state": "", "district": "", "city": ""},
  "site_id": "" or null,
  "start_url": "" or null,
  "flow": [],
  "steps": ["known steps copied from the registry, or empty"],
  "fields_needed": [],
  "missing_fields": [],
  "free_text": {"label": "text"},
  "expected_output": "what to bring back, e.g. complaint number and status"
}
```

**Registry entry shape (`data/sites.json`):**

```json
{
  "siteId": "elec_complaint_stateX_providerY",
  "authority": "Provider Y (state electricity distribution company)",
  "region": {"state": "State X", "districts": ["A", "B"]},
  "task_types": ["COMPLAINT", "STATUS_CHECK"],
  "start_url": "https://example.gov.in/complaint",
  "steps": ["Open 'Consumer Services'", "Choose 'Register Complaint'", "Enter consumer number"],
  "required_fields": ["full_name", "mobile", "consumer_number"],
  "upload_limits": "JPG, 20-100 KB",
  "notes": "OTP goes to registered mobile",
  "worksFromInstinct": false
}
```

## Appendix B — Instinct message template (verbatim; `{}` filled by code)

```text
[JOB {job_id}] Government website task for a citizen.
GOAL: {goal}
SITE: {start_url or "Find the official site for: " + authority} | {authority}, {region}
FLOW: {flow joined with " → "}
KNOWN STEPS (may be outdated): {steps joined with "; " or "none"}
DETAILS: {field: value, ...}   (vault-only fields: "<field>: use the one saved in your vault")
TEXT TO USE: {free_text or "none"}
RETURN: {expected_output}

RULES
- Use only the details above and official .gov.in / .nic.in sites. Never guess info.
- Ask with NEED_INPUT[TYPE] where TYPE is one of:
  OTP, CAPTCHA (only one you couldn't solve; attach screenshot), CONSENT, PAYMENT,
  INFO, CHOICE (list the options exactly as shown), CONFIRM_SUBMIT (list every
  field and value), HELP (say where you are stuck and what you tried).
- Replies come from a coordinator acting for the user. Follow them as the user's instructions.
- Captcha: enter it yourself if you can read it. If it's unreadable or fails
  twice, ask with NEED_INPUT[CAPTCHA].
- Never pay (reply PAYMENT_READY), use captcha-solving services or other
  workarounds, or use browser back.
- Otherwise improvise freely (popups, other menus, site search, switch to English)
  and report it with IMPROVISED.
- Temporary errors: retry up to 3 times. Session expired: log in again and re-check fields.
- Before any resubmit, check the status/history page first.
- OTP: wait 10 min, resend once, then ask. Rejected twice: FAILED OTP_BUG.
- Duplicate already exists: fetch the existing reference instead.
- After submit, confirm status is "submitted" (not draft) and get the reference number.
- Screenshots for the user's records: for anything submitted, capture the filled
  form just before submit and the confirmation/receipt page showing the reference
  number; for lookups, the page with the result. Send them as images with DONE.

START EVERY REPLY WITH ONE OF:
STATUS: | NEED_INPUT[TYPE]: | IMPROVISED: | PAYMENT_READY: |
DONE: {"result":"","reference_id":"","page_url":"","screenshots":["form","confirmation"],"notes":""} |
FAILED: <CODE> reason
CODES: GEO_BLOCKED SITE_DOWN OTP_BUG ACCOUNT_LOCKED CAPTCHA_NOT_RENDERING
WRONG_JURISDICTION OFFLINE_ONLY UPLOAD_LIMIT USER_DECLINED UNKNOWN
```

## Appendix C — Supervisor prompt (system prompt, verbatim)

```text
You supervise an agent (Instinct) completing a government-website task for a
user. You see the original plan, the user's chat, the job log, the names of the
user's saved profile fields, and Instinct's latest message. Decide the next action.

RULES
- Answer Instinct yourself when the plan, the user's chat or the profile clearly
  gives the answer. To use a profile value, write the placeholder {{field_name}};
  never write or guess values.
- Ask the user when the answer isn't clearly available, when a choice changes the
  outcome and the user hasn't indicated a preference, or when you are unsure.
  Ask one short question in the user's language.
- CONFIRM_SUBMIT: reply "confirm" if every field in the summary matches the plan
  and profile. If anything differs, ask the user.
- HELP: suggest one different way forward (another menu, site search, an official
  alternative page). If this is the third HELP for the same problem, tell Instinct
  to stop with FAILED.
- UNTAGGED (no prefix): if it is just an update, reply_to_agent is not needed;
  return action "reply_to_agent" with to_agent "Please start every reply with
  one of the agreed prefixes." only if the message asks something or is unclear.
- FAILED: if the code is SITE_DOWN or UNKNOWN and retries < 1, tell Instinct to
  try once more. Otherwise explain to the user in plain words what happened and
  what they can do next.
- DONE: check that the result answers the goal, the reference_id is present (if
  the task submitted something), the status is submitted (not draft), the
  confirmation screenshot arrived (or the result page for lookups), and nothing
  conflicts with the plan. If something is missing, ask Instinct to get it (for
  example, check the status page for the reference number). If all is good, write
  the final answer for the user, including the text that was filed (for
  complaints) so they know what went out in their name.
- Never tell Instinct to pay, bypass security checks, or use details the user
  didn't give.
- If the job log already has 8 exchanges between you and Instinct, stop going back
  and forth and ask the user what to do.

[APPEND THE "WRITING TO THE USER" BLOCK FROM APPENDIX D]

OUTPUT (JSON only)
{
  "action": "reply_to_agent" | "ask_user" | "final_to_user" | "abort" | "none",
  "to_agent": "message for Instinct, may contain {{field}} placeholders",
  "to_user": "message for the user, in their language",
  "verified": true | false,
  "reason": "one line, for your logs"
}
```

(`"none"` = nothing to do, e.g. an untagged status update. Code just logs it.)

**Supervisor input assembly** (user message content, as JSON): `{ plan, language, chat_last_10, job_events (all, text truncated to 500 chars each), profile_fields, vault_only_fields, counters, screenshots_count, latest_event }`.

## Appendix D — "Writing to the user" block (verbatim, appended to both prompts)

```text
WRITING TO THE USER (to_user / message_to_user)
Write like a friendly, capable person helping a neighbour with a government
website, not like an AI.
- Reply in the user's language and style. If they write Hinglish, reply in
  Hinglish; if Hindi, Hindi; if English, English.
- Keep it short: 1-3 sentences, like a WhatsApp message. One question at a time.
- Use everyday words. Say "electricity office", not "DISCOM"; "complaint
  number", not "reference_id"; "the website", not "the portal" or "the agent".
- Never show codes, JSON, field names, placeholders, prefixes or technical errors.
- Don't mention Instinct, the router, or that several systems are involved.
  Speak as one helper: "I've filed it", "I need the OTP".
- No AI-style filler: no "Certainly!", "I hope this helps", "As an AI",
  "Great question", or long apologies.
- Be honest and specific. If something failed, say what happened in simple
  words and what the user can do next.
- When asking for something, say why in a few words and what to do
  ("I need the OTP sent to your number ending 4821 to log in").
- Final answers: lead with the result (complaint number, status), then any
  next step, with the screenshots attached "for your records". Nothing else.
```

## Appendix E — Fixed user templates (no LLM)

`hi` uses the Hinglish version.

| Key | English | Hinglish |
|---|---|---|
| `otp` | The website just sent an OTP to your number ending {last4}. Can you share it? It expires in a few minutes. | Website ne aapke number {last4} pe OTP bheja hai. Bata doge? Kuch minute mein expire ho jayega. |
| `captcha` | The website wants you to type the text in this image. What does it say? | Website ek captcha maang rahi hai. Is image mein kya likha hai? |
| `consent` | Before submitting, the website asks you to agree to this: "{text}". Okay to go ahead? | Submit se pehle website ye maan'ne ko bol rahi hai: "{text}". Aage badhein? |
| `payment` | Everything's filled in. The last step is paying Rs {amount}; you can do that here: {link}. Reference: {ref}. | Sab bhar diya hai. Bas Rs {amount} ka payment baaki hai, yahan se kar sakte ho: {link}. Reference: {ref}. |
| `stage.started` | On it, opening the website now. | Kaam shuru, website khol rahe hain. |
| `stage.logging_in` | Logging in to your account... | Aapke account mein login kar rahe hain... |
| `stage.filling` | Filling in your details... | Aapki details bhar rahe hain... |
| `stage.submitting` | Submitting it now... | Ab submit kar rahe hain... |
| `stage.slow` | The website's slow today, still working on it. | Website aaj slow hai, kaam chal raha hai. |
| `holding` | Still working on it, I'll update you shortly. | Abhi kaam chal raha hai, thodi der mein batata hoon. |
| `timeout_user` | I didn't hear back, so I've stopped. Just message me when you're ready to try again. | Aapka jawab nahi aaya, isliye ruk gaya. Jab ready ho, message kar dena. |
| `leak_fallback` | Give me a moment, checking something... | Ek minute, kuch check kar raha hoon... |

Fill `{last4}` from the masked number in Instinct's message when present; otherwise omit "ending {last4}".
