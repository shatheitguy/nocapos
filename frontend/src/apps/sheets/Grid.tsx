// Sheets: the grid. Only the cells on screen are drawn (a few hundred, however
// big the sheet), so a 4,000-row × 40-column sheet scrolls as smoothly as an
// empty one. Column letters, row numbers and frozen rows stay put with CSS
// sticky layers, so they never lag behind a fast scroll.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type FormEvent, type PointerEvent, type ReactNode, type MouseEvent as RMouseEvent, type CompositionEvent } from 'react';
import { DEFAULT_WIDTH, MAX_WIDTH, MIN_WIDTH } from './model.ts';
import { colName } from './ref.ts';

export const ROW_H = 24;
export const HEAD_H = 24;

/** A selection in shown rows (a filter hides some): the anchor (active cell) and the far corner. */
export interface Sel {
  ar: number;
  ac: number;
  fr: number;
  fc: number;
}

export const selBox = (s: Sel) => ({ r1: Math.min(s.ar, s.fr), r2: Math.max(s.ar, s.fr), c1: Math.min(s.ac, s.fc), c2: Math.max(s.ac, s.fc) });

export interface CellView {
  text: string;
  cls?: string;
  title?: string;
}

export type HitKind = 'cell' | 'row' | 'col' | 'corner';

export interface GridProps {
  nRows: number;
  nCols: number;
  freeze: number;
  widths: (number | undefined)[];
  /** What a shown cell holds (row is the shown row). */
  view: (r: number, c: number) => CellView | null;
  /** Row number labels (the real row, when a filter hides some). */
  rowLabel: (r: number) => number;
  sel: Sel;
  onSel: (s: Sel) => void;
  /** The edit box, drawn over this cell. */
  editor?: { r: number; c: number; el: ReactNode } | null;
  /** While a formula is being typed, clicking cells adds references: return true when taken. */
  onPick?: (box: { r1: number; c1: number; r2: number; c2: number }, done: boolean) => boolean;
  onEdit: (r: number, c: number) => void;
  onResize: (c: number, w: number) => void;
  onAutoFit: (c: number) => void;
  onContext: (e: RMouseEvent | PointerEvent, kind: HitKind, r: number, c: number) => void;
  /** The header row's filter buttons (null: none). */
  filterRow: number | null;
  filtered: Set<number>;
  onFilter: (c: number, at: DOMRect) => void;
  /** Ranges to outline (references in the formula being typed). */
  marks?: { r1: number; c1: number; r2: number; c2: number; color: string }[];
  keys: {
    onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
    onCopy: (e: ClipboardEvent<HTMLTextAreaElement>) => void;
    onCut: (e: ClipboardEvent<HTMLTextAreaElement>) => void;
    onPaste: (e: ClipboardEvent<HTMLTextAreaElement>) => void;
    /** Typed text (also from an input method) that starts an edit. */
    onType: (text: string) => void;
  };
  keysRef: React.RefObject<HTMLTextAreaElement | null>;
  /** Bumped to scroll the active cell into view. */
  reveal: number;
  label: string;
}

function lowerBound(xs: number[], v: number): number {
  let lo = 0;
  let hi = xs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export const Grid = memo(function Grid(p: GridProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState({ x: 0, y: 0 });
  const [size, setSize] = useState({ w: 800, h: 500 });
  const [drag, setDrag] = useState<{ c: number; w: number } | null>(null);
  const composing = useRef(false);

  const width = useCallback((c: number) => (drag?.c === c ? drag.w : (p.widths[c] ?? DEFAULT_WIDTH)), [drag, p.widths]);
  // Where each column starts (xs[c]) and the total width (xs[nCols]).
  const xs = useMemo(() => {
    const out = new Array<number>(p.nCols + 1);
    out[0] = 0;
    for (let c = 0; c < p.nCols; c++) out[c + 1] = out[c] + width(c);
    return out;
  }, [p.nCols, width]);
  const rowHeadW = Math.max(44, String(Math.max(p.rowLabel(p.nRows - 1), p.nRows)).length * 8 + 18);
  const F = Math.min(p.freeze, p.nRows);
  const totalW = rowHeadW + xs[p.nCols];
  const totalH = HEAD_H + p.nRows * ROW_H;

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  const onScroll = () => {
    const el = scroller.current;
    if (el) setScroll({ x: el.scrollLeft, y: el.scrollTop });
  };

  // What's on screen, with a few extra rows and columns either side.
  const firstRow = Math.max(F, Math.floor(scroll.y / ROW_H) + F - 4);
  const lastRow = Math.min(p.nRows - 1, Math.ceil((scroll.y + size.h - HEAD_H) / ROW_H) + 4);
  const firstCol = Math.max(0, lowerBound(xs, scroll.x) - 2);
  const lastCol = Math.min(p.nCols - 1, lowerBound(xs, scroll.x + size.w - rowHeadW) + 1);

  // Keep the active corner in view after keyboard moves.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    // Whole rows or columns: only follow the other direction.
    const wholeRows = p.sel.ac === 0 && p.sel.fc >= p.nCols - 1;
    const wholeCols = p.sel.ar === 0 && p.sel.fr >= p.nRows - 1;
    const r = Math.min(p.sel.fr, p.nRows - 1);
    const c = Math.min(p.sel.fc, p.nCols - 1);
    if (r >= F && !wholeCols) {
      const top = r * ROW_H;
      const viewTop = el.scrollTop + F * ROW_H;
      const viewBottom = el.scrollTop + el.clientHeight - HEAD_H;
      if (top < viewTop) el.scrollTop = top - F * ROW_H;
      else if (top + ROW_H > viewBottom) el.scrollTop = top + ROW_H - el.clientHeight + HEAD_H;
    }
    if (wholeRows) return;
    const left = xs[c];
    const right = xs[c + 1];
    const viewW = el.clientWidth - rowHeadW;
    if (left < el.scrollLeft) el.scrollLeft = left;
    else if (right > el.scrollLeft + viewW) el.scrollLeft = Math.min(left, right - viewW);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.sel.fr, p.sel.fc, p.reveal]);

  // ---------- pointer ----------
  const hit = useCallback(
    (clientX: number, clientY: number): { kind: HitKind; r: number; c: number } => {
      const el = scroller.current!;
      const rect = el.getBoundingClientRect();
      const x = clientX - rect.left;
      const y = clientY - rect.top;
      const inFrozen = y < HEAD_H + F * ROW_H;
      const r = y < HEAD_H ? -1 : Math.max(0, Math.min(p.nRows - 1, Math.floor((y - HEAD_H + (inFrozen ? 0 : el.scrollTop)) / ROW_H)));
      const c = x < rowHeadW ? -1 : Math.max(0, Math.min(p.nCols - 1, lowerBound(xs, x - rowHeadW + el.scrollLeft) - 1));
      if (r < 0 && c < 0) return { kind: 'corner', r: 0, c: 0 };
      if (r < 0) return { kind: 'col', r: 0, c };
      if (c < 0) return { kind: 'row', r, c: 0 };
      return { kind: 'cell', r, c };
    },
    [F, p.nRows, p.nCols, rowHeadW, xs],
  );

  const dragState = useRef<{ kind: HitKind; pick: boolean; anchor: { r: number; c: number }; timer: number; x: number; y: number } | null>(null);
  const touch = useRef<{ x: number; y: number; t: number; r: number; c: number; last: number } | null>(null);
  const lastTap = useRef({ t: 0, r: -1, c: -1 });

  const selFor = (kind: HitKind, a: { r: number; c: number }, b: { r: number; c: number }): Sel => {
    if (kind === 'row') return { ar: a.r, ac: 0, fr: b.r, fc: p.nCols - 1 };
    if (kind === 'col') return { ar: 0, ac: a.c, fr: p.nRows - 1, fc: b.c };
    return { ar: a.r, ac: a.c, fr: b.r, fc: b.c };
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('.xs-editor, .xs-filter-btn, .xs-resize')) return;
    if (e.button === 2) return;
    const h = hit(e.clientX, e.clientY);
    if (e.pointerType === 'touch') {
      p.keysRef.current?.focus({ preventScroll: true });
      touch.current = { x: e.clientX, y: e.clientY, t: Date.now(), r: h.r, c: h.c, last: 0 };
      return;
    }
    if (h.kind === 'corner') {
      p.keysRef.current?.focus({ preventScroll: true });
      p.onSel({ ar: 0, ac: 0, fr: p.nRows - 1, fc: p.nCols - 1 });
      return;
    }
    e.preventDefault();
    const box = { r1: h.r, c1: h.c, r2: h.r, c2: h.c };
    const pick = h.kind === 'cell' && !!p.onPick?.(box, false);
    // Picking a reference keeps typing in the edit box; otherwise the grid takes the keys.
    if (!pick) p.keysRef.current?.focus({ preventScroll: true });
    if (!pick) {
      if (e.shiftKey) p.onSel(selFor(h.kind, { r: p.sel.ar, c: p.sel.ac }, h));
      else p.onSel(selFor(h.kind, h, h));
    }
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragState.current = { kind: h.kind, pick, anchor: e.shiftKey && !pick ? { r: p.sel.ar, c: p.sel.ac } : h, timer: 0, x: e.clientX, y: e.clientY };
  };

  const extendTo = (clientX: number, clientY: number) => {
    const d = dragState.current;
    if (!d) return;
    const h = hit(clientX, clientY);
    const r = d.kind === 'col' ? p.nRows - 1 : h.r;
    const c = d.kind === 'row' ? p.nCols - 1 : h.c;
    if (d.pick) p.onPick?.({ r1: Math.min(d.anchor.r, r), c1: Math.min(d.anchor.c, c), r2: Math.max(d.anchor.r, r), c2: Math.max(d.anchor.c, c) }, false);
    else p.onSel(selFor(d.kind, d.anchor, { r, c }));
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = dragState.current;
    if (!d) return;
    d.x = e.clientX;
    d.y = e.clientY;
    extendTo(e.clientX, e.clientY);
    // Past the edge: keep scrolling while the button is held.
    const el = scroller.current!;
    const rect = el.getBoundingClientRect();
    const out = e.clientY > rect.bottom - 8 || e.clientY < rect.top + HEAD_H + F * ROW_H || e.clientX > rect.right - 8 || e.clientX < rect.left + rowHeadW;
    if (out && !d.timer) {
      d.timer = window.setInterval(() => {
        const s = dragState.current;
        if (!s) return;
        const rr = el.getBoundingClientRect();
        if (s.y > rr.bottom - 8) el.scrollTop += ROW_H;
        else if (s.y < rr.top + HEAD_H + F * ROW_H && d.kind !== 'col') el.scrollTop -= ROW_H;
        if (s.x > rr.right - 8) el.scrollLeft += 40;
        else if (s.x < rr.left + rowHeadW && d.kind !== 'row') el.scrollLeft -= 40;
        extendTo(s.x, s.y);
      }, 40);
    } else if (!out && d.timer) {
      clearInterval(d.timer);
      d.timer = 0;
    }
  };

  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    const t = touch.current;
    if (t && e.pointerType === 'touch') {
      touch.current = null;
      if (Math.hypot(e.clientX - t.x, e.clientY - t.y) < 10) {
        const h = hit(e.clientX, e.clientY);
        if (h.kind === 'cell' && p.onPick?.({ r1: h.r, c1: h.c, r2: h.r, c2: h.c }, true)) return;
        p.onSel(selFor(h.kind === 'corner' ? 'cell' : h.kind, h, h));
        const now = Date.now();
        if (h.kind === 'cell' && now - lastTap.current.t < 400 && lastTap.current.r === h.r && lastTap.current.c === h.c) p.onEdit(h.r, h.c);
        lastTap.current = { t: now, r: h.r, c: h.c };
      }
      return;
    }
    const d = dragState.current;
    if (!d) return;
    if (d.timer) clearInterval(d.timer);
    dragState.current = null;
    if (d.pick) p.onPick?.({ r1: 0, c1: 0, r2: 0, c2: 0 }, true);
  };

  const onDoubleClick = (e: RMouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('.xs-editor, .xs-filter-btn, .xs-resize')) return;
    const h = hit(e.clientX, e.clientY);
    if (h.kind === 'cell') p.onEdit(h.r, h.c);
  };

  const onContextMenu = (e: RMouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('.xs-editor')) return;
    e.preventDefault();
    const h = hit(e.clientX, e.clientY);
    const b = selBox(p.sel);
    const inside = h.r >= b.r1 && h.r <= b.r2 && h.c >= b.c1 && h.c <= b.c2;
    if (!inside || h.kind !== 'cell') p.onSel(selFor(h.kind === 'corner' ? 'cell' : h.kind, h, h));
    p.onContext(e, h.kind, h.r, h.c);
  };

  // Long press on a phone: the context menu.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    let timer = 0;
    const start = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      const t0 = e.touches[0];
      timer = window.setTimeout(() => {
        const h = hit(t0.clientX, t0.clientY);
        p.onSel(selFor(h.kind === 'corner' ? 'cell' : h.kind, h, h));
        p.onContext({ clientX: t0.clientX, clientY: t0.clientY, preventDefault() {} } as unknown as RMouseEvent, h.kind, h.r, h.c);
        touch.current = null;
      }, 550);
    };
    const cancel = () => clearTimeout(timer);
    el.addEventListener('touchstart', start, { passive: true });
    el.addEventListener('touchmove', cancel, { passive: true });
    el.addEventListener('touchend', cancel);
    return () => {
      el.removeEventListener('touchstart', start);
      el.removeEventListener('touchmove', cancel);
      el.removeEventListener('touchend', cancel);
      clearTimeout(timer);
    };
  });

  // ---------- column resize ----------
  const startResize = (e: PointerEvent<HTMLSpanElement>, c: number) => {
    e.stopPropagation();
    e.preventDefault();
    const x0 = e.clientX;
    const w0 = width(c);
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    let w = w0;
    const move = (ev: globalThis.PointerEvent) => {
      w = Math.round(Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, w0 + ev.clientX - x0)));
      setDrag({ c, w });
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      setDrag(null);
      if (w !== w0) p.onResize(c, w);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };

  // ---------- drawing ----------
  const box = selBox(p.sel);
  const cellsFor = (r1: number, r2: number) => {
    const out: ReactNode[] = [];
    for (let r = r1; r <= r2; r++) {
      const top = HEAD_H + r * ROW_H;
      for (let c = firstCol; c <= lastCol; c++) {
        const v = p.view(r, c);
        const filterBtn = p.filterRow === r;
        if (!v && !filterBtn) continue;
        out.push(
          <div key={`${r}:${c}`} className={`xs-cell ${v?.cls ?? ''} ${filterBtn ? 'has-filter' : ''}`} style={{ left: rowHeadW + xs[c], top, width: xs[c + 1] - xs[c] }} title={v?.title}>
            {v?.text}
            {filterBtn && (
              <button
                type="button"
                className={`xs-filter-btn ${p.filtered.has(c) ? 'on' : ''}`}
                aria-label={p.label}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => p.onFilter(c, (e.currentTarget as HTMLElement).getBoundingClientRect())}
              >
                <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true">
                  {p.filtered.has(c) ? <path d="M1 2h10L7 6.5V11L5 10V6.5z" fill="currentColor" /> : <path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.6" />}
                </svg>
              </button>
            )}
          </div>,
        );
      }
    }
    return out;
  };

  const vlines = (height: number, r1: number, r2: number) => {
    const out: ReactNode[] = [];
    for (let r = r1; r <= r2; r++) out.push(<div key={`h${r}`} className="xs-hline" style={{ top: HEAD_H + (r + 1) * ROW_H - 1, width: totalW }} />);
    for (let c = firstCol; c <= lastCol; c++) out.push(<div key={`v${c}`} className="xs-vline" style={{ left: rowHeadW + xs[c + 1] - 1, height }} />);
    return out;
  };

  const rect = (r1: number, r2: number, c1: number, c2: number) => ({
    left: rowHeadW + xs[Math.max(0, Math.min(c1, p.nCols - 1))],
    top: HEAD_H + r1 * ROW_H,
    width: xs[Math.min(c2, p.nCols - 1) + 1] - xs[Math.max(0, Math.min(c1, p.nCols - 1))],
    height: (r2 - r1 + 1) * ROW_H,
  });

  /** The selection (and active cell) within rows lo..hi. */
  const selection = (lo: number, hi: number) => {
    const r1 = Math.max(box.r1, lo);
    const r2 = Math.min(box.r2, hi);
    const out: ReactNode[] = [];
    if (r1 <= r2 && (box.r1 !== box.r2 || box.c1 !== box.c2)) out.push(<div key="sel" className="xs-sel" style={rect(r1, r2, box.c1, box.c2)} />);
    if (p.sel.ar >= lo && p.sel.ar <= hi) out.push(<div key="act" className="xs-active" style={rect(p.sel.ar, p.sel.ar, p.sel.ac, p.sel.ac)} />);
    for (const [i, m] of (p.marks ?? []).entries()) {
      const a = Math.max(m.r1, lo);
      const b = Math.min(m.r2, hi, p.nRows - 1);
      if (a <= b && m.c1 < p.nCols) out.push(<div key={`m${i}`} className="xs-mark" style={{ ...rect(a, b, m.c1, Math.min(m.c2, p.nCols - 1)), borderColor: m.color, background: `color-mix(in srgb, ${m.color} 10%, transparent)` }} />);
    }
    return out;
  };

  const editorAt = (lo: number, hi: number) => {
    const ed = p.editor;
    if (!ed || ed.r < lo || ed.r > hi) return null;
    const r = rect(ed.r, ed.r, ed.c, ed.c);
    return (
      <div className="xs-editor" style={{ left: r.left, top: r.top, minWidth: r.width, minHeight: r.height, maxWidth: Math.max(r.width, 520) }}>
        {ed.el}
      </div>
    );
  };

  const colHeads: ReactNode[] = [];
  for (let c = firstCol; c <= lastCol; c++) {
    const on = c >= box.c1 && c <= box.c2;
    const full = box.r1 === 0 && box.r2 === p.nRows - 1;
    colHeads.push(
      <div key={c} className={`xs-colhead ${on ? (full ? 'full' : 'on') : ''}`} style={{ left: rowHeadW + xs[c], width: xs[c + 1] - xs[c] }}>
        {colName(c)}
        <span className="xs-resize" onPointerDown={(e) => startResize(e, c)} onDoubleClick={() => p.onAutoFit(c)} />
      </div>,
    );
  }
  const rowHead = (r: number) => {
    const on = r >= box.r1 && r <= box.r2;
    const full = box.c1 === 0 && box.c2 === p.nCols - 1;
    return (
      <div key={r} className={`xs-rowhead ${on ? (full ? 'full' : 'on') : ''}`} style={{ top: HEAD_H + r * ROW_H, width: rowHeadW }}>
        {p.rowLabel(r)}
      </div>
    );
  };
  const frozenHeads: ReactNode[] = [];
  for (let r = 0; r < F; r++) frozenHeads.push(rowHead(r));
  const bodyHeads: ReactNode[] = [];
  for (let r = firstRow; r <= lastRow; r++) bodyHeads.push(rowHead(r));

  const onInput = (e: FormEvent<HTMLTextAreaElement>) => {
    if (composing.current) return;
    const ta = e.currentTarget;
    const text = ta.value;
    ta.value = '';
    // A line break or tab that slipped in (Enter in another field) isn't typing.
    if (text && !/^[\r\n\t]+$/.test(text)) p.keys.onType(text);
  };

  return (
    <div className="xs-gridwrap">
      <textarea
        ref={p.keysRef}
        className="xs-keys"
        aria-label={p.label}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        onKeyDown={p.keys.onKeyDown}
        onCopy={p.keys.onCopy}
        onCut={p.keys.onCut}
        onPaste={p.keys.onPaste}
        onInput={onInput}
        onCompositionStart={() => (composing.current = true)}
        onCompositionEnd={(e: CompositionEvent<HTMLTextAreaElement>) => {
          composing.current = false;
          const ta = e.currentTarget;
          if (ta.value) {
            p.keys.onType(ta.value);
            ta.value = '';
          }
        }}
      />
      <div
        ref={scroller}
        className="xs-scroll"
        onScroll={onScroll}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDoubleClick={onDoubleClick}
        onContextMenu={onContextMenu}
      >
        <div className="xs-inner" style={{ width: totalW, height: totalH }}>
          <div className="xs-top" style={{ width: totalW }}>
            <div className="xs-colheads" style={{ width: totalW }}>
              {colHeads}
            </div>
            {F > 0 && (
              <div className="xs-frozen" style={{ width: totalW, height: HEAD_H + F * ROW_H }}>
                {cellsFor(0, F - 1)}
                {vlines(HEAD_H + F * ROW_H, 0, F - 2)}
                {selection(0, F - 1)}
                {editorAt(0, F - 1)}
              </div>
            )}
            <div className="xs-corner-layer" style={{ height: 0 }}>
              <div className="xs-corner" style={{ width: rowHeadW }} />
              {frozenHeads}
            </div>
          </div>
          <div className="xs-left">{bodyHeads}</div>
          <div className="xs-body">
            {cellsFor(firstRow, lastRow)}
            {vlines(totalH, firstRow, lastRow)}
            {selection(F, p.nRows - 1)}
            {editorAt(F, p.nRows - 1)}
          </div>
        </div>
      </div>
    </div>
  );
});
