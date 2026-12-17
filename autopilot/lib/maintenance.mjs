// autopilot/lib/maintenance.mjs — keep the store and caches small on an 8 GB laptop.
//
// Only deletes things autopilot itself made and can rebuild: cached JD text for
// jobs that are out of play, its HTTP cache, its own failed-CV diagnostics,
// and old run-log rows. Never touches reports, PDFs, the tracker, cover-letter
// drafts, or anything the user wrote.

import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

const OUT_OF_PLAY = ['ineligible', 'low_priority', 'expired', 'withdrawn'];

/**
 * @param {object} o
 * @param {import('./store.mjs').Store} o.store
 * @param {string} o.dataRoot
 * @param {number} [o.days]        age threshold for caches and diagnostics
 * @param {number} [o.runDays]     keep run-log rows this long
 * @param {boolean} [o.dryRun]
 * @param {number} [o.nowMs]
 */
export function prune({ store, dataRoot, days = 30, runDays = 180, dryRun = false, nowMs = Date.now() }) {
  if (!Number.isFinite(days) || days < 1) throw new Error('days must be >= 1');
  const cutoffIso = new Date(nowMs - days * 864e5).toISOString();
  const runCutoffIso = new Date(nowMs - runDays * 864e5).toISOString();
  const r = { jd_cache: 0, http_cache: 0, diagnostics: 0, runs: 0, bytes: 0, dryRun };

  const placeholders = OUT_OF_PLAY.map(() => '?').join(',');
  const jdSel = `FROM jd_cache WHERE job_id IN (SELECT id FROM jobs WHERE stage IN (${placeholders}) AND updated_at < ?)`;
  r.jd_cache = store.db.prepare(`SELECT COUNT(*) AS n ${jdSel}`).get(...OUT_OF_PLAY, cutoffIso).n;
  r.runs = store.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE started_at < ? AND status != 'running'").get(runCutoffIso).n;

  const oldFiles = (dir, match) => {
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter(match).map(f => join(dir, f)).filter(f => {
      const st = statSync(f);
      return st.isFile() && st.mtimeMs < nowMs - days * 864e5;
    });
  };
  const http = oldFiles(join(dataRoot, 'data', 'cache', 'autopilot'), () => true);
  const diag = oldFiles(join(dataRoot, 'output', 'diagnostics'), f => /^autopilot-cv-[\w-]+\.(html|txt)$/.test(f));
  r.http_cache = http.length;
  r.diagnostics = diag.length;
  r.bytes = [...http, ...diag].reduce((n, f) => n + statSync(f).size, 0);

  if (!dryRun) {
    store.tx(() => {
      store.db.prepare(`DELETE ${jdSel}`).run(...OUT_OF_PLAY, cutoffIso);
      store.db.prepare("DELETE FROM runs WHERE started_at < ? AND status != 'running'").run(runCutoffIso);
    });
    for (const f of [...http, ...diag]) unlinkSync(f);
    store.db.exec('VACUUM');
  }
  return r;
}
