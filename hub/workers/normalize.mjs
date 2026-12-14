// Invoked as a subprocess by the fixed script worker. Input is data on stdin.
import { readFileSync } from 'node:fs';

const { text } = JSON.parse(readFileSync(0, 'utf8'));
const normalized = text.normalize('NFKC').trim().replace(/\s+/gu, ' ');
process.stdout.write(JSON.stringify({ normalized }));
