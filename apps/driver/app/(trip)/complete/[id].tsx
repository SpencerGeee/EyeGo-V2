import React, { useMemo, useEffect } from 'react';
import { formatGhs, formatDistance, originLabel, destinationLabel, seatsOf } from '@eyego/utils';
import type { Trip, Booking, TripBooking } from '@eyego/types';
import type { DriverTrip } from '@eyego/api';
import { View, StyleSheet, ScrollView, Pressable, ActivityIndicator } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { driverApi } from '@eyego/api';
import { fonts, fontSizes, spacing, radii } from '@eyego/config';
import { Text, Button, Entrance, AnimatedCheckmark, LottieMoment, AnimatedFareText, Skeleton, GradientGlowBorder, GlassSurface, AppBackground, bookingStatusLabel, goDeeper, goBack, goOut } from '@eyego/ui';
import { Ionicons } from '@expo/vector-icons';
import { useColors, type DriverColors } from '../../../utils/useColors';
import { useDriverStore } from '../../../stores/driver.store';

/**
 * Whole minutes a finished trip actually took.
 *
 * Order of preference: measured (startedAt→completedAt) > the route's stored
 * traffic-aware estimate > nothing. Never derive it from distance and an assumed
 * speed — that is what made this screen under-report every trip.
 */
function formatTripMinutes(trip: any): number | null {
  // `departedAt` — the field the state machine actually stamps on IN_PROGRESS.
  //
  // This used to read `trip.startedAt`, which is not a column on Trip, and then
  // fall back to `trip.route.durationMin`, which is not a column on Route
  // either. Both branches were therefore permanently undefined and the screen
  // showed "—" for every trip ever completed. `departureTime` is the SCHEDULED
  // time and is the last resort only: for an on-demand ride it is the moment
  // the trip row was created, which is close enough to be useful and never
  // exact, so measured departure wins whenever it exists.
  const end = trip?.completedAt ? new Date(trip.completedAt).getTime() : NaN;
  if (!Number.isFinite(end)) return null;

  for (const candidate of [trip?.departedAt, trip?.arrivedAt, trip?.departureTime]) {
    const start = candidate ? new Date(candidate).getTime() : NaN;
    if (Number.isFinite(start) && end > start) {
      return Math.max(1, Math.round((end - start) / 60000));
    }
  }
  return null;
}

export default function TripCompleteScreen() {
  const colors = useColors();
  const theme = useDriverStore(s => s.theme);
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const { id, earnings: earningsParam } = useLocalSearchParams<{ id: string; earnings?: string }>();
  const router = useRouter();

  // D8: guard invalid id — navigate back after all hooks have run
  useEffect(() => {
    if (!id || typeof id !== 'string') {
      goBack();
    }
  }, [id, router]);

  /**
   * THE RECEIPT READS THE TRIP IT IS A RECEIPT FOR.
   *
   * BUGFIX ("on the driver app, when I go to the trip summary it doesn't show
   * the right information — the trip stats aren't showing the accurate
   * things").
   *
   * This screen used to fetch `getAllTrips()` and `.find()` the id inside it.
   * That is the wrong shape for a detail screen in two ways, and both of them
   * produce exactly the reported symptom — a summary full of zeroes and
   * defaults:
   *
   *   • The list is bounded and ordered by the server. A trip that is not in
   *     the page it returns simply is not found, and every derived figure below
   *     falls back: 0 seats, 0 earnings, `maxSeats ?? 14`, no passenger rows.
   *   • The list row is a summary projection. Even when the trip IS in it, the
   *     per-booking fields the receipt does arithmetic on (`fareAmountPesewas`,
   *     `commissionAmountPesewas`, `paymentStatus`) and the server-computed
   *     `sold` / `group` blocks come from the DETAIL endpoint.
   *
   * `getTripById` is the same call the trip-detail screen already uses and
   * returns the full row. The list stays as a fallback so a receipt opened
   * offline, straight after completion, still has something to render from
   * cache rather than flashing an empty summary.
   */
  const { data: fetchedTrip, isError: detailFailed } = useQuery({
    queryKey: ['driver', 'trip', 'detail', id],
    queryFn: () => driverApi.getTripById(id!),
    select: (r: any) => r.data?.data?.trip ?? null,
    enabled: !!id && typeof id === 'string',
    // A 404 is an answer — the detail endpoint is scoped to the trip's own
    // driver, so it means "not yours". Retrying it only holds the screen open.
    retry: (n, err: any) => err?.response?.status !== 404 && n < 2,
    // The rider tips after rating, usually while this screen is still open, and
    // nothing pushes it here: re-read until a tip shows (run 48291937224 #7).
    refetchInterval: (q: any) => (Number(q.state.data?.data?.data?.trip?.tipPesewas) > 0 ? false : 30_000),
  });
  const tipPesewas = Number((fetchedTrip as any)?.tipPesewas) || 0;

  const { data: trips } = useQuery({
    queryKey: ['driver', 'trips', 'all'],
    queryFn: () => driverApi.getAllTrips(),
    select: (r: { data?: { data?: { trips?: DriverTrip[] } } }) => r.data?.data?.trips ?? [],
    enabled: !!id && typeof id === 'string' && !fetchedTrip,
  });

  const completedTrip = (fetchedTrip as DriverTrip | null) ?? trips?.find((t: DriverTrip) => t.id === id);

  /**
   * HAS THIS DRIVER ALREADY RATED EVERYONE ON THIS TRIP?
   *
   * `ratedUserIds` comes from `getTripById` — the PassengerRating rows this
   * driver wrote for this trip. Compared against the DISTINCT passengers, not
   * the booking rows: a cover-all host owns one row per covered seat and is one
   * person to rate, which is the same dedupe the rating screen itself does.
   *
   * `false` while the fetch is in flight, so the button never starts life greyed
   * out and then becomes tappable — a control that enables itself after the fact
   * reads as a bug even when the final state is right.
   */
  const allPassengersRated = useMemo(() => {
    const t = fetchedTrip as any;
    if (!t) return false;
    const rated = new Set<string>(Array.isArray(t.ratedUserIds) ? t.ratedUserIds : []);
    const ratable = new Set<string>(
      ((t.bookings ?? []) as any[])
        .filter((b) => b.status !== 'CANCELLED' && b.user?.id)
        .map((b) => b.user.id as string),
    );
    if (ratable.size === 0) return false;
    return [...ratable].every((uid) => rated.has(uid));
  }, [fetchedTrip]);
  /**
   * THE RECEIPT IS THE PAID SEATS, NOTHING ELSE.
   *
   * BUGFIX ("the receipt says a gross fare of one seat at 8 cedis — the ride was
   * 36 cedis paid and the seat price is 3"). Both halves of that came from here.
   *
   *   • `status !== 'CANCELLED'` counted seats that released themselves — an
   *     EXPIRED hold, a NO_SHOW, a REFUND — as passengers who rode and paid, and
   *     a SEAT_HELD row (which the group hub creates on open) as revenue. Money
   *     lines use `paidBookings`; only the seat MAP may show a reservation.
   *   • the unit price was read off `trip.farePerSeatPesewas`, a second,
   *     independently-computed figure that cannot know about a surcharge sitting
   *     on a booking row. It is now derived from the total the rows add up to, so
   *     seats × unit price + surcharges IS the gross, by construction.
   */
  const RELEASED = ['CANCELLED', 'EXPIRED', 'REFUNDED', 'NO_SHOW'];
  const allActiveBookings =
    (completedTrip?.bookings as Booking[] | undefined)?.filter((b: Booking) => !RELEASED.includes(b.status)) ?? [];
  // A seat with money behind it: paid outright, or a confirmed/ridden cash seat.
  // A bare hold is neither, and must never reach an earnings figure.
  const isSettled = (b: TripBooking) =>
    b.paymentStatus === 'PAID' || ['CONFIRMED', 'BOARDED', 'COMPLETED'].includes(b.status);
  const bookings = allActiveBookings.filter(isSettled);
  const grossEarnings = bookings.reduce((sum: number, b: any) => sum + (parseFloat(b.fareAmountPesewas) || 0), 0);
  // commissionRate should come from backend — fallback to 15% if not provided
  const commissionRate = (completedTrip as any)?.commissionRate ?? 0.15;
  const platformFeePesewas = grossEarnings * commissionRate;
  const netEarnings = Math.max(0, grossEarnings - platformFeePesewas);
  /**
   * BUGFIX ("the trip complete page showed 0 at first then later went to 5.10 —
   * a driver who skips past it quickly thinks the trip paid nothing").
   *
   * This read `earningsParam ? parseFloat(...) : netEarnings`, and the string
   * `"0"` IS TRUTHY — so a zero handed over in the route params pinned the
   * headline at ₵0.00 and locked out the figure derived from the trip's own
   * bookings, which is the number the screen would otherwise have shown
   * immediately.
   *
   * Zero arrives here legitimately: `arriveTrip` short-circuits with
   * `totalEarningsPesewas: 0` when the trip was ALREADY completed (its
   * idempotency guard), which is exactly what a duplicate completion call hits.
   * So the one path that produces a zero is the path where the real earnings
   * definitely exist and are definitely not zero.
   *
   * A zero (or absent, or unparseable) param now means "I wasn't told", not
   * "it was nothing", and the locally-computed figure answers instead — no
   * flash of ₵0.00, and no wait for the round trip.
   */
  const paramEarnings = earningsParam != null ? parseFloat(earningsParam) : NaN;
  const hasParamEarnings = Number.isFinite(paramEarnings) && paramEarnings > 0;
  /**
   * The sold-seat summary, computed by the server (`attachGroupSummary` in
   * drivers.service.js) so the receipt's seat count and unit price come from the
   * same place its gross does. The heavy-cargo surcharge is an env-driven amount
   * behind a boolean column — it is not derivable on the phone, which is exactly
   * why the unit price used to be fetched from an unrelated field and disagreed.
   */
  const sold = (completedTrip as { sold?: { seatCount: number; perSeatPesewas: number | null; surchargesPesewas: number } } | undefined)?.sold ?? null;
  /**
   * SEATS, NOT ROWS.
   *
   * BUGFIX — "on the earnings breakdown section of the driver app it's showing
   * 1 seat × 52.39, but I booked for 3 seats."
   *
   * `bookings.length` counts BOOKING ROWS, and a rider who takes a party of
   * three buys three seats on ONE row. So the receipt said one seat, and then
   * divided the gross by that one seat to get a unit price — which is why the
   * multiplication underneath did not equal the total printed above it. Every
   * other seat figure in these apps already goes through `seatsOf`, which reads
   * `Booking.seats`; this one line was the last row-count left.
   *
   * The server's own `sold.seatCount` still wins when present — it is computed
   * from the same rows the gross is — and this is only the fallback for a
   * payload that predates it. Both now answer in the same unit.
   */
  const boarded = sold?.seatCount ?? bookings.reduce((n: number, b: any) => n + seatsOf(b), 0);
  const total = completedTrip?.maxSeats ?? boarded;
  const surchargesPesewas = sold?.surchargesPesewas ?? 0;
  const farePerSeatPesewas =
    sold?.perSeatPesewas ??
    (boarded > 0
      ? Math.round((grossEarnings - surchargesPesewas) / boarded)
      : completedTrip?.farePerSeatPesewas ?? 0);

  // Receipt breakdown per passenger
  const paidBookings = bookings.filter((b: TripBooking) => b.paymentStatus === 'PAID');
  const cashBookings = bookings.filter((b: TripBooking) => b.paymentStatus !== 'PAID');
  const totalPaidPesewas = paidBookings.reduce((s: number, b: any) => s + (parseFloat(b.fareAmountPesewas) || 0), 0);
  const totalCash = cashBookings.reduce((s: number, b: any) => s + (parseFloat(b.fareAmountPesewas) || 0), 0);
  const commissionTotal = bookings.reduce((s: number, b: any) => {
    const c = parseFloat(b.commissionAmountPesewas);
    return s + (isNaN(c) ? (parseFloat(b.fareAmountPesewas) || 0) * commissionRate : c);
  }, 0);
  const driverNetTotal = grossEarnings - commissionTotal;
  /**
   * ONE ROW PER PERSON. A cover-all host owns one booking per covered seat, so
   * mapping rows printed the same name down the receipt — the repetition the
   * manage screen already stopped. Same key as `groupParties`: an account with
   * no named guest is one party.
   */
  const receiptParties = (() => {
    const byKey = new Map<string, { key: string; name: string; seats: number; fare: number; paid: boolean; status: string }>();
    for (const b of bookings as any[]) {
      const uid = b.user?.id ?? b.userId ?? null;
      const key = uid && !b.guestName ? `u:${uid}` : `b:${b.id}`;
      const fare = parseFloat(b.fareAmountPesewas) || farePerSeatPesewas;
      const prev = byKey.get(key);
      if (prev) {
        prev.seats += seatsOf(b);
        prev.fare += fare;
        prev.paid = prev.paid && b.paymentStatus === 'PAID';
        continue;
      }
      byKey.set(key, {
        key,
        name: b.guestName ?? b.user?.name ?? `Seat ${b.seatNumber ?? '—'}`,
        seats: seatsOf(b),
        fare,
        paid: b.paymentStatus === 'PAID',
        status: b.status,
      });
    }
    return [...byKey.values()];
  })();
  /** Who is paying for whom — see attachGroupSummary in drivers.service.js. */
  const groupInfo = (completedTrip as {
    group?: { coverAll: boolean; leadName: string | null; seatCount: number; totalPesewas: number } | null;
  } | undefined)?.group ?? null;

  /**
   * What the headline actually shows.
   *
   * `driverNetTotal` is derived entirely from `completedTrip`, which comes out
   * of the full `['driver','trips','all']` fetch. Until that resolves,
   * `bookings` is `[]`, every reduce above sums to zero, and the screen
   * confidently announced "You earned ₵0.00" before correcting itself a moment
   * later — the reported "showed 0 at first then later went to 5.10". A driver
   * who taps through quickly, or whose connection is slow, only ever sees the
   * zero and reasonably concludes the trip paid nothing.
   *
   * The completion call already returned the authoritative figure and passed it
   * here in the route params; it was parsed into a variable nothing rendered.
   * Use it for the instant paint, hand over to the locally-derived total once
   * the trip is really loaded (it carries the per-passenger breakdown the rest
   * of the receipt needs), and show a skeleton rather than a fabricated zero
   * when neither is available yet.
   *
   * STILL SHOWING ZERO after the fix above, and this is why: the branch was
   * `completedTrip ? driverNetTotal : …`, which prefers the derived total the
   * instant the trip object exists — including when its own numbers are not
   * ready. `['driver','trips','all']` is a CACHED list, so `completedTrip` is
   * very often present immediately, populated from before this ride was paid
   * out: every booking reduce sums to zero and the headline announces ₵0.00
   * while a perfectly good figure sits unused in the route params.
   *
   * The rule is not "which source" but "which is a real number". A positive
   * total wins wherever it comes from, the derived one takes over as soon as it
   * has substance, and zero is only ever shown when both sources agree the trip
   * genuinely paid nothing.
   */
  const headlineNetPesewas =
    driverNetTotal > 0
      ? driverNetTotal
      : hasParamEarnings
        ? paramEarnings
        : completedTrip
          ? driverNetTotal
          : null;

  /**
   * ── THIS SCREEN IS A RECEIPT, AND A RECEIPT MAY NOT LIE ──────────────────
   *
   * BUGFIX (item 6, and it is the worst one on the list):
   *
   *   "I ended the trip on the rider app, in the activity tab, and when I came
   *    to the driver app it's showing me a trip complete page — which is
   *    totally wrong because I never hopped on the trip. It's showing that I
   *    earned the full amount and everything has been paid. This is a fatal
   *    flaw."
   *
   * The screen never asked what happened to the trip. It rendered a green
   * checkmark, the words "Trip Complete!", and a headline built from whatever
   * booking rows were in the cache — for ANY trip id it was handed. So a ride
   * the rider cancelled, or one still sitting at DRIVER_EN_ROUTE in a stale
   * cache, printed a settlement that had not occurred. A driver reading it
   * would reasonably stop expecting the money, and reasonably dispute it later.
   *
   * The server was never wrong here: `COMPLETED` is only reachable from
   * `IN_PROGRESS` (see the transition table in trip-state.service.js), so this
   * was purely a client that drew a conclusion nobody gave it.
   *
   * The rule now: a settlement is only shown for a trip the server says is
   * COMPLETED. Anything else terminal gets an honest terminal screen with no
   * money on it, and anything still live is sent back to the trip itself. The
   * one status that renders optimistically is "we have not loaded it yet",
   * because the driver has usually just come here off their own swipe.
   */
  /**
   * ── AND IT IS ONLY EVER A RECEIPT FOR *THIS DRIVER'S* FINISHED TRIP ──────
   *
   * BUGFIX (third report of the same shape: "I never even accepted the trip
   * and the driver app showed the trip complete page with the earnings"). The
   * guard above still rendered the checkmark for every status it did not list
   * — SEARCHING, MATCHING, DRIVER_EN_ROUTE — and for "nothing loaded", which is
   * also what a trip that is not this driver's looks like: the detail endpoint
   * is scoped to the trip's own driver and answers 404, the cached list has no
   * row for it, and the screen painted "Trip Complete!" over nothing, forever.
   *
   * The status is read from the DETAIL fetch only; the cached list is a fallback
   * for the numbers, never for the verdict. The celebration renders when:
   *   - the server says COMPLETED (and, the endpoint being owner-scoped, mine), or
   *   - this driver just completed it themselves — `active/[id]` is the only
   *     caller that passes `earnings` — and the detail has not landed yet.
   * Anything else leaves: a live trip belongs on the home surface, and a trip
   * that is not mine has no receipt here at all.
   */
  const tripStatus = (fetchedTrip as { status?: string } | null | undefined)?.status ?? null;
  const fromOwnCompletion = earningsParam != null;
  const LIVE = ['REQUESTED', 'MATCHING', 'REASSIGNING', 'SCHEDULED', 'FILLING', 'CONFIRMED', 'DRIVER_ASSIGNED', 'DRIVER_EN_ROUTE', 'ARRIVED_AT_PICKUP', 'IN_PROGRESS'];
  const notMine = detailFailed && !fromOwnCompletion;
  const stillLive = tripStatus != null && LIVE.includes(tripStatus);
  useEffect(() => {
    if (notMine || stillLive) goOut('/(tabs)/home');
  }, [notMine, stillLive]);
  const NON_SETTLING: Record<string, { title: string; body: string; icon: keyof typeof Ionicons.glyphMap }> = {
    CANCELLED: {
      title: 'Trip cancelled',
      body: 'This ride was cancelled, so there is nothing to settle. Nothing was charged to the rider and nothing has been credited to you.',
      icon: 'close-circle-outline',
    },
    EXPIRED: {
      title: 'Trip expired',
      body: 'This ride was closed without being completed. No fare was taken and no earnings were credited.',
      icon: 'time-outline',
    },
    NO_SHOW: {
      title: 'Marked as a no-show',
      body: 'The passenger did not travel. Any no-show fee is settled separately and is not shown here.',
      icon: 'eye-off-outline',
    },
    NO_DRIVERS_FOUND: {
      title: 'Never dispatched',
      body: 'This request never found a driver. There is nothing to settle.',
      icon: 'help-circle-outline',
    },
  };
  const nonSettling = tripStatus ? NON_SETTLING[tripStatus] : undefined;

  if (nonSettling) {
    return (
      <SafeAreaView style={styles.safe}>
        <AppBackground isDark={theme !== 'light'} />
        <ScrollView contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false}>
          <Entrance animation="scaleIn" delay={100} style={[styles.checkCircle, { backgroundColor: 'transparent' }]}>
            <Ionicons name={nonSettling.icon} size={54} color={colors.onSurfaceVariant} />
          </Entrance>
          <Entrance animation="slideDown" delay={240} style={styles.titleContainer}>
            <Text style={styles.headline}>{nonSettling.title}</Text>
            <Text variant="bodyMedium" color={colors.onSurfaceVariant} style={styles.subtitle}>
              {nonSettling.body}
            </Text>
          </Entrance>
          <Entrance animation="slideDown" delay={360} style={styles.ctaWrapper}>
            <Button label="Back to Home" onPress={() => goOut('/(tabs)/home')} />
          </Entrance>
        </ScrollView>
      </SafeAreaView>
    );
  }

  // Not a verdict yet (and not our own swipe), or on the way out: a quiet
  // holding frame, never a checkmark nobody has earned.
  if (notMine || stillLive || (tripStatus !== 'COMPLETED' && !fromOwnCompletion)) {
    return (
      <SafeAreaView style={[styles.safe, { justifyContent: 'center', alignItems: 'center' }]}>
        <AppBackground isDark={theme !== 'light'} />
        <ActivityIndicator color={colors.primary} />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safe}>
      <AppBackground isDark={theme !== 'light'} />
      <ScrollView contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false}>
        {/* Trip complete (Lottie): the disc pops, the tick draws, one ripple. */}
        <View style={{ alignSelf: 'center' }}>
          <LottieMoment name="trip_complete" size={150} color={colors.primary} />
        </View>

        {/* Title */}
        <Entrance animation="slideDown" delay={300} style={styles.titleContainer}>
          <Text style={styles.headline}>Trip complete</Text>
          <Text variant="bodyMedium" color={colors.onSurfaceVariant} style={styles.subtitle}>
            {originLabel(completedTrip) ?? 'Pickup'} → {destinationLabel(completedTrip) ?? 'Destination'}
          </Text>
        </Entrance>

        {/* Earnings card — the screen's hero number gets the premium ring */}
        <Entrance animation="slideDown" delay={400} style={styles.earningsCardWrapper}>
        <GradientGlowBorder
          palette="driver"
          fillColor={colors.surfaceContainerHigh}
          borderRadius={radii['2xl']}
          glow
          style={styles.earningsCard}
        >
          <View style={styles.earningsGlow} />
          <Text variant="caption" color={colors.onSurfaceVariant} style={styles.earningsLabel}>
            You earned
          </Text>
          {headlineNetPesewas != null ? (
            <AnimatedFareText pesewas={headlineNetPesewas} variant="fareLarge" color={colors.primary} shiny />
          ) : (
            <Skeleton width={140} height={38} borderRadius={10} />
          )}
          <View style={styles.earningsMeta}>
            <View style={styles.metaItem}>
              <Ionicons name="people" size={16} color={colors.onSurfaceVariant} />
              <Text variant="caption" color={colors.onSurfaceVariant}>
                {boarded}/{total} seats
              </Text>
            </View>
            <View style={styles.metaItem}>
              <Ionicons name="cash" size={16} color={colors.onSurfaceVariant} />
              <Text variant="caption" color={colors.onSurfaceVariant}>
                {formatGhs(farePerSeatPesewas)}/seat
              </Text>
            </View>
            {tipPesewas > 0 && (
              <View style={styles.metaItem}>
                <Ionicons name="heart" size={16} color={colors.primary} />
                <Text variant="caption" color={colors.primary}>
                  + {formatGhs(tipPesewas)} tip
                </Text>
              </View>
            )}
          </View>
        </GradientGlowBorder>
        </Entrance>

        {/* Stats row */}
        <Entrance animation="slideDown" delay={500} style={styles.statsRow}>
          <GlassSurface style={StyleSheet.absoluteFill} borderRadius={radii.xl} intensity="low" />
          <View style={styles.statItem}>
            <Text style={styles.statValue}>{boarded}</Text>
            <Text variant="caption" color={colors.onSurfaceVariant}>Passengers</Text>
          </View>
          <View style={styles.statDivider} />
          <View style={styles.statItem}>
            <Text style={styles.statValue}>
              {formatDistance(completedTrip?.route?.distanceKm ?? (completedTrip as any)?.distanceKm ?? (completedTrip as any)?.pricedDistanceKm)}
            </Text>
            <Text variant="caption" color={colors.onSurfaceVariant}>Distance</Text>
          </View>
          <View style={styles.statDivider} />
          <View style={styles.statItem}>
            {/* This is a FINISHED trip, so the honest number is how long it
                actually took — startedAt→completedAt — not a distance/speed
                guess. The old `distanceKm / 40 * 60` reported a 40 km/h
                free-flow drive, so a 25-minute trip through traffic was
                summarised back to the driver as 12 minutes. Falls back to the
                route's stored traffic-aware estimate, then to nothing. */}
            <Text style={styles.statValue}>{formatTripMinutes(completedTrip) ?? '—'} min</Text>
            <Text variant="caption" color={colors.onSurfaceVariant}>Duration</Text>
          </View>
        </Entrance>

        {/* Receipt breakdown */}
        <Entrance animation="slideDown" delay={520} style={styles.receiptCard}>
          <GlassSurface style={StyleSheet.absoluteFill} borderRadius={radii['2xl']} intensity="low" />
          <Text style={styles.receiptTitle}>Earnings breakdown</Text>

          {/* Reads as an equation the driver can check: seats × unit + extras = gross. */}
          <View style={styles.receiptRow}>
            <Text variant="bodyMedium" color={colors.onSurfaceVariant}>
              {boarded} seat{boarded === 1 ? '' : 's'} × {formatGhs(farePerSeatPesewas)}
            </Text>
            <Text variant="bodyMedium">{formatGhs(Math.max(0, grossEarnings - surchargesPesewas))}</Text>
          </View>
          {surchargesPesewas > 0 && (
            <View style={styles.receiptRow}>
              <Text variant="bodyMedium" color={colors.onSurfaceVariant}>Surcharges (cargo / detour)</Text>
              <Text variant="bodyMedium">{formatGhs(surchargesPesewas)}</Text>
            </View>
          )}
          {groupInfo?.coverAll && (
            <View style={styles.receiptRow}>
              <Text variant="bodyMedium" color={colors.onSurfaceVariant}>
                Paid by {groupInfo.leadName ?? 'group host'} ({groupInfo.seatCount} seats)
              </Text>
              <Text variant="bodyMedium" color={colors.online}>{formatGhs(groupInfo.totalPesewas)}</Text>
            </View>
          )}

          <View style={styles.passengerList}>
            {receiptParties.map((p) => (
              <View key={p.key} style={styles.passengerRow}>
                <View style={styles.passengerAvatar}>
                  <Text style={styles.passengerInitial}>{(p.name[0] ?? '?').toUpperCase()}</Text>
                </View>
                <Text variant="caption" color={colors.onSurfaceVariant} style={{ flex: 1 }} numberOfLines={1}>
                  {p.name}{p.seats > 1 ? ` · ${p.seats} seats` : ''}
                </Text>
                <View style={[styles.payBadge, { backgroundColor: p.paid ? `${colors.online}22` : `${colors.warning}22` }]}>
                  <Text style={[styles.payBadgeText, { color: p.paid ? colors.online : colors.warning }]}>
                    {p.paid ? 'PAID' : ['CONFIRMED', 'BOARDED', 'COMPLETED'].includes(p.status) ? 'CASH' : bookingStatusLabel(p.status)}
                  </Text>
                </View>
                <Text variant="bodySmall" style={{ fontFamily: fonts.semiBold, color: colors.onSurface, marginLeft: spacing.sm }}>
                  {formatGhs(p.fare)}
                </Text>
              </View>
            ))}
          </View>

          <View style={styles.divider} />

          <View style={styles.receiptRow}>
            <Text variant="bodyMedium" color={colors.onSurfaceVariant} style={{ flex: 1, marginRight: spacing.md }}>Collected (in app + cash at boarding)</Text>
            <Text variant="bodyMedium" color={colors.online}>{formatGhs(totalPaidPesewas)}</Text>
          </View>
          <View style={styles.receiptRow}>
            <Text variant="bodyMedium" color={colors.onSurfaceVariant}>Pending (Cash)</Text>
            <Text variant="bodyMedium" color={colors.warning}>{formatGhs(totalCash)}</Text>
          </View>
          <View style={styles.receiptRow}>
            {/* Label shrinks, amount never clips (run 45973299381 #33). */}
            <Text variant="bodyMedium" color={colors.onSurfaceVariant} style={{ flex: 1, flexShrink: 1, marginRight: 8 }}>
              {/* Name the base and the fees it skips, so the numbers add up on screen
                  (run 46902192220 #22: "15%" of 60.20 read as 9.03, it was 15% of 55.80). */}
              {(() => {
                const pct = Math.round(commissionRate * 100);
                // The trip's own fee column when it has one: commission ÷ rate
                // rounds, and the split read 47.73 + 3.92 against the rider's
                // 47.74 + 3.91 (run 47464816272 #20).
                // Fees = booking fee (rate × ride) + flat platform fee, as the
                // rider's "Service fee" row: the flat fee alone read 57.63 + 1.00
                // against the rider's 54.32 + 4.31 (run 47795756667 #2).
                const pinnedFee = Number((completedTrip as any)?.platformFeePesewas);
                const feeRate = Number((completedTrip as any)?.bookingFeeRate) || 0;
                const gross = totalPaidPesewas + totalCash;
                const solved = Number.isFinite(pinnedFee) && pinnedFee >= 0 && (pinnedFee > 0 || feeRate > 0)
                  ? [0, -1, 1]
                      .map((d) => Math.round((gross - pinnedFee) / (1 + feeRate)) + d)
                      .find((ride) => ride + Math.round(ride * feeRate) + pinnedFee === gross)
                  : undefined;
                const base = solved
                  ?? (commissionRate > 0 ? Math.round(commissionTotal / commissionRate) : 0);
                const fees = totalPaidPesewas + totalCash - base;
                return base > 0 && fees >= 50
                  ? `EyeGo Commission (${pct}% of ${formatGhs(base)} ride fare; the ${formatGhs(fees)} booking fee is all yours)`
                  : `EyeGo Commission (${pct}% of ride fare)`;
              })()}
            </Text>
            <Text variant="bodyMedium" color={colors.onSurfaceVariant} style={{ flexShrink: 0 }}>− {formatGhs(commissionTotal)}</Text>
          </View>

          {/* The tip is earnings too: Home's Today counted it, this total did not (run 48341685883 #14). */}
          {tipPesewas > 0 && (
            <View style={styles.receiptRow}>
              <Text variant="bodyMedium" color={colors.onSurfaceVariant}>Tip (100% yours)</Text>
              <Text variant="bodyMedium" color={colors.online}>+ {formatGhs(tipPesewas)}</Text>
            </View>
          )}

          <View style={styles.divider} />

          <View style={styles.receiptRowTotal}>
            <Text variant="titleMedium">Your net earnings</Text>
            <Text variant="titleMedium" color={colors.primary}>{formatGhs(driverNetTotal + tipPesewas)}</Text>
          </View>

          {completedTrip?.route?.distanceKm && (
            <Text variant="caption" color={colors.onSurfaceVariant} style={{ marginTop: spacing.sm, textAlign: 'center' }}>
              ~{formatGhs((driverNetTotal / completedTrip.route.distanceKm))}/km average
            </Text>
          )}
        </Entrance>

        {/* CTA */}
        <Entrance animation="slideDown" delay={600} style={styles.ctaWrapper}>
          {/**
            * A RATING ALREADY GIVEN IS LOCKED IN, AND THE BUTTON SAYS SO.
            *
            * BUGFIX (item 6: "if I rate a passenger and I go to the complete
            * page and click on rate a passenger, it's like the rating I gave
            * didn't go through — make sure the rate button is greyed out so the
            * response they gave is locked in").
            *
            * The rating always went through: `PassengerRating` is unique on
            * (driver, trip, passenger) and the write succeeded. Nothing read it
            * back, so the button was identical before and after, and re-opening
            * the flow re-asked for a verdict that was already recorded — which
            * is indistinguishable from having lost it.
            *
            * `getTripById` now returns `ratedUserIds`. The button greys out once
            * every ratable passenger on this trip is in that list, and it says
            * "Passengers rated" rather than staying inert and unexplained.
            */}
          {!allPassengersRated ? (
            <Button label="Rate your passengers" onPress={() => goDeeper(`/(trip)/rate-passengers/${id}`)} />
          ) : null}
          {/* `goOut`, not `replace`: replacing this screen with `(tabs)` stacked a
              SECOND tabs navigator on the first — two home surfaces mounted. */}
          <Button
            label="Done"
            variant={allPassengersRated ? undefined : 'secondary'}
            onPress={() => goOut('/(tabs)/home')}
          />
          {allPassengersRated && (
            <Text variant="caption" color={colors.onSurfaceVariant} style={{ textAlign: 'center' }}>
              Your ratings for this trip are saved.
            </Text>
          )}
          <Pressable
            onPress={() => goOut('/(tabs)/earnings')}
            hitSlop={8}
            style={styles.earningsLink}
            accessibilityRole="link"
          >
            <Text variant="bodySmall" color={colors.primary}>View today's earnings</Text>
            <Ionicons name="chevron-forward" size={14} color={colors.primary} />
          </Pressable>
        </Entrance>
      </ScrollView>
    </SafeAreaView>
  );
}

const makeStyles = (colors: DriverColors) =>
  StyleSheet.create({
    safe: { flex: 1, backgroundColor: 'transparent' },
    scroll: { alignItems: 'center', paddingHorizontal: spacing['2xl'], paddingBottom: spacing['3xl'], gap: spacing.xl, paddingTop: spacing['3xl'] },
    checkCircle: {
      width: 100,
      height: 100,
      borderRadius: 50,
      backgroundColor: colors.primary,
      alignItems: 'center',
      justifyContent: 'center',
      overflow: 'hidden',
    },
    checkGlow: {
      position: 'absolute',
      width: 140,
      height: 140,
      borderRadius: 70,
      backgroundColor: colors.primary,
      opacity: 0.3,
    },
    titleContainer: { alignItems: 'center', gap: spacing.xs },
    headline: {
      fontFamily: fonts.displayBold,
      fontSize: fontSizes.headlineLarge,
      lineHeight: Math.round(fontSizes.headlineLarge * 1.25),
      color: colors.onSurface,
      letterSpacing: -0.5,
    },
    subtitle: { textAlign: 'center', lineHeight: 22 },
    earningsCardWrapper: { width: '100%' },
    earningsCard: {
      padding: spacing['2xl'],
      alignItems: 'center',
      gap: spacing.xs,
    },
    earningsGlow: {
      position: 'absolute',
      width: 200,
      height: 200,
      borderRadius: 100,
      backgroundColor: colors.primary,
      opacity: 0.08,
    },
    earningsLabel: {},
    earningsAmount: {
      fontFamily: fonts.displayBold,
      fontSize: fontSizes.hero,
      lineHeight: Math.round(fontSizes.hero * 1.15),
      color: colors.primary,
      letterSpacing: -1,
      marginVertical: spacing.xs,
    },
    earningsMeta: { flexDirection: 'row', gap: spacing.lg },
    metaItem: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
    statsRow: {
      width: '100%',
      flexDirection: 'row',
      borderRadius: radii.xl,
      padding: spacing.base,
      overflow: 'hidden',
    },
    statItem: { flex: 1, alignItems: 'center', gap: 4 },
    statDivider: { width: 1, backgroundColor: colors.outline, marginVertical: 4 },
    statValue: {
      fontFamily: fonts.displayBold,
      fontSize: fontSizes.titleSmall,
      lineHeight: Math.round(fontSizes.titleSmall * 1.4),
      color: colors.onSurface,
    },
    ctaWrapper: { width: '100%', gap: spacing.md },
    earningsLink: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 4,
      paddingVertical: spacing.sm,
    },
    receiptCard: {
      width: '100%',
      borderRadius: radii['2xl'],
      padding: spacing.xl,
      gap: spacing.sm,
      overflow: 'hidden',
    },
    receiptTitle: {
      fontFamily: fonts.displaySemiBold,
      fontSize: fontSizes.titleSmall,
      lineHeight: Math.round(fontSizes.titleSmall * 1.4),
      color: colors.onSurface,
      marginBottom: spacing.sm,
    },
    receiptRow: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
    },
    receiptRowTotal: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
    },
    divider: { height: 1, backgroundColor: colors.outlineVariant, marginVertical: spacing.sm },
    passengerList: { gap: spacing.xs },
    passengerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.xs,
    },
    passengerAvatar: {
      width: 28,
      height: 28,
      borderRadius: 14,
      backgroundColor: colors.surfaceContainerHigh,
      alignItems: 'center',
      justifyContent: 'center',
    },
    passengerInitial: {
      fontFamily: fonts.semiBold,
      fontSize: 11,
      lineHeight: 14,
      color: colors.onSurface,
    },
    payBadge: {
      paddingHorizontal: 6,
      paddingVertical: 2,
      borderRadius: radii.full,
    },
    payBadgeText: {
      fontFamily: fonts.semiBold,
      fontSize: 9,
      lineHeight: 12,
      letterSpacing: 0.3,
    },
  });
