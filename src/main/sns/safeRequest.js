const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const {once} = require('node:events');
const {Readable, Transform, pipeline} = require('node:stream');
const zlib = require('node:zlib');
const {checkURL, publicIP, resolvePublicAddresses} = require('./networkPolicy');

const MiB = 1024 * 1024;
const limits = {'ig-api':16*MiB, 'ig-static':8*MiB, 'post-embed':2*MiB, media:4096*MiB, 'tool-download':256*MiB};
const formHeaders = new Set(['cookie','x-csrftoken','origin','referer','x-fb-lsd','x-ig-app-id',
  'x-asbd-id','sec-fetch-dest','sec-fetch-site','x-requested-with']);

function verifiedAgent(hostname, signal, {lookup, connect = net.connect, secure = tls.connect} = {}) {
  const agent = new https.Agent({keepAlive:false, maxCachedSessions:0});
  // Do not return a socket (or a promise) to Agent.createSocket. Node must
  // hold the entire HTTP request until the authenticated peer is handed over.
  agent.createConnection = function (_options, callback) {
    let tcp, socket, done = false;
    const abort = () => finish(Error('aborted'));
    function finish(error) {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', abort);
      if (error) {
        socket?.destroy();
        tcp?.destroy();
        callback(error);
      } else callback(null, socket);
    }
    async function establish() {
      signal.throwIfAborted();
      signal.addEventListener('abort', abort, {once:true});
      const [ip] = await resolvePublicAddresses(hostname, {lookup});
      signal.throwIfAborted();
      tcp = connect({host:ip, port:443, family:net.isIP(ip)});
      await once(tcp, 'connect', {signal});
      signal.throwIfAborted();
      if (publicIP(tcp.remoteAddress) !== ip) throw Error('unexpected-peer');
      socket = secure({socket:tcp, servername:hostname, rejectUnauthorized:true, checkServerIdentity:tls.checkServerIdentity});
      await once(socket, 'secureConnect', {signal});
      signal.throwIfAborted();
      if (socket.authorized !== true || publicIP(socket.remoteAddress) !== ip) throw Error('unverified-peer');
    }
    establish().then(() => finish(), error => finish(error || Error('unverified-peer')));
    return undefined;
  };
  return agent;
}

function byteLimit(max) {
  let bytes = 0;
  return new Transform({transform(chunk, _, next) {
    bytes += chunk.length;
    if (bytes > max) return next(Error('response-limit'));
    next(null, chunk);
  }});
}

function webResponse(message, url, max, compressed, signal) {
  const headers = new Headers();
  const raw = message.rawHeaders;
  for (let i = 0; i < raw.length; i += 2) headers.append(raw[i], raw[i+1]);
  const status = message.statusCode;
  let body = null;
  if ([204,205,304].includes(status) || status >= 300) {
    // All callers reject or redirect on non-success. Preserve even a 429
    // with an oversized or unsupported error body, without consuming it.
    message.destroy();
  } else {
    const encoding = (headers.get('content-encoding') || 'identity').toLowerCase();
    const streams = [message, byteLimit(max)];
    if (encoding !== 'identity') {
      const decode = new Map([['gzip',zlib.createGunzip],['deflate',zlib.createInflate],['br',zlib.createBrotliDecompress]]).get(encoding);
      if (!compressed || !decode) throw Error('unsupported-encoding');
      streams.push(decode(), byteLimit(max));
      headers.delete('content-length');
      headers.delete('content-encoding');
    }
    const out = streams.at(-1);
    const abort = () => out.destroy(Error('aborted'));
    signal.addEventListener('abort', abort, {once:true});
    body = Readable.toWeb(out, {strategy:{highWaterMark:65536, size:chunk => chunk.byteLength}});
    pipeline(...streams, () => signal.removeEventListener('abort', abort));
  }
  const response = new Response(body, {status, headers});
  Object.defineProperty(response, 'url', {value:url.href});
  return response;
}

function createSafeRequester(purpose, dependencies = {}) {
  const compressed = ['ig-api','ig-static','post-embed'].includes(purpose);
  return async function request(value, {headers, method = 'GET', body, signal, redirect = 'error',
    maxBytes = limits[purpose], timeout = 600000, origin, platform} = {}) {
    const url = checkURL(value, purpose, {origin, platform});
    if (!['manual','error'].includes(redirect) || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw Error('invalid-request');
    const form = purpose === 'ig-api' && url.pathname === '/api/graphql';
    if (form ? method !== 'POST' || !(body instanceof URLSearchParams) : method !== 'GET' || body != null) {
      throw Error('invalid-request');
    }
    const approved = new Headers();
    for (const [key, val] of new Headers(headers)) {
      if (!['accept','user-agent','accept-encoding'].includes(key) &&
          !(purpose === 'ig-api' && formHeaders.has(key))) throw Error('invalid-header');
      approved.set(key, val);
    }
    if (form) approved.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8');
    approved.set('accept-encoding', compressed ? 'gzip, deflate, br' : 'identity');
    if (purpose === 'tool-download') approved.set('user-agent', 'SNSDownloader');
    const deadline = AbortSignal.timeout(timeout);
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
    stop.throwIfAborted();
    const agent = verifiedAgent(url.hostname, stop, dependencies);
    return new Promise((resolve, reject) => {
      const req = https.request(url, {method, headers:Object.fromEntries(approved), agent, signal:stop}, message => {
        try {
          stop.throwIfAborted();
          if (redirect === 'error' && [301,302,303,307,308].includes(message.statusCode)) throw Error('redirect');
          resolve(webResponse(message, url, Math.min(maxBytes, limits[purpose]), compressed, stop));
        } catch (error) {
          message.destroy();
          reject(error);
        }
      });
      req.once('error', reject);
      req.end(form ? body.toString() : undefined);
    });
  };
}

function safeRequest(url, {purpose, ...options} = {}) {
  return createSafeRequester(purpose)(url, options);
}
module.exports = {safeRequest, createSafeRequester, verifiedAgent};
