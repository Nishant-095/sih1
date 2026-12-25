import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { chooseDate, openResultsDateEditor } from '../src/collect.mjs';

const fixture = `<!doctype html><html><body>
<main id="results" data-result-date="2026-12-02">
  <div class="flight-search-edit" role="button" tabindex="0">Modify</div>
  <div id="sidebar" role="dialog" aria-label="Modify trip sidebar" hidden>
    <div>Flying From New Delhi (DEL)</div><div>Flying To Mumbai (BOM)</div>
    <div class="modify-field-container" role="button"><span>Departure</span><span id="selected-date">2 December 2026</span></div>
    <div id="calender-data" hidden></div>
    <button id="done" hidden>Done</button>
    <button id="search" hidden>Search</button>
  </div>
</main>
<script>
window.modifyClicks = 0;
document.querySelector('.flight-search-edit').addEventListener('click', () => {
  window.modifyClicks++;
  document.querySelector('#sidebar').hidden = false;
});
document.querySelector('.modify-field-container').addEventListener('click', () => {
  const calendar = document.querySelector('#calender-data');
  calendar.hidden = false;
  calendar.innerHTML = ['8 December 2026 Monday', '16 December 2026 Wednesday',
    '31 December 2026 Thursday', '15 January 2027 Friday'].map((label, index) =>
      '<button class="new-day day" role="button" aria-label="' + label + ' ₹10000" data-date="' +
      ['2026-12-08','2026-12-16','2026-12-31','2027-01-15'][index] + '">' + (index + 1) + '</button>').join('');
  calendar.querySelectorAll('.new-day').forEach(button => button.addEventListener('click', () => {
    calendar.querySelectorAll('.new-day').forEach(day => day.classList.remove('selected'));
    button.classList.add('selected');
    window.pendingDate = button.dataset.date;
    document.querySelector('#done').hidden = false;
  }));
});
document.querySelector('#done').addEventListener('click', () => {
  document.querySelector('#selected-date').textContent = window.pendingDate;
  document.querySelector('#calender-data').hidden = true;
  document.querySelector('#done').hidden = true;
  document.querySelector('#search').hidden = false;
});
document.querySelector('#search').addEventListener('click', () => {
  document.querySelector('#results').dataset.resultDate = window.pendingDate;
  document.querySelector('#sidebar').hidden = true;
  document.querySelector('#search').hidden = true;
});
</script></body></html>`;

test('one results page supports four observed Modify date edits and fresh date results', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    let homepageNavigations = 0;
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) homepageNavigations++; });
    await page.setContent(fixture);
    homepageNavigations = 0;
    const dates = ['2026-12-08', '2026-12-16', '2026-12-31', '2027-01-15'];
    for (const travelDate of dates) {
      const state = await openResultsDateEditor(page, { origin: 'DEL', destination: 'BOM' });
      assert.equal(state.calendarAlreadyOpen, true);
      await chooseDate(page, travelDate, 0, state);
      await page.getByRole('button', { name: 'Search', exact: true }).click();
      assert.equal(await page.locator('#results').getAttribute('data-result-date'), travelDate);
    }
    assert.equal(await page.evaluate(() => window.modifyClicks), dates.length);
    assert.equal(homepageNavigations, 0);
  } finally { await browser.close(); }
});

test('date edit fails closed when the results page has no Modify control', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<main>Results</main>');
    await assert.rejects(openResultsDateEditor(page, { origin: 'DEL', destination: 'BOM' }, { timeoutMs: 100 }),
      error => error.code === 'DATE_EDIT_UNAVAILABLE');
  } finally { await browser.close(); }
});
