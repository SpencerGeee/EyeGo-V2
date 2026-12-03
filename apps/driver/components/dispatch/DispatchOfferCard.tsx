import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  Easing,
  cancelAnimation,
  runOnJS,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { LinearGradient } from 'expo-linear-gradient';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useQuery } from '@tanstack/react-query';
import { driverApi } from '@eyego/api';
import { formatGhs } from '@eyego/utils';
import { fonts, fontSizes, spacing, radii, springs } from '@eyego/config';
/**
 * `Pressable` FROM @eyego/ui, NEVER FROM react-native.
 *
 * BUGFIX ("the Pass button on the dispatch offer page does nothing and it's
 * not styled correctly").
 *
 * Both halves, one import. This file wrote the button in the idiomatic RN form
 * — `style={({ pressed }) => [...]}` — against React Native's own Pressable,
 * and NativeWind's css-interop (registered app-wide) re-registers that
 * component and drops a FUNCTION style on the floor. A function inside a style
 * array is not a style, so the control lost every declaration it owned:
 * `minHeight: 46`, `minWidth: 176`, `alignSelf`, the border, the radius. What
 * was left was a bare text node with a transparent border — invisible as a
 * button, and roughly 16 pt tall, so most taps aimed at it missed. "Does
 * nothing and isn't styled" is one bug, and this is it.
 *
 * The UI package's Pressable resolves the function against its own pressed
 * state before handing an object to Reanimated, which is why it is the only
 * one in this codebase that may be used with a function style.
 */
import {
  Text,
  GlassSurface,
  SwipeToConfirm,
  GradientGlowBorder,
  getTierTheme,
  Pressable,
  sheetContentLayout,
  rowLayout,
  contentEnter,
  contentExit,
  SnapSheet,
} from '@eyego/ui';
import type { Coord } from '@eyego/maps';
import Svg, { Rect } from 'react-native-svg';
import { useAnimatedProps } from 'react-native-reanimated';

import { RiderAsks } from '../RiderAsks';
import { useColors, type DriverColors } from '../../utils/useColors';
import { DispatchMiniMap } from './DispatchMiniMap';
import { CountdownRing } from './CountdownRing';

/**
 * ONE OFFER, ONE CARD — used by the takeover sheet AND the dispatch screen.
 *
 * There were two offer surfaces in this app with nothing in common but the verb:
 * `DispatchOfferSheet` (the modal that fires when the cascade reaches you) and
 * `(trip)/dispatch/[id]` (what the Alerts → Dispatch list opens). They had
 * different countdowns, different copy, different accept buttons and different
 * ideas of what an offer even is — the screen read the ride out of NAVIGATION
 * PARAMS, which is why opening one from the list showed two blank lines where
 * the pickup and destination should be: the list passes no params.
 *
 * This is the single rendering of "here is a ride, take it or don't". Both
 * surfaces hand it the same shape and differ only in their chrome.
 *
 * ── THE URGENCY LADDER ─────────────────────────────────────────────────────
 * Calm (accent) → amber under ten seconds → red under five, applied to the
 * ring, the digits and the swipe track together so the whole card shifts at
 * once. Haptics escalate on the same boundaries and are fired here rather than
 * by each caller, which is how the sheet ended up buzzing on a schedule the
 * screen did not.
 */

export interface DispatchOfferView {
  tripId: string;
  pickupAddress?: string | null;
  dropoffAddress?: string | null;
  /** Coarse direction of travel, sent when the exact drop-off is withheld. */
  dropoffBearing?: string | null;
  /** The drop-off's neighbourhood only — the street is withheld until boarding. */
  dropoffArea?: string | null;
  /** Road km to the pickup, when the server has routed it (else straight line). */
  pickupRoadKm?: number | null;
  /** Straight-line km to the drop-off, rounded to a half km by the server. */
  dropoffDistanceKm?: number | null;
  /** Road km of the ride itself and its estimated minutes — no address. */
  tripKm?: number | null;
  tripMinutes?: number | null;
  pickup?: Coord | null;
  dropoff?: Coord | null;
  /** The road from the driver to the pickup — see `DispatchOffer.geometry`. */
  geometry?: Coord[] | null;
  /** What the driver nets. The number the decision is actually made on. */
  driverEarningsPesewas?: number | null;
  farePesewas?: number | null;
  tier?: string | null;
  /** Road seconds from the driver to the pickup, when the server ranked it. */
  etaSeconds?: number | null;
  /** Server-time deadline. Null for an offer with no private hold (a reassignment). */
  expiresAtServerMs?: number | null;
  /** "3 of 8" — how deep into the cascade this offer is. */
  attempt?: number | null;
  totalCandidates?: number | null;
  /** DISPATCH · REQUEST · REASSIGNMENT — decides the headline and the rules line. */
  kind?: 'DISPATCH' | 'REQUEST' | 'REASSIGNMENT' | string | null;
  /**
   * WHAT THIS RIDE TAKES OUT OF THE WALLET BEFORE IT PAYS ANYTHING IN.
   *
   * A CASH seat's commission is debited at BOARDING, so a short driver used to
   * find out at the pickup with the passenger standing there ("I accepted a
   * trip and got to the pickup point, but when I tried to mark the passenger as
   * boarded, THAT is when I got insufficient funds"). Zero for card/MoMo.
   * Computed by the server in `dispatch-cascade.cashFloatPesewas`.
   */
  walletRequiredPesewas?: number | null;
  /** The rider's note for the driver and ride switches — see RiderAsks. */
  pickupNote?: string | null;
  ridePrefs?: string[];
  /** The rider raised the fare to find a driver faster; all of it is in the earnings. */
  boostPesewas?: number | null;
  /** How many people are waiting at the pickup. */
  partySize?: number | null;
}

/** Past this, the card says LONG TRIP — Uber's label, for the same reason: it decides the next hour. */
const LONG_TRIP_KM = 20;

export interface DispatchOfferCardProps {
  offer: DispatchOfferView;
  /** The driver's own position, for the approach line on the map. */
  driverAt?: Coord | null;
  /** Server-now, in ms. Pass the trip store's `now()`. */
  nowMs: number;
  /** The full offer window in ms, for the ring's starting fraction. */
  windowMs: number;
  secondsLeft: number | null;
  onAccept: () => void;
  onDecline: () => void;
  busy?: 'accept' | 'decline' | null;
  accepted?: boolean;
  /** Hides the map — used where a map cannot be afforded (never, currently). */
  showMap?: boolean;
  mapHeight?: number;
  /**
   * ── WHERE THIS CARD IS STANDING ──────────────────────────────────────────
   *
   * BUGFIX ("on the dispatch page, the way the glow borders and all is done,
   * it's not nice… the page needs to show the map so the driver can pan it and
   * see how far out the pickup point is").
   *
   * `'card'` is the original: a self-contained object with its own glow ring and
   * a small inert map inside it. That is right for the TAKEOVER SHEET, which
   * floats over whatever the driver was doing and has to read as one thing that
   * arrived.
   *
   * `'sheet'` is for when the map is the whole background and this floats over
   * it — the full-screen offer (DispatchOfferSheet). There the ring was actively harmful: a glowing
   * rounded rectangle around a panel that itself contains a map with its own
   * vignette, sitting on a screen that is already a map, is three competing
   * edges stacked within about twenty points of each other — which is what "the
   * way the glow borders and all is done isn't nice" describes. In this variant
   * the ring is gone, the internal map is gone (the real one is behind it, and
   * it pans), and the panel gets a grabber and a flat bottom so it reads as an
   * edge of the screen rather than a floating card that has been cropped.
   */
  variant?: 'card' | 'sheet';
}

/**
 * The offer's colour: the ride type's own, overridden by the clock — amber under
 * ten seconds, red under five. One function, because the card and the
 * full-screen map behind it must shift together.
 */
export function offerAccent(colors: DriverColors, tier: string | null | undefined, secondsLeft: number | null): string {
  if (secondsLeft != null && secondsLeft <= 5) return colors.error;
  if (secondsLeft != null && secondsLeft <= 10) return colors.statusWarning;
  return getTierTheme(colors as any, tier).accent;
}

/** Approximate straight-line km, only to say "2.1 km away" beside an ETA. */
function kmBetween(a?: Coord | null, b?: Coord | null): number | null {
  if (!a || !b) return null;
  const R = 6371;
  const dLat = ((b[1] - a[1]) * Math.PI) / 180;
  const dLng = ((b[0] - a[0]) * Math.PI) / 180;
  const l1 = (a[1] * Math.PI) / 180;
  const l2 = (b[1] * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(l1) * Math.cos(l2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

const AnimatedRect = Animated.createAnimatedComponent(Rect);

/**
 * THE BORDER DRAINS WITH THE CLOCK.
 *
 * FEATURE ("if possible, the borders filling or dipping to show that the offer
 * is about to expire"). Uber draws its offer countdown as a bar wrapping the
 * accept button; Bolt fills the card's frame. This is the frame: one stroke
 * around the card's own rounded rectangle, drawn as a dash exactly one
 * perimeter long, whose offset grows linearly from "how much window was left
 * when the card appeared" to "none" — the light retreats clockwise from the
 * top-left corner as the seconds go. Time is linear, so the drain is a linear
 * timing to zero and never an ease (an eased bar lies about what is left).
 *
 * One `withTiming` on the UI thread; nothing per-second on the JS side. The
 * digits in the ring say HOW LONG; this says IT IS GOING, from across the car.
 */
function PerimeterDrain({
  expiresAtMs,
  windowMs,
  nowMs,
  color,
  radius,
  width: strokeWidth = 3,
}: {
  expiresAtMs: number;
  windowMs: number;
  nowMs: number;
  color: string;
  radius: number;
  width?: number;
}) {
  const [box, setBox] = useState({ w: 0, h: 0 });
  const remaining = Math.max(0, expiresAtMs - nowMs);
  const inset = strokeWidth / 2;
  const w = Math.max(0, box.w - strokeWidth);
  const h = Math.max(0, box.h - strokeWidth);
  const r = Math.max(0, Math.min(radius - inset, w / 2, h / 2));
  const perimeter = 2 * (w + h) - 8 * r + 2 * Math.PI * r;

  const offset = useSharedValue(0);
  const still = useReducedMotion(); // see CountdownRing: step, don't redraw per frame
  useEffect(() => {
    if (perimeter <= 0) return;
    cancelAnimation(offset);
    if (remaining <= 0 || windowMs <= 0) {
      offset.value = perimeter;
      return;
    }
    const left = Math.min(1, remaining / windowMs);
    offset.value = perimeter * (1 - left);
    if (still) return;
    offset.value = withTiming(perimeter, { duration: remaining, easing: Easing.linear });
    return () => cancelAnimation(offset);
    // `nowMs` is the sheet's tick; re-arming on it would restart the drain
    // every 500 ms. The deadline and the box are what change the animation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expiresAtMs, windowMs, perimeter, still, still ? nowMs : 0]);

  const animatedProps = useAnimatedProps(() => ({ strokeDashoffset: offset.value }));

  return (
    <View
      style={StyleSheet.absoluteFill}
      pointerEvents="none"
      onLayout={(e) => {
        const { width: lw, height: lh } = e.nativeEvent.layout;
        if (lw !== box.w || lh !== box.h) setBox({ w: lw, h: lh });
      }}
    >
      {box.w > 0 && box.h > 0 ? (
        <Svg width={box.w} height={box.h}>
          <AnimatedRect
            x={inset}
            y={inset}
            width={w}
            height={h}
            rx={r}
            ry={r}
            fill="none"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeDasharray={[perimeter, perimeter]}
            animatedProps={animatedProps}
          />
        </Svg>
      ) : null}
    </View>
  );
}

export function DispatchOfferCard({
  offer,
  driverAt,
  nowMs,
  windowMs,
  secondsLeft,
  onAccept,
  onDecline,
  busy = null,
  accepted = false,
  showMap = true,
  mapHeight = 208,
  variant = 'card',
}: DispatchOfferCardProps) {
  const colors = useColors();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const isSheet = variant === 'sheet';

  /**
   * ── THE WALLET, BEFORE THE DECISION ───────────────────────────────────────
   *
   * "I accepted a trip and got to the pickup point, but when I tried to mark
   * the passenger as boarded, THAT is when I got 'insufficient funds'. The
   * drivers need to know this BEFORE they can even accept the trip."
   *
   * The balance is polled cheaply and cached — it changes on top-ups and on
   * completed rides, neither of which happens while an offer is on screen — so
   * a stale-for-a-minute number is fine, and it means opening an offer does not
   * cost a round trip before the card can render.
   */
  const { data: walletBalancePesewas } = useQuery({
    // Same key the home screen already warms, so this is usually a cache read.
    queryKey: ['driver', 'me'],
    queryFn: () => driverApi.getMe(),
    select: (r: any) => {
      const d = r?.data?.data?.driver ?? r?.data?.data;
      return typeof d?.walletBalancePesewas === 'number' ? d.walletBalancePesewas : null;
    },
    staleTime: 30_000,
  });

  const walletRequired = offer.walletRequiredPesewas ?? 0;
  /**
   * Only warn when we actually KNOW the balance is short. A null balance (the
   * query has not answered, or the shape changed) must not put a red bar on an
   * offer that is perfectly takeable — the server's own guard at accept is the
   * backstop, and a false warning costs the driver a ride.
   */
  const walletShortfall =
    walletRequired > 0 && typeof walletBalancePesewas === 'number' && walletBalancePesewas < walletRequired
      ? walletRequired - walletBalancePesewas
      : 0;
  // In the sheet variant the screen behind it IS the map, so never draw a
  // second one inside the panel.
  const withMap = showMap && !isSheet;

  const reducedMotion = useReducedMotion();

  const urgent = secondsLeft != null && secondsLeft <= 5;
  const warning = secondsLeft != null && secondsLeft <= 10 && !urgent;

  /**
   * THE CARD WEARS THE RIDE TYPE (item 8), AND THE CLOCK OVERRIDES IT.
   *
   * The accent was the driver blue for every offer, so Economy and Premium
   * arrived looking identical and the tier was a grey chip the driver had to
   * read. `getTierTheme` is the same lookup the rider's ride picker and the
   * dispatch board rows use, so one ride has one colour across both apps.
   *
   * Urgency still wins, and only urgency: five seconds left is a fact about
   * THIS offer that outranks what kind of car it is.
   */
  const tier = getTierTheme(colors as any, offer.tier);
  const accent = offerAccent(colors, offer.tier, secondsLeft);
  const ringPalette = urgent || warning ? 'gold' : tier.ringPalette;

  /**
   * A SLOW BREATH ON THE RIM WHILE THE CLOCK IS STILL CALM.
   *
   * The card is a thirty-second decision and it used to be completely static
   * until the ten-second mark, when everything changed at once. A 2.4 s pulse on
   * the glow says "this is live and it is counting" without adding a second
   * thing to read — §7 `motion-meaning`: the motion IS the passage of time.
   *
   * Stops at the warning threshold so the escalation still lands as a change,
   * and never starts under reduced motion (§1 `reduced-motion`), where the
   * colour ladder carries the whole signal on its own.
   */
  const breathe = useSharedValue(0);
  const calm = !urgent && !warning && !accepted;
  useEffect(() => {
    if (reducedMotion || !calm) {
      cancelAnimation(breathe);
      breathe.value = withTiming(0, { duration: 200 });
      return;
    }
    breathe.value = withRepeat(
      withSequence(
        withTiming(1, { duration: 1200, easing: Easing.inOut(Easing.quad) }),
        withTiming(0, { duration: 1200, easing: Easing.inOut(Easing.quad) }),
      ),
      -1,
      false,
    );
    return () => cancelAnimation(breathe);
  }, [reducedMotion, calm, breathe]);
  const breathStyle = useAnimatedStyle(() => ({ opacity: 0.35 + breathe.value * 0.45 }));

  /**
   * THE WINDOW, DRAINING ACROSS THE TOP EDGE.
   *
   * The ring is the FOCAL countdown and it sits beside the fare, which means
   * the two most prominent things on the card were competing for the same
   * glance. This rail is the peripheral copy of the same fact: it runs the full
   * width of the card's top edge, so a driver reading the addresses still sees
   * the time going without moving their eyes to the ring.
   *
   * One linear timing to zero, exactly like `CountdownRing` — time is linear and
   * an eased bar lies about how much of it is left.
   */
  const rail = useSharedValue(1);
  // Read, not depended on: `nowMs` ticks every render, and restarting a linear
  // drain on every tick made the rail stutter instead of flow.
  const nowRef = useRef(nowMs);
  nowRef.current = nowMs;
  useEffect(() => {
    const nowMs = nowRef.current;
    const remaining = offer.expiresAtServerMs != null ? Math.max(0, offer.expiresAtServerMs - nowMs) : 0;
    cancelAnimation(rail);
    if (!offer.expiresAtServerMs || remaining <= 0 || windowMs <= 0) {
      rail.value = offer.expiresAtServerMs ? 0 : 1;
      return;
    }
    rail.value = Math.min(1, remaining / windowMs);
    if (reducedMotion) return;
    rail.value = withTiming(0, { duration: remaining, easing: Easing.linear });
    return () => cancelAnimation(rail);
  }, [offer.expiresAtServerMs, windowMs, rail, reducedMotion, reducedMotion ? nowMs : 0]);
  // scaleX, not width: a width % re-ran Yoga layout every frame for the whole
  // offer window, and the host stalled whenever the card was up (run 46750844551).
  const railStyle = useAnimatedStyle(() => ({ transform: [{ scaleX: Math.max(0, rail.value) }] }));

  /**
   * Escalating haptics, on the same boundaries as the colour.
   *
   * Fired against the SECOND, not the render: React may render a component many
   * times within one second and a buzz is not idempotent — this is the bug that
   * made the old screen vibrate twice per tick at 500 ms.
   */
  const lastBuzz = useRef<number | null>(null);
  useEffect(() => {
    if (secondsLeft == null || secondsLeft <= 0 || accepted) return;
    if (secondsLeft > 10 || secondsLeft === lastBuzz.current) return;
    lastBuzz.current = secondsLeft;
    void Haptics.notificationAsync(
      secondsLeft <= 5
        ? Haptics.NotificationFeedbackType.Error
        : Haptics.NotificationFeedbackType.Warning,
    ).catch(() => {});
  }, [secondsLeft, accepted]);

  /**
   * PASS IS TWO TAPS, AND THE FIRST ONE HAS TO LOOK LIKE SOMETHING.
   *
   * BUGFIX (item 5: "if I click on the cancel button on the dispatch cards,
   * nothing happens").
   *
   * The arming tap only swapped a text label and a border tint on a button
   * sitting under a 34pt fare and a sweeping countdown ring — on a phone at
   * arm's length that is indistinguishable from a dead control. The two-tap
   * design is right (an Alert over a live countdown steals the seconds the
   * driver is being timed on, and on iOS it can land after the offer has moved
   * on) so the fix is to make the armed state unmissable rather than to remove
   * it: a haptic thump, a filled destructive button, and a countdown that shows
   * the window closing.
   */
  const [declineArmed, setDeclineArmed] = useState(false);
  const [armSeconds, setArmSeconds] = useState(0);

  /**
   * PEEK, THEN EXPAND — the same rule as the rider's search card ("the card is
   * way too tall … the map showing only small at the top"). The peek is what a
   * driver decides on in two seconds: the money, the two distances, a short
   * wallet, and the two actions. The commission split, the queue position, the
   * rider's note and the house rules are one drag (or tap) up.
   */
  /**
   * THREE SNAPS, THE WAY UBER DOES IT.
   *
   * BUGFIX ("the card seems busy and not coordinated at all"; "the dispatch
   * offer page doesn't have the scroll animated — it seems to snap alone").
   * It was ONE boolean flipped by a gesture that only looked at where the
   * finger ended, with no layout animation, so the panel jumped between two
   * heights while the finger did nothing visible.
   *
   *   peek — the two-second decision: the money, how far, how long, the swipe.
   *   half — adds both addresses and the rider's asks.
   *   full — everything else: your share of the fare, the queue, the rules.
   *
   * The card follows the finger while dragged (with resistance) and springs
   * back as the panel reflows on the sheet's own spring; rows that arrive or
   * leave fade. A strong fling skips straight to full / peek.
   */
  // The sheet variant shows each block in its own SnapSheet section (below);
  // the card variant shows everything.
  const peek = isSheet;
  const half = true;
  const full = !isSheet;
  const { height: screenH } = useWindowDimensions();
  const asksCount = (offer.pickupNote ? 1 : 0) + (offer.ridePrefs?.length ?? 0);
  useEffect(() => {
    if (!declineArmed) {
      setArmSeconds(0);
      return;
    }
    const ARM_WINDOW_S = 4;
    setArmSeconds(ARM_WINDOW_S);
    const tick = setInterval(() => setArmSeconds((n) => Math.max(0, n - 1)), 1000);
    const t = setTimeout(() => setDeclineArmed(false), ARM_WINDOW_S * 1000);
    return () => {
      clearInterval(tick);
      clearTimeout(t);
    };
  }, [declineArmed]);

  const isReassignment = offer.kind === 'REASSIGNMENT';
  const isRequest = offer.kind === 'REQUEST';
  // L3: server-written copy (title, chips, button words); native layout, native fallbacks.
  const card = (offer as { card?: { title?: string; acceptLabel?: string; passLabel?: string; chips?: string[] } }).card;
  const chips = Array.isArray(card?.chips) ? card.chips.filter((c) => typeof c === 'string' && c.length > 0).slice(0, 4) : [];

  const pickupKm = offer.pickupRoadKm ?? kmBetween(driverAt, offer.pickup);
  // A straight line is not the drive: one parked driver was offered '1.2 km', then
  // '4.8 km' by road for the same ride (run 47116823743 #7). Say which it is.
  const pickupRouted = offer.pickupRoadKm != null;
  const rideKm = kmBetween(offer.pickup, offer.dropoff);
  const etaMin = offer.etaSeconds != null ? Math.max(1, Math.round(offer.etaSeconds / 60)) : null;
  /** The ride's own length — server road km first, the straight line only as a fallback. */
  const tripKm = offer.tripKm ?? rideKm ?? offer.dropoffDistanceKm ?? null;
  const tripMin = offer.tripMinutes ?? null;

  const earnings = offer.driverEarningsPesewas ?? offer.farePesewas ?? null;

  /**
   * WHAT THE JOB IS WORTH PER KILOMETRE DRIVEN — including the dead leg.
   *
   * The single number an experienced driver actually decides on, and the card
   * did not have it. A ₵28 fare is a good job at 4 km and a poor one at 14, and
   * the pickup leg counts: those kilometres are driven for nothing, which is
   * precisely why a far pickup is worth refusing. Adding them to the
   * denominator is what makes two offers comparable at a glance.
   *
   * Hidden rather than approximated when either distance is unknown — a rate
   * computed from half the journey is worse than no rate at all.
   */
  const ratePerKm =
    earnings != null && tripKm != null && tripKm > 0
      ? earnings / (tripKm + (pickupRouted ? pickupKm ?? 0 : 0))
      : null;

  /**
   * The card's contents, identical in both variants. Only the SHELL differs —
   * see the note on `variant`. Extracted so the two branches cannot drift into
   * two different offer layouts, which is exactly how this app ended up with two
   * unrelated offer surfaces in the first place.
   */
  /** One quiet line under the money — the numbers a driver weighs, no chips. */
  const metaParts = [
    // The big number is the driver's net; say so, and what the rider pays (run 46902192220 #4).
    earnings != null && offer.farePesewas != null && offer.farePesewas > earnings
      ? `You earn · fare ${formatGhs(offer.farePesewas)}`
      : earnings != null ? 'You earn' : null,
    ratePerKm != null ? `${formatGhs(Math.round(ratePerKm))}/km` : null,
    offer.partySize != null && offer.partySize > 1 ? `${offer.partySize} passengers` : null,
  ].filter(Boolean) as string[];
  const boost = offer.boostPesewas != null && offer.boostPesewas > 0 ? offer.boostPesewas : null;
  const pickupLine =
    [etaMin != null ? `${etaMin} min` : null, pickupKm != null ? `${pickupRouted ? '' : '≈'}${pickupKm.toFixed(1)} km` : null]
      .filter(Boolean)
      .join(' · ') || 'Nearby';
  const tripLine =
    [tripMin != null ? `≈${tripMin} min` : null, tripKm != null ? `${tripKm.toFixed(1)} km` : null]
      .filter(Boolean)
      .join(' · ') || 'Length on start';
  const kindLabel = isReassignment ? 'UP FOR GRABS' : isRequest ? 'RIDE REQUEST' : 'NEW OFFER';

  /**
   * ── THE SHEET VARIANT IS A SNAP SHEET ────────────────────────────────────
   *
   * BUGFIX ("the card problem also affects the driver dispatch cards"). The
   * three snaps were React state that swapped rows in and out, so a drag only
   * nudged a rubber band and the card jumped on release. It is the shared
   * SnapSheet now: everything laid out once, the surface moving with the
   * finger between detents measured from these sections, the swipe and Pass
   * pinned in the footer at every detent.
   *   peek — the money, the clock, the job on one line
   *   half — where the pickup is and how long the ride is
   *   full — your share, the queue, the rider's asks, the rules
   */
  if (isSheet) {
    return (
      <SnapSheet
        backgroundColor={colors.surfaceCard}
        gutter={spacing.xl}
        gap={spacing.md}
        // The countdown bar sits where the grabber would; the grab zone still
        // answers taps, it just draws nothing under the bar.
        {...(offer.expiresAtServerMs ? { grabberColor: 'transparent' } : {})}
        topEdge={
          offer.expiresAtServerMs ? (
            <View style={styles.railTrack} pointerEvents="none">
              <Animated.View style={[styles.rail, { backgroundColor: accent }, railStyle]} />
            </View>
          ) : null
        }
        peek={
          <>
            <Animated.View layout={rowLayout} style={[styles.hero, { borderColor: accent + '33', backgroundColor: accent + '0E' }]}>
              <View style={styles.money}>
                <View style={styles.eyebrowRow}>
                  <View style={[styles.kindDot, { backgroundColor: accent }]} />
                  <Text style={[styles.eyebrow, { color: accent }]} numberOfLines={1}>
                    {offer.tier ? `${kindLabel} · ${tier.label.toUpperCase()}` : kindLabel}
                  </Text>
                </View>
                {chips.length > 0 ? (
                  <View style={styles.offerChipRow}>
                    {chips.map((c) => (
                      <View key={c} style={[styles.infoChip, { borderColor: accent + '44' }]}>
                        <Text style={[styles.infoChipText, { color: colors.onSurface }]} numberOfLines={1}>{c}</Text>
                      </View>
                    ))}
                  </View>
                ) : null}
                <Text
                  style={[styles.earnings, { color: colors.onSurface }]}
                  accessibilityLabel={earnings != null ? `You earn ${formatGhs(earnings)}` : 'Earnings unknown'}
                >
                  {earnings != null ? formatGhs(earnings) : '—'}
                </Text>
                {metaParts.length || boost ? (
                  <Text style={[styles.meta, { color: colors.onSurfaceVariant }]} numberOfLines={1}>
                    {metaParts.join(' · ')}
                    {boost ? (
                      <Text style={{ color: colors.primary, fontFamily: fonts.semiBold }}>
                        {metaParts.length ? ' · ' : ''}+{formatGhs(boost)} rider boost
                      </Text>
                    ) : null}
                  </Text>
                ) : null}

                {/* Full snap: your share, a long-trip flag, and where you are in the queue. */}
                {full ? (
                  <Animated.View entering={contentEnter} exiting={contentExit} style={styles.details}>
                    {earnings != null && offer.farePesewas != null && offer.farePesewas > earnings ? (
                      // A commission split is a thing a driver wants to see BEFORE they swipe.
                      <Text style={[styles.detail, { color: colors.onSurfaceVariant }]}>
                        Rider pays {formatGhs(offer.farePesewas)} · EyeGo fee {formatGhs(offer.farePesewas - earnings)}
                        {boost ? ` · the ${formatGhs(boost)} boost is 100% yours` : ''}
                      </Text>
                    ) : null}
                    {tripKm != null && tripKm >= LONG_TRIP_KM ? (
                      <Text style={[styles.detail, { color: colors.onSurfaceVariant }]}>Long trip — plan your break after it</Text>
                    ) : null}
                    {/* Dispatch asks one driver at a time, so "3 of 8" is a real queue position. */}
                    {offer.attempt != null && offer.totalCandidates != null && offer.totalCandidates > 0 ? (
                      <Text style={[styles.detail, { color: colors.onSurfaceVariant }]}>
                        {offer.attempt === 1 ? 'You are the closest driver' : `Driver ${offer.attempt} of ${offer.totalCandidates} asked`}
                      </Text>
                    ) : null}
                  </Animated.View>
                ) : null}
              </View>

              {secondsLeft != null && offer.expiresAtServerMs ? (
                <CountdownRing
                  expiresAtMs={offer.expiresAtServerMs}
                  windowMs={windowMs}
                  nowMs={nowMs}
                  // The sheet's top-edge rail carries the peripheral half of this
                  // job, so there the ring only answers "exactly how long" — 62, and
                  // every point it gives up is a point the fare gains.
                  size={isSheet ? 62 : 76}
                  stroke={isSheet ? 4 : 4.5}
                  color={accent}
                  trackColor={colors.outline}
                >
                  {/* A search deadline can be minutes away; an exclusive hold is
                      seconds. Same ring, whichever clock this card is on. */}
                  <Text style={[styles.timerDigits, isSheet && styles.timerDigitsSheet, { color: accent }]}>
                    {secondsLeft >= 100
                      ? String(Math.ceil(secondsLeft / 60)) // "12:21" read as a clock time (run 46397229453 #9)
                      : String(Math.max(0, secondsLeft)).padStart(2, '0')}
                  </Text>
                  <Text variant="caption" color={colors.onSurfaceVariant} style={{ marginTop: -2 }}>
                    {secondsLeft >= 100 ? 'min left' : 'sec'}
                  </Text>
                </CountdownRing>
              ) : (
                <View style={[styles.openBadge, { borderColor: accent + '55' }]}>
                  <Ionicons name="flash" size={18} color={accent} />
                  <Text style={[styles.chipText, { color: accent, marginTop: 2 }]}>OPEN</Text>
                </View>
              )}
            </Animated.View>
            {peek ? (
              <Animated.View entering={contentEnter} exiting={contentExit} layout={rowLayout} style={styles.journey}>
                <View style={styles.journeyHalf}>
                  <Ionicons name="navigate" size={14} color={accent} />
                  <Text style={[styles.journeyText, { color: colors.onSurface }]} numberOfLines={1}>
                    {pickupLine}
                    {/* No ' away': the half-row cut it to '4.8 km aw...' (run 46960622790 #5); the navigate icon says it. */}
                  </Text>
                </View>
                <View style={[styles.journeyRule, { backgroundColor: colors.outlineVariant }]} />
                <View style={styles.journeyHalf}>
                  <Ionicons name="flag" size={13} color={colors.onSurface} />
                  <Text style={[styles.journeyText, { color: colors.onSurface }]} numberOfLines={1}>
                    {tripLine}
                    <Text style={[styles.journeyUnit, { color: colors.onSurfaceVariant }]}> trip</Text>
                  </Text>
                </View>
              </Animated.View>
            ) : null}
            {/* Where it goes, without expanding (run 46750844551 #12). The area
                only — the first part of the address — or the heading when the
                server withholds the drop-off. */}
            {peek && (offer.pickupAddress || offer.dropoffAddress || offer.dropoffArea || offer.dropoffBearing) ? (
              <Text style={[styles.factSub, { color: colors.onSurfaceVariant }]} numberOfLines={1}>
                {/* Pickup street and drop-off AREA in the peek (run 46902192220 #10). */}
                {[
                  offer.pickupAddress ? `From ${offer.pickupAddress.split(',')[0].trim()}` : null,
                  offer.dropoffAddress
                    ? `To ${offer.dropoffAddress.split(',')[0].trim()}`
                    : offer.dropoffArea
                      ? `To ${offer.dropoffArea} area`
                      : offer.dropoffBearing
                        ? `Heading ${offer.dropoffBearing}`
                        : null,
                ]
                  .filter(Boolean)
                  .join('  →  ')}
              </Text>
            ) : null}
          </>
        }
        half={
          <>
            {half ? (
            <Animated.View entering={contentEnter} exiting={contentExit} layout={rowLayout} style={styles.facts}>
              <View style={styles.fact}>
                <View style={[styles.factIcon, { backgroundColor: accent + '1F' }]}>
                  <Ionicons name="navigate" size={15} color={accent} />
                </View>
                <View style={styles.factBody}>
                  <Text style={[styles.factMain, { color: colors.onSurface }]} numberOfLines={1}>
                    {pickupLine}
                    <Text style={[styles.factUnit, { color: colors.onSurfaceVariant }]}>  away</Text>
                  </Text>
                  <Text style={[styles.factSub, { color: colors.onSurfaceVariant }]} numberOfLines={1}>
                    {offer.pickupAddress ?? 'Pickup point on the map'}
                  </Text>
                </View>
              </View>
              <View style={[styles.factDivider, { backgroundColor: colors.outlineVariant }]} />
              <View style={styles.fact}>
                <View style={[styles.factIcon, { backgroundColor: colors.surfaceContainerHigh }]}>
                  <Ionicons name="flag" size={14} color={colors.onSurface} />
                </View>
                <View style={styles.factBody}>
                  <Text style={[styles.factMain, { color: colors.onSurface }]} numberOfLines={1}>
                    {tripLine}
                    <Text style={[styles.factUnit, { color: colors.onSurfaceVariant }]}>  trip</Text>
                  </Text>
                  <Text style={[styles.factSub, { color: colors.onSurfaceVariant }]} numberOfLines={1}>
                    {offer.dropoffAddress ??
                      (offer.dropoffBearing
                        ? `${offer.dropoffArea ? `To ${offer.dropoffArea} area` : `Heading ${offer.dropoffBearing}`} · street shared when you start`
                        : 'Drop-off shared when you start the ride')}
                  </Text>
                </View>
              </View>
            </Animated.View>
            ) : null}
          </>
        }
        footer={
          <View style={{ gap: spacing.sm }}>
            {walletShortfall > 0 ? (
              <View style={[styles.walletNote, { borderColor: colors.statusWarning + '55', backgroundColor: colors.statusWarning + '14' }]}>
                <Ionicons name="wallet-outline" size={15} color={colors.statusWarning} />
                <Text variant="bodySmall" color={colors.onSurface} style={{ flex: 1, lineHeight: 17 }}>
                  Cash ride — {formatGhs(walletRequired)} commission comes out of your wallet when you
                  board. You are {formatGhs(walletShortfall)} short.
                </Text>
              </View>
            ) : full && walletRequired > 0 ? (
              <View style={styles.walletHint}>
                <Ionicons name="cash-outline" size={13} color={colors.onSurfaceVariant} />
                <Text variant="caption" color={colors.onSurfaceVariant}>
                  Cash ride — {formatGhs(walletRequired)} commission is taken from your wallet at boarding
                </Text>
              </View>
            ) : null}
            {/* ── Actions ── Pass beside the swipe in the sheet, so the two decisions
                sit on one line and the card gives the height back to the map. */}
            <View style={styles.actions}>
              <View style={isSheet ? styles.actionPair : styles.actions}>
              <View style={isSheet ? { flex: 1 } : undefined}>
              <SwipeToConfirm
                label={accepted ? 'Accepted' : card?.acceptLabel ?? 'Swipe to accept'}
                loadingLabel="Claiming…"
                confirmedLabel="Yours"
                onConfirm={onAccept}
                loading={busy === 'accept'}
                confirmed={accepted}
                disabled={!!busy || accepted || (secondsLeft != null && secondsLeft <= 0)}
                color={accent}
                onColor={colors.background}
                trackColor={colors.surfaceContainerHigh}
                borderColor={colors.outline}
                height={58}
              />
              </View>

              <Pressable
                onPress={() => {
                  if (busy || accepted) return;
                  if (!declineArmed) {
                    // A WARNING notification, not a selection tick. The first tap
                    // changes what the second tap will do, and the driver has to
                    // feel that through a phone mount without looking.
                    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});
                    setDeclineArmed(true);
                    return;
                  }
                  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy).catch(() => {});
                  onDecline();
                }}
                disabled={!!busy || accepted}
                // The handler fires its own Warning/Heavy notification, and the two
                // stages of a pass have to feel different. A third generic tick
                // underneath them would flatten that distinction.
                haptic="none"
                accessibilityRole="button"
                accessibilityLabel={declineArmed ? 'Confirm pass on this trip' : 'Pass on this trip'}
                style={({ pressed }) => [
                  styles.decline,
                  isSheet && styles.declineSide,
                  declineArmed && {
                    borderColor: colors.error,
                    backgroundColor: colors.error,
                  },
                  pressed && { opacity: 0.7 },
                  busy === 'decline' && { opacity: 0.6 },
                ]}
              >
                <View style={styles.declineInner}>
                  {declineArmed ? (
                    <Ionicons name="close-circle" size={16} color={colors.background} />
                  ) : null}
                  <Text
                    style={[
                      styles.declineText,
                      { color: declineArmed ? colors.background : colors.onSurfaceVariant },
                    ]}
                  >
                    {busy === 'decline'
                      ? 'Passing…'
                      : declineArmed
                        ? isSheet ? `Sure? ${armSeconds}` : `Tap again to pass · ${armSeconds}`
                        : card?.passLabel ?? 'Pass'}
                  </Text>
                </View>
              </Pressable>
              </View>

              {/* Says out loud what passing now costs, because it is no longer
                  permanent — see `declineCooldownSeconds` on the server. The old
                  copy said nothing, and a driver who had passed once believed the
                  ride was gone for good. */}
              {declineArmed ? (
                <Text variant="caption" color={colors.onSurfaceVariant} style={styles.declineNote}>
                  It goes to the next driver. If nobody takes it, it comes back to your board.
                </Text>
              ) : null}
            </View>
          </View>
        }
      >
              <Animated.View entering={contentEnter} exiting={contentExit} style={styles.details}>
                {earnings != null && offer.farePesewas != null && offer.farePesewas > earnings ? (
                  // A commission split is a thing a driver wants to see BEFORE they swipe.
                  <Text style={[styles.detail, { color: colors.onSurfaceVariant }]}>
                    Rider pays {formatGhs(offer.farePesewas)} · EyeGo fee {formatGhs(offer.farePesewas - earnings)}
                    {boost ? ` · the ${formatGhs(boost)} boost is 100% yours` : ''}
                  </Text>
                ) : null}
                {tripKm != null && tripKm >= LONG_TRIP_KM ? (
                  <Text style={[styles.detail, { color: colors.onSurfaceVariant }]}>Long trip — plan your break after it</Text>
                ) : null}
                {/* Dispatch asks one driver at a time, so "3 of 8" is a real queue position. */}
                {offer.attempt != null && offer.totalCandidates != null && offer.totalCandidates > 0 ? (
                  <Text style={[styles.detail, { color: colors.onSurfaceVariant }]}>
                    {offer.attempt === 1 ? 'You are the closest driver' : `Driver ${offer.attempt} of ${offer.totalCandidates} asked`}
                  </Text>
                ) : null}
              </Animated.View>
          <Animated.View entering={contentEnter} exiting={contentExit} layout={rowLayout} style={styles.fullRows}>
            <RiderAsks note={offer.pickupNote} prefs={offer.ridePrefs} />
            {isReassignment || isRequest ? (
              <Text variant="caption" color={colors.onSurfaceVariant} style={styles.rule}>
                First driver to accept gets it — this one is not being held for you.
              </Text>
            ) : null}
          </Animated.View>
        {walletShortfall === 0 && walletRequired > 0 ? (
          <View style={styles.walletHint}>
            <Ionicons name="cash-outline" size={13} color={colors.onSurfaceVariant} />
            <Text variant="caption" color={colors.onSurfaceVariant}>
              Cash ride — {formatGhs(walletRequired)} commission is taken from your wallet at boarding
            </Text>
          </View>
        ) : null}
      </SnapSheet>
    );
  }


  const inner = (
    <Animated.View style={styles.card}>
      {/* The window, draining. In the card the whole FRAME drains (see
          PerimeterDrain, mounted last so it sits above the map); the sheet has
          no frame, so it keeps the top-edge rail. */}
      {offer.expiresAtServerMs && isSheet ? (
        <View style={styles.railTrack} pointerEvents="none">
          <Animated.View style={[styles.rail, { backgroundColor: accent }, railStyle]} />
        </View>
      ) : null}

      {withMap ? (
        <View>
          <DispatchMiniMap
            pickup={offer.pickup}
            // The approach only — driver to pickup. The ride itself is told in
            // numbers below, never drawn: the destination stays withheld.
            dropoff={null}
            driver={driverAt}
            approachGeometry={offer.geometry ?? null}
            height={mapHeight}
            accent={accent}
          />
          {/* Carries the map into the panel. Without it the glass panel's top
              edge was a hard horizontal seam across the card. */}
          <LinearGradient
            pointerEvents="none"
            colors={['transparent', colors.surfaceCard + 'AA', colors.surfaceCard]}
            locations={[0, 0.62, 1]}
            style={styles.mapFade}
          />
          {/* The breathing rim — see `breathe`. A hairline, not a shape: it
              reads as the card being alive rather than as another element. */}
          <Animated.View
            pointerEvents="none"
            style={[styles.liveRim, { backgroundColor: accent }, breathStyle]}
          />
        </View>
      ) : null}

      {/* The badge floats ON the map in the card variant. The sheet has no
          badge row at all — its kind and class are the eyebrow above the money. */}
      {withMap ? (
        <View style={styles.mapBadges} pointerEvents="none">
          <View style={[styles.kindBadge, { borderColor: accent + '66', backgroundColor: colors.background + 'CC' }]}>
            <View style={[styles.kindDot, { backgroundColor: accent }]} />
            <Text style={[styles.kindLabel, { color: accent }]}>{kindLabel}</Text>
          </View>
          {offer.attempt != null && offer.totalCandidates ? (
            <View style={[styles.kindBadge, { borderColor: colors.rimLight, backgroundColor: colors.background + 'CC' }]}>
              <Text style={[styles.kindLabel, { color: colors.onSurfaceVariant }]}>
                {offer.attempt} OF {offer.totalCandidates}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}

      {/* ── The glass panel ── reflows on the sheet's spring between snaps. */}
      <Animated.View layout={sheetContentLayout} style={[styles.panel, isSheet && styles.sheetPanel]}>
        <GlassSurface style={StyleSheet.absoluteFill} borderRadius={0} intensity="high" />
        <ScrollView
          style={isSheet && full ? { maxHeight: screenH * 0.52 } : undefined}
          scrollEnabled={isSheet && full}
          bounces={false}
          showsVerticalScrollIndicator={false}
          contentContainerStyle={peek ? styles.bodyPeek : styles.body}
        >
        {/*
          ── THE HERO: MONEY, ON ITS OWN GROUND ──────────────────────────────
          "Beautify the dispatch page of the driver app before the driver
          accepts the trip."

          The fare was already the biggest thing on the card, and it was still
          sitting on the same flat fill as everything else — so it read as the
          largest ITEM in a list rather than as the card's subject. Uber, Bolt
          and Yango all put the money on its own ground: a tinted panel, the
          accent's own hue, a hairline rim. That one move is most of what makes
          an offer card look like an offer instead of a receipt.

          ── AND THE DUPLICATION IS GONE ─────────────────────────────────────
          There used to be a three-cell stats strip here — TO PICKUP, RIDE,
          FARE — sitting directly above a spine that ALSO printed the pickup ETA
          and the pickup distance. Every one of those facts appeared twice on a
          card a driver reads in about two seconds, and the second copy is
          purely a thing to re-read and discard.

          Each fact now appears exactly once, where it means something:
            · what you earn, the rate and your share  →  the money panel
            · how far away the pickup is              →  ON the spine, between
                                                          you and the pickup
            · how long the ride is                    →  ON the spine, between
                                                          pickup and drop-off
          The connector is the natural place for a distance because a distance
          IS the gap between two points; printing it in a box above the map was
          always describing the picture instead of drawing it.
        */}
        {/*
          ── ONE EYEBROW, ONE NUMBER, ONE LINE ───────────────────────────────
          ("the card seems busy and not coordinated"). The head of this card
          was a badge row (NEW OFFER, 3 OF 8), a YOU EARN label, the fare, then
          a wrapping row of up to six chips — four type sizes and three kinds of
          capsule before the driver reached the job. Uber's offer is an
          eyebrow, the fare, and one line of what it is worth; so is this.
          The rest is still here, one snap up.
        */}
        <Animated.View layout={rowLayout} style={[styles.hero, { borderColor: accent + '33', backgroundColor: accent + '0E' }]}>
          <View style={styles.money}>
            <View style={styles.eyebrowRow}>
              <View style={[styles.kindDot, { backgroundColor: accent }]} />
              <Text style={[styles.eyebrow, { color: accent }]} numberOfLines={1}>
                {offer.tier ? `${kindLabel} · ${tier.label.toUpperCase()}` : kindLabel}
              </Text>
            </View>
            {chips.length > 0 ? (
              <View style={styles.offerChipRow}>
                {chips.map((c) => (
                  <View key={c} style={[styles.infoChip, { borderColor: accent + '44' }]}>
                    <Text style={[styles.infoChipText, { color: colors.onSurface }]} numberOfLines={1}>{c}</Text>
                  </View>
                ))}
              </View>
            ) : null}
            <Text
              style={[styles.earnings, { color: colors.onSurface }]}
              accessibilityLabel={earnings != null ? `You earn ${formatGhs(earnings)}` : 'Earnings unknown'}
            >
              {earnings != null ? formatGhs(earnings) : '—'}
            </Text>
            {metaParts.length || boost ? (
              <Text style={[styles.meta, { color: colors.onSurfaceVariant }]} numberOfLines={1}>
                {metaParts.join(' · ')}
                {boost ? (
                  <Text style={{ color: colors.primary, fontFamily: fonts.semiBold }}>
                    {metaParts.length ? ' · ' : ''}+{formatGhs(boost)} rider boost
                  </Text>
                ) : null}
              </Text>
            ) : null}

            {/* Full snap: your share, a long-trip flag, and where you are in the queue. */}
            {full ? (
              <Animated.View entering={contentEnter} exiting={contentExit} style={styles.details}>
                {earnings != null && offer.farePesewas != null && offer.farePesewas > earnings ? (
                  // A commission split is a thing a driver wants to see BEFORE they swipe.
                  <Text style={[styles.detail, { color: colors.onSurfaceVariant }]}>
                    Rider pays {formatGhs(offer.farePesewas)} · EyeGo fee {formatGhs(offer.farePesewas - earnings)}
                    {boost ? ` · the ${formatGhs(boost)} boost is 100% yours` : ''}
                  </Text>
                ) : null}
                {tripKm != null && tripKm >= LONG_TRIP_KM ? (
                  <Text style={[styles.detail, { color: colors.onSurfaceVariant }]}>Long trip — plan your break after it</Text>
                ) : null}
                {/* Dispatch asks one driver at a time, so "3 of 8" is a real queue position. */}
                {offer.attempt != null && offer.totalCandidates != null && offer.totalCandidates > 0 ? (
                  <Text style={[styles.detail, { color: colors.onSurfaceVariant }]}>
                    {offer.attempt === 1 ? 'You are the closest driver' : `Driver ${offer.attempt} of ${offer.totalCandidates} asked`}
                  </Text>
                ) : null}
              </Animated.View>
            ) : null}
          </View>

          {secondsLeft != null && offer.expiresAtServerMs ? (
            <CountdownRing
              expiresAtMs={offer.expiresAtServerMs}
              windowMs={windowMs}
              nowMs={nowMs}
              // The sheet's top-edge rail carries the peripheral half of this
              // job, so there the ring only answers "exactly how long" — 62, and
              // every point it gives up is a point the fare gains.
              size={isSheet ? 62 : 76}
              stroke={isSheet ? 4 : 4.5}
              color={accent}
              trackColor={colors.outline}
            >
              {/* A search deadline can be minutes away; an exclusive hold is
                  seconds. Same ring, whichever clock this card is on. */}
              <Text style={[styles.timerDigits, isSheet && styles.timerDigitsSheet, { color: accent }]}>
                {secondsLeft >= 100
                  ? String(Math.ceil(secondsLeft / 60)) // "12:21" read as a clock time (run 46397229453 #9)
                  : String(Math.max(0, secondsLeft)).padStart(2, '0')}
              </Text>
              <Text variant="caption" color={colors.onSurfaceVariant} style={{ marginTop: -2 }}>
                {secondsLeft >= 100 ? 'min left' : 'sec'}
              </Text>
            </CountdownRing>
          ) : (
            <View style={[styles.openBadge, { borderColor: accent + '55' }]}>
              <Ionicons name="flash" size={18} color={accent} />
              <Text style={[styles.chipText, { color: accent, marginTop: 2 }]}>OPEN</Text>
            </View>
          )}
        </Animated.View>

        {/*
          PEEK: the job on ONE line — how far, then how long. The addresses
          are a snap up; at peek a driver decides on the numbers.
        */}
        {peek ? (
          <Animated.View entering={contentEnter} exiting={contentExit} layout={rowLayout} style={styles.journey}>
            <View style={styles.journeyHalf}>
              <Ionicons name="navigate" size={14} color={accent} />
              <Text style={[styles.journeyText, { color: colors.onSurface }]} numberOfLines={1}>
                {pickupLine}
                {/* No ' away': the half-row cut it to '4.8 km aw...' (run 46960622790 #5); the navigate icon says it. */}
              </Text>
            </View>
            <View style={[styles.journeyRule, { backgroundColor: colors.outlineVariant }]} />
            <View style={styles.journeyHalf}>
              <Ionicons name="flag" size={13} color={colors.onSurface} />
              <Text style={[styles.journeyText, { color: colors.onSurface }]} numberOfLines={1}>
                {tripLine}
                <Text style={[styles.journeyUnit, { color: colors.onSurfaceVariant }]}> trip</Text>
              </Text>
            </View>
          </Animated.View>
        ) : null}

        {/*
          ── THE JOB IN TWO LINES, THE WAY UBER AND BOLT SAY IT ─────────────
          ("the driver can see how long the trip is from just looking without
          checking the fineprint"). Two rows, the numbers BIG: how far away the
          pickup is, and how long the ride is. The address under each is the
          detail; the minutes and kilometres are what a driver decides on at a
          glance. The drop-off stays withheld until the ride starts — the trip
          row says how long and which way, never where.
        */}
        {half ? (
        <Animated.View entering={contentEnter} exiting={contentExit} layout={rowLayout} style={styles.facts}>
          <View style={styles.fact}>
            <View style={[styles.factIcon, { backgroundColor: accent + '1F' }]}>
              <Ionicons name="navigate" size={15} color={accent} />
            </View>
            <View style={styles.factBody}>
              <Text style={[styles.factMain, { color: colors.onSurface }]} numberOfLines={1}>
                {pickupLine}
                <Text style={[styles.factUnit, { color: colors.onSurfaceVariant }]}>  away</Text>
              </Text>
              <Text style={[styles.factSub, { color: colors.onSurfaceVariant }]} numberOfLines={1}>
                {offer.pickupAddress ?? 'Pickup point on the map'}
              </Text>
            </View>
          </View>
          <View style={[styles.factDivider, { backgroundColor: colors.outlineVariant }]} />
          <View style={styles.fact}>
            <View style={[styles.factIcon, { backgroundColor: colors.surfaceContainerHigh }]}>
              <Ionicons name="flag" size={14} color={colors.onSurface} />
            </View>
            <View style={styles.factBody}>
              <Text style={[styles.factMain, { color: colors.onSurface }]} numberOfLines={1}>
                {tripLine}
                <Text style={[styles.factUnit, { color: colors.onSurfaceVariant }]}>  trip</Text>
              </Text>
              <Text style={[styles.factSub, { color: colors.onSurfaceVariant }]} numberOfLines={1}>
                {offer.dropoffAddress ??
                  (offer.dropoffBearing
                    ? `${offer.dropoffArea ? `To ${offer.dropoffArea} area` : `Heading ${offer.dropoffBearing}`} · street shared when you start`
                    : 'Drop-off shared when you start the ride')}
              </Text>
            </View>
          </View>
        </Animated.View>
        ) : null}

        {full ? (
          <Animated.View entering={contentEnter} exiting={contentExit} layout={rowLayout} style={styles.fullRows}>
            <RiderAsks note={offer.pickupNote} prefs={offer.ridePrefs} />
            {isReassignment || isRequest ? (
              <Text variant="caption" color={colors.onSurfaceVariant} style={styles.rule}>
                First driver to accept gets it — this one is not being held for you.
              </Text>
            ) : null}
          </Animated.View>
        ) : null}

        {/*
          THE WALLET NOTICE — the thing the driver used to find out at the kerb.

          Sits directly ON the swipe control, not up in the fare block, because
          it is a fact about the decision the driver is about to make with their
          thumb. The swipe stays ENABLED: the server is the authority on whether
          a claim is allowed, and a client that grays out the control on a stale
          balance would cost a driver a ride they could have taken. This warns;
          `assertCanAffordTrip` decides.
        */}
        {walletShortfall > 0 ? (
          <View style={[styles.walletNote, { borderColor: colors.statusWarning + '55', backgroundColor: colors.statusWarning + '14' }]}>
            <Ionicons name="wallet-outline" size={15} color={colors.statusWarning} />
            <Text variant="bodySmall" color={colors.onSurface} style={{ flex: 1, lineHeight: 17 }}>
              Cash ride — {formatGhs(walletRequired)} commission comes out of your wallet when you
              board. You are {formatGhs(walletShortfall)} short.
            </Text>
          </View>
        ) : full && walletRequired > 0 ? (
          <View style={styles.walletHint}>
            <Ionicons name="cash-outline" size={13} color={colors.onSurfaceVariant} />
            <Text variant="caption" color={colors.onSurfaceVariant}>
              Cash ride — {formatGhs(walletRequired)} commission is taken from your wallet at boarding
            </Text>
          </View>
        ) : null}

        </ScrollView>

        {/* ── Actions ── Pass beside the swipe in the sheet, so the two decisions
            sit on one line and the card gives the height back to the map. */}
        <View style={styles.actions}>
          <View style={isSheet ? styles.actionPair : styles.actions}>
          <View style={isSheet ? { flex: 1 } : undefined}>
          <SwipeToConfirm
            label={accepted ? 'Accepted' : card?.acceptLabel ?? 'Swipe to accept'}
            loadingLabel="Claiming…"
            confirmedLabel="Yours"
            onConfirm={onAccept}
            loading={busy === 'accept'}
            confirmed={accepted}
            disabled={!!busy || accepted || (secondsLeft != null && secondsLeft <= 0)}
            color={accent}
            onColor={colors.background}
            trackColor={colors.surfaceContainerHigh}
            borderColor={colors.outline}
            height={58}
          />
          </View>

          <Pressable
            onPress={() => {
              if (busy || accepted) return;
              if (!declineArmed) {
                // A WARNING notification, not a selection tick. The first tap
                // changes what the second tap will do, and the driver has to
                // feel that through a phone mount without looking.
                void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});
                setDeclineArmed(true);
                return;
              }
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy).catch(() => {});
              onDecline();
            }}
            disabled={!!busy || accepted}
            // The handler fires its own Warning/Heavy notification, and the two
            // stages of a pass have to feel different. A third generic tick
            // underneath them would flatten that distinction.
            haptic="none"
            accessibilityRole="button"
            accessibilityLabel={declineArmed ? 'Confirm pass on this trip' : 'Pass on this trip'}
            style={({ pressed }) => [
              styles.decline,
              isSheet && styles.declineSide,
              declineArmed && {
                borderColor: colors.error,
                backgroundColor: colors.error,
              },
              pressed && { opacity: 0.7 },
              busy === 'decline' && { opacity: 0.6 },
            ]}
          >
            <View style={styles.declineInner}>
              {declineArmed ? (
                <Ionicons name="close-circle" size={16} color={colors.background} />
              ) : null}
              <Text
                style={[
                  styles.declineText,
                  { color: declineArmed ? colors.background : colors.onSurfaceVariant },
                ]}
              >
                {busy === 'decline'
                  ? 'Passing…'
                  : declineArmed
                    ? isSheet ? `Sure? ${armSeconds}` : `Tap again to pass · ${armSeconds}`
                    : card?.passLabel ?? 'Pass'}
              </Text>
            </View>
          </Pressable>
          </View>

          {/* Says out loud what passing now costs, because it is no longer
              permanent — see `declineCooldownSeconds` on the server. The old
              copy said nothing, and a driver who had passed once believed the
              ride was gone for good. */}
          {declineArmed ? (
            <Text variant="caption" color={colors.onSurfaceVariant} style={styles.declineNote}>
              It goes to the next driver. If nobody takes it, it comes back to your board.
            </Text>
          ) : null}
        </View>
      </Animated.View>

      {/* Last, so it paints over the map and the panel alike. */}
      {!isSheet && offer.expiresAtServerMs ? (
        <PerimeterDrain
          expiresAtMs={offer.expiresAtServerMs}
          windowMs={windowMs}
          nowMs={nowMs}
          color={accent}
          radius={radii['3xl'] - 2}
          width={urgent ? 4 : 3}
        />
      ) : null}
    </Animated.View>
  );

  /**
   * The sheet variant is its own shell: no ring, flat bottom, top corners only.
   * See the note on `variant` for why a ring here made the screen worse.
   */
  if (isSheet) return inner;

  return (
    /**
     * ── THE OFFER CARD, REBUILT ────────────────────────────────────────────
     *
     * "Make the page more aesthetic and premium. Think about it in a new light."
     *
     * What was wrong with it, specifically:
     *
     *  1. NO IDENTITY. Every offer was the same driver blue. A Premium fare and
     *     an Economy one were distinguishable only by a grey text chip.
     *  2. TWO FOCAL POINTS. A 34pt fare and a 96pt countdown ring sat side by
     *     side at the same weight, so the eye had nowhere to land first on a
     *     surface that exists to be read in about two seconds.
     *  3. A VISIBLE SEAM. `GlassSurface` with `borderRadius: 0` butted straight
     *     against the map, so the card read as two stacked rectangles rather
     *     than one object.
     *  4. NO ANSWER TO THE REAL QUESTION. "Is this job worth taking" is
     *     earnings ÷ total kilometres, and the card made the driver do that
     *     arithmetic from two numbers in two different places.
     *
     * The rebuild: a tier-coloured glow ring around the whole card (the same
     * family as every other lit surface in this app), a draining rail on the
     * top edge so urgency is peripheral, one hero money block with the per-km
     * rate under it, a three-cell tabular stat strip, and a gradient that
     * carries the map down into the panel so the two are one surface.
     */
    <GradientGlowBorder
      palette={ringPalette}
      fillColor={colors.surfaceCard}
      borderRadius={radii['3xl']}
      thickness={urgent ? 'regular' : 'thin'}
      glow
      glowIntensity={urgent ? 1 : 0.7}
      maxGlowRadius={urgent ? 26 : 18}
    >
      {inner}
    </GradientGlowBorder>
  );
}

/*
 * The three-cell stat strip and its `Stat` cell were removed with the hero
 * rebuild: every number they carried now appears exactly once, on the money
 * panel or on the spine's connector. See the render note above `styles.hero`.
 */

const makeStyles = (colors: DriverColors) =>
  StyleSheet.create({
    card: {
      // The ring outside now owns the border, so a hairline here would draw a
      // second rim a pixel inside the first.
      borderRadius: radii['3xl'] - 2,
      overflow: 'hidden',
      backgroundColor: colors.surfaceCard,
    },
    /**
     * ── THE SHEET VARIANT ────────────────────────────────────────────────────
     *
     * A card floating over a full-screen map: rounded all round, no glow ring —
     * a hairline rim instead, because over a moving map a glow smears and the
     * map behind already gives all the separation this needs. The shadow is the
     * caller's (this clips its own corners, which would clip a shadow too).
     */
    sheetCard: {
      borderRadius: radii['3xl'],
      overflow: 'hidden',
      backgroundColor: colors.surfaceCard,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.rimLight,
    },
    /** In the sheet the badges are content, not an overlay on a map. */
    sheetBadges: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      gap: spacing.sm,
      paddingHorizontal: spacing.xl,
      paddingTop: spacing.sm,
    },
    /** The head padding is carried by `sheetBadges`, so the panel starts tighter. */
    sheetPanel: { paddingTop: spacing.base },

    /**
     * The offer window as a ROUNDED BAR inset along the top (Uber's offer
     * card): a 6 dp pill is readable at a glance from a dashboard mount, where
     * the old 3 dp hairline at the very edge was not.
     */
    railTrack: {
      position: 'absolute',
      top: 10,
      left: spacing.xl,
      right: spacing.xl,
      height: 6,
      borderRadius: 3,
      overflow: 'hidden',
      zIndex: 3,
      backgroundColor: colors.rimLightSubtle,
    },
    rail: { width: '100%', height: '100%', borderRadius: 3, transformOrigin: 'left' },
    /** Carries the map down into the glass panel so the card is one surface. */
    mapFade: { position: 'absolute', left: 0, right: 0, bottom: 0, height: 88 },
    /** A breathing hairline where the map meets the panel. */
    liveRim: { position: 'absolute', left: 0, right: 0, bottom: 0, height: 1 },
    mapBadges: {
      position: 'absolute',
      top: spacing.base,
      left: spacing.base,
      right: spacing.base,
      flexDirection: 'row',
      justifyContent: 'space-between',
      gap: spacing.sm,
    },
    kindBadge: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      paddingHorizontal: spacing.md,
      paddingVertical: 5,
      borderRadius: radii.full,
      borderWidth: 1,
    },
    kindDot: { width: 6, height: 6, borderRadius: 3 },
    kindLabel: { fontFamily: fonts.bold, fontSize: 9.5, letterSpacing: 0.9 },

    panel: { padding: spacing.xl, gap: spacing.lg, overflow: 'hidden' },
    body: { gap: spacing.lg },
    bodyPeek: { gap: spacing.md },
    grabZone: { height: 24, alignItems: 'center', justifyContent: 'center', marginTop: -spacing.sm, marginBottom: -spacing.sm },
    grabber: { width: 36, height: 4, borderRadius: 2 },
    asksPill: {
      flexDirection: 'row',
      alignItems: 'center',
      alignSelf: 'flex-start',
      gap: spacing.xs,
      minHeight: 32,
      paddingHorizontal: spacing.md,
      borderRadius: 999,
      borderWidth: StyleSheet.hairlineWidth,
    },

    headRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.base },
    /**
     * THE MONEY'S OWN GROUND.
     *
     * A tinted panel in the accent's hue with a hairline rim, so the fare sits
     * ON something instead of floating on the same fill as the addresses below
     * it. 18 pt of radius against the card's 28 keeps the two concentric —
     * inner radius + padding ≈ outer radius — which is the difference between a
     * panel that belongs to a card and a rectangle dropped on one.
     */
    hero: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.base,
      paddingVertical: spacing.base,
      paddingHorizontal: spacing.base,
      borderRadius: 18,
      borderWidth: StyleSheet.hairlineWidth,
    },
    money: { flex: 1, gap: 2 },
    moneyLabel: {
      fontFamily: fonts.bold,
      fontSize: 9.5,
      letterSpacing: 1.2,
      color: colors.onSurfaceVariant,
    },
    earnings: {
      fontFamily: fonts.displayBold,
      /**
       * BUGFIX ("the texts are big like the price of the ride and all", and
       * "put all the driver can see on the first glance so they dont have to
       * swipe up and see the rest of it").
       *
       * Those are one problem. 40 was chosen when the fare was the only thing
       * on this card; it is not any more — the fare, the countdown, both legs
       * and both actions have to fit without scrolling, because a driver with
       * forty-five seconds does not scroll. Every point the hero gives back is a
       * point the rest of the card gets, and 32 is still comfortably the largest
       * thing on it.
       */
      fontSize: 32,
      lineHeight: Math.round(32 * 1.12),
      letterSpacing: -1.3,
      fontVariant: ['tabular-nums'],
    },
    /** "● NEW OFFER · ECONOMY" — the card's kind and class in one accent line. */
    eyebrowRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 2 },
    offerChipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginBottom: 4 },
    infoChip: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2 },
    infoChipText: { fontFamily: fonts.semiBold, fontSize: 11 },
    eyebrow: { fontFamily: fonts.bold, fontSize: 10.5, letterSpacing: 1.1, flexShrink: 1 },
    /** "₵2.10/km · 3 passengers · +₵5 rider boost" — one quiet line, no capsules. */
    meta: { fontFamily: fonts.medium, fontSize: 13, lineHeight: 17, marginTop: 2, fontVariant: ['tabular-nums'] },
    details: { gap: 3, marginTop: spacing.sm },
    detail: { fontFamily: fonts.medium, fontSize: 12, lineHeight: 16, fontVariant: ['tabular-nums'] },
    /** Peek's one-line job: how far · how long. */
    journey: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingHorizontal: 2 },
    journeyHalf: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 6, minWidth: 0 },
    journeyText: { flexShrink: 1, fontFamily: fonts.semiBold, fontSize: 15, lineHeight: 20, fontVariant: ['tabular-nums'] },
    journeyUnit: { fontFamily: fonts.regular, fontSize: 13 },
    journeyRule: { width: 14, height: 1.5, borderRadius: 1 },
    fullRows: { gap: spacing.md },
    chipRow: { flexDirection: 'row', gap: spacing.xs, marginTop: spacing.xs, flexWrap: 'wrap' },
    chip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: spacing.sm,
      paddingVertical: 4,
      borderRadius: radii.sm,
    },
    chipText: { fontFamily: fonts.bold, fontSize: 9.5, letterSpacing: 0.7 },
    /** "You are the closest driver" / "Driver 3 of 8 asked". */
    cascade: {
      fontFamily: fonts.medium,
      fontSize: 11,
      lineHeight: 15,
      marginTop: spacing.xs,
      fontVariant: ['tabular-nums'],
    },

    /** The three-number strip. Dividers, not boxes — see its render comment. */
    stats: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: spacing.md,
      paddingVertical: spacing.md,
      paddingHorizontal: spacing.base,
      borderRadius: radii.lg,
      backgroundColor: colors.surfaceContainerHigh + '99',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.rimLightSubtle,
    },
    statDivider: { width: StyleSheet.hairlineWidth, alignSelf: 'stretch', opacity: 0.6 },
    timerDigits: {
      fontFamily: fonts.displayBold,
      // Stepped down with the fare so the two keep their relative weight. The
      // countdown must not end up the loudest thing on the card.
      fontSize: 25,
      lineHeight: Math.round(25 * 1.15),
      letterSpacing: -1.2,
    },
    timerDigitsSheet: { fontSize: 20, lineHeight: 23, letterSpacing: -0.8 },
    openBadge: {
      width: 96, height: 96, borderRadius: 48, borderWidth: 1,
      alignItems: 'center', justifyContent: 'center',
    },

    facts: { gap: spacing.md, paddingVertical: spacing.xs },
    fact: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
    factIcon: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
    factBody: { flex: 1, gap: 1 },
    factMain: { fontFamily: fonts.displayBold, fontSize: 20, lineHeight: 26, letterSpacing: -0.3 },
    factUnit: { fontFamily: fonts.medium, fontSize: 14, letterSpacing: 0 },
    factSub: { fontFamily: fonts.regular, fontSize: 13, lineHeight: 17 },
    factDivider: { height: StyleSheet.hairlineWidth, marginLeft: 46 },
    spine: { flexDirection: 'row', gap: spacing.md },
    spineRail: { width: 16, alignItems: 'center', paddingTop: 16 },
    spineDot: { width: 9, height: 9, borderRadius: 5 },
    /**
     * TWO SHAPES, NOT TWO COLOURS.
     *
     * A hollow ring is a place you leave from; a filled square is a place you
     * arrive at. Shape survives a glance through a windscreen in daylight, and
     * it survives colour blindness; two dots in different hues do neither.
     */
    spineOrigin: { width: 11, height: 11, borderRadius: 6, borderWidth: 2.5 },
    spineDest: { width: 10, height: 10, borderRadius: 2.5 },
    spineLine: { width: 1.5, flex: 1, minHeight: 26, marginVertical: 5, borderRadius: 1 },
    spineBody: { flex: 1 },
    leg: { gap: 1 },
    legLabel: { fontFamily: fonts.bold, fontSize: 9, letterSpacing: 1, lineHeight: 12 },
    /** The gap between the two stops — which is what the numbers in it measure. */
    legGap: { gap: 3, paddingVertical: spacing.md, paddingLeft: 1 },
    legGapRow: { flexDirection: 'row', alignItems: 'center', gap: 5 },
    legGapText: {
      fontFamily: fonts.semiBold,
      fontSize: 11.5,
      lineHeight: 15,
      letterSpacing: 0.1,
      fontVariant: ['tabular-nums'],
    },
    legHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm },
    legText: {
      fontFamily: fonts.semiBold,
      fontSize: fontSizes.bodyLarge,
      lineHeight: Math.round(fontSizes.bodyLarge * 1.35),
      color: colors.onSurface,
      marginTop: 1,
    },
    rule: { lineHeight: 16 },

    /** The "you are short" bar — see the note where it renders. */
    walletNote: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: spacing.sm,
      marginTop: spacing.base,
      marginBottom: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.md,
      borderRadius: radii.lg,
      borderWidth: 1,
    },
    /** The quieter version, for a driver who can afford it. */
    walletHint: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      marginTop: spacing.base,
      marginBottom: spacing.xs,
      paddingHorizontal: spacing.xs,
    },
    actions: { gap: spacing.md },
    actionPair: { flexDirection: 'row-reverse', alignItems: 'center', gap: spacing.sm },
    /** Beside the swipe: as tall as it, wide enough for "Sure? 3". */
    declineSide: { alignSelf: 'auto', minHeight: 58, minWidth: 84, paddingHorizontal: spacing.md },
    decline: {
      alignSelf: 'center',
      paddingHorizontal: spacing.xl,
      // 44pt minimum touch target (§2 `touch-target-size`). The old
      // `spacing.md` padding put this at roughly 40 and it is the one control
      // on the card a driver reaches for without looking.
      minHeight: 46,
      justifyContent: 'center',
      borderRadius: radii.full,
      borderWidth: 1,
      // A TRANSPARENT border is not a quiet button, it is an invisible one.
      // The resting state has to read as a control the driver can hit without
      // looking — the armed state below is what escalates. Part of "the Pass
      // button… is not styled correctly".
      borderColor: colors.outline,
      minWidth: 176,
      alignItems: 'center',
    },
    declineInner: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
    declineText: { fontFamily: fonts.semiBold, fontSize: fontSizes.bodyMedium, letterSpacing: 0.2 },
    declineNote: { textAlign: 'center', lineHeight: 16, marginTop: -spacing.xs },
  });

export default DispatchOfferCard;
