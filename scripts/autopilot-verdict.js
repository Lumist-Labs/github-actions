#!/usr/bin/env node
'use strict';

// Parses the scoring model's output and decides, for real, whether autopilot may
// proceed. Called by .github/workflows/claude-issue-autopilot.yml.
//
//   node autopilot-verdict.js <raw-output> <verdict-json-out> <comment-md-out>
//
// Node rather than jq because jq is not guaranteed on the self-hosted runner and
// node is installed for Claude Code anyway.
//
// THIS FILE IS THE GUARDRAIL, not the prompt. Everything here re-derives the
// decision from the model's own reported file list and overrules it on any
// mismatch. The model can only ever make the verdict *more* restrictive by
// saying `review`; it can never talk its way past a blocked path, an unknown
// branch prefix, or the point threshold.
//
// Four outcomes: `work` runs now, `offer` waits for a Beacon admin, `review`
// goes to a human, `already_fixed` asks a person to confirm and close. Anything
// that makes the change unsafe or unauthorized is a hard stop and always
// `review`. Size, missing scope and open developer questions land on `offer`.
//
// Doubt alone (the model saying `review`, or confidence below high) builds a
// draft anyway, marked `unsure`. When doubt was an offer, 1 of 15 auto runs
// from 2026-10-01 to 12-16 built anything, while every admin-started run
// produced a PR. A person still merges every PR, and the work job can stop and
// hand questions back instead of guessing.
//
// OVERRIDE=true is a Beacon admin's trigger. It waives size, confidence and the
// model's own `review`, never a stop that makes the change unsafe.
//
// Blocked paths are never built. Sensitive paths are judged: a person decides,
// and an admin's Start anyway can build them. See
// docs/runbooks/issue-autopilot.md.
//
// Reads from env: MAX_POINTS, OFFER_MAX_POINTS, BLOCKED_PATHS, SENSITIVE_PATHS,
// BRANCH_PREFIXES, OVERRIDE, ISSUE, GITHUB_OUTPUT.

const fs = require('fs');
const path = require('path');

const [rawPath, verdictPath, commentPath] = process.argv.slice(2);
const maxPoints = Number(process.env.MAX_POINTS || 2);
const offerMaxPoints = Number(process.env.OFFER_MAX_POINTS || 3);
const blocked = new RegExp(process.env.BLOCKED_PATHS || '(^alembic/)', 'i');
// Unset means none: new RegExp('') would match every path.
const sensitive = process.env.SENSITIVE_PATHS ? new RegExp(process.env.SENSITIVE_PATHS, 'i') : null;
const prefixes = (process.env.BRANCH_PREFIXES || 'feat|fix').split('|');
const issue = process.env.ISSUE || '0';
const override = process.env.OVERRIDE === 'true';
const QUESTION_MAX = 500;
const repoRoot = process.env.REPO_ROOT || '';

// The prompt says "JSON and nothing else", and models mostly comply. Mostly is
// not a parser: pull the outermost brace-delimited span and ignore any prose or
// code fence around it.
function extractJson(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) {
    throw new Error('no JSON object found in the scoring output');
  }
  return JSON.parse(text.slice(start, end + 1));
}

let parsed;
let parseError = null;
try {
  parsed = extractJson(fs.readFileSync(rawPath, 'utf8'));
} catch (err) {
  parseError = err.message;
  parsed = {};
}

// Exact scale values only: Number(null), Number('') and Number(false) are all 0, which clears every threshold.
const validPoints = [1, 2, 3, 5, 8, 13].includes(parsed.points);
const points = validPoints ? parsed.points : 99;
const files = Array.isArray(parsed.files) ? parsed.files.filter((f) => typeof f === 'string') : [];
const acceptance = Array.isArray(parsed.acceptance) ? parsed.acceptance.filter((a) => typeof a === 'string') : [];
// A scorer that wants a person often names no branch; an admin's Approve still
// needs one, so a missing branch gets a safe default. A malformed one still stops.
const branch =
  typeof parsed.branch === 'string' && parsed.branch.trim()
    ? parsed.branch.trim()
    : `${prefixes.includes('fix') ? 'fix' : prefixes[0]}/${issue}-autopilot`;
const reason = typeof parsed.reason === 'string' ? parsed.reason.trim() : '';
const blockedReason = typeof parsed.blocked_reason === 'string' ? parsed.blocked_reason.trim() : '';
// Missing or unrecognised reads as low, so a model that drops the field fails closed.
const confidence = ['high', 'medium', 'low'].includes(parsed.confidence) ? parsed.confidence : 'low';
const cleanQuestions = (list) =>
  (Array.isArray(list) ? list : [])
    .filter((q) => typeof q === 'string' && q.trim())
    // 500, not 200: a question that lists its options ran past 200 and was cut mid-sentence.
    .map((q) => q.replace(/\s+/g, ' ').trim())
    .map((q) => (q.length > QUESTION_MAX ? q.slice(0, QUESTION_MAX - 1) + '…' : q))
    .slice(0, 3);
// `questions` is the older name for the reporter's list; Beacon still reads it.
const questions = cleanQuestions(parsed.questions_for_reporter ?? parsed.questions);
const questionsForDev = cleanQuestions(parsed.questions_for_dev);

// Collected rather than returned early, so the comment can list every one that
// fired. `unsafe` is always review. `judged` is review unless an admin
// overrides. `soft` alone is an offer.
const unsafe = [];
const judged = [];
const soft = [];
const doubts = [];

if (parseError) {
  unsafe.push(`the scoring pass did not return usable JSON (${parseError})`);
}
// Only a recognised `review` is doubt; anything else the model wrote fails closed.
if (!parseError && !['work', 'review', 'already_fixed'].includes(parsed.decision)) {
  judged.push(`the scoring pass gave no usable decision (${JSON.stringify(parsed.decision)})`);
} else if (parsed.decision === 'review' && !blockedReason) {
  doubts.push(reason || 'the scoring pass chose developer review');
}
if (!parseError && !validPoints) {
  unsafe.push(`points ${JSON.stringify(parsed.points)} is not on the 1/2/3/5/8/13 scale`);
} else if (points > offerMaxPoints) {
  judged.push(`scored ${points} points, above the ${offerMaxPoints}-point offer threshold`);
} else if (points > maxPoints) {
  soft.push(`scored ${points} points, above the ${maxPoints}-point autopilot threshold`);
}
// A missing or unknown confidence still fails closed.
if (!['high', 'medium', 'low'].includes(parsed.confidence)) {
  judged.push('the scoring pass gave no usable confidence');
} else if (confidence !== 'high') {
  doubts.push(`the scoring pass reported ${confidence} confidence`);
}
if (blockedReason) {
  unsafe.push(`flagged as permanently unsuitable: ${blockedReason}`);
}

const hits = files.filter((f) => blocked.test(f));
if (hits.length) {
  unsafe.push(`touches protected paths — ${hits.join(', ')}`);
}
const sensitiveHits = sensitive ? files.filter((f) => !blocked.test(f) && sensitive.test(f)) : [];
if (sensitiveHits.length) {
  judged.push(`touches sensitive paths — ${sensitiveHits.join(', ')}`);
}

// Soft, not unsafe: an admin's Start anyway must be able to build an issue
// the scorer wouldn't scope. The work job re-checks the real diff against the
// protected paths before anything is pushed, so that guard still holds.
if (!files.length) {
  soft.push('the scoring pass named no files');
}
// Checked against the checkout, because the model can cite files that aren't
// there. Some missing may be files it means to create, so that's a doubt; all
// of them missing means it scoped a codebase it didn't read, so a person decides.
// A glob names no single file, so it isn't checked. Anything outside the repo,
// a directory, or the workflow's own folders in the workspace counts as missing.
const NOT_REPO = ['.shared-actions/', '.autopilot-attachments/'];
function inRepo(f) {
  const full = path.resolve(repoRoot, f);
  if (!full.startsWith(path.resolve(repoRoot) + path.sep)) return false;
  const rel = path.relative(repoRoot, full);
  if (NOT_REPO.some((p) => rel === p.slice(0, -1) || rel.startsWith(p))) return false;
  try {
    return fs.statSync(full).isFile();
  } catch {
    return false;
  }
}
const checkable = files.filter((f) => !/[*?[\]{}]/.test(f));
if (repoRoot && checkable.length) {
  const missing = checkable.filter((f) => !inRepo(f));
  if (missing.length === checkable.length) {
    soft.push(`none of the files it named exist: ${missing.join(', ')}`);
  } else if (missing.length) {
    doubts.push(`named files that don't exist yet: ${missing.join(', ')}`);
  }
}
// An open product or technical choice is a person's call, so it never auto-builds.
if (questionsForDev.length) {
  soft.push(`${questionsForDev.length} open question(s) for a developer`);
}
if (!acceptance.length) {
  soft.push('no acceptance criteria');
}

// A branch prefix outside the consumer's CI filter produces a PR with no checks
// at all, and nothing about that failure is visible — so an unknown prefix is a
// hard stop, not a silent rewrite.
//
// The whole name is matched, not just its start: `branch` is written to
// GITHUB_OUTPUT below, and a model-supplied newline would let it append its own
// `decision=work` after ours and win.
const prefix = branch.split('/')[0];
if (!branch.includes('/') || !prefixes.includes(prefix)) {
  unsafe.push(`branch "${branch || '(none)'}" is not one of ${prefixes.map((p) => p + "/…").join(", ")}, which would leave the PR without CI checks`);
} else if (!new RegExp(`^[a-z]+/${issue}-[a-z0-9]+(-[a-z0-9]+)*$`).test(branch)) {
  unsafe.push(`branch "${JSON.stringify(branch)}" is not \`${prefix}/${issue}-lowercase-kebab\`, which the repeat-run guard relies on`);
}

let decision;
// Already fixed skips the build gates: nothing gets built, a person confirms it.
// An admin's override still means "build it", and unusable output still stops.
if (parsed.decision === 'already_fixed' && !parseError && !override) decision = 'already_fixed';
else if (unsafe.length) decision = 'review';
else if (override) decision = 'work';
else if (judged.length) decision = 'review';
else decision = soft.length ? 'offer' : 'work';
const unsure = decision === 'work' && !override && doubts.length > 0;
// What stopped it, kept apart from doubts so an offer or review never cites a
// doubt as its reason.
const stops = [...unsafe, ...judged, ...soft];
const objections = override && !unsafe.length ? [] : [...unsafe, ...judged, ...soft, ...doubts];
const waived = override && !unsafe.length ? [...judged, ...soft, ...doubts] : [];

fs.writeFileSync(
  verdictPath,
  JSON.stringify({ decision, unsure, override, points, confidence, branch, files, acceptance, reason, objections, waived, sensitive: sensitiveHits }, null, 2)
);

const DECISION_TEXT = {
  work: 'implement it — a draft PR is on the way',
  offer: 'offered — waiting for a Beacon admin to start it',
  review: 'developer review',
  already_fixed: 'looks already fixed — a person confirms and closes it',
};

// Model-written text goes into the visible comment too, where a stray `<!--`
// would open an HTML comment and hide everything after it.
const visible = (text) => text.replace(/<!--/g, '<!\u200b--').replace(/-->/g, '--\u200b>');

const md = [];
// Hidden marker carrying the score as JSON. The work job finds its brief by
// the marker, and Beacon stores the score from it. `--` is escaped so nothing
// in a reason can close the HTML comment early.
const scoreData = JSON.stringify({ decision, unsure, points: validPoints ? points : null, confidence, reason, objections, waived, questions, questions_for_dev: questionsForDev, files: files.slice(0, 20), acceptance: acceptance.slice(0, 10) })
  .replace(/--/g, '-\\u002d');
md.push(`<!-- autopilot-verdict ${scoreData} -->`);
md.push('### Autopilot score');
md.push('');
md.push('| | |');
md.push('|---|---|');
md.push(`| **Points** | ${validPoints ? points : '—'} |`);
md.push(`| **Confidence** | ${parseError ? '—' : confidence} |`);
md.push(`| **Threshold** | ≤ ${maxPoints} automatic, ≤ ${offerMaxPoints} on offer |`);
md.push(`| **Decision** | ${DECISION_TEXT[decision]} |`);
if (decision === 'work') md.push(`| **Branch** | \`${branch}\` |`);
md.push('');
if (reason) {
  md.push(visible(reason));
  md.push('');
}
if (files.length) {
  md.push('**Files in scope:**');
  md.push('');
  files.forEach((f) => md.push(`- \`${f}\``));
  md.push('');
}
if (acceptance.length) {
  md.push('**Done when:**');
  md.push('');
  acceptance.forEach((a) => md.push(`- ${a}`));
  md.push('');
}
if (questions.length) {
  md.push('**Questions for the reporter:**');
  md.push('');
  questions.forEach((q) => md.push(`- ${visible(q)}`));
  md.push('');
}
if (questionsForDev.length) {
  md.push('**Questions for a developer:**');
  md.push('');
  questionsForDev.forEach((q) => md.push(`- ${visible(q)}`));
  md.push('');
}
function alsoNoted() {
  if (!doubts.length) return;
  md.push('**Also noted:**');
  md.push('');
  doubts.forEach((o) => md.push(`- ${visible(o)}`));
  md.push('');
}
if (decision === 'review') {
  md.push('**Why this needs a developer:**');
  md.push('');
  stops.forEach((o) => md.push(`- ${visible(o)}`));
  md.push('');
  alsoNoted();
  md.push(override
    ? 'Nothing has been changed. An admin trigger cannot waive these; fix the issue or work it by hand.'
    : 'Nothing has been changed. If you disagree, fix the issue body and trigger autopilot again.');
} else if (decision === 'offer') {
  md.push('**Why this is offered rather than automatic:**');
  md.push('');
  stops.forEach((o) => md.push(`- ${visible(o)}`));
  md.push('');
  alsoNoted();
  md.push('Nothing protected is in scope. Nothing has been changed; a Beacon admin can start it.');
} else {
  if (override) {
    md.push(waived.length ? '**Started by a Beacon admin, waiving:**' : '**Started by a Beacon admin.**');
    md.push('');
    waived.forEach((o) => md.push(`- ${visible(o)}`));
    if (waived.length) md.push('');
  }
  if (unsure) {
    md.push('**Built anyway, with these doubts:**');
    md.push('');
    doubts.forEach((o) => md.push(`- ${visible(o)}`));
    md.push('');
    md.push('Check these before reviewing the diff. The PR is labelled `autopilot-unsure`.');
    md.push('');
  }
  md.push('The pull request will be opened as a **draft** with no local verification — CI on it is the first real check.');
}
fs.writeFileSync(commentPath, md.join('\n') + '\n');

// The run page shows this, so a green run still says what Autopilot decided.
if (process.env.GITHUB_STEP_SUMMARY) {
  const summary = [
    `### Autopilot: ${DECISION_TEXT[decision]}`,
    '',
    `${validPoints ? points + ' points' : 'no valid score'}, ${confidence} confidence`,
    '',
    ...objections.map((o) => `- ${o}`),
  ];
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary.join('\n') + '\n');
}

if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(
    process.env.GITHUB_OUTPUT,
    `decision=${decision}\npoints=${points}\nbranch=${decision === 'work' ? branch : ''}\nunsure=${unsure}\n`
  );
}

console.log(`decision=${decision} points=${points} branch=${branch || '(none)'}`);
if (objections.length) console.log(objections.map((o) => `  - ${o}`).join('\n'));
