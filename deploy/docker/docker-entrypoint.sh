#!/bin/sh
# Container entrypoint: initialize dsh profiles on an empty persistent volume,
# then exec the requested Node entrypoint. No host root/docker/systemd access.
set -eu

DATA_DIR="${DSH_WFXM_DATA_DIR:-/data}"
DSH_HOME="${DSH_HOME:-$DATA_DIR/home/.dsh}"
export HOME="${HOME:-$DATA_DIR/home}"
export DSH_HOME
mkdir -p "$DATA_DIR" "$DSH_HOME"

case "${1:-serve}" in
  serve)
    node scripts/install-profiles.mjs --fix --dsh-home "$DSH_HOME" --profile all
    exec node scripts/serve.mjs
    ;;
  serve-check|check)
    exec node scripts/serve.mjs --check
    ;;
  doctor)
    shift
    exec node scripts/doctor.mjs "$@"
    ;;
  backup)
    shift
    exec node scripts/backup.mjs --data-dir "$DATA_DIR" "$@"
    ;;
  restore-drill)
    shift
    exec node scripts/restore-drill.mjs "$@"
    ;;
  upgrade-preflight)
    shift
    exec node scripts/upgrade-preflight.mjs "$@"
    ;;
  shell|sh)
    # This rejects `docker compose run ... shell`; it is not a boundary against
    # `docker compose exec`, which is an explicitly authorized operator action.
    echo "generic shell passthrough is not a supported entrypoint command" >&2
    exit 64
    ;;
  *)
    # Deliberately do not provide a generic shell/exec passthrough. Operational
    # commands above are the supported container interface.
    echo "unsupported command: $1 (expected serve|serve-check|doctor|backup|restore-drill|upgrade-preflight)" >&2
    exit 64
    ;;
esac
