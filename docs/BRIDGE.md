# WhatsApp bridge

The bridge is a small Node service (`services/bridge`, built into one file `bridge.mjs`) on the bridge EC2 instance. It links to a WhatsApp account as a **linked device** using Baileys and passes messages between the backend and Instinct:

```
govagent-outbound.fifo ──► bridge ──► WhatsApp ──► Instinct
govagent-inbound.fifo  ◄── bridge ◄── WhatsApp ◄── Instinct   (images → S3 jobs/<jobId>/<ulid>.<ext>)
```

It runs as the systemd unit `govagent-bridge` (user `govagent`). Its only state is `/var/lib/govagent-bridge/`: the WhatsApp credentials in `auth_info/`, `pairing-code.txt` while it waits to be linked, and `last-job-id`. The instance has no inbound ports; everything below goes through SSM.

## Before you start

- The stack is deployed (`GovAgentStack`, with the bridge instance).
- Instinct's number is set: `/govagent/instinct-jid` is managed by the stack, so deploy it with `-c instinctJid=91XXXXXXXXXX@s.whatsapp.net` (just the digits with country code also works). While it is `not-set`, the bridge sends nothing, forwards nothing, and logs `INSTINCT JID NOT SET` every minute. The bridge re-reads it every 60 s, so no restart is needed after changing it.
- The phone with the WhatsApp account that is registered on Instinct is ready. See "Ban risk" first.

## Linking with a pairing code (default)

1. The operator runs:
   ```
   scripts/deploy-bridge.sh --pair-phone 91XXXXXXXXXX
   ```
   The phone is the WhatsApp account to link: digits with country code, no `+`. It is stored in SSM `/govagent/bridge-phone`. The script builds the bundle, checks it (`--selftest`), uploads it, installs and starts the service, and prints its first log lines.
2. The output (or `scripts/bridge-logs.sh`) shows one line:
   ```
   PAIRING CODE: ABCD-1234 (WhatsApp > Linked devices > Link with phone number)
   ```
   The operator (Claude) shows this code to the user here in chat.
3. On the phone: WhatsApp > Settings (or the ⋮ menu) > **Linked devices** > **Link a device** > **Link with phone number instead**, then type the code. The phone also gets a WhatsApp notification asking to confirm.
4. The bridge logs `WhatsApp connected` and deletes `pairing-code.txt`. `scripts/bridge-logs.sh` then shows no pairing code.

A code stays valid only while the bridge keeps that linking session open (a few minutes). Then the bridge gets a new code and logs a new `PAIRING CODE` line; always use the newest one from `scripts/bridge-logs.sh`. After 5 unused codes it stops (`PAIRING NOT COMPLETED`, exit code 2) so it does not keep sending notifications to the phone. Run `scripts/deploy-bridge.sh` again to get a new code.

### QR fallback

If `/govagent/bridge-phone` does not exist, the bridge prints a QR in its log instead (PRD Phase 4). The QR changes every 20 s, so watch it live:

```
aws ssm start-session --target <BridgeInstanceId> --region ap-south-1
sudo journalctl -u govagent-bridge -f
```

Scan it with WhatsApp > Linked devices > Link a device.

## What the bridge does

- **Outbound:** long-polls `govagent-outbound.fifo` one message at a time, only while WhatsApp is connected and the Instinct JID is known. Valid messages are sent as plain text to Instinct, at least 3 s apart (`MIN_SEND_GAP_MS` can only make this longer). The SQS message is deleted only after WhatsApp accepted it. If a send fails, the message comes back after the 60 s visibility timeout (after 5 failed attempts it goes to the DLQ). Invalid messages are deleted and logged.
- **Inbound:** forwards only Instinct's messages: text, image captions, images, and image files sent as documents. Images go to S3 under the job of the last message sent to Instinct (`jobs/UNASSIGNED/...` before the first one), then an `InboundMessage` goes to `govagent-inbound.fifo` (group `instinct`, deduplicated on the WhatsApp message id). Messages are handled in the order WhatsApp delivers them, including those that arrive while the bridge restarts. Messages older than 15 minutes are dropped (their job has already timed out).
- **Ignored:** own messages, groups, status updates, broadcasts, channels and every other chat. They are only counted (`ignored WhatsApp messages` log line every 5 minutes). Video, audio, stickers and non-image documents from Instinct are not forwarded (a warning is logged).
- **Privacy:** message text is never logged in either direction (it can contain the user's details). Logs show job ids, message kinds, lengths and S3 keys. Phone numbers and JIDs appear masked (`…3210@s.whatsapp.net`).

## Ban risk

Baileys is an unofficial WhatsApp Web client. WhatsApp can restrict or ban accounts that it sees as automated.

- **Use a secondary number if possible**, not anyone's main WhatsApp. If Instinct must be reached from a particular account, accept that this account carries the risk.
- The bridge keeps a low profile: it never shows as online, never sends typing or read indicators, downloads no chat history, generates no link previews, sends only to Instinct, one message at a time with a gap of 3 s or more.
- Keep volume small: no bulk sends, no messages to anyone else, and do not run two bridges on the same link (the second one gets `CONNECTION REPLACED` and stops).
- If WhatsApp refuses the account, the bridge logs `FORBIDDEN` and stops. Do not keep restarting it; check the phone.

## Redeploying

Run `scripts/deploy-bridge.sh` again (no arguments needed once linked). It replaces the bundle, the env file and the unit, and restarts the service. The WhatsApp link survives redeploys (it lives in `auth_info/`). Messages sent to the bridge during the restart wait in the queue; Instinct's replies during the restart are delivered when it reconnects.

## Logs

```
scripts/bridge-logs.sh            # status, pairing code (if any), last 200 log lines
scripts/bridge-logs.sh --lines 50
```

| Line | Meaning |
|---|---|
| `PAIRING CODE: XXXX-XXXX (...)` | Waiting to be linked; give this code to the user. |
| `WhatsApp connected` | Linked and online. |
| `INSTINCT JID NOT SET` / `INVALID` | Fix `/govagent/instinct-jid` (stack context `instinctJid`). |
| `outbound paused {"reason":...}` / `outbound running` | Sending stopped or resumed (disconnected, or no JID). |
| `sent to Instinct {"jobId":...}` | One outbound message delivered to WhatsApp. |
| `forwarded from Instinct` / `screenshot stored` | One Instinct message passed to the backend. |
| `WhatsApp connection closed; reconnecting` | Normal network hiccup; it reconnects with backoff (2 s up to 60 s). |
| `LOGGED OUT: link the device again` | The link was removed on the phone. See below. Exit code 2. |
| `CONNECTION REPLACED` / `FORBIDDEN` / `PAIRING NOT COMPLETED` | Stopped, needs the operator. Exit code 2. |

Exit code 2 means "needs the operator": systemd does not restart it (`RestartPreventExitStatus=2`). Any other crash restarts after 10 s.

## Unlinking and re-linking

- **Unlink:** on the phone, WhatsApp > Linked devices > tap the device ("Chrome (Ubuntu)") > Log out. The bridge logs `LOGGED OUT: link the device again` and stops.
- **Re-link** (after a logout, or to switch to another phone number):
  ```
  scripts/deploy-bridge.sh --reset-auth --pair-phone 91XXXXXXXXXX
  ```
  `--reset-auth` moves the old credentials aside (`auth_info.reset-<time>`) so the bridge pairs from scratch. Without it, a logged-out link just logs `LOGGED OUT` again.
- **Stop the bridge** without unlinking:
  ```
  aws ssm send-command --region ap-south-1 --instance-ids <BridgeInstanceId> \
    --document-name AWS-RunShellScript --parameters 'commands=["systemctl disable --now govagent-bridge"]'
  ```
  `scripts/deploy-bridge.sh` enables and starts it again. Stopping the EC2 instance also stops it, and it starts again with the instance.

## Configuration

Written to `/etc/govagent-bridge.env` by `scripts/deploy-bridge.sh` from the stack outputs. No secrets: AWS access comes from the instance role.

| Variable | Default | |
|---|---|---|
| `OUTBOUND_QUEUE_URL`, `INBOUND_QUEUE_URL`, `SCREENSHOT_BUCKET` | (required) | From the stack outputs. |
| `AWS_REGION` | `ap-south-1` | |
| `INSTINCT_JID_PARAM` | `/govagent/instinct-jid` | SSM String, re-read every 60 s. |
| `PAIR_PHONE_PARAM` | `/govagent/bridge-phone` | SSM String, read when not linked. |
| `AUTH_DIR` | `/var/lib/govagent-bridge/auth_info` | `pairing-code.txt` and `last-job-id` sit next to it. |
| `MIN_SEND_GAP_MS` | `3000` | Values below 3000 are raised to 3000. |
| `BAILEYS_LOG_LEVEL` | `warn` | Baileys' own log level; keep `warn` in normal use. |

Check a bundle without starting anything: `node bridge.mjs --selftest` prints `selftest ok`.
