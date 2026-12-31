import test from 'node:test';
import assert from 'node:assert/strict';

import {
  executeTableQuery,
  extractTablesFromDocument,
  MAX_DOM_ROWS,
  MAX_DOM_TABLES,
} from '../../src/content/tableExtract.ts';
import { REDACTED_MARKER } from '../../src/content/screenshotPrivacy.ts';
import { el, fakeDocument, fakeWindow } from '../helpers/fakeElementTree.ts';

function makeTable(headers: Array<string>, rows: Array<Array<string | ReturnType<typeof el>>>, attrs: Record<string, string> = {}) {
  const trHead = el('tr');
  for (const h of headers) trHead.append(el('th', {}, h));
  const thead = el('thead', {}, trHead);
  const tbody = el('tbody');
  for (const r of rows) {
    const tr = el('tr');
    for (const c of r) {
      tr.append(typeof c === 'string' ? el('td', {}, c) : el('td', {}, c));
    }
    tbody.append(tr);
  }
  return el('table', { attrs }, thead, tbody);
}

test('extractTablesFromDocument parses table, role=table, and role=grid while skipping hidden, Tark overlays, and sticky header clones', () => {
  const visibleTable = makeTable(['Order', 'Amount'], [['#1', '$12.50'], ['#2', '$7.50']]);
  const hiddenTable = makeTable(['Secret'], [['nope']], { style: 'display: none' });
  const ariaHiddenTable = makeTable(['HiddenAria'], [['nope']], { 'aria-hidden': 'true' });
  const overlayTable = el('div', { attrs: { id: 'tark-overlay' } }, makeTable(['Overlay'], [['x']]));
  const stickyClone = el('table', {}, el('thead', {}, el('tr', {}, el('th', {}, 'Order'), el('th', {}, 'Amount'))), el('tbody'));

  const roleGrid = el(
    'div',
    { attrs: { role: 'grid', 'aria-label': 'Inventory Grid' } },
    el('div', { attrs: { role: 'row' } }, el('div', { attrs: { role: 'columnheader' } }, 'SKU'), el('div', { attrs: { role: 'columnheader' } }, 'Qty')),
    el('div', { attrs: { role: 'row' } }, el('div', { attrs: { role: 'gridcell' } }, 'A-1'), el('div', { attrs: { role: 'gridcell' } }, '4')),
    el('div', { attrs: { role: 'row', hidden: '' } }, el('div', { attrs: { role: 'gridcell' } }, 'HIDDEN'), el('div', { attrs: { role: 'gridcell' } }, '99'))
  );

  const body = el('body', {}, visibleTable, hiddenTable, ariaHiddenTable, overlayTable, stickyClone, roleGrid);
  const doc = fakeDocument(body) as unknown as Document;
  const win = fakeWindow() as unknown as Window & typeof globalThis;

  const extracted = extractTablesFromDocument(doc, win);
  assert.equal(extracted.tables.length, 2);
  assert.deepEqual(extracted.tables[0].columns, ['Order', 'Amount']);
  assert.deepEqual(extracted.tables[0].rows, [['#1', '$12.50'], ['#2', '$7.50']]);
  assert.equal(extracted.tables[1].label, 'Inventory Grid');
  assert.deepEqual(extracted.tables[1].columns, ['SKU', 'Qty']);
  assert.deepEqual(extracted.tables[1].rows, [['A-1', '4']]);
});

test('extractTablesFromDocument redacts masked fields inside cells and parses non-masked input values cleanly', () => {
  const pwInput = Object.assign(el('input', { attrs: { type: 'password', name: 'pass' } }), { type: 'password', value: 's3cr3t!' });
  const emptyOtp = Object.assign(el('input', { attrs: { type: 'text', name: 'otp_code' } }), { type: 'text', value: '' });
  const ccDiv = el('div', { attrs: { contenteditable: 'true', 'aria-label': 'Card Number' } }, '4111222233334444');
  const qtyInput = Object.assign(el('input', { attrs: { type: 'number', name: 'qty' } }), { type: 'number', value: '42.50' });

  const table = makeTable(
    ['User', 'Password', 'OTP', 'Card', 'Amount'],
    [['alice', pwInput, emptyOtp, ccDiv, qtyInput]]
  );
  const doc = fakeDocument(el('body', {}, table)) as unknown as Document;
  const extracted = extractTablesFromDocument(doc, fakeWindow() as unknown as Window & typeof globalThis);

  assert.equal(extracted.tables.length, 1);
  const row = extracted.tables[0].rows[0];
  assert.equal(row[0], 'alice');
  assert.equal(row[1], REDACTED_MARKER);
  assert.equal(row[2], '');
  assert.equal(row[3], REDACTED_MARKER);
  assert.equal(row[4], '42.50');
  const serialized = JSON.stringify(extracted);
  assert.equal(serialized.includes('s3cr3t!'), false);
  assert.equal(serialized.includes('4111222233334444'), false);
});

test('extractTablesFromDocument detects pagination hints and executeTableQuery handles 0, 1, and multi-table rules', () => {
  const emptyDoc = fakeDocument(el('body', {}, el('p', {}, 'Just text'))) as unknown as Document;
  const emptyRes = executeTableQuery({ action: 'query_table' }, emptyDoc, fakeWindow() as unknown as Window & typeof globalThis);
  assert.equal(emptyRes.success, true);
  assert.equal(emptyRes.message, 'No data tables or grids found on this page. Use read_page instead.');

  const t1 = makeTable(['Item', 'Price'], [['Book', '$10.00'], ['Pen', '$2.50']]);
  const pager1 = el('div', { attrs: { class: 'pager' } }, 'Showing 1 to 2 of 48 items');
  const t2 = makeTable(['City', 'Count'], [['Berlin', '5'], ['Munich', '8']]);
  const pager2 = el('div', { attrs: { class: 'toolbar' } }, '12 records found');
  const multiDoc = fakeDocument(
    el('body', {}, el('section', {}, el('h2', {}, 'Purchases'), t1, pager1), el('section', {}, el('h2', {}, 'Locations'), t2, pager2))
  ) as unknown as Document;
  const win = fakeWindow() as unknown as Window & typeof globalThis;

  const listRes = executeTableQuery({ action: 'query_table' }, multiDoc, win);
  assert.equal(listRes.success, true);
  assert.match(listRes.message || '', /\[1\] "Purchases".*Showing 1 to 2 of 48/);
  assert.match(listRes.message || '', /\[2\] "Locations".*12 records found/);

  const ambiguousQuery = executeTableQuery({ action: 'query_table', aggregate: [{ op: 'sum', column: 'Price' }] }, multiDoc, win);
  assert.equal(ambiguousQuery.success, false);
  assert.match(ambiguousQuery.error || '', /\[1\].*\[2\]/s);

  const targeted = executeTableQuery({ action: 'query_table', table: 1, aggregate: [{ op: 'sum', column: 'Price', as: 'total' }] }, multiDoc, win);
  assert.equal(targeted.success, true);
  assert.match(targeted.message || '', /12\.5/);
});

test('extractTablesFromDocument enforces MAX_DOM_TABLES and MAX_DOM_ROWS caps and marks truncated', () => {
  const tables = Array.from({ length: MAX_DOM_TABLES + 2 }, (_, i) => makeTable([`Col${i}`], [['1']]));
  const docMany = fakeDocument(el('body', {}, ...tables)) as unknown as Document;
  const resMany = extractTablesFromDocument(docMany, fakeWindow() as unknown as Window & typeof globalThis);
  assert.equal(resMany.tables.length, MAX_DOM_TABLES);
  assert.equal(resMany.truncated, true);

  const manyRows = Array.from({ length: MAX_DOM_ROWS + 5 }, (_, i) => [String(i)]);
  const docRows = fakeDocument(el('body', {}, makeTable(['N'], manyRows))) as unknown as Document;
  const resRows = extractTablesFromDocument(docRows, fakeWindow() as unknown as Window & typeof globalThis);
  assert.equal(resRows.tables[0].rows.length, MAX_DOM_ROWS);
  assert.equal(resRows.truncated, true);
});
