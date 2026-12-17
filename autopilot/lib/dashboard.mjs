// autopilot/lib/dashboard.mjs — a self-contained local HTML dashboard.
//
// One static file under data/ (gitignored, personal data): no server, no
// external requests, no scripts (the CSP forbids them). Every value from the
// store or a posting is HTML-escaped, since company names and titles come from
// untrusted job boards.

const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeUrl = u => (/^https?:\/\//i.test(String(u ?? '')) ? esc(u) : '#');

function table(headers, rows) {
  if (!rows.length) return '<p class="muted">Nothing here.</p>';
  return `<div class="scroll"><table><thead><tr>${headers.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

const pct = v => (v == null ? '–' : `${v}%`);
const ELIG = { potentially_eligible: ['ok', 'eligible'], requires_verification: ['warn', 'verify'], explicitly_ineligible: ['bad', 'blocked'] };
const badge = e => { const [cls, label] = ELIG[e] ?? ['', e ?? '–']; return `<span class="badge ${cls}">${esc(label)}</span>`; };

/**
 * @param {object} o
 * @param {object} o.analytics   computeAnalytics output
 * @param {object} o.digest      buildDigest output
 * @param {object[]} o.shortlist jobs (id, company, title, fit_score, priority, eligibility, url)
 * @param {object[]} o.queue     jobs awaiting approval
 * @param {object[]} o.drafts    pending + approved drafts
 * @param {object[]} o.runs      recent runs
 * @param {string} o.generated   local timestamp label
 */
export function renderDashboard({ analytics: a, digest: d, shortlist, queue, drafts, runs, generated }) {
  const funnelRows = rows => rows.map(r => [esc(r.key), r.discovered, r.eligible, r.high, r.prepared, r.applied, r.heard_back, r.interview, pct(r.response_rate), pct(r.interview_rate)]);
  const funnelHead = ['', 'Found', 'Eligible', 'High', 'Prepared', 'Applied', 'Heard back', 'Interview', 'Resp. %', 'Intv. %'];
  const tiles = [
    ['Needs you', d.needs.length],
    ['High priority', a.totals.high],
    ['Awaiting approval', queue.length],
    ['Applied', a.totals.applied + (a.manual?.applied ?? 0)],
    ['Drafts pending', d.drafts.pending ?? 0],
  ];
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>career-ops autopilot</title>
<style>
:root { --bg:#f7f7f5; --panel:#fff; --text:#1d1d1b; --muted:#6b6b66; --line:#e3e3de; --accent:#2f5d8a; --ok:#2e7d4f; --warn:#a86b00; --bad:#b3261e; }
@media (prefers-color-scheme: dark) { :root { --bg:#151514; --panel:#1f1f1d; --text:#ecece8; --muted:#a0a09a; --line:#33332f; --accent:#7fb0e0; --ok:#6cc68f; --warn:#e0b050; --bad:#f08a80; } }
* { box-sizing:border-box; } body { margin:0; background:var(--bg); color:var(--text); font:14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
main { max-width:1100px; margin:0 auto; padding:24px 16px 48px; }
h1 { font-size:20px; margin:0 0 4px; } h2 { font-size:15px; margin:28px 0 10px; } .muted { color:var(--muted); }
.tiles { display:grid; grid-template-columns:repeat(auto-fit, minmax(150px, 1fr)); gap:10px; margin-top:16px; }
.tile { background:var(--panel); border:1px solid var(--line); border-radius:8px; padding:12px; } .tile b { display:block; font-size:24px; font-variant-numeric:tabular-nums; }
.panel { background:var(--panel); border:1px solid var(--line); border-radius:8px; padding:4px 12px 12px; }
.scroll { overflow-x:auto; } table { border-collapse:collapse; width:100%; font-variant-numeric:tabular-nums; }
th, td { text-align:left; padding:6px 8px; border-bottom:1px solid var(--line); white-space:nowrap; } td:first-child { white-space:normal; }
th { color:var(--muted); font-weight:500; font-size:12px; } a { color:var(--accent); }
.badge { font-size:12px; padding:1px 6px; border-radius:4px; border:1px solid currentColor; } .ok { color:var(--ok); } .warn { color:var(--warn); } .bad { color:var(--bad); }
ul { margin:8px 0; padding-left:20px; } code { font-size:12px; }
.note { border-left:3px solid var(--warn); padding:6px 10px; background:var(--panel); margin:12px 0; }
</style></head><body><main>
<h1>career-ops autopilot</h1>
<div class="muted">Generated ${esc(generated)} · local file, personal data: do not share · refresh with <code>node autopilot/cli.mjs dashboard</code></div>
<div class="tiles">${tiles.map(([k, v]) => `<div class="tile"><span class="muted">${esc(k)}</span><b>${esc(v)}</b></div>`).join('')}</div>

<h2>Needs you</h2>
<div class="panel"><ul>${d.needs.length ? d.needs.map(n => `<li>${esc(n)}</li>`).join('') : '<li class="muted">Nothing right now.</li>'}</ul></div>

<h2>Approval queue</h2>
<div class="panel">${table(['#', 'Company | role', 'Fit', 'Visa'], queue.map(j => [j.id, `<a href="${safeUrl(j.url)}">${esc(j.company)} | ${esc(j.title)}</a>`, esc(j.fit_score), badge(j.eligibility)]))}</div>

<h2>Shortlist (top ${shortlist.length})</h2>
<div class="panel">${table(['#', 'Company | role', 'Fit', 'Priority', 'Visa', 'Stage'], shortlist.map(j => [j.id, `<a href="${safeUrl(j.url)}">${esc(j.company)} | ${esc(j.title)}</a>`, esc(j.fit_score), esc(j.priority), badge(j.eligibility), esc(j.stage)]))}</div>

<h2>Message drafts</h2>
<div class="panel">${table(['#', 'Status', 'Kind', 'Channel', 'Company | role'], drafts.map(x => [x.id, esc(x.status), esc(x.kind), esc(x.channel), `${esc(x.company)} | ${esc(x.role)}`]))}</div>

<h2>Funnel by ATS / channel</h2>
${a.note ? `<div class="note">${esc(a.note)}</div>` : ''}
<div class="panel">${table(funnelHead, funnelRows([...a.by_family, a.totals, ...(a.manual ? [a.manual] : [])]))}</div>

<h2>By fit priority</h2>
<div class="panel">${table(funnelHead, funnelRows(a.by_priority))}</div>

<h2>By eligibility class</h2>
<div class="panel">${table(funnelHead, funnelRows(a.by_eligibility))}
<p class="muted">Blockers: ${a.eligibility_blockers.map(b => `${esc(b.rule_id)} ${b.n}`).join(' · ') || 'none'}. A screening aid, not legal advice.</p></div>

<h2>By resume version</h2>
<div class="panel">${table(funnelHead, funnelRows(a.by_resume_version))}</div>

<h2>Run log</h2>
<div class="panel">${table(['Started (UTC)', 'Kind', 'Status'], runs.map(r => [esc(String(r.started_at).slice(0, 16).replace('T', ' ')), esc(r.kind), `<span class="${r.status === 'ok' ? 'ok' : r.status === 'running' ? '' : 'bad'}">${esc(r.status)}</span>`]))}
<p class="muted">Model spend recorded: $${esc(a.cost.usd.toFixed(2))} over ${esc(a.cost.paid_runs)} paid step(s).</p></div>
</main></body></html>
`;
}
