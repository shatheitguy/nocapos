// Sheets: number and date display. Spreadsheet files keep dates as day
// numbers ("serials", day 1 = 1 Jan 1900) with a format code such as
// "dd/mm/yyyy"; this turns a value and its code into the text a cell shows.
// Pure (no DOM), so it is tested on its own. A value that can't be shown in
// its format (a date number far out of range, say) is shown as it is.

const DAY_MS = 86_400_000;
/** Day 0 of the 1900 system, as the files count it (with its leap-year quirk). */
const EPOCH = Date.UTC(1899, 11, 30);
/** The last day a file can hold: 31 Dec 9999. */
export const MAX_SERIAL = 2_958_465;

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** A day number → a UTC date (null when it isn't a real day). */
export function serialToDate(serial: number): Date | null {
  if (!Number.isFinite(serial) || serial < 0 || serial > MAX_SERIAL + 1) return null;
  return new Date(EPOCH + Math.round(serial * DAY_MS));
}

/** Year, month (1-12), day → day number. */
export function dateToSerial(y: number, m: number, d: number): number {
  return Math.round((Date.UTC(y, m - 1, d) - EPOCH) / DAY_MS);
}

/** Today as a day number, in the local time zone. */
export function todaySerial(now = new Date()): number {
  return dateToSerial(now.getFullYear(), now.getMonth() + 1, now.getDate());
}

/** The format code with its quoted text, escapes and [colours] taken out. */
function bare(z: string): string {
  return z.replace(/"[^"]*"/g, '').replace(/\\./g, '').replace(/\[[^\]]*\]/g, '').replace(/_.|\*./g, '');
}

const dateCache = new Map<string, boolean>();
/** Whether a format code shows a date or a time. */
export function isDateFormat(z: string | undefined): boolean {
  if (!z || z === 'General' || z === '@') return false;
  let hit = dateCache.get(z);
  if (hit === undefined) {
    hit = /[dmyhs]/i.test(bare(z).split(';')[0]) && !/^[#0.,%\s]*$/.test(bare(z));
    if (dateCache.size > 500) dateCache.clear();
    dateCache.set(z, hit);
  }
  return hit;
}

/** "0.##########": at most 10 significant digits, no trailing zeros, like a fresh cell. */
export function generalNumber(n: number): string {
  if (!Number.isFinite(n)) return n > 0 ? '#NUM!' : n < 0 ? '-#NUM!' : '#NUM!';
  if (Number.isInteger(n) && Math.abs(n) < 1e15) return String(n);
  const abs = Math.abs(n);
  if (abs !== 0 && (abs < 1e-9 || abs >= 1e15)) return n.toExponential(5).replace(/\.?0+e/, 'E').replace('E+', 'E+');
  return String(Number(n.toPrecision(10))).replace(/e\+?/, 'E+');
}

function pad(n: number, w: number) {
  return String(n).padStart(w, '0');
}

function formatDate(serial: number, code: string): string | null {
  const d = serialToDate(serial);
  if (!d) return null;
  const y = d.getUTCFullYear();
  const mo = d.getUTCMonth();
  const day = d.getUTCDate();
  const wd = d.getUTCDay();
  const frac = serial - Math.floor(serial);
  const secs = Math.round(frac * 86400) % 86400;
  let hh = Math.floor(secs / 3600);
  const mi = Math.floor((secs % 3600) / 60);
  const ss = secs % 60;
  const ampm = /am\/pm|a\/p/i.test(code);
  const pm = hh >= 12;
  if (ampm) hh = hh % 12 || 12;
  // Tokens, longest first; an "m" right after an hour or before a second is minutes.
  const re = /"([^"]*)"|\\(.)|\[[^\]]*\]|(yyyy|yy|y|mmmmm|mmmm|mmm|mm|m|dddd|ddd|dd|d|hh|h|ss|s|am\/pm|a\/p|\.0+)/gi;
  const parts: { tok: string; text?: string }[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code))) {
    if (m.index > last) parts.push({ tok: '', text: code.slice(last, m.index) });
    if (m[1] !== undefined) parts.push({ tok: '', text: m[1] });
    else if (m[2] !== undefined) parts.push({ tok: '', text: m[2] });
    else if (m[3] !== undefined) parts.push({ tok: m[3] });
    last = re.lastIndex;
  }
  if (last < code.length) parts.push({ tok: '', text: code.slice(last) });
  const isMin = (i: number) => {
    for (let j = i - 1; j >= 0; j--) {
      const t = parts[j].tok.toLowerCase();
      if (!t) continue;
      if (t.startsWith('h')) return true;
      break;
    }
    for (let j = i + 1; j < parts.length; j++) {
      const t = parts[j].tok.toLowerCase();
      if (!t) continue;
      if (t.startsWith('s')) return true;
      break;
    }
    return false;
  };
  return parts
    .map((p, i) => {
      if (!p.tok) return (p.text ?? '').replace(/[_*]./g, '');
      const t = p.tok.toLowerCase();
      switch (t) {
        case 'yyyy':
        case 'y':
          return String(y);
        case 'yy':
          return pad(y % 100, 2);
        case 'mmmmm':
          return MONTHS[mo][0];
        case 'mmmm':
          return MONTHS[mo];
        case 'mmm':
          return MONTHS[mo].slice(0, 3);
        case 'mm':
          return isMin(i) ? pad(mi, 2) : pad(mo + 1, 2);
        case 'm':
          return isMin(i) ? String(mi) : String(mo + 1);
        case 'dddd':
          return DAYS[wd];
        case 'ddd':
          return DAYS[wd].slice(0, 3);
        case 'dd':
          return pad(day, 2);
        case 'd':
          return String(day);
        case 'hh':
          return pad(hh, 2);
        case 'h':
          return String(hh);
        case 'ss':
          return pad(ss, 2);
        case 's':
          return String(ss);
        case 'am/pm':
          return pm ? 'PM' : 'AM';
        case 'a/p':
          return pm ? 'P' : 'A';
        default:
          return t.startsWith('.') ? '' : p.tok;
      }
    })
    .join('');
}

function formatNumber(n: number, code: string): string {
  // Sections: positive;negative;zero;text.
  const sections = code.split(';');
  let sec = sections[0];
  let neg = false;
  if (n < 0 && sections.length > 1 && sections[1]) {
    sec = sections[1];
    n = -n;
  } else if (n === 0 && sections.length > 2 && sections[2]) {
    sec = sections[2];
  } else if (n < 0) {
    neg = true;
    n = -n;
  }
  if (/^general$/i.test(bare(sec).trim())) return (neg ? '-' : '') + generalNumber(n);
  // Literal text around the number part.
  const lit = (s: string) => s.replace(/"([^"]*)"/g, '$1').replace(/\\(.)/g, '$1').replace(/\[[^\]]*\]/g, '').replace(/_.|\*./g, '');
  const m = /[#0?][#0?,]*(\.[#0?]*)?/.exec(sec.replace(/"[^"]*"/g, (q) => ' '.repeat(q.length)));
  if (!m) return lit(sec) || (neg ? '-' : '') + generalNumber(n);
  const before = lit(sec.slice(0, m.index));
  const after = lit(sec.slice(m.index + m[0].length));
  const pct = (sec.match(/%/g) ?? []).length;
  if (pct) n *= 100 ** pct;
  const numPart = m[0];
  const decPart = numPart.includes('.') ? numPart.slice(numPart.indexOf('.') + 1) : '';
  const minDec = (decPart.match(/0/g) ?? []).length;
  const maxDec = decPart.length;
  const grouped = numPart.split('.')[0].includes(',');
  // Trailing commas scale by 1000.
  const scale = /,+$/.exec(numPart.split('.')[0])?.[0].length ?? 0;
  if (scale) n /= 1000 ** scale;
  let s = n.toFixed(maxDec);
  if (maxDec > minDec) s = s.replace(new RegExp(`0{1,${maxDec - minDec}}$`), '').replace(/\.$/, '');
  let [int, dec] = s.split('.');
  const minInt = (numPart.split('.')[0].match(/0/g) ?? []).length;
  if (int === '0' && minInt === 0) int = '';
  int = int.padStart(minInt, '0');
  if (grouped) int = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const body = dec ? `${int}.${dec}` : int || (maxDec ? '0' : '0');
  return `${neg ? '-' : ''}${before}${body}${after}`;
}

/**
 * The text a cell shows for a value and its format code. Anything a format
 * can't show (a broken date number, a broken code) comes out as the plain
 * value instead of failing.
 */
export function formatValue(v: number | string | boolean | null | undefined, z?: string): string {
  if (v == null) return '';
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'string') return v;
  if (!z || z === 'General') return generalNumber(v);
  if (z === '@') return generalNumber(v);
  try {
    if (isDateFormat(z)) return formatDate(v, z.split(';')[0]) ?? generalNumber(v);
    return formatNumber(v, z);
  } catch {
    return generalNumber(v);
  }
}

/** A sensible text form of a day number for editing ("dd/mm/yyyy", plus the time if it has one). */
export function editDate(serial: number, z?: string): string | null {
  const d = serialToDate(serial);
  if (!d) return null;
  const date = `${pad(d.getUTCDate(), 2)}/${pad(d.getUTCMonth() + 1, 2)}/${d.getUTCFullYear()}`;
  const frac = serial - Math.floor(serial);
  if (!frac) return z && /^[^dmy]*h/i.test(bare(z)) ? '00:00' : date;
  const secs = Math.round(frac * 86400);
  const time = `${pad(Math.floor(secs / 3600) % 24, 2)}:${pad(Math.floor((secs % 3600) / 60), 2)}`;
  return Math.floor(serial) === 0 ? time : `${date} ${time}`;
}

const MON3 = MONTHS.map((m) => m.slice(0, 3).toLowerCase());

/**
 * Reads a date typed into a cell: 2025-03-31, 31/03/2025, 31-03-25,
 * 31 Mar 2025, 31-Mar-2025, optionally with a time (14:30). Day first, the
 * way most of the world writes it. Null when it isn't a date.
 */
export function parseDate(text: string): { serial: number; time: boolean } | null {
  const s = text.trim();
  let m = /^(.*?)(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?)?$/i.exec(s);
  if (!m) return null;
  const datePart = m[1];
  let time = 0;
  const hasTime = m[2] !== undefined;
  if (hasTime) {
    let h = Number(m[2]);
    const mi = Number(m[3]);
    const se = Number(m[4] ?? 0);
    if (m[5]) h = (h % 12) + (m[5].toLowerCase() === 'pm' ? 12 : 0);
    if (h > 23 || mi > 59 || se > 59) return null;
    time = (h * 3600 + mi * 60 + se) / 86400;
  }
  if (!datePart && hasTime) return { serial: time, time: true };
  let y: number;
  let mo: number;
  let d: number;
  if ((m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(datePart))) {
    [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  } else if ((m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/.exec(datePart))) {
    [d, mo, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
  } else if ((m = /^(\d{1,2})[-\s/]([a-z]{3,9})\.?[-\s/,]+(\d{2}|\d{4})$/i.exec(datePart))) {
    const idx = MON3.indexOf(m[2].slice(0, 3).toLowerCase());
    if (idx < 0) return null;
    [d, mo, y] = [Number(m[1]), idx + 1, Number(m[3])];
  } else if ((m = /^([a-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})$/i.exec(datePart))) {
    const idx = MON3.indexOf(m[1].slice(0, 3).toLowerCase());
    if (idx < 0) return null;
    [d, mo, y] = [Number(m[2]), idx + 1, Number(m[3])];
  } else return null;
  if (y < 100) y += y < 50 ? 2000 : 1900;
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 1900 || y > 9999) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCDate() !== d) return null;
  return { serial: dateToSerial(y, mo, d) + time, time: hasTime };
}
