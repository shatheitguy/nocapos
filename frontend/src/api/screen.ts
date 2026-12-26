import { api } from './client';
import { wsBase } from '../native/platform';

/** Someone watching the server's screen right now. */
export interface ScreenWatcher {
  name: string;
  /** Their keys and pointer reach the screen. */
  control: boolean;
  since: string;
}

/** What the Screen app can show. */
export type ScreenState = 'ready' | 'off' | 'desktop_off' | 'not_installed' | 'unsupported';

export interface ScreenStatus {
  /** The owner allows the Screen app (Settings → This Screen & Access). */
  enabled: boolean;
  state: ScreenState;
  reason?: string;
  /** A monitor is plugged in. */
  display: boolean;
  sign_in: boolean;
  session_user?: string;
  watchers: ScreenWatcher[];
}

/** One of the screen's monitors. */
export interface ScreenOutput {
  name: string;
  description?: string;
  width: number;
  height: number;
  /** The one being shown. */
  shown: boolean;
}

export const screenApi = {
  status: () => api<ScreenStatus>('/api/v1/screen'),
  setEnabled: (enabled: boolean) => api<ScreenStatus>('/api/v1/screen/settings', { method: 'PUT', body: { enabled } }),
  ticket: (control: boolean) => api<{ ticket: string; expires_in: number }>('/api/v1/screen/ticket', { method: 'POST', body: { control } }),
  outputs: () => api<{ outputs: ScreenOutput[] }>('/api/v1/screen/outputs'),
  showOutput: (name: string) => api<{ outputs: ScreenOutput[] }>('/api/v1/screen/output', { method: 'POST', body: { name } }),
};

/** The stream's WebSocket, opened with a single-use ticket. */
export function screenSocketURL(ticket: string): string {
  return `${wsBase()}/ws/screen?ticket=${encodeURIComponent(ticket)}`;
}
