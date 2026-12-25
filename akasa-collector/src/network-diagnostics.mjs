// CORS may hide an HTTP denial from Playwright's response event. Retain only
// endpoint, method, status and failure metadata; never headers or token bodies.
import {createHash} from 'node:crypto';
export async function observeBookingNetwork(context, page, network) {
  let session;
  const reads = [];
  let rejected;
  const failure = new Promise(resolve => {rejected = resolve;});
  const requests = new Map(), early = new Map();
  const target = value => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && url.hostname === 'prod-bl.qp.akasaair.com' &&
        /^\/api\/(ibe|nsk)\//.test(url.pathname) ? {host: url.hostname, path: url.pathname} : null;
    } catch { return null; }
  };
  const publish = record => {
    if (!record.saved && (record.status >= 400 || record.failed)) {
      record.saved = true;
      const {saved, ...item} = record;
      network.push(item);
      record.item = item;
    } else if (record.item) {
      for (const key of ['status','failed','corsError','blockedReason','responseMeta','receivedBody'])
        if (record[key] !== undefined) record.item[key] = record[key];
    }
    if (record.status >= 400 && record.method === 'POST' && record.path === '/api/ibe/availability/search')
      rejected(record.item);
  };
  try {
    session = await context.newCDPSession(page);
    session.on('Network.requestWillBeSent', event => {
      const site = target(event.request?.url);
      if (!site || requests.size >= 200) return;
      const record = {at: new Date().toISOString(), ...site, method: event.request.method,
        cdpCorrelated: true, status: early.get(event.requestId) ?? null};
      const headers = Object.fromEntries(Object.entries(event.request.headers || {}).map(([k,v])=>[k.toLowerCase(),v]));
      record.requestShape = {authorizationPresent:Boolean(headers.authorization),
        userAgent:headers['user-agent'] || null, headerNames:Object.keys(headers).sort()};
      requests.set(event.requestId, record);early.delete(event.requestId);publish(record);
    });
    session.on('Network.responseReceivedExtraInfo', event => {
      const record = requests.get(event.requestId);
      if (record) {
        record.status = event.statusCode;
        const h = Object.fromEntries(Object.entries(event.headers || {}).map(([k,v])=>[k.toLowerCase(),String(v)]));
        record.responseMeta = Object.fromEntries(['server','allow','content-type','retry-after'].filter(k=>h[k]).map(k=>[k,h[k].slice(0,200)]));
        publish(record);
      }
      else if (early.size < 200) early.set(event.requestId, event.statusCode);
    });
    session.on('Network.loadingFailed', event => {
      const record = requests.get(event.requestId);
      if (!record) return;
      const safe = value => /^[A-Za-z0-9_:.-]{1,80}$/.test(value || '') ? value : null;
      Object.assign(record, {failed: safe(event.errorText), corsError: safe(event.corsErrorStatus?.corsError),
        blockedReason: safe(event.blockedReason)});publish(record);
      if (record.status >= 400) reads.push((async()=>{
        let timer;
        try {
          const response = await Promise.race([session.send('Network.getResponseBody',{requestId:event.requestId}),
            new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Body unavailable')),1500);})]);
          const body = Buffer.from(response.body,response.base64Encoded?'base64':'utf8');
          record.receivedBody = {available:true,bytes:body.length,sha256:createHash('sha256').update(body).digest('hex'),
            publicCause:body.toString('utf8').match(/core:Token:Invalid|InvalidToken|MethodNotAllowed|AccessDenied|Unauthorized|captcha|request blocked|access denied|forbidden|request rejected|method not allowed/i)?.[0] || null};
        } catch {record.receivedBody = {available:false};}
        finally {clearTimeout(timer);publish(record);}
      })());
    });
    await session.send('Network.enable');
  } catch { await session?.detach().catch(() => {}); session = null; }
  return {failure, close: async () => {await Promise.allSettled(reads);await session?.detach().catch(() => {});}};
}
