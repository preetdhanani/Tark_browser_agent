import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildFinishFiles,
  FILES_MAX,
  FILES_MAX_CHARS,
  isTransientProviderError,
  normalizeToolName,
  parseToolArguments,
  readErrorShape,
  RECORDS_MAX,
  RECORDS_MAX_CHARS,
  saveRecords
} from '../../src/background/mcp/modelTransport.ts';
import type { JsonObject } from '../../src/shared/json.ts';

const ALLOWED = ['click', 'read_page', 'take_screenshot'];

test('readErrorShape keeps only known fields with valid types and ignores everything else', () => {
  assert.deepEqual(readErrorShape(null), {});
  assert.deepEqual(readErrorShape(undefined), {});
  assert.deepEqual(readErrorShape('boom'), {});
  assert.deepEqual(readErrorShape(42), {});
  assert.deepEqual(readErrorShape({}), {});
  assert.deepEqual(readErrorShape({
    tark: 'user',
    name: 'ProviderTimeoutError',
    status: 429,
    message: 'rate limited',
    kind: 'context',
    retryAfterMs: 1500,
    extra: 'ignored'
  }), {
    tark: 'user',
    name: 'ProviderTimeoutError',
    status: 429,
    message: 'rate limited',
    kind: 'context',
    retryAfterMs: 1500
  });
  assert.deepEqual(readErrorShape({
    tark: 1,
    name: false,
    status: true,
    message: null,
    kind: 7,
    retryAfterMs: 'soon'
  }), {});
  assert.deepEqual(readErrorShape({ status: '503' }), { status: '503' });
});

test('isTransientProviderError excludes user aborts, AbortError, ProviderTimeoutError, and non-transient failures', () => {
  assert.equal(isTransientProviderError(null), false);
  assert.equal(isTransientProviderError(undefined), false);
  assert.equal(isTransientProviderError('503'), false);
  assert.equal(isTransientProviderError({ tark: 'user', status: 503 }), false);
  assert.equal(isTransientProviderError({ tark: 'user', name: 'TypeError', message: 'fetch failed' }), false);
  assert.equal(isTransientProviderError({ name: 'AbortError', status: 500 }), false);
  assert.equal(isTransientProviderError({ name: 'ProviderTimeoutError', status: 504 }), false);
  for (const status of [400, 401, 403, 404, 409, 422, 501]) {
    assert.equal(isTransientProviderError({ status }), false, `status ${status}`);
  }
  assert.equal(isTransientProviderError(new TypeError('cannot read properties of undefined')), false);
  assert.equal(isTransientProviderError(new Error('network error')), false);
});

test('isTransientProviderError includes 429, 500, 502, 503, 504 and network or fetch TypeError failures', () => {
  for (const status of [429, 500, 502, 503, 504]) {
    assert.equal(isTransientProviderError({ status }), true, `status ${status}`);
  }
  assert.equal(isTransientProviderError({ status: '429' }), true);
  assert.equal(isTransientProviderError({ status: '503' }), true);
  assert.equal(isTransientProviderError(new TypeError('Failed to fetch')), true);
  assert.equal(isTransientProviderError(new TypeError('fetch failed')), true);
  assert.equal(isTransientProviderError({ name: 'TypeError', message: 'network error' }), true);
  assert.equal(isTransientProviderError({ name: 'TypeError', message: 'Network unreachable' }), true);
});

test('normalizeToolName keeps allowed names and strips functions. or default_api. prefixes', () => {
  assert.equal(normalizeToolName('click', ALLOWED), 'click');
  assert.equal(normalizeToolName(' functions.read_page ', ALLOWED), 'read_page');
  assert.equal(normalizeToolName('default_api.take_screenshot', ALLOWED), 'take_screenshot');
  assert.equal(normalizeToolName('functions.click', ALLOWED), 'click');
  assert.equal(normalizeToolName('functions.default_api.click', ALLOWED), 'functions.default_api.click');
});

test('normalizeToolName preserves unknown names and blank input', () => {
  assert.equal(normalizeToolName('teleport', ALLOWED), 'teleport');
  assert.equal(normalizeToolName('functions.teleport', ALLOWED), 'functions.teleport');
  assert.equal(normalizeToolName(' default_api.teleport ', ALLOWED), ' default_api.teleport ');
  assert.equal(normalizeToolName('Click', ALLOWED), 'Click');
  assert.equal(normalizeToolName('', ALLOWED), '');
  assert.equal(normalizeToolName('   ', ALLOWED), '   ');
  assert.equal(normalizeToolName('read_page', []), 'read_page');
});

test('parseToolArguments accepts JSON objects and plain objects, and treats nullish or blank input as an empty object', () => {
  assert.deepEqual(parseToolArguments(undefined), { ok: true, args: {} });
  assert.deepEqual(parseToolArguments(null), { ok: true, args: {} });
  assert.deepEqual(parseToolArguments(''), { ok: true, args: {} });
  assert.deepEqual(parseToolArguments('  \n\t '), { ok: true, args: {} });
  assert.deepEqual(parseToolArguments('{}'), { ok: true, args: {} });
  assert.deepEqual(parseToolArguments('{"a":1,"b":[2]}'), { ok: true, args: { a: 1, b: [2] } });
  assert.deepEqual(parseToolArguments('  {"a":1}  '), { ok: true, args: { a: 1 } });
  const source: JsonObject = { a: 1 };
  const parsed = parseToolArguments(source);
  assert.deepEqual(parsed, { ok: true, args: { a: 1 } });
  if (!parsed.ok) assert.fail('expected a parsed object');
  assert.notEqual(parsed.args, source);
});

test('parseToolArguments rejects arrays, primitives, and malformed JSON', () => {
  assert.deepEqual(parseToolArguments([]), { ok: false, error: 'expected a JSON object, got an array' });
  assert.deepEqual(parseToolArguments([1, 2]), { ok: false, error: 'expected a JSON object, got an array' });
  assert.deepEqual(parseToolArguments('[1,2]'), { ok: false, error: 'expected a JSON object' });
  assert.deepEqual(parseToolArguments('[]'), { ok: false, error: 'expected a JSON object' });
  assert.deepEqual(parseToolArguments('null'), { ok: false, error: 'expected a JSON object' });
  assert.deepEqual(parseToolArguments('"text"'), { ok: false, error: 'expected a JSON object' });
  assert.deepEqual(parseToolArguments(42), { ok: false, error: 'expected a JSON object' });
  assert.deepEqual(parseToolArguments(true), { ok: false, error: 'expected a JSON object' });
  const malformed = parseToolArguments('{"a":');
  assert.equal(malformed.ok, false);
  if (malformed.ok) assert.fail('expected malformed JSON to fail');
  assert.equal(typeof malformed.error, 'string');
  assert.ok(malformed.error.length > 0);
  assert.equal(parseToolArguments('{bad}').ok, false);
});

test('saveRecords deduplicates by content regardless of key order within a batch and against the store', () => {
  const store: Array<JsonObject> = [];
  const first = saveRecords(store, { records: [{ a: 1, b: 2 }, { b: 2, a: 1 }, { a: 1, b: 2 }] });
  assert.equal(first.isError, undefined);
  assert.equal(first.saved, 1);
  assert.equal(store.length, 1);
  assert.equal(first.text, 'Saved 1 new record (1 in total). 2 were already saved. Fields: a, b.');
  const second = saveRecords(store, { records: [{ b: 2, a: 1 }] });
  assert.equal(second.isError, undefined);
  assert.equal(second.saved, 0);
  assert.equal(store.length, 1);
  assert.equal(second.text, 'Saved 0 new records (1 in total). 1 was already saved. Fields: a, b.');
  const empties = saveRecords([], { records: [{ name: 'A', note: '' }, { name: 'B', note: 'x' }] });
  assert.equal(empties.saved, 2);
  assert.equal(empties.text, 'Saved 2 new records (2 in total). Fields: name, note. Empty: note in 1 record.');
});

test('saveRecords rejects missing, empty, and non-object records without changing the store', () => {
  const store: Array<JsonObject> = [{ kept: true }];
  const badInputs: Array<JsonObject> = [
    {},
    { records: [] },
    { records: 'nope' },
    { records: [{}] },
    { records: [{ a: 1 }, 'x'] },
    { records: [{ a: 1 }, null] },
    { records: [[]] }
  ];
  for (const args of badInputs) {
    const out = saveRecords(store, args);
    assert.equal(out.isError, true, JSON.stringify(args));
    assert.equal(out.saved, undefined, JSON.stringify(args));
  }
  assert.deepEqual(store, [{ kept: true }]);
  assert.match(saveRecords([], {}).text, /save_data needs records/);
  assert.match(saveRecords([], { records: [{ a: 1 }, {}] }).text, /every record must be an object with at least one field/);
});

test('saveRecords fills the record-count cap, reports skipped records, and refuses once the store is full', () => {
  const store = Array.from({ length: RECORDS_MAX - 1 }, (_, i) => ({ i }));
  const partial = saveRecords(store, { records: [{ j: 1 }, { j: 2 }, { j: 3 }] });
  assert.equal(partial.isError, undefined);
  assert.equal(partial.saved, 1);
  assert.equal(store.length, RECORDS_MAX);
  assert.match(partial.text, /^Saved 1 of 3 new records \(500 in total\); cap reached so 2 could not fit\. Fields: i, j\./);
  const full = saveRecords(store, { records: [{ j: 99 }] });
  assert.equal(full.isError, true);
  assert.equal(full.saved, undefined);
  assert.equal(full.text, 'Error: a run keeps at most 500 records and 500 are saved. Nothing was saved: finish with what you have.');
  assert.equal(store.length, RECORDS_MAX);
});

test('saveRecords fills the character cap, saves a fitting prefix, and refuses when nothing fits', () => {
  assert.equal(RECORDS_MAX_CHARS, 200_000);
  const store: Array<JsonObject> = [];
  const first = { text: 'a'.repeat(199_900) };
  const partial = saveRecords(store, { records: [first, { text: 'b'.repeat(100) }] });
  assert.equal(partial.isError, undefined);
  assert.equal(partial.saved, 1);
  assert.equal(partial.text, 'Saved 1 of 2 new records (1 in total); cap reached so 1 could not fit. Fields: text.');
  assert.deepEqual(store, [first]);
  const tooBig = saveRecords([], { records: [{ text: 'x'.repeat(RECORDS_MAX_CHARS) }] });
  assert.equal(tooBig.isError, true);
  assert.equal(tooBig.text, 'Error: the saved records would pass 200 KB. Nothing was saved: finish with what you have.');
});

test('buildFinishFiles accepts every allowed extension and plain names up to the 80-character limit', () => {
  const valid: Array<[string, string]> = [
    ['report.json', '{"ok":true}'],
    ['Report.JSON', '{}'],
    ['data.csv', 'a,b\n1,2'],
    ['table.tsv', 'a\tb\n1\t2'],
    ['notes.md', 'hello'],
    ['plain.txt', 'hello'],
    ['feed.xml', '<root/>'],
    ['config.yaml', 'a: 1'],
    ['config.yml', 'a: 1'],
    ['a'.repeat(80) + '.md', 'x'],
    ['Report-1_test.2.md', 'x']
  ];
  for (const [name, content] of valid) {
    const out = buildFinishFiles({ files: [{ name, content }] }, []);
    assert.ok(Array.isArray(out), name);
    assert.equal(out[0].name, name);
  }
  const invalidNames = [
    'a'.repeat(81) + '.md',
    '-bad.md',
    '.hidden.md',
    'sub/a.md',
    String.raw`sub\a.md`,
    'a.exe',
    'a'
  ];
  for (const name of invalidNames) {
    const out = buildFinishFiles({ files: [{ name, content: 'x' }] }, []);
    assert.equal(typeof out, 'string', name);
    assert.match(String(out), /files\[0\]\.name must be a plain file name/, name);
  }
  const padded = buildFinishFiles({ files: [{ name: '  notes.md  ', content: 'x' }] }, []);
  assert.ok(Array.isArray(padded));
  assert.equal(padded[0].name, 'notes.md');
});

test('buildFinishFiles rejects a non-array files list, non-object entries, missing content, and invalid JSON', () => {
  assert.match(String(buildFinishFiles({ files: 'nope' }, [])), /files must be a list/);
  assert.match(String(buildFinishFiles({ files: [null] }, [])), /files\[0\]\.name must be a plain file name/);
  assert.match(String(buildFinishFiles({ files: [{ name: 'a.md' }] }, [])), /files\[0\]\.content must be the text/);
  assert.match(String(buildFinishFiles({ files: [{ name: 'a.md', content: 5 }] }, [])), /files\[0\]\.content must be the text/);
  assert.match(String(buildFinishFiles({ files: [{ name: 'a.json', content: '{bad' }] }, [])), /files\[0\] \(a\.json\) is not valid JSON/);
  assert.match(String(buildFinishFiles({ files: [{ name: 'b.json', content: '[1,' }] }, [])), /files\[0\] \(b\.json\) is not valid JSON/);
});

test('buildFinishFiles allows exactly the file count and size caps and rejects one more', () => {
  assert.equal(FILES_MAX, 3);
  assert.equal(FILES_MAX_CHARS, 20_000);
  const files = (count: number): Array<JsonObject> => Array.from({ length: count }, (_, i) => ({ name: `note-${i}.md`, content: 'x' }));
  const three = buildFinishFiles({ files: files(FILES_MAX) }, []);
  assert.ok(Array.isArray(three));
  assert.equal(three.length, FILES_MAX);
  const four = buildFinishFiles({ files: files(FILES_MAX + 1) }, []);
  assert.equal(four, `Error: finish takes at most ${FILES_MAX} files. Call finish again with fewer.`);
  const exactSize = buildFinishFiles({ files: [{ name: 'a.md', content: 'x'.repeat(FILES_MAX_CHARS) }] }, []);
  assert.ok(Array.isArray(exactSize));
  assert.equal(exactSize[0].content.length, FILES_MAX_CHARS);
  const overSize = buildFinishFiles({ files: [{ name: 'a.md', content: 'x'.repeat(FILES_MAX_CHARS) }, { name: 'b.md', content: 'y' }] }, []);
  assert.match(String(overSize), /at most 20 KB/);
});

test('buildFinishFiles combines records_file and files and rejects duplicate names across both', () => {
  const records: Array<JsonObject> = [{ a: 1 }];
  const both = buildFinishFiles({ records_file: 'data.json', files: [{ name: 'note.md', content: 'hi' }] }, records);
  assert.ok(Array.isArray(both));
  assert.deepEqual(both.map((file) => file.name), ['data.json', 'note.md']);
  assert.equal(both[0].mime, 'application/json');
  assert.equal(both[1].mime, 'text/markdown');
  assert.equal(both[0].content, JSON.stringify(records, null, 2));
  const duplicate = buildFinishFiles({ records_file: 'data.json', files: [{ name: 'DATA.JSON', content: '{}' }] }, records);
  assert.equal(duplicate, 'Error: two files have the same name. Call finish again with different names.');
  assert.deepEqual(buildFinishFiles({}, []), []);
});
