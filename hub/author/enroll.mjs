import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { enrollAuthor } from './enrollment.mjs';

const usage = `Usage: node hub/author/enroll.mjs PROVIDER NEW_TOKEN_FILE
Set HUB_DATA_DIR if the Hub uses a non-default directory. Operate as the Hub owner.`;

const [id, tokenFile, ...extra] = process.argv.slice(2);
try {
  if (!id || id === '--help') console.log(usage);
  else {
    if (!tokenFile || extra.length) throw new Error(usage);
    const directory = resolve(process.env.HUB_DATA_DIR || join(homedir(), 'Library', 'Application Support', 'Automation Hub Next'));
    await enrollAuthor({ directory, id, tokenPath: resolve(tokenFile) });
    console.log(`Enrolled ${id}.`);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
