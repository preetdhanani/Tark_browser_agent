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

test('extractTablesFromDocument places rowspan, colspan, rowspan="0", overlapping spans, and empty spanned cells on a row-group grid', () => {
  const thead = el(
    'thead',
    {},
    el('tr', {}, el('th', {}, 'Period'), el('th', {}, 'Name'), el('th', {}, 'Count'), el('th', {}, 'Total'))
  );
  const tbody1 = el(
    'tbody',
    {},
    el('tr', {}, el('td', { attrs: { rowspan: '2' } }, '2022'), el('td', {}, 'Alice'), el('td', {}, '4'), el('td', {}, '$40')),
    el('tr', {}, el('td', {}, 'Bob'), el('td', {}, '2'), el('td', {}, '$20')),
    el('tr', {}, el('td', {}, '2021'), el('td', { attrs: { colspan: '3' } }, 'No records')),
    el('tr', {}, el('td', { attrs: { rowspan: '0' } }, '2020'), el('td', { attrs: { rowspan: '2' } }, ''), el('td', {}, '1'), el('td', {}, '$10')),
    el('tr', {}, el('td', {}, '3'), el('td', {}, '$30'))
  );
  const tbody2 = el(
    'tbody',
    {},
    el('tr', {}, el('td', {}, '2019'), el('td', {}, 'Cara'), el('td', {}, '5'), el('td', {}, '$50')),
    el('tr', {}, el('td', { attrs: { rowspan: '2', colspan: '2' } }, 'Merged'), el('td', {}, '6'), el('td', {}, '$60')),
    el('tr', {}, el('td', {}, '7'), el('td', {}, '$70')),
    el('tr', {}, el('td', { attrs: { rowspan: '2' } }, 'Hold'), el('td', {}, 'X'), el('td', { attrs: { rowspan: '2' } }, 'Keep'), el('td', {}, '$1')),
    el('tr', {}, el('td', { attrs: { colspan: '2' } }, 'Overlap'), el('td', {}, '$2'))
  );
  const tfoot = el('tfoot', {}, el('tr', {}, el('td', {}, 'Sum'), el('td', {}, ''), el('td', {}, '28'), el('td', {}, '$280')));
  const fullySpannedBody = el(
    'tbody',
    {},
    el('tr', {}, el('td', { attrs: { rowspan: '2' } }, 'Only'), el('td', { attrs: { rowspan: '2' } }, 'Both')),
    el('tr')
  );
  const fullySpannedTable = el(
    'table',
    {},
    el('thead', {}, el('tr', {}, el('th', {}, 'A'), el('th', {}, 'B'))),
    fullySpannedBody
  );

  const table = el('table', {}, thead, tbody1, tbody2, tfoot);
  const doc = fakeDocument(el('body', {}, table, fullySpannedTable)) as unknown as Document;
  const res = extractTablesFromDocument(doc, fakeWindow() as unknown as Window & typeof globalThis);

  assert.equal(res.tables.length, 2);
  assert.deepEqual(res.tables[0].rows, [
    ['2022', 'Alice', '4', '$40'],
    ['2022', 'Bob', '2', '$20'],
    ['2021', 'No records', '', ''],
    ['2020', '', '1', '$10'],
    ['2020', '', '3', '$30'],
    ['2019', 'Cara', '5', '$50'],
    ['Merged', '', '6', '$60'],
    ['Merged', '', '7', '$70'],
    ['Hold', 'X', 'Keep', '$1'],
    ['Hold', 'Overlap', 'Keep', '$2'],
  ]);
  assert.deepEqual(res.tables[1].rows, [
    ['Only', 'Both'],
    ['Only', 'Both'],
  ]);
});

test('extractTablesFromDocument merges multi-row thead labels and ignores td filter rows when th headers exist', () => {
  const filterInput = Object.assign(el('input', { attrs: { type: 'text', name: 'q' } }), { type: 'text', value: '' });
  const filterSelect = el('select', {}, el('option', {}, 'All'));
  const groupedTable = el(
    'table',
    {},
    el(
      'thead',
      {},
      el(
        'tr',
        {},
        el('th', { attrs: { rowspan: '2' } }, 'Customer'),
        el('th', { attrs: { colspan: '2' } }, 'Q1'),
        el('th', { attrs: { colspan: '2' } }, 'Q2')
      ),
      el(
        'tr',
        {},
        el('th', {}, 'Orders'),
        el('th', {}, 'Revenue'),
        el('th', {}, 'Orders'),
        el('th', {}, 'Revenue')
      ),
      el(
        'tr',
        {},
        el('td', {}, filterInput),
        el('td', {}, ''),
        el('td', {}, filterSelect),
        el('td', {}, ''),
        el('td', {}, '')
      )
    ),
    el(
      'tbody',
      {},
      el('tr', {}, el('td', {}, 'Alice'), el('td', {}, '2'), el('td', {}, '$20'), el('td', {}, '3'), el('td', {}, '$30')),
      el('tr', {}, el('th', { attrs: { colspan: '5' } }, 'Subtotal'))
    )
  );

  const singleSpanHeader = el(
    'table',
    {},
    el('thead', {}, el('tr', {}, el('th', { attrs: { colspan: '2' } }, 'Name'), el('th', {}, 'Age'))),
    el('tbody', {}, el('tr', {}, el('td', {}, 'Ada'), el('td', {}, 'Lovelace'), el('td', {}, '36')))
  );

  const repeatedHeader = el(
    'table',
    {},
    el(
      'thead',
      {},
      el('tr', {}, el('th', {}, 'Code'), el('th', {}, 'Value')),
      el('tr', {}, el('th', {}, 'code'), el('th', {}, 'Value'))
    ),
    el('tbody', {}, el('tr', {}, el('td', {}, 'A'), el('td', {}, '1')))
  );

  const tdOnlyThead = el(
    'table',
    {},
    el('thead', {}, el('tr', {}, el('td', {}, 'Key'), el('td', {}, 'Val'))),
    el('tbody', {}, el('tr', {}, el('td', {}, 'x'), el('td', {}, 'y')))
  );

  const doc = fakeDocument(el('body', {}, groupedTable, singleSpanHeader, repeatedHeader, tdOnlyThead)) as unknown as Document;
  const res = extractTablesFromDocument(doc, fakeWindow() as unknown as Window & typeof globalThis);

  assert.equal(res.tables.length, 4);
  assert.deepEqual(res.tables[0].columns, ['Customer', 'Q1 Orders', 'Q1 Revenue', 'Q2 Orders', 'Q2 Revenue']);
  assert.deepEqual(res.tables[0].rows[0], ['Alice', '2', '$20', '3', '$30']);
  assert.deepEqual(res.tables[0].rows[1], ['Subtotal', '', '', '', '']);
  assert.deepEqual(res.tables[1].columns, ['Name', 'Col 2', 'Age']);
  assert.deepEqual(res.tables[2].columns, ['Code', 'Value']);
  assert.deepEqual(res.tables[3].columns, ['Key', 'Val']);
});

test('extractTablesFromDocument guards MAX_DOM_CELLS against huge spans, handles colspan="0", sparse spanned rows, mixed thead filters, and spanning td headers', () => {
  const hugeSpanRows = Array.from({ length: 40 }, () =>
    el('tr', {}, el('td', { attrs: { rowspan: '2000', colspan: '1000' } }, 'Huge'))
  );
  const hugeTable = el(
    'table',
    {},
    el('thead', {}, el('tr', {}, el('th', {}, 'H'))),
    el('tbody', {}, ...hugeSpanRows)
  );
  const trailingTable = makeTable(['After'], [['ok']]);
  const docHuge = fakeDocument(el('body', {}, hugeTable, trailingTable)) as unknown as Document;
  const resHuge = extractTablesFromDocument(docHuge, fakeWindow() as unknown as Window & typeof globalThis);
  assert.equal(resHuge.truncated, true);
  assert.equal(resHuge.tables.length, 0);

  const sparseAndZero = el(
    'table',
    {},
    el('thead', {}, el('tr', {}, el('th', {}, 'L'), el('th', {}, 'R'))),
    el(
      'tbody',
      {},
      el('tr', {}, el('td', { attrs: { colspan: '0' } }, 'Left'), el('td', { attrs: { rowspan: '2' } }, 'Right')),
      el('tr')
    )
  );

  const mixedFilter = el(
    'table',
    {},
    el(
      'thead',
      {},
      el('tr', {}, el('th', {}, 'ID'), el('th', {}, 'Name'), el('th', {}, 'Status')),
      el(
        'tr',
        {},
        el('th', {}, 'Filter:'),
        el('td', {}, Object.assign(el('input', { attrs: { type: 'text' } }), { type: 'text', value: '' })),
        el('td', {}, el('select', {}, el('option', {}, 'All')))
      )
    ),
    el('tbody', {}, el('tr', {}, el('td', {}, '1'), el('td', {}, 'Ada'), el('td', {}, 'Open')))
  );

  const spanningTdHead = el(
    'table',
    {},
    el(
      'thead',
      {},
      el('tr', {}, el('th', { attrs: { rowspan: '2' } }, 'A'), el('th', {}, 'B'), el('th', {}, 'C')),
      el('tr', {}, el('td', { attrs: { rowspan: '2' } }, 'X'), el('td', {}, 'Y')),
      el('tr', {}, el('th', {}, 'Sub1'), el('th', {}, 'Sub2'))
    ),
    el('tbody', {}, el('tr', {}, el('td', {}, '1'), el('td', {}, '2'), el('td', {}, '3')))
  );

  const docMisc = fakeDocument(el('body', {}, sparseAndZero, mixedFilter, spanningTdHead)) as unknown as Document;
  const resMisc = extractTablesFromDocument(docMisc, fakeWindow() as unknown as Window & typeof globalThis);
  assert.equal(resMisc.tables.length, 3);
  assert.deepEqual(resMisc.tables[0].rows, [['Left', 'Right'], ['', 'Right']]);
  assert.deepEqual(resMisc.tables[1].columns, ['ID', 'Name', 'Status']);
  assert.deepEqual(resMisc.tables[2].columns, ['A Sub1', 'B X', 'C Y Sub2']);
});

test('extractTablesFromDocument finds pagination hints in long multi-hop toolbars past sticky clones and ignores prose', () => {
  const longFiller = 'Filter options '.repeat(30);
  const longToolbar = el(
    'div',
    { attrs: { class: 'toolbar' } },
    longFiller,
    el('span', {}, '240 records found'),
    el('button', {}, 'Export')
  );
  const stickyClone = el('table', {}, el('thead', {}, el('tr', {}, el('th', {}, 'ID'))), el('tbody'));
  const nestedMiniTable = makeTable(['K'], [['v']]);
  const deepTable = makeTable(['ID', 'Name'], [['1', 'Alpha'], ['2', nestedMiniTable]]);
  const wrappedSection = el(
    'div',
    { attrs: { class: 'grid-root' } },
    longToolbar,
    el('div', { attrs: { class: 'sticky-wrap' } }, stickyClone),
    el('div', { attrs: { class: 'hidden-spacer', style: 'display: none' } }, '999 records found'),
    el('div', { attrs: { class: 'outer' } }, el('div', { attrs: { class: 'inner' } }, deepTable))
  );

  const proseTable = makeTable(['Title', 'Year'], [['Widget', '2024']]);
  const proseAfter = el(
    'p',
    {},
    'Filter options '.repeat(25),
    'Rated 3 of 5 stars. A catalog of 1,200 products. History of 200 orders. Summary of 10 users. Consists of 24 pages. Steps 1-3 of 5. Showing 1 to 2 of 48rows. 1-2 of 10k.'
  );

  const boundaryTable1 = makeTable(['A'], [['1']]);
  const boundaryTable2 = makeTable(['B'], [['2']]);
  const boundaryPager2 = el('div', {}, '15 records found');
  const sharedSection = el('section', {}, boundaryTable1, boundaryTable2, boundaryPager2);

  const trailingButtonTable = makeTable(['Item'], [['Book']]);
  const trailingButtonPager = el('div', {}, el('span', {}, 'Showing 1 to 2 of 48'), el('button', {}, 'Export'));

  const inputPagerTable = makeTable(['Row'], [['R1']]);
  const pageInput = Object.assign(el('input', { attrs: { type: 'text', value: '1' } }), { type: 'text', value: '1' });
  const inputPager = el('div', {}, pageInput, el('span', {}, ' of 16'));

  const doc = fakeDocument(
    el(
      'body',
      {},
      wrappedSection,
      el('section', {}, proseTable, proseAfter),
      sharedSection,
      el('section', {}, trailingButtonTable, trailingButtonPager),
      el('section', {}, inputPagerTable, inputPager)
    )
  ) as unknown as Document;
  const res = extractTablesFromDocument(doc, fakeWindow() as unknown as Window & typeof globalThis);

  assert.equal(res.tables.length, 7);
  assert.equal(res.tables[0].paginationHint, '240 records found');
  assert.equal(res.tables[2].paginationHint, undefined);
  assert.equal(res.tables[3].paginationHint, undefined);
  assert.equal(res.tables[4].paginationHint, '15 records found');
  assert.equal(res.tables[5].paginationHint, 'Showing 1 to 2 of 48');
  assert.equal(res.tables[6].paginationHint, '[value: 1] of 16');
});
