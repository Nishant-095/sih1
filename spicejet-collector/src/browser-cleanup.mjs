// Close the browser before releasing its isolated virtual display. This order
// is shared by normal completion, handled cancellation, and failure cleanup.
export async function closeBrowserThenDisplay({ browserSession, browser, display }) {
  let browserClosed = !browserSession && !browser;
  let browserCloseError = null;
  try {
    if (browserSession) await browserSession.close();
    else if (browser) await browser.close();
    browserClosed = true;
  } catch (error) {
    browserCloseError = error?.message || String(error);
  }

  let displayClosed = !display;
  let displayCloseError = null;
  try {
    if (display) await display.close();
    displayClosed = true;
  } catch (error) {
    displayCloseError = error?.message || String(error);
  }

  return { browserClosed, browserCloseError, displayClosed, displayCloseError };
}
