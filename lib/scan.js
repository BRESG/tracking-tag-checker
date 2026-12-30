import { chromium } from 'playwright-core';
import { parseRequest } from './parse.js';
import { buildReport } from './report.js';
import { startProxy } from './guard.js';
import { watchFbq, callsToHits } from './meta-calls.js';

const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const ACCEPT_IDS = '#onetrust-accept-btn-handler, #CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll, .cky-btn-accept, .iubenda-cs-accept-btn, .cmplz-accept, #didomi-notice-agree-button';
const ACCEPT_TEXT = /^\s*(accept|accept all|accept all cookies|accept cookies|allow all|allow all cookies|agree|i agree|got it)\s*$/i;

// A robot check often arrives as a normal 200 page: very little text, plus one of these phrases.
const ROBOT_CHECK = /security check|(i am|i'm|are you|you are|you're) (a )?(not a robot|human)|checking your browser|just a moment|unusual traffic|pardon our interruption|request unsuccessful|access denied/i;

async function isRobotCheck(page) {
  const own = await page.evaluate(() => `${document.title}\n${document.body?.innerText || ''}`).catch(() => '');
  if (own.trim().length > 800) return false;
  const frames = await Promise.all(page.frames().slice(1, 8).map(f => Promise.race([
    f.evaluate(() => document.body?.innerText || '').catch(() => ''), new Promise(r => setTimeout(r, 1000, '')),
  ])));
  return ROBOT_CHECK.test([own, ...frames].join('\n'));
}

/** Visits a page, records tracking hits and stops them before they reach the platforms. */
export async function scan(url, { thanks = false, accept = false, interact = true, guarded = false, onStatus = () => {}, onHit = () => {}, signal } = {}) {
  const proxy = guarded ? await startProxy() : null;
  const browser = await chromium.launch({
    channel: process.env.CHROME_CHANNEL || 'chrome', headless: true, chromiumSandbox: process.env.CHROME_SANDBOX !== '0',
    ...(proxy && { proxy: { server: proxy.url, bypass: '<-loopback>' }, args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] }),
  }).catch(e => { proxy?.close(); throw e; });
  const stop = () => { proxy?.close(); return browser.close().catch(() => {}); };
  signal?.addEventListener('abort', stop);
  if (signal?.aborted) await stop();
  try {
    // Service workers are blocked because their requests could slip past interception.
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block', acceptDownloads: false });
    const hits = [], calls = [];
    let phase = 'load';

    await context.route('**/*', async route => {
      const r = route.request();
      let body = '';
      try { body = r.postDataBuffer()?.toString('utf8') || ''; } catch {}
      const { hits: found, send } = parseRequest(r.url(), body);
      for (const h of hits.length < 1000 ? found : []) { h.phase = phase; hits.push(h); onHit(h); }
      try {
        if (!send) return await route.continue();
        const origin = r.headers().origin;
        await route.fulfill({
          status: 200, contentType: 'image/gif', body: GIF,
          headers: origin ? { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' } : {},
        });
      } catch {}
    });

    await context.exposeBinding('__tagCheckerFbq', ({ page: p }, json) => {
      try { calls.push({ args: JSON.parse(json), phase, page: p.url() }); } catch {}
    });
    await context.addInitScript(watchFbq);

    const page = await context.newPage();
    context.on('page', p => { if (p !== page) p.close().catch(() => {}); });
    onStatus('Opening the page');
    const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForLoadState('load', { timeout: 15000 }).catch(() => {});
    onStatus('Watching for tags');
    await page.waitForTimeout(6000);

    let accepted = false;
    if (accept) {
      onStatus('Accepting the cookie banner');
      for (const b of [page.locator(ACCEPT_IDS).first(), page.getByRole('button', { name: ACCEPT_TEXT }).first()]) {
        try { await b.click({ timeout: 1500 }); accepted = true; phase = 'consent'; break; } catch {}
      }
      if (accepted) await page.waitForTimeout(6000);
    }

    const title = await page.title().catch(() => '');
    const finalUrl = page.url();
    const shot = await page.screenshot({ type: 'jpeg', quality: 60, timeout: 10000 }).catch(() => null);

    // Real tags mean the real page loaded, whatever its wording.
    const challenged = !hits.some(h => h.vendor !== 'banner') && await isRobotCheck(page);

    if (interact && !challenged) {
      onStatus('Scrolling like a visitor');
      phase = 'scroll';
      for (let i = 1; i <= 8; i++) {
        await page.evaluate(n => window.scrollTo(0, document.documentElement.scrollHeight * n / 8), i).catch(() => {});
        await page.waitForTimeout(300);
      }
      // GA4 batches events for about five seconds, so wait before the next step to label them correctly.
      await page.waitForTimeout(5500);
      onStatus('Tapping phone, email and WhatsApp links');
      phase = 'contact click';
      await page.evaluate(() => {
        const sel = ['a[href^="tel:"]', 'a[href^="mailto:"]', 'a[href*="wa.me/"], a[href*="api.whatsapp.com"]'];
        // Keeps the click from opening a dialler, mail app or new page; tags still see it.
        window.addEventListener('click', e => e.preventDefault(), true);
        for (const s of sel) document.querySelector(s)?.click();
      }).catch(() => {});
    }

    if (!challenged) {
      onStatus('Waiting for late events');
      await page.waitForTimeout(6000);
      phase = 'leaving';
      await page.goto('about:blank').catch(() => {});
      await page.waitForTimeout(700);
    }

    return {
      ...buildReport([...hits, ...callsToHits(calls, hits)], { status: res?.status() ?? 0, challenged, thanks, accepted, acceptAsked: accept }),
      url, finalUrl, title, screenshot: shot ? shot.toString('base64') : null, scannedAt: new Date().toISOString(),
    };
  } finally {
    signal?.removeEventListener('abort', stop);
    await stop();
  }
}
