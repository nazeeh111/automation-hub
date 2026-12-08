import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

function privateEnvironment(path) {
  let descriptor;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const file = fstatSync(descriptor);
    if (!file.isFile() || file.uid !== process.getuid() || (file.mode & 0o7777) !== 0o600 || file.size > 64 * 1024) {
      throw new Error('Invalid private environment file');
    }
    return parseEnv(readFileSync(descriptor, 'utf8'));
  } catch (error) {
    if (descriptor === undefined && error.code === 'ENOENT') return {};
    console.error('Automation Hub Next: service.env must be a user-owned regular file with mode 0600.');
    process.exit(1);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

process.umask(0o077);
for (const [key, value] of Object.entries(privateEnvironment(join(process.env.HUB_DATA_DIR, 'service.env')))) {
  if (!Object.hasOwn(process.env, key)) process.env[key] = value;
}
if (process.env.HUB_MAC_DOCKER_DEFAULT && !Object.hasOwn(process.env, 'HUB_WORKER_DOCKER_EXECUTABLE')) {
  process.env.HUB_WORKER_DOCKER_EXECUTABLE = process.env.HUB_MAC_DOCKER_DEFAULT;
}
