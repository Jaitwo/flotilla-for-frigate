// The loop: poll every instance, work out the problems, decide what is worth
// announcing, announce it, remember where things stand.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { emptyState, step } from './alerts.js';
import { fleetProblems, problemsOf } from './health.js';
import { sendNotices } from './notify.js';

/** Reads the alert state a previous run saved; a missing or broken file starts clean. */
export function loadState(path) {
  try {
    const state = JSON.parse(readFileSync(path, 'utf8'));
    if (state && typeof state.faults === 'object' && state.faults !== null) return { faults: state.faults };
  } catch {
    /* first run, or an unreadable file: start clean */
  }
  return emptyState();
}

/** Writes the state through a temporary file, so a crash mid-write cannot leave half a file. */
export function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, JSON.stringify(state));
  renameSync(temporary, path);
}

/**
 * @param {object} config  from loadConfig
 * @param {{ poll: (instance: object) => Promise<object> }} client
 * @param {{ now?: () => number, notify?: typeof sendNotices, log?: (line: string) => void,
 *           load?: typeof loadState, save?: typeof saveState }} [deps]
 */
export function createPoller(config, client, deps = {}) {
  const now = deps.now ?? Date.now;
  const notify = deps.notify ?? sendNotices;
  const log = deps.log ?? ((line) => console.log(line));
  const save = deps.save ?? saveState;
  const fleet = {
    snapshots: [],
    problems: [],
    alertState: (deps.load ?? loadState)(config.stateFile),
    updatedAt: null,
    pollSeconds: config.pollSeconds,
  };
  let timer = null;
  let running = false;

  /** One round over every instance. Returns the notices it sent. */
  async function round() {
    // Instances are polled together: one that hangs must not delay the rest.
    const snapshots = await Promise.all(config.instances.map((instance) => client.poll(instance)));
    const problems = [...snapshots.flatMap((s) => problemsOf(s, config.thresholds)), ...fleetProblems(snapshots)];
    const at = now();
    const { state, notices } = step(fleet.alertState, problems, at, config.alerting);
    Object.assign(fleet, { snapshots, problems, alertState: state, updatedAt: at });
    try {
      save(config.stateFile, state);
    } catch (e) {
      log(`could not save ${config.stateFile}: ${e.message}`);
    }
    for (const n of notices) log(`${n.kind}: ${n.summary}`);
    if (notices.length && config.notify.length) await notify(config.notify, notices, at, { log });
    return notices;
  }

  function start() {
    if (timer) return;
    const tick = async () => {
      if (running) return; // a slow round must not pile up behind itself
      running = true;
      try {
        await round();
      } catch (e) {
        log(`poll round failed: ${e.message}`);
      } finally {
        running = false;
      }
    };
    tick();
    timer = setInterval(tick, config.pollSeconds * 1000);
  }

  function stop() {
    clearInterval(timer);
    timer = null;
  }

  return { fleet, round, start, stop };
}
