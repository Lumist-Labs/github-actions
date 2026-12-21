'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'autopilot-verdict.js');

const GOOD = {
  points: 1,
  confidence: 'high',
  decision: 'work',
  reason: 'one-line fix',
  branch: 'fix/7-null-check',
  files: ['src/app/page.py', 'tests/test_page.py'],
  acceptance: ['page renders with no items'],
};

function run(raw, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verdict-'));
  const rawPath = path.join(dir, 'raw.txt');
  const outputPath = path.join(dir, 'output');
  fs.writeFileSync(rawPath, typeof raw === 'string' ? raw : JSON.stringify(raw));
  fs.writeFileSync(outputPath, '');
  execFileSync('node', [SCRIPT, rawPath, path.join(dir, 'v.json'), path.join(dir, 'c.md')], {
    env: {
      ...process.env,
      MAX_POINTS: '2',
      OFFER_MAX_POINTS: '3',
      BLOCKED_PATHS: '(^alembic/)|(auth)',
      BRANCH_PREFIXES: 'feat|fix',
      ISSUE: '7',
      GITHUB_OUTPUT: outputPath,
      ...env,
    },
  });
  return {
    verdict: JSON.parse(fs.readFileSync(path.join(dir, 'v.json'), 'utf8')),
    comment: fs.readFileSync(path.join(dir, 'c.md'), 'utf8'),
    output: fs.readFileSync(outputPath, 'utf8'),
  };
}

const decision = (raw) => run(raw).verdict.decision;

test('small, confident and clean is work', () => {
  assert.equal(decision(GOOD), 'work');
  assert.equal(decision({ ...GOOD, points: 2 }), 'work');
});

test('JSON wrapped in prose still parses', () => {
  assert.equal(decision(`Here you go:\n${JSON.stringify(GOOD)}\nDone.`), 'work');
});

test('the scorer wanting a person, or scoping nothing, is an offer at offer size', () => {
  const offerSized = { ...GOOD, points: 3 };
  assert.equal(decision({ ...offerSized, files: [] }), 'offer');
  assert.equal(decision({ ...offerSized, acceptance: [] }), 'offer');
  assert.equal(decision({ ...offerSized, decision: 'review' }), 'offer');
  assert.equal(decision({ ...GOOD, decision: 'review', files: [], acceptance: [], branch: undefined }), 'offer');
});

test('one size step over is an offer, whatever the confidence', () => {
  assert.equal(decision({ ...GOOD, points: 3 }), 'offer');
  assert.equal(decision({ ...GOOD, points: 3, confidence: 'medium' }), 'offer');
  assert.equal(decision({ ...GOOD, points: 3, confidence: 'low' }), 'offer');
});

test('doubt alone builds a draft marked unsure', () => {
  for (const raw of [
    { ...GOOD, confidence: 'medium' },
    { ...GOOD, confidence: 'low' },
    { ...GOOD, decision: 'review', reason: 'cannot reproduce from the report' },
  ]) {
    const r = run(raw);
    assert.equal(r.verdict.decision, 'work', JSON.stringify(raw));
    assert.equal(r.verdict.unsure, true);
    assert.match(r.output, /^unsure=true$/m);
    assert.match(r.output, /^branch=fix\/7-null-check$/m);
    assert.match(r.comment, /Built anyway, with these doubts/);
  }
  const marker = JSON.parse(run({ ...GOOD, confidence: 'low' }).comment.match(/<!-- autopilot-verdict (\{.*?\}) -->/)[1]);
  assert.equal(marker.unsure, true);
});

test('a confident run, or an admin start, is not unsure', () => {
  const r = run(GOOD);
  assert.equal(r.verdict.unsure, false);
  assert.match(r.output, /^unsure=false$/m);
  assert.doesNotMatch(r.comment, /Built anyway/);
  assert.equal(run({ ...GOOD, confidence: 'low' }, { OVERRIDE: 'true' }).verdict.unsure, false);
});

test('doubt does not lift missing scope off an offer', () => {
  assert.equal(decision({ ...GOOD, confidence: 'low', files: [] }), 'offer');
  assert.equal(decision({ ...GOOD, confidence: 'low', acceptance: [] }), 'offer');
});

test('too big is review', () => {
  assert.equal(decision({ ...GOOD, points: 5 }), 'review');
});

test('missing or unknown confidence fails closed', () => {
  const { confidence, ...rest } = GOOD;
  assert.equal(decision(rest), 'review');
  assert.equal(decision({ ...GOOD, confidence: 'very high' }), 'review');
});

test('hard stops stay review even when size would only make it an offer', () => {
  const offerSized = { ...GOOD, points: 3 };
  assert.equal(decision({ ...offerSized, files: ['src/auth/session.py'] }), 'review');
  assert.equal(decision({ ...offerSized, blocked_reason: 'touches the vault' }), 'review');
  assert.equal(decision({ ...offerSized, branch: 'docs/7-x' }), 'review');
  assert.equal(decision({ ...offerSized, branch: 'fix/8-x' }), 'review');
});

test('points off the Fibonacci scale fail closed', () => {
  for (const points of [null, '', false, [], '1', 0, 4, undefined]) {
    assert.equal(decision({ ...GOOD, points }), 'review', `points=${JSON.stringify(points)}`);
  }
});

test('unparseable output is review', () => {
  assert.equal(decision('no json here'), 'review');
});

test('a newline in branch cannot inject a second decision', () => {
  const { output } = run({ ...GOOD, files: ['src/auth.py'], branch: 'fix/7-x\ndecision=work' });
  assert.deepEqual(output.trim().split('\n'), ['decision=review', 'points=1', 'branch=', 'unsure=false']);
});

test('branch is only emitted for work', () => {
  assert.match(run(GOOD).output, /^branch=fix\/7-null-check$/m);
  assert.match(run({ ...GOOD, points: 3 }).output, /^branch=$/m);
});

test('offer comment names the soft reasons', () => {
  const { comment } = run({ ...GOOD, points: 3, confidence: 'medium' });
  assert.match(comment, /offered rather than automatic/);
  assert.match(comment, /above the 2-point autopilot threshold/);
  assert.match(comment, /medium confidence/);
});

const overridden = (raw) => run(raw, { OVERRIDE: 'true' }).verdict.decision;

test('an admin trigger waives size, confidence and the model saying review', () => {
  assert.equal(overridden({ ...GOOD, points: 8 }), 'work');
  assert.equal(overridden({ ...GOOD, confidence: 'low' }), 'work');
  assert.equal(overridden({ ...GOOD, confidence: 'medium', points: 3 }), 'work');
  assert.equal(overridden({ ...GOOD, decision: 'review', reason: 'too big' }), 'work');
  // The scorer declining to scope it is its judgment too; the diff check still guards.
  assert.equal(overridden({ ...GOOD, decision: 'review', files: [], acceptance: [] }), 'work');
});

test('an admin trigger never waives an unsafe stop', () => {
  assert.equal(overridden({ ...GOOD, files: ['src/auth/session.py'] }), 'review');
  assert.equal(overridden({ ...GOOD, blocked_reason: 'touches the vault' }), 'review');
  assert.equal(overridden({ ...GOOD, branch: 'docs/7-x' }), 'review');
  assert.equal(overridden({ ...GOOD, branch: 'fix/8-x' }), 'review');
  assert.equal(overridden({ ...GOOD, points: null }), 'review');
  assert.equal(overridden('no json here'), 'review');
});

test('override comment lists what was waived', () => {
  const { comment, verdict } = run({ ...GOOD, points: 5, confidence: 'medium' }, { OVERRIDE: 'true' });
  assert.match(comment, /Started by a Beacon admin, waiving/);
  assert.match(comment, /above the 3-point offer threshold/);
  assert.equal(verdict.waived.length, 2);
});

test('only the literal string true overrides', () => {
  assert.equal(run({ ...GOOD, points: 8 }, { OVERRIDE: '1' }).verdict.decision, 'review');
});

test('the marker carries the score as JSON that cannot close the comment', () => {
  const { comment } = run({ ...GOOD, reason: 'uses --> and -- in text' });
  const m = comment.match(/<!-- autopilot-verdict (.*?) -->/);
  assert.ok(m, 'marker present on one line');
  const data = JSON.parse(m[1]);
  assert.equal(data.decision, 'work');
  assert.equal(data.points, 1);
  assert.equal(data.reason, 'uses --> and -- in text');
});

test('a reason quoting an HTML comment cannot hide the rest of the comment', () => {
  const { comment } = run({ ...GOOD, points: 5, reason: 'the template has <!-- note --> in it' });
  const visibleText = comment.replace(/<!-- autopilot-verdict .*? -->/, '');
  assert.ok(!visibleText.includes('<!--'), 'no raw comment opener outside the marker');
  assert.match(visibleText, /needs a developer/);
});

test('already fixed is its own outcome, and never builds', () => {
  assert.equal(decision({ ...GOOD, decision: 'already_fixed' }), 'already_fixed');
  // Even over protected paths: nothing is built, a person confirms.
  assert.equal(decision({ ...GOOD, decision: 'already_fixed', files: ['src/auth/x.py'] }), 'already_fixed');
  const { comment } = run({ ...GOOD, decision: 'already_fixed' });
  assert.match(comment, /looks already fixed/);
});

test('an admin override still builds an already-fixed report', () => {
  const { verdict } = run({ ...GOOD, decision: 'already_fixed' }, { OVERRIDE: 'true' });
  assert.equal(verdict.decision, 'work');
});

test('questions reach the score marker and the comment, capped at three', () => {
  const qs = ['Which screen?', 'What was the exact error?', 'Every time?', 'A fourth?', '  '];
  const { comment } = run({ ...GOOD, questions: qs });
  const marker = JSON.parse(comment.match(/<!-- autopilot-verdict (.*) -->/)[1]);
  assert.deepEqual(marker.questions, ['Which screen?', 'What was the exact error?', 'Every time?']);
  assert.match(comment, /Questions for the reporter/);
});

test('a sensitive path needs a person, and Start anyway can build it', () => {
  const touching = { ...GOOD, files: ['src/db/crud_contacts.py', 'tests/test_contacts.py'] };
  const env = { SENSITIVE_PATHS: '(^src/db/)' };
  const scored = run(touching, env).verdict;
  assert.equal(scored.decision, 'review');
  assert.deepEqual(scored.sensitive, ['src/db/crud_contacts.py']);
  const started = run(touching, { ...env, OVERRIDE: 'true' }).verdict;
  assert.equal(started.decision, 'work');
  assert.match(started.waived.join('\n'), /sensitive paths — src\/db\/crud_contacts\.py/);
});

test('a path both blocked and sensitive stays blocked on Start anyway', () => {
  const touching = { ...GOOD, files: ['src/auth.py'] };
  const v = run(touching, { SENSITIVE_PATHS: '(auth)', OVERRIDE: 'true' }).verdict;
  assert.equal(v.decision, 'review');
  assert.deepEqual(v.sensitive, []);
});

test('no sensitive paths configured matches nothing', () => {
  assert.equal(run(GOOD, { SENSITIVE_PATHS: '' }).verdict.decision, 'work');
});

test('dev questions reach the marker, the comment, and keep it off auto', () => {
  const r = run({ ...GOOD, questions_for_dev: ['Should Last Contacted follow the period, or stay all-time?'] });
  assert.equal(r.verdict.decision, 'offer');
  const marker = JSON.parse(r.comment.match(/<!-- autopilot-verdict (\{.*?\}) -->/)[1]);
  assert.deepEqual(marker.questions_for_dev, ['Should Last Contacted follow the period, or stay all-time?']);
  assert.deepEqual(marker.questions, []);
  assert.match(r.comment, /\*\*Questions for a developer:\*\*/);
});

test('questions_for_reporter lands in the old questions field Beacon reads', () => {
  const r = run({ ...GOOD, questions_for_reporter: ['Which page?'] });
  const marker = JSON.parse(r.comment.match(/<!-- autopilot-verdict (\{.*?\}) -->/)[1]);
  assert.deepEqual(marker.questions, ['Which page?']);
  assert.deepEqual(marker.questions_for_dev, []);
  assert.equal(r.verdict.decision, 'work');
});

test('an unrecognised decision fails closed instead of counting as doubt', () => {
  assert.equal(decision({ ...GOOD, decision: 'banana' }), 'review');
  const { decision: _omit, ...noDecision } = GOOD;
  assert.equal(decision(noDecision), 'review');
});

test('doubt never lifts a sensitive or blocked path', () => {
  const run2 = (raw) => run(raw, { SENSITIVE_PATHS: '(crud_)' }).verdict.decision;
  assert.equal(run2({ ...GOOD, confidence: 'low', files: ['src/db/crud_contacts.py'] }), 'review');
  assert.equal(decision({ ...GOOD, decision: 'review', files: ['src/auth/session.py'] }), 'review');
});

test('an offer cites what stopped it and lists doubts apart', () => {
  const { comment } = run({ ...GOOD, points: 3, decision: 'review', reason: 'cannot reproduce', confidence: 'medium' });
  const why = comment.split('**Why this is offered rather than automatic:**')[1].split('**Also noted:**')[0];
  assert.match(why, /above the 2-point autopilot threshold/);
  assert.doesNotMatch(why, /medium confidence|cannot reproduce/);
  const noted = comment.split('**Also noted:**')[1];
  assert.match(noted, /medium confidence/);
  assert.match(noted, /cannot reproduce/);
});


function withRepo(present) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-'));
  for (const f of present) {
    fs.mkdirSync(path.join(dir, path.dirname(f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), '');
  }
  return dir;
}

test('cited files that all exist change nothing', () => {
  const root = withRepo(GOOD.files);
  const r = run(GOOD, { REPO_ROOT: root });
  assert.equal(r.verdict.decision, 'work');
  assert.equal(r.verdict.unsure, false);
});

test('a cited file that does not exist yet is a doubt, so it builds unsure', () => {
  const root = withRepo([GOOD.files[0]]);
  const r = run(GOOD, { REPO_ROOT: root });
  assert.equal(r.verdict.decision, 'work');
  assert.equal(r.verdict.unsure, true);
  assert.match(r.comment, /don't exist yet: tests\/test_page\.py/);
});

test('every cited file missing means it scoped the wrong codebase: offer', () => {
  const r = run(GOOD, { REPO_ROOT: withRepo([]) });
  assert.equal(r.verdict.decision, 'offer');
  assert.match(r.comment, /none of the files it named exist/);
});


test('paths that escape the repo, directories and the workflow folders count as missing', () => {
  const root = withRepo([GOOD.files[0], '.shared-actions/x.js', 'src/dir/keep']);
  for (const bad of ['.', '../..', '/etc/passwd', 'src/dir', '.shared-actions/x.js', '']) {
    const r = run({ ...GOOD, files: [bad].filter(Boolean).concat(GOOD.files[0]) }, { REPO_ROOT: root });
    if (bad) assert.equal(r.verdict.unsure, true, `${JSON.stringify(bad)} should be missing`);
  }
});

test('a glob is not checked either way', () => {
  const root = withRepo(GOOD.files);
  const r = run({ ...GOOD, files: [...GOOD.files, 'src/**/*.py'] }, { REPO_ROOT: root });
  assert.equal(r.verdict.unsure, false);
});

test('without REPO_ROOT nothing is checked', () => {
  assert.equal(run(GOOD).verdict.unsure, false);
});


test('a long question survives to 500 characters, then is marked as cut', () => {
  const q300 = 'Scope: ship only a Copy link button, or also build invite-by-link for private projects? ' .repeat(4);
  const r = run({ ...GOOD, questions_for_dev: [q300, 'x'.repeat(900)] });
  const marker = JSON.parse(r.comment.match(/<!-- autopilot-verdict (\{.*?\}) -->/)[1]);
  assert.equal(marker.questions_for_dev[0], q300.trim());
  assert.equal(marker.questions_for_dev[1].length, 500);
  assert.ok(marker.questions_for_dev[1].endsWith('…'));
});


test('the marker carries the files and Done when criteria for Beacon', () => {
  const marker = JSON.parse(run(GOOD).comment.match(/<!-- autopilot-verdict (\{.*?\}) -->/)[1]);
  assert.deepEqual(marker.files, GOOD.files);
  assert.deepEqual(marker.acceptance, GOOD.acceptance);
});
