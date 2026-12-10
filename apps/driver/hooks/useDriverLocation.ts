import { useState, useEffect, useRef, useCallback } from 'react';
import { Platform, AppState, AppStateStatus } from 'react-native';
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { driverSocketEvents, driverApi } from '@eyego/api';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useDriverStore } from '../stores/driver.store';
import { haversineKm } from '../utils/haversine';

/**
 * A POSITION IS ONLY SENT BY A DRIVER WHO IS ON DUTY.
 *
 * Every ping resurrects presence server-side (driver.socket "resumed online
 * after a presence drop"). The background task iOS relaunches after a kill kept
 * pinging for a driver whose app said OFFLINE — or who had signed out — so the
 * server dispatched to a phone showing "Offline" (run 46397229453 #17).
 * Online or mid-trip, nothing else.
 */
function onDuty(): boolean {
  const s = useDriverStore.getState();
  return s.isLoggedIn && (s.isOnline || !!s.activeTripId);
}
/**
 * Which JS runtime sent a frame. Every emit carries it plus `src` (watch, task,
 * seed, oneshot, beat:<src>...) and the server logs both: run 47795756667 had
 * real task fixes overwritten by a boot-point fix within 16 s and nothing on
 * record could say which path sent it.
 */
const RT = Math.random().toString(36).slice(2, 6);
function emitOnDuty(fix: Parameters<typeof driverSocketEvents.emitLocation>[0]): void {
  if (onDuty()) driverSocketEvents.emitLocation({ ...fix, rt: RT });
}

interface Coords {
  latitude: number;
  longitude: number;
  heading?: number | null;
  speed?: number | null;
}

interface Options {
  enabled?: boolean;
  /** true during an active trip → BestForNavigation; false when idle/online → Balanced */
  isOnTrip?: boolean;
}

const MAX_PLAUSIBLE_SPEED_KMH = 180;
// How old a cached position can be and still be used as a seed (5 min)
const MAX_LAST_KNOWN_AGE_MS = 5 * 60 * 1000;

// ── Background location task ─────────────────────────────────────────────
// expo-location's `startLocationUpdatesAsync` only keeps reporting positions
// while the app is backgrounded if it's wired to an expo-task-manager task —
// `watchPositionAsync` (used below in `startWatch`) is foreground-only and is
// suspended by the OS a few seconds after backgrounding. `defineTask` MUST be
// called at module scope (before any component mounts) — Expo re-invokes the
// registered task by name from a headless JS instance when the OS wakes the
// app for a location update, so this can't live inside the hook body.
export const DRIVER_LOCATION_TASK = 'EYEGO_DRIVER_LOCATION_TASK';

/**
 * Does this device have an OS mock-location provider switched on?
 *
 * Module scope rather than component state, and that is the point. The app has
 * detected mock providers for a long time and kept the answer to itself —
 * `isMocked` was a `useState` inside this hook, so the phone being spoofed knew
 * and the platform did not. Every location frame now carries it, including the
 * ones the background task emits from a headless JS instance where no component
 * state exists.
 *
 * A signal, not proof: a patched client can stop sending it. It catches the
 * casual case and gives an operator something to look at.
 */
let mockedProvider = false;

if (!TaskManager.isTaskDefined(DRIVER_LOCATION_TASK)) {
  TaskManager.defineTask(DRIVER_LOCATION_TASK, async ({ data, error }: any) => {
    if (error) {
      console.warn('[DriverLocation] Background task error:', error.message);
      return;
    }
    const locations = data?.locations as Location.LocationObject[] | undefined;
    const latest = locations?.[locations.length - 1];
    if (!latest || isOlderThanReported(latest.timestamp)) return;
    // Foreground: the task is the trip's pause-proof source, so feed the same
    // broadcaster the watch does — screens and the stale-watch clock see it too.
    if (fixListeners.size > 0) {
      broadcastFix(latest, 'task');
      return;
    }
    // Background execution: no React state/closures from the hook survive
    // here, so push straight to the same channel the foreground watch uses
    // (driverSocketEvents.emitLocation is a plain module export backed by a
    // lazily-created, already-connected socket — see useDriverSocket.ts and
    // app/(trip)/tracking/[id].tsx for the equivalent foreground emit).
    const fix = {
      lat: latest.coords.latitude,
      lng: latest.coords.longitude,
      heading: latest.coords.heading ?? 0,
      speed: latest.coords.speed ?? 0,
      fixAt: latest.timestamp,
      // Module scope, not the component's ref: the OS re-invokes this task from
      // a headless JS instance where no component state exists. See
      // `mockedProvider` for why the flag is reported at all.
      mocked: mockedProvider,
      src: 'task-bg',
    };
    lastReportedFix = fix;
    // A headless relaunch can run before the store hydrates: ask storage too
    // (sign-out removes both keys, so a signed-out phone stays silent).
    const [onlineKey, tripKey] = await Promise.all([
      AsyncStorage.getItem('eyego_driver_is_online').catch(() => null),
      AsyncStorage.getItem('eyego_driver_active_trip_id').catch(() => null),
    ]);
    if (!onDuty() && onlineKey !== 'true' && !tripKey) return;
    try {
      driverSocketEvents.emitLocation({ ...fix, rt: RT });
    } catch (e) {
      console.warn('[DriverLocation] Background emitLocation failed:', e);
    }
  });
}

// No distance filter. On iOS that is -1 (kCLDistanceFilterNone), NOT 0: CoreLocation
// treats 0 as a real filter, and every simulated fix carries deltaDistance 0, so a
// 0 m filter still delivered one fix per watch start and then nothing (run
// 48291937224: distanceFilter 0.0 in the log, one delegate call per subscription;
// the probe app, filter -1, got every point). Android rejects a negative distance.
const NO_DISTANCE_FILTER = Platform.OS === 'ios' ? -1 : 0;

async function startBackgroundLocationTracking(isOnTrip: boolean) {
  try {
    const alreadyStarted = await Location.hasStartedLocationUpdatesAsync(DRIVER_LOCATION_TASK);
    if (alreadyStarted) return;
    await Location.startLocationUpdatesAsync(DRIVER_LOCATION_TASK, {
      accuracy: isOnTrip ? Location.Accuracy.BestForNavigation : Location.Accuracy.Balanced,
      timeInterval: 5000,
      distanceInterval: NO_DISTANCE_FILTER,
      activityType: Location.ActivityType.AutomotiveNavigation,
      showsBackgroundLocationIndicator: true,
      foregroundService: {
        // This service now only runs during a trip (see the isOnTrip gate in the
        // hook), so the copy says so — "EyeGo Driver is online" was misleading
        // when it could appear with the app closed and no trip in progress.
        notificationTitle: 'Trip in progress',
        notificationBody: 'Sharing your location with your passengers until the trip ends.',
        notificationColor: '#3B82F6',
      },
      pausesUpdatesAutomatically: false,
    });
  } catch (err) {
    console.warn('[DriverLocation] Failed to start background location updates:', err);
  }
}

async function stopBackgroundLocationTracking() {
  try {
    const alreadyStarted = await Location.hasStartedLocationUpdatesAsync(DRIVER_LOCATION_TASK);
    if (alreadyStarted) await Location.stopLocationUpdatesAsync(DRIVER_LOCATION_TASK);
  } catch (err) {
    console.warn('[DriverLocation] Failed to stop background location updates:', err);
  }
}

// ── Ref-count background tracking ────────────────────────────────────────
// This hook mounts on home + active + tracking simultaneously. Without a
// refcount, unmounting ONE of those screens (e.g. leaving the active-trip
// screen while still online on home) would call stopBackgroundLocationTracking
// and tear down location for ALL consumers. Mirror the socket refcount pattern:
// only stop when the last consumer releases.
let bgTrackingRefs = 0;

function releaseBackgroundTracking() {
  bgTrackingRefs = Math.max(0, bgTrackingRefs - 1);
  if (bgTrackingRefs === 0) {
    // fire-and-forget: React cleanup can't be async
    stopBackgroundLocationTracking();
  }
}

// ── Presence heartbeat ───────────────────────────────────────────────────
//
// THE BUG THIS EXISTS FOR: a parked driver disappears from dispatch.
//
// The server's supply index keeps a presence key with a 90-second TTL, and the
// only thing that refreshes it is a location ping. But iOS pauses the watch
// below when the vehicle stops — it fires when the vehicle MOVES. A driver
// waiting at a rank, at the airport, or outside a mall produces no fixes at
// all, so after ninety motionless seconds they age out of the pool and stop
// being offered rides. That is the exact population most available to take one.
//
// So position is not the only thing being reported here; liveness is. Re-send
// the last known fix on a timer whether or not it has changed. 25s against a
// 90s TTL survives two dropped beats.
//
// One timer for the whole app: this hook mounts on home, active and tracking
// at once, and three heartbeats is three times the radio for no extra
// information. Refcounted like the background tracking above.
const HEARTBEAT_MS = 25_000;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let heartbeatRefs = 0;
/** The most recent fix from any instance — what the heartbeat re-sends. */
let lastReportedFix: { lat: number; lng: number; heading: number; speed: number; mocked?: boolean; fixAt?: number; src?: string } | null = null;

/**
 * THE HTTP HALF OF THE HEARTBEAT.
 *
 * BUGFIX ("I request the trip on the rider app, switch back to the driver app
 * on the same phone, and nothing shows").
 *
 * One handset can only foreground one app. The moment the rider app comes
 * forward the OS suspends this one: the websocket dies, this timer stops, and
 * ninety seconds later the server's presence key expires and the driver drops
 * out of the Redis geo-set that dispatch searches. They come back to a home
 * screen that still says "Online" and a search that already gave up on them.
 *
 * `POST /driver/presence` has existed on the server since the "is there another
 * way to connect the driver apart from the socket?" pass and nothing ever
 * called it. It performs the SAME `supply.upsertDriver` write the socket ping
 * does — same pool, same TTL, same eligibility rule — over plain HTTP, which
 * works in every case a websocket does not: a captive portal, a carrier proxy,
 * a token rotation mid-flight, a socket that reports `connected` but is a
 * zombie after a foreground.
 *
 * Deliberately fired on EVERY beat rather than only when the socket looks
 * down: `socket.connected` is a client-side belief, and the case that keeps
 * costing rides is exactly the one where that belief is wrong. One small POST
 * every 25 s is nothing next to a driver missing the work.
 *
 * It also carries the answer back — the server's own verdict on whether this
 * driver is dispatchable and, if not, why — which is what turns "nothing shows
 * and I don't know why" into a sentence on the home screen.
 */
/**
 * Why a beat did not produce a verdict. `null` means it did.
 *
 * The 25-second heartbeat ignores this — a dropped beat genuinely is not worth
 * surfacing when another is seconds away. `beatPresenceNow` does not, because a
 * driver who just TAPPED something is owed an answer. See PresenceBeatResult.
 */
export type PresenceBeatFailure = 'NO_FIX' | 'OFFLINE' | 'NETWORK' | 'BAD_RESPONSE';
export interface PresenceBeatResult {
  ok: boolean;
  failure: PresenceBeatFailure | null;
  dispatchable: boolean | null;
}

async function beatPresenceOverHttp(): Promise<PresenceBeatResult> {
  const fix = lastReportedFix;
  /**
   * NO FIX IS A RESULT, NOT A REASON TO GO QUIET.
   *
   * BUGFIX ("when the dispatch cannot see you toast comes on the index page of
   * the driver app, when you click on check now, nothing happens").
   *
   * This was a bare `return`. The banner it backs says, in as many words, that
   * the usual cause is "a stale GPS fix" — so the single most likely state when
   * a driver taps Check now is the state in which this function did nothing at
   * all, told nobody, and left the banner exactly as it was. The button was not
   * wired to a no-op; it was wired to a function that no-ops precisely when it
   * is needed.
   *
   * It still does not beat without a fix — beating a stale position would put a
   * wrong location in the pool, which is worse. It now SAYS so, and the caller
   * decides whether that deserves a sentence.
   */
  if (!fix) return { ok: false, failure: 'NO_FIX', dispatchable: null };
  const store = useDriverStore.getState();
  // Offline is a decision, not a network condition — never put a driver who
  // deliberately went offline back into the pool.
  if (!store.isLoggedIn || !store.isOnline) {
    return { ok: false, failure: 'OFFLINE', dispatchable: null };
  }
  try {
    const res = await driverApi.presence({
      lat: fix.lat,
      lng: fix.lng,
      heading: fix.heading,
      speed: fix.speed,
      ageMs: fix.fixAt ? Math.max(0, Date.now() - fix.fixAt) : undefined,
    });
    const data = (res?.data as any)?.data;
    if (data && typeof data.dispatchable === 'boolean') {
      useDriverStore.getState().setDispatchStatus({
        dispatchable: data.dispatchable,
        reason: data.reason ?? null,
        autoPaused: data.autoPaused === true,
      });
      return { ok: true, failure: null, dispatchable: data.dispatchable };
    }
    return { ok: false, failure: 'BAD_RESPONSE', dispatchable: null };
  } catch {
    // Still not surfaced HERE — the heartbeat calls this too, and the next one
    // is 25 s away. The tap path reads the result and speaks for itself.
    return { ok: false, failure: 'NETWORK', dispatchable: null };
  }
}

/**
 * Beat presence RIGHT NOW. Called on foreground, which is the one moment the
 * 25-second cadence is too slow to matter: the driver has just switched back
 * from the rider app on the same phone and a search may be parked on them.
 */
export function beatPresenceNow(): Promise<PresenceBeatResult> {
  const beat = beatPresenceOverHttp();
  try {
    if (lastReportedFix) emitOnDuty({ ...lastReportedFix, src: `fg:${lastReportedFix.src ?? '?'}` });
  } catch {
    // Socket not up yet; the HTTP beat above already did the important half.
  }
  // Awaitable on purpose: the foreground resync can only find this driver a
  // parked search if the pool already knows they are back. Ordering, not speed.
  return beat;
}

function acquireHeartbeat() {
  heartbeatRefs++;
  if (heartbeatTimer) return;
  heartbeatTimer = setInterval(() => {
    // A paused watch is restarted, not trusted — see lastWatchFixAt.
    // A watch that never started (hung or failed) counts as quiet too, and a
    // one-shot fix backs the restart up in case the stream stays dead.
    let restarting = false;
    if (watchRefs > 0 && Date.now() - lastWatchFixAt > WATCH_STALE_MS) {
      lastWatchFixAt = Date.now(); // one restart per window, not one per beat
      restarting = true;
      stopSharedWatch();
      void startSharedWatch();
      Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced })
        .then((pos) => { if (watchRefs > 0) broadcastFix(pos, 'restart-oneshot'); })
        .catch(() => {});
    }
    if (!lastReportedFix) return;
    try {
      // Not while the one-shot is in flight: the server keeps one frame per 2 s,
      // so this stale re-send won the slot and the fresh fix behind it was dropped.
      if (!restarting) emitOnDuty({ ...lastReportedFix, src: `beat:${lastReportedFix.src ?? '?'}` });
    } catch {
      // Socket down. The next beat retries; there is nothing to queue, because
      // a stale position delivered late is worse than none at all.
    }
    // Independent of the socket, on purpose — see beatPresenceOverHttp.
    void beatPresenceOverHttp();
  }, HEARTBEAT_MS);
}

function releaseHeartbeat() {
  heartbeatRefs = Math.max(0, heartbeatRefs - 1);
  if (heartbeatRefs === 0 && heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

/** The last fix this device reported, for the socket's reconnect re-emit. */
export function lastKnownReportedFix() {
  return lastReportedFix;
}

/**
 * ── ONE FOREGROUND GPS WATCH FOR THE WHOLE APP ──────────────────────────────
 *
 * BUGFIX ("make sure the architecture is sound and fully fluid").
 *
 * The background task and the presence heartbeat were both ref-counted so that
 * N consumers share one of each (`bgTrackingRefs`, `heartbeatRefs`). The
 * FOREGROUND watch was not: it lived in a per-instance `watchRef`, so every
 * component calling `useDriverLocation()` opened its own
 * `Location.watchPositionAsync`.
 *
 * Three consumers call it — `(tabs)/home`, `(trip)/active/[id]` and
 * `(trip)/tracking/[id]` — and home is a TAB, so it stays mounted for the whole
 * session. A driver on a trip therefore had TWO live GPS subscriptions, and
 * because `applyPosition` also emits to the socket, the device reported its
 * position to the server TWICE for every fix. Double the GPS wake-ups, double
 * the socket traffic, and two independent re-render streams on the busiest code
 * path either app has.
 *
 * Now the subscription is acquired and released like the other two shared
 * resources, and the work is split by who it belongs to:
 *
 *   SHARED, once per fix   `lastReportedFix` + the socket emit
 *   PER CONSUMER           their own `setLocation` / `setIsMocked`
 *
 * The hook's return shape is unchanged, so no caller had to be touched.
 */
let sharedWatch: Location.LocationSubscription | null = null;
let watchRefs = 0;
/** Highest accuracy any current consumer asked for. A trip wins over idle. */
let watchWantsNavAccuracy = false;
const fixListeners = new Set<(pos: Location.LocationObject, heading: number) => void>();

/**
 * HEADING IS A PROPERTY OF THE DEVICE, NOT OF A CONSUMER.
 *
 * These were component refs, so each consumer kept its own memory of the last
 * good course and the last compass reading — two components could therefore
 * report DIFFERENT headings for the same physical fix, and whichever emitted
 * last won on the server. Module scope is where a device-level fact belongs,
 * and it is what lets the shared broadcast resolve the heading once.
 */
/** ~5 km/h. Below this a GPS course is noise — it spins on a parked car. */
const MOVING_MPS = 1.4;
let lastCourse: number | null = null;
let compassHeading: number | null = null;

/** GPS course when it is trustworthy, else the compass, else nothing useful. */
function resolveHeadingShared(pos: Location.LocationObject): number {
  const course = pos.coords.heading;
  const speed = pos.coords.speed ?? 0;
  // Below walking pace a GPS course is noise — it spins on a parked car.
  if (typeof course === 'number' && course >= 0 && speed >= MOVING_MPS) {
    lastCourse = course;
    return course;
  }
  if (lastCourse != null) return lastCourse;
  if (compassHeading != null) return compassHeading;
  return typeof course === 'number' && course >= 0 ? course : 0;
}

/** Shared per-fix work, done exactly once however many consumers there are. */
function reportFix(pos: Location.LocationObject, heading: number, src: string) {
  const fix = {
    lat: pos.coords.latitude,
    lng: pos.coords.longitude,
    heading,
    speed: pos.coords.speed ?? 0,
    mocked: mockedProvider,
    fixAt: pos.timestamp,
    src,
  };
  // Held for the heartbeat and the socket's reconnect re-emit — see above.
  lastReportedFix = fix;
  try {
    emitOnDuty(fix);
  } catch (e) {
    console.warn('[DriverLocation] Foreground emitLocation failed:', e);
  }
}

/**
 * When the shared watch last delivered a fix. iOS pauses a CLLocationManager
 * that sits still for a while (pausesLocationUpdatesAutomatically defaults on,
 * expo-location never resumes it), so a driver parked for an hour stopped
 * getting fixes for good and the heartbeat kept re-sending the stale one: the
 * bus never moved on either phone (run 46902192220 #11). The heartbeat restarts
 * a watch that has gone quiet; a fresh startUpdatingLocation un-pauses it and
 * delivers the current position at once.
 */
let lastWatchFixAt = 0;
const WATCH_STALE_MS = 60_000;

/**
 * A position never goes backwards in time. A restarted watch, the one-shot and
 * the launch seed all hand back CoreLocation's CACHED fix with its old
 * timestamp; that overwrote a fresh task fix 9 s later and the heartbeat then
 * re-sent a 10-minute-old position for the rest of the leg (run 47464816272 #1).
 */
function isOlderThanReported(timestamp: number | undefined): boolean {
  return !!(timestamp && lastReportedFix?.fixAt && timestamp < lastReportedFix.fixAt);
}

function broadcastFix(pos: Location.LocationObject, src = 'watch') {
  if (isOlderThanReported(pos.timestamp)) return;
  lastWatchFixAt = Date.now();
  // Resolved and reported ONCE, then handed to every consumer, so all of them
  // agree on the heading and the server hears about the fix a single time.
  const heading = resolveHeadingShared(pos);
  reportFix(pos, heading, src);
  fixListeners.forEach((fn) => {
    try {
      fn(pos, heading);
    } catch (e) {
      console.warn('[DriverLocation] fix listener threw:', e);
    }
  });
}

/**
 * Bumped by every start and stop, so only the newest watch counts.
 *
 * The error handler used to run `sharedWatch?.remove()` while the start was
 * still awaiting, when `sharedWatch` was null. The dead subscription was then
 * assigned anyway, and `if (sharedWatch) return` blocked every reopen until the
 * heartbeat's stale check 60-85 s later. That is the "one watch frame per ~75 s"
 * in run 48077077300. Two overlapping starts (heartbeat restart + error reopen)
 * also leaked the loser.
 */
let watchGen = 0;

function stopSharedWatch() {
  watchGen++;
  sharedWatch?.remove();
  sharedWatch = null;
}

async function startSharedWatch() {
  if (sharedWatch) return;
  const gen = ++watchGen;
  const accuracy = watchWantsNavAccuracy
    ? Location.Accuracy.BestForNavigation
    : Location.Accuracy.Balanced;
  try {
    const sub = await Location.watchPositionAsync(
      // Never a distance filter (NO_DISTANCE_FILTER). CoreLocation applies it
      // itself, and a fix it judges "not moved" never reaches the delegate: the bus
      // froze on the rider's map for whole trips (runs 48193116017, 48291937224).
      // The server keeps one frame per 2 s, so 1 Hz costs nothing it would use.
      { accuracy, timeInterval: 3000, distanceInterval: NO_DISTANCE_FILTER },
      broadcastFix,
      // expo-location ends the native stream on a CoreLocation error (the
      // transient kCLErrorLocationUnknown is ignored by scripts/patch-expo-location.js).
      // Reopen, unless a newer start or stop already replaced this watch.
      () => {
        if (gen !== watchGen) return;
        stopSharedWatch();
        setTimeout(() => { if (watchRefs > 0) void startSharedWatch(); }, 2000);
      },
    );
    // Errored or superseded while starting: drop it, the newer start owns the slot.
    if (gen !== watchGen) { sub.remove(); return; }
    sharedWatch = sub;
  } catch (err) {
    console.warn('[DriverLocation] watchPositionAsync failed — retrying in 5s', err);
    setTimeout(() => {
      if (watchRefs > 0 && gen === watchGen) void startSharedWatch();
    }, 5000);
  }
}

/**
 * THE WATCH CAN GO QUIET WHILE THE DEVICE MOVES, SO POLL THE CACHED FIX TOO.
 *
 * Run 48341685883 had distanceFilter -1 (confirmed in locationd's log) and the
 * bus still froze for the whole trip: each watch subscription delivered ONE fix
 * (the simulator's boot point, fresh timestamp) and nothing after, while
 * getLastKnownPositionAsync returned the live position every time it was read.
 * Reading CLLocationManager.location is cheap (no extra GPS wake-up). Broadcast
 * it when it has moved, so a stuck stream can't freeze the marker. A streaming
 * watch keeps lastReportedFix current, and then this sends nothing.
 */
const POLL_MS = 3000;
const POLL_MOVED_KM = 0.005;
let pollTimer: ReturnType<typeof setInterval> | null = null;

function pollCachedFix() {
  Location.getLastKnownPositionAsync({ maxAge: 10_000 })
    .then((pos) => {
      if (!pos || watchRefs === 0) return;
      const last = lastReportedFix;
      if (last && haversineKm(last.lat, last.lng, pos.coords.latitude, pos.coords.longitude) < POLL_MOVED_KM) return;
      broadcastFix(pos, 'poll');
    })
    .catch(() => {});
}

async function acquireWatch(wantsNavAccuracy: boolean) {
  watchRefs++;
  if (!pollTimer) pollTimer = setInterval(pollCachedFix, POLL_MS);
  // A consumer that needs navigation accuracy upgrades the shared watch for
  // everyone; the alternative is two subscriptions again, which is the bug.
  if (wantsNavAccuracy && !watchWantsNavAccuracy) {
    watchWantsNavAccuracy = true;
    stopSharedWatch();
  }
  await startSharedWatch();
}

/**
 * THE COMPASS, SHARED THE SAME WAY.
 *
 * `watchHeadingAsync` reads one magnetometer. Opening it once per mounted
 * consumer gave three subscriptions to the same sensor, all writing the same
 * module-level `compassHeading` — pure duplicate wake-ups for a value that can
 * only ever have one answer.
 */
let compassSub: { remove: () => void } | null = null;
let compassRefs = 0;

async function acquireCompass() {
  compassRefs++;
  if (compassSub) return;
  try {
    const { status } = await Location.getForegroundPermissionsAsync();
    if (status !== 'granted' || compassRefs === 0) return;
    const sub = await Location.watchHeadingAsync((h) => {
      // trueHeading is -1 until the compass calibrates; magHeading covers it.
      const deg = h.trueHeading >= 0 ? h.trueHeading : h.magHeading;
      if (Number.isFinite(deg)) compassHeading = deg;
    });
    // Everyone released while we were awaiting permission.
    if (compassRefs === 0) { sub.remove(); return; }
    compassSub = sub;
  } catch {
    // No compass / permission denied — headings fall back to GPS course only.
  }
}

function releaseCompass() {
  compassRefs = Math.max(0, compassRefs - 1);
  if (compassRefs === 0) {
    compassSub?.remove();
    compassSub = null;
  }
}

function releaseWatch() {
  watchRefs = Math.max(0, watchRefs - 1);
  if (watchRefs === 0) {
    stopSharedWatch();
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
    watchWantsNavAccuracy = false;
  }
}

export function useDriverLocation({ enabled = true, isOnTrip = false }: Options = {}) {
  const [location, setLocation] = useState<Coords | null>(null);
  const [hasPermission, setHasPermission] = useState(false);
  const [isMocked, setIsMocked] = useState(false);
  /** True while this instance holds a listener + a ref on the shared watch. */
  const listeningRef = useRef(false);
  const cancelledRef = useRef(false);
  const permissionGranted = useRef(false);
  // Whether THIS hook instance incremented the background-tracking refcount,
  // so cleanup only releases the ref it actually acquired.
  const bgAcquiredRef = useRef(false);
  // True when the OS reports a mock GPS provider is active — a persistent
  // condition that must NOT be cleared by a later plausible-speed fix.
  const osMockRef = useRef(false);

  // ── Reported heading ──────────────────────────────────────────────────────
  // What the RIDER's app draws the vehicle's rotation from, so it has to be the
  // best available answer rather than a raw sensor value.
  //
  // BUGFIX ("the car on the rider app doesn't move even when I turn the phone"):
  // this hook sent `pos.coords.heading ?? 0`. GPS `heading` is course over
  // GROUND — it is only meaningful while actually moving, and reads -1 or 0 when
  // stopped or crawling. So a stationary or slow-moving vehicle reported "due
  // north" forever and the rider's car marker sat frozen pointing up, no matter
  // which way the vehicle was really facing.
  //
  // Order of preference:
  //   1. GPS course while genuinely moving — the only source that reflects the
  //      direction of TRAVEL, and immune to a phone sitting askew in a cradle;
  //   2. the last good course, while briefly stopped (at a light, in traffic) —
  //      the vehicle is still pointing the way it was going;
  //   3. the compass, when there has never been a course to hold (just went on
  //      shift, parked at the pickup waiting for the rider). This is the case
  //      that was reported: the driver was stopped AT the pickup, so no course
  //      had ever existed.
  // The compass is deliberately LAST: a handset in a metal cradle reads the
  // cradle as much as the road, which is why it must never outrank real course
  // data (see @eyego/maps useVehicleHeading — the same model, receiving end).

  // The compass is a DEVICE resource, acquired like the GPS watch — see
  // `acquireCompass`. It used to be a per-instance effect, so every mounted
  // consumer opened its own `watchHeadingAsync` on the same magnetometer.
  useEffect(() => {
    void acquireCompass();
    return releaseCompass;
  }, []);

  const applyPosition = useCallback((pos: Location.LocationObject, sharedHeading: number) => {
    if (cancelledRef.current) return;
    const speedMs = pos.coords.speed ?? 0;
    const speedKmh = speedMs * 3.6;
    if (speedKmh > MAX_PLAUSIBLE_SPEED_KMH) {
      console.warn(`[DriverLocation] Implausible speed: ${speedKmh.toFixed(1)} km/h`);
      setIsMocked(true);
    } else if (!osMockRef.current) {
      // A plausible fix arrived and the OS-level mock provider is not active —
      // clear the transient implausible-speed flag so the UI doesn't stay stuck.
      setIsMocked((prev) => (prev ? false : prev));
    }
    /**
     * The heading is HANDED IN, resolved once by the broadcaster.
     *
     * It used to be computed per consumer from per-consumer refs, so two
     * mounted screens could disagree about which way the same vehicle was
     * pointing — and whichever emitted last won on the server. See
     * `resolveHeadingShared`.
     */
    const reportedHeading = sharedHeading;
    setLocation({
      latitude: pos.coords.latitude,
      longitude: pos.coords.longitude,
      heading: reportedHeading,
      speed: pos.coords.speed,
    });
    // No emit here: broadcastFix already reported this fix once. A second
    // reportFix(..., 'listener') double-sent every fix and relabelled its src,
    // so the server's [loc] log could never say which path fed it (run 47845647889).
  }, []);

  /**
   * Join the ONE shared watch rather than opening another.
   *
   * `watchRef` used to hold this instance's own `watchPositionAsync`
   * subscription, which is how three mounted consumers became three GPS
   * subscriptions and three socket emits per fix. See the note on
   * `sharedWatch`. What is left here is registration: add this component's
   * listener, take a reference on the shared subscription, and let the module
   * decide whether it needs starting.
   *
   * `isOnTrip` still upgrades accuracy — it now upgrades it for everyone, which
   * is correct: the device either needs navigation-grade fixes or it does not,
   * and it cannot need both at once.
   */
  const startWatch = useCallback(async () => {
    if (listeningRef.current) return;
    listeningRef.current = true;
    fixListeners.add(applyPosition);
    // A consumer joining late starts from the device's current fix: the seed is
    // broadcast before this listener exists, and a parked phone sends no next
    // fix, so the trip map had no position and drew no route (run 48193116017 #2).
    const f = lastReportedFix;
    if (f) setLocation((prev) => prev ?? { latitude: f.lat, longitude: f.lng, heading: f.heading, speed: f.speed });
    await acquireWatch(isOnTrip);
  }, [applyPosition, isOnTrip]);

  /** Symmetric with `startWatch` — only releases the ref it actually took. */
  const stopWatch = useCallback(() => {
    if (!listeningRef.current) return;
    listeningRef.current = false;
    fixListeners.delete(applyPosition);
    releaseWatch();
  }, [applyPosition]);

  useEffect(() => {
    if (!enabled) return;

    cancelledRef.current = false;
    // Start beating immediately — before the first fix, even. The timer no-ops
    // until there is something to report, and starting it here means the
    // acquire/release pairing is symmetric with the cleanup below regardless of
    // which branch of the async setup runs.
    acquireHeartbeat();

    (async () => {
      // ── 1. Permission ─────────────────────────────────────────────────
      // On Android, defer the permission dialog by 500ms so the UI has time to
      // render before the system dialog appears. Without this, the dialog can
      // appear before the screen is visible, causing a jarring UX.
      if (Platform.OS === 'android') {
        await new Promise<void>((resolve) => setTimeout(resolve, 500));
      }
      if (cancelledRef.current) return;
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (cancelledRef.current) return;
      if (status !== 'granted') {
        setHasPermission(false);
        return;
      }
      setHasPermission(true);
      permissionGranted.current = true;

      // ── Background ("Always") permission — ON-TRIP ONLY ───────────────
      //
      // BUGFIX (reported: "the driver app needs location set to Always before it
      // works, and I can see in the Dynamic Island that my location is being used
      // when the app isn't even open"): this used to request the Always
      // permission unconditionally, the moment the hook mounted, and then start
      // the background task for any `enabled` session — including a driver simply
      // sitting online and idle. So the app held a background location session
      // essentially all the time, and a driver who declined Always (many do, and
      // it is a reasonable thing to decline) got a degraded app.
      //
      // Uber/Bolt ask for While-Using up front and escalate to Always only when
      // there is a live trip to justify it. Foreground reporting already works
      // without it (see the emitLocation in applyPosition above), so being online
      // and idle needs nothing more than While-Using.
      /**
       * ANDROID NEVER ASKS FOR BACKGROUND LOCATION. iOS STILL DOES.
       *
       * Android 10 introduced ACCESS_BACKGROUND_LOCATION, and Google gates it
       * behind a Play Console declaration, a recorded demo video and a policy
       * review that is the most common reason a driver app sits in review for
       * weeks. A foreground service with the `location` type does not need it:
       * started while the app is visible — which it is, because the driver just
       * accepted a trip — it keeps receiving fixes with the screen off and the
       * app backgrounded. What is given up is tracking after the driver swipes
       * the app away, which is the case a persistent notification is there to
       * discourage anyway.
       *
       * iOS has no equivalent trade. UIBackgroundModes: [location] plus the
       * Always authorisation is the ordinary, uncontroversial way to do this,
       * Apple reviews it without ceremony, and dropping it would cost real
       * tracking for nothing.
       *
       * If this ever needs revisiting, the decision and its cost are in
       * docs/superpowers/plans/2026-08-31-production-readiness.md §2.3.
       */
      // Never awaited: an unanswered Always prompt used to hold the watch and
      // the task below hostage. Neither needs it; it only extends tracking to
      // an app the driver swiped away.
      if (isOnTrip && Platform.OS === 'ios') {
        // Don't re-prompt on every trip: if it was already decided, respect that.
        void Location.getBackgroundPermissionsAsync()
          .then((existing) =>
            existing.status !== 'granted' && existing.canAskAgain
              ? Location.requestBackgroundPermissionsAsync()
              : existing,
          )
          .catch(() => {});
      }

      // ── 2. Mock provider check ────────────────────────────────────────
      try {
        const { areMockProvidersEnabled } = await (Location as any).getMockProviderStatusAsync?.() ?? {};
        if (areMockProvidersEnabled) {
          osMockRef.current = true;
          mockedProvider = true;
          setIsMocked(true);
          console.warn('[DriverLocation] Mock GPS provider detected');
        }
      } catch { /* not available on this platform */ }

      // ── 3. Seed with last-known position instantly ────────────────────
      // This gives us a non-null location immediately so the toggle never
      // blocks on a cold GPS fix.
      try {
        const last = await Location.getLastKnownPositionAsync({ maxAge: MAX_LAST_KNOWN_AGE_MS });
        // Through the shared broadcaster, so the seed resolves its heading the
          // same way a watched fix does and reaches every consumer at once.
          if (last && !cancelledRef.current) broadcastFix(last, 'seed');
      } catch { /* no cached position — that's fine */ }

      // ── 4. Start the continuous watch immediately ────────────────────
      // Don't block on getCurrentPositionAsync first — the watch will
      // deliver a fresh high-accuracy fix within its first update.
      if (!cancelledRef.current) await startWatch();

      // ── 4b. Start the background task — ONLY during a trip ────────────
      // watchPositionAsync above is foreground-only; the background task keeps
      // positions flowing while the app is backgrounded. Gated on `isOnTrip` so
      // an idle online driver never holds a background location session (which
      // is what put the location indicator in the Dynamic Island with the app
      // closed). When the trip ends this effect re-runs with isOnTrip false and
      // the cleanup below releases the tracking ref.
      // Foreground permission is enough to START it (expo checks only that):
      // started while the app is open it keeps running, with iOS's blue pill,
      // and unlike the watch it never auto-pauses (run 47210393943 #6).
      if (!cancelledRef.current && isOnTrip) {
        bgTrackingRefs++;
        bgAcquiredRef.current = true;
        await startBackgroundLocationTracking(isOnTrip);
      }

      // ── 5. Force a fresh one-shot fix concurrently ───────────────────
      // Runs in parallel with the watch; overwrites the stale seed if the
      // watch is slow to fire its first update.
      Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced })
        .then((pos) => { if (!cancelledRef.current) broadcastFix(pos, 'oneshot'); })
        .catch(() => { /* watch will provide a fix soon */ });
    })();

    // ── 6. Re-start watch when app comes back to foreground ──────────
    //      Also re-check permissions — they may have been revoked mid-session.
    const handleAppState = async (next: AppStateStatus) => {
      if (next !== 'active' || cancelledRef.current) return;
      /**
       * BACK IN THE POOL BEFORE ANYTHING ELSE.
       *
       * The same-handset case: the driver has just come back from the rider app,
       * their presence key expired while they were away, and a dispatch search
       * may be parked waiting for supply RIGHT NOW. This beat re-adds them and,
       * server-side, re-runs any parked search on the absent→present edge — so
       * an offer can land in the second after the switch rather than after the
       * next 25-second tick, by which time the cascade has moved on.
       *
       * Fired before the permission re-check on purpose: it uses the LAST known
       * fix, needs no new GPS read, and must not queue behind an await.
       */
      beatPresenceNow();
      // Always re-check permission status; user may have revoked it in Settings
      const { status } = await Location.getForegroundPermissionsAsync();
      if (status !== 'granted') {
        setHasPermission(false);
        permissionGranted.current = false;
        // Give up this instance's listener and its ref on the shared watch;
        // other consumers keep theirs. See `sharedWatch`.
        stopWatch();
        return;
      }
      // Permission still granted — restart the watch if it was running
      if (permissionGranted.current) {
        startWatch();
      }
    };
    const appStateSub = AppState.addEventListener('change', handleAppState);

    return () => {
      cancelledRef.current = true;
      permissionGranted.current = false;
      stopWatch();
      appStateSub.remove();
      releaseHeartbeat();
      // Release this instance's background-tracking ref. Tracking only actually
      // stops when the LAST consumer (home/active/tracking) releases — so
      // leaving one screen while still online elsewhere won't kill location.
      if (bgAcquiredRef.current) {
        bgAcquiredRef.current = false;
        releaseBackgroundTracking();
      }
    };
  }, [enabled, isOnTrip]);

  return { location, hasPermission, isMocked };
}
