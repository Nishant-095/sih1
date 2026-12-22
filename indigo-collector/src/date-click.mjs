const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

async function waitForState(page, predicate, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await predicate();
    if (value) return value;
    await sleep(75);
  }
  return null;
}

const unconfirmed = (isoDate, detail) => Object.assign(
  new Error(`Departure date not confirmed as ${isoDate}${detail ? `: ${detail}` : ''}`),
  { code: 'FORM_UNCONFIRMED' });

function isDetached(error) {
  return /(?:detached from (?:the )?(?:DOM|document)|not attached to (?:the )?(?:DOM|document)|not connected)/i
    .test(error?.message || '');
}

function isTerminal(error) {
  return error?.code === 'COLLECTION_CANCELLED' ||
    error?.name === 'TargetClosedError' ||
    /(?:page|browser|context|target).*(?:closed|crashed)|(?:closed|crashed).*(?:page|browser|context|target)/i
      .test(error?.message || '');
}

async function isDisconnected(handle) {
  if (!handle) return false;
  try { return !await handle.evaluate(element => element.isConnected); }
  catch (error) {
    if (isTerminal(error)) throw error;
    return false;
  }
}

// Retry only when Playwright reports that the day node disappeared during the
// click. A normally completed click is never replayed; the exact selected label
// is the commit check for every path.
export async function clickDateWithConfirmation({ page, isoDate, expectedLabel,
  selectedLabel, monthButton, clickTimeoutMs = 2500, attempts = 3 }) {
  let detachDetail = '';
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (await selectedLabel() === expectedLabel) return;
    const target = monthButton();
    const clickedElement = await target.elementHandle({ timeout: clickTimeoutMs });
    try {
      let clickError = null;
      try { await target.click({ timeout: clickTimeoutMs }); }
      catch (error) { clickError = error; }

      if (isTerminal(clickError) || page.isClosed()) {
        if (clickError) throw clickError;
        throw Object.assign(new Error('Browser page closed during date selection'),
          { code: 'BROWSER_CLOSED' });
      }
      if (await selectedLabel() === expectedLabel) return;

      const detail = clickError?.message ||
        `selected label was ${await selectedLabel() || 'unavailable'}`;
      if (clickError && isTerminal(clickError)) throw clickError;
      const detached = isDetached(clickError) || await isDisconnected(clickedElement);
      if (!detached) throw unconfirmed(isoDate, detail);
      detachDetail = detail;
      if (attempt + 1 === attempts) break;
      await waitForState(page, async () => {
        if (page.isClosed()) throw Object.assign(
          new Error('Browser page closed while waiting for the date widget'),
          { code: 'BROWSER_CLOSED' });
        if (await selectedLabel() === expectedLabel) return 'selected';
        const replacement = monthButton();
        return await replacement.count().catch(error => {
          if (isTerminal(error)) throw error;
          return 0;
        }) && await replacement.isVisible().catch(error => {
          if (isTerminal(error)) throw error;
          return false;
        }) ? 'ready' : null;
      }, clickTimeoutMs);
      if (await selectedLabel() === expectedLabel) return;
    } finally {
      await clickedElement?.dispose().catch(() => {});
    }
  }
  throw unconfirmed(isoDate, detachDetail);
}
