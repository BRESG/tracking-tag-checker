import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { scan } from './lib/scan.js';
import { limiter, publicAddress } from './lib/guard.js';
import { reportStore, validEmail, deliver } from './lib/email.js';

const PORT = Number(process.env.PORT) || 4310;
const HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);
// PUBLIC=1 turns on the protections needed when anyone can use the tool.
const PUBLIC = process.env.PUBLIC === '1';
const MAX_RUNNING = Number(process.env.MAX_RUNNING) || (PUBLIC ? 1 : 2);
const limit = limiter({ perVisitor: Number(process.env.PER_VISITOR) || 5, windowMs: 10 * 60e3, perDay: Number(process.env.PER_DAY) || 90 });
// The hosting proxy adds the real visitor address last; earlier entries can be faked.
const visitor = req => (req.headers['x-forwarded-for'] || '').split(',').pop().trim() || req.socket.remoteAddress;
// Address of the CRM workflow that emails reports. Without it, the email form stays hidden.
const REPORT_WEBHOOK = process.env.REPORT_WEBHOOK || '';
const reports = reportStore();
const emailLimit = limiter({ perVisitor: 5, windowMs: 60 * 60e3, perDay: 90 });
async function readJson(req) {
  let body = '';
  for await (const part of req) { body += part; if (body.length > 2000) throw new Error('Too long'); }
  return JSON.parse(body);
}
let running = 0;
const FILES = { '/example.json': 'application/json', '/share.png': 'image/png', '/favicon.svg': 'image/svg+xml', '/favicon.ico': 'image/x-icon', '/apple-touch-icon.png': 'image/png' };

http.createServer(async (req, res) => {
  // Refuse checks started by other websites and, when local, any other hostname.
  if ((!PUBLIC && !HOSTS.has(req.headers.host)) || (req.url.startsWith('/api/') && ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site']))) {
    res.writeHead(403).end('Forbidden'); return;
  }
  let u;
  try { u = new URL(req.url, 'http://localhost'); } catch { res.writeHead(400).end('Bad request'); return; }
  if (u.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' });
    // Link previews need full addresses. Only a plain hostname is accepted, so nothing else can reach the page.
    const host = /^[a-z\d.-]+(:\d+)?$/i.test(req.headers.host || '') ? req.headers.host : 'localhost';
    res.end((await readFile(new URL('./public/index.html', import.meta.url), 'utf8')).replaceAll('{{origin}}', `${PUBLIC ? 'https' : 'http'}://${host}`));
    return;
  }
  const type = Object.hasOwn(FILES, u.pathname) && FILES[u.pathname];
  if (type) {
    res.writeHead(200, { 'content-type': type, 'cache-control': 'public, max-age=3600', 'x-content-type-options': 'nosniff' });
    res.end(await readFile(new URL('./public' + u.pathname, import.meta.url)));
    return;
  }
  if (u.pathname === '/api/email' && req.method === 'POST' && REPORT_WEBHOOK) {
    const say = (code, message) => res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ message }));
    let b;
    try { b = await readJson(req); } catch { return say(400, 'Please try again.'); }
    if (!validEmail(b?.email)) return say(400, 'Check your email address, then try again.');
    if (emailLimit(visitor(req))) return say(429, 'Too many emails for now. Please try again later.');
    const report = reports.take(String(b.id));
    if (!report) return say(410, 'This report has expired. Check the page again, then email it.');
    try { await deliver(REPORT_WEBHOOK, { email: b.email, tips: b.tips === true, report }); }
    catch (e) { console.error(e.message); return say(502, 'The email did not send. Please try again.'); }
    return say(200, 'Sent. Look for it in your inbox in a few minutes.');
  }
  if (u.pathname !== '/api/scan') { res.writeHead(404).end('Not found'); return; }

  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  let target;
  try {
    const raw = (u.searchParams.get('url') || '').trim();
    target = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(raw) ? raw : 'https://' + raw);
    if (!/^https?:$/.test(target.protocol)) throw 0;
  } catch { send('failed', { message: 'That does not look like a web address. Try example.com/thank-you.' }); res.end(); return; }
  const refuse = message => { send('failed', { message }); res.end(); };
  if (running >= MAX_RUNNING) return refuse('Another check is running. Try again in about 30 seconds.');
  running++;
  if (PUBLIC) {
    let no = null;
    try { await publicAddress(target.hostname); } catch { no = 'No public website was found at that address.'; }
    no ||= limit(visitor(req));
    if (no) { running--; return refuse(no); }
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 100e3);
  res.on('close', () => ac.abort());
  const on = k => u.searchParams.get(k) === '1';
  try {
    const report = await scan(target.href, {
      thanks: on('thanks'), accept: on('accept'), interact: on('interact'), guarded: PUBLIC, signal: ac.signal,
      onStatus: s => send('status', { message: s }), onHit: h => send('hit', h),
    });
    if (REPORT_WEBHOOK && !report.blocked) report.emailId = reports.add(report);
    send('result', report);
  } catch (e) {
    const m = String(e.message || e);
    if (!ac.signal.aborted) console.error(m);
    send('failed', { message: /ERR_NAME_NOT_RESOLVED/.test(m) ? 'No website was found at that address.'
      : /ERR_|Timeout/.test(m) ? 'The page did not load. Check the address, or try again.'
      : /distribution|executable/i.test(m) ? 'Google Chrome was not found on this computer.'
      : 'The check stopped unexpectedly. The terminal has the details.' });
  } finally { clearTimeout(timer); running--; res.end(); }
}).listen(PORT, PUBLIC ? '0.0.0.0' : '127.0.0.1', () => console.log(`Tracking tag checker: http://localhost:${PORT}`));
