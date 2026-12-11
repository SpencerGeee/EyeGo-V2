import { create } from 'zustand';
import AsyncStorage from '@react-native-async-storage/async-storage';

/**
 * THE RIDE ENDED AND SOMEBODY ELSE ENDED IT.
 *
 * BUGFIX ("on the rider app, if the driver marks as no-show, when the rider is
 * redirected to the homepage they should be given a notification or popup like
 * 'the driver cancelled' or something").
 *
 * There WAS a banner for this, fired by `TripStatusListener` — and it was
 * fired into the wrong moment. The terminal event arrives while the rider is
 * still on the trip surface; the surface then tears itself down and replaces
 * the whole screen. By the time the rider is looking at Home, the four-second
 * toast that explained what happened has been unmounted along with the screen
 * it was drawn over. The rider watches their ride vanish and is told nothing.
 *
 * A toast is the wrong shape for this anyway. Losing a ride you were waiting
 * for is the single worst moment in the product; it deserves a surface that
 * waits for the rider to read it, says what happened to their money, and offers
 * the one thing they actually want next — another car.
 *
 * So the listener records the FACT here and stops trying to own the moment of
 * telling. `RideEndedSheet`, mounted on Home, presents it whenever the rider
 * gets there — immediately if they are already on Home, or after the surface
 * has finished retiring if they are not.
 *
 * ── AND WHAT HAPPENED WHILE THE APP WAS CLOSED ──────────────────────────────
 * A killed app hears no socket frame and may never see the push. On reopen,
 * `useAwayOutcomes` reads the server's last 48 h and QUEUES each unseen fact
 * here; the sheet shows them one at a time. `seen` (persisted) is what stops a
 * fact being told twice — including one the live path already told.
 */

export type RideEndedReason =
  | 'DRIVER_CANCELLED'
  | 'DRIVER_NO_SHOW'
  | 'RIDER_CANCELLED'
  | 'NO_DRIVERS'
  | 'EXPIRED'
  // Reached through the away feed (and RIDER_NO_SHOW live too).
  | 'RIDER_NO_SHOW'
  | 'CANCELLED_BY_EYEGO'
  | 'SEAT_RELEASED'
  | 'COMPLETED'
  | 'SCHEDULED_MATCHED'
  | 'SCHEDULED_EXPIRED'
  | 'REFUND_ISSUED'
  // Not ride endings: support answered, credits arrived.
  | 'SUPPORT_REPLY'
  | 'MONEY_RECEIVED'
  | 'CASH_CHANGE'
  | 'REFERRAL_REWARD';

/** Enough of a journey to re-request it without asking anything again. */
export interface RideEndedJourney {
  origin: { latitude: number; longitude: number; address: string } | null;
  destination: { latitude: number; longitude: number; address: string } | null;
  seatCount: number;
}

export interface RideEndedNotice {
  reason: RideEndedReason;
  /** Whether money is coming back. Drives the copy — never guess this. */
  refunded: boolean;
  /** The server's exact answer about the money, when it gave one (away feed). */
  money?: 'REFUNDED' | 'KEPT' | 'NOT_CHARGED';
  /** Where they were going, so "try again" can go straight there. */
  destinationLabel: string | null;
  /**
   * THE JOURNEY, CARRIED OUT OF A STORE THAT IS ABOUT TO BE WIPED.
   *
   * BUGFIX ("on the rider app, when the ride was marked as no-show there was an
   * option that said find another rider — but when I clicked on it, it brought
   * me to the search stage").
   *
   * "Find another driver" went to `?stage=search`, which is the WHERE-TO step:
   * the rider is asked to type in the destination they had already chosen and
   * were already being driven to. It went there because it had to — the
   * terminal branch of `TripStatusListener` calls `clearRideState()`, so by the
   * time this sheet is on screen the origin and destination are gone and
   * `?stage=request` would have had nothing to request.
   *
   * The fix is to take a copy BEFORE the wipe rather than to send the rider
   * back through a form. The notice is raised in the same tick, from the same
   * store, one statement earlier.
   */
  journey: RideEndedJourney | null;
  tripId?: string | null;
  bookingId?: string | null;
  amountPesewas?: number;
  /** ISO time of a scheduled ride, for its copy. */
  scheduledAt?: string | null;
  /** SUPPORT_REPLY: which thread, and the first words of the answer. */
  ticketId?: string | null;
  preview?: string | null;
  /** SUPPORT_REPLY: who wrote it (DRIVER on a lost item). */
  from?: string | null;
  /** Set when raised, so a notice cannot outlive the session that made it. */
  atMs: number;
  /** Which ride (trip or scheduled intent) this is about — the digest's grouping key. */
  rideKey?: string | null;
}

type RaiseInput = Omit<RideEndedNotice, 'atMs' | 'journey'> & { journey?: RideEndedJourney | null };

interface RideEndedState {
  notice: RideEndedNotice | null;
  queue: RideEndedNotice[];
  /** Live path: shown now, last one wins. Marks its trip as told. */
  raise: (n: RaiseInput) => void;
  /** Away feed: shown after whatever is on screen. Two or more facts become ONE digest. */
  enqueue: (list: RaiseInput[]) => void;
  clear: () => void;
  /** Everything one absence brought, told on one sheet. */
  digest: RideEndedNotice[] | null;
  clearDigest: () => void;
}

/**
 * One row per ride, newest first (the feed is sorted newest first). A seat
 * hold that ran out and the trip it belonged to expiring are one piece of
 * news about one ride, not two.
 */
export function groupByRide<T extends { rideKey?: string | null }>(list: T[]): T[] {
  const seen = new Set<string>();
  return list.filter((n) => {
    if (!n.rideKey) return true;
    if (seen.has(n.rideKey)) return false;
    seen.add(n.rideKey);
    return true;
  });
}

/**
 * The journey, snapshotted here rather than at each call site.
 *
 * There are three `raise()` callers and the window between them and
 * `clearRideState()` is a couple of statements wide, so "remember to pass the
 * journey" is a rule that will be broken. Reading it inside `raise` makes the
 * capture unforgettable — a caller with a better source (the terminal
 * snapshot's own pickup/dropoff) can still pass one explicitly.
 */
function captureJourney(): RideEndedJourney | null {
  try {
    // Required lazily: this store is imported by the trip surface, and a
    // top-level import back into the ride store would be a cycle waiting to
    // happen the first time ride.store needs to raise a notice itself.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { useRideStore } = require('./ride.store');
    const s = useRideStore.getState();
    if (s?.origin && s?.destination) {
      return { origin: s.origin, destination: s.destination, seatCount: s.requestSeatCount || 1 };
    }
    // The ride store is often already cleared by the time the ending is learned;
    // the trip's own snapshot still has both ends, so "Find another driver"
    // re-requests instead of opening an empty search (run 48542700642 #19).
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const snap = require('./trip.store').useTripStore.getState().snapshot as any;
    const end = (p: any) =>
      p && Number.isFinite(p.lat) && Number.isFinite(p.lng)
        ? { latitude: p.lat, longitude: p.lng, address: p.address ?? 'Pinned location' }
        : null;
    const origin = end(snap?.pickup);
    const destination = end(snap?.dropoff);
    if (!origin || !destination) return null;
    return { origin, destination, seatCount: snap?.booking?.seats ?? snap?.fare?.seatCount ?? 1 };
  } catch {
    return null;
  }
}

/**
 * Trips this rider cancelled themselves, this session.
 *
 * BUGFIX (device recording 2026-10-30: cancelling a search showed "Your driver
 * cancelled"). The cancel races its own echo: the socket frame and the trip
 * surface's terminal snapshot both arrive while `ridesApi.cancel` is still in
 * flight, and neither carries `cancelledBy` for a trip nobody accepted — so
 * the surface fell through to its DRIVER_CANCELLED default. Whoever raises the
 * ending, a trip noted here is the rider's own cancel and is not announced.
 */
const selfCancelled = new Set<string>();
export function noteSelfCancel(tripId: string): void {
  selfCancelled.add(tripId);
}

export const useRideEnded = create<RideEndedState>((set) => ({
  notice: null,
  queue: [],
  /**
   * Last one wins, deliberately. Two terminal events for one ride (a NO_SHOW
   * followed by the REFUNDED that settles it) are one piece of news, and the
   * later frame carries the better answer about the money.
   */
  raise: (n) => {
    if (n.tripId) void markTripTold(n.tripId);
    if (n.tripId && selfCancelled.has(n.tripId)) return;
    set({
      notice: {
        ...n,
        journey: n.journey !== undefined ? n.journey : captureJourney(),
        atMs: Date.now(),
      },
    });
  },
  enqueue: (list) =>
    set((s) => {
      const fresh = groupByRide(list.map((n) => ({ ...n, journey: n.journey ?? null, atMs: Date.now() })));
      if (fresh.length >= 2) return { digest: groupByRide([...fresh, ...(s.digest ?? [])]) };
      const queued = [...s.queue, ...fresh];
      return s.notice ? { queue: queued } : { notice: queued[0] ?? null, queue: queued.slice(1) };
    }),
  clear: () => set((s) => ({ notice: s.queue[0] ?? null, queue: s.queue.slice(1) })),
  digest: null,
  clearDigest: () => set({ digest: null }),
}));

/**
 * Not every ending needs a sheet. A rider who cancelled their own ride knows
 * why it ended, and a completed trip has its own receipt screen. Only the
 * endings the rider did not choose get one.
 */
export function shouldAnnounce(reason: RideEndedReason): boolean {
  return reason !== 'RIDER_CANCELLED';
}

// ── What this device has already told the rider ─────────────────────────────

const SEEN_CAP = 300;
/**
 * PER ACCOUNT, not per device. Keyed on one blob, signing in as someone else
 * on the same phone inherited the last account's `lastAtMs`, and the new
 * account's own earlier events were asked for with a `since` they all predate.
 */
function seenKey(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const id = require('./auth.store').useAuthStore.getState().user?.id;
    return `eyego.awaySeen.v1:${id ?? 'anon'}`;
  } catch {
    return 'eyego.awaySeen.v1:anon';
  }
}
let seenFor: string | null = null;
/**
 * `liveFrom`–`liveTo`: the last stretch the app spent in the foreground. A fact
 * from inside it happened while the rider was looking — told live (banner,
 * push, the trip surface) — so it is not "while you were away" news.
 */
type Seen = { keys: string[]; trips: string[]; lastAtMs: number; liveFrom: number; liveTo: number };
const EMPTY: Seen = { keys: [], trips: [], lastAtMs: 0, liveFrom: 0, liveTo: 0 };
let seenCache: Seen | null = null;

export async function loadSeen(): Promise<Seen> {
  const key = seenKey();
  if (seenCache && seenFor === key) return seenCache;
  seenFor = key;
  try {
    const raw = await AsyncStorage.getItem(key);
    seenCache = raw ? { ...EMPTY, ...JSON.parse(raw) } : { ...EMPTY };
  } catch {
    seenCache = { ...EMPTY };
  }
  return seenCache!;
}

export async function saveSeen(patch: Partial<Seen>): Promise<void> {
  const cur = await loadSeen();
  seenCache = {
    ...cur,
    ...patch,
    keys: (patch.keys ?? cur.keys).slice(-SEEN_CAP),
    trips: (patch.trips ?? cur.trips).slice(-SEEN_CAP),
  };
  await AsyncStorage.setItem(seenFor ?? seenKey(), JSON.stringify(seenCache)).catch(() => {});
}

/** The live path (or the receipt screen) told the rider how this trip ended. */
export async function markTripTold(tripId: string): Promise<void> {
  const cur = await loadSeen();
  if (cur.trips.includes(tripId)) return;
  await saveSeen({ trips: [...cur.trips, tripId] });
}
