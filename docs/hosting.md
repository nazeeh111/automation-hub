# Choosing a host for continuous workflows

For schedules that must fire with a laptop off, run the workflow's production trigger on persistent, awake n8n. Native n8n workflows can call ordinary APIs from a managed container. The complete Hub also needs its own persistent state. Studio testing and Docker-sandboxed workers require an owner-authorized local Docker Unix socket, and managed publication verifies the dedicated n8n container and its named volume.

| Route | When it fits | What to verify first |
| --- | --- | --- |
| Existing always-on Linux machine | Full Hub with ordinary Docker Engine, persistent disk and owner-approved services. | Network egress, reboot recovery, independent backups, resource headroom for each worker and actual uptime. |
| Free VM program | Simafri advertises root SSH and Docker, 512 MB RAM, 1 GB swap and 5 GB disk. Application, domain ownership, public sponsored links and available capacity are conditions of the offer. | Confirm project eligibility and usable RAM, swap and disk after the OS and image layers. Test with the actual workload before enabling a trigger. [Program terms](https://www.simafri.com/en/free-vps/) |
| Google e2-micro | Eligible US regions include limited compute, standard disk and outbound traffic. IAP can forward operator SSH without external IPv4. | Check the billing account’s complete estimate. Public IPv4, NAT, excess storage and egress can introduce charges. Confirm the workflow can reach every required destination. [Compute allowance](https://docs.cloud.google.com/free/docs/free-cloud-features) · [SSH via IAP](https://docs.cloud.google.com/iap/docs/using-tcp-forwarding) |
| Managed container | A service with an always-on process and persistent database can host native n8n. Northflank Sandbox is a conditional candidate. | Verify the selected plan's storage, sleep, metering and hard limits. Deploying an image does not establish access to the underlying Docker daemon for Hub workers. [Northflank pricing](https://northflank.com/pricing) |
| Time-limited VM | Railway's anonymous VM is useful for a rehearsal. A synthetic n8n 2.50.9 Schedule Trigger produced three successful native executions while the SSH client was disconnected. | Trial time and retention expire; this provides no continuous-host guarantee. The separate Railway Free plan has usage and sleep limits. [Trial](https://railway.com/free-vm) · [Free plan](https://docs.railway.com/pricing/free-plan) |

### Deploy on a dedicated VPS

[Connect Ubuntu or OVHcloud VPS-3](../cloud/README.md) from a release checkout to install and verify the remote Hub, n8n, external code runners and browser support over SSH.

### Oracle Always Free

A single home-region Ampere A1 VM can host n8n, the Hub and Docker workers. Oracle currently includes 1,500 OCPU-hours and 9,000 GB-hours of A1 memory per month. Two OCPUs and 12 GB running for a 31-day month consume 1,488 OCPU-hours and 8,928 GB-hours. Check the tenancy-wide allocation and combined boot/block storage before creating a VM. If the largest configuration has no capacity, check smaller A1 configurations or the eligible AMD Micro availability domain. Allocation limits and physical availability are separate checks. [Oracle Always Free resource terms](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm)

Use an ephemeral CLI session, check the home region, and request a capacity report for the exact shape and availability domain. Choose a stock Ubuntu image for the CPU architecture, one persistent boot volume, and SSH ingress restricted to the operator’s source address. Verify the guest SSH host key against authenticated console output. Keep the editor and operator UI on loopback with SSH forwarding; the worker TLS listener can use a private Docker bridge. A fresh cloud instance needs its own credentials and an independent restore test. [OCI session authentication](https://docs.oracle.com/en-us/iaas/Content/API/SDKDocs/clitoken.htm) · [Deployment instructions](../hub/remote/README.md)

### Without a domain or existing host

For a full Linux VM, an eligible Google e2-micro can be managed through IAP using its instance name. A billing-enabled account is required. Select a qualifying US region, a standard persistent disk within the free allowance and a free Linux image. Omit external IPv4 and NAT for an initial private pilot. Verify outbound connectivity and actual cost before depending on it; an inbound IAP tunnel does not provide outbound Internet access. [IAP setup](https://docs.cloud.google.com/iap/docs/using-tcp-forwarding) · [Free-tier conditions](https://docs.cloud.google.com/free/docs/free-cloud-features)

For a no-card, n8n-only pilot, Uppcoder Spark advertises one app, a persistent database, an assigned HTTPS endpoint and a 2 GB memory/disk allocation with no plan expiry. Confirm email, choose **Billing → Available Plans → Spark → Start free**, then create a private Node/PostgreSQL stack. Verify installation, idle timer behavior and recovery on that account. No-sleep scheduling and access to the underlying Docker socket were not established. FreeVPS.org is a different option for established forum members who qualify for donated KVM capacity. [Uppcoder provider guide](https://portal.uppcoder.com/guides/free-app-hosting-no-credit-card) · [FreeVPS.org eligibility](https://www.freevps.org/)

### What ran remotely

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
