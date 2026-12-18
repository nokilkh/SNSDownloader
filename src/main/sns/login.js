const { sites, own, routes,resolveXRoutes, toolIssue } = require('./sources');

const MAX_COOKIE_FILE_BYTES = 1024 * 1024;
const jarHeader = '# Netscape HTTP Cookie File';

function loginSnapshot(cookies, platform, now = Date.now()/1000, importLegacy = false) {
  const site = sites[platform];
  const allowed = new Set(site.loginCookies);
  const required = new Set(allowed);
  const loginHost = new URL(site.login).hostname;
  const rows = new Map();
  for (const cookie of cookies) {
    if (!cookie || typeof cookie.domain !== 'string' || !/^\.?[a-z\d-]+(?:\.[a-z\d-]+)+$/i.test(cookie.domain)) continue;
    const {path, name, value, httpOnly, secure} = cookie;
    if (typeof path !== 'string' || !/^\/[^\s\x00-\x1f\x7f]*$/.test(path) ||
        typeof name !== 'string' || !/^[!#$%&'*+.^_\x60|~\w-]+$/.test(name) ||
        typeof value !== 'string' || !value || /[^\x21-\x7e]|[;,]/.test(value)) continue;
    const expiry = cookie.expirationDate === undefined ? 0 : Math.floor(cookie.expirationDate);
    if (!Number.isSafeInteger(expiry) || (cookie.expirationDate !== undefined && expiry <= now)) continue;
    let host = cookie.domain.replace(/^\./,'').toLowerCase();
    if (importLegacy && platform === 'X' && host === 'twitter.com') host = site.host;
    if (!own(host,site.host)) continue;
    const subdomains = !cookie.hostOnly && cookie.domain.startsWith('.');
    const domain = subdomains ? '.' + host : host;
    if (!allowed.has(name) || path!=='/' || !(host===loginHost || (subdomains && own(loginHost,host)))) continue;
    required.delete(name);
    rows.set([domain,path,name].join('\t'),[
      (httpOnly ? '#HttpOnly_' : '') + domain,
      subdomains ? 'TRUE' : 'FALSE', path,
      secure ? 'TRUE' : 'FALSE', expiry, name, value
    ].join('\t'));
  }
  if (required.size) return null;
  return jarHeader + '\n' + [...rows.values()].sort().join('\n') + '\n';
}

function importCookieSnapshot(content, platform, now = Date.now()/1000) {
  if (!['X','IG'].includes(platform)) throw new Error('invalid-cookie-file');
  return parseSnapshot(content,platform,now);
}

function parseSnapshot(content, platform, now) {
  const invalid = () => new Error('invalid-cookie-file');
  if (!Object.hasOwn(sites,platform) || typeof content!=='string' || Buffer.byteLength(content) > MAX_COOKIE_FILE_BYTES) throw invalid();
  const source = content.trimStart();
  let cookies;
  if (platform === 'X' && /^[\[{]/.test(source)) {
    let data;
    try { data = JSON.parse(source); } catch { throw invalid(); }
    const entries = Array.isArray(data) ? data : data?.cookies;
    if (!Array.isArray(entries)) throw invalid();
    cookies = entries.filter(cookie => cookie && typeof cookie === 'object').map(cookie => {
      const expiry = cookie.expirationDate ?? cookie.expires ?? 0;
      const seconds = Number(expiry);
      return {...cookie, expirationDate:seconds === 0 || seconds === -1 ? undefined : seconds};
    });
  } else {
    const lines = source.split(/\r?\n/);
    if (!/^# (?:Netscape )?HTTP Cookie File\b/.test(lines[0]) && !lines.some(line => line.split('\t').length === 7)) throw invalid();
    cookies = [];
    for (const line of lines) {
      const httpOnly = line.startsWith('#HttpOnly_');
      if (!line || (line.startsWith('#') && !httpOnly)) continue;
      const fields = (httpOnly ? line.slice('#HttpOnly_'.length) : line).split('\t');
      const [domain, includeSubdomains, path, secure, expiry, name, value] = fields;
      if (fields.length !== 7 || !/^(TRUE|FALSE)$/.test(includeSubdomains) ||
          !/^(TRUE|FALSE)$/.test(secure) || !/^\d+$/.test(expiry)) throw invalid();
      cookies.push({domain: (includeSubdomains === 'TRUE' ? '.' : '') + domain.replace(/^\./,''),
        path, name, value, httpOnly, secure:secure === 'TRUE',
        expirationDate:Number(expiry) || undefined});
    }
  }
  const snapshot = loginSnapshot(cookies,platform,now,true);
  if (!snapshot) throw new Error('missing-session');
  return snapshot;
}

function pastedXSnapshot(authToken, csrfToken) {
  const values = [authToken,csrfToken];
  const invalid = () => new Error('invalid-x-values');
  if (values.some(value=>typeof value!=='string' || value.length>4096)) throw invalid();
  const cookies = sites.X.loginCookies.map((name,index)=>({
    name,value:values[index].trim(),domain:'.x.com',path:'/',secure:true,httpOnly:name==='auth_token'
  }));
  const snapshot = loginSnapshot(cookies,'X');
  if (!snapshot) throw invalid();
  return snapshot;
}

// Re-parse saved data too. A required cookie that was valid at capture time
// can expire while the app is closed or while a verification is in flight.
function sessionSnapshot(platform, content, now = Date.now()/1000) {
  if (!content) return {status:'anonymous'};
  try {
    return {status:'saved',content:parseSnapshot(content,platform,now)};
  } catch {
    try {
      parseSnapshot(content,platform,0);
      return {status:'expired'};
    } catch { return {status:'unverified'}; }
  }
}

function hasVerifiedAccess(evidence) {
  return evidence?.sessionValid===true && evidence.authenticatedEvidence===true &&
    evidence.downloadAccessVerified===true;
}

function combineAccessEvidence(publicStatus, authenticatedStatus, evidence={}) {
  if(['connected','authenticated-access'].includes(publicStatus))publicStatus='unverified';
  const verified=authenticatedStatus==='authenticated-access' && hasVerifiedAccess(evidence);
  const publicAccess=publicStatus==='public-access'?'available':publicStatus || 'unverified';
  const authenticatedAccess=verified?'available':
    ['authenticated-access','connected','public-access','anonymous',undefined].includes(authenticatedStatus)
      ? 'unverified' : authenticatedStatus;
  let status=verified?'authenticated-access':authenticatedAccess;
  const readable=['public-access','videos-access','videos-empty-body'].includes(publicStatus);
  if(!verified && (status==='unverified' || (readable && ['empty','tiktok-empty-body','extractor'].includes(status))))
    status=publicStatus || 'unverified';
  return {publicAccess,authenticatedAccess,status,sessionValid:evidence.sessionValid===true,
    authenticatedEvidence:evidence.authenticatedEvidence===true,
    downloadAccessVerified:evidence.downloadAccessVerified===true};
}

function accessStatus(result, error, context={accessMode:'public'}) {
  if (error) {
    if (error.name === 'AbortError' || error.code === 'ABORT_ERR' || error.killReason === 'abort') {
      return 'aborted';
    }
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || error.killReason === 'maxBuffer') {
      return 'extractor';
    }
    const isTimeout = error.killReason === 'timeout' || error.name === 'TimeoutError' || (error.killed && !error.killReason);
    if (isTimeout) {
      const issue = toolIssue({
        code: error.code === 'ETIMEDOUT' ? undefined : error.code,
        error: error.error,
        diagnosticCode:error.diagnosticCode,
        rateLimited:error.rateLimited,
        stdout: error.stdout,
        stderr: error.stderr,
        message: error.message
      });
      return ['rate-limit', 'access', 'forbidden', 'missing-tool', 'outdated-tool'].includes(issue) ? issue : 'timeout';
    }
    return toolIssue(error);
  }
  const { posts=[], errors=[] } = result || {};
  if (context.expired || errors.includes('expired'))return 'expired';
  if (posts.length) {
    const blocker=['rate-limit','network','timeout','missing-tool','outdated-tool','aborted'].find(code=>errors.includes(code));
    if(blocker)return blocker;
    if(errors.length)return 'partial-access';
    if(context.accessMode==='public')return 'public-access';
    return context.accessMode==='authenticated' && hasVerifiedAccess(context)?'authenticated-access':'unverified';
  }
  return ['missing-tool','outdated-tool','rate-limit','tiktok-empty-body','access','network','timeout','forbidden','ig-web-bootstrap','ig-web-query','ig-web-identity',
    'ig-web-unverified','profile-unverified','extractor','unverified','reels-unverified','stories-unverified','highlights-unverified'].find(issue => errors.includes(issue)) || 'empty';
}

function shouldTrySavedLogin(result) {
  if (result.errors.some(issue => ['rate-limit','network','missing-tool','outdated-tool'].includes(issue))) return false;
  return result.errors.includes('access') || !result.posts.length;
}

const FALLBACK_OVERRIDE_STATUSES = ['aborted','missing-tool','outdated-tool','rate-limit','network','timeout'];
const FALLBACK_CRITICAL_ERRORS = ['missing-tool','outdated-tool','rate-limit'];

function fallbackStatus(primaryStatus, result, error) {
  const candidate = error ? accessStatus(null, error) : (result ? accessStatus(result) : null);
  return candidate && FALLBACK_OVERRIDE_STATUSES.includes(candidate) ? candidate : primaryStatus;
}

function criticalResultError(result) {
  if (!Array.isArray(result?.errors)) return null;
  return FALLBACK_CRITICAL_ERRORS.find(issue => result.errors.includes(issue)) || null;
}

async function checkAccountAccess(account, read, readPublicVideos, context) {
  const [primary, reels] = routes(account,context?.capabilities);
  let status;
  try {
    const result = await read(...primary);
    status = accessStatus(result,null,context);
    if (result.posts.length) return status;
  } catch(error) {
    status = accessStatus(null,error);
  }
  if (['expired','aborted','rate-limit','network','missing-tool','outdated-tool'].includes(status)) return status;
  if (account.platform==='TikTok') {
    if (!readPublicVideos) return status;
    try {
      const videos=await readPublicVideos();
      const critical=criticalResultError(videos);
      if (critical) return critical;
      if (videos?.posts.length) return status==='tiktok-empty-body'?'videos-empty-body':'videos-access';
      return fallbackStatus(status, videos, null);
    } catch(error) {
      return fallbackStatus(status, null, error);
    }
  }
  if(status==='timeout')return status;
  const alternate = account.platform==='X' ? ['posts',resolveXRoutes(account,context?.capabilities).fallback] : reels;
  if (!alternate) return status;
  try {
    const other = await read(...alternate);
    const critical = criticalResultError(other);
    if (critical) return critical;
    if (other.posts.length) return account.platform==='X'?'posts-access':'reels-access';
    return fallbackStatus(status, other, null);
  } catch(error) {
    return fallbackStatus(status, null, error);
  }
}

module.exports = { sessionSnapshot, hasVerifiedAccess, combineAccessEvidence, MAX_COOKIE_FILE_BYTES, importCookieSnapshot, pastedXSnapshot, loginSnapshot, accessStatus, shouldTrySavedLogin, checkAccountAccess };
