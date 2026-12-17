// @ts-check
import { buildContextPacket } from './context.js';
import { makeHandoff } from './handoff.js';
import { composePrompt } from './prompt.js';
import { evaluateBudget } from './budget.js';
import { routeStep } from './router.js';
import { emptyUsage, totalUsage, billedSummary, COVERED_BY_PLAN } from './usage.js';
import { known, unknown } from './measure.js';
import { availability as makeAvailability } from './adapter.js';

/** @typedef {import('./budget.js').Connection} Connection */
/** @typedef {import('./budget.js').LedgerEntry} LedgerEntry */
/** @typedef {import('./budget.js').BudgetStatus} BudgetStatus */
/** @typedef {import('./adapter.js').Adapter} Adapter */
/** @typedef {import('./adapter.js').Availability} Availability */
/** @typedef {import('./adapter.js').AgentResult} AgentResult */
/** @typedef {import('./adapter.js').AgentError} AgentError */
/** @typedef {import('./context.js').MemoryEntry} MemoryEntry */
/** @typedef {import('./context.js').Skill} Skill */
/** @typedef {import('./context.js').ContextScope} ContextScope */
/** @typedef {import('./context.js').ManifestItem} ManifestItem */
/** @typedef {import('./handoff.js').Handoff} Handoff */
/** @typedef {import('./usage.js').Usage} Usage */

/**
 * A step as written in a pipeline file. Everything but role is optional.
 * @typedef {object} StepSpec
 * @property {string} [id]
 * @property {string} role
 * @property {string} [agent]          connection id or 'auto'
 * @property {string} [instructions]
 * @property {'read-only'|'edit'} [permissions]
 * @property {ContextScope} [context]
 * @property {string} [model]
 * @property {number} [maxTurns]
 * @property {number} [maxBudgetUsd]
 * @property {number} [timeoutMs]
 * @property {'none'|'free'} [fallback]
 */

/**
 * @typedef {Required<Pick<StepSpec, 'id'|'role'|'agent'|'permissions'|'fallback'>> & StepSpec & { context: ContextScope }} Step
 */

/**
 * @typedef {object} Attempt
 * @property {string} connectionId
 * @property {'ok'|'failed'|'quota'|'cancelled'} outcome
 * @property {string} [message]
 * @property {Usage} [usage]  what this attempt reported (older runs lack it)
 */

/**
 * @typedef {object} StepRecord
 * @property {string} id
 * @property {string} role
 * @property {string} requested
 * @property {'read-only'|'edit'} permissions
 * @property {'pending'|'running'|'ok'|'failed'|'blocked'|'skipped'|'planned'} status
 * @property {string | null} connectionId
 * @property {string | null} provider
 * @property {string | null} billing
 * @property {string} routing       human-readable routing decision
 * @property {Attempt[]} attempts
 * @property {{ manifest: ManifestItem[], chars: number, truncated: boolean, redactions: number } | null} context
 * @property {number} promptChars
 * @property {string} output
 * @property {Handoff | null} handoff
 * @property {Usage | null} usage  the last attempt's usage; every attempt's is in `attempts`
 * @property {AgentError | null} error
 * @property {string | null} sessionId
 * @property {string[]} warnings
 * @property {string | null} startedAt
 * @property {string | null} finishedAt
 */

/**
 * @typedef {object} RunRecord
 * @property {string} id
 * @property {string} task
 * @property {string} cwd
 * @property {boolean} dryRun
 * @property {'running'|'completed'|'failed'|'blocked'|'cancelled'|'planned'} status
 * @property {string} startedAt
 * @property {string | null} finishedAt
 * @property {StepRecord[]} steps
 * @property {ReturnType<typeof totalUsage> | null} totals
 */

/**
 * @typedef {{ type: string, run: RunRecord, step?: StepRecord, chunk?: string }} RelayEvent
 */

export const OUTPUT_CAP = 60_000;
export const DEFAULT_TIMEOUT_MS = 20 * 60_000;

/** The relay most people want: plan, build, review. */
/** @type {StepSpec[]} */
export const DEFAULT_RELAY = [
  { role: 'plan', agent: 'auto' },
  { role: 'build', agent: 'auto' },
  { role: 'review', agent: 'auto' },
];

/**
 * @param {StepSpec} s
 * @param {number} i
 * @returns {Step}
 */
export function normalizeStep(s, i) {
  const role = s.role || 'build';
  const agent = s.agent || 'auto';
  return {
    ...s,
    id: s.id || `${i + 1}-${role}`,
    role,
    agent,
    permissions: s.permissions ?? (role === 'build' || role === 'fix' ? 'edit' : 'read-only'),
    context: s.context ?? {},
    fallback: s.fallback ?? (agent === 'auto' ? 'free' : 'none'),
  };
}

/**
 * What a step's billed cost is when the agent can't say.
 * @param {Usage} usage
 * @param {Connection} c
 * @returns {Usage}
 */
export function settleBilled(usage, c) {
  if (usage.billedUsd.known) return usage;
  if (c.billing === 'free') return { ...usage, billedUsd: known(0, 'declared') };
  if (c.billing === 'subscription') {
    return {
      ...usage,
      billedUsd: unknown(COVERED_BY_PLAN),
    };
  }
  if (c.billing === 'api-key' && usage.costUsd.known) return { ...usage, billedUsd: usage.costUsd };
  return usage;
}

/** @param {string} text */
function cap(text) {
  return text.length > OUTPUT_CAP ? `${text.slice(0, OUTPUT_CAP)}\n…[output truncated by switchboard]` : text;
}

/**
 * Run a relay: each step goes to one agent, which gets the task, scoped shared
 * context and the previous agent's handoff. Steps run one after another.
 *
 * @param {object} input
 * @param {string} input.task
 * @param {StepSpec[]} input.steps
 * @param {Connection[]} input.connections
 * @param {Record<string, Adapter>} input.adapters
 * @param {{ entries: () => LedgerEntry[] | Promise<LedgerEntry[]>, append: (e: LedgerEntry) => void | Promise<void> }} input.ledger
 * @param {MemoryEntry[]} input.memory
 * @param {Skill[]} input.skills
 * @param {string} input.cwd
 * @param {boolean} [input.dryRun]
 * @param {AbortSignal} [input.signal]
 * @param {(e: RelayEvent) => void} [input.onEvent]
 * @param {() => number} [input.now]
 * @param {() => string} [input.newId]
 * @param {() => Promise<string | null>} [input.beforeEdit]
 *   called before an edit step; what it returns comes back as `base` in enrichHandoff
 * @param {(info: { step: Step, record: StepRecord, base: string | null }) => Promise<string | null>} [input.enrichHandoff]
 *   called after a successful edit step; its text is appended to the handoff
 * @returns {Promise<RunRecord>}
 */
export async function runRelay(input) {
  const { task, connections, adapters, ledger, memory, skills, cwd, signal } = input;
  const now = input.now ?? (() => Date.now());
  const emit = input.onEvent ?? (() => {});
  const newId = input.newId ?? defaultId;
  const steps = input.steps.map(normalizeStep);
  const dryRun = input.dryRun === true;

  /** @type {RunRecord} */
  const run = {
    id: newId(),
    task,
    cwd,
    dryRun,
    status: 'running',
    startedAt: new Date(now()).toISOString(),
    finishedAt: null,
    steps: steps.map((s) => ({
      id: s.id,
      role: s.role,
      requested: s.agent,
      permissions: s.permissions,
      status: 'pending',
      connectionId: null,
      provider: null,
      billing: null,
      routing: '',
      attempts: [],
      context: null,
      promptChars: 0,
      output: '',
      handoff: null,
      usage: null,
      error: null,
      sessionId: null,
      warnings: [],
      startedAt: null,
      finishedAt: null,
    })),
    totals: null,
  };
  emit({ type: 'run:start', run });

  /** @type {Map<string, Availability>} */
  const availabilityCache = new Map();
  /** @param {Connection} c */
  const availabilityOf = async (c) => {
    const hit = availabilityCache.get(c.id);
    if (hit) return hit;
    const adapter = adapters[c.provider];
    /** @type {Availability} */
    let a;
    if (!adapter) a = makeAvailability({ installed: false, problems: [`no adapter for provider "${c.provider}"`] });
    else {
      try {
        a = await adapter.check(c);
      } catch (err) {
        a = makeAvailability({ problems: [`check failed: ${errMessage(err)}`] });
      }
    }
    availabilityCache.set(c.id, a);
    return a;
  };

  // Planned crew for the prompt ("Claude → Codex → Gemini").
  const crew = steps.map((s) => (s.agent === 'auto' ? `${s.role}: auto` : `${s.role}: ${labelOf(connections, s.agent)}`));

  /** @type {Handoff | null} */
  let handoff = null;
  let stop = /** @type {RunRecord['status'] | null} */ (null);
  /** @type {import('./router.js').PastStep[]} */
  const history = [];

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const rec = run.steps[i];
    if (stop) {
      rec.status = 'skipped';
      continue;
    }
    if (signal?.aborted) {
      rec.status = 'skipped';
      stop = 'cancelled';
      continue;
    }

    /** @type {Set<string>} */
    const tried = new Set();
    let done = false;
    // Where the project stood before this edit step, so the handoff can show what the
    // agent changed even if it committed its own work.
    /** @type {string | null} */
    let base = null;
    if (!dryRun && step.permissions === 'edit' && input.beforeEdit) base = await input.beforeEdit().catch(() => null);
    while (!done) {
      const entries = await ledger.entries();
      /** @type {Record<string, Availability>} */
      const avail = {};
      /** @type {Record<string, BudgetStatus>} */
      const budgets = {};
      const pool = step.agent === 'auto' || step.fallback === 'free' ? connections : connections.filter((c) => c.id === step.agent);
      for (const c of pool) {
        avail[c.id] = await availabilityOf(c);
        budgets[c.id] = evaluateBudget(c, entries, now());
      }
      const route = routeStep({ step, connections, availability: avail, budgets, exclude: tried, history });
      rec.routing = rec.attempts.length ? `${rec.routing} → ${route.summary}` : route.summary;
      if (!route.connection) {
        rec.status = 'blocked';
        rec.error = { kind: 'blocked', message: route.summary };
        stop = 'blocked';
        emit({ type: 'step:blocked', run, step: rec });
        break;
      }
      const c = route.connection;
      tried.add(c.id);
      const adapter = adapters[c.provider];
      rec.connectionId = c.id;
      rec.provider = c.provider;
      rec.billing = c.billing;

      const packet = buildContextPacket({
        memory,
        skills,
        scope: step.context,
        audience: { connectionId: c.id, provider: c.provider },
        handoff,
      });
      const prompt = composePrompt({
        task,
        step,
        index: i,
        total: steps.length,
        agentLabel: c.label,
        contextText: packet.text,
        crew,
      });
      rec.context = { manifest: packet.manifest, chars: packet.chars, truncated: packet.truncated, redactions: packet.redactions };
      rec.promptChars = prompt.length;

      if (dryRun) {
        rec.status = 'planned';
        handoff = { fromStep: step.id, role: step.role, agent: c.id, summary: '(dry run: the agent would write its handoff here)', derived: true };
        emit({ type: 'step:planned', run, step: rec });
        done = true;
        break;
      }

      rec.status = 'running';
      rec.startedAt = new Date(now()).toISOString();
      emit({ type: 'step:start', run, step: rec });
      const started = now();
      /** @type {AgentResult} */
      let result;
      try {
        result = await adapter.run({
          prompt,
          cwd,
          permissions: step.permissions,
          connection: c,
          model: step.model ?? c.model,
          maxTurns: step.maxTurns,
          maxBudgetUsd: step.maxBudgetUsd,
          timeoutMs: step.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          signal,
          onOutput: (chunk) => emit({ type: 'step:output', run, step: rec, chunk }),
        });
      } catch (err) {
        result = { ok: false, text: '', usage: emptyUsage('run crashed'), error: { kind: 'failed', message: errMessage(err) }, sessionId: null, warnings: [] };
      }
      let usage = result.usage;
      if (!usage.durationMs.known) usage = { ...usage, durationMs: known(now() - started, 'counted') };
      usage = settleBilled(usage, c);

      /** @type {Attempt['outcome']} */
      const outcome = result.ok ? 'ok' : result.error?.kind === 'quota' ? 'quota' : result.error?.kind === 'cancelled' ? 'cancelled' : 'failed';
      // A cancelled attempt still used the account until it was stopped, so it counts too.
      await ledger.append({
        ts: new Date(now()).toISOString(),
        runId: run.id,
        stepId: step.id,
        connectionId: c.id,
        provider: c.provider,
        billing: c.billing,
        outcome,
        usage,
        ...(result.error?.resetsAt ? { resetsAt: result.error.resetsAt } : {}),
      });
      rec.attempts.push({ connectionId: c.id, outcome, usage, ...(result.error ? { message: result.error.message } : {}) });
      rec.usage = usage;
      rec.output = cap(result.text);
      rec.sessionId = result.sessionId;
      rec.warnings.push(...result.warnings);
      rec.finishedAt = new Date(now()).toISOString();

      if (result.ok) {
        rec.status = 'ok';
        rec.error = null;
        handoff = makeHandoff({ stepId: step.id, role: step.role, connectionId: c.id, text: result.text });
        if (step.permissions === 'edit' && input.enrichHandoff) {
          // Agents describe their changes; switchboard also attaches what actually changed.
          try {
            const extra = await input.enrichHandoff({ step, record: rec, base });
            if (extra) handoff = { ...handoff, summary: `${handoff.summary}\n\n### What changed (checked by switchboard)\n\n${extra}` };
          } catch {
            rec.warnings.push('could not read the working tree changes for the handoff');
          }
        }
        rec.handoff = handoff;
        emit({ type: 'step:end', run, step: rec });
        done = true;
      } else if (outcome === 'quota' && step.fallback === 'free') {
        // Out of credits: hand the step to the next free or subscription agent, visibly.
        rec.error = result.error;
        emit({ type: 'step:retry', run, step: rec });
      } else {
        rec.status = 'failed';
        rec.error = result.error;
        stop = result.error?.kind === 'cancelled' ? 'cancelled' : 'failed';
        emit({ type: 'step:end', run, step: rec });
        done = true;
      }
    }
    if (rec.connectionId && (rec.status === 'ok' || rec.status === 'planned')) {
      history.push({ connectionId: rec.connectionId, role: step.role, edited: step.permissions === 'edit' });
    }
  }

  run.status = stop ?? (dryRun ? 'planned' : 'completed');
  run.finishedAt = new Date(now()).toISOString();
  run.totals = totalUsage(run.steps.flatMap(stepUsages));
  emit({ type: 'run:end', run });
  return run;
}

/**
 * Every attempt's usage, so a step that moved to another agent after a quota
 * error still counts what the first agent used.
 * @param {StepRecord} s
 * @returns {Usage[]}
 */
export function stepUsages(s) {
  const each = s.attempts.flatMap((a) => (a.usage ? [a.usage] : []));
  if (each.length === s.attempts.length && each.length > 0) return each;
  return s.usage ? [s.usage] : [];
}

/**
 * Money billed across a run, with plan-covered attempts counted apart.
 * @param {RunRecord} run
 */
export function runBilled(run) {
  return billedSummary(run.steps.flatMap(stepUsages));
}

/**
 * @param {Connection[]} connections
 * @param {string} id
 */
function labelOf(connections, id) {
  return connections.find((c) => c.id === id)?.label ?? id;
}

/** @param {unknown} err */
function errMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

function defaultId() {
  const d = new Date();
  const stamp = d.toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
  const rand = globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID().slice(0, 6) : Math.random().toString(36).slice(2, 8);
  return `${stamp}-${rand}`;
}
