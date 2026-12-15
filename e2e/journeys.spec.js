import { test, expect } from '@playwright/test';

test('homepage respects reduced motion and updates both scheduling comparisons', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await page.getByRole('button', { name: 'Play diagram' }).click();
  await page.getByRole('button', { name: 'Pause diagram' }).click();
  await expect(page.locator('#track-0 .northstar')).toHaveCount(24);
  await expect(page.locator('#track-1 .northstar')).toHaveCount(6);
  await page.getByLabel('Weight').selectOption('4');
  await expect(page.locator('#track-1 .northstar')).toHaveCount(12);
  await page.getByLabel('Northstar jobs').selectOption('1000');
  await expect(page.locator('#summary')).toContainText('1m 2.5s');
  await page.getByRole('link', { name: 'Try the sandbox' }).click();
  await expect(page.locator('#stat0')).toHaveText('115');
});

test('public and operator views fit a narrow phone', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  for (const path of [
    '/',
    '/demo/',
    '/lab/',
    '/docs/',
    '/performance/',
    '/console',
    '/console#metrics',
    '/console#recovery',
    '/console#lab',
  ]) {
    await page.goto(path);
    if (path.includes('lab')) await expect(page.locator('#fl-results')).toBeVisible();
    const width = await page.locator('html').evaluate(async (root) => {
      await root.ownerDocument.fonts.ready;
      return root.scrollWidth;
    });
    expect(width, path).toBeLessThanOrEqual(360);
  }
});

test('sandbox reclaims an abandoned job on a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/demo/');
  await page.getByLabel('Speed').selectOption('4');
  await page.getByRole('button', { name: /Run workload/ }).click();
  await page.getByRole('button', { name: 'Simulate crash' }).click();
  await expect(page.locator('#feedback')).toContainText('Retry succeeded');
  await expect(page.locator('#recovery-steps .reached')).toHaveCount(4);
  await expect(page.locator('#feedback')).toContainText('All 115 jobs completed', { timeout: 20000 });
  await page.getByRole('button', { name: 'Reset' }).click();
  await expect(page.locator('#recovery-steps')).toBeHidden();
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

test('adaptive experiment shows both improvement and regression on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto('/');
  await page.getByRole('link', { name: 'Explore adaptive costs' }).click();
  await expect(page.locator('#cost-insight')).toContainText('reduces');
  await expect(page.locator('#cost-bars')).toContainText('4.07 pp');
  await page.getByLabel('Scenario').selectOption('short');
  await expect(page.locator('#cost-insight')).toContainText('increases');
  await page.getByLabel('Dispatches', { exact: true }).press('Home');
  await expect(page.locator('#cost-position')).toHaveText('1');
  expect(await page.locator('html').evaluate((root) => root.scrollWidth)).toBeLessThanOrEqual(360);
  await page.getByRole('button', { name: 'Scheduling policies' }).click();
  await expect(page.locator('#fl-results')).toBeVisible();
});

test('performance replay jumps to the crash and reaches recovery', async ({ page }) => {
  await page.goto('/performance/');
  await page.getByRole('button', { name: 'Jump to drill' }).click();
  await expect(page.locator('#replay-phase')).toContainText('Drill');
  await expect(page.locator('#replay-phase')).toContainText('Recovered');
  await page
    .locator('.perf-plot')
    .first()
    .click({ position: { x: 1, y: 20 } });
  await expect(page.locator('#replay-seek')).toHaveValue('0');
  await expect(page.locator('#replay-phase')).toContainText('Ready');
});

test('operator pauses live metrics and inspects a recovered lease', async ({ page }) => {
  await page.goto('/console#metrics');
  await expect(page.locator('#live-position')).toBeEnabled();
  await page.locator('.perf-plot').first().click();
  await expect(page.locator('#live-toggle')).toHaveText('Resume live');
  await page.getByRole('button', { name: 'Resume live' }).click();
  await expect(page.locator('#live-status')).toContainText('Live');
  await page.locator('#nav-recovery').click();
  await page.getByRole('button', { name: 'Run recovery drill' }).click();
  await expect(page.locator('#trace-state')).toHaveText('Recovered', { timeout: 16000 });
  await expect(page.locator('#source-note')).toHaveText('Crash confirmed');
  await page.locator('#trace-events button[data-event="worker_exited"]').click();
  await expect(page.locator('#follow-trace')).toBeEnabled();
  await page.locator('#follow-trace').click();
  await expect(page.locator('#trace-events button').last()).toHaveAttribute('aria-pressed', 'true');
  await page.locator('#nav-overview').click();
  await page.getByText('Runtime estimates', { exact: false }).first().click();
  await expect(page.locator('#cost-mode')).toHaveText('observe');
  await expect(page.locator('#cost-rows')).toContainText('Learning');
  await page.locator('#nav-lab').click();
  await page.getByRole('button', { name: 'Adaptive costs' }).click();
  await expect(page.locator('#cost-experiment')).toBeVisible();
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
  await page.locator('[data-filter="dead_letter"]').click();
  await expect(page.getByLabel('Filter by status')).toHaveValue('dead_letter');
  await expect(page.locator('[data-filter="dead_letter"]')).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Inspect job ' + id }).click();
  await page.getByRole('button', { name: 'Replay job' }).click();
  await page.getByRole('button', { name: 'Original job' }).click();
  await expect(page.getByText('Replay created', { exact: true })).toBeVisible();
  const original = await (await request.get('/api/jobs/' + id)).json();
  const replayId = original.events.at(-1).details.replay_job_id;
  expect((await (await request.get('/api/jobs/' + replayId)).json()).replay_of).toBe(id);
});
