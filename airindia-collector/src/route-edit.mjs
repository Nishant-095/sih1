// Captured Air India Flight Selection markup exposes the hydrated
// #ai-pb-modifyTripButton control with the accessible name "Modify".
const EDIT_BUTTONS = [/^modify$/i, /^modify flight$/i, /^modify search$/i, /^edit search$/i, /^edit flight$/i];

// Air India's results page keeps the booking widget collapsed behind an edit
// control. Open it in place, then require a visible widget before editing dates.
export async function openResultsEdit(page, { timeoutMs = 12000 } = {}) {
  const widgets = page.locator('.ai-booking-widget').filter({ visible: true });
  const isEditable = async widget => {
    const search = widget.getByRole('button', { name: 'Search', exact: true }).filter({ visible: true });
    return await search.count() > 0;
  };
  for (let i = 0; i < await widgets.count(); i++) {
    const widget = widgets.nth(i);
    if (await isEditable(widget)) return widget;
  }
  let control = page.locator('button#ai-pb-modifyTripButton').filter({ visible: true }).first();
  if (!await control.count()) control = null;
  for (const name of EDIT_BUTTONS) {
    const candidate = page.getByRole('button', { name }).filter({ visible: true }).first();
    if (await candidate.count()) { control = candidate; break; }
  }
  if (!control) throw Object.assign(new Error('Air India results page did not expose its flight-edit control'),
    { code: 'RESULTS_EDIT_UNAVAILABLE' });
  await control.click({ timeout: 10000 });
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const visible = page.locator('.ai-booking-widget').filter({ visible: true });
    for (let i = 0; i < await visible.count(); i++) {
      const widget = visible.nth(i);
      if (await isEditable(widget)) return widget;
    }
    await page.waitForTimeout(100);
  }
  throw Object.assign(new Error('Air India results page edit did not reveal a booking widget'),
    { code: 'RESULTS_EDIT_UNAVAILABLE' });
}
