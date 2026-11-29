#!/usr/bin/env bash
# Shows the WhatsApp bridge's service status, the current pairing code (while
# it waits to be linked) and its recent log lines, by running read-only
# commands on the bridge instance through SSM Run Command.
#
# Usage: scripts/bridge-logs.sh [--lines N]   (default 200, at most 2000)
set -euo pipefail
export AWS_PAGER=""

STACK="GovAgentStack"
# Not LINES: in a terminal, bash resets that to the window height after running a command.
LOG_LINES=200
while [ $# -gt 0 ]; do
  case "$1" in
    --lines)
      [ $# -ge 2 ] || { echo "--lines needs a number" >&2; exit 64; }
      LOG_LINES="$2"; shift 2;;
    -h|--help) sed -n '6p' "$0" | sed 's/^# //'; exit 0;;
    *) echo "unknown argument: $1" >&2; exit 64;;
  esac
done
if ! [[ "$LOG_LINES" =~ ^[0-9]{1,4}$ ]] || [ "$LOG_LINES" -lt 1 ] || [ "$LOG_LINES" -gt 2000 ]; then
  echo "--lines must be a number from 1 to 2000" >&2
  exit 64
fi

REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-ap-south-1}}"
INSTANCE_ID=$(aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='BridgeInstanceId'].OutputValue | [0]" --output text)
if [ -z "$INSTANCE_ID" ] || [ "$INSTANCE_ID" = "None" ]; then
  echo "no BridgeInstanceId output on $STACK (deployed with createBridge=false?)" >&2
  exit 1
fi

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

# SSM returns at most 24,000 characters of output, and journalctl prints the
# oldest line first, so the log is cut from the top to keep the newest lines.
{
  printf 'LOG_LINES=%q\n' "$LOG_LINES"
  cat <<'REMOTE'
echo "== service"
systemctl --no-pager status govagent-bridge -n 0 || true
if [ -f /var/lib/govagent-bridge/pairing-code.txt ]; then
  echo "== pairing code (enter it on the phone: WhatsApp > Linked devices > Link with phone number)"
  cat /var/lib/govagent-bridge/pairing-code.txt
fi
echo "== last $LOG_LINES log lines"
out=$(journalctl -u govagent-bridge -n "$LOG_LINES" --no-pager -o short-iso 2>&1 || true)
if [ "${#out}" -gt 20000 ]; then
  echo "(older lines cut to fit the SSM output limit; use --lines to ask for fewer)"
fi
printf '%s\n' "$out" | tail -c 20000
REMOTE
} > "$WORK/remote.sh"

B64=$(base64 < "$WORK/remote.sh" | tr -d '\n')
REMOTE_CMD="f=\$(mktemp) && echo $B64 | base64 -d > \"\$f\" && bash \"\$f\"; rc=\$?; rm -f \"\$f\"; exit \$rc"
node -e 'process.stdout.write(JSON.stringify({ commands: [process.argv[1]], executionTimeout: ["120"] }))' \
  "$REMOTE_CMD" > "$WORK/params.json"

CMD_ID=$(aws ssm send-command --region "$REGION" --instance-ids "$INSTANCE_ID" \
  --document-name AWS-RunShellScript --comment "govagent bridge logs" \
  --parameters "file://$WORK/params.json" --query Command.CommandId --output text)

STATUS=Pending
for _ in $(seq 1 40); do
  STATUS=$(aws ssm get-command-invocation --region "$REGION" --command-id "$CMD_ID" \
    --instance-id "$INSTANCE_ID" --query Status --output text 2>/dev/null || echo Pending)
  case "$STATUS" in Pending|InProgress|Delayed) sleep 3;; *) break;; esac
done
aws ssm get-command-invocation --region "$REGION" --command-id "$CMD_ID" --instance-id "$INSTANCE_ID" \
  --output json > "$WORK/result.json" || true
node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8") || "{}");
         if (r.StandardOutputContent) process.stdout.write(r.StandardOutputContent + "\n");
         if (r.StandardErrorContent) process.stdout.write("-- stderr --\n" + r.StandardErrorContent + "\n");' \
  "$WORK/result.json"
[ "$STATUS" = "Success" ] || { echo "== Remote command status: $STATUS" >&2; exit 1; }
