'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'claude-result.js');

const RESULT = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: '{"points":1}\nDone.',
  total_cost_usd: 0.42,
  num_turns: 7,
  duration_ms: 31000,
  usage: {
    input_tokens: 10,
    output_tokens: 200,
    cache_read_input_tokens: 5000,
    cache_creation_input_tokens: 900,
  },
  modelUsage: { 'claude-opus-5-5': { costUSD: 0.42 } },
};

function run(output) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-result-'));
  const files = {
    json: path.join(dir, 'out.json'),
    text: path.join(dir, 'out.txt'),
    tel: path.join(dir, 'tel.json'),
  };
  fs.writeFileSync(files.json, typeof output === 'string' ? output : JSON.stringify(output));
  const proc = spawnSync('node', [SCRIPT, files.json, files.text, 'score', files.tel]);
  return {
    status: proc.status,
    text: fs.existsSync(files.text) ? fs.readFileSync(files.text, 'utf8') : null,
    tel: fs.existsSync(files.tel) ? JSON.parse(fs.readFileSync(files.tel, 'utf8')) : null,
  };
}

test('the verbose array: text out, telemetry recorded', () => {
  const r = run([{ type: 'system', subtype: 'init' }, { type: 'assistant' }, RESULT]);
  assert.equal(r.status, 0);
  assert.equal(r.text, '{"points":1}\nDone.\n');
  assert.deepEqual(r.tel, {
    stage: 'score',
    models: ['claude-opus-5-5'],
    cost_usd: 0.42,
    turns: 7,
    duration_ms: 31000,
    input_tokens: 10,
    output_tokens: 200,
    cache_read_tokens: 5000,
    cache_creation_tokens: 900,
    subtype: 'success',
    is_error: false,
  });
});

test('a single result object works too', () => {
  assert.equal(run(RESULT).text, '{"points":1}\nDone.\n');
});

test('hitting the turn cap fails but still records what it cost', () => {
  const capped = { ...RESULT, subtype: 'error_max_turns', is_error: true, result: undefined };
  const r = run([capped]);
  assert.equal(r.status, 1);
  assert.equal(r.text, '');
  assert.equal(r.tel.subtype, 'error_max_turns');
  assert.equal(r.tel.cost_usd, 0.42);
});

test('no result entry fails and writes no telemetry', () => {
  const r = run([{ type: 'system' }]);
  assert.equal(r.status, 1);
  assert.equal(r.text, '');
  assert.equal(r.tel, null);
});

test('unparseable output fails', () => {
  assert.equal(run('not json').status, 1);
});

function runWithReason(output) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-result-'));
  const json = path.join(dir, 'out.json');
  const reason = path.join(dir, 'reason.txt');
  const tel = path.join(dir, 'tel.json');
  fs.writeFileSync(json, JSON.stringify(output));
  const proc = spawnSync('node', [SCRIPT, json, path.join(dir, 'out.txt'), 'work', tel, reason]);
  return {
    status: proc.status,
    reason: fs.existsSync(reason) ? fs.readFileSync(reason, 'utf8').trim() : null,
    tel: fs.existsSync(tel) ? JSON.parse(fs.readFileSync(tel, 'utf8')) : null,
  };
}

test('an error result fails with its reason, after recording telemetry', () => {
  const r = runWithReason([{ ...RESULT, subtype: 'error_during_execution', is_error: true, result: 'API Error: 529 overloaded' }]);
  assert.equal(r.status, 1);
  assert.equal(r.reason, 'error_during_execution: API Error: 529 overloaded');
  assert.equal(r.tel.cost_usd, 0.42);
});

test('a missing result entry gives a reason too', () => {
  assert.equal(runWithReason([{ type: 'system' }]).reason, 'no result entry in the output');
});
