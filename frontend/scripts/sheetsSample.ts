// A made-up office workbook for testing Sheets: 18 tabs, a 3,700 × 33 staff
// list, dates, a broken date number, empty header cells, cells with line
// breaks and a dashboard of counts. Every name and number is invented (from
// a seeded random generator), so the file is the same on every run.
//
//   node --experimental-strip-types scripts/sheetsSample.ts out.xlsx
import * as X from 'xlsx';

const FIRST = ['Aria', 'Bilal', 'Chen', 'Dara', 'Elif', 'Femi', 'Gita', 'Hugo', 'Ines', 'Jonas', 'Kofi', 'Lena', 'Milo', 'Noor', 'Omar', 'Priya', 'Quinn', 'Rosa', 'Sami', 'Tara', 'Umar', 'Vera', 'Wes', 'Yara', 'Zane'];
const LAST = ['Arden', 'Brook', 'Castell', 'Dune', 'Ember', 'Fenn', 'Grove', 'Hale', 'Isle', 'Juniper', 'Kestrel', 'Lark', 'Moss', 'North', 'Oak', 'Pike', 'Quill', 'Reed', 'Stone', 'Thorn', 'Vale', 'Wren'];
const COUNTRY = ['Atlantis', 'Borduria', 'Elbonia', 'Freedonia', 'Genovia', 'Latveria', 'Ruritania', 'Sokovia', 'Wakanda', 'Zubrowka'];
const ROLE = ['Technician', 'Driver', 'Supervisor', 'Clerk', 'Engineer', 'Helper', 'Electrician', 'Foreman', 'Storekeeper', 'Accountant'];
const DEPT = ['Operations', 'Logistics', 'Finance', 'Maintenance', 'Admin', 'Projects'];
const STATUS = ['ACTIVE', 'ACTIVE', 'ACTIVE', 'ACTIVE', 'ON LEAVE', 'RESIGNED', 'TERMINATED'];
export const STAFF_ROWS = 3700;
export const STAFF_COLS = 33;
export const TAB_COUNT = 18;
/** The row (0-based, header = 0) whose passport expiry is a broken date number. */
export const BAD_DATE_ROW = 1234;
export const BAD_DATE_VALUE = 99_999_999;

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type XCell = X.CellObject;
const s = (v: string): XCell => ({ t: 's', v });
const n = (v: number, z?: string): XCell => (z ? { t: 'n', v, z } : { t: 'n', v });
const d = (serial: number, z = 'dd/mm/yyyy'): XCell => ({ t: 'n', v: serial, z });
const f = (formula: string, v: number): XCell => ({ t: 'n', v, f: formula });

function sheetFrom(rows: (XCell | null)[][], widths?: number[]): X.WorkSheet {
  const ws: X.WorkSheet = {};
  let maxC = 0;
  rows.forEach((row, r) =>
    row.forEach((cell, c) => {
      if (!cell) return;
      ws[X.utils.encode_cell({ r, c })] = cell;
      if (c > maxC) maxC = c;
    }),
  );
  ws['!ref'] = X.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(rows.length - 1, 0), c: maxC } });
  if (widths) ws['!cols'] = widths.map((wpx) => ({ wpx }));
  return ws;
}

export interface Sample {
  bytes: Uint8Array;
  /** How many staff rows are ACTIVE (what the dashboard counts). */
  active: number;
  names: string[];
}

export function makeSample(): Sample {
  const rand = rng(20261223);
  const pick = <T,>(a: T[]) => a[Math.floor(rand() * a.length)];
  const wb = X.utils.book_new();
  const names: string[] = [];

  // The staff list: 33 columns, some headers left empty.
  const header = [
    'S.NO', 'EMP ID', 'NAME', 'NATIONALITY', 'DESIGNATION', 'DEPARTMENT', 'EMP STATUS', 'JOIN DATE', 'PASSPORT NO', 'PASSPORT EXPIRY',
    'PERMIT NO', 'PERMIT EXPIRY', 'ID CARD NO', 'ID EXPIRY', 'BASIC', 'ALLOWANCE', 'TOTAL', '', 'MOBILE', 'BANK',
    'ACCOUNT', 'SITE', 'CAMP', 'ROOM', '', 'INSURANCE', 'INSURANCE EXPIRY', 'LICENSE', 'LICENSE EXPIRY', 'GRADE',
    'SUPERVISOR', '', 'REMARKS',
  ];
  const staff: (XCell | null)[][] = [header.map((h) => (h ? s(h) : null))];
  let active = 0;
  for (let i = 1; i <= STAFF_ROWS; i++) {
    const status = pick(STATUS);
    if (status === 'ACTIVE') active++;
    const basic = 1500 + Math.floor(rand() * 60) * 50;
    const allowance = 200 + Math.floor(rand() * 20) * 25;
    const join = 40000 + Math.floor(rand() * 6000);
    const row: (XCell | null)[] = [
      n(i),
      s(`E${String(10000 + i)}`),
      s(`${pick(FIRST)} ${pick(LAST)}`),
      s(pick(COUNTRY)),
      s(pick(ROLE)),
      s(pick(DEPT)),
      s(status),
      d(join),
      s(`ZX${Math.floor(rand() * 9_000_000 + 1_000_000)}`),
      d(45000 + Math.floor(rand() * 2500), 'dd-mmm-yy'),
      s(`P-${Math.floor(rand() * 900000 + 100000)}`),
      d(45200 + Math.floor(rand() * 1500)),
      s(`000-0000-${Math.floor(rand() * 9_000_000 + 1_000_000)}-0`),
      d(45300 + Math.floor(rand() * 1400)),
      n(basic, '#,##0.00'),
      n(allowance, '#,##0.00'),
      f(`O${i + 1}+P${i + 1}`, basic + allowance),
      null,
      s(`+000 5${Math.floor(rand() * 90_000_000 + 10_000_000)}`),
      s(pick(['Bank One', 'Bank Two', 'Bank Three'])),
      s(`AC${Math.floor(rand() * 1e10)}`),
      s(`Site ${String.fromCharCode(65 + Math.floor(rand() * 12))}`),
      s(`Camp ${1 + Math.floor(rand() * 5)}`),
      n(100 + Math.floor(rand() * 400)),
      rand() < 0.1 ? s('x') : null,
      s(`INS-${Math.floor(rand() * 1e6)}`),
      d(45100 + Math.floor(rand() * 1000)),
      rand() < 0.4 ? s(`L-${Math.floor(rand() * 1e5)}`) : null,
      rand() < 0.4 ? d(45000 + Math.floor(rand() * 2000)) : null,
      s(pick(['A', 'B', 'C', 'D'])),
      s(`${pick(FIRST)} ${pick(LAST)}`),
      null,
      rand() < 0.15 ? s(`Renewal pending\nCall HR on arrival`) : rand() < 0.3 ? s('OK') : null,
    ];
    if (i === BAD_DATE_ROW) row[9] = d(BAD_DATE_VALUE);
    staff.push(row);
  }

  // The dashboard: counts over the staff list.
  const dash: (XCell | null)[][] = [
    [s('SUMMARY'), null, s('as counted')],
    [s('Total staff'), f(`COUNTA('Staff List'!B:B)-1`, STAFF_ROWS)],
    [s('Active'), f(`COUNTIF('Staff List'!G:G,"ACTIVE")`, active)],
    [s('On leave'), f(`COUNTIF('Staff List'!G:G,"ON LEAVE")`, 0)],
    [s('Total salary'), f(`SUM('Staff List'!Q2:Q${STAFF_ROWS + 1})`, 0)],
    [s('Average basic'), f(`ROUND(AVERAGE('Staff List'!O:O),2)`, 0)],
    [s('Drivers active'), f(`COUNTIFS('Staff List'!E:E,"Driver",'Staff List'!G:G,"ACTIVE")`, 0)],
    [s('Unknown function'), { t: 'n', v: 42, f: 'SOMEFUTUREFN(1)' }],
  ];
  X.utils.book_append_sheet(wb, sheetFrom(dash, [160, 90, 120]), 'Dash Board');
  names.push('Dash Board');
  X.utils.book_append_sheet(wb, sheetFrom(staff, header.map((h, c) => (c === 2 ? 180 : h ? 110 : 40))), 'Staff List');
  names.push('Staff List');

  // Sixteen more tabs, up to 2,000 rows each.
  for (let t = 0; names.length < TAB_COUNT; t++) {
    const name = t < 12 ? `Site ${String.fromCharCode(65 + t)}` : ['Vehicles', 'Leave', 'Tools', 'Notes'][t - 12];
    const count = t % 4 === 0 ? 2000 : 150 + t * 37;
    const rows: (XCell | null)[][] = [[s('REF'), s('ITEM'), s('OWNER'), s('DATE'), s('QTY'), s('AMOUNT'), null, s('STATUS'), s('NOTE')]];
    for (let i = 1; i <= count; i++) {
      rows.push([
        s(`${name.slice(0, 2).toUpperCase()}-${i}`),
        s(pick(['Helmet', 'Gloves', 'Ladder', 'Drill', 'Van', 'Laptop', 'Radio'])),
        s(`${pick(FIRST)} ${pick(LAST)}`),
        d(45000 + Math.floor(rand() * 900)),
        n(1 + Math.floor(rand() * 20)),
        n(Math.round(rand() * 100000) / 100, '#,##0.00'),
        null,
        s(pick(['OPEN', 'CLOSED', 'ON HOLD'])),
        rand() < 0.05 ? s('line one\nline two') : null,
      ]);
    }
    X.utils.book_append_sheet(wb, sheetFrom(rows), name);
    names.push(name);
  }
  const bytes = new Uint8Array(X.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer);
  return { bytes, active, names };
}

// Run directly: write the sample to a file (for trying the app by hand).
if (process.argv[1] && /sheetsSample\.ts$/.test(process.argv[1])) {
  const out = process.argv[2];
  if (!out) {
    console.error('usage: node --experimental-strip-types scripts/sheetsSample.ts out.xlsx');
    process.exit(2);
  }
  const { writeFileSync } = await import('node:fs');
  writeFileSync(out, makeSample().bytes);
  console.log(`wrote ${out}`);
}
