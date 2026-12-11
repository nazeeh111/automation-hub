# Local backup and recovery

Use `maintenance/backup.mjs` from the local rebuild worktree with Node 24.14 or newer. Backups contain private application state, bearer tokens, credential material and identifying data. Keep snapshots in owner-only directories on protected storage. The SHA-256 inventories detect changed or missing payload files; they are not signatures or encryption. Restore only snapshots you trust.

## Automation Hub Next

Backups are opt-in. Quit the native window, run `bash mac/hub stop` to unload its LaunchAgent, and keep other clients closed during capture. Closing the window alone leaves the service running. Use the existing `HUB_DATA_DIR` if the installation was configured with a custom state directory:

```sh
ROOT="$HOME/Library/Application Support/Automation Hub Next Backups"
SOURCE="$HOME/Library/Application Support/Automation Hub Next"
SNAPSHOT="$ROOT/hub-manual-$(date +%Y%m%d-%H%M%S)"
install -d -m 700 "$ROOT"
node maintenance/backup.mjs backup-hub "$SOURCE" "$SNAPSHOT"
node maintenance/backup.mjs restore-hub "$SNAPSHOT" "$ROOT/rehearsal"
```

The source needs its initialized `service-lock.sqlite`. The backup holds the same exclusive SQLite lease the service uses and checks for open files and transient endpoint/control files. The open-file check requires `/usr/sbin/lsof` on macOS or `/usr/bin/lsof` on Linux (the `lsof` package on Ubuntu). If the check cannot run, backup is refused. Snapshots include durable state, role tokens and any SQLite sidecars needed for persisted databases. The service-lock DB and its sidecars are omitted. If a crashed process left an endpoint or control entry, recover and close the service cleanly before trying again. The destination must not exist.

In rehearsal, use an ephemeral port (`0`) and keep production n8n disconnected. `node --test checks/backup-hub.test.mjs` uses the Hub's n8n observer against a local API fixture, favorites an observed workflow, and saves display settings. After restore with no n8n credential, it checks that the original UI token can read the settings and retained workflow/execution data, and that the original reporter token can replay the redacted event but cannot read the workflow view or change preferences. To cut over after validating a private snapshot, quiesce the Hub, move its current state directory to a separate recovery name, move the rehearsed **unmodified** restored directory to the default name, then start the same application revision on `4321`. Preserve the original recovery directory until you verify auth and state. The Hub snapshot covers local state; n8n, the code checkout, and system services require separate recovery.

## Offline n8n (Docker / SQLite)

Identify the exact source container and review its deployment configuration privately. For the Hub's dedicated instance, see the [engine runbook](../engine/README.md) for pausing and resuming it. The backup accepts an already stopped local n8n container with a retained writable layer, a standard node user and SQLite at `/home/node/.n8n/database.sqlite`. The captured `.n8n` directory includes the SQLite DB, its sidecars, execution/binary files stored there, and settings including the generated key. The owner-only manifest also retains configured environment values, including an explicit key; mounted file-based settings must be in a captured directory. Bind data and local volume data are copied with source mounts read-only. Stop/quiesce any external writers to the same bind paths before capture; the script additionally rejects active containers with matching writable mounts.

```sh
ROOT="$HOME/Library/Application Support/Automation Hub Next Backups"
install -d -m 700 "$ROOT"
node maintenance/backup.mjs backup-n8n STOPPED_CONTAINER "$ROOT/n8n-manual-$(date +%Y%m%d-%H%M%S)"
node maintenance/backup.mjs restore-n8n "$ROOT/n8n-manual-YYYYMMDD-HHMMSS"
```

The restore requires the exact image ID recorded in the private manifest. For offline recovery on another local daemon, save the image once alongside your protected backups and load it before restoring. Image export contains image layers, and is separate from the data backup:

```sh
(umask 077; docker image save "$PINNED_IMAGE_ID" > "$ROOT/n8n-image.tar")
docker image load -i "$ROOT/n8n-image.tar"
```

The restore creates new local volumes for every persistent mount, including former bind mounts. If `.n8n` was in the writable layer, it stays in the new isolated container layer. It runs SQLite checking and n8n CLI exports in a `--network=none` helper with no published ports and no n8n server. Credential decryption is checked in a private tmpfs, cleared on stop; output reports only counts and the generated recovery container/volume names. The returned container is stopped and has an inert entrypoint. Never use it to run a live schedule. The private source remains unchanged.

For operational recovery or upgrade, first verify the restored data on the captured image in isolation and compare deployment configuration against the owner’s saved Compose/launch definition. View the mapping from recovered volume names to their container directories:

```sh
docker inspect --format '{{range .Mounts}}{{println .Name .Destination}}{{end}}' "$RECOVERY_CONTAINER"
```

If `.n8n` was in the writable layer, move its data to a fresh volume from the **stopped recovery container**. Use a shell with `pipefail` so failure at either end aborts this step:

```sh
set -o pipefail
FRESH_N8N_VOLUME=$(docker volume create)
docker cp -a "$RECOVERY_CONTAINER:/home/node/.n8n/." - |
  docker run --rm -i --pull=never --network=none --log-driver=none --user=0 \
    --entrypoint /bin/sh --mount "type=volume,src=$FRESH_N8N_VOLUME,dst=/recovery,volume-nocopy" \
    "$PINNED_IMAGE_ID" -ec 'tar -C /recovery -xpf -; chown 1000:1000 /recovery; chmod 0700 /recovery'
```

Attach only the fresh recovered volumes to an isolated copy of the deployment definition, preserving the original targets and key settings. For a former bind mount that requires host-side access, separately recover to a fresh private host path and verify permissions. Reconnect external services and enable triggers only after the owner has reconciled pending executions and explicitly accepts cutover. The backup does not preserve the Compose definition, container entrypoint, publish rules, networks, or ephemeral tmpfs data. PostgreSQL, queue workers, object storage, external secret managers, file-as-bind mounts, custom drivers, nested mounts, state elsewhere in the writable layer, and nonstandard SQLite paths require their own recovery plans. This verification was exercised against the locally installed n8n 2.49.8 image.

Test the backup paths with `node --test checks/backup-hub.test.mjs checks/backup-n8n.test.mjs`. The Docker tests require n8n 2.50.9 locally and use only disposable sources, volumes, and keys.

With both n8n 2.49.8 and 2.50.9 cached locally, run `HUB_CHECK_N8N_UPGRADE=1 node --test checks/backup-n8n.test.mjs` to rehearse that specific patch upgrade. The check first verifies the exact-image restore, then boots 2.50.9 against its copied volumes with networking disabled and no published port. It checks server readiness, workflow data, decrypted credential bytes, and both mounted directories. Finally it restores the original snapshot again to fresh volumes on 2.49.8. Keep the original snapshot available; rollback should never start the old image against volumes an upgraded image has opened.

See the [disposable verification receipts](evidence.md) for the tested images and results.
