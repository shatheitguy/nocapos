import { useEffect, useRef, useState } from 'react';
import type { ScreenWatcher } from '../api/screen';
import { subscribe } from '../api/socket';
import { Icon } from '../components/Icon';
import { tr, useT } from '../i18n';
import { toast } from '../state/toasts';

/**
 * On NoCap Desktop: who is viewing (or controlling) this screen from the
 * Screen app right now. A pill stays at the top of the screen while anyone
 * is, and a notice says so when someone starts. Everyone signed in on the
 * screen sees it, whatever their role.
 */
export function ScreenWatch() {
  const t = useT();
  const [list, setList] = useState<ScreenWatcher[]>([]);
  const seen = useRef<Set<string> | null>(null);

  useEffect(
    () =>
      subscribe('screen.watchers', (data) => {
        const d = data as { watchers?: ScreenWatcher[] };
        const l = Array.isArray(d.watchers) ? d.watchers : [];
        const keys = new Set(l.map((w) => `${w.name}|${w.control}|${w.since}`));
        // The first list is what was already going on: no notice for it.
        if (seen.current) {
          for (const w of l) {
            if (!seen.current.has(`${w.name}|${w.control}|${w.since}`)) {
              toast('info', tr(w.control ? 'scr.watch.startedCtl' : 'scr.watch.started', { name: w.name }));
            }
          }
        }
        seen.current = keys;
        setList(l);
      }),
    [],
  );

  if (list.length === 0) return null;
  const names = [...new Set(list.map((w) => w.name))];
  const ctl = list.some((w) => w.control);
  const label =
    names.length === 1
      ? t(ctl ? 'scr.watch.oneCtl' : 'scr.watch.one', { name: names[0] })
      : t('scr.watch.many', { n: names.length });
  return (
    <div className={`screen-watch glass ${ctl ? 'ctl' : ''}`} role="status" aria-live="polite" title={t('scr.watch.title', { list: names.join(', ') })}>
      <span className="screen-watch-dot" aria-hidden="true" />
      <Icon name={ctl ? 'pointer' : 'eye'} size={14} />
      <span>{label}</span>
    </div>
  );
}
