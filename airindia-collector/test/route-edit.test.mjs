import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { openResultsEdit } from '../src/route-edit.mjs';

const executablePath = process.env.AIRINDIA_TEST_CHROME_PATH;

test('one local results-page session opens the booking editor four times without another homepage load', {
  skip: !executablePath && 'Set AIRINDIA_TEST_CHROME_PATH to run the local Chromium route-edit fixture'
}, async () => {
  const browser = await chromium.launch({ headless: true, executablePath });
  try {
    const page = await browser.newPage();
    let homepageLoads = 0;
    const externalRequests = [];
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.hostname === 'airindia.test') {
        homepageLoads++;
        await route.fulfill({ contentType: 'text/html', body: `<main>
          <button id="ai-pb-modifyTripButton">Modify</button>
          <section class="ai-booking-widget" style="display:none">
            <label>Depart<input id="date" type="date"></label><button id="search">Search</button>
          </section><article class="ai-pb-flight-card-wrapper">Results</article>
          <script>
            const editor=document.querySelector('.ai-booking-widget');
            document.querySelector('#ai-pb-modifyTripButton').onclick=()=>editor.style.display='block';
            document.querySelector('#search').onclick=()=>{
              document.querySelector('.ai-pb-flight-card-wrapper').dataset.date=document.querySelector('#date').value;
              editor.style.display='none';
            };
          </script></main>` });
      } else if (url.protocol === 'about:') await route.continue();
      else { externalRequests.push(url.href); await route.abort(); }
    });
    await page.goto('https://airindia.test/results');
    const dates = ['2026-12-02', '2026-12-08', '2026-12-16', '2026-12-31'];
    for (const date of dates) {
      const widget = await openResultsEdit(page);
      await widget.locator('#date').fill(date);
      await widget.getByRole('button', { name: 'Search', exact: true }).click();
      assert.equal(await page.locator('.ai-pb-flight-card-wrapper').getAttribute('data-date'), date);
    }
    assert.equal(homepageLoads, 1);
    assert.equal(await page.locator('.ai-pb-flight-card-wrapper').count(), 1);
    assert.deepEqual(externalRequests, []);
  } finally {
    await browser.close();
  }
});

test('a missing results edit control fails closed', async () => {
  const absent = { filter: () => absent, count: async () => 0, first: () => absent };
  const page = { locator: () => absent, getByRole: () => absent, waitForTimeout: async () => {} };
  await assert.rejects(openResultsEdit(page, { timeoutMs: 10 }), error =>
    error.code === 'RESULTS_EDIT_UNAVAILABLE');
});
