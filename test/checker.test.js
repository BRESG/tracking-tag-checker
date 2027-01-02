import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { parseRequest } from '../lib/parse.js';
import { buildReport } from '../lib/report.js';
import { callsToHits } from '../lib/meta-calls.js';
import { publicAddress, limiter } from '../lib/guard.js';
import { scan } from '../lib/scan.js';
import { reportStore, validEmail, summary } from '../lib/email.js';

test('libraries load, hits are held', () => {
  assert.deepEqual(parseRequest('https://www.googletagmanager.com/gtm.js?id=GTM-ABC'), { hits: [{ vendor: 'gtm', kind: 'load', id: 'GTM-ABC' }], send: false });
  assert.equal(parseRequest('https://www.google-analytics.com/g/collect?v=2&tid=G-A&en=page_view').send, true);
  assert.equal(parseRequest('https://example.com/collect?v=2&tid=5').send, false);
  assert.equal(parseRequest('https://www.google.com/search?q=x').send, false);
});

test('thank you page without conversions is flagged', () => {
  const { hits } = parseRequest('https://www.google-analytics.com/g/collect?v=2&tid=G-A&en=page_view&dl=x');
  const t = buildReport(hits, { thanks: true, status: 200 }).findings.map(f => f.title).join('|');
  assert.match(t, /No GA4 lead event/); assert.match(t, /No Google Ads conversion/);
});

test('email in a page address is flagged', () => {
  const { hits } = parseRequest('https://www.google-analytics.com/g/collect?v=2&tid=G-A&en=page_view&dl=' + encodeURIComponent('https://x.com/?e=a%40b.com'));
  assert.ok(buildReport(hits, {}).findings.some(f => /email address/.test(f.title)));
});

test('blocked page makes no tracking claims', () => {
  const r = buildReport([], { status: 403, thanks: true });
  assert.equal(r.findings.length, 1); assert.ok(r.blocked);
});

test('fbq calls fill in pixels that sent nothing', () => {
  const calls = [['init', '9'], ['track', 'PageView'], ['track', 'Lead', { value: 5 }, { eventID: 'z' }]].map(args => ({ args, phase: 'load', page: 'x' }));
  assert.deepEqual(callsToHits(calls, []).map(h => [h.id, h.name, h.eventId]), [['9', 'PageView', null], ['9', 'Lead', 'z']]);
  assert.equal(callsToHits(calls, [{ vendor: 'meta', kind: 'event', id: '9', name: 'PageView' }]).length, 0);
});

test('private addresses are refused', async () => {
  for (const h of ['127.0.0.1', 'localhost', '10.1.2.3', '169.254.169.254', '192.168.1.1', '[::1]', '[::ffff:10.0.0.1]', '0.0.0.0']) await assert.rejects(publicAddress(h), h);
  assert.equal(await publicAddress('8.8.8.8'), '8.8.8.8');
});

test('visitor and daily limits', () => {
  const l = limiter({ perVisitor: 2, windowMs: 1000, perDay: 3 });
  assert.equal(l('a', 0), null); assert.equal(l('a', 1), null); assert.match(l('a', 2), /limit for now/);
  assert.equal(l('b', 3), null); assert.match(l('c', 4), /used up/);
});

test('guarded browser cannot reach this machine', { timeout: 60000 }, async t => {
  let reached = 0;
  const srv = http.createServer((q, s) => { reached++; s.end('private'); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); t.after(() => srv.close());
  const r = await scan(`http://127.0.0.1:${srv.address().port}/`, { guarded: true, interact: false }).catch(() => ({ status: 403 }));
  assert.equal(reached, 0); assert.equal(r.status, 403);
});

test('server sends the page, its files and nothing else', async t => {
  const port = 4399, at = p => fetch(`http://localhost:${port}${p}`);
  const child = spawn(process.execPath, [new URL('../server.js', import.meta.url).pathname.replaceAll('%20', ' ')], { env: { ...process.env, PORT: port, PUBLIC: '' } });
  t.after(() => child.kill());
  await new Promise((ok, no) => { child.stdout.once('data', ok); child.once('exit', no); });
  const html = await (await at('/')).text();
  assert.match(html, /og:image" content="http:\/\/localhost:4399\/share\.png"/); assert.ok(!html.includes('{{'));
  assert.ok((await (await at('/example.json')).json()).example);
  assert.equal((await at('/share.png')).headers.get('content-type'), 'image/png');
  for (const p of ['/server.js', '/%2e%2e/server.js', '/index.html', '/constructor']) assert.equal((await at(p)).status, 404, p);
});

test('robot check is reported, a contact form is not', { timeout: 60000 }, async t => {
  const frame = '<p>www.example.com Additional security check is required</p><label>I am human</label>';
  const pages = {
    '/wall': `<iframe srcdoc="${frame}"></iframe>`,
    '/form': `<title>Contact us</title><h1>Contact us</h1><p>${'We would love to hear from you. '.repeat(40)}</p><label>I'm not a robot</label>`,
    '/plain': '<title>Thank you</title><h1>Thank you, we will call you soon.</h1>',
  };
  const srv = http.createServer((q, s) => { s.setHeader('content-type', 'text/html'); s.end(pages[q.url] || ''); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); t.after(() => srv.close());
  const [wall, form, plain] = await Promise.all(Object.keys(pages).map(p => scan(`http://127.0.0.1:${srv.address().port}${p}`, { interact: false })));
  assert.ok(wall.blocked); assert.equal(wall.findings.length, 1); assert.match(wall.findings[0].title, /robot check/);
  for (const r of [form, plain]) { assert.ok(!r.blocked); assert.ok(r.findings.some(f => /No GA4/.test(f.title))); }
});

test('full scan of the sample page', { timeout: 90000 }, async t => {
  let leaked = 0;
  const html = await readFile(new URL('../sample/index.html', import.meta.url));
  const srv = http.createServer((q, s) => { if (q.url.includes('/collect')) leaked++; s.setHeader('content-type', 'text/html'); s.end(html); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const r = await scan(`http://127.0.0.1:${srv.address().port}/thank-you`, { thanks: true });
  const ev = (l, id) => Object.fromEntries(l.find(x => x.id === id).events.map(e => [e.name, e.count]));
  assert.deepEqual(ev(r.ga4, 'G-TEST000001'), { page_view: 2, scroll: 1, phone_click: 1 });
  assert.deepEqual(ev(r.ga4, 'G-TEST000002'), { page_view: 1, generate_lead: 1 });
  assert.deepEqual(ev(r.meta, '111222333444555'), { PageView: 1, Lead: 1 });
  assert.equal(r.ads[0].conversions[0].count, 1);
  assert.equal(leaked, 0, 'no hit reached the collection endpoint');
  assert.ok(r.findings.some(f => /page_view fires more than once for G-TEST000001/.test(f.title)));
  assert.ok(r.findings.some(f => /has no value/.test(f.title)));
});

const sample = { finalUrl: 'https://x.com/thanks?name=ann', findings: [{ level: 'problem', plain: 'No lead', why: 'Why.', fix: 'Do this.' }, { level: 'note', plain: 'Two accounts', why: 'Check.' }] };

test('emailed report has the fixes and no private address details', () => {
  const t = summary(sample);
  assert.match(t, /1 thing to fix/); assert.match(t, /How to fix it: Do this\./); assert.ok(!t.includes('ann'));
});

test('report ids expire and can be used twice', () => {
  const s = reportStore(), id = s.add(sample, 0);
  assert.equal(s.take('nope', 1), null); assert.ok(s.take(id, 1)); assert.ok(s.take(id, 2)); assert.equal(s.take(id, 3), null);
  const late = s.add(sample, 0); assert.equal(s.take(late, 31 * 60e3), null);
});

test('email addresses are checked', () => {
  for (const e of ['a@b.co', 'first.last+x@shop.example.com']) assert.ok(validEmail(e), e);
  for (const e of ['', 'a@b', 'a b@c.com', 'a@b.com,c@d.com', 'a@b.com\nBcc: x@y.com', null, {}]) assert.ok(!validEmail(e), String(e));
});

test('report is emailed end to end, and only from a real check', { timeout: 90000 }, async t => {
  const got = [];
  const hook = http.createServer(async (q, s) => { let b = ''; for await (const c of q) b += c; got.push(JSON.parse(b)); s.end('ok'); });
  const site = http.createServer((q, s) => { s.setHeader('content-type', 'text/html'); s.end('<title>Shop</title><h1>Shop</h1>'); });
  for (const s of [hook, site]) { await new Promise(r => s.listen(0, '127.0.0.1', r)); t.after(() => s.close()); }
  const port = 4398, base = `http://localhost:${port}`;
  const child = spawn(process.execPath, [new URL('../server.js', import.meta.url).pathname.replaceAll('%20', ' ')], { env: { ...process.env, PORT: port, PUBLIC: '', REPORT_WEBHOOK: `http://127.0.0.1:${hook.address().port}/` } });
  t.after(() => child.kill());
  await new Promise((ok, no) => { child.stdout.once('data', ok); child.once('exit', no); });
  const post = (b, h = {}) => fetch(base + '/api/email', { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: typeof b === 'string' ? b : JSON.stringify(b) });
  assert.equal((await post({ id: 'made-up', email: 'a@b.co' })).status, 410);
  assert.equal((await post('x'.repeat(5000))).status, 400);
  assert.equal((await post({ id: 'x', email: 'a@b.co' }, { 'sec-fetch-site': 'cross-site' })).status, 403);
  const sse = await (await fetch(`${base}/api/scan?url=${encodeURIComponent(`http://127.0.0.1:${site.address().port}/`)}`)).text();
  const report = JSON.parse(sse.match(/event: result\ndata: (.*)/)[1]);
  assert.equal((await post({ id: report.emailId, email: 'bad' })).status, 400);
  assert.equal((await post({ id: report.emailId, email: 'a@b.co', report: 'my own text' })).status, 200);
  assert.equal(got.length, 1); assert.equal(got[0].marketing_ok, 'no'); assert.ok(!JSON.stringify(got).includes('my own text')); assert.match(got[0].report, /Your tracking report/);
});
