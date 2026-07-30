import { expect, test, type Page } from '@playwright/test';

const resetsAt = '2026-07-27T16:00:00.000Z';
const availableQuota = {
  availability: 'available',
  dailyRemaining: 5,
  globalBytesRemaining: 9 * 1024 ** 3,
  globalQueueRemaining: 47,
  minuteRemaining: 5,
  resetsAt,
  storageBytesRemaining: 8 * 1024 ** 3,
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

test('页面用用户可理解的文案展示解析与下载可用情况', async ({ page }) => {
  await routeQuotaAndPreview(page);
  await page.goto('/');

  await expect(page.getByText('今日可生成 5 次')).toBeVisible();
  await expect(page.getByText('生成服务可用')).toBeVisible();
  await expect(page.getByText('07/28 00:00 重置')).toBeVisible();
  const flow = page.getByRole('region', { name: '使用流程' });
  await expect(flow.getByText('01 粘贴链接')).toBeVisible();
  await expect(flow.getByText('02 预览信息')).toBeVisible();
  await expect(flow.getByText('03 确认生成')).toBeVisible();
  await expect(flow.getByText('04 下载文件')).toBeVisible();

  await page.getByText('容量详情', { exact: true }).click();
  await expect(page.getByText('当前还可排队 47 个任务')).toBeVisible();
  await expect(page.getByText('今天全站还可生成 9 GB')).toBeVisible();
  await expect(page.getByText('下载存储还可用 8 GB')).toBeVisible();

  await page.getByLabel('微博视频链接').fill('https://weibo.com/tv/show/1034:test');
  await page.getByRole('button', { name: '查看视频信息' }).click();

  await expect(page.getByText('预览已就绪')).toBeVisible();
  await expect(page.getByRole('button', { name: '生成下载文件' })).toBeVisible();
  await expect(page.getByText('解析次数')).toBeVisible();
  await expect(page.getByText('今天还可用 19 次')).toBeVisible();
  await expect(page.getByText('本分钟还可用 9 次')).toBeVisible();
});

test('空输入提交时就地提示并将焦点留在链接输入框', async ({ page }) => {
  await routeQuotaAndPreview(page);
  await page.goto('/');

  await page.getByRole('button', { name: '查看视频信息' }).click();

  const input = page.getByLabel('微博视频链接');
  await expect(page.getByRole('alert')).toContainText('请先粘贴微博视频链接。');
  await expect(input).toHaveAttribute('aria-invalid', 'true');
  await expect(input).toBeFocused();

  await input.fill('https://t.cn/A6example');
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('无效链接错误只显示一次并与链接输入框关联', async ({ page }) => {
  await page.route('**/api/tasks/quota', async (route) => {
    await route.fulfill({ json: availableQuota });
  });
  await page.route('**/api/previews', async (route) => {
    await route.fulfill({
      json: {
        error: {
          code: 'INVALID_URL',
          message: '请输入有效的微博视频链接。',
        },
      },
      status: 400,
    });
  });
  await page.goto('/');

  const input = page.getByLabel('微博视频链接');
  await input.fill('https://weibo.com/tv/show/1034:test');
  await page.getByRole('button', { name: '查看视频信息' }).click();

  const alert = page.getByRole('alert');
  await expect(alert).toHaveCount(1);
  await expect(alert).toContainText('链接格式不正确');
  await expect(alert).toContainText('这不是可识别的微博视频链接，请粘贴 weibo.com 或 t.cn 地址。');
  await expect(input).toHaveAttribute('aria-invalid', 'true');
  await expect(input).toHaveAttribute('aria-describedby', /weibo-url-error/);
  await expect(input).toBeFocused();

  await input.fill('https://t.cn/A6example');
  await expect(alert).toHaveCount(0);
  await expect(input).not.toHaveAttribute('aria-invalid', 'true');
});

test('明显无效的链接在本地拦截，不发起解析请求', async ({ page }) => {
  let previewRequests = 0;
  await page.route('**/api/tasks/quota', async (route) => {
    await route.fulfill({ json: availableQuota });
  });
  await page.route('**/api/previews', async (route) => {
    previewRequests += 1;
    await route.fulfill({ json: preview });
  });
  await page.goto('/');

  const input = page.getByLabel('微博视频链接');
  const quotaStatus = page.locator('.download-quota-status');
  const quotaPositionBeforeError = await quotaStatus.boundingBox();
  await input.fill('出去玩');
  await page.getByRole('button', { name: '查看视频信息' }).click();

  await expect(page.getByRole('alert')).toContainText(
    '这不是可识别的微博视频链接，请粘贴 weibo.com 或 t.cn 地址。',
  );
  await expect(input).toHaveAttribute('aria-invalid', 'true');
  await expect(input).toBeFocused();
  expect(previewRequests).toBe(0);
  expect((await quotaStatus.boundingBox())?.y).toBe(quotaPositionBeforeError?.y);
});

test('服务容量错误不会把链接输入框标记为无效', async ({ page }) => {
  await page.route('**/api/tasks/quota', async (route) => {
    await route.fulfill({ json: availableQuota });
  });
  await page.route('**/api/previews', async (route) => {
    await route.fulfill({
      json: {
        error: {
          code: 'PREVIEW_CAPACITY',
          message: '解析服务正在忙，请稍后重试。',
        },
      },
      status: 503,
    });
  });
  await page.goto('/');

  const input = page.getByLabel('微博视频链接');
  await input.fill('https://weibo.com/tv/show/1034:test');
  await page.getByRole('button', { name: '查看视频信息' }).click();

  await expect(page.getByRole('alert')).toContainText('解析服务正在忙');
  await expect(input).not.toHaveAttribute('aria-invalid', 'true');
  await expect(input).toHaveAttribute('aria-describedby', 'weibo-url-guidance');
  await expect(input).not.toBeFocused();
});

test('同源封面代理返回图片后浏览器会完成解码展示', async ({ page }) => {
  const routeId = 'browser-cover';
  const thumbnailCookieName = `__Secure-thumbnail_token_${routeId}`;
  const thumbnailToken = 'browser-thumbnail-token';
  let receivedThumbnailCookie = '';
  await page.route('**/api/tasks/quota', async (route) => {
    await route.fulfill({ json: availableQuota });
  });
  await page.route('**/api/previews', async (route) => {
    await route.fulfill({
      headers: {
        'set-cookie': `${thumbnailCookieName}=${thumbnailToken}; HttpOnly; Secure; SameSite=Strict; Path=/api/thumbnails/${routeId}; Max-Age=300`,
      },
      json: { ...preview, thumbnailUrl: `/api/thumbnails/${routeId}` },
    });
  });
  await page.route(`**/api/thumbnails/${routeId}`, async (route) => {
    receivedThumbnailCookie = route.request().headers()['cookie'] ?? '';
    if (!receivedThumbnailCookie.includes(`${thumbnailCookieName}=${thumbnailToken}`)) {
      await route.fulfill({ status: 404 });
      return;
    }
    await route.fulfill({
      body: Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64'),
      contentType: 'image/gif',
      status: 200,
    });
  });

  await page.goto('/');
  await page.getByLabel('微博视频链接').fill('https://weibo.com/tv/show/1034:test');
  await page.getByRole('button', { name: '查看视频信息' }).click();

  const cover = page.getByRole('img', { name: '视频封面' });
  await expect(cover).toBeVisible();
  await expect(cover).toHaveJSProperty('complete', true);
  await expect(cover).toHaveJSProperty('naturalWidth', 1);
  expect(receivedThumbnailCookie).toContain(`${thumbnailCookieName}=${thumbnailToken}`);
});

test('下载额度暂不可用时仍展示解析额度的具体重置时间', async ({ page }) => {
  await page.route('**/api/tasks/quota', async (route) => {
    await route.fulfill({ status: 503 });
  });
  await page.route('**/api/previews', async (route) => {
    await route.fulfill({ json: preview });
  });

  await page.goto('/');
  await page.getByLabel('微博视频链接').fill('https://weibo.com/tv/show/1034:test');
  await page.getByRole('button', { name: '查看视频信息' }).click();

  await expect(page.getByText('下次恢复 07/28 00:00')).toBeVisible();
});

test('全局生成余量不足时仍允许提交可能命中缓存的任务', async ({ page }) => {
  await page.route('**/api/tasks/quota', async (route) => {
    await route.fulfill({ json: { ...availableQuota, globalBytesRemaining: 0 } });
  });
  await page.route('**/api/previews', async (route) => {
    await route.fulfill({ json: preview });
  });

  await page.goto('/');
  await page.getByLabel('微博视频链接').fill('https://weibo.com/tv/show/1034:test');
  await page.getByRole('button', { name: '查看视频信息' }).click();

  await expect(page.getByRole('button', { name: '生成下载文件' })).toBeEnabled();
});

test('磁盘压力降级时明确提示并暂停创建入口', async ({ page }) => {
  await page.route('**/api/tasks/quota', async (route) => {
    await route.fulfill({
      json: { ...availableQuota, availability: 'disk_pressure' },
    });
  });
  await page.route('**/api/previews', async (route) => {
    await route.fulfill({ json: preview });
  });

  await page.goto('/');
  await page.getByLabel('微博视频链接').fill('https://weibo.com/tv/show/1034:test');
  await page.getByRole('button', { name: '查看视频信息' }).click();

  await expect(page.getByText('服务器磁盘压力较高，新任务暂不可用，请稍后重试。')).toBeVisible();
  await expect(page.getByRole('button', { name: '磁盘压力较高，请稍后重试' })).toBeDisabled();
});

test('任务进入终态后会刷新下载额度', async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem(
      'ifnet:weibo-download-tasks:v1',
      JSON.stringify([
        {
          createdAt: Date.now(),
          taskId: 'quota-refresh-task',
          taskToken: 'quota-refresh-token',
          title: '额度刷新测试视频',
          videoId: 'quota-refresh-video',
        },
      ]),
    );
  });
  let quotaRequests = 0;
  await page.route('**/api/tasks/quota', async (route) => {
    quotaRequests += 1;
    await route.fulfill({
      json:
        quotaRequests === 1
          ? { ...availableQuota, globalQueueRemaining: 46 }
          : { ...availableQuota, globalQueueRemaining: 47 },
    });
  });
  await page.route('**/api/tasks/quota-refresh-task', async (route) => {
    await route.fulfill({
      json: {
        attempt: 1,
        canCancel: false,
        downloadUrl: '/api/tasks/quota-refresh-task/download',
        expiresAt: new Date(Date.now() + 30 * 60 * 1_000).toISOString(),
        expiresInSeconds: 30 * 60,
        fileName: '额度刷新测试视频.mp4',
        fileSize: 1024,
        maxAttempts: 3,
        status: 'completed',
        taskId: 'quota-refresh-task',
      },
    });
  });

  await page.goto('/');

  await expect(page.getByText('MP4 已生成')).toBeVisible();
  await page.getByText('容量详情', { exact: true }).click();
  await expect(page.getByText('当前还可排队 47 个任务')).toBeVisible();
  expect(quotaRequests).toBeGreaterThanOrEqual(2);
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
  {
    code: 'DOWNLOAD_DISK_PRESSURE',
    message: '服务器磁盘压力较高，暂不接受新任务，请稍后重试。',
    quota: { ...availableQuota, availability: 'disk_pressure' },
    status: 503,
  },
  {
    code: 'DOWNLOAD_STORAGE_FULL',
    message: '下载文件存储空间暂时不足，请等待文件清理后重试。',
    quota: { ...availableQuota, availability: 'storage_full', storageBytesRemaining: 0 },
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
    await page.getByRole('button', { name: '查看视频信息' }).click();
    await page.getByRole('button', { name: '生成下载文件' }).click();

    await expect(page.getByText(scenario.message, { exact: false })).toBeVisible();
    await page.getByText('容量详情', { exact: true }).click();
    if (scenario.code === 'TASK_DAILY_LIMIT') {
      await expect(page.getByText('今日可生成 0 次')).toBeVisible();
    } else if (scenario.code === 'DOWNLOAD_QUEUE_FULL') {
      await expect(page.getByText('当前还可排队 0 个任务')).toBeVisible();
    } else if (scenario.code === 'DOWNLOAD_GLOBAL_BYTES_LIMIT') {
      await expect(page.getByText('今天全站还可生成 0 B')).toBeVisible();
    } else if (scenario.code === 'DOWNLOAD_DISK_PRESSURE') {
      await expect(
        page.getByText('服务器磁盘压力较高，新任务暂不可用，请稍后重试。'),
      ).toBeVisible();
    } else {
      await expect(page.getByText('下载存储空间不足，请等待过期文件清理后重试。')).toBeVisible();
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
