import { expect, test, type Page } from '@playwright/test';

const resetsAt = '2026-07-27T16:00:00.000Z';
const availableQuota = {
  dailyRemaining: 5,
  globalBytesRemaining: 9 * 1024 ** 3,
  globalQueueRemaining: 47,
  minuteRemaining: 5,
  resetsAt,
};
const preview = {
  canCreateTask: true,
  durationSeconds: 95,
  estimatedBytes: 120 * 1024 ** 2,
  previewToken: 'preview-token',
  previewTokenExpiresAt: '2026-07-27T15:00:00.000Z',
  quota: { dailyRemaining: 19, minuteRemaining: 9, resetsAt },
  resolution: '1920×1080',
  selectedFormat: 'mp4-1080p',
  sizeKnown: true,
  thumbnailUrl: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==',
  title: '额度测试视频',
  videoId: '5054085358092320',
};

test('页面展示个人剩余次数、全局队列容量、生成余量和重置时间', async ({ page }) => {
  await routeQuotaAndPreview(page);
  await page.goto('/');

  await expect(page.getByText('今日个人剩余 5 次')).toBeVisible();
  await expect(page.getByText('全局队列可用 47 位')).toBeVisible();
  await expect(page.getByText('今日全局生成余量 9216 MB')).toBeVisible();
  await expect(page.getByText('07/28 00:00 重置')).toBeVisible();
});

for (const scenario of [
  {
    code: 'TASK_DAILY_LIMIT',
    message: '今天的下载任务次数已用完，请在额度重置后重试。',
    quota: { ...availableQuota, dailyRemaining: 0 },
    status: 429,
  },
  {
    code: 'DOWNLOAD_QUEUE_FULL',
    message: '当前下载队列已满，请稍后重试。',
    quota: { ...availableQuota, globalQueueRemaining: 0 },
    status: 503,
  },
  {
    code: 'DOWNLOAD_GLOBAL_BYTES_LIMIT',
    message: '今日全局生成额度已用完，请在额度重置后重试。',
    quota: { ...availableQuota, globalBytesRemaining: 0 },
    status: 503,
  },
] as const) {
  test(`页面明确区分 ${scenario.code} 创建失败`, async ({ page }) => {
    await routeQuotaAndPreview(page);
    await page.route('**/api/tasks', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      await route.fulfill({
        json: {
          error: { code: scenario.code, message: scenario.message, retryAfterSeconds: 2 },
          quota: scenario.quota,
        },
        status: scenario.status,
      });
    });

    await page.goto('/');
    await page.getByLabel('微博视频链接').fill('https://weibo.com/tv/show/1034:test');
    await page.getByRole('button', { name: '安全解析' }).click();
    await page.getByRole('button', { name: '生成下载文件' }).click();

    await expect(page.getByText(scenario.message, { exact: false })).toBeVisible();
    if (scenario.code === 'TASK_DAILY_LIMIT') {
      await expect(page.getByText('今日个人剩余 0 次')).toBeVisible();
    } else if (scenario.code === 'DOWNLOAD_QUEUE_FULL') {
      await expect(page.getByText('全局队列可用 0 位')).toBeVisible();
    } else {
      await expect(page.getByText('今日全局生成余量 0 B')).toBeVisible();
    }
  });
}

async function routeQuotaAndPreview(page: Page): Promise<void> {
  await page.route('**/api/tasks/quota', async (route) => {
    await route.fulfill({ json: availableQuota });
  });
  await page.route('**/api/previews', async (route) => {
    await route.fulfill({ json: preview });
  });
}
