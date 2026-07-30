import { expect, test, type Page } from '@playwright/test';

const preview = {
  canCreateTask: true,
  durationSeconds: 95,
  estimatedBytes: 20,
  previewToken: 'preview-token',
  previewTokenExpiresAt: '2026-07-27T04:00:00.000Z',
  quota: {
    dailyRemaining: 19,
    minuteRemaining: 9,
    resetsAt: '2026-07-27T16:00:00.000Z',
  },
  resolution: '1080p',
  selectedFormat: 'hd',
  sizeKnown: true,
  thumbnailUrl: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==',
  title: '可恢复的测试视频',
  videoId: '5054085358092320',
};

test('访客能看到队列位置、下载进度、尝试次数和独立合并状态', async ({ page }) => {
  await routePreviewAndCreation(page, 'progress-task');
  const responses = [
    task('queued', { queuePosition: 2 }),
    task('downloading', { downloadedBytes: 10, progressPercent: 50 }),
    task('merging', { downloadedBytes: 20, progressPercent: 100 }),
  ];
  await page.route('**/api/tasks/progress-task', async (route) => {
    await route.fulfill({ json: responses.shift() ?? responses.at(-1) });
  });

  await createTaskFromPage(page);
  await expect(page.getByText('队列第 2 位')).toBeVisible({ timeout: 5_000 });
  await expect(page.getByText('第 1/3 次尝试')).toBeVisible();
  await expect(page.getByText('50%')).toBeVisible({ timeout: 5_000 });
  await expect(page.getByText('已下载 10 B')).toBeVisible();
  await expect(page.getByText('正在无损合并 MP4')).toBeVisible({ timeout: 5_000 });
});

test('访客能取消下载任务并看到稳定的取消状态', async ({ page }) => {
  await routePreviewAndCreation(page, 'cancel-task');
  let cancelled = false;
  await page.route('**/api/tasks/cancel-task', async (route) => {
    if (route.request().method() === 'DELETE') {
      cancelled = true;
      await route.fulfill({
        json: {
          attempt: 1,
          canCancel: false,
          error: { code: 'TASK_CANCELLED', message: '任务已取消。' },
          maxAttempts: 3,
          status: 'cancelled',
          taskId: 'cancel-task',
        },
      });
      return;
    }
    if (cancelled) {
      await route.fulfill({
        json: {
          attempt: 1,
          canCancel: false,
          error: { code: 'TASK_CANCELLED', message: '任务已取消。' },
          maxAttempts: 3,
          status: 'cancelled',
          taskId: 'cancel-task',
        },
      });
      return;
    }
    await route.fulfill({
      json: task('downloading', { downloadedBytes: 10, progressPercent: 50 }, 'cancel-task'),
    });
  });

  await createTaskFromPage(page);
  await page.getByRole('button', { name: '取消任务' }).click();
  await expect(page.getByText('任务已取消', { exact: true })).toBeVisible();
  await expect(page.getByText('错误码：TASK_CANCELLED')).toBeVisible();
  await expect(page.getByRole('button', { name: '取消任务' })).toHaveCount(0);

  await page.reload();
  await expect(page.getByRole('heading', { name: preview.title })).toBeVisible();
  await expect(page.getByText('任务已取消', { exact: true })).toBeVisible();
});

test('同一任务的自动重试会展示当前尝试，最终失败显示安全错误码', async ({ page }) => {
  await routePreviewAndCreation(page, 'retry-task');
  const failedTask = {
    attempt: 3,
    canCancel: false,
    error: {
      code: 'DOWNLOAD_UPSTREAM_FAILURE',
      message: '上游视频下载失败，请稍后重新创建任务。',
    },
    maxAttempts: 3,
    status: 'failed',
    taskId: 'retry-task',
  };
  const responses = [
    task('downloading', { downloadedBytes: 5, progressPercent: 25 }, 'retry-task', 2),
    failedTask,
  ];
  await page.route('**/api/tasks/retry-task', async (route) => {
    await route.fulfill({ json: responses.shift() ?? failedTask });
  });

  await createTaskFromPage(page);
  await expect(page.getByText('第 2/3 次尝试')).toBeVisible();
  await expect(page.getByText('错误码：DOWNLOAD_UPSTREAM_FAILURE')).toBeVisible({ timeout: 5_000 });
  await expect(page.getByText('上游视频下载失败，请稍后重新创建任务。')).toBeVisible();

  await page.reload();
  await expect(page.getByRole('heading', { name: preview.title })).toBeVisible();
  await expect(page.getByText('错误码：DOWNLOAD_UPSTREAM_FAILURE')).toBeVisible();
});

test('刷新页面后恢复本机当天任务且本地记录不含原始查询参数', async ({ page }) => {
  await routePreviewAndCreation(page, 'restore-task');
  await page.route('**/api/tasks/restore-task', async (route) => {
    expect(route.request().headers().authorization).toBeUndefined();
    await route.fulfill({ json: task('queued', { queuePosition: 1 }, 'restore-task') });
  });

  await createTaskFromPage(page);
  await expect(page.getByText('队列第 1 位')).toBeVisible();
  const saved = await page.evaluate(() =>
    window.localStorage.getItem('ifnet:weibo-download-tasks:v1'),
  );
  expect(saved).not.toContain('https://weibo.com');
  expect(saved).not.toContain('preview-token');
  expect(saved).not.toContain('taskToken');
  expect(saved).not.toContain('restore-task-token');

  await page.evaluate(() => {
    const key = 'ifnet:weibo-download-tasks:v1';
    const tasks = JSON.parse(window.localStorage.getItem(key) ?? '[]') as Array<
      Record<string, unknown>
    >;
    window.localStorage.setItem(
      key,
      JSON.stringify(tasks.map((task) => ({ ...task, rawUrl: 'https://weibo.com/?secret=1' }))),
    );
  });

  await page.reload();
  await expect(page.getByRole('heading', { name: '本机今日任务' })).toBeVisible();
  await expect(page.getByRole('heading', { name: preview.title })).toBeVisible();
  await expect(page.getByText('队列第 1 位')).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => window.localStorage.getItem('ifnet:weibo-download-tasks:v1')))
    .not.toContain('rawUrl');
});

test('升级后旧任务先用本地 Token 恢复，成功后删除本地 Token', async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem(
      'ifnet:weibo-download-tasks:v1',
      JSON.stringify([
        {
          createdAt: Date.now(),
          taskId: 'legacy-task',
          taskToken: 'legacy-task-token',
          title: '旧版本任务',
          videoId: 'legacy-video',
        },
      ]),
    );
  });
  let requests = 0;
  await page.route('**/api/tasks/legacy-task', async (route) => {
    requests += 1;
    if (requests === 1) {
      expect(route.request().headers().authorization).toBe('Bearer legacy-task-token');
    }
    await route.fulfill({ json: task('queued', { queuePosition: 1 }, 'legacy-task') });
  });

  await page.goto('/');
  await expect(page.getByRole('heading', { name: '旧版本任务' })).toBeVisible();
  await expect(page.getByText('队列第 1 位')).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => window.localStorage.getItem('ifnet:weibo-download-tasks:v1')))
    .not.toContain('legacy-task-token');
});

test('首次状态请求失败后也会指数退避而不是立即重试', async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem(
      'ifnet:weibo-download-tasks:v1',
      JSON.stringify([
        {
          createdAt: Date.now(),
          taskId: 'backoff-task',
          title: '退避测试视频',
          videoId: 'backoff-video',
        },
      ]),
    );
  });
  const requestTimes: number[] = [];
  await page.route('**/api/tasks/backoff-task', async (route) => {
    expect(route.request().headers().authorization).toBeUndefined();
    requestTimes.push(Date.now());
    if (requestTimes.length === 1) {
      await route.fulfill({
        json: { error: { code: 'DOWNLOAD_QUEUE_UNAVAILABLE', message: '暂时不可用' } },
        status: 503,
      });
      return;
    }
    await route.fulfill({ json: task('queued', { queuePosition: 1 }, 'backoff-task') });
  });

  await page.goto('/');
  await expect.poll(() => requestTimes.length, { timeout: 6_000 }).toBe(2);
  expect(requestTimes[1]! - requestTimes[0]!).toBeGreaterThanOrEqual(3_500);
});

test('页面跨过上海零点时会清除昨日任务和 Token', async ({ page }) => {
  const clockStart = new Date('2026-07-27T15:59:00.000Z');
  const beforeShanghaiMidnight = new Date('2026-07-27T15:59:59.000Z');
  await page.clock.install({ time: clockStart });
  await page.goto('/');
  await page.evaluate((createdAt) => {
    window.localStorage.setItem(
      'ifnet:weibo-download-tasks:v1',
      JSON.stringify([
        {
          createdAt,
          taskId: 'midnight-task',
          taskToken: 'midnight-secret-token',
          title: '跨零点测试视频',
          videoId: 'midnight-video',
        },
      ]),
    );
  }, clockStart.getTime());
  await page.route('**/api/tasks/midnight-task', async (route) => {
    await route.fulfill({ json: task('queued', { queuePosition: 1 }, 'midnight-task') });
  });

  await page.reload();
  await expect(page.getByRole('heading', { name: '跨零点测试视频' })).toBeVisible();
  await page.clock.pauseAt(beforeShanghaiMidnight);
  await page.clock.fastForward(2_000);
  await expect(page.getByRole('heading', { name: '跨零点测试视频' })).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => window.localStorage.getItem('ifnet:weibo-download-tasks:v1')))
    .not.toContain('midnight-secret-token');
});

test('刷新恢复时会同步服务端过期状态并删除本地 Token', async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem(
      'ifnet:weibo-download-tasks:v1',
      JSON.stringify([
        {
          createdAt: Date.now(),
          taskId: 'expired-task',
          taskToken: 'expired-secret-token',
          title: '已过期测试视频',
          videoId: 'expired-video',
        },
      ]),
    );
  });
  await page.route('**/api/tasks/expired-task', async (route) => {
    await route.fulfill({
      json: {
        attempt: 1,
        canCancel: false,
        expiresAt: new Date(Date.now() - 1).toISOString(),
        expiresInSeconds: 0,
        maxAttempts: 3,
        status: 'expired',
        taskId: 'expired-task',
      },
    });
  });

  await page.goto('/');
  await expect
    .poll(() => page.evaluate(() => window.localStorage.getItem('ifnet:weibo-download-tasks:v1')))
    .not.toContain('expired-secret-token');
  await expect(page.getByRole('heading', { name: '已过期测试视频' })).toHaveCount(0);
});

test('完成任务按服务端剩余秒数清理，不受浏览器时钟偏差影响', async ({ page }) => {
  await page.clock.install({ time: new Date('2036-07-27T00:00:00.000Z') });
  await page.addInitScript(() => {
    window.localStorage.setItem(
      'ifnet:weibo-download-tasks:v1',
      JSON.stringify([
        {
          createdAt: Date.now(),
          taskId: 'clock-skew-task',
          taskToken: 'clock-skew-secret-token',
          title: '时钟偏差测试视频',
          videoId: 'clock-skew-video',
        },
      ]),
    );
  });
  await page.route('**/api/tasks/clock-skew-task', async (route) => {
    await route.fulfill({
      json: {
        attempt: 1,
        canCancel: false,
        downloadUrl: '/api/tasks/clock-skew-task/download',
        expiresAt: '2026-07-27T00:00:00.000Z',
        expiresInSeconds: 1,
        fileSize: 20,
        maxAttempts: 3,
        status: 'completed',
        taskId: 'clock-skew-task',
      },
    });
  });

  await page.goto('/');
  await expect(page.getByRole('heading', { name: '时钟偏差测试视频' })).toBeVisible();
  await page.clock.fastForward(1_100);
  await expect(page.getByRole('heading', { name: '时钟偏差测试视频' })).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => window.localStorage.getItem('ifnet:weibo-download-tasks:v1')))
    .not.toContain('clock-skew-secret-token');
});

async function routePreviewAndCreation(page: Page, taskId: string): Promise<void> {
  await page.route('**/api/previews', async (route) => {
    await route.fulfill({ json: preview });
  });
  await page.route('**/api/tasks', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    await route.fulfill({
      headers: {
        'set-cookie': `__Secure-task_token_${taskId}=${taskId}-token; HttpOnly; Secure; SameSite=Strict; Path=/api/tasks/${taskId}`,
      },
      json: { status: 'queued', taskId },
      status: 201,
    });
  });
}

async function createTaskFromPage(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByLabel('微博视频链接').fill('https://weibo.com/tv/show/1034:test');
  await page.getByRole('button', { name: '查看视频信息' }).click();
  await expect(page.getByText(preview.title)).toBeVisible();
  await page.getByRole('button', { name: '生成下载文件' }).click();
}

function task(
  status: 'queued' | 'downloading' | 'merging',
  values: Record<string, number>,
  taskId = 'progress-task',
  attempt = 1,
) {
  return {
    attempt,
    canCancel: status !== 'merging',
    maxAttempts: 3,
    status,
    taskId,
    ...values,
  };
}
