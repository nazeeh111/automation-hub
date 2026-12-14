import { applyServiceEnvironment, readSettings } from '../hub/connect/settings.mjs';

process.umask(0o077);
try {
  applyServiceEnvironment(process.env, readSettings(process.env.HUB_DATA_DIR).values);
} catch {
  console.error('Automation Hub Next: use a private data directory and a user-owned, single-link service.env with mode 0600.');
  process.exit(1);
}
if (process.env.HUB_MAC_DOCKER_DEFAULT && !Object.hasOwn(process.env, 'HUB_WORKER_DOCKER_EXECUTABLE')) {
  process.env.HUB_WORKER_DOCKER_EXECUTABLE = process.env.HUB_MAC_DOCKER_DEFAULT;
}
