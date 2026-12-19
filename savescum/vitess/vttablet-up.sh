#!/bin/bash
set -euo pipefail

cell="${CELL:-zone1}"
keyspace="${KEYSPACE:-ledger}"
shard="${SHARD:-0}"
uid="${TABLET_UID}"
tablet_host="${TABLET_HOST:-vt${uid}}"
mysql_port=17000
port=15000
grpc_port=16000

printf -v alias '%s-%010d' "${cell}" "${uid}"
printf -v tablet_dir 'vt_%010d' "${uid}"
tablet_root="${VTDATAROOT}/${tablet_dir}"

mkdir -p "${VTDATAROOT}" /tmp/vt-backups

if [ ! -f "${tablet_root}/.savescum_seeded" ] || [ ! -f "${tablet_root}/data/mysql.ibd" ]; then
  echo "Seeding fresh MySQL 8.4 data dir for ${alias} from pre-initialized template..."
  rm -rf "${tablet_root}"
  mysqlctl \
    --tablet-uid "${uid}" \
    --mysql-port "${mysql_port}" \
    --log-format text \
    init_config

  cp -a /vt/template_data/data/. "${tablet_root}/data/"
  cp -a /vt/template_data/innodb/. "${tablet_root}/innodb/"
  rm -f "${tablet_root}/data/auto.cnf" \
        "${tablet_root}/mysql.pid" \
        "${tablet_root}/mysql.sock" \
        "${tablet_root}/mysql.sock.lock" \
        "${tablet_root}/bin-logs/"* \
        "${tablet_root}/relay-logs/"* \
        "${tablet_root}/tmp/"*
  sync "${tablet_root}"
  touch "${tablet_root}/.savescum_seeded"
  sync "${tablet_root}/.savescum_seeded"
else
  echo "Resuming existing MySQL 8.4 data dir for ${alias} (crash/restart recovery)..."
  if [ ! -s "${tablet_root}/my.cnf" ]; then
    mysqlctl \
      --tablet-uid "${uid}" \
      --mysql-port "${mysql_port}" \
      --log-format text \
      init_config
    sync "${tablet_root}/my.cnf"
  fi
  rm -f "${tablet_root}/mysql.pid" \
        "${tablet_root}/mysql.sock" \
        "${tablet_root}/mysql.sock.lock"
fi

echo "Starting mysqld for ${alias}..."
mysqlctl \
  --tablet-uid "${uid}" \
  --mysql-port "${mysql_port}" \
  --log-format text \
  start

echo "Starting vttablet for ${alias} (${keyspace}/${shard})..."
# shellcheck disable=SC2086
vttablet \
  ${TOPOLOGY_FLAGS} \
  --tablet-path "${alias}" \
  --tablet-hostname "${tablet_host}" \
  --init-keyspace "${keyspace}" \
  --init-shard "${shard}" \
  --init-tablet-type replica \
  --health-check-interval 1s \
  --heartbeat-enable \
  --heartbeat-interval 500ms \
  --twopc-abandon-age 2s \
  --queryserver-config-transaction-timeout 15s \
  --queryserver-config-query-timeout 15s \
  --queryserver-config-transaction-cap 32 \
  --queryserver-config-pool-size 16 \
  --queryserver-config-stream-pool-size 16 \
  --vstream-packet-size 16384 \
  --backup-storage-implementation file \
  --file-backup-storage-root /tmp/vt-backups \
  --restore-from-backup \
  --port "${port}" \
  --grpc-port "${grpc_port}" \
  --service-map 'grpc-queryservice,grpc-tabletmanager,grpc-updatestream' \
  --log-format text \
  --config-file-not-found-handling=ignore &
vttablet_pid=$!

shutdown_handler() {
  echo "Graceful shutdown requested for ${alias}..."
  kill -TERM "${vttablet_pid}" 2>/dev/null || true
  wait "${vttablet_pid}" 2>/dev/null || true
  mysqlctl --tablet-uid "${uid}" --log-format text shutdown || true
  exit 0
}
trap shutdown_handler TERM INT

wait "${vttablet_pid}"
exit_code=$?
mysqlctl --tablet-uid "${uid}" --log-format text shutdown || true
exit "${exit_code}"
