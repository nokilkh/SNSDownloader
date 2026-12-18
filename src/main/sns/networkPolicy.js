const dns = require('node:dns');
const net = require('node:net');

const own = (host, domain) => host === domain || host.endsWith('.' + domain);
const cdns = {
  X: ['twimg.com'],
  IG: ['cdninstagram.com', 'fbcdn.net'],
  TikTok: ['tiktokcdn.com', 'tiktokcdn-us.com', 'tiktokcdn-eu.com', 'tiktokv.com',
    'byteoversea.com', 'ibytedtos.com', 'muscdn.com', 'ttwstatic.com']
};
const origins = {
  X: ['https://x.com'],
  IG: ['https://www.instagram.com', 'https://instagram.com'],
  TikTok: ['https://www.tiktok.com', 'https://tiktok.com']
};
const apiHosts = { X: ['api.x.com'], IG: ['i.instagram.com'], TikTok: ['m.tiktok.com'] };

function httpsURL(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || net.isIP(url.hostname) ||
      url.hostname.length > 253 || !url.hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw Error('invalid-url');
  }
  return url;
}

function cdn(host, platform) {
  return cdns[platform]?.some(domain => own(host, domain)) ||
    (platform === 'TikTok' && /^v\d+[a-z]*-webapp-prime\.tiktok\.com$/.test(host));
}
function mediaURL(value, platform) {
  if (typeof value !== 'string') return false;
  try {
    const {hostname} = httpsURL(value);
    return typeof platform === 'string' ? cdn(hostname, platform) : Object.keys(cdns).some(p => cdn(hostname, p));
  } catch { return false; }
}

function assetURL(url, origin) {
  const {hostname, pathname} = url;
  if (origin === 'codeberg.org') return hostname === origin &&
    /^\/(?:mikf\/gallery-dl\/releases\/download\/|attachments\/)/.test(pathname);
  if (!['github.com', 'raw.githubusercontent.com'].includes(origin)) return false;
  if (hostname !== origin) return origin === 'github.com' &&
    ['release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(hostname);
  return hostname === 'github.com' ?
    /^\/(?:yt-dlp\/yt-dlp|denoland\/deno|FFmpeg-Builds\/FFmpeg-Builds)\/releases\/download\//.test(pathname) :
    /^\/(?:yt-dlp\/yt-dlp|denoland\/deno)\/[^/]+\/LICENSE(?:\.md)?$/.test(pathname);
}

function checkURL(value, purpose, {platform, origin} = {}) {
  const url = httpsURL(value);
  const {hostname, pathname} = url;
  const ig = hostname === 'www.instagram.com';
  let allowed = false;
  switch (purpose) {
    case 'media': allowed = mediaURL(url.href, platform); break;
    case 'ig-api': allowed = ig && (/^\/(?:[\w.]{1,30}\/)?$/.test(pathname) ||
      pathname === '/api/graphql' || /^\/api\/v1\/media\/\d+\/info\/$/.test(pathname)); break;
    case 'ig-static': allowed = hostname === 'static.cdninstagram.com' &&
      /^\/rsrc\.php\/.+\.js$/.test(pathname); break;
    case 'post-embed': allowed = ig && /^\/(?:p|reel)\/[\w-]{1,32}\/embed\/$/.test(pathname); break;
    case 'tool-download': allowed = assetURL(url, origin || hostname); break;
  }
  if (!allowed) throw Error('invalid-url');
  return url;
}

const excluded = new net.BlockList();
for (const prefix of ['0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16',
  '172.16.0.0/12','192.0.0.0/24','192.0.2.0/24','192.31.196.0/24','192.52.193.0/24','192.88.99.0/24',
  '192.168.0.0/16','192.175.48.0/24','198.18.0.0/15','198.51.100.0/24','203.0.113.0/24',
  '224.0.0.0/3','168.63.129.16/32','2001::/23','2001:db8::/32','2002::/16','2620:4f:8000::/48','3fff::/20']) {
  const [ip, length] = prefix.split('/');
  excluded.addSubnet(ip, Number(length), net.isIPv6(ip) ? 'ipv6' : 'ipv4');
}

// Only ordinary global unicast v6. This also excludes mapped v4, NAT64 and zones.
function publicIP(ip) {
  if (typeof ip !== 'string' || ip.includes('%')) throw Error('unsafe-address');
  if (net.isIPv4(ip) && !excluded.check(ip, 'ipv4')) return ip;
  if (net.isIPv6(ip) && /^[23][0-9a-f]{3}:/i.test(ip) && !excluded.check(ip, 'ipv6')) {
    return new URL('https://[' + ip + ']/').hostname.slice(1, -1);
  }
  throw Error('unsafe-address');
}

async function resolvePublicAddresses(hostname, {lookup = dns.promises.lookup} = {}) {
  const records = await lookup(hostname, {all:true, verbatim:true});
  if (!Array.isArray(records) || !records.length) throw Error('unsafe-address');
  return records.map(({address, family}) => {
    if (net.isIP(address) !== family) throw Error('unsafe-address');
    return publicIP(address);
  });
}

// Electron retains only one listener per webRequest event. Session creation
// and later window hardening update the same policy, including in smoke tests.
const sessionRules = new WeakMap();
function prepareRemoteNetwork(session, {offline, platform, allowBlank} = {}) {
  let rules = sessionRules.get(session);
  if (!rules) {
    rules = {};
    sessionRules.set(session, rules);
    session.webRequest.onBeforeRequest(({url, resourceType}, done) => {
      if (rules.closed) return done({cancel:true});
      let allow = false;
      try {
        if (rules.offline) {
          allow = url === 'about:blank' || (!rules.platform && /^(?:file|sns-media|data|blob|devtools):/i.test(url));
        } else if (url === 'about:blank') {
          allow = rules.allowBlank?.() === true;
        } else if (resourceType !== 'webSocket') {
          const dest = httpsURL(url);
          const p = rules.platform;
          allow = origins[p].includes(dest.origin) ||
            (!['mainFrame','subFrame'].includes(resourceType) &&
              (apiHosts[p].includes(dest.hostname) || cdn(dest.hostname, p)));
        }
      } catch {}
      done({cancel: !allow});
    });
  }
  if (offline) rules.offline = true;
  if (platform) Object.assign(rules, {platform, allowBlank});
  return () => { rules.closed = true; rules.allowBlank = undefined; };
}

module.exports = {own, origins, httpsURL, mediaURL, checkURL, publicIP, resolvePublicAddresses, prepareRemoteNetwork};
