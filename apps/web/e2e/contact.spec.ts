import { expect, test } from '@playwright/test';

test('访客可以通过页头联系方式唤起邮件客户端', async ({ page }) => {
  await page.setViewportSize({ height: 844, width: 390 });
  await page.goto('/');

  const contactLink = page.getByRole('link', { name: '发送邮件至 ubbcou@outlook.com' });
  await expect(contactLink).toBeVisible();
  await expect(contactLink).toHaveAttribute('href', 'mailto:ubbcou@outlook.com');
});
