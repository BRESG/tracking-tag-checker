// Meta's script does not send events in automated browsers. This runs inside the page and
// notes each fbq() call the site makes, without changing what the call does.
export function watchFbq() {
  if (window !== window.top) return;
  let real;
  const pending = {};
  const sig = a => { try { return JSON.stringify(a); } catch { return String(a[0]) + a[1]; } };
  const log = a => {
    try { if (/^(init|track|trackCustom|trackSingle|trackSingleCustom)$/.test(a[0])) window.__tagCheckerFbq(JSON.stringify(a)); } catch {}
  };
  const wrap = fn => {
    let queue = fn.queue, call = fn.callMethod, wrapped;
    const patch = q => {
      if (!Array.isArray(q) || q.__seen) return q;
      const push = q.push;
      Object.defineProperty(q, '__seen', { value: true });
      Object.defineProperty(q, 'push', { configurable: true, writable: true, value(...items) {
        for (const i of items) { const a = [...i], s = sig(a); pending[s] = (pending[s] || 0) + 1; log(a); }
        return push.apply(this, items);
      } });
      return q;
    };
    const wrapCall = f => typeof f !== 'function' ? f : function (...a) {
      const s = sig(a);
      if (pending[s] > 0) pending[s]--; else log(a); // queued calls are replayed once the script loads
      return f.apply(this, a);
    };
    patch(queue); wrapped = wrapCall(call);
    Object.defineProperty(fn, 'queue', { configurable: true, enumerable: true, get: () => queue, set: v => { queue = patch(v); } });
    Object.defineProperty(fn, 'callMethod', { configurable: true, enumerable: true, get: () => wrapped, set: v => { wrapped = wrapCall(v); } });
  };
  Object.defineProperty(window, 'fbq', { configurable: true, enumerable: true, get: () => real, set: v => {
    if (typeof v === 'function' && v !== real) { try { wrap(v); } catch {} }
    real = v;
  } });
}

/** Turns recorded fbq() calls into hits, for pixels whose events never reached the network. */
export function callsToHits(calls, hits) {
  const sent = new Set(hits.filter(h => h.vendor === 'meta' && h.kind === 'event').map(h => h.id));
  const ids = new Set(hits.filter(h => h.vendor === 'meta').map(h => h.id)), out = [];
  for (const { args } of calls) if (args[0] === 'init' && args[1]) ids.add(String(args[1]));
  for (const { args, phase, page } of calls) {
    if (args[0] === 'init') continue;
    const single = /^trackSingle/.test(args[0]);
    const [name, params, opts] = single ? args.slice(2) : args.slice(1);
    for (const id of single ? [String(args[1])] : ids) {
      if (!sent.has(id) && name) out.push({ vendor: 'meta', kind: 'event', id, name: String(name), page, phase, called: true,
        params: params && typeof params === 'object' ? params : {}, eventId: opts?.eventID || null });
    }
  }
  return out;
}
