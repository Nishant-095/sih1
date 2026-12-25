const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function flightSubmitButton(page) {
  const dialog = page.getByRole('dialog', { name: 'Modify Flight', exact: true })
    .filter({ visible: true });
  if (await dialog.count()) return dialog.getByRole('button', { name: 'Modify', exact: true });
  return page.getByRole('button', { name: 'Search', exact: true });
}

export async function openRouteEdit(page, { timeoutMs = 20000 } = {}) {
  const modify = page.getByRole('button', { name: 'Modify Flight' });
  await modify.waitFor({ state: 'visible', timeout: 10000 });
  await modify.click({ timeout: 10000 });
  const end = Date.now() + timeoutMs;
  // On IndiGo's SRP, the editable form is a labelled dialog. The separate
  // `[data-component="mf-booking-widget-v2"]` container keeps the accessible
  // label "Booking Widget" but is not a main landmark and can remain empty.
  const dialog = page.getByRole('dialog', { name: 'Modify Flight', exact: true });
  await dialog.waitFor({ state: 'visible', timeout: timeoutMs });
  while (Date.now() < end) {
    if (await dialog.getByRole('button', { name: /^sourceCity/ }).filter({ visible: true }).count()) return;
    await sleep(100);
  }
  throw Object.assign(new Error('Modify Flight did not reveal the booking widget'),
    { code: 'BOOKING_WIDGET_UNAVAILABLE' });
}

export async function freshResultsMatch(page, query, responseFares) {
  if (!page.url().includes('/book/flight-select.html')) return false;
  const target = new Date(`${query.travelDate}T12:00:00Z`);
  const expectedLabel = target.toLocaleString('en-GB',
    { weekday: 'short', day: '2-digit', month: 'short', timeZone: 'Asia/Kolkata' });
  const selectedDate = page.locator('.flight-date-carousel-container__item[aria-selected="true"]');
  const label = await selectedDate.getAttribute('aria-label').catch(() => null);
  let value = null;
  try { value = JSON.parse(await selectedDate.getAttribute('data-value')); } catch { /* unavailable */ }
  const expectedUtcDate = new Date(`${query.travelDate}T00:00:00+05:30`).toISOString();
  const normalize = text => String(text || '').replaceAll(',', '').replaceAll(/\s+/g, ' ').trim();
  if (!normalize(label).includes(normalize(expectedLabel)) || value?.d !== expectedUtcDate || !responseFares?.size) return false;
  const visibleKeys = await page.locator('[role="row"][data-journey-key]')
    .evaluateAll(rows => rows.map(row => row.getAttribute('data-journey-key'))).catch(() => []);
  return visibleKeys.some(key => responseFares.has(key));
}
