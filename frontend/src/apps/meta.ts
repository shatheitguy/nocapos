// App metadata (no component imports, so anything may import this).
import type { IconName } from '../components/Icon';
import { useRecents } from '../state/recents';
import { useWM } from '../state/windows';
import { tr, translate } from '../i18n';
import { hostSend, isNative } from '../native/platform';

export interface AppMeta {
  id: string;
  title: string;
  icon: IconName;
  /** Tile gradient: two CSS colors. */
  tile: [string, string];
  size: { w: number; h: number };
  description: string;
  /** At most one window. */
  single?: boolean;
  adminOnly?: boolean;
  /** Not listed in the launcher (opened by other apps). */
  hidden?: boolean;
  /** The maker's own icon, shown as it is (like installed apps). */
  logo?: string;
  /** More words search finds it by (old names, both voices). */
  keywords?: string;
}

const DEFS: Record<string, Omit<AppMeta, 'title'>> = {
  assistant: {
    id: 'assistant',
    icon: 'sparkles',
    tile: ['#8a5cf6', '#5b3bd6'],
    size: { w: 1040, h: 720 },
    description: 'Chat with local or cloud AI models',
  },
  files: {
    id: 'files',
    icon: 'folder',
    tile: ['#ffc53d', '#f08c00'],
    size: { w: 1000, h: 640 },
    description: 'Browse, upload and manage your files',
  },
  photos: {
    id: 'photos',
    icon: 'image',
    tile: ['#ff8a5c', '#e2366f'],
    size: { w: 1080, h: 700 },
    description: 'Your photos and videos: timeline, favorites and albums',
  },
  backups: {
    id: 'backups',
    icon: 'rewind',
    tile: ['#2fc6a0', '#137a63'],
    size: { w: 1040, h: 700 },
    description: 'Automatic encrypted backups, and Rewind to restore old versions',
    single: true,
    adminOnly: true,
  },
  storage: {
    id: 'storage',
    icon: 'hdd',
    tile: ['#5b8cff', '#2c46b8'],
    size: { w: 1080, h: 720 },
    description: 'Disks, health, RAID pools and snapshots',
    single: true,
    adminOnly: true,
  },
  monitor: {
    id: 'monitor',
    icon: 'monitor',
    tile: ['#2fb4ff', '#3b6bff'],
    size: { w: 920, h: 640 },
    description: 'Live CPU, memory, network, storage and accelerators',
  },
  containers: {
    id: 'containers',
    icon: 'containers',
    tile: ['#2ec5a6', '#138a8a'],
    size: { w: 1040, h: 660 },
    description: 'Manage Docker containers',
    adminOnly: true,
  },
  appcenter: {
    id: 'appcenter',
    icon: 'store',
    tile: ['#ff9f43', '#ee5a24'],
    size: { w: 1040, h: 700 },
    description: 'Install, open and update self-hosted apps',
    adminOnly: true,
  },
  nativeapp: {
    id: 'nativeapp',
    icon: 'linux',
    tile: ['#7c8aa5', '#3b4458'],
    size: { w: 1200, h: 780 },
    description: 'A Linux app installed on this server, streamed into a window',
    hidden: true,
  },
  remotedesktop: {
    id: 'remotedesktop',
    icon: 'desktop',
    tile: ['#2f6bff', '#1b3f9e'],
    size: { w: 1080, h: 700 },
    description: 'Connect to other computers over RDP or VNC',
    keywords: 'rdp vnc remote desktop computer pc',
    adminOnly: true,
  },
  screen: {
    id: 'screen',
    icon: 'eye',
    tile: ['#e5383b', '#7a0f12'],
    size: { w: 1280, h: 800 },
    description: 'This server’s own monitor, live: watch it, or take control',
    keywords: 'screen monitor display mirror watch live view control vnc',
    single: true,
    adminOnly: true,
  },
  nocapdesktop: {
    id: 'nocapdesktop',
    icon: 'desktop',
    tile: ['#e5383b', '#7a0f12'],
    size: { w: 1280, h: 800 },
    description: 'The server’s own screen: its full desktop, right here in a window',
    single: true,
    adminOnly: true,
    // Opened only from Settings → NoCap Desktop (Open screen), never an app icon.
    hidden: true,
  },
  virtualdesk: {
    id: 'virtualdesk',
    icon: 'vm',
    tile: ['#22d3ee', '#1e40af'],
    size: { w: 1100, h: 720 },
    description: 'Run Windows, Linux and Android virtual machines on this server',
    single: true,
    adminOnly: true,
  },
  vmscreen: {
    id: 'vmscreen',
    icon: 'vm',
    tile: ['#22d3ee', '#1e40af'],
    size: { w: 1100, h: 740 },
    description: 'A virtual machine’s screen',
    adminOnly: true,
    hidden: true,
  },
  shield: {
    id: 'shield',
    icon: 'shield',
    tile: ['#e8232b', '#7a0f12'],
    size: { w: 1000, h: 720 },
    description: 'Firewall and DNS ad blocker: lock the doors, block the junk',
    single: true,
    adminOnly: true,
  },
  settings: {
    id: 'settings',
    icon: 'settings',
    tile: ['#8e9bb5', '#556179'],
    size: { w: 940, h: 680 },
    description: 'Appearance, account and system',
    single: true,
  },
  terminal: {
    id: 'terminal',
    icon: 'terminal',
    tile: ['#2f3748', '#11151d'],
    size: { w: 860, h: 540 },
    description: 'Shell into containers or the host',
    adminOnly: true,
  },
  scripts: {
    id: 'scripts',
    icon: 'fileCode',
    tile: ['#36c26b', '#1d7a43'],
    size: { w: 980, h: 640 },
    description: 'Save shell scripts and run them on the host in one click',
    single: true,
    adminOnly: true,
  },
  viewer: {
    id: 'viewer',
    icon: 'eye',
    tile: ['#4f7cff', '#2d4fd6'],
    size: { w: 900, h: 620 },
    description: 'Preview and edit files',
    hidden: true,
  },
  imageviewer: {
    id: 'imageviewer',
    icon: 'image',
    tile: ['#e8232b', '#7a0f12'],
    size: { w: 1000, h: 680 },
    description: 'Look through the pictures in a folder',
    hidden: true,
  },
  videoplayer: {
    id: 'videoplayer',
    icon: 'fileVideo',
    tile: ['#ff8a3d', '#c2410c'],
    size: { w: 1040, h: 640 },
    description: 'Watch the clips in a folder, with subtitles',
    hidden: true,
  },
  musicplayer: {
    id: 'musicplayer',
    icon: 'music',
    tile: ['#f472b6', '#9d174d'],
    size: { w: 760, h: 520 },
    description: 'Play the songs in a folder',
    hidden: true,
  },
  notes: {
    id: 'notes',
    icon: 'stickyNote',
    tile: ['#ff5a5f', '#b3121a'],
    size: { w: 1040, h: 700 },
    description: 'Glass sticky notes with checklists and reminders, stuck to your desktop if you like',
    single: true,
    keywords: 'nocap notes sticky notes stickies brain dump memo jot todo to-do checklist list reminder',
  },
  sheets: {
    id: 'sheets',
    icon: 'table',
    tile: ['#22c55e', '#15803d'],
    size: { w: 1180, h: 760 },
    description: 'Spreadsheets with many tabs: open, edit and save .xlsx, .ods and CSV files',
    keywords: 'sheets spreadsheet workbook xlsx xls ods csv table tabs formulas',
  },
  // One note in a window of its own (moved, resized, kept open next to the
  // app). Opened from Sticky Notes, the desktop widget and reminders.
  note: {
    id: 'note',
    icon: 'stickyNote',
    tile: ['#ff5a5f', '#b3121a'],
    size: { w: 460, h: 520 },
    description: 'One sticky note in its own window',
    hidden: true,
  },
  // The id stays "phone" so older links, pins and desktop icons keep working.
  phone: {
    id: 'phone',
    icon: 'devices',
    tile: ['#34d399', '#0f766e'],
    size: { w: 980, h: 760 },
    description: 'Every linked device’s live screen: see it, tap it, type on it',
    keywords: 'phone tablet mirror screen squad linked screens devices cast remote control android',
  },
  logs: {
    id: 'logs',
    icon: 'logs',
    tile: ['#5f6b85', '#2f3748'],
    size: { w: 900, h: 560 },
    description: 'Container log viewer',
    adminOnly: true,
    hidden: true,
  },
};

/** Where an app's name is in the i18n files, when it isn't "app.<id>". */
const NAME_KEY: Record<string, string> = { notes: 'notes.appTitle', note: 'notes.untitled', phone: 'ds.appTitle' };

/** The i18n key of an app's name. */
export const appNameKey = (id: string) => NAME_KEY[id] ?? `app.${id}`;

/**
 * Every app, named in the voice in use (each has a Standard and a Gen Z name
 * in the i18n files). Search finds an app by its name in either voice.
 */
export const APPS: Record<string, AppMeta> = Object.fromEntries(
  Object.entries(DEFS).map(([id, def]) => {
    const key = appNameKey(id);
    const meta = { ...def } as AppMeta;
    Object.defineProperty(meta, 'title', { get: () => tr(key), enumerable: true });
    Object.defineProperty(meta, 'keywords', {
      get: () => [def.keywords, translate('standard', key), translate('genz', key)].filter(Boolean).join(' '),
      enumerable: true,
    });
    return [id, meta];
  }),
);

export const PINNED = ['assistant', 'files', 'monitor', 'remotedesktop', 'appcenter', 'settings'];

/** Earlier default pins: a dock still exactly like one of these was never changed. */
export const OLD_PINNED = [['assistant', 'browser', 'files', 'monitor', 'remotedesktop', 'appcenter', 'settings']];

export interface OpenOptions {
  title?: string;
  props?: Record<string, string>;
  /** Windows with the same key are reused instead of duplicated. */
  key?: string;
  /** Always open another window (ignored for single-window apps). */
  newWindow?: boolean;
}

/**
 * Opens an app the way a desktop dock does: if it already has a window, that
 * window comes to the front; pass `newWindow` to open another one instead.
 */
export function openApp(appId: string, opts: OpenOptions = {}) {
  const meta = APPS[appId];
  if (!meta) return;
  // NoCap Desktop: every app gets a real window of its own on the screen.
  // One window per app unless another is asked for; opening it again brings
  // it to the front (with the new props, e.g. a Settings section).
  if (isNative()) {
    const props = opts.props ? JSON.stringify(opts.props) : undefined;
    // A window per file (a picture, a clip) is a new native window; the host
    // can't match windows by file, so the same file opened twice opens twice.
    hostSend('nocap.open', { app: appId, ...(props && props.length <= 8192 ? { props } : {}), single: !!meta.single || !opts.newWindow });
    if (!meta.hidden) useRecents.getState().push(appId);
    return;
  }
  const wm = useWM.getState();
  const mine = wm.windows.filter((w) => w.appId === appId);

  if (!opts.key && !opts.newWindow && !meta.single && !opts.props && mine.length) {
    wm.focus(mine.reduce((a, b) => (b.z > a.z ? b : a)).id);
    useRecents.getState().push(appId);
    return;
  }

  // Number extra windows ("Files 2") so they're easy to tell apart.
  let title = opts.title ?? meta.title;
  let auto = opts.title ? 0 : 1;
  if (!opts.title && !meta.single && mine.length) {
    const used = new Set(mine.map((w) => winTitle(w)));
    let n = 2;
    while (used.has(`${meta.title} ${n}`)) n++;
    title = `${meta.title} ${n}`;
    auto = n;
  }

  wm.open({
    appId,
    title,
    ...(auto ? { auto } : {}),
    props: opts.props,
    key: opts.key ?? (meta.single ? appId : undefined),
    size: meta.size,
  });
  if (!meta.hidden) useRecents.getState().push(appId);
}

/**
 * A window's name: its own (a file, a folder) or its app's, in the voice in
 * use ("Files 2" for the second one). A window an app has renamed since
 * (to the picture on show, say) keeps that name.
 */
export function winTitle(w: { appId: string; title: string; auto?: number }): string {
  const meta = APPS[w.appId];
  if (!meta || !w.auto) return w.title;
  const key = appNameKey(w.appId);
  const n = w.auto > 1 ? ` ${w.auto}` : '';
  const named = w.title === translate('standard', key) + n || w.title === translate('genz', key) + n;
  return named ? meta.title + n : w.title;
}

/** Whether an app can have more than one window. */
export const canMultiWindow = (appId: string) => !!APPS[appId] && !APPS[appId].single;

export function visibleApps(isAdmin: boolean): AppMeta[] {
  return Object.values(APPS).filter((a) => !a.hidden && (isAdmin || !a.adminOnly));
}
