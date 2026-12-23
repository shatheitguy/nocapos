// Sheets: the workbook and every change to it. A workbook is never changed
// in place: each edit returns a new one that shares the rows it didn't touch,
// so undo is a list of earlier workbooks and a 4,000-row sheet costs little to
// keep many steps of. Pure (no DOM), so it is tested on its own.
import { editDate, formatValue, isDateFormat, parseDate } from './numfmt.ts';
import { renameSheetRefs, shiftRefs, moveFormula } from './formula.ts';
import { MAX_COLS, MAX_ROWS } from './ref.ts';

export { MAX_COLS, MAX_ROWS, addr, colIndex, colName, parseAddr } from './ref.ts';

export type Val = number | string | boolean | null;

export interface Cell {
  /** The value: typed in, or what the formula last gave (from the file). */
  v: Val;
  /** Formula, without the leading "=". */
  f?: string;
  /** Number format code ("dd/mm/yyyy", "#,##0.00"). */
  z?: string;
  /** An error value ("#N/A"); v is null then. */
  e?: string;
}

export type Row = (Cell | undefined)[];

/** Highlight dates in a column: red once past, amber within `days` days. */
export interface DateRule {
  col: number;
  days: number;
}

export interface Sheet {
  id: string;
  name: string;
  rows: (Row | undefined)[];
  /** Column widths in pixels (undefined = the default). */
  widths: (number | undefined)[];
  /** Rows kept at the top while scrolling (the header). */
  freeze: number;
  rules: DateRule[];
  hidden?: boolean;
}

export interface Workbook {
  sheets: Sheet[];
}

export const DEFAULT_WIDTH = 104;
export const MIN_WIDTH = 28;
export const MAX_WIDTH = 900;
export const MAX_NAME = 31;

let seq = 0;
export const newId = () => `s${Date.now().toString(36)}${(seq++).toString(36)}`;

// ---------- reading ----------

export const cellAt = (s: Sheet, r: number, c: number): Cell | undefined => s.rows[r]?.[c];

/** How far the sheet has anything: rows and columns in use. */
export function usedSize(s: Sheet): { rows: number; cols: number } {
  let rows = 0;
  let cols = 0;
  for (let r = 0; r < s.rows.length; r++) {
    const row = s.rows[r];
    if (!row) continue;
    for (let c = row.length - 1; c >= 0; c--) {
      if (row[c]) {
        rows = r + 1;
        if (c + 1 > cols) cols = c + 1;
        break;
      }
    }
  }
  return { rows, cols };
}

const isEmpty = (c: Cell | undefined) => !c || (c.v === null && !c.f && !c.e);

/** The raw text of a cell for its edit box: the formula, or the value in a typeable form. */
export function editText(c: Cell | undefined): string {
  if (!c) return '';
  if (c.f) return `=${c.f}`;
  if (c.e) return c.e;
  if (typeof c.v === 'number') {
    if (isDateFormat(c.z)) return editDate(c.v, c.z) ?? String(c.v);
    if (c.z && /%/.test(c.z)) return `${Number((c.v * 100).toPrecision(12))}%`;
    return String(c.v);
  }
  if (typeof c.v === 'boolean') return c.v ? 'TRUE' : 'FALSE';
  const s = c.v ?? '';
  // Text that would read as something else keeps a leading apostrophe.
  return typeof s === 'string' && s && parseInput(s).v !== s ? `'${s}` : String(s);
}

/**
 * What typing `text` into a cell makes: a formula (=…), a number, a percent,
 * a date (day first), TRUE/FALSE, or text ('… forces text). `prev` keeps the
 * cell's format where it still fits.
 */
export function parseInput(text: string, prev?: Cell): Cell {
  if (text === '') return { v: null, ...(prev?.z ? { z: prev.z } : {}) };
  if (text.startsWith("'")) return { v: text.slice(1) };
  if (text.startsWith('=') && text.length > 1) return { v: null, f: text.slice(1), ...(prev?.z ? { z: prev.z } : {}) };
  const t = text.trim();
  // Codes with leading zeros (IDs, phone numbers) stay text.
  if (/^[-+]?0\d+$/.test(t)) return { v: text };
  const num = /^[-+]?(\d{1,3}(,\d{3})+|\d+)?(\.\d+)?([eE][-+]?\d+)?$/.test(t) && /\d/.test(t) ? Number(t.replace(/,/g, '')) : NaN;
  if (!Number.isNaN(num)) {
    const z = prev?.z && !isDateFormat(prev.z) ? prev.z : t.includes(',') && !t.includes('e') ? (t.includes('.') ? '#,##0.00' : '#,##0') : undefined;
    return { v: num, ...(z ? { z } : {}) };
  }
  const pct = /^([-+]?\d+(\.\d+)?)\s*%$/.exec(t);
  if (pct) return { v: Number(pct[1]) / 100, z: prev?.z && /%/.test(prev.z) ? prev.z : pct[2] ? '0.00%' : '0%' };
  if (/^(true|false)$/i.test(t)) return { v: t.toLowerCase() === 'true' };
  const d = parseDate(t);
  if (d) {
    const z = prev?.z && isDateFormat(prev.z) ? prev.z : d.time ? (Math.floor(d.serial) ? 'dd/mm/yyyy hh:mm' : 'hh:mm') : 'dd/mm/yyyy';
    return { v: d.serial, z };
  }
  if (/^#(N\/A|REF!|VALUE!|DIV\/0!|NAME\?|NUM!|NULL!)$/i.test(t)) return { v: null, e: t.toUpperCase() };
  return { v: text };
}

// ---------- changes ----------

const clean = (c: Cell | undefined): Cell | undefined => (isEmpty(c) && !c?.z ? undefined : c);

function withRows(s: Sheet, rows: (Row | undefined)[]): Sheet {
  return { ...s, rows };
}

export function replaceSheet(wb: Workbook, si: number, s: Sheet): Workbook {
  const sheets = wb.sheets.slice();
  sheets[si] = s;
  return { ...wb, sheets };
}

/** Sets many cells at once: [row, col, cell or undefined to clear]. */
export function setCells(wb: Workbook, si: number, changes: [number, number, Cell | undefined][]): Workbook {
  if (!changes.length) return wb;
  const s = wb.sheets[si];
  const rows = s.rows.slice();
  const touched = new Set<number>();
  for (const [r, c, cell] of changes) {
    if (r < 0 || c < 0 || r >= MAX_ROWS || c >= MAX_COLS) continue;
    if (!touched.has(r)) {
      rows[r] = rows[r] ? rows[r]!.slice() : [];
      touched.add(r);
    }
    rows[r]![c] = clean(cell);
  }
  return replaceSheet(wb, si, withRows(s, rows));
}

/** Inserts `n` empty rows before row `at` (negative n deletes), keeping formulas pointed at the same cells. */
export function insertRows(wb: Workbook, si: number, at: number, n: number): Workbook {
  return shiftAxis(wb, si, 'row', at, n);
}
export function insertCols(wb: Workbook, si: number, at: number, n: number): Workbook {
  return shiftAxis(wb, si, 'col', at, n);
}

function shiftAxis(wb: Workbook, si: number, axis: 'row' | 'col', at: number, n: number): Workbook {
  if (!n) return wb;
  const target = wb.sheets[si];
  const sheets = wb.sheets.map((s, i) => {
    let rows = s.rows;
    let widths = s.widths;
    let freeze = s.freeze;
    let rules = s.rules;
    if (i === si) {
      if (axis === 'row') {
        rows = rows.slice();
        if (n > 0) {
          if (at <= rows.length) rows.splice(at, 0, ...new Array<Row | undefined>(n).fill(undefined));
        } else rows.splice(at, -n);
        if (freeze > at) freeze = Math.max(at, freeze + n);
      } else {
        rows = rows.map((row) => {
          if (!row || row.length <= at) return row;
          const copy = row.slice();
          if (n > 0) copy.splice(at, 0, ...new Array<Cell | undefined>(n).fill(undefined));
          else copy.splice(at, -n);
          return copy;
        });
        widths = widths.slice();
        if (n > 0) {
          if (at <= widths.length) widths.splice(at, 0, ...new Array<number | undefined>(n).fill(undefined));
        } else widths.splice(at, -n);
        rules = rules
          .map((r) => (r.col >= at ? (n < 0 && r.col < at - n ? null : { ...r, col: r.col + n }) : r))
          .filter((r): r is DateRule => !!r);
      }
    }
    // Formulas here or on other sheets that point into the changed sheet.
    const own = i === si;
    let changed = false;
    const next = rows.map((row) => {
      if (!row) return row;
      let copy: Row | null = null;
      for (let c = 0; c < row.length; c++) {
        const cell = row[c];
        if (!cell?.f) continue;
        const f = shiftRefs(cell.f, target.name, own, axis, at, n);
        if (f !== cell.f) {
          copy ??= row.slice();
          copy[c] = { ...cell, f };
        }
      }
      if (copy) changed = true;
      return copy ?? row;
    });
    if (!own && !changed) return s;
    return { ...s, rows: changed ? next : rows, widths, freeze, rules };
  });
  return { ...wb, sheets };
}

/** Moves cells by (dr, dc) as copied: relative references follow, as when pasting. */
export function shiftCell(c: Cell | undefined, dr: number, dc: number): Cell | undefined {
  if (!c?.f || (!dr && !dc)) return c;
  return { ...c, f: moveFormula(c.f, dr, dc) };
}

/** A sort key that orders numbers, then text (any case), then TRUE/FALSE, with empty cells last. */
function sortKey(v: Val, text: string): [number, number | string] {
  if (v === null || v === '') return [3, 0];
  if (typeof v === 'number') return [0, v];
  if (typeof v === 'boolean') return [2, v ? 1 : 0];
  return [1, text.toLowerCase()];
}

/**
 * Sorts the rows below `from` by one column. `value` gives a cell's shown
 * value (formulas worked out), so sorting follows what's on screen.
 */
export function sortRows(wb: Workbook, si: number, from: number, asc: boolean, value: (r: number) => Val): Workbook {
  const s = wb.sheets[si];
  const { rows: used } = usedSize(s);
  if (used - from < 2) return wb;
  const idx = Array.from({ length: used - from }, (_, i) => i + from);
  const keys = new Map(idx.map((r) => [r, sortKey(value(r), String(value(r) ?? ''))]));
  const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  idx.sort((a, b) => {
    const ka = keys.get(a)!;
    const kb = keys.get(b)!;
    // Empty cells stay last either way.
    if (ka[0] === 3 || kb[0] === 3) return ka[0] === kb[0] ? a - b : ka[0] === 3 ? 1 : -1;
    let d = ka[0] - kb[0];
    if (!d) d = typeof ka[1] === 'string' ? coll.compare(ka[1], kb[1] as string) : (ka[1] as number) - (kb[1] as number);
    return (asc ? d : -d) || a - b;
  });
  const rows = s.rows.slice();
  idx.forEach((src, i) => {
    const row = s.rows[src];
    const dr = i + from - src;
    rows[i + from] = row && dr ? row.map((c) => shiftCell(c, dr, 0)) : row;
  });
  return replaceSheet(wb, si, withRows(s, rows));
}

// ---------- sheets ----------

export function emptySheet(name: string): Sheet {
  return { id: newId(), name, rows: [], widths: [], freeze: 0, rules: [] };
}

export function emptyBook(name = 'Sheet1'): Workbook {
  return { sheets: [emptySheet(name)] };
}

/** Why a sheet name can't be used ('' if it can). */
export function nameProblem(wb: Workbook, name: string, except?: string): '' | 'empty' | 'long' | 'chars' | 'taken' {
  const n = name.trim();
  if (!n) return 'empty';
  if (n.length > MAX_NAME) return 'long';
  if (/[\\/?*[\]:]/.test(n) || n.startsWith("'") || n.endsWith("'")) return 'chars';
  if (wb.sheets.some((s) => s.id !== except && s.name.toLowerCase() === n.toLowerCase())) return 'taken';
  return '';
}

/** "Sheet4", or "Name (2)" for a copy: a name no sheet has yet. */
export function freeName(wb: Workbook, base: string): string {
  const taken = new Set(wb.sheets.map((s) => s.name.toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  const m = /^(.*?)(?: \((\d+)\)|(\d+))$/.exec(base);
  const stem = m ? m[1] : base;
  const numbered = m?.[3] !== undefined;
  for (let i = 2; ; i++) {
    const name = numbered ? `${stem}${i}` : `${stem.slice(0, MAX_NAME - 5)} (${i})`;
    if (!taken.has(name.toLowerCase())) return name;
  }
}

export function addSheet(wb: Workbook, at: number, name?: string): Workbook {
  const sheets = wb.sheets.slice();
  sheets.splice(at, 0, emptySheet(name ?? freeName(wb, `Sheet${wb.sheets.length + 1}`)));
  return { ...wb, sheets };
}

export function duplicateSheet(wb: Workbook, si: number): Workbook {
  const s = wb.sheets[si];
  const sheets = wb.sheets.slice();
  sheets.splice(si + 1, 0, { ...s, id: newId(), name: freeName(wb, s.name), hidden: false });
  return { ...wb, sheets };
}

/** Renames a sheet and every formula that points at it. */
export function renameSheet(wb: Workbook, si: number, name: string): Workbook {
  const old = wb.sheets[si].name;
  const n = name.trim();
  if (old === n) return wb;
  const sheets = wb.sheets.map((s, i) => {
    let changed = false;
    const rows = s.rows.map((row) => {
      if (!row) return row;
      let copy: Row | null = null;
      for (let c = 0; c < row.length; c++) {
        const cell = row[c];
        if (!cell?.f) continue;
        const f = renameSheetRefs(cell.f, old, n);
        if (f !== cell.f) {
          copy ??= row.slice();
          copy[c] = { ...cell, f };
        }
      }
      if (copy) changed = true;
      return copy ?? row;
    });
    const out = changed ? { ...s, rows } : s;
    return i === si ? { ...out, name: n } : out;
  });
  return { ...wb, sheets };
}

export function deleteSheet(wb: Workbook, si: number): Workbook {
  if (wb.sheets.length <= 1) return wb;
  return { ...wb, sheets: wb.sheets.filter((_, i) => i !== si) };
}

export function moveSheet(wb: Workbook, from: number, to: number): Workbook {
  if (from === to) return wb;
  const sheets = wb.sheets.slice();
  const [s] = sheets.splice(from, 1);
  sheets.splice(to, 0, s);
  return { ...wb, sheets };
}

export function updateSheet(wb: Workbook, si: number, patch: Partial<Omit<Sheet, 'id' | 'rows'>>): Workbook {
  return replaceSheet(wb, si, { ...wb.sheets[si], ...patch });
}

// ---------- delimited text (CSV files, pasted TSV) ----------

/** Splits delimited text into rows of fields, with "quoted" fields (doubled quotes inside). */
export function parseDelimited(text: string, delim?: string): string[][] {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const d = delim ?? guessDelimiter(text);
  const out: string[][] = [];
  let row: string[] = [];
  let field = '';
  let i = 0;
  let quoted = false;
  let atStart = true;
  while (i < text.length) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }
    if (ch === '"' && atStart) {
      quoted = true;
      atStart = false;
      i++;
      continue;
    }
    if (ch === d) {
      row.push(field);
      field = '';
      atStart = true;
      i++;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      row.push(field);
      out.push(row);
      row = [];
      field = '';
      atStart = true;
      i += ch === '\r' && text[i + 1] === '\n' ? 2 : 1;
      continue;
    }
    field += ch;
    atStart = false;
    i++;
  }
  if (field !== '' || row.length) {
    row.push(field);
    out.push(row);
  }
  return out;
}

/** Comma, semicolon or tab: whichever splits the first lines most evenly. */
export function guessDelimiter(text: string): string {
  const lines = text.split(/\r?\n/, 6).filter(Boolean);
  let best = ',';
  let bestScore = 0;
  for (const d of [',', ';', '\t', '|']) {
    const counts = lines.map((l) => l.split(d).length - 1);
    const min = Math.min(...counts);
    const score = min > 0 ? min * 10 + (counts.every((c) => c === counts[0]) ? 5 : 0) : 0;
    if (score > bestScore) {
      best = d;
      bestScore = score;
    }
  }
  return best;
}

/** One field for delimited text, quoted when it has to be. */
export function quoteField(s: string, d: string): string {
  return s.includes(d) || s.includes('"') || s.includes('\n') || s.includes('\r') ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toDelimited(rows: string[][], d = ','): string {
  return rows.map((r) => r.map((f) => quoteField(f, d)).join(d)).join(d === '\t' ? '\n' : '\r\n');
}

/** A sheet from parsed text: each field read as if typed. */
export function sheetFromText(name: string, rows: string[][]): Sheet {
  const s = emptySheet(name);
  s.rows = rows.map((r) => r.map((f) => clean(parseInput(f))));
  return s;
}

/** The text a cell shows (formulas worked out by `value`). */
export function shownText(c: Cell | undefined, value?: Val | { e: string }): string {
  if (!c) return '';
  const v = value === undefined ? (c.e ? { e: c.e } : c.v) : value;
  if (v && typeof v === 'object') return v.e;
  return formatValue(v, c.z);
}
