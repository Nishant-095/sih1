// The booking page includes hidden account/GST fields before the search form.
// The two visible text inputs are the actual route controls.
function routeInputs(page) {
  return page.locator('input[type="text"]:visible');
}

async function requireRouteInputs(page) {
  const inputs = routeInputs(page);
  const count = await inputs.count();
  if (count !== 2) throw Object.assign(
    new Error(`Expected exactly two visible route airport inputs; found ${count}`),
    { code: 'SITE_INCOMPLETE' });
  return inputs;
}

export async function waitForSearchForm(page, { timeout = 15000,
  retry = () => page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }),
  checkAccess = () => {} } = {}) {
  // A successful document response can still be an unhydrated application shell.
  // Retry that initial load once, before filling or submitting any search.
  for (let attempt = 0; attempt < 2; attempt++) {
    await checkAccess();
    try {
      await page.waitForFunction(() => [...document.querySelectorAll('input[type="text"]')]
        .filter(input => input.getClientRects().length && getComputedStyle(input).visibility !== 'hidden').length === 2,
      null, { timeout });
      await checkAccess();
      return;
    } catch (error) {
      await checkAccess();
      if (attempt) throw Object.assign(new Error('SpiceJet search form did not finish loading'),
        { code: 'SITE_INCOMPLETE', cause: error });
    }
    await retry();
  }
}

export async function selectAirport(page, index, code) {
  if (![0, 1].includes(index)) throw new RangeError('Airport index must be 0 or 1');
  const inputs = await requireRouteInputs(page);
  const input = inputs.nth(index);
  const confirmed = async () => (await input.inputValue()).includes(`(${code})`);
  if (await confirmed()) return;
  await input.click({ timeout: 15000 });
  await input.fill(code);
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await confirmed()) return;
    const options = page.getByText(code, { exact: true }).filter({ visible: true });
    const count = await options.count();
    if (count > 1) throw new Error(`Airport ${code} has ambiguous visible choices`);
    if (count === 1) {
      await options.locator('xpath=ancestor-or-self::*[@data-focusable="true"][1]').click({ timeout: 10000 });
      await page.waitForFunction(({ index, code }) => [...document.querySelectorAll('input[type="text"]')]
        .filter(node => node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden')[index]
        ?.value.includes(`(${code})`), { index, code }, { timeout: 10000 });
      return;
    }
    await page.waitForTimeout(150);
  }
  throw new Error(`Airport ${code} was not confirmed`);
}

// Modify Search is the results-page control observed in saved SpiceJet pages.
export async function openModifySearch(page) {
  const edit = page.getByText('Modify Search', { exact:true }).filter({visible:true});
  if (await edit.count() !== 1) throw Object.assign(new Error('SpiceJet results Modify Search control is missing or ambiguous'), {code:'ROUTE_EDIT_UNAVAILABLE'});
  await edit.locator('xpath=ancestor-or-self::*[@data-focusable="true"][1]').click({timeout:10000});
  await page.waitForFunction(() => [...document.querySelectorAll('input[type="text"]')]
    .filter(input => input.getClientRects().length && getComputedStyle(input).visibility !== 'hidden').length === 2,
  null, { timeout:15000 });
}

export async function confirmRoute(page, query) {
  const inputs = await requireRouteInputs(page);
  for (const [i,code] of [query.origin,query.destination].entries()) {
    const value = await inputs.nth(i).inputValue();
    if (!value.includes(`(${code})`)) throw Object.assign(new Error(`Modify Search changed the requested route: expected ${code}`), {code:'SEARCH_UNVERIFIED'});
  }
}

export async function selectTravelDate(page, travelDate, now = new Date()) {
  const current = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit'}).formatToParts(now);
  const year = Number(current.find(x=>x.type==='year').value), month=Number(current.find(x=>x.type==='month').value);
  const [targetYear,targetMonth,targetDay] = travelDate.split('-').map(Number);
  const monthIndex=(targetYear-year)*12+targetMonth-month;
  if (monthIndex<0) throw new Error('Date is outside the calendar');
  const day=page.locator(`[data-testid$="-calendar-day-${targetDay}"]`).nth(monthIndex);
  if (!await day.isVisible()) await page.getByText('Departure Date',{exact:true}).filter({visible:true}).first().click();
  await day.click({timeout:10000});
  const expected=new Intl.DateTimeFormat('en-GB',{timeZone:'UTC',day:'numeric',month:'short',year:'numeric'}).format(new Date(`${travelDate}T00:00:00Z`));
  const label=page.getByTestId('departure-date-dropdown-label-test-id').filter({visible:true});
  if (await label.count()!==1 || !(await label.innerText()).includes(expected)) throw new Error('Selected date did not match the requested date');
}

export async function submitSearch(page, editing) {
  const home=page.getByTestId('home-page-flight-cta').filter({visible:true});
  if (await home.count()===1) return home.click({timeout:10000});
  if (editing) {
    const button=page.getByText(/^(?:Search|Search Flights)$/,{exact:true}).filter({visible:true});
    if (await button.count()===1) return button.locator('xpath=ancestor-or-self::*[@data-focusable="true"][1]').click({timeout:10000});
  }
  throw Object.assign(new Error('SpiceJet search submit control is missing or ambiguous'),{code:'ROUTE_EDIT_UNAVAILABLE'});
}
