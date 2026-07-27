#!/usr/bin/env node

import { appendFile, copyFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const inputFlag = process.argv.indexOf('-i');
const codecFlag = process.argv.indexOf('-c');
const inputPath = process.argv[inputFlag + 1];
const outputPath = process.argv.at(-1);
if (
  inputFlag < 0 ||
  codecFlag < 0 ||
  process.argv[codecFlag + 1] !== 'copy' ||
  !inputPath ||
  !outputPath
) {
  process.exit(2);
}

if (process.env.FAKE_PROCESS_LOG) {
  await appendFile(process.env.FAKE_PROCESS_LOG, `merge:start:${outputPath}\n`);
}
await delay(Number(process.env.FAKE_MERGE_DELAY_MS ?? '25'));
await copyFile(inputPath, outputPath);
if (process.env.FAKE_PROCESS_LOG) {
  await appendFile(process.env.FAKE_PROCESS_LOG, `merge:end:${outputPath}\n`);
}
