'use client';
import React, { useEffect, useRef, useCallback, useState } from 'react';
import { View, StyleSheet, Platform, Pressable } from 'react-native';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withSpring,
  withTiming,
  runOnJS,
} from 'react-native-reanimated';
import { useRouter, useSegments, type Href } from 'expo-router';
import { useQueryClient, useQuery } from '@tanstack/react-query';
import { BlurView } from 'expo-blur';
import { socketEvents, connectSocket, disconnectSocket, bookingsApi, queryKeys } from '@eyego/api';
import { useShallow } from 'zustand/react/shallow';
import { useRideStore } from '../stores/ride.store';
import { useRideEnded } from '../stores/rideEnded.store';
import { useAuthStore } from '../stores/auth.store';
import { useColors } from '../utils/useColors';
import {
  startTripLiveNotification,
  updateTripLiveStatus,
  updateTripLiveETA,
  endTripLiveNotification,
} from '../utils/tripLiveNotification';
import {
  startTripLiveActivity,
  updateTripLiveActivity,
  setTripLiveActivityStatus,
  endTripLiveActivity,
} from '../utils/liveActivity';
import { Text, goDeeper } from '@eyego/ui';
import { formatGhs } from '@eyego/utils';
import { Ionicons } from '@expo/vector-icons';
import { spacing, radii, fonts, fontSizes, springs } from '@eyego/config';
import { useTripStore } from '../stores/trip.store';
import { useChatUnread } from '../stores/chatUnread.store';

// Hermes-safe property accessor — wraps reads in try-catch because Hermes
// throws ReferenceError for properties that don't exist on Zustand-persisted
// objects deserialized from AsyncStorage. See: Property 'tripId' doesn't exist.
function safeRead(obj: unknown, key: string, fallback?: string): string | undefined {
  try {
    if (obj && typeof obj === 'object') {
      // Support dot-path access like 'trip.driverId'
      if (key.includes('.')) {
        const parts = key.split('.');
        let cursor: any = obj;
        for (const part of parts) {
          if (cursor == null || typeof cursor !== 'object') return fallback;
          cursor = (cursor as Record<string, any>)[part];
        }
        return (cursor ?? fallback) as string | undefined;
      }
      return ((obj as Record<string, any>)[key] ?? fallback) as string | undefined;
    }
  } catch {
    // Hermes ReferenceError swallowed here
  }
  return fallback;
}

/**
 * TripStatusListener — mounted once at the root layout.
 *
 * Connects to the passenger socket whenever the user has an activeBooking and
 * broadcasts trip-status banners + auto-navigation to every screen in the app.
 * Automatically fetches active booking on boot if Zustand has been cleared/reset.
 * Listens to driver location and ETA in the background to ensure no snap/lag.
 */
export function TripStatusListener() {
  const router = useRouter();
  const segments = useSegments();
  const colors = useColors();
  const queryClient = useQueryClient();
  const { isLoggedIn } = useAuthStore();
  const { activeBooking, selectedTrip } = useRideStore(useShallow((s) => ({ activeBooking: s.activeBooking, selectedTrip: s.selectedTrip })));

  // ── Safely extract booking properties ──
  // Must come BEFORE useQuery hooks because safeRead wraps try-catch for Hermes
  // compat, and activeBookingId is used in the enabled guard below.
  const activeBookingId = safeRead(activeBooking, 'id');
  const computedTripId = safeRead(activeBooking, 'tripId', safeRead(selectedTrip, 'id'));
  const computedDriverId =
    safeRead(activeBooking, 'trip.driverId') ??
    safeRead(selectedTrip, 'driverId') ??
    safeRead(selectedTrip, 'driver.id');

  const [bannerMsg, setBannerMsg] = useState<string | null>(null);
  const [bannerIcon, setBannerIcon] = useState<string>('notifications');
  // Reanimated shared value, not a legacy Animated.Value: same reason as the
  // toast and the offline banner — one animation system, one set of springs.
  const bannerY = useSharedValue(-120);
  const bannerStyle = useAnimatedStyle(() => ({ transform: [{ translateY: bannerY.value }] }));
  const bannerTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Tracks where tapping the banner should navigate ('chat' or null → tracking)
  const bannerDestinationRef = useRef<'chat' | null>(null);

  // Hydrate active booking from backend on boot if local state is null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: apiActiveBooking } = useQuery<any, Error, import('@eyego/types').Booking | null>({
    queryKey: ['bookings', 'active-root-listener'],
    queryFn: () => bookingsApi.getActive(),
    enabled: isLoggedIn && !activeBookingId,
    select: (r: any) => {
      const data = (r.data as { data?: { booking?: import('@eyego/types').Booking } | import('@eyego/types').Booking })?.data;
      return (((data as { booking?: import('@eyego/types').Booking })?.booking ?? data) ?? null) as import('@eyego/types').Booking | null;
    },
    staleTime: 30_000,
  });

  // Hydrate Zustand store dynamically
  useEffect(() => {
    if (apiActiveBooking && !activeBooking) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      useRideStore.getState().setActiveBooking(apiActiveBooking as any);
    }
  }, [apiActiveBooking, activeBooking]);

  // Refs so socket callbacks never read stale closure values
  const activeBookingRef = useRef(activeBooking);
  const selectedTripRef = useRef(selectedTrip);
  const segmentsRef = useRef(segments);

  useEffect(() => { activeBookingRef.current = activeBooking; }, [activeBooking]);
  useEffect(() => { selectedTripRef.current = selectedTrip; }, [selectedTrip]);
  useEffect(() => { segmentsRef.current = segments; }, [segments]);

  const showBanner = useCallback((msg: string, icon: string = 'notifications') => {
    setBannerMsg(msg);
    setBannerIcon(icon);
    // Slide in on the shared `standard` spring (ζ = 1.0, no overshoot). A status
    // banner that overshoots reads as the notification bouncing rather than as
    // the notification arriving.
    bannerY.value = withSpring(0, springs.standard);
    // Auto-dismiss after 5 s. `runOnJS` because clearing the message is React
    // state and the animation completes on the UI thread.
    if (bannerTimer.current) clearTimeout(bannerTimer.current);
    bannerTimer.current = setTimeout(() => {
      bannerY.value = withTiming(-120, { duration: 300 }, (finished) => {
        if (finished) runOnJS(setBannerMsg)(null);
      });
    }, 5000);
  }, [bannerY]);

  // ── Socket connection: connect as soon as user is logged in ──
  // We do NOT gate on activeBooking?.id because the persisted Zustand
  // state may not be hydrated yet on cold boot. Connecting early ensures
  // the socket pipe is always ready by the time driverId resolves.
  // Ref-counting ensures the socket stays connected as long as any
  // other component also holds a reference (e.g. tracking, seat, chat).
  useEffect(() => {
    if (!isLoggedIn) return;

    connectSocket();

    return () => {
      disconnectSocket();
    };
  }, [isLoggedIn]);

  // ── Join trip room once driverId becomes available ──
  // Deduplication ref: track which tripId we've already joined to prevent double-join.
  const joinedTripRoomRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!computedTripId || !computedDriverId) return;
    // Only join if we haven't already joined this specific tripId
    if (joinedTripRoomRef.current === computedTripId) return;
    joinedTripRoomRef.current = computedTripId;
    socketEvents.joinTripRoom(computedTripId, computedDriverId);

    return () => {
      // Leave room when tripId changes or component unmounts
      if (joinedTripRoomRef.current) {
        socketEvents.leaveTripRoom(joinedTripRoomRef.current);
        joinedTripRoomRef.current = undefined;
      }
    };
  }, [computedTripId, computedDriverId]);

  // ── Subscribe to trip-status / location / ETA events ──
  useEffect(() => {
    if (!isLoggedIn) return;

    // Show reconnecting banner when socket drops mid-trip
    const unsubDisconnect = socketEvents.onDisconnect?.(() => {
      showBanner('Connection lost — reconnecting…', 'wifi-outline');
    });

    // Re-join on reconnect (network blip recovery) + clear reconnecting banner
    const unsubConnect = socketEvents.onConnect(() => {
      // Clear any "reconnecting" banner
      setBannerMsg(null);
      const booking = activeBookingRef.current;
      const trip = selectedTripRef.current;
      const tId = safeRead(booking, 'tripId');
      const dId =
        safeRead(booking, 'trip.driverId') ??
        safeRead(booking, 'trip.id') ??
        safeRead(trip, 'driverId') ??
        safeRead(trip, 'driver.id');
      if (tId && dId) socketEvents.joinTripRoom(tId, dId);
    });

    const unsubStatus = socketEvents.onTripStatus((data) => {
      const segs = segmentsRef.current;

      /**
       * ONLY MY TRIP MAY END MY TRIP.
       *
       * BUGFIX ("the request timed out, I went home, and the finding-your-driver
       * card came back — and the driver got the offer"). Every branch below
       * used to fire for ANY status frame this socket received, and a rider can
       * be in more than one trip room at once (the previous request's room is
       * only left when `computedTripId` changes, a group trip they browsed, a
       * replayed frame on reconnect). A terminal frame for a ride that is not
       * the one being watched then tore the live one down on this phone —
       * `clearRideState`, the cached `['rides','active']` nulled, the sheet
       * raised — while the server went on dispatching it. The next poll brought
       * the card back, which is exactly the ghost that was reported.
       *
       * Filtered only when we KNOW which trip is ours; a frame with no tripId,
       * or a phone that has not yet learned its trip, is treated as before.
       */
      const frameTripId = (data as any)?.tripId as string | undefined;
      const mine = new Set(
        [
          // Refs, not the closure: this effect is keyed on login, not on the trip.
          safeRead(activeBookingRef.current, 'tripId', safeRead(selectedTripRef.current, 'id')),
          useTripStore.getState().snapshot?.tripId,
          useRideStore.getState().pendingTripRequestId,
        ].filter(Boolean) as string[],
      );
      if (frameTripId && mine.size > 0 && !mine.has(frameTripId)) return;

      /**
       * ── MY OWN SEAT DIED, EVEN THOUGH THE TRIP DID NOT ───────────────────
       *
       * A driver can mark ONE passenger as a no-show. The bus then drives on
       * with everybody else aboard, so the TRIP status never becomes terminal —
       * and every branch below keys off the trip status, so this rider was
       * shown nothing at all while their seat was released underneath them.
       *
       * Found by the E2E harness (`lifecycle-edges`), which could see it only
       * because it fires a real rider-no-show and then waits on the rider's own
       * socket. The server half is in `trips.service.riderNoShow`, which now
       * records a `PASSENGER_NO_SHOW` event — that publishes the full snapshot,
       * and `myBooking.status` inside it is what this reads.
       *
       * Deliberately BEFORE the trip-status branches: for this rider the ride is
       * over regardless of what the trip goes on to do.
       */
      /**
       * Matched on the ENVELOPE, not on `snapshot.myBooking`.
       *
       * The first version of this read `snapshot.myBooking.status`, and the
       * harness proved it could never fire: `myBooking` is resolved from a
       * `forUserId` (see trip-view.js), and a frame broadcast to the whole trip
       * room has no single viewer — so the published snapshot carries no
       * `myBooking` at all. The check looked right and was dead code.
       *
       * What the broadcast DOES carry is the event `type` and its payload, so
       * the rider identifies their own seat by id. `myBooking` is still read as
       * a second path because the REST-hydrated snapshot IS viewer-scoped and
       * does carry it.
       *
       * An explicit id match, never "a no-show happened on my trip": on a group
       * trip that would fire for every other passenger aboard.
       */
      const evt = (data as any)?.type ?? (data as any)?.event;
      const noShowBookingId = (data as any)?.payload?.bookingId;
      const myBookingId =
        safeRead(useRideStore.getState().activeBooking, 'id') ??
        (data as any)?.snapshot?.myBooking?.id;
      const myBookingStatus =
        (data as any)?.snapshot?.myBooking?.status ?? (data as any)?.myBooking?.status;
      const iWasNoShowed =
        (evt === 'PASSENGER_NO_SHOW' && !!noShowBookingId && noShowBookingId === myBookingId) ||
        myBookingStatus === 'NO_SHOW';
      if (iWasNoShowed) {
        showBanner('Your driver marked you as a no-show', 'close-circle');
        useRideEnded.getState().raise({
          // THE RIDER was marked absent — "your driver cancelled" said the
          // opposite of what happened.
          reason: 'RIDER_NO_SHOW',
          // A rider no-show is explicitly NOT refunded — see the transaction in
          // riderNoShow. Promising money back here would be a lie.
          refunded: false,
          destinationLabel: useRideStore.getState().destination?.address ?? null,
          tripId: (data as any)?.tripId ?? (data as any)?.snapshot?.tripId ?? null,
          bookingId: myBookingId ?? null,
        });
        endTripLiveNotification();
        endTripLiveActivity('CANCELLED');
        queryClient.invalidateQueries({ queryKey: ['rides', 'active'] });
        queryClient.invalidateQueries({ queryKey: ['bookings', 'active'] });
        useRideStore.getState().clearRideState();
        return;
      }
      /**
       * The trip surface owns its own exit — don't double-fire.
       *
       * This used to test for the segment 'tracking' only, which was correct
       * while `app/ride/[id]/tracking.tsx` was the live screen. That screen is
       * now a redirect stub and the live stages are hosted by `app/trip.tsx`,
       * whose segment is 'trip'. Left as-is, this listener and the surface's
       * terminal hand-off would BOTH navigate on COMPLETED — two receipts
       * stacked on top of each other — and this one would call
       * `disconnectSocket()` first, potentially killing the channel before the
       * surface ever saw the terminal snapshot it needs to route on.
       */
      const isOnTripSurface = segs.some((s) => s === 'trip' || s === 'tracking');

      if (data.status === 'DRIVER_EN_ROUTE') {
        showBanner('Your driver has started the trip', 'car-outline');
        startTripLiveNotification(data.status);
        // iOS Live Activity — lock-screen / Dynamic Island trip status. This
        // is the ONE always-mounted listener (unlike tracking.tsx, which
        // only exists while that screen is on-screen), so it's the right
        // place to start the activity: riders background the app right
        // after the driver starts moving, which is exactly when the Live
        // Activity becomes useful.
        if (computedTripId) {
          const booking = activeBookingRef.current;
          const trip = selectedTripRef.current;
          startTripLiveActivity(
            computedTripId,
            {
              routeName:
                safeRead(trip, 'route.originName') && safeRead(trip, 'route.destinationName')
                  ? `${safeRead(trip, 'route.originName')} → ${safeRead(trip, 'route.destinationName')}`
                  : 'Your EyeGo trip',
              driverName: safeRead(booking, 'trip.driver.name') ?? safeRead(trip, 'driver.name') ?? 'Your Driver',
              driverPhotoURL: safeRead(booking, 'trip.driver.profilePhoto') ?? safeRead(trip, 'driver.profilePhoto'),
              vehicleDescription:
                [safeRead(trip, 'vehicle.make'), safeRead(trip, 'vehicle.model')].filter(Boolean).join(' ') ||
                'Your Vehicle',
              tripShortId: safeRead(trip, 'shortId') ?? computedTripId,
            },
            'DRIVER_EN_ROUTE'
          );
        }
      } else if (data.status === 'ARRIVED_AT_PICKUP') {
        // Previously had no case at all — silently dropped, so the rider's
        // only signal that the driver arrived was an easy-to-miss push
        // notification, and the trip appeared to skip straight to "departed"
        // on the driver's next tap. (Not reflected in the Live Activity —
        // EyeGoTripStatus is a native enum that doesn't have this state.)
        showBanner('Your driver has arrived', 'location');
      } else if (data.status === 'IN_PROGRESS') {
        showBanner('EyeGo has departed — enjoy the ride!', 'navigate-outline');
        updateTripLiveStatus(data.status);
        if (computedTripId) {
          setTripLiveActivityStatus(computedTripId, 'IN_PROGRESS', 'Trip in progress');
        }
      } else if (
        data.status === 'CANCELLED' ||
        data.status === 'NO_SHOW' ||
        data.status === 'REFUNDED' ||
        // NO_DRIVERS_FOUND and EXPIRED are terminal server-side and were handled
        // NOWHERE on the client. That is the "I've been requesting a ride for a
        // very long time and nothing happens" ending: dispatch exhausts its
        // candidates (NO_DRIVERS_FOUND) or the request ages out (EXPIRED), the
        // server moves the trip to a final state and publishes it — and the
        // rider's app had no branch for either, so no banner fired, the Live
        // Activity was never torn down, the caches were never invalidated and
        // the request screen sat there spinning against a trip that was already
        // dead. Terminal statuses must ALWAYS release the UI.
        data.status === 'NO_DRIVERS_FOUND' ||
        data.status === 'EXPIRED'
      ) {
        const noDrivers = data.status === 'NO_DRIVERS_FOUND';
        /**
         * SAY WHO CANCELLED, AND WHETHER THE MONEY IS COMING BACK.
         *
         * BUGFIX ("the driver chose no-show and the rider is just stuck — if
         * they paid by MoMo or card, refund them and tell them the driver
         * cancelled; if cash, just say the driver cancelled").
         *
         * "Trip was cancelled" was the whole message, whoever did it and
         * whatever happened to the rider's money. A rider who has paid needs to
         * be told the refund is on its way in the same breath as the bad news —
         * otherwise the next thing they do is open a support ticket — and a cash
         * rider must NOT be promised a refund that does not exist.
         *
         * `cancelledBy` and the payment fields ride the same event payload the
         * server already writes on the transition (`driverNoShow` stamps
         * `cancelledBy: DRIVER`), so this is reading a fact rather than guessing
         * from context.
         */
        const p = (data as any)?.payload ?? {};
        const byDriver =
          data.status === 'NO_SHOW' ||
          p.cancelledBy === 'DRIVER' ||
          p.reason === 'DRIVER_NO_SHOW';
        const prepaid = ['MOMO', 'CARD', 'WALLET'].includes(
          String(p.paymentMethod ?? (data as any)?.snapshot?.fare?.paymentMethod ?? ''),
        ) && String(p.paymentStatus ?? (data as any)?.snapshot?.fare?.paymentStatus ?? '') === 'PAID';
        showBanner(
          noDrivers
            ? 'No drivers available right now'
            : data.status === 'EXPIRED'
              ? 'Ride request expired'
              : p.reason === 'RIDER_NO_SHOW'
                ? 'Your driver marked you as a no-show'
              : byDriver
                ? prepaid
                  ? 'Your driver cancelled — you have been refunded in full'
                  : 'Your driver cancelled this trip. You have not been charged.'
                : 'Trip was cancelled',
          'close-circle',
        );

        /**
         * AND SAY IT AGAIN WHERE THE RIDER WILL ACTUALLY BE.
         *
         * FEATURE ("if the driver marks as no-show, when the rider is redirected
         * to the homepage they should be given a notification or popup like 'the
         * driver cancelled' or something").
         *
         * The banner above fires into a screen that is about to unmount: the
         * terminal event tears the trip surface down and drops the rider on
         * Home, taking the toast with it. So the FACT is recorded here and
         * `RideEndedSheet` (mounted on Home) presents it whenever the rider
         * arrives — see stores/rideEnded.store.ts.
         *
         * `byDriver` and `prepaid` are read off the server's own payload, which
         * is why this can promise a refund without guessing: a cash rider gets
         * "you have not been charged" and never a refund that does not exist.
         */
        useRideEnded.getState().raise({
          reason: noDrivers
            ? 'NO_DRIVERS'
            : data.status === 'EXPIRED'
              ? 'EXPIRED'
              : p.reason === 'RIDER_NO_SHOW'
                ? 'RIDER_NO_SHOW'
              : data.status === 'NO_SHOW' || p.reason === 'DRIVER_NO_SHOW'
                ? 'DRIVER_NO_SHOW'
                : byDriver
                  ? 'DRIVER_CANCELLED'
                  : 'RIDER_CANCELLED',
          refunded: prepaid,
          destinationLabel:
            useRideStore.getState().destination?.address ??
            (data as any)?.snapshot?.dropoffAddress ??
            null,
          // Told live — so the away feed will not tell it again on next open.
          tripId: (data as any)?.tripId ?? (data as any)?.snapshot?.tripId ?? null,
          /**
           * Read BEFORE `clearRideState()` below wipes it — see `journey` in
           * rideEnded.store.ts. This is what lets "Find another driver" put a
           * new request straight into dispatch instead of dropping the rider
           * back on the where-to form for a journey they already chose.
           */
          journey: (() => {
            const s = useRideStore.getState();
            const snap = (data as any)?.snapshot ?? {};
            const origin =
              s.origin ??
              (Number.isFinite(snap?.pickup?.lat) && Number.isFinite(snap?.pickup?.lng)
                ? {
                    latitude: snap.pickup.lat,
                    longitude: snap.pickup.lng,
                    address: snap.pickup.address ?? 'Pickup',
                  }
                : null);
            const destination =
              s.destination ??
              (Number.isFinite(snap?.dropoff?.lat) && Number.isFinite(snap?.dropoff?.lng)
                ? {
                    latitude: snap.dropoff.lat,
                    longitude: snap.dropoff.lng,
                    address: snap.dropoff.address ?? 'Destination',
                  }
                : null);
            return origin && destination
              ? { origin, destination, seatCount: s.requestSeatCount || 1 }
              : null;
          })(),
        });
        endTripLiveNotification();
        endTripLiveActivity('CANCELLED');
        queryClient.invalidateQueries({ queryKey: queryKeys.bookings.myHistory() });
        queryClient.invalidateQueries({ queryKey: ['bookings', 'active'] });
        // The key the home screen's live card actually reads — without this the
        // "finding your driver" card outlives the trip it points at.
        queryClient.setQueryData(['rides', 'active'], (old: any) =>
          old ? { ...old, trip: null, dispatch: null } : old,
        );
        queryClient.invalidateQueries({ queryKey: ['rides', 'active'] });
        useRideStore.getState().clearRideState();
        // Same split as COMPLETED below: the banner is always ours, the exit
        // belongs to whoever is on screen. Disconnecting here while the surface
        // is open would tear down the channel it is still reading the terminal
        // snapshot from.
        if (!isOnTripSurface) {
          disconnectSocket();
          setTimeout(() => {
            router.replace('/(tabs)/home' as Href);
          }, 1500);
        }
      } else if (data.status === 'COMPLETED') {
        endTripLiveNotification();
        endTripLiveActivity('COMPLETED');
        // The finished journey's pickup must not seed the next one (#5).
        useRideStore.setState({ origin: null, destination: null });
        // Refresh all relevant query caches
        queryClient.invalidateQueries({ queryKey: queryKeys.bookings.myHistory() });
        queryClient.invalidateQueries({ queryKey: ['bookings', 'completed', 'count'] });
        queryClient.invalidateQueries({ queryKey: ['bookings', 'active'] });

        if (!isOnTripSurface) {
          // User is on home/trips/etc — push them to the trip complete screen
          // The FRAME names the trip; the in-memory booking often does not (an
          // on-demand booking has no tripId until hydrated), which sent the rider
          // to `/ride/undefined/complete` — a blank receipt and a rating that
          // could never find its booking (agent run 47116823743 #1, #3).
          const booking = activeBookingRef.current;
          const storeSnap = useTripStore.getState().snapshot as any;
          const bookingId =
            safeRead(booking, 'id') ??
            (data as any)?.snapshot?.booking?.id ??
            (data as any)?.snapshot?.myBooking?.id ??
            storeSnap?.booking?.id ??
            '';
          const tId =
            frameTripId ??
            (data as any)?.snapshot?.tripId ??
            storeSnap?.tripId ??
            safeRead(booking, 'tripId') ??
            safeRead(selectedTripRef.current, 'id');

          showBanner('You have arrived! Rate your trip', 'checkmark-circle');
          setTimeout(() => {
            disconnectSocket();
            if (!tId) return router.replace('/(tabs)/activity' as Href);
            goDeeper(
              `/ride/${tId}/complete${bookingId ? `?bookingId=${bookingId}` : ''}` as Href
            );
          }, 1500);
        }
        // If on the trip surface: trip.tsx's terminal hand-off owns unwatch +
        // navigation to the receipt, and does it from the versioned snapshot
        // rather than from whatever this socket payload happened to carry.

        /**
         * AND LET GO OF THE SEAT.
         *
         * BUGFIX ("I ended the ride on the rider app; on the driver app I
         * created a trip that's live, but on the rider app when I open that
         * trip it tells me I'm already on a ride").
         *
         * The CANCELLED branch above calls `clearRideState()`; this one never
         * did. `activeBooking` is PERSISTED, so a completed ride left a row in
         * AsyncStorage reading `BOARDED` with no expiry and nothing that would
         * ever rewrite it — and every surface that asks "is this rider in a
         * car" read it and said yes, for the rest of the install.
         *
         * Deliberately not `clearRideState()`: that also wipes origin,
         * destination and the tier, and a rider who has just finished a ride
         * very often books the same journey back. Only the thing that is
         * actually over is cleared. `isLiveBooking` in ride.store.ts is the
         * second line of defence for rows written before this existed.
         */
        useRideStore.getState().setActiveBooking(null);
      }
    });

    // Capture driver location in background to keep store hydrated
    const unsubLocation = socketEvents.onDriverLocation((data) => {
      useRideStore.getState().setDriverLocation({
        latitude: data.latitude,
        longitude: data.longitude,
        heading: data.heading,
      });
      const locTripId = safeRead(activeBookingRef.current, 'tripId') ?? safeRead(selectedTripRef.current, 'id');
      if (locTripId) {
        updateTripLiveActivity(locTripId, { driverLat: data.latitude, driverLng: data.longitude });
      }
    });

    // Capture dynamic ETA in background to keep store hydrated
    const unsubEta = socketEvents.onTripEta((data) => {
      useRideStore.getState().setTripEta(data.etaMinutes);
      updateTripLiveETA(data.etaMinutes);
      const etaTripId = safeRead(activeBookingRef.current, 'tripId') ?? safeRead(selectedTripRef.current, 'id');
      if (etaTripId) {
        updateTripLiveActivity(etaTripId, { etaMinutes: data.etaMinutes, distanceKm: (data as any).distanceKm });
      }
    });

    // ── Listen for safety check events (route deviation, stopped too long) ──
    // Show a banner/alert so the rider is aware their trip is being monitored
    const unsubSafetyCheck = socketEvents.onSafetyCheck((data) => {
      // Only show for the current active trip
      const currentBooking = activeBookingRef.current;
      const currentTripId = safeRead(currentBooking, 'tripId') ?? safeRead(selectedTripRef.current, 'id');
      if (data.tripId && data.tripId !== currentTripId) return;

      if (data.reason === 'ROUTE_DEVIATION') {
        showBanner('Your trip has deviated from the expected route. Are you safe?', 'warning');
      } else if (data.reason === 'STOPPED_TOO_LONG') {
        showBanner('Your driver has been stopped for a while — everything okay?', 'time-outline');
      } else if (data.reason === 'UNEXPECTED_DROP') {
        showBanner('Unexpected stop detected — tap to check in', 'location-outline');
      }
    });

    // ── Chat message banners (app-wide) ──
    // Show a banner on every screen except the chat screen itself.
    // Tapping the banner navigates to the chat screen.
    /**
     * WHICH TRIP A BADGE BELONGS TO.
     *
     * This read `useTripStore.getState().snapshot?.tripId` alone, and that
     * store only ever holds a SOLO on-demand ride — a seat on a driver-created
     * group trip legitimately leaves it null (see the same note in trip.tsx).
     * So on every group ride the id was undefined, `received()` was never
     * called, and the badge could not light no matter how many messages
     * arrived. That is "the chat badge didn't show still".
     *
     * The booking the rider is actually on is the fallback, because for a
     * group ride that is the only place the trip id exists on this client.
     */
    const currentChatTripId = (): string | undefined => {
      const solo = useTripStore.getState().snapshot?.tripId;
      if (solo) return solo;
      const rs = useRideStore.getState() as {
        activeBooking?: { tripId?: string } | null;
        selectedTrip?: { id?: string } | null;
      };
      return rs.activeBooking?.tripId ?? rs.selectedTrip?.id;
    };

    const unsubChat = socketEvents.onChatMessage((msg) => {
      const segs = segmentsRef.current;
      const isOnChatScreen = segs.some((s) => s === 'chat');

      // Count it FIRST, and count it even where the banner is suppressed —
      // which includes the trip surface, where the rider spends the whole
      // ride. That suppression is why a driver's message used to arrive with
      // no visible trace at all until the chat was opened on a hunch.
      //
      // `chat:message` carries no tripId; it does not need one, because the
      // socket only delivers it to the room of the trip the rider is on. That
      // trip is what the badge belongs to.
      const activeTripId = currentChatTripId();
      if (!isOnChatScreen && activeTripId) useChatUnread.getState().received(activeTripId);

      if (isOnChatScreen) return;

      const preview = msg.text.length > 55 ? msg.text.slice(0, 52) + '\u2026' : msg.text;
      bannerDestinationRef.current = 'chat';
      showBanner(`${msg.senderName ?? 'Driver'}: ${preview}`, 'chatbubble-ellipses');
    });

    /**
     * PRIVATE messages were never counted, and never bannered.
     *
     * `chat:private_message` is a different socket event from `chat:message`,
     * and only the group one was subscribed here — so a one-to-one message
     * from the driver produced nothing anywhere in the app: no banner, no
     * badge, no trace. Half the chat feature was invisible.
     */
    const unsubPrivateChat = socketEvents.onPrivateChatMessage((msg) => {
      const segs = segmentsRef.current;
      const isOnChatScreen = segs.some((s) => s === 'chat');

      const activeTripId = currentChatTripId();
      if (!isOnChatScreen && activeTripId) useChatUnread.getState().received(activeTripId);

      if (isOnChatScreen) return;

      const preview = msg.text.length > 55 ? msg.text.slice(0, 52) + '…' : msg.text;
      bannerDestinationRef.current = 'chat';
      showBanner(`${msg.senderName ?? 'Driver'}: ${preview}`, 'chatbubble-ellipses');
    });

    // Ride credits arriving from another rider (POST /wallet/send). The wallet
    // screen only re-reads on mount, so without this the balance was stale
    // until the recipient backed out and came back in.
    const unsubWallet = socketEvents.onWalletCredited?.((data) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.wallet.balance() });
      queryClient.invalidateQueries({ queryKey: queryKeys.wallet.transactions() });
      showBanner(`${data.fromName} sent you ${formatGhs(data.amountPesewas)} in ride credits`, 'wallet');
    }) ?? (() => {});

    return () => {
      unsubWallet();
      unsubDisconnect?.();
      unsubConnect();
      unsubStatus();
      unsubLocation();
      unsubEta();
      unsubSafetyCheck();
      unsubChat();
      unsubPrivateChat();
    };
  }, [isLoggedIn, showBanner, queryClient, router]);

  // Cleanup timer on unmount
  useEffect(() => () => {
    if (bannerTimer.current) clearTimeout(bannerTimer.current);
  }, []);

  // Don't render when the relevant screen already says the same thing. The
  // trip surface's stages carry the status in their own headline copy ("Your
  // driver has arrived" is the AssignedStage title), so a floating banner on
  // top of it is the same sentence twice.
  const isOnTripSurfaceRender = segments.some((s) => s === 'trip' || s === 'tracking');
  const isOnChatScreen = segments.some((s) => s === 'chat');
  if (!bannerMsg || isOnTripSurfaceRender || isOnChatScreen) return null;

  const handleBannerPress = () => {
    const tId = safeRead(activeBooking, 'tripId');
    if (!tId) return;
    if (bannerDestinationRef.current === 'chat') {
      bannerDestinationRef.current = null;
      goDeeper(`/ride/${tId}/chat` as Href);
    } else {
      goDeeper(`/trip?stage=assigned&tripId=${tId}` as Href);
    }
  };

  return (
    <Animated.View
      style={[styles.container, bannerStyle]}
      pointerEvents="box-none"
    >
      <Pressable onPress={handleBannerPress} style={styles.pressable} accessibilityRole="button">
        <BlurView intensity={85} tint="dark" style={styles.blurContainer}>
          <View style={[styles.iconCircle, { backgroundColor: colors.primary }]}>
            <Ionicons name={bannerIcon as any} size={16} color={colors.onPrimary} />
          </View>
          <View style={styles.textContainer}>
            <Text style={[styles.label, { color: colors.primary }]}>TRIP UPDATE</Text>
            <Text style={[styles.body, { color: colors.onSurface }]}>{bannerMsg}</Text>
          </View>
          <Ionicons name="chevron-forward" size={16} color={colors.primary} style={styles.chevron} />
        </BlurView>
      </Pressable>
    </Animated.View>
  );
}

// BUGFIX: Use status bar height from expo-constants for accurate positioning
// across all devices. The previous hardcoded values (56 iOS / 46 Android) are
// wrong for Android devices with cutouts or iOS Dynamic Island.
import Constants from 'expo-constants';
const TOP_OFFSET = (Constants.statusBarHeight || (Platform.OS === 'ios' ? 56 : 46));

const styles = StyleSheet.create({
  container: {
    position: 'absolute',
    top: TOP_OFFSET,
    left: spacing.base,
    right: spacing.base,
    zIndex: 9999,
    elevation: 30,
  },
  pressable: {
    borderRadius: radii['2xl'],
    overflow: 'hidden',
    borderWidth: 1.5,
    borderColor: '#1DB95450', // Premium Spotify Green border glow
    shadowColor: '#1DB954',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.35,
    shadowRadius: 16,
  },
  blurContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.md,
    borderRadius: radii['2xl'],
  },
  iconCircle: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  textContainer: {
    flex: 1,
  },
  label: {
    fontFamily: fonts.semiBold,
    fontSize: 9,
    lineHeight: Math.round(9 * 1.3),
    letterSpacing: 1.5,
    marginBottom: 2,
  },
  body: {
    fontFamily: fonts.medium,
    fontSize: fontSizes.bodySmall,
    lineHeight: Math.round(fontSizes.bodySmall * 1.3),
  },
  chevron: {
    paddingLeft: spacing.xs,
  },
});
