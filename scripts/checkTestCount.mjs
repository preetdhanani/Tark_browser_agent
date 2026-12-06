#!/usr/bin/env node


import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FLOOR_FILE = path.join(ROOT, 'tests', 'test-count-floor.json');
const TEST_FILE_RE = /\.test\.(?:js|ts)$/;
const FALLBACK_GLOBS = ['tests/**/*.test.js', 'tests/**/*.test.ts'];

export function collectTestFiles(root = ROOT, gitEnv = process.env) {
  const git = spawnSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'tests'],
    { cwd: root, encoding: 'utf8', env: gitEnv, maxBuffer: 16 * 1024 * 1024 }
  );
  if (git.status !== 0 || typeof git.stdout !== 'string') return [...FALLBACK_GLOBS];
  const unique = new Set();
  for (const entry of git.stdout.split('\0')) {
    const normalized = entry.replace(/\\/g, '/').trim();
    if (!normalized || !TEST_FILE_RE.test(normalized)) continue;
    const full = path.join(root, ...normalized.split('/'));
    if (fs.existsSync(full) && fs.statSync(full).isFile()) unique.add(normalized);
  }
  return [...unique].sort();
}

export function main(argv = process.argv.slice(2)) {
  const update = argv.includes('--update');
  const floorData = JSON.parse(fs.readFileSync(FLOOR_FILE, 'utf8'));
  const floor = Number(floorData.floor);
  if (!Number.isFinite(floor)) {
    console.error(`checkTestCount: ${path.relative(ROOT, FLOOR_FILE)} has no numeric "floor".`);
    process.exit(2);
  }

  const files = collectTestFiles(ROOT);
  let actual = 0;
  if (files.length > 0) {
    const res = spawnSync(
      process.execPath,
      ['--test', '--test-reporter=tap', ...files],
      { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
    );
    const tap = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    if (res.error || res.status !== 0) {
      console.error(`checkTestCount: FAILED - test runner exited with status ${res.status ?? 'error'}.`);
      if (res.error) console.error(res.error.message);
      console.error(tap.slice(-2000));
      process.exit(res.status && res.status > 0 ? res.status : 1);
    }
    const match = tap.match(/^# tests (\d+)\s*$/m);
    if (!match) {
      console.error('checkTestCount: could not find "# tests <n>" in the node --test summary.');
      console.error(tap.slice(-2000));
      process.exit(2);
    }
    actual = Number(match[1]);
  }

  if (actual < floor) {
    console.error(`checkTestCount: FAILED - the suite has ${actual} tests, below the floor of ${floor}.`);
    console.error('A change deleted tests. Restore them or consciously lower the floor in tests/test-count-floor.json.');
    process.exit(1);
  }

  if (update && actual > floor) {
    fs.writeFileSync(FLOOR_FILE, `${JSON.stringify({ floor: actual }, null, 2)}\n`);
    console.log(`checkTestCount: floor raised ${floor} -> ${actual}`);
  } else if (actual > floor) {
    console.log(`checkTestCount: ${actual} tests (floor ${floor}). Run "npm run check:tests -- --update" to raise the floor.`);
  } else {
    console.log(`checkTestCount: ${actual} tests, floor ${floor} - ok.`);
  }
  process.exit(0);
}

const isMain = Boolean(
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
);
if (isMain) main();
