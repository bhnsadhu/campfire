// Shared by the fake CLIs: record how switchboard called us, for test assertions.
import { appendFileSync } from 'node:fs';
export function log(name) {
  if (!process.env.FAKE_LOG) return;
  const paidVars = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'GEMINI_API_KEY', 'XAI_API_KEY', 'CURSOR_API_KEY'];
  const env = Object.fromEntries([...paidVars, 'SWITCHBOARD_AGENT'].map((k) => [k, process.env[k] ? 'set' : 'unset']));
  appendFileSync(process.env.FAKE_LOG, JSON.stringify({ name, argv: process.argv.slice(2), cwd: process.cwd(), env }) + '\n');
}
export const mode = process.env.FAKE_MODE ?? 'ok';
