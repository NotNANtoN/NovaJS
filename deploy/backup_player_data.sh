#!/usr/bin/env bash
set -Eeuo pipefail

deploy_dir="${NOVA_DEPLOY_DIR:-/opt/novajs}"
env_file="${NOVA_ENV_FILE:-${deploy_dir}/.env}"
work_dir=''
listing_file=''

cleanup() {
    if [[ -n "$work_dir" ]]; then
        rm -rf "$work_dir"
    fi
    if [[ -n "$listing_file" ]]; then
        rm -f "$listing_file"
    fi
}
trap cleanup EXIT

if [[ ! -f "$env_file" ]]; then
    printf 'Missing %s; player backup cannot run.\n' "$env_file" >&2
    exit 1
fi

set -a
# shellcheck disable=SC1090
. "$env_file"
set +a

retention_days="${NOVA_PLAYER_BACKUP_RETENTION_DAYS:-14}"
object_prefix="${NOVA_PLAYER_BACKUP_PREFIX:-novajs/player-backups}"
backup_image="${NOVA_BACKUP_IMAGE:-${NOVA_IMAGE:-oven/bun:1.4.3-slim}}"

if [[ ! "$retention_days" =~ ^[1-9][0-9]*$ ]]; then
    printf '%s\n' \
        'NOVA_PLAYER_BACKUP_RETENTION_DAYS must be a positive integer.' >&2
    exit 1
fi
if [[ "$object_prefix" =~ [[:space:]] || "$object_prefix" == *'..'* ]]; then
    printf '%s\n' \
        'NOVA_PLAYER_BACKUP_PREFIX cannot contain whitespace or "..".' >&2
    exit 1
fi
object_prefix="${object_prefix#/}"
object_prefix="${object_prefix%/}"
if [[ -z "$object_prefix" ]]; then
    printf '%s\n' 'NOVA_PLAYER_BACKUP_PREFIX cannot be empty.' >&2
    exit 1
fi

missing=()
for variable in LINODE_BASE_URL LINODE_BUCKET_NAME LINODE_BUCKET_KEY \
    LINODE_SECRET_KEY; do
    if [[ -z "${!variable:-}" ]]; then
        missing+=("$variable")
    fi
done
if (( ${#missing[@]} > 0 )); then
    printf 'Player backup is missing Object Storage values: %s\n' \
        "${missing[*]}" >&2
    exit 1
fi

command -v s3cmd >/dev/null 2>&1 || {
    printf '%s\n' 's3cmd is required for player backups.' >&2
    exit 1
}

endpoint_host="${LINODE_BASE_URL#*://}"
endpoint_host="${endpoint_host%/}"
s3cmd=(
    s3cmd
    "--host=${endpoint_host}"
    "--host-bucket=%(bucket)s.${endpoint_host}"
    "--access_key=${LINODE_BUCKET_KEY}"
    "--secret_key=${LINODE_SECRET_KEY}"
    "--region=${LINODE_REGION:-us-east-1}"
    --no-progress
)
storage_root="s3://${LINODE_BUCKET_NAME}/${object_prefix}"

parse_utc_epoch() {
    local timestamp="$1"

    if date -u -d "$timestamp" +%s >/dev/null 2>&1; then
        date -u -d "$timestamp" +%s
    else
        date -j -u -f '%Y-%m-%d %H:%M:%S' "$timestamp" +%s
    fi
}

prune_backups() {
    local cutoff_epoch
    local modified_date
    local modified_time
    local object_size
    local object_url
    local modified_epoch
    local pruned=0

    cutoff_epoch="$(( $(date -u +%s) - retention_days * 86400 ))"
    listing_file="$(mktemp)"
    "${s3cmd[@]}" ls "${storage_root}/" >"$listing_file"
    while read -r modified_date modified_time object_size object_url; do
        if [[ ! "$modified_date" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ \
            || ! "$modified_time" =~ ^[0-9]{2}:[0-9]{2}$ \
            || ! "$object_size" =~ ^[0-9]+$ \
            || ( "$object_url" != "${storage_root}/players-"*.sqlite \
                && "$object_url" != "${storage_root}/players-"*.json ) ]]; then
            continue
        fi
        modified_epoch="$(
            parse_utc_epoch "${modified_date} ${modified_time}:00"
        )"
        if (( modified_epoch < cutoff_epoch )); then
            "${s3cmd[@]}" rm "$object_url"
            printf 'Pruned expired player backup %s.\n' "$object_url"
            ((pruned += 1))
        fi
    done <"$listing_file"
    rm -f "$listing_file"
    listing_file=''
    printf 'Player backup retention pruned %s object(s).\n' "$pruned"
}

if [[ "${1:-}" == '--prune-only' ]]; then
    prune_backups
    exit 0
fi
if (( $# > 0 )); then
    printf 'Usage: %s [--prune-only]\n' "$0" >&2
    exit 2
fi

command -v docker >/dev/null 2>&1 || {
    printf '%s\n' 'docker is required for player backups.' >&2
    exit 1
}

work_dir="$(mktemp -d)"
backup_out_dir="${work_dir}/out"
mkdir -p "$backup_out_dir"
# work_dir is 0700 root-only; allow the non-root bun user inside the container
# to write the snapshot into /backup without widening host-side access.
chmod 0777 "$backup_out_dir"

snapshot_ts="$(date -u +%Y-%m-%dT%H-%M-%SZ)"

read -r -d '' backup_script <<'EOF' || true
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const ts = process.argv[1];
const dataDir = process.env.NOVA_BACKUP_DATA_DIR || "/data";
const outDir = process.env.NOVA_BACKUP_OUT_DIR || "/backup";
const sqlitePath = path.join(dataDir, "players.sqlite");
const jsonPath = path.join(dataDir, "players.json");

if (existsSync(sqlitePath)) {
    const name = `players-${ts}.sqlite`;
    const dest = path.join(outDir, name);
    // Open readwrite (create: false) so SQLite WAL can map/create the -shm
    // shared-memory index when absent while VACUUM INTO emits an isolated snapshot.
    const src = new Database(sqlitePath, { readwrite: true, create: false });
    try {
        src.run("PRAGMA busy_timeout = 5000;");
        src.run("VACUUM INTO ?;", dest);
    } finally {
        src.close(true);
    }
    const verify = new Database(dest, { readonly: true });
    try {
        const integrity = verify.query("PRAGMA integrity_check;").get();
        if (!integrity || integrity.integrity_check !== "ok") {
            throw new Error(`SQLite backup failed integrity_check: ${JSON.stringify(integrity)}`);
        }
        const playersTable = verify
            .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'players';")
            .get();
        if (!playersTable) {
            throw new Error("SQLite backup is missing players table");
        }
    } finally {
        verify.close(true);
    }
    writeFileSync(path.join(outDir, ".snapshot_name"), `${name}\n`, "utf8");
} else if (existsSync(jsonPath)) {
    const name = `players-${ts}.json`;
    const dest = path.join(outDir, name);
    copyFileSync(jsonPath, dest);
    const parsed = JSON.parse(readFileSync(dest, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Legacy players.json backup is not a JSON object");
    }
    writeFileSync(path.join(outDir, ".snapshot_name"), `${name}\n`, "utf8");
} else {
    throw new Error(`Neither ${sqlitePath} nor ${jsonPath} exists`);
}
EOF

# Mount novajs_player_data read-write as UID/GID 1000:1000 (matching the
# runtime container's non-root bun user) so SQLite WAL can map/create the -shm
# index without leaving root-owned files, then emit an ACID snapshot via VACUUM INTO.
docker run --rm --network none \
    --user 1000:1000 \
    --entrypoint bun \
    -v novajs_player_data:/data \
    -v "${backup_out_dir}:/backup" \
    "$backup_image" \
    -e "$backup_script" "$snapshot_ts"

if [[ ! -f "${backup_out_dir}/.snapshot_name" ]]; then
    printf '%s\n' 'Backup container did not produce a snapshot name.' >&2
    exit 1
fi
snapshot_name="$(cat "${backup_out_dir}/.snapshot_name")"
if [[ ! "$snapshot_name" =~ ^players-[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}Z\.(sqlite|json)$ ]]; then
    printf 'Unexpected snapshot filename: %s\n' "$snapshot_name" >&2
    exit 1
fi
snapshot_path="${backup_out_dir}/${snapshot_name}"
if [[ ! -s "$snapshot_path" ]]; then
    printf 'Backup snapshot is missing or empty: %s\n' "$snapshot_path" >&2
    exit 1
fi

object_url="${storage_root}/${snapshot_name}"
chmod 0600 "$snapshot_path"
"${s3cmd[@]}" put "$snapshot_path" "$object_url"
printf 'Uploaded consistent player backup to %s.\n' "$object_url"
prune_backups
