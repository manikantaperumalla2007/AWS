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
- Proposed, pending the user's OK: a temporary stand-in LLM (Google Gemini free tier, key in SSM SecureString `/govagent/gemini-api-key`) behind a provider switch, so the agent works before Bedrock is unlocked. Everything else stays on AWS. Switch back to Bedrock by config only.
- Credit activities: the account can earn another 100 USD (six console tutorials, 20 USD each, offer expires 2027-05-29). Do them through the console links; delete what each tutorial creates. The Bedrock playground one needs Bedrock unlocked first.

## Changes to PRD defaults (from Phase 0)

- **Router model:** the `apac.` Claude Sonnet default no longer exists. New order: `in.anthropic.claude-sonnet-5` (stays in India, regional price about 10% above global), then `global.anthropic.claude-sonnet-5-5`, then `apac.amazon.nova-pro-v1:0`. **User chose `in.anthropic.claude-sonnet-5`** as `ROUTER_MODEL_ID`, pending a successful test call. List price (USD per million tokens): Sonnet 5 / 5.5 global 2 in, 10 out; India regional 2.2 in, 11 out.
- **Lambda runtime:** PRD says Node.js 20, but `nodejs20.x` is no longer a supported Lambda runtime. Use `nodejs24.x` (supported until April 2028) for Lambdas and Node 24 on the bridge EC2. Local tooling on Node 22 is fine.

## Open questions for the user

1. Deadline: PRD says Round 1 is due 30 November (tomorrow). Confirm the date, what the submission needs (working demo, video, slides?), and whether the hackathon requires Bedrock specifically.
2. Instinct: WhatsApp number; is the Instinct-registered WhatsApp account safe to link with Baileys (ban risk, so a secondary number is better); is `instinct-context.md` available or should it be written?
3. Saving details given in chat to the profile. Proposed (a): the planner returns extracted field values and code saves them. Alternative (b): only via `PUT /profile` or a CLI `/set` command.
4. Leak check: match prefixes and codes as uppercase whole words, and `Instinct`/`router`/`JSON` as whole words, to avoid blocking normal text. Pending approval.
5. Queues: make inbound FIFO too (stops two Instinct messages updating one job at the same time); use a unique dedup ID per outbound message instead of content-based dedup. Pending approval.
6. $25/month budget alert: user skipped it for now. Revisit before Phase 2 deploys anything that runs all the time (EC2).
7. Demo portal details (needed by Phase 6; earlier is better).
8. Bedrock: support case opened (see the Bedrock unblock log); waiting on AWS. Re-check with `scripts/preflight.sh`. Do the Anthropic use-case form again once AWS replies. 

## Default assumptions (apply unless the user objects)

- Monorepo at repo root, no `gov-agent/` subfolder.
- Bridge EC2 in the default VPC, public subnet, public IP, no inbound rules (no NAT gateway). Default VPC exists in `ap-south-1`.
- `/govagent/api-key` SecureString is created by a script after deploy (CloudFormation can't create SecureString).
- WhatsApp linking via Baileys pairing code (shown in chat) instead of a terminal QR, so the user needs no terminal.
- Commit and push to `claude/laughing-thompson-wmoibh` (this session's branch) at the end of each phase.
