import React, { useCallback, useRef, useEffect, useMemo, useState } from 'react';
import {
  View,
  StyleSheet,
  ScrollView,
  Pressable,
  Share,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { markTripTold } from '../../../stores/rideEnded.store';
import { useLocalSearchParams, useRouter, Stack, type Href } from 'expo-router';
import { MotiView, goDeeper, goBack, goOut } from '@eyego/ui';
import { Ionicons } from '@expo/vector-icons';
import { useShallow } from 'zustand/react/shallow';
import { useRideStore } from '../../../stores/ride.store';
import { useAuthStore } from '../../../stores/auth.store';
import { SaveDestinationCard } from '../../../components/trip/SaveDestinationCard';
import { fonts, fontSizes, spacing, radii, withOpacity, springs, MAX_SEATS_PER_BOOKING } from '@eyego/config';
import { useColors, Colors } from '../../../utils/useColors';
import { formatGhs, formatDistance, formatDuration, originLabel, destinationLabel, dayMonthTime, dayMonthYear, clockTime } from '@eyego/utils';
import { useQuery } from '@tanstack/react-query';
import { bookingsApi, ridesApi } from '@eyego/api';
import { Text, GlassSurface, GradientGlowBorder, AnimatedCheckmark, LottieMoment, PREMIUM_RING_COLORS, PREMIUM_RING_LOCATIONS } from '@eyego/ui';

export default function TripCompleteScreen() {
  const colors = useColors();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const { id, bookingId: paramBookingId, viewOnly } = useLocalSearchParams<{ id: string; bookingId?: string; viewOnly?: string }>();
  const isViewOnly = viewOnly === '1';
  const insetsTop = useSafeAreaInsets().top;
  const router = useRouter();
  // This IS the ending, told — the away feed must not tell it again on reopen.
  useEffect(() => {
    if (id) void markTripTold(id);
  }, [id]);
  const { activeBooking: storeBooking, selectedTrip: storeTrip } = useRideStore(useShallow((s) => ({ activeBooking: s.activeBooking, selectedTrip: s.selectedTrip })));
  /**
   * THIS TRIP'S BOOKING, OR NONE. The ride store's `activeBooking` is whatever
   * the rider booked last — opening an older trip's receipt from Activity while
   * another ride is live used to show (and RATE / TIP) that other booking.
   */
  const activeBooking = storeBooking && (storeBooking as any).tripId === id ? storeBooking : null;
  const navigated = useRef(false);

  /**
   * THE TRIP THIS RECEIPT IS FOR — FETCHED, NOT REMEMBERED.
   *
   * BUGFIX (item 7: "the complete page that comes before the rate driver had a
   * dash for the destination").
   *
   * Every fact on this card came from `selectedTrip`, a ride-store slice that is
   * only ever populated by the GROUP flow's trip picker. An on-demand rider
   * never picks a trip — they name a destination and a car is dispatched — so
   * the slice is null for the primary product, and the card fell through to its
   * placeholders: "Destination" for the address and a literal em-dash for the
   * distance. It also survives a cold start, an app kill mid-ride, or arriving
   * here from a push, none of which repopulate an in-memory store.
   *
   * `ridesApi.events(id, 0)` answers with the canonical snapshot
   * (services/trip-view.js) — the same shape the tracking screen renders — so
   * the receipt and the ride it describes cannot disagree. The store slice
   * stays as the instant-paint fallback for the group flow that does have it.
   */
  const { data: ride } = useQuery({
    queryKey: ['ride', 'snapshot', id],
    queryFn: () => ridesApi.events(id, 0),
    select: (r: any) => {
      const payload = r?.snapshot ? r : r?.data;
      return {
        snapshot: payload?.snapshot ?? null,
        /**
         * THE DISTANCE THE RIDE WAS PRICED ON.
         *
         * There is no `distanceKm` column on `Trip` and no route row on an
         * on-demand ride, so the snapshot cannot carry one — which is why this
         * card printed an em-dash for every hailed trip. The REQUESTED event
         * (seq 0) records the quote it was booked against, distance included,
         * and the event log is append-only, so it is still there when the
         * receipt is opened weeks later. The number the rider was charged for
         * is the honest one to show them.
         */
        quotedKm:
          (payload?.events ?? []).find((e: any) => e?.seq === 0)?.payload?.distanceKm ?? null,
      };
    },
    enabled: !!id,
    staleTime: 5 * 60_000,
  });
  const snapshot = ride?.snapshot ?? null;

  /**
   * One object for the render, whichever source answered.
   *
   * Shapes differ — the snapshot says `pickup.address`, the store says
   * `origin.address` — so this normalises once rather than making every field
   * below carry a two-branch chain. `originLabel`/`destinationLabel` already
   * know both shapes; distance and vehicle are named explicitly.
   */
  const selectedTrip = useMemo(() => {
    const snap = snapshot as any;
    /**
     * DISTANCE, FROM WHICHEVER SOURCE ACTUALLY HAS IT.
     *
     * BUGFIX ("on the trip complete page before the rate driver page, it doesn't
     * seem to be consistent — I can see dashes and it's very minimal").
     *
     * The chain stopped at `quotedKm` and `route.distanceKm`. `quotedKm` is read
     * off the REQUESTED event, which only exists for a hailed ride; `route` only
     * exists for a group/bus one. A ride that had been dispatched from the map
     * without a stored quote had neither, so the stats row printed an em-dash on
     * the one screen whose whole job is to account for the trip.
     *
     * `path.distanceKm` is the road geometry the ride was actually driven along,
     * which is present for every product and is the most honest of the three.
     */
    const snapDistance =
      ride?.quotedKm ??
      (typeof snap?.path?.distanceKm === 'number' ? snap.path.distanceKm : null) ??
      snap?.route?.distanceKm ??
      null;

    /**
     * DURATION — THE RIDE THAT HAPPENED, NOT THE ONE THAT WAS ESTIMATED.
     *
     * This only ever read `storeTrip.durationMinutes`, a field populated by the
     * GROUP flow's trip picker. An on-demand rider never touches that picker, so
     * for the primary product it was null on every single receipt and the value
     * beside the distance was permanently blank.
     *
     * The snapshot carries the real timestamps. Wall-clock between departure and
     * completion is what the rider experienced, so it is what the receipt should
     * state; the routed estimate is the fallback for a trip whose departure was
     * never stamped.
     */
    const departedAt = snap?.timestamps?.departedAt ? new Date(snap.timestamps.departedAt).getTime() : null;
    const completedAt = snap?.timestamps?.completedAt ? new Date(snap.timestamps.completedAt).getTime() : null;
    const elapsedMin =
      departedAt && completedAt && completedAt > departedAt
        ? Math.max(1, Math.round((completedAt - departedAt) / 60000))
        : null;

    const origin = originLabel(snap) ?? originLabel(storeTrip as any);
    const destination = destinationLabel(snap) ?? destinationLabel(storeTrip as any);
    return {
      origin: origin ? { address: origin } : (storeTrip as any)?.origin ?? null,
      destination: destination ? { address: destination } : (storeTrip as any)?.destination ?? null,
      distanceKm: snapDistance ?? (storeTrip as any)?.distanceKm ?? null,
      durationMinutes:
        elapsedMin ??
        (typeof snap?.path?.durationMin === 'number' ? Math.round(snap.path.durationMin) : null) ??
        (storeTrip as any)?.durationMinutes ??
        null,
      vehicle: snap?.vehicle ?? (storeTrip as any)?.vehicle ?? null,
      driver: snap?.driver ?? (storeTrip as any)?.driver ?? null,
      farePerSeatPesewas: (storeTrip as any)?.farePerSeatPesewas ?? null,
      /** Whichever of the two ends of the ride we can date the receipt from. */
      completedAt: snap?.timestamps?.completedAt ?? null,
      paymentMethod: snap?.fare?.paymentMethod ?? null,
      tier: snap?.tier ?? null,
    };
  }, [snapshot, storeTrip, ride?.quotedKm]);

  // The snapshot names this rider's own booking — what a receipt opened cold
  // (the app was closed when the ride ended) has to fall back on.
  const bookingId = paramBookingId || activeBooking?.id || (snapshot as any)?.booking?.id || '';
  const { data: receiptData } = useQuery({
    queryKey: ['receipt', bookingId],
    queryFn: () => bookingsApi.getReceipt(bookingId),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    select: (r: any) => r.data?.data?.receipt ?? r.data?.data ?? r?.data ?? r,
    enabled: !!bookingId,
    staleTime: 60_000,
  });

  const receiptNumber = receiptData?.receiptNumber;
  const fareBreakdown = receiptData?.fareBreakdown ?? (receiptData?.totalPaidPesewas != null ? {
    total: receiptData.totalPaidPesewas,
    // Receipt.platformFeePesewas is the driver's commission, never a rider line.
    platformFeePesewas: 0,
    baseFarePesewas: receiptData.totalPaidPesewas ?? 0,
    discount: receiptData.discountAppliedPesewas ?? 0,
    surcharges: 0,
    tip: 0,
  } : undefined);

  /**
   * THE FARE, OR THE ADMISSION THAT WE DO NOT KNOW IT YET.
   *
   * BUGFIX ("I'm still seeing the 0 before it snaps to the actual price"). The
   * `?? 0` at the end of this chain is what produced it: while the receipt query
   * is in flight and the store has no booking to fall back on, every source is
   * nullish, so the screen rendered a confident "GH₵ 0.00" and then replaced it
   * a moment later. Zero is not a neutral placeholder for money — for the two
   * hundred milliseconds it is on screen it reads as "your ride was free", and
   * then as "you were just charged something you did not agree to".
   *
   * `null` here means unknown, and the render below shows a skeleton for it. The
   * zero fallback is gone rather than made conditional: there is no state in
   * which a completed ride genuinely costs nothing, so a real 0 would be a bug
   * worth seeing rather than a value worth printing.
   */
  const totalFare: number | null =
    fareBreakdown?.total ??
    /**
     * The snapshot's own figure, ahead of the in-memory store.
     *
     * `fare.amountPesewas` is what this rider owes for this ride, summed across
     * every seat they are paying for, and it is on every snapshot. A receipt row
     * is generated asynchronously after completion, so for the first seconds on
     * this screen — which is most of the time anyone spends on it, given the 4 s
     * auto-advance — the receipt query is still in flight and this is the only
     * real number available. Without it the card showed a skeleton for its
     * headline and then, for a group flow, a per-seat price that disagreed with
     * the total once the receipt landed.
     */
    ((snapshot as any)?.fare?.amountPesewas as number | undefined) ??
    activeBooking?.fareAmountPesewas ??
    activeBooking?.fare ??
    selectedTrip?.farePerSeatPesewas ??
    null;
  const fareIsKnown = typeof totalFare === 'number';
  /**
   * How many seats that total bought.
   *
   * BUGFIX. A `Receipt` row is per booking, and a rider who paid for the whole
   * group owns one booking per seat — so this screen announced one seat's fare for
   * a ride they had paid the van's price for. The server now returns the whole
   * obligation plus the seat count behind it (cancellation.service `getReceipt`);
   * saying "N seats" is what makes a bigger-than-expected total legible instead of
   * looking like an overcharge.
   */
  const fareSeatCount = fareBreakdown?.seatCount ?? (snapshot as any)?.fare?.seatsPaidFor ?? 1;
  const returnHref = useMemo((): Href | null => {
    const from = (snapshot as any)?.pickup;
    if (from?.lat == null || from?.lng == null) return null;
    const product = (snapshot as any)?.route ? 'seat' : fareSeatCount >= MAX_SEATS_PER_BOOKING ? 'bus' : 'ride';
    const name = encodeURIComponent(String(from.address ?? 'Where you started').split(',')[0]);
    return `/trip?stage=search&product=${product}&destLat=${from.lat}&destLng=${from.lng}&destName=${name}` as Href;
  }, [snapshot, fareSeatCount]);
  const bookReturn = () => {
    if (!returnHref) return;
    // The same party size the other way.
    if (fareSeatCount > 1) {
      const ride = useRideStore.getState();
      ride.setRequestSeats(Math.min(MAX_SEATS_PER_BOOKING, fareSeatCount), ride.requestCoverAll);
    }
    goDeeper(returnHref);
  };
  const farePerSeat = fareBreakdown?.perSeatPesewas ?? (snapshot as any)?.fare?.perSeatPesewas ?? null;

  /**
   * ── THE LINES, AS THE SERVER ADDED THEM UP ─────────────────────────────────
   *
   * The old card showed a total and nothing else, which is what "it's very
   * minimal" is about: a receipt that states a figure and cannot account for it
   * is a number, not a receipt. Each of these is already on the snapshot's
   * `fare` block or on the generated receipt; none is computed here, and a line
   * with nothing behind it is dropped rather than shown as a zero.
   */
  const fareLines = useMemo(() => {
    const snapFare = (snapshot as any)?.fare ?? {};
    const n = (v: unknown) => (typeof v === 'number' && v > 0 ? v : 0);
    const rows: { label: string; value: string; accent?: boolean }[] = [];

    if (farePerSeat != null && fareSeatCount > 1) {
      rows.push({ label: `Seats (× ${fareSeatCount})`, value: formatGhs(farePerSeat * fareSeatCount) });
    } else if (n(fareBreakdown?.baseFarePesewas)) {
      rows.push({ label: 'Ride', value: formatGhs(fareBreakdown!.baseFarePesewas) });
    }

    const cargo = n(snapFare.cargoSurchargePesewas);
    if (cargo) rows.push({ label: 'Heavy cargo', value: formatGhs(cargo) });

    const deviation = n(snapFare.deviationSurchargePesewas);
    if (deviation) rows.push({ label: 'Pickup detour', value: formatGhs(deviation) });

    const waiting = n((snapFare as { waitFeePesewas?: number }).waitFeePesewas);
    if (waiting) rows.push({ label: 'Waiting time', value: formatGhs(waiting) });

    const doorstep = n((fareBreakdown as { doorstepSurchargePesewas?: number } | undefined)?.doorstepSurchargePesewas);
    if (doorstep) rows.push({ label: 'Doorstep pickup', value: formatGhs(doorstep) });

    const surcharges = n(fareBreakdown?.surcharges);
    if (surcharges && !cargo && !deviation && !waiting && !doorstep) {
      rows.push({ label: 'Surcharges', value: formatGhs(surcharges) });
    }

    const fee = n(fareBreakdown?.platformFeePesewas);
    if (fee) rows.push({ label: 'Booking fee', value: formatGhs(fee) });

    const discount = n(fareBreakdown?.discount);
    if (discount) rows.push({ label: 'Discount', value: `− ${formatGhs(discount)}`, accent: true });

    const tip = n(fareBreakdown?.tip);
    if (tip) rows.push({ label: 'Tip', value: formatGhs(tip), accent: true });

    return rows;
  }, [snapshot, fareBreakdown, farePerSeat, fareSeatCount]);

  /** "Paid by mobile money" — sentence case, never the wire's SCREAMING_SNAKE. */
  const paymentLabel = useMemo(() => {
    const raw =
      selectedTrip?.paymentMethod ??
      (activeBooking as any)?.paymentMethod ??
      null;
    if (!raw) return null;
    const words = String(raw).replace(/_/g, ' ').toLowerCase();
    const label = words.charAt(0).toUpperCase() + words.slice(1);
    // Tips always go by MoMo; "Cash" under a total that includes one read wrong
    // (run 47464816272 #22).
    return words === 'cash' && Number(fareBreakdown?.tip) > 0 ? 'Cash + MoMo tip' : label;
  }, [selectedTrip?.paymentMethod, activeBooking, fareBreakdown?.tip]);

  /** The day the ride ended, for the receipt's own dateline. */
  const completedLabel = useMemo(() => {
    const when = selectedTrip?.completedAt ?? receiptData?.issuedAt ?? null;
    if (!when) return null;
    const d = new Date(when);
    if (Number.isNaN(d.getTime())) return null;
    return dayMonthTime(d);
  }, [selectedTrip?.completedAt, receiptData?.issuedAt]);

  // Auto-navigate to rating after 4 s — but not when this screen was opened
  // to view an OLD completed trip's receipt from Activity (viewOnly=1). This
  // screen is also the "just finished a ride" celebration/rating funnel, so
  // without this guard, browsing a past receipt would forcibly kick the rider
  // into "rate your driver" for a ride they may have already rated.
  /**
   * A READER IS NOT AN IDLE USER.
   *
   * The card now carries the itemised fare, the journey and the receipt number,
   * and four seconds is not enough to read any of it — the screen would snatch
   * itself away mid-sentence, which is its own kind of "not consistent". Eight
   * seconds is the unattended default, and touching the page at all cancels the
   * advance entirely: a rider who is reading their receipt has said what they
   * want, and the Rate button is right there when they are done.
   */
  /**
   * ── THE RATING IS A FACT WE READ, NOT A FORM WE ALWAYS OFFER ──────────────
   *
   * BUGFIX ("you need to make sure that rating the trip is dynamic and
   * completely wired on that page — what if I already rated the trip? It means
   * I can override the rating there, which is wrong").
   *
   * There was no read for it anywhere in the client, so this screen could only
   * ever assume "not rated": the button said Rate your Trip forever, the
   * eight-second timer pushed every visitor into the star picker, and the
   * server's `upsert` accepted whatever came back over whatever was there. A
   * rider glancing at a month-old receipt could rewrite a five into a two by
   * mistiming a tap.
   *
   * `bookingsApi.myRating` is the missing half. Everything below keys off it:
   * the CTA, the auto-advance, and the summary line under it.
   */
  const { data: myRating } = useQuery({
    queryKey: ['booking', 'my-rating', bookingId],
    queryFn: () => bookingsApi.myRating(bookingId as string),
    select: (r: any) => (r?.data?.data?.rating ?? r?.data?.rating ?? null) as
      | { stars: number; comment: string | null }
      | null,
    enabled: !!bookingId,
    staleTime: 60_000,
  });
  const alreadyRated = (myRating?.stars ?? 0) > 0;

  // No auto-advance to Rate: an 8 s timer took the receipt away before a rider
  // (or the test agent) had read it — "no receipt at any point" (run 46750844551 #21).

  const handleRateAndTip = useCallback(() => {
    navigated.current = true;
    goDeeper(`/ride/${id}/rate-tip${bookingId ? `?bookingId=${bookingId}` : ''}` as Href);
  }, [router, id, bookingId]);

  /** Make + model only — never the plate. See the privacy note on the share. */
  const vehicleDisplay =
    [(selectedTrip as any)?.vehicle?.make, (selectedTrip as any)?.vehicle?.model]
      .filter(Boolean)
      .join(' ') || 'EyeGo';

  /**
   * ── A RECEIPT SOMEBODY COULD ACTUALLY EXPENSE ───────────────────────────
   *
   * BUGFIX ("the section that allows you to share the receipt just sends a
   * 4-line receipt, which is bad — you can make it a bit more filled with more
   * details that would be helpful. Don't compromise on security though").
   *
   * Four lines named the total and nothing that justifies it. Anyone sharing a
   * receipt is proving a journey to somebody — an employer, a client, a
   * housemate splitting a fare — and a bare number proves nothing.
   *
   * WHAT IS DELIBERATELY NOT IN HERE, because a shared receipt goes to people
   * outside the ride:
   *   • the driver's surname, phone number, photo or exact vehicle plate — a
   *     forwarded receipt must not become a way to find them. First name and
   *     the make/model are enough to identify the ride to the rider;
   *   • pickup and dropoff beyond the first component of each address, so a
   *     receipt shared in a group chat does not publish the rider's house;
   *   • the trip id and any share/tracking token — a live tracking link inside
   *     a receipt is a location feed with no expiry;
   *   • the rider's own name and phone.
   *
   * The receipt NUMBER is the one identifier included, because it is what
   * support asks for and it grants no access on its own.
   */
  const handleShareReceipt = useCallback(() => {
    /**
     * THE PLACE, ON A RECEIPT SOMEBODY ELSE WILL READ.
     *
     * BUGFIX — "on the receipt section of the rider app, when I choose to share
     * it and view the content, it shows that the destination was Home and not
     * the actual street name."
     *
     * This was `split(',')[0]` — the FIRST segment only. That is right for a
     * geocoded address ("Oxford Street, Osu, Accra" → "Oxford Street") and
     * exactly wrong for a saved place, because `placeLabel` composes those as
     * "<your name for it>, <the real address>". So the one segment it kept was
     * the rider's private alias and the one it threw away was the street — a
     * receipt that reads "To: Home" proves nothing to the person it was sent to,
     * which is the entire reason anyone shares one.
     *
     * Two segments, not one. A saved place keeps its alias AND gains its street;
     * a plain address gains its neighbourhood. Still short of the full string,
     * so the privacy note above still holds: this publishes a street, never a
     * house number and a city and a country.
     */
    const firstPart = (s?: string | null) =>
      s
        ? String(s)
            .split(',')
            .slice(0, 2)
            .map((t) => t.trim())
            .filter(Boolean)
            .join(', ') || null
        : null;
    const money = (p?: number | null) => (typeof p === 'number' ? formatGhs(p) : null);

    const when = receiptData?.issuedAt ?? (selectedTrip as any)?.completedAt ?? null;
    const whenText = when
      ? `${dayMonthYear(when)} · ${clockTime(when)}`
      : null;

    const journey =
      selectedTrip?.distanceKm || selectedTrip?.durationMinutes
        ? [
            selectedTrip?.distanceKm ? formatDistance(selectedTrip.distanceKm) : null,
            selectedTrip?.durationMinutes ? formatDuration(selectedTrip.durationMinutes) : null,
          ].filter(Boolean).join(' · ')
        : null;

    // Business profile: the company goes on the receipt the rider shares.
    const biz = useAuthStore.getState().user as any;
    const lines = [
      'EYEGO — TRIP RECEIPT',
      receiptNumber ? `Receipt no.  ${receiptNumber}` : null,
      whenText ? `Date         ${whenText}` : null,
      biz?.businessMode && biz?.businessCompanyName ? `Billed to    ${biz.businessCompanyName}` : null,
      biz?.businessMode && biz?.businessTaxId ? `Tax ID       ${biz.businessTaxId}` : null,
      '',
      `From         ${firstPart(selectedTrip?.origin?.address) ?? 'Pickup'}`,
      `To           ${firstPart(selectedTrip?.destination?.address) ?? 'Destination'}`,
      journey ? `Journey      ${journey}` : null,
      `Vehicle      ${vehicleDisplay}`,
      // First name only — see the note above.
      (selectedTrip as any)?.driver?.name
        ? `Driver       ${String((selectedTrip as any).driver.name).split(' ')[0]}`
        : null,
      fareSeatCount > 1 ? `Seats        ${fareSeatCount}` : null,
      '',
      '--- Fare ---',
      farePerSeat != null && fareSeatCount > 1
        ? `Per seat     ${money(farePerSeat)} × ${fareSeatCount}`
        : money(fareBreakdown?.baseFarePesewas)
          ? `Fare         ${money(fareBreakdown?.baseFarePesewas)}`
          : null,
      (fareBreakdown?.surcharges ?? 0) > 0 ? `Surcharges   ${money(fareBreakdown?.surcharges)}` : null,
      (fareBreakdown?.platformFeePesewas ?? 0) > 0
        ? `Booking fee  ${money(fareBreakdown?.platformFeePesewas)}`
        : null,
      (fareBreakdown?.discount ?? 0) > 0 ? `Discount    -${money(fareBreakdown?.discount)}` : null,
      (fareBreakdown?.tip ?? 0) > 0 ? `Tip          ${money(fareBreakdown?.tip)}` : null,
      `TOTAL        ${money(totalFare) ?? '—'}`,
      (activeBooking as any)?.paymentMethod
        ? `Paid by      ${String((activeBooking as any).paymentMethod).replace(/_/g, ' ').toLowerCase()}`
        : null,
      '',
      'Thank you for riding with EyeGo.',
    ].filter((l) => l !== null);

    Share.share({ message: lines.join('\n'), title: 'EyeGo Receipt' }).catch(() => {});
  }, [receiptNumber, receiptData, totalFare, selectedTrip, fareBreakdown, farePerSeat, fareSeatCount, activeBooking, vehicleDisplay]);

  useEffect(() => { if (!id) goBack(); }, [id, router]);
  if (!id) return null;


  return (
    <SafeAreaView style={styles.safe}>
      {/* Ambient top glow */}
      <View style={[styles.topGlow, { backgroundColor: withOpacity(colors.primary, 0.06) }]} pointerEvents="none" />
      {/* Opened from history: a past receipt gets a way back at the top and
          the edge swipe, not a dead end (run 47210393943 #14). A ride that
          just ended keeps neither: there is no list behind it. */}
      <Stack.Screen options={{ gestureEnabled: isViewOnly }} />
      {isViewOnly && (
        <Pressable
          onPress={() => goBack()}
          hitSlop={12}
          style={{ position: 'absolute', top: insetsTop + 8, left: 16, zIndex: 10, width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surfaceContainerHigh }}
          accessibilityRole="button"
          accessibilityLabel="Back to your trips"
        >
          <Ionicons name="chevron-back" size={22} color={colors.onSurface} />
        </Pressable>
      )}

      <ScrollView
        contentContainerStyle={styles.scroll}
        showsVerticalScrollIndicator={false}
      >
        {/* Checkmark icon */}
        <MotiView
          from={{ opacity: 0, scale: 0.8 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ type: 'spring', ...springs.standard, delay: 100 }}
          style={styles.iconWrap}
        >
          {/* Arrived (Lottie): the disc pops, the tick draws, one ripple. */}
          <LottieMoment name="trip_complete" size={130} color={colors.primary} />
        </MotiView>

        {/* Headline */}
        <MotiView
          from={{ opacity: 0, translateY: 8 }}
          animate={{ opacity: 1, translateY: 0 }}
          transition={{ type: 'spring', ...springs.standard, delay: 200 }}
          style={styles.headlineSection}
        >
          <Text style={styles.headline}>Arrived safely</Text>
        </MotiView>

        {/* Fare card — celebratory hero with premium green glow ring */}
        <MotiView
          from={{ opacity: 0, translateY: 12 }}
          animate={{ opacity: 1, translateY: 0 }}
          transition={{ type: 'spring', ...springs.standard, delay: 300 }}
          style={styles.fareCardWrap}
        >
          <GradientGlowBorder
            colors={PREMIUM_RING_COLORS}
            locations={PREMIUM_RING_LOCATIONS}
            fillColor={colors.surfaceCard}
            borderRadius={radii['2xl']}
            glow
            glowColor={colors.primary}
            style={styles.fareCard}
          >
            <GlassSurface borderRadius={radii['2xl'] - 3} intensity="high" style={styles.glassInset} />
            <View style={styles.fareCardInner}>
          <Text style={styles.fareLabel}>Total fare</Text>
          {/* A shimmer bar rather than a number we do not have yet — see the
              note on `totalFare`. Sized to the glyph box the real amount will
              occupy so the card does not resize when the receipt lands. */}
          {fareIsKnown ? (
            <Text style={styles.fareAmountPesewas}>{formatGhs(totalFare as number)}</Text>
          ) : (
            <View style={styles.fareSkeleton} />
          )}
          {fareSeatCount > 1 && (
            <Text variant="caption" color={colors.onSurfaceVariant}>
              {fareSeatCount} seats{farePerSeat != null ? ` · ${formatGhs(farePerSeat)} each` : ''}
              {(fareBreakdown?.surcharges ?? 0) > 0 ? ` + ${formatGhs(fareBreakdown?.surcharges ?? 0)} surcharges` : ''}
            </Text>
          )}

          {/**
            * ── THE JOURNEY, AS A SPINE ────────────────────────────────────────
            *
            * The addresses were truncated at the first comma, which on a Ghanaian
            * address is often the whole useful part ("Ring Road East, Accra" kept
            * only "Ring Road East" — fine; "Shop 4, Oxford Street" kept "Shop 4").
            * Two lines each, full label, so a receipt names the places it is a
            * receipt for. The rail beside them is what turns two lines of text
            * into a trip that went from one to the other.
            */}
          <View style={styles.spine}>
            <View style={styles.spineRail}>
              <View style={styles.spineDot} />
              <View style={styles.spineLine} />
              <View style={[styles.spineDot, styles.spineDotDest]} />
            </View>
            <View style={styles.spineBody}>
              <View>
                <Text style={styles.spineLabel}>PICKED UP</Text>
                <Text style={styles.spineText} numberOfLines={2}>
                  {selectedTrip?.origin?.address ?? 'Your pickup point'}
                </Text>
              </View>
              <View style={styles.spineDrop}>
                <Text style={styles.spineLabel}>DROPPED OFF</Text>
                <Text style={styles.spineText} numberOfLines={2}>
                  {selectedTrip?.destination?.address ?? 'Your destination'}
                </Text>
              </View>
            </View>
          </View>

          {/**
            * ── THREE FACTS, NOT TWO AND A DASH ────────────────────────────────
            *
            * "DISTANCE / TIME" packed two values into one cell joined by a
            * slash, so when either was missing the cell read as a bare em-dash
            * and the other half vanished with it. Separate cells fail
            * separately: an unknown duration no longer erases a known distance.
            *
            * Each cell also hides itself when it has nothing, so the strip is
            * always full of real numbers rather than padded with placeholders —
            * which is the actual answer to "I can see dashes".
            */}
          <View style={styles.statsStrip}>
            {selectedTrip?.distanceKm ? (
              <Stat label="DISTANCE" value={formatDistance(selectedTrip.distanceKm)} styles={styles} />
            ) : null}
            {selectedTrip?.durationMinutes ? (
              <Stat label="DURATION" value={formatDuration(selectedTrip.durationMinutes)} styles={styles} />
            ) : null}
            <Stat label="VEHICLE" value={vehicleDisplay} styles={styles} accent={colors.primary} />
          </View>

          {/* The lines behind the total. See `fareLines`. */}
          {fareLines.length > 0 && (
            <View style={styles.lines}>
              {fareLines.map((row) => (
                <View key={row.label} style={styles.lineRow}>
                  <Text style={styles.lineLabel}>{row.label}</Text>
                  <Text style={[styles.lineValue, row.accent && { color: colors.primary }]}>
                    {row.value}
                  </Text>
                </View>
              ))}
              <View style={[styles.lineRow, styles.lineTotal]}>
                <Text style={styles.lineTotalLabel}>Total paid</Text>
                <Text style={styles.lineTotalValue}>
                  {/* Fare plus any settled tip — the tip row above is money paid too (run 46902192220 #21). */}
                  {fareIsKnown ? formatGhs((totalFare as number) + (Number(fareBreakdown?.tip) || 0)) : '…'}
                </Text>
              </View>
            </View>
          )}

          {/* Who drove it and how it was settled — the two things a rider looks
              for on a receipt after the amount. Each is omitted rather than
              placeholdered when unknown. */}
          {(selectedTrip?.driver?.name || paymentLabel || completedLabel) && (
            <View style={styles.footRow}>
              {selectedTrip?.driver?.name ? (
                <View style={styles.footItem}>
                  <Ionicons name="person-circle-outline" size={14} color={colors.onSurfaceVariant} />
                  {/* First name only — the same privacy rule as the share text. */}
                  <Text style={styles.footText} numberOfLines={1}>
                    {String(selectedTrip.driver.name).split(' ')[0]}
                  </Text>
                </View>
              ) : null}
              {paymentLabel ? (
                <View style={styles.footItem}>
                  <Ionicons name="card-outline" size={14} color={colors.onSurfaceVariant} />
                  <Text style={styles.footText} numberOfLines={1}>{paymentLabel}</Text>
                </View>
              ) : null}
              {completedLabel ? (
                <View style={styles.footItem}>
                  <Ionicons name="time-outline" size={14} color={colors.onSurfaceVariant} />
                  <Text style={styles.footText} numberOfLines={1}>{completedLabel}</Text>
                </View>
              ) : null}
            </View>
          )}

          {/* Receipt link */}
          {receiptNumber && (
            <Pressable onPress={handleShareReceipt} style={styles.receiptLink} accessibilityRole="button" accessibilityLabel="Share receipt">
              <Ionicons name="receipt-outline" size={13} color={colors.onSurfaceVariant} />
              <Text style={styles.receiptLinkText}>Receipt #{receiptNumber}</Text>
              <Ionicons name="share-outline" size={13} color={colors.primary} />
            </Pressable>
          )}
            </View>
          </GradientGlowBorder>
        </MotiView>

        {/* CTAs */}
        <MotiView
          from={{ opacity: 0, translateY: 10 }}
          animate={{ opacity: 1, translateY: 0 }}
          transition={{ type: 'spring', ...springs.standard, delay: 400 }}
          style={styles.ctaSection}
        >
          {/* Uber's "save this destination" — the rider was just there. */}
          {!isViewOnly && Number.isFinite((snapshot as any)?.dropoff?.lat) && (snapshot as any)?.dropoff?.address ? (
            <SaveDestinationCard
              address={(snapshot as any).dropoff.address}
              lat={(snapshot as any).dropoff.lat}
              lng={(snapshot as any).dropoff.lng}
            />
          ) : null}

          {/*
            RATE, OR SHOW WHAT WAS ALREADY SAID — never both, never a blank form
            over an existing verdict. See `myRating` above.
          */}
          {alreadyRated ? (
            <View style={styles.ratedRow} accessibilityRole="text">
              <View style={styles.ratedStars}>
                {[1, 2, 3, 4, 5].map((n) => (
                  <Ionicons
                    key={n}
                    name={n <= (myRating?.stars ?? 0) ? 'star' : 'star-outline'}
                    size={16}
                    color={n <= (myRating?.stars ?? 0) ? colors.primary : colors.onSurfaceVariant}
                  />
                ))}
              </View>
              <Text style={styles.ratedText}>
                You rated this trip {myRating?.stars} out of 5
              </Text>
            </View>
          ) : (
            <Pressable style={styles.primaryBtn} onPress={handleRateAndTip} accessibilityRole="button" accessibilityLabel="Rate your driver">
              <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8} style={styles.primaryBtnText}>Rate your Trip</Text>
            </Pressable>
          )}

          {/*
            SOMETHING WENT WRONG, OR SOMETHING WAS LEFT BEHIND.

            FEATURE (item 7: "there should be an option to be able to alert if
            they left something in the car or want to report something about the
            trip").

            The report screen existed at `/ride/[id]/dispute` and this — the one
            screen a rider lands on after every completed trip, and the one they
            open from their history when something is wrong — had no route to it
            at all. A rider who left a phone in a car had to know the feature was
            there and go looking for it.
          */}
          {/* BOOK THE RETURN (client 2026-10-29, item 3). The same product the
              other way: where they were dropped is where they start. */}
          {returnHref ? (
            <Pressable style={styles.ghostBtn} onPress={bookReturn} accessibilityRole="button" accessibilityLabel="Book the return trip">
              <Text numberOfLines={1} style={styles.ghostBtnText}>Book the return</Text>
            </Pressable>
          ) : null}

          <Pressable
            style={styles.reportBtn}
            onPress={() => goDeeper(`/ride/${id}/dispute` as Href)}
            accessibilityRole="button"
            accessibilityLabel="Report an issue or something left in the car"
          >
            <Ionicons name="bag-handle-outline" size={15} color={colors.onSurfaceVariant} />
            <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8} style={styles.reportBtnText}>Left something, or something went wrong?</Text>
            <Ionicons name="chevron-forward" size={14} color={colors.onSurfaceVariant} />
          </Pressable>

          {/*
            LEAVING GOES BACK WHERE THEY CAME FROM.

            BUGFIX ("it shouldn't only allow me to go back home — what if I'm on
            the trips page looking for a particular trip? It means I have to go
            to the homepage then back to the trips page to check another one").
            Exactly: this was a hard `replace` to Home for every visitor,
            including the one who arrived from a list they were part-way
            through reading, and a replace destroys the stack that would have
            taken them back to it.

            `viewOnly` is already the discriminator for "opened from history
            rather than just finished" — it is what suppresses the rating funnel
            — so it decides this too. A rider who just finished a ride still
            goes Home, because there is no list behind them.
          */}
          <Pressable
            style={styles.ghostBtn}
            onPress={() => (isViewOnly ? goBack() : goOut('/(tabs)/home'))}
            accessibilityRole="button"
            accessibilityLabel={isViewOnly ? 'Back to your trips' : 'Back to home'}
          >
            <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8} style={styles.ghostBtnText}>{isViewOnly ? 'Back to Trips' : 'Back to Home'}</Text>
          </Pressable>
        </MotiView>
      </ScrollView>
    </SafeAreaView>
  );
}

/**
 * One cell of the stats strip.
 *
 * Local and deliberately dumb: three cells with identical structure line up on
 * the baseline, which three hand-written blocks did not. A cell is only rendered
 * when its caller has a value, so this never has to decide what to print for
 * "unknown" — the answer is that the cell is absent.
 */
function Stat({
  label,
  value,
  styles,
  accent,
}: {
  label: string;
  value: string;
  styles: ReturnType<typeof makeStyles>;
  accent?: string;
}) {
  return (
    <View style={styles.statCell} accessibilityLabel={`${label}: ${value}`}>
      <Text style={styles.statLabel}>{label}</Text>
      <Text style={[styles.statValue, accent ? { color: accent } : null]} numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}

const makeStyles = (colors: Colors) => StyleSheet.create({
  safe: { flex: 1, backgroundColor: 'transparent' },
  topGlow: {
    position: 'absolute',
    top: -200,
    left: -100,
    right: -100,
    height: 500,
    borderRadius: 250,
    zIndex: 0,
  },
  scroll: {
    flexGrow: 1,
    paddingHorizontal: spacing['2xl'],
    paddingTop: spacing['3xl'],
    paddingBottom: spacing['3xl'],
    alignItems: 'center',
    gap: spacing.xl,
  },
  iconWrap: { alignItems: 'center' },
  checkSquare: {
    width: 88,
    height: 88,
    borderRadius: 22,
    backgroundColor: colors.surfaceCard,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: colors.rimLight,
  },
  headlineSection: { alignItems: 'center' },
  headline: {
    fontFamily: fonts.displayBold,
    fontSize: 28,
    lineHeight: 36,
    color: colors.onSurface,
    letterSpacing: -0.5,
    textAlign: 'center',
  },
  fareCardWrap: { width: '100%' },
  fareCard: {
    width: '100%',
    borderRadius: radii['2xl'],
    overflow: 'hidden',
  },
  glassInset: { position: 'absolute', top: 3, left: 3, right: 3, bottom: 3 },
  fareCardInner: {
    padding: spacing.xl,
    gap: spacing.md,
  },
  fareLabel: {
    fontFamily: fonts.medium,
    fontSize: fontSizes.bodySmall,
    lineHeight: Math.round(fontSizes.bodySmall * 1.3),
    color: colors.onSurfaceVariant,
    textAlign: 'center',
    letterSpacing: 0.3,
  },
  fareAmountPesewas: {
    fontFamily: fonts.displayBold,
    fontSize: 40,
    lineHeight: 48,
    color: colors.onSurface,
    textAlign: 'center',
    letterSpacing: -1,
    marginBottom: spacing.sm,
  },
  /**
   * Placeholder for the fare while the receipt is still in flight. Matched to
   * `fareAmountPesewas`'s line box (48) and bottom margin so the card is exactly
   * the same height before and after the number arrives — a skeleton that
   * reflows on resolve is its own kind of flicker.
   */
  fareSkeleton: {
    height: 48,
    width: '55%',
    alignSelf: 'center',
    borderRadius: radii.md,
    backgroundColor: colors.surfaceVariant,
    opacity: 0.5,
    marginBottom: spacing.sm,
  },
  /** The journey rail. Aligned to the first line of text, not to the block. */
  spine: { flexDirection: 'row', gap: spacing.md, marginTop: spacing.xs },
  spineRail: { width: 12, alignItems: 'center', paddingTop: 18 },
  spineDot: { width: 9, height: 9, borderRadius: 5, backgroundColor: colors.primary },
  spineDotDest: {
    backgroundColor: 'transparent',
    borderWidth: 2,
    borderColor: colors.onSurface,
  },
  spineLine: {
    width: 1.5,
    flex: 1,
    minHeight: 28,
    marginVertical: 5,
    borderRadius: 1,
    backgroundColor: colors.rimLight,
  },
  spineBody: { flex: 1 },
  spineDrop: { marginTop: spacing.base },
  spineLabel: {
    fontFamily: fonts.medium,
    fontSize: 9.5,
    lineHeight: 13,
    letterSpacing: 1,
    color: colors.onSurfaceVariant,
  },
  spineText: {
    fontFamily: fonts.semiBold,
    fontSize: fontSizes.bodyMedium,
    lineHeight: Math.round(fontSizes.bodyMedium * 1.35),
    color: colors.onSurface,
    marginTop: 2,
  },

  /** The stats strip — an inset tray, one radius step in from the card. */
  statsStrip: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.md,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.base,
    borderRadius: radii.lg,
    backgroundColor: colors.surfaceContainerHigh,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.rimLightSubtle,
    marginTop: spacing.xs,
  },
  statCell: { flex: 1, gap: 3 },
  statLabel: {
    fontFamily: fonts.medium,
    fontSize: 9.5,
    lineHeight: 13,
    color: colors.onSurfaceVariant,
    letterSpacing: 0.9,
  },
  statValue: {
    fontFamily: fonts.semiBold,
    fontSize: fontSizes.bodyMedium,
    lineHeight: Math.round(fontSizes.bodyMedium * 1.3),
    color: colors.onSurface,
    // Figures must not shift width between renders as the receipt resolves.
    fontVariant: ['tabular-nums'],
  },

  /** The itemisation. Rows, then a ruled total. */
  lines: { gap: spacing.sm, marginTop: spacing.xs },
  lineRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.md },
  lineLabel: {
    fontFamily: fonts.regular,
    fontSize: fontSizes.bodySmall,
    lineHeight: Math.round(fontSizes.bodySmall * 1.35),
    color: colors.onSurfaceVariant,
    flexShrink: 1,
  },
  lineValue: {
    fontFamily: fonts.medium,
    fontSize: fontSizes.bodySmall,
    lineHeight: Math.round(fontSizes.bodySmall * 1.35),
    color: colors.onSurface,
    fontVariant: ['tabular-nums'],
  },
  lineTotal: {
    marginTop: spacing.xs,
    paddingTop: spacing.md,
    borderTopWidth: 1,
    borderTopColor: colors.rimLightSubtle,
  },
  lineTotalLabel: {
    fontFamily: fonts.semiBold,
    fontSize: fontSizes.bodyMedium,
    lineHeight: Math.round(fontSizes.bodyMedium * 1.3),
    color: colors.onSurface,
  },
  lineTotalValue: {
    fontFamily: fonts.displayBold,
    fontSize: fontSizes.titleSmall,
    lineHeight: Math.round(fontSizes.titleSmall * 1.25),
    color: colors.onSurface,
    letterSpacing: -0.3,
    fontVariant: ['tabular-nums'],
  },

  /** Driver, payment, time — quiet metadata, wrapping rather than truncating. */
  footRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing.md,
    marginTop: spacing.xs,
  },
  footItem: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  footText: {
    fontFamily: fonts.regular,
    fontSize: fontSizes.caption,
    lineHeight: 16,
    color: colors.onSurfaceVariant,
  },
  receiptLink: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingTop: spacing.md,
    marginTop: spacing.xs,
    borderTopWidth: 1,
    borderTopColor: colors.rimLightSubtle,
  },
  receiptLinkText: {
    fontFamily: fonts.medium,
    fontSize: fontSizes.bodySmall,
    lineHeight: Math.round(fontSizes.bodySmall * 1.3),
    color: colors.onSurfaceVariant,
    flex: 1,
  },
  ctaSection: { width: '100%', gap: spacing.md },
  primaryBtn: {
    height: 56,
    borderRadius: radii.full,
    backgroundColor: colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryBtnText: {
    fontFamily: fonts.semiBold,
    fontSize: fontSizes.bodyLarge,
    lineHeight: fontSizes.bodyLarge * 1.3,
    color: colors.onPrimary,
    letterSpacing: 0.2,
  },
  /** The rating already given — a statement, not a control. See the render. */
  ratedRow: {
    height: 56,
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: withOpacity(colors.primary, 0.35),
    backgroundColor: withOpacity(colors.primary, 0.08),
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.md,
  },
  ratedStars: { flexDirection: 'row', gap: 2 },
  ratedText: {
    fontFamily: fonts.semiBold,
    fontSize: fontSizes.bodyMedium,
    color: colors.onSurface,
  },
  /** Quieter than the CTAs above it: needed rarely, findable always. */
  reportBtn: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.base,
    borderRadius: radii.full,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.rimLight,
  },
  reportBtnText: {
    fontFamily: fonts.medium,
    fontSize: fontSizes.bodySmall,
    color: colors.onSurfaceVariant,
  },
  ghostBtn: {
    height: 56,
    borderRadius: radii.full,
    borderWidth: 1.5,
    borderColor: colors.rimLight,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ghostBtnText: {
    fontFamily: fonts.semiBold,
    fontSize: fontSizes.bodyLarge,
    lineHeight: fontSizes.bodyLarge * 1.3,
    color: colors.onSurface,
    letterSpacing: 0.2,
  },
});
