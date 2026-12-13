#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

readonly backup_mount=/srv/dev-disk-by-uuid-4a50ec9e-0144-4ade-b835-848d1439b443
readonly backup_root="$backup_mount/appdata/marketkernel-mcp-backups"
readonly expected_backup_uuid=4a50ec9e-0144-4ade-b835-848d1439b443
readonly mcp_container=marketkernel-timelines-mcp
readonly volumes=(circagraph_timelines marketkernel-mcp-backups marketkernel-mcp-audit)

if (( EUID != 0 )); then
  echo 'Must run as root.' >&2
  exit 1
fi

actual_backup_uuid=$(findmnt --noheadings --output UUID --target "$backup_mount")
if [[ "$actual_backup_uuid" != "$expected_backup_uuid" ]]; then
  echo 'The dedicated backup disk is not mounted; refusing to write elsewhere.' >&2
  exit 1
fi

docker_root=$(docker info --format '{{.DockerRootDir}}')
volume_root="$docker_root/volumes"
for volume in "${volumes[@]}"; do
  if ! docker volume inspect "$volume" >/dev/null 2>&1 || [[ ! -d "$volume_root/$volume" ]]; then
    echo "Required Docker volume is unavailable; refusing an incomplete backup." >&2
    exit 1
  fi
done

install -d -o root -g root -m 0700 "$backup_root"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
archive="$backup_root/marketkernel-mcp-$stamp.tar.gz"
temporary="$archive.partial"
restore_dir=$(mktemp -d /var/tmp/marketkernel-mcp-restore.XXXXXX)
paused_container=

cleanup() {
  rm -rf -- "$restore_dir"
  if [[ -n "$paused_container" ]]; then
    docker unpause "$paused_container" >/dev/null
  fi
  rm -f -- "$temporary"
}
trap cleanup EXIT

if [[ "$(docker inspect --format '{{.State.Running}}' "$mcp_container" 2>/dev/null || true)" == true ]]; then
  docker pause "$mcp_container" >/dev/null
  paused_container=$mcp_container
fi

if [[ -e "$archive" || -e "$temporary" ]]; then
  echo 'Backup name already exists; refusing to overwrite it.' >&2
  exit 1
fi

tar --numeric-owner --acls --xattrs -czf "$temporary" -C "$volume_root" "${volumes[@]}"
gzip -t "$temporary"
tar --numeric-owner --acls --xattrs -xzf "$temporary" -C "$restore_dir"
for volume in "${volumes[@]}"; do
  diff -qr "$volume_root/$volume" "$restore_dir/$volume" >/dev/null
done
chmod 0600 "$temporary"
mv -- "$temporary" "$archive"
echo 'Backup created, archive integrity checked, and temporary recovery comparison passed.'
