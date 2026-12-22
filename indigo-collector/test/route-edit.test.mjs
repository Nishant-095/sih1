import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { chromeExecutable } from '../src/browser-path.mjs';
import { flightSubmitButton, freshResultsMatch, openRouteEdit } from '../src/route-edit.mjs';

test('opens Modify Flight and waits until the editable booking widget is visible', async () => {
  const browser = await chromium.launch({ executablePath: chromeExecutable(), headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.setContent(`
      <button id="edit" aria-label="Modify Flight">Edit</button>
      <div data-component="mf-booking-widget-v2" aria-label="Booking Widget"></div>
      <div class="booking-header-widget bookingmf-container srp" role="dialog"
        aria-modal="true" aria-label="Modify Flight" hidden>
        <div class="booking-widget-overlay"><div class="search-widget-form">
          <div class="popover__wrapper search-widget-form-body__from" role="button" tabindex="0">
            <div class="booking-widget-field" aria-label="sourceCity Delhi Selected">
              <span>From</span><input data-value='{"stationCode":"DEL"}'><div>Delhi</div>
            </div>
          </div>
          <div class="popover__wrapper search-widget-form-body__to" role="button" tabindex="0">
            <div class="booking-widget-field" aria-label="destinationCity Mumbai Selected">
              <span>To</span><input data-value='{"stationCode":"BOM"}'><div>Mumbai</div>
            </div>
          </div>
          <div class="popover__wrapper search-widget-form-body__departure" role="button" tabindex="0">
            <div class="booking-widget-field" role="button" aria-label="departureDate 30 November 2026"
              aria-expanded="false">30 Nov</div>
          </div>
        </div></div>
      </div>
      <script>
        document.querySelector('#edit').addEventListener('click', () => {
          document.querySelector('.booking-header-widget').hidden = false;
        });
      </script>`);
    await openRouteEdit(page, { timeoutMs: 500 });
    const dialog = page.getByRole('dialog', { name: 'Modify Flight', exact: true });
    assert.equal(await dialog.isVisible(), true);
    assert.equal(await dialog.getByRole('button', { name: /^sourceCity/ }).isVisible(), true);
  } finally { await browser.close(); }
});

test('submits Search on the homepage and Modify inside the visible edit dialog', async () => {
  const browser = await chromium.launch({ executablePath: chromeExecutable(), headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`<button id="home">Search</button>
      <div role="dialog" aria-label="Modify Flight" hidden><button id="edit-submit">Modify</button></div>`);
    assert.equal(await (await flightSubmitButton(page)).getAttribute('id'), 'home');
    await page.getByRole('dialog', { name: 'Modify Flight', includeHidden: true })
      .evaluate(element => { element.hidden = false; });
    assert.equal(await (await flightSubmitButton(page)).getAttribute('id'), 'edit-submit');
    await page.locator('#home').evaluate(element => { element.hidden = true; });
    assert.equal(await (await flightSubmitButton(page)).getAttribute('id'), 'edit-submit');
  } finally { await browser.close(); }
});

test('old result rows do not satisfy a date edit while the fresh response is delayed', async () => {
  let headerDate = '3rd Dec';
  let rowKeys = ['journey-old-date'];
  const page = {
    url: () => 'https://www.goindigo.in/book/flight-select.html',
    locator(selector) {
      if (selector === '.flight-date-carousel-container__item[aria-selected="true"]') return {
        getAttribute: async name => name === 'aria-label' ? `Selected Date for ${headerDate}` :
          JSON.stringify({ d: headerDate === 'Thu, 10 Dec' ? '2026-12-09T18:30:00.000Z' : '2026-12-02T18:30:00.000Z' })
      };
      if (selector === '[role="row"][data-journey-key]') return {
        evaluateAll: async callback => callback(rowKeys.map(key => ({ getAttribute: () => key })))
      };
      throw new Error(`Unexpected selector ${selector}`);
    }
  };
  const nextDate = { origin: 'DEL', destination: 'BOM', travelDate: '2026-12-10' };
  const newResponseFares = new Map([['journey-new-date', {}]]);
  assert.equal(await freshResultsMatch(page, nextDate, newResponseFares), false);
  await new Promise(resolve => setTimeout(resolve, 20)); // airline response arrives; old DOM is still present
  assert.equal(await freshResultsMatch(page, nextDate, newResponseFares), false);
  headerDate = 'Thu, 10 Dec';
  rowKeys = ['journey-new-date']; // React commits the new results after the response
  assert.equal(await freshResultsMatch(page, nextDate, newResponseFares), true);
});
