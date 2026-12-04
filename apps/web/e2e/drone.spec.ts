import { expect, test } from '@playwright/test';
import { existsSync } from 'node:fs';
import { collectConsoleErrors, SAMPLE_VIDEO } from './helpers';

test('drone uplink page renders video upload section and live feed without errors', async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await page.goto('/drone');

  await expect(page.getByRole('heading', { name: /send drone frames/i })).toBeVisible();
  await expect(page.getByTestId('drone-video-upload')).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Stream Frames to Ground Station' }),
  ).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Upload Full Video' })).toBeDisabled();

  if (existsSync(SAMPLE_VIDEO)) {
    await page
      .getByTestId('drone-video-upload')
      .locator('input[type="file"]')
      .setInputFiles(SAMPLE_VIDEO);
    await expect(
      page.getByRole('button', { name: 'Stream Frames to Ground Station' }),
    ).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Upload Full Video' })).toBeEnabled();
  }

  await page.getByRole('button', { name: 'Live Camera' }).click();
  await expect(page.getByRole('button', { name: 'Start Live Camera Stream' })).toBeVisible();

  expect(errors).toEqual([]);
});
