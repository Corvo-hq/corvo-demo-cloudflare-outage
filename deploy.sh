#!/usr/bin/env bash
set -euo pipefail

PROJECT_ID="${PROJECT_ID:-corvo-ai}"
REGION="${REGION:-asia-east1}"
SERVICE="${SERVICE:-corvo-demo-cloudflare-outage}"

gcloud run deploy "$SERVICE" \
  --source . \
  --project "$PROJECT_ID" \
  --region "$REGION" \
  --allow-unauthenticated \
  --timeout=60 \
  --concurrency=40 \
  --cpu=1 \
  --memory=256Mi \
  --max-instances=3

gcloud run services describe "$SERVICE" \
  --project "$PROJECT_ID" \
  --region "$REGION" \
  --format="value(status.url)"
