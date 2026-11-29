#!/usr/bin/env bash
# Phase 0 preflight checks (PRD Section 9). Read-only except for one tiny
# Bedrock Converse call per candidate model. Creates no AWS resources.
# Never prints credentials, and never reads secret values: the SecureStrings
# are checked by name and type only.
#
# Usage: scripts/preflight.sh [model-id ...]
#   With no arguments, tries the default candidate list below in order and
#   stops at the first model that answers.

set -uo pipefail
export AWS_PAGER=""

REGION="${AWS_DEFAULT_REGION:-${AWS_REGION:-}}"
EXPECTED_REGION="ap-south-1"
DEFAULT_CANDIDATES=(
  "in.anthropic.claude-sonnet-5"
  "global.anthropic.claude-sonnet-5-5"
  "apac.amazon.nova-pro-v1:0"
)
if [ "$#" -gt 0 ]; then CANDIDATES=("$@"); else CANDIDATES=("${DEFAULT_CANDIDATES[@]}"); fi

pass() { printf '  [ok]   %s\n' "$*"; }
warn() { printf '  [warn] %s\n' "$*"; }
fail() { printf '  [FAIL] %s\n' "$*"; FAILED=1; }
FAILED=0

echo "== Tools"
if command -v aws >/dev/null; then pass "aws CLI: $(aws --version 2>&1 | cut -d' ' -f1)"; else fail "aws CLI not installed"; fi
if command -v node >/dev/null; then
  NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
  if [ "$NODE_MAJOR" -ge 20 ]; then pass "node $(node --version)"; else fail "node $(node --version) (need 20+)"; fi
else fail "node not installed"; fi
if command -v npm >/dev/null; then pass "npm $(npm --version)"; else fail "npm not installed"; fi
if command -v cdk >/dev/null; then
  CDK_VER=$(cdk --version 2>/dev/null | cut -d' ' -f1)
  case "$CDK_VER" in 2.*) pass "cdk $CDK_VER";; *) fail "cdk $CDK_VER (need v2)";; esac
else fail "cdk not installed (npm install -g aws-cdk)"; fi

echo "== Credentials"
IDENT=$(aws sts get-caller-identity --output json 2>&1) || { fail "sts get-caller-identity: $IDENT"; echo; exit 1; }
ACCOUNT=$(printf '%s' "$IDENT" | python3 -c 'import json,sys;print(json.load(sys.stdin)["Account"])')
ARN=$(printf '%s' "$IDENT" | python3 -c 'import json,sys;print(json.load(sys.stdin)["Arn"])')
case "$ARN" in
  *:root) fail "ROOT credentials in use ($ARN). Stop: create an admin IAM user or Identity Center user and use its keys instead."; exit 1;;
  *) pass "account $ACCOUNT, principal $ARN";;
esac

echo "== Region"
if [ "$REGION" = "$EXPECTED_REGION" ]; then pass "region $REGION"; else fail "region is '${REGION}', expected $EXPECTED_REGION (set AWS_DEFAULT_REGION)"; fi

echo "== Account plan"
PLAN=$(aws freetier get-account-plan-state --region us-east-1 \
  --query '[accountPlanType,accountPlanStatus,accountPlanRemainingCredits.amount,accountPlanRemainingCredits.unit]' \
  --output text 2>&1) && pass "plan/status/credits: $PLAN" || warn "could not read account plan: $PLAN"

echo "== Bedrock inference profiles (Anthropic + Nova) in $EXPECTED_REGION"
aws bedrock list-inference-profiles --region "$EXPECTED_REGION" \
  --query 'inferenceProfileSummaries[?status==`ACTIVE`].inferenceProfileId' --output text 2>&1 \
  | tr '\t' '\n' | grep -E 'anthropic\.claude-(sonnet|haiku)|amazon\.nova' | sort | sed 's/^/  /'

echo "== Anthropic use-case form"
if aws bedrock get-use-case-for-model-access --region "$EXPECTED_REGION" >/dev/null 2>&1; then
  pass "submitted"
else
  warn "not submitted (Bedrock console > Model catalog > any Anthropic model > submit use case details)"
fi

echo "== Converse test call"
CHOSEN=""
for MODEL in "${CANDIDATES[@]}"; do
  OUT=$(aws bedrock-runtime converse --region "$EXPECTED_REGION" --model-id "$MODEL" \
    --messages '[{"role":"user","content":[{"text":"Reply with exactly this JSON and nothing else: {\"ok\":true}"}]}]' \
    --inference-config '{"maxTokens":20,"temperature":0.2}' \
    --query '[output.message.content[0].text,usage.inputTokens,usage.outputTokens,metrics.latencyMs]' \
    --output text 2>&1)
  if [ $? -eq 0 ]; then
    pass "$MODEL -> $(printf '%s' "$OUT" | tr '\t' ' ')  (reply, in tokens, out tokens, ms)"
    CHOSEN="$MODEL"; break
  else
    warn "$MODEL -> $(printf '%s' "$OUT" | tr -s '\n' ' ' | cut -c1-220)"
  fi
done
if [ -n "$CHOSEN" ]; then pass "ROUTER_MODEL_ID candidate: $CHOSEN"; else fail "no candidate model answered"; fi

echo "== CDK bootstrap"
BOOT=$(aws ssm get-parameter --region "$EXPECTED_REGION" --name /cdk-bootstrap/hnb659fds/version \
  --query Parameter.Value --output text 2>/dev/null) && pass "bootstrapped (version $BOOT)" \
  || warn "not bootstrapped: cdk bootstrap aws://$ACCOUNT/$EXPECTED_REGION"

echo "== GovAgent deployment"
STACK_STATUS=$(aws cloudformation describe-stacks --region "$EXPECTED_REGION" --stack-name GovAgentStack \
  --query 'Stacks[0].StackStatus' --output text 2>/dev/null) || STACK_STATUS=""
case "$STACK_STATUS" in
  "") fail "GovAgentStack not found (cd infra && npx cdk deploy)";;
  UPDATE_ROLLBACK_COMPLETE) warn "GovAgentStack $STACK_STATUS: the last update was rolled back";;
  ROLLBACK_COMPLETE|*FAILED) fail "GovAgentStack $STACK_STATUS";;
  *_COMPLETE) pass "GovAgentStack $STACK_STATUS";;
  *) warn "GovAgentStack $STACK_STATUS (operation in progress)";;
esac

# Plain String parameters written by the stack; not secrets.
plain_param() {
  aws ssm get-parameter --region "$EXPECTED_REGION" --name "$1" --query Parameter.Value --output text 2>/dev/null
}
ROUTER_PROVIDER=$(plain_param /govagent/router-provider) || ROUTER_PROVIDER=""
ROUTER_MODEL_ID=$(plain_param /govagent/router-model-id) || ROUTER_MODEL_ID=""
if [ -n "$ROUTER_PROVIDER" ]; then
  pass "ROUTER_PROVIDER=$ROUTER_PROVIDER ROUTER_MODEL_ID=${ROUTER_MODEL_ID:-(not set)}"
else
  warn "/govagent/router-provider not found (the stack creates it)"
fi

# secret_check <name> <fail|warn> <how to create it>: describe-parameters returns
# metadata only, so the value is never fetched.
secret_check() {
  local out err
  err=$(mktemp)
  if ! out=$(aws ssm describe-parameters --region "$EXPECTED_REGION" \
    --parameter-filters "Key=Name,Option=Equals,Values=$1" --query 'Parameters[0].Type' --output text 2>"$err"); then
    warn "$1: could not check ($(tr -s '\n' ' ' <"$err" | cut -c1-160))"
    rm -f "$err"
    return
  fi
  rm -f "$err"
  case "$out" in
    SecureString) pass "$1 exists (SecureString)";;
    None|"") "$2" "$1 missing: $3";;
    *) warn "$1 is a $out parameter, expected SecureString";;
  esac
}
secret_check /govagent/api-key fail "npm run create-api-key"
if [ "$ROUTER_PROVIDER" = "bedrock" ]; then
  secret_check /govagent/gemini-api-key warn "not needed while ROUTER_PROVIDER=bedrock"
else
  secret_check /govagent/gemini-api-key fail \
    "every planning call fails without it. Create it in the console: Systems Manager > Parameter Store > Create parameter, type SecureString"
fi

echo "== Budgets"
BUDGETS=$(aws budgets describe-budgets --account-id "$ACCOUNT" --region us-east-1 \
  --query 'Budgets[].[BudgetName,BudgetLimit.Amount,BudgetLimit.Unit]' --output text 2>&1)
if [ -n "$BUDGETS" ] && [ "$BUDGETS" != "None" ]; then printf '%s\n' "$BUDGETS" | sed 's/^/  /'; else warn "no budgets"; fi

echo
if [ "$FAILED" -eq 0 ]; then echo "Preflight: all required checks passed."; else echo "Preflight: some checks FAILED (see above)."; fi
exit "$FAILED"
