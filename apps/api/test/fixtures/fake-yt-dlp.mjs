#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { appendFile, chmod, mkdir, readFile, truncate, writeFile } from 'node:fs/promises';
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
if (process.env.FAKE_PROCESS_PID_FILE) {
  await writeFile(process.env.FAKE_PROCESS_PID_FILE, String(process.pid));
}
let startedAttempts = 1;
if (process.env.FAKE_PROCESS_LOG) {
  const log = await readFile(process.env.FAKE_PROCESS_LOG, 'utf8');
  startedAttempts = log.match(/download:start/g)?.length ?? 1;
}
await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, Buffer.from('partial'));

if (process.env.FAKE_PARTIAL_ARTIFACTS === '1') {
  await Promise.all([
    writeFile(`${outputPath}.part`, Buffer.from('partial download')),
    writeFile(`${outputPath}.audio`, Buffer.from('partial audio')),
    writeFile(`${dirname(outputPath)}/video.mp4`, Buffer.from('incomplete mp4')),
  ]);
}

if (
  process.env.FAKE_DESCENDANT_MARKER &&
  startedAttempts <= Number(process.env.FAKE_DESCENDANT_ATTEMPTS ?? 'Infinity')
) {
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

if (process.env.FAKE_DOWNLOAD_GROW_TO_BYTES) {
  const targetBytes = Number(process.env.FAKE_DOWNLOAD_GROW_TO_BYTES);
  const stepBytes = Number(process.env.FAKE_DOWNLOAD_GROW_STEP_BYTES ?? 64 * 1024 * 1024);
  for (let currentBytes = stepBytes; currentBytes <= targetBytes; currentBytes += stepBytes) {
    await truncate(outputPath, Math.min(currentBytes, targetBytes));
    await delay(Number(process.env.FAKE_DOWNLOAD_GROW_INTERVAL_MS ?? '20'));
  }
  await truncate(outputPath, targetBytes);
}

if (
  process.env.FAKE_DOWNLOAD_HANG === '1' ||
  (startedAttempts >= Number(process.env.FAKE_DOWNLOAD_HANG_FROM_ATTEMPT ?? '1') &&
    startedAttempts <= Number(process.env.FAKE_DOWNLOAD_HANG_ATTEMPTS ?? '0'))
) {
  await delay(Number(process.env.FAKE_DOWNLOAD_HANG_MS ?? '60000'));
}

if (process.env.FAKE_PROGRESS === '1') {
  process.stdout.write('ifnet:10:20\n');
}
await delay(Number(process.env.FAKE_DOWNLOAD_DELAY_MS ?? '25'));
let shouldFail = process.env.FAKE_DOWNLOAD_FAIL === '1';
if (process.env.FAKE_DOWNLOAD_FAIL_ATTEMPTS && process.env.FAKE_PROCESS_LOG) {
  shouldFail ||= startedAttempts <= Number(process.env.FAKE_DOWNLOAD_FAIL_ATTEMPTS);
}
if (shouldFail && process.env.FAKE_DOWNLOAD_FAIL_DELAY_MS) {
  await delay(Number(process.env.FAKE_DOWNLOAD_FAIL_DELAY_MS));
}
if (process.env.FAKE_CLEANUP_FAILURE === '1') {
  await chmod(dirname(outputPath), 0o500);
  shouldFail = true;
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
