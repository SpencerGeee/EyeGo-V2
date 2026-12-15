import React, { useMemo, useState, useCallback, useRef, useEffect } from 'react';
import { ProductPicker } from '../../components/home/ProductPicker';
import { formatGhs } from '@eyego/utils';
import {
  View,
  StyleSheet,
  ScrollView,
  RefreshControl,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter, useFocusEffect } from 'expo-router';
import Animated, { FadeIn } from 'react-native-reanimated';
import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { tripsApi, bookingsApi, ridesApi, queryKeys } from '@eyego/api';
import { useUnreadNotifications } from '../../hooks/useUnreadNotifications';
import { useAuthStore } from '../../stores/auth.store';
import { fonts, fontSizes, radii, spacing, withOpacity } from '@eyego/config';
import { usePlatformConfig } from '../../hooks/usePlatformConfig';
import { useColors, Colors } from '../../utils/useColors';
// `Pressable` from @eyego/ui, never react-native — NativeWind's interop runtime
// drops the `({ pressed }) => style` function form on RN's Pressable, which
// silently deletes the whole style. See the note in components/trip/stages/SearchStage.tsx.
import { Text, Pressable, Skeleton, Avatar, GlowSearchPressable, MorphSource, type MorphSourceHandle, useMorph, backgroundScrollPauseProps, GradientGlowBorder, GlassSurface, ShinyText, normalizeTier, AnnouncementBanner, goDeeper, SmoothScreen, SmoothIn } from '@eyego/ui';
import * as Haptics from 'expo-haptics';
import { TAB_BAR_BASE_HEIGHT } from './_layout';
import MapboxGL from '../../utils/mapbox';
import { TRIP_SEARCH_LANDING } from '../../utils/morphKeys';
import { eyegoDarkStyle, eyegoLightStyle } from '@eyego/map-styles';
import { useThemeStore } from '../../stores/theme.store';
import { useRideStore } from '../../stores/ride.store';
import { useTripStore } from '../../stores/trip.store';
import { RideEndedSheet } from '../../components/RideEndedSheet';
import { clockTime, departureLabel as sharedDepartureLabel } from '../../utils/tripGroups';

// Accra fallback center — same default used by apps/driver/app/(tabs)/home.tsx
// when no coordinate is available.
const DEFAULT_MAP_CENTER: [number, number] = [-0.187, 5.6037];

/**
 * The status chip, or nothing.
 *
 * This used to `default: return 'CONFIRMED'`, which meant an unknown or absent
 * status asserted the single most reassuring thing this card can say. A rider
 * who had just cancelled read "Confirmed" off a ride that no longer existed.
 * An unrecognised status is not a confirmation — say nothing instead.
 */
function activeBookingStatusLabel(status: string | undefined): string | null {
  switch (status) {
    // ── no driver yet. These were all missing, so the live-trip card showed a
    // ride with NO status line for the entire dispatch window — the exact span
    // where the rider is most anxious and most likely to be staring at it.
    case 'REQUESTED': return 'REQUESTING…';
    case 'MATCHING': return 'FINDING A DRIVER…';
    case 'REASSIGNING': return 'FINDING A NEW DRIVER…';
    // ── pre-departure
    case 'SCHEDULED': return 'SCHEDULED';
    case 'FILLING': return 'CONFIRMED · FILLING';
    case 'CONFIRMED': return 'CONFIRMED';
    // ── driver attached
    case 'DRIVER_ASSIGNED': return 'DRIVER ASSIGNED';
    case 'DRIVER_EN_ROUTE': return 'DRIVER ON THE WAY';
    case 'ARRIVED_AT_PICKUP': return 'DRIVER ARRIVED';
    case 'IN_PROGRESS': return 'TRIP IN PROGRESS';
    // Terminal statuses deliberately fall through to null — a finished or dead
    // ride should not be occupying the "active booking" card at all, and
    // labelling one here would paper over whatever failed to clear it.
    default: return null;
  }
}

function getTierColors(colors: Colors): Record<string, string> {
  return {
    ECONOMY: colors.tierEconomy,
    COMFORT: colors.tierComfort,
    PREMIUM: colors.tierPremium,
    ROYAL: colors.tierRoyal,
  };
}

const QUICK_ACTIONS = [
  // "Scan to Pay" existed end to end — a QR on the driver's manage screen and a
  // working scanner at profile/scan-pay — with nothing anywhere pointing a rider
  // at the scanner. The driver's own copy says "open the EyeGo app to pay",
  // which was an instruction the app could not be followed on. This is that
  // instruction's destination.
  // Walk-up boarding (Q10): type the code on a bus that has pulled in.
  { id: 'board',    label: 'Board',    icon: 'keypad-outline'     as const },
  { id: 'scan',     label: 'Scan',     icon: 'qr-code-outline'    as const },
  { id: 'saved',    label: 'Saved',    icon: 'bookmark-outline'   as const },
  { id: 'schedule', label: 'Schedule', icon: 'calendar-outline'   as const },
  { id: 'wallet',   label: 'Wallet',   icon: 'wallet-outline'     as const },
];

function getGreeting(): string {
  const hour = new Date().getHours();
  if (hour < 5) return 'Hello'; // "Good evening" at 2:41 AM read wrong (run 47464816272 #9)
  if (hour < 12) return 'Good morning';
  if (hour < 17) return 'Good afternoon';
  return 'Good evening';
}

function WhereToPressable({
  onPress,
  colors,
  styles,
}: {
  onPress: () => void;
  colors: Colors;
  styles: ReturnType<typeof makeStyles>;
}) {
  return (
    <GlowSearchPressable
      onPress={onPress}
      testID="rider-where-to"
      accessibilityLabel="Open destination search"
      /*
       * BRIGHT, BUT STILL INSIDE THE GAP.
       *
       * The previous 0.5 was not a taste call — it was the only lever
       * available. Intensity scaled the halo's REACH as well as its
       * brightness (`36 × intensity`), and the card sits 20 pt below the
       * header, so anything brighter painted past the ScrollView's clip edge
       * and got sliced flat. Turning it down to fit is what left the bar
       * "very mild — it barely catches the attention".
       *
       * `maxGlowRadius` separates the two. Intensity now buys opacity only;
       * the reach is pinned at 18 pt, comfortably inside the 20 pt gap. The
       * bar can be as bright as the suggested cards without being pushed down
       * to make room for its own shadow.
       *
       * `brandGreen`, not `green`: that palette carries a gold counter-arc,
       * which is the colour that "isn't a match to the green Skia
       * background". brandGreen samples the pillar's own #4be277 → #005321.
       */
      palette="brandGreen"
      glowIntensity={1.5}
      maxGlowRadius={18}
      style={styles.whereToCard}
    >
      <View style={styles.whereToIconWrap}>
        <Ionicons name="search" size={20} color={colors.primary} />
      </View>
      <View style={styles.whereToTextWrap}>
        <Text style={styles.whereToTitle}>Where to?</Text>
        <Text style={styles.whereToSub}>Search destination or route</Text>
      </View>
      <Ionicons name="mic-outline" size={20} color={colors.onSurfaceVariant} />
    </GlowSearchPressable>
  );
}

/**
 * ── WHAT KIND OF TRIP IS THIS, TO A RIDER STANDING ON A KERB? ───────────────
 *
 * FEATURE ("if it's in scheduled it should be reflected on the rider app
 * clearly so the rider knows the driver isn't moving now… on the rider app it
 * just shows the suggested trips and nothing else on the homepage, but you can
 * make it advanced so it accurately shows sections that are needed").
 *
 * One flat list called "Suggested for you" put a bus boarding in four minutes
 * and a bus leaving on Thursday in the same rail, in the same treatment, sorted
 * by nothing a rider cares about. The two are completely different products:
 * one you run for, the other you plan around. `Trip.status` already draws that
 * line — FILLING means seats are being taken NOW, SCHEDULED means the driver is
 * not moving yet — and the server now promotes a trip across it twenty minutes
 * before departure (`promoteTripsToFilling`), so the distinction is honest and
 * time-aware rather than an artefact of who happened to book first.
 */
type TripGroup = 'boarding' | 'scheduled';

/**
 * Amber, matching the route line and the driver's fare card: on this app it
 * always means "happening now, look at this". Green is the brand and is used
 * for too many other things to carry urgency.
 */
const BOARDING_ACCENT = '#FFB020';

/**
 * HOW MANY CARDS A RAIL SHOWS BEFORE IT HANDS OVER.
 *
 * FEATURE — "if there are about 30 trips created by different drivers and the
 * user comes to the homepage, currently he'd see a plethora of cards stacked
 * vertically and would scroll on and on."
 *
 * Correct, and the caps that were here (4, 4, 6) only bounded it — fourteen
 * full-width cards is still a screen nobody reads to the end of, and the rider
 * had no way to see the fifteenth. Two per rail is a PREVIEW: enough to show
 * what kind of thing is in there and whether it is worth opening, which is all
 * a home screen owes. The rest live on /browse, with a map and filters.
 */
const RAIL_PREVIEW = 2;

/**
 * The scheduled rail's own colour.
 *
 * BUGFIX ("on the homepage of the rider app, the way you've made the scheduled
 * section and all, it's not nice").
 *
 * The rail was rendered with `accent={colors.onSurfaceVariant}` — the token used
 * for de-emphasised body text. Against an amber "Boarding now" heading directly
 * above it, a grey heading does not read as "later", it reads as "disabled", and
 * on a screen where everything else is lit it looked like the section nobody had
 * finished. Blue is the app's forward-planning colour (it is `tierComfort`, and
 * the same blue already marks the next-scheduled card and the destination row on
 * the live-trip card), so the rail is now a peer of the boarding one in a
 * different key rather than a faded copy of it.
 */
const SCHEDULED_ACCENT_TOKEN = 'tierComfort' as const;

const departureOf = (trip: any): Date | null => {
  // `departureTime` is the column; `scheduledAt` was the name the card guessed
  // at, and it does not exist on the search payload — which is why every card
  // said "Departing soon" regardless of when it actually left.
  const raw = trip?.departureTime ?? trip?.scheduledAt;
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
};

const groupOf = (trip: any): TripGroup =>
  String(trip?.status ?? '').toUpperCase() === 'FILLING' ? 'boarding' : 'scheduled';

/** One label for home, browse and the request stage — see utils/tripGroups. */
const departureLabel = sharedDepartureLabel;

/**
 * "6:40" large with a small "PM" — the 76 pt ticket stub held "18:40" and
 * cannot hold "6:40 PM" at 24 pt, so the meridiem rides as a suffix and the
 * whole line shrinks rather than wrapping if a font scale pushes it.
 */
function StubTime({ time, styles }: { time: string; styles: ReturnType<typeof makeStyles> }) {
  const [hm, meridiem] = time.split(' ');
  return (
    <Text style={styles.schedTime} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7}>
      {hm}
      {meridiem ? <Text style={styles.schedMeridiem}>{` ${meridiem}`}</Text> : null}
    </Text>
  );
}

/** "Thu" / "Tomorrow" / "Today" plus "6:40 PM" — a departure, split for a stub. */
function departureParts(trip: any): { day: string; time: string; away: string | null } {
  const at = departureOf(trip);
  if (!at) return { day: 'Soon', time: '--:--', away: null };
  // Hand-built, not toLocale*: each platform's ICU formats these differently.
  const time = clockTime(at);
  const today = new Date();
  const tomorrow = new Date(today.getTime() + 86400000);
  const day =
    at.toDateString() === today.toDateString()
      ? 'Today'
      : at.toDateString() === tomorrow.toDateString()
        ? 'Tomorrow'
        : `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][at.getDay()]} ${at.getDate()}`;

  const mins = Math.round((at.getTime() - Date.now()) / 60000);
  const days = Math.round(mins / (60 * 24));
  const away =
    mins <= 0
      ? 'Leaving now'
      : mins < 60
        ? `in ${mins} min`
        : mins < 60 * 24
          ? `in ${Math.floor(mins / 60)} h ${mins % 60 ? `${mins % 60}` : ''}`.trim()
          : days <= 1
            ? 'in 1 day'
            : `in ${days} days`;

  return { day, time, away };
}

/**
 * ── A SCHEDULED RIDE IS A DEPARTURE, NOT A CAR ──────────────────────────────
 *
 * FEATURE ("the way you've made the scheduled section and all, it's not nice…
 * make me proud, I need very aesthetic and premium feels with high-tech stuff").
 *
 * The scheduled rail reused `SuggestedTripCard` exactly as-is: tier icon on the
 * left, destination in the middle, fare on the right, with a grey "calendar"
 * chip mentioning the day. Two problems, one visual and one about meaning:
 *
 *  • VISUALLY it was the same card as the rail above it in a duller colour,
 *    which is the section-layout-repetition that makes a screen read as
 *    templated. Four identical rows in two stacked rails is one rail with a
 *    divider in it.
 *  • IN MEANING it buried the only fact that distinguishes the product. You do
 *    not choose a scheduled bus by its tier, you choose it by WHEN IT LEAVES —
 *    and the time was the smallest, greyest text on the card.
 *
 * So the departure becomes the card's left-hand stub: the time set large in the
 * display face with the day above it and the countdown below, ruled off from the
 * body by a perforation. The body carries the destination, the tier and the
 * seats. A boarding-pass shape, which is what this actually is, and a layout
 * family that appears nowhere else on the screen.
 */
function ScheduledTripCard({
  trip,
  onPress,
  colors,
  styles,
}: {
  trip: any;
  onPress: () => void;
  colors: Colors;
  styles: ReturnType<typeof makeStyles>;
}) {
  const tierColors = getTierColors(colors);
  const tier = normalizeTier(trip.tier as string | null | undefined);
  const tierColor = tierColors[tier] ?? tierColors.ECONOMY;
  const accent = colors[SCHEDULED_ACCENT_TOKEN];

  const { day, time, away } = departureParts(trip);

  const capacity = trip.maxSeats ?? trip.vehicle?.seaterCount ?? 0;
  const seatsLeft =
    typeof trip.availableSeats === 'number'
      ? trip.availableSeats
      : Math.max(0, capacity - (trip.confirmedSeats ?? 0) - (trip.pendingSeats ?? 0));
  const seatsLow = seatsLeft <= 2;

  const destination: string | null =
    trip.route?.destinationName ?? trip.dropoffAddress ?? trip.destination ?? null;
  const origin: string | null = trip.route?.originName ?? trip.pickupAddress ?? null;

  return (
    <Pressable
      style={({ pressed }) => pressed && styles.pressed}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`Scheduled ride to ${destination ?? 'your destination'}, departing ${day} at ${time}`}
    >
      <GradientGlowBorder
        palette="comfort"
        fillColor={colors.surfaceCard}
        borderRadius={20}
        thickness="thin"
        // No outer bloom on a rail: four glowing cards in a column is a haze,
        // not a hierarchy. The ring alone carries the section's colour.
        glow={false}
        disabled
        style={styles.schedCard}
      >
        <GlassSurface borderRadius={18} intensity="low" style={styles.schedGlassInset} />
        <View style={styles.schedRow}>
          {/* ── The stub: when it leaves ── */}
          <View style={styles.schedStub}>
            <Text style={[styles.schedDay, { color: accent }]} numberOfLines={1}>
              {day.toUpperCase()}
            </Text>
            <StubTime time={time} styles={styles} />
            {away ? (
              <Text style={styles.schedAway} numberOfLines={1}>{away}</Text>
            ) : null}
          </View>

          {/* The perforation. A dashed rule reads as a ticket tear; a solid one
              reads as a table border, and this is not a table. */}
          <View style={styles.schedPerf} />

          {/* ── The body: where it goes ── */}
          <View style={styles.schedBody}>
            <Text style={styles.schedDest} numberOfLines={1}>
              {destination ?? 'Your destination'}
            </Text>
            {origin ? (
              <View style={styles.schedFromRow}>
                <Ionicons name="ellipse-outline" size={9} color={colors.onSurfaceVariant} />
                <Text style={styles.schedFrom} numberOfLines={1}>from {origin}</Text>
              </View>
            ) : null}
            <View style={styles.schedMetaRow}>
              <View style={[styles.schedTierChip, { backgroundColor: `${tierColor}1A`, borderColor: `${tierColor}33` }]}>
                <Text style={[styles.schedTierText, { color: tierColor }]}>
                  {tier.charAt(0) + tier.slice(1).toLowerCase()}
                </Text>
              </View>
              <Text
                style={[
                  styles.schedSeats,
                  { color: seatsLow ? colors.statusError : colors.onSurfaceVariant },
                ]}
              >
                {seatsLeft} seat{seatsLeft !== 1 ? 's' : ''} left
              </Text>
            </View>
          </View>

          {/* ── The fare, and the way in ── */}
          <View style={styles.schedRight}>
            <Text style={styles.schedFare}>{formatGhs(trip.farePerSeatPesewas ?? null)}</Text>
            <View style={[styles.schedGo, { backgroundColor: `${accent}1F`, borderColor: `${accent}44` }]}>
              <Ionicons name="arrow-forward" size={13} color={accent} />
            </View>
          </View>
        </View>
      </GradientGlowBorder>
    </Pressable>
  );
}

/**
 * "SEE ALL 27" — the door out of a preview rail.
 *
 * Full-width and 44 pt so it is a real target, not a text link: this is the
 * primary way a rider reaches the other twenty-five rides, and an underlined
 * word at the bottom of a list is not a control anyone finds.
 */
function SeeAllRow({
  count,
  group,
  accent,
  colors,
  styles,
}: {
  count: number;
  group: 'boarding' | 'scheduled' | 'suggested';
  accent: string;
  colors: Colors;
  styles: any;
}) {
  if (count <= RAIL_PREVIEW) return null;
  return (
    <Pressable
      onPress={() => {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        goDeeper(`/browse/${group}`);
      }}
      accessibilityRole="button"
      accessibilityLabel={`See all ${count} rides`}
      style={({ pressed }) => [
        styles.seeAll,
        { borderColor: `${accent}44`, backgroundColor: `${accent}0F` },
        pressed && { opacity: 0.75, transform: [{ scale: 0.99 }] },
      ]}
    >
      <Text style={[styles.seeAllText, { color: accent }]}>
        See all {count} · map view
      </Text>
      <Ionicons name="arrow-forward" size={14} color={accent} />
    </Pressable>
  );
}

function SectionHeading({
  title,
  subtitle,
  accent,
  count,
  colors,
  styles,
  shiny,
}: {
  title: string;
  subtitle: string;
  accent: string;
  count: number;
  colors: Colors;
  styles: ReturnType<typeof makeStyles>;
  shiny?: boolean;
}) {
  return (
    <View style={styles.sectionHead}>
      <View style={[styles.sectionDot, { backgroundColor: accent }]} />
      <View style={{ flex: 1 }}>
        {shiny ? (
          <ShinyText baseColor={colors.onSurface} textStyle={styles.sectionTitle}>{title}</ShinyText>
        ) : (
          <Text style={styles.sectionTitle}>{title}</Text>
        )}
        <Text style={styles.sectionSub}>{subtitle}</Text>
      </View>
      <View style={[styles.sectionCount, { borderColor: `${accent}55`, backgroundColor: `${accent}14` }]}>
        <Text style={[styles.sectionCountText, { color: accent }]}>{count}</Text>
      </View>
    </View>
  );
}

function SuggestedTripCard({
  trip,
  onPress,
  colors,
  styles,
  featured,
  group = 'scheduled',
}: {
  trip: any;
  onPress: () => void;
  colors: Colors;
  styles: ReturnType<typeof makeStyles>;
  /** Top pick gets the full animated glow sweep; the rest keep the same green
   * ring but static (GradientGlowBorder perf note: reserve rotation for one
   * card per screen). */
  featured: boolean;
  /** Which section this card is standing in — drives the departure chip. */
  group?: TripGroup;
}) {
  const tierColors = getTierColors(colors);
  /**
   * NORMALISE, DON'T COMPARE RAW.
   *
   * BUGFIX ("Suggested for you isn't showing the Comfort trip type with its
   * blue glow border — it's still the green one"). Every branch below is an
   * exact string comparison against `'COMFORT'` / `'PREMIUM'`, with `'ECONOMY'`
   * as the fallthrough. The rider tier enum on the wire is `ECO | COMFORT |
   * PREMIUM`, group trips created in the driver app carry `ECONOMY`, and
   * nothing guarantees the case — so ANY spelling the server sends that is not
   * character-for-character `'COMFORT'` lands on the economy branch and paints
   * the card green. This is the exact failure `normalizeTier` was written for
   * (see packages/ui/src/tierTheme.ts), so ask it rather than re-implementing a
   * stricter version of it here.
   */
  const tier = normalizeTier(trip.tier as string | null | undefined);
  const tierColor = tierColors[tier] ?? tierColors.ECONOMY;
  // `maxCapacity` is not a field on anything the server sends — searchTrips
  // returns the Trip row, whose capacity column is `maxSeats`. So this always
  // fell through to the literal 12, and a 14-seater advertised "12 seats left"
  // the moment it was created. Same name the fare uses as its denominator, so
  // the seats and the price now agree about how big the vehicle is.
  /**
   * Server-computed, with the old arithmetic kept only as a fallback.
   *
   * The local formula subtracted `confirmedSeats` and `pendingSeats`, which is
   * a different question from the one the booking page answered — it ignored
   * held-but-unpaid seats, so a trip whose host had cover-all on showed seats
   * free here and "0 left" one tap later. `availableSeats` is now derived once
   * on the server from the occupancy-filtered bookings.
   */
  const capacity = trip.maxSeats ?? trip.vehicle?.seaterCount ?? 0;
  const serverSeatsLeft = typeof trip.availableSeats === 'number' ? trip.availableSeats : null;
  const seatsLeft = serverSeatsLeft ?? Math.max(
    0,
    capacity - (trip.confirmedSeats ?? 0) - (trip.pendingSeats ?? 0),
  );
  const seatsLow = seatsLeft <= 2;

  // WHERE IT IS GOING. The card showed the tier, the seats and the price and
  // left out the one thing that decides whether the ride is any use — the
  // rider had to open it to find out, then come back.
  const destination: string | null =
    trip.route?.destinationName ?? trip.dropoffAddress ?? trip.destination ?? null;
  const tierIcon =
    tier === 'ECONOMY' ? 'car-outline' as const :
    tier === 'COMFORT' ? 'bus-outline' as const :
    tier === 'PREMIUM' ? 'car-sport' as const :
    'ribbon-outline' as const;
  // Only what the tier itself promises. COMFORT said "AC · WIFI", which no
  // vehicle record carries — a claim the rider would hold the driver to.
  const tierBadgeLabel =
    tier === 'ECONOMY' ? 'SHARED' :
    tier === 'COMFORT' ? 'MORE ROOM' :
    tier === 'PREMIUM' ? 'PREMIUM' : 'ROYAL';

  /**
   * THE RING IS THE TIER.
   *
   * BUGFIX ("suggested for you still shows the default green glow border but
   * it's supposed to show the colour related to the trip type"). Every card in
   * the rail was hard-coded to `palette="green"`, so the icon tile, the badge
   * and the fare all spoke the tier's colour while the ring around them — the
   * largest coloured element on the card — said "eco" for all four tiers.
   *
   * `RING_PALETTES` already carries these, sampled from the same `tierEconomy` /
   * `tierComfort` / `tierPremium` tokens the badge uses, so the ring cannot
   * drift from the chip inside it. `gold` is the PREMIUM ring; `economy` is the
   * green one, which is what the rail was approximating before.
   */
  const ringPalette =
    tier === 'COMFORT' ? 'comfort' as const :
    tier === 'PREMIUM' ? 'gold' as const :
    tier === 'ROYAL' ? 'royal' as const :
    'economy' as const;

  return (
    <Pressable
      style={({ pressed }) => pressed && styles.pressed}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`Book ${tier} ride`}
    >
      <GradientGlowBorder
        palette={ringPalette}
        fillColor={colors.surfaceCard}
        borderRadius={20}
        glow
        disabled={!featured}
        style={styles.tripCard}
      >
        <GlassSurface borderRadius={17} intensity="low" style={styles.tripGlassInset} />
        {/* "NEXT OUT", not "TOP PICK": the featured card is simply the one
            leaving first — nothing ranked it. */}
        {featured && (
          <View style={styles.tripTopPickChip}>
            <Ionicons name="flash" size={10} color={colors.onPrimary} />
            <Text style={styles.tripTopPickText}>NEXT OUT</Text>
          </View>
        )}
      <View style={styles.tripCardRow}>
      <View style={styles.tripCardLeft}>
        <View style={[styles.tripTierIcon, { backgroundColor: `${tierColor}1A`, borderColor: `${tierColor}33` }]}>
          <Ionicons name={tierIcon} size={22} color={tierColor} />
        </View>
        <View style={{ flex: 1 }}>
          <View style={styles.tripTierRow}>
            <Text style={styles.tripTierName}>
              {tier.charAt(0) + tier.slice(1).toLowerCase()}
            </Text>
            <View style={[styles.tripTierBadge, { backgroundColor: `${tierColor}1A` }]}>
              <Text style={[styles.tripTierBadgeText, { color: tierColor }]}>
                {tierBadgeLabel}
              </Text>
            </View>
          </View>
          {destination && (
            <View style={styles.tripDestRow}>
              <Ionicons name="arrow-forward" size={11} color={colors.onSurfaceVariant} />
              <Text style={styles.tripDest} numberOfLines={1}>
                {destination}
              </Text>
            </View>
          )}
          {/**
           * The chip, not a bare time. A boarding trip is amber and says how
           * many minutes are left; a scheduled one is muted and names the day.
           * The old line read `trip.scheduledAt`, which is not a field on this
           * payload — so every card in the rail said "Departing soon", boarding
           * and next-Thursday alike.
           */}
          <View style={styles.tripMetaRow}>
            <View
              style={[
                styles.tripWhenChip,
                group === 'boarding'
                  ? { backgroundColor: `${BOARDING_ACCENT}1F`, borderColor: `${BOARDING_ACCENT}44` }
                  : { backgroundColor: colors.surfaceContainerHigh, borderColor: colors.outlineVariant },
              ]}
            >
              <Ionicons
                name={group === 'boarding' ? 'radio-button-on' : 'calendar-outline'}
                size={10}
                color={group === 'boarding' ? BOARDING_ACCENT : colors.onSurfaceVariant}
              />
              <Text
                numberOfLines={1}
                style={[
                  styles.tripWhenText,
                  { color: group === 'boarding' ? BOARDING_ACCENT : colors.onSurfaceVariant },
                ]}
              >
                {departureLabel(trip)}
              </Text>
            </View>
            <Text style={styles.tripMeta}>
              <Text style={{ color: seatsLow ? colors.statusError : colors.onSurfaceVariant }}>
                {seatsLeft} seat{seatsLeft !== 1 ? 's' : ''} left
              </Text>
            </Text>
          </View>
        </View>
      </View>
      <Text style={[styles.tripFare, { color: colors.onSurface }]}>
        {formatGhs(trip.farePerSeatPesewas ?? null)}
      </Text>
      </View>
      </GradientGlowBorder>
    </Pressable>
  );
}

/** Set once the cold-start auto-resume has run; module scope = once per app launch. */
let resumedLiveTripThisLaunch = false;

export default function HomeScreen() {
  const colors = useColors();
  const platformConfig = usePlatformConfig();
  const isDark = useThemeStore((s) => s.isDark);
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { user } = useAuthStore();
  const queryClient = useQueryClient();
  const [refreshing, setRefreshing] = useState(false);

  const { data: tripsData, isLoading: tripsLoading } = useQuery({
    queryKey: queryKeys.rides.list({ status: 'OPEN' }),
    queryFn: () => tripsApi.search({ status: 'OPEN' } as any),
    refetchInterval: 15_000,
    staleTime: 10_000,
  });

  // Shared with the notifications tab so the bell badge and the list agree on
  // what's unread — this was previously its own /unread-count query (active
  // paid bookings), a completely different signal from the notifications
  // list's read state, so the dot never cleared even after the rider read
  // everything in the tab.
  const { hasUnread } = useUnreadNotifications();

  const { data: activeBookings } = useQuery({
    queryKey: ['bookings', 'active'],
    queryFn: () => (bookingsApi as any).getActive?.() ?? Promise.resolve([]),
    staleTime: 30_000,
  });
  // Home is a tab and never remounts, so a ride that ended elsewhere left its
  // cached booking here: a "DRIVER ASSIGNED" card hours after the receipt, and
  // tapping it opened Where to (run 48341685883 #18). Re-ask on every focus.
  useFocusEffect(
    useCallback(() => {
      void queryClient.invalidateQueries({ queryKey: ['bookings', 'active'] });
    }, [queryClient]),
  );

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.rides.list({ status: 'OPEN' }) }),
      queryClient.invalidateQueries({ queryKey: ['bookings', 'active'] }),
    ]);
    setRefreshing(false);
  }, [queryClient]);

  // apiClient.get() resolves to the raw axios response — the response
  // interceptor is a pass-through, it does NOT unwrap to response.data (see
  // ride/select.tsx's onSuccess for the same two-level unwrap pattern:
  // response.data is the JSON envelope {success,message,data:{...}}, and the
  // real payload is one level deeper). Skipping this unwrap left `rawTrips`
  // as that envelope object (not an array) whenever the backend actually
  // responded, and `rawTrips.slice(...)` crashed with "undefined is not a
  // function" — only reproducible with a live backend, since without one the
  // query never resolves and rawTrips stayed the [] fallback.
  const tripsBody = (tripsData as any)?.data;
  const realTrips = (tripsBody?.data as any)?.trips ?? tripsBody?.data ?? [];

  // Defence in depth for "I cancelled the ride but the live trip card is still
  // there". The server already excludes cancelled/completed bookings from
  // /bookings/active, and the cancel screen now clears the persisted ride store —
  // but this card is the one surface that can strand a rider in a dead ride (it
  // navigates straight into tracking), and it can also be showing a 30s-stale
  // cached response, or a ride the DRIVER cancelled while this screen sat in the
  // background. So the terminal states are filtered here too, on both the
  // booking and its trip.
  /**
   * A HELD SEAT IS NOT A RIDE — mirrors LIVE_BOOKING_STATUSES on the server.
   *
   * Sharing an invite link holds the remaining seats at SEAT_HELD so nobody
   * takes them mid-share. The deny-list below let that through as a live ride,
   * so a host who opened the invite page and came back found the live-trip card
   * on their home screen for a trip they never finished booking. PENDING is
   * excluded for the same reason: it is a booking row that exists before the
   * rider has committed to it.
   *
   * CONFIRMED is included even though cash bookings keep `paymentStatus:
   * PENDING` — the test is commitment, not cleared funds.
   */
  const LIVE_BOOKING = ['CONFIRMED', 'PAID', 'BOARDED'];
  const TERMINAL_BOOKING = ['CANCELLED', 'COMPLETED', 'NO_SHOW', 'REFUNDED', 'EXPIRED'];
  // NO_DRIVERS_FOUND was missing from this list, and it is the single most
  // likely way an on-demand ride ends. A request that nobody took therefore
  // read as live and drew the card. REASSIGNING is here for the opposite
  // reason: it is not terminal, but the driver has dropped out and the card
  // would name one who is no longer coming.
  const TERMINAL_TRIP = [
    'CANCELLED', 'COMPLETED', 'EXPIRED', 'NO_SHOW', 'NO_DRIVERS_FOUND', 'REASSIGNING',
  ];
  const activeBookingRaw = (activeBookings as any)?.data?.data?.booking ?? null;
  /**
   * A DRIVER IS WHAT MAKES THIS CARD TRUE.
   *
   * The rule is now the one the card actually claims: show it only once the
   * rider and a driver are on the same trip. Everything the card renders —
   * the driver's name, the vehicle, "on the way" — is a statement about a
   * driver, so without one attached every field falls through to its `??`
   * placeholder and the card says "Your driver" and "your destination" about a
   * ride that does not exist. Tapping it opened tracking, which had nothing to
   * track, and bounced the rider to the map.
   *
   * This also makes the terminal lists belt-and-braces rather than the only
   * defence: a REQUESTED trip whose dispatch died before it could be marked
   * terminal has no driver either, so it cannot reach the card by any route.
   *
   * A ride still being searched for is not lost by this — it has its own
   * surface, the pending-request card below, which is honest about having no
   * driver yet. Group and bus trips are unaffected: the driver creates those,
   * so `driverId` is set from the moment the trip exists.
   */
  const activeTripDriverId =
    activeBookingRaw?.trip?.driverId ?? activeBookingRaw?.trip?.driver?.id ?? null;
  const activeBooking =
    activeBookingRaw &&
    activeTripDriverId != null &&
    LIVE_BOOKING.includes(String(activeBookingRaw.status ?? '').toUpperCase()) &&
    // A LIVE CARD NEEDS A LIVE TRIP.
    //
    // "I cancelled, then landed on the index page with the live trip card
    // showing 'Your Driver', 'Confirmed' and 'your destination' — all
    // placeholders." Every one of those strings is this card's `??` fallback,
    // which means it rendered against a booking whose `trip` relation was
    // absent. The terminal filter below could not catch it either: with no
    // trip, `String(undefined).toUpperCase()` is the literal "UNDEFINED",
    // which is in neither terminal list, so a trip-less booking sailed
    // through as though it were healthy.
    //
    // There is nothing to show a rider about a ride with no trip on it. The
    // card is also a navigation target into tracking, so rendering it in that
    // state strands them in a dead ride. Require the relation.
    activeBookingRaw.trip &&
    !TERMINAL_BOOKING.includes(String(activeBookingRaw.status ?? '').toUpperCase()) &&
    !TERMINAL_TRIP.includes(String(activeBookingRaw.trip?.status ?? '').toUpperCase())
      ? activeBookingRaw
      : null;
  // A cold start with a ride under way opens the ride, once per launch. After an
  // iOS kill the rider landed on Home with only a card (run 48341685883 #7); a
  // rider who later goes Home on purpose stays there.
  // Only the FIRST answer counts: a ride booked later in this launch is already
  // on screen, and pushing the trip again would stack a second copy.
  useEffect(() => {
    if (resumedLiveTripThisLaunch || activeBookings === undefined) return;
    resumedLiveTripThisLaunch = true;
    if (activeBooking) goDeeper('/trip?stage=assigned' as any);
  }, [activeBookings, activeBooking]);

  // The booking's `trip.status` is a fetch-time copy; the trip channel is live.
  // The card read "DRIVER ASSIGNED" through a whole ride (run 47116823743 #12).
  const liveSnapshot = useTripStore((s) => s.snapshot);
  const cardTripStatus =
    liveSnapshot && liveSnapshot.tripId === (activeBooking?.tripId ?? activeBooking?.trip?.id)
      ? liveSnapshot.status
      : activeBooking?.trip?.status;

  // searchTrips doesn't exclude trips the rider already booked, so without this
  // filter the trip they just booked (still OPEN/FILLING) could resurface here
  // and tapping it would route right back into the booking they just made.
  const rawTrips: any[] = (Array.isArray(realTrips) ? realTrips : []).filter(
    (t: any) => t.id !== activeBooking?.tripId
  );

  /**
   * The three rails. `boarding` and `scheduled` are the trips the rider can act
   * on right now versus later; `suggested` is everything the split did not
   * claim, so nothing can fall out of the list by being an unexpected status.
   *
   * Sorted by departure inside each rail — the nearest bus first is the only
   * ordering that answers "which one do I run for". The unsorted list put a
   * Thursday bus above one leaving in four minutes purely on row order.
   */
  const { boardingTrips, scheduledTrips, suggestedTrips } = useMemo(() => {
    const byDeparture = (a: any, b: any) =>
      (departureOf(a)?.getTime() ?? Infinity) - (departureOf(b)?.getTime() ?? Infinity);
    const boarding: any[] = [];
    const scheduled: any[] = [];
    const rest: any[] = [];
    for (const t of rawTrips) {
      const status = String(t?.status ?? '').toUpperCase();
      if (status === 'FILLING') boarding.push(t);
      else if (status === 'SCHEDULED') scheduled.push(t);
      else rest.push(t);
    }
    return {
      boardingTrips: boarding.sort(byDeparture),
      scheduledTrips: scheduled.sort(byDeparture),
      suggestedTrips: rest.sort(byDeparture),
    };
  }, [rawTrips]);

  // Center for the tiny non-interactive map preview in the active-ride bento
  // card. Falls back to a fixed default when the booking has no coordinates.
  const activeBookingMapCenter = useMemo<[number, number]>(() => {
    const lng = activeBooking?.originLng ?? activeBooking?.pickupLng ?? activeBooking?.route?.originLng;
    const lat = activeBooking?.originLat ?? activeBooking?.pickupLat ?? activeBooking?.route?.originLat;
    if (typeof lng === 'number' && typeof lat === 'number') return [lng, lat];
    return DEFAULT_MAP_CENTER;
  }, [activeBooking]);

  const firstName = (user as any)?.firstName ?? (user as any)?.name?.split(' ')[0] ?? 'there';
  const initials = (firstName[0] ?? 'U').toUpperCase();

  const { morphTo } = useMorph();

  // MorphSource hides its children while a morph flight is in the air and
  // only un-hides via morphBack/the target-timeout fallback (see
  // MorphSourceHandle doc in packages/ui/src/morph/MorphSource.tsx). The
  // "Where to?" pill morphs into /trip's search stage, but that stage's
  // "Schedule" CTA pushes /ride/schedule forward — a totally different
  // screen, not the morph target's own back/close control — so morphBack
  // never fires. After scheduling completes and the rider is routed to
  // /scheduled-rides and back here, the pill was left invisible forever.
  // Self-heal on every focus so it's back regardless of how the rider
  // wandered away from the search stage.
  const whereToSourceRef = useRef<MorphSourceHandle>(null);
  const activeRideSourceRef = useRef<MorphSourceHandle>(null);
  const pendingRequestSourceRef = useRef<MorphSourceHandle>(null);

  // A trip request the rider walked away from is still live on the server, so
  // the home screen has to surface it — otherwise Back from the request screen
  // looks like the request was abandoned.
  const storedPendingRequestId = useRideStore((s) => s.pendingTripRequestId);
  const pendingRequestDestination = useRideStore((s) => s.pendingTripRequestDestination);
  const setPendingTripRequest = useRideStore((s) => s.setPendingTripRequest);

  /**
   * THE SERVER IS WHO KNOWS WHETHER THIS RIDER HAS A RIDE.
   *
   * BUGFIX ("on the homepage there's no live trip card saying the trip has been
   * created and is actively looking for drivers"). The card below was gated
   * purely on `pendingTripRequestId`, a value written into the local store by
   * `RequestStage` immediately after a successful response. So it existed only
   * when this device saw that response — and the reported case is precisely the
   * one where it did not: the request timed out on the client while succeeding
   * on the server. The trip was live, dispatch was cascading, and home showed a
   * clean slate. Reinstalling the app or booking from another entry point had
   * the same effect for the same reason.
   *
   * `/rides/active` already exists and is the one-call rehydration endpoint. Ask
   * it, and adopt whatever it says — the local value is now a cache of the
   * answer rather than the answer itself.
   */
  const { data: activeRideData, isSuccess: activeRideAnswered } = useQuery({
    queryKey: ['rides', 'active'],
    queryFn: () => ridesApi.active(),
    // Short: this is what tells the rider their request survived, so it should
    // appear on the first poll after a timeout rather than the next screen.
    refetchInterval: 10_000,
    staleTime: 5_000,
  });
  const serverActiveTrip = (activeRideData as any)?.trip ?? null;
  const serverActiveTripId: string | null = serverActiveTrip?.tripId ?? serverActiveTrip?.id ?? null;

  useEffect(() => {
    if (!serverActiveTripId || serverActiveTripId === storedPendingRequestId) return;
    /**
     * NAME THE RIDE, OR NAME NOTHING — never the placeholder.
     *
     * BUGFIX (half of "the rider is stuck on finding you a trip and it shows
     * 'your destination'"). This read one field, `dropoff.address`, which is
     * null for every ride booked from a dropped pin the geocoder could not name.
     * The card's `?? 'Your destination'` then rendered the placeholder as if it
     * were the place, so the one card telling a rider what is happening to them
     * could not say where they were going.
     */
    const d = serverActiveTrip?.dropoff ?? null;
    const label =
      (typeof d?.address === 'string' && d.address.trim()) ||
      (typeof (serverActiveTrip as any)?.dropoffAddress === 'string' && (serverActiveTrip as any).dropoffAddress.trim()) ||
      (Number.isFinite(d?.lat) && Number.isFinite(d?.lng)
        ? `${Number(d.lat).toFixed(4)}, ${Number(d.lng).toFixed(4)}`
        : null);
    setPendingTripRequest(serverActiveTripId, label || null);
  }, [serverActiveTripId, storedPendingRequestId, serverActiveTrip, setPendingTripRequest]);

  /**
   * …AND THE SERVER IS ALSO WHO KNOWS WHEN THE RIDE STOPPED EXISTING.
   *
   * BUGFIX ("i tap the live finding-your-driver card, it opens the requesting
   * page then quickly redirects back to the homepage", and then "i came back and
   * the card is gone"). The adoption effect above is one-directional: it copies
   * the server's answer into the local store when there IS a ride, and never
   * looks again when there is not. `pendingRequestId` then falls back to the
   * stale stored id — so a request that expired, was cancelled, or found no
   * driver kept its card on the home screen, pointing at a trip id the trip
   * surface correctly refuses to open. Tap, flash, bounce.
   *
   * Gated on `isSuccess` rather than on `!serverActiveTripId` alone: a failed or
   * still-loading `/rides/active` also has no trip in it, and clearing on those
   * would delete a live request every time the rider opened home on a bad
   * connection.
   *
   * The toast matters as much as the clear. A card that silently vanishes is the
   * second half of the same report; the rider is owed the reason and the
   * reassurance that they were not charged.
   */
  useEffect(() => {
    if (!activeRideAnswered) return;
    if (serverActiveTripId) return;
    if (!storedPendingRequestId) return;
    setPendingTripRequest(null, null);
    // WHY it ended is told by the away feed (hooks/useAwayOutcomes) — one
    // owner, so a toast here and a sheet there can never say it twice.
  }, [activeRideAnswered, serverActiveTripId, storedPendingRequestId, setPendingTripRequest]);

  /**
   * A RIDE THAT ENDED WHILE THE APP WAS CLOSED STILL GETS ITS ENDING.
   *
   * BUGFIX ("if im on a trip and it ends with the app being closed, when its
   * opened, it should show a screen that says the trip ended and to rate… it
   * should be accountable"). The COMPLETED hand-off lives on a socket frame
   * (TripStatusListener), and a killed app never receives it — so reopening
   * landed on home with a persisted booking for a ride that was over. When the
   * server says there is no live ride but this device still holds a booking,
   * ask the trip once: completed → its receipt; ended any other way → drop it.
   */
  // The PERSISTED booking — the server-derived `activeBooking` above already
  // drops a completed trip, which is exactly the one this needs to see.
  const storedBooking = useRideStore((s) => s.activeBooking);
  const endedCheckRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeRideAnswered || serverActiveTripId || storedPendingRequestId) return;
    const tripId: string | null = (storedBooking as any)?.tripId ?? null;
    if (!tripId || endedCheckRef.current === tripId) return;
    endedCheckRef.current = tripId;
    // Only the local cleanup lives here now: the ending itself (receipt to
    // rate, no-show, cancellation) is announced by the away feed.
    void tripsApi
      .getById(tripId)
      .then((res: any) => {
        const status = res?.data?.data?.trip?.status ?? res?.data?.data?.status ?? null;
        if (['COMPLETED', 'CANCELLED', 'NO_SHOW', 'EXPIRED', 'NO_DRIVERS_FOUND'].includes(status)) {
          useRideStore.getState().setActiveBooking(null);
        }
      })
      .catch(() => {});
  }, [activeRideAnswered, serverActiveTripId, storedPendingRequestId, storedBooking]);

  // The stored id is a CACHE of the server's answer, so it may only be trusted
  // while the server has not contradicted it. Once `/rides/active` has answered,
  // its verdict wins outright.
  const pendingRequestId = activeRideAnswered
    ? serverActiveTripId
    : (storedPendingRequestId ?? serverActiveTripId);

  /**
   * WHAT THE LIVE CARD IS ABOUT — asked, not assumed.
   *
   * BUGFIX ("when i went back to the homepage it was showing me a finding your
   * driver card and when i clicked on it, it took me to the live tracking
   * page"). `/rides/active` answers for ANY live seat — including an unpaid
   * hold on a trip a driver created, which already has its driver. The card
   * called every one of them "finding your driver" and opened the request
   * surface, which then (correctly) showed tracking. Three kinds now:
   *   searching → no driver yet, the request surface;
   *   hold      → a seat you have not paid for, back to that trip to finish;
   *   ride      → a booked ride, its live surface.
   */
  const serverTripStatus: string | null = serverActiveTrip?.status ?? null;
  const serverBookingStatus: string | null = serverActiveTrip?.booking?.status ?? null;
  const liveCardKind: 'searching' | 'hold' | 'ride' =
    !serverTripStatus || ['REQUESTED', 'MATCHING', 'REASSIGNING'].includes(serverTripStatus)
      ? 'searching'
      : serverBookingStatus === 'SEAT_HELD' || serverBookingStatus === 'PENDING'
        ? 'hold'
        : 'ride';

  const { data: scheduledData } = useQuery({
    queryKey: ['trips', 'scheduled'],
    queryFn: () => tripsApi.getScheduledRides(),
    refetchInterval: 60000,
  });
  /** Soonest scheduled ride that is still going to happen. */
  const nextScheduledIntent = useMemo(() => {
    const list: any[] = (scheduledData as any)?.data?.data?.intents ?? [];
    return (
      list
        .filter((i) => ['PENDING', 'DISPATCHED', 'MATCHED'].includes(i.status))
        .sort((a, b) => new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime())[0] ?? null
    );
  }, [scheduledData]);
  useFocusEffect(
    useCallback(() => {
      whereToSourceRef.current?.show();
      activeRideSourceRef.current?.show();
    }, [])
  );

  const handleWhereTo = () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    // Container-transform: the pill flies into the trip surface's search card
    // (route uses animation 'none' + transparentModal, see root _layout).
    morphTo('where-to-pill', () => goDeeper('/trip?stage=search' as any), {
      landingKey: TRIP_SEARCH_LANDING,
    });
  };

  const handleQuickAction = (id: string) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const routes: Record<string, string> = {
      board:    '/ride/board-code',
      scan:     '/profile/scan-pay',
      saved:    '/profile/saved-places',
      schedule: '/ride/schedule',
      promos:   '/profile/promotions',
      wallet:   '/profile/wallet',
    };
    if (routes[id]) goDeeper(routes[id] as any);
  };

  return (
    /*
      ── WHY THIS SCREEN IS WRAPPED ─────────────────────────────────────────
      "Clicking on a trip card of the homepage of the rider app and going back
      to the homepage — it's laggy and jumps back."

      The jump was this screen re-introducing itself. Every card below carried
      `entering={FadeIn.delay(i * 60)}`, which replays on any commit that
      recreates the element — and coming back from a push does exactly that, via
      the focus refetch. So the rider watched a list they had already seen fade
      in a second time, on top of the pop animation.

      `SmoothScreen` knows the difference between arriving and returning, and
      `SmoothIn` below asks it. First visit: the stagger, after the transition
      has finished. Every visit after: already there, no animation at all.
      `eager` because this is a tab, not a push — there is nothing to defer
      behind, only the entrance bookkeeping to get right.
    */
    <SmoothScreen eager style={{ backgroundColor: 'transparent' }}>
    <View style={[styles.root, { backgroundColor: 'transparent' }]}>
      {/* ── Header ───────────────────────────────────────── */}
      {/*
        NO SCRIM AT ALL. THE HEADER IS THE BACKGROUND.

        This used to paint a gradient scrim that was fully OPAQUE at the status
        bar and faded out past the header's bottom edge. It solved legibility,
        and it cost the two things the header is sitting in front of:

          "make the header part of the homepage transparent. right now it's
           having a visible black background which kills the skia background
           from bleeding thru. if you remove the dark background, the where to
           field glow border wouldn't be showing as cut out on the top part
           since it's bleeding thru effortlessly."

        Both halves of that are right. An opaque band across the top is a black
        bar over a full-screen ambient shader, and it is also the hard edge the
        Where-To halo appeared to be notched out of — a soft glow meeting an
        opaque rectangle reads as a cut, whatever the rectangle is made of.

        Legibility is now carried by the controls themselves rather than by the
        ground behind them: the avatar and the bell are on the app's own card
        surface with a real rim (see `avatarBtn` / `notifBtn`), and the greeting
        keeps a tight dark halo via `textShadow*` on `greetingHeadline`. Type on
        a shadow stays readable at every point in the beam's cycle without
        putting a panel between the user and the background.

        The halo's own headroom is handled where it belongs — inside the
        ScrollView that clips it. See `scroll` / `scrollContent` below.
      */}
      <View style={[styles.header, { paddingTop: insets.top + 12 }]}>
        {/* THE UPLOADED PHOTO, NOT ALWAYS THE INITIAL.
            This rendered `<Text>{initials}</Text>` unconditionally, so a rider
            who had uploaded a profile picture saw it on the profile tab and a
            generic letter here. `Avatar` already owns the uri-then-initials
            fallback that the profile screen open-codes, so the two screens now
            answer the same question the same way. */}
        <Pressable
          style={styles.avatarBtn}
          hitSlop={4}
          onPress={() => goDeeper('/(tabs)/account' as any)}
          accessibilityLabel="Account"
         accessibilityRole="button">
          {user?.avatarUrl ? (
            <Avatar uri={user.avatarUrl} name={firstName} size={AVATAR_SIZE} />
          ) : (
            <Text style={styles.avatarInitials}>{initials}</Text>
          )}
        </Pressable>

        <Text style={styles.greetingHeadline} numberOfLines={1}>
          {getGreeting()}, {firstName}
        </Text>

        <Pressable
          style={styles.notifBtn}
          onPress={() => goDeeper('/(tabs)/notifications' as any)}
          accessibilityLabel="Notifications"
        >
          <Ionicons name="notifications" size={21} color={colors.onSurface} />
          {hasUnread && <View style={styles.notifDot} />}
        </Pressable>
      </View>

      {/* ── Content ──────────────────────────────────────── */}
      <ScrollView
        style={styles.scroll}
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.scrollContent}
        {...backgroundScrollPauseProps}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={colors.primary}
          />
        }
      >
        {/*
          The operator's announcement, and the booking kill switch.

          Both come from `GET /v1/config/public`, which nothing used to call —
          the admin console could set an announcement or close the platform and
          no phone ever heard about it. The switch is enforced server-side too
          (middleware/killSwitch.js); this only makes the refusal legible before
          the rider has typed a destination.
        */}
        {platformConfig.announcement ? (
          <Animated.View entering={FadeIn.duration(250)} style={{ marginBottom: spacing.lg }}>
            <AnnouncementBanner
              text={platformConfig.announcement.text}
              level={platformConfig.announcement.level}
              surfaceColor={colors.surfaceCard}
            />
          </Animated.View>
        ) : null}
        {!platformConfig.bookingEnabled ? (
          <Animated.View entering={FadeIn.duration(250)} style={{ marginBottom: spacing.lg }}>
            <AnnouncementBanner
              text="EyeGo is not taking new bookings right now. Trips already running are unaffected."
              level="warning"
              surfaceColor={colors.surfaceCard}
            />
          </Animated.View>
        ) : null}

        {/* Where To Search Bar */}
        <Animated.View entering={FadeIn.duration(250)}>
          <MorphSource
            ref={whereToSourceRef}
            id="where-to-pill"
            borderRadius={24}
            backgroundColor={colors.surfaceCard}
          >
            <WhereToPressable onPress={handleWhereTo} colors={colors} styles={styles} />
          </MorphSource>
        </Animated.View>

        {/* What do you want to do? (client 2026-10-29, item 8) */}
        <ProductPicker colors={colors} />

        {/* Quick Action Circles */}
        <Animated.View entering={FadeIn.delay(80).duration(250)}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.quickActionsRow}
          >
            {QUICK_ACTIONS.map((action) => (
              <Pressable
                key={action.id}
                style={({ pressed }) => [styles.quickActionItem, pressed && { opacity: 0.7 }]}
                onPress={() => handleQuickAction(action.id)}
                accessibilityRole="button"
                accessibilityLabel={action.label}
              >
                <View style={styles.quickActionCircle}>
                  <Ionicons name={action.icon} size={24} color={colors.onSurface} />
                </View>
                <Text style={styles.quickActionLabel}>{action.label}</Text>
              </Pressable>
            ))}
          </ScrollView>
        </Animated.View>

        {/* Active Ride Bento Card — morphs into the persistent trip surface
            (container-transform, same engine as the where-to pill above)
            instead of a plain push, so it reads as one continuous surface.
            Both morph into the SAME route now, which is the point: the map
            behind them is one instance that never remounts between them. */}
        {activeBooking && (
          <MorphSource ref={activeRideSourceRef} id="home-active-ride" borderRadius={24} backgroundColor={colors.surfaceCard}>
          <Pressable
            onPress={() => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              morphTo('home-active-ride', () => goDeeper('/trip?stage=assigned' as any));
            }}
           accessibilityRole="button">
          <Animated.View entering={FadeIn.duration(250)} style={styles.activeBentoCard}>
            {/* Small non-interactive map preview area */}
            <View style={styles.activeBentoMapArea}>
              <MapboxGL.MapView
                style={StyleSheet.absoluteFillObject}
                styleURL={isDark ? eyegoDarkStyle : eyegoLightStyle}
                androidView="texture"
                zoomEnabled={false}
                scrollEnabled={false}
                rotateEnabled={false}
                pitchEnabled={false}
                logoEnabled={false}
                attributionEnabled={false}
                compassEnabled={false}
                scaleBarEnabled={false}
              >
                {/* A window onto the city, tilted like the share page. */}
                <MapboxGL.Camera
                  centerCoordinate={activeBookingMapCenter}
                  zoomLevel={15}
                  pitch={50}
                  heading={-16}
                  animationMode="none"
                />
              </MapboxGL.MapView>
              {/* Was a hardcoded "IN PROGRESS" — it said so over a ride that
                  had not started, and over one that had just been cancelled. */}
              <View style={styles.activeBentoRouteChip}>
                <View style={styles.activeBentoDot} />
                <Text style={styles.activeBentoStatusText}>
                  {activeBookingStatusLabel(cardTripStatus) ?? 'LIVE'}
                </Text>
              </View>
              {/* Gradient fade blending the map into the docked card below */}
              <LinearGradient
                colors={['transparent', colors.surfaceCard]}
                style={styles.activeBentoMapFade}
                pointerEvents="none"
              />
            </View>
            {/* Driver + Route Info — docked over the map, pulled up to overlap it */}
            <View style={styles.activeBentoBody}>
              <View style={styles.activeBentoTopRow}>
                <View style={styles.activeBentoDriverLeft}>
                  <Avatar
                    uri={activeBooking.trip?.driver?.profilePhoto}
                    name={activeBooking.trip?.driver?.name}
                    size={44}
                    borderColor={colors.rimLight}
                  />
                  <View>
                    <Text style={styles.activeBentoDriverName} numberOfLines={1}>
                      {activeBooking.trip?.driver?.name ?? 'Your Driver'}
                    </Text>
                    <Text style={styles.activeBentoDriverMeta}>
                      {activeBooking.trip?.vehicle
                        ? `${activeBooking.trip.vehicle.make} ${activeBooking.trip.vehicle.model}`
                        : '—'}
                    </Text>
                  </View>
                </View>
                <View style={{ alignItems: 'flex-end' }}>
                  {activeBookingStatusLabel(cardTripStatus) ? (
                    <Text style={styles.activeBentoAway}>
                      {activeBookingStatusLabel(cardTripStatus)}
                    </Text>
                  ) : null}
                </View>
              </View>
              <View style={styles.activeBentoDestRow}>
                <Ionicons name="navigate-outline" size={15} color={colors.tierComfort} />
                <Text style={styles.activeBentoDestText} numberOfLines={1}>
                  {activeBooking.trip?.route?.destinationName ?? 'Your destination'}
                </Text>
              </View>
            </View>
          </Animated.View>
          </Pressable>
          </MorphSource>
        )}

        {/* Pending trip request — item 5. Backing out of the request screen used
            to leave nothing behind, so a rider who tapped Back had no way to see
            (or get back to) the request that was still running. Same
            container-transform treatment as the active-ride card above, so it
            morphs back into the request surface rather than hard-pushing. */}
        {!activeBooking && pendingRequestId && (
          <MorphSource
            ref={pendingRequestSourceRef}
            id="home-pending-request"
            borderRadius={24}
            backgroundColor={colors.surfaceCard}
          >
            <Pressable
              onPress={() => {
                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                if (liveCardKind === 'hold') {
                  goDeeper(`/ride/${pendingRequestId}` as any);
                  return;
                }
                morphTo('home-pending-request', () =>
                  goDeeper(
                    `/trip?stage=request&morphId=home-pending-request&resumeRequestId=${pendingRequestId}` as any,
                  ),
                );
              }}
             accessibilityRole="button">
              <Animated.View entering={FadeIn.duration(250)} style={styles.statusBentoCard}>
                <GradientGlowBorder
                  palette="green"
                  fillColor={colors.surfaceCard}
                  borderRadius={24}
                  glow
                  style={styles.statusBentoInner}
                >
                  <View style={styles.statusBentoRow}>
                    <View style={[styles.statusBentoIcon, { backgroundColor: withOpacity(colors.primary, 0.12) }]}>
                      <Ionicons
                        name={liveCardKind === 'searching' ? 'search' : liveCardKind === 'hold' ? 'time-outline' : 'car-sport-outline'}
                        size={20}
                        color={colors.primary}
                      />
                    </View>
                    <View style={{ flex: 1 }}>
                      <View style={styles.statusBentoLabelRow}>
                        <View style={[styles.statusBentoDot, { backgroundColor: colors.primary }]} />
                        <Text style={styles.statusBentoLabel}>
                          {liveCardKind === 'searching'
                            ? 'FINDING YOUR DRIVER'
                            : liveCardKind === 'hold'
                              ? 'SEAT ON HOLD · TAP TO FINISH BOOKING'
                              : 'YOUR RIDE'}
                        </Text>
                      </View>
                      <Text style={styles.statusBentoTitle} numberOfLines={1}>
                        {pendingRequestDestination ?? 'Your destination'}
                      </Text>
                    </View>
                    <Ionicons name="chevron-forward" size={18} color={colors.onSurfaceVariant} />
                  </View>
                </GradientGlowBorder>
              </Animated.View>
            </Pressable>
          </MorphSource>
        )}

        {/* Next scheduled ride — item 6. The rider had to go digging in Activity
            to find out they had one booked at all. */}
        {nextScheduledIntent && (
          <Pressable
            onPress={() => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              goDeeper(`/scheduled/${nextScheduledIntent.id}` as any);
            }}
           accessibilityRole="button">
            {/**
              * THE RIDER'S OWN NEXT DEPARTURE — the one scheduled thing on this
              * screen that is already theirs.
              *
              * BUGFIX, part of "the way you've made the scheduled section and
              * all, it's not nice". This was a grey icon tile, a label and a
              * chevron inside a ring with `glow={false}` — visually the same row
              * as "Finding your driver" above it, with nothing to say it belongs
              * to the rider rather than being another thing on offer.
              *
              * It now wears the same boarding-pass grammar as the rail below —
              * departure on the left, tear line, destination on the right — so
              * the two read as one system, and it keeps the comfort ring LIT
              * because unlike the rail it is a single card and can afford the
              * bloom. The countdown is the point: a rider glancing at this wants
              * "in 2 h 40", not a formatted date they have to subtract from now.
              */}
            <Animated.View entering={FadeIn.duration(250)} style={styles.statusBentoCard}>
              <GradientGlowBorder
                palette="comfort"
                fillColor={colors.surfaceCard}
                borderRadius={24}
                glow
                glowIntensity={0.7}
                maxGlowRadius={16}
                style={styles.statusBentoInner}
              >
                <View style={styles.schedRow}>
                  <View style={styles.schedStub}>
                    <Text style={[styles.schedDay, { color: colors.tierComfort }]} numberOfLines={1}>
                      {departureParts({ departureTime: nextScheduledIntent.scheduledAt }).day.toUpperCase()}
                    </Text>
                    <StubTime time={departureParts({ departureTime: nextScheduledIntent.scheduledAt }).time} styles={styles} />
                    <Text style={styles.schedAway} numberOfLines={1}>
                      {departureParts({ departureTime: nextScheduledIntent.scheduledAt }).away ?? ''}
                    </Text>
                  </View>

                  <View style={styles.schedPerf} />

                  <View style={styles.schedBody}>
                    <View style={styles.statusBentoLabelRow}>
                      <View style={[styles.statusBentoDot, { backgroundColor: colors.tierComfort }]} />
                      <Text style={styles.statusBentoLabel}>
                        {nextScheduledIntent.status === 'MATCHED' ? 'DRIVER CONFIRMED' : 'YOUR SCHEDULED RIDE'}
                      </Text>
                    </View>
                    <Text style={styles.schedDest} numberOfLines={1}>
                      {nextScheduledIntent.route?.destinationName ?? 'Your destination'}
                    </Text>
                  </View>

                  <View style={[styles.schedGo, { backgroundColor: withOpacity(colors.tierComfort, 0.12), borderColor: withOpacity(colors.tierComfort, 0.27) }]}>
                    <Ionicons name="arrow-forward" size={13} color={colors.tierComfort} />
                  </View>
                </View>
              </GradientGlowBorder>
            </Animated.View>
          </Pressable>
        )}

        {/**
         * ── THREE RAILS, NOT ONE ────────────────────────────────────────
         *
         * Boarding first, because it is the only one a rider can act on in the
         * next few minutes; then what is scheduled for later; then the general
         * suggestions. Each keeps its own heading, accent and departure chip so
         * the answer to "can I get on this now?" is visible without opening
         * anything. See `groupOf` / `departureLabel` above.
         *
         * The TOP PICK sweep stays at one card per screen — it is the animated
         * ring, and `GradientGlowBorder`'s own note is that rotating more than
         * one of them costs frames — so it goes to the first boarding trip if
         * there is one, and to the first suggestion otherwise.
         */}
        {tripsLoading && (
          <View style={styles.suggestedSection}>
            <ShinyText baseColor={colors.onSurface} textStyle={styles.sectionTitle}>Finding rides near you</ShinyText>
            <View style={{ gap: spacing.sm }}>
              {[1, 2].map((i) => (
                <Skeleton key={i} style={styles.skeletonCard} />
              ))}
            </View>
          </View>
        )}

        {!tripsLoading && rawTrips.length === 0 && (
          <View style={styles.suggestedSection}>
            <ShinyText baseColor={colors.onSurface} textStyle={styles.sectionTitle}>Suggested for you</ShinyText>
            <View style={styles.emptyState}>
              <Ionicons name="car-outline" size={36} color={colors.outline} />
              {/* These rails are shared rides leaving soon, not on-demand cars:
                  "No rides available" read as "can't book" (run 47369209373 #3). */}
              <Text style={styles.emptyText}>No shared rides leaving soon</Text>
              <Text style={styles.emptyHint}>Book your own with Where to? above</Text>
            </View>
          </View>
        )}

        {!tripsLoading && boardingTrips.length > 0 && (
          <View style={styles.suggestedSection}>
            <SectionHeading
              title="Boarding now"
              subtitle="Driver is at the pickup point filling seats"
              accent={BOARDING_ACCENT}
              count={boardingTrips.length}
              colors={colors}
              styles={styles}
              shiny
            />
            {boardingTrips.slice(0, RAIL_PREVIEW).map((trip: any, idx: number) => (
              <SmoothIn key={trip.id ?? `b${idx}`} index={idx}>
                {/* The card grows into the ride page (the same morph Activity's cards use). */}
                <MorphSource id={`ride-card-${trip.id}`} borderRadius={20} backgroundColor={colors.surfaceCard}>
                <SuggestedTripCard
                  trip={trip}
                  group="boarding"
                  featured={idx === 0}
                  onPress={() => {
                    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                    morphTo(`ride-card-${trip.id}`, () => goDeeper(`/ride/${trip.id}`));
                  }}
                  colors={colors}
                  styles={styles}
                />
                </MorphSource>
              </SmoothIn>
            ))}
            <SeeAllRow
              count={boardingTrips.length}
              group="boarding"
              accent={BOARDING_ACCENT}
              colors={colors}
              styles={styles}
            />
          </View>
        )}

        {!tripsLoading && scheduledTrips.length > 0 && (
          <View style={styles.suggestedSection}>
            <SectionHeading
              title="Departing later"
              subtitle="Reserve a seat now and be there when it leaves"
              accent={colors[SCHEDULED_ACCENT_TOKEN]}
              count={scheduledTrips.length}
              colors={colors}
              styles={styles}
            />
            {scheduledTrips.slice(0, RAIL_PREVIEW).map((trip: any, idx: number) => (
              <SmoothIn key={trip.id ?? `s${idx}`} index={idx}>
                {/* The card grows into the ride page (the same morph Activity's cards use). */}
                <MorphSource id={`ride-card-${trip.id}`} borderRadius={20} backgroundColor={colors.surfaceCard}>
                {/* A boarding pass, not another suggestion row — see
                    `ScheduledTripCard` for why this rail has its own layout. */}
                <ScheduledTripCard
                  trip={trip}
                  onPress={() => {
                    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                    morphTo(`ride-card-${trip.id}`, () => goDeeper(`/ride/${trip.id}`));
                  }}
                  colors={colors}
                  styles={styles}
                />
                </MorphSource>
              </SmoothIn>
            ))}
            <SeeAllRow
              count={scheduledTrips.length}
              group="scheduled"
              accent={colors[SCHEDULED_ACCENT_TOKEN]}
              colors={colors}
              styles={styles}
            />
          </View>
        )}

        {!tripsLoading && suggestedTrips.length > 0 && (
          <View style={styles.suggestedSection}>
            <SectionHeading
              title="Suggested for you"
              subtitle="Going roughly your way"
              accent={colors.primary}
              count={suggestedTrips.length}
              colors={colors}
              styles={styles}
              shiny
            />
            {suggestedTrips.slice(0, RAIL_PREVIEW).map((trip: any, idx: number) => (
              <SmoothIn key={trip.id ?? `g${idx}`} index={idx}>
                {/* The card grows into the ride page (the same morph Activity's cards use). */}
                <MorphSource id={`ride-card-${trip.id}`} borderRadius={20} backgroundColor={colors.surfaceCard}>
                <SuggestedTripCard
                  trip={trip}
                  group={groupOf(trip)}
                  featured={boardingTrips.length === 0 && idx === 0}
                  onPress={() => {
                    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                    morphTo(`ride-card-${trip.id}`, () => goDeeper(`/ride/${trip.id}`));
                  }}
                  colors={colors}
                  styles={styles}
                />
                </MorphSource>
              </SmoothIn>
            ))}
            <SeeAllRow
              count={suggestedTrips.length}
              group="suggested"
              accent={colors.primary}
              colors={colors}
              styles={styles}
            />
          </View>
        )}

        {/*
          A MAP OF ONE THING IS NOT A MAP.

          BUGFIX ("the only time Browse all rides on a map should show is when
          it's 2 or more rides. If it's just one, leave it and show just the one
          card of the trip on the homepage like it previously does").

          Exactly right. "Browse all 1 rides on a map" is bad copy AND a bad
          offer: the rail above is already showing that single ride as a card
          with its route, its time and its price, and sending the rider to a map
          view to look at one pin is strictly less information for an extra
          screen. The row earns its place when there is a board to survey.
        */}
        {!tripsLoading && rawTrips.length > 1 && (
          <Pressable
            onPress={() => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              goDeeper('/browse/all');
            }}
            accessibilityRole="button"
            accessibilityLabel={`Browse all ${rawTrips.length} rides on a map`}
            style={({ pressed }) => [styles.browseAll, pressed && { opacity: 0.8 }]}
          >
            <Ionicons name="map-outline" size={16} color={colors.onSurface} />
            <Text style={styles.browseAllText}>Browse all {rawTrips.length} rides on a map</Text>
            <Ionicons name="arrow-forward" size={14} color={colors.onSurfaceVariant} />
          </Pressable>
        )}

        <View style={{ height: TAB_BAR_BASE_HEIGHT + insets.bottom + 24 }} />
      </ScrollView>

      {/*
        "YOUR DRIVER CANCELLED", WHERE THE RIDER WILL ACTUALLY SEE IT.

        Mounted here rather than in the root layout on purpose: this is the
        screen the rider lands on when a ride is taken away from them, and the
        sheet has to arrive AFTER the trip surface has finished retiring — not
        over the top of it while it is still tearing down. It renders nothing
        until `rideEnded.store` holds a notice. See that file for why the
        existing toast was never read.
      */}
      <RideEndedSheet />
    </View>
    </SmoothScreen>
  );
}

/** Header control height — avatar and bell are both this tall. */
const HEADER_H = 40;
const AVATAR_SIZE = 40;
/**
 * Headroom reserved INSIDE the ScrollView for the Where-To halo, and the
 * matching negative offset that keeps the card where it has always sat.
 *
 * Must be >= `maxGlowRadius` on the GlowSearchPressable above (18), or the top
 * of the halo is sliced flat at the scroll viewport's clip edge.
 */
const HALO_HEADROOM = 22;
/** The card's original gap below the header. HALO_HEADROOM - this = the pull-up. */
const WHERE_TO_GAP = 8;

const makeStyles = (colors: Colors) => StyleSheet.create({
  root: { flex: 1 },

  // ─── Header ──────────────────────────────────────────────
  header: {
    // Above the scroll view, which is pulled up underneath it so the Where-To
    // halo has somewhere to paint.
    zIndex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 20,
    // The Where-To bar lives inside the ScrollView below, a ScrollView clips to
    // its own bounds, and the bar's glow is an iOS shadow that paints ABOVE the
    // bar. If the halo reaches further than `scrollContent.paddingTop`, its top
    // is sliced off flat at the viewport edge — and a hard horizontal line where
    // a soft glow should be reads exactly like a notch cut out of the header.
    //
    // Solved by `HALO_HEADROOM` on the scroll view rather than by moving the
    // card: the padding gives the halo room INSIDE the clip bounds and the
    // matching negative `marginTop` puts the card back at its original 12 + 8 pt.
    // Nothing clips, and nothing moved.
    paddingBottom: 12,
    gap: 10,
  },
  /**
   * The avatar and bell used a ~13 %-alpha brand tint on a ~20 %-alpha brand
   * rim, which over the lit green background left both reading as faint smudges
   * ("make the bell/profile picture ok as well so they don't look faint"). They
   * are now on the app's own card surface with a real rim, so they read as
   * controls at any point in the background's cycle rather than only over the
   * dark part of it. `overflow: 'hidden'` clips a square uploaded photo to the
   * circle.
   */
  avatarBtn: {
    width: AVATAR_SIZE,
    height: AVATAR_SIZE,
    borderRadius: AVATAR_SIZE / 2,
    backgroundColor: withOpacity(colors.surfaceCard, 0.92),
    borderWidth: 1.5,
    borderColor: withOpacity(colors.primary, 0.55),
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    overflow: 'hidden',
  },
  avatarInitials: {
    fontFamily: fonts.semiBold,
    fontSize: 15,
    lineHeight: 20,
    color: colors.primary,
  },
  greetingHeadline: {
    flex: 1,
    fontFamily: fonts.displayMedium,
    fontSize: 19,
    lineHeight: 25,
    color: colors.onSurface,
    letterSpacing: -0.2,
    // The header paints no ground of its own any more (see the render site), so
    // this halo is the whole of the greeting's legibility: it has to hold at the
    // moment the light beam sweeps directly behind the text.
    textShadowColor: 'rgba(0,0,0,0.7)',
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 7,
  },
  notifBtn: {
    width: HEADER_H,
    height: HEADER_H,
    borderRadius: HEADER_H / 2,
    // Was 50 % of an already-translucent container colour, i.e. barely there.
    backgroundColor: withOpacity(colors.surfaceCard, 0.92),
    borderWidth: 1,
    borderColor: colors.rimLight,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  notifDot: {
    position: 'absolute',
    top: 8,
    right: 8,
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: colors.primary,
    shadowColor: colors.primary,
    shadowOpacity: 0.6,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 0 },
  },

  // ─── Scroll ───────────────────────────────────────────────
  /**
   * Pulled up by exactly the headroom `scrollContent.paddingTop` adds.
   *
   * "i know i told you to give a little space to the where to field on the
   * homepage but now it's looking awkward, revert it to the initial position."
   *
   * The space was not decoration — it was the fix for the Where-To glow being
   * sliced flat at the ScrollView's clip edge (which read as a cutout in the
   * header above it). Simply reverting `paddingTop` to 8 would bring the notch
   * straight back.
   *
   * The two requirements are only in conflict if the padding has to move the
   * card. It doesn't: the padding exists so the halo has somewhere to paint
   * INSIDE the scroll bounds, and moving the whole scroll view up by the same
   * amount keeps that headroom while putting the card back exactly where it
   * used to sit. 52 − 44 = 8 pt below the header, the original position.
   */
  scroll: {
    flex: 1,
    // Pulled up by exactly the headroom `scrollContent.paddingTop` adds, so the
    // card's position on screen is unchanged while the halo gains room to paint
    // inside the clip bounds. Now that the header paints nothing, the part of
    // the glow that reaches up here bleeds behind it instead of being cut by it.
    marginTop: -(HALO_HEADROOM - WHERE_TO_GAP),
  },
  scrollContent: {
    paddingHorizontal: 20,
    // >= the GlowSearchPressable's `maxGlowRadius` (18). This is the ONLY thing
    // standing between the Where-To halo and a flat slice across its top edge.
    paddingTop: HALO_HEADROOM,
    gap: 16,
    paddingBottom: 8,
  },

  // ─── Where To (glass panel) ───────────────────────────────
  whereToCard: {
    // Background, ring, and glow are drawn by GlowSearchPressable's
    // GradientGlowBorder — this only supplies layout.
    flexDirection: 'row',
    alignItems: 'center',
    padding: spacing.sm,
    gap: spacing.base,
  },
  whereToIconWrap: {
    width: 44,
    height: 44,
    borderRadius: 14,
    backgroundColor: colors.surfaceContainerHigh,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  whereToTextWrap: { flex: 1 },
  whereToTitle: {
    fontFamily: fonts.medium,
    fontSize: 16,
    lineHeight: 21,
    color: colors.onSurface,
    letterSpacing: -0.1,
  },
  whereToSub: {
    fontFamily: fonts.regular,
    fontSize: 14,
    lineHeight: 20,
    color: colors.onSurfaceVariant,
    marginTop: 1,
  },

  // ─── Quick Action Circles ─────────────────────────────────
  quickActionsRow: {
    gap: 8,
    paddingVertical: 4,
  },
  quickActionItem: {
    alignItems: 'center',
    gap: 6,
    minWidth: 72,
  },
  quickActionCircle: {
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: withOpacity(colors.surfaceCard, 0.6),
    borderWidth: 1,
    borderColor: colors.rimLight,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quickActionLabel: {
    fontFamily: fonts.regular,
    fontSize: 11,
    lineHeight: 14,
    color: colors.onSurfaceVariant,
    textAlign: 'center',
  },

  // ─── Active Ride Bento Card ───────────────────────────────
  // Compact sibling of activeBentoCard, for states that have no live map to
  // show yet (a request still searching, a ride scheduled for later).
  statusBentoCard: {
    marginTop: spacing.base,
  },
  statusBentoInner: {
    padding: spacing.base,
  },
  statusBentoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.base,
  },
  statusBentoIcon: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  statusBentoLabelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginBottom: 3,
  },
  statusBentoDot: { width: 6, height: 6, borderRadius: 3 },
  statusBentoLabel: {
    fontFamily: fonts.medium,
    fontSize: 9,
    lineHeight: Math.round(9 * 1.3),
    letterSpacing: 0.9,
    color: colors.onSurfaceVariant,
  },
  statusBentoTitle: {
    fontFamily: fonts.displayBold,
    fontSize: 15,
    lineHeight: Math.round(15 * 1.3),
    color: colors.onSurface,
    letterSpacing: -0.2,
  },
  statusBentoMeta: {
    fontFamily: fonts.regular,
    fontSize: 12,
    lineHeight: Math.round(12 * 1.3),
    color: colors.onSurfaceVariant,
    marginTop: 1,
  },
  activeBentoCard: {
    backgroundColor: colors.surfaceCard,
    borderRadius: 24,
    borderWidth: 1,
    borderColor: `${colors.tierComfort}30`,
    overflow: 'hidden',
  },
  activeBentoMapArea: {
    height: 128,
    backgroundColor: colors.backgroundDeep,
    position: 'relative',
    justifyContent: 'flex-start',
    alignItems: 'flex-start',
    padding: 12,
    overflow: 'hidden',
  },
  activeBentoMapFade: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: 48,
  },
  activeBentoRouteChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: withOpacity(colors.backgroundDeep, 0.85),
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderWidth: 1,
    borderColor: colors.rimLight,
    zIndex: 1,
  },
  activeBentoDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: colors.tierComfort,
    shadowColor: colors.tierComfort,
    shadowOpacity: 0.7,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 0 },
  },
  activeBentoStatusText: {
    fontFamily: fonts.labelCaps,
    fontSize: 10,
    lineHeight: 14,
    color: colors.onSurface,
    letterSpacing: 0.7,
  },
  activeBentoBody: {
    padding: 16,
    gap: 10,
    backgroundColor: withOpacity(colors.surfaceCard, 0.6),
    marginTop: -16,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderTopWidth: 1,
    borderTopColor: colors.rimLightSubtle,
  },
  activeBentoTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  activeBentoDriverLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flex: 1,
  },
  activeBentoDriverName: {
    fontFamily: fonts.semiBold,
    fontSize: 15,
    lineHeight: 20,
    color: colors.onSurface,
  },
  activeBentoDriverMeta: {
    fontFamily: fonts.regular,
    fontSize: 12,
    lineHeight: 16,
    color: colors.onSurfaceVariant,
    marginTop: 1,
  },
  activeBentoEta: {
    fontFamily: fonts.displayBold,
    fontSize: 24,
    lineHeight: 30,
    color: colors.tierComfort,
    letterSpacing: -0.5,
  },
  activeBentoAway: {
    fontFamily: fonts.labelCaps,
    fontSize: 9,
    lineHeight: 13,
    color: colors.onSurfaceVariant,
    letterSpacing: 0.8,
    textAlign: 'right',
    marginTop: 1,
  },
  activeBentoDestRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: colors.backgroundDeep,
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderWidth: 1,
    borderColor: colors.rimLightSubtle,
  },
  activeBentoDestText: {
    fontFamily: fonts.regular,
    fontSize: 13,
    lineHeight: 18,
    color: colors.onSurface,
    flex: 1,
  },

  // ─── Suggested Rides ──────────────────────────────────────
  suggestedSection: { gap: 12 },
  /** The overflow door on a rail. See SeeAllRow. */
  seeAll: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
    minHeight: 44,
    borderRadius: radii.full,
    borderWidth: StyleSheet.hairlineWidth,
  },
  seeAllText: { fontFamily: fonts.semiBold, fontSize: 13, letterSpacing: 0.1 },
  browseAll: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 52,
    paddingHorizontal: spacing.base,
    borderRadius: radii.xl,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.rimLight,
    backgroundColor: colors.surfaceCard,
  },
  browseAllText: {
    flex: 1,
    fontFamily: fonts.semiBold,
    fontSize: fontSizes.bodyMedium,
    color: colors.onSurface,
  },
  sectionHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginBottom: 4,
  },
  /** Carries the rail's accent — the one element that colour-codes the section. */
  sectionDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    marginTop: 2,
  },
  sectionSub: {
    fontFamily: fonts.regular,
    fontSize: 12,
    lineHeight: 16,
    color: colors.onSurfaceVariant,
  },
  sectionCount: {
    minWidth: 26,
    height: 22,
    paddingHorizontal: 7,
    borderRadius: 11,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sectionCountText: {
    fontFamily: fonts.labelCaps,
    fontSize: 12,
    lineHeight: 16,
  },
  tripMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 5,
  },
  /** The departure chip. Amber when boarding, muted when merely scheduled. */
  tripWhenChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 8,
    borderWidth: 1,
    // "Tomorrow, 6:40 PM" is longer than the old "18:40" — truncate, never
    // push the seat count off the card.
    flexShrink: 1,
  },
  tripWhenText: {
    fontFamily: fonts.medium,
    fontSize: 11,
    lineHeight: 14,
    flexShrink: 1,
  },
  sectionTitle: {
    fontFamily: fonts.semiBold,
    fontSize: 20,
    lineHeight: 26,
    color: colors.onSurface,
    letterSpacing: -0.3,
    marginBottom: 2,
  },
  pressed: { opacity: 0.82 },
  /**
   * ── THE SCHEDULED BOARDING PASS ──────────────────────────────────────────
   * A stub on the left carrying the departure, a dashed perforation, then the
   * destination. See `ScheduledTripCard` for why this rail does not reuse
   * `tripCard` below.
   */
  schedCard: { width: '100%', overflow: 'hidden' },
  schedGlassInset: { position: 'absolute', top: 2, left: 2, right: 2, bottom: 2 },
  schedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 14,
    paddingHorizontal: 14,
    gap: 12,
  },
  schedStub: { width: 76, alignItems: 'flex-start', gap: 1 },
  schedDay: {
    fontFamily: fonts.labelCaps,
    fontSize: 9.5,
    lineHeight: 13,
    letterSpacing: 1,
  },
  schedTime: {
    fontFamily: fonts.displayBold,
    fontSize: 24,
    lineHeight: 29,
    letterSpacing: -0.8,
    color: colors.onSurface,
    // A departure board's whole job is that the times line up.
    fontVariant: ['tabular-nums'],
  },
  schedMeridiem: {
    fontFamily: fonts.semiBold,
    fontSize: 11,
    letterSpacing: 0.4,
    color: colors.onSurfaceVariant,
  },
  schedAway: {
    fontFamily: fonts.monoRegular,
    fontSize: 10,
    lineHeight: 14,
    color: colors.onSurfaceVariant,
  },
  /** The tear line. Dashed reads as a ticket; solid reads as a table border. */
  schedPerf: {
    width: 1,
    alignSelf: 'stretch',
    marginVertical: 2,
    borderLeftWidth: 1,
    borderStyle: 'dashed',
    borderColor: colors.outlineVariant,
    opacity: 0.8,
  },
  schedBody: { flex: 1, gap: 3 },
  schedDest: {
    fontFamily: fonts.semiBold,
    fontSize: fontSizes.bodyLarge,
    lineHeight: Math.round(fontSizes.bodyLarge * 1.25),
    color: colors.onSurface,
    letterSpacing: -0.2,
  },
  schedFromRow: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  schedFrom: {
    fontFamily: fonts.regular,
    fontSize: fontSizes.caption,
    lineHeight: 16,
    color: colors.onSurfaceVariant,
    flex: 1,
  },
  schedMetaRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 3 },
  schedTierChip: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth,
  },
  schedTierText: { fontFamily: fonts.semiBold, fontSize: 10, lineHeight: 14, letterSpacing: 0.2 },
  schedSeats: { fontFamily: fonts.regular, fontSize: fontSizes.caption, lineHeight: 16 },
  schedRight: { alignItems: 'flex-end', gap: 6 },
  schedFare: {
    fontFamily: fonts.semiBold,
    fontSize: fontSizes.bodyLarge,
    lineHeight: Math.round(fontSizes.bodyLarge * 1.25),
    color: colors.onSurface,
    fontVariant: ['tabular-nums'],
  },
  schedGo: {
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },

  tripCard: {
    width: '100%',
    overflow: 'hidden',
    paddingHorizontal: 14,
    paddingVertical: 14,
  },
  tripGlassInset: {
    position: 'absolute',
    top: 3,
    left: 3,
    right: 3,
    bottom: 3,
  },
  tripTopPickChip: {
    position: 'absolute',
    top: 10,
    right: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: colors.primary,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 3,
    zIndex: 1,
  },
  tripTopPickText: {
    fontFamily: fonts.labelCaps,
    fontSize: 9,
    lineHeight: 12,
    // On `colors.primary`: dark green in light mode, so the ink must follow it.
    color: colors.onPrimary,
    letterSpacing: 0.6,
  },
  tripCardRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  tripCardLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    flex: 1,
  },
  tripTierIcon: {
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    flexShrink: 0,
  },
  tripTierRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  tripTierName: {
    fontFamily: fonts.semiBold,
    fontSize: 15,
    lineHeight: 20,
    color: colors.onSurface,
  },
  tripTierBadge: {
    borderRadius: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  tripTierBadgeText: {
    fontFamily: fonts.labelCaps,
    fontSize: 9,
    lineHeight: 13,
    letterSpacing: 0.6,
  },
  tripDestRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    marginTop: 3,
  },
  tripDest: {
    flex: 1,
    fontFamily: fonts.medium,
    fontSize: 12,
    lineHeight: Math.round(12 * 1.35),
    color: colors.onSurface,
  },
  tripMeta: {
    fontFamily: fonts.monoRegular,
    fontSize: 11,
    lineHeight: 16,
    color: colors.onSurfaceVariant,
    marginTop: 3,
  },
  tripFare: {
    fontFamily: fonts.displayBold,
    fontSize: 18,
    lineHeight: 24,
    letterSpacing: -0.3,
    paddingLeft: 8,
    flexShrink: 0,
  },

  // ─── Empty / Skeleton ─────────────────────────────────────
  skeletonCard: { height: 82, borderRadius: 16 },
  emptyState: { alignItems: 'center', paddingVertical: 40, gap: 8 },
  emptyText: {
    fontFamily: fonts.semiBold,
    fontSize: 15,
    lineHeight: 21,
    color: colors.onSurfaceVariant,
  },
  emptyHint: {
    fontFamily: fonts.regular,
    fontSize: 12,
    lineHeight: 17,
    color: colors.outline,
  },
});
