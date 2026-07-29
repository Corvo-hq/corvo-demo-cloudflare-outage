#!/usr/bin/env bash
set -euo pipefail

# Deploys the fixed variant (server.safe.js) as a separate Cloud Run service,
# so it can be demoed side by side with the vulnerable one instead of
# replacing it. See README.md "Corvo 提的真正 fix" section.

PROJECT_ID="${PROJECT_ID:-corvo-ai}"
REGION="${REGION:-asia-east1}"
SERVICE="${SERVICE:-corvo-demo-cloudflare-outage-fixed}"
IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/cloud-run-source-deploy/${SERVICE}"

gcloud builds submit . \
  --project "$PROJECT_ID" \
  --region "$REGION" \
  --config cloudbuild.safe.yaml \
  --substitutions "_IMAGE=$IMAGE"

gcloud run deploy "$SERVICE" \
  --image "$IMAGE" \
  --project "$PROJECT_ID" \
  --region "$REGION" \
  --allow-unauthenticated \
  --timeout=60 \
  --concurrency=40 \
  --cpu=1 \
  --memory=256Mi \
  --max-instances=1

gcloud run services describe "$SERVICE" \
  --project "$PROJECT_ID" \
  --region "$REGION" \
  --format="value(status.url)"
