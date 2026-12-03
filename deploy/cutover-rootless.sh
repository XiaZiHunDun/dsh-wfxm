#!/usr/bin/env bash
#
# One-time cutover from the legacy root/systemd install to the user-level
# supervisor (docs/16 §1.1). Run this **once** with sudo from the account that
# will own the service:
#
#   sudo bash deploy/cutover-rootless.sh
#
# After it finishes, routine work needs no root and no systemd:
#   node /opt/dsh-wfxm/current/scripts/service.mjs restart --env-file ~/.config/dsh-wfxm/serve.env
#   node scripts/release.mjs prepare|verify|switch --root /opt/dsh-wfxm
#
# It stops/disables the dsh-wfxm* units, copies /etc/dsh-wfxm + /var/lib/dsh-wfxm
# into the user's config/data dirs, chowns them, installs an @reboot + health +
# backup + eval crontab block, and starts `service.mjs start --supervise`.
# Old /etc and /var/lib stay untouched for rollback:
#   sudo systemctl enable --now dsh-wfxm
#
# Environment:
#   SERVICE_USER=ailearn REPO_ROOT=/opt/dsh-wfxm/current DRY_RUN=1

set -euo pipefail

SERVICE_USER=${SERVICE_USER:-${SUDO_USER:-}}
if [ -z "${SERVICE_USER}" ] || [ "${SERVICE_USER}" = "root" ]; then
  echo "run via sudo from the target user, or set SERVICE_USER=<user>" >&2
  exit 1
fi

USER_HOME=$(getent passwd "${SERVICE_USER}" | cut -d: -f6)
REPO_ROOT=${REPO_ROOT:-/opt/dsh-wfxm/current}
CONF_DIR=${CONF_DIR:-${USER_HOME}/.config/dsh-wfxm}
DATA_ROOT=${DATA_ROOT:-${USER_HOME}/.local/share/dsh-wfxm}
DATA_DIR=${DATA_DIR:-${DATA_ROOT}/data}
BACKUP_DIR=${DATA_DIR}/backups
LEGACY_CONF=/etc/dsh-wfxm
LEGACY_DATA=/var/lib/dsh-wfxm
NODE_BIN=${NODE_BIN:-/usr/bin/node}
DRY_RUN=${DRY_RUN:-0}

if [ "$(id -u)" -ne 0 ] && [ "${DRY_RUN}" != "1" ]; then
  echo "需要 root：sudo bash $0（仅此一次；之后全部用户级）" >&2
  exit 1
fi
if [ ! -x "${NODE_BIN}" ]; then
  echo "node not executable: ${NODE_BIN}（用 NODE_BIN=... 指定 Node 24）" >&2
  exit 1
fi
if [ ! -f "${REPO_ROOT}/scripts/service.mjs" ]; then
  echo "missing ${REPO_ROOT}/scripts/service.mjs（先准备 release 或用 REPO_ROOT=...）" >&2
  exit 1
fi
if [ ! -d "${USER_HOME}" ]; then
  echo "home not found for ${SERVICE_USER}: ${USER_HOME}" >&2
  exit 1
fi

run() {
  if [ "${DRY_RUN}" = "1" ]; then
    printf '+ %s\n' "$*"
  else
    "$@"
  fi
}

as_user() {
  run runuser -u "${SERVICE_USER}" -- "$@"
}

echo "cutover: user=${SERVICE_USER} repo=${REPO_ROOT}"
echo "         config=${CONF_DIR}"
echo "         data=${DATA_DIR}"

# 1) Stop and disable every legacy dsh-wfxm unit. Ignore units that are already
#    disabled/absent so the cutover stays idempotent.
for unit in \
  dsh-wfxm.service \
  dsh-wfxm-backup.timer \
  dsh-wfxm-health.timer \
  dsh-wfxm-eval.timer \
  dsh-wfxm-unit-control.service \
  dsh-wfxm-managed-demo.service \
  dsh-wfxm-web.service
do
  run systemctl disable --now "${unit}" 2>/dev/null || true
done

# 2) User-owned layout (0700 dirs, 0600 files).
for dir in \
  "${CONF_DIR}" \
  "${CONF_DIR}/credentials" \
  "${DATA_ROOT}" \
  "${DATA_DIR}" \
  "${DATA_DIR}/home" \
  "${DATA_DIR}/workspace" \
  "${BACKUP_DIR}"
do
  run install -d -m 0700 -o "${SERVICE_USER}" -g "${SERVICE_USER}" "${dir}"
done

# 3) Config: copy the legacy env + credentials, then append user-level paths.
#    The loader keeps the last value for a key, so appending is enough; the
#    legacy UNIT_CONTROL line is commented out because systemd is gone.
if [ -f "${LEGACY_CONF}/env" ]; then
  run cp -f "${LEGACY_CONF}/env" "${CONF_DIR}/serve.env"
fi
if [ -d "${LEGACY_CONF}/credentials" ]; then
  run cp -a "${LEGACY_CONF}/credentials/." "${CONF_DIR}/credentials/"
fi
if [ "${DRY_RUN}" = "1" ]; then
  echo "+ append rootless overrides to ${CONF_DIR}/serve.env"
else
  if [ -f "${CONF_DIR}/serve.env" ]; then
    sed -i 's|^DSH_WFXM_UNIT_CONTROL=|# DSH_WFXM_UNIT_CONTROL=|' "${CONF_DIR}/serve.env"
    cat >> "${CONF_DIR}/serve.env" <<EOF

# --- rootless cutover (deploy/cutover-rootless.sh) ---
HOME=${DATA_DIR}/home
DSH_WFXM_DATA_DIR=${DATA_DIR}
DSH_WFXM_HALT_FILE=${DATA_DIR}/KILL
DSH_WFXM_AUDIT_DB=${DATA_DIR}/ops.sqlite
DSH_WFXM_WORKSPACE=${DATA_DIR}/workspace
DSH_WFXM_BACKUP_DIR=${BACKUP_DIR}
DSH_WFXM_FEISHU_CONFIG=${CONF_DIR}/credentials/feishu.json
DSH_WFXM_CREDENTIALS=${CONF_DIR}/credentials/credentials.yaml
DSH_WFXM_AGENT_RAG_TOKEN_FILE=${CONF_DIR}/credentials/agent-rag-token
DSH_WFXM_NODE_BIN=${NODE_BIN}
EOF
    chown "${SERVICE_USER}:${SERVICE_USER}" "${CONF_DIR}/serve.env"
    chmod 0600 "${CONF_DIR}/serve.env"
  fi
  find "${CONF_DIR}" -type d -exec chmod 0700 {} +
  find "${CONF_DIR}" -type f -exec chmod 0600 {} +
  chown -R "${SERVICE_USER}:${SERVICE_USER}" "${CONF_DIR}"
fi

# 4) Data: copy the whole data root after the units are stopped, then drop the
#    old lock/readiness/halt files so the new supervisor starts fresh.
if [ -d "${LEGACY_DATA}" ]; then
  run cp -a "${LEGACY_DATA}/." "${DATA_DIR}/"
fi
run rm -f "${DATA_DIR}/serve.lock" "${DATA_DIR}/readiness" "${DATA_DIR}/KILL"
run chown -R "${SERVICE_USER}:${SERVICE_USER}" "${DATA_ROOT}"
run install -d -m 0700 -o "${SERVICE_USER}" -g "${SERVICE_USER}" "${DATA_DIR}/workspace" "${BACKUP_DIR}"

# 4b) Rewrite absolute paths stored in the copied ops DB (projects.root_path,
#     tasks.worktree_path, JSON facts, ...) so they point at the new data root.
if [ "${DRY_RUN}" = "1" ]; then
  echo "+ rewrite ${LEGACY_DATA} -> ${DATA_DIR} inside ${DATA_DIR}/ops.sqlite"
elif [ -f "${DATA_DIR}/ops.sqlite" ]; then
  ( cd "${REPO_ROOT}" && runuser -u "${SERVICE_USER}" -- "${NODE_BIN}" - \
      "${DATA_DIR}/ops.sqlite" "${LEGACY_DATA}" "${DATA_DIR}" <<'NODE'
const [dbPath, oldPrefix, newPrefix] = process.argv.slice(2)
const { createRequire } = require('node:module')
const requireFromRepo = createRequire(`${process.cwd()}/plugins/knowledge/package.json`)
const Database = requireFromRepo('better-sqlite3')
const db = new Database(dbPath)
const quote = (name) => `"${String(name).replaceAll('"', '""')}"`
const tables = new Set(
  db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((row) => row.name),
)
// Only active-path columns. Audit/history tables (route_decisions, task_events,
// audit_log, receipts, decisions, ...) have append-only triggers or historical
// value; rewriting them would either fail or falsify the record.
const targets = {
  projects: ['root_path', 'worktree_root', 'rules_doc'],
  tasks: ['worktree_path'],
  resource_locks: ['resource_key'],
}
for (const [table, columns] of Object.entries(targets)) {
  if (!tables.has(table)) continue
  const present = new Set(
    db.prepare(`PRAGMA table_info(${quote(table)})`).all().map((column) => column.name),
  )
  for (const column of columns) {
    if (!present.has(column)) continue
    db.prepare(
      `UPDATE ${quote(table)} SET ${quote(column)} = replace(${quote(column)}, ?, ?)
        WHERE ${quote(column)} LIKE ?`,
    ).run(oldPrefix, newPrefix, `%${oldPrefix}%`)
  }
}
db.close()
process.stdout.write(`relocated ${oldPrefix} -> ${newPrefix} in ${dbPath}\n`)
NODE
  )
fi

# 5) User crontab replaces the systemd timers and provides boot start.
CRON_BEGIN="# >>> dsh-wfxm rootless supervisor >>>"
CRON_END="# <<< dsh-wfxm rootless supervisor <<<"
CRON_BLOCK=$(cat <<EOF
${CRON_BEGIN}
@reboot cd ${REPO_ROOT} && ${NODE_BIN} scripts/service.mjs start --supervise --env-file ${CONF_DIR}/serve.env >> ${DATA_DIR}/supervisor.log 2>&1
*/2 * * * * cd ${REPO_ROOT} && HOME=${DATA_DIR}/home PATH=/usr/local/bin:/usr/bin:/bin DSH_WFXM_DATA_DIR=${DATA_DIR} ${NODE_BIN} scripts/health-alert.mjs >> ${DATA_DIR}/health-cron.log 2>&1
30 3 * * * cd ${REPO_ROOT} && HOME=${DATA_DIR}/home PATH=/usr/local/bin:/usr/bin:/bin DSH_WFXM_DATA_DIR=${DATA_DIR} DSH_WFXM_BACKUP_DIR=${BACKUP_DIR} ${NODE_BIN} scripts/backup.mjs >> ${DATA_DIR}/backup-cron.log 2>&1
10 4 * * * cd ${REPO_ROOT} && HOME=${DATA_DIR}/home PATH=/usr/local/bin:/usr/bin:/bin DSH_WFXM_DATA_DIR=${DATA_DIR} AGENT_EVAL_ROOT=/opt/agent-eval ${NODE_BIN} scripts/eval/nightly.mjs >> ${DATA_DIR}/eval-cron.log 2>&1
${CRON_END}
EOF
)
if [ "${DRY_RUN}" = "1" ]; then
  echo "+ install crontab for ${SERVICE_USER}:"
  printf '%s\n' "${CRON_BLOCK}"
else
  tmp=$(mktemp)
  crontab -u "${SERVICE_USER}" -l 2>/dev/null \
    | awk -v b="${CRON_BEGIN}" -v e="${CRON_END}" '
        $0 == b {skip=1; next}
        $0 == e {skip=0; next}
        !skip {print}
      ' > "${tmp}" || true
  printf '%s\n' "${CRON_BLOCK}" >> "${tmp}"
  crontab -u "${SERVICE_USER}" "${tmp}"
  rm -f "${tmp}"
fi

# 6) Start the supervisor as the user and show status.
if [ "${DRY_RUN}" = "1" ]; then
  echo "+ runuser -u ${SERVICE_USER} -- ${NODE_BIN} ${REPO_ROOT}/scripts/service.mjs start --supervise --env-file ${CONF_DIR}/serve.env"
else
  if ! runuser -u "${SERVICE_USER}" -- "${NODE_BIN}" "${REPO_ROOT}/scripts/service.mjs" \
      start --supervise --env-file "${CONF_DIR}/serve.env"; then
    echo "启动失败；回滚：sudo systemctl enable --now dsh-wfxm（旧数据未改动）" >&2
    echo "日志：${DATA_DIR}/serve.log" >&2
    exit 1
  fi
  runuser -u "${SERVICE_USER}" -- "${NODE_BIN}" "${REPO_ROOT}/scripts/service.mjs" \
    status --env-file "${CONF_DIR}/serve.env" || true
fi

echo "done: 之后启停/发布都不需要 root 或 systemd"
echo "rollback: sudo systemctl enable --now dsh-wfxm（/etc 与 /var/lib 未改动）"
