// Sheets: formats, formulas, edits and a full .xlsx round trip of a made-up
// 18-tab office workbook. Run with `npm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as X from 'xlsx';
import { formatValue, isDateFormat, parseDate, dateToSerial, editDate } from '../src/apps/sheets/numfmt.ts';
import { Calc, FErr, moveFormula, renameSheetRefs, shiftRefs, criteria, formulaProblem } from '../src/apps/sheets/formula.ts';
import {
  addSheet,
  colIndex,
  colName,
  deleteSheet,
  duplicateSheet,
  editText,
  emptyBook,
  freeName,
  insertCols,
  insertRows,
  moveSheet,
  nameProblem,
  parseDelimited,
  parseInput,
  renameSheet,
  setCells,
  sortRows,
  toDelimited,
  updateSheet,
  usedSize,
  type Cell,
  type Workbook,
} from '../src/apps/sheets/model.ts';
import { readBook, sheetCsv, writeBook } from '../src/apps/sheets/io.ts';
import { BAD_DATE_ROW, BAD_DATE_VALUE, STAFF_COLS, STAFF_ROWS, TAB_COUNT, makeSample } from './sheetsSample.ts';

const NOW = new Date(2026, 11, 23, 10, 0, 0);

test('addresses', () => {
  assert.equal(colName(0), 'A');
  assert.equal(colName(25), 'Z');
  assert.equal(colName(26), 'AA');
  assert.equal(colName(701), 'ZZ');
  assert.equal(colName(702), 'AAA');
  for (const c of [0, 25, 26, 51, 700, 16383]) assert.equal(colIndex(colName(c)), c);
});

test('number and date display', () => {
  assert.equal(formatValue(1234.5, '#,##0.00'), '1,234.50');
  assert.equal(formatValue(-1234.5, '#,##0'), '-1,235');
  assert.equal(formatValue(0.256, '0%'), '26%');
  assert.equal(formatValue(0.25, '0.00%'), '25.00%');
  assert.equal(formatValue(3, '"AED "#,##0.00'), 'AED 3.00');
  assert.equal(formatValue(0.1 + 0.2), '0.3');
  assert.equal(formatValue(1 / 3), '0.3333333333');
  assert.equal(formatValue(45000, 'dd/mm/yyyy'), '15/03/2023');
  assert.equal(formatValue(45000, 'dd-mmm-yy'), '15-Mar-23');
  assert.equal(formatValue(45000.5, 'dd/mm/yyyy hh:mm'), '15/03/2023 12:00');
  assert.equal(formatValue(45000, 'mmmm d, yyyy'), 'March 15, 2023');
  assert.equal(formatValue(0.75, 'h:mm AM/PM'), '6:00 PM');
  // A date number no calendar has: shown as it is, never an exception.
  assert.equal(formatValue(99999999, 'dd/mm/yyyy'), '99999999');
  assert.equal(formatValue(-5, 'dd/mm/yyyy'), '-5');
  assert.equal(formatValue(5, '[Red]0;;;'), '5');
  assert.ok(isDateFormat('dd/mm/yyyy'));
  assert.ok(isDateFormat('[$-409]d-mmm-yy;@'));
  assert.ok(!isDateFormat('#,##0.00'));
  assert.ok(!isDateFormat('"Days "0'));
  assert.ok(!isDateFormat('General'));
});

test('typing dates, numbers and text', () => {
  assert.equal(parseDate('31/03/2025')?.serial, dateToSerial(2025, 3, 31));
  assert.equal(parseDate('2025-03-31')?.serial, dateToSerial(2025, 3, 31));
  assert.equal(parseDate('31-Mar-25')?.serial, dateToSerial(2025, 3, 31));
  assert.equal(parseDate('31 March 2025')?.serial, dateToSerial(2025, 3, 31));
  assert.equal(parseDate('31/02/2025'), null);
  assert.equal(parseDate('hello'), null);
  assert.deepEqual(parseInput('42'), { v: 42 });
  assert.deepEqual(parseInput('1,250.50'), { v: 1250.5, z: '#,##0.00' });
  assert.deepEqual(parseInput('15%'), { v: 0.15, z: '0%' });
  assert.deepEqual(parseInput('TRUE'), { v: true });
  assert.deepEqual(parseInput('=SUM(A1:A3)'), { v: null, f: 'SUM(A1:A3)' });
  assert.deepEqual(parseInput("'00123"), { v: '00123' });
  assert.deepEqual(parseInput('00123x'), { v: '00123x' });
  assert.deepEqual(parseInput('15/03/2023'), { v: 45000, z: 'dd/mm/yyyy' });
  assert.deepEqual(parseInput('16/03/2023', { v: 45000, z: 'dd-mmm-yy' }), { v: 45001, z: 'dd-mmm-yy' });
  assert.equal(editText({ v: 45000, z: 'dd/mm/yyyy' }), '15/03/2023');
  assert.equal(editText({ v: '123' }), "'123");
  assert.equal(editText({ v: 0.15, z: '0%' }), '15%');
  assert.equal(editDate(99999999), null);
});

test('delimited text', () => {
  const rows = parseDelimited('a,"b, c","say ""hi"""\r\n1,"two\nlines",3\n');
  assert.deepEqual(rows, [
    ['a', 'b, c', 'say "hi"'],
    ['1', 'two\nlines', '3'],
  ]);
  assert.deepEqual(parseDelimited('x;y;z\n1;2;3'), [
    ['x', 'y', 'z'],
    ['1', '2', '3'],
  ]);
  assert.deepEqual(parseDelimited('x\ty\n1\t2', '\t'), [
    ['x', 'y'],
    ['1', '2'],
  ]);
  assert.equal(toDelimited([['a', 'b,c'], ['x"y', 'line\nbreak']]), 'a,"b,c"\r\n"x""y","line\nbreak"');
});

function book(rows: (string | number | null)[][], name = 'Sheet1'): Workbook {
  let wb = emptyBook(name);
  const changes: [number, number, Cell][] = [];
  rows.forEach((row, r) => row.forEach((v, c) => v !== null && changes.push([r, c, typeof v === 'string' ? parseInput(v) : { v }])));
  wb = setCells(wb, 0, changes);
  return wb;
}

const val = (wb: Workbook, ref: string, si = 0) => {
  const m = /^([A-Z]+)(\d+)$/.exec(ref)!;
  const v = new Calc(wb, NOW).value(si, Number(m[2]) - 1, colIndex(m[1]));
  return v instanceof FErr ? v.code : v;
};

test('formulas', () => {
  const wb = book([
    ['Name', 'Status', 'Pay', 'Joined'],
    ['Aria', 'ACTIVE', 100, '01/01/2024'],
    ['Bilal', 'active', 200, '15/06/2025'],
    ['Chen', 'RESIGNED', 300, '31/12/2026'],
    ['Dara', 'ACTIVE', 'n/a', null],
    ['=SUM(C2:C5)', '=COUNTIF(B:B,"active")', '=AVERAGE(C2:C4)', '=COUNT(C2:C5)'],
    ['=IF(C2>150,"high","low")', '=IF(C3>150,"high","low")', '=C2/0', '=IFERROR(C2/0,"none")'],
    ['=SUMIF(B2:B5,"ACTIVE",C2:C5)', '=COUNTIFS(B:B,"active",C:C,">150")', '=A2&" "&B2', '=ROUND(10/3,2)'],
    ['=VLOOKUP("Chen",A2:C5,3,FALSE)', '=INDEX(A2:A5,2)', '=MATCH("Chen",A2:A5,0)', '=COUNTIF(A:A,"?ara")'],
    ['=DATEDIF(D2,D3,"m")', '=YEAR(D3)', '=TODAY()-D3', '=UPPER(LEFT(A3,3))'],
    ['=A12+1', '=B12', '=COUNTA(A1:A5)', '=SUM(1,2,"3")'],
    ['=A11', '=NOSUCH(1)', '=MAX(C2:C5)-MIN(C2:C4)', '=-2^2'],
  ]);
  assert.equal(val(wb, 'A6'), 300 + 300);
  assert.equal(val(wb, 'B6'), 3);
  assert.equal(val(wb, 'C6'), 200);
  assert.equal(val(wb, 'D6'), 3);
  assert.equal(val(wb, 'A7'), 'low');
  assert.equal(val(wb, 'B7'), 'high');
  assert.equal(val(wb, 'C7'), '#DIV/0!');
  assert.equal(val(wb, 'D7'), 'none');
  assert.equal(val(wb, 'A8'), 300);
  assert.equal(val(wb, 'B8'), 1);
  assert.equal(val(wb, 'C8'), 'Aria ACTIVE');
  assert.equal(val(wb, 'D8'), 3.33);
  assert.equal(val(wb, 'A9'), 300);
  assert.equal(val(wb, 'B9'), 'Bilal');
  assert.equal(val(wb, 'C9'), 3);
  assert.equal(val(wb, 'D9'), 1);
  assert.equal(val(wb, 'A10'), 17);
  assert.equal(val(wb, 'B10'), 2025);
  assert.equal(val(wb, 'C10'), dateToSerial(2026, 12, 23) - dateToSerial(2025, 6, 15));
  assert.equal(val(wb, 'D10'), 'BIL');
  assert.equal(val(wb, 'A11'), '#CIRC!');
  assert.equal(val(wb, 'C11'), 5);
  assert.equal(val(wb, 'D11'), 6);
  // A function we don't know keeps the value the file had (null here).
  assert.equal(val(wb, 'B12'), null);
  assert.equal(val(wb, 'C12'), 200);
  assert.equal(val(wb, 'D12'), 4);
  assert.ok(formulaProblem('SUM(A1'));
  assert.equal(formulaProblem("SUM('My Sheet'!A1:B2)"), null);
});

test('a long chain of formulas does not run out of stack', () => {
  let wb = emptyBook();
  const changes: [number, number, Cell][] = [[0, 0, { v: 1 }]];
  for (let r = 1; r < 20000; r++) changes.push([r, 0, { v: null, f: `A${r}+1` }]);
  wb = setCells(wb, 0, changes);
  assert.equal(new Calc(wb).value(0, 19999, 0), 20000);
});

test('criteria', () => {
  assert.ok(criteria('>=5')(5));
  assert.ok(!criteria('>=5')('6'));
  assert.ok(criteria('<>done')('open'));
  assert.ok(criteria('J*')('jonas'));
  assert.ok(criteria('')(null));
  assert.ok(criteria(3)(3));
});

test('references follow inserted and deleted rows, columns and sheets', () => {
  assert.equal(shiftRefs('SUM(A1:A10)+B5', 'S', true, 'row', 3, 2), 'SUM(A1:A12)+B7');
  assert.equal(shiftRefs('SUM(A1:A10)+B5', 'S', true, 'row', 4, -1), 'SUM(A1:A9)+#REF!');
  assert.equal(shiftRefs('$C$3*D3', 'S', true, 'col', 0, 1), '$D$3*E3');
  assert.equal(shiftRefs("'Staff List'!G:G", 'Staff List', false, 'col', 2, 1), "'Staff List'!H:H");
  assert.equal(shiftRefs('A1', 'Other', false, 'row', 0, 5), 'A1');
  assert.equal(moveFormula('A1+$B$1+C$1+$D1', 1, 1), 'B2+$B$1+D$1+$D2');
  assert.equal(moveFormula('A1', -1, 0), '#REF!');
  assert.equal(renameSheetRefs("COUNTIF('Staff List'!G:G,\"x\")+Sheet2!A1", 'Staff List', 'Team'), 'COUNTIF(Team!G:G,"x")+Sheet2!A1');
  assert.equal(renameSheetRefs('Team!A1', 'Team', 'My Team'), "'My Team'!A1");
});

test('sheet edits', () => {
  let wb = book([['x', 1], ['y', 2], ['z', '=B1+B2']], 'Data');
  wb = addSheet(wb, 1);
  assert.equal(wb.sheets[1].name, 'Sheet2');
  wb = setCells(wb, 1, [[0, 0, { v: null, f: 'SUM(Data!B1:B3)' }]]);
  assert.equal(val(wb, 'A1', 1), 6);
  wb = insertRows(wb, 0, 0, 1);
  assert.equal(wb.sheets[0].rows[3]?.[1]?.f, 'B2+B3');
  assert.equal(wb.sheets[1].rows[0]?.[0]?.f, 'SUM(Data!B2:B4)');
  assert.equal(val(wb, 'A1', 1), 6);
  wb = insertCols(wb, 0, 0, 1);
  assert.equal(wb.sheets[1].rows[0]?.[0]?.f, 'SUM(Data!C2:C4)');
  wb = renameSheet(wb, 0, 'My Data');
  assert.equal(wb.sheets[1].rows[0]?.[0]?.f, "SUM('My Data'!C2:C4)");
  assert.equal(val(wb, 'A1', 1), 6);
  wb = duplicateSheet(wb, 0);
  assert.equal(wb.sheets[1].name, 'My Data (2)');
  wb = moveSheet(wb, 2, 0);
  assert.equal(wb.sheets[0].name, 'Sheet2');
  wb = deleteSheet(wb, 2);
  assert.deepEqual(wb.sheets.map((s) => s.name), ['Sheet2', 'My Data']);
  assert.equal(nameProblem(wb, 'my data'), 'taken');
  assert.equal(nameProblem(wb, 'a/b'), 'chars');
  assert.equal(freeName(wb, 'Sheet2'), 'Sheet3');
  // Sorting keeps the header and puts empty cells last.
  let s = book([['N'], [3], [null], [1], [2]]);
  const c = new Calc(s);
  s = sortRows(s, 0, 1, true, (r) => c.value(0, r, 0) as number);
  assert.deepEqual(s.sheets[0].rows.map((r) => r?.[0]?.v ?? null), ['N', 1, 2, 3, null]);
});

test('an 18-tab office workbook survives import → edit → .xlsx → import', () => {
  const sample = makeSample();
  let t = Date.now();
  let wb = readBook(sample.bytes, 'sample.xlsx', X);
  const readMs = Date.now() - t;
  assert.equal(wb.sheets.length, TAB_COUNT);
  assert.deepEqual(wb.sheets.map((s) => s.name), sample.names);
  const staffIdx = wb.sheets.findIndex((s) => s.name === 'Staff List');
  const staff = wb.sheets[staffIdx];
  assert.deepEqual(usedSize(staff), { rows: STAFF_ROWS + 1, cols: STAFF_COLS });
  // Empty header cells stay empty; line breaks stay; the broken date is kept as it is.
  assert.equal(staff.rows[0]?.[17], undefined);
  assert.equal(staff.rows[0]?.[6]?.v, 'EMP STATUS');
  const bad = staff.rows[BAD_DATE_ROW]?.[9];
  assert.equal(bad?.v, BAD_DATE_VALUE);
  assert.ok(isDateFormat(bad?.z));
  assert.equal(formatValue(bad!.v as number, bad!.z), String(BAD_DATE_VALUE));
  assert.ok(staff.rows.some((r) => typeof r?.[32]?.v === 'string' && (r[32]!.v as string).includes('\n')));
  assert.ok(isDateFormat(staff.rows[1]?.[7]?.z));
  assert.equal(staff.widths[2], 180);
  // The dashboard works out its counts; an unknown function keeps the file's value.
  let calc = new Calc(wb, NOW);
  assert.equal(calc.value(0, 1, 1), STAFF_ROWS);
  assert.equal(calc.value(0, 2, 1), sample.active);
  assert.equal(calc.value(0, 7, 1), 42);
  t = Date.now();
  for (let r = 0; r < 8; r++) calc.value(0, r, 1);
  const calcMs = Date.now() - t;

  // Edits: a value, a date, a formula, a new row, a renamed tab, a new tab, a moved tab, settings.
  wb = setCells(wb, staffIdx, [
    [1, 2, parseInput('Testy McTest')],
    [2, 9, parseInput('31/12/2030', staff.rows[2]?.[9])],
    [1, 33, parseInput('=Q2*12')],
  ]);
  wb = insertRows(wb, staffIdx, 5, 1);
  wb = setCells(wb, staffIdx, [[5, 2, parseInput('Inserted Person')]]);
  wb = renameSheet(wb, staffIdx, 'Team');
  wb = addSheet(wb, wb.sheets.length, 'Extra');
  wb = setCells(wb, wb.sheets.length - 1, [[0, 0, parseInput('=Team!C2')], [1, 0, parseInput('line 1\nline 2')]]);
  wb = moveSheet(wb, wb.sheets.length - 1, 1);
  wb = updateSheet(wb, 0, { freeze: 1, rules: [{ col: 9, days: 30 }] });
  calc = new Calc(wb, NOW);
  assert.equal(calc.value(0, 2, 1), sample.active, 'dashboard still counts after the rename and insert');
  assert.equal(wb.sheets[0].rows[2]?.[1]?.f, `COUNTIF(Team!G:G,"ACTIVE")`);

  t = Date.now();
  const out = writeBook(X, wb, calc);
  const writeMs = Date.now() - t;
  const back = readBook(out, 'back.xlsx', X);
  console.log(`  read ${readMs} ms, dashboard ${calcMs} ms, write ${writeMs} ms, ${(out.length / 1024).toFixed(0)} KB`);

  assert.deepEqual(back.sheets.map((s) => s.name), wb.sheets.map((s) => s.name));
  assert.equal(back.sheets[0].freeze, 1);
  assert.deepEqual(back.sheets[0].rules, [{ col: 9, days: 30 }]);
  const backCalc = new Calc(back, NOW);
  back.sheets.forEach((s, si) => {
    const orig = wb.sheets[si];
    assert.deepEqual(usedSize(s), usedSize(orig), `size of ${s.name}`);
    const { rows, cols } = usedSize(orig);
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < cols; c++) {
        const a = orig.rows[r]?.[c];
        const b = s.rows[r]?.[c];
        const where = `${s.name}!${colName(c)}${r + 1}`;
        if (!a) {
          assert.equal(b, undefined, where);
          continue;
        }
        assert.ok(b, where);
        assert.equal(b.f, a.f, `${where} formula`);
        assert.equal(b.z, a.z, `${where} format`);
        assert.equal(b.e, a.e, `${where} error`);
        if (a.f) {
          const x = calc.value(si, r, c);
          const y = backCalc.value(si, r, c);
          assert.deepEqual(y instanceof FErr ? y.code : y, x instanceof FErr ? x.code : x, `${where} value`);
        } else assert.equal(b.v, a.v, `${where} value`);
      }
    assert.deepEqual(
      s.widths.slice(0, orig.widths.length).map((w, i) => (orig.widths[i] === undefined ? undefined : w)),
      orig.widths,
      `${s.name} widths`,
    );
  });
  const team = back.sheets.find((s) => s.name === 'Team')!;
  assert.equal(team.rows[1]?.[2]?.v, 'Testy McTest');
  assert.equal(team.rows[5]?.[2]?.v, 'Inserted Person');
  assert.equal(formatValue(team.rows[2]?.[9]?.v as number, team.rows[2]?.[9]?.z), '31-Dec-30');
  assert.equal(formatValue(team.rows[BAD_DATE_ROW + 1]?.[9]?.v as number, team.rows[BAD_DATE_ROW + 1]?.[9]?.z), String(BAD_DATE_VALUE));
  assert.equal(backCalc.value(1, 0, 0), 'Testy McTest');

  // CSV of one sheet: what the cells show.
  const csv = sheetCsv(back, 0, backCalc);
  assert.match(csv.split('\r\n')[2], new RegExp(`^Active,${sample.active}`));
  const extra = sheetCsv(back, 1, backCalc);
  assert.equal(extra, 'Testy McTest\r\n"line 1\nline 2"');
});

test('CSV files open day-first and keep text as text', () => {
  const csv = 'Name,Joined,Code,Pay\r\nAria,05/06/2024,00123,"1,500.00"\r\n';
  const wb = readBook(new TextEncoder().encode(csv), 'people.csv');
  assert.equal(wb.sheets[0].name, 'people');
  const row = wb.sheets[0].rows[1]!;
  assert.equal(row[1]?.v, dateToSerial(2024, 6, 5));
  assert.equal(row[2]?.v, '00123');
  assert.equal(row[3]?.v, 1500);
});

test('MIN and MAX of a long column do not overflow the stack', () => {
  let wb = emptyBook();
  const changes: [number, number, Cell][] = [];
  for (let r = 0; r < 200_000; r++) changes.push([r, 0, { v: r - 5 }]);
  changes.push([0, 1, { v: null, f: 'MAX(A:A)' }], [1, 1, { v: null, f: 'MIN(A1:A200000)' }]);
  wb = setCells(wb, 0, changes);
  const calc = new Calc(wb);
  assert.equal(calc.value(0, 0, 1), 199_994);
  assert.equal(calc.value(0, 1, 1), -5);
});

test('a whole-sheet range finishes quickly', () => {
  let wb = emptyBook();
  wb = setCells(wb, 0, [
    [0, 0, { v: 1 }],
    [0, 1, { v: null, f: 'COUNTBLANK(C1:XFD1048576)' }],
  ]);
  const t = Date.now();
  const v = new Calc(wb).value(0, 0, 1);
  assert.equal(typeof v, 'number');
  assert.ok(Date.now() - t < 5000);
});

test('a file with damaged Sheets settings or a missing sheet still opens', () => {
  const xb = X.utils.book_new();
  X.utils.book_append_sheet(xb, X.utils.aoa_to_sheet([[1, 2]]), 'One');
  xb.Custprops = { NoCapSheets: JSON.stringify({ v: 1, sheets: [{ freeze: 1, rules: { col: 1 } }] }) };
  const bytes = X.write(xb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
  const wb = readBook(bytes, 'odd.xlsx', X);
  assert.equal(wb.sheets[0].freeze, 1);
  assert.deepEqual(wb.sheets[0].rules, []);
  assert.equal(wb.sheets[0].rows[0]?.[1]?.v, 2);

  // A library result that names a sheet it doesn't hold.
  const fake = { ...X, read: () => ({ SheetNames: ['Gone'], Sheets: {} }) } as unknown as typeof X;
  const gone = readBook(new Uint8Array([1]), 'gone.xlsx', fake);
  assert.equal(gone.sheets[0].name, 'Gone');
  assert.equal(gone.sheets[0].rows.length, 0);
});
