#!/bin/sh
#
# Detect content changes made through Docker bind mounts and notify DSM/
# Synology Drive by touching the file from the NAS host namespace.
#
# Usage:
#   sh synology-drive-notify.sh [absolute-file-path]
#
# Run this script on the Synology NAS (not inside the Docker container).

set -eu

FILE=${1:-/volume1/homes/willadmin/SynologyDrive/obsidian/will的知识库/随手贴/随手贴.md}
POLL_SECONDS=${POLL_SECONDS:-1}
LOCK_DIR=${LOCK_DIR:-/tmp/clipvault-drive-notify.lock}

log() {
    printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"
}

hash_file() {
    if [ -f "$FILE" ]; then
        sha256sum "$FILE" 2>/dev/null | awk '{print $1}'
    else
        printf ''
    fi
}

if ! command -v sha256sum >/dev/null 2>&1; then
    log "ERROR: sha256sum is required."
    exit 1
fi

if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    log "Another watcher may already be running (lock: $LOCK_DIR). Exiting."
    exit 0
fi

cleanup() {
    rmdir "$LOCK_DIR" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 0' HUP INT TERM

log "Watching: $FILE"
last_hash=''
while [ -z "$last_hash" ]; do
    last_hash=$(hash_file)
    if [ -z "$last_hash" ]; then
        log "Waiting for file to exist..."
        sleep "$POLL_SECONDS"
    fi
done
log "Initial content hash recorded."

candidate_hash=''
while :; do
    sleep "$POLL_SECONDS"
    current_hash=$(hash_file)

    # Ignore a temporarily missing file (e.g. during atomic replacement).
    [ -n "$current_hash" ] || continue
    [ "$current_hash" != "$last_hash" ] || {
        candidate_hash=''
        continue
    }

    # Require the new content hash to be observed twice before notifying.
    if [ "$current_hash" = "$candidate_hash" ]; then
        if touch "$FILE"; then
            last_hash=$current_hash
            candidate_hash=''
            log "Detected content change; issued host-side touch notification."
        else
            log "WARNING: touch failed for $FILE"
            candidate_hash=''
        fi
    else
        candidate_hash=$current_hash
    fi
done
