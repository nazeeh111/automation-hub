# Connect an always-on VPS

Use a fresh, dedicated Ubuntu 24.04 LTS host (amd64 or arm64), Docker Engine on persistent storage and SSH key access with passwordless sudo. The installer can install Docker on a fresh Ubuntu image. The Hub service account receives access to the local Docker socket for sandboxed jobs. Treat this account as an administrator of the VPS. Use a different host for unrelated workloads.

### Connect a dedicated Ubuntu host

1. Use an existing dedicated host or select Ubuntu 24.04 LTS and your SSH public key in your provider’s control panel. Record the primary IP and the login supplied by OVH. Restrict incoming SSH to your management network. Outbound DNS and HTTPS must reach Ubuntu, Node, npm, Docker registries, the Playwright browser CDN and your chosen workflow destinations.
2. In the VPS console, run `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`. On the Mac add an SSH host alias such as the one below. Connect once with `ssh hub-vps`, compare the presented fingerprint to the console and accept the matching key. Run `sudo -n true`, then exit. Use the new VPS's actual login and an existing private-key path.

   ```sshconfig
   Host hub-vps
       HostName VPS_IP
       User ubuntu
       IdentityFile ~/.ssh/YOUR_VPS_KEY
       IdentitiesOnly yes
   ```

3. In the installed Mac app, open **Connection settings → Set up continuous cloud execution**, enter your trusted SSH alias and timezone, then choose **Install and connect**. The signed app supplies its own release archive. To use the CLI, run the following from a clean checkout of the selected Hub release. Choose the IANA timezone that should govern inherited schedules. The default is `Etc/UTC`. Allow time for the pinned n8n and runner images, Node distribution, npm packages and Chromium download. On an interrupted install, repeat the same command from the same revision. A completed reinstall verifies health and preserves the existing installation.

   ```sh
   cloud/connect setup hub-vps America/New_York
   ```

4. The setup command verifies the services and opens the SSH tunnel. For later sessions use `cloud/connect open hub-vps`. Keep the forwarding terminal open. The browser opens the remote Hub's authenticated session. Open the n8n editor at `http://127.0.0.1:15678` and complete owner setup. The Hub tunnel uses port 4322. Both local ports must be free. In n8n create the scoped library key and, when using Studio, a separate publication key. Verify and save the read key, optional Studio key and optional MCP bearer in the remote Hub. Apply all saved settings with one restart. To reload the provisioned unit, run `ssh hub-vps sudo systemctl restart automation-hub-remote`. Confirm that the remote inventory lists the native workflows. Use [the engine guide](../engine/README.md) for scopes and native MCP setup.
5. For the first automation, publish a harmless native Schedule Trigger connected to an Edit Fields node returning a recognizable value. Close the tunnel and disconnect the Mac. After the interval, reconnect and check the **execution ID, published revision, finish time and returned value** in n8n and the Hub. Reboot the VPS during a maintenance window and repeat `cloud/connect verify hub-vps`. For an API write, check the destination's saved object and idempotency key before treating a run as delivered.

### Workers, agents and models

The deployment includes the exact Compose n8n image, a version-matched external JS/Python runner, Chromium for public read/review and a Docker script sandbox. The service's private `workers-policy.json` installs two examples, `cloud.normalize` and `cloud.example-page`. Customize allowed origins and workers for your workload. Copy the remote Hub's private runtime token **directly into an n8n Header Auth credential** on the VPS, with header `Authorization` and value `Bearer <remote runtime token>`. Keep this separate from editor and author credentials. Run the following on the Mac to save an inactive example from the installed VPS release. Import the JSON into the remote editor, bind the credential and check its normalized output after execution.

```sh
ssh hub-vps 'cd /opt/automation-hub && /opt/automation-hub-node/bin/node hub/workers/n8n-workflow.mjs https://workers.hub.internal:8443 cloud.normalize "Example text"' > cloud-normalize.json
```

[Worker and reporting setup](../hub/remote/README.md)

Native MCP clients on the same host can use the loopback n8n endpoint. Remote clients with SSH use the forwarded port while connected. A hosted client needs a reachable authenticated HTTPS endpoint. MCP grants and Hub provider grants apply at their respective services. Give each client its own appropriate credential. Configure the workflow's model credential separately in n8n and test one small request from the VPS. A local author CLI login, a Mac-only Ollama endpoint, browser profile, or Mac file path will be unavailable with the laptop off. Run the model on the VPS or use a reachable provider. Keep visible login/MFA and local file transfers on the Mac. Verify billing using the provider's usage record. [n8n task runners](https://docs.n8n.io/hosting/configuration/task-runners/) · [n8n MCP](https://docs.n8n.io/connect/connect-to-n8n-mcp-server/)

### Optional public webhooks or hosted agent

Point a DNS name you control at the VPS. Remove any stale AAAA record. Allow inbound TCP 80 and 443 for Caddy's ACME validation and HTTPS. In a maintenance window with active executions drained, add the lines below to the VPS's root-private `/etc/automation-hub-remote/engine.env`. Use your hostname. Set `HUB_PUBLIC_MCP=1` only when a specific hosted client needs the bearer-authenticated n8n MCP endpoint. Enable n8n's instance-level MCP and expose only intended workflows.

```dotenv
HUB_PUBLIC_HOST=hooks.example.org
HUB_PUBLIC_MCP=0
```

On the VPS, keep all three files in future Compose operations for this configuration. Applying the override recreates n8n. Caddy stores its ACME account and certificates in the two gateway volumes.

```sh
cd /opt/automation-hub
sudo docker compose --env-file /etc/automation-hub-remote/engine.env \
  -p automation-hub-engine-local -f engine/compose.yaml -f cloud/compose.yaml \
  -f cloud/ingress.yaml up -d --wait
```

When the running managed gateway enables public MCP, **Connection settings → Connect an agent to n8n** fills in its configured HTTPS server URL. You can edit the address for another route. From a separate network, check that HTTPS validates, the root path returns 404, and a harmless registered production webhook returns its actual expected value. The gateway forwards `/webhook/*` and `/webhook-waiting/*`. The optional native MCP route is exactly `/mcp-server/http`. Verify unauthenticated requests fail and your client can list its intended tools after bearer authentication. Use secure credentials on each published webhook. The n8n editor, REST API, operator Hub, Docker socket and worker TLS endpoint stay private. Change `HUB_PUBLIC_MCP` back to `0` and apply the same command to close public native MCP. [n8n reverse proxy configuration](https://docs.n8n.io/hosting/configuration/configuration-examples/webhook-url/)

### Move work and switch back

On the provisioned VPS, run the recovery guide’s Node commands as the service account in its checkout. Connect with `ssh hub-vps`, stop the Hub before taking a Hub snapshot, then start the service-account shell below. Use a private backup destination writable by this account. Run service-control commands from the sudo-capable SSH login.

```sh
sudo -u automation-hub -H /bin/bash
export PATH="/opt/automation-hub-node/bin:$PATH"
cd /opt/automation-hub
```

The installer creates an empty workspace and does not start imported workflows. Before moving personal work, pause new input, drain both native and worker queues, inspect pending destination writes, and shut down the old trigger owner. Retain the source in a stopped state, with a verified backup. Use the [cold migration and recovery guide](../maintenance/README.md) to capture the SQLite state and encryption material, restore on the target architecture and verify decryption in isolation. Backup storage must be encrypted and independent of the VPS disk. Also retain the Hub state, service/Compose environment, service-account files, worker policy and TLS material. Never overwrite a running database.

If switching back, capture the **latest target state** after quiescing the VPS. Restore it on the Mac, check receipts against the actual destination and rebind private endpoints/credentials. Enable exactly one trigger owner only after verifying the old owner remains stopped. Resolve a lost reply, in-flight webhook or uncertain worker operation by its existing operation ID before retrying. For signed third-party callbacks, update registration at the sender before reopening ingress.

### Operating limits

- Production trigger/webhook concurrency starts at four. A local Linux-container HTTP workload with independent destination receipts measured 26.6 completions/s and 157 ms p95 at four callers, versus 44.2/s and 190 ms at eight. Re-measure with your actual VPS, browser and model loads. Override `HUB_ENGINE_CONCURRENCY` in the private engine environment if needed. Retention starts at 336 hours or 10,000 executions, whichever pruning rule applies first. Override `HUB_ENGINE_HISTORY_HOURS` and `HUB_ENGINE_HISTORY_COUNT` for the host disk and evidence requirements. [Execution settings](https://docs.n8n.io/hosting/configuration/environment-variables/executions/)
- The first installation binds the editor and Hub to loopback. Timers, polling and outbound API jobs work without public inbound ports. A provider that requires inbound public webhooks needs the optional gateway.
- The Hub settings, role tokens, worker TLS key and ledger live under `/var/lib/automation-hub-remote`; the private runner secret and provisioning revision live under `/etc/automation-hub-remote`. The n8n named volume includes its generated credential encryption key. A fresh domain or lost encryption key can require reauthorization at external services.
- The private worker certificate lasts one year. Before expiry, stop worker traffic, issue a replacement for `workers.hub.internal`, retain owner-private file modes, update the trusted public certificate inside the n8n volume, restart the Hub and n8n, then verify the private TLS path again.
- `cloud/connect verify` checks service enablement, native readiness, the running runner container, operator page and the container-to-worker TLS call. It does not call a model or write to a destination. Run the browser/script cases, credential restore and representative production canary before admitting real schedules.
- An OVH purchase, identity and billing setup, live host access, chosen domain, external account keys, OAuth and real destination verification remain account-specific. Performance depends on the selected guest, disk, model and workflow. [OVHcloud VPS options](https://us.ovhcloud.com/vps/)

### Upgrade or roll back a cloud host

Use a replacement Ubuntu host or restore the VPS onto a fresh disk when changing Hub releases. The guided installer verifies an already installed revision. It preserves its code and settings when a different revision is selected.

1. Record the running Git revision, Compose files, image digests, timezone and active workflow versions. Back up the private service environments, Hub ledger, encryption keys, worker policy and separate file dependencies. Keep an independent encrypted copy.
2. Install the candidate on a fresh target. With synthetic data, verify its browser and script workers, n8n runner versions and chosen workflow model. Keep external ingress pointed at the current host.
3. Follow the cold move above, including stopping the previous trigger owner, restoring the latest Hub and n8n state, and verifying credential decryption and destination receipts. Preserve the untouched original volumes until acceptance.
4. For rollback, quiesce the candidate. If it accepted work, reconcile those effects before allowing any replay. Recover the previous version onto fresh volumes from its compatible pre-upgrade snapshot. Review and separately carry forward new receipts or data created since the snapshot. Never start an older engine against a database already migrated by a newer version.
