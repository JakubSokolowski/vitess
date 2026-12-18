#!/bin/bash
set -euo pipefail

cell="${CELL:-zone1}"
keyspace="${KEYSPACE:-ledger}"

echo "Waiting for etcd at etcd:2379..."
for _ in $(seq 1 60); do
  if curl -fsS http://etcd:2379/health >/dev/null 2>&1; then
    break
  fi
  sleep 0.25
done

echo "Ensuring CellInfo for ${cell}..."
# shellcheck disable=SC2086
vtctldclient --server internal --log-format text ${TOPOLOGY_FLAGS} AddCellInfo \
  --root "/vitess/${cell}" \
  --server-address "etcd:2379" \
  "${cell}" || true

echo "Ensuring keyspace ${keyspace} (semi_sync) and deterministic shard serving order..."
# shellcheck disable=SC2086
vtctldclient --server internal --log-format text ${TOPOLOGY_FLAGS} CreateKeyspace \
  --durability-policy=semi_sync \
  "${keyspace}" || true

# Create shard 0 first so IsPrimaryServing=true on 0 and false on -80 / 80- deterministically.
# shellcheck disable=SC2086
vtctldclient --server internal --log-format text ${TOPOLOGY_FLAGS} CreateShard "${keyspace}/0" || true
# shellcheck disable=SC2086
vtctldclient --server internal --log-format text ${TOPOLOGY_FLAGS} CreateShard "${keyspace}/-80" || true
# shellcheck disable=SC2086
vtctldclient --server internal --log-format text ${TOPOLOGY_FLAGS} CreateShard "${keyspace}/80-" || true

mkdir -p /tmp/vt-backups

echo "Starting vtctld..."
# shellcheck disable=SC2086
exec vtctld \
  ${TOPOLOGY_FLAGS} \
  --service-map 'grpc-vtctl,grpc-vtctld' \
  --tablet-refresh-interval 1s \
  --backup-storage-implementation file \
  --file-backup-storage-root /tmp/vt-backups \
  --port 15000 \
  --grpc-port 15999 \
  --log-format text \
  --config-file-not-found-handling=ignore
