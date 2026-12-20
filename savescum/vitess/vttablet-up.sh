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

mysqld_alive() {
  local pid=""
  [ -s "${tablet_root}/mysql.pid" ] || return 1
  read -r pid < "${tablet_root}/mysql.pid" 2>/dev/null || return 1
  [ -n "${pid}" ] && kill -0 "${pid}" 2>/dev/null
}

is_transient_restore_init_exit() {
  local log_file="$1"
  [ -f "${log_file}" ] || return 1
  # Never retry uncaught Go panics, runtime fatal errors, or errant GTIDs.
  if grep -qE '^(panic:|fatal error:)|Errant GTID' "${log_file}"; then
    return 1
  fi
  # Vitess intentionally exits 1 in handleRestore()/Start() when startup
  # RestoreFromBackup or replication initialization fails because the shard
  # primary or topology is transiently unavailable, relying on an external
  # supervisor (K8s/systemd) to restart vttablet.
  if grep -qE 'RestoreFromBackup failed:|Restore at startup failed' "${log_file}" \
     && grep -qE 'failed to initialize replication|TabletManager\.PrimaryStatus|cannot read primary tablet|cannot read shard' "${log_file}"; then
    return 0
  fi
  return 1
}

stopping=0
vttablet_pid=""
tee_pid=""
attempt_fifo="/tmp/vttablet_${uid}.fifo"
attempt_log="/tmp/vttablet_${uid}.log"

cleanup_fifo() {
  rm -f "${attempt_fifo}" "${attempt_log}"
}

shutdown_handler() {
  stopping=1
  echo "Graceful shutdown requested for ${alias}..."
  if [ -n "${vttablet_pid}" ]; then
    kill -TERM "${vttablet_pid}" 2>/dev/null || true
    wait "${vttablet_pid}" 2>/dev/null || true
  fi
  if [ -n "${tee_pid}" ]; then
    wait "${tee_pid}" 2>/dev/null || true
  fi
  cleanup_fifo
  mysqlctl --tablet-uid "${uid}" --log-format text shutdown || true
  exit 0
}
trap shutdown_handler TERM INT

while true; do
  if ! mysqld_alive; then
    echo "mysqld is not running for ${alias}; exiting so supervisor can restart the tablet." >&2
    cleanup_fifo
    exit 1
  fi

  rm -f "${attempt_fifo}" "${attempt_log}"
  mkfifo "${attempt_fifo}"
  tee "${attempt_log}" < "${attempt_fifo}" &
  tee_pid=$!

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
    --config-file-not-found-handling=ignore \
    >"${attempt_fifo}" 2>&1 &
  vttablet_pid=$!

  # Supervise mysqld alongside vttablet: if mysqld dies (e.g., InnoDB abort on
  # disk_io_error), fail-stop the tablet container promptly instead of leaving
  # vttablet permanently headless without mysql.sock.
  mysqld_dead=0
  mysqld_miss_count=0
  while kill -0 "${vttablet_pid}" 2>/dev/null; do
    if [ "${stopping}" -ne 0 ]; then
      break
    fi
    if [ ! -f "${tablet_root}/restore_in_progress" ] && ! mysqld_alive; then
      mysqld_miss_count=$((mysqld_miss_count + 1))
      if [ "${mysqld_miss_count}" -ge 2 ]; then
        mysqld_dead=1
        echo "mysqld exited unexpectedly for ${alias}; stopping vttablet and fail-stopping container." >&2
        kill -TERM "${vttablet_pid}" 2>/dev/null || true
        break
      fi
    else
      mysqld_miss_count=0
    fi
    sleep 0.5 &
    wait $! 2>/dev/null || true
  done

  set +e
  wait "${vttablet_pid}"
  exit_code=$?
  vttablet_pid=""
  wait "${tee_pid}" 2>/dev/null
  tee_pid=""
  set -e

  if [ "${stopping}" -ne 0 ]; then
    cleanup_fifo
    exit 0
  fi

  if [ "${mysqld_dead}" -ne 0 ]; then
    cleanup_fifo
    exit 1
  fi

  if [ "${exit_code}" -eq 1 ] && mysqld_alive && is_transient_restore_init_exit "${attempt_log}"; then
    echo "vttablet startup restore/replication init hit transient primary unavailability for ${alias}; retrying in 500ms..." >&2
    cleanup_fifo
    sleep 0.5 &
    wait $! 2>/dev/null || true
    continue
  fi

  cleanup_fifo
  mysqlctl --tablet-uid "${uid}" --log-format text shutdown || true
  exit "${exit_code}"
done
