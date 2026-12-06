import { create } from 'zustand';
import {
  getSocket,
  connectSocket,
  disconnectSocket,
  ridesApi,
  socketEvents,
  subscribeToTrip,
  serverNow,
  type TripPath,
  type TripSnapshot,
  type TripStatus,
  type TripEvent,
  type TripChannelState,
} from '@eyego/api';
import type { TripStage } from './tripFlow.store';

/**
 * The rider's single source of truth for the current ride.
 *
 * WHAT THIS REPLACES. Trip state used to live in three places at once —
 * `ride.store.ts`, `tripFlow.store.ts` and assorted React Query caches — with
 * no documented rule for which won when they disagreed, and no version to
 * decide with. On top of that `tripFlow` owned the stage as a client-side
 * STACK: the client decided what stage it was in, and then two `setInterval`
 * polls in the request screen raced the socket pushes to settle the same
 * transition. That is the mechanical reason the request flow felt inconsistent.
 *
 * The rule now: **the server owns the ride, the client owns the camera.**
 * There is one snapshot, it only ever moves forward by version, and the visible
 * stage is a pure function of `status` (see `stageForStatus`). Nothing in the
 * UI may set the stage directly once a trip exists.
 */

interface TripStoreState {
  snapshot: TripSnapshot | null;
  lastSeq: number;
  /** Add to Date.now() for server time. Every countdown uses this. */
  clockSkewMs: number;
  connected: boolean;
  /** True while catching up after a detected gap — drives the "reconnecting" chip. */
  recovering: boolean;
  /** Live dispatch progress: which driver is being asked, and for how much longer. */
  dispatch: {
    driverId: string | null;
    driverLat: number | null;
    driverLng: number | null;
    attempt: number;
    totalCandidates: number;
    expiresAtServerMs: number | null;
    etaSeconds: number | null;
    /**
     * How wide the search currently is, in km, as the SERVER is running it.
     *
     * Not decoration. The cascade genuinely widens — `DISPATCH_RADIUS_KM` then
     * extended then final — and the map draws this as a real ring around the
     * pickup, so the ring growing IS the search widening rather than an
     * animation that happens to loop. Null until the first progress frame.
     */
    radiusKm: number | null;
    /**
     * Nobody is in range yet — the cascade has parked and is re-scanning
     * (`WAITING_FOR_SUPPLY`). The single most common searching state in a quiet
     * area, and the one the screen used to say nothing about.
     */
    waiting?: boolean;
    /** When the search gives up, on the server clock. Null if not known yet. */
    searchExpiresAtServerMs?: number | null;
  } | null;

  /**
   * Live ETA for the leg currently being driven, as the SERVER computed it.
   *
   * One owner for one fact. The legacy tracking screen called Mapbox Directions
   * itself, on a 2→4→8→15 s retry ladder, and displayed that call's duration —
   * so the rider's "6 min away" and the driver's were two different numbers
   * from two different requests, and neither survived navigating away. `leg`
   * matters as much as `minutes`: the same "6 min" means the driver reaching
   * you or you reaching your destination, and conflating them is what made
   * pickup-phase ETAs describe a journey nobody was making yet.
   */
  eta: {
    leg: 'toPickup' | 'toDropoff';
    minutes: number;
    distanceKm: number | null;
    message: string | null;
    rerouted: boolean;
  } | null;

  /**
   * The road line for the live leg. Seeded from `snapshot.path` (so a screen
   * opened mid-trip has a line immediately) and refreshed in place by
   * `trip:eta`/`trip:route` as the driver moves or is re-routed.
   */
  path: TripPath | null;

  /**
   * The server has stopped hearing from the driver's phone on a LIVE trip.
   *
   * Not a trip status — the ride is still IN_PROGRESS and the rider is still in
   * the vehicle. What has stopped is our ability to show where it is. Without
   * this the puck simply freezes, an ETA keeps counting down against a route
   * nobody is driving, and a stale position is indistinguishable from a live
   * one. Set by `DRIVER_LINK_LOST`, cleared by `DRIVER_LINK_RESTORED`.
   */
  driverLinkLostSinceMs: number | null;

  /**
   * THE DRIVER IS ASKING FOR THE VERIFY MY RIDE CODE, RIGHT NOW.
   *
   * The code itself lives in `snapshot.booking.boardingPin` and has done since
   * the feature was built — it was simply never rendered, which is the whole of
   * "the rider app isn't showing the pin verification". This flag is the other
   * half: a passive card the rider has to think to look for is no use at the
   * kerb with a driver waiting, so the driver's tap raises it.
   *
   * Holds the booking id, because on a shared van each passenger has their own
   * code and the frame goes to the whole trip room.
   */
  boardingPinRequestedFor: string | null;
  /**
   * Server timestamp of the ask the rider has already dismissed.
   *
   * The ask now lives on the snapshot rather than in a one-shot socket frame,
   * which is what makes it survive a backgrounded app — and also what would
   * make a dismissed sheet spring straight back on the next snapshot. Comparing
   * against this keeps the dismissal sticky while still letting a driver who
   * asks a SECOND time raise it again.
   */
  dismissedPinRequestAtMs: number | null;
  /** Dismiss the popup (rider tapped Done, or the pin was verified). */
  dismissBoardingPinRequest: () => void;

  /** Begin (or resume) following a trip. Idempotent. */
  watch: (tripId: string) => void;
  /** Stop following. Called when the trip goes terminal or the surface closes. */
  unwatch: () => void;
  /** One-call rehydration — cold start, foreground, reconnect. */
  /**
   * Resolves the rider's active SOLO ride.
   *
   * `ok: false` means the lookup itself failed (offline, 5xx) — it does NOT
   * mean the rider has no trip, and callers must not act as though it does.
   * Collapsing those two cases into a bare `null` is what let a dropped
   * request bounce a rider out of a live trip and back onto the search sheet.
   */
  hydrate: () => Promise<{ trip: TripSnapshot | null; ok: boolean }>;
  /** Server time on this device. */
  now: () => number;
}

let unsubscribe: (() => void) | null = null;
let unsubscribeEta: (() => void) | null = null;
/** Proof-of-life listener — see the note in `watch`. */
let unsubscribeDriverPresence: (() => void) | null = null;
let watchedTripId: string | null = null;

/**
 * The two flags that are DERIVED from a snapshot rather than pushed as frames.
 *
 * Both exist because `BOARDING_PIN_REQUESTED` and `DRIVER_LINK_LOST/RESTORED`
 * are published with `seq: null` and so cannot be replayed. Reading them off
 * the snapshot is what lets any path that produces one — socket state, cold
 * start, foreground hydrate, reconnect replay — settle them.
 *
 * Shared rather than inlined because it originally WAS inlined, in `onState`
 * only. `hydrate()` sets the snapshot with a plain `set` and never ran the
 * derivation, so the one path the user actually hits — switch from the driver
 * app back to the rider app — was the one path that could not raise the PIN
 * sheet. Two callers, one rule.
 */
function deriveFromSnapshot(
  prev: Pick<
    TripStoreState,
    'boardingPinRequestedFor' | 'dismissedPinRequestAtMs' | 'driverLinkLostSinceMs'
  >,
  snapshot: TripSnapshot | null,
): Pick<TripStoreState, 'boardingPinRequestedFor' | 'driverLinkLostSinceMs'> {
  const b = snapshot?.booking as { id?: string; pinRequestedAtMs?: number | null; pinVerified?: boolean } | undefined;
  const askedAt = b?.pinRequestedAtMs ?? null;

  let boardingPinRequestedFor: string | null;
  if (!b?.id || !askedAt || b.pinVerified) {
    boardingPinRequestedFor = null;
  } else if (prev.dismissedPinRequestAtMs != null && askedAt <= prev.dismissedPinRequestAtMs) {
    // Dismissed already. Only a NEWER ask reopens the sheet, otherwise every
    // subsequent snapshot would spring it straight back up.
    boardingPinRequestedFor = prev.boardingPinRequestedFor;
  } else {
    boardingPinRequestedFor = b.id;
  }

  // `undefined` from the server means "no opinion" (presence lookup failed, or
  // this snapshot was built without it) — keep whatever we had rather than
  // inventing either answer. See trip-view.js for the same reasoning.
  const fromSnapshot = snapshot?.driverLinkLostSinceMs;
  const driverLinkLostSinceMs =
    fromSnapshot === undefined ? prev.driverLinkLostSinceMs : (fromSnapshot ?? null);

  return { boardingPinRequestedFor, driverLinkLostSinceMs };
}

export const useTripStore = create<TripStoreState>((set, get) => ({
  snapshot: null,
  lastSeq: 0,
  clockSkewMs: 0,
  connected: false,
  recovering: false,
  dispatch: null,
  eta: null,
  path: null,
  driverLinkLostSinceMs: null,
  boardingPinRequestedFor: null,
  dismissedPinRequestAtMs: null,

  dismissBoardingPinRequest: () =>
    set((s) => ({
      boardingPinRequestedFor: null,
      // Remember WHICH ask was dismissed, not merely that one was — a second
      // tap from the driver has a later timestamp and must be able to reopen.
      dismissedPinRequestAtMs: s.snapshot?.booking?.pinRequestedAtMs ?? Date.now(),
    })),

  watch: (tripId) => {
    if (watchedTripId === tripId && unsubscribe) return;
    const hadRef = unsubscribe != null;
    unsubscribe?.();
    unsubscribeEta?.();
    unsubscribeDriverPresence?.();
    watchedTripId = tripId;
    // BUGFIX ("the panel scrolls but the map is frozen"): this used to call
    // `getSocket()` without taking a reference. `disconnectSocket()` is
    // ref-counted, and when the last SCREEN released its ref it did not merely
    // disconnect — it set the module's `socket` to null, so the next
    // `getSocket()` built a different Socket object. This subscription was
    // still holding listeners on the discarded one: no `trip:event` would ever
    // arrive again, `connected` could never flip back, and the trip screen sat
    // there with a live panel over a map that had stopped receiving positions.
    // Watching a trip IS a use of the socket, so it holds its own ref for
    // exactly as long as it is watching. Released in `unwatch`.
    if (!hadRef) connectSocket();
    // A new trip must not inherit the previous one's line, countdown, a
    // connectivity warning raised against a different driver, or a pin ask the
    // rider dismissed on a ride that is already over.
    //
    // NOR ITS SNAPSHOT. Until the channel's first `onState`, `snapshot` still
    // described the LAST trip — and if that one had ended, every projection
    // (RequestStage's status, trip.tsx's terminal hand-off) read a terminal
    // status against a ride that had just been created. "It timed out" for a
    // request that was two seconds old. A different trip's snapshot is not a
    // stale copy of this one; it is the wrong document.
    const prevSnap = get().snapshot;
    set({
      snapshot: prevSnap && prevSnap.tripId !== tripId ? null : prevSnap,
      lastSeq: prevSnap && prevSnap.tripId !== tripId ? 0 : get().lastSeq,
      dispatch: prevSnap && prevSnap.tripId !== tripId ? null : get().dispatch,
      eta: null,
      path: null,
      driverLinkLostSinceMs: null,
      boardingPinRequestedFor: null,
      dismissedPinRequestAtMs: null,
    });

    /**
     * `trip:eta` is the only source of the live line and the countdown.
     *
     * It lives here rather than in the map component because both the map and
     * the panel need it, and two subscribers meant two slightly different
     * numbers on one screen. Note this listens on the RIDER namespace socket —
     * the same one `subscribeToTrip` uses — so it is joined to the trip room by
     * the subscribe below and needs no join of its own.
     */
    /**
     * PROOF OF LIFE CLEARS THE WARNING. IMMEDIATELY.
     *
     * BUGFIX ("when the rider app says driver signal lost, the only way to get
     * it to come back working is to close the app and open it again — fix this
     * so even when the signal is lost, immediately it's back online it should
     * resolve by itself and not by timeout").
     *
     * The banner was raised by a `DRIVER_LINK_LOST` frame and could ONLY be
     * taken down by a matching `DRIVER_LINK_RESTORED` frame. Three separate
     * things had to go right for that frame to arrive: the server's watcher had
     * to still remember it had warned (it was an in-process Map, so a deploy or
     * a second instance forgot), its 30-second sweep had to come round, and the
     * rider's socket had to be up to receive an unsequenced frame that is never
     * replayed. Miss any one and the warning was permanent — which is precisely
     * why restarting the app was the only cure.
     *
     * A driver position is not an opinion about the link; it IS the link. If a
     * packet from that driver's phone just arrived, the phone is reporting, and
     * no amount of server bookkeeping can make that untrue. So the moment one
     * lands, the banner comes down — no round trip, no sweep, no timeout.
     *
     * Kept alongside the server's frames rather than replacing them: the server
     * still knows things the client cannot (a driver reporting to a DIFFERENT
     * trip, presence expiry with no positions at all), so it keeps the authority
     * to RAISE the warning. This only ever lowers it.
     */
    unsubscribeDriverPresence = socketEvents.onDriverLocation((d: any) => {
      if (d?.tripId && d.tripId !== watchedTripId) return;
      if (!Number.isFinite(d?.lat ?? d?.latitude)) return;
      if (get().driverLinkLostSinceMs == null) return;
      set({ driverLinkLostSinceMs: null });
    });

    unsubscribeEta = socketEvents.onTripEta((e: any) => {
      if (e?.tripId && e.tripId !== watchedTripId) return;
      // Same argument as `onDriverLocation` above: a live ETA is computed from a
      // position the driver's phone just sent, so it is proof the link is up.
      if (get().driverLinkLostSinceMs != null) set({ driverLinkLostSinceMs: null });
      const coords = e?.geometry?.coordinates;
      const leg: 'toPickup' | 'toDropoff' = e?.leg === 'toPickup' ? 'toPickup' : 'toDropoff';
      set((s) => ({
        eta: Number.isFinite(e?.etaMinutes)
          ? {
              leg,
              minutes: Math.max(0, Math.round(e.etaMinutes)),
              distanceKm: Number.isFinite(e?.distanceKm) ? e.distanceKm : null,
              message: typeof e?.message === 'string' ? e.message : null,
              rerouted: e?.rerouted === true,
            }
          : s.eta,
        path:
          Array.isArray(coords) && coords.length >= 2
            ? {
                leg,
                geometry: { type: 'LineString', coordinates: coords },
                distanceKm: Number.isFinite(e?.distanceKm) ? e.distanceKm : 0,
                durationMin: Number.isFinite(e?.etaMinutes) ? e.etaMinutes : 0,
                computedAt: Date.now(),
              }
            : s.path,
      }));
    });

    unsubscribe = subscribeToTrip({
      socket: getSocket(),
      tripId,
      lastSeq: get().snapshot?.tripId === tripId ? get().lastSeq : 0,
      onState: (s: TripChannelState) =>
        set((prev) => ({
          snapshot: s.snapshot,
          lastSeq: s.lastSeq,
          clockSkewMs: s.clockSkewMs,
          connected: s.connected,
          recovering: s.recovering,
          // The boarding-PIN sheet and the signal-lost banner, both read off the
          // snapshot rather than off frames nobody can replay. See the function.
          ...deriveFromSnapshot(prev, s.snapshot),
          // The snapshot SEEDS the line; it never overwrites a fresher one.
          // `trip:eta` fires every ~10 s or 50 m, so its geometry is newer than
          // the snapshot's cached copy for most of a ride — and a resumed
          // screen needs the snapshot's copy to have something to draw at all.
          //
          // BUT a line for the WRONG LEG is worse than no line. When the driver
          // set off, the status went to DRIVER_EN_ROUTE while the server was
          // still computing the toPickup geometry, so the snapshot arrived with
          // `path: null` and this kept the previous line — the toDropoff leg a
          // scheduled trip is given so riders can see where the bus goes. The
          // rider was told "setting off now" over a line drawn to their
          // destination rather than to their pickup. Discard on leg mismatch;
          // one frame with no line is honest, and the right one lands next tick.
          path: pathForStatus(
            s.snapshot?.path && (prev.path == null || s.snapshot.path.leg !== prev.path.leg)
              ? s.snapshot.path
              : prev.path,
            s.snapshot?.status ?? null,
          ),
          eta: legForStatus(s.snapshot?.status ?? null) === prev.eta?.leg ? prev.eta : null,
        })),
      onEvent: (event: TripEvent) => {
        // Dispatch progress is not lifecycle — three drivers may be asked in
        // sequence and only one becomes a transition — so it is tracked
        // alongside the snapshot rather than inside it.
        if (event.type === 'DISPATCH_PROGRESS') {
          const p = event.payload;
          if (p.phase === 'OFFERED') {
            set({
              dispatch: {
                driverId: p.driverId ?? null,
                driverLat: p.driverLat ?? null,
                driverLng: p.driverLng ?? null,
                attempt: p.attempt ?? 0,
                totalCandidates: p.totalCandidates ?? 0,
                expiresAtServerMs: p.expiresAtServerMs ?? null,
                etaSeconds: p.etaSeconds ?? null,
                // An OFFERED frame carries no radius — the search has already
                // found somebody. Keep the last one so the ring does not
                // collapse to nothing between candidates.
                radiusKm: (p as any).radiusKm ?? get().dispatch?.radiusKm ?? null,
                waiting: false,
                searchExpiresAtServerMs: get().dispatch?.searchExpiresAtServerMs ?? null,
              },
            });
          } else if (p.phase === 'SEARCHING' || p.phase === 'WIDENING' || p.phase === 'WAITING_FOR_SUPPLY') {
            set((s) => ({
              dispatch: {
                driverId: null, driverLat: null, driverLng: null,
                attempt: 0,
                totalCandidates: p.totalCandidates ?? s.dispatch?.totalCandidates ?? 0,
                expiresAtServerMs: null, etaSeconds: null,
                // WIDENING is the whole reason this is on the wire: the ring
                // grows because the SEARCH grew, not because a timer fired.
                radiusKm: (p as any).radiusKm ?? s.dispatch?.radiusKm ?? null,
                // WAITING_FOR_SUPPLY was dropped on the floor, so "nobody is
                // online near you" looked exactly like "asking drivers".
                waiting: p.phase === 'WAITING_FOR_SUPPLY',
                searchExpiresAtServerMs:
                  Number.isFinite((p as any).searchTimeoutSeconds) && !s.dispatch?.searchExpiresAtServerMs
                    ? event.serverNowMs + (p as any).searchTimeoutSeconds * 1000
                    : s.dispatch?.searchExpiresAtServerMs ?? null,
              },
            }));
          }
        }
        /**
         * The driver's phone has gone quiet — or come back.
         *
         * Handled here rather than as a status because it is not one: the trip
         * is still running and the rider is still in the car. Both halves must
         * be handled, or a tunnel leaves the warning up permanently and the
         * rider believes the ride is broken long after it recovered.
         */
        if (event.type === 'DRIVER_LINK_LOST') {
          const since = (event.payload as { lastSeenMs?: number } | undefined)?.lastSeenMs;
          set({ driverLinkLostSinceMs: typeof since === 'number' ? since : Date.now() });
        } else if (event.type === 'DRIVER_LINK_RESTORED') {
          set({ driverLinkLostSinceMs: null });
        }

        /**
         * The driver has tapped "mark boarded" on a booking that needs a code.
         *
         * Room-scoped, so every rider on a shared van receives it — each one
         * only acts on it if the booking named is theirs. The snapshot is the
         * authority on the digits; this only decides WHEN to put them in front
         * of the rider.
         */
        if (event.type === 'BOARDING_PIN_REQUESTED') {
          const bookingId = (event.payload as { bookingId?: string } | undefined)?.bookingId ?? null;
          const mine = get().snapshot?.booking?.id;
          if (bookingId && mine && bookingId === mine) {
            set({ boardingPinRequestedFor: bookingId });
          }
        }

        // The search is over the moment a driver is attached or the trip dies.
        if (event.status && !SEARCHING_STATUSES.includes(event.status)) {
          set({ dispatch: null });
        }
        // A trip that has ended cannot have a lost driver link — and a stale
        // warning on the receipt screen would be nonsense.
        if (event.status && TERMINAL_STATUSES.includes(event.status)) {
          set({ driverLinkLostSinceMs: null });
        }
      },
    });
  },

  unwatch: () => {
    const hadRef = unsubscribe != null;
    unsubscribe?.();
    unsubscribeEta?.();
    unsubscribeDriverPresence?.();
    // Balances the `connectSocket()` in `watch`. Only when we actually held one
    // — `unwatch` is called defensively from several unmount paths and a
    // double release would tear the socket out from under another screen.
    if (hadRef) disconnectSocket();
    unsubscribe = null;
    unsubscribeEta = null;
    unsubscribeDriverPresence = null;
    watchedTripId = null;
    set({ snapshot: null, lastSeq: 0, dispatch: null, recovering: false, eta: null, path: null, driverLinkLostSinceMs: null, boardingPinRequestedFor: null, dismissedPinRequestAtMs: null });
  },

  hydrate: async () => {
    try {
      let { trip, dispatch, serverNowMs } = await ridesApi.active();
      /**
       * A TRIP WE ARE WATCHING THAT IS NO LONGER LIVE IS STILL A TRIP.
       *
       * `/rides/active` only answers for live rides, so a search that ended
       * while the app sat in the switcher came back as `trip: null` — and null
       * does not say "it ended", it says "there is nothing". The request stage
       * rendered that as "Sending your request" for ever: the dead page. Ask for
       * the watched trip itself and let its final status do the talking.
       */
      /*
       * …AND A TRIP WE WERE ASKED TO SHOW WINS OVER "THE ACTIVE ONE".
       * `/trip?tripId=` opens one specific trip — an upcoming seat that is not
       * yet "active", or the ride a refusal pointed at — so a different live
       * answer must not replace it. A watched trip that has ended does not
       * override a live one.
       */
      if (watchedTripId && (!trip || trip.tripId !== watchedTripId)) {
        try {
          const replay = await ridesApi.events(watchedTripId, 0);
          if (replay?.snapshot && (!trip || !isTerminal(replay.snapshot.status))) {
            trip = replay.snapshot;
            dispatch = null;
            serverNowMs = replay.serverNowMs ?? serverNowMs;
          }
        } catch {
          // Unreachable: keep the active answer.
        }
      }
      set((prev) => ({
        // THE FOREGROUND PATH RUNS THE SAME RULES AS THE SOCKET PATH.
        //
        // This used to be a plain object, so hydrating skipped the derivation
        // entirely — which is precisely why switching back from the driver app
        // never raised the PIN sheet and never cleared a stale "signal lost".
        ...deriveFromSnapshot(prev, trip),
        snapshot: trip,
        lastSeq: trip?.version ?? 0,
        clockSkewMs: serverNowMs - Date.now(),
        // What makes a cold start mid-trip open with a drawn route instead of
        // two bare pins and a wait for the driver's next GPS fix.
        path: trip?.path ?? null,
        /**
         * A LIVE SEARCH HYDRATES AS A LIVE SEARCH — held offer or not.
         *
         * BUGFIX ("the waiting-to-be-matched page is dead"). This required
         * `currentDriverId`, so re-opening a search with nobody in range — the
         * normal state in a quiet area, and on one phone running both apps —
         * hydrated to `dispatch: null`: no ring, no copy, a pin on an empty
         * map until the next progress frame, which a parked cascade may not
         * send for minutes. The server now returns the radius and the
         * waiting flag with the state (getCascadeState).
         */
        dispatch:
          dispatch && !(dispatch as any).done
            ? {
                driverId: dispatch.currentDriverId ?? null,
                driverLat: null,
                driverLng: null,
                attempt: dispatch.attempt,
                totalCandidates: dispatch.totalCandidates,
                expiresAtServerMs: dispatch.currentDriverId ? dispatch.expiresAtServerMs : null,
                etaSeconds: null,
                radiusKm: (dispatch as any).radiusKm ?? null,
                waiting: (dispatch as any).waiting === true,
                searchExpiresAtServerMs: (dispatch as any).searchExpiresAtServerMs ?? null,
              }
            : null,
      }));
      if (trip) get().watch(trip.tripId);
      return { trip, ok: true };
    } catch {
      return { trip: null, ok: false };
    }
  },

  now: () => serverNow(get().clockSkewMs),
}));

/** Statuses where the system is still looking for a driver. */
export const SEARCHING_STATUSES: TripStatus[] = ['REQUESTED', 'MATCHING', 'REASSIGNING'];

/**
 * The whole stage machine, as one pure function.
 *
 * This is the change that matters. The stage is no longer something the client
 * decides and then defends against contradicting pushes — it is a projection
 * of the server's status, so the screen physically cannot disagree with the
 * ride. `search` and `select` are the only stages the client still owns,
 * because at that point no Trip exists and the server has no opinion.
 */
/**
 * Which leg of the ride is live, for a status.
 *
 * MUST mirror `activeLeg()` in eyego-api/src/services/route-geometry.service.js
 * — it is the client's copy of the server's rule, and it exists so the client
 * can tell that a line it already holds belongs to a leg that is over.
 */
export function legForStatus(status: TripStatus | null | undefined): 'toPickup' | 'toDropoff' | null {
  switch (status) {
    case 'DRIVER_ASSIGNED':
    case 'CONFIRMED':
    case 'DRIVER_EN_ROUTE':
    case 'ARRIVED_AT_PICKUP':
      return 'toPickup';
    // SCHEDULED/FILLING keep `toDropoff` on purpose: a group trip that has not
    // departed still draws where the bus is going, so a rider can see the route
    // before booking a seat.
    case 'IN_PROGRESS':
    case 'SCHEDULED':
    case 'FILLING':
      return 'toDropoff';
    default:
      return null;
  }
}

/** Drop a path that belongs to a leg the ride has moved past. */
function pathForStatus<T extends { leg?: string | null } | null>(
  path: T,
  status: TripStatus | null | undefined,
): T | null {
  if (!path) return path;
  const want = legForStatus(status);
  // No live leg (still dispatching, or terminal) — nothing should be drawn.
  if (!want) return null;
  return path.leg === want ? path : null;
}

export function stageForStatus(status: TripStatus | null | undefined): TripStage | null {
  switch (status) {
    case 'REQUESTED':
    case 'MATCHING':
    case 'REASSIGNING':
      return 'request';
    /**
     * A GROUP TRIP THAT HAS NOT SET OFF IS STILL A REAL STAGE.
     *
     * BUGFIX ("i joined the trip and the tracking page immediately said the
     * driver was confirmed and drew the route, but the driver's app still said
     * filling up").
     *
     * These three statuses used to fall through to `default: null`, and a null
     * derivation means `trip.tsx` never calls `syncFromServer` — so the stage
     * stayed on whatever the ROUTE PARAM seeded, and every entry point into a
     * joined trip seeds `?stage=assigned`. The rider was therefore shown the
     * "driver is coming for you" stage on the strength of a query string, with
     * the server's actual status (FILLING) having no way to contradict it.
     *
     * That is the whole class of bug: a projection with holes in it is not a
     * projection, it is a default. Mapping every live status means the seeded
     * stage is always overwritten by the truth on the first snapshot, so the two
     * apps cannot describe the same trip differently.
     *
     * NOTE: the panel still needs its own wording for these — see
     * `phaseCopy` in components/trip/stages/AssignedStage.tsx, whose `default`
     * branch is what actually renders the words "Driver confirmed". The
     * projection being right is necessary but not sufficient.
     */
    case 'SCHEDULED':
    case 'FILLING':
    case 'CONFIRMED':
    case 'DRIVER_ASSIGNED':
    case 'DRIVER_EN_ROUTE':
    case 'ARRIVED_AT_PICKUP':
      return 'assigned';
    case 'IN_PROGRESS':
      return 'tracking';
    // Terminal: the surface is done and the caller routes onward (receipt,
    // rating, or the "no drivers" screen). Deliberately not a stage.
    case 'COMPLETED':
    case 'CANCELLED':
    case 'NO_DRIVERS_FOUND':
    case 'EXPIRED':
    case 'NO_SHOW':
      return null;
    default:
      return null;
  }
}

export const TERMINAL_STATUSES: TripStatus[] = [
  'COMPLETED', 'CANCELLED', 'NO_DRIVERS_FOUND', 'EXPIRED', 'NO_SHOW',
];

export const isTerminal = (s: TripStatus | null | undefined): boolean =>
  !!s && TERMINAL_STATUSES.includes(s);
