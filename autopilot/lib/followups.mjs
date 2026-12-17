// autopilot/lib/followups.mjs — follow-up and outreach drafts for the approval queue.
//
// Drafts come from templates filled ONLY with facts the system already holds:
// the tracker row (company, role, applied date), the candidate's name from
// config/profile.yml, a contact the user saved, and project names that
// fit-score.mjs matched in cv.md. No model writes them, so nothing can be
// invented and nothing costs money. The user edits, approves, sends from their
// own mail client or LinkedIn, then records the send. Nothing here sends.
//
// Timing comes from followup-cadence.mjs (the repo's cadence engine), so the
// autopilot queue and the `followup` mode agree on what is due.

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// Phrases the followup mode bans (modes/followup.md → Rules).
export const BANNED = [/just checking in/i, /just following up/i, /touching base/i, /circling back/i, /—/];

const prettyDate = iso => {
  const m = String(iso ?? '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  return `${months[Number(m[2]) - 1]} ${Number(m[3])}`;
};

const firstName = full => String(full ?? '').trim().split(/\s+/)[0] || '';

/** The first saved contact with an email (cadence entry.contacts), if any. */
export function pickRecipient(entry) {
  const c = (entry.contacts ?? []).find(x => x?.email) ?? (entry.contacts ?? [])[0];
  if (!c) return { recipient: null, greeting: 'Hi there' };
  const name = c.name ? firstName(c.name) : '';
  return { recipient: c.email ?? c.name ?? null, greeting: name ? `Hi ${name}` : 'Hi there' };
}

function projectLine(projects) {
  const p = (projects ?? []).find(Boolean);
  return p ? `One project on my resume that is close to this work is ${p}.` : null;
}

/**
 * Build the draft for one cadence entry, or null when no draft fits
 * (not due, cold, or a status this module does not draft for).
 *
 * @param {object} entry     followup-cadence.mjs entry
 * @param {object} o
 * @param {string} o.candidateName
 * @param {string[]} [o.projects]   project names matched in cv.md for this job
 */
export function draftForEntry(entry, { candidateName, projects = [] }) {
  if (!['overdue', 'urgent'].includes(entry.urgency)) return null;
  const { recipient, greeting } = pickRecipient(entry);
  const role = entry.role || 'the open role';
  const company = entry.company || 'your team';
  const sign = `Best,\n${candidateName}`;
  const applied = prettyDate(entry.appliedDate ?? entry.date);
  const proj = projectLine(projects);
  const status = String(entry.status ?? '').toLowerCase();
  const count = Number(entry.followupCount ?? 0);

  if (status === 'interview') {
    return {
      kind: 'thankyou',
      dedupeKey: `thankyou:${entry.num}:${count}`,
      channel: recipient?.includes('@') ? 'email' : 'linkedin',
      recipient,
      subject: `Thank you: ${role} conversation`,
      body: [
        `${greeting},`,
        '',
        `Thank you for taking the time to talk with me about the ${role} role at ${company}. I enjoyed learning more about the team and the work, and I'm still very interested.`,
        '',
        'If there is anything else you need from me for the next step, I am happy to send it.',
        '',
        sign,
      ].join('\n'),
    };
  }

  if (status !== 'applied') return null;
  if (count >= 2) return null; // cold: the followup mode suggests closing instead

  const opening = count === 0
    ? `I applied for the ${role} role at ${company}${applied ? ` on ${applied}` : ''} and wanted to share why I think I'm a strong fit.`
    : `I wrote a little while ago about the ${role} role at ${company} and wanted to add one more note.`;
  const lines = [`${greeting},`, '', opening];
  if (proj) lines.push('', proj);
  lines.push('', count === 0
    ? 'If it would help, I would be glad to set up a short call this week or next.'
    : 'I would still welcome the chance to talk if the role is open.');
  lines.push('', sign);
  return {
    kind: 'followup',
    dedupeKey: `followup:${entry.num}:${count}`,
    channel: recipient?.includes('@') ? 'email' : 'linkedin',
    recipient,
    subject: count === 0 ? `${role} application: ${candidateName}` : `Re: ${role} application`,
    body: lines.join('\n'),
  };
}

/**
 * A short LinkedIn connection note (LinkedIn caps notes at 300 characters).
 * The contact is someone the user named; this never finds or guesses people.
 */
export function outreachDraft({ contactName, company, role, candidateName, projects = [] }) {
  if (!contactName) throw new Error('a contact name is required (career-ops never guesses contacts)');
  const hi = `Hi ${firstName(contactName)},`;
  const proj = (projects ?? []).find(Boolean);
  const parts = [
    hi,
    `I applied for the ${role} role at ${company}${proj ? ` and have built related work (${proj})` : ''}.`,
    "I'd value connecting and hearing how your team works.",
    `${firstName(candidateName)}`,
  ];
  let body = parts.join(' ');
  if (body.length > 300) body = [hi, `I applied for the ${role} role at ${company}.`, "I'd value connecting.", firstName(candidateName)].join(' ');
  return { kind: 'outreach', channel: 'linkedin', recipient: contactName, subject: null, body: body.slice(0, 300) };
}

/** Problems in a draft body: banned phrases, leftover placeholders, length. */
export function lintDraft({ kind, body }) {
  const issues = [];
  for (const re of BANNED) if (re.test(body)) issues.push(`contains a banned phrase (${re.source})`);
  if (/[[{]\s*[A-Za-z _-]+\s*[\]}]/.test(body)) issues.push('contains a placeholder in brackets');
  const words = body.split(/\s+/).filter(Boolean).length;
  if (kind !== 'outreach' && words > 150) issues.push(`is ${words} words (keep follow-ups under 150)`);
  if (kind === 'outreach' && body.length > 300) issues.push(`is ${body.length} characters (LinkedIn notes cap at 300)`);
  return issues;
}

// ── data/follow-ups.md (the cadence engine's history) ──────────────

export const FOLLOWUPS_HEADER = [
  '# Follow-ups',
  '',
  '| num | appNum | date | company | role | channel | contact | notes |',
  '|---|---|---|---|---|---|---|---|',
].join('\n');

const cellSafe = v => String(v ?? '').replace(/[\r\n]+/g, ' ').replace(/[\u0000-\u001F\u007F]/g, '').replace(/\s*\|\s*/g, ' / ').trim();

/**
 * Append one sent-follow-up row. Callers hold withFollowupsLock. Returns the
 * row number. Format matches modes/followup.md Step 5 and the web UI.
 */
export function appendFollowupRow(file, { appNum, date, company, role, channel, contact, notes }) {
  let content = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (!content.includes('| num | appNum |')) content = `${content.trimEnd() ? `${content.trimEnd()}\n\n` : ''}${FOLLOWUPS_HEADER}\n`;
  let max = 0;
  for (const line of content.split('\n')) {
    const m = line.match(/^\|\s*(\d+)\s*\|/);
    if (m) max = Math.max(max, Number(m[1]));
  }
  const num = max + 1;
  const row = `| ${num} | ${cellSafe(appNum)} | ${cellSafe(date)} | ${cellSafe(company)} | ${cellSafe(role)} | ${cellSafe(channel)} | ${cellSafe(contact) || '-'} | ${cellSafe(notes)} |`;
  // Insert after the last table row so directive lines below the table stay put.
  const lines = content.replace(/\n+$/, '').split('\n');
  let at = lines.length;
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].startsWith('|')) { at = i + 1; break; }
  lines.splice(at, 0, row);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${lines.join('\n')}\n`);
  return num;
}

export const CHANNEL_LABEL = { email: 'Email', linkedin: 'LinkedIn', phone: 'Phone', event: 'Other', referral: 'Other', other: 'Other' };
