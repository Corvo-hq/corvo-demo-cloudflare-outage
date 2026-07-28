#!/usr/bin/env bash
set -euo pipefail

PROJECT_ID="${PROJECT_ID:-corvo-ai}"
REGION="${REGION:-asia-east1}"
SERVICE="${SERVICE:-corvo-demo-cloudflare-outage}"
IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/cloud-run-source-deploy/${SERVICE}"

# Note: `gcloud run deploy --source .` fails on fresh projects with
# PERMISSION_DENIED (the default compute service account lacks read access
# to Cloud Run's managed "run-sources-*" staging bucket — a known gap, see
# https://cloud.google.com/run/docs/configuring/services/build-service-account).
# Building with `gcloud builds submit` first uses Cloud Build's own
# long-standing staging bucket instead, which the default service account
# can already read, then `gcloud run deploy --image` deploys the result.
gcloud builds submit . \
  --project "$PROJECT_ID" \
  --region "$REGION" \
  --tag "$IMAGE"

gcloud run deploy "$SERVICE" \
  --image "$IMAGE" \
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
