# Choosing a host for continuous workflows

Keep the production trigger on the machine that stays online. n8n owns schedules and execution history. The Hub needs persistent state for requests, reports and recovery.

| Workload | Where to run it | What to check |
| --- | --- | --- |
| Native n8n workflow | Persistent n8n instance | Timezone, durable history, authenticated access and network reachability |
| Hub with Studio and workers | [Dedicated Ubuntu host](../cloud/README.md) with a local Docker Engine | A persistent disk, room for the pinned images and enough memory for the highest expected number of concurrent jobs |
| Mac files, apps or interactive sign-in | Mac | Make the dependency explicit. Verify that the workflow waits safely while the Mac is offline. |
| Trial or shared host | Disposable test data | Sleep limits, trial expiry, storage and whether the host supports the required runtime |

A managed container can run native n8n without providing a Docker socket for Studio. Treat access to the host Docker socket as administrative access. Keep the operator interface private. Verify billing, egress, storage, address and backup terms before choosing a plan.

## Remote test results

In one unclaimed Railway trial VM, the pinned n8n 2.50.9 engine recorded three successful synthetic timer executions while SSH was disconnected. The repository’s [remote rehearsal](../checks/remote-rehearsal.mjs) also passed on that host, including the authenticated TLS worker, loopback operator, Docker sandbox, Mac-only hold and reconciliation checks. The Linux Docker CLI was at `/usr/local/bin/docker`; passing that absolute path in `HUB_WORKER_DOCKER_EXECUTABLE` was necessary for worker discovery. All credentials and inputs were disposable. The public editor remained closed. The time-limited VM could not establish month-long uptime, persistent billing eligibility or host-reboot recovery on a permanent account.

## What fit in 512 MiB

In a local capacity rehearsal with n8n 2.50.9, 0.5 vCPU, 512 MiB RAM and 1 GiB of usable swap, n8n hit its default V8 heap limit before readiness in two attempts. With `NODE_OPTIONS=--max-old-space-size=768` applied to **n8n only**, the Hub observed a real scheduled output of 42 before and after both processes restarted. Repeating at 416 MiB and 0.45 vCPU left a nominal reserve for the host. Cold n8n startup took 47 seconds and sampled swap peaked at 419 MiB. Two previous execution records survived restart. This measured one small native workflow; it did not qualify Studio’s additional containers, Chromium workers, sustained traffic, disk fit or a provider's actual VPS.

If you obtain a small VM and want to repeat that test, verify its actual swap and free disk after pulling the pinned image. Use the following local Compose override for the trial, then pass both files with `-f engine/compose.yaml -f /path/to/small-vm.yaml`. Keep the standard deployment on larger hosts.

```yaml
services:
  n8n:
    environment:
      NODE_OPTIONS: "--max-old-space-size=768"
```

## Bring an eligible Linux VM online

1. Confirm actual price and accepted use for the full month, including storage, IP and egress. Obtain SSH access with your own key and a persistent data disk. Keep the Docker socket and operator ports private.
2. Follow the [managed engine setup](../engine/README.md) and [remote Hub installation](../hub/remote/README.md). Give the host separate n8n, worker and reporter credentials. Expose only intended HTTPS webhook routes. Use SSH forwarding for administration.
3. Start with one harmless schedule. Disconnect the operator client and verify the execution ID, published revision and output on reconnection. Reboot the host, check the run history and restore an encrypted backup separately.
4. Move one real trigger at a time. Keep Mac-only work held while the Mac is offline and reconcile uncertain external writes by their operation ID before retrying.
