// Groups hits per platform and turns them into plain-English findings.

const LEAD = /^(generate_lead|purchase|sign_up|submit_application|contact|book|schedule|form_submit|qualify_lead|close_convert_lead)|lead|enquir|inquir|booking|tour|thank|conversion/i;
const META_CONV = /^(Lead|Purchase|Contact|Schedule|CompleteRegistration|SubmitApplication|StartTrial|Subscribe)$/;
const EMAIL = /[\w.+-]+(@|%40)[\w-]+\.[a-z]{2,}/i;

export const looksLikeThanks = url => /thank|success|confirm|complete|submitted|gracias|merci/i.test(url);

function groupEvents(hits) {
  const ids = new Map();
  for (const h of hits) {
    if (!ids.has(h.id)) ids.set(h.id, { id: h.id, events: [] });
    if (h.kind !== 'event') continue;
    const list = ids.get(h.id).events;
    let e = list.find(x => x.name === h.name);
    if (!e) list.push(e = { name: h.name, count: 0, params: {}, phases: [], key: false, eventId: false, called: false, perPage: {} });
    e.count++;
    Object.assign(e.params, h.params);
    e.key ||= !!h.key;
    e.eventId ||= !!h.eventId;
    e.called ||= !!h.called;
    e.perPage[h.page] = (e.perPage[h.page] || 0) + 1;
    if (h.phase && !e.phases.includes(h.phase)) e.phases.push(h.phase);
  }
  return [...ids.values()];
}

export function buildReport(hits, ctx = {}) {
  const of = v => hits.filter(h => h.vendor === v);
  const uniq = a => [...new Set(a)];
  const gtm = uniq(of('gtm').map(h => h.id));
  const gtag = uniq(of('gtag').map(h => h.id));
  const ga4 = groupEvents(of('ga4'));
  const meta = groupEvents(of('meta'));

  const adsMap = new Map();
  const acct = id => adsMap.get(id) || adsMap.set(id, { id, conversions: [], remarketing: 0, enhanced: false }).get(id);
  for (const id of gtag.filter(i => /^AW-/.test(i))) acct(id);
  for (const h of of('ads')) {
    const a = acct(h.id);
    if (h.kind === 'remarketing') a.remarketing++;
    else if (h.kind === 'enhanced') a.enhanced = true;
    else {
      let c = a.conversions.find(x => x.label === h.name);
      if (!c) a.conversions.push(c = { label: h.name, params: {}, by: {}, phases: [] });
      Object.assign(c.params, h.params);
      a.enhanced ||= h.enhanced;
      // Google reports one conversion to several endpoints, so count the busiest one only.
      c.by[h.endpoint] = (c.by[h.endpoint] || 0) + 1;
      c.count = Math.max(...Object.values(c.by));
      if (h.phase && !c.phases.includes(h.phase)) c.phases.push(h.phase);
    }
  }
  const ads = [...adsMap.values()];
  const others = uniq(of('other').map(h => h.name));
  const banners = uniq(of('banner').map(h => h.name));
  const consent = uniq(of('ga4').map(h => h.consent).filter(Boolean));
  const denied = consent.includes('G100');
  const f = [];
  const add = (level, title, detail) => f.push({ level, title, detail });
  const held = banners.length && !ctx.accepted ? ` This site uses a ${banners[0]} cookie banner, so tags may be waiting for consent. Run it again with "Accept the cookie banner" ticked.` : '';

  // An error page says nothing about the site's real tracking, so make no other claims.
  if (ctx.challenged || ctx.status >= 400) {
    if (ctx.challenged) add('problem', 'The site asked for a robot check', 'It showed a security page instead of the real one, so its tags could not be seen. This says nothing about its tracking.');
    else add('problem', `The site answered with error ${ctx.status}`, 'It may block automated visits, or the address may be wrong. This says nothing about its tracking.');
    return { gtm, gtag, ga4, ads, meta, others, banners, consent, legacy: [], capi: { eventIds: false }, findings: f, blocked: true, ...ctx };
  }
  if (!gtm.length && !gtag.length) add('note', 'No Google tag container found', 'Neither Google Tag Manager nor a direct Google tag loaded from an address this tool recognises.' + held);
  if (gtm.length > 1) add('note', `${gtm.length} Tag Manager containers on one page`, `${gtm.join(', ')}. This can be deliberate, but it is a common cause of double counting.`);

  const ga4Loaded = gtag.some(i => /^G-/.test(i));
  if (!ga4.length) add('problem', ga4Loaded ? 'GA4 loads but sends nothing' : 'No GA4 events seen', (ga4Loaded ? 'The tag is on the page, but no event left it during the visit.' : 'This visit would not appear in GA4.') + held);
  if (ga4.length > 1) add('note', `${ga4.length} GA4 properties receive data`, `${ga4.map(g => g.id).join(', ')}. Check that both are meant to be there.`);
  for (const g of ga4) {
    const pv = g.events.find(e => e.name === 'page_view');
    if (!pv) add('problem', `No page_view for ${g.id}`, 'Other events fire, but the page view itself is missing.');
    else if (Object.values(pv.perPage).some(n => n > 1)) add('problem', `page_view fires more than once for ${g.id}`, 'The same page is counted repeatedly, which inflates views. Usually GA4 is installed twice, for example in GTM and in the site code.');
  }
  for (const m of meta) {
    const pv = m.events.find(e => e.name === 'PageView');
    if (!m.events.length) add('problem', `Meta pixel ${m.id} loads but no event was seen`, 'The page loads the pixel, but did not ask it to send anything during this visit.' + held);
    else if (pv && Object.values(pv.perPage).some(n => n > 1)) add('problem', `Meta PageView fires more than once for ${m.id}`, 'The pixel is probably installed twice.');
  }
  if (!meta.length) add('note', 'No Meta pixel seen', 'Only matters if this business runs Facebook or Instagram ads.' + held);

  if (ctx.thanks) {
    const direct = ' Some sites only fire this after a real form submission, so confirm with one test enquiry.';
    if (ga4.length && !ga4.some(g => g.events.some(e => e.key || LEAD.test(e.name)))) add('problem', 'No GA4 lead event on this thank you page', 'Expected something like generate_lead.' + direct);
    if (!ads.some(a => a.conversions.length)) add('problem', 'No Google Ads conversion on this thank you page', (ads.length ? 'The Google Ads tag is here, but no conversion fired.' : 'No Google Ads tag was seen. The account may import conversions from GA4 instead.') + direct);
    if (meta.length && !meta.some(m => m.events.some(e => META_CONV.test(e.name)))) add('problem', 'No Meta conversion event on this thank you page', 'Expected something like Lead or Contact.' + direct);
  }
  for (const a of ads) for (const c of a.conversions) {
    if (c.count > 1) add('problem', `Google Ads conversion ${c.label} fires ${c.count} times`, 'One enquiry could be counted more than once.');
    if (!c.params.value || +c.params.value === 0) add('problem', `Google Ads conversion ${c.label} has no value`, 'Without a value, Google Ads cannot report or bid on return.');
  }
  const metaConv = meta.flatMap(m => m.events.filter(e => META_CONV.test(e.name)));
  if (metaConv.some(e => !e.eventId)) add('note', 'Meta conversion has no event ID', 'If CAPI is also running, Meta needs a matching event ID to avoid counting the same lead twice.');
  if (hits.some(h => EMAIL.test(h.page || '') || Object.values(h.params || {}).some(v => EMAIL.test(v)))) add('problem', 'An email address is being sent to a tracking platform', 'It appears in the page address or an event detail. Google and Meta do not allow unhashed personal data there.');
  if (of('ua').length) add('note', 'Old Universal Analytics tag still running', 'Google shut it down, so it collects nothing and can be removed.');
  if (denied) add('note', 'Google consent is set to denied', 'Google receives limited, cookieless signals until the visitor accepts.' + held);
  else if (banners.length && !consent.length && !ctx.accepted && ga4.length) add('note', 'Tags fire without a Google consent signal', `A ${banners[0]} banner is present, but GA4 hits carry no consent status.`);

  f.sort((a, b) => (a.level === 'problem' ? 0 : 1) - (b.level === 'problem' ? 0 : 1));
  return { gtm, gtag, ga4, ads, meta, others, banners, consent, legacy: uniq(of('ua').map(h => h.id)),
    capi: { eventIds: meta.some(m => m.events.some(e => e.eventId)) }, findings: f, ...ctx };
}
