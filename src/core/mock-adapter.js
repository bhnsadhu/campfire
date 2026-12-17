// @ts-check
import { availability } from './adapter.js';
import { known, unknown } from './measure.js';
import { makeUsage } from './usage.js';

/** @typedef {import('./adapter.js').Adapter} Adapter */
/** @typedef {import('./adapter.js').RunRequest} RunRequest */
/** @typedef {import('./adapter.js').AgentResult} AgentResult */

/**
 * Simulated agents. They read the real prompt, write a believable reply with a
 * handoff, and report usage the way different real CLIs do (fully, partly or
 * not at all). They never touch files and never cost anything.
 *
 * Connection options:
 *   usage:   'full' | 'tokens' | 'none'   (default 'tokens')
 *   fail:    'quota' | 'error' | null
 *   delayMs: number                        (default 0)
 *   installed: boolean, signedIn: 'yes'|'no'|'unknown'
 */

/** @param {string} prompt */
export function readPrompt(prompt) {
  const header = /step (\d+) of (\d+) \(([\w-]+)\)/.exec(prompt);
  const task = /## Task\n\n([\s\S]*?)\n\n## Your step/.exec(prompt)?.[1]?.trim() ?? 'the task';
  const from = /## Handoff from ([^\n(]+?) \(step/.exec(prompt)?.[1]?.trim() ?? null;
  return { role: header?.[3] ?? 'build', index: Number(header?.[1] ?? 1), total: Number(header?.[2] ?? 1), task, from };
}

/** @param {string} task */
function shortTask(task) {
  const line = task.split('\n')[0];
  return line.length > 80 ? `${line.slice(0, 77)}…` : line;
}

/**
 * @param {string} role
 * @param {string} task
 * @param {string | null} from
 * @param {string} label
 */
export function mockReply(role, task, from, label) {
  const t = shortTask(task);
  const after = from ? `Picked up the handoff from ${from}.` : 'First one at the fire, so I started from the task.';
  switch (role) {
    case 'plan':
      return [
        `${after} Plan for "${t}":`,
        '',
        '1. Find the code this touches and read its tests.',
        '2. Make the smallest change that does the job, behind one clear function.',
        '3. Add a test that fails before the change and passes after.',
        '4. Note anything user-facing in the docs.',
        '',
        '## Handoff',
        '- Done: wrote a four-step plan. No files changed.',
        '- Next: build steps 1 to 3, keeping the change small.',
        '- Risks: existing tests may cover less than they seem; check them first.',
      ].join('\n');
    case 'review':
      return [
        `${after} Reviewed the work on "${t}".`,
        '',
        '- The change matches the plan and stays small.',
        '- Tests cover the new path; one edge case (empty input) is worth adding.',
        '- Nothing risky found.',
        '',
        '## Handoff',
        '- Done: review finished. One suggestion, no blockers.',
        '- Next: add the empty-input test, then ship.',
        '- Risks: none found.',
      ].join('\n');
    default:
      return [
        `${after} Worked on "${t}" as ${label}.`,
        '',
        'Simulated: mock agents describe changes but never edit files.',
        '- Added the function the plan called for.',
        '- Added a test for the main path.',
        '',
        '## Handoff',
        '- Done: implemented plan steps 1 to 3 (simulated).',
        '- Next: review the change and the test.',
        '- Risks: the empty-input case is untested.',
      ].join('\n');
  }
}

/**
 * @param {{ sleep?: (ms: number, signal?: AbortSignal) => Promise<void> }} [deps]
 * @returns {Adapter}
 */
export function createMockAdapter(deps = {}) {
  const sleep = deps.sleep ?? defaultSleep;
  return {
    id: 'mock',
    name: 'Mock agent',
    async check(connection) {
      const o = connection.options ?? {};
      return availability({
        installed: o.installed === false ? false : true,
        version: 'mock',
        signedIn: o.signedIn === 'no' ? 'no' : o.signedIn === 'unknown' ? 'unknown' : 'yes',
        detectedBilling: connection.billing,
        notes: ['simulated agent: no account, nothing billed'],
      });
    },
    async run(req) {
      const o = req.connection.options ?? {};
      const delay = typeof o.delayMs === 'number' ? o.delayMs : 0;
      if (delay > 0) {
        try {
          await sleep(delay, req.signal);
        } catch {
          return cancelled();
        }
      }
      if (req.signal?.aborted) return cancelled();
      const { role, task, from } = readPrompt(req.prompt);
      const inTokens = Math.ceil(req.prompt.length / 4);
      if (o.fail === 'quota') {
        const resetsAt = new Date(Date.now() + 3600_000).toISOString();
        return {
          ok: false,
          text: '',
          usage: makeUsage({ notes: ['simulated agent'] }, 'run stopped at the usage limit'),
          error: { kind: 'quota', message: `simulated: usage limit reached, resets ${resetsAt}`, resetsAt },
          sessionId: null,
          warnings: [],
        };
      }
      if (o.fail === 'error') {
        return {
          ok: false,
          text: '',
          usage: makeUsage({ notes: ['simulated agent'] }, 'run failed'),
          error: { kind: 'failed', message: 'simulated: the agent crashed' },
          sessionId: null,
          warnings: [],
        };
      }
      const text = mockReply(role, task, from, req.connection.label);
      req.onOutput?.(text);
      const outTokens = Math.ceil(text.length / 4);
      const mode = o.usage ?? 'tokens';
      const notes = ['simulated agent: tokens are approximate (chars ÷ 4)'];
      const usage =
        mode === 'none'
          ? makeUsage({ notes: ['simulated agent that reports no usage, like some real CLIs'] }, 'this agent reports no usage')
          : makeUsage(
              {
                inputTokens: known(inTokens, 'reported'),
                outputTokens: known(outTokens, 'reported'),
                cachedInputTokens: mode === 'full' ? known(0, 'reported') : unknown('this agent does not report cache use'),
                costUsd:
                  mode === 'full'
                    ? known((inTokens * 3 + outTokens * 15) / 1_000_000, 'estimated')
                    : unknown('this agent does not report cost'),
                notes,
              },
              'not reported',
            );
      return { ok: true, text, usage, error: null, sessionId: `mock-${Math.random().toString(36).slice(2, 10)}`, warnings: [] };
    },
  };
}

/** @returns {AgentResult} */
function cancelled() {
  return { ok: false, text: '', usage: makeUsage({}, 'cancelled'), error: { kind: 'cancelled', message: 'cancelled' }, sessionId: null, warnings: [] };
}

/**
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(new Error('aborted'));
      },
      { once: true },
    );
  });
}

/**
 * Three mock connections that show the full range: full usage, tokens only, nothing.
 * @param {{ delayMs?: number }} [o]
 * @returns {import('./budget.js').Connection[]}
 */
export function demoCrew(o = {}) {
  const delayMs = o.delayMs ?? 0;
  return [
    {
      id: 'ember',
      provider: 'mock',
      label: 'Ember (mock planner)',
      billing: 'free',
      limits: [{ metric: 'runs', max: 50, windowHours: 24 }],
      allowPaid: false,
      enabled: true,
      roles: ['plan', 'review'],
      options: { usage: 'full', delayMs },
    },
    {
      id: 'flint',
      provider: 'mock',
      label: 'Flint (mock builder)',
      billing: 'free',
      limits: [{ metric: 'tokens', max: 200_000, windowHours: 5 }],
      allowPaid: false,
      enabled: true,
      roles: ['build', 'fix'],
      options: { usage: 'tokens', delayMs },
    },
    {
      id: 'kindling',
      provider: 'mock',
      label: 'Kindling (mock reviewer)',
      billing: 'free',
      limits: [],
      allowPaid: false,
      enabled: true,
      roles: ['review'],
      options: { usage: 'none', delayMs },
    },
  ];
}
