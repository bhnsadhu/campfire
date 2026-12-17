// @ts-check
import { formatMeasured, formatTotal } from './measure.js';
import { billingLabel, totalUsage, billedSummary, formatBilled, coveredByPlan } from './usage.js';
import { evaluateBudget, formatLimit } from './budget.js';
import { runBilled } from './relay.js';

/** @typedef {import('./relay.js').RunRecord} RunRecord */
/** @typedef {import('./budget.js').Connection} Connection */
/** @typedef {import('./budget.js').LedgerEntry} LedgerEntry */

/**
 * @param {string[][]} rows first row is the header
 */
export function table(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => [...(r[i] ?? '')].length)));
  return rows
    .map((r) =>
      r
        .map((cell, i) => {
          const pad = widths[i] - [...cell].length;
          return i === r.length - 1 ? cell : cell + ' '.repeat(pad);
        })
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

const STATUS_MARK = { ok: '✓', failed: '✗', blocked: '■', skipped: '·', planned: '○', running: '…', pending: '·' };

/**
 * Plain-text run report. Unknown numbers print as "unknown"; totals with
 * unknown parts print as lower bounds ("≥").
 * @param {RunRecord} run
 */
export function renderRun(run) {
  const lines = [];
  lines.push(`switchboard run ${run.id}  ${run.status}${run.dryRun ? ' (dry run: no agent was called)' : ''}`);
  lines.push(`task: ${run.task.split('\n')[0]}`);
  lines.push('');
  /** @type {string[][]} */
  const rows = [['', 'step', 'agent', 'tokens in', 'tokens out', 'cost (list)', 'billed', 'time']];
  for (const s of run.steps) {
    const u = s.usage;
    rows.push([
      STATUS_MARK[s.status] ?? '?',
      s.id,
      s.connectionId ?? '-',
      u ? formatMeasured(u.inputTokens, 'tokens') : '-',
      u ? formatMeasured(u.outputTokens, 'tokens') : '-',
      u ? formatMeasured(u.costUsd, 'usd') : '-',
      u ? (coveredByPlan(u.billedUsd) ? 'plan' : formatMeasured(u.billedUsd, 'usd')) : '-',
      u ? formatMeasured(u.durationMs, 'ms') : '-',
    ]);
  }
  if (run.totals) {
    const t = run.totals;
    rows.push([
      '',
      'total',
      '',
      formatTotal(t.inputTokens, 'tokens'),
      formatTotal(t.outputTokens, 'tokens'),
      formatTotal(t.costUsd, 'usd'),
      formatBilled(runBilled(run)),
      formatTotal(t.durationMs, 'ms'),
    ]);
  }
  lines.push(table(rows));
  lines.push('');

  for (const s of run.steps) {
    if (s.status === 'pending' || s.status === 'skipped') continue;
    lines.push(`${s.id} → ${s.routing || '-'}`);
    if (s.context) {
      const sent = s.context.manifest.filter((m) => m.included).map((m) => `${m.kind}:${m.id}`);
      const left = s.context.manifest.filter((m) => !m.included).map((m) => `${m.kind}:${m.id} (${m.reason})`);
      lines.push(`  context sent: ${sent.length ? sent.join(', ') : 'none'} · ${s.context.chars.toLocaleString('en-US')} chars`);
      if (left.length) lines.push(`  held back: ${left.join(', ')}`);
      if (s.context.redactions) lines.push(`  redacted ${s.context.redactions} credential-looking value(s) before sending`);
    }
    if (s.error) lines.push(`  ${s.error.kind}: ${s.error.message}`);
    for (const w of s.warnings) lines.push(`  note: ${w}`);
    if (s.handoff?.derived && s.status === 'ok') lines.push('  note: agent wrote no "## Handoff" section; passed on the end of its reply instead');
  }

  const notes = new Set(run.steps.flatMap((s) => s.usage?.notes ?? []));
  const unknownParts = run.totals ? unreportedCount(run.totals, runBilled(run).plan) : 0;
  if (unknownParts > 0 || notes.size > 0) lines.push('');
  if (unknownParts > 0) {
    lines.push(`${unknownParts} value(s) were not reported by an agent. They show as "unknown", and totals that include them are lower bounds (≥).`);
  }
  for (const n of notes) lines.push(`· ${n}`);
  lines.push('· "cost (list)" is what the agent says the tokens cost at list price; "~" marks a client-side estimate.');
  return lines.join('\n');
}

/**
 * Values no agent reported. A plan-covered bill is a known state, not a gap, so
 * it is left out of the count.
 * @param {Record<string, import('./measure.js').Total>} totals
 * @param {number} planCovered
 */
export function unreportedCount(totals, planCovered) {
  return Object.values(totals).reduce((n, t) => n + t.unknownCount, 0) - planCovered;
}

/**
 * Usage per connection over a window, with budget state.
 * @param {Connection[]} connections
 * @param {LedgerEntry[]} ledger
 * @param {number} now
 * @param {number} windowHours
 */
export function usageSummary(connections, ledger, now, windowHours = 24) {
  const since = now - windowHours * 3600_000;
  return connections.map((c) => {
    const entries = ledger.filter((e) => e.connectionId === c.id && Date.parse(e.ts) >= since);
    const usages = entries.map((e) => e.usage);
    const totals = totalUsage(usages);
    const budget = evaluateBudget(c, ledger, now);
    return { connection: c, runs: entries.length, totals, billed: billedSummary(usages), budget };
  });
}

/**
 * @param {ReturnType<typeof usageSummary>} summary
 * @param {number} windowHours
 */
export function renderUsage(summary, windowHours = 24) {
  if (summary.length === 0) return 'No agents connected yet. Try `switchboard connect --help`.';
  /** @type {string[][]} */
  const rows = [['agent', 'billing', `runs ${windowHours}h`, 'tokens', 'cost (list)', 'billed', 'limits', 'status']];
  for (const { connection: c, runs, totals, billed, budget } of summary) {
    const tokensIn = totals.inputTokens;
    const tokensOut = totals.outputTokens;
    const tokens =
      tokensIn.knownCount === 0 && tokensIn.unknownCount > 0
        ? 'unknown'
        : `${formatTotal({ ...tokensIn, value: tokensIn.value + tokensOut.value, complete: tokensIn.complete && tokensOut.complete }, 'tokens')}`;
    rows.push([
      c.id,
      billingLabel(c.billing),
      String(runs),
      runs === 0 ? '0' : tokens,
      runs === 0 ? '$0' : formatTotal(totals.costUsd, 'usd'),
      runs === 0 ? '$0' : formatBilled(billed),
      c.limits.length ? c.limits.map(formatLimit).join(' ') : '-',
      budget.state === 'ok' ? 'ready' : budget.state === 'unknown' ? 'ready (usage partly unknown)' : `blocked: ${budget.reasons[0]}`,
    ]);
  }
  return table(rows);
}
