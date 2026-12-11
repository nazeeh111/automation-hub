# Graceful shutdown during a native HTTP step

On December 11, 2026, two isolated Docker runs used the digest-pinned n8n 2.50.9 engine from the managed Compose file. Each run used a fresh instance, the shipped `tini -- /docker-entrypoint.sh` entrypoint, a loopback-only fixture and no published ports. A production webhook called an HTTP Request node and returned its last node's JSON to the caller.

The destination marked the request as received and waited 15.5 seconds before replying. As soon as the marker appeared, the test issued `docker stop`. The caller wrote a receipt only after reading the expected JSON from the webhook. The test inspected that receipt and the container exit status after shutdown.

| Docker stop grace | Container exit | OOM killed | Caller received expected JSON |
| --- | --- | --- | --- |
| 10 seconds | 137 | false | No |
| 45 seconds | 0 | false | Yes |

The managed engine now uses a 45-second Docker grace period. Set `HUB_ENGINE_STOP_GRACE_PERIOD` to a Compose duration to override it. Rendering the local and merged cloud configurations verified the value, including with the optional ingress file. A 75-second override rendered as `1m15s`. Docker documents a 10-second default before forced termination. [Docker container specification](https://docs.docker.com/reference/compose-file/container-spec/#stop_grace_period)

Before planned maintenance, quiesce producers and drain active executions, including external Code jobs and Hub workers. The cloud runner depends on n8n, so Compose can stop it before the engine during a whole-stack shutdown. The measurement covers a native HTTP step with its destination available throughout shutdown. Reconcile uncertain external effects against destination receipts before retrying. [Compose shutdown order](https://docs.docker.com/compose/how-tos/startup-order/) · [Hub recovery procedure](../../maintenance/README.md)
