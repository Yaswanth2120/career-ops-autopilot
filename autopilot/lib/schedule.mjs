// autopilot/lib/schedule.mjs — render the launchd plist for scheduled runs.

import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

// Morning, midday, evening. launchd runs a slot missed during sleep once on
// wake; scheduled-run.sh waits for the network before starting.
export const DEFAULT_SCHEDULE = Object.freeze([
  { Hour: 8, Minute: 0 },
  { Hour: 13, Minute: 0 },
  { Hour: 18, Minute: 0 },
]);

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function renderPlist({ label, wrapper, task, nodeBin, workingDirectory, logDir, times = DEFAULT_SCHEDULE, extraArgs = [] }) {
  for (const t of times) {
    if (!Number.isInteger(t.Hour) || t.Hour < 0 || t.Hour > 23 || !Number.isInteger(t.Minute) || t.Minute < 0 || t.Minute > 59) {
      throw new Error(`bad schedule time ${JSON.stringify(t)}`);
    }
  }
  const args = ['/bin/bash', wrapper, task, ...extraArgs].map(a => `    <string>${esc(a)}</string>`).join('\n');
  const slots = times.map(t => `    <dict><key>Hour</key><integer>${t.Hour}</integer><key>Minute</key><integer>${t.Minute}</integer></dict>`).join('\n');
  const path = [dirname(nodeBin), join(homedir(), '.local', 'bin'), '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${esc(label)}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>WorkingDirectory</key>
  <string>${esc(workingDirectory)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${esc(path)}</string>
    <key>AUTOPILOT_NODE</key>
    <string>${esc(nodeBin)}</string>
  </dict>
  <key>StartCalendarInterval</key>
  <array>
${slots}
  </array>
  <key>ProcessType</key>
  <string>Background</string>
  <key>LowPriorityIO</key>
  <true/>
  <key>Nice</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${esc(`${logDir}/launchd-${task}.out`)}</string>
  <key>StandardErrorPath</key>
  <string>${esc(`${logDir}/launchd-${task}.err`)}</string>
</dict>
</plist>
`;
}
