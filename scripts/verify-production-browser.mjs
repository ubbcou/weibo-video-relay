import { mkdir, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import { chromium } from '@playwright/test';

const appUrl = process.env.APP_URL ?? 'https://wb.ifnet.top';
const weiboUrl = process.env.WEIBO_URL;
const outputPath = process.env.SMOKE_OUTPUT_PATH;
const timeout = Number(process.env.SMOKE_TIMEOUT_MS ?? 15 * 60 * 1_000);

if (!weiboUrl) throw new Error('WEIBO_URL is required');
if (!outputPath) throw new Error('SMOKE_OUTPUT_PATH is required');
if (!Number.isFinite(timeout) || timeout <= 0) {
  throw new Error('SMOKE_TIMEOUT_MS must be a positive number');
}

const absoluteOutputPath = resolve(outputPath);
await mkdir(dirname(absoluteOutputPath), { recursive: true });

const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);

  await page.goto(appUrl, { waitUntil: 'domcontentloaded' });
  await page.getByLabel('微博视频链接').fill(weiboUrl);
  await page.getByRole('button', { exact: true, name: '查看视频信息' }).click();

  const createButton = page.getByRole('button', { exact: true, name: '生成下载文件' });
  await createButton.waitFor();
  const title = (await page.locator('.preview-ticket h2').textContent())?.trim();
  if (!title) throw new Error('Preview title was not rendered');

  await createButton.click();
  await page.getByText('MP4 已生成', { exact: true }).waitFor({ timeout });

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: '本机今日任务' }).waitFor();
  await page.getByText('MP4 已生成', { exact: true }).waitFor({ timeout: 30_000 });

  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 30_000 }),
    page.getByRole('link', { exact: true, name: '下载 MP4' }).click(),
  ]);
  await download.saveAs(absoluteOutputPath);
  const failure = await download.failure();
  if (failure) throw new Error(`Browser download failed: ${failure}`);

  const file = await stat(absoluteOutputPath);
  if (file.size <= 0) throw new Error('Downloaded MP4 is empty');

  console.log(
    JSON.stringify({
      bytes: file.size,
      fileName: download.suggestedFilename(),
      outputPath: absoluteOutputPath,
      status: 'ok',
      title,
    }),
  );
} finally {
  await browser.close();
}
