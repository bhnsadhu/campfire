import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findSecrets, redact, assertNoSecrets, SecretDetectedError } from '../src/core/redact.js';

// Built at runtime so this file never contains a literal credential-looking string.
const fake = {
  anthropic: 'sk-ant-' + 'api03-' + 'a'.repeat(40),
  openai: 'sk-proj-' + 'b'.repeat(40),
  xai: 'xai-' + 'c'.repeat(40),
  google: 'AIza' + 'd'.repeat(35),
  github: 'ghp_' + 'e'.repeat(36),
  aws: 'AKIA' + 'F'.repeat(16),
};

test('finds common credential formats', () => {
  for (const [name, value] of Object.entries(fake)) {
    assert.ok(findSecrets(`token here: ${value} end`).length > 0, `${name} should be detected`);
  }
});

test('finds KEY=value assignments and redacts only the value', () => {
  const out = redact('export MY_SERVICE_API_KEY="hunter2hunter2"\nother=fine');
  assert.match(out.text, /MY_SERVICE_API_KEY="\[redacted:secret-assignment\]/);
  assert.match(out.text, /other=fine/);
  assert.equal(out.count, 1);
});

test('redacts private key blocks', () => {
  const block = ['-----BEGIN', 'PRIVATE KEY-----\nabc\n-----END', 'PRIVATE KEY-----'].join(' ');
  const out = redact(`before ${block} after`);
  assert.equal(out.text, 'before [redacted:private-key] after');
});

test('leaves ordinary prose alone', () => {
  const prose = 'Use the token bucket algorithm. Password reset emails go out daily. sk- prefixes are for keys.';
  assert.deepEqual(findSecrets(prose), []);
  assert.equal(redact(prose).count, 0);
});

test('assertNoSecrets throws a helpful error', () => {
  assert.throws(() => assertNoSecrets(`key ${fake.anthropic}`, 'Memory "notes"'), (err) => {
    assert.ok(err instanceof SecretDetectedError);
    assert.match(err.message, /Memory "notes" looks like it contains a credential \(anthropic-key\)/);
    return true;
  });
  assert.doesNotThrow(() => assertNoSecrets('nothing to see', 'x'));
});

test('usage numbers and limit specs are not secrets', () => {
  const text = [
    'limits: tokens:200000/5h',
    'inputTokens: 12345678',
    'max_tokens = 40960000',
    'token_count: 99999999',
    'apiKey: process.env.ANTHROPIC_API_KEY',
    'GITHUB_TOKEN=${GITHUB_TOKEN}',
    'password: <your password>',
  ].join('\n');
  assert.deepEqual(findSecrets(text), []);
  assert.equal(redact(text).text, text);
});

test('real-looking assignments are still caught, including JSON keys', () => {
  for (const line of ['GITHUB_TOKEN=abc123def456ghi', 'SECRET_KEY_BASE: f00dfacef00dface', '"apiKey": "k3y-value-here"', 'client_secret=Zm9vYmFyYmF6cXV4', 'DB_PASSWORD="correcthorsebattery"']) {
    assert.equal(findSecrets(line).length, 1, line);
    assert.match(redact(line).text, /\[redacted:secret-assignment\]/, line);
  }
});
