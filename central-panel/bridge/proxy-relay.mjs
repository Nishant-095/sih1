import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

// The relay keeps upstream authentication inside the collector process. Chrome
// sees only an unauthenticated loopback proxy; CONNECT remains an opaque tunnel.
export async function startProxyRelay({ server, username, password }) {
  let upstream;
  try { upstream = new URL(server); } catch { throw new Error('Invalid upstream proxy configuration'); }
  if (!['http:', 'https:'].includes(upstream.protocol) || !upstream.hostname ||
      upstream.username || upstream.password || !['', '/'].includes(upstream.pathname) || upstream.search || upstream.hash)
    throw new Error('Invalid upstream proxy configuration');
  if ((username === undefined) !== (password === undefined))
    throw new Error('Proxy authentication requires both username and password');
  const authorization = username === undefined ? null :
    `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  const endpoint = { host: upstream.hostname.replace(/^\[|\]$/g, ''),
    port: Number(upstream.port || (upstream.protocol === 'https:' ? 443 : 80)) };
  const sockets = new Set();
  const track = socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); return socket; };
  const connectUpstream = () => upstream.protocol === 'https:' ?
    tls.connect({ ...endpoint, servername: net.isIP(endpoint.host) ? undefined : endpoint.host }) : net.connect(endpoint);
  const listener = http.createServer((request, response) => {
    let target;
    try { target = new URL(request.url); } catch { response.writeHead(400).end(); return; }
    if (target.protocol !== 'http:') { response.writeHead(400).end(); return; }
    const headers = { ...request.headers };
    delete headers['proxy-authorization']; delete headers['proxy-connection'];
    if (authorization) headers['proxy-authorization'] = authorization;
    headers.connection = 'close';
    const outgoing = (upstream.protocol === 'https:' ? https : http).request({ ...endpoint,
      method: request.method, path: request.url, headers, agent: false }, incoming => {
      response.writeHead(incoming.statusCode, incoming.headers); incoming.pipe(response);
    });
    outgoing.on('socket', track);
    outgoing.setTimeout(30000, () => outgoing.destroy(new Error('Proxy timed out')));
    outgoing.on('error', () => { if (!response.headersSent) response.writeHead(502); response.end(); });
    request.once('aborted', () => outgoing.destroy()); request.pipe(outgoing);
  });
  listener.on('connection', track);
  listener.on('connect', (request, client, head) => {
    if (!/^(?:\[[0-9a-fA-F:]+\]|[^\s:/]+):\d{1,5}$/.test(request.url)) {
      client.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); return;
    }
    const socket = track(connectUpstream());
    let headers = Buffer.alloc(0), connected = false;
    const fail = () => {
      if (!client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      socket.destroy();
    };
    socket.setTimeout(15000, fail);
    socket.once(upstream.protocol === 'https:' ? 'secureConnect' : 'connect', () => {
      socket.write(`CONNECT ${request.url} HTTP/1.1\r\nHost: ${request.url}\r\n` +
        (authorization ? `Proxy-Authorization: ${authorization}\r\n` : '') + '\r\n');
    });
    const handshake = data => {
      headers = Buffer.concat([headers, data]);
      const end = headers.indexOf('\r\n\r\n');
      if (end < 0) { if (headers.length > 16384) fail(); return; }
      if (!/^HTTP\/1\.[01] 200(?:\s|\r)/.test(headers.subarray(0, end).toString('latin1'))) { fail(); return; }
      connected = true; socket.setTimeout(0); socket.off('data', handshake);
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) socket.write(head);
      const tail = headers.subarray(end + 4); if (tail.length) client.write(tail);
      socket.pipe(client); client.pipe(socket);
    };
    socket.on('data', handshake);
    socket.on('error', () => { if (connected) client.destroy(); else fail(); });
    socket.once('close', () => client.destroy());
    client.on('error', () => socket.destroy()); client.once('close', () => socket.destroy());
  });
  listener.on('clientError', (_error, socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve);
  });
  let closing;
  const destroy = () => { for (const socket of sockets) socket.destroy(); };
  process.once('exit', destroy);
  return { server: `http://127.0.0.1:${listener.address().port}`,
    close: () => closing ??= (async () => {
      const stopped = new Promise(resolve => listener.close(resolve));
      destroy(); listener.closeAllConnections?.();
      await stopped; process.off('exit', destroy);
    })() };
}
