/**
 * Lightweight client-side Action & Pipeline Logger
 * Records user interactions, Supabase queries, Edge Function dispatches, and worker poll events
 * so both developers and users can inspect real-time execution directly inside the UI and console.
 */

export type ActionLogLevel = 'info' | 'success' | 'warn' | 'error';

export interface ActionLogEntry {
  id: string;
  timestamp: string;
  action: string;
  detail: string;
  level: ActionLogLevel;
}

type LogListener = (entries: ActionLogEntry[]) => void;

const MAX_LOG_ENTRIES = 100;
const STORAGE_KEY = 'clipforge_action_logs_v1';

class ActionLoggerService {
  private entries: ActionLogEntry[] = [];
  private listeners = new Set<LogListener>();

  constructor() {
    if (typeof window !== 'undefined') {
      try {
        const saved = sessionStorage.getItem(STORAGE_KEY);
        if (saved) {
          this.entries = JSON.parse(saved);
        }
      } catch {
        this.entries = [];
      }
    }
  }

  public log(action: string, detail: string, level: ActionLogLevel = 'info'): ActionLogEntry {
    const entry: ActionLogEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      action,
      detail,
      level,
    };

    this.entries = [entry, ...this.entries].slice(0, MAX_LOG_ENTRIES);

    if (typeof window !== 'undefined') {
      try {
        sessionStorage.setItem(STORAGE_KEY, JSON.stringify(this.entries));
      } catch {
        // ignore storage quota errors
      }
    }

    const prefix = `[ClipForge Action] [${entry.action}]`;
    if (level === 'error') {
      console.error(prefix, detail);
    } else if (level === 'warn') {
      console.warn(prefix, detail);
    } else {
      console.info(prefix, detail);
    }

    this.listeners.forEach((fn) => fn(this.entries));
    return entry;
  }

  public getEntries(): ActionLogEntry[] {
    return this.entries;
  }

  public clear(): void {
    this.entries = [];
    if (typeof window !== 'undefined') {
      try {
        sessionStorage.removeItem(STORAGE_KEY);
      } catch {
        // ignore
      }
    }
    this.listeners.forEach((fn) => fn(this.entries));
  }

  public subscribe(listener: LogListener): () => void {
    this.listeners.add(listener);
    listener(this.entries);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export const actionLogger = new ActionLoggerService();
