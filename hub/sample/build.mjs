// Build the checked-in recording as a single offline file. No local Hub data
// directory, running service or instance settings participate in this build.
import { hash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { build } from 'vite';

const result = await build({
  configFile: false,
  envDir: false,
  publicDir: false,
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  build: {
    write: false,
    lib: { entry: 'hub/sample/Reader.jsx', name: 'Recording', formats: ['iife'] },
  },
});
const files = [result].flat().flatMap(item => item.output);
const script = files.find(f => f.type === 'chunk')?.code;
const styles = files.find(f => f.fileName.endsWith('.css'))?.source;
if (!script || !styles || files.length !== 2) throw new Error('Expected one script and one stylesheet.');
const licenses = await Promise.all(['LICENSE', ...['react', 'react-dom', 'scheduler'].map(pkg =>
  'node_modules/' + pkg + '/LICENSE')].map(path => readFile(path, 'utf8')));
const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
<title>Automation Hub · Warehouse recordings</title>
<style>${styles}</style>
</head>
<body>
<div id="root"></div>
<noscript>This recording needs JavaScript. Open hub/sample/README.md for the written cases.</noscript>
<script>${script.replace(/<\/script/gi, '<\\/script')}</script>
<!-- Automation Hub, React, React DOM and Scheduler. License notices.
${[...new Set(licenses)].join('\n')}-->
</body>
</html>\n`;
const output = 'Automation-Hub-sample.html';
await writeFile(output, html);
console.log(output, Buffer.byteLength(html), 'bytes', 'SHA-256', hash('sha256', html));
