import AsyncStorage from '@react-native-async-storage/async-storage';
import { apiClient } from '@eyego/api';
import { captureException } from '../lib/sentry';

const QUEUE_KEY = '@eyego_offline_sync_queue';

export interface QueuedAction {
  id: string;
  type: 'SOS' | 'RATING' | 'PROMO' | 'CHAT' | 'BOOKING_STATUS' | 'TRIP_COMPLETE' | 'TRIP_REQUEST_CANCEL' | 'FCM_TOKEN' | 'CONTACT_SYNC';
  url: string;
  method: 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  data: any;
  createdAt: string;
  retries: number;
}

const sentListeners = new Set<(action: QueuedAction) => void>();

export const offlineQueue = {
  /** Told when a queued action reaches the server. Returns the unsubscribe. */
  onSent(fn: (action: QueuedAction) => void) {
    sentListeners.add(fn);
    return () => { sentListeners.delete(fn); };
  },

  /**
   * Enqueue a critical action for background/offline sync.
   *
   * `replaceSameType: true` drops any queued action of the same type before
   * adding this one — for last-write-wins syncs (FCM token, full contact list)
   * where flushing a stale earlier payload after a newer one would clobber it.
   */
  async enqueue(type: QueuedAction['type'], url: string, method: QueuedAction['method'], data: any, opts?: { replaceSameType?: boolean }) {
    try {
      const stored = await AsyncStorage.getItem(QUEUE_KEY);
      let queue: QueuedAction[] = stored ? JSON.parse(stored) : [];
      if (opts?.replaceSameType) {
        queue = queue.filter((a) => a.type !== type);
      }

      const newAction: QueuedAction = {
        id: `action-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
        type,
        url,
        method,
        data,
        createdAt: new Date().toISOString(),
        retries: 0,
      };
      
      queue.push(newAction);
      await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
      console.log(`[OfflineQueue] Enqueued ${type} action successfully.`);
      
      // Attempt immediate flush in case network recovered
      this.flushQueue();
    } catch (e) {
      console.error('[OfflineQueue] Failed to enqueue action', e);
    }
  },

  /**
   * Drain and execute queued actions sequentially
   */
  /** BUGFIX: Concurrent flush lock — prevents multiple parallel flushQueue() calls
   * from processing the same items simultaneously. This race condition occurred
   * because enqueue() calls flushQueue() without awaiting, and rapid enqueues
   * could start parallel flushes that both read the same queue state.
   */
  _flushing: false,

  async flushQueue() {
    if (this._flushing) {
      console.log('[OfflineQueue] Already flushing, skipping...');
      return;
    }
    this._flushing = true;
    try {
      const stored = await AsyncStorage.getItem(QUEUE_KEY);
      if (!stored) return;
      
      const queue: QueuedAction[] = JSON.parse(stored);
      if (queue.length === 0) return;
      
      // Items stay stored until they are settled: clearing first lost an SOS
      // when the app was killed mid-send. `_flushing` keeps flushes from overlapping.
      
      console.log(`[OfflineQueue] Flushing queue with ${queue.length} items...`);
      const remaining: QueuedAction[] = [];
      
      for (const action of queue) {
        try {
          if (action.method === 'POST') {
            await apiClient.post(action.url, action.data);
          } else if (action.method === 'PATCH') {
            await apiClient.patch(action.url, action.data);
          } else if (action.method === 'PUT') {
            await apiClient.put(action.url, action.data);
          } else if (action.method === 'DELETE') {
            await apiClient.delete(action.url);
          }
          console.log(`[OfflineQueue] Successfully synced action ${action.id} (${action.type})`);
          sentListeners.forEach((fn) => fn(action));
        } catch (error: any) {
          // If it is a 4xx client error (e.g. invalid code), do not retry indefinitely
          const status = error?.response?.status;
          if (status && status >= 400 && status < 500) {
            console.warn(`[OfflineQueue] Discarding action ${action.id} due to 4xx response:`, status);
            // A permanently-discarded critical action (SOS, trip cancel, etc.) is
            // otherwise invisible beyond a console line nobody sees in production —
            // report it so a rider-safety-relevant drop is actually noticed.
            captureException(error, { scope: 'offlineQueue', actionType: action.type, reason: '4xx-discard', status });
            continue;
          }
          
          // Network errors or 5xx server errors get retried
          action.retries += 1;
          // An SOS is never given up on: no signal for five tries used to drop it.
          if (action.type === 'SOS' || action.retries < 5) {
            remaining.push(action);
          } else {
            console.warn(`[OfflineQueue] Action ${action.id} exceeded max retries. Discarding.`);
            captureException(error, { scope: 'offlineQueue', actionType: action.type, reason: 'max-retries-exceeded' });
          }
        }
      }
      
      // Drop what was settled, keep retries, and keep anything queued meanwhile.
      // A retry that `replaceSameType` removed in the meantime stays removed.
      const settled = new Set(queue.map((a) => a.id));
      const now: QueuedAction[] = JSON.parse((await AsyncStorage.getItem(QUEUE_KEY)) || '[]');
      await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify([
        ...remaining.filter((r) => now.some((a) => a.id === r.id)),
        ...now.filter((a) => !settled.has(a.id)),
      ]));
    } catch (e) {
      console.error('[OfflineQueue] Failed to flush queue', e);
    } finally {
      this._flushing = false;
    }
  },

  /**
   * Periodically retry flushing the queue when the app is active.
   * Call this during app initialization with an interval.
   */
  _intervalRef: null as ReturnType<typeof setInterval> | null,

  /**
   * Start periodic queue flushing at the given interval (default 60 seconds).
   * Cleans up any previous interval before starting a new one.
   */
  startPeriodicFlush(intervalMs: number = 60000) {
    this.stopPeriodicFlush();
    this._intervalRef = setInterval(() => {
      this.flushQueue();
    }, intervalMs);
    console.log(`[OfflineQueue] Started periodic flush every ${intervalMs / 1000}s`);
  },

  /**
   * Stop periodic queue flushing. Safe to call multiple times.
   */
  stopPeriodicFlush() {
    if (this._intervalRef !== null) {
      clearInterval(this._intervalRef);
      this._intervalRef = null;
      console.log('[OfflineQueue] Stopped periodic flush');
    }
  },

  /**
   * HOW MANY WRITES ARE WAITING.
   *
   * Added so the offline banner can say "3 actions will send when you are
   * back" and have that be a fact rather than a reassurance. A queue that
   * cannot be counted can only be described vaguely, and a vague promise about
   * the ride you just cancelled is worse than no promise.
   *
   * Swallows its own failure and answers 0: the banner must still appear if
   * storage is unreadable, just without a number.
   */
  async count(): Promise<number> {
    try {
      const stored = await AsyncStorage.getItem(QUEUE_KEY);
      if (!stored) return 0;
      const queue = JSON.parse(stored);
      return Array.isArray(queue) ? queue.length : 0;
    } catch {
      return 0;
    }
  },
};

