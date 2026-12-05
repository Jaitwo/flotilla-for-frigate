// Decides when a problem is worth telling a person about.
//
// A camera that drops one poll and comes back is noise; one that stays down is
// news, once, and again as a reminder if nobody fixes it. This is a small
// state machine over the problems of each poll. Pure: the caller passes the
// time and keeps the state, so it survives a restart and is easy to test.

/**
 * @typedef {import('./health.js').Problem} Problem
 *
 * @typedef {object} AlertState   Serializable; keep it between polls.
 * @property {Record<string, {
 *   bad: number, good: number, open: boolean, openedAt: number|null,
 *   notifiedAt: number|null, severity: string, summary: string, instance: string
 * }>} faults
 *
 * @typedef {object} Notice
 * @property {'opened'|'worse'|'reminder'|'resolved'} kind
 * @property {string} key
 * @property {string} instance
 * @property {string} severity
 * @property {string} summary
 * @property {number|null} since   when the fault opened (ms since epoch)
 */

export const DEFAULT_ALERTING = Object.freeze({
  // Polls in a row a problem must be seen before it is announced.
  openAfter: 2,
  // Polls in a row it must be gone before it is announced as resolved.
  resolveAfter: 2,
  // Remind about a fault still open after this many minutes. 0 = never.
  remindEveryMinutes: 240,
});

/** @returns {AlertState} */
export function emptyState() {
  return { faults: {} };
}

/**
 * Feeds one poll's problems into the state.
 * @param {AlertState} state  not mutated
 * @param {Problem[]} problems  every problem seen in this poll
 * @param {number} now  ms since epoch
 * @param {Partial<typeof DEFAULT_ALERTING>} [options]
 * @returns {{ state: AlertState, notices: Notice[] }}
 */
export function step(state, problems, now, options = {}) {
  const o = { ...DEFAULT_ALERTING, ...options };
  /** @type {AlertState} */
  const next = { faults: {} };
  /** @type {Notice[]} */
  const notices = [];
  const seen = new Map(problems.map((p) => [p.key, p]));

  for (const [key, problem] of seen) {
    const prev = state.faults[key];
    const fault = prev
      ? { ...prev, bad: prev.bad + 1, good: 0 }
      : { bad: 1, good: 0, open: false, openedAt: null, notifiedAt: null, severity: problem.severity, summary: problem.summary, instance: problem.instance };
    const gotWorse = fault.open && fault.severity !== 'critical' && problem.severity === 'critical';
    fault.severity = problem.severity;
    fault.summary = problem.summary;
    fault.instance = problem.instance;

    if (!fault.open && fault.bad >= o.openAfter) {
      fault.open = true;
      fault.openedAt = now;
      fault.notifiedAt = now;
      notices.push(notice('opened', key, fault));
    } else if (gotWorse) {
      fault.notifiedAt = now;
      notices.push(notice('worse', key, fault));
    } else if (fault.open && o.remindEveryMinutes > 0 && fault.notifiedAt != null
      && now - fault.notifiedAt >= o.remindEveryMinutes * 60_000) {
      fault.notifiedAt = now;
      notices.push(notice('reminder', key, fault));
    }
    next.faults[key] = fault;
  }

  for (const [key, prev] of Object.entries(state.faults)) {
    if (seen.has(key)) continue;
    // Never announced: it was a blip, forget it at once.
    if (!prev.open) continue;
    const fault = { ...prev, good: prev.good + 1, bad: 0 };
    if (fault.good >= o.resolveAfter) {
      notices.push(notice('resolved', key, fault));
      continue;
    }
    next.faults[key] = fault;
  }

  return { state: next, notices };
}

function notice(kind, key, fault) {
  return { kind, key, instance: fault.instance, severity: fault.severity, summary: fault.summary, since: fault.openedAt };
}

/** The faults that have been announced and not resolved, worst first. */
export function openFaults(state) {
  return Object.entries(state.faults)
    .filter(([, f]) => f.open)
    .map(([key, f]) => ({ key, instance: f.instance, severity: f.severity, summary: f.summary, since: f.openedAt }))
    .sort((a, b) => (a.severity === b.severity ? (a.since ?? 0) - (b.since ?? 0) : a.severity === 'critical' ? -1 : 1));
}

const WORDS = { opened: 'PROBLEM', worse: 'WORSE', reminder: 'STILL OPEN', resolved: 'RESOLVED' };

/** One line of plain text for a notice, the same on every channel. */
export function formatNotice(n, now) {
  const age = n.since != null && n.kind !== 'opened' ? ` (${duration(now - n.since)})` : '';
  return `${WORDS[n.kind]}: ${n.summary}${age}`;
}

/** "3 min", "2 h 5 min", "4 d 1 h". */
export function duration(ms) {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h ${minutes % 60} min`;
  return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}
