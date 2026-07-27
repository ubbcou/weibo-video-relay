#!/usr/bin/env node

import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const outputFlag = process.argv.indexOf('--output');
const outputPath = process.argv[outputFlag + 1];
const refererFlag = process.argv.indexOf('--referer');
const referer = process.argv[refererFlag + 1];
const mediaUrl = process.argv.at(-1);
if (
  outputFlag < 0 ||
  !outputPath ||
  (process.env.FAKE_REQUIRED_REFERER && referer !== process.env.FAKE_REQUIRED_REFERER) ||
  mediaUrl !== 'https://f.video.weibocdn.com/video.mp4'
) {
  process.exit(2);
}

if (process.env.FAKE_PROCESS_LOG) {
  await appendFile(process.env.FAKE_PROCESS_LOG, `download:start:${outputPath}\n`);
}
await delay(Number(process.env.FAKE_DOWNLOAD_DELAY_MS ?? '25'));
if (process.env.FAKE_DOWNLOAD_FAIL === '1') {
  process.stderr.write(`upstream-secret ${outputPath}\n`);
  process.exit(7);
}
await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, Buffer.from('fake-downloaded-mp4'));
if (process.env.FAKE_PROCESS_LOG) {
  await appendFile(process.env.FAKE_PROCESS_LOG, `download:end:${outputPath}\n`);
}
