import { expect, test, type Page } from '@playwright/test';

const accessKey = 'member-access-key-used-once';
const sessionSecret = 'browser-session-secret';
const member = {
  displayName: '林间设备',
  kind: 'member' as const,
  memberId: 'member-browser-e2e',
  quotaProfileId: 'member',
};
const quota = {
  availability: 'available' as const,
  dailyRemaining: 18,
  globalBytesRemaining: 9 * 1024 ** 3,
  globalQueueRemaining: 47,
  minuteRemaining: 8,
  resetsAt: '2026-08-05T16:00:00.000Z',
  storageBytesRemaining: 8 * 1024 ** 3,
};

test('访问密钥只用于登录，会话在刷新和模拟网络变化后保持', async ({ context, page }) => {
  const session = await routeMemberSession(page);
  await page.goto('/');

  await page.getByRole('button', { name: '个人额度' }).click();
  await page.getByLabel('访问密钥').fill(accessKey);
  await page.getByRole('button', { name: '启用个人额度' }).click();

  await expect(page.getByRole('button', { name: '林间设备 · 已登录' })).toBeVisible();
  await expect(page.getByText('今日还可生成 18 次')).toBeVisible();
  await expect(page.getByRole('status')).toContainText('切换网络后仍会保持当前成员身份');
  expect(session.receivedAccessKey()).toBe(accessKey);

  const cookies = await context.cookies();
  const memberCookie = cookies.find((cookie) => cookie.name === '__Host-wb_session');
  expect(memberCookie).toMatchObject({ httpOnly: true, value: sessionSecret });
  expect(await page.evaluate(() => document.cookie)).not.toContain(sessionSecret);
  expect(await browserStorageContains(page, accessKey)).toBe(false);
  expect(page.url()).not.toContain(accessKey);

  session.changeNetworkAddress();
  await page.reload();

  await expect(page.getByRole('button', { name: '林间设备 · 已登录' })).toBeVisible();
  expect(session.observedNetworkAddresses()).toEqual(['203.0.113.10', '198.51.100.24']);
  expect(await browserStorageContains(page, accessKey)).toBe(false);
});

test('退出会清除会话并恢复访客状态', async ({ context, page }) => {
  await routeMemberSession(page);
  await page.goto('/');
  await page.getByRole('button', { name: '个人额度' }).click();
  await page.getByLabel('访问密钥').fill(accessKey);
  await page.getByRole('button', { name: '启用个人额度' }).click();

  await page.getByRole('button', { name: '退出', exact: true }).click();

  await expect(page.getByRole('button', { name: '个人额度' })).toBeVisible();
  await expect(page.getByRole('status')).toContainText('页面已恢复访客状态');
  expect((await context.cookies()).some((cookie) => cookie.name === '__Host-wb_session')).toBe(
    false,
  );

  await page.getByRole('button', { name: '个人额度' }).click();
  await expect(page.getByLabel('访问密钥')).toBeVisible();
});

test('会话失效后给出统一提示并允许重新登录', async ({ page }) => {
  const session = await routeMemberSession(page);
  await page.setViewportSize({ height: 844, width: 390 });
  await page.goto('/');
  await page.getByRole('button', { name: '个人额度' }).click();
  await page.getByLabel('访问密钥').fill(accessKey);
  await page.getByRole('button', { name: '启用个人额度' }).click();

  session.invalidate();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));

  await expect(page.getByRole('status')).toContainText('个人会话已失效');
  await expect(page.getByLabel('访问密钥')).toBeVisible();
  await page.getByLabel('访问密钥').fill('revoked-or-invalid-key');
  await page.getByRole('button', { name: '启用个人额度' }).click();
  await expect(page.getByRole('alert')).toContainText('访问密钥无效，请检查后重试');
  await expect(page.getByText(/凭证|停用|撤销/)).toHaveCount(0);
});

async function routeMemberSession(page: Page) {
  let active = false;
  let receivedKey = '';
  let networkAddress = '203.0.113.10';
  const observedAddresses: string[] = [];

  await page.route('**/api/tasks/quota', async (route) => {
    await route.fulfill({ json: quota });
  });
  await page.route('**/api/sessions', async (route) => {
    const input = route.request().postDataJSON() as { accessKey?: string };
    receivedKey = input.accessKey ?? '';
    if (receivedKey !== accessKey) {
      await route.fulfill({
        json: { error: { code: 'INVALID_CREDENTIAL', message: '访问密钥无效。' } },
        status: 401,
      });
      return;
    }
    active = true;
    await route.fulfill({
      headers: {
        'cache-control': 'no-store',
        'set-cookie': `__Host-wb_session=${sessionSecret}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=2592000`,
      },
      json: member,
      status: 201,
    });
  });
  await page.route('**/api/session', async (route) => {
    if (route.request().method() === 'DELETE') {
      active = false;
      await route.fulfill({
        headers: {
          'set-cookie': '__Host-wb_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0',
        },
        status: 204,
      });
      return;
    }

    observedAddresses.push(networkAddress);
    const cookie = route.request().headers()['cookie'] ?? '';
    await route.fulfill({
      json:
        active && cookie.includes(`__Host-wb_session=${sessionSecret}`)
          ? member
          : { kind: 'visitor' },
    });
  });

  return {
    changeNetworkAddress() {
      networkAddress = '198.51.100.24';
    },
    invalidate() {
      active = false;
    },
    observedNetworkAddresses() {
      return [...new Set(observedAddresses)];
    },
    receivedAccessKey() {
      return receivedKey;
    },
  };
}

async function browserStorageContains(page: Page, value: string): Promise<boolean> {
  return page.evaluate(async (secret) => {
    const stored = [
      ...Object.values(window.localStorage),
      ...Object.values(window.sessionStorage),
    ].join('\n');
    const databases = await window.indexedDB.databases();
    return stored.includes(secret) || databases.some((database) => database.name?.includes(secret));
  }, value);
}
