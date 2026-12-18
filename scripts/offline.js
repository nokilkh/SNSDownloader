const dns = require('node:dns');
const net = require('node:net');

// Install before loading application modules. Synthetic transports supply
// their own lookup/connect functions and never reach these entry points.
function denyNetwork(host = globalThis) {
  const restore = [];
  const deny = () => { throw Error('offline'); };
  const reject = async () => deny();
  for (const [obj, key, fn] of [[host,'fetch',reject],[dns.promises,'lookup',reject],
    [dns,'lookup',deny],[net.Socket.prototype,'connect',deny]]) {
    const old = obj[key];
    obj[key] = fn;
    restore.push(() => { obj[key] = old; });
  }
  return () => restore.forEach(reset => reset());
}

module.exports = {denyNetwork};
