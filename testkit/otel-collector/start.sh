#!/usr/bin/env bash
# Starts the OTel Collector in Docker; prints the env vars the OTLP tests read.
set -euo pipefail

IMAGE='otel/opentelemetry-collector-contrib:0.162.0@sha256:39923a8e431bd1f57be82411999d389fcfe40857492e4365456d97a4c1f74be6'
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="${OTEL_COLLECTOR_OUTPUT_DIR:-$DIR/../../.otel-out}"
mkdir -p "$OUT"
chmod 777 "$OUT"

docker rm -f rs-otel-collector >/dev/null 2>&1 || true
docker run -d --name rs-otel-collector \
  -p 4318:4318 \
  -v "$DIR/config.yaml:/etc/otelcol-contrib/config.yaml:ro" \
  -v "$OUT:/out" \
  "$IMAGE" >/dev/null

for _ in $(seq 1 60); do
  if curl -s -o /dev/null -X POST -H 'content-type: application/json' -d '{}' http://127.0.0.1:4318/v1/traces; then
    break
  fi
  sleep 1
done

echo "OTEL_COLLECTOR_URL=http://127.0.0.1:4318"
echo "OTEL_COLLECTOR_OUTPUT=$OUT/traces.jsonl"
