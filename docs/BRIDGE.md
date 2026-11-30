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
   The phone is the WhatsApp account to link: digits with country code, no `+`. The script stores it in SSM (see "Where the phone number is kept"), builds the bundle, checks it (`--selftest`), uploads it, installs and starts the service, waits 15 s and prints the service status, the pairing code and the last log lines. The instance must be running: a stopped instance is reported as "not online in SSM".
2. The output (or `scripts/bridge-logs.sh`) shows one line:
   ```
   PAIRING CODE: ABCD-1234 (WhatsApp > Linked devices > Link with phone number)
   ```
   Read the code from that line (whoever runs the command passes it to the phone owner).
3. On the phone: WhatsApp > Settings (or the ⋮ menu) > **Linked devices** > **Link a device** > **Link with phone number instead**, then type the code. The phone also gets a WhatsApp notification asking to confirm.
4. The log then shows, in this order:
   ```
   WARN WhatsApp connection closed; reconnecting {"status":515,"inMs":0}
   INFO WhatsApp connected {"me":"…3210@s.whatsapp.net"}
   INFO outbound running
   ```
   The 515 is normal: right after pairing WhatsApp asks every new device to reconnect once, and the bridge does so at once. On `WhatsApp connected` it deletes `pairing-code.txt`, so `scripts/bridge-logs.sh` shows no pairing code any more.

A code stays valid only while the bridge keeps that linking session open (a few minutes). Then the bridge gets a new code and logs a new `PAIRING CODE` line; always use the newest one from `scripts/bridge-logs.sh`. After 5 unused codes it stops (`PAIRING NOT COMPLETED`, exit code 2) so it does not keep sending notifications to the phone. Run `scripts/deploy-bridge.sh` again to get a new code.

### QR fallback

If `/govagent/bridge-phone` does not exist (or does not hold a phone number), the bridge prints a QR in its log instead (PRD Phase 4). The QR changes every 20 to 60 s, so watch it live:

```
aws ssm start-session --target <BridgeInstanceId> --region ap-south-1
sudo journalctl -u govagent-bridge -f
```

Scan it with WhatsApp > Linked devices > Link a device.

## What the bridge does

- **Outbound:** long-polls `govagent-outbound.fifo` one message at a time, only while WhatsApp is connected and the Instinct JID is known. Valid messages are sent as plain text to Instinct, at least 3 s apart (`MIN_SEND_GAP_MS` can only make this longer). The SQS message is deleted only after the send succeeded, which means the message was written to the WhatsApp connection (the bridge does not wait for a delivery receipt). If a send fails, the message comes back after the 60 s visibility timeout (after 5 failed attempts it goes to the DLQ). Invalid messages are deleted and logged.
- **Inbound:** forwards only Instinct's messages: text, image captions, images, and image files sent as documents. Images go to S3 under the job of the last message sent to Instinct (`jobs/UNASSIGNED/...` before the first one), then an `InboundMessage` goes to `govagent-inbound.fifo` (group `instinct`, deduplicated on the WhatsApp message id). Messages are handled in the order WhatsApp delivers them, including those that arrive while the bridge restarts. Messages older than 15 minutes are dropped (their job has already timed out).
- **Ignored:** own messages, groups, status updates, broadcasts, channels and every other chat. A linked device receives every chat of the account, so these messages do reach the bridge; it drops them without storing, forwarding or logging anything about them. They are only counted, by kind (`ignored WhatsApp messages` log line every 5 minutes). Video, audio, stickers and non-image documents from Instinct are not forwarded (a warning is logged).
- **Privacy:** message text is never logged in either direction (it can contain the user's details). Logs show job ids, message kinds, lengths and S3 keys. The linked number and Instinct's address appear masked (`…3210@s.whatsapp.net`); nobody else's address or name appears at all. What Baileys and its libraries want to log goes through a filter first: Baileys' own lines come out as `baileys: <text>` with at most the error's name and message, never the message, its sender or its key; console output from its libraries is cut down to its leading text; and addresses or long numbers inside such text are replaced by `[jid]` / `[number]`.

## Ban risk

Baileys is an unofficial WhatsApp Web client. WhatsApp can restrict or ban accounts that it sees as automated.

- **Use a secondary number if possible**, not anyone's main WhatsApp. If Instinct must be reached from a particular account, accept that this account carries the risk.
- The bridge keeps a low profile: it never shows as online, never sends typing or read indicators, downloads no chat history, generates no link previews, sends only to Instinct, one message at a time with a gap of 3 s or more.
- Keep volume small: no bulk sends, no messages to anyone else, and do not run two bridges on the same link (the second one gets `CONNECTION REPLACED` and stops).
- If WhatsApp refuses the account, the bridge logs `FORBIDDEN` and stops. Do not keep restarting it; check the phone.

## Redeploying and restarting

Run `scripts/deploy-bridge.sh` again (no arguments needed once linked). It replaces the bundle, the env file and the unit, and restarts the service.

The WhatsApp link survives restarts, redeploys and stopping the instance: it lives in `auth_info/` on the instance disk. After a restart the bridge logs `WhatsApp connected` again without asking for a pairing code. Messages for Instinct wait in the queue while it is down; Instinct's replies from that time are delivered when it reconnects (those older than 15 minutes are dropped).

## Stopping the instance to save cost

The instance costs about $22 a month running and about $2 a month stopped (its disk). Stop it when not testing; the instance id is the stack output `BridgeInstanceId`.

```
aws ec2 stop-instances  --region ap-south-1 --instance-ids <BridgeInstanceId>
aws ec2 start-instances --region ap-south-1 --instance-ids <BridgeInstanceId>
```

After a start the service comes up by itself and reconnects with the stored link, usually within a minute or two; check with `scripts/bridge-logs.sh`. While it is stopped, jobs started from the chat get no answer and time out after 10 minutes, and their messages stay in the outbound queue (for up to 4 days): at the next start the bridge sends each old task, followed by its "Please stop this job." message. If the instance stays stopped for weeks, WhatsApp may remove the linked device; the bridge then logs `LOGGED OUT` and has to be linked again.

## Logs

```
scripts/bridge-logs.sh            # status, pairing code (if any), last 200 log lines
scripts/bridge-logs.sh --lines 50
```

| Line | Meaning |
|---|---|
| `PAIRING CODE: XXXX-XXXX (...)` | Waiting to be linked; give this code to the user. |
| `NOT LINKED: requesting a pairing code ...` / `NOT LINKED and no phone in SSM ...` | No WhatsApp link yet: a pairing code (or a QR) follows. |
| `WhatsApp connected {"me":"…3210@s.whatsapp.net"}` | Linked and online, as the number ending in those digits. |
| `INSTINCT JID NOT SET` / `INVALID` | Fix `/govagent/instinct-jid` (stack context `instinctJid`). |
| `outbound paused {"reason":...}` / `outbound running` | Sending stopped or resumed (disconnected, or no JID). |
| `sent to Instinct {"jobId":...}` | One outbound message handed to WhatsApp. |
| `forwarded from Instinct` / `screenshot stored` | One Instinct message passed to the backend. |
| `ignored WhatsApp messages (not forwarded) {"other_chat":3,...}` | How many messages were dropped in the last 5 minutes, by kind. |
| `WhatsApp connection closed; reconnecting {"status":...}` | Status 515 right after pairing: normal, it reconnects at once. Anything else: a network hiccup; it reconnects with backoff (2 s up to 60 s). |
| `baileys: ...` / `console.warn: ...` (also `.info`, `.error`) | A line from the WhatsApp library itself, reduced to its text. Usually harmless (for example a message from another chat that could not be decrypted). |
| `unhandled rejection` / `FATAL {...}` | An unexpected error. After `FATAL` the service exits and systemd restarts it in 10 s. |
| `LOGGED OUT: link the device again` | The link was removed on the phone. See below. Exit code 2. |
| `CONNECTION REPLACED` / `FORBIDDEN` / `PAIRING NOT COMPLETED` | Stopped, needs the operator. Exit code 2. |

Exit code 2 means "needs the operator": systemd does not restart it (`RestartPreventExitStatus=2`). Any other crash restarts after 10 s.

## Unlinking and re-linking

- **Unlink:** on the phone, WhatsApp > Settings (or the ⋮ menu) > Linked devices > tap the device ("Chrome (Ubuntu)") > Log out. The bridge logs `LOGGED OUT: link the device again` and stops (exit code 2). This is the only way to end the link: stopping the bridge or the instance does not.
- **Re-link** (after a logout, or to switch to another phone number):
  ```
  scripts/deploy-bridge.sh --reset-auth --pair-phone 91XXXXXXXXXX
  ```
  `--reset-auth` stops the service and moves the old credentials aside (`/var/lib/govagent-bridge/auth_info.reset-<time>`, kept on the instance) so the bridge pairs from scratch. Without it, a logged-out link just logs `LOGGED OUT` again. It does not unlink anything on WhatsApp's side: when switching numbers, log the old device out on the old phone as well.
- **Stop the bridge** without unlinking:
  ```
  aws ssm send-command --region ap-south-1 --instance-ids <BridgeInstanceId> \
    --document-name AWS-RunShellScript --parameters 'commands=["systemctl disable --now govagent-bridge"]'
  ```
  `scripts/deploy-bridge.sh` enables and starts it again. Stopping the EC2 instance also stops it, and it starts again with the instance.

## Where the phone number is kept

- `--pair-phone` writes the number to the SSM String parameter `/govagent/bridge-phone` (region `ap-south-1`). It is not in the repo, not in the env file and not in the stack: `cdk destroy` leaves it behind.
- The bridge reads it only while it is not linked, to ask WhatsApp for a pairing code. Logs and `pairing-code.txt` show its last 4 digits only.
- Once linked it is no longer needed. To remove it:
  ```
  aws ssm delete-parameter --region ap-south-1 --name /govagent/bridge-phone
  ```
  A later re-link then needs `--pair-phone` again (without it the bridge falls back to the QR).
- The link itself (WhatsApp's keys for this device) is in `/var/lib/govagent-bridge/auth_info/` on the instance's encrypted disk, readable only by the `govagent` user and root.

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
| `BAILEYS_LOG_LEVEL` | `warn` | Not written by the deploy script. How many of Baileys' own lines are shown (`trace`, `debug`, `info`, `warn`, `error`, `silent`); at every level only their text is. An unknown value counts as `warn`. |

Check a bundle without starting anything: `node bridge.mjs --selftest` prints `selftest ok`.
