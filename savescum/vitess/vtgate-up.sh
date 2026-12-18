#!/bin/bash
set -euo pipefail

cell="${CELL:-zone1}"

echo "Starting vtgate (TWOPC mode)..."
# shellcheck disable=SC2086
exec vtgate \
  ${TOPOLOGY_FLAGS} \
  --port 15001 \
  --grpc-port 15991 \
  --mysql-server-port 15306 \
  --cell "${cell}" \
  --cells-to-watch "${cell}" \
  --tablet-types-to-wait PRIMARY,REPLICA \
  --tablet-refresh-interval 1s \
  --service-map 'grpc-vtgateservice' \
  --transaction-mode TWOPC \
  --enable-buffer \
  --buffer-window 5s \
  --buffer-max-failover-duration 10s \
  --mysql-auth-server-impl none \
  --log-format text \
  --config-file-not-found-handling=ignore
