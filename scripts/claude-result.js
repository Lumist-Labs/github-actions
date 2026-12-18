#!/usr/bin/env node
'use strict';

// Splits `claude --print --output-format json --verbose` output into the text the
// next steps read and one telemetry record for Beacon.
//
//   node claude-result.js <json-in> <text-out> <stage> <telemetry-out> [reason-out]
//
// The text goes to <text-out> as plain --print wrote it. The record (cost,
// turns, tokens, duration, model) goes to <telemetry-out>, which the job uploads
// as an artifact. Exits 1 when there is no result entry, or when the result is an
// error (a turn cap or API error can exit 0), after writing the telemetry; then
// "<subtype>: <message>" goes to [reason-out] for the failure comment.

const fs = require('fs');

const [jsonPath, textPath, stage, telemetryPath, reasonPath] = process.argv.slice(2);

function fail(reason) {
  if (reasonPath) fs.writeFileSync(reasonPath, reason + '\n');
  console.log(`::error::Claude's ${stage} pass: ${reason}`);
  process.exit(1);
}

function resultEntry(raw) {
  const parsed = JSON.parse(raw);
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  return entries.filter((e) => e && e.type === 'result').pop() || null;
}

let entry = null;
try {
  entry = resultEntry(fs.readFileSync(jsonPath, 'utf8'));
} catch (err) {
  console.log(`::warning::could not read Claude's JSON output (${err.message})`);
}

if (!entry) {
  fs.writeFileSync(textPath, '');
  fail('no result entry in the output');
}

const text = typeof entry.result === 'string' ? entry.result : '';
fs.writeFileSync(textPath, text && !text.endsWith('\n') ? text + '\n' : text);

const usage = entry.usage || {};
const record = {
  stage,
  models: Object.keys(entry.modelUsage || {}),
  cost_usd: typeof entry.total_cost_usd === 'number' ? entry.total_cost_usd : null,
  turns: Number.isInteger(entry.num_turns) ? entry.num_turns : null,
  duration_ms: Number.isInteger(entry.duration_ms) ? entry.duration_ms : null,
  input_tokens: usage.input_tokens ?? null,
  output_tokens: usage.output_tokens ?? null,
  cache_read_tokens: usage.cache_read_input_tokens ?? null,
  cache_creation_tokens: usage.cache_creation_input_tokens ?? null,
  subtype: entry.subtype || null,
  is_error: entry.is_error === true,
};
fs.writeFileSync(telemetryPath, JSON.stringify(record, null, 2) + '\n');
console.log(
  `${stage}: $${record.cost_usd ?? '?'} over ${record.turns ?? '?'} turns (${record.subtype})`
);
if (record.is_error) fail(`${record.subtype || 'error'}: ${text.split('\n')[0]}`.trim());
