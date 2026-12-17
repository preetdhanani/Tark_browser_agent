import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectTestFiles } from '../scripts/checkTestCount.mjs';
import { STEPS } from '../scripts/verify.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

function cleanGitEnv(ceilingDir) {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  env.GIT_CEILING_DIRECTORIES = ceilingDir;
  return env;
}

test('collectTestFiles excludes gitignored test files and includes tracked plus new non-ignored tests', () => {
  const repoFiles = collectTestFiles(ROOT);
  assert.ok(repoFiles.length > 0, 'repo must have tracked test files');
  assert.ok(repoFiles.every((file) => file.startsWith('tests/') && /\.test\.(?:js|ts)$/.test(file)));
  assert.ok(repoFiles.includes('tests/checkTestCount.test.js'));
  for (const ignored of ['tests/mcp/keyProxy.test.ts', 'tests/mcp/metrics.test.ts', 'tests/realCorpus.test.js']) {
    assert.equal(repoFiles.includes(ignored), false, `gitignored file must not be counted: ${ignored}`);
  }
  assert.equal(repoFiles.some((file) => file.startsWith('tests/e2e/') || file.startsWith('tests/evals/')), false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tark-check-tests-'));
  try {
    const env = cleanGitEnv(path.dirname(tmp));
    execFileSync('git', ['init'], { cwd: tmp, env });
    fs.writeFileSync(path.join(tmp, '.gitignore'), 'tests/localOnly.test.js\n');
    fs.mkdirSync(path.join(tmp, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'tests', 'tracked.test.js'), '');
    execFileSync('git', ['add', '.gitignore', 'tests/tracked.test.js'], { cwd: tmp, env });
    fs.writeFileSync(path.join(tmp, 'tests', 'newUntracked.test.js'), '');
    fs.writeFileSync(path.join(tmp, 'tests', 'localOnly.test.js'), '');

    assert.deepEqual(collectTestFiles(tmp, env), [
      'tests/newUntracked.test.js',
      'tests/tracked.test.js',
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('collectTestFiles falls back to glob patterns outside a git repository', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tark-nogit-tests-'));
  try {
    const env = cleanGitEnv(path.dirname(tmp));
    assert.deepEqual(collectTestFiles(tmp, env), ['tests/**/*.test.js', 'tests/**/*.test.ts']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('verify.mjs and CI run the same gate steps in order, building dist/ and zip before tests', () => {
  const ciRaw = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const ciSteps = [];
  for (const rawLine of ciRaw.split('\n')) {
    const line = rawLine.replace(/#.*$/, '').trim();
    const match = line.match(/^run:\s*npm\s+(.+)$/);
    if (!match) continue;
    const cmd = match[1].trim();
    if (cmd === 'ci') continue;
    if (cmd === 'test') ciSteps.push('test');
    else if (cmd.startsWith('run ')) ciSteps.push(cmd.slice(4).trim());
  }

  assert.deepEqual(ciSteps, STEPS);
  const testIndex = STEPS.indexOf('test');
  const floorIndex = STEPS.indexOf('check:tests');
  assert.ok(testIndex > 0 && floorIndex > testIndex, 'check:tests must run after test');
  assert.ok(STEPS.includes('lint'), 'oxlint must run as part of verify and CI');
  for (const artifactStep of ['build', 'evalscan', 'zip']) {
    const idx = STEPS.indexOf(artifactStep);
    assert.ok(idx >= 0 && idx < testIndex, `${artifactStep} must run before test so artifact guards are active`);
  }
});

test('checkTestCount fails when a test fails even if total test count meets the floor', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tark-red-suite-'));
  try {
    fs.mkdirSync(path.join(tmp, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'scripts'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'scripts', 'checkTestCount.mjs'), path.join(tmp, 'scripts', 'checkTestCount.mjs'));
    fs.writeFileSync(path.join(tmp, 'tests', 'test-count-floor.json'), JSON.stringify({ floor: 1 }));
    fs.writeFileSync(path.join(tmp, 'tests', 'red.test.js'), "import test from 'node:test'; import assert from 'node:assert/strict'; test('boom', () => assert.equal(1, 2));\n");
    let exitCode = 0;
    try {
      execFileSync(process.execPath, [path.join(tmp, 'scripts', 'checkTestCount.mjs')], { cwd: tmp, encoding: 'utf8', env: cleanGitEnv(path.dirname(tmp)) });
    } catch (error) {
      exitCode = error.status ?? 1;
    }
    assert.notEqual(exitCode, 0, 'checkTestCount must exit non-zero when a test fails');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
