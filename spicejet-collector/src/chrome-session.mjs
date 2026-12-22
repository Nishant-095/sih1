import fs from 'node:fs/promises';
import {spawn} from 'node:child_process';
import net from 'node:net';
import {chromium,firefox} from 'playwright';
import {chromeExecutable} from './browser-path.mjs';
import {prepareSearchProfile} from './browser-tabs.mjs';
import {resolveUserAgentProfile} from './user-agent-profile.mjs';
import {assertVirtualDisplayEnv, backgroundDisplay} from './background-display.mjs';
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function withDeadline(operation,ms,label) {
 let timer;
 try{return await Promise.race([operation,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(label+' timed out')),ms);})]);}
 finally{clearTimeout(timer);}
}
export async function launchBrowser(profile, options) {
  let virtualDisplay = null;
  const proxy = process.env.AIRFARE_CHROME_PROXY_SERVER ?
    await import('../../central-panel/bridge/proxy-observation.mjs') : null;
  profile = proxy?.profileForRoute(profile) || profile;
  if (options.browser === 'chrome') await prepareSearchProfile(profile);
  const browserExecutable = () => chromeExecutable({ chromiumExecutable: chromium.executablePath() });
  const userAgentProfile = options.userAgentProfile === 'chrome-compatible' ?
    await resolveUserAgentProfile(browserExecutable()) : null;
  if (options.mode === 'background') {
    virtualDisplay = await backgroundDisplay({ env: options.browserEnv || process.env, prefix: options.displayPrefix || 'SPICEJET' });
    try {
      assertVirtualDisplayEnv(virtualDisplay.env);
      await options.onVirtualDisplay?.({ display: virtualDisplay.display, pid: virtualDisplay.pid,
        env: virtualDisplay.env, evidence: virtualDisplay.evidence, close: virtualDisplay.close });
    } catch (error) { await virtualDisplay.close().catch(() => {}); throw error; }
  }
  const browserEnv = virtualDisplay?.env || options.browserEnv;
  const externalChrome = options.browser === 'chrome' && !options.proxy &&
    (options.mode === 'headed' || options.browserLauncher === 'cdp');
  // Reuse the ordinary Chrome + local CDP transport already used by the
  // Air India collector. Browser sessions stay dedicated to this source.
  if (!externalChrome) {
    const engine = options.browser === 'firefox' ? firefox : chromium;
    let context;
    try { context = await engine.launchPersistentContext(profile, {
      ...(userAgentProfile ? { userAgent: userAgentProfile.userAgent } : {}),
      ...(options.browser === 'chrome' ? { executablePath: browserExecutable() } : {}),
      headless: options.mode === 'headless', viewport: { width: 1440, height: 900 },
      ...(options.browser === 'chrome' ? { args: [...(proxy?.browserProxyArgs() || []), '--disable-setuid-sandbox', ...(options.mode === 'background' ? ['--ozone-platform=x11'] : []), ...(options.disableHttp2 ? ['--disable-http2'] : [])] } : {}),
      ...(browserEnv ? { env: browserEnv } : {}),
      ...(options.proxy ? { proxy: options.proxy } : {})
    }); } catch (error) { await virtualDisplay?.close().catch(() => {}); throw error; }
    try { await proxy?.verifyBrowserProxy(context); } catch (error) { await context.close(); await virtualDisplay?.close().catch(() => {}); throw error; }
    let closing;
    const displaySession = virtualDisplay ? { display: virtualDisplay.display, pid: virtualDisplay.pid, env: virtualDisplay.env, evidence: virtualDisplay.evidence, close: virtualDisplay.close } : null;
    return { context, profile, userAgentProfile, virtualDisplay: displaySession,
      close: () => closing ??= (async () => { try { await context.close(); } finally { await virtualDisplay?.close().catch(() => {}); } })() };
  }
  let port;
  try { port = await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const value = server.address().port;
      server.close(() => resolve(value));
    });
  }); } catch (error) { await virtualDisplay?.close().catch(() => {}); throw error; }
  let chrome;
  try { chrome = spawn(browserExecutable(), [
    ...(proxy?.browserProxyArgs() || []),
    `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1', '--no-first-run', '--no-default-browser-check',
    ...(options.mode === 'headless' ? ['--disable-setuid-sandbox'] : ['--no-sandbox']),
    '--window-size=1440,900', ...(options.mode === 'headless' ? ['--headless'] : []),
    ...(options.mode === 'background' ? ['--ozone-platform=x11'] : []),
    ...(userAgentProfile ? [`--user-agent=${userAgentProfile.userAgent}`] : []), ...(options.disableHttp2 ? ['--disable-http2'] : []), 'about:blank'
  ], { stdio: 'ignore', ...(browserEnv ? { env: browserEnv } : {}) }); }
  catch (error) { await virtualDisplay?.close().catch(() => {}); throw error; }
  let launchError;
  chrome.on('error', error => { launchError = error; });
  const running = () => chrome.exitCode === null && chrome.signalCode === null;
  const exitCleanup = () => { if (running()) chrome.kill('SIGTERM'); };
  const stopChrome = async (graceful = false) => {
    if (!running()) return;
    // Browser.close initiates shutdown before the cookie store is flushed.
    // Give the actual Chrome process time to exit before forcing its launcher.
    if (graceful) {
      await new Promise(resolve => {
        let timer;
        const done = () => {clearTimeout(timer); chrome.off('exit', done); resolve();};
        chrome.once('exit', done);timer = setTimeout(done, 3000);
      });
      if (!running()) return;
    }
    await new Promise(resolve => {
      let timer;
      const exited = () => { clearTimeout(timer); resolve(); };
      chrome.once('exit', exited);
      chrome.kill('SIGTERM');
      timer = setTimeout(() => {
        if (running()) chrome.kill('SIGKILL');
        chrome.off('exit', exited); resolve();
      }, 3000);
    });
  };
  let closeSession = stopChrome;
  const sigterm = async () => { await closeSession(); process.exit(143); };
  const sigint = async () => { await closeSession(); process.exit(130); };
  process.once('exit', exitCleanup);
  process.once('SIGTERM', sigterm);
  process.once('SIGINT', sigint);
  const detachCleanup = () => {
    process.off('exit', exitCleanup); process.off('SIGTERM', sigterm); process.off('SIGINT', sigint);
  };
  try {
    const deadline = Date.now() + 20000;
    let browser;
    while (Date.now() < deadline) {
      if (launchError) throw launchError;
      if (!running()) throw new Error(`Chrome exited with code ${chrome.exitCode}, signal ${chrome.signalCode}`);
      try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 1000 }); break; }
      catch { await sleep(250); }
    }
    const context = browser?.contexts()[0];
    if (!context) throw new Error('Ordinary Chrome did not provide its dedicated persistent context.');
    await proxy?.verifyBrowserProxy(context);
    let processEvidence = { pid: chrome.pid, evidenceSource: null, observedHeadlessArgument: null };
    if (process.platform === 'linux') {
      const commandLine = await fs.readFile(`/proc/${chrome.pid}/cmdline`, 'utf8').catch(() => null);
      if (commandLine) processEvidence = { pid: chrome.pid, evidenceSource: 'linux-proc-cmdline',
        observedHeadlessArgument: commandLine.split(/[\0\s]+/).find(argument => /^--headless(?:=|$)/.test(argument)) || null };
    }
    let closing;
    const closeBrowser = async () => {
      try {
        await withDeadline((async () => {
          const session = await browser.newBrowserCDPSession();
          await session.send('Browser.close');
        })(), 3000, 'Close owned browser window').catch(() => {});
      } finally {
        await withDeadline(browser.close(), 5000, 'Disconnect ordinary Chrome').catch(() => {});
        await stopChrome(true); detachCleanup();
      }
    };
    closeSession = () => closing ??= (async () => {
      try { await closeBrowser(); }
      finally { await virtualDisplay?.close().catch(() => {}); }
    })();
    const displaySession = virtualDisplay ? { display: virtualDisplay.display, pid: virtualDisplay.pid,
      env: virtualDisplay.env, evidence: virtualDisplay.evidence, close: virtualDisplay.close } : null;
    return { context, profile, userAgentProfile, processEvidence, virtualDisplay: displaySession, close: closeSession };
  } catch (error) { await stopChrome(); detachCleanup(); await virtualDisplay?.close().catch(() => {}); throw error; }
}
