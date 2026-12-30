// Protection for the public version: a small proxy that all browser traffic must use.
// It looks up each address itself and only connects to public ones, so a page, redirect
// or changed DNS record cannot reach private networks or cloud metadata.
import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns/promises';

const blocked = new net.BlockList();
for (const [a, n] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) blocked.addSubnet(a, n, 'ipv4');

export async function publicAddress(host) {
  const name = host.replace(/^\[|\]$/g, '');
  // IPv4 only: IPv6 has several ways to wrap a private IPv4 address.
  const found = net.isIP(name) ? [{ address: name, family: net.isIP(name) }] : await dns.lookup(name, { all: true, family: 4 });
  const ok = found.length && found.every(a => a.family === 4 && !blocked.check(a.address, 'ipv4'));
  if (!ok) throw new Error('PRIVATE_ADDRESS');
  return found[0].address;
}

export async function startProxy() {
  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url);
      if (u.protocol !== 'http:' || (u.port && u.port !== '80')) throw 0;
      const headers = { ...req.headers }; delete headers['proxy-connection'];
      const up = http.request({ host: await publicAddress(u.hostname), port: 80, method: req.method, path: u.pathname + u.search, headers, timeout: 30000 }, r => {
        res.writeHead(r.statusCode, r.headers); r.pipe(res);
      });
      up.on('timeout', () => up.destroy()); up.on('error', () => res.destroy()); res.on('close', () => up.destroy());
      req.pipe(up);
    } catch { res.writeHead(403).end(); }
  });
  server.on('connect', async (req, client, head) => {
    client.on('error', () => {});
    try {
      const u = new URL('http://' + req.url);
      if (!/:443$/.test(req.url)) throw 0;
      const up = net.connect(443, await publicAddress(u.hostname), () => { client.write('HTTP/1.1 200 OK\r\n\r\n'); up.write(head); up.pipe(client); client.pipe(up); });
      up.on('error', () => client.destroy()); up.on('close', () => client.destroy()); client.on('close', () => up.destroy());
    } catch { client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); }
  });
  server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => { sockets.forEach(s => s.destroy()); server.close(); } };
}

/** Per-visitor and per-day limits, held in memory (run a single instance). */
export function limiter({ perVisitor, windowMs, perDay }) {
  const seen = new Map(); let day = '', total = 0;
  return (ip, now = Date.now()) => {
    const d = new Date(now).toISOString().slice(0, 10);
    if (d !== day) { day = d; total = 0; seen.clear(); }
    const recent = (seen.get(ip) || []).filter(t => now - t < windowMs);
    if (total >= perDay) return 'The free checks for today are used up. Please come back tomorrow.';
    if (recent.length >= perVisitor) return 'You have reached the limit for now. Please try again in a few minutes.';
    recent.push(now); seen.set(ip, recent); total++;
    return null;
  };
}
