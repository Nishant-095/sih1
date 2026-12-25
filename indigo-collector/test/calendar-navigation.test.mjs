import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { chooseDate } from '../src/collect.mjs';
import { chromeExecutable } from '../src/browser-path.mjs';
import { clickDateWithConfirmation } from '../src/date-click.mjs';

for (const bridgeStaysOpen of [false, true]) test(`calendar reaches a third month when the arrow stalls; bridge stays open=${bridgeStaysOpen}`, async () => {
  const browser = await chromium.launch({
    executablePath: chromeExecutable(), headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <button id="departure" aria-label="departureDate 29 September 2026">Departure</button>
      <div id="calendar" hidden></div>
      <script>
        let selected = '2026-09-29';
        let opens = 0;
        const calendar = document.getElementById('calendar');
        const departure = document.getElementById('departure');
        const month = (name, date, day) => '<div class="rdrMonth"><div class="rdrMonthName">' +
          name + '</div><button class="rdrDay"><div class="custom-calendar-day" data-date="' +
          date + '">' + day + '</div></button></div>';
        function render() {
          const later = selected === '2026-10-31';
          calendar.innerHTML = '<button aria-label="Next Month">Next</button>' +
            (later ? month('October 2026', '2026-10-31', '31') +
              month('November 2026', '2026-11-12', '12') :
              month('September 2026', '2026-09-29', '29') +
              month('October 2026', '2026-10-31', '31'));
          calendar.hidden = false;
          opens++;
        }
        departure.addEventListener('click', () => calendar.hidden ? render() : calendar.hidden = true);
        document.addEventListener('keydown', event => {
          if (event.key === 'Escape') calendar.hidden = true;
        });
        document.addEventListener('click', event => {
          if (!event.composedPath().includes(calendar) && event.target !== departure) calendar.hidden = true;
        });
        calendar.addEventListener('click', event => {
          const date = event.target.closest('[data-date]')?.dataset.date;
          if (!date) return; // The next-month button deliberately does nothing.
          selected = date;
          const d = new Date(date + 'T12:00:00Z');
          departure.setAttribute('aria-label', 'departureDate ' + d.getUTCDate() + ' ' +
            d.toLocaleString('en-GB', { month: 'long', timeZone: 'UTC' }) + ' ' + d.getUTCFullYear());
          if (${bridgeStaysOpen} && date === '2026-10-31') render();
          else calendar.hidden = true;
        });
        window.calendarOpens = () => opens;
      </script>`);
    await chooseDate(page, '2026-09-29');
    assert.equal(await page.evaluate(() => window.calendarOpens()), 0);
    await page.locator('#departure').click();
    await chooseDate(page, '2026-09-29');
    assert.equal(await page.locator('#calendar').isVisible(), false);
    await chooseDate(page, '2026-11-12');
    assert.equal(await page.locator('#departure').getAttribute('aria-label'),
      'departureDate 12 November 2026');
    assert.equal(await page.evaluate(() => window.calendarOpens()), 3);
  } finally { await browser.close(); }
});

test('a day node detached during its click is reacquired, confirmed exactly, and the calendar closes', async () => {
  const browser = await chromium.launch({ executablePath: chromeExecutable(), headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <button id="departure" aria-label="departureDate 1 November 2026">Departure</button>
      <div id="calendar"><div class="rdrMonth"><div class="rdrMonthName">December 2026</div>
        <button class="rdrDay"><span class="custom-calendar-day" data-date="2026-12-12">12</span></button>
      </div></div>
      <script>
        const departure = document.querySelector('#departure');
        const calendar = document.querySelector('#calendar');
        let detachedOnce = false;
        document.addEventListener('pointerdown', event => {
          if (!detachedOnce && event.target.closest('[data-date]')) {
            detachedOnce = true;
            const month = event.target.closest('.rdrMonth');
            month.remove();
            setTimeout(() => calendar.append(month), 700);
          }
        });
        document.addEventListener('click', event => {
          const day = event.target.closest('[data-date]');
          if (!day) return;
          const date = new Date(day.dataset.date + 'T12:00:00Z');
          departure.setAttribute('aria-label', 'departureDate ' + date.getUTCDate() + ' ' +
            date.toLocaleString('en-GB', { month: 'long', timeZone: 'UTC' }) + ' ' + date.getUTCFullYear());
        });
        document.addEventListener('click', event => {
          if (!calendar.contains(event.target)) calendar.hidden = true;
        });
        document.addEventListener('keydown', event => {
          if (event.key === 'Escape') calendar.hidden = true;
        });
        window.detachedOnce = () => detachedOnce;
      </script>`);
    await chooseDate(page, '2026-12-12');
    assert.equal(await page.locator('#departure').getAttribute('aria-label'),
      'departureDate 12 December 2026');
    assert.equal(await page.locator('#calendar .rdrMonthName').isVisible(), false);
    assert.equal(await page.evaluate(() => window.detachedOnce()), true);
  } finally { await browser.close(); }
});

test('calendar navigates backward to an earlier future date in a route batch', async () => {
  const browser = await chromium.launch({ executablePath: chromeExecutable(), headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <button id="departure" aria-label="departureDate 30 March 2027">Departure</button>
      <div id="calendar" hidden></div>
      <script>
        let month = 2; // March 2027; zero-based UTC month index.
        const calendar = document.getElementById('calendar');
        const departure = document.getElementById('departure');
        function monthHtml(index) {
          const first = new Date(Date.UTC(2027, index, 1, 12));
          const title = first.toLocaleString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
          const iso = new Date(Date.UTC(2027, index + 1, 0, 12)).toISOString().slice(0, 10);
          const day = Number(iso.slice(-2));
          return '<div class="rdrMonth"><div class="rdrMonthName">' + title +
            '</div><button class="rdrDay"><span class="custom-calendar-day" data-date="' +
            iso + '">' + day + '</span></button></div>';
        }
        function render() {
          calendar.innerHTML = '<button aria-label="Previous Month">Previous</button>' +
            monthHtml(month) + monthHtml(month + 1);
          calendar.hidden = false;
        }
        departure.addEventListener('click', () => calendar.hidden ? render() : calendar.hidden = true);
        calendar.addEventListener('click', event => {
          if (event.target.closest('[aria-label="Previous Month"]')) { month--; render(); return; }
          const iso = event.target.closest('[data-date]')?.dataset.date;
          if (!iso) return;
          const d = new Date(iso + 'T12:00:00Z');
          departure.setAttribute('aria-label', 'departureDate ' + d.getUTCDate() + ' ' +
            d.toLocaleString('en-GB', { month: 'long', timeZone: 'UTC' }) + ' ' + d.getUTCFullYear());
          calendar.hidden = true;
        });
        document.addEventListener('click', event => {
          if (!event.composedPath().includes(calendar) && event.target !== departure) calendar.hidden = true;
        });
      </script>`);
    await page.locator('#departure').click();
    await chooseDate(page, '2027-02-28');
    assert.equal(await page.locator('#departure').getAttribute('aria-label'), 'departureDate 28 February 2027');
  } finally { await browser.close(); }
});

test('date selection closes IndiGo popover before Search and keeps the confirmed date', async () => {
  const browser = await chromium.launch({ executablePath: chromeExecutable(), headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.setContent(`
      <div class="search-widget-form-body__departure">
        <div class="booking-widget-field" role="button" aria-label="departureDate 30 November 2026"
          aria-expanded="true" tabindex="0">30 Nov</div>
      </div>
      <div id="popover"><div class="date-selection"><div class="rdrMonth">
        <div class="rdrMonthName">December 2026</div>
        <button class="rdrDay"><div class="custom-calendar-day" data-date="2026-12-03">3</div></button>
      </div></div></div>
      <button id="search">Search</button>
      <script>
        const field = document.querySelector('.booking-widget-field');
        const popover = document.querySelector('#popover');
        field.addEventListener('click', () => {
          field.setAttribute('aria-expanded', 'false');
          popover.hidden = true;
        });
        document.addEventListener('keydown', event => {
          if (event.key === 'Escape') {
            field.setAttribute('aria-expanded', 'false');
            popover.hidden = true;
          }
        });
        document.querySelector('[data-date]').addEventListener('click', () => {
          field.setAttribute('aria-label', 'departureDate 3 December 2026');
          // IndiGo keeps this popover open after selecting the calendar day.
        });
        document.querySelector('#search').addEventListener('click', event => {
          if (!popover.hidden) event.preventDefault();
          else document.body.dataset.searchReady = 'true';
        });
      </script>`);
    await chooseDate(page, '2026-12-03');
    assert.equal(await page.locator('.booking-widget-field').getAttribute('aria-expanded'), 'false');
    assert.equal(await page.locator('.booking-widget-field').getAttribute('aria-label'),
      'departureDate 3 December 2026');
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    assert.equal(await page.locator('body').getAttribute('data-search-ready'), 'true');
  } finally { await browser.close(); }
});

test('date selection preserves cancellation and closed-page failures', async () => {
  const browser = await chromium.launch({ executablePath: chromeExecutable(), headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<button id="departure">Departure</button><button class="day">12</button>');
    await assert.rejects(clickDateWithConfirmation({ page, isoDate: '2026-12-12',
      expectedLabel: 'departureDate 12 December 2026',
      selectedLabel: async () => { throw Object.assign(new Error('cancelled'),
        { code: 'COLLECTION_CANCELLED' }); },
      monthButton: () => page.locator('button.day') }),
    error => error.code === 'COLLECTION_CANCELLED');

    await page.close();
    await assert.rejects(clickDateWithConfirmation({ page, isoDate: '2026-12-12',
      expectedLabel: 'departureDate 12 December 2026',
      selectedLabel: async () => null,
      monthButton: () => page.locator('button.day'), clickTimeoutMs: 250 }),
    error => error.code !== 'FORM_UNCONFIRMED' && /closed/i.test(error.message));
  } finally { await browser.close(); }
});
