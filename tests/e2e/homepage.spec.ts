import { test, expect } from '@playwright/test';

test('homepage loads with ChessPlay branding', async ({ page }) => {
  await page.goto('/');

  await expect(page).toHaveTitle(/ChessPlay/i);
  await expect(page.getByRole('banner').getByRole('img', { name: 'ChessPlay' })).toBeVisible();
});

test('mobile homepage does not crash', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');

  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
});