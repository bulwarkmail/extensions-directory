#!/usr/bin/env bash
# Deploys a release of the extension directory on mail.rath.li.
#
# Installed as /usr/local/bin/extdir-deploy and run as the `bw-deploy` user
# through a forced command on the deploy key in
# /home/bw-deploy/.ssh/authorized_keys:
#
#   command="/usr/local/bin/extdir-deploy",restrict ssh-ed25519 AAAA... extension directory
#
# so the key can do nothing but this. Re-install it by hand when this file
# changes. The requested action comes in SSH_ORIGINAL_COMMAND:
#
#   deploy <sha>   read a release tarball (built by .github/workflows/deploy.yml)
#                  from stdin, back up the database, migrate, switch, check
#   rollback       switch back to the previous release
#   status         print the current release and the last few
#
# Layout under /opt/extension-directory:
#   data/                  shared across releases (group extdir; bw-deploy cannot read it)
#   releases/<time>-<sha>/ unpacked standalone builds, newest five kept (owned by bw-deploy)
#   current -> releases/…  what extension-directory.service and extension-directory-worker.service run
#   next -> releases/…     temporary link while extension-directory-migrate.service runs
#   backups/               database copy taken before each deploy, ten kept
# The settings are in /etc/bulwarkmail/extension-directory.env, which only root
# reads: systemd hands them to the services.
# Only the three systemd service calls use sudo (allowed in /etc/sudoers.d/bw-deploy).
set -euo pipefail

BASE=/opt/extension-directory
WEB_SERVICE=extension-directory.service
WORKER_SERVICE=extension-directory-worker.service
MIGRATE_SERVICE=extension-directory-migrate.service
PORT=3004
KEEP_RELEASES=5
KEEP_BACKUPS=10

log() { echo "[extdir-deploy] $*"; }

healthy() {
  for _ in $(seq 1 30); do
    if curl -fsS -o /dev/null "http://127.0.0.1:${PORT}/api/v1/stats" &&
       curl -fsS -o /dev/null "http://127.0.0.1:${PORT}/"; then
      return 0
    fi
    sleep 2
  done
  return 1
}

run_current() {
  sudo -n /usr/bin/systemctl restart "$WEB_SERVICE" &&
    sudo -n /usr/bin/systemctl restart "$WORKER_SERVICE"
}

refuse_foreign_links() {
  local rel real_rel link target
  rel=$1
  real_rel=$(realpath -m "$rel")
  while IFS= read -r -d '' link; do
    target=$(realpath -m "$link" 2>/dev/null) || {
      log "unresolvable link: ${link#"$rel"/}"
      return 1
    }
    [[ "$target" == "$real_rel"/* ]] || {
      log "link out of the release: ${link#"$rel"/}"
      return 1
    }
  done < <(find "$rel" -type l -print0)
}

releases_newest_first() {
  find "$BASE/releases" -mindepth 1 -maxdepth 1 -type d | sort -r
}

prune_old_releases() {
  local cur old dir
  cur=$(current_release)
  old=$({ releases_newest_first | grep -vxF "$cur" || true; } | tail -n +"$KEEP_RELEASES")
  [[ -n "$old" ]] || return 0
  while IFS= read -r dir; do
    [[ -n "$dir" && "$dir" == "$BASE"/releases/* ]] || continue
    rm -rf -- "$dir" || log "could not remove $dir"
  done <<< "$old"
}

prune_old_backups() {
  local old file
  old=$(find "$BASE/backups" -mindepth 1 -maxdepth 1 -type f -name 'extensions-*.db' | sort -r | tail -n +"$((KEEP_BACKUPS + 1))")
  [[ -n "$old" ]] || return 0
  while IFS= read -r file; do
    [[ -n "$file" && "$file" == "$BASE"/backups/extensions-*.db ]] || continue
    rm -f -- "$file" || log "could not remove $file"
  done <<< "$old"
}

# Point `current` at a release atomically.
switch_to() {
  ln -sfn "$1" "$BASE/current.next"
  mv -Tf "$BASE/current.next" "$BASE/current"
}

current_release() {
  [[ -L "$BASE/current" ]] || return 0
  local target
  target=$(readlink -f "$BASE/current" 2>/dev/null) || return 0
  if [[ "$target" == "$BASE"/releases/* && -d "$target" ]]; then
    echo "$target"
  fi
  return 0
}

cmd=${SSH_ORIGINAL_COMMAND:-${1:-}}
mkdir -p "$BASE/releases" "$BASE/backups"
exec 9>"$BASE/.deploy.lock"
flock -n 9 || { log "another deploy is running"; exit 1; }

case "$cmd" in
  deploy\ *)
    sha=${cmd#deploy }
    [[ "$sha" =~ ^[0-9a-f]{7,40}$ ]] || { log "bad revision: $sha"; exit 2; }
    stamp=$(date -u +%Y%m%d%H%M%S)
    rel="$BASE/releases/${stamp}-${sha:0:12}"
    mkdir -p "$rel"
    log "unpacking into $rel"
    timeout 600 tar -xz -C "$rel" --no-same-owner ||
      { log "upload broke off"; rm -rf "$rel"; exit 4; }
    refuse_foreign_links "$rel" || { rm -rf "$rel"; exit 3; }
    [[ -z "$(find "$rel" -maxdepth 1 -name '.env*' -print -quit)" && ! -e "$rel/data" && ! -L "$rel/data" ]] ||
      { log "release contains reserved .env or data path"; rm -rf "$rel"; exit 3; }
    [[ -f "$rel/server.js" && -f "$rel/deploy/migrate.cjs" ]] ||
      { log "not a release tarball"; rm -rf "$rel"; exit 3; }
    ln -s "$BASE/data" "$rel/data"
    echo "$sha" > "$rel/REVISION"

    ln -sfn "$rel" "$BASE/next"
    if ! sudo -n /usr/bin/systemctl start "$MIGRATE_SERVICE"; then
      rm -f "$BASE/next" "$BASE/backups/new.db"
      rm -rf "$rel"
      log "database migration failed"
      exit 4
    fi
    rm -f "$BASE/next"
    if ! mv -f "$BASE/backups/new.db" "$BASE/backups/extensions-${stamp}.db"; then
      rm -rf "$rel"
      log "database backup missing"
      exit 4
    fi

    previous=$(current_release)
    switch_to "$rel"
    if run_current && healthy; then
      log "live: $(basename "$rel")"
    else
      log "restart or health check failed"
      if [[ -n "$previous" ]]; then
        switch_to "$previous"
        run_current || log "restart failed"
        log "back on $(basename "$previous")"
      else
        rm -f "$BASE/current"
      fi
      rm -rf -- "$rel" || true
      exit 4
    fi

    prune_old_releases
    prune_old_backups
    ;;

  rollback)
    cur=$(current_release)
    prev=$(releases_newest_first | grep -vxF "$cur" | head -n 1 || true)
    [[ -n "$prev" ]] || { log "no earlier release to roll back to"; exit 5; }
    switch_to "$prev"
    if run_current && healthy; then
      log "rolled back to $(basename "$prev")"
    else
      log "rolled back, but the restart or health check failed"
      exit 4
    fi
    ;;

  status)
    cur=$(current_release)
    if [[ -n "$cur" ]]; then
      echo "current: $(basename "$cur")"
    else
      echo "current: none"
    fi
    releases_newest_first | head -n "$KEEP_RELEASES" | xargs -r -n1 basename || true
    ;;

  *)
    echo "usage: deploy <sha> | rollback | status" >&2
    exit 2
    ;;
esac
