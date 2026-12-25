import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { dismissCookieConsent } from '../src/collect.mjs';

const executablePath = process.env.AIX_TEST_CHROME_PATH || process.env.AIX_CHROME_PATH;
test('cookie dialog is dismissed before interacting with the booking field',
  { skip: !executablePath || !existsSync(executablePath) }, async () => {
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(`<input aria-label="Origin"><div id="onetrust-consent-sdk">
        <div class="onetrust-pc-dark-filter" style="position:fixed;inset:0;background:#0008"></div>
        <div style="position:fixed;bottom:0;right:0;background:white;z-index:2">
          <button onclick="window.choice='reject';document.querySelector('#onetrust-consent-sdk').remove()">Reject All</button>
          <button onclick="window.choice='accept';document.querySelector('#onetrust-consent-sdk').remove()">Accept All</button>
        </div></div>`);
      assert.equal(await dismissCookieConsent(page), 'rejected_optional');
      await page.getByRole('textbox', { name: 'Origin' }).fill('Delhi', { timeout: 2000 });
      assert.equal(await page.evaluate(() => window.choice), 'reject');
      assert.equal(await dismissCookieConsent(page), null);
      await page.setContent('<button onclick="this.remove()">Accept All</button>');
      assert.equal(await dismissCookieConsent(page), 'accepted');
    } finally { await browser.close(); }
  });
