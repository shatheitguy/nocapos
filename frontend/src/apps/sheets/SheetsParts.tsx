// Sheets: the pieces around the grid: the sheet tabs, a column's filter list,
// find and replace, date highlights, the open/save location picker and the
// print view.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { fileApi, joinPath, parentPath, type FileEntry, type FileRoot } from '../../api/files';
import { Icon } from '../../components/Icon';
import { Modal } from '../../components/Modal';
import { useT } from '../../i18n';
import { isHomeDir } from '../../lib/fileRoots';
import { colName } from './ref.ts';
import { isSheetFile } from './io.ts';
import type { DateRule, Sheet } from './model.ts';

// ---------- sheet tabs ----------

export function TabBar({
  sheets,
  active,
  onPick,
  onAdd,
  onRename,
  onMove,
  onMenu,
  status,
}: {
  sheets: Sheet[];
  active: number;
  onPick: (i: number) => void;
  onAdd: () => void;
  onRename: (i: number, name: string) => string | null;
  onMove: (from: number, to: number) => void;
  onMenu: (i: number, x: number, y: number) => void;
  status: ReactNode;
}) {
  const t = useT();
  const [renaming, setRenaming] = useState<number | null>(null);
  const [draft, setDraft] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const dragFrom = useRef<number | null>(null);
  const strip = useRef<HTMLDivElement>(null);

  // Keep the active tab in view.
  useEffect(() => {
    const el = strip.current?.querySelector<HTMLElement>('.xs-tab.on');
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [active, sheets.length]);

  const startRename = (i: number) => {
    setRenaming(i);
    setDraft(sheets[i].name);
    setProblem(null);
  };
  const finish = (ok: boolean) => {
    if (renaming === null) return;
    if (ok) {
      const err = onRename(renaming, draft);
      if (err) {
        setProblem(err);
        return;
      }
    }
    setRenaming(null);
  };

  const drop = (e: DragEvent, i: number) => {
    e.preventDefault();
    setOver(null);
    const from = dragFrom.current;
    dragFrom.current = null;
    if (from === null || from === i) return;
    onMove(from, i);
  };

  return (
    <div className="xs-tabbar">
      <button type="button" className="xs-tab-add" onClick={onAdd} title={t('sheets.tab.add')} aria-label={t('sheets.tab.add')}>
        <Icon name="plus" size={15} />
      </button>
      <div className="xs-tabs" ref={strip} role="tablist">
        {sheets.map((s, i) =>
          renaming === i ? (
            <span key={s.id} className="xs-tab on editing">
              <input
                autoFocus
                value={draft}
                maxLength={31}
                aria-label={t('sheets.tab.rename')}
                aria-invalid={!!problem}
                title={problem ?? undefined}
                onChange={(e) => {
                  setDraft(e.target.value);
                  setProblem(null);
                }}
                onFocus={(e) => e.currentTarget.select()}
                onBlur={() => finish(true)}
                onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
                  e.stopPropagation();
                  if (e.key === 'Enter') finish(true);
                  else if (e.key === 'Escape') finish(false);
                }}
              />
              {problem && <span className="xs-tab-problem">{problem}</span>}
            </span>
          ) : (
            <button
              key={s.id}
              type="button"
              role="tab"
              aria-selected={i === active}
              className={`xs-tab ${i === active ? 'on' : ''} ${s.hidden ? 'hidden-sheet' : ''} ${over === i ? 'drop' : ''}`}
              draggable
              onDragStart={(e) => {
                dragFrom.current = i;
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', s.name);
              }}
              onDragOver={(e) => {
                if (dragFrom.current === null) return;
                e.preventDefault();
                setOver(i);
              }}
              onDragLeave={() => setOver((o) => (o === i ? null : o))}
              onDrop={(e) => drop(e, i)}
              onDragEnd={() => {
                dragFrom.current = null;
                setOver(null);
              }}
              onClick={() => onPick(i)}
              onDoubleClick={() => startRename(i)}
              onContextMenu={(e) => {
                e.preventDefault();
                onPick(i);
                onMenu(i, e.clientX, e.clientY);
              }}
              title={s.hidden ? t('sheets.tab.hiddenHint') : undefined}
            >
              {s.name}
              {i === active && (
                <span
                  className="xs-tab-more"
                  role="button"
                  tabIndex={-1}
                  aria-label={t('sheets.tab.menu')}
                  onClick={(e) => {
                    e.stopPropagation();
                    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                    onMenu(i, r.left, r.top);
                  }}
                >
                  <Icon name="chevronUp" size={12} />
                </span>
              )}
            </button>
          ),
        )}
      </div>
      <div className="xs-status">{status}</div>
    </div>
  );
}

// ---------- a column's filter ----------

export interface FilterChoice {
  text: string;
  count: number;
}

export function FilterPopup({
  title,
  x,
  y,
  choices,
  hidden,
  onApply,
  onSort,
  onClose,
}: {
  title: string;
  x: number;
  y: number;
  choices: FilterChoice[];
  hidden: Set<string>;
  onApply: (hidden: Set<string>) => void;
  onSort: (asc: boolean) => void;
  onClose: () => void;
}) {
  const t = useT();
  const box = useRef<HTMLDivElement>(null);
  const [q, setQ] = useState('');
  const [off, setOff] = useState<Set<string>>(() => new Set(hidden));
  const [pos, setPos] = useState({ x, y });
  const LIMIT = 1000;

  useLayoutEffect(() => {
    const el = box.current;
    const parent = el?.offsetParent as HTMLElement | null;
    if (!el || !parent) return;
    setPos({ x: Math.max(4, Math.min(x, parent.clientWidth - el.offsetWidth - 4)), y: Math.max(4, Math.min(y, parent.clientHeight - el.offsetHeight - 4)) });
  }, [x, y]);

  useEffect(() => {
    const down = (e: PointerEvent) => !box.current?.contains(e.target as Node) && onClose();
    window.addEventListener('pointerdown', down, true);
    return () => window.removeEventListener('pointerdown', down, true);
  }, [onClose]);

  const shown = useMemo(() => {
    const k = q.trim().toLowerCase();
    return k ? choices.filter((c) => c.text.toLowerCase().includes(k)) : choices;
  }, [choices, q]);

  const toggle = (text: string) =>
    setOff((s) => {
      const n = new Set(s);
      if (n.has(text)) n.delete(text);
      else n.add(text);
      return n;
    });
  const setAll = (on: boolean) =>
    setOff((s) => {
      const n = new Set(s);
      for (const c of shown) {
        if (on) n.delete(c.text);
        else n.add(c.text);
      }
      return n;
    });
  // With a search typed, OK keeps only what it found.
  const apply = () => {
    if (q.trim()) {
      const keep = new Set(shown.map((c) => c.text));
      onApply(new Set(choices.filter((c) => !keep.has(c.text) || off.has(c.text)).map((c) => c.text)));
    } else onApply(off);
  };

  return (
    <div
      ref={box}
      className="xs-popup xs-filter"
      style={{ left: pos.x, top: pos.y }}
      role="dialog"
      aria-label={title}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape') onClose();
        if (e.key === 'Enter') apply();
      }}
    >
      <div className="xs-popup-title">{title}</div>
      <div className="xs-filter-sort">
        <button type="button" className="ghost small" onClick={() => onSort(true)}>
          <Icon name="arrowUp" size={13} /> {t('sheets.sortAsc')}
        </button>
        <button type="button" className="ghost small" onClick={() => onSort(false)}>
          <Icon name="arrowDown" size={13} /> {t('sheets.sortDesc')}
        </button>
      </div>
      <input type="search" autoFocus placeholder={t('sheets.filter.search')} value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="xs-filter-all">
        <button type="button" className="link" onClick={() => setAll(true)}>
          {t('sheets.filter.all')}
        </button>
        <button type="button" className="link" onClick={() => setAll(false)}>
          {t('sheets.filter.none')}
        </button>
      </div>
      <div className="xs-filter-list">
        {shown.slice(0, LIMIT).map((c) => (
          <label key={c.text} className="xs-filter-item">
            <input type="checkbox" checked={!off.has(c.text)} onChange={() => toggle(c.text)} />
            <span className={`ellipsis ${c.text ? '' : 'muted'}`}>{c.text || t('sheets.filter.blank')}</span>
            <span className="muted small">{c.count}</span>
          </label>
        ))}
        {shown.length > LIMIT && <p className="muted small">{t('sheets.filter.more', { n: shown.length - LIMIT })}</p>}
        {!shown.length && <p className="muted small">{t('sheets.filter.nothing')}</p>}
      </div>
      <div className="xs-popup-actions">
        <button type="button" className="ghost small" onClick={() => onApply(new Set())}>
          {t('sheets.filter.clear')}
        </button>
        <span className="spacer" />
        <button type="button" className="ghost small" onClick={onClose}>
          {t('common.cancel')}
        </button>
        <button type="button" className="small" onClick={apply}>
          {t('common.ok')}
        </button>
      </div>
    </div>
  );
}

// ---------- find and replace ----------

export interface FindOpts {
  q: string;
  rep: string;
  cased: boolean;
  whole: boolean;
  all: boolean;
}

export function FindPanel({
  replace,
  opts,
  setOpts,
  status,
  onNext,
  onReplace,
  onReplaceAll,
  onClose,
}: {
  replace: boolean;
  opts: FindOpts;
  setOpts: (o: FindOpts) => void;
  status: string;
  onNext: (back: boolean) => void;
  onReplace: () => void;
  onReplaceAll: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const [showRep, setShowRep] = useState(replace);
  useEffect(() => setShowRep((s) => s || replace), [replace]);
  return (
    <div
      className="xs-find"
      role="search"
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape') onClose();
      }}
    >
      <div className="xs-find-row">
        <button type="button" className="ghost icon small" aria-label={t('sheets.find.toggleReplace')} onClick={() => setShowRep((s) => !s)}>
          <Icon name={showRep ? 'chevronDown' : 'chevronRight'} size={14} />
        </button>
        <input
          type="search"
          autoFocus
          placeholder={t('sheets.find.placeholder')}
          value={opts.q}
          onChange={(e) => setOpts({ ...opts, q: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              onNext(e.shiftKey);
            }
          }}
        />
        <span className="xs-find-status muted small">{status}</span>
        <button type="button" className="ghost icon small" aria-label={t('sheets.find.prev')} title={t('sheets.find.prev')} onClick={() => onNext(true)}>
          <Icon name="chevronUp" size={14} />
        </button>
        <button type="button" className="ghost icon small" aria-label={t('sheets.find.next')} title={t('sheets.find.next')} onClick={() => onNext(false)}>
          <Icon name="chevronDown" size={14} />
        </button>
        <button type="button" className="ghost icon small" aria-label={t('common.close')} onClick={onClose}>
          <Icon name="close" size={14} />
        </button>
      </div>
      {showRep && (
        <div className="xs-find-row">
          <span className="xs-find-pad" />
          <input
            placeholder={t('sheets.find.replaceWith')}
            value={opts.rep}
            onChange={(e) => setOpts({ ...opts, rep: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                onReplace();
              }
            }}
          />
          <button type="button" className="ghost small" onClick={onReplace}>
            {t('sheets.find.replace')}
          </button>
          <button type="button" className="ghost small" onClick={onReplaceAll}>
            {t('sheets.find.replaceAll')}
          </button>
        </div>
      )}
      <div className="xs-find-row xs-find-opts">
        <label>
          <input type="checkbox" checked={opts.cased} onChange={(e) => setOpts({ ...opts, cased: e.target.checked })} /> {t('sheets.find.case')}
        </label>
        <label>
          <input type="checkbox" checked={opts.whole} onChange={(e) => setOpts({ ...opts, whole: e.target.checked })} /> {t('sheets.find.whole')}
        </label>
        <label>
          <input type="checkbox" checked={opts.all} onChange={(e) => setOpts({ ...opts, all: e.target.checked })} /> {t('sheets.find.all')}
        </label>
      </div>
    </div>
  );
}

// ---------- date highlights ----------

export function RulesDialog({ sheet, headers, onSave, onClose }: { sheet: Sheet; headers: string[]; onSave: (rules: DateRule[]) => void; onClose: () => void }) {
  const t = useT();
  const [rules, setRules] = useState<DateRule[]>(sheet.rules);
  const [col, setCol] = useState(() => {
    const guess = headers.findIndex((h) => /expir|valid|due|renew/i.test(h));
    return guess >= 0 ? guess : 0;
  });
  const [days, setDays] = useState(30);
  const label = (c: number) => `${colName(c)}${headers[c] ? ` · ${headers[c]}` : ''}`;
  const add = () => {
    if (!Number.isFinite(days) || days < 0) return;
    setRules((rs) => [...rs.filter((r) => r.col !== col), { col, days: Math.round(days) }].sort((a, b) => a.col - b.col));
  };
  return (
    <Modal
      title={t('sheets.rules.title')}
      icon="clock"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="ghost" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            onClick={() => {
              onSave(rules);
              onClose();
            }}
          >
            {t('sheets.save')}
          </button>
        </>
      }
    >
      <div className="xs-rules">
        <p className="muted">{t('sheets.rules.hint')}</p>
        <div className="xs-rules-legend">
          <span className="xs-chip past">{t('sheets.rules.past')}</span>
          <span className="xs-chip soon">{t('sheets.rules.soon')}</span>
        </div>
        <div className="xs-rules-add">
          <label>
            {t('sheets.rules.column')}
            <select value={col} onChange={(e) => setCol(Number(e.target.value))}>
              {headers.map((_, c) => (
                <option key={c} value={c}>
                  {label(c)}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('sheets.rules.days')}
            <input type="number" min={0} max={3650} value={days} onChange={(e) => setDays(Number(e.target.value))} />
          </label>
          <button type="button" className="small" onClick={add}>
            <Icon name="plus" size={14} /> {t('sheets.rules.add')}
          </button>
        </div>
        {rules.length ? (
          <ul className="xs-rules-list">
            {rules.map((r) => (
              <li key={r.col}>
                <b>{label(r.col)}</b>
                <span className="muted">{t('sheets.rules.within', { n: r.days })}</span>
                <button type="button" className="ghost icon small" aria-label={t('sheets.rules.remove')} onClick={() => setRules((rs) => rs.filter((x) => x.col !== r.col))}>
                  <Icon name="trash" size={14} />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted small">{t('sheets.rules.none')}</p>
        )}
      </div>
    </Modal>
  );
}

// ---------- where to open from / save to ----------

export interface Place {
  root: string;
  dir: string;
}

export function FileDialog({
  mode,
  start,
  name: initialName,
  onPick,
  onClose,
}: {
  mode: 'open' | 'save';
  start?: Place | null;
  name?: string;
  onPick: (place: Place, name: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [roots, setRoots] = useState<FileRoot[] | null>(null);
  const [at, setAt] = useState<Place | null>(start ?? null);
  const [entries, setEntries] = useState<FileEntry[] | null>(null);
  const [error, setError] = useState('');
  const [name, setName] = useState(initialName ?? '');
  const [picked, setPicked] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void fileApi.roots().then((r) => {
      if (!r.ok) return setError(r.error ?? t('sheets.file.cantList'));
      const usable = r.data.filter((x) => x.id !== 'system' && !(mode === 'save' && x.read_only));
      setRoots(usable);
      setAt((cur) => cur ?? { root: (usable.find((x) => x.kind === 'home') ?? usable[0])?.id ?? '', dir: '/' });
    });
  }, [mode, t]);

  useEffect(() => {
    if (!at?.root) return;
    let live = true;
    setEntries(null);
    setError('');
    void fileApi.list(at.root, at.dir).then((r) => {
      if (!live) return;
      if (!r.ok) {
        setError(r.error ?? t('sheets.file.cantList'));
        setEntries([]);
        return;
      }
      const list = r.data.entries.filter((e) => !e.name.startsWith('.') && (e.dir || (mode === 'open' ? isSheetFile(e.name) : e.name.toLowerCase().endsWith('.xlsx'))));
      list.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.dir ? -1 : 1));
      setEntries(list);
    });
    return () => {
      live = false;
    };
  }, [at, mode, t]);

  useEffect(() => {
    if (mode !== 'save') return;
    const el = input.current;
    if (!el) return;
    el.focus();
    const dot = el.value.lastIndexOf('.');
    el.setSelectionRange(0, dot > 0 ? dot : el.value.length);
  }, [mode]);

  const rootName = (id: string) => {
    const r = roots?.find((x) => x.id === id);
    return r?.kind === 'home' || isHomeDir(id) ? t('sheets.file.home') : (r?.name ?? id);
  };
  const crumbs = at ? at.dir.split('/').filter(Boolean) : [];
  const fileName = () => {
    const n = name.trim();
    if (!n) return '';
    return /\.xlsx$/i.test(n) ? n : `${n}.xlsx`;
  };
  const submit = () => {
    if (!at) return;
    if (mode === 'open') {
      if (picked) onPick(at, picked);
      return;
    }
    const n = fileName();
    if (!n || /[\\/]/.test(n)) return;
    onPick(at, n);
  };

  return (
    <Modal
      title={mode === 'open' ? t('sheets.file.openTitle') : t('sheets.file.saveTitle')}
      icon={mode === 'open' ? 'folder' : 'save'}
      wide
      onClose={onClose}
      footer={
        <>
          {mode === 'save' && (
            <input
              ref={input}
              className="xs-file-name"
              value={name}
              aria-label={t('sheets.file.name')}
              placeholder={t('sheets.file.name')}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && submit()}
            />
          )}
          <span className="spacer" />
          <button type="button" className="ghost" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button type="button" disabled={mode === 'open' ? !picked : !fileName()} onClick={submit}>
            {mode === 'open' ? t('sheets.file.open') : t('sheets.save')}
          </button>
        </>
      }
    >
      <div className="xs-files">
        <div className="xs-files-bar">
          <select
            value={at?.root ?? ''}
            aria-label={t('sheets.file.where')}
            onChange={(e) => {
              setPicked(null);
              setAt({ root: e.target.value, dir: '/' });
            }}
          >
            {(roots ?? []).map((r) => (
              <option key={r.id} value={r.id}>
                {rootName(r.id)}
              </option>
            ))}
          </select>
          <nav className="xs-crumbs">
            <button type="button" className="link" onClick={() => at && setAt({ ...at, dir: '/' })}>
              {at ? rootName(at.root) : ''}
            </button>
            {crumbs.map((c, i) => (
              <span key={i}>
                <Icon name="chevronRight" size={12} />
                <button type="button" className="link" onClick={() => at && setAt({ ...at, dir: `/${crumbs.slice(0, i + 1).join('/')}` })}>
                  {c}
                </button>
              </span>
            ))}
          </nav>
          {at && at.dir !== '/' && (
            <button type="button" className="ghost icon small" aria-label={t('sheets.file.up')} onClick={() => setAt({ ...at, dir: parentPath(at.dir) })}>
              <Icon name="arrowUp" size={14} />
            </button>
          )}
        </div>
        <div className="xs-files-list" role="listbox">
          {error && <p className="muted">{error}</p>}
          {!entries && !error && <p className="muted">{t('sheets.loading')}</p>}
          {entries?.length === 0 && !error && <p className="muted small">{mode === 'open' ? t('sheets.file.emptyOpen') : t('sheets.file.emptySave')}</p>}
          {entries?.map((e) => (
            <button
              key={e.name}
              type="button"
              role="option"
              aria-selected={picked === e.name}
              className={`xs-files-item ${picked === e.name ? 'on' : ''}`}
              onClick={() => {
                if (e.dir) {
                  setPicked(null);
                  if (at) setAt({ ...at, dir: joinPath(at.dir, e.name) });
                } else if (mode === 'open') setPicked(e.name);
                else setName(e.name);
              }}
              onDoubleClick={() => {
                if (!e.dir && at) onPick(at, e.name);
              }}
            >
              <Icon name={e.dir ? 'folder' : 'fileText'} size={16} />
              <span className="ellipsis">{e.name}</span>
            </button>
          ))}
        </div>
      </div>
    </Modal>
  );
}

// ---------- print ----------

/** The sheet as a plain table, shown only when printing (to paper or a PDF). */
export function PrintView({ title, rows, onDone }: { title: string; rows: string[][]; onDone: () => void }) {
  useEffect(() => {
    document.documentElement.setAttribute('data-xs-print', '');
    const done = () => {
      document.documentElement.removeAttribute('data-xs-print');
      onDone();
    };
    const timer = window.setTimeout(() => {
      window.addEventListener('afterprint', done, { once: true });
      window.print();
      // Some engines never send afterprint: clean up anyway.
      window.setTimeout(done, 1500);
    }, 50);
    return () => {
      clearTimeout(timer);
      document.documentElement.removeAttribute('data-xs-print');
    };
  }, [onDone]);
  return createPortal(
    <div className="xs-print-root">
      <h1>{title}</h1>
      <table>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {r.map((c, j) => (i === 0 ? <th key={j}>{c}</th> : <td key={j}>{c}</td>))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>,
    document.body,
  );
}
