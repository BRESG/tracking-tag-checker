// Turns raw network requests into tracking hits. Pure functions, no browser needed.

const OTHERS = [
  ['TikTok pixel', /(^|\.)analytics\.tiktok\.com$/, /\/api\/v\d+\/pixel/],
  ['LinkedIn Insight Tag', /^px\d*\.ads\.linkedin\.com$/, /./],
  ['Microsoft Ads (UET)', /^bat\.bing\.(com|net)$/, /^\/action/],
  ['Pinterest tag', /^ct\.pinterest\.com$/, /./],
  ['Snapchat pixel', /^tr\d*\.snapchat\.com$/, /./],
  ['X pixel', /^(t\.co|analytics\.twitter\.com)$/, /adsct/],
  ['Reddit pixel', /^(alb|pixel-config)\.reddit\.com$/, /./],
  ['Microsoft Clarity', /\.clarity\.ms$/, /collect/],
];
const LIBRARIES = [
  ['TikTok pixel', /analytics\.tiktok\.com\/i18n\/pixel/],
  ['LinkedIn Insight Tag', /snap\.licdn\.com/],
  ['Microsoft Ads (UET)', /bat\.bing\.com\/bat\.js/],
  ['Pinterest tag', /s\.pinimg\.com\/ct/],
  ['Snapchat pixel', /sc-static\.net\/scevent/],
  ['X pixel', /static\.ads-twitter\.com/],
  ['Reddit pixel', /redditstatic\.com\/ads/],
  ['Microsoft Clarity', /clarity\.ms\/tag/],
  ['Hotjar', /static\.hotjar\.com/],
  ['HubSpot', /js[\w-]*\.(hs-scripts|hs-analytics)\.(com|net)/],
  ['CallRail', /cdn\.callrail\.com/],
];
const BANNERS = [
  ['OneTrust', /cdn\.cookielaw\.org|onetrust/],
  ['Cookiebot', /consent\.cookiebot\.(com|eu)/],
  ['CookieYes', /cookieyes\.com/],
  ['Usercentrics', /usercentrics\.eu/],
  ['iubenda', /iubenda\.com/],
  ['Termly', /app\.termly\.io/],
  ['Complianz', /complianz/],
  ['Didomi', /didomi/],
];

const obj = sp => Object.fromEntries(sp);

export function parseBody(body) {
  if (!body) return {};
  if (/name="[^"]+"\r?\n/.test(body)) {
    const out = {};
    for (const m of body.matchAll(/name="([^"]+)"\r?\n\r?\n([\s\S]*?)\r?\n--/g)) out[m[1]] = m[2];
    return out;
  }
  return obj(new URLSearchParams(body));
}

function ga4Event(p) {
  const params = {};
  for (const [k, v] of Object.entries(p)) {
    const m = k.match(/^epn?\.(.+)$/);
    if (m) params[m[1]] = v;
  }
  if (p.cu) params.currency = p.cu;
  return {
    vendor: 'ga4', kind: 'event', id: p.tid, name: p.en || '(event name not readable)',
    page: p.dl || '', params, key: p._c === '1', consent: p.gcs || null,
  };
}

/** Returns { hits, send }. `send` is true when the request reports data to a platform. */
export function parseRequest(url, body = '') {
  let u;
  try { u = new URL(url); } catch { return { hits: [], send: false }; }
  if (!/^https?:$/.test(u.protocol)) return { hits: [], send: false };
  const q = obj(u.searchParams), host = u.hostname, path = u.pathname;
  const hits = [];

  // Tag libraries (these load normally)
  if (/\/gtm\.js$/.test(path) && /^GTM-/.test(q.id || '')) hits.push({ vendor: 'gtm', kind: 'load', id: q.id });
  else if (/\/gtag\/js$/.test(path) && q.id) hits.push({ vendor: 'gtag', kind: 'load', id: q.id });
  else if (host === 'connect.facebook.net') {
    const m = path.match(/\/signals\/config\/(\d+)/);
    if (m) hits.push({ vendor: 'meta', kind: 'load', id: m[1] });
  }
  if (hits.length) return { hits, send: false };

  // Meta pixel
  if (/(^|\.)facebook\.com$/.test(host)) {
    if (/^\/tr\/?$/.test(path)) {
      const p = { ...q, ...parseBody(body) }, params = {};
      for (const [k, v] of Object.entries(p)) { const m = k.match(/^cd\[(.+)\]$/); if (m) params[m[1]] = v; }
      if (p.id && p.ev) hits.push({ vendor: 'meta', kind: 'event', id: p.id, name: p.ev, page: p.dl || '', params, eventId: p.eid || null });
      return { hits, send: true };
    }
    if (/^\/privacy_sandbox\/pixel/.test(path)) return { hits, send: true };
  }

  // Google Ads and Floodlight
  const google = /(^|\.)(googleadservices\.com|doubleclick\.net|googlesyndication\.com)$/.test(host) || /^(www\.)?google\.[a-z.]+$/.test(host);
  if (google) {
    let m;
    if ((m = path.match(/\/(?:pagead|ccm)\/form-data\/(\d+)/))) {
      return { hits: [{ vendor: 'ads', kind: 'enhanced', id: 'AW-' + m[1] }], send: true };
    }
    if ((m = path.match(/\/pagead\/(viewthroughconversion|conversion|1p-conversion|1p-user-list)\/(\d+)/))) {
      const conv = /^(conversion|1p-conversion)$/.test(m[1]) && q.label;
      hits.push(conv
        ? { vendor: 'ads', kind: 'conversion', id: 'AW-' + m[2], name: q.label, endpoint: host + m[1], page: q.url || '',
            params: { ...(q.value && { value: q.value }), ...(q.currency_code && { currency: q.currency_code }), ...(q.oid && { transaction_id: q.oid }) },
            enhanced: !!q.em && q.em !== 'tv.1' }
        : { vendor: 'ads', kind: 'remarketing', id: 'AW-' + m[2] });
      return { hits, send: true };
    }
    if (/\/activity/.test(path) && /doubleclick\.net$/.test(host)) {
      const src = path.match(/src=(\d+)/), type = path.match(/type=([^;/]+)/), cat = path.match(/cat=([^;/]+)/);
      if (src) hits.push({ vendor: 'other', kind: 'event', name: 'Floodlight', id: `${src[1]} ${type?.[1] || ''}/${cat?.[1] || ''}` });
      return { hits, send: true };
    }
    return { hits, send: /\/(collect|ga-audiences|measurement\/conversion|rmkt)/.test(path) };
  }

  // GA4, including first-party and server-side endpoints. Batched events sit one per body line.
  if (q.v === '2' && /^G-/.test(q.tid || '')) {
    const lines = q.en ? [] : (body || '').split(/\r?\n/).filter(Boolean);
    if (lines.length) for (const l of lines) hits.push(ga4Event({ ...q, ...obj(new URLSearchParams(l)) }));
    else hits.push(ga4Event({ ...q, ...parseBody(body) }));
    return { hits, send: true };
  }
  if (/google-analytics\.com$/.test(host) && /collect$/.test(path)) {
    const p = { ...q, ...parseBody(body) };
    if (/^UA-/.test(p.tid || '')) hits.push({ vendor: 'ua', kind: 'event', id: p.tid, name: p.t || 'hit' });
    return { hits, send: true };
  }

  for (const [name, h, p] of OTHERS) {
    if (h.test(host) && p.test(path)) return { hits: [{ vendor: 'other', kind: 'event', name }], send: true };
  }
  const full = host + path;
  for (const [name, re] of LIBRARIES) if (re.test(full)) hits.push({ vendor: 'other', kind: 'load', name });
  for (const [name, re] of BANNERS) if (re.test(full)) hits.push({ vendor: 'banner', kind: 'load', name });
  return { hits, send: false };
}
