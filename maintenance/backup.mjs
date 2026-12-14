import { resolve } from 'node:path';
import { BackupError } from './files.mjs';
import { backupHub, restoreHub } from './hub.mjs';
import { backupN8n, restoreN8n } from './n8n.mjs';

process.umask(0o077);

const [operation, ...args] = process.argv.slice(2);
try {
  if (operation === 'backup-hub' && args.length === 2) {
    await backupHub(...args.map(value => resolve(value)));
    console.log('Published and verified a quiescent Hub backup.');
  } else if (operation === 'restore-hub' && args.length === 2) {
    await restoreHub(...args.map(value => resolve(value)));
    console.log('Verified Hub files restored to the fresh directory.');
  } else if (operation === 'backup-n8n' && args.length === 2) {
    await backupN8n(args[0], resolve(args[1]));
    console.log('Published a stopped n8n snapshot with verified archive checksums.');
  } else if (['restore-n8n', 'restore-n8n-portable'].includes(operation) && args.length === 1) {
    const result = await restoreN8n(resolve(args[0]), { portable: operation === 'restore-n8n-portable' });
    console.log(JSON.stringify(result));
  } else {
    throw new BackupError('Use backup-hub SOURCE SNAPSHOT, restore-hub SNAPSHOT FRESH-DIR, backup-n8n STOPPED-CONTAINER SNAPSHOT, restore-n8n SNAPSHOT, or restore-n8n-portable SNAPSHOT.');
  }
} catch (error) {
  console.error(error instanceof BackupError ? error.message : 'Backup or restore failed; no private diagnostics were logged.');
  process.exitCode = 1;
}
