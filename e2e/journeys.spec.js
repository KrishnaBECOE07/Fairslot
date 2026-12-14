import { test, expect } from '@playwright/test';

test('sandbox reclaims an abandoned job on a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/demo/');
  await page.getByLabel('Speed').selectOption('4');
  await page.getByRole('button', { name: /Run workload/ }).click();
  await page.getByRole('button', { name: 'Simulate crash' }).click();
  await expect(page.locator('#feedback')).toContainText('Retry succeeded');
  await expect(page.locator('#feedback')).toContainText('All 115 jobs completed', { timeout: 20000 });
});

test('Fairness Lab runs a custom workload and exports results', async ({ page }) => {
  await page.goto('/lab/');
  await page.getByRole('button', { name: 'Configure workload' }).click();
  await page.getByLabel('Worker slots').fill('3');
  await page.getByRole('button', { name: /Run comparison/ }).click();
  const shares = page.getByRole('button', { name: 'Service shares' });
  await shares.click();
  await expect(shares).toHaveAttribute('aria-pressed', 'true');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export JSON' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/\.json$/);
  expect(await file.failure()).toBeNull();
});

test('performance replay jumps to the crash and reaches recovery', async ({ page }) => {
  await page.goto('/performance/');
  await page.getByRole('button', { name: 'Jump to drill' }).click();
  await expect(page.locator('#replay-phase')).toContainText('Drill');
  await expect(page.locator('#replay-phase')).toContainText('Recovered');
});

test('operator inspects a real dead letter and follows its replay audit trail', async ({ page, request }) => {
  const created = await request.post('/api/jobs', {
    data: {
      tenant_id: 'lumen',
      kind: 'flaky',
      payload: { fail_attempts: 1, duration_ms: 80 },
      max_attempts: 1,
    },
  });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  await expect
    .poll(async () => (await (await request.get('/api/jobs/' + id)).json()).status)
    .toBe('dead_letter');
  await page.goto('/console');
  await page.getByRole('button', { name: 'Inspect job ' + id }).click();
  await page.getByRole('button', { name: 'Replay job' }).click();
  await page.getByRole('button', { name: 'Original job' }).click();
  await expect(page.getByText('Replay created', { exact: true })).toBeVisible();
  const original = await (await request.get('/api/jobs/' + id)).json();
  const replayId = original.events.at(-1).details.replay_job_id;
  expect((await (await request.get('/api/jobs/' + replayId)).json()).replay_of).toBe(id);
});
