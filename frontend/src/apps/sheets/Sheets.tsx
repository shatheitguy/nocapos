// NoCap Sheets: spreadsheets with many tabs. Opens .xlsx, .xls, .ods and CSV
// files (from Files, or uploaded from this device), edits them with formulas,
// sorting, filters and find & replace, and saves back to .xlsx in your files,
// automatically once the workbook has a home there.
import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type MouseEvent as RMouseEvent, type PointerEvent as RPointerEvent } from 'react';
import { baseName, fileTicket, parentPath, rawUrl, upload, joinPath } from '../../api/files';
import { ContextMenu, type MenuEntry } from '../../components/Dialog';
import { Icon } from '../../components/Icon';
import { useT, tr } from '../../i18n';
import { choiceDialog, confirmDialog } from '../../state/confirm';
import { toast } from '../../state/toasts';
import { useWM, type WinState } from '../../state/windows';
import { openApp } from '../meta';
import { Calc, FErr, formulaProblem, givesDate, refsIn, type FVal } from './formula.ts';
import { Grid, selBox, type CellView, type HitKind, type Sel } from './Grid.tsx';
import { ACCEPT, extOf, isTextSheet, loadLib, mergeBooks, readBook, sheetCsv, stem, writeBook, errOrVal } from './io.ts';
import {
  DEFAULT_WIDTH,
  addSheet,
  cellAt,
  colName,
  deleteSheet,
  duplicateSheet,
  editText,
  emptyBook,
  insertCols,
  insertRows,
  moveSheet,
  nameProblem,
  parseDelimited,
  parseInput,
  renameSheet,
  setCells,
  shiftCell,
  shownText,
  sortRows,
  toDelimited,
  updateSheet,
  usedSize,
  MAX_COLS,
  MAX_ROWS,
  type Cell,
  type Sheet,
  type Workbook,
} from './model.ts';
import { isDateFormat, todaySerial } from './numfmt.ts';
import { quoteSheet } from './formula.ts';
import { FileDialog, FilterPopup, FindPanel, PrintView, RulesDialog, TabBar, type FilterChoice, type FindOpts, type Place } from './SheetsParts.tsx';

interface Snap {
  wb: Workbook;
  sheet: string;
  sel: Sel;
}

interface Doc {
  wb: Workbook;
  past: Snap[];
  future: Snap[];
}

/** Where the workbook lives in the person's files. */
interface Home {
  root: string;
  path: string;
}

interface Edit {
  sheet: string;
  r: number;
  c: number;
  text: string;
  /** 'type': arrows finish the edit; 'edit': arrows move the cursor. */
  mode: 'type' | 'edit';
  from: 'cell' | 'bar';
}

interface Clip {
  text: string;
  sheet: string;
  r: number;
  c: number;
  cells: (Cell | undefined)[][];
  cut: boolean;
}

const UNDO_LIMIT = 200;
const AUTOSAVE_MS = 1500;
const MARK_COLORS = ['#3b82f6', '#e8232b', '#16a05a', '#a855f7', '#f59e0b', '#0ea5e9'];
const FORMATS: { key: string; z: string | undefined }[] = [
  { key: 'general', z: undefined },
  { key: 'number', z: '#,##0.00' },
  { key: 'whole', z: '#,##0' },
  { key: 'percent', z: '0%' },
  { key: 'date', z: 'dd/mm/yyyy' },
  { key: 'dateShort', z: 'dd-mmm-yy' },
  { key: 'dateTime', z: 'dd/mm/yyyy hh:mm' },
  { key: 'time', z: 'hh:mm' },
  { key: 'text', z: '@' },
];

const sel0: Sel = { ar: 0, ac: 0, fr: 0, fc: 0 };
const MOD = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+';

function download(name: string, data: BlobPart, type: string) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export function Sheets({ win }: { win: WinState }) {
  const t = useT();
  const [doc, setDoc] = useState<Doc>(() => ({ wb: emptyBook(), past: [], future: [] }));
  const wb = doc.wb;
  const [activeId, setActiveId] = useState(() => wb.sheets[0].id);
  const si = Math.max(0, wb.sheets.findIndex((s) => s.id === activeId));
  const sheet = wb.sheets[si];
  const [sel, setSelState] = useState<Sel>(sel0);
  const [reveal, setReveal] = useState(0);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [home, setHome] = useState<Home | null>(null);
  // A file opened from Files that isn't .xlsx: the first save makes a .xlsx next to it.
  const [pendingHome, setPendingHome] = useState<Home | null>(null);
  const [title, setTitle] = useState(() => win.props?.path ? baseName(win.props.path) : tr('sheets.untitled'));
  const [saved, setSaved] = useState<Workbook>(wb);
  const [status, setStatus] = useState<'idle' | 'loading' | 'saving' | 'error'>(win.props?.path ? 'loading' : 'idle');
  const [loadError, setLoadError] = useState('');
  const [filters, setFilters] = useState<Record<string, Record<number, Set<string>>>>({});
  const [filterOn, setFilterOn] = useState<Record<string, boolean>>({});
  const [filterPop, setFilterPop] = useState<{ c: number; x: number; y: number } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuEntry[] } | null>(null);
  const [find, setFind] = useState<{ replace: boolean } | null>(null);
  const [findOpts, setFindOpts] = useState<FindOpts>({ q: '', rep: '', cased: false, whole: false, all: false });
  const [findStatus, setFindStatus] = useState('');
  const [dialog, setDialog] = useState<null | { kind: 'open' } | { kind: 'save'; then?: () => void } | { kind: 'rules' }>(null);
  const [printing, setPrinting] = useState<{ title: string; rows: string[][] } | null>(null);
  const keysRef = useRef<HTMLTextAreaElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const barRef = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const clip = useRef<Clip | null>(null);
  const pickSpan = useRef<{ s: number; e: number } | null>(null);
  const savingRef = useRef(false);
  const dirty = wb !== saved;

  const calc = useMemo(() => new Calc(wb), [wb]);
  const used = useMemo(() => usedSize(sheet), [sheet]);
  const headerRow = Math.max(sheet.freeze, 1) - 1;
  const sheetFilters = filters[sheet.id];
  const filtering = !!filterOn[sheet.id];

  // ---------- what each shown row is ----------
  const textAt = useCallback(
    (s: Sheet, sIdx: number, r: number, c: number): string => {
      const cell = s.rows[r]?.[c];
      if (!cell) return '';
      return shownText(cell, cell.f ? errOrVal(calc.value(sIdx, r, c)) : undefined);
    },
    [calc],
  );

  const rowMap = useMemo(() => {
    const f = sheetFilters;
    if (!filtering || !f || !Object.keys(f).some((k) => f[Number(k)].size)) return null;
    const cols = Object.entries(f)
      .filter(([, set]) => set.size)
      .map(([c, set]) => [Number(c), set] as const);
    const out: number[] = [];
    for (let r = 0; r < used.rows; r++) {
      if (r <= headerRow || cols.every(([c, set]) => !set.has(textAt(sheet, si, r, c)))) out.push(r);
    }
    return out;
  }, [sheetFilters, filtering, used.rows, headerRow, sheet, si, textAt]);

  const nRows = rowMap ? rowMap.length + 50 : Math.min(MAX_ROWS, Math.max(used.rows + 60, 200, sel.fr + 60, sel.ar + 60));
  const nCols = Math.min(MAX_COLS, Math.max(used.cols + 6, 26, sel.fc + 4, sel.ac + 4));
  const rowAt = useCallback(
    (d: number) => (rowMap ? (d < rowMap.length ? rowMap[d] : Math.max(used.rows, (rowMap[rowMap.length - 1] ?? -1) + 1) + d - rowMap.length) : d),
    [rowMap, used.rows],
  );
  const shownRow = useCallback(
    (r: number) => {
      if (!rowMap) return r;
      const i = rowMap.indexOf(r);
      if (i >= 0) return i;
      return r >= used.rows ? rowMap.length + (r - used.rows) : -1;
    },
    [rowMap, used.rows],
  );

  // ---------- history ----------
  const latest = useRef({ doc, activeId, sel, edit });
  latest.current = { doc, activeId, sel, edit };

  const commit = useCallback((next: Workbook | ((wb: Workbook) => Workbook), opts: { sel?: Sel; sheet?: string } = {}) => {
    const cur = latest.current;
    const wbNext = typeof next === 'function' ? next(cur.doc.wb) : next;
    if (wbNext === cur.doc.wb) return;
    setDoc({ wb: wbNext, past: [...cur.doc.past.slice(-UNDO_LIMIT + 1), { wb: cur.doc.wb, sheet: cur.activeId, sel: cur.sel }], future: [] });
    if (opts.sheet) setActiveId(opts.sheet);
    if (opts.sel) setSelState(opts.sel);
  }, []);

  const undo = useCallback(() => {
    const { doc: d, activeId: a, sel: s } = latest.current;
    const prev = d.past[d.past.length - 1];
    if (!prev) return;
    setDoc({ wb: prev.wb, past: d.past.slice(0, -1), future: [{ wb: d.wb, sheet: a, sel: s }, ...d.future] });
    if (prev.wb.sheets.some((x) => x.id === prev.sheet)) setActiveId(prev.sheet);
    else setActiveId(prev.wb.sheets[0].id);
    setSelState(prev.sel);
    setReveal((n) => n + 1);
  }, []);
  const redo = useCallback(() => {
    const { doc: d, activeId: a, sel: s } = latest.current;
    const next = d.future[0];
    if (!next) return;
    setDoc({ wb: next.wb, past: [...d.past, { wb: d.wb, sheet: a, sel: s }], future: d.future.slice(1) });
    if (next.wb.sheets.some((x) => x.id === next.sheet)) setActiveId(next.sheet);
    setSelState(next.sel);
    setReveal((n) => n + 1);
  }, []);

  const setSel = useCallback((s: Sel) => setSelState(s), []);

  // ---------- loading ----------
  const openBytes = useCallback((data: ArrayBuffer, name: string) => {
    const go = (X?: Awaited<ReturnType<typeof loadLib>>) => readBook(data, name, X);
    return isTextSheet(name) ? Promise.resolve(go()) : loadLib().then(go);
  }, []);

  const showBook = useCallback((next: Workbook, name: string, where: Home | null, clean: boolean) => {
    setDoc({ wb: next, past: [], future: [] });
    setActiveId(next.sheets.find((s) => !s.hidden)?.id ?? next.sheets[0].id);
    setSelState(sel0);
    setEdit(null);
    setFilters({});
    setFilterOn({});
    setHome(where);
    setTitle(name);
    setSaved(clean ? next : emptyBook());
    clip.current = null;
  }, []);

  const loadFrom = useCallback(
    async (root: string, path: string) => {
      setStatus('loading');
      setLoadError('');
      try {
        const ticket = await fileTicket(root, path);
        if (!ticket) throw new Error(tr('sheets.toast.openFail'));
        const res = await fetch(rawUrl(root, path, ticket));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.arrayBuffer();
        const book = await openBytes(data, baseName(path));
        // Only .xlsx files are saved back in place; others get a .xlsx next to them.
        const inPlace = /\.xlsx$/i.test(path);
        showBook(book, baseName(path), inPlace ? { root, path } : null, true);
        if (!inPlace) setPendingHome({ root, path: joinPath(parentPath(path), `${stem(baseName(path))}.xlsx`) });
        setStatus('idle');
      } catch (e) {
        setStatus('error');
        setLoadError(e instanceof Error ? e.message : String(e));
      }
    },
    [openBytes, showBook],
  );
  const wantRoot = win.props?.root;
  const wantPath = win.props?.path;
  useEffect(() => {
    if (wantRoot && wantPath) void loadFrom(wantRoot, wantPath);
  }, [wantRoot, wantPath, loadFrom]);

  // Window title: the file's name, with a dot while there are unsaved changes.
  useEffect(() => {
    const name = `${dirty && !home ? '● ' : ''}${title}`;
    if (win.title !== name) useWM.setState((s) => ({ windows: s.windows.map((w) => (w.id === win.id ? { ...w, title: name } : w)) }));
  }, [dirty, home, title, win.id, win.title]);

  // ---------- saving ----------
  const saveTo = useCallback(
    async (where: Home): Promise<boolean> => {
      if (savingRef.current) return false;
      savingRef.current = true;
      setStatus('saving');
      const snapshot = latest.current.doc.wb;
      try {
        const X = await loadLib();
        const bytes = writeBook(X, snapshot, new Calc(snapshot));
        const name = baseName(where.path);
        const file = new File([bytes as BlobPart], name, { type: XLSX_TYPE });
        const r = await upload(where.root, parentPath(where.path), [file], () => undefined, { conflict: 'replace' });
        if (!r.ok) throw new Error(r.error ?? tr('sheets.toast.saveFail'));
        setSaved(snapshot);
        setHome(where);
        setTitle(name);
        setStatus('idle');
        return true;
      } catch (e) {
        setStatus('error');
        toast('error', tr('sheets.toast.saveFail'), e instanceof Error ? e.message : String(e));
        return false;
      } finally {
        savingRef.current = false;
      }
    },
    [],
  );

  const save = useCallback(() => {
    if (home) return void saveTo(home);
    if (pendingHome) {
      void saveTo(pendingHome).then((ok) => {
        if (ok) {
          toast('success', tr('sheets.toast.savedAs', { name: baseName(pendingHome.path) }));
          setPendingHome(null);
        }
      });
      return;
    }
    setDialog({ kind: 'save' });
  }, [home, pendingHome, saveTo]);

  // Autosave: once the workbook lives in your files, every change is saved shortly after.
  useEffect(() => {
    if (!home || !dirty || status === 'loading') return;
    const timer = window.setTimeout(() => void saveTo(home), status === 'error' ? 10_000 : AUTOSAVE_MS);
    return () => clearTimeout(timer);
  }, [home, dirty, wb, saveTo, status]);

  // Leaving with changes not yet saved: save them now.
  const flush = useRef<() => void>(() => undefined);
  flush.current = () => {
    if (home && latest.current.doc.wb !== saved && !savingRef.current) void saveTo(home);
  };
  useEffect(() => {
    const onHide = () => flush.current();
    window.addEventListener('pagehide', onHide);
    return () => {
      window.removeEventListener('pagehide', onHide);
      onHide();
    };
  }, []);

  // ---------- cells ----------
  const view = useCallback(
    (d: number, c: number): CellView | null => {
      const r = rowAt(d);
      const cell = sheet.rows[r]?.[c];
      if (!cell) return null;
      const v: FVal = cell.f ? calc.value(si, r, c) : cell.e ? new FErr(cell.e) : cell.v;
      const text = shownText(cell, errOrVal(v));
      let cls = '';
      if (v instanceof FErr) cls = 'err';
      else if (typeof v === 'number') cls = 'num';
      else if (typeof v === 'boolean') cls = 'bool';
      if (typeof v === 'number' && r > headerRow && sheet.rules.length && isDateFormat(cell.z)) {
        const rule = sheet.rules.find((x) => x.col === c);
        if (rule) {
          const today = calc.today;
          if (v < today) cls += ' past';
          else if (v - today <= rule.days) cls += ' soon';
        }
      }
      const multi = text.includes('\n');
      return { text: multi ? text.replace(/\s*\n\s*/g, ' ⏎ ') : text, cls, title: multi || text.length > 40 ? text : undefined };
    },
    [rowAt, sheet, calc, si, headerRow],
  );

  const box = selBox(sel);
  const activeCell = cellAt(sheet, rowAt(sel.ar), sel.ac);

  /** Actual rows of shown rows r1..r2. */
  const rowsOf = useCallback((r1: number, r2: number) => Array.from({ length: r2 - r1 + 1 }, (_, i) => rowAt(r1 + i)), [rowAt]);

  // ---------- editing ----------
  const startEdit = useCallback(
    (text?: string, from: Edit['from'] = 'cell') => {
      const { sel: s, activeId: a, doc: d } = latest.current;
      const sh = d.wb.sheets.find((x) => x.id === a)!;
      const cell = cellAt(sh, rowAt(s.ar), s.ac);
      pickSpan.current = null;
      setEdit({ sheet: a, r: s.ar, c: s.ac, text: text ?? editText(cell), mode: text !== undefined ? 'type' : 'edit', from });
    },
    [rowAt],
  );

  const finishEdit = useCallback(
    (move: [number, number] | null, fill = false) => {
      const e = latest.current.edit;
      if (!e) return;
      const d = latest.current.doc;
      const sIdx = d.wb.sheets.findIndex((x) => x.id === e.sheet);
      if (sIdx < 0) {
        setEdit(null);
        return;
      }
      const sh = d.wb.sheets[sIdx];
      const r = rowAt(e.r);
      const prev = cellAt(sh, r, e.c);
      const next = parseInput(e.text, prev);
      if (next.f && !next.z && givesDate(next.f)) next.z = 'dd/mm/yyyy';
      const changes: [number, number, Cell | undefined][] = [];
      if (fill) {
        const b = selBox(latest.current.sel);
        for (let dr = b.r1; dr <= b.r2; dr++)
          for (let c = b.c1; c <= b.c2; c++) changes.push([rowAt(dr), c, shiftCell(parseInput(e.text, cellAt(sh, rowAt(dr), c)), rowAt(dr) - r, c - e.c)]);
      } else if (editText(prev) !== e.text || (prev?.z ?? '') !== (next.z ?? '')) changes.push([r, e.c, next]);
      setEdit(null);
      pickSpan.current = null;
      const back = { sheet: e.sheet, sel: latest.current.sel };
      if (latest.current.activeId !== e.sheet) back.sel = { ar: e.r, ac: e.c, fr: e.r, fc: e.c };
      if (changes.length) commit((w) => setCells(w, sIdx, changes), back);
      else setActiveId(e.sheet);
      if (move) {
        const nr = Math.max(0, e.r + move[0]);
        const nc = Math.max(0, e.c + move[1]);
        setSelState({ ar: nr, ac: nc, fr: nr, fc: nc });
      } else if (!fill) setSelState({ ar: e.r, ac: e.c, fr: e.r, fc: e.c });
      requestAnimationFrame(() => keysRef.current?.focus({ preventScroll: true }));
    },
    [rowAt, commit],
  );

  const cancelEdit = useCallback(() => {
    const e = latest.current.edit;
    setEdit(null);
    pickSpan.current = null;
    if (e) {
      setActiveId(e.sheet);
      setSelState({ ar: e.r, ac: e.c, fr: e.r, fc: e.c });
    }
    requestAnimationFrame(() => keysRef.current?.focus({ preventScroll: true }));
  }, []);

  // Clicking cells while typing a formula adds their address.
  const onPick = useCallback(
    (b: { r1: number; c1: number; r2: number; c2: number }, done: boolean): boolean => {
      const e = latest.current.edit;
      if (!e || !e.text.startsWith('=')) return false;
      if (done) return true;
      const input = e.from === 'bar' ? barRef.current : editorRef.current;
      const caret = input?.selectionStart ?? e.text.length;
      const span = pickSpan.current;
      const before = e.text.slice(0, span ? span.s : caret);
      if (!span && !/[=(,;+\-*/^&<>:\s]$/.test(before)) {
        // A finished formula: clicking elsewhere enters it.
        finishEdit(null);
        return false;
      }
      const a = rowAt(b.r1);
      const z = rowAt(b.r2);
      const ref = `${colName(b.c1)}${a + 1}${b.r1 !== b.r2 || b.c1 !== b.c2 ? `:${colName(b.c2)}${z + 1}` : ''}`;
      const sheetName = latest.current.activeId !== e.sheet ? `${quoteSheet(latest.current.doc.wb.sheets.find((x) => x.id === latest.current.activeId)?.name ?? '')}!` : '';
      const ins = sheetName + ref;
      const end = span ? span.e : caret;
      const text = before + ins + e.text.slice(end);
      pickSpan.current = { s: before.length, e: before.length + ins.length };
      setEdit({ ...e, text, mode: 'edit' });
      requestAnimationFrame(() => {
        input?.focus({ preventScroll: true });
        input?.setSelectionRange(before.length + ins.length, before.length + ins.length);
      });
      return true;
    },
    [rowAt, finishEdit],
  );

  // ---------- clipboard ----------
  const selectionText = useCallback(() => {
    const { r1, r2, c1, c2 } = selBox(latest.current.sel);
    const lastR = Math.min(r2, rowMap ? rowMap.length - 1 : used.rows - 1);
    const lastC = Math.min(c2, used.cols - 1);
    const rows: string[][] = [];
    const cells: (Cell | undefined)[][] = [];
    for (let d = r1; d <= Math.max(r1, lastR); d++) {
      const r = rowAt(d);
      const line: string[] = [];
      const cl: (Cell | undefined)[] = [];
      for (let c = c1; c <= Math.max(c1, lastC); c++) {
        line.push(textAt(sheet, si, r, c));
        cl.push(sheet.rows[r]?.[c]);
      }
      rows.push(line);
      cells.push(cl);
    }
    return { text: toDelimited(rows, '\t'), rows, cells, r: rowAt(r1), c: c1 };
  }, [rowMap, used, rowAt, textAt, sheet, si]);

  const doCopy = useCallback(
    (e: ClipboardEvent<HTMLTextAreaElement> | null, cut: boolean) => {
      const out = selectionText();
      if (e) {
        e.preventDefault();
        e.clipboardData.setData('text/plain', out.text);
        const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');
        e.clipboardData.setData('text/html', `<table>${out.rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</table>`);
      } else void navigator.clipboard?.writeText(out.text).catch(() => undefined);
      clip.current = { text: out.text, sheet: sheet.id, r: out.r, c: out.c, cells: out.cells, cut };
    },
    [selectionText, sheet.id],
  );

  const pasteText = useCallback(
    (text: string) => {
      const { r1, c1, r2, c2 } = selBox(latest.current.sel);
      const changes: [number, number, Cell | undefined][] = [];
      const cp = clip.current;
      const norm = (s: string) => s.replace(/\r\n/g, '\n').replace(/\n$/, '');
      let h = 0;
      let w = 0;
      if (cp && norm(cp.text) === norm(text)) {
        // Copied here: formulas and formats come along, references move.
        h = cp.cells.length;
        w = cp.cells[0]?.length ?? 0;
        const reps = h === 1 && w === 1 ? { rr: r2 - r1 + 1, cc: c2 - c1 + 1 } : { rr: 1, cc: 1 };
        for (let i = 0; i < reps.rr; i++)
          for (let j = 0; j < reps.cc; j++)
            cp.cells.forEach((row, dr) =>
              row.forEach((cell, dc) => {
                const tr0 = rowAt(r1 + i + dr);
                const tc = c1 + j + dc;
                changes.push([tr0, tc, cp.cut ? cell : shiftCell(cell, tr0 - (cp.r + dr), tc - (cp.c + dc))]);
              }),
            );
        if (cp.cut) {
          const srcIdx = latest.current.doc.wb.sheets.findIndex((x) => x.id === cp.sheet);
          clip.current = null;
          commit((wbx) => {
            let out = wbx;
            if (srcIdx >= 0) {
              const clear: [number, number, undefined][] = [];
              cp.cells.forEach((row, dr) => row.forEach((_, dc) => clear.push([cp.r + dr, cp.c + dc, undefined])));
              out = setCells(out, srcIdx, clear);
            }
            return setCells(out, si, changes);
          });
          setSelState({ ar: r1, ac: c1, fr: r1 + h - 1, fc: c1 + w - 1 });
          return;
        }
      } else {
        const rows = parseDelimited(text.replace(/\r?\n$/, ''), text.includes('\t') ? '\t' : '\t');
        h = rows.length;
        w = Math.max(0, ...rows.map((r) => r.length));
        const single = h === 1 && w === 1;
        const rr = single ? r2 - r1 + 1 : 1;
        const cc = single ? c2 - c1 + 1 : 1;
        for (let i = 0; i < rr; i++)
          for (let j = 0; j < cc; j++)
            rows.forEach((row, dr) =>
              row.forEach((v, dc) => {
                const r = rowAt(r1 + i + dr);
                const c = c1 + j + dc;
                changes.push([r, c, parseInput(v, sheet.rows[r]?.[c])]);
              }),
            );
      }
      if (h * w > 2_000_000) {
        toast('error', tr('sheets.toast.pasteTooBig'));
        return;
      }
      commit((wbx) => setCells(wbx, si, changes));
      if (!(h === 1 && w === 1)) setSelState({ ar: r1, ac: c1, fr: r1 + h - 1, fc: c1 + w - 1 });
    },
    [rowAt, commit, si, sheet],
  );

  const clearSelection = useCallback(() => {
    const { r1, r2, c1, c2 } = selBox(latest.current.sel);
    const lastR = Math.min(r2, rowMap ? rowMap.length - 1 : used.rows - 1);
    const lastC = Math.min(c2, used.cols - 1);
    const changes: [number, number, Cell | undefined][] = [];
    for (let d = r1; d <= lastR; d++)
      for (let c = c1; c <= lastC; c++) {
        const r = rowAt(d);
        const cell = sheet.rows[r]?.[c];
        // Clearing keeps the cell's format, like typing over it would.
        if (cell) changes.push([r, c, cell.z ? { v: null, z: cell.z } : undefined]);
      }
    commit((w) => setCells(w, si, changes));
  }, [rowMap, used, rowAt, sheet, si, commit]);

  const fill = useCallback(
    (down: boolean) => {
      const { r1, r2, c1, c2 } = selBox(latest.current.sel);
      const changes: [number, number, Cell | undefined][] = [];
      if (down) {
        const src = rowAt(r1);
        for (let c = c1; c <= c2 && c < used.cols; c++) for (let d = r1 + 1; d <= r2; d++) changes.push([rowAt(d), c, shiftCell(sheet.rows[src]?.[c], rowAt(d) - src, 0)]);
      } else {
        for (let d = r1; d <= r2; d++) {
          const r = rowAt(d);
          for (let c = c1 + 1; c <= c2; c++) changes.push([r, c, shiftCell(sheet.rows[r]?.[c1], 0, c - c1)]);
        }
      }
      commit((w) => setCells(w, si, changes));
    },
    [rowAt, used.cols, sheet, si, commit],
  );

  // ---------- rows, columns, sort ----------
  const insertRowsAt = useCallback(
    (below: boolean) => {
      const { r1, r2 } = selBox(latest.current.sel);
      const n = r2 - r1 + 1;
      if (n > 10_000) return;
      const at = below ? rowAt(r2) + 1 : rowAt(r1);
      commit((w) => insertRows(w, si, at, n));
    },
    [rowAt, si, commit],
  );
  const deleteRowsSel = useCallback(() => {
    const { r1, r2 } = selBox(latest.current.sel);
    const last = Math.min(r2, rowMap ? rowMap.length - 1 : Math.max(used.rows - 1, r1));
    const rows = rowsOf(r1, last).sort((a, b) => b - a);
    commit((w) => {
      let out = w;
      // Runs of neighbouring rows go in one step.
      let i = 0;
      while (i < rows.length) {
        let j = i;
        while (j + 1 < rows.length && rows[j + 1] === rows[j] - 1) j++;
        out = insertRows(out, si, rows[j], -(j - i + 1));
        i = j + 1;
      }
      return out;
    });
  }, [rowMap, used.rows, rowsOf, si, commit]);
  const insertColsAt = useCallback(
    (right: boolean) => {
      const { c1, c2 } = selBox(latest.current.sel);
      commit((w) => insertCols(w, si, right ? c2 + 1 : c1, c2 - c1 + 1));
    },
    [si, commit],
  );
  const deleteColsSel = useCallback(() => {
    const { c1, c2 } = selBox(latest.current.sel);
    commit((w) => insertCols(w, si, c1, -(Math.min(c2, Math.max(used.cols - 1, c1)) - c1 + 1)));
  }, [si, used.cols, commit]);

  const sortBy = useCallback(
    (c: number, asc: boolean) => {
      commit((w) => sortRows(w, si, headerRow + 1, asc, (r) => {
        const v = calc.value(si, r, c);
        return v instanceof FErr ? v.code : v;
      }));
    },
    [si, headerRow, calc, commit],
  );

  const setFormat = useCallback(
    (z: string | undefined) => {
      const { r1, r2, c1, c2 } = selBox(latest.current.sel);
      const lastR = Math.min(r2, Math.max(rowMap ? rowMap.length - 1 : used.rows - 1, r1));
      const lastC = Math.min(c2, Math.max(used.cols - 1, c1));
      const changes: [number, number, Cell | undefined][] = [];
      for (let d = r1; d <= lastR; d++)
        for (let c = c1; c <= lastC; c++) {
          const r = rowAt(d);
          const cell = sheet.rows[r]?.[c];
          if (!cell && (r2 - r1 > 0 || c2 - c1 > 0)) continue;
          const next: Cell = { ...(cell ?? { v: null }) };
          if (z) next.z = z;
          else delete next.z;
          // Text format: numbers become the text they show.
          if (z === '@' && typeof next.v === 'number' && !next.f) next.v = shownText(cell);
          changes.push([r, c, next]);
        }
      commit((w) => setCells(w, si, changes));
    },
    [rowMap, used, rowAt, sheet, si, commit],
  );

  const autoFit = useCallback(
    (c: number) => {
      const ctx = document.createElement('canvas').getContext('2d');
      if (!ctx) return;
      ctx.font = '13px system-ui, sans-serif';
      let w = ctx.measureText(colName(c)).width;
      const n = rowMap ? rowMap.length : used.rows;
      for (let d = 0; d < Math.min(n, 3000); d++) {
        const text = textAt(sheet, si, rowAt(d), c).split('\n')[0];
        if (text) w = Math.max(w, ctx.measureText(text).width);
      }
      const width = Math.round(Math.min(600, Math.max(40, w + 22)));
      const widths = sheet.widths.slice();
      widths[c] = width;
      commit((x) => updateSheet(x, si, { widths }));
    },
    [rowMap, used.rows, textAt, sheet, si, rowAt, commit],
  );

  const resize = useCallback(
    (c: number, w: number) => {
      const { c1, c2 } = selBox(latest.current.sel);
      const full = latest.current.sel.ar === 0 && selBox(latest.current.sel).r2 >= nRows - 1;
      const widths = sheet.widths.slice();
      // Resizing one of several selected whole columns resizes them all.
      if (full && c >= c1 && c <= c2) for (let i = c1; i <= c2; i++) widths[i] = w;
      else widths[c] = w;
      commit((x) => updateSheet(x, si, { widths }));
    },
    [sheet, si, nRows, commit],
  );

  // ---------- filters ----------
  const filterChoices = useCallback(
    (c: number): FilterChoice[] => {
      const counts = new Map<string, number>();
      for (let r = headerRow + 1; r < used.rows; r++) {
        const k = textAt(sheet, si, r, c);
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
      const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
      return [...counts.entries()].map(([text, count]) => ({ text, count })).sort((a, b) => (a.text === '' ? 1 : b.text === '' ? -1 : coll.compare(a.text, b.text)));
    },
    [headerRow, used.rows, textAt, sheet, si],
  );
  const setColumnFilter = (c: number, hidden: Set<string>) => {
    setFilters((f) => ({ ...f, [sheet.id]: { ...(f[sheet.id] ?? {}), [c]: hidden } }));
    setSelState({ ar: headerRow + 1, ac: c, fr: headerRow + 1, fc: c });
  };
  const toggleFilters = () => {
    const on = !filtering;
    setFilterOn((f) => ({ ...f, [sheet.id]: on }));
    if (!on) setFilters((f) => ({ ...f, [sheet.id]: {} }));
  };
  const filteredCols = useMemo(() => new Set(Object.entries(sheetFilters ?? {}).filter(([, s]) => s.size).map(([c]) => Number(c))), [sheetFilters]);

  // ---------- find ----------
  const matches = useCallback(
    (o: FindOpts): { si: number; r: number; c: number }[] => {
      if (!o.q) return [];
      const q = o.cased ? o.q : o.q.toLowerCase();
      const out: { si: number; r: number; c: number }[] = [];
      const order = o.all ? wb.sheets.map((_, i) => (si + i) % wb.sheets.length) : [si];
      for (const i of order) {
        const s = wb.sheets[i];
        s.rows.forEach((row, r) =>
          row?.forEach((cell, c) => {
            if (!cell) return;
            let text = textAt(s, i, r, c);
            if (!o.cased) text = text.toLowerCase();
            if (o.whole ? text === q : text.includes(q)) out.push({ si: i, r, c });
          }),
        );
      }
      return out;
    },
    [wb, si, textAt],
  );

  const goTo = useCallback(
    (m: { si: number; r: number; c: number }) => {
      const id = wb.sheets[m.si].id;
      if (id !== activeId) setActiveId(id);
      let d = m.si === si ? shownRow(m.r) : m.r;
      if (d < 0) {
        // Hidden by a filter: show everything again.
        setFilters((f) => ({ ...f, [id]: {} }));
        d = m.r;
      }
      setSelState({ ar: d, ac: m.c, fr: d, fc: m.c });
      setReveal((n) => n + 1);
    },
    [wb, activeId, si, shownRow],
  );

  const findNext = (back: boolean) => {
    const list = matches(findOpts);
    if (!list.length) {
      setFindStatus(findOpts.q ? t('sheets.find.none') : '');
      return;
    }
    const curR = rowAt(sel.ar);
    const pos = (m: { si: number; r: number; c: number }) => [(m.si - si + wb.sheets.length) % wb.sheets.length, m.r, m.c];
    const here = [0, curR, sel.ac];
    const cmp = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
    let idx = back ? list.map(pos).findLastIndex((p) => cmp(p, here) < 0) : list.map(pos).findIndex((p) => cmp(p, here) > 0);
    if (idx < 0) idx = back ? list.length - 1 : 0;
    goTo(list[idx]);
    setFindStatus(t('sheets.find.count', { n: idx + 1, total: list.length }));
  };

  const replaceIn = (cell: Cell, o: FindOpts): Cell => {
    const raw = editText(cell);
    const flags = o.cased ? 'g' : 'gi';
    const re = new RegExp(o.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
    const next = o.whole ? o.rep : raw.replace(re, () => o.rep);
    return parseInput(next, cell);
  };

  const replaceOne = () => {
    const r = rowAt(sel.ar);
    const cell = cellAt(sheet, r, sel.ac);
    const list = matches(findOpts);
    if (cell && list.some((m) => m.si === si && m.r === r && m.c === sel.ac)) commit((w) => setCells(w, si, [[r, sel.ac, replaceIn(cell, findOpts)]]));
    findNext(false);
  };
  const replaceAll = () => {
    const list = matches(findOpts);
    if (!list.length) return setFindStatus(t('sheets.find.none'));
    commit((w) => {
      let out = w;
      const bySheet = new Map<number, [number, number, Cell | undefined][]>();
      for (const m of list) {
        const cell = out.sheets[m.si].rows[m.r]?.[m.c];
        if (!cell) continue;
        if (!bySheet.has(m.si)) bySheet.set(m.si, []);
        bySheet.get(m.si)!.push([m.r, m.c, replaceIn(cell, findOpts)]);
      }
      for (const [i, ch] of bySheet) out = setCells(out, i, ch);
      return out;
    });
    setFindStatus(t('sheets.find.replaced', { n: list.length }));
  };

  // ---------- sheets ----------
  const addTab = () => {
    const next = addSheet(wb, si + 1);
    commit(next, { sheet: next.sheets[si + 1].id, sel: sel0 });
  };
  const renameTab = (i: number, name: string): string | null => {
    const p = nameProblem(wb, name, wb.sheets[i].id);
    if (p) return t(`sheets.name.${p}`);
    commit((w) => renameSheet(w, i, name));
    return null;
  };
  const deleteTab = async (i: number) => {
    if (wb.sheets.length <= 1) return;
    const ok = await confirmDialog({ title: t('sheets.tab.deleteTitle', { name: wb.sheets[i].name }), message: t('sheets.tab.deleteBody'), confirmLabel: t('sheets.tab.delete'), danger: true });
    if (!ok) return;
    const next = deleteSheet(latest.current.doc.wb, i);
    commit(next, { sheet: next.sheets[Math.min(i, next.sheets.length - 1)].id, sel: sel0 });
  };
  const tabMenu = (i: number, x: number, y: number) => {
    const rect = rootRef.current!.getBoundingClientRect();
    setMenu({
      x: x - rect.left,
      y: y - rect.top - 8,
      items: [
        { label: t('sheets.tab.rename'), icon: 'edit', onClick: () => renameViaPrompt(i) },
        { label: t('sheets.tab.duplicate'), icon: 'copy', onClick: () => commit(duplicateSheet(wb, i), { sheet: undefined }) },
        { label: t('sheets.tab.moveLeft'), icon: 'chevronLeft', disabled: i === 0, onClick: () => commit((w) => moveSheet(w, i, i - 1)) },
        { label: t('sheets.tab.moveRight'), icon: 'chevronRight', disabled: i === wb.sheets.length - 1, onClick: () => commit((w) => moveSheet(w, i, i + 1)) },
        ...(wb.sheets[i].hidden ? [{ label: t('sheets.tab.unhide'), icon: 'eye' as const, onClick: () => commit((w) => updateSheet(w, i, { hidden: false })) }] : []),
        'sep',
        { label: t('sheets.tab.delete'), icon: 'trash', danger: true, disabled: wb.sheets.length <= 1, onClick: () => void deleteTab(i) },
      ],
    });
  };
  const [renamePrompt, setRenamePrompt] = useState<number | null>(null);
  const renameViaPrompt = (i: number) => setRenamePrompt(i);

  // ---------- files ----------
  const importFile = async (file: File) => {
    try {
      const data = await file.arrayBuffer();
      const book = await openBytes(data, file.name);
      const blank = !dirty && !home && !pendingHome && wb.sheets.length === 1 && !usedSize(wb.sheets[0]).rows;
      if (blank) {
        showBook(book, file.name.replace(/\.(xls|xlsm|ods|csv|tsv)$/i, '.xlsx'), null, false);
        return;
      }
      const how = await choiceDialog({
        title: t('sheets.import.title', { name: file.name }),
        message: t('sheets.import.body'),
        choices: [
          { id: 'add', label: t('sheets.import.add') },
          { id: 'new', label: t('sheets.import.new') },
        ],
      });
      if (how === 'add') {
        const next = mergeBooks(latest.current.doc.wb, book);
        commit(next, { sheet: next.sheets[latest.current.doc.wb.sheets.length].id, sel: sel0 });
      } else if (how === 'new') {
        if (home) flush.current();
        showBook(book, file.name.replace(/\.(xls|xlsm|ods|csv|tsv)$/i, '.xlsx'), null, false);
      }
    } catch (e) {
      toast('error', tr('sheets.toast.openFail'), e instanceof Error ? e.message : String(e));
    }
  };

  const downloadXlsx = async () => {
    try {
      const X = await loadLib();
      const bytes = writeBook(X, wb, calc);
      download(/\.xlsx$/i.test(title) ? title : `${stem(title)}.xlsx`, bytes as BlobPart, XLSX_TYPE);
    } catch (e) {
      toast('error', tr('sheets.toast.exportFail'), e instanceof Error ? e.message : String(e));
    }
  };
  const downloadCsv = () => {
    const csv = sheetCsv(wb, si, calc, rowMap ?? undefined);
    download(`${stem(title)} - ${sheet.name}.csv`, `\ufeff${csv}`, 'text/csv;charset=utf-8');
  };
  const print = () => {
    const n = rowMap ? rowMap.length : used.rows;
    const rows: string[][] = [];
    for (let d = 0; d < n; d++) {
      const r = rowAt(d);
      const line: string[] = [];
      for (let c = 0; c < used.cols; c++) line.push(textAt(sheet, si, r, c));
      rows.push(line);
    }
    setPrinting({ title: `${stem(title)} · ${sheet.name}`, rows });
  };

  const fileMenu = (x: number, y: number) => {
    const rect = rootRef.current!.getBoundingClientRect();
    setMenu({
      x: x - rect.left,
      y: y - rect.top,
      items: [
        { label: t('sheets.menu.new'), icon: 'plus', onClick: () => openApp('sheets', { newWindow: true }) },
        { label: t('sheets.menu.open'), icon: 'folder', onClick: () => setDialog({ kind: 'open' }) },
        { label: t('sheets.menu.import'), icon: 'upload', onClick: () => fileInput.current?.click() },
        'sep',
        { label: t('sheets.menu.save'), icon: 'save', shortcut: `${MOD}S`, onClick: save },
        { label: t('sheets.menu.saveAs'), icon: 'save', onClick: () => setDialog({ kind: 'save' }) },
        'sep',
        { label: t('sheets.menu.downloadXlsx'), icon: 'download', onClick: () => void downloadXlsx() },
        { label: t('sheets.menu.downloadCsv'), icon: 'fileText', onClick: downloadCsv },
        { label: t('sheets.menu.print'), icon: 'filePdf', shortcut: `${MOD}P`, onClick: print },
      ],
    });
  };

  const menuAt = (e: { clientX: number; clientY: number }) => {
    const rect = rootRef.current!.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  const onContext = (e: RMouseEvent | RPointerEvent, kind: HitKind, _r: number, c: number) => {
    const at = menuAt(e);
    const items: MenuEntry[] = [
      { label: t('sheets.m.cut'), icon: 'scissors', shortcut: `${MOD}X`, onClick: () => doCopy(null, true) },
      { label: t('sheets.m.copy'), icon: 'copy', shortcut: `${MOD}C`, onClick: () => doCopy(null, false) },
      {
        label: t('sheets.m.paste'),
        icon: 'clipboard',
        shortcut: `${MOD}V`,
        onClick: () =>
          void navigator.clipboard
            ?.readText()
            .then(pasteText)
            .catch(() => toast('info', t('sheets.toast.pasteKeys', { keys: `${MOD}V` }))),
      },
      { label: t('sheets.m.clear'), icon: 'close', shortcut: 'Del', onClick: clearSelection },
      'sep',
    ];
    if (kind !== 'col') {
      items.push(
        { label: t('sheets.m.rowAbove'), icon: 'arrowUp', onClick: () => insertRowsAt(false) },
        { label: t('sheets.m.rowBelow'), icon: 'arrowDown', onClick: () => insertRowsAt(true) },
        { label: t('sheets.m.deleteRows'), icon: 'trash', danger: true, onClick: deleteRowsSel },
      );
    }
    if (kind !== 'row') {
      if (kind !== 'col') items.push('sep');
      items.push(
        { label: t('sheets.m.colLeft'), icon: 'chevronLeft', onClick: () => insertColsAt(false) },
        { label: t('sheets.m.colRight'), icon: 'chevronRight', onClick: () => insertColsAt(true) },
        { label: t('sheets.m.deleteCols'), icon: 'trash', danger: true, onClick: deleteColsSel },
      );
    }
    if (kind === 'col' || kind === 'cell') {
      items.push('sep', { label: t('sheets.sortAsc'), icon: 'arrowUp', onClick: () => sortBy(c, true) }, { label: t('sheets.sortDesc'), icon: 'arrowDown', onClick: () => sortBy(c, false) });
      if (kind === 'col') items.push({ label: t('sheets.m.autoFit'), icon: 'columns', onClick: () => autoFit(c) });
    }
    if (kind === 'row') items.push('sep', { label: t('sheets.m.freezeHere'), icon: 'pin', onClick: () => commit((w) => updateSheet(w, si, { freeze: rowAt(_r) + 1 })) });
    setMenu({ ...at, items });
  };

  // ---------- keys ----------
  const lastDataRow = (rowMap ? rowMap.length : used.rows) - 1;
  const move = (dr: number, dc: number, extend: boolean, jump: boolean) => {
    const s = sel;
    let r = extend ? s.fr : s.ar;
    let c = extend ? s.fc : s.ac;
    if (jump) {
      // To the edge of the data in that direction.
      const filled = (rr: number, cc: number) => !!cellAt(sheet, rowAt(rr), cc);
      if (dr) {
        const startFilled = filled(r, c) && r + dr >= 0 && filled(r + dr, c);
        let k = r;
        if (startFilled) while (k + dr >= 0 && k + dr <= Math.max(lastDataRow, 0) && filled(k + dr, c)) k += dr;
        else {
          k += dr;
          while (k >= 0 && k <= lastDataRow && !filled(k, c)) k += dr;
          if (k < 0 || k > lastDataRow) k = dr < 0 ? 0 : Math.max(lastDataRow, 0);
        }
        r = k;
      }
      if (dc) {
        const startFilled = filled(r, c) && c + dc >= 0 && filled(r, c + dc);
        let k = c;
        if (startFilled) while (k + dc >= 0 && k + dc < used.cols && filled(r, k + dc)) k += dc;
        else {
          k += dc;
          while (k >= 0 && k < used.cols && !filled(r, k)) k += dc;
          if (k < 0 || k >= used.cols) k = dc < 0 ? 0 : Math.max(used.cols - 1, 0);
        }
        c = k;
      }
    } else {
      r += dr;
      c += dc;
    }
    r = Math.max(0, Math.min(MAX_ROWS - 1, r));
    c = Math.max(0, Math.min(MAX_COLS - 1, c));
    setSelState(extend ? { ...s, fr: r, fc: c } : { ar: r, ac: c, fr: r, fc: c });
  };

  const pageRows = 20;
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // An edit is still going (a formula being pointed at cells): its keys go to the edit box.
    const ed = latest.current.edit;
    if (ed) {
      const input = ed.from === 'bar' ? barRef.current : editorRef.current;
      if (['Enter', 'Tab', 'Escape'].includes(e.key)) return editorKeys(e);
      if (!e.ctrlKey && !e.metaKey && e.key.length > 1) input?.focus({ preventScroll: true });
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key;
    if (mod && !e.altKey) {
      const lower = k.toLowerCase();
      if (lower === 'z' && !e.shiftKey) return (e.preventDefault(), undo());
      if (lower === 'y' || (lower === 'z' && e.shiftKey)) return (e.preventDefault(), redo());
      if (lower === 'a') return (e.preventDefault(), setSelState({ ar: 0, ac: 0, fr: nRows - 1, fc: nCols - 1 }));
      if (lower === 'f') return (e.preventDefault(), setFind({ replace: false }));
      if (lower === 'h') return (e.preventDefault(), setFind({ replace: true }));
      if (lower === 's') return (e.preventDefault(), save());
      if (lower === 'p') return (e.preventDefault(), print());
      if (lower === 'o') return (e.preventDefault(), setDialog({ kind: 'open' }));
      if (lower === 'd') return (e.preventDefault(), fill(true));
      if (lower === 'r') return (e.preventDefault(), fill(false));
      if (k === ';') {
        e.preventDefault();
        commit((w) => setCells(w, si, [[rowAt(sel.ar), sel.ac, { v: todaySerial(), z: 'dd/mm/yyyy' }]]));
        return;
      }
      if (k === 'Home') return (e.preventDefault(), setSelState(e.shiftKey ? { ...sel, fr: 0, fc: 0 } : sel0));
      if (k === 'End') {
        e.preventDefault();
        const r = Math.max(lastDataRow, 0);
        const c = Math.max(used.cols - 1, 0);
        return setSelState(e.shiftKey ? { ...sel, fr: r, fc: c } : { ar: r, ac: c, fr: r, fc: c });
      }
    }
    switch (k) {
      case 'ArrowUp':
        e.preventDefault();
        return move(-1, 0, e.shiftKey, mod);
      case 'ArrowDown':
        e.preventDefault();
        return move(1, 0, e.shiftKey, mod);
      case 'ArrowLeft':
        e.preventDefault();
        return move(0, -1, e.shiftKey, mod);
      case 'ArrowRight':
        e.preventDefault();
        return move(0, 1, e.shiftKey, mod);
      case 'PageDown':
        e.preventDefault();
        return move(pageRows, 0, e.shiftKey, false);
      case 'PageUp':
        e.preventDefault();
        return move(-pageRows, 0, e.shiftKey, false);
      case 'Home':
        e.preventDefault();
        return setSelState(e.shiftKey ? { ...sel, fc: 0 } : { ar: sel.ar, ac: 0, fr: sel.ar, fc: 0 });
      case 'Tab':
        e.preventDefault();
        return move(0, e.shiftKey ? -1 : 1, false, false);
      case 'Enter':
        e.preventDefault();
        if (box.r1 === box.r2 && box.c1 === box.c2 && !e.shiftKey && !mod) return move(1, 0, false, false);
        return move(e.shiftKey ? -1 : 1, 0, false, false);
      case 'F2':
        e.preventDefault();
        return startEdit();
      case 'Delete':
      case 'Backspace':
        e.preventDefault();
        return clearSelection();
      case 'Escape':
        clip.current = null;
        setFind(null);
        return;
    }
  };

  const editorKeys = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    e.stopPropagation();
    const ed = latest.current.edit;
    if (!ed) return;
    if (e.key === 'Enter' && e.altKey) {
      e.preventDefault();
      const ta = e.currentTarget;
      const s = ta.selectionStart;
      const text = ed.text.slice(0, s) + '\n' + ed.text.slice(ta.selectionEnd);
      setEdit({ ...ed, text, mode: 'edit' });
      requestAnimationFrame(() => ta.setSelectionRange(s + 1, s + 1));
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      return finishEdit(e.ctrlKey || e.metaKey ? null : [e.shiftKey ? -1 : 1, 0], e.ctrlKey || e.metaKey);
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      return finishEdit([0, e.shiftKey ? -1 : 1]);
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      return cancelEdit();
    }
    if (ed.mode === 'type' && !pickSpan.current && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
      e.preventDefault();
      const m: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
      return finishEdit(m[e.key]);
    }
    if (e.key === 'F2') {
      e.preventDefault();
      setEdit({ ...ed, mode: ed.mode === 'type' ? 'edit' : 'type' });
    }
  };

  // Focus the edit box when an edit starts in the cell.
  const editKey = edit ? `${edit.sheet}:${edit.r}:${edit.c}:${edit.from}` : '';
  useEffect(() => {
    if (!edit) return;
    const el = edit.from === 'bar' ? barRef.current : editorRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    const n = el.value.length;
    el.setSelectionRange(n, n);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editKey]);

  // Keep keyboard focus on the grid when the app opens.
  useEffect(() => {
    if (status === 'idle' && !latest.current.edit) keysRef.current?.focus({ preventScroll: true });
  }, [status, activeId]);

  // ---------- the edit box ----------
  const editSheetIdx = edit ? wb.sheets.findIndex((s) => s.id === edit.sheet) : -1;
  const marks = useMemo(() => {
    if (!edit || !edit.text.startsWith('=')) return undefined;
    const editName = wb.sheets[editSheetIdx]?.name;
    return refsIn(edit.text.slice(1))
      .filter((r) => (r.sheet === undefined ? edit.sheet === sheet.id : r.sheet.toLowerCase() === sheet.name.toLowerCase()) && (r.sheet !== undefined || editName === sheet.name))
      .map((r, i) => ({ r1: shownRow(r.r1) < 0 ? r.r1 : shownRow(r.r1), r2: Math.min(r.r2, nRows - 1), c1: r.c1, c2: Math.min(r.c2, nCols - 1), color: MARK_COLORS[i % MARK_COLORS.length] }));
  }, [edit, wb.sheets, editSheetIdx, sheet, shownRow, nRows, nCols]);

  const formulaWarn = edit?.text.startsWith('=') && edit.text.length > 1 ? formulaProblem(edit.text.slice(1)) : null;
  const editorEl =
    edit && edit.sheet === sheet.id && edit.from === 'cell'
      ? {
          r: edit.r,
          c: edit.c,
          el: (
            <textarea
              ref={editorRef}
              className={`xs-edit ${formulaWarn ? 'warn' : ''}`}
              value={edit.text}
              rows={Math.min(8, edit.text.split('\n').length)}
              spellCheck={false}
              style={{ width: Math.max(sheet.widths[edit.c] ?? DEFAULT_WIDTH, Math.min(520, edit.text.length * 7.5 + 20)) }}
              onChange={(e) => {
                pickSpan.current = null;
                setEdit({ ...edit, text: e.target.value });
              }}
              onKeyDown={editorKeys}
              onBlur={(e) => {
                // Clicking another cell while typing a formula keeps the edit going.
                const to = e.relatedTarget as HTMLElement | null;
                if (to === keysRef.current && latest.current.edit?.text.startsWith('=')) return;
                if (to && (to.closest('.xs-tabbar') || to === barRef.current)) return;
                if (latest.current.edit) finishEdit(null);
              }}
            />
          ),
        }
      : null;

  // While a formula is being typed, the grid keeps the edit box focused.
  useEffect(() => {
    if (!edit || !edit.text.startsWith('=')) return;
    const back = () => {
      const el = edit.from === 'bar' ? barRef.current : editorRef.current;
      if (el && document.activeElement === keysRef.current) el.focus({ preventScroll: true });
    };
    const k = keysRef.current;
    k?.addEventListener('focus', back);
    return () => k?.removeEventListener('focus', back);
  }, [edit]);

  // ---------- status ----------
  const stats = useMemo(() => {
    if (box.r1 === box.r2 && box.c1 === box.c2) return null;
    let sum = 0;
    let count = 0;
    let filled = 0;
    const lastR = Math.min(box.r2, (rowMap ? rowMap.length : used.rows) - 1);
    const lastC = Math.min(box.c2, used.cols - 1);
    for (let d = box.r1; d <= lastR; d++)
      for (let c = box.c1; c <= lastC; c++) {
        const r = rowAt(d);
        const cell = sheet.rows[r]?.[c];
        if (!cell) continue;
        const v = cell.f ? calc.value(si, r, c) : cell.v;
        if (v !== null && v !== '') filled++;
        if (typeof v === 'number') {
          sum += v;
          count++;
        }
      }
    return { sum, count, filled };
  }, [box.r1, box.r2, box.c1, box.c2, rowMap, used, rowAt, sheet, calc, si]);

  const saveLabel =
    status === 'saving'
      ? t('sheets.status.saving')
      : status === 'error'
        ? t('sheets.status.error')
        : home
          ? dirty
            ? t('sheets.status.pending')
            : t('sheets.status.saved')
          : dirty
            ? t('sheets.status.unsaved')
            : '';

  const fmt = (n: number) => (Math.abs(n) >= 1e15 ? n.toExponential(4) : Number(n.toFixed(4)).toLocaleString());
  const statusEl = (
    <>
      {rowMap && <span className="xs-stat">{t('sheets.status.shown', { n: rowMap.length - headerRow - 1, total: Math.max(used.rows - headerRow - 1, 0) })}</span>}
      {stats && (
        <>
          {stats.count > 0 && <span className="xs-stat">{t('sheets.status.sum', { n: fmt(stats.sum) })}</span>}
          {stats.count > 0 && <span className="xs-stat">{t('sheets.status.avg', { n: fmt(stats.sum / stats.count) })}</span>}
          <span className="xs-stat">{t('sheets.status.count', { n: stats.filled })}</span>
        </>
      )}
    </>
  );

  const addrText = box.r1 === box.r2 && box.c1 === box.c2 ? `${colName(sel.ac)}${rowAt(sel.ar) + 1}` : `${colName(box.c1)}${rowAt(box.r1) + 1}:${colName(box.c2)}${rowAt(box.r2) + 1}`;
  const [addrDraft, setAddrDraft] = useState<string | null>(null);
  const jumpTo = (text: string) => {
    const m = /^\s*([A-Za-z]{1,3})(\d{1,7})(?::([A-Za-z]{1,3})(\d{1,7}))?\s*$/.exec(text);
    if (!m) return;
    const toD = (s: string) => {
      const r = Number(s) - 1;
      const d = shownRow(r);
      return d < 0 ? r : d;
    };
    const ci = (s: string) => s.toUpperCase().split('').reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
    const a = { r: toD(m[2]), c: ci(m[1]) };
    const b = m[3] ? { r: toD(m[4]), c: ci(m[3]) } : a;
    setSelState({ ar: a.r, ac: a.c, fr: b.r, fc: b.c });
    setReveal((n) => n + 1);
    keysRef.current?.focus({ preventScroll: true });
  };

  const barValue = edit ? edit.text : editText(activeCell);
  const curFormat = FORMATS.find((f) => f.z === activeCell?.z)?.key ?? (activeCell?.z ? 'custom' : 'general');

  if (status === 'loading' && wantPath) {
    return (
      <div className="xs-app xs-loading">
        <span className="xs-spinner" />
        <p>{t('sheets.opening', { name: baseName(wantPath) })}</p>
      </div>
    );
  }
  if (loadError && wantPath && !home && !dirty) {
    return (
      <div className="xs-app xs-loading">
        <Icon name="alert" size={28} />
        <p>{t('sheets.toast.openFail')}</p>
        <p className="muted small">{loadError}</p>
        <button type="button" onClick={() => wantRoot && void loadFrom(wantRoot, wantPath)}>
          {t('sheets.retry')}
        </button>
      </div>
    );
  }

  return (
    <div className="xs-app" ref={rootRef}>
      <div className="xs-toolbar" role="toolbar">
        <button type="button" className="ghost small xs-file-btn" onClick={(e) => fileMenu(e.currentTarget.getBoundingClientRect().left, e.currentTarget.getBoundingClientRect().bottom + 4)}>
          <Icon name="menu" size={15} /> {t('sheets.menu.file')}
        </button>
        <span className="xs-sep" />
        <button type="button" className="ghost icon" title={`${t('sheets.undo')} (${MOD}Z)`} aria-label={t('sheets.undo')} disabled={!doc.past.length} onClick={undo}>
          <Icon name="undo" size={15} />
        </button>
        <button type="button" className="ghost icon flip" title={`${t('sheets.redo')} (${MOD}Y)`} aria-label={t('sheets.redo')} disabled={!doc.future.length} onClick={redo}>
          <Icon name="undo" size={15} />
        </button>
        <span className="xs-sep" />
        <select className="xs-format" value={curFormat} aria-label={t('sheets.format.label')} onChange={(e) => setFormat(FORMATS.find((f) => f.key === e.target.value)?.z)}>
          {FORMATS.map((f) => (
            <option key={f.key} value={f.key}>
              {t(`sheets.format.${f.key}`)}
            </option>
          ))}
          {curFormat === 'custom' && <option value="custom">{activeCell?.z}</option>}
        </select>
        <span className="xs-sep" />
        <button type="button" className="ghost icon" title={t('sheets.sortAsc')} aria-label={t('sheets.sortAsc')} onClick={() => sortBy(sel.ac, true)}>
          <Icon name="arrowUp" size={15} />
        </button>
        <button type="button" className="ghost icon" title={t('sheets.sortDesc')} aria-label={t('sheets.sortDesc')} onClick={() => sortBy(sel.ac, false)}>
          <Icon name="arrowDown" size={15} />
        </button>
        <button type="button" className={`ghost small ${filtering ? 'on' : ''}`} aria-pressed={filtering} onClick={toggleFilters} title={t('sheets.filter.hint')}>
          <Icon name="sliders" size={14} /> {t('sheets.filter.button')}
        </button>
        <button
          type="button"
          className={`ghost small ${sheet.freeze ? 'on' : ''}`}
          aria-pressed={!!sheet.freeze}
          title={t('sheets.freeze.hint')}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            const at = menuAt({ clientX: r.left, clientY: r.bottom + 4 });
            setMenu({
              ...at,
              items: [
                { label: t('sheets.freeze.top'), icon: 'pin', onClick: () => commit((w) => updateSheet(w, si, { freeze: 1 })) },
                { label: t('sheets.freeze.here', { n: rowAt(sel.ar) + 1 }), icon: 'rows', disabled: rowAt(sel.ar) === 0, onClick: () => commit((w) => updateSheet(w, si, { freeze: rowAt(sel.ar) })) },
                { label: t('sheets.freeze.off'), icon: 'close', disabled: !sheet.freeze, onClick: () => commit((w) => updateSheet(w, si, { freeze: 0 })) },
              ],
            });
          }}
        >
          <Icon name="pin" size={14} /> {t('sheets.freeze.button')}
        </button>
        <button type="button" className={`ghost small ${sheet.rules.length ? 'on' : ''}`} onClick={() => setDialog({ kind: 'rules' })} title={t('sheets.rules.hint')}>
          <Icon name="clock" size={14} /> {t('sheets.rules.button')}
        </button>
        <button type="button" className="ghost icon" title={`${t('sheets.find.title')} (${MOD}F)`} aria-label={t('sheets.find.title')} onClick={() => setFind({ replace: false })}>
          <Icon name="search" size={15} />
        </button>
        <span className="spacer" />
        {saveLabel && (
          <button type="button" className={`xs-save-state ${status} ${dirty ? 'dirty' : ''}`} onClick={save} title={t('sheets.menu.save')}>
            <Icon name={status === 'error' ? 'alert' : dirty ? 'save' : 'check'} size={13} /> {saveLabel}
          </button>
        )}
      </div>
      <div className="xs-bar">
        <input
          className="xs-addr"
          aria-label={t('sheets.addr')}
          value={addrDraft ?? addrText}
          onFocus={(e) => {
            setAddrDraft(addrText);
            e.currentTarget.select();
          }}
          onChange={(e) => setAddrDraft(e.target.value)}
          onBlur={() => setAddrDraft(null)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') {
              e.preventDefault();
              jumpTo(e.currentTarget.value);
              setAddrDraft(null);
            } else if (e.key === 'Escape') {
              setAddrDraft(null);
              keysRef.current?.focus();
            }
          }}
        />
        <span className="xs-fx">fx</span>
        <textarea
          ref={barRef}
          className={`xs-formula ${formulaWarn ? 'warn' : ''}`}
          aria-label={t('sheets.formulaBar')}
          rows={1}
          spellCheck={false}
          value={barValue}
          title={formulaWarn ? t('sheets.formulaWarn') : undefined}
          onFocus={() => {
            if (!latest.current.edit) startEdit(undefined, 'bar');
            else if (latest.current.edit.from !== 'bar') setEdit({ ...latest.current.edit, from: 'bar' });
          }}
          onChange={(e) => {
            pickSpan.current = null;
            const cur = latest.current.edit;
            if (cur) setEdit({ ...cur, text: e.target.value, from: 'bar', mode: 'edit' });
          }}
          onKeyDown={editorKeys}
          onBlur={(e) => {
            const to = e.relatedTarget as HTMLElement | null;
            if (to === keysRef.current && latest.current.edit?.text.startsWith('=')) return;
            if (to && to.closest('.xs-tabbar')) return;
            if (latest.current.edit?.from === 'bar') finishEdit(null);
          }}
        />
        {formulaWarn && (
          <span className="xs-warn" title={formulaWarn}>
            <Icon name="alert" size={14} />
          </span>
        )}
      </div>
      <div className="xs-main">
        <Grid
          nRows={nRows}
          nCols={nCols}
          freeze={Math.min(sheet.freeze, rowMap ? rowMap.length : sheet.freeze)}
          widths={sheet.widths}
          view={view}
          rowLabel={(d) => rowAt(d) + 1}
          sel={sel}
          onSel={setSel}
          editor={editorEl}
          onPick={onPick}
          onEdit={(r, c) => {
            setSelState({ ar: r, ac: c, fr: r, fc: c });
            latest.current.sel = { ar: r, ac: c, fr: r, fc: c };
            startEdit();
          }}
          onResize={resize}
          onAutoFit={autoFit}
          onContext={onContext}
          filterRow={filtering ? headerRow : null}
          filtered={filteredCols}
          onFilter={(c, r) => {
            const at = menuAt({ clientX: r.left, clientY: r.bottom + 2 });
            setFilterPop({ c, ...at });
          }}
          marks={marks}
          keys={{
            onKeyDown,
            onCopy: (e) => doCopy(e, false),
            onCut: (e) => doCopy(e, true),
            onPaste: (e) => {
              e.preventDefault();
              const text = e.clipboardData.getData('text/plain');
              if (text) pasteText(text);
            },
            onType: (text) => {
              // Keys typed faster than the edit box appears join the edit.
              const cur = latest.current.edit;
              if (cur) setEdit({ ...cur, text: cur.text + text });
              else startEdit(text);
            },
          }}
          keysRef={keysRef}
          reveal={reveal}
          label={t('sheets.gridLabel', { name: sheet.name })}
        />
        {find && (
          <FindPanel
            replace={find.replace}
            opts={findOpts}
            setOpts={(o) => {
              setFindOpts(o);
              setFindStatus('');
            }}
            status={findStatus}
            onNext={findNext}
            onReplace={replaceOne}
            onReplaceAll={replaceAll}
            onClose={() => {
              setFind(null);
              keysRef.current?.focus();
            }}
          />
        )}
      </div>
      <TabBar
        sheets={wb.sheets}
        active={si}
        onPick={(i) => {
          if (wb.sheets[i].id === activeId) return;
          const cur = latest.current.edit;
          if (cur && !cur.text.startsWith('=')) finishEdit(null);
          setActiveId(wb.sheets[i].id);
          setSelState(sel0);
          // Typing a formula: it carries on in the formula bar while cells on this sheet are picked.
          if (cur?.text.startsWith('=')) setEdit({ ...cur, from: 'bar' });
        }}
        onAdd={addTab}
        onRename={renameTab}
        onMove={(a, b) => commit((w) => moveSheet(w, a, b))}
        onMenu={tabMenu}
        status={statusEl}
      />
      <input
        ref={fileInput}
        type="file"
        accept={ACCEPT}
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) void importFile(f);
        }}
      />
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
      {filterPop && (
        <FilterPopup
          title={`${colName(filterPop.c)}${textAt(sheet, si, headerRow, filterPop.c) ? ` · ${textAt(sheet, si, headerRow, filterPop.c)}` : ''}`}
          x={filterPop.x}
          y={filterPop.y}
          choices={filterChoices(filterPop.c)}
          hidden={sheetFilters?.[filterPop.c] ?? new Set()}
          onApply={(h) => {
            setColumnFilter(filterPop.c, h);
            setFilterPop(null);
          }}
          onSort={(asc) => {
            sortBy(filterPop.c, asc);
            setFilterPop(null);
          }}
          onClose={() => setFilterPop(null)}
        />
      )}
      {renamePrompt !== null && (
        <RenamePrompt
          name={wb.sheets[renamePrompt]?.name ?? ''}
          onSubmit={(n) => renameTab(renamePrompt, n)}
          onClose={() => setRenamePrompt(null)}
        />
      )}
      {dialog?.kind === 'rules' && (
        <RulesDialog
          sheet={sheet}
          headers={Array.from({ length: Math.max(used.cols, 1) }, (_, c) => textAt(sheet, si, headerRow, c))}
          onSave={(rules) => commit((w) => updateSheet(w, si, { rules }))}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'open' && (
        <FileDialog
          mode="open"
          start={home ? { root: home.root, dir: parentPath(home.path) } : null}
          onClose={() => setDialog(null)}
          onPick={(place: Place, name: string) => {
            setDialog(null);
            const path = joinPath(place.dir, name);
            // This window keeps its workbook if it has one; the file opens in its own window.
            if (home || dirty || wb.sheets.length > 1 || usedSize(wb.sheets[0]).rows) openApp('sheets', { title: name, props: { root: place.root, path }, key: `sheets:${place.root}:${path}` });
            else void loadFrom(place.root, path);
          }}
        />
      )}
      {dialog?.kind === 'save' && (
        <FileDialog
          mode="save"
          start={home ? { root: home.root, dir: parentPath(home.path) } : pendingHome ? { root: pendingHome.root, dir: parentPath(pendingHome.path) } : null}
          name={/\.xlsx$/i.test(title) ? title : `${stem(title)}.xlsx`}
          onClose={() => setDialog(null)}
          onPick={(place: Place, name: string) => {
            setDialog(null);
            const where = { root: place.root, path: joinPath(place.dir, name) };
            void saveTo(where).then((ok) => {
              if (ok) {
                setPendingHome(null);
                toast('success', tr('sheets.toast.saved', { name }));
              }
            });
          }}
        />
      )}
      {printing && <PrintView title={printing.title} rows={printing.rows} onDone={() => setPrinting(null)} />}
      {extOf(title) !== 'xlsx' && pendingHome && dirty && (
        <div className="xs-banner">
          <Icon name="info" size={14} /> {t('sheets.convertHint', { name: baseName(pendingHome.path) })}
          <button type="button" className="small" onClick={save}>
            {t('sheets.menu.save')}
          </button>
        </div>
      )}
    </div>
  );
}

function RenamePrompt({ name, onSubmit, onClose }: { name: string; onSubmit: (n: string) => string | null; onClose: () => void }) {
  const t = useT();
  const [v, setV] = useState(name);
  const [err, setErr] = useState<string | null>(null);
  return (
    <div className="dialog-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <form
        className="dialog"
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') onClose();
        }}
        onSubmit={(e) => {
          e.preventDefault();
          const p = onSubmit(v);
          if (p) setErr(p);
          else onClose();
        }}
      >
        <h3>{t('sheets.tab.rename')}</h3>
        <label>
          {t('sheets.tab.name')}
          <input autoFocus value={v} maxLength={31} onChange={(e) => (setV(e.target.value), setErr(null))} onFocus={(e) => e.currentTarget.select()} />
        </label>
        {err && <p className="xs-err small">{err}</p>}
        <div className="dialog-actions">
          <button type="button" className="ghost" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button type="submit">{t('sheets.tab.rename')}</button>
        </div>
      </form>
    </div>
  );
}
