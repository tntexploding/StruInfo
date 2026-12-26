import {test, expect} from '@playwright/test';

test('the five workspaces render when the service is unavailable', async ({
  page,
}, testInfo) => {
  await page.route('**/api/**', (route) =>
    route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({error: {code: 'service_unavailable'}}),
    }),
  );
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setViewportSize({width: 1280, height: 800});
  for (const workspace of [
    'overview',
    'sources',
    'reading',
    'database',
    'settings',
  ]) {
    await page.goto('/#/' + workspace);
    await expect(page.locator('nav [aria-current="page"]')).toBeVisible();
    await expect(page.locator('main')).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      )
      .toBe(true);
    await page.screenshot({path: testInfo.outputPath(workspace + '.png')});
  }
  expect(errors).toEqual([]);
});
test('network settings save twice beside the assistant and reload from the server', async ({
  page,
}) => {
  let version = 0;
  let settings = {
    enabled: false,
    dailyRequests: 20,
    resultLimit: 5,
    fetchMissing: false,
    notices: {
      enabled: false,
      sources: [],
      urgentTerms: [],
      timeZone: 'Asia/Shanghai',
      quietFrom: '22:00',
      quietTo: '08:00',
      intervalMinutes: 60,
    },
  };
  const writes: number[] = [];
  let reads = 0;
  await page.route('**/health/ready', (route) =>
    route.fulfill({json: {status: 'ready'}}),
  );
  await page.route('**/api/**', async (route) => {
    const body = route.request().postDataJSON() as null | {
      operation: string;
      input: {settings: typeof settings; expectedVersion: number};
    };
    if (body?.operation === 'research_status') {
      reads++;
      return route.fulfill({
        json: {result: {settings, version, configured: true}},
      });
    }
    if (body?.operation === 'research_settings_save') {
      writes.push(body.input.expectedVersion);
      settings = body.input.settings;
      return route.fulfill({
        json: {result: {settings, settingsVersion: ++version}},
      });
    }
    return route.fulfill({
      status: 503,
      json: {error: {code: 'service_unavailable'}},
    });
  });
  await page.goto('/#/settings?section=network');
  const toggle = page.locator('#setting-enabled');
  for (const enabled of [true, false]) {
    await toggle.click();
    await expect(page.locator('#settings-dialog')).not.toBeVisible();
    await page.locator('#save-settings').click();
    await expect(page.locator('#change-state')).toHaveText('已保存');
    expect(settings.enabled).toBe(enabled);
    expect(reads).toBe(version + 1);
  }
  expect(writes).toEqual([0, 1]);
  await page.reload();
  await expect(toggle).not.toBeChecked();
  await expect(page.locator('a.section-link')).toHaveAttribute(
    'href',
    '#/database',
  );
  await page.getByRole('button', {name: '编辑条件'}).click();
  await expect(page.locator('#settings-dialog')).toBeVisible();
});
