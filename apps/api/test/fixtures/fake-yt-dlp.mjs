#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const outputFlag = process.argv.indexOf('--output');
const outputPath = process.argv[outputFlag + 1];
const refererFlag = process.argv.indexOf('--referer');
const referer = process.argv[refererFlag + 1];
const mediaUrl = process.argv.at(-1);
if (outputFlag < 0 || !outputPath || !mediaUrl) {
  process.exit(2);
}

if (process.env.FAKE_PROCESS_LOG) {
  await appendFile(process.env.FAKE_PROCESS_LOG, `download:start:${outputPath}\n`);
}
await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, Buffer.from('partial'));

if (process.env.FAKE_DESCENDANT_MARKER) {
  const descendantScript = [];
  if (process.env.FAKE_DESCENDANT_IGNORE_SIGTERM === '1') {
    descendantScript.push("process.on('SIGTERM', () => {})");
    descendantScript.push('setInterval(() => {}, 60000)');
  }
  if (process.env.FAKE_DESCENDANT_PID_FILE) {
    descendantScript.push(
      `require('node:fs').writeFileSync(${JSON.stringify(process.env.FAKE_DESCENDANT_PID_FILE)}, String(process.pid))`,
    );
  }
  descendantScript.push(
    `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(process.env.FAKE_DESCENDANT_MARKER)}, 'alive'), ${Number(process.env.FAKE_DESCENDANT_MARKER_DELAY_MS ?? '700')})`,
  );
  spawn(process.execPath, ['-e', descendantScript.join(';')], { stdio: 'ignore' });
}

if (process.env.FAKE_DOWNLOAD_HANG === '1') {
  await delay(60_000);
}

if (process.env.FAKE_PROGRESS === '1') {
  process.stdout.write('ifnet:10:20\n');
}
await delay(Number(process.env.FAKE_DOWNLOAD_DELAY_MS ?? '25'));
let shouldFail = process.env.FAKE_DOWNLOAD_FAIL === '1';
if (process.env.FAKE_DOWNLOAD_FAIL_ATTEMPTS && process.env.FAKE_PROCESS_LOG) {
  const log = await readFile(process.env.FAKE_PROCESS_LOG, 'utf8');
  const startedAttempts = log.match(/download:start/g)?.length ?? 0;
  shouldFail ||= startedAttempts <= Number(process.env.FAKE_DOWNLOAD_FAIL_ATTEMPTS);
}
if (shouldFail) {
  process.stderr.write(`upstream-secret ${outputPath}\n`);
  process.exit(7);
}
let downloadedMedia = Buffer.from('fake-downloaded-mp4');
if (process.env.FAKE_FETCH_MEDIA === '1') {
  const response = await fetch(mediaUrl, {
    headers: referer ? { referer } : undefined,
  });
  if (!response.ok) process.exit(2);
  downloadedMedia = Buffer.from(await response.arrayBuffer());
}
await writeFile(outputPath, downloadedMedia);
if (process.env.FAKE_PROCESS_LOG) {
  await appendFile(process.env.FAKE_PROCESS_LOG, `download:end:${outputPath}\n`);
}
