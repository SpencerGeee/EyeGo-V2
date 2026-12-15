import React, { useCallback, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { driverApi } from '@eyego/api';
import { View, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { fonts, fontSizes, spacing, radii } from '@eyego/config';
import { formatGhs, clockTime } from '@eyego/utils';
import {
  Text,
  Pressable,
  SheetContent,
  SheetSections,
  SwipeToConfirm,
  GlassSurface,
  RollingDigits,
  WaitingMeter,
  Avatar,
  callNumber,
  goDeeper,
  notify,
} from '@eyego/ui';
import { useColors, type DriverColors } from '../../utils/useColors';
import { useTripStops, type StopPassenger } from '../trip/useTripStops';
import { openExternalNavigation } from '../../utils/externalNav';
import { useTripAdvance } from './useTripAdvance';
import { usePlatformConfig } from '../../hooks/usePlatformConfig';
import { RiderAsks } from '../RiderAsks';
import { useTripCall } from '../../hooks/useTripCall';
import type { DriverStage } from './driverStage';

/**
 * THE DRIVING STAGES, AS SHEET BODIES — in the rider's tracking language.
 *
 * "The rider app tracking page is really cool. Adopt that design language for
 * the driver app so it's similar — the glow borders, the font, the placements."
 *
 * This publishes into the same `MapSheetHost` the rider's TrackingStage
 * publishes into, over the same never-unmounting map, with the same detents
 * and the same chrome table — and now the same VOCABULARY: a headline with the
 * ETA rolling in a badge beside it, the journey as a glass card with a dot,
 * a connector and a pin, the people as ringed rows, the money as a ringed row,
 * and a row of quiet actions. The two apps are the same surface with
 * different content, which is what the report asked for.
 *
 * ── WHAT LIVES HERE AND WHAT STAYS A SCREEN ─────────────────────────────────
 * The sheet carries the FLOW: where the next stop is, who is on board, and the
 * one action that moves the trip forward. That is what a driver reads at a
 * junction, and it is all Uber puts in front of one.
 *
 * The detailed work — the full roster, PIN boarding, adding an offline
 * passenger, seat management — stays on `(trip)/active/[id]`, reached from
 * "Manage". Those are two-handed, stopped-vehicle tasks that want a full
 * screen, and that screen no longer carries a map of its own to fight with.
 */

export interface TripStagesProps {
  stage: DriverStage;
  trip: any | null;
  /** Live leg ETA from the surface map — see DriverTripMap's `onEta`. */
  eta?: { leg: 'toPickup' | 'toDropoff'; minutes: number; distanceKm: number | null } | null;
  /** Opens the full manage screen for roster / PIN / seat work. */
  onManage?: () => void;
  /**
   * Tap a passenger. When set, the WHOLE roster is listed (one row per
   * person — see `groupParties`) rather than the first two, because this sheet
   * is the manage surface too: drag it up and the work is there.
   */
  onPassenger?: (p: StopPassenger) => void;
  /** The trip screen pins its own swipe (it carries the boarding run). */
  hideAdvance?: boolean;
  /** Manage content under the summary — revealed by dragging the sheet up. */
  children?: React.ReactNode;
  /** Space kept clear at the bottom for a pinned action bar. */
  bottomInset?: number;
  /** Waiting fee accrued so far: part of the fare and of the cash to take. */
  waitFeePesewas?: number;
  /** Replaces the default "current stop" hand-off (the trip screen offers both legs). */
  onNavigate?: () => void;
  /** Unread chat messages — shown on the Chat action. */
  chatBadge?: number;
  /** Bump to snap the sheet to full with `children` (Manage trip) in view. */
  revealKey?: number;
}

export function TripStages({
  stage,
  trip,
  eta,
  onManage,
  onPassenger,
  hideAdvance = false,
  children,
  bottomInset = 0,
  waitFeePesewas = 0,
  onNavigate,
  chatBadge = 0,
  revealKey,
}: TripStagesProps) {
  const colors = useColors();
  const styles = useMemo(() => makeStyles(colors), [colors]);

  /**
   * Every hook runs before any early return — the exact rule the manage
   * screen broke when it called `useTripStops` below its loading guard.
   * `scripts/e2e/conditional-hooks.mjs` enforces it.
   */
  const { stops, currentIndex, passengers, seatsTotal, seatsTaken } = useTripStops(trip);
  const underMinimumAck = useRef(false);
  const { advance, label, busy, canAdvance } = useTripAdvance({
    tripId: trip?.id ?? '',
    status: trip?.status,
    underMinimumAck,
  });

  const handleNavigate = useCallback(() => {
    const stop = stops[currentIndex] ?? stops.find((s) => s.state !== 'DONE') ?? null;
    if (!stop) return;
    void openExternalNavigation(
      { lat: stop.lat, lng: stop.lng, name: stop.title ?? null, address: stop.address ?? null } as any,
      { origin: null },
    );
  }, [stops, currentIndex]);

  const isDriving = stage === 'enroute' || stage === 'arrived' || stage === 'intrip';
  const platform = usePlatformConfig();
  // Stops the rider added mid-trip: `dropoff` is where we go NOW, these come after.
  const onward: { address?: string | null }[] = Array.isArray((trip as { onwardStops?: unknown })?.onwardStops)
    ? ((trip as { onwardStops: { address?: string | null }[] }).onwardStops)
    : [];
  const qc = useQueryClient();
  const [stopBusy, setStopBusy] = useState(false);
  const nextStop = async () => {
    if (!trip?.id || stopBusy) return;
    setStopBusy(true);
    try {
      await driverApi.nextStop(trip.id);
      qc.invalidateQueries({ queryKey: ['driver', 'trip', 'active', trip.id] });
    } catch (err: any) {
      notify('Could not move to the next stop', err?.response?.data?.message ?? 'Please try again.');
    } finally {
      setStopBusy(false);
    }
  };
  const isHailed = (trip as { isOnDemand?: boolean })?.isOnDemand === true || !(trip as { routeId?: string | null })?.routeId;
  if (!isDriving || !trip) return null;

  const status = String(trip.status ?? '').toUpperCase();
  const waitingToDepart = ['SCHEDULED', 'FILLING', 'CONFIRMED'].includes(status);
  const pickupStop = stops.find((s) => s.kind === 'PICKUP') ?? null;
  const dropStop = stops.find((s) => s.kind === 'DROP') ?? null;

  // ETA is shown ONLY for the leg it describes — the same rule the rider's
  // stages keep. A drop-off ETA on the way to the pickup is the ride's length,
  // not the driver's next arrival.
  const legWanted: 'toPickup' | 'toDropoff' = stage === 'intrip' ? 'toDropoff' : 'toPickup';
  const minutes = eta && eta.leg === legWanted && stage !== 'arrived' && !waitingToDepart ? eta.minutes : null;

  const departsAt = (() => {
    const raw = trip.departureTime ?? trip.scheduledAt ?? null;
    if (!raw) return null;
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? null : clockTime(d);
  })();

  const headline =
    stage === 'intrip'
      ? { title: minutes != null ? 'Arriving in' : 'On the way', sub: dropStop?.title ?? 'Your destination' }
      : stage === 'arrived'
        ? {
            title: 'At the pickup',
            sub: seatsTaken
              ? `Boarding ${seatsTaken} passenger${seatsTaken === 1 ? '' : 's'}`
              : 'Waiting for your passenger',
          }
        : waitingToDepart
          ? {
              title: 'Waiting to depart',
              sub: `${seatsTaken} of ${seatsTotal} seats filled${departsAt ? ` · departs ${departsAt}` : ''}`,
            }
          : { title: minutes != null ? 'Pickup in' : 'Heading to pickup', sub: pickupStop?.title ?? 'Pickup point' };

  // The money on the sheet is what this trip pays in fares; the split is on
  // the receipt. Summed from the live bookings the roster already projects.
  const withWaitFee = (n: number) => (n > 0 ? n + waitFeePesewas : 0);
  const farePesewas = withWaitFee(passengers.reduce((n, p) => n + (p.farePesewas ?? 0), 0));
  const cashOwed = withWaitFee(passengers.reduce((n, p) => n + (p.owesPesewas ?? 0), 0));
  const shownPassengers = onPassenger ? passengers : passengers.slice(0, 2);
  const morePassengers = passengers.length - shownPassengers.length;

  /**
   * THE SAME SHEET AS THE RIDER'S (device recording 2026-10-30: "when you're
   * scrolling on that card it can swipe down but at some point it enlarges the
   * card — it's not as stable as the rider trip card").
   *
   * This published a plain body, so the host gave it the old MorphSheet: a
   * scroll view inside a draggable panel with a scroll/drag handoff, which is
   * what grew the card mid-scroll. Publishing SheetSections puts it on the
   * rider's SnapSheet — three measured detents that track the finger, and a
   * scroll that only exists at full:
   *   peek — what is happening now
   *   half — the journey, the people, the money, Navigate / Chat
   *   full — Manage trip
   */
  const peek = (
      <View style={styles.body}>
        <View style={styles.headline}>
          <View style={{ flex: 1 }}>
            <Text style={styles.title}>{headline.title}</Text>
            <Text variant="bodySmall" color={colors.onSurfaceVariant} numberOfLines={1}>
              {/* Who you are fetching, on the collapsed card (run 46750844551 #15). */}
              {isHailed && passengers[0]?.name ? `${passengers[0].name} · ${headline.sub}` : headline.sub}
            </Text>
            {/* Waiting at a hailed pickup is paid — show the clock it runs on. */}
            {stage === 'arrived' && isHailed && (
              <WaitingMeter
                who="driver"
                arrivedAt={(trip as { arrivedAt?: string | null })?.arrivedAt ?? null}
                freeMinutes={platform.waitFreeMinutes}
                perMinPesewas={platform.tiers[((trip as { tier?: string })?.tier ?? 'ECO') as 'ECO']?.waitPerMinPesewas ?? 0}
                capPesewas={platform.waitFeeCapPesewas}
              />
            )}
          </View>
          {minutes != null ? (
            <View style={styles.etaBadge}>
              <RollingDigits
                text={String(minutes)}
                value={minutes}
                fontSize={fontSizes.headlineSmall}
                color={colors.onPrimary}
                fontFamily={fonts.displayBold}
              />
              <Text variant="caption" color={colors.onPrimary}>min</Text>
            </View>
          ) : null}
          {/* On the collapsed card, not only in the actions below the fold:
              the driver never found a way to navigate (run 47116823743 #4). */}
          {isDriving ? (
            <Pressable
              onPress={onNavigate ?? handleNavigate}
              hitSlop={8}
              style={[styles.etaBadge, { marginLeft: spacing.sm, backgroundColor: colors.surfaceContainerHigh }]}
              accessibilityRole="button"
              accessibilityLabel={stage === 'intrip' ? 'Navigate to the drop-off' : 'Navigate to the pickup'}
            >
              <Ionicons name="navigate" size={22} color={colors.primary} />
              <Text variant="caption" color={colors.onSurface}>Go</Text>
            </Pressable>
          ) : null}
        </View>

        {/* Unread chat on the default driving view, not only behind Show more (run 46750844551 #14). */}
        {chatBadge > 0 ? (
          <Pressable
            onPress={() => goDeeper({ pathname: '/(trip)/chat/[id]', params: { id: trip.id } } as never)}
            accessibilityRole="button"
            accessibilityLabel={`${chatBadge} new message${chatBadge === 1 ? '' : 's'}. Open chat`}
            style={[styles.moreRow, { backgroundColor: colors.primary, borderRadius: radii.xl, paddingHorizontal: spacing.md }]}
          >
            <Ionicons name="chatbubble-ellipses" size={16} color={colors.onPrimary} />
            <Text variant="bodySmall" color={colors.onPrimary} style={{ flex: 1 }}>
              {chatBadge} new message{chatBadge === 1 ? '' : 's'} · Reply
            </Text>
          </Pressable>
        ) : null}

        {/* What the rider asked — the gate, the quiet ride — while there is a pickup to make. */}
        {(stage === 'enroute' || stage === 'arrived') && isHailed && (
          <RiderAsks note={(trip as any)?.bookings?.[0]?.pickupNote} prefs={(trip as any)?.bookings?.[0]?.ridePrefs} />
        )}
        {canAdvance && label && !hideAdvance ? (
          <SwipeToConfirm
            key={status}
            label={label}
            loadingLabel="Updating…"
            onConfirm={advance}
            loading={busy}
            color={colors.primary}
            onColor={colors.onPrimary ?? '#0A0D14'}
            trackColor={colors.surfaceContainer}
            borderColor={colors.outline}
          />
        ) : null}
      </View>
  );

  const half = (
      <View style={styles.body}>
        {/* The journey, both ends of it — the rider's dot → connector → pin. */}
        <View style={styles.journey}>
          <View style={styles.journeyTimeline}>
            <View
              style={[
                styles.journeyDot,
                { backgroundColor: stage === 'intrip' ? colors.statusSuccess : colors.onSurfaceVariant },
              ]}
            />
            <View style={[styles.journeyConnector, { backgroundColor: colors.outline }]} />
            <Ionicons name="location" size={12} color={colors.primary} />
          </View>
          <View style={styles.journeyText}>
            <View style={styles.journeyRow}>
              <Text style={styles.journeyLabel}>Pickup</Text>
              <Text style={styles.journeyValue} numberOfLines={1}>{pickupStop?.title ?? 'Pickup point'}</Text>
            </View>
            <View style={styles.journeyRow}>
              <Text style={styles.journeyLabel}>Drop-off</Text>
              <Text style={styles.journeyValue} numberOfLines={1}>{dropStop?.title ?? 'Destination'}</Text>
            </View>
          </View>
        </View>

        {shownPassengers.map((p) => (
          <PassengerRow
            key={p.bookingId}
            passenger={p}
            tripId={trip.id}
            colors={colors}
            styles={styles}
            onPress={onPassenger ? () => onPassenger(p) : undefined}
          />
        ))}
        {morePassengers > 0 && onManage ? (
          <Pressable onPress={onManage} accessibilityRole="button" style={styles.moreRow}>
            <Text variant="bodySmall" color={colors.onSurfaceVariant}>
              +{morePassengers} more passenger{morePassengers === 1 ? '' : 's'} · Manage
            </Text>
            <Ionicons name="chevron-forward" size={14} color={colors.onSurfaceVariant} />
          </Pressable>
        ) : null}

        {farePesewas > 0 ? (
          <View style={[styles.fareRow, { backgroundColor: colors.surfaceContainerHigh, borderRadius: radii.xl }]}>
            <Text variant="bodySmall" color={colors.onSurfaceVariant}>Trip fare</Text>
            <Text style={styles.fareValue}>{formatGhs(farePesewas)}</Text>
            {seatsTaken > 1 ? (
              <Text variant="caption" color={colors.onSurfaceVariant}>· {seatsTaken} seats</Text>
            ) : null}
            {cashOwed > 0 ? (
              <Text variant="caption" color={colors.statusWarning}>· {formatGhs(cashOwed)} cash to collect</Text>
            ) : null}
          </View>
        ) : null}

        {/* A stop the rider added: drop them here, then carry on. */}
        {stage === 'intrip' && onward.length > 0 ? (
          <View style={{ gap: spacing.sm }}>
            <Text variant="bodySmall" color={colors.onSurfaceVariant} numberOfLines={2}>
              Stop on the way · then {onward.map((s) => s.address ?? 'pinned place').join(' → ')}
            </Text>
            <Pressable
              onPress={nextStop}
              disabled={stopBusy}
              style={[styles.stopBtn, { backgroundColor: colors.primary, opacity: stopBusy ? 0.6 : 1 }]}
              accessibilityRole="button"
              accessibilityLabel="At the stop — continue to the next place"
            >
              <Ionicons name="play-forward" size={18} color={colors.onPrimary} />
              <Text style={[styles.actionLabel, { color: colors.onPrimary }]}>{stopBusy ? 'Updating…' : 'At the stop — continue'}</Text>
            </Pressable>
          </View>
        ) : null}

        <View style={styles.actions}>
          <Action icon="navigate-outline" label="Navigate" onPress={onNavigate ?? handleNavigate} colors={colors} styles={styles} />
          <Action
            icon="chatbubble-outline"
            label="Chat"
            onPress={() => goDeeper({ pathname: '/(trip)/chat/[id]', params: { id: trip.id } } as never)}
            badge={chatBadge}
            colors={colors}
            styles={styles}
          />
          {onManage ? (
            <Action icon="people-outline" label="Manage" onPress={onManage} colors={colors} styles={styles} />
          ) : null}
        </View>
      </View>
  );

  return (
    <SheetContent stage={stage}>
      <SheetSections
        peek={peek}
        half={half}
        // The pinned action bar (when the screen draws one) sits over the
        // sheet's bottom; a footer of its height keeps every detent above it.
        // The footer already adds its 10 pt top pad and the home-indicator
        // inset, so the spacer is only what is left of the bar's height.
        // The whole bar height plus a margin: subtracting the safe area left
        // "Manage trip" / "Scan to pay" under the slider (run 47968181986 #6).
        footer={bottomInset > 0 ? <View style={{ height: bottomInset + 24 }} /> : undefined}
        revealKey={revealKey}
      >
        {children ? <View style={styles.body}>{children}</View> : undefined}
      </SheetSections>
    </SheetContent>
  );
}

function PassengerRow({
  passenger: p,
  tripId,
  colors,
  styles,
  onPress,
}: {
  passenger: StopPassenger;
  tripId: string;
  colors: DriverColors;
  styles: ReturnType<typeof makeStyles>;
  onPress?: () => void;
}) {
  // Masked through EyeGo's number when the server has it on — see useTripCall.
  const tripCall = useTripCall();
  const seatsLabel =
    p.seats.length > 1 ? `Seats ${p.seats.join(', ')}` : p.seatNumber != null ? `Seat ${p.seatNumber}` : null;
  return (
    <View style={[styles.passengerRow, { backgroundColor: colors.surfaceContainerHigh, borderRadius: radii.xl }]}>
      <Pressable
        onPress={onPress}
        disabled={!onPress}
        accessibilityRole={onPress ? 'button' : undefined}
        accessibilityLabel={onPress ? `${p.name}, ${seatsLabel ?? ''}. Open passenger` : undefined}
        style={styles.passengerTap}
      >
        <View>
          <Avatar name={p.name} size={36} />
          {p.boarded ? (
            <View style={[styles.boardedTick, { backgroundColor: colors.statusSuccess, borderColor: colors.surfaceContainerHigh }]}>
              <Ionicons name="checkmark" size={10} color="#fff" />
            </View>
          ) : null}
        </View>
        <View style={{ flex: 1 }}>
          <View style={styles.nameRow}>
            <Text variant="bodySmall" numberOfLines={1} style={{ flexShrink: 1 }}>{p.name}</Text>
            {p.paysForGroup ? (
              <View style={[styles.partyTag, { backgroundColor: colors.primary + '1F', borderColor: colors.primary + '44' }]}>
                <Text style={[styles.partyTagText, { color: colors.primary }]}>PAYING FOR {p.seatCount}</Text>
              </View>
            ) : null}
          </View>
          <Text variant="caption" color={colors.onSurfaceVariant} numberOfLines={1}>
            {[
              seatsLabel,
              p.boarded ? 'On board' : p.noShow ? 'No-show' : p.paid ? 'Paid' : p.owesPesewas ? 'Pays cash' : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </Text>
        </View>
      </Pressable>
      {p.phone || p.callable ? (
        <Pressable
          onPress={() => void tripCall({ tripId, bookingId: p.bookingId, phone: p.phone, name: p.name })}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={`Call ${p.name}`}
          style={styles.iconBtn}
        >
          <Ionicons name="call-outline" size={17} color={colors.onSurface} />
        </Pressable>
      ) : null}
      <Pressable
        onPress={() => goDeeper({ pathname: '/(trip)/chat/[id]', params: { id: tripId } } as never)}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel={`Message ${p.name}`}
        style={styles.iconBtn}
      >
        <Ionicons name="chatbubble-outline" size={17} color={colors.onSurface} />
      </Pressable>
    </View>
  );
}

function Action({
  icon,
  label,
  onPress,
  badge = 0,
  colors,
  styles,
}: {
  icon: keyof typeof Ionicons.glyphMap;
  label: string;
  onPress: () => void;
  badge?: number;
  colors: DriverColors;
  styles: ReturnType<typeof makeStyles>;
}) {
  return (
    <Pressable onPress={onPress} style={styles.action} accessibilityRole="button" accessibilityLabel={label}>
      {/* Uber's sheet actions: a round icon over its word, no outlined tile. */}
      <View style={styles.actionIcon}>
        <Ionicons name={icon} size={22} color={colors.onSurface} />
      </View>
      <Text style={[styles.actionLabel, { color: colors.onSurface }]}>{label}</Text>
      {badge > 0 ? (
        <View style={[styles.actionBadge, { backgroundColor: colors.primary, position: 'absolute', top: 0, right: '28%' }]}>
          <Text style={[styles.actionBadgeText, { color: colors.onPrimary ?? '#0A0D14' }]}>{badge > 9 ? '9+' : badge}</Text>
        </View>
      ) : null}
    </Pressable>
  );
}

const makeStyles = (colors: DriverColors) =>
  StyleSheet.create({
    body: { gap: spacing.lg, paddingTop: 2 },
    actionBadge: {
      minWidth: 18,
      height: 18,
      borderRadius: 9,
      paddingHorizontal: 5,
      alignItems: 'center',
      justifyContent: 'center',
    },
    actionBadgeText: { fontFamily: fonts.semiBold, fontSize: 10, lineHeight: 12 },
    headline: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
    title: {
      fontFamily: fonts.displayBold,
      fontSize: fontSizes.headlineSmall,
      lineHeight: Math.round(fontSizes.headlineSmall * 1.2),
      color: colors.onSurface,
      letterSpacing: -0.4,
    },
    etaBadge: {
      alignItems: 'center',
      justifyContent: 'center',
      minWidth: 64,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radii.lg,
      backgroundColor: colors.primary,
    },
    // Uber's trip rows (2026-10-30): no box, reading-size type, a rule above.
    journey: {
      flexDirection: 'row',
      gap: spacing.base,
      paddingTop: spacing.sm,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.outline,
    },
    journeyTimeline: { alignItems: 'center', paddingTop: 20, width: 12 },
    journeyDot: { width: 10, height: 10, borderRadius: 5 },
    journeyConnector: { width: 2, height: 40, marginVertical: 3 },
    journeyText: { flex: 1 },
    journeyRow: { minHeight: 56, justifyContent: 'center', gap: 2 },
    journeyLabel: {
      fontFamily: fonts.regular,
      fontSize: fontSizes.bodySmall,
      lineHeight: 17,
      color: colors.onSurfaceVariant,
    },
    journeyValue: { fontFamily: fonts.medium, fontSize: fontSizes.bodyLarge, lineHeight: 22, color: colors.onSurface },
    passengerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.md,
    },
    passengerTap: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: spacing.md, minHeight: 40 },
    boardedTick: {
      position: 'absolute',
      right: -2,
      bottom: -2,
      width: 16,
      height: 16,
      borderRadius: 8,
      borderWidth: 2,
      alignItems: 'center',
      justifyContent: 'center',
    },
    nameRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    partyTag: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 6, borderWidth: StyleSheet.hairlineWidth },
    partyTagText: { fontFamily: fonts.bold, fontSize: 9, letterSpacing: 0.6 },
    moreRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      minHeight: 44,
      paddingHorizontal: spacing.md,
    },
    iconBtn: {
      width: 36,
      height: 36,
      borderRadius: 18,
      alignItems: 'center',
      justifyContent: 'center',
      borderWidth: 1,
      borderColor: colors.outlineVariant,
    },
    fareRow: {
      flexDirection: 'row',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: spacing.sm,
      paddingHorizontal: spacing.base,
      paddingVertical: spacing.base,
    },
    fareValue: { fontFamily: fonts.displayBold, fontSize: fontSizes.titleMedium, color: colors.onSurface },
    actions: { flexDirection: 'row', gap: spacing.md, paddingVertical: spacing.sm },
    action: { flex: 1, alignItems: 'center', gap: spacing.sm },
    actionIcon: {
      width: 56,
      height: 56,
      borderRadius: 28,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.surfaceContainerHigh,
    },
    stopBtn: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.sm,
      minHeight: 44,
      paddingVertical: spacing.md,
      borderRadius: radii.lg,
      borderWidth: 1,
      borderColor: colors.outlineVariant,
      backgroundColor: colors.surfaceContainer,
    },
    actionLabel: { fontFamily: fonts.medium, fontSize: fontSizes.bodySmall, lineHeight: 18 },
  });
