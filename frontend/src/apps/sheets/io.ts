// Sheets: reading and writing spreadsheet files. .xlsx, .xls and .ods are
// read with the spreadsheet file library (fetched the first time it's needed,
// so the desktop never downloads it up front); CSV and TSV are read here so
// dates stay day-first. Workbooks are saved as .xlsx: every sheet, dates as
// dates, formulas with their values, column widths. Frozen rows and date
// highlights ride along in the file's custom properties.
import type * as XLSXNS from 'xlsx';
import type { Calc, FVal } from './formula.ts';
import { FErr } from './formula.ts';
import { DEFAULT_WIDTH, MAX_WIDTH, MIN_WIDTH, emptySheet, freeName, parseDelimited, sheetFromText, shownText, toDelimited, usedSize, type Cell, type DateRule, type Sheet, type Workbook } from './model.ts';
import { isDateFormat } from './numfmt.ts';
import { MAX_COLS, MAX_ROWS, colName } from './ref.ts';

export type XLSXLib = typeof XLSXNS;

let lib: Promise<XLSXLib> | null = null;
/** The file library, loaded once. */
export function loadLib(): Promise<XLSXLib> {
  lib ??= import('xlsx').catch((e: unknown) => {
    lib = null;
    throw e;
  });
  return lib;
}

/** Extensions Sheets opens. */
export const SHEET_EXTS = ['xlsx', 'xlsm', 'xls', 'ods', 'csv', 'tsv'];
export const ACCEPT = SHEET_EXTS.map((e) => `.${e}`).join(',');

export const extOf = (name: string) => (name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '');
export const isSheetFile = (name: string) => SHEET_EXTS.includes(extOf(name));
/** Text formats (no library needed). */
export const isTextSheet = (name: string) => ['csv', 'tsv', 'txt'].includes(extOf(name));
export const stem = (name: string) => (name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : name);

/** Where our own settings are kept in a file. */
const PROP = 'NoCapSheets';

interface Saved {
  v: 1;
  sheets: { freeze?: number; rules?: DateRule[] }[];
}

const ERROR_CODES: Record<string, number> = { '#NULL!': 0x00, '#DIV/0!': 0x07, '#VALUE!': 0x0f, '#REF!': 0x17, '#NAME?': 0x1d, '#NUM!': 0x24, '#N/A': 0x2a };
const ERROR_NAMES: Record<number, string> = Object.fromEntries(Object.entries(ERROR_CODES).map(([k, v]) => [v, k]));

function decodeText(data: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    // Older files saved in a Western code page.
    return new TextDecoder('windows-1252').decode(data);
  }
}

const bytes = (data: ArrayBuffer | Uint8Array) => (data instanceof Uint8Array ? data : new Uint8Array(data));

/** A workbook from a file's bytes. `X` is needed for everything but CSV/TSV. */
export function readBook(data: ArrayBuffer | Uint8Array, name: string, X?: XLSXLib): Workbook {
  const buf = bytes(data);
  if (isTextSheet(name)) {
    const text = decodeText(buf);
    const rows = parseDelimited(text, extOf(name) === 'tsv' ? '\t' : undefined);
    return { sheets: [sheetFromText(stem(name).slice(0, 31) || 'Sheet1', rows)] };
  }
  if (!X) throw new Error('library not loaded');
  const xb = X.read(buf, { type: 'array', dense: true, cellFormula: true, cellNF: true, cellDates: false, cellStyles: true, cellText: false, cellHTML: false });
  const date1904 = !!xb.Workbook?.WBProps?.date1904;
  let saved: Saved | null = null;
  try {
    const raw = (xb.Custprops as Record<string, unknown> | undefined)?.[PROP];
    if (typeof raw === 'string') {
      const p = JSON.parse(raw) as Saved;
      if (p && p.v === 1 && Array.isArray(p.sheets)) saved = p;
    }
  } catch {
    /* settings from a newer or broken file: ignore */
  }
  const sheets: Sheet[] = (xb.SheetNames ?? []).map((sn, i) => {
    // A damaged file can name a sheet it doesn't hold: that sheet opens empty.
    const ws = (xb.Sheets?.[sn] ?? {}) as XLSXNS.WorkSheet & { '!data'?: (XLSXNS.CellObject | undefined)[][] };
    const s = emptySheet(String(sn));
    const data = ws['!data'] ?? [];
    const rows: Sheet['rows'] = new Array(Math.min(data.length, MAX_ROWS));
    for (let r = 0; r < rows.length; r++) {
      const src = data[r];
      if (!src) continue;
      let row: Cell[] | undefined;
      for (let c = 0; c < src.length && c < MAX_COLS; c++) {
        const cell = fromX(src[c], date1904);
        if (!cell) continue;
        row ??= [];
        row[c] = cell;
      }
      rows[r] = row;
    }
    s.rows = rows;
    s.widths = (ws['!cols'] ?? []).map((col) => {
      if (!col) return undefined;
      const px = col.wpx ?? (col.wch !== undefined ? col.wch * 7 + 5 : col.width !== undefined ? col.width * 7 + 5 : undefined);
      return px === undefined || col.hidden ? undefined : Math.round(Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, px)));
    });
    const meta = saved?.sheets[i];
    if (meta) {
      s.freeze = Math.max(0, Math.min(1000, Number(meta.freeze) || 0));
      s.rules = (Array.isArray(meta.rules) ? meta.rules : []).filter((r) => Number.isInteger(r?.col) && r.col >= 0 && Number.isFinite(r.days)).slice(0, 50);
    }
    const hidden = xb.Workbook?.Sheets?.[i]?.Hidden;
    if (hidden) s.hidden = true;
    return s;
  });
  if (!sheets.length) sheets.push(emptySheet('Sheet1'));
  return { sheets };
}

function fromX(xc: XLSXNS.CellObject | undefined, date1904: boolean): Cell | undefined {
  if (!xc) return undefined;
  const z = xc.z && xc.z !== 'General' ? String(xc.z) : undefined;
  const f = xc.f ? String(xc.f) : undefined;
  const out: Cell = { v: null };
  switch (xc.t) {
    case 'n': {
      let v = typeof xc.v === 'number' ? xc.v : Number(xc.v);
      if (!Number.isFinite(v)) v = 0;
      if (date1904 && isDateFormat(z)) v += 1462;
      out.v = v;
      break;
    }
    case 's':
      out.v = xc.v == null ? '' : String(xc.v);
      break;
    case 'b':
      out.v = !!xc.v;
      break;
    case 'e':
      out.e = (typeof xc.w === 'string' && xc.w.startsWith('#') ? xc.w : ERROR_NAMES[Number(xc.v)]) ?? '#N/A';
      break;
    case 'd': {
      const d = xc.v instanceof Date ? xc.v : new Date(String(xc.v));
      out.v = Number.isNaN(d.getTime()) ? String(xc.v) : (d.getTime() - Date.UTC(1899, 11, 30)) / 86_400_000;
      break;
    }
    default:
      if (!f && !z) return undefined;
  }
  if (f) out.f = f;
  if (z) out.z = z;
  if (out.v === '' && !f && !z) return undefined;
  return out;
}

function toX(cell: Cell, value: FVal | undefined): XLSXNS.CellObject | null {
  const v = cell.f ? value : cell.e ? new FErr(cell.e) : cell.v;
  let xc: XLSXNS.CellObject;
  if (v instanceof FErr) xc = { t: 'e', v: ERROR_CODES[v.code] ?? ERROR_CODES['#VALUE!'] };
  else if (typeof v === 'number') xc = { t: 'n', v };
  else if (typeof v === 'boolean') xc = { t: 'b', v };
  else if (typeof v === 'string') xc = { t: 's', v };
  else if (cell.f) xc = { t: 'n', v: 0 };
  else if (cell.z) xc = { t: 'z' };
  else return null;
  if (cell.f) xc.f = cell.f;
  if (cell.z) xc.z = cell.z;
  return xc;
}

/** The workbook as .xlsx bytes. Formula values come from `calc`. */
export function writeBook(X: XLSXLib, wb: Workbook, calc: Calc): Uint8Array {
  const out = X.utils.book_new();
  const saved: Saved = { v: 1, sheets: [] };
  wb.sheets.forEach((s, si) => {
    const ws: XLSXNS.WorkSheet = {};
    let maxR = -1;
    let maxC = -1;
    s.rows.forEach((row, r) => {
      if (!row) return;
      row.forEach((cell, c) => {
        if (!cell) return;
        const xc = toX(cell, cell.f ? calc.value(si, r, c) : undefined);
        if (!xc) return;
        ws[`${colName(c)}${r + 1}`] = xc;
        if (r > maxR) maxR = r;
        if (c > maxC) maxC = c;
      });
    });
    ws['!ref'] = maxR < 0 ? 'A1' : `A1:${colName(maxC)}${maxR + 1}`;
    if (s.widths.some((w) => w !== undefined)) {
      ws['!cols'] = Array.from({ length: s.widths.length }, (_, c) => ({ wpx: s.widths[c] ?? DEFAULT_WIDTH }));
    }
    X.utils.book_append_sheet(out, ws, s.name);
    saved.sheets.push({ ...(s.freeze ? { freeze: s.freeze } : {}), ...(s.rules.length ? { rules: s.rules } : {}) });
  });
  out.Workbook = { Sheets: wb.sheets.map((s) => ({ name: s.name, Hidden: s.hidden ? 1 : 0 })) };
  if (saved.sheets.some((x) => Object.keys(x).length)) out.Custprops = { [PROP]: JSON.stringify(saved) };
  const data = X.write(out, { type: 'array', bookType: 'xlsx', compression: true }) as ArrayBuffer;
  return new Uint8Array(data);
}

/** One sheet as CSV text: what each cell shows. `rows` limits it to these rows (a filtered view). */
export function sheetCsv(wb: Workbook, si: number, calc: Calc, rows?: number[], delim = ','): string {
  const s = wb.sheets[si];
  const used = usedSize(s);
  const list = rows ?? Array.from({ length: used.rows }, (_, i) => i);
  const out = list.map((r) => {
    const line: string[] = [];
    for (let c = 0; c < used.cols; c++) {
      const cell = s.rows[r]?.[c];
      line.push(cell ? shownText(cell, cell.f ? errOrVal(calc.value(si, r, c)) : undefined) : '');
    }
    return line;
  });
  return toDelimited(out, delim);
}

export const errOrVal = (v: FVal): Exclude<FVal, FErr> | { e: string } => (v instanceof FErr ? { e: v.code } : v);

/** Adds the sheets of another workbook (an import into the open one), renaming clashes. */
export function mergeBooks(into: Workbook, add: Workbook): Workbook {
  let wb = into;
  for (const s of add.sheets) {
    const name = freeName(wb, s.name);
    wb = { ...wb, sheets: [...wb.sheets, { ...s, name }] };
  }
  return wb;
}
