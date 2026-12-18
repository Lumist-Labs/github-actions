#!/usr/bin/env node
'use strict';

// Splits `claude --print --output-format json --verbose` output into the text the
// next steps read and one telemetry record for Beacon.
//
//   node claude-result.js <json-in> <text-out> <stage> <telemetry-out>
//
// The text goes to <text-out> exactly as plain --print used to write it. The
// record (cost, turns, tokens, duration, model) goes to <telemetry-out>, which the
// job uploads as an artifact. Exits 1 only when there is no result entry at all,
// because then there is no text for the next step either.

const fs = require('fs');

const [jsonPath, textPath, stage, telemetryPath] = process.argv.slice(2);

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
  console.log(`::error::Claude's ${stage} output had no result entry`);
  process.exit(1);
}

fs.writeFileSync(textPath, typeof entry.result === 'string' ? entry.result : '');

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
