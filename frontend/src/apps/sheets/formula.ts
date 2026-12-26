// Sheets: formulas. Reads "=SUM(B2:B40)/COUNT('Dash Board'!A:A)" into a
// tree, works it out against the workbook, and rewrites references when rows,
// columns or sheets change or a formula is copied elsewhere. Pure (no DOM),
// so it is tested on its own.
import type { Workbook } from './model.ts';
import { colIndex, colName, MAX_COLS, MAX_ROWS } from './ref.ts';
import { dateToSerial, formatValue, generalNumber, parseDate, serialToDate, todaySerial } from './numfmt.ts';

// ---------- values ----------

export class FErr {
  readonly code: string;
  constructor(code: string) {
    this.code = code;
  }
}
/** A function this app doesn't know: the cell keeps the value saved in its file. */
export class Unsupported extends Error {}
class TooDeep extends Error {}

export type FVal = number | string | boolean | null | FErr;

export interface Range {
  si: number;
  r1: number;
  c1: number;
  r2: number;
  c2: number;
}

const ERR = {
  value: new FErr('#VALUE!'),
  div0: new FErr('#DIV/0!'),
  ref: new FErr('#REF!'),
  name: new FErr('#NAME?'),
  na: new FErr('#N/A'),
  num: new FErr('#NUM!'),
  circ: new FErr('#CIRC!'),
};

// ---------- tokens ----------

interface RefPart {
  r?: number;
  c?: number;
  absR: boolean;
  absC: boolean;
}

type Tok =
  | { t: 'num'; v: number; s: number; e: number }
  | { t: 'str'; v: string; s: number; e: number }
  | { t: 'bool'; v: boolean; s: number; e: number }
  | { t: 'err'; v: string; s: number; e: number }
  | { t: 'ref'; sheet?: string; a: RefPart; b?: RefPart; s: number; e: number }
  | { t: 'func'; v: string; s: number; e: number }
  | { t: 'name'; v: string; s: number; e: number }
  | { t: 'op'; v: string; s: number; e: number }
  | { t: '(' | ')' | ','; s: number; e: number };

const SHEET_Q = /'((?:[^']|'')+)'!/y;
const SHEET_U = /([A-Za-z_\u00c0-\uffff][\w.\u00c0-\uffff]*)!/y;
const CELL = /(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})(?![\w(.])/y;
const CELL_RANGE = /(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7}):(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})(?![\w(.])/y;
const COL_RANGE = /(\$?)([A-Za-z]{1,3}):(\$?)([A-Za-z]{1,3})(?![\w(.])/y;
const ROW_RANGE = /(\$?)(\d{1,7}):(\$?)(\d{1,7})(?![\w(.])/y;
const IDENT = /[A-Za-z_\u00c0-\uffff][\w.\u00c0-\uffff]*/y;
const NUM = /(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?/y;
const ERRLIT = /#(NULL!|DIV\/0!|VALUE!|REF!|NAME\?|NUM!|N\/A|CIRC!)/iy;

function sticky(re: RegExp, s: string, i: number): RegExpExecArray | null {
  re.lastIndex = i;
  return re.exec(s);
}

function cellPart(absC: string, col: string, absR: string, row: string): RefPart | null {
  const c = colIndex(col);
  const r = Number(row) - 1;
  if (c < 0 || c >= MAX_COLS || r < 0 || r >= MAX_ROWS) return null;
  return { c, r, absC: !!absC, absR: !!absR };
}

/** Reads a reference (with or without a sheet) at i, or null. */
function readRef(f: string, i: number, sheet?: string): { tok: Tok; end: number } | null {
  let m = sticky(CELL_RANGE, f, i);
  if (m) {
    const a = cellPart(m[1], m[2], m[3], m[4]);
    const b = cellPart(m[5], m[6], m[7], m[8]);
    if (a && b) return { tok: { t: 'ref', sheet, a, b, s: i, e: i + m[0].length }, end: i + m[0].length };
  }
  m = sticky(CELL, f, i);
  if (m) {
    const a = cellPart(m[1], m[2], m[3], m[4]);
    if (a) return { tok: { t: 'ref', sheet, a, s: i, e: i + m[0].length }, end: i + m[0].length };
  }
  m = sticky(COL_RANGE, f, i);
  if (m) {
    const c1 = colIndex(m[2]);
    const c2 = colIndex(m[4]);
    if (c1 >= 0 && c2 >= 0)
      return { tok: { t: 'ref', sheet, a: { c: c1, absC: !!m[1], absR: false }, b: { c: c2, absC: !!m[3], absR: false }, s: i, e: i + m[0].length }, end: i + m[0].length };
  }
  m = sticky(ROW_RANGE, f, i);
  if (m) {
    const r1 = Number(m[2]) - 1;
    const r2 = Number(m[4]) - 1;
    if (r1 >= 0 && r2 >= 0)
      return { tok: { t: 'ref', sheet, a: { r: r1, absR: !!m[1], absC: false }, b: { r: r2, absR: !!m[3], absC: false }, s: i, e: i + m[0].length }, end: i + m[0].length };
  }
  return null;
}

class ParseError extends Error {}

export function tokenize(f: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < f.length) {
    const ch = f[i];
    if (ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t') {
      i++;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let s = '';
      for (;;) {
        if (j >= f.length) throw new ParseError('unterminated string');
        if (f[j] === '"') {
          if (f[j + 1] === '"') {
            s += '"';
            j += 2;
            continue;
          }
          break;
        }
        s += f[j++];
      }
      out.push({ t: 'str', v: s, s: i, e: j + 1 });
      i = j + 1;
      continue;
    }
    if (ch === "'") {
      const m = sticky(SHEET_Q, f, i);
      if (!m) throw new ParseError('bad sheet name');
      const r = readRef(f, i + m[0].length, m[1].replace(/''/g, "'"));
      if (!r) throw new ParseError('bad reference');
      r.tok.s = i;
      out.push(r.tok);
      i = r.end;
      continue;
    }
    if (ch === '#') {
      const m = sticky(ERRLIT, f, i);
      if (!m) throw new ParseError('bad error');
      out.push({ t: 'err', v: m[0].toUpperCase(), s: i, e: i + m[0].length });
      i += m[0].length;
      continue;
    }
    if ((ch >= '0' && ch <= '9') || (ch === '.' && /\d/.test(f[i + 1] ?? ''))) {
      const rr = /\d/.test(ch) ? readRef(f, i) : null;
      if (rr && rr.tok.t === 'ref' && rr.tok.a.c === undefined) {
        out.push(rr.tok);
        i = rr.end;
        continue;
      }
      const m = sticky(NUM, f, i)!;
      out.push({ t: 'num', v: Number(m[0]), s: i, e: i + m[0].length });
      i += m[0].length;
      continue;
    }
    if (ch === '$' || /[A-Za-z_\u00c0-\uffff]/.test(ch)) {
      const sm = ch === '$' ? null : sticky(SHEET_U, f, i);
      if (sm) {
        const r = readRef(f, i + sm[0].length, sm[1]);
        if (!r) throw new ParseError('bad reference');
        r.tok.s = i;
        out.push(r.tok);
        i = r.end;
        continue;
      }
      const r = readRef(f, i);
      if (r) {
        out.push(r.tok);
        i = r.end;
        continue;
      }
      const m = sticky(IDENT, f, i);
      if (!m) throw new ParseError('unexpected $');
      const word = m[0];
      let j = i + word.length;
      while (f[j] === ' ') j++;
      if (f[j] === '(') out.push({ t: 'func', v: word.toUpperCase().replace(/^_XLFN\.|^_XLWS\./, ''), s: i, e: i + word.length });
      else if (/^(TRUE|FALSE)$/i.test(word)) out.push({ t: 'bool', v: word.toUpperCase() === 'TRUE', s: i, e: i + word.length });
      else out.push({ t: 'name', v: word, s: i, e: i + word.length });
      i += word.length;
      continue;
    }
    const two = f.slice(i, i + 2);
    if (two === '<>' || two === '<=' || two === '>=') {
      out.push({ t: 'op', v: two, s: i, e: i + 2 });
      i += 2;
      continue;
    }
    if ('+-*/^&=<>%'.includes(ch)) {
      out.push({ t: 'op', v: ch, s: i, e: i + 1 });
      i++;
      continue;
    }
    if (ch === '(' || ch === ')' || ch === ',') {
      out.push({ t: ch, s: i, e: i + 1 });
      i++;
      continue;
    }
    if (ch === ';') {
      out.push({ t: ',', s: i, e: i + 1 });
      i++;
      continue;
    }
    throw new ParseError(`unexpected ${ch}`);
  }
  return out;
}

// ---------- tree ----------

export type Node =
  | { k: 'num'; v: number }
  | { k: 'str'; v: string }
  | { k: 'bool'; v: boolean }
  | { k: 'err'; v: string }
  | { k: 'ref'; sheet?: string; a: RefPart; b?: RefPart }
  | { k: 'name'; v: string }
  | { k: 'neg'; x: Node }
  | { k: 'pct'; x: Node }
  | { k: 'bin'; op: string; l: Node; r: Node }
  | { k: 'call'; name: string; args: Node[] };

const PREC: Record<string, number> = { '=': 1, '<>': 1, '<': 1, '>': 1, '<=': 1, '>=': 1, '&': 2, '+': 3, '-': 3, '*': 4, '/': 4, '^': 5 };

export function parse(f: string): Node {
  const toks = tokenize(f);
  let p = 0;
  const peek = () => toks[p];
  const expr = (min: number): Node => {
    let left = unary();
    for (;;) {
      const t = peek();
      if (!t || t.t !== 'op' || t.v === '%') break;
      const prec = PREC[t.v];
      if (prec === undefined || prec < min) break;
      p++;
      // ^ is left-associative in spreadsheets too.
      const right = expr(prec + 1);
      left = { k: 'bin', op: t.v, l: left, r: right };
    }
    return left;
  };
  const unary = (): Node => {
    const t = peek();
    if (t?.t === 'op' && (t.v === '-' || t.v === '+')) {
      p++;
      const x = unary();
      return t.v === '-' ? { k: 'neg', x } : x;
    }
    return postfix(primary());
  };
  const postfix = (n: Node): Node => {
    while (peek()?.t === 'op' && (peek() as { v: string }).v === '%') {
      p++;
      n = { k: 'pct', x: n };
    }
    return n;
  };
  const primary = (): Node => {
    const t = toks[p++];
    if (!t) throw new ParseError('unexpected end');
    switch (t.t) {
      case 'num':
        return { k: 'num', v: t.v };
      case 'str':
        return { k: 'str', v: t.v };
      case 'bool':
        return { k: 'bool', v: t.v };
      case 'err':
        return { k: 'err', v: t.v };
      case 'ref':
        return { k: 'ref', sheet: t.sheet, a: t.a, b: t.b };
      case 'name':
        return { k: 'name', v: t.v };
      case '(': {
        const e = expr(0);
        if (toks[p++]?.t !== ')') throw new ParseError('missing )');
        return e;
      }
      case 'func': {
        if (toks[p++]?.t !== '(') throw new ParseError('missing (');
        const args: Node[] = [];
        if (peek()?.t === ')') {
          p++;
          return { k: 'call', name: t.v, args };
        }
        for (;;) {
          // An empty argument (IF(A1,,2)) counts as nothing.
          if (peek()?.t === ',' || peek()?.t === ')') args.push({ k: 'str', v: '' });
          else args.push(expr(0));
          const sep = toks[p++];
          if (sep?.t === ')') break;
          if (sep?.t !== ',') throw new ParseError('expected , or )');
        }
        return { k: 'call', name: t.v, args };
      }
      default:
        throw new ParseError('unexpected token');
    }
  };
  const tree = expr(0);
  if (p < toks.length) throw new ParseError('extra input');
  return tree;
}

const parsed = new Map<string, Node | ParseError>();
function parseCached(f: string): Node | ParseError {
  let n = parsed.get(f);
  if (!n) {
    try {
      n = parse(f);
    } catch (e) {
      n = e instanceof ParseError ? e : new ParseError(String(e));
    }
    if (parsed.size > 20_000) parsed.clear();
    parsed.set(f, n);
  }
  return n;
}

/** Whether a formula can be read (for the edit box's warning). */
export function formulaProblem(f: string): string | null {
  const n = parseCached(f);
  return n instanceof ParseError ? n.message : null;
}

// ---------- working it out ----------

const isErr = (v: unknown): v is FErr => v instanceof FErr;

export function toNum(v: FVal): number | FErr {
  if (typeof v === 'number') return v;
  if (v === null || v === '') return 0;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (isErr(v)) return v;
  const t = v.trim().replace(/,/g, '');
  if (/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?%?$/.test(t)) return t.endsWith('%') ? Number(t.slice(0, -1)) / 100 : Number(t);
  const d = parseDate(v);
  return d ? d.serial : ERR.value;
}

export function toText(v: FVal): string | FErr {
  if (isErr(v)) return v;
  if (v === null) return '';
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'number') return generalNumber(v);
  return v;
}

function toBool(v: FVal): boolean | FErr {
  if (isErr(v)) return v;
  if (typeof v === 'boolean') return v;
  if (v === null) return false;
  if (typeof v === 'number') return v !== 0;
  if (/^true$/i.test(v)) return true;
  if (/^false$/i.test(v)) return false;
  return ERR.value;
}

const rank = (v: FVal) => (typeof v === 'number' ? 0 : typeof v === 'string' ? 1 : typeof v === 'boolean' ? 2 : 3);

/** Compares like a spreadsheet: numbers < text (any case) < TRUE/FALSE; an empty cell is 0 or "". */
export function compare(a: FVal, b: FVal): number {
  if (a === null) a = typeof b === 'string' ? '' : typeof b === 'boolean' ? false : 0;
  if (b === null) b = typeof a === 'string' ? '' : typeof a === 'boolean' ? false : 0;
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (typeof a === 'number') return a - (b as number);
  if (typeof a === 'string') {
    const x = a.toLowerCase();
    const y = (b as string).toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  }
  return Number(a) - Number(b);
}

/** A COUNTIF-style test: ">=5", "<>done", "ACTIVE", "J*", or a plain value. */
export function criteria(c: FVal): (v: FVal) => boolean {
  if (typeof c === 'number' || typeof c === 'boolean') return (v) => v !== null && compare(v, c) === 0 && rank(v) === rank(c);
  if (c === null) return (v) => v === null || v === '';
  if (isErr(c)) return (v) => isErr(v) && v.code === c.code;
  const m = /^(<=|>=|<>|<|>|=)?([\s\S]*)$/.exec(c)!;
  const op = m[1] ?? '=';
  const raw = m[2];
  const n = raw.trim() !== '' && !Number.isNaN(Number(raw)) ? Number(raw) : null;
  const d = n === null ? parseDate(raw) : null;
  const num = n ?? d?.serial ?? null;
  if (op === '=' || op === '<>') {
    let test: (v: FVal) => boolean;
    if (raw === '') test = (v) => v === null || v === '';
    else if (num !== null) test = (v) => (typeof v === 'number' && v === num) || (typeof v === 'string' && v.trim() !== '' && Number(v) === num);
    else if (/[*?]/.test(raw)) {
      const re = new RegExp(
        `^${raw.replace(/~([*?])|([*?])|([.+^${}()|[\]\\])/g, (_m, lit: string, wild: string, esc: string) => (lit ? `\\${lit}` : wild ? (wild === '*' ? '[\\s\\S]*' : '.') : `\\${esc}`))}$`,
        'i',
      );
      test = (v) => typeof v === 'string' && re.test(v);
    } else {
      const lower = raw.toLowerCase();
      test = (v) => (typeof v === 'string' && v.toLowerCase() === lower) || (typeof v === 'boolean' && String(v).toUpperCase() === raw.toUpperCase());
    }
    return op === '=' ? test : (v) => !test(v);
  }
  if (num !== null)
    return (v) => {
      if (typeof v !== 'number') return false;
      const k = v - num;
      return op === '<' ? k < 0 : op === '>' ? k > 0 : op === '<=' ? k <= 0 : k >= 0;
    };
  return (v) => {
    if (typeof v !== 'string') return false;
    const k = compare(v, raw);
    return op === '<' ? k < 0 : op === '>' ? k > 0 : op === '<=' ? k <= 0 : k >= 0;
  };
}

type Arg = FVal | Range;
const isRange = (a: Arg): a is Range => !!a && typeof a === 'object' && !isErr(a);

/**
 * Works out every formula of a workbook, each at most once (until the next
 * change, which makes a new Calc). A chain of formulas thousands of cells
 * long is worked out from the top first, so it never runs out of stack.
 */
export class Calc {
  private cache: Map<number, FVal>[];
  private busy: Set<number>[];
  private names: Map<string, number>;
  private depth = 0;
  private used: number[];
  readonly today: number;
  readonly wb: Workbook;
  private now: Date;

  constructor(wb: Workbook, now = new Date()) {
    this.wb = wb;
    this.cache = wb.sheets.map(() => new Map());
    this.busy = wb.sheets.map(() => new Set());
    this.names = new Map(wb.sheets.map((s, i) => [s.name.toLowerCase(), i]));
    this.used = wb.sheets.map((s) => s.rows.length);
    this.today = todaySerial(now);
    this.now = now;
  }

  /** A cell's value: typed, or its formula worked out. */
  value(si: number, r: number, c: number): FVal {
    const cell = this.wb.sheets[si]?.rows[r]?.[c];
    if (!cell) return null;
    if (cell.e) return new FErr(cell.e);
    if (!cell.f) return cell.v;
    const key = r * MAX_COLS + c;
    const hit = this.cache[si].get(key);
    if (hit !== undefined) return hit;
    if (this.depth === 0) {
      try {
        return this.compute(si, key, cell.f, cell.v);
      } catch (e) {
        if (!(e instanceof TooDeep)) throw e;
        this.warm();
        return this.cache[si].get(key) ?? ERR.circ;
      }
    }
    return this.compute(si, key, cell.f, cell.v);
  }

  /** Every formula, top to bottom (for long chains). */
  private warm() {
    this.wb.sheets.forEach((s, si) =>
      s.rows.forEach((row, r) =>
        row?.forEach((cell, c) => {
          if (!cell?.f || this.cache[si].has(r * MAX_COLS + c)) return;
          this.depth = 0;
          try {
            this.compute(si, r * MAX_COLS + c, cell.f, cell.v);
          } catch (e) {
            if (!(e instanceof TooDeep)) throw e;
          }
        }),
      ),
    );
    this.depth = 0;
  }

  private compute(si: number, key: number, f: string, saved: FVal): FVal {
    const busy = this.busy[si];
    if (busy.has(key)) return ERR.circ;
    if (this.depth > 600) throw new TooDeep();
    busy.add(key);
    this.depth++;
    let out: FVal;
    try {
      const n = parseCached(f);
      if (n instanceof ParseError) out = ERR.name;
      else {
        const v = this.ev(n, si);
        out = isRange(v) ? this.single(v) : v;
        if (typeof out === 'number' && !Number.isFinite(out)) out = ERR.num;
      }
    } catch (e) {
      if (e instanceof Unsupported) out = saved;
      else throw e;
    } finally {
      busy.delete(key);
      this.depth--;
    }
    this.cache[si].set(key, out);
    return out;
  }

  private sheetOf(name: string | undefined, si: number): number {
    if (name === undefined) return si;
    return this.names.get(name.toLowerCase()) ?? -1;
  }

  private range(n: Extract<Node, { k: 'ref' }>, si: number): Range | FErr {
    const s = this.sheetOf(n.sheet, si);
    if (s < 0) return ERR.ref;
    const last = Math.max(this.used[s] - 1, 0);
    const b = n.b ?? n.a;
    let r1 = n.a.r ?? 0;
    let r2 = b.r ?? last;
    let c1 = n.a.c ?? 0;
    let c2 = b.c ?? MAX_COLS - 1;
    if (r1 > r2) [r1, r2] = [r2, r1];
    if (c1 > c2) [c1, c2] = [c2, c1];
    if (n.a.c === undefined) c2 = Math.min(c2, this.widest(s));
    return { si: s, r1, c1, r2, c2 };
  }

  private widest(si: number): number {
    let w = 0;
    for (const row of this.wb.sheets[si].rows) if (row && row.length > w) w = row.length;
    return Math.max(w - 1, 0);
  }

  /** A range used where one value is wanted: its only cell. */
  private single(r: Range): FVal {
    if (r.r1 === r.r2 && r.c1 === r.c2) return this.value(r.si, r.r1, r.c1);
    return ERR.value;
  }

  private ev(n: Node, si: number): Arg {
    switch (n.k) {
      case 'num':
        return n.v;
      case 'str':
        return n.v;
      case 'bool':
        return n.v;
      case 'err':
        return new FErr(n.v);
      case 'name':
        return ERR.name;
      case 'ref':
        return this.range(n, si);
      case 'neg': {
        const x = toNum(this.scalar(n.x, si));
        return isErr(x) ? x : -x;
      }
      case 'pct': {
        const x = toNum(this.scalar(n.x, si));
        return isErr(x) ? x : x / 100;
      }
      case 'bin':
        return this.binary(n.op, this.scalar(n.l, si), this.scalar(n.r, si));
      case 'call': {
        const fn = FUNCS[n.name];
        if (!fn) throw new Unsupported(n.name);
        return fn(n.args, this, si);
      }
    }
  }

  scalar(n: Node, si: number): FVal {
    const v = this.ev(n, si);
    return isRange(v) ? this.single(v) : v;
  }

  arg(n: Node, si: number): Arg {
    return this.ev(n, si);
  }

  private binary(op: string, a: FVal, b: FVal): FVal {
    if (isErr(a)) return a;
    if (isErr(b)) return b;
    if (op === '&') {
      return (toText(a) as string) + (toText(b) as string);
    }
    if (PREC[op] === 1) {
      const k = compare(a, b);
      switch (op) {
        case '=':
          return k === 0;
        case '<>':
          return k !== 0;
        case '<':
          return k < 0;
        case '>':
          return k > 0;
        case '<=':
          return k <= 0;
        default:
          return k >= 0;
      }
    }
    const x = toNum(a);
    const y = toNum(b);
    if (isErr(x)) return x;
    if (isErr(y)) return y;
    switch (op) {
      case '+':
        return x + y;
      case '-':
        return x - y;
      case '*':
        return x * y;
      case '/':
        return y === 0 ? ERR.div0 : x / y;
      case '^': {
        const p = Math.pow(x, y);
        return Number.isFinite(p) ? p : ERR.num;
      }
    }
    return ERR.value;
  }

  /** Every value in a range, row by row. */
  *cells(r: Range): Generator<FVal> {
    const rows = this.wb.sheets[r.si].rows;
    const r2 = Math.min(r.r2, rows.length - 1);
    for (let i = r.r1; i <= r2; i++) {
      const row = rows[i];
      if (!row) {
        for (let c = r.c1; c <= r.c2; c++) yield null;
        continue;
      }
      for (let c = r.c1; c <= r.c2; c++) yield row[c] ? this.value(r.si, i, c) : null;
    }
    // Rows past the end are empty. Capped in cells too, so a whole-sheet
    // range (A1:XFD1048576) can't freeze the tab yielding billions of blanks.
    const w = r.c2 - r.c1 + 1;
    for (let i = Math.max(r2 + 1, r.r1); i <= r.r2 && i < r.r1 + 1_100_000; i++) {
      if (i - r2 > 200_000 || (i - r2) * w > 2_000_000) break;
      for (let c = r.c1; c <= r.c2; c++) yield null;
    }
  }

  /** The value at (i, j) inside a range, 0-based. */
  at(r: Range, i: number, j: number): FVal {
    return this.value(r.si, r.r1 + i, r.c1 + j);
  }

  get nowSerial(): number {
    const d = this.now;
    return this.today + (d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds()) / 86400;
  }
}

// ---------- functions ----------

type Fn = (args: Node[], c: Calc, si: number) => Arg;

/** Numbers from the arguments: in ranges only real numbers count; typed-in values are converted. */
function numbers(args: Node[], c: Calc, si: number, out: number[]): FErr | null {
  for (const a of args) {
    const v = c.arg(a, si);
    if (isRange(v)) {
      for (const x of c.cells(v)) {
        if (typeof x === 'number') out.push(x);
        else if (isErr(x)) return x;
      }
    } else {
      if (v === '' && a.k === 'str' && a.v === '') continue;
      const n = toNum(v);
      if (isErr(n)) return n;
      out.push(n);
    }
  }
  return null;
}

function agg(f: (xs: number[]) => FVal): Fn {
  return (args, c, si) => {
    const xs: number[] = [];
    const e = numbers(args, c, si, xs);
    return e ?? f(xs);
  };
}

const need = (args: Node[], min: number, max = min) => {
  if (args.length < min || args.length > max) throw new FErrThrow(ERR.value);
};
class FErrThrow extends Error {
  readonly err: FErr;
  constructor(err: FErr) {
    super(err.code);
    this.err = err;
  }
}

function rangeArg(c: Calc, n: Node, si: number): Range | FErr {
  const v = c.arg(n, si);
  if (isRange(v)) return v;
  if (isErr(v)) return v;
  return ERR.value;
}

function num(c: Calc, n: Node | undefined, si: number, dflt?: number): number | FErr {
  if (!n) {
    if (dflt === undefined) return ERR.value;
    return dflt;
  }
  return toNum(c.scalar(n, si));
}

function text(c: Calc, n: Node, si: number): string | FErr {
  return toText(c.scalar(n, si));
}

function ifs(args: Node[], c: Calc, si: number, start: number): ((i: number, j: number) => boolean) | FErr {
  const tests: { r: Range; test: (v: FVal) => boolean }[] = [];
  for (let k = start; k + 1 < args.length; k += 2) {
    const r = rangeArg(c, args[k], si);
    if (isErr(r)) return r;
    tests.push({ r, test: criteria(c.scalar(args[k + 1], si)) });
  }
  return (i, j) => tests.every(({ r, test }) => test(c.at(r, i, j)));
}

function rangeSize(r: Range, c: Calc): { h: number; w: number } {
  const rows = c.wb.sheets[r.si].rows.length;
  return { h: Math.max(0, Math.min(r.r2, Math.max(rows - 1, r.r1)) - r.r1 + 1), w: r.c2 - r.c1 + 1 };
}

const roundTo = (x: number, d: number, mode: 'near' | 'up' | 'down') => {
  const f = Math.pow(10, d);
  const v = Math.abs(x) * f;
  const r = mode === 'near' ? Math.round(Number(v.toPrecision(15))) : mode === 'up' ? Math.ceil(Number(v.toPrecision(15))) : Math.floor(Number(v.toPrecision(15)));
  return (Math.sign(x) * r) / f;
};

function dateParts(v: number) {
  const d = serialToDate(v);
  return d ? { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), wd: d.getUTCDay() } : null;
}

function lookupIn(c: Calc, r: Range, x: FVal, exact: boolean, vertical: boolean): number {
  const { h, w } = rangeSize(r, c);
  const n = vertical ? h : w;
  const at = (k: number) => (vertical ? c.at(r, k, 0) : c.at(r, 0, k));
  if (exact) {
    const test = typeof x === 'string' ? criteria(x) : (v: FVal) => v !== null && compare(v, x) === 0;
    for (let k = 0; k < n; k++) if (test(at(k))) return k;
    return -1;
  }
  // Sorted lookup: the last value not above x.
  let best = -1;
  for (let k = 0; k < n; k++) {
    const v = at(k);
    if (v === null || rank(v) !== rank(x)) continue;
    if (compare(v, x) <= 0) best = k;
    else break;
  }
  return best;
}

const FUNCS: Record<string, Fn> = {
  SUM: agg((xs) => xs.reduce((a, b) => a + b, 0)),
  AVERAGE: agg((xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : ERR.div0)),
  // A loop, not Math.min(...xs): spreading a long column overflows the stack.
  MIN: agg((xs) => (xs.length ? xs.reduce((a, b) => (b < a ? b : a)) : 0)),
  MAX: agg((xs) => (xs.length ? xs.reduce((a, b) => (b > a ? b : a)) : 0)),
  PRODUCT: agg((xs) => xs.reduce((a, b) => a * b, 1)),
  MEDIAN: agg((xs) => {
    if (!xs.length) return ERR.num;
    const s = xs.slice().sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }),
  COUNT: (args, c, si) => {
    let n = 0;
    for (const a of args) {
      const v = c.arg(a, si);
      if (isRange(v)) {
        for (const x of c.cells(v)) if (typeof x === 'number') n++;
      } else if (typeof v === 'number' || (typeof v === 'string' && v !== '' && !isErr(toNum(v)))) n++;
    }
    return n;
  },
  COUNTA: (args, c, si) => {
    let n = 0;
    for (const a of args) {
      const v = c.arg(a, si);
      if (isRange(v)) {
        for (const x of c.cells(v)) if (x !== null) n++;
      } else if (!(a.k === 'str' && a.v === '')) n++;
    }
    return n;
  },
  COUNTBLANK: (args, c, si) => {
    need(args, 1);
    const r = rangeArg(c, args[0], si);
    if (isErr(r)) return r;
    let n = 0;
    for (const x of c.cells(r)) if (x === null || x === '') n++;
    return n;
  },
  COUNTIF: (args, c, si) => {
    need(args, 2);
    const r = rangeArg(c, args[0], si);
    if (isErr(r)) return r;
    const test = criteria(c.scalar(args[1], si));
    let n = 0;
    for (const x of c.cells(r)) if (test(x)) n++;
    return n;
  },
  COUNTIFS: (args, c, si) => {
    if (args.length < 2 || args.length % 2) return ERR.value;
    const first = rangeArg(c, args[0], si);
    if (isErr(first)) return first;
    const ok = ifs(args, c, si, 0);
    if (isErr(ok)) return ok;
    const { h, w } = rangeSize(first, c);
    let n = 0;
    for (let i = 0; i < h; i++) for (let j = 0; j < w; j++) if (ok(i, j)) n++;
    return n;
  },
  SUMIF: (args, c, si) => {
    need(args, 2, 3);
    const r = rangeArg(c, args[0], si);
    if (isErr(r)) return r;
    const sr = args[2] ? rangeArg(c, args[2], si) : r;
    if (isErr(sr)) return sr;
    const test = criteria(c.scalar(args[1], si));
    const { h, w } = rangeSize(r, c);
    let s = 0;
    for (let i = 0; i < h; i++)
      for (let j = 0; j < w; j++)
        if (test(c.at(r, i, j))) {
          const v = c.at(sr, i, j);
          if (typeof v === 'number') s += v;
        }
    return s;
  },
  SUMIFS: (args, c, si) => {
    if (args.length < 3 || args.length % 2 === 0) return ERR.value;
    const sr = rangeArg(c, args[0], si);
    if (isErr(sr)) return sr;
    const ok = ifs(args, c, si, 1);
    if (isErr(ok)) return ok;
    const { h, w } = rangeSize(sr, c);
    let s = 0;
    for (let i = 0; i < h; i++)
      for (let j = 0; j < w; j++)
        if (ok(i, j)) {
          const v = c.at(sr, i, j);
          if (typeof v === 'number') s += v;
        }
    return s;
  },
  AVERAGEIF: (args, c, si) => {
    need(args, 2, 3);
    const r = rangeArg(c, args[0], si);
    if (isErr(r)) return r;
    const sr = args[2] ? rangeArg(c, args[2], si) : r;
    if (isErr(sr)) return sr;
    const test = criteria(c.scalar(args[1], si));
    const { h, w } = rangeSize(r, c);
    let s = 0;
    let n = 0;
    for (let i = 0; i < h; i++)
      for (let j = 0; j < w; j++)
        if (test(c.at(r, i, j))) {
          const v = c.at(sr, i, j);
          if (typeof v === 'number') {
            s += v;
            n++;
          }
        }
    return n ? s / n : ERR.div0;
  },
  AVERAGEIFS: (args, c, si) => {
    if (args.length < 3 || args.length % 2 === 0) return ERR.value;
    const sr = rangeArg(c, args[0], si);
    if (isErr(sr)) return sr;
    const ok = ifs(args, c, si, 1);
    if (isErr(ok)) return ok;
    const { h, w } = rangeSize(sr, c);
    let s = 0;
    let n = 0;
    for (let i = 0; i < h; i++)
      for (let j = 0; j < w; j++)
        if (ok(i, j)) {
          const v = c.at(sr, i, j);
          if (typeof v === 'number') {
            s += v;
            n++;
          }
        }
    return n ? s / n : ERR.div0;
  },
  SUMPRODUCT: (args, c, si) => {
    const rs: Range[] = [];
    for (const a of args) {
      const r = rangeArg(c, a, si);
      if (isErr(r)) return r;
      rs.push(r);
    }
    if (!rs.length) return ERR.value;
    const { h, w } = rangeSize(rs[0], c);
    let s = 0;
    for (let i = 0; i < h; i++)
      for (let j = 0; j < w; j++) {
        let p = 1;
        for (const r of rs) {
          const v = c.at(r, i, j);
          p *= typeof v === 'number' ? v : typeof v === 'boolean' ? Number(v) : 0;
        }
        s += p;
      }
    return s;
  },
  LARGE: (args, c, si) => {
    need(args, 2);
    const xs: number[] = [];
    const e = numbers([args[0]], c, si, xs);
    if (e) return e;
    const k = num(c, args[1], si);
    if (isErr(k)) return k;
    xs.sort((a, b) => b - a);
    return k >= 1 && k <= xs.length ? xs[Math.ceil(k) - 1] : ERR.num;
  },
  SMALL: (args, c, si) => {
    need(args, 2);
    const xs: number[] = [];
    const e = numbers([args[0]], c, si, xs);
    if (e) return e;
    const k = num(c, args[1], si);
    if (isErr(k)) return k;
    xs.sort((a, b) => a - b);
    return k >= 1 && k <= xs.length ? xs[Math.ceil(k) - 1] : ERR.num;
  },
  IF: (args, c, si) => {
    need(args, 1, 3);
    const t = toBool(c.scalar(args[0], si));
    if (isErr(t)) return t;
    if (t) return args[1] ? c.arg(args[1], si) : true;
    return args[2] ? c.arg(args[2], si) : false;
  },
  IFS: (args, c, si) => {
    if (args.length < 2 || args.length % 2) return ERR.value;
    for (let k = 0; k < args.length; k += 2) {
      const t = toBool(c.scalar(args[k], si));
      if (isErr(t)) return t;
      if (t) return c.arg(args[k + 1], si);
    }
    return ERR.na;
  },
  IFERROR: (args, c, si) => {
    need(args, 2);
    const v = c.scalar(args[0], si);
    return isErr(v) ? c.arg(args[1], si) : v;
  },
  IFNA: (args, c, si) => {
    need(args, 2);
    const v = c.scalar(args[0], si);
    return isErr(v) && v.code === '#N/A' ? c.arg(args[1], si) : v;
  },
  AND: (args, c, si) => logic(args, c, si, (xs) => xs.every(Boolean)),
  OR: (args, c, si) => logic(args, c, si, (xs) => xs.some(Boolean)),
  XOR: (args, c, si) => logic(args, c, si, (xs) => xs.filter(Boolean).length % 2 === 1),
  NOT: (args, c, si) => {
    need(args, 1);
    const b = toBool(c.scalar(args[0], si));
    return isErr(b) ? b : !b;
  },
  TRUE: () => true,
  FALSE: () => false,
  NA: () => ERR.na,
  ROUND: (args, c, si) => round(args, c, si, 'near'),
  ROUNDUP: (args, c, si) => round(args, c, si, 'up'),
  ROUNDDOWN: (args, c, si) => round(args, c, si, 'down'),
  INT: math1(Math.floor),
  ABS: math1(Math.abs),
  SQRT: math1((x) => (x < 0 ? ERR.num : Math.sqrt(x))),
  SIGN: math1(Math.sign),
  MOD: (args, c, si) => {
    need(args, 2);
    const a = num(c, args[0], si);
    const b = num(c, args[1], si);
    if (isErr(a)) return a;
    if (isErr(b)) return b;
    if (b === 0) return ERR.div0;
    return a - b * Math.floor(a / b);
  },
  POWER: (args, c, si) => {
    need(args, 2);
    const a = num(c, args[0], si);
    const b = num(c, args[1], si);
    if (isErr(a)) return a;
    if (isErr(b)) return b;
    const p = Math.pow(a, b);
    return Number.isFinite(p) ? p : ERR.num;
  },
  LEN: str1((s) => s.length),
  UPPER: str1((s) => s.toUpperCase()),
  LOWER: str1((s) => s.toLowerCase()),
  TRIM: str1((s) => s.replace(/ +/g, ' ').trim()),
  PROPER: str1((s) => s.toLowerCase().replace(/(^|[^\p{L}])(\p{L})/gu, (_m, a: string, b: string) => a + b.toUpperCase())),
  LEFT: (args, c, si) => {
    need(args, 1, 2);
    const s = text(c, args[0], si);
    const n = num(c, args[1], si, 1);
    if (isErr(s)) return s;
    if (isErr(n)) return n;
    return n < 0 ? ERR.value : s.slice(0, n);
  },
  RIGHT: (args, c, si) => {
    need(args, 1, 2);
    const s = text(c, args[0], si);
    const n = num(c, args[1], si, 1);
    if (isErr(s)) return s;
    if (isErr(n)) return n;
    return n < 0 ? ERR.value : n === 0 ? '' : s.slice(-n);
  },
  MID: (args, c, si) => {
    need(args, 3);
    const s = text(c, args[0], si);
    const a = num(c, args[1], si);
    const n = num(c, args[2], si);
    if (isErr(s)) return s;
    if (isErr(a)) return a;
    if (isErr(n)) return n;
    return a < 1 || n < 0 ? ERR.value : s.slice(a - 1, a - 1 + n);
  },
  CONCAT: (args, c, si) => join(args, c, si, ''),
  CONCATENATE: (args, c, si) => join(args, c, si, ''),
  TEXTJOIN: (args, c, si) => {
    if (args.length < 3) return ERR.value;
    const d = text(c, args[0], si);
    const skip = toBool(c.scalar(args[1], si));
    if (isErr(d)) return d;
    if (isErr(skip)) return skip;
    return join(args.slice(2), c, si, d, skip);
  },
  SUBSTITUTE: (args, c, si) => {
    need(args, 3, 4);
    const s = text(c, args[0], si);
    const a = text(c, args[1], si);
    const b = text(c, args[2], si);
    if (isErr(s)) return s;
    if (isErr(a)) return a;
    if (isErr(b)) return b;
    if (!a) return s;
    if (args[3]) {
      const k = num(c, args[3], si);
      if (isErr(k)) return k;
      let idx = -1;
      for (let i = 0; i < k; i++) {
        idx = s.indexOf(a, idx + 1);
        if (idx < 0) return s;
      }
      return s.slice(0, idx) + b + s.slice(idx + a.length);
    }
    return s.split(a).join(b);
  },
  FIND: (args, c, si) => find(args, c, si, true),
  SEARCH: (args, c, si) => find(args, c, si, false),
  REPT: (args, c, si) => {
    need(args, 2);
    const s = text(c, args[0], si);
    const n = num(c, args[1], si);
    if (isErr(s)) return s;
    if (isErr(n)) return n;
    return n < 0 || s.length * n > 32767 ? ERR.value : s.repeat(Math.floor(n));
  },
  EXACT: (args, c, si) => {
    need(args, 2);
    const a = text(c, args[0], si);
    const b = text(c, args[1], si);
    if (isErr(a)) return a;
    if (isErr(b)) return b;
    return a === b;
  },
  VALUE: (args, c, si) => {
    need(args, 1);
    return toNum(c.scalar(args[0], si));
  },
  TEXT: (args, c, si) => {
    need(args, 2);
    const v = c.scalar(args[0], si);
    const z = text(c, args[1], si);
    if (isErr(v)) return v;
    if (isErr(z)) return z;
    const n = typeof v === 'string' ? toNum(v) : v;
    return isErr(n) ? (v as string) : formatValue(n, z);
  },
  TODAY: (_a, c) => c.today,
  NOW: (_a, c) => c.nowSerial,
  DATE: (args, c, si) => {
    need(args, 3);
    const y = num(c, args[0], si);
    const m = num(c, args[1], si);
    const d = num(c, args[2], si);
    if (isErr(y)) return y;
    if (isErr(m)) return m;
    if (isErr(d)) return d;
    const yy = y < 1900 ? y + 1900 : y;
    const dt = new Date(Date.UTC(Math.trunc(yy), Math.trunc(m) - 1, Math.trunc(d)));
    return dateToSerial(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
  },
  YEAR: datePart((p) => p.y),
  MONTH: datePart((p) => p.m),
  DAY: datePart((p) => p.d),
  WEEKDAY: (args, c, si) => {
    need(args, 1, 2);
    const v = num(c, args[0], si);
    const t = num(c, args[1], si, 1);
    if (isErr(v)) return v;
    if (isErr(t)) return t;
    const p = dateParts(v);
    if (!p) return ERR.num;
    if (t === 2) return ((p.wd + 6) % 7) + 1;
    if (t === 3) return (p.wd + 6) % 7;
    return p.wd + 1;
  },
  EDATE: (args, c, si) => {
    need(args, 2);
    const v = num(c, args[0], si);
    const m = num(c, args[1], si);
    if (isErr(v)) return v;
    if (isErr(m)) return m;
    const p = dateParts(v);
    if (!p) return ERR.num;
    const target = new Date(Date.UTC(p.y, p.m - 1 + Math.trunc(m), 1));
    const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
    return dateToSerial(target.getUTCFullYear(), target.getUTCMonth() + 1, Math.min(p.d, last));
  },
  EOMONTH: (args, c, si) => {
    need(args, 2);
    const v = num(c, args[0], si);
    const m = num(c, args[1], si);
    if (isErr(v)) return v;
    if (isErr(m)) return m;
    const p = dateParts(v);
    if (!p) return ERR.num;
    const end = new Date(Date.UTC(p.y, p.m + Math.trunc(m), 0));
    return dateToSerial(end.getUTCFullYear(), end.getUTCMonth() + 1, end.getUTCDate());
  },
  DAYS: (args, c, si) => {
    need(args, 2);
    const a = num(c, args[0], si);
    const b = num(c, args[1], si);
    if (isErr(a)) return a;
    if (isErr(b)) return b;
    return Math.floor(a) - Math.floor(b);
  },
  DATEDIF: (args, c, si) => {
    need(args, 3);
    const a = num(c, args[0], si);
    const b = num(c, args[1], si);
    const u = text(c, args[2], si);
    if (isErr(a)) return a;
    if (isErr(b)) return b;
    if (isErr(u)) return u;
    if (b < a) return ERR.num;
    const p = dateParts(a);
    const q = dateParts(b);
    if (!p || !q) return ERR.num;
    let months = (q.y - p.y) * 12 + (q.m - p.m);
    if (q.d < p.d) months--;
    switch (u.toUpperCase()) {
      case 'D':
        return Math.floor(b) - Math.floor(a);
      case 'M':
        return months;
      case 'Y':
        return Math.floor(months / 12);
      case 'YM':
        return months % 12;
      case 'MD': {
        const k = q.d - p.d;
        return k >= 0 ? k : new Date(Date.UTC(q.y, q.m - 1, 0)).getUTCDate() - p.d + q.d;
      }
      default:
        return ERR.num;
    }
  },
  ISBLANK: is((v) => v === null),
  ISNUMBER: is((v) => typeof v === 'number'),
  ISTEXT: is((v) => typeof v === 'string'),
  ISLOGICAL: is((v) => typeof v === 'boolean'),
  ISERROR: is((v) => isErr(v)),
  ISNA: is((v) => isErr(v) && v.code === '#N/A'),
  VLOOKUP: (args, c, si) => vhlookup(args, c, si, true),
  HLOOKUP: (args, c, si) => vhlookup(args, c, si, false),
  INDEX: (args, c, si) => {
    need(args, 2, 3);
    const r = rangeArg(c, args[0], si);
    if (isErr(r)) return r;
    const i = num(c, args[1], si);
    const j = num(c, args[2], si, 1);
    if (isErr(i)) return i;
    if (isErr(j)) return j;
    const { h, w } = rangeSize(r, c);
    let row = Math.trunc(i);
    let col = Math.trunc(j);
    // A single row: the one number picks the column.
    if (args.length === 2 && r.r1 === r.r2) [row, col] = [1, row];
    if (row < 1 || col < 1 || col > w || (row > h && r.r1 + row - 1 > r.r2)) return ERR.ref;
    return c.at(r, row - 1, col - 1);
  },
  MATCH: (args, c, si) => {
    need(args, 2, 3);
    const x = c.scalar(args[0], si);
    const r = rangeArg(c, args[1], si);
    const t = num(c, args[2], si, 1);
    if (isErr(x)) return x;
    if (isErr(r)) return r;
    if (isErr(t)) return t;
    const vertical = r.c1 === r.c2;
    const k = lookupIn(c, r, x, t === 0, vertical);
    return k < 0 ? ERR.na : k + 1;
  },
  XLOOKUP: (args, c, si) => {
    need(args, 3, 4);
    const x = c.scalar(args[0], si);
    const lr = rangeArg(c, args[1], si);
    const rr = rangeArg(c, args[2], si);
    if (isErr(x)) return x;
    if (isErr(lr)) return lr;
    if (isErr(rr)) return rr;
    const vertical = lr.c1 === lr.c2;
    const k = lookupIn(c, lr, x, true, vertical);
    if (k < 0) return args[3] ? c.arg(args[3], si) : ERR.na;
    return vertical ? c.at(rr, k, 0) : c.at(rr, 0, k);
  },
};

function logic(args: Node[], c: Calc, si: number, f: (xs: boolean[]) => boolean): FVal {
  const xs: boolean[] = [];
  for (const a of args) {
    const v = c.arg(a, si);
    if (isRange(v)) {
      for (const x of c.cells(v)) {
        if (isErr(x)) return x;
        if (typeof x === 'boolean') xs.push(x);
        else if (typeof x === 'number') xs.push(x !== 0);
      }
    } else {
      const b = toBool(v);
      if (isErr(b)) return b;
      xs.push(b);
    }
  }
  return xs.length ? f(xs) : ERR.value;
}

function round(args: Node[], c: Calc, si: number, mode: 'near' | 'up' | 'down'): FVal {
  need(args, 1, 2);
  const x = num(c, args[0], si);
  const d = num(c, args[1], si, 0);
  if (isErr(x)) return x;
  if (isErr(d)) return d;
  return roundTo(x, Math.trunc(d), mode);
}

function math1(f: (x: number) => number | FErr): Fn {
  return (args, c, si) => {
    need(args, 1);
    const x = num(c, args[0], si);
    return isErr(x) ? x : f(x);
  };
}

function str1(f: (s: string) => FVal): Fn {
  return (args, c, si) => {
    need(args, 1);
    const s = text(c, args[0], si);
    return isErr(s) ? s : f(s);
  };
}

function datePart(f: (p: NonNullable<ReturnType<typeof dateParts>>) => number): Fn {
  return (args, c, si) => {
    need(args, 1);
    const v = num(c, args[0], si);
    if (isErr(v)) return v;
    const p = dateParts(v);
    return p ? f(p) : ERR.num;
  };
}

function is(f: (v: FVal) => boolean): Fn {
  return (args, c, si) => {
    need(args, 1);
    return f(c.scalar(args[0], si));
  };
}

function join(args: Node[], c: Calc, si: number, d: string, skipEmpty = false): FVal {
  const parts: string[] = [];
  for (const a of args) {
    const v = c.arg(a, si);
    const vals = isRange(v) ? [...c.cells(v)] : [v];
    for (const x of vals) {
      const s = toText(x);
      if (isErr(s)) return s;
      if (skipEmpty && s === '') continue;
      parts.push(s);
    }
  }
  const out = parts.join(d);
  return out.length > 32767 ? ERR.value : out;
}

function find(args: Node[], c: Calc, si: number, cased: boolean): FVal {
  need(args, 2, 3);
  const what = text(c, args[0], si);
  const inside = text(c, args[1], si);
  const start = num(c, args[2], si, 1);
  if (isErr(what)) return what;
  if (isErr(inside)) return inside;
  if (isErr(start)) return start;
  const k = cased ? inside.indexOf(what, start - 1) : inside.toLowerCase().indexOf(what.toLowerCase(), start - 1);
  return k < 0 ? ERR.value : k + 1;
}

function vhlookup(args: Node[], c: Calc, si: number, vertical: boolean): FVal {
  need(args, 3, 4);
  const x = c.scalar(args[0], si);
  const r = rangeArg(c, args[1], si);
  const k = num(c, args[2], si);
  if (isErr(x)) return x;
  if (isErr(r)) return r;
  if (isErr(k)) return k;
  let approx = true;
  if (args[3]) {
    const b = toBool(c.scalar(args[3], si));
    if (isErr(b)) return b;
    approx = b;
  }
  const { h, w } = rangeSize(r, c);
  if (k < 1 || k > (vertical ? w : h)) return ERR.ref;
  const key: Range = vertical ? { ...r, c2: r.c1 } : { ...r, r2: r.r1 };
  const i = lookupIn(c, key, x, !approx, vertical);
  if (i < 0) return ERR.na;
  return vertical ? c.at(r, i, Math.trunc(k) - 1) : c.at(r, Math.trunc(k) - 1, i);
}

// Errors thrown deep inside a function (wrong number of arguments) become the cell's value.
for (const [name, fn] of Object.entries(FUNCS)) {
  FUNCS[name] = (args, c, si) => {
    try {
      return fn(args, c, si);
    } catch (e) {
      if (e instanceof FErrThrow) return e.err;
      throw e;
    }
  };
}

/** The functions formulas can use. */
export const FUNCTION_NAMES = Object.keys(FUNCS).sort();

// ---------- rewriting references ----------

/** A sheet name as formulas write it: quoted when it has spaces or odd characters. */
export function quoteSheet(name: string): string {
  return /^[A-Za-z_\u00c0-\uffff][\w.\u00c0-\uffff]*$/.test(name) && !/^[A-Za-z]{1,3}\d+$/.test(name) && !/^(TRUE|FALSE)$/i.test(name) ? name : `'${name.replace(/'/g, "''")}'`;
}

function partText(p: RefPart): string {
  return `${p.c !== undefined ? `${p.absC ? '$' : ''}${colName(p.c)}` : ''}${p.r !== undefined ? `${p.absR ? '$' : ''}${p.r + 1}` : ''}`;
}

function refText(sheet: string | undefined, a: RefPart, b?: RefPart): string {
  return `${sheet !== undefined ? `${quoteSheet(sheet)}!` : ''}${partText(a)}${b ? `:${partText(b)}` : ''}`;
}

/** Rewrites each reference with `fn` (null = leave it, '#REF!' = it's gone). */
function rewrite(f: string, fn: (t: Extract<Tok, { t: 'ref' }>) => string | null): string {
  let toks: Tok[];
  try {
    toks = tokenize(f);
  } catch {
    return f;
  }
  let out = f;
  for (let k = toks.length - 1; k >= 0; k--) {
    const t = toks[k];
    if (t.t !== 'ref') continue;
    const s = fn(t);
    if (s !== null) out = out.slice(0, t.s) + s + out.slice(t.e);
  }
  return out;
}

/**
 * After inserting (n > 0) or deleting (n < 0) rows or columns at `at` on
 * sheet `target`: references into it are moved to follow their cells, and
 * references to deleted cells become #REF!. `own`: the formula is on that
 * sheet (so references without a sheet name point there).
 */
export function shiftRefs(f: string, target: string, own: boolean, axis: 'row' | 'col', at: number, n: number): string {
  const key = axis === 'row' ? 'r' : 'c';
  const gone = n < 0 ? [at, at - n] : null;
  const move = (i: number) => (n > 0 ? (i >= at ? i + n : i) : i >= at - n ? i + n : i);
  const inGone = (i: number) => !!gone && i >= gone[0] && i < gone[1];
  return rewrite(f, (t) => {
    const hits = t.sheet === undefined ? own : t.sheet.toLowerCase() === target.toLowerCase();
    if (!hits) return null;
    const a = t.a[key];
    if (a === undefined) return null;
    if (!t.b) {
      if (inGone(a)) return '#REF!';
      const na = move(a);
      return na === a ? null : refText(t.sheet, { ...t.a, [key]: na });
    }
    const b = t.b[key]!;
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    let nlo = inGone(lo) ? at : move(lo);
    let nhi = inGone(hi) ? at - 1 : move(hi);
    if (gone && inGone(lo) && inGone(hi)) return '#REF!';
    if (nhi < nlo) return '#REF!';
    if (a > b) [nlo, nhi] = [nhi, nlo];
    if (nlo === a && nhi === b) return null;
    return refText(t.sheet, { ...t.a, [key]: nlo }, { ...t.b, [key]: nhi });
  });
}

/** A formula copied (dr, dc) away: relative references move with it. */
export function moveFormula(f: string, dr: number, dc: number): string {
  if (!dr && !dc) return f;
  const mv = (p: RefPart): RefPart | null => {
    const q = { ...p };
    if (q.r !== undefined && !q.absR) q.r += dr;
    if (q.c !== undefined && !q.absC) q.c += dc;
    if ((q.r !== undefined && (q.r < 0 || q.r >= MAX_ROWS)) || (q.c !== undefined && (q.c < 0 || q.c >= MAX_COLS))) return null;
    return q;
  };
  return rewrite(f, (t) => {
    const a = mv(t.a);
    const b = t.b ? mv(t.b) : undefined;
    if (!a || b === null) return '#REF!';
    return refText(t.sheet, a, b);
  });
}

/** References to sheet `from` now name sheet `to`. */
export function renameSheetRefs(f: string, from: string, to: string): string {
  if (!f.includes('!')) return f;
  return rewrite(f, (t) => (t.sheet !== undefined && t.sheet.toLowerCase() === from.toLowerCase() ? refText(to, t.a, t.b) : null));
}

/** The references in a formula (to colour them while editing). */
export function refsIn(f: string): { s: number; e: number; sheet?: string; r1: number; c1: number; r2: number; c2: number }[] {
  let toks: Tok[];
  try {
    toks = tokenize(f);
  } catch {
    return [];
  }
  return toks
    .filter((t): t is Extract<Tok, { t: 'ref' }> => t.t === 'ref')
    .map((t) => {
      const b = t.b ?? t.a;
      return { s: t.s, e: t.e, sheet: t.sheet, r1: t.a.r ?? 0, c1: t.a.c ?? 0, r2: b.r ?? MAX_ROWS - 1, c2: b.c ?? MAX_COLS - 1 };
    });
}

/** Whether a formula's top call gives a date (so a fresh cell gets a date format). */
export function givesDate(f: string): boolean {
  return /^\s*(TODAY|NOW|DATE|EDATE|EOMONTH)\s*\(/i.test(f);
}
