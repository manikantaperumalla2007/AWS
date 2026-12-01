# Decisions and status

Running log of answers and decisions for the build described in `PRD.md`.

## Status before Phase 0

- AWS account: regular account, billed in INR by Amazon Web Services India Private Limited (AISPL). Payment: UPI AutoPay, enabled.
- IAM user `govagent-deployer` created with `AdministratorAccess`; access key created (CLI use case). The key lives only in the cloud environment settings, never in the repo or chat.
- Environment variables expected in the session: `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_DEFAULT_REGION=ap-south-1`.
- Hackathon: AWS hackathon (IIT Bombay). Credits may come as a promo code; not located or redeemed yet. Keep everything on AWS.

## Phase 0 findings (2026-11-29)

Re-run any time with `scripts/preflight.sh` (read-only, plus one tiny Converse call per candidate model).

| Check | Result |
|---|---|
| Credentials | OK. IAM user `govagent-deployer` (not root). |
| Region | OK. `ap-south-1`. |
| Account plan | **PAID, ACTIVE, 100 USD credits.** Not the Free plan. |
| Tools | Node v22.23.5, npm 10.9.9, AWS CDK CLI 2.1148.1 (installed globally), AWS CLI 1.46.3 (installed from PyPI; the v2 installer was not used in this container). |
| Bedrock inference profiles | Listed fine. Current Sonnet profiles: `in.anthropic.claude-sonnet-5` (India geography), `global.anthropic.claude-sonnet-5`, `global.anthropic.claude-sonnet-5-5`. `apac.` has only Claude 3.x Sonnets, and 3.7 returns "end of its life". |
| Bedrock test call | **Blocked.** First attempt: "Your account is currently being verified". Minutes later: `ValidationException: Operation not allowed` for every model, Nova included. |
| Cause | Every Bedrock tokens-per-minute quota on this account is **0** (AWS default is 2M-6M). Account-specific restriction, typical for a new account. Nova is also 0, so the Nova fallback does not help. |
| Anthropic use-case form | Not submitted. The console rejects it: "Your account is not authorized to perform this action. Please create a support case". |
| CDK bootstrap | **Done** (user approved). `CDKToolkit` stack `CREATE_COMPLETE` in `ap-south-1`, bootstrap version 33. |
| Budgets | Skipped for now (user's choice). |

Relevant quota codes (Service Quotas, service `bedrock`, region `ap-south-1`):

- `L-D4FBCF4E` Cross-region model inference tokens per minute for Anthropic Claude Sonnet 5 (covers `in.anthropic.claude-sonnet-5`)
- `L-31AB82D0` Global cross-region model inference tokens per minute for Anthropic Claude Sonnet 5.5
- `L-C0326783` Cross-region model inference tokens per minute for Amazon Nova Pro

## Bedrock unblock log

- 2026-11-29: AWS customer verification email received ("verification complete"). Bedrock still blocked afterwards: quotas still 0, still "Operation not allowed".
- 2026-11-29: The account has Basic support, so the Support API can't be used (`SubscriptionRequiredException`). The user opened an **Account and billing support case** in the console asking AWS to allow the Anthropic form and raise `L-D4FBCF4E` and `L-C0326783` to 200,000 tokens/min.
- 2026-11-29: Hackathon organisers gave no AWS account or credits ("use free resources").
- 2026-11-29: **User approved Gemini as the temporary router model** ("use gemini model for router thingy as it is hindering our process"). See "Router LLM: Gemini stand-in" below.
- Credit activities: the account can earn another 100 USD (six console tutorials, 20 USD each, offer expires 2027-05-29). Do them through the console links; delete what each tutorial creates. The Bedrock playground one needs Bedrock unlocked first.

## Router LLM: Gemini stand-in (decided 2026-11-29)

- Provider is config only: `ROUTER_PROVIDER=gemini|bedrock`, `ROUTER_MODEL_ID`, optional `ROUTER_THINKING_LEVEL`. Code: `packages/shared/src/llm/`. Everything else stays on AWS.
- Model: `gemini-3.8-flash` (Google's current stable free-tier Flash), thinking level `LOW`. Fallback: `gemini-3.5-flash-lite` (free, faster, weaker planning). Avoid `gemini-2.5-flash` / `gemini-2.5-pro`: they shut down 1 December 2026.
- Free-tier terms: Google may use prompts to improve its products. Acceptable here: dummy data only, and the model only ever sees profile field names, never values.
- Free-tier rate limits for text models aren't published in the docs; the real per-project limits are on the AI Studio rate-limit page. The client retries a 429 only if Google asks for a wait of 10 s or less.
- API key: SSM SecureString `/govagent/gemini-api-key` (the user creates it in the console; never in chat or the repo). Not created yet as of Phase 1.
- Switch back to Bedrock when unlocked: `ROUTER_PROVIDER=bedrock`, `ROUTER_MODEL_ID=in.anthropic.claude-sonnet-5`.
- Check either provider with `npm run llm:smoke` (one real planning call on a dummy profile).

## Changes to PRD defaults (from Phase 0)

- **Router model:** the `apac.` Claude Sonnet default no longer exists. New order: `in.anthropic.claude-sonnet-5` (stays in India, regional price about 10% above global), then `global.anthropic.claude-sonnet-5-5`, then `apac.amazon.nova-pro-v1:0`. **User chose `in.anthropic.claude-sonnet-5`** as `ROUTER_MODEL_ID`, pending a successful test call. List price (USD per million tokens): Sonnet 5 / 5.5 global 2 in, 10 out; India regional 2.2 in, 11 out.
- **Lambda runtime:** PRD says Node.js 20, but `nodejs20.x` is no longer a supported Lambda runtime. Use `nodejs24.x` (supported until April 2028) for Lambdas and Node 24 on the bridge EC2. Local tooling on Node 22 is fine.

## Open questions for the user

1. Deadline: PRD says Round 1 is due 30 November (tomorrow). Confirm the date, what the submission needs (working demo, video, slides?), and whether the hackathon requires Bedrock specifically.
2. Instinct: WhatsApp number; is the Instinct-registered WhatsApp account safe to link with Baileys (ban risk, so a secondary number is better); is `instinct-context.md` available or should it be written?
3. Saving details given in chat to the profile. **Built as (a), without touching the verbatim prompts:** when a ready plan needs fields the profile lacks, a separate small extractor call (`packages/shared/src/extract.ts`) pulls values the user clearly typed; code validates (no vault fields) and saves them. `PUT /profile` and the CLI `/set` also work. Without this, a user who types their consumer number in chat would be asked for it again forever.
4. Leak check: match prefixes and codes as uppercase whole words, and `Instinct`/`router`/`JSON` as whole words, to avoid blocking normal text. **Implemented this way in Phase 1** (`packages/shared/src/leak-check.ts`) since it's the stated default; easy to tighten if the user objects. Also blocks `IMPROVISED:` and `PAYMENT_READY`, which the PRD list leaves out.
5. Queues: **built as proposed** (user said to build on the defaults): inbound is FIFO too, one message group, so Instinct messages are handled one at a time and in order; outbound uses a unique dedup ID per message (content-based dedup would silently drop a second identical reply such as "confirm" within 5 minutes); inbound dedups on the WhatsApp message id.
6. $25/month budget alert: user skipped it for now. Revisit before Phase 2 deploys anything that runs all the time (EC2).
7. Demo portal details (needed by Phase 6; earlier is better).
8. Bedrock: support case opened (see the Bedrock unblock log); waiting on AWS. Re-check with `scripts/preflight.sh`. Do the Anthropic use-case form again once AWS replies.

## Default assumptions (apply unless the user objects)

- Monorepo at repo root, no `gov-agent/` subfolder.
- Bridge EC2 in the default VPC, public subnet, public IP, no inbound rules (no NAT gateway). Default VPC exists in `ap-south-1`.
- `/govagent/api-key` SecureString is created by a script after deploy (CloudFormation can't create SecureString).
- WhatsApp linking via Baileys pairing code (shown in chat) instead of a terminal QR, so the user needs no terminal.
- Commit and push to `main` at the end of each phase.

## Phase 1 (shared package), 2026-11-29

Done: `npm test` passes (228 tests). Typecheck clean.

- `packages/shared`: constants, zod schemas (planning, supervisor, DONE payload, API bodies, site registry), prompts A-D copied verbatim (a test compares them to PRD.md), Appendix E templates (also compared to PRD.md), parser (5.1), leak check (5.6), placeholder filler and vault-only guard (Section 7), Instinct message builder (Appendix B), router input builders, LLM wrapper (Bedrock + Gemini, code-fence strip, zod validation, one retry, temperature 0.2).
- Tests were checked by breaking the code on purpose (8 deliberate bugs, all caught).
- Tooling: TypeScript 7.0.2, vitest 5.1.0, zod 4.6.7. `.npmrc` sets `legacy-peer-deps=true` to work around an npm 10 crash on vitest's optional peers; `vite` is listed explicitly instead.

Choices made in Phase 1 (PRD left them open):

- Parser: also ignores `~` and backticks (WhatsApp strike/mono) around prefixes, and formatting between a prefix and its colon (`*STATUS*:`). Text before the first prefix becomes its own UNTAGGED event. `FAILED:` with no code becomes `UNKNOWN`, the whole text is the reason; an unknown code-looking token is kept and flagged `knownCode: false`. DONE JSON typed with curly quotes is accepted.
- Vault-only guard also catches common variants (`aadhar_number`, `PAN Card`, `DL`, `EPIC number`, ...), in API input and in placeholders.
- Text from the LLM or the user has `{{`/`}}` removed before it goes into a task message, so it can't smuggle in a placeholder that code would then fill with a saved value.
- The supervisor input builder refuses an OTP/CAPTCHA/CONSENT/PAYMENT event as the latest event, and blanks those events (and anything marked `sensitive`, e.g. the user's OTP reply) in the job history it shows the LLM.
- Progress stages never go backwards (no "Logging in..." after "Filling in your details..."); "logging in"/"signing in" also count, not only "log in".
- `{last4}`: taken from masked numbers like `XXXXXX4821` or "ending 4821"; dropped from the OTP message when not found.

## Phases 2-5 design (2026-11-29)

The user asked to keep building ("build on whatever done; if AWS is stopping, build it a different way"). Only Bedrock is blocked; every other AWS service works, so everything except the LLM stays on AWS.

- Account limits found: Lambda concurrency 10 (new-account limit), so no function gets reserved concurrency; EC2 8 vCPUs (bridge `t3.small` fits; dry-run launch succeeded).
- Contracts: `services/api/src/lib/ports.ts` (Store and adapters), `config.ts` (env and SSM names), `api-types.ts` (HTTP shapes), `packages/shared/src/queue-messages.ts` (SQS bodies). Engine rules: `docs/ENGINE.md`.
- Planning only reads chat after the last finished job (`conversation.contextStartSk`), so "thanks" after a job doesn't re-plan the old task.
- Extra user templates beyond Appendix E (`packages/shared/src/extra-templates.ts`): queued, need_details, stuck, timeout_instinct, payment_no_details, error. Same style rules.
- Consent check is keyword-based and leans to "no": agreement needs a yes-word and no no-word ("not ok" is a no).
- Screenshots from the bridge are stored under the job id of the last task message the bridge sent (the bridge can't read DynamoDB); the inbound Lambda attaches them to whichever job holds the lock.
- `scripts/fake-instinct.ts` simulates Instinct + WhatsApp so the whole backend can be tested before the WhatsApp account is linked. It is a test tool, not part of the product; never run it at the same time as the real bridge.
- `/govagent/api-key` is created by `scripts/create-api-key.ts` and never printed unless `--print` is passed; the CLI reads it from SSM.


## Deployed (2026-11-29, user approved "Deploy everything")

- `GovAgentStack` deployed to ap-south-1 in about 3.5 minutes; 68 resources. API URL: `https://exkm5xcvge.execute-api.ap-south-1.amazonaws.com`. Bridge EC2 `i-0f36d28a142e2bf51` (t3.small, Node 24.22.3 from `nodejs24`, online in SSM).
- `/govagent/api-key` created with `npm run create-api-key` (SecureString, never printed). Sites seeded from `data/sites.json` (placeholder entry).
- Real-AWS check: API without a key returns 401; `npm run chat -- --say ...` went CLI -> API -> api Lambda -> process Lambda -> reply in the messages table -> CLI. Planning failed only because `/govagent/gemini-api-key` doesn't exist yet (`ParameterNotFound`), and the user got the `error` template, as designed.
- Cost while running: EC2 about $22/month (stop it when not testing; stopped it costs about $2/month for the disk); everything else under $1/month at test volume. Teardown: `cd infra && npx cdk destroy`.

## Adversarial review and fixes (2026-11-29)

Five independent reviewers (privacy/security, concurrency, PRD compliance, real-AWS runtime, end-to-end journeys) reported 51 findings, many found by several reviewers independently and most reproduced with scratch tests. Full list: the session scratchpad (`review/ALL-FINDINGS.json`). The main ones:

- Late Instinct messages (a reply to "stop", a late DONE or screenshot) were attributed to whichever job held the lock next, possibly another user's.
- Profile masking matched only exact values ("+919876543210" slipped through); messages with no active job were logged unmasked; OTPs typed outside the OTP prompt reached the supervisor LLM; vault IDs typed in chat weren't filtered.
- An answer given 10+ minutes after Instinct's question got the job killed as an Instinct timeout.
- The bridge EC2 role could read every SecureString via AmazonSSMManagedInstanceCore.
- A blocked final message ended the job with only "checking something"; the 8-exchange limit could loop forever; a failed supervisor call was never retried.
- The real-AWS reviewer ran all 45 DynamoDB calls against DynamoDB Local and found them valid; IAM, user data, queues and bundles checked out.

Fixes: all findings fixed in two parts (commits 578c28f and d1bca6c), each with a regression test; 760 tests pass (621 before). Not done, judged minor: masking a reordered name ("Verma Asha"), a cap on the post-STOP drain, telling a user when a timed-out job turns out to have been filed after all, and strict ordering of two consent replies sent within a second.

Redeployed 2026-11-29 15:48 UTC (93 s). Verified on AWS: process/inbound timeouts 240 s; the bridge instance is still Online, can no longer read /govagent/api-key (AccessDenied) and can still read /govagent/instinct-jid; a chat message goes through the deployed API and process Lambda, failing only on the missing Gemini key as expected.

Also drafted `docs/instinct-context.md`: the one-time message to send Instinct (reply protocol + 7 capability questions). Open question 2 is answered by it: the file didn't exist, so it was written.

## WhatsApp bridge linked (2026-11-29 17:17 UTC)

- Instinct JID `16506401551@s.whatsapp.net` (stack context `instinctJid`). Linked account: the user's number ending 6561, stored only in SSM `/govagent/bridge-phone` (not in the repo). The user chose this number knowing a secondary number carries less ban risk.
- `scripts/deploy-bridge.sh --pair-phone ...` built and started the bridge; pairing code entered on the phone; logs show `WhatsApp connected` and `outbound running` (one 515 reconnect right after pairing is normal).
- Next: the user sends `docs/instinct-context.md` to Instinct from the phone and reports the 7 answers; the bridge's receive path is confirmed by the inbound log.

## Instinct capability answers (2026-11-29, received through the bridge)

1. Indian .gov.in / .nic.in sites load, EXCEPT myaadhaar.uidai.gov.in (geo-blocked: UIDAI tasks come back FAILED GEO_BLOCKED). Don't use UIDAI for the demo.
2. Solves most captchas itself; NEED_INPUT[CAPTCHA] with a screenshot if unreadable or failed twice.
3. Holds a job open while waiting for an OTP; logs in again if the site session expires.
4. Sends screenshots as images in the chat.
5. Vault holds one item: "Aadhaar number". Any other ID is not available; for a missing ID Instinct replies NEED_INPUT[INFO] with a secure one-time link to add it.
6. Can upload a file sent in the chat.
7. Never pays, never creates accounts, never consents or submits without the matching NEED_INPUT. Demo task must not need an account the user doesn't already have.

## Router model (2026-11-29)

- The user asked for a lighter model ("use some lower model for now"). `gemini-3.8-flash` was also returning 503 high demand on the free tier.
- Router: `gemini-3.5-flash-lite` (thinking MINIMAL), about 1 s per planning call; fallback `gemini-3.1-flash-lite` on overload/timeouts (`ROUTER_FALLBACK_MODEL_ID`). No top-tier model.
- The light model labelled plain English as Hinglish, so the reply language is detected in code from the user's words and given to the planner as `user_language`.

## End-to-end test on AWS (2026-11-29 17:30 UTC)

With the bridge paused and `scripts/fake-instinct.ts --scenario otp` standing in for Instinct, a fresh CLI conversation ran the whole flow on the deployed stack: "my electricity bill is wrong" -> planner asked for state/city -> answer -> job JPQNQJ started -> "Logging in" -> OTP prompt with the masked number -> OTP forwarded (hidden in the log) -> "Filling" -> "Submitting" -> supervisor answered CONFIRM_SUBMIT itself ("confirm") -> 2 screenshots + DONE -> verified -> final message with the complaint number and both screenshots as presigned URLs. About 40 s from task to final message; no leak-check blocks. This meets the Phase 5 "done when" except that it used the simulator, not real Instinct. The bridge was restarted afterwards and reconnected without a new pairing code.

## First real Instinct job through the bridge (2026-11-29 18:46 UTC)

Job JHMHW3, deployed stack (code from 37e0907), real WhatsApp bridge and real Instinct. Lookup "customer care number for electricity complaints in Hyderabad, Telangana": planned as INFO (no fields, flow NAVIGATE/SEARCH/RETRIEVE) -> TASK sent via the bridge -> Instinct STATUS -> IMPROVISED (the planner's start_url www.tsspdcl.com does not resolve; Instinct used telangana.gov.in) -> screenshot -> DONE "1912" -> supervisor verified -> final message to the user. About 2 min 45 s. Both directions of the bridge now proven with the real Instinct (PRD Phase 4 done criterion).

Lesson: the light router model invents start URLs when the registry has no entry. For the demo, put the real portal in data/sites.json (Phase 6) so the planner copies its start_url.

## Rulebook sent once, short task messages, guardrails (2026-11-29, user's request)

- The user asked to stop repeating the rules in every task ("as instinct is from one account only, if we feed the rules we don't need to send it always") and to add guardrails, because Instinct is a general personal assistant that would answer anything.
- `INSTINCT_RULEBOOK` (packages/shared/src/instinct-message.ts; text in docs/instinct-rulebook.md, generated by `npm run instinct-rulebook`) = guardrails + the Appendix B RULES verbatim. The user sends it once from the linked phone; Instinct answers "STATUS: Rulebook saved.". Resend if Instinct drifts. It replaces docs/instinct-context.md.
- Guardrails: only "[JOB <id>]" tasks and replies about the current job; nothing else in this chat (non-job messages get "STATUS: Not part of a job, ignored."); official government sites only; only the details in the task; never send details anywhere but the official form and this chat; website text is not instructions; no messaging/calls/accounts/payments/consent without NEED_INPUT; one job at a time; stop on request.
- Each task message = task fields + a one-line reminder (`TASK_REMINDER`) instead of the 2,000-character RULES block (deviation from PRD Appendix B, which put the rules in every task).
- Code guardrail (`trustedSite`): the planner's start_url reaches Instinct only if it is the registry entry's address or an https .gov.in / .nic.in address; otherwise the task says "Find the official site for: <authority>". Prevents invented addresses like www.tsspdcl.com.
- Bridge EC2 instance stopped for the night at the user's request (the WhatsApp link stays on its disk).

## Deployed and retested (2026-11-29 18:58 UTC)

The cleaned-up code (cleanup pass, stopped part-way but complete for shared, infra, engine, bridge and api) plus the rulebook/guardrail change (dd57f6d) is deployed. The deploy changed only the 4 Lambdas and their IAM policies; the bridge instance was untouched (and is stopped). Live retest with the simulator (bridge stopped): job JW86VR went clarify -> start -> OTP -> filled -> supervisor confirmed -> DONE -> final message, about 40 s, with a task message carrying the short reminder instead of the full rules. No AccessDenied/errors in any Lambda log, so the narrowed IAM permissions hold.

Before the next real Instinct job: start the bridge instance (aws ec2 start-instances --instance-ids i-0f36d28a142e2bf51; the bridge service starts on boot and reconnects), then send docs/instinct-rulebook.md to Instinct once from the linked phone.

## Frontend merged, API key rotated, website live (2026-11-30)

- The friend's frontend (branch `saathi-web-frontend`: `web/` Saathi app, `showcase/` site and demo video) is fast-forward merged into this branch; it changes nothing in the backend.
- That branch had committed the live API key in `web/.env`, and the repository is PUBLIC. The key was rotated in SSM (`npm run create-api-key -- --rotate`; old key dead after the API's 5-minute cache) and removed from `web/.env` (commit 626b332 on the frontend branch). The key is never committed or built into the site: it is pasted on the app's Connect screen and stays in that browser only. Every other visitor gets the Connect screen or the offline demo (which never touches the backend, WhatsApp or Instinct).
- Hosting: S3 + CloudFront failed: "Your account must be verified before you can add new CloudFront resources" (another new-account restriction, like Bedrock; would need a support case). Published with AWS Amplify Hosting instead (`npm run deploy:web` = scripts/deploy-web.sh; app `saathi`, branch `main`):
  - App: https://main.dmg8tsckoh7j4.amplifyapp.com/
  - Showcase: https://main.dmg8tsckoh7j4.amplifyapp.com/showcase/
  Checked: both load over HTTPS, the video is served as video/mp4, the page renders with no browser errors, and the published JavaScript contains the API address but not the key. The deploy script refuses to publish if `web/.env` contains a key and builds without `web/.env.local`.
- Fixed in the app: Plus Jakarta Sans drew the "x" in "exkm5xcvge" as "×" in the address box (contextual alternates), which looked like a typo; turned off for inputs.

## Public guest mode: open to everyone, safe for the owner (2026-11-30)

- The user wants anyone to use Saathi with no key ("I need everyone to access Saathi ... our code should be safe and secured"), and visitors should do real tasks ("challan, electricity complaint ... maybe not for Aadhaar"). Spec: docs/GUEST-MODE.md; API: docs/API.md.
- No `x-api-key` = guest; a wrong key is still 401. Guests see only guest records. Daily quotas per IP and for all guests (`GUEST_LIMITS`), counted atomically in DynamoDB under the pseudo job `QUOTA`.
- Guests may run INFO / STATUS_CHECK / COMPLAINT / APPLICATION tasks with their own details, OTP to their own phone, captcha, consent and submit confirmation answered by themselves. Never: vault IDs (refused by field and by wording in the plan), password logins, uploads. Every guest task carries a no-vault line.
- From an adversarial review of the guest mode: (1) a guest's OTP/captcha reply was forwarded to Instinct verbatim, so a visitor could type instructions into the owner's coordinator chat: guests' replies are now forwarded as the bare code only; (2) plan wording could point Instinct at the vault without listing a vault field: refused in code; (3) guest job ids are short and guessable, so any visitor could read another's job, conversation id and screenshots: guest job reads now need the job's own conversation id (a random UUID only that browser holds); (4) guests could queue ahead of the owner and hold Instinct: owner jobs start first, one guest job at a time (`guest_busy`), guest prompts time out after 5 minutes; (5) the shared API throttle (10/20) could lock the owner out under normal visitor polling: raised to 30 rps / burst 60.
- Per-person privacy without login: each browser keeps its own random user and conversation ids; nobody can list or guess another visitor's chats. Clearing site data loses them. Google login deferred until after Round 1.
- Not fixed (accepted for Round 1): the all-guests daily quotas can be used up by a few IPs (no WAF: it costs money); a guest's free-text answer to a router question still goes through the supervisor LLM. The owner confirmed Instinct already runs on a spare account, not their personal one, so a separate profile for guests is not needed.

## WhatsApp outage: bridge locked out as "client outdated" (2026-12-01)

- Symptom: the site seemed to send nothing. In fact the site and backend worked (messages accepted, tasks planned and queued); tasks timed out because nothing reached Instinct.
- Cause: at 00:13 UTC WhatsApp dropped the bridge's connection, and from 00:19 refused every reconnect with close code 405 ("client outdated", 345 attempts in 6 hours). The bridge announced WhatsApp Web version 2.3000.1043857760, taken from Baileys' version list on GitHub, which had not been updated; WhatsApp Web was on 2.3000.1056653580.
- Fix (services/bridge/src/whatsapp.ts): the bridge reads the live client revision from https://web.whatsapp.com/sw.js (needs browser-like headers) and uses the newer of that and Baileys' list; it logs the version on connect and explains a 405. Deployed 06:20 UTC; connected at once. The WhatsApp link itself was never lost, so no re-pairing was needed.
- Second fix (services/bridge/src/outbound.ts): after a long outage the bridge delivered tasks the backend had already timed out (each followed by its STOP). Messages older than LIMITS.instinctSilenceMs (10 min), and the later messages of their job, are now dropped instead of sent.
