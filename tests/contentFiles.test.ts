import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ISOLATED_CONTENT_FILES, ALL_FRAMES_ISOLATED_FILES, CONTENT_SCRIPT_FILES } from '../src/background/browser/contentFiles.ts';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

test('contentFiles.ts alias matches the primary list', () => {
  assert.deepEqual(CONTENT_SCRIPT_FILES, ISOLATED_CONTENT_FILES);
});

test('public/manifest.json content_scripts agree with contentFiles.ts lists', () => {
  const manifestPath = path.join(ROOT, 'public', 'manifest.json');
  assert.ok(fs.existsSync(manifestPath), 'manifest.json must exist');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  const scripts = manifest.content_scripts as Array<{ js?: Array<string>; world?: string }>;
  assert.ok(Array.isArray(scripts), 'manifest.content_scripts must be an array');

  const isolatedEntry = scripts.find((s) => !s.world || s.world === 'ISOLATED');
  assert.ok(isolatedEntry, 'isolated content scripts entry must exist');
  assert.deepEqual(isolatedEntry.js, [...ISOLATED_CONTENT_FILES]);

  // The all-frames entry carries the frame agent into every frame.
  const allFramesEntry = scripts.find((s) => (!s.world || s.world === 'ISOLATED') && s !== isolatedEntry);
  assert.ok(allFramesEntry, 'the all-frames entry must exist');
  assert.deepEqual(allFramesEntry.js, [...ALL_FRAMES_ISOLATED_FILES]);
});

test('vite.config.mjs CONTENT_ENTRIES outputs agree with contentFiles.ts lists', async () => {
  // @ts-expect-error vite.config.mjs is untyped ESM
  const { CONTENT_ENTRIES } = (await import('../vite.config.mjs')) as unknown as {
    CONTENT_ENTRIES: Array<{ input: string; output: string }>;
  };
  const outputs = CONTENT_ENTRIES.map((e) => e.output);
  const expected = [...ISOLATED_CONTENT_FILES, ...ALL_FRAMES_ISOLATED_FILES];
  assert.deepEqual(outputs.sort(), expected.sort());
});

function isEnabledEnv(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== '' && normalized !== '0' && normalized !== 'false';
}

test('dist/content files agree with contentFiles.ts when dist/content exists', () => {
  const distDir = path.join(ROOT, 'dist');
  const distContent = path.join(distDir, 'content');
  if (!fs.existsSync(distDir)) {
    if (isEnabledEnv(process.env.CI) || isEnabledEnv(process.env.TARK_VERIFY)) {
      assert.fail('dist/ must exist during verify and CI (run npm run build before npm test)');
    }
    return;
  }
  assert.ok(fs.existsSync(distContent), 'dist/ exists, so dist/content/ must exist too');

  const filesOnDisk = fs.readdirSync(distContent)
    .filter((f) => f.endsWith('.js') && !f.endsWith('.map'))
    .map((f) => `content/${f}`);

  const expected = [...ISOLATED_CONTENT_FILES, ...ALL_FRAMES_ISOLATED_FILES];
  assert.deepEqual(filesOnDisk.sort(), expected.sort());
});
