// "Email me this report". The server writes the email itself from a report it made, so nobody can use the form to send their own text.
import { randomUUID } from 'node:crypto';

const KEEP_MS = 30 * 60e3, MAX_KEPT = 50, PER_REPORT = 2;
const EMAIL = /^[^\s@<>"',;:()[\]\\]{1,64}@[a-z\d-]+(\.[a-z\d-]+)+$/i;

export const validEmail = e => typeof e === 'string' && e.length <= 200 && EMAIL.test(e);

/** Keeps only the few lines needed for the email, in memory, for 30 minutes. */
export function reportStore() {
  const kept = new Map();
  const sweep = now => { for (const [id, r] of kept) if (now - r.at > KEEP_MS) kept.delete(id); };
  return {
    add(report, now = Date.now()) {
      sweep(now);
      if (kept.size >= MAX_KEPT) kept.delete(kept.keys().next().value);
      const id = randomUUID();
      kept.set(id, { at: now, sent: 0, text: summary(report), website: new URL(report.finalUrl).host, problems: report.findings.filter(f => f.level === 'problem').length });
      return id;
    },
    take(id, now = Date.now()) {
      sweep(now);
      const r = kept.get(id);
      if (!r || r.sent >= PER_REPORT) return null;
      r.sent++;
      return r;
    },
  };
}

export function summary(r) {
  const fix = r.findings.filter(f => f.level === 'problem'), notes = r.findings.filter(f => f.level !== 'problem');
  return [
    `Your tracking report for ${new URL(r.finalUrl).host}`, '',
    fix.length ? `${fix.length} ${fix.length === 1 ? 'thing' : 'things'} to fix` : 'No problems found on this page', '',
    ...fix.flatMap((f, i) => [`${i + 1}. ${f.plain}`, f.why, ...(f.fix ? [`How to fix it: ${f.fix}`] : []), '']),
    ...(notes.length ? ['Good to know', ...notes.map(f => `- ${f.plain}. ${f.why}`), ''] : []),
    'Want us to fix this? It is $50 an hour. Book a free call: https://zilladigitalmarketing.com/booking-page',
  ].join('\n');
}

/** Hands the report to the CRM workflow, which sends the email. */
export async function deliver(webhook, { email, tips, report }) {
  const r = await fetch(webhook, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10e3),
    body: JSON.stringify({ email, website: report.website, problems: report.problems, report: report.text, marketing_ok: tips ? 'yes' : 'no', source: 'Tracking tag checker' }),
  });
  if (!r.ok) throw new Error(`Report webhook answered ${r.status}`);
}
