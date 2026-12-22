import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { chromium } from 'playwright';
import { classifyResponse, validateSearch, classifyFailure } from './diagnostics.mjs';
import { parseAvailability, matchCards, parseCardHtml } from './parse.mjs';
import { chromeExecutable } from './browser-path.mjs';
import { selectAirport, waitForSearchForm, openModifySearch, selectTravelDate, confirmRoute, submitSearch } from './form.mjs';
import { launchBrowser as launchOrdinaryChrome } from './chrome-session.mjs';
import { newSearchPage } from './browser-tabs.mjs';
import { closeBrowserThenDisplay } from './browser-cleanup.mjs';

const isAvailability = url => { try { const u = new URL(url); return u.hostname === 'www.spicejet.com' && u.pathname === '/api/v3/search/availability'; } catch { return false; } };
const key = q => `${q.origin}:${q.destination}:${q.travelDate}`;
const saveResult = async (directory,result) => {
  const temporary=path.join(directory,'result.tmp');
  await fs.writeFile(temporary,JSON.stringify(result,null,2),{mode:0o600});
  await fs.rename(temporary,path.join(directory,'result.json'));
};
export async function collectRoute(searches, { mode = 'headless', output = path.resolve('runs'), minIntervalMs = 10000,
  profileRoot = path.resolve('.session', mode), signal, onEvent = event => console.log(JSON.stringify(event)),
  launch, wait = ms => new Promise(resolve => { const timer = setTimeout(done, ms); function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); } signal?.addEventListener('abort', done, { once: true }); if (signal?.aborted) done(); }) } = {}) {
  const queries = searches.map(q => validateSearch(typeof q === 'string' ? q : key(q))).sort((a,b) => a.travelDate.localeCompare(b.travelDate));
  if (!queries.length || queries.length > 54 || new Set(queries.map(key)).size !== queries.length || new Set(queries.map(q => `${q.origin}:${q.destination}`)).size !== 1) throw new Error('A route session requires unique dates for one route.');
  if (!['headless','headed','background'].includes(mode) || !Number.isFinite(minIntervalMs) || minIntervalMs < 0) throw new Error('Invalid session options');
  let browser, page, display, browserSession, result, directory, lastSubmittedAt = 0, reuseResults = false;
  let cancellationSignal = null, stopReason = null;
  const results = [];
  const source = crypto.createHash('sha256');
  for (const name of ['collect.mjs', 'session-collector.mjs', 'parse.mjs', 'diagnostics.mjs', 'verify.mjs', 'browser-path.mjs', 'form.mjs', 'background-display.mjs', 'chrome-session.mjs', 'browser-tabs.mjs', 'user-agent-profile.mjs', 'browser-cleanup.mjs']) source.update(await fs.readFile(new URL(name, import.meta.url)));
  const sourceFingerprint = source.digest('hex');
  let cleanupTail = Promise.resolve(), cleaned = false, cleanupState;
  const cleanup = () => cleanupTail = cleanupTail.then(async () => {
    if (!cleaned) { const ownsResources=Boolean(browserSession||browser||display); cleanupState = await closeBrowserThenDisplay({ browserSession, browser, display }); cleaned=ownsResources; }
    return cleanupState;
  });
  const onStop = () => { cancellationSignal = signal?.reason || 'USER_STOP'; void cleanup(); };
  signal?.addEventListener('abort', onStop, { once: true });
  const throwIfCancelled = async () => { if (signal?.aborted || cancellationSignal) throw Object.assign(new Error('Collection interrupted'), { code:'USER_STOP' }); };
  const stage = async name => {
    result.stage = name;
    const event = { at:new Date().toISOString(), event:'stage', stage:name, query:result.query };
    await fs.appendFile(path.join(directory, 'events.ndjson'), JSON.stringify(event) + '\n', {mode:0o600});
    await onEvent(event);
  };
  const runtime = {};
  try {
    for (const query of queries) {
      if (stopReason || signal?.aborted) {
        const skipped = { query, status:'skipped', fares:[], cause:{code:signal?.aborted?'USER_STOP':'BATCH_STOPPED', detail:`Not submitted after ${stopReason || 'USER_STOP'}`} };
        results.push(skipped); await onEvent({event:'search_complete', query, result:skipped}); continue;
      }
      const id = `${new Date().toISOString().replace(/[:.]/g,'-')}-${crypto.randomBytes(3).toString('hex')}`;
      directory = path.join(output, id); await fs.mkdir(directory, {recursive:true, mode:0o700});
      result = {id, query, startedAt:new Date().toISOString(), status:'failed', fares:[], cause:null, network:[], sourceFingerprint,
        browserMode:mode, nativeHeadless:mode==='headless', minIntervalMs, ...runtime};
      try {
        await throwIfCancelled();
        if (!page) {
          if (launch) {
            const session = await launch({mode, profileRoot});
            browser = session.browser; page = session.page; browserSession = session.browserSession; display = session.display;
            Object.assign(result, session.evidence || {}, {browserVersion:browser.version()});
          } else {
            const browserEnv = display ? display.env : { ...process.env };
            const proxy = process.env.AIRFARE_CHROME_PROXY_SERVER ?
              await import('../../central-panel/bridge/proxy-observation.mjs') : null;
            result.proxyConfigured = Boolean(proxy);
            const profile = proxy?.profileForRoute(profileRoot) ||
              profileRoot;
            if (display) { browserEnv.DISPLAY = display.display; delete browserEnv.WAYLAND_DISPLAY; }
            if (result.browserMode === 'headless' || result.browserMode === 'background') {
              browserSession = await launchOrdinaryChrome(profile, {
                browser:'chrome', mode:result.browserMode,
                ...(result.browserMode === 'headless' ? { browserLauncher:'cdp', userAgentProfile:'chrome-compatible' } : { displayPrefix:'SPICEJET', onVirtualDisplay: value => {
                  display = value; result.browserDisplay = 'virtual'; result.virtualDisplay = value.evidence;
                  result.virtualDisplayEvidence = value.evidence; result.nativeHeadless = false;
                } })
              });
              browser = browserSession.context.browser();
              result.browserProcess = browserSession.processEvidence;
              result.browserProfile = browserSession.profile;
              if (browserSession.virtualDisplay) display = browserSession.virtualDisplay;
            } else browser = await chromium.launch({ headless: false,
              executablePath: chromeExecutable(), env: browserEnv,
              args: [...(proxy?.browserProxyArgs() || []), '--disable-setuid-sandbox', ...(display ? ['--ozone-platform=x11'] : [])] });
            await throwIfCancelled();
            result.browserDisplay = display ? 'virtual' : result.browserMode === 'headless' ? 'headless' : 'desktop';
            result.virtualDisplay = display?.evidence || null;
            result.virtualDisplayEvidence = display?.evidence || null;
            result.nativeHeadless = result.browserMode === 'headless';
            result.browserVersion = browser.version();
            page = browserSession ? await newSearchPage(browserSession.context) :
              await browser.newPage({ viewport: { width: 1440, height: 900 } });
            if (!browserSession) await proxy?.verifyBrowserProxy(page.context());
          }
          await throwIfCancelled();
          for (const name of ['proxyConfigured','browserProcess','browserProfile','browserDisplay','virtualDisplay','virtualDisplayEvidence','nativeHeadless','browserVersion']) if (result[name] !== undefined) runtime[name] = result[name];
          page.on('response', response => { const denial = classifyResponse(response.url(), response.status()); if (denial && result.network.length < 100) result.network.push(denial); });
          await stage('browser_ready');
        }
        const checkHome = home => {
          if ([401, 403, 429].includes(home?.status())) throw Object.assign(new Error(`SpiceJet homepage returned HTTP ${home.status()}`), { code: ({401:'SESSION_INVALID',403:'ACCESS_DENIED',429:'RATE_LIMITED'})[home.status()] });
          if ([500, 502, 503, 504].includes(home?.status())) throw Object.assign(new Error(`SpiceJet homepage returned HTTP ${home.status()}`), { code:'SITE_UNAVAILABLE' });
        };
        const checkAccess = () => {
          if (result.network.length) throw Object.assign(new Error(result.network[0].detail), { code: result.network[0].code });
        };
        if (!reuseResults) {
          checkHome(await page.goto('https://www.spicejet.com/', { waitUntil: 'domcontentloaded', timeout: 60000 }));
          await stage('homepage_loaded');
          await waitForSearchForm(page, { checkAccess, retry: async () => {
            checkHome(await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }));
            await stage('homepage_reloaded');
          } });
          await selectAirport(page, 0, query.origin);
          await selectAirport(page, 1, query.destination);
        } else {
          await openModifySearch(page);
          await stage('route_edit_opened');
          await confirmRoute(page, query);
        }
        await selectTravelDate(page, query.travelDate);
        await confirmRoute(page, query);
        await stage('form_confirmed');
        const remaining = Math.max(0, lastSubmittedAt + minIntervalMs - Date.now());
        if (remaining) { await stage('search_pacing'); await wait(remaining); await throwIfCancelled(); }
        const requests = new Set();
        const onRequest = request => { if (isAvailability(request.url())) { requests.add(request); lastSubmittedAt=Date.now(); result.submittedAt=new Date(lastSubmittedAt).toISOString(); } };
        page.on('request', onRequest);
        const searchResponse = page.waitForResponse(r => {
          const u = new URL(r.url());
          return u.hostname === 'www.spicejet.com' && u.pathname === '/api/v3/search/availability' && requests.has(r.request());
        // The airline gateway returns its own timeout after about 60 seconds.
        // Allow navigation/request startup time so that HTTP 504 is classified as
        // SITE_UNAVAILABLE rather than losing the response to our earlier timeout.
        }, { timeout: 75000 }).catch(() => null);
        await throwIfCancelled();
        await submitSearch(page, reuseResults);
        await stage('search_submitted');
        const response = await searchResponse;
        page.off('request', onRequest);
        if (!response) throw Object.assign(new Error('No availability response arrived'), { code: 'SITE_NETWORK_FAILURE' });
        if (response.status() !== 200) throw Object.assign(new Error(`Availability endpoint returned HTTP ${response.status()}`),
          { code: [500, 502, 503, 504].includes(response.status()) ? 'SITE_UNAVAILABLE' : 'SEARCH_UNVERIFIED' });
        const raw = await response.text();
        await fs.writeFile(path.join(directory, 'availability.json'), raw, { mode: 0o600 });
        const journeys = parseAvailability(JSON.parse(raw), query);
        if (!journeys.length) {
          await page.getByText('Unfortunately, there are no flights available.', { exact: true }).waitFor({ timeout: 45000 });
          await page.getByText('Please search again with a different date.', { exact: true }).waitFor({ timeout: 5000 });
          await page.getByText('Search again', { exact: true }).locator('..').click({ trial: true, timeout: 45000 });
          if (await page.locator('[data-testid^="spicesaver-flight-select-radio-button-"]').count()) throw new Error('Empty response conflicts with displayed flight cards');
          await fs.writeFile(path.join(directory, 'results.html'), await page.content(), { mode: 0o600 });
          await fs.writeFile(path.join(directory, 'cards.json'), '[]', { mode: 0o600 });
          await page.screenshot({ path: path.join(directory, 'results.png'), fullPage: true, timeout: 15000 });
          result.status = 'empty'; result.evidenceVerified = true;
        } else {
          const firstCard = page.locator('[data-testid^="spicesaver-flight-select-radio-button-"]').first();
          await firstCard.waitFor({ timeout: 45000 });
          // Trial interaction waits for booking overlays to clear without selecting a fare.
          await firstCard.click({ trial: true, timeout: 45000 });
          await page.mouse.move(0, 0);
          const rawCards = await page.locator('[data-testid^="spicesaver-flight-select-radio-button-"]').evaluateAll(nodes => nodes.map(node => {
            let row = node;
            for (let i = 0; i < 6; i++) row = row.parentElement;
            const text = row.innerText;
            const times = [...text.matchAll(/\b\d{2}:\d{2}\b/g)].map(m => m[0]);
            const airports = [...text.matchAll(/\b[A-Z]{3}\b/g)].map(m => m[0]);
            const flights = [...text.matchAll(/\bSG\s*\d{2,4}\b/g)].map(m => m[0].replace(/\s+/, ' '));
            const prices = [...text.matchAll(/₹\s*([\d,]+)/g)].map(m => Number(m[1].replaceAll(',', '')));
            return { text, html: row.outerHTML, flight: flights.join(' + '), origin: airports[0], destination: airports[1], departureTime: times[0], arrivalTime: times[1], prices };
          }));
          const cards = rawCards.map(card => ({ ...card, ...parseCardHtml(card.html) }));
          await fs.writeFile(path.join(directory, 'availability.json'), raw, { mode: 0o600 });
          await fs.writeFile(path.join(directory, 'results.html'), await page.content(), { mode: 0o600 });
          await fs.writeFile(path.join(directory, 'cards.json'), JSON.stringify(cards, null, 2), { mode: 0o600 });
          await page.screenshot({ path: path.join(directory, 'results.png'), fullPage: true, timeout: 15000 });
          const matched = matchCards(journeys, cards);
          result.fares = matched;
          result.status = 'ok';
          result.evidenceVerified = true;
        }
        result.evidence = {};
        for (const name of ['availability.json', 'results.html', 'cards.json', 'results.png'])
          result.evidence[name] = crypto.createHash('sha256').update(await fs.readFile(path.join(directory, name))).digest('hex');
        await stage('evidence_verified');
        reuseResults = true;
      } catch (error) {
        if (signal?.aborted || cancellationSignal || error.code === 'USER_STOP') { result.status='interrupted'; result.cause={code:'USER_STOP',detail:'Collection interrupted'}; }
        else Object.assign(result, classifyFailure(error, result.network));
        stopReason = result.cause?.code || 'SEARCH_UNVERIFIED';
        reuseResults = false;
      } finally {
        if (signal?.aborted && ['ok','empty'].includes(result.status)) { result.status='interrupted';result.fares=[];result.evidenceVerified=false;result.cause={code:'USER_STOP'};stopReason='USER_STOP'; }
        if (page && !['ok','empty'].includes(result.status)) {
          await fs.writeFile(path.join(directory,'failure.html'),await page.content().catch(()=>''),{mode:0o600}).catch(()=>{});
          await page.screenshot({path:path.join(directory,'failure.png'),fullPage:true,timeout:10000}).catch(()=>{});
        }
        result.finishedAt=new Date().toISOString(); result.runRoot=directory;
        await saveResult(directory,result);
      }
      results.push(result);
      await onEvent({event:'search_complete',query,run:result.id,evidence:directory,result});
    }
  } finally {
    const browserCleanup = await cleanup();
    signal?.removeEventListener('abort',onStop);
    for (const item of results.filter(r=>r.runRoot)) { item.browserCleanup=browserCleanup; await saveResult(item.runRoot,item); }
  }
  return {status:signal?.aborted?'cancelled':stopReason?(['ACCESS_DENIED','RATE_LIMITED','SESSION_INVALID','CAPTCHA'].includes(stopReason)?'blocked':'partial'):'complete',stopReason,results};
}
