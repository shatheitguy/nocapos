import { useCallback, useEffect, useRef, useState } from 'react';
import type RFB from '@novnc/novnc';
import { screenApi, screenSocketURL, type ScreenOutput, type ScreenStatus, type ScreenWatcher } from '../api/screen';
import { subscribe } from '../api/socket';
import { Icon } from '../components/Icon';
import { useT } from '../i18n';
import { openApp } from './meta';
import { toast } from '../state/toasts';

// Screen: exactly what the monitor plugged into this server shows, live: the
// sign-in screen, whoever is signed in, any of its monitors. It opens as a
// viewer; "Take control" sends the keyboard and pointer too. The picture is
// the screen server's own VNC stream inside alfad's signed-in WebSocket
// (nothing listens on the network for it); the browser side is the noVNC
// client, loaded only when the app opens. When the screen's session changes
// (a sign-in or sign-out) the stream ends and the app follows the screen to
// the new session by itself. Whoever watches shows on the screen itself.

type Phase = 'loading' | 'connecting' | 'switching' | 'connected' | 'closed' | 'error';
type Scale = 'fit' | 'real';
type Quality = 'low' | 'balanced' | 'best';

/** How many times in a row the app follows the screen before giving up. */
const MAX_FOLLOW = 30;
/** How many times a stream that never showed a picture is tried again. */
const MAX_RETRY = 8;

const QUALITY: Record<Quality, { quality: number; compression: number }> = {
  low: { quality: 3, compression: 9 },
  balanced: { quality: 6, compression: 2 },
  best: { quality: 9, compression: 0 },
};

const PREF_KEY = 'nocap.screen';
function loadPrefs(): { scale: Scale; quality: Quality } {
  try {
    const p = JSON.parse(localStorage.getItem(PREF_KEY) ?? '{}') as { scale?: Scale; quality?: Quality };
    return { scale: p.scale === 'real' ? 'real' : 'fit', quality: p.quality && p.quality in QUALITY ? p.quality : 'balanced' };
  } catch {
    return { scale: 'fit', quality: 'balanced' };
  }
}

export function Screen() {
  const t = useT();
  const root = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<RFB | null>(null);
  const follows = useRef(0);
  const lastClip = useRef('');
  const [status, setStatus] = useState<ScreenStatus | null>(null);
  const [statusErr, setStatusErr] = useState('');
  const [phase, setPhase] = useState<Phase>('loading');
  const [message, setMessage] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [control, setControl] = useState(false);
  const [{ scale, quality }, setPrefs] = useState(loadPrefs);
  const [outputs, setOutputs] = useState<ScreenOutput[]>([]);
  const [watchers, setWatchers] = useState<ScreenWatcher[]>([]);
  const [signIn, setSignIn] = useState(false);

  const ready = status?.state === 'ready';

  const loadStatus = useCallback(async () => {
    const r = await screenApi.status();
    if (!r.ok) {
      setStatusErr(r.error || t('scr.err.status'));
      setStatus(null);
      return null;
    }
    setStatusErr('');
    setStatus(r.data);
    setSignIn(r.data.sign_in);
    return r.data;
  }, [t]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  // Who else is watching (the same list the screen itself shows).
  useEffect(
    () =>
      subscribe('screen.watchers', (data) => {
        const d = data as { watchers?: ScreenWatcher[] };
        setWatchers(Array.isArray(d.watchers) ? d.watchers : []);
      }),
    [],
  );

  useEffect(() => {
    localStorage.setItem(PREF_KEY, JSON.stringify({ scale, quality }));
    const r = rfbRef.current;
    if (!r) return;
    r.scaleViewport = scale === 'fit';
    r.qualityLevel = QUALITY[quality].quality;
    r.compressionLevel = QUALITY[quality].compression;
  }, [scale, quality]);

  // The stream.
  useEffect(() => {
    const el = box.current;
    if (!el || !ready) return;
    let cancelled = false;
    let rfb: RFB | null = null;
    let wasConnected = false;
    let followTimer: number | undefined;

    // The stream ended: connect again, to whatever the screen shows now.
    const follow = (why: 'switching' | 'retry') => {
      if (cancelled) return false;
      if (follows.current >= (why === 'retry' ? MAX_RETRY : MAX_FOLLOW)) return false;
      // Never got a picture: maybe the desktop went off (the app then says so).
      if (why === 'retry') void loadStatus();
      follows.current += 1;
      setPhase('switching');
      setMessage(t(why === 'switching' ? 'scr.switching' : 'scr.retrying'));
      followTimer = window.setTimeout(() => setAttempt((a) => a + 1), Math.min(1000 + follows.current * 500, 5000));
      return true;
    };

    (async () => {
      if (follows.current === 0) {
        setPhase('connecting');
        setMessage(t('scr.connecting'));
      }
      const [mod, tk] = await Promise.all([import('@novnc/novnc'), screenApi.ticket(control)]);
      if (cancelled) return;
      if (!tk.ok) {
        setPhase('error');
        setMessage(tk.error || t('scr.err.generic'));
        if (tk.status === 403) void loadStatus();
        return;
      }
      const RFBClass = mod.default;
      rfb = new RFBClass(el, screenSocketURL(tk.data.ticket), { shared: true, wsProtocols: ['binary'] });
      rfbRef.current = rfb;
      rfb.viewOnly = !control;
      rfb.focusOnClick = control;
      rfb.scaleViewport = scale === 'fit';
      rfb.clipViewport = false;
      rfb.resizeSession = false;
      rfb.showDotCursor = true;
      rfb.background = 'transparent';
      rfb.qualityLevel = QUALITY[quality].quality;
      rfb.compressionLevel = QUALITY[quality].compression;

      rfb.addEventListener('connect', () => {
        if (cancelled) return;
        wasConnected = true;
        follows.current = 0;
        setPhase('connected');
        setMessage('');
        if (control) rfb?.focus({ preventScroll: true });
        void screenApi.outputs().then((o) => !cancelled && o.ok && setOutputs(o.data.outputs ?? []));
        void loadStatus();
      });
      rfb.addEventListener('disconnect', () => {
        if (cancelled) return;
        rfbRef.current = null;
        setOutputs([]);
        // The screen server stops when the screen's session changes, and
        // isn't up for a moment while it switches.
        if (follow(wasConnected ? 'switching' : 'retry')) return;
        setPhase(wasConnected ? 'closed' : 'error');
        setMessage(t(wasConnected ? 'scr.closedBody' : 'scr.err.generic'));
      });
      rfb.addEventListener('securityfailure', (e) => {
        if (cancelled) return;
        const reason = (e as CustomEvent<{ reason?: string }>).detail?.reason;
        setMessage(reason || t('scr.err.generic'));
      });
      // The screen's clipboard → this device's (only while in control).
      rfb.addEventListener('clipboard', (e) => {
        if (!control) return;
        const text = (e as CustomEvent<{ text: string }>).detail?.text ?? '';
        lastClip.current = text;
        void navigator.clipboard?.writeText(text).catch(() => undefined);
      });
    })();

    return () => {
      cancelled = true;
      window.clearTimeout(followTimer);
      rfb?.disconnect();
      rfbRef.current = null;
      el.replaceChildren();
    };
    // Scale and quality change on the live stream (above); t only changes
    // with the voice.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt, ready, control]);

  // This device's clipboard → the screen, when the view gets focus.
  const pushClipboard = useCallback(() => {
    if (!control || !navigator.clipboard?.readText) return;
    navigator.clipboard
      .readText()
      .then((text) => {
        if (text && text !== lastClip.current) {
          lastClip.current = text;
          rfbRef.current?.clipboardPasteFrom(text);
        }
      })
      .catch(() => undefined);
  }, [control]);

  const reconnect = () => {
    follows.current = 0;
    setAttempt((a) => a + 1);
  };
  const retryStatus = () => {
    setPhase('loading');
    void loadStatus().then(() => reconnect());
  };
  const toggleControl = () => {
    follows.current = 0;
    setControl((c) => !c);
  };
  const pickOutput = async (name: string) => {
    const r = await screenApi.showOutput(name);
    if (r.ok) setOutputs(r.data.outputs ?? []);
    else toast('error', t('scr.err.output'), r.error);
  };
  const screenshot = () => {
    const r = rfbRef.current;
    if (!r) return;
    r.toBlob((b) => {
      if (!b) return;
      const a = document.createElement('a');
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      a.href = URL.createObjectURL(b);
      a.download = `screen-${stamp}.png`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
      toast('success', t('scr.shot.saved'));
    }, 'image/png');
  };
  const ctrlAltDel = () => rfbRef.current?.sendCtrlAltDel();
  const fullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void root.current?.requestFullscreen?.();
  };

  // ---- not ready: say why, and where to fix it ----
  if (!status) {
    return (
      <div className="scr">
        <div className="scr-empty glass">
          {statusErr ? <Icon name="desktop" size={30} /> : <div className="spinner" />}
          <b>{statusErr ? t('scr.err.generic') : t('scr.loading')}</b>
          {statusErr && <p className="muted small">{statusErr}</p>}
          {statusErr && (
            <button type="button" onClick={() => void loadStatus()}>
              <Icon name="restart" size={14} /> {t('scr.retry')}
            </button>
          )}
        </div>
      </div>
    );
  }
  if (!ready) {
    const st = status.state;
    const openAccess = () => openApp('settings', { props: { section: 'access' } });
    const openUpdate = () => openApp('settings', { props: { section: 'update' } });
    return (
      <div className="scr">
        <div className="scr-empty glass">
          <span className="scr-empty-ico">
            <Icon name={st === 'off' ? 'eye' : 'desktop'} size={30} />
          </span>
          <b>{t(`scr.state.${st}`)}</b>
          <p className="muted">{st === 'unsupported' && status.reason ? status.reason : t(`scr.state.${st}.body`)}</p>
          {st === 'desktop_off' && !status.display && <p className="muted small">{t('scr.noDisplay')}</p>}
          <div className="scr-empty-actions">
            {(st === 'off' || st === 'desktop_off') && (
              <button type="button" onClick={openAccess}>
                <Icon name="settings" size={14} /> {t('scr.openSettings')}
              </button>
            )}
            {st === 'not_installed' && (
              <button type="button" onClick={openUpdate}>
                <Icon name="download" size={14} /> {t('scr.openGlowUp')}
              </button>
            )}
            <button type="button" className="ghost" onClick={retryStatus}>
              <Icon name="restart" size={14} /> {t('scr.checkAgain')}
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ---- the screen ----
  const busy = phase === 'loading' || phase === 'connecting' || phase === 'switching';
  const others = watchers.length > 1 ? watchers.length - 1 : 0;
  const where = signIn ? t('scr.where.signIn') : status.session_user ? t('scr.where.user', { name: status.session_user }) : t('scr.where.desktop');

  return (
    <div className="scr" ref={root}>
      <div className="scr-bar">
        <span className="scr-title">
          <span className={`status-dot ${phase === 'connected' ? 'on' : 'off'}`} />
          <b>{phase === 'connected' ? where : busy ? message : t('scr.offline')}</b>
          {phase === 'connected' && <span className={`scr-mode ${control ? 'ctl' : ''}`}>{t(control ? 'scr.mode.control' : 'scr.mode.view')}</span>}
          {others > 0 && (
            <span className="scr-others muted small" title={watchers.map((w) => w.name).join(', ')}>
              <Icon name="eye" size={13} /> {t('scr.others', { n: others })}
            </span>
          )}
        </span>
        <span className="spacer" />
        <div className="scr-tools">
          {outputs.length > 1 && (
            <select
              className="scr-select"
              aria-label={t('scr.monitor')}
              title={t('scr.monitor')}
              value={outputs.find((o) => o.shown)?.name ?? ''}
              onChange={(e) => void pickOutput(e.target.value)}
            >
              {outputs.map((o, i) => (
                <option key={o.name} value={o.name}>
                  {t('scr.monitorN', { n: i + 1 })} · {o.width}×{o.height}
                </option>
              ))}
            </select>
          )}
          <select
            className="scr-select"
            aria-label={t('scr.quality')}
            title={t('scr.quality')}
            value={quality}
            onChange={(e) => setPrefs((p) => ({ ...p, quality: e.target.value as Quality }))}
          >
            <option value="low">{t('scr.quality.low')}</option>
            <option value="balanced">{t('scr.quality.balanced')}</option>
            <option value="best">{t('scr.quality.best')}</option>
          </select>
          <button
            type="button"
            className="small"
            onClick={() => setPrefs((p) => ({ ...p, scale: p.scale === 'fit' ? 'real' : 'fit' }))}
            title={t(scale === 'fit' ? 'scr.scale.real' : 'scr.scale.fit')}
          >
            <Icon name={scale === 'fit' ? 'maximize' : 'minimize'} size={14} />
            <span className="scr-label">{scale === 'fit' ? t('scr.scale.fitShort') : '100%'}</span>
          </button>
          <button type="button" className="small" onClick={screenshot} disabled={phase !== 'connected'} title={t('scr.shot')}>
            <Icon name="camera" size={14} />
          </button>
          {control && (
            <button type="button" className="small" onClick={ctrlAltDel} disabled={phase !== 'connected'} title={t('scr.cad')}>
              <span className="scr-label-always">Ctrl+Alt+Del</span>
            </button>
          )}
          <button type="button" className="small" onClick={reconnect} title={t('scr.reconnect')}>
            <Icon name="restart" size={14} />
          </button>
          <button type="button" className="small" onClick={fullscreen} title={t('scr.fullscreen')}>
            <Icon name="fullscreen" size={14} />
          </button>
          <button type="button" className={`small scr-control ${control ? 'on' : ''}`} onClick={toggleControl} aria-pressed={control} title={t(control ? 'scr.control.stopHint' : 'scr.control.hint')}>
            <Icon name={control ? 'eye' : 'pointer'} size={14} />
            <span className="scr-label">{t(control ? 'scr.control.stop' : 'scr.control')}</span>
          </button>
        </div>
      </div>
      <div className={`scr-view ${scale === 'real' ? 'real' : ''} ${control ? 'ctl' : ''}`}>
        <div ref={box} className="scr-display" onFocus={pushClipboard} onPointerEnter={pushClipboard} />
        {phase !== 'connected' && (
          <div className="rdp-overlay">
            {busy ? <div className="spinner" /> : <Icon name="desktop" size={30} />}
            <b>{busy ? message : phase === 'closed' ? t('scr.closed') : t('scr.err.generic')}</b>
            {!busy && <p className="muted small">{message}</p>}
            {!busy && (
              <div className="rdp-actions">
                <button type="button" onClick={reconnect}>
                  <Icon name="restart" size={14} /> {t('scr.reconnect')}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
