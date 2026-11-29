# Dev scripts

Run from the repo root with AWS credentials for the account (region `ap-south-1`). Each script finds the deployed resources from the `GovAgentStack` CloudFormation outputs; you never paste URLs or keys.

| Command | What it does | Touches AWS |
|---|---|---|
| `npm run create-api-key` | Creates SSM SecureString `/govagent/api-key` | writes SSM |
| `npm run seed-sites` | Loads `data/sites.json` into `govagent-sites` | writes DynamoDB |
| `npm run chat` | CLI chat client (stands in for the UI) | calls the API |
| `npm run watch-job -- <jobId>` | Live job log for the demo screen | calls the API |
| `npm run fake-instinct -- --scenario <name>` | Simulates Instinct + the WhatsApp bridge | reads/writes SQS, writes S3 |
| `scripts/preflight.sh` | Account, tool and deployment checks | read-only (plus one tiny Bedrock call per candidate model) |

Pass script options after `--`, e.g. `npm run chat -- --new`.

## One-time setup

1. After `cdk deploy`: `npm run create-api-key`. It does nothing if the key already exists; `--rotate` replaces it. The value is never printed unless you pass `--print`. To see it: Systems Manager > Parameter Store > `/govagent/api-key` > Show decrypted value.
2. `npm run seed-sites` (`--dry-run` only validates the file). Re-run after editing `data/sites.json`; logged improvisations are kept.
3. `cp .env.local.example .env.local` and edit the dummy profile. Dummy data only, and never ID numbers (Aadhaar, PAN, ...): those stay in Instinct's vault.

## chat

```
npm run chat                                              # interactive
npm run chat -- --say "my electricity bill is wrong" --wait 90
npm run chat -- --say "123456" --wait 120                 # answer an OTP request
npm run chat -- --wait 60                                 # only listen for replies
npm run chat -- --new --profile-file ./other.env          # fresh user from another profile file
```

- First run creates a user from the `PROFILE_*` variables (`PROFILE_CONSUMER_NUMBER` becomes `consumer_number`) and a conversation. Both are remembered in `.govagent-session.json` at the repo root, so later runs continue the same conversation. Editing `.env.local` updates the stored profile on the next run. `--new` starts over.
- Replies are printed with their job id and screenshot links (presigned, valid 1 hour).
- `--say` (repeatable) sends each message and waits up to `--wait` seconds (default 60) for the answer. It stops early only once a reply to that message has been printed and the conversation's latest job has ended (DONE / FAILED / ABORTED) or is waiting for you (WAITING_USER), or there is no job (a question or an error from planning), and then 5 s have passed with nothing new. It checks `GET /jobs/{id}` on each poll for this: a job's replies come with long silent gaps (LLM calls, the website agent's pace), so silence alone would quit before the final message and its screenshot links. Give `--wait` enough time for the whole job (e.g. 120 for the OTP step). `--wait` alone (no `--say`) just listens and stops 5 s after the last reply. Replies that arrive between runs are printed at the start of the next run, so a multi-step job can be driven by several short runs. Exit code 0 unless a request fails.
- REPL commands: `/set <field> <value>`, `/unset <field>`, `/job` (latest job's status), `/events` (its log), `/new` (new conversation), `/help`, `/quit`.

## watch-job

```
npm run watch-job -- J7K2Q9            # follow until the job ends
npm run watch-job -- J7K2Q9 --once     # print the log so far and exit
```

One line per event, `HH:MM:SS  from  KIND  text  meta`, plus job status changes. Colours are off with `NO_COLOR=1` or when output isn't a terminal. Events never contain filled messages or OTPs.

## fake-instinct (simulator)

Stands in for Instinct and the WhatsApp bridge so the whole backend can be tested before WhatsApp is linked. **Never run it while the real bridge is running**: both read `govagent-outbound.fifo` and would split the messages between them. Stop the bridge first.

```
npm run fake-instinct -- --scenario otp
npm run fake-instinct -- --scenario lookup --once --timeout 600
npm run fake-instinct -- --scenario timeout --late --late-delay 20
```

| Scenario | What it does after the task arrives |
|---|---|
| `lookup` (default) | STATUS, DONE, then 1 screenshot (tests waiting for screenshots) |
| `otp` | STATUS, STATUS, `NEED_INPUT[OTP]` (number ending 4821); after the OTP: STATUS, `NEED_INPUT[CONFIRM_SUBMIT]` with masked details; after "confirm": 2 screenshots and DONE with a `SIM-...` reference |
| `choice` | `NEED_INPUT[CHOICE]` first, then the confirm step as in `otp` |
| `fail` | `FAILED: SITE_DOWN`, and again if asked to retry |
| `captcha` | `NEED_INPUT[CAPTCHA]` then the captcha image; after the answer: screenshot and DONE |
| `timeout` | STATUS, then silence until the backend gives up (its 10-minute silence timeout) and sends a STOP. With `--late`, a DONE and a screenshot for the stopped job still arrive `--late-delay` seconds (default 20) after the STOP reply, to exercise the late-message and drain paths; the simulator reads nothing else meanwhile |

Replies go 1-3 s apart. A STOP message is answered with `STATUS: Stopped as you asked.`, as real Instinct will (every reply starts with a prefix), and ends the job; that reply reaches the backend after it has let go of the job. Messages after a STOP get no reply; messages after DONE/FAILED get the same DONE/FAILED again. `--late` only works with `--scenario timeout`; with `--once`, give `--timeout` more than the backend's 10 minutes (e.g. 900). `--once` handles one job (answering follow-ups for 45 s after it ends), then exits; `--timeout <s>` stops it. Every line starts with `SIMULATOR`; it prints the kind, job id and length of what it receives, never the text (it holds profile values). Restarting it mid-job loses that job's state: start a new job.

Typical end-to-end run, in three terminals: `npm run fake-instinct -- --scenario otp`; `npm run chat` and describe the problem (e.g. "my electricity bill is wrong", then answer any question and the OTP request with any digits); `npm run watch-job -- <jobId>` with the job id shown next to the replies.

## preflight

`scripts/preflight.sh` (bash, read-only, never prints credentials or secret values). Besides the Phase 0 checks (tools, credentials, region, Bedrock, CDK bootstrap, budgets) it checks the deployment:

- `GovAgentStack` exists and its status is `*_COMPLETE` (missing, `ROLLBACK_COMPLETE` or `*_FAILED` is a failure).
- Prints `ROUTER_PROVIDER` and `ROUTER_MODEL_ID` from the plain parameters `/govagent/router-provider` and `/govagent/router-model-id`.
- `/govagent/api-key` and `/govagent/gemini-api-key` exist as SecureStrings, checked by name and type with `describe-parameters` (values are never fetched). A missing API key is a failure (`npm run create-api-key`); a missing Gemini key is a failure while `ROUTER_PROVIDER=gemini`, since every planning call then fails (create it in the console: Systems Manager > Parameter Store > Create parameter, SecureString), and only a warning with Bedrock.

Exit code 1 if any check failed.

## Overrides

Every stack output can be overridden with an env var (also read from `.env.local`): `GOVAGENT_API_URL`, `GOVAGENT_OUTBOUND_QUEUE_URL`, `GOVAGENT_INBOUND_QUEUE_URL`, `GOVAGENT_SCREENSHOT_BUCKET_NAME`, `GOVAGENT_<TABLE>_TABLE_NAME` (e.g. `GOVAGENT_SITES_TABLE_NAME`), `GOVAGENT_REGION`. `GOVAGENT_API_KEY` skips the SSM read.

## Tests

`npx vitest run scripts/test` (no AWS calls: env parsing, PNG encoder, simulator state machine, log formatting, API client, site validation, the chat wait rule, and `preflight.sh` run against a fake `aws` on `PATH`). Typecheck: `npx tsc -p tsconfig.json`.
