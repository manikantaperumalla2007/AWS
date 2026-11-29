#!/usr/bin/env bash
# Builds the WhatsApp bridge (services/bridge) and (re)starts it on the bridge
# EC2 instance through SSM Run Command. Run by the operator from the repo root
# checkout (needs AWS credentials, Node and installed node_modules).
# Writes no secrets and prints none.
#
# Usage: scripts/deploy-bridge.sh [--pair-phone <digits>] [--reset-auth]
#   --pair-phone 919876543210  first store the phone of the WhatsApp account to link
#                              (digits with country code, no +) in SSM /govagent/bridge-phone;
#                              while not linked, the bridge then shows a pairing code
#                              instead of a QR
#   --reset-auth               forget the current WhatsApp link (moves auth_info aside)
#                              before starting; needed after "LOGGED OUT"
set -euo pipefail
export AWS_PAGER=""

STACK="GovAgentStack"
PAIR_PARAM="/govagent/bridge-phone"
JID_PARAM="/govagent/instinct-jid"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ESBUILD="$ROOT/node_modules/.bin/esbuild"
UNIT_FILE="$ROOT/services/bridge/deploy/govagent-bridge.service"
PAIR_PHONE=""
RESET_AUTH=0

usage() { sed -n '7,13p' "$0" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --pair-phone)
      [ $# -ge 2 ] || { usage >&2; exit 64; }
      PAIR_PHONE="$2"; shift 2;;
    --reset-auth) RESET_AUTH=1; shift;;
    -h|--help) usage; exit 0;;
    *) echo "unknown argument: $1" >&2; usage >&2; exit 64;;
  esac
done
if [ -n "$PAIR_PHONE" ] && ! [[ "$PAIR_PHONE" =~ ^[0-9]{8,15}$ ]]; then
  echo "--pair-phone needs digits with country code and no + (e.g. 919876543210)" >&2
  exit 64
fi
[ -x "$ESBUILD" ] || { echo "esbuild not found: run 'npm ci' in $ROOT first" >&2; exit 1; }

REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-ap-south-1}}"

echo "== Reading $STACK outputs ($REGION)"
OUTPUTS_JSON=$(aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" \
  --query 'Stacks[0].Outputs' --output json)
output() {
  node -e 'const o = (JSON.parse(process.argv[1]) || []).find((x) => x.OutputKey === process.argv[2]);
           process.stdout.write(o ? String(o.OutputValue) : "");' "$OUTPUTS_JSON" "$1"
}
INSTANCE_ID=$(output BridgeInstanceId)
BUCKET=$(output ScreenshotBucketName)
OUTBOUND_URL=$(output OutboundQueueUrl)
INBOUND_URL=$(output InboundQueueUrl)
STACK_REGION=$(output Region)
[ -n "$STACK_REGION" ] && REGION="$STACK_REGION"
for name in INSTANCE_ID BUCKET OUTBOUND_URL INBOUND_URL; do
  [ -n "${!name}" ] || { echo "stack output missing for $name (was the stack deployed with createBridge=true?)" >&2; exit 1; }
done
echo "   instance $INSTANCE_ID, bucket $BUCKET"

PING=$(aws ssm describe-instance-information --region "$REGION" \
  --filters "Key=InstanceIds,Values=$INSTANCE_ID" --query 'InstanceInformationList[0].PingStatus' --output text)
if [ "$PING" != "Online" ]; then
  echo "instance $INSTANCE_ID is not online in SSM (status: $PING). Is it running? A new instance needs a few minutes." >&2
  exit 1
fi

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

echo "== Bundling services/bridge"
"$ESBUILD" "$ROOT/services/bridge/src/main.ts" --bundle --platform=node --format=esm --target=node22 \
  --outfile="$WORK/bridge.mjs" --log-level=warning \
  --banner:js="import { createRequire } from 'module'; const require = createRequire(import.meta.url);"
SELFTEST=$(cd "$WORK" && node bridge.mjs --selftest)
[ "$SELFTEST" = "selftest ok" ] || { echo "local selftest failed: $SELFTEST" >&2; exit 1; }
echo "   $(wc -c < "$WORK/bridge.mjs" | tr -d ' ') bytes, selftest ok"

if [ -n "$PAIR_PHONE" ]; then
  echo "== Saving the pairing phone (ending ${PAIR_PHONE: -4}) in SSM $PAIR_PARAM"
  aws ssm put-parameter --region "$REGION" --name "$PAIR_PARAM" --type String \
    --value "$PAIR_PHONE" --overwrite >/dev/null
fi

echo "== Uploading s3://$BUCKET/bridge/bridge.mjs"
aws s3 cp "$WORK/bridge.mjs" "s3://$BUCKET/bridge/bridge.mjs" --region "$REGION" --only-show-errors

# What runs on the instance (as root). Values are prepended with printf %q, the
# body is a quoted heredoc, and the whole script travels base64-encoded, so no
# quoting can break on the way.
ENV_CONTENT="AWS_REGION=$REGION
OUTBOUND_QUEUE_URL=$OUTBOUND_URL
INBOUND_QUEUE_URL=$INBOUND_URL
SCREENSHOT_BUCKET=$BUCKET
INSTINCT_JID_PARAM=$JID_PARAM
PAIR_PHONE_PARAM=$PAIR_PARAM
AUTH_DIR=/var/lib/govagent-bridge/auth_info
MIN_SEND_GAP_MS=3000"
{
  printf 'BUCKET=%q\nREGION=%q\nRESET_AUTH=%q\n' "$BUCKET" "$REGION" "$RESET_AUTH"
  printf 'ENV_CONTENT=%q\n' "$ENV_CONTENT"
  printf 'UNIT_CONTENT=%q\n' "$(cat "$UNIT_FILE")"
  cat <<'REMOTE'
set -euo pipefail
STATE=/var/lib/govagent-bridge
APP=/opt/govagent-bridge

# AL2023's versioned Node packages may only provide node-24 / node-22.
NODE_BIN=$(command -v node || command -v node-24 || command -v node-22 || true)
if [ -z "$NODE_BIN" ]; then
  echo "ERROR: Node.js not found (node, node-24 or node-22). The instance user data installs nodejs24."
  exit 1
fi
NODE_MAJOR=$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "ERROR: $NODE_BIN is Node $NODE_MAJOR; the bridge needs Node 22 or later."
  exit 1
fi
echo "node: $NODE_BIN $("$NODE_BIN" --version)"

id govagent >/dev/null 2>&1 || useradd --system --home-dir "$STATE" --shell /sbin/nologin govagent
install -d -m 755 "$APP"
install -d -o govagent -g govagent -m 750 "$STATE"
if [ "$RESET_AUTH" = 1 ] && [ -d "$STATE/auth_info" ]; then
  systemctl stop govagent-bridge 2>/dev/null || true
  mv "$STATE/auth_info" "$STATE/auth_info.reset-$(date +%Y%m%d%H%M%S)"
  rm -f "$STATE/pairing-code.txt"
  echo "previous WhatsApp link moved aside (auth_info.reset-*)"
fi
install -d -o govagent -g govagent -m 700 "$STATE/auth_info"

aws s3 cp "s3://$BUCKET/bridge/bridge.mjs" "$APP/bridge.new.mjs" --region "$REGION" --only-show-errors
chmod 644 "$APP/bridge.new.mjs"
(cd / && runuser -u govagent -- "$NODE_BIN" "$APP/bridge.new.mjs" --selftest)
mv -f "$APP/bridge.new.mjs" "$APP/bridge.mjs"

printf '%s\n' "$ENV_CONTENT" > /etc/govagent-bridge.env
chmod 644 /etc/govagent-bridge.env
printf '%s\n' "$UNIT_CONTENT" | sed "s#^ExecStart=/usr/bin/node #ExecStart=$NODE_BIN #" \
  > /etc/systemd/system/govagent-bridge.service
systemctl daemon-reload
systemctl enable govagent-bridge >/dev/null 2>&1
systemctl restart govagent-bridge
sleep 15

echo "== service"
systemctl --no-pager status govagent-bridge -n 0 || true
if [ -f "$STATE/pairing-code.txt" ]; then
  echo "== pairing code"
  cat "$STATE/pairing-code.txt"
fi
echo "== last log lines"
journalctl -u govagent-bridge -n 40 --no-pager -o short-iso | tail -c 15000
REMOTE
} > "$WORK/remote.sh"

B64=$(base64 < "$WORK/remote.sh" | tr -d '\n')
REMOTE_CMD="f=\$(mktemp) && echo $B64 | base64 -d > \"\$f\" && bash \"\$f\"; rc=\$?; rm -f \"\$f\"; exit \$rc"
node -e 'process.stdout.write(JSON.stringify({ commands: [process.argv[1]], executionTimeout: ["600"] }))' \
  "$REMOTE_CMD" > "$WORK/params.json"

echo "== Installing and restarting the service on $INSTANCE_ID"
CMD_ID=$(aws ssm send-command --region "$REGION" --instance-ids "$INSTANCE_ID" \
  --document-name AWS-RunShellScript --comment "govagent bridge deploy" \
  --parameters "file://$WORK/params.json" --query Command.CommandId --output text)

STATUS=Pending
for _ in $(seq 1 100); do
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
echo "== Remote command status: $STATUS"
[ "$STATUS" = "Success" ] || exit 1

JID=$(aws ssm get-parameter --region "$REGION" --name "$JID_PARAM" --query Parameter.Value --output text 2>/dev/null || echo not-set)
if [ "$JID" = "not-set" ] || [ -z "$JID" ]; then
  echo "NOTE: $JID_PARAM is not set: the bridge sends and forwards nothing until it is (redeploy the stack with -c instinctJid=...)."
fi
echo "Logs and the current pairing code: scripts/bridge-logs.sh"
