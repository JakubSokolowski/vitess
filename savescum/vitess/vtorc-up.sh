#!/bin/bash
set -euo pipefail

cell="${CELL:-zone1}"

echo "Starting vtorc..."
# shellcheck disable=SC2086
exec vtorc \
  ${TOPOLOGY_FLAGS} \
  --config-path=/vt/config/vtorc/ \
  --config-name="config.yaml" \
  --config-type="yml" \
  --cell "${cell}" \
  --port 16000 \
  --log-format text \
  --config-file-not-found-handling=ignore
