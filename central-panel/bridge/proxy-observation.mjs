import fs from 'node:fs/promises';
import path from 'node:path';
import { isIP } from 'node:net';

function canonicalIp(value) {
  if (isIP(value) === 4) return value;
  if (isIP(value) !== 6) return null;
  let text = value.toLowerCase();
  const dotted = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const octets = dotted[1].split('.').map(Number);
    text = text.slice(0, -dotted[1].length) +
      `${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const [left, right = ''] = text.split('::');
  const before = left ? left.split(':') : [];
  const after = right ? right.split(':') : [];
  const groups = text.includes('::') ? [...before, ...Array(8 - before.length - after.length).fill('0'), ...after] : before;
  if (groups.length !== 8) return null;
  return groups.map(group => parseInt(group || '0', 16).toString(16)).join(':');
}

function configuredRelay(env) {
  const value = env.AIRFARE_CHROME_PROXY_SERVER;
  if (!value) return null;
  let url;
  try { url = new URL(value); } catch { throw new Error('Invalid local browser proxy'); }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw new Error('Invalid local browser proxy');
  return url.origin;
}

export function profileForRoute(profile, env = process.env) {
  if (!configuredRelay(env) || !env.AIRFARE_ROUTE_ID) return profile;
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(env.AIRFARE_ROUTE_ID)) throw new Error('Invalid proxy route id');
  if (path.basename(profile) === env.AIRFARE_ROUTE_ID &&
      path.basename(path.dirname(profile)) === 'proxy-routes') return profile;
  return path.join(profile, 'proxy-routes', env.AIRFARE_ROUTE_ID);
}

export function browserProxyArgs(env = process.env) {
  const relay = configuredRelay(env);
  return relay ? [`--proxy-server=${relay}`, '--proxy-bypass-list=<-loopback>'] : [];
}

export function browserProxyContextOptions(env = process.env) {
  const relay = configuredRelay(env);
  return relay ? { proxy: { server: relay } } : {};
}

async function readExitIp(page) {
  const checks = [
    ['ipify', 'https://api.ipify.org?format=json', body => JSON.parse(body).ip],
    ['cloudflare', 'https://www.cloudflare.com/cdn-cgi/trace', body => body.split(/\r?\n/).find(line => line.startsWith('ip='))?.slice(3)]
  ];
  const failures = [];
  for (const [provider, url, parse] of checks) {
    try {
      const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 10000 });
      if (response?.status() !== 200) {
        failures.push(`${provider}: HTTP ${Number.isInteger(response?.status()) ? response.status() : 'NO_RESPONSE'}`);
        continue;
      }
      const ip = parse(await page.locator('body').innerText({ timeout: 3000 }));
      if (typeof ip === 'string' && isIP(ip)) return ip;
      failures.push(`${provider}: INVALID_IP_RESPONSE`);
    } catch (error) {
      const message = String(error?.message || '');
      const netError = message.match(/net::(ERR_[A-Z0-9_]+)/)?.[1];
      const category = netError ? `Chromium net::${netError}` :
        error?.name === 'TimeoutError' || /\btimeout\b|timed out/i.test(message) ? 'TIMEOUT' : 'BROWSER_ERROR';
      failures.push(`${provider}: ${category}`);
    }
  }
  throw Object.assign(new Error(`The browser could not verify a working proxy exit; airline search was not submitted (${failures.join('; ')})`),
    { code: 'PROXY_CONNECTION_FAILED' });
}

export async function verifyBrowserProxy(context, env = process.env) {
  if (!configuredRelay(env)) return null;
  const routeId = env.AIRFARE_ROUTE_ID;
  const filename = env.AIRFARE_ROUTE_EVIDENCE_FILE;
  if (!routeId || !/^[A-Za-z0-9_-]{1,32}$/.test(routeId) || !filename)
    throw Object.assign(new Error('Proxy route evidence is not configured'), { code: 'PROXY_CONNECTION_FAILED' });
  const idle = context.pages?.().find(page => !page.isClosed() && ['', 'about:blank'].includes(page.url()));
  const page = idle || await context.newPage();
  try {
    const ip = await readExitIp(page);
    const expected = env.AIRFARE_ROUTE_EXPECTED_IP;
    if (expected && (canonicalIp(expected) === null || canonicalIp(expected) !== canonicalIp(ip)))
      throw Object.assign(new Error('The browser proxy exit did not match the configured route'),
        { code: 'PROXY_EXIT_CHANGED' });
    const evidence = { route_id: routeId, mode: 'proxy', verified_exit_ip: ip,
      verified_at: new Date().toISOString(), egress_verified: true };
    await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
    const temp = `${filename}.${process.pid}.tmp`;
    await fs.writeFile(temp, JSON.stringify(evidence), { mode: 0o600 });
    await fs.rename(temp, filename);
    return evidence;
  } catch (error) {
    if (error?.code === 'PROXY_CONNECTION_FAILED' || error?.code === 'PROXY_EXIT_CHANGED') throw error;
    throw Object.assign(new Error('The browser could not verify a working proxy exit; airline search was not submitted'),
      { code: 'PROXY_CONNECTION_FAILED' });
  } finally { if (!idle) await page.close().catch(() => {}); }
}
