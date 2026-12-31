import test from 'node:test';
import assert from 'node:assert/strict';

import {
  compareValues,
  parseDateValue,
  parseNumericValue,
  roundAggregate,
} from '../../src/shared/tableValues.ts';
import {
  formatTableList,
  formatTableQuery,
  runTableQuery,
} from '../../src/shared/tableQuery.ts';
import type { TableData } from '../../src/shared/tableQuery.ts';

test('parseNumericValue handles sign, currencies, comma thousands, accounting parens, %, and ISO codes', () => {
  assert.equal(parseNumericValue('$1,234.56'), 1234.56);
  assert.equal(parseNumericValue('€99.50'), 99.5);
  assert.equal(parseNumericValue('£1,000'), 1000);
  assert.equal(parseNumericValue('¥500'), 500);
  assert.equal(parseNumericValue('₹2,500.25'), 2500.25);
  assert.equal(parseNumericValue('($12.50)'), -12.5);
  assert.equal(parseNumericValue('-$45.00'), -45);
  assert.equal(parseNumericValue('$-45.00'), -45);
  assert.equal(parseNumericValue('+12.5%'), 12.5);
  assert.equal(parseNumericValue('99 USD'), 99);
  assert.equal(parseNumericValue('1,234.50 EUR'), 1234.5);
  assert.equal(parseNumericValue('-0'), 0);
  assert.equal(parseNumericValue(''), null);
  assert.equal(parseNumericValue('N/A'), null);
  assert.equal(parseNumericValue('10 Jan'), null);
  assert.equal(parseNumericValue('2023-05-31 02:55:09'), null);
});

test('parseDateValue guards bare numbers and parses timestamps and month names', () => {
  assert.equal(parseDateValue('2023'), null);
  assert.equal(parseDateValue('123456'), null);
  assert.equal(parseDateValue('-42'), null);
  assert.equal(parseDateValue('$12.50'), null);
  const d1 = parseDateValue('2023-05-31 02:55:09');
  const d2 = parseDateValue('2023-06-01 10:00:00');
  assert.ok(d1 !== null && d2 !== null && d1 < d2);
  const d3 = parseDateValue('May 31, 2023');
  const d4 = parseDateValue('2023-05-31T12:00:00Z');
  assert.ok(d3 !== null && d4 !== null);
  assert.ok(compareValues('May 31, 2023', 'June 2, 2023') < 0);
  assert.ok(compareValues('$100.00', '$20.00') > 0);
  assert.equal(roundAggregate(219.40 + 210 + 175.40 + 101.20 + 179.40), 885.4);
});

const SAMPLE_ORDERS: TableData = {
  index: 1,
  label: 'Recent Orders',
  columns: ['Order #', 'Date', 'Total', 'Status'],
  rows: [
    ['1001', '2023-05-31 02:55:09', '$219.40', 'Complete'],
    ['1002', '2023-06-01 09:10:00', '$210.00', 'Pending'],
    ['1003', '2023-05-15 14:00:00', '$175.40', 'Complete'],
    ['1004', '2023-06-05 18:30:00', '$101.20', 'Complete'],
    ['1005', '2023-05-20 08:00:00', '$179.40', 'Canceled'],
    ['1006', '2023-06-10 11:00:00', '($15.00)', ''],
  ],
  paginationHint: 'Showing 1 to 6 of 6',
};

test('runTableQuery handles float-safe sums, multi-condition filters, group_by, sorting, and projection', () => {
  const sumAll = runTableQuery(SAMPLE_ORDERS, {
    filter: [{ column: 'status', op: 'not_empty' }],
    aggregate: [{ op: 'sum', column: 'total', as: 'grand_total' }, { op: 'count', as: 'n' }],
  });
  assert.equal(sumAll.error, undefined);
  assert.deepEqual(sumAll.columns, ['grand_total', 'n']);
  assert.deepEqual(sumAll.rows, [['885.4', '5']]);

  const filtered = runTableQuery(SAMPLE_ORDERS, {
    filter: [
      { column: 'Status', op: 'eq', value: 'complete' },
      { column: 'Total', op: 'gt', value: '150' },
    ],
    sort_by: 'Date',
    sort_dir: 'asc',
    columns: ['Order #', 'Total'],
  });
  assert.equal(filtered.error, undefined);
  assert.deepEqual(filtered.columns, ['Order #', 'Total']);
  assert.deepEqual(filtered.rows, [
    ['1003', '$175.40'],
    ['1001', '$219.40'],
  ]);

  const grouped = runTableQuery(SAMPLE_ORDERS, {
    filter: [{ column: 'Status', op: 'not_empty' }],
    group_by: 'Status',
    aggregate: [
      { op: 'count', as: 'orders' },
      { op: 'sum', column: 'Total', as: 'spend' },
      { op: 'avg', column: 'Total', as: 'avg_spend' },
      { op: 'min', column: 'Total', as: 'min_spend' },
      { op: 'max', column: 'Total', as: 'max_spend' },
    ],
    sort_by: 'spend',
    sort_dir: 'desc',
  });
  assert.equal(grouped.error, undefined);
  assert.equal(grouped.rows[0][0], 'Complete');
  assert.equal(grouped.rows[0][1], '3');
  assert.equal(grouped.rows[0][2], '496');
  assert.equal(grouped.rows[0][3], '165.333333');
  assert.equal(grouped.rows[0][4], '$101.20');
  assert.equal(grouped.rows[0][5], '$219.40');
});

test('runTableQuery resolves columns case-insensitively with exact-match preference and rejects unknown/ambiguous columns', () => {
  const dupCase: TableData = {
    columns: ['Price', 'price'],
    rows: [['10', '20']],
  };
  const exact = runTableQuery(dupCase, { columns: ['price'] });
  assert.equal(exact.error, undefined);
  assert.deepEqual(exact.rows, [['20']]);

  const ambiguous = runTableQuery(dupCase, { columns: ['PRICE'] });
  assert.match(ambiguous.error || '', /ambiguous.*Price, price/i);

  const unknown = runTableQuery(SAMPLE_ORDERS, { sort_by: 'Shipping' });
  assert.match(unknown.error || '', /Unknown column "Shipping".*Order #, Date, Total, Status/);
});

test('runTableQuery clamps limit to 1..100 and formats query & list outputs', () => {
  const many: TableData = {
    columns: ['ID'],
    rows: Array.from({ length: 120 }, (_, i) => [String(i + 1)]),
  };
  assert.equal(runTableQuery(many, {}).shownRows, 25);
  assert.equal(runTableQuery(many, { limit: 200 }).shownRows, 100);
  assert.equal(runTableQuery(many, { limit: 0 }).shownRows, 1);

  const res = runTableQuery(SAMPLE_ORDERS, { limit: 2 });
  const text = formatTableQuery(res);
  assert.match(text, /Recent Orders/);
  assert.match(text, /showing 2 of 6 matched rows/);
  assert.match(text, /Showing 1 to 6 of 6/);
  assert.match(text, /\| Order # \| Date \| Total \| Status \|/);

  const listText = formatTableList([
    { index: 1, label: 'Orders', columns: ['ID', 'Total'], loadedRows: 5, paginationHint: '5 records found', sampleRows: [['1', '$10']] },
    { index: 2, label: 'Items', columns: ['SKU', 'Qty'], loadedRows: 3, sampleRows: [['A1', '2']] },
  ]);
  assert.match(listText, /\[1\] "Orders"/);
  assert.match(listText, /\[2\] "Items"/);
  assert.match(listText, /5 records found/);
});
