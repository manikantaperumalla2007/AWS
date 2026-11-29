# Decisions and status

Running log of answers and decisions for the build described in `PRD.md`.

## Status (before Phase 0)

- AWS account: regular account, billed in INR by Amazon Web Services India Private Limited (AISPL). Payment: UPI AutoPay, enabled.
- IAM user `govagent-deployer` created with `AdministratorAccess`; access key created (CLI use case). The key lives only in the cloud environment settings, never in the repo or chat.
- Environment variables expected in the session: `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_DEFAULT_REGION=ap-south-1`.
- Hackathon: AWS hackathon (IIT Bombay). Credits may come as a promo code; not located or redeemed yet. Keep everything on AWS.
- Account plan: may still be the Free plan. Phase 0 must check whether Claude on Bedrock works on this account (Free plan and AISPL can both restrict it). Fallback: Amazon Nova, allowed by PRD Section 2.
- The AWS CLI is not installed in the container; install it (or use the AWS SDK) in Phase 0.

## Open questions for the user

1. Deadline: PRD says Round 1 is due 30 November. Confirm the date and what the submission needs.
2. Instinct: WhatsApp number; is the Instinct-registered WhatsApp account safe to link with Baileys (ban risk, so a secondary number is better); is `instinct-context.md` available or should it be written?
3. Saving details given in chat to the profile. Proposed (a): the planner returns extracted field values and code saves them. Alternative (b): only via `PUT /profile` or a CLI `/set` command.
4. Leak check: match prefixes and codes as uppercase whole words, and `Instinct`/`router`/`JSON` as whole words, to avoid blocking normal text. Pending approval.
5. Queues: make inbound FIFO too (stops two Instinct messages updating one job at the same time); use a unique dedup ID per outbound message instead of content-based dedup. Pending approval.
6. Email for the $25/month budget alert.
7. Demo portal details (needed by Phase 6; earlier is better).

## Default assumptions (apply unless the user objects)

- Monorepo at repo root, no `gov-agent/` subfolder.
- Bedrock: `apac.` Claude Sonnet inference profile, falling back to `global.`, then Amazon Nova.
- Bridge EC2 in the default VPC, public subnet, public IP, no inbound rules (no NAT gateway).
- `/govagent/api-key` SecureString is created by a script after deploy (CloudFormation can't create SecureString).
- WhatsApp linking via Baileys pairing code (shown in chat) instead of a terminal QR, so the user needs no terminal.
- Commit and push to `claude/compassionate-shannon-ndu6cr` at the end of each phase.
