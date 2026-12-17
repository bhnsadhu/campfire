// @ts-check
/**
 * The prompt each agent receives. It always starts with "# " so it can never
 * be mistaken for a command-line flag.
 */

/** @type {Record<string, string>} */
export const ROLE_GUIDES = {
  plan: 'Read the task and the repository, then write a short, concrete plan: the files to touch, the steps in order, and the risks. Do not edit files.',
  build: 'Carry out the plan from the handoff. Make focused changes, keep the existing style, and run the relevant tests if you can.',
  review: 'Review the work described in the handoff against the task. Check correctness, tests and anything risky. Do not edit files; list concrete findings.',
  fix: 'Address the findings from the handoff. Keep changes minimal.',
  ask: 'Answer the question using the repository and the shared context.',
};

/**
 * @param {object} input
 * @param {string} input.task
 * @param {{ id: string, role: string, instructions?: string, permissions: 'read-only'|'edit' }} input.step
 * @param {number} input.index zero-based
 * @param {number} input.total
 * @param {string} input.agentLabel
 * @param {string} input.contextText
 * @param {string[]} input.crew labels of every agent in the relay, in order
 */
export function composePrompt({ task, step, index, total, agentLabel, contextText, crew }) {
  const guide = step.instructions?.trim() || ROLE_GUIDES[step.role] || 'Do your part of the task.';
  const access =
    step.permissions === 'edit'
      ? 'You may edit files in this repository.'
      : 'This step is read-only: do not modify files.';
  const lines = [
    `# Switchboard relay: step ${index + 1} of ${total} (${step.role})`,
    '',
    `You are ${agentLabel}, one of several AI coding agents sharing this task through switchboard: ${crew.join(' → ')}.`,
    'Other agents worked before you or will work after you. Shared context from the project and the previous agent is below.',
    '',
    '## Task',
    '',
    task.trim(),
    '',
    '## Your step',
    '',
    guide,
    access,
    '',
  ];
  if (contextText.trim()) {
    lines.push('## Shared context', '', contextText.trim(), '');
  }
  lines.push(
    '## Rules',
    '',
    '- Never print, request or store credentials, tokens or API keys.',
    '- Stay within this repository.',
    '',
    '## Finish with a handoff',
    '',
    'End your reply with a section titled exactly `## Handoff` for the next agent: what you did, what is left, and anything risky. Keep it under 300 words.',
  );
  return lines.join('\n');
}
