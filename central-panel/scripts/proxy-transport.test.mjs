import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { startProxyRelay } from '../bridge/proxy-relay.mjs';
import { browserProxyArgs, browserProxyContextOptions, profileForRoute, verifyBrowserProxy } from '../bridge/proxy-observation.mjs';

test('proxy launch arguments and profiles are restricted to the local relay and route id', () => {
  const env = { AIRFARE_CHROME_PROXY_SERVER: 'http://127.0.0.1:49123', AIRFARE_ROUTE_ID: 'proxy_2' };
  assert.deepEqual(browserProxyArgs(env), ['--proxy-server=http://127.0.0.1:49123', '--proxy-bypass-list=<-loopback>']);
  assert.deepEqual(browserProxyContextOptions(env), { proxy: { server: 'http://127.0.0.1:49123' } });
  assert.equal(profileForRoute('/tmp/profile', env), path.join('/tmp/profile', 'proxy-routes', 'proxy_2'));
  assert.throws(() => browserProxyArgs({ ...env, AIRFARE_CHROME_PROXY_SERVER: 'http://example.test:49123' }), /Invalid local browser proxy/);
  assert.throws(() => profileForRoute('/tmp/profile', { ...env, AIRFARE_ROUTE_ID: '../escape' }), /Invalid proxy route id/);
});

test('all five collector launches bind the browser to the relay and verify exit before airline work', async () => {
  const cases = [
    ['airindia-collector/src/collect.mjs', 'proxy?.browserProxyArgs()', 'proxy.browserProxyContextOptions()', 'proxy?.verifyBrowserProxy(context)', 'return { context'],
    ['airindia-express-collector/src/collect.mjs', 'proxy?.browserProxyArgs()', 'proxy.browserProxyContextOptions()', 'proxy?.verifyBrowserProxy(context)', 'return { context'],
    ['akasa-collector/src/collect.mjs', 'proxy?.browserProxyArgs()', null, 'proxy?.verifyBrowserProxy(context)', 'return {context'],
    ['spicejet-collector/src/session-collector.mjs', 'proxy?.browserProxyArgs()', null, 'proxy?.verifyBrowserProxy(page.context())', "page.goto('https://www.spicejet.com/'"],
    ['indigo-collector/src/collect.mjs', null, null, 'routeProxy.verifyBrowserProxy(context)', 'page.goto(HOME']
  ];
  for (const [filename, args, contextOptions, check, boundary] of cases) {
    const source = await fs.readFile(new URL(`../../${filename}`, import.meta.url), 'utf8');
    assert.ok(source.includes('AIRFARE_CHROME_PROXY_SERVER'), `${filename} enables the managed relay dynamically`);
    if (args) assert.ok(source.includes(args), `${filename} passes the local relay to native Chrome`);
    if (contextOptions) assert.ok(source.includes(contextOptions), `${filename} binds Playwright contexts to the local relay`);
    const verified = source.indexOf(check);
    const next = source.indexOf(boundary);
    assert.ok(verified >= 0 && next > verified, `${filename} verifies relay egress before its next collection step`);
  }
  const indigoChrome = await fs.readFile(new URL('../../indigo-collector/src/chrome-session.mjs', import.meta.url), 'utf8');
  assert.ok(indigoChrome.includes('profileForRoute(profile)'));
  assert.ok(indigoChrome.includes("...(proxy ? [`--proxy-server=${proxy}`] : [])"));
});

test('proxy verification records a browser-observed exit before collection', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'proxy-observation-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'route.json');
  let navigations = 0;
  const page = { isClosed: () => false, url: () => 'about:blank', close: async () => {},
    goto: async () => { navigations++; return { status: () => 200 }; },
    locator: () => ({ innerText: async () => '{"ip":"203.0.113.7"}' }) };
  const context = { pages: () => [page], newPage: async () => page };
  const proof = await verifyBrowserProxy(context, { AIRFARE_CHROME_PROXY_SERVER: 'http://127.0.0.1:49123',
    AIRFARE_ROUTE_ID: 'route_a', AIRFARE_ROUTE_EVIDENCE_FILE: filename });
  assert.equal(navigations, 1);
  assert.equal(proof.egress_verified, true);
  assert.equal(proof.verified_exit_ip, '203.0.113.7');
  assert.deepEqual(JSON.parse(await fs.readFile(filename, 'utf8')), proof);
  assert.equal((await fs.stat(filename)).mode & 0o777, 0o600);
});

test('proxy verification fails closed without writing route proof', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'proxy-observation-failed-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'route.json');
  let closed = false;
  const page = { isClosed: () => false, url: () => 'about:blank', close: async () => { closed = true; },
    goto: async () => { throw new Error('offline'); }, locator: () => ({ innerText: async () => '' }) };
  const context = { pages: () => [], newPage: async () => page };
  await assert.rejects(verifyBrowserProxy(context, { AIRFARE_CHROME_PROXY_SERVER: 'http://127.0.0.1:49123',
    AIRFARE_ROUTE_ID: 'route_a', AIRFARE_ROUTE_EVIDENCE_FILE: filename }), { code: 'PROXY_CONNECTION_FAILED' });
  assert.equal(closed, true);
  await assert.rejects(fs.access(filename));
});

test('proxy verification reports safe provider HTTP and Chromium network categories', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'proxy-observation-diagnostics-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'route.json');
  let calls = 0;
  const page = { isClosed: () => false, url: () => 'about:blank', close: async () => {},
    goto: async () => {
      calls++;
      if (calls === 1) return { status: () => 407 };
      throw new Error('net::ERR_TUNNEL_CONNECTION_FAILED proxy-secret-and-extra-details');
    }, locator: () => ({ innerText: async () => '' }) };
  const context = { pages: () => [], newPage: async () => page };
  await assert.rejects(verifyBrowserProxy(context, { AIRFARE_CHROME_PROXY_SERVER: 'http://127.0.0.1:49123',
    AIRFARE_ROUTE_ID: 'route_a', AIRFARE_ROUTE_EVIDENCE_FILE: filename }), error => {
    assert.equal(error.code, 'PROXY_CONNECTION_FAILED');
    assert.match(error.message, /ipify: HTTP 407/);
    assert.match(error.message, /cloudflare: Chromium net::ERR_TUNNEL_CONNECTION_FAILED/);
    assert.doesNotMatch(error.message, /proxy-secret|extra-details|https?:\/\//);
    return true;
  });
  assert.equal(calls, 2);
  await assert.rejects(fs.access(filename));
});

test('proxy verification categorizes timeout without exposing raw exception text', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'proxy-observation-timeout-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const page = { isClosed: () => false, url: () => 'about:blank', close: async () => {},
    goto: async () => { throw new Error('Request timed out at https://private.invalid with token=secret'); },
    locator: () => ({ innerText: async () => '' }) };
  const context = { pages: () => [], newPage: async () => page };
  await assert.rejects(verifyBrowserProxy(context, { AIRFARE_CHROME_PROXY_SERVER: 'http://127.0.0.1:49123',
    AIRFARE_ROUTE_ID: 'route_a', AIRFARE_ROUTE_EVIDENCE_FILE: path.join(directory, 'route.json') }), error => {
    assert.equal(error.code, 'PROXY_CONNECTION_FAILED');
    assert.match(error.message, /ipify: TIMEOUT; cloudflare: TIMEOUT/);
    assert.doesNotMatch(error.message, /private\.invalid|secret|https?:\/\//);
    return true;
  });
});

test('proxy verification rejects a different exit and writes no route proof', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'proxy-observation-changed-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'route.json');
  const page = { isClosed: () => false, url: () => 'about:blank', close: async () => {},
    goto: async () => ({ status: () => 200 }),
    locator: () => ({ innerText: async () => '{"ip":"2001:0db8:0:0:0:0:0:7"}' }) };
  const context = { pages: () => [page], newPage: async () => page };
  await assert.rejects(verifyBrowserProxy(context, { AIRFARE_CHROME_PROXY_SERVER: 'http://127.0.0.1:49123',
    AIRFARE_ROUTE_ID: 'route_a', AIRFARE_ROUTE_EXPECTED_IP: '2001:db8::8',
    AIRFARE_ROUTE_EVIDENCE_FILE: filename }), { code: 'PROXY_EXIT_CHANGED' });
  await assert.rejects(fs.access(filename));
});

test('loopback relay forwards upstream proxy credentials while hiding them from browser config', async t => {
  let observedAuthorization;
  const upstream = http.createServer((request, response) => {
    observedAuthorization = request.headers['proxy-authorization'];
    response.writeHead(200, { 'content-type': 'text/plain' }); response.end('ok');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const relay = await startProxyRelay({ server: `http://127.0.0.1:${upstream.address().port}`,
    username: 'unit-user', password: 'unit-pass' });
  t.after(() => relay.close());
  assert.equal(relay.server.includes('unit-user'), false);
  const body = await new Promise((resolve, reject) => {
    const request = http.request(relay.server, { method: 'GET', path: 'http://example.test/probe' }, response => {
      let text = ''; response.setEncoding('utf8'); response.on('data', chunk => text += chunk);
      response.on('end', () => resolve(text));
    });
    request.on('error', reject); request.end();
  });
  assert.equal(body, 'ok');
  assert.equal(observedAuthorization, `Basic ${Buffer.from('unit-user:unit-pass').toString('base64')}`);
});

// CONNECT upgrades outlive Node's HTTP connection accounting. Keep every
// fixture socket explicitly and destroy them before awaiting server.close().
async function fixtureServer(t, server) {
  const sockets = new Set();
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  });
  return server.address().port;
}
const waitFor = (predicate, message) => new Promise((resolve, reject) => {
  const timeout = setTimeout(() => reject(new Error(message)), 1500);
  const poll = () => { if (predicate()) { clearTimeout(timeout); resolve(); } else setTimeout(poll, 5); };
  poll();
});

test('CONNECT keeps the tunnel opaque, preserves both initial payloads, and confines auth to upstream', async t => {
  let upstreamAuthorization;
  let receivedClientBytes = Buffer.alloc(0);
  const upstream = net.createServer(socket => {
    let headers = Buffer.alloc(0);
    const onHandshake = chunk => {
      headers = Buffer.concat([headers, chunk]);
      const end = headers.indexOf('\r\n\r\n');
      if (end < 0) return;
      socket.off('data', onHandshake);
      const raw = headers.subarray(0, end).toString('latin1');
      upstreamAuthorization = raw.match(/\r\nProxy-Authorization: ([^\r\n]+)/i)?.[1];
      receivedClientBytes = Buffer.concat([receivedClientBytes, headers.subarray(end + 4)]);
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\nUPSTREAM-HEAD');
      socket.on('data', chunk => { receivedClientBytes = Buffer.concat([receivedClientBytes, chunk]); socket.write(chunk); });
    };
    socket.on('data', onHandshake);
  });
  const upstreamPort = await fixtureServer(t, upstream);
  const relay = await startProxyRelay({ server: `http://127.0.0.1:${upstreamPort}`, username: 'unit-user', password: 'unit-pass' });
  t.after(() => relay.close());
  const client = net.connect(Number(new URL(relay.server).port), '127.0.0.1');
  t.after(() => client.destroy());
  let response = Buffer.alloc(0);
  client.on('data', chunk => { response = Buffer.concat([response, chunk]); });
  await new Promise((resolve, reject) => { client.once('connect', resolve); client.once('error', reject); });
  client.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\nCLIENT-HEAD');
  await waitFor(() => response.includes(Buffer.from('UPSTREAM-HEAD')) && receivedClientBytes.includes(Buffer.from('CLIENT-HEAD')), 'CONNECT tunnel did not become opaque');
  assert.match(response.toString('latin1'), /HTTP\/1\.1 200 Connection Established\r\n\r\nUPSTREAM-HEAD/);
  assert.equal(upstreamAuthorization, `Basic ${Buffer.from('unit-user:unit-pass').toString('base64')}`);
  assert.equal(response.includes(Buffer.from('unit-user:unit-pass')), false);
  const payload = Buffer.from('TLS-RECORD-BYTES');
  client.write(payload);
  await waitFor(() => response.includes(payload) && receivedClientBytes.includes(payload), 'opaque tunnel payload was not preserved');
});

test('CONNECT upstream 407 fails closed and never retries the destination directly', async t => {
  let directConnections = 0;
  const destination = net.createServer(() => { directConnections++; });
  const destinationPort = await fixtureServer(t, destination);
  const upstream = net.createServer(socket => {
    socket.on('data', () => socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n'));
  });
  const upstreamPort = await fixtureServer(t, upstream);
  const relay = await startProxyRelay({ server: `http://127.0.0.1:${upstreamPort}` });
  t.after(() => relay.close());
  const client = net.connect(Number(new URL(relay.server).port), '127.0.0.1');
  t.after(() => client.destroy());
  let response = Buffer.alloc(0);
  client.on('data', chunk => { response = Buffer.concat([response, chunk]); });
  await new Promise((resolve, reject) => { client.once('connect', resolve); client.once('error', reject); });
  client.write(`CONNECT 127.0.0.1:${destinationPort} HTTP/1.1\r\nHost: 127.0.0.1:${destinationPort}\r\n\r\n`);
  await waitFor(() => response.includes(Buffer.from('\r\n\r\n')), 'missing fail-closed CONNECT response');
  assert.match(response.toString('latin1'), /^HTTP\/1\.1 502 Bad Gateway/);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(directConnections, 0);
});

test('relay close destroys an established CONNECT tunnel and settles with its upgraded client open', async t => {
  const upstream = net.createServer(socket => {
    let headers = Buffer.alloc(0);
    const onData = chunk => {
      headers = Buffer.concat([headers, chunk]);
      if (!headers.includes(Buffer.from('\r\n\r\n'))) return;
      socket.off('data', onData);
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    };
    socket.on('data', onData);
  });
  const upstreamPort = await fixtureServer(t, upstream);
  const relay = await startProxyRelay({ server: `http://127.0.0.1:${upstreamPort}` });
  t.after(() => relay.close());
  const client = net.connect(Number(new URL(relay.server).port), '127.0.0.1');
  t.after(() => client.destroy());
  let response = Buffer.alloc(0);
  client.on('data', chunk => { response = Buffer.concat([response, chunk]); });
  await new Promise((resolve, reject) => { client.once('connect', resolve); client.once('error', reject); });
  client.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n');
  await waitFor(() => response.includes(Buffer.from('200 Connection Established')), 'CONNECT tunnel did not establish');
  await Promise.race([relay.close(), new Promise((_, reject) => setTimeout(() => reject(new Error('relay close left CONNECT pending')), 1500))]);
  await waitFor(() => client.destroyed || client.readableEnded, 'relay closed before upgraded client socket was destroyed');
});
