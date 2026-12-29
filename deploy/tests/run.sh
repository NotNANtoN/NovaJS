#!/usr/bin/env bash
set -Eeuo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
work_dir="$(mktemp -d)"
tests_run=0

cleanup() {
    rm -rf "$work_dir"
}
trap cleanup EXIT

fail() {
    printf 'FAIL: %s\n' "$*" >&2
    exit 1
}

assert_contains() {
    local file="$1"
    local expected="$2"

    grep -Fq -- "$expected" "$file" \
        || fail "${file} does not contain: ${expected}"
}

assert_not_contains() {
    local file="$1"
    local unexpected="$2"

    if grep -Fq -- "$unexpected" "$file"; then
        fail "${file} unexpectedly contains: ${unexpected}"
    fi
}

render_case() {
    local name="$1"
    local hostname="$2"
    local destination="${work_dir}/${name}"

    mkdir -p "$destination"
    CADDY_HOSTNAME="$hostname" \
        NOVA_DEPLOY_DIR="$destination" \
        bash "$repo_root/deploy/render_caddyfile.sh" 2>/dev/null
    assert_contains "${destination}/Caddyfile" ':80 {'
    assert_contains "${destination}/Caddyfile" \
        '@novajs_health path /__novajs_health'
    assert_contains "${destination}/Caddyfile" \
        'respond @novajs_health 204'
    assert_contains "${destination}/Caddyfile" \
        'reverse_proxy novajs:8200'
    assert_contains "${destination}/Caddyfile" 'encode gzip'
}

test_caddy_rendering() {
    render_case empty ''
    assert_not_contains "${work_dir}/empty/Caddyfile" 'default_sni'
    assert_not_contains "${work_dir}/empty/Caddyfile" 'https://'

    render_case hostname 'game.example.com'
    assert_contains "${work_dir}/hostname/Caddyfile" \
        'default_sni game.example.com'
    assert_contains "${work_dir}/hostname/Caddyfile" \
        'https://game.example.com {'
    assert_not_contains "${work_dir}/hostname/Caddyfile" 'profile shortlived'

    render_case ip '66.175.210.138'
    assert_contains "${work_dir}/ip/Caddyfile" \
        'default_sni 66.175.210.138'
    assert_contains "${work_dir}/ip/Caddyfile" \
        'https://66.175.210.138 {'
    assert_contains "${work_dir}/ip/Caddyfile" 'profile shortlived'
    assert_contains "${work_dir}/ip/Caddyfile" \
        'disable_tlsalpn_challenge'
    ((tests_run += 1))
}

test_asset_validation_rejects_bad_compose() {
    local fixture="${work_dir}/assets"
    local fake_bin="${work_dir}/asset-bin"
    local docker_log="${work_dir}/asset-docker.log"

    mkdir -p "${fixture}/scripts" "${fixture}/systemd" "$fake_bin"
    cp "$repo_root/docker-compose.yml" "$repo_root/Caddyfile" "$fixture/"
    cp "$repo_root/scripts/fetch_nova_data.sh" "${fixture}/scripts/"
    cp "$repo_root/deploy/render_caddyfile.sh" "${fixture}/scripts/"
    cp "$repo_root/deploy/novajs-updater.sh" "${fixture}/scripts/"
    cp "$repo_root/deploy/backup_player_data.sh" "${fixture}/scripts/"
    cp "$repo_root/deploy/"*.service "$repo_root/deploy/"*.timer \
        "${fixture}/systemd/"
    cat >"${fake_bin}/docker" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
printf '%s\n' "$*" >>"$DOCKER_LOG"
if [[ " $* " == *' config --quiet '* ]]; then
    exit 42
fi
exit 0
EOF
    chmod +x "${fake_bin}/docker"

    if PATH="${fake_bin}:${PATH}" DOCKER_LOG="$docker_log" \
        NOVA_IMAGE='ghcr.io/example/novajs:latest' \
        "$repo_root/deploy/novajs-updater.sh" \
        --validate-assets "$fixture"; then
        fail 'asset validation accepted a broken Compose file'
    fi
    assert_contains "$docker_log" 'config --quiet'
    assert_not_contains "$docker_log" 'pull caddy'
    ((tests_run += 1))
}

hostname_case() {
    local name="$1"
    local route_source="$2"
    local configured="$3"
    local mode="${4:-0644}"
    local fake_bin="${work_dir}/${name}-bin"
    local env_file="${work_dir}/${name}.env"

    mkdir -p "$fake_bin"
    cat >"${fake_bin}/ip" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
if [[ -z "$ROUTE_SOURCE" ]]; then
    exit 1
fi
printf 'local 1.1.1.1 dev eth0 src %s uid 0 \cache\n' "$ROUTE_SOURCE"
EOF
    chmod +x "${fake_bin}/ip"
    printf 'NOVA_IMAGE=ghcr.io/example/novajs:latest\nCADDY_HOSTNAME=%s\n' \
        "$configured" >"$env_file"
    chmod "$mode" "$env_file"

    PATH="${fake_bin}:${PATH}" ROUTE_SOURCE="$route_source" \
        "$repo_root/deploy/novajs-updater.sh" \
        --ensure-hostname "$env_file" >/dev/null 2>&1
    printf '%s\n' "$env_file"
}

test_hostname_detection() {
    local env_file

    env_file="$(hostname_case public '66.175.210.138' '')"
    assert_contains "$env_file" 'CADDY_HOSTNAME=66.175.210.138'

    # A hand-set hostname outranks whatever the interface reports.
    env_file="$(hostname_case configured '66.175.210.138' 'game.example.com')"
    assert_contains "$env_file" 'CADDY_HOSTNAME=game.example.com'
    assert_not_contains "$env_file" '66.175.210.138'

    # A private or missing address must not become a certificate subject.
    env_file="$(hostname_case private '192.168.1.20' '')"
    assert_contains "$env_file" 'CADDY_HOSTNAME='
    assert_not_contains "$env_file" '192.168.1.20'

    env_file="$(hostname_case carrier '100.64.3.9' '')"
    assert_not_contains "$env_file" '100.64.3.9'

    env_file="$(hostname_case absent '' '')"
    assert_contains "$env_file" 'CADDY_HOSTNAME='

    # Credentials live in this file, so rewriting it must not widen access.
    env_file="$(hostname_case perms '66.175.210.138' '' 0600)"
    assert_contains "$env_file" 'CADDY_HOSTNAME=66.175.210.138'
    local mode
    # GNU stat must come first: it accepts -f as --file-system and succeeds,
    # so a BSD-first probe never falls through and reports a filesystem dump.
    mode="$(stat -c '%a' "$env_file" 2>/dev/null || stat -f '%Lp' "$env_file")"
    if [[ "$mode" != '600' ]]; then
        fail "${env_file} became mode ${mode} instead of 600"
    fi
    ((tests_run += 1))
}

test_backup_retention() {
    local fake_bin="${work_dir}/backup-bin"
    local env_file="${work_dir}/backup.env"
    local s3_log="${work_dir}/s3cmd.log"
    local old_date
    local recent_date
    local old_url
    local recent_url

    local old_sqlite_url
    local recent_sqlite_url

    mkdir -p "$fake_bin"
    old_date="$(
        date -u -v-20d +%F 2>/dev/null \
            || date -u -d '20 days ago' +%F
    )"
    recent_date="$(
        date -u -v-2d +%F 2>/dev/null \
            || date -u -d '2 days ago' +%F
    )"
    old_url='s3://novajs-assets/novajs/player-backups/players-old.json'
    recent_url='s3://novajs-assets/novajs/player-backups/players-recent.json'
    old_sqlite_url='s3://novajs-assets/novajs/player-backups/players-old.sqlite'
    recent_sqlite_url='s3://novajs-assets/novajs/player-backups/players-recent.sqlite'
    cat >"$env_file" <<'EOF'
LINODE_BASE_URL=https://us-east-1.linodeobjects.com
LINODE_REGION=us-east-1
LINODE_BUCKET_NAME=novajs-assets
LINODE_BUCKET_KEY=test-key
LINODE_SECRET_KEY=test-secret
NOVA_PLAYER_BACKUP_RETENTION_DAYS=14
NOVA_PLAYER_BACKUP_PREFIX=novajs/player-backups
EOF
    cat >"${fake_bin}/s3cmd" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
for argument in "$@"; do
    if [[ "$argument" == 'ls' ]]; then
        printf '%s 03:17 100 %s\n' "$OLD_DATE" "$OLD_URL"
        printf '%s 03:17 100 %s\n' "$RECENT_DATE" "$RECENT_URL"
        printf '%s 03:17 100 %s\n' "$OLD_DATE" "$OLD_SQLITE_URL"
        printf '%s 03:17 100 %s\n' "$RECENT_DATE" "$RECENT_SQLITE_URL"
        exit 0
    fi
    if [[ "$argument" == 'rm' ]]; then
        printf '%s\n' "${*: -1}" >>"$S3_LOG"
        exit 0
    fi
done
exit 0
EOF
    chmod +x "${fake_bin}/s3cmd"

    PATH="${fake_bin}:${PATH}" \
        NOVA_ENV_FILE="$env_file" \
        OLD_DATE="$old_date" RECENT_DATE="$recent_date" \
        OLD_URL="$old_url" RECENT_URL="$recent_url" \
        OLD_SQLITE_URL="$old_sqlite_url" RECENT_SQLITE_URL="$recent_sqlite_url" \
        S3_LOG="$s3_log" \
        "$repo_root/deploy/backup_player_data.sh" --prune-only \
        >/dev/null
    assert_contains "$s3_log" "$old_url"
    assert_contains "$s3_log" "$old_sqlite_url"
    assert_not_contains "$s3_log" "$recent_url"
    assert_not_contains "$s3_log" "$recent_sqlite_url"
    ((tests_run += 1))
}

test_backup_sqlite_and_legacy_fallback() {
    local fake_bin="${work_dir}/backup-sqlite-bin"
    local env_file="${work_dir}/backup-sqlite.env"
    local data_sqlite="${work_dir}/data-sqlite"
    local data_legacy="${work_dir}/data-legacy"
    local s3_put_log="${work_dir}/s3-put.log"
    local docker_log="${work_dir}/backup-docker.log"
    local uploaded_copy="${work_dir}/uploaded-snapshot.sqlite"

    mkdir -p "$fake_bin" "$data_sqlite" "$data_legacy"
    cat >"$env_file" <<'EOF'
NOVA_IMAGE=ghcr.io/notnanton/novajs:latest
LINODE_BASE_URL=https://us-east-1.linodeobjects.com
LINODE_REGION=us-east-1
LINODE_BUCKET_NAME=novajs-assets
LINODE_BUCKET_KEY=test-key
LINODE_SECRET_KEY=test-secret
NOVA_PLAYER_BACKUP_RETENTION_DAYS=14
NOVA_PLAYER_BACKUP_PREFIX=novajs/player-backups
EOF

    cat >"${fake_bin}/s3cmd" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
for argument in "$@"; do
    if [[ "$argument" == 'ls' ]]; then
        exit 0
    fi
    if [[ "$argument" == 'put' ]]; then
        # Last two args are <local_path> <object_url>
        local_path="${*: -2:1}"
        object_url="${*: -1}"
        printf '%s -> %s\n' "$local_path" "$object_url" >>"$S3_PUT_LOG"
        if [[ -n "${CAPTURE_UPLOAD:-}" ]]; then
            cp "$local_path" "$CAPTURE_UPLOAD"
        fi
        exit 0
    fi
done
exit 0
EOF
    cat >"${fake_bin}/docker" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
printf '%s\n' "$*" >>"$DOCKER_LOG"
backup_host_dir=''
script_code=''
snapshot_ts=''
while (( $# > 0 )); do
    case "$1" in
        -v)
            if [[ "$2" == *':/backup' ]]; then
                backup_host_dir="${2%:/backup}"
            fi
            shift 2
            ;;
        -e)
            script_code="$2"
            snapshot_ts="$3"
            shift 3
            ;;
        *)
            shift
            ;;
    esac
done
if command -v bun >/dev/null 2>&1; then
    NOVA_BACKUP_DATA_DIR="$FAKE_DATA_DIR" \
        NOVA_BACKUP_OUT_DIR="$backup_host_dir" \
        bun -e "$script_code" "$snapshot_ts"
else
    if [[ -f "${FAKE_DATA_DIR}/players.sqlite" ]]; then
        cp "${FAKE_DATA_DIR}/players.sqlite" "${backup_host_dir}/players-${snapshot_ts}.sqlite"
        printf 'players-%s.sqlite\n' "$snapshot_ts" >"${backup_host_dir}/.snapshot_name"
    else
        cp "${FAKE_DATA_DIR}/players.json" "${backup_host_dir}/players-${snapshot_ts}.json"
        printf 'players-%s.json\n' "$snapshot_ts" >"${backup_host_dir}/.snapshot_name"
    fi
fi
EOF
    chmod +x "${fake_bin}/s3cmd" "${fake_bin}/docker"

    # 1. SQLite WAL backup: create a live WAL DB with uncheckpointed data
    if command -v bun >/dev/null 2>&1; then
        bun -e "
            import { Database } from 'bun:sqlite';
            const db = new Database(process.argv[1], { create: true });
            db.run('PRAGMA journal_mode = WAL;');
            db.run('CREATE TABLE players (token TEXT PRIMARY KEY, payload_json TEXT NOT NULL);');
            db.run('INSERT INTO players VALUES (?, ?);', 'pilot-wal', JSON.stringify({ credits: 42000 }));
            // Leave WAL uncheckpointed to verify VACUUM INTO captures WAL pages.
            db.close();
        " "${data_sqlite}/players.sqlite"
    else
        printf 'fake-sqlite' >"${data_sqlite}/players.sqlite"
    fi

    PATH="${fake_bin}:${PATH}" \
        NOVA_ENV_FILE="$env_file" \
        FAKE_DATA_DIR="$data_sqlite" \
        S3_PUT_LOG="$s3_put_log" \
        DOCKER_LOG="$docker_log" \
        CAPTURE_UPLOAD="$uploaded_copy" \
        "$repo_root/deploy/backup_player_data.sh" >/dev/null

    assert_contains "$docker_log" '--network none'
    assert_contains "$docker_log" '--user 1000:1000'
    assert_contains "$docker_log" '--entrypoint bun'
    assert_contains "$docker_log" 'novajs_player_data:/data'
    assert_contains "$s3_put_log" 's3://novajs-assets/novajs/player-backups/players-'
    assert_contains "$s3_put_log" '.sqlite'
    if command -v bun >/dev/null 2>&1; then
        bun -e "
            import { Database } from 'bun:sqlite';
            const db = new Database(process.argv[1], { readonly: true });
            const row = db.query('SELECT payload_json FROM players WHERE token = ?').get('pilot-wal');
            db.close(true);
            if (!row || JSON.parse(row.payload_json).credits !== 42000) {
                throw new Error('Uploaded SQLite backup missing WAL pilot row');
            }
        " "$uploaded_copy"
    fi

    # 1b. SQLite WAL backup when -wal and -shm sidecars are absent (cleanly closed DB)
    rm -f "${data_sqlite}/players.sqlite-wal" "${data_sqlite}/players.sqlite-shm" "$uploaded_copy"
    : >"$s3_put_log"
    PATH="${fake_bin}:${PATH}" \
        NOVA_ENV_FILE="$env_file" \
        FAKE_DATA_DIR="$data_sqlite" \
        S3_PUT_LOG="$s3_put_log" \
        DOCKER_LOG="$docker_log" \
        CAPTURE_UPLOAD="$uploaded_copy" \
        "$repo_root/deploy/backup_player_data.sh" >/dev/null

    assert_contains "$s3_put_log" '.sqlite'
    if command -v bun >/dev/null 2>&1; then
        bun -e "
            import { Database } from 'bun:sqlite';
            const db = new Database(process.argv[1], { readonly: true });
            const row = db.query('SELECT payload_json FROM players WHERE token = ?').get('pilot-wal');
            db.close(true);
            if (!row || JSON.parse(row.payload_json).credits !== 42000) {
                throw new Error('Backup without -wal/-shm sidecars missing pilot row');
            }
        " "$uploaded_copy"
    fi

    # 2. Legacy players.json fallback when players.sqlite does not exist yet
    : >"$s3_put_log"
    printf '{"legacyPilot":{"credits":5000}}\n' >"${data_legacy}/players.json"
    PATH="${fake_bin}:${PATH}" \
        NOVA_ENV_FILE="$env_file" \
        FAKE_DATA_DIR="$data_legacy" \
        S3_PUT_LOG="$s3_put_log" \
        DOCKER_LOG="$docker_log" \
        CAPTURE_UPLOAD='' \
        "$repo_root/deploy/backup_player_data.sh" >/dev/null

    assert_contains "$s3_put_log" '.json'
    ((tests_run += 1))
}

test_backup_env_overrides() {
    local fake_bin="${work_dir}/backup-env-bin"
    local env_file="${work_dir}/backup-override.env"
    local s3_log="${work_dir}/s3cmd-override.log"
    local s3_ls_log="${work_dir}/s3cmd-ls.log"
    local five_days_ago
    local one_day_ago
    local old_url
    local recent_url

    mkdir -p "$fake_bin"
    five_days_ago="$(
        date -u -v-5d +%F 2>/dev/null \
            || date -u -d '5 days ago' +%F
    )"
    one_day_ago="$(
        date -u -v-1d +%F 2>/dev/null \
            || date -u -d '1 day ago' +%F
    )"
    old_url='s3://novajs-assets/custom/backups/players-five-days.json'
    recent_url='s3://novajs-assets/custom/backups/players-one-day.json'
    cat >"$env_file" <<'EOF'
LINODE_BASE_URL=https://us-east-1.linodeobjects.com
LINODE_REGION=us-east-1
LINODE_BUCKET_NAME=novajs-assets
LINODE_BUCKET_KEY=test-key
LINODE_SECRET_KEY=test-secret
NOVA_PLAYER_BACKUP_RETENTION_DAYS=3
NOVA_PLAYER_BACKUP_PREFIX=custom/backups
EOF
    cat >"${fake_bin}/s3cmd" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
for argument in "$@"; do
    if [[ "$argument" == 'ls' ]]; then
        printf '%s\n' "${*: -1}" >>"$S3_LS_LOG"
        printf '%s 03:17 100 %s\n' "$OLD_DATE" "$OLD_URL"
        printf '%s 03:17 100 %s\n' "$RECENT_DATE" "$RECENT_URL"
        exit 0
    fi
    if [[ "$argument" == 'rm' ]]; then
        printf '%s\n' "${*: -1}" >>"$S3_LOG"
        exit 0
    fi
done
exit 0
EOF
    chmod +x "${fake_bin}/s3cmd"

    # Unset outer env vars so overrides MUST come from .env
    env -u NOVA_PLAYER_BACKUP_RETENTION_DAYS -u NOVA_PLAYER_BACKUP_PREFIX \
        PATH="${fake_bin}:${PATH}" \
        NOVA_ENV_FILE="$env_file" \
        OLD_DATE="$five_days_ago" RECENT_DATE="$one_day_ago" \
        OLD_URL="$old_url" RECENT_URL="$recent_url" \
        S3_LOG="$s3_log" S3_LS_LOG="$s3_ls_log" \
        "$repo_root/deploy/backup_player_data.sh" --prune-only \
        >/dev/null
    assert_contains "$s3_ls_log" 's3://novajs-assets/custom/backups/'
    assert_contains "$s3_log" "$old_url"
    assert_not_contains "$s3_log" "$recent_url"
    ((tests_run += 1))
}

test_fetch_nova_data_preserves_existing_on_failure() {
    local data_dir="${work_dir}/Nova_Data"
    local fake_bin="${work_dir}/fetch-bin"
    local old_sha='1111111111111111111111111111111111111111111111111111111111111111'
    local new_sha='2222222222222222222222222222222222222222222222222222222222222222'

    mkdir -p "${data_dir}/Nova Files" "${data_dir}/Plug-ins" "$fake_bin"
    printf 'existing-retail-data' >"${data_dir}/Nova Files/sentinel.ndat"
    printf '%s\n' "$old_sha" >"${data_dir}/.nova-data.sha256"

    cat >"${fake_bin}/curl" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
out=''
while (( $# > 0 )); do
    if [[ "$1" == '--output' ]]; then
        out="$2"
        shift 2
        continue
    fi
    shift
done
printf 'corrupted-archive-bytes' >"$out"
EOF
    chmod +x "${fake_bin}/curl"

    if PATH="${fake_bin}:${PATH}" \
        NOVA_DATA_DIR="$data_dir" \
        NOVA_DATA_SHA256="$new_sha" \
        NOVA_DATA_URL='https://example.invalid/nova-data.tar.gz' \
        bash "$repo_root/scripts/fetch_nova_data.sh" >/dev/null 2>&1; then
        fail 'fetch_nova_data.sh unexpectedly succeeded with mismatched checksum'
    fi
    if [[ ! -f "${data_dir}/Nova Files/sentinel.ndat" ]]; then
        fail 'fetch_nova_data.sh deleted existing Nova_Data after a failed refresh'
    fi
    assert_contains "${data_dir}/Nova Files/sentinel.ndat" 'existing-retail-data'
    assert_contains "${data_dir}/.nova-data.sha256" "$old_sha"
    ((tests_run += 1))
}

test_updater_skips_self_overwrite_and_rolls_back() {
    local fake_bin="${work_dir}/updater-bin"
    local deploy_dir="${work_dir}/updater-deploy"
    local systemd_dir="${work_dir}/updater-systemd"
    local data_dir="${work_dir}/updater-data"
    local lock_file="${work_dir}/updater.lock"
    local docker_log="${work_dir}/updater-docker.log"
    local updater_during_fetch="${work_dir}/updater-during-fetch.txt"
    local old_digest='sha256:1111111111111111111111111111111111111111111111111111111111111111'
    local new_digest='sha256:2222222222222222222222222222222222222222222222222222222222222222'

    mkdir -p "$fake_bin" "${deploy_dir}/scripts" "$systemd_dir" "$data_dir"
    cat >"${deploy_dir}/.env" <<EOF
NOVA_IMAGE=ghcr.io/notnanton/novajs:latest
CADDY_HOSTNAME=example.invalid
NOVA_DATA_DIR=${data_dir}
EOF
    printf '%s\n' "$old_digest" >"${deploy_dir}/.deployed-image-digest"
    printf 'OLD-COMPOSE\n' >"${deploy_dir}/docker-compose.yml"
    printf 'OLD-UPDATER-SCRIPT\n' >"${deploy_dir}/scripts/novajs-updater.sh"
    chmod 0755 "${deploy_dir}/scripts/novajs-updater.sh"

    cat >"${fake_bin}/flock" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
    cat >"${fake_bin}/systemctl" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
    cat >"${fake_bin}/jq" <<'EOF'
#!/usr/bin/env bash
cat >/dev/null
printf 'fake-token\n'
EOF
    cat >"${fake_bin}/curl" <<'EOF'
#!/usr/bin/env bash
# Succeed on GHCR token + manifest HEAD; fail on local readiness health probes.
for arg in "$@"; do
    case "$arg" in
        *ghcr.io/token*)
            printf '{"token":"fake-token"}\n'
            exit 0
            ;;
        *ghcr.io/v2/*)
            out=''
            prev=''
            for a in "$@"; do
                if [[ "$prev" == '-D' ]]; then
                    out="$a"
                    break
                fi
                prev="$a"
            done
            if [[ -n "$out" ]]; then
                printf 'HTTP/1.1 200 OK\r\ndocker-content-digest: %s\r\n\r\n' "$NEW_DIGEST" >"$out"
            fi
            exit 0
            ;;
        *127.0.0.1*)
            exit 22
            ;;
    esac
done
exit 0
EOF
    cat >"${fake_bin}/docker" <<'EOF'
#!/usr/bin/env bash
printf '%s | NOVA_IMAGE=%s\n' "$*" "${NOVA_IMAGE:-}" >>"$DOCKER_LOG"
case "$1" in
    pull)
        exit 0
        ;;
    create)
        printf 'fake-extract-container\n'
        exit 0
        ;;
    cp)
        dest="${3}"
        mkdir -p "${dest}/scripts" "${dest}/systemd"
        printf 'NEW-COMPOSE\n' >"${dest}/docker-compose.yml"
        printf 'NEW-CADDY\n' >"${dest}/Caddyfile"
        cat >"${dest}/scripts/fetch_nova_data.sh" <<FETCH
#!/usr/bin/env bash
cat "${DEPLOY_DIR}/scripts/novajs-updater.sh" >"${UPDATER_DURING_FETCH}"
exit 0
FETCH
        printf '#!/usr/bin/env bash\nexit 0\n' >"${dest}/scripts/render_caddyfile.sh"
        printf '#!/usr/bin/env bash\nexit 0\n' >"${dest}/scripts/backup_player_data.sh"
        printf '#!/usr/bin/env bash\n# NEW-UPDATER-SCRIPT\nexit 0\n' >"${dest}/scripts/novajs-updater.sh"
        printf '[Unit]\n' >"${dest}/systemd/novajs-updater.service"
        printf '[Timer]\n' >"${dest}/systemd/novajs-updater.timer"
        printf '[Unit]\n' >"${dest}/systemd/novajs-player-backup.service"
        printf '[Timer]\n' >"${dest}/systemd/novajs-player-backup.timer"
        chmod +x "${dest}/scripts/"*.sh
        exit 0
        ;;
    rm|tag|run)
        exit 0
        ;;
    compose)
        for arg in "$@"; do
            if [[ "$arg" == '--images' ]]; then
                printf 'caddy:2-alpine\n'
            fi
        done
        exit 0
        ;;
    inspect)
        printf 'running\n'
        exit 0
        ;;
esac
exit 0
EOF
    chmod +x "${fake_bin}/flock" "${fake_bin}/systemctl" "${fake_bin}/jq" "${fake_bin}/curl" "${fake_bin}/docker"

    if PATH="${fake_bin}:${PATH}" \
        NOVA_DEPLOY_DIR="$deploy_dir" \
        NOVA_ENV_FILE="${deploy_dir}/.env" \
        NOVA_UPDATER_LOCK_FILE="$lock_file" \
        NOVA_SYSTEMD_DIR="$systemd_dir" \
        NOVA_HEALTH_ATTEMPTS=1 \
        NOVA_HEALTH_SLEEP_SECONDS=0 \
        NEW_DIGEST="$new_digest" \
        DOCKER_LOG="$docker_log" \
        DEPLOY_DIR="$deploy_dir" \
        UPDATER_DURING_FETCH="$updater_during_fetch" \
        bash "$repo_root/deploy/novajs-updater.sh" >/dev/null 2>&1; then
        fail 'novajs-updater.sh unexpectedly succeeded when health probes failed'
    fi

    # 1. Running updater script was NOT overwritten in-place before health checks!
    assert_contains "$updater_during_fetch" 'OLD-UPDATER-SCRIPT'
    assert_contains "${deploy_dir}/scripts/novajs-updater.sh" 'OLD-UPDATER-SCRIPT'
    # 2. Failed deploy restored previous docker-compose.yml and rolled back container to old_digest!
    assert_contains "${deploy_dir}/docker-compose.yml" 'OLD-COMPOSE'
    assert_contains "$docker_log" "tag ghcr.io/notnanton/novajs@${old_digest} ghcr.io/notnanton/novajs:latest"
    assert_contains "$docker_log" "NOVA_IMAGE=ghcr.io/notnanton/novajs@${old_digest}"
    # 3. Failed deploy must NOT prune unused images (rollback image must remain cached)!
    assert_not_contains "$docker_log" 'image prune'

    bash -n "$repo_root/deploy/novajs-updater.sh"
    bash -n "$repo_root/deploy/backup_player_data.sh"
    bash -n "$repo_root/scripts/fetch_nova_data.sh"
    ((tests_run += 1))
}

test_updater_prunes_old_images_after_healthy_deploy() {
    local fake_bin="${work_dir}/prune-bin"
    local deploy_dir="${work_dir}/prune-deploy"
    local systemd_dir="${work_dir}/prune-systemd"
    local data_dir="${work_dir}/prune-data"
    local lock_file="${work_dir}/prune.lock"
    local docker_log="${work_dir}/prune-docker.log"
    local old_digest='sha256:1111111111111111111111111111111111111111111111111111111111111111'
    local new_digest='sha256:3333333333333333333333333333333333333333333333333333333333333333'

    mkdir -p "$fake_bin" "${deploy_dir}/scripts" "$systemd_dir" "$data_dir"
    cat >"${deploy_dir}/.env" <<EOF
NOVA_IMAGE=ghcr.io/notnanton/novajs:latest
CADDY_HOSTNAME=example.invalid
NOVA_DATA_DIR=${data_dir}
NOVA_IMAGE_PRUNE_UNTIL=48h
EOF
    printf '%s\n' "$old_digest" >"${deploy_dir}/.deployed-image-digest"

    cat >"${fake_bin}/flock" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
    cat >"${fake_bin}/systemctl" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
    cat >"${fake_bin}/jq" <<'EOF'
#!/usr/bin/env bash
cat >/dev/null
printf 'fake-token\n'
EOF
    cat >"${fake_bin}/curl" <<'EOF'
#!/usr/bin/env bash
for arg in "$@"; do
    case "$arg" in
        *ghcr.io/token*)
            printf '{"token":"fake-token"}\n'
            exit 0
            ;;
        *ghcr.io/v2/*)
            out=''
            prev=''
            for a in "$@"; do
                if [[ "$prev" == '-D' ]]; then
                    out="$a"
                    break
                fi
                prev="$a"
            done
            if [[ -n "$out" ]]; then
                printf 'HTTP/1.1 200 OK\r\ndocker-content-digest: %s\r\n\r\n' "$NEW_DIGEST" >"$out"
            fi
            exit 0
            ;;
        *127.0.0.1*)
            exit 0
            ;;
    esac
done
exit 0
EOF
    cat >"${fake_bin}/docker" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$DOCKER_LOG"
case "$1" in
    pull|rm|tag|run)
        exit 0
        ;;
    image)
        if [[ "${FAIL_PRUNE:-0}" == '1' ]]; then
            exit 1
        fi
        exit 0
        ;;
    create)
        printf 'fake-extract-container\n'
        exit 0
        ;;
    cp)
        dest="${3}"
        mkdir -p "${dest}/scripts" "${dest}/systemd"
        printf 'NEW-COMPOSE\n' >"${dest}/docker-compose.yml"
        printf 'NEW-CADDY\n' >"${dest}/Caddyfile"
        printf '#!/usr/bin/env bash\nexit 0\n' >"${dest}/scripts/fetch_nova_data.sh"
        printf '#!/usr/bin/env bash\nexit 0\n' >"${dest}/scripts/render_caddyfile.sh"
        printf '#!/usr/bin/env bash\nexit 0\n' >"${dest}/scripts/backup_player_data.sh"
        printf '#!/usr/bin/env bash\nexit 0\n' >"${dest}/scripts/novajs-updater.sh"
        printf '[Unit]\n' >"${dest}/systemd/novajs-updater.service"
        printf '[Timer]\n' >"${dest}/systemd/novajs-updater.timer"
        printf '[Unit]\n' >"${dest}/systemd/novajs-player-backup.service"
        printf '[Timer]\n' >"${dest}/systemd/novajs-player-backup.timer"
        chmod +x "${dest}/scripts/"*.sh
        exit 0
        ;;
    compose)
        for arg in "$@"; do
            if [[ "$arg" == '--images' ]]; then
                printf 'caddy:2-alpine\n'
            elif [[ "$arg" == '-q' ]]; then
                printf 'fake-container-id\n'
            fi
        done
        exit 0
        ;;
    inspect)
        if [[ "$*" == *'Health'* ]]; then
            printf 'healthy\n'
        else
            printf 'running\n'
        fi
        exit 0
        ;;
esac
exit 0
EOF
    chmod +x "${fake_bin}/flock" "${fake_bin}/systemctl" "${fake_bin}/jq" "${fake_bin}/curl" "${fake_bin}/docker"

    # 1. Healthy deploy runs docker image prune honoring NOVA_IMAGE_PRUNE_UNTIL from .env
    env -u NOVA_IMAGE_PRUNE_UNTIL \
        PATH="${fake_bin}:${PATH}" \
        NOVA_DEPLOY_DIR="$deploy_dir" \
        NOVA_ENV_FILE="${deploy_dir}/.env" \
        NOVA_UPDATER_LOCK_FILE="$lock_file" \
        NOVA_SYSTEMD_DIR="$systemd_dir" \
        NOVA_HEALTH_ATTEMPTS=1 \
        NOVA_HEALTH_SLEEP_SECONDS=0 \
        NEW_DIGEST="$new_digest" \
        DOCKER_LOG="$docker_log" \
        bash "$repo_root/deploy/novajs-updater.sh" >/dev/null
    assert_contains "$docker_log" 'image prune --all --force --filter until=48h'
    assert_contains "${deploy_dir}/.deployed-image-digest" "$new_digest"

    # 2. A warning/failure from docker image prune must NOT fail or roll back a healthy deploy
    : >"$docker_log"
    env -u NOVA_IMAGE_PRUNE_UNTIL \
        PATH="${fake_bin}:${PATH}" \
        NOVA_DEPLOY_DIR="$deploy_dir" \
        NOVA_ENV_FILE="${deploy_dir}/.env" \
        NOVA_UPDATER_LOCK_FILE="$lock_file" \
        NOVA_SYSTEMD_DIR="$systemd_dir" \
        NOVA_HEALTH_ATTEMPTS=1 \
        NOVA_HEALTH_SLEEP_SECONDS=0 \
        NEW_DIGEST="$new_digest" \
        DOCKER_LOG="$docker_log" \
        FAIL_PRUNE=1 \
        bash "$repo_root/deploy/novajs-updater.sh" >/dev/null 2>&1
    assert_contains "$docker_log" 'image prune --all --force --filter until=48h'
    assert_contains "${deploy_dir}/.deployed-image-digest" "$new_digest"

    # 3. NOVA_IMAGE_PRUNE_UNTIL=off skips pruning cleanly
    : >"$docker_log"
    sed 's/NOVA_IMAGE_PRUNE_UNTIL=48h/NOVA_IMAGE_PRUNE_UNTIL=off/' \
        "${deploy_dir}/.env" >"${deploy_dir}/.env.tmp"
    mv "${deploy_dir}/.env.tmp" "${deploy_dir}/.env"
    env -u NOVA_IMAGE_PRUNE_UNTIL \
        PATH="${fake_bin}:${PATH}" \
        NOVA_DEPLOY_DIR="$deploy_dir" \
        NOVA_ENV_FILE="${deploy_dir}/.env" \
        NOVA_UPDATER_LOCK_FILE="$lock_file" \
        NOVA_SYSTEMD_DIR="$systemd_dir" \
        NOVA_HEALTH_ATTEMPTS=1 \
        NOVA_HEALTH_SLEEP_SECONDS=0 \
        NEW_DIGEST="$new_digest" \
        DOCKER_LOG="$docker_log" \
        bash "$repo_root/deploy/novajs-updater.sh" >/dev/null
    assert_not_contains "$docker_log" 'image prune'

    # 4. Omitting NOVA_IMAGE_PRUNE_UNTIL falls back to default 24h prune window
    : >"$docker_log"
    grep -v '^NOVA_IMAGE_PRUNE_UNTIL=' "${deploy_dir}/.env" >"${deploy_dir}/.env.tmp"
    mv "${deploy_dir}/.env.tmp" "${deploy_dir}/.env"
    env -u NOVA_IMAGE_PRUNE_UNTIL \
        PATH="${fake_bin}:${PATH}" \
        NOVA_DEPLOY_DIR="$deploy_dir" \
        NOVA_ENV_FILE="${deploy_dir}/.env" \
        NOVA_UPDATER_LOCK_FILE="$lock_file" \
        NOVA_SYSTEMD_DIR="$systemd_dir" \
        NOVA_HEALTH_ATTEMPTS=1 \
        NOVA_HEALTH_SLEEP_SECONDS=0 \
        NEW_DIGEST="$new_digest" \
        DOCKER_LOG="$docker_log" \
        bash "$repo_root/deploy/novajs-updater.sh" >/dev/null
    assert_contains "$docker_log" 'image prune --all --force --filter until=24h'

    ((tests_run += 1))
}

test_caddy_rendering
test_asset_validation_rejects_bad_compose
test_hostname_detection
test_backup_retention
test_backup_sqlite_and_legacy_fallback
test_backup_env_overrides
test_fetch_nova_data_preserves_existing_on_failure
test_updater_skips_self_overwrite_and_rolls_back
test_updater_prunes_old_images_after_healthy_deploy
printf 'Ran %s deployment test groups; 0 failed.\n' "$tests_run"
