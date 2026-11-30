#!/usr/bin/env bash
# Publishes the Saathi web app (web/) and the showcase site (showcase/site, at
# /showcase/) to AWS Amplify Hosting: HTTPS, no servers to run.
#
# Why Amplify and not S3 + CloudFront: this AWS account is not yet verified
# for CloudFront ("Your account must be verified before you can add new
# CloudFront resources"); Amplify Hosting works today.
#
# Usage (from the repo root, with AWS credentials): npm run deploy:web
# The app is built WITHOUT an API key (web/.env has only the address): visitors
# get the public (guest) version; the owner pastes the key in Settings. Never put
# the key in web/.env.
set -euo pipefail

REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-ap-south-1}}"
APP_NAME="saathi"
BRANCH="main"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export AWS_PAGER=""

if grep -qE '^VITE_GOVAGENT_API_KEY=.+' "$ROOT/web/.env" 2>/dev/null; then
  echo "web/.env contains an API key; remove it before publishing (the site is public)." >&2
  exit 1
fi

echo "== Building web/ (without .env.local, so no local key ends up in the site)"
LOCAL_ENV="$ROOT/web/.env.local"
if [ -f "$LOCAL_ENV" ]; then mv "$LOCAL_ENV" "$LOCAL_ENV.deploying"; trap 'mv "$LOCAL_ENV.deploying" "$LOCAL_ENV"' EXIT; fi
npm --prefix "$ROOT/web" ci --no-fund --no-audit >/dev/null
npm --prefix "$ROOT/web" run build >/dev/null

WORK=$(mktemp -d)
cp -R "$ROOT/web/dist/." "$WORK/"
mkdir -p "$WORK/showcase" && cp -R "$ROOT/showcase/site/." "$WORK/showcase/"
(cd "$WORK" && zip -qr "$WORK.zip" .)
echo "   $(du -h "$WORK.zip" | cut -f1) to upload"

APP_ID=$(aws amplify list-apps --region "$REGION" --query "apps[?name=='$APP_NAME'].appId | [0]" --output text)
if [ -z "$APP_ID" ] || [ "$APP_ID" = "None" ]; then
  APP_ID=$(aws amplify create-app --region "$REGION" --name "$APP_NAME" --platform WEB \
    --custom-rules '[{"source":"/showcase","target":"/showcase/index.html","status":"200"},{"source":"/showcase/","target":"/showcase/index.html","status":"200"}]' \
    --query app.appId --output text)
  aws amplify create-branch --region "$REGION" --app-id "$APP_ID" --branch-name "$BRANCH" --stage PRODUCTION >/dev/null
fi

echo "== Uploading to Amplify app $APP_ID ($BRANCH)"
read -r JOB_ID UPLOAD_URL < <(aws amplify create-deployment --region "$REGION" --app-id "$APP_ID" --branch-name "$BRANCH" \
  --query '[jobId,zipUploadUrl]' --output text)
curl -sSf -X PUT -H "Content-Type: application/zip" --upload-file "$WORK.zip" "$UPLOAD_URL" >/dev/null
aws amplify start-deployment --region "$REGION" --app-id "$APP_ID" --branch-name "$BRANCH" --job-id "$JOB_ID" >/dev/null

for _ in $(seq 1 60); do
  STATUS=$(aws amplify get-job --region "$REGION" --app-id "$APP_ID" --branch-name "$BRANCH" --job-id "$JOB_ID" --query job.summary.status --output text)
  case "$STATUS" in SUCCEED|FAILED|CANCELLED) break;; esac
  sleep 5
done
rm -rf "$WORK" "$WORK.zip"
echo "== Deployment $JOB_ID: $STATUS"
[ "$STATUS" = "SUCCEED" ] || exit 1
DOMAIN=$(aws amplify get-app --region "$REGION" --app-id "$APP_ID" --query app.defaultDomain --output text)
echo "App:      https://$BRANCH.$DOMAIN/"
echo "Showcase: https://$BRANCH.$DOMAIN/showcase/"
