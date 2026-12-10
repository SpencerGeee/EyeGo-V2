import React, { useState, useMemo } from 'react';
import {
  View,
  StyleSheet,
  ScrollView,
  Modal,
  BackHandler,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter, useLocalSearchParams } from 'expo-router';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withSpring,
  withSequence,
  withTiming,
  LinearTransition,
} from 'react-native-reanimated';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import { tripsApi, bookingsApi, queryKeys } from '@eyego/api';
import { useShallow } from 'zustand/react/shallow';
import { useRideStore } from '../../../stores/ride.store';
import { useTripFlow } from '../../../stores/tripFlow.store';
import { fonts, fontSizes, spacing, radii, withOpacity, springs, MAX_SEATS_PER_BOOKING } from '@eyego/config';
import { useColors, Colors } from '../../../utils/useColors';
import { useThemeStore } from '../../../stores/theme.store';
// `Pressable` from @eyego/ui, never react-native — NativeWind's interop runtime
// drops the `({ pressed }) => style` function form on RN's Pressable, which
// silently deletes the whole style. See the note in SearchStage.tsx.
import { Text, Button, Pressable, EmptyState, Avatar, AppBackground, MorphSource, MorphCTA, Entrance, Skeleton, getTierTheme, normalizeTier, goDeeper, goBack, Reveal, LottieMoment } from '@eyego/ui';
import { formatGhs, clockTime } from '@eyego/utils';
import type { TripTier, Trip } from '@eyego/types';
import { captureException } from '../../../lib/sentry';
import { expectTripSurfaceReturn } from '../../../utils/tripSurfaceReturn';

// R7: The Trip type from @eyego/types doesn't include all runtime API fields.
// This extended type covers the shape returned by tripsApi.search() so we can
// drop the `(trip as any)` casts in the results list.
type TripWithRoute = Trip & {
  origin?: { address?: string };
  destination?: { address?: string };
  departureTime?: string;
  availableSeats?: number;
  // Phase A — a bus already on the road (server searchTrips). Seats and price
  // are for THIS rider's stretch; the stops are where to board and alight.
  isRunning?: boolean;
  etaToPickupSec?: number | null;
  riderFarePesewas?: number;
  walkToPickupKm?: number;
  suggestedPickupStop?: { id: string; name: string; landmark?: string | null; walkM?: number } | null;
  suggestedDropoffStop?: { id: string; name: string } | null;
  farePerSeatPesewas?: number;
  fare?: number;
  maxSeats?: number;
  route?: {
    id?: string;
    name?: string;
    originName?: string;
    destinationName?: string;
    originLat?: number;
    originLng?: number;
    destLat?: number;
    destLng?: number;
    distanceKm?: number;
    virtualStops?: Array<{ id: string; name: string; lat: number; lng: number; sequence: number; isActive: boolean }>;
  };
};

/**
 * One boarding stop, priced by the SERVER.
 *
 * BUGFIX ("I saw 8.4, then 15.61, then it moved up again"). This row used to
 * price the stop on the client — a straight line to the destination with no
 * per-seat floor — while the booking is written by `priceSeat`, which measures
 * along the road and floors short segments. The rider was quoted one number
 * here and charged another. Now it asks `previewFare`, keyed exactly as the
 * trip and seat pages key it, so the next screen opens on this number.
 */
function StopRow({
  tripId,
  stop,
  selected,
  colors,
  rowStyle,
  onPick,
}: {
  tripId: string;
  stop: { id: string; name: string; landmark?: string | null };
  selected: boolean;
  colors: Colors;
  rowStyle: object;
  onPick: (fare: number) => void;
}) {
  const { data } = useQuery({
    queryKey: ['seat-fare-preview', tripId, stop.id, null, null, null],
    queryFn: () => bookingsApi.previewFare({ tripId, pickupStopId: stop.id, dropoffStopId: null }),
    staleTime: 30_000,
  });
  const fare = data?.farePerSeatPesewas ?? null;
  return (
    <Pressable
      style={[rowStyle, selected && { borderColor: colors.primary, backgroundColor: colors.primary + '12' }]}
      disabled={fare == null}
      onPress={() => fare != null && onPick(fare)}
      accessibilityRole="button"
    >
      <Ionicons name="location-outline" size={16} color={selected ? colors.primary : colors.onSurfaceVariant} />
      <Text variant="bodyMedium" style={{ flex: 1 }} color={selected ? colors.primary : colors.onSurface}>
        {stop.landmark ? `${stop.name} · ${stop.landmark}` : stop.name}
      </Text>
      <Text variant="labelLarge" color={selected ? colors.primary : colors.onSurface}>
        {fare != null ? formatGhs(fare) : '…'}
      </Text>
    </Pressable>
  );
}

// Tier marks use Ionicons (vector) names rather than emoji for crisp, themeable icons.
type TierInfoMap = Record<TripTier, { icon: React.ComponentProps<typeof Ionicons>['name']; label: string; description: string; color: string; minFare: number }>;

function getTierInfo(colors: Colors): TierInfoMap {
  return {
    ECONOMY: { icon: 'car-outline', label: 'Economy', description: 'Shared, budget-friendly ride', color: colors.tierEconomy, minFare: 8 },
    COMFORT: { icon: 'bus-outline', label: 'Comfort', description: 'More space, AC, fewer stops', color: colors.tierComfort, minFare: 15 },
    PREMIUM: { icon: 'car-sport', label: 'Premium', description: 'Private-feel, premium vehicle', color: colors.tierPremium, minFare: 25 },
  };
}

/**
 * Ride-selection stage of the persistent trip surface, ported from
 * app/ride/select.tsx. `mode='route'` keeps the legacy full-screen behavior
 * for the old /ride/select deep link; `mode='stage'` (default) navigates via
 * the tripFlow stage machine instead of router pushes.
 */
/**
 * THE CARD OPENS IN PLACE (Yango `InlineRideCardTransitionPhase`, spec v2 §7).
 *
 * COMPACT → LOADING → DETAILS → CLOSING, inside the one card. Data first, then
 * motion: the details only grow in once the trip's detail query has answered
 * (the same query ride/[id] reads, so "Book" lands on a warm screen). Until
 * then a single spinner line holds the place. Closing is the Reveal reversed.
 */
function InlineRideDetails({
  tripId,
  board,
  alight,
  when,
  seatsLeft,
  fare,
  colors,
  onBook,
}: {
  tripId: string;
  board: string;
  alight: string;
  when: string;
  seatsLeft: number | null;
  fare: number;
  colors: Colors;
  onBook: () => void;
}) {
  const { data, isLoading } = useQuery({
    queryKey: queryKeys.rides.detail(tripId),
    queryFn: () => tripsApi.getById(tripId),
    enabled: !!tripId,
    staleTime: 30_000,
  });
  if (isLoading) {
    return (
      <Reveal style={{ paddingTop: spacing.sm, gap: spacing.sm }}>
        {/* LOADING phase: the shape of what is coming, not a spinner. */}
        <Skeleton height={14} width="70%" />
        <Skeleton height={14} width="55%" />
        <Skeleton height={44} borderRadius={12} />
      </Reveal>
    );
  }
  const trip = (data as any)?.data ?? data;
  const plate: string | undefined = trip?.vehicle?.plateNumber;
  const rows: [keyof typeof Ionicons.glyphMap, string, string][] = [
    ['radio-button-on', 'Board', board],
    ['location', 'Get off', alight],
    ['time-outline', 'When', when],
  ];
  if (plate) rows.push(['bus-outline', 'Bus', plate]);
  if (seatsLeft != null) rows.push(['people-outline', 'Seats left', String(seatsLeft)]);
  return (
    <Reveal style={{ gap: spacing.sm, paddingTop: spacing.sm, borderTopWidth: 1, borderTopColor: colors.outlineVariant }}>
      {rows.map(([icon, label, value]) => (
        <View key={label} style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
          <Ionicons name={icon} size={14} color={colors.onSurfaceVariant} />
          <Text variant="bodySmall" color={colors.onSurfaceVariant} style={{ width: 72 }}>{label}</Text>
          <Text variant="bodyMedium" style={{ flex: 1 }} numberOfLines={1}>{value}</Text>
        </View>
      ))}
      <Button label={`Book seats · ${formatGhs(fare)}`} onPress={onBook} style={{ width: '100%' }} />
    </Reveal>
  );
}

function SelectStageImpl({ mode = 'stage' }: { mode?: 'stage' | 'route' }) {
  const colors = useColors();
  const isDark = useThemeStore((s) => s.isDark);
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const TIER_INFO = useMemo(() => getTierInfo(colors), [colors]);
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const popStage = useTripFlow((s) => s.popStage);
  const goStage = useTripFlow((s) => s.go);

  /**
   * BACK MEANS BACK ONE STEP.
   *
   * BUGFIX ("there's no way to go back when you advance on the steps").
   *
   * This stage had a back chevron in its header and nothing else. Android's
   * hardware back and the iOS edge-swipe are how most people actually go back,
   * and neither was handled here, so they fell through to the navigator and
   * dropped the rider out of the whole trip surface — losing the pickup, the
   * destination and the tier they had just chosen — instead of returning them
   * to the previous step. ConfigureStage already did this; this stage did not.
   *
   * `popStage()` returns null once there is nothing left to pop (it refuses on
   * server-owned stages by design, see tripFlow.store), and that is the only
   * case where leaving the surface is the right answer.
   */
  const handleBack = React.useCallback(() => {
    if (mode === 'route') { goBack(); return; }
    if (popStage() == null) goBack();
  }, [mode, router, popStage]);

  React.useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      handleBack();
      return true;
    });
    return () => sub.remove();
  }, [handleBack]);
  const flowType = useTripFlow((s) => s.type);
  const { type: rideType } = useLocalSearchParams<{ type?: string }>();
  const isGroupFlow = (rideType ?? flowType) === 'group';
  const { origin, destination, setOrigin, setDestination, guestInfo, scheduledTime, setRequestSeats } = useRideStore(useShallow((s) => ({ origin: s.origin, destination: s.destination, setOrigin: s.setOrigin, setDestination: s.setDestination, guestInfo: s.guestInfo, scheduledTime: s.scheduledTime, setRequestSeats: s.setRequestSeats })));
  const [requestSeats, setRequestSeatsLocal] = useState(1);
  const [requestPayForAll, setRequestPayForAll] = useState(true);
  const [originText, setOriginText] = useState(origin?.address ?? '');
  const [destText, setDestText] = useState(destination?.address ?? '');
  const [selectedTier, setSelectedTier] = useState<TripTier | null>(null);
  const [trips, setTrips] = useState<Trip[]>([]);
  const [searched, setSearched] = useState(false);
  const [heavyLoad, setHeavyLoad] = useState(false);
  const [stops, setStops] = useState<{ id: string; text: string }[]>([]);
  const [enRoutePickerTripId, setEnRoutePickerTripId] = useState<string | null>(null);
  const [selectedStopByTrip, setSelectedStopByTrip] = useState<Record<string, { id: string; name: string; fare: number }>>({});
  const [fareModalTrip, setFareModalTrip] = useState<TripWithRoute | null>(null);
  // Yango InlineRideCard: the card opens IN PLACE (COMPACT → LOADING →
  // DETAILS → CLOSING) instead of flying to a new screen. One open at a time.
  const [expandedTripId, setExpandedTripId] = useState<string | null>(null);
  const [filtersVisible, setFiltersVisible] = useState(false);
  const [sortBy, setSortBy] = useState<'time' | 'priceAsc' | 'priceDesc' | 'seats'>('time');
  const [minSeats, setMinSeats] = useState(1);

  const filtersActive = sortBy !== 'time' || minSeats > 1;

  const displayTrips = useMemo(() => {
    /**
     * FAIL OPEN. This was `(t.availableSeats ?? 0) >= minSeats`, and the server
     * did not send `availableSeats` at all — so the test was `0 >= 1` for every
     * trip and the list came back EMPTY, always. `filtersActive` is
     * `minSeats > 1`, so no filter badge appeared either: the rider saw an
     * empty result with nothing to explain it and no way to act on it.
     *
     * The server sends the field now (searchTrips), but the rule stays
     * fail-open: an unknown seat count must never silently hide a trip. Hiding
     * a real trip is a much worse failure than showing one that turns out to be
     * full, which the booking call rejects cleanly with TRIP_FULL.
     */
    const list = (trips as TripWithRoute[]).filter(
      (t) => typeof t.availableSeats !== 'number' || t.availableSeats >= minSeats
    );
    const fareOf = (t: TripWithRoute) => t.farePerSeatPesewas ?? t.fare ?? 0;
    const timeOf = (t: TripWithRoute) =>
      t.departureTime ? new Date(t.departureTime).getTime() : Number.MAX_SAFE_INTEGER;
    switch (sortBy) {
      case 'priceAsc': return [...list].sort((a, b) => fareOf(a) - fareOf(b));
      case 'priceDesc': return [...list].sort((a, b) => fareOf(b) - fareOf(a));
      case 'seats': return [...list].sort((a, b) => (b.availableSeats ?? 0) - (a.availableSeats ?? 0));
      default: return [...list].sort((a, b) => timeOf(a) - timeOf(b));
    }
  }, [trips, sortBy, minSeats]);

  const addStop = () => {
    setStops([...stops, { id: Math.random().toString(), text: '' }]);
  };

  const updateStop = (id: string, text: string) => {
    setStops(stops.map(s => s.id === id ? { ...s, text } : s));
  };

  const removeStop = (id: string) => {
    setStops(stops.filter(s => s.id !== id));
  };

  const swapRotation = useSharedValue(0);

  const swapStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${swapRotation.value}deg` }],
  }));

  const handleSwap = () => {
    swapRotation.value = withSequence(
      withSpring(180, springs.standard),
      withTiming(360, { duration: 0 })
    );
    const tmpText = originText;
    const tmpLoc = origin;
    setOriginText(destText);
    setDestText(tmpText);
    setOrigin(destination);
    setDestination(tmpLoc ?? null);
  };

  const searchTrips = useMutation({
    mutationFn: () => {
      // Searching with a fabricated Accra-center coordinate whenever origin/
      // destination lat-lng is missing would silently return trips near a
      // fake point instead of the rider's real route — surface a real error
      // (via the existing isError → "Search failed" EmptyState below) instead.
      if (origin?.latitude == null || origin?.longitude == null || destination?.latitude == null || destination?.longitude == null) {
        return Promise.reject(new Error('Missing pickup or destination location'));
      }
      return tripsApi.search({
        originLat: origin.latitude,
        originLng: origin.longitude,
        destinationLat: destination.latitude,
        destinationLng: destination.longitude,
        // null = "ALL TRIPS": omit tier so the backend returns every tier.
        tier: selectedTier ?? undefined,
      });
    },
    onSuccess: ({ data }) => {
      const realTrips = (data?.data as any)?.trips ?? data?.data ?? [];
      // No mock fallback: an empty result is a genuine "no rides found" state,
      // not an excuse to show fabricated trips a rider could try to book.
      setTrips(Array.isArray(realTrips) ? realTrips : []);
      setSearched(true);
    },
    onError: (err) => {
      captureException(err, { screen: 'ride-select', action: 'search', tier: selectedTier });
      setTrips([]);
      setSearched(true);
    },
  });

  // "Book a seat" lands here with both ends already chosen — show the buses
  // passing this rider straight away instead of waiting for a tap.
  const autoSearched = React.useRef(false);
  React.useEffect(() => {
    if (autoSearched.current || origin?.latitude == null || destination?.latitude == null) return;
    autoSearched.current = true;
    searchTrips.mutate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [origin?.latitude, destination?.latitude]);

  return (
    <View style={[styles.safe, mode === 'stage' && { paddingTop: insets.top }]}>
      {/* BUGFIX ("the map is pure black on the ride-select page"): stage mode
          used to paint an OPAQUE `backgroundDeep` layer across the entire
          surface, which sat directly on top of the persistent TripMap. The map
          was mounted, loaded and correct the whole time — it was simply
          covered, which is why the search stage (no such layer) looked fine and
          this one looked like a dead black map.

          Now the top of the screen stays transparent so the live map reads as
          the route preview, with a legibility scrim under the header and a
          gradient that dissolves into the solid results sheet — the Uber/Bolt
          "map above, list below" arrangement, and the fix for the flat-black
          top section as well. */}
      {mode === 'route' ? (
        <AppBackground variant="static" isDark={isDark} />
      ) : (
        <LinearGradient
          colors={[withOpacity(colors.backgroundDeep, 0.92), withOpacity(colors.backgroundDeep, 0.4), 'transparent']}
          style={styles.topScrim}
          pointerEvents="none"
        />
      )}
      {/* Header */}
      <View style={styles.header}>
        <Pressable
          // Same handler as hardware back, so the chevron and the gesture can
          // never disagree about where "back" goes.
          onPress={handleBack}
          style={styles.headerBackBtn}
          hitSlop={12}
          accessibilityRole="button"
          accessibilityLabel="Go back"
        >
          <Ionicons name="arrow-back" size={20} color={colors.onSurface} />
        </Pressable>
        <View style={styles.headerTitleGroup}>
          <Text style={styles.headerTitle} numberOfLines={1}>Available rides</Text>
          <View style={styles.headerSubtitleRow}>
            <Text style={styles.headerSubtitle} numberOfLines={1}>
              {originText ? originText.split(',')[0] : 'Pickup'}
            </Text>
            <Ionicons name="arrow-forward" size={12} color={colors.onSurfaceVariant} style={{ marginHorizontal: 5 }} />
            <Text style={styles.headerSubtitle} numberOfLines={1}>
              {destText ? destText.split(',')[0] : 'Destination'}
            </Text>
          </View>
        </View>
        <Pressable
          style={styles.headerBackBtn}
          hitSlop={12}
          onPress={() => setFiltersVisible(true)}
          accessibilityRole="button"
          accessibilityLabel="Filters"
        >
          <Ionicons name="options-outline" size={20} color={filtersActive ? colors.primary : colors.onSurface} />
          {filtersActive && <View style={styles.filterDot} />}
        </Pressable>
      </View>

      {/* The window onto the live map. It used to carry a drawn dot–dash–dot
          "route" and a green wash on top of the REAL route the map draws
          underneath — a picture of a journey laid over the journey. */}
      <View style={styles.heroWrap} pointerEvents="none">
        <LinearGradient
          colors={['transparent', colors.backgroundDeep]}
          style={styles.heroFade}
          pointerEvents="none"
        />
      </View>

      <ScrollView
        contentContainerStyle={styles.scroll}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.dockedContent}>
        {/* Search bar */}
        <Entrance animation="slideUp" delay={40}>
          <Pressable
            style={styles.searchBar}
            onPress={() => {
              if (mode !== 'route') {
                popStage();
                return;
              }
              // The surface opening one of its own stages as a route — declare
              // the round trip or the focus guard in trip.tsx reads the return
              // as the rider backing in from downstream and sends them home.
              expectTripSurfaceReturn();
              goDeeper('/trip?stage=search' as any);
            }}
            accessibilityRole="button"
            accessibilityLabel="Change destination"
          >
            <Ionicons name="search-outline" size={18} color={colors.onSurfaceVariant} />
            <Text style={[styles.searchBarText, !destText && { color: colors.onSurfaceVariant }]} numberOfLines={1}>
              {destText || 'Where are you heading?'}
            </Text>
            {destText ? (
              <Pressable
                onPress={() => { setDestText(''); setOriginText(''); setTrips([]); setSearched(false); }}
                hitSlop={8}
               accessibilityRole="button" accessibilityLabel="Clear the pickup and destination">
                <Ionicons name="close-circle" size={16} color={colors.onSurfaceVariant} />
              </Pressable>
            ) : (
              <Ionicons name="chevron-forward" size={16} color={colors.onSurfaceVariant} />
            )}
          </Pressable>
        </Entrance>

        {/* Tier filter pills */}
        <Entrance animation="slideUp" delay={60}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.tierPillsBleed} contentContainerStyle={styles.tierPillsRow}>
            <Pressable
              style={[styles.tierPill, !selectedTier && styles.tierPillAllActive]}
              onPress={() => { setSelectedTier(null); searchTrips.mutate(); }}
             accessibilityRole="button">
              <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8} style={[styles.tierPillText, !selectedTier && styles.tierPillTextActive]}>ALL TRIPS</Text>
            </Pressable>
            {(Object.keys(TIER_INFO) as TripTier[]).map((tier) => {
              const info = TIER_INFO[tier];
              const active = selectedTier === tier;
              return (
                <Pressable
                  key={tier}
                  style={[
                    styles.tierPill,
                    active && { borderColor: info.color, backgroundColor: info.color + '18' },
                  ]}
                  onPress={() => { setSelectedTier(tier); searchTrips.mutate(); }}
                 accessibilityRole="button">
                  <Ionicons name={info.icon} size={13} color={active ? info.color : colors.onSurfaceVariant} />
                  <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8} style={[styles.tierPillText, active && { color: info.color }]}>{info.label.toUpperCase()}</Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </Entrance>

        {/*
          THE COMMIT BEAT.

          This used to be gated on `!searchTrips.isPending`, so the instant the
          rider pressed it the button UNMOUNTED and a loading state appeared
          somewhere else — the exact swap that makes a flow feel like it lost
          its train of thought. It also nested a Button inside a Pressable that
          fired the same mutation, so a single tap could dispatch the search
          twice.

          One node now. It stays mounted while the search runs and contracts
          into its own loading bubble, ring and all; when results land the list
          replaces it, which is a change of subject rather than a change of
          widget mid-thought.
        */}
        {!searched && !!destText && (
          <Entrance animation="fadeIn" duration={200}>
            <MorphCTA
              label="Find Available Rides"
              onPress={() => searchTrips.mutate()}
              loading={searchTrips.isPending}
              loadingLabel="Finding available rides"
              glow
              style={styles.searchCta}
            />
          </Entrance>
        )}
        {/* Skeleton bus cards while the search runs (Bolt/Uber/Yango all do). */}
        {searchTrips.isPending && (
          <View style={{ gap: spacing.sm, marginTop: spacing.sm }} accessibilityLabel="Finding buses">
            {[0, 1, 2].map((k) => (
              <Skeleton key={k} height={132} borderRadius={20} />
            ))}
          </View>
        )}

        {/* Results */}
        {searched && trips.length === 0 && (
          <Entrance animation="fadeIn" duration={300}>

            {searchTrips.isError ? (
              <EmptyState
                icon="⚠️"
                title="Search failed"
                subtitle="Something went wrong searching for rides. Please try again."
                action={{ label: 'Try again', onPress: () => searchTrips.mutate() }}
              />
            ) : (
              <View style={styles.noDriversCard}>
                {/* A minibus cruising an empty road (Lottie) — the wait is alive. */}
                <LottieMoment name="ride_card_empty" size={200} color={colors.primary} style={{ marginBottom: spacing.sm }} />
                <Text variant="titleSmall" style={{ textAlign: 'center' }}>No rides available right now</Text>
                <Text variant="bodySmall" color={colors.onSurfaceVariant} style={{ textAlign: 'center', marginTop: spacing.xs }}>
                  No {selectedTier ? `${selectedTier.toLowerCase()} ` : ''}trips match this route. Try a different tier or destination.
                </Text>
                <View style={styles.noDriversCtas}>
                  {/* How many seats — the bus/minibus fleet has room for a whole
                      group; without this every request silently booked just 1
                      seat regardless of how many people were actually traveling. */}
                  <View style={styles.seatPickerRow}>
                    <Text variant="bodySmall" color={colors.onSurfaceVariant}>Seats needed</Text>
                    <View style={styles.seatStepper}>
                      <Pressable
                        style={styles.seatStepperBtn}
                        onPress={() => setRequestSeatsLocal((n) => Math.max(1, n - 1))}
                        accessibilityRole="button"
                        accessibilityLabel="Decrease seat count"
                        hitSlop={8}
                      >
                        <Ionicons name="remove" size={16} color={colors.onSurface} />
                      </Pressable>
                      <Text variant="labelLarge" style={{ minWidth: 24, textAlign: 'center' }}>{requestSeats}</Text>
                      <Pressable
                        style={styles.seatStepperBtn}
                        onPress={() => setRequestSeatsLocal((n) => Math.min(MAX_SEATS_PER_BOOKING, n + 1))}
                        accessibilityRole="button"
                        accessibilityLabel="Increase seat count"
                        hitSlop={8}
                      >
                        <Ionicons name="add" size={16} color={colors.onSurface} />
                      </Pressable>
                    </View>
                  </View>
                  {requestSeats > 1 && (
                    <Pressable
                      style={styles.payForAllRow}
                      onPress={() => setRequestPayForAll((v) => !v)}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: requestPayForAll }}
                    >
                      <Ionicons
                        name={requestPayForAll ? 'checkbox' : 'square-outline'}
                        size={18}
                        color={requestPayForAll ? colors.primary : colors.onSurfaceVariant}
                      />
                      <Text variant="bodySmall" color={colors.onSurfaceVariant} style={{ flex: 1 }}>
                        {requestPayForAll
                          ? "I'll pay for everyone — you'll get an invite link to share after"
                          : 'Let others pay their own way — you\'ll get a link to send them once matched'}
                      </Text>
                    </Pressable>
                  )}
                  <Pressable
                    style={[styles.noDriversCtaBtn, { backgroundColor: colors.primary }]}
                    onPress={() => {
                      setRequestSeats(requestSeats, requestPayForAll);
                      if (mode !== 'route') {
                        goStage('request');
                        return;
                      }
                      // Same declaration as every other push out of a
                      // client-owned stage — see utils/tripSurfaceReturn.
                      expectTripSurfaceReturn();
                      useTripFlow.getState().armRequest();
                      goDeeper('/ride/request' as any);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel="Request a trip from a driver"
                  >
                    <Ionicons name="flash" size={18} color={colors.onPrimary} />
                    <View>
                      <Text variant="labelLarge" color={colors.onPrimary}>Request a Trip</Text>
                      <Text variant="caption" color={colors.onPrimary} style={{ opacity: 0.75 }}>A driver will accept when available</Text>
                    </View>
                  </Pressable>
                  <Pressable
                    style={[styles.noDriversCtaBtn, { backgroundColor: colors.surfaceContainer, borderWidth: 1, borderColor: colors.outlineVariant }]}
                    onPress={() => { expectTripSurfaceReturn(); goDeeper('/ride/schedule' as any); }}
                    accessibilityRole="button"
                    accessibilityLabel="Schedule a trip for later"
                  >
                    <Ionicons name="calendar-outline" size={18} color={colors.onSurface} />
                    <View>
                      <Text variant="labelLarge">Schedule for Later</Text>
                      <Text variant="caption" color={colors.onSurfaceVariant}>Pick a date and time that works</Text>
                    </View>
                  </Pressable>
                  <Pressable
                    style={styles.noDriversRetry}
                    onPress={() => searchTrips.mutate()}
                    accessibilityRole="button"
                    accessibilityLabel="Search again"
                  >
                    <Ionicons name="refresh-outline" size={16} color={colors.onSurfaceVariant} />
                    <Text variant="bodySmall" color={colors.onSurfaceVariant}>Search again</Text>
                  </Pressable>
                </View>
              </View>
            )}
          </Entrance>
        )}

        {searched && trips.length > 0 && (
          <Entrance animation="fadeIn" duration={300}>

            <Text style={styles.resultsCount}>
              {displayTrips.length} ride{displayTrips.length !== 1 ? 's' : ''} available
              {filtersActive ? ' (filtered)' : ''}
            </Text>
            <View style={styles.resultsList}>
              {displayTrips.map((trip, i) => {
                /**
                 * NORMALIZED, so each card is actually its own tier's colour.
                 *
                 * This was `(trip.tier as TripTier) ?? 'ECONOMY'`, and the cast is
                 * the bug: the server sends `ECO`, which is not a `TripTier`, so
                 * the cast silently produced a key `TIER_INFO` has no entry for.
                 * `info` came back undefined, every `info.color` below resolved to
                 * undefined, and the tint helpers fell through to the default
                 * green — which is the report that the ride cards "all show up as
                 * the shade of green it is now" regardless of the ride type.
                 *
                 * `??` could never have caught it either: `'ECO'` is not nullish.
                 */
                const tier = normalizeTier(trip.tier);
                const theme = getTierTheme(colors, tier);
                const info = TIER_INFO[tier as TripTier] ?? {
                  icon: theme.icon,
                  label: theme.label,
                  description: theme.blurb,
                  color: theme.accent,
                  minFare: 0,
                };
                const fullFare = trip.farePerSeatPesewas ?? 0;
                const selectedStop = selectedStopByTrip[trip.id ?? ''];
                // A chosen en-route stop wins; else the server's price for this
                // rider's stretch (Phase A); else the full-route seat.
                const displayFare = selectedStop ? selectedStop.fare : trip.riderFarePesewas ?? fullFare;
                /**
                 * `?? 3` invented a number. A trip whose seat count had not
                 * loaded rendered "3 SEATS LEFT" — a plausible, specific,
                 * wrong claim, which is worse than showing nothing because
                 * nothing about it looks broken. Same class as the hardcoded
                 * "4.9" rating that was removed earlier.
                 *
                 * Null now means unknown, and the badge below is simply not
                 * drawn. The server always sends this field (see searchTrips);
                 * a null here means an older server or a failed load, and
                 * neither is something to paper over.
                 */
                const seatsLeft = typeof trip.availableSeats === 'number' ? trip.availableSeats : null;
                const seatsLow = seatsLeft != null && seatsLeft <= 2;
                const activeStops = trip.route?.virtualStops?.filter(s => s.isActive) ?? [];
                const hasEnRoute = activeStops.length > 0;
                // "Bus to Shiashie passing your stop in 4 min" (client 2026-10-29).
                const etaMin = trip.isRunning && trip.etaToPickupSec != null ? Math.max(1, Math.round(trip.etaToPickupSec / 60)) : null;
                const timeStr = etaMin != null
                  ? `Passing ${trip.suggestedPickupStop?.name ?? 'your stop'} in ${etaMin} min`
                  : trip.isRunning
                    ? 'On the road now'
                    : trip.departureTime
                      ? clockTime(trip.departureTime)
                      : 'Departing soon';
                const book = () => {
                  if (!trip.id) return;
                  // A running bus is booked for the rider's own stretch:
                  // carry the stops the server placed them at.
                  const pickupId = selectedStop?.id ?? trip.suggestedPickupStop?.id;
                  const dropoffId = trip.suggestedDropoffStop?.id;
                  const query = [
                    pickupId ? `pickupStopId=${pickupId}` : '',
                    dropoffId ? `dropoffStopId=${dropoffId}` : '',
                    isGroupFlow ? 'group=1' : '',
                  ].filter(Boolean).join('&');
                  const path = `/ride/${trip.id}${query ? `?${query}` : ''}`;
                  // Backing out of a trip's detail belongs on the list of
                  // trips it came from, not on the home screen — the
                  // rider is still choosing. See utils/tripSurfaceReturn.
                  expectTripSurfaceReturn();
                  // The card already opened in place, and its detail query is the
                  // one ride/[id] reads — so the push lands on a warm screen.
                  goDeeper(path as any);
                };
                return (
                  <Animated.View
                    key={trip.id ?? i}
                    layout={LinearTransition.springify()
                      .stiffness(springs.emphasized.stiffness)
                      .damping(springs.emphasized.damping)
                      .mass(springs.emphasized.mass)}
                  >
                  <Entrance
                    animation="slideUp"
                    delay={i * 40}
                    duration={350}
                  >
                    <MorphSource
                      id={`ride-card-${trip.id}`}
                      borderRadius={20}
                      backgroundColor={colors.surfaceCard}
                    >
                    <Pressable
                      style={({ pressed }) => [
                        styles.tripCard,
                        // "That card theme should be the colour" — the rim carries
                        // the tier now, not just Premium's left edge. The fill is
                        // left alone: `tripCardGlow` below already lays the tier
                        // tint OVER the card's own surface, and replacing
                        // `surfaceCard` here instead would strip the surface and
                        // leave a washed-out tint floating on the background.
                        //
                        // A rim rather than an animated glow ring on purpose: this
                        // is a scrolling list, and one ring per row is one shadow
                        // pass per row per frame.
                        { borderColor: theme.rim },
                        tier === 'PREMIUM' && { borderLeftWidth: 2, borderLeftColor: info.color },
                        pressed && { opacity: 0.88 },
                      ]}
                      onPress={() => {
                        if (!trip.id) return;
                        setExpandedTripId((cur) => (cur === trip.id ? null : trip.id ?? null));
                      }}
                      accessibilityRole="button"
                      accessibilityState={{ expanded: expandedTripId === trip.id }}
                      accessibilityLabel={`${tier} bus. ${expandedTripId === trip.id ? 'Hide' : 'Show'} details`}
                    >
                      <View style={[styles.tripCardGlow, { backgroundColor: withOpacity(info.color, 0.08) }]} pointerEvents="none" />

                      {/* Driver + price */}
                      <View style={styles.tripCardTop}>
                        <Avatar uri={trip.driver?.avatarUrl} name={trip.driver?.name} size={48} borderColor={colors.rimLight} />
                        <View style={styles.tripCardDriverInfo}>
                          <Text style={styles.tripCardDriverName} numberOfLines={1}>{trip.driver?.name ?? 'Driver'}</Text>
                          {/*
                            NO RATING IS NOT 4.80.

                            rating-integrity.service.js returns `null` rather than
                            a flattering number when a driver has no countable
                            ratings, and says so in its own comment: "callers
                            decide how to present 'not rated'". This card decided
                            to present it as 4.80 — an earned-looking average, on
                            the exact card a rider taps to choose a driver. Every
                            brand-new driver shipped with a fabricated score.
                          */}
                          <View style={styles.tripCardRatingRow}>
                            <Ionicons
                              name={trip.driver?.rating != null ? 'star' : 'sparkles-outline'}
                              size={12}
                              color={info.color}
                            />
                            <Text style={[styles.tripCardRating, { color: info.color }]}>
                              {trip.driver?.rating != null ? trip.driver.rating.toFixed(2) : 'New'}
                            </Text>
                            <Text style={styles.tripCardDot}>•</Text>
                            <Text style={styles.tripCardVehicle} numberOfLines={1}>
                              {[trip.vehicle?.make, trip.vehicle?.model].filter(Boolean).join(' ') || 'Vehicle'}
                            </Text>
                          </View>
                        </View>
                        <View style={styles.tripCardPriceCol}>
                          <Text style={styles.tripCardPrice}>{formatGhs(displayFare)}</Text>
                          {selectedStop && (
                            <Text style={styles.tripCardPriceStrike}>{formatGhs(fullFare)}</Text>
                          )}
                        </View>
                      </View>

                      {/* Route + time */}
                      <View style={styles.tripCardRouteRow}>
                        <Ionicons name="time-outline" size={13} color={colors.onSurfaceVariant} />
                        <Text style={styles.tripCardMetaText} numberOfLines={1}>
                          {(trip.origin?.address ?? originText).split(',')[0]}
                          {' → '}
                          {(trip.destination?.address ?? destText).split(',')[0]}
                          {' · '}{timeStr}
                        </Text>
                      </View>

                      {/* Tier + en-route + seats chips */}
                      <View style={styles.tripCardBottom}>
                        <View style={styles.tripCardChipGroup}>
                          <View style={[styles.tierBadge, { backgroundColor: withOpacity(info.color, 0.1) }]}>
                            <Ionicons name={info.icon} size={11} color={info.color} />
                            <Text style={[styles.tierBadgeText, { color: info.color }]}>{info.label}</Text>
                          </View>
                          {hasEnRoute && (
                            <Pressable
                              onPress={(e) => { e.stopPropagation?.(); setEnRoutePickerTripId(trip.id ?? null); }}
                              style={[styles.enRouteChip, selectedStop && styles.enRouteChipActive]}
                             accessibilityRole="button">
                              <Ionicons name="location" size={10} color={selectedStop ? colors.onPrimary : colors.primary} />
                              <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8} style={[styles.enRouteChipText, selectedStop && { color: colors.onPrimary }]}>
                                {selectedStop ? selectedStop.name : 'En-route'}
                              </Text>
                            </Pressable>
                          )}
                        </View>
                        {/* Drawn only when the count is known — see `seatsLeft`. */}
                        {seatsLeft != null && (
                          <View style={[styles.seatsChip, { backgroundColor: seatsLow ? withOpacity(colors.statusError, 0.1) : colors.surfaceContainerHigh }]}>
                            <Ionicons name="people-outline" size={12} color={seatsLow ? colors.statusError : colors.onSurfaceVariant} />
                            <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8} style={[styles.seatsChipText, { color: seatsLow ? colors.statusError : colors.onSurfaceVariant }]}>
                              {seatsLeft} SEAT{seatsLeft !== 1 ? 'S' : ''} LEFT
                            </Text>
                          </View>
                        )}
                      </View>

                      <Pressable
                        onPress={(e) => { e.stopPropagation?.(); setFareModalTrip(trip); }}
                        hitSlop={8}
                        style={styles.fareInfoBtn}
                       accessibilityRole="button">
                        <Ionicons name="information-circle-outline" size={13} color={colors.onSurfaceVariant} />
                        <Text style={styles.fareInfoText}>Fare breakdown</Text>
                      </Pressable>

                      {expandedTripId === trip.id && (
                        <InlineRideDetails
                          tripId={trip.id ?? ''}
                          board={selectedStop?.name ?? ([
                            trip.suggestedPickupStop?.name,
                            trip.suggestedPickupStop?.landmark,
                            // ~80 m a minute on foot; under 50 m is "you're there".
                            trip.suggestedPickupStop?.walkM != null && trip.suggestedPickupStop.walkM >= 50
                              ? `${Math.max(1, Math.round(trip.suggestedPickupStop.walkM / 80))} min walk`
                              : null,
                          ].filter(Boolean).join(' · ') || (trip.origin?.address ?? originText).split(',')[0])}
                          alight={trip.suggestedDropoffStop?.name ?? (trip.destination?.address ?? destText).split(',')[0]}
                          when={timeStr}
                          seatsLeft={seatsLeft}
                          fare={displayFare}
                          colors={colors}
                          onBook={book}
                        />
                      )}
                    </Pressable>
                    </MorphSource>

                    {enRoutePickerTripId === trip.id && (
                      <Entrance
                        animation="slideDown"
                        duration={350}
                        style={styles.stopPickerCard}
                      >
                        <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: spacing.sm }}>
                          <Text variant="labelLarge">Board at a stop</Text>
                          <Pressable onPress={() => setEnRoutePickerTripId(null)} hitSlop={8} accessibilityRole="button" accessibilityLabel="Close the stop picker">
                            <Ionicons name="close" size={18} color={colors.onSurfaceVariant} />
                          </Pressable>
                        </View>
                        {selectedStop && (
                          <Reveal><Pressable
                            style={[styles.stopRow, { borderColor: colors.outlineVariant }]}
                            onPress={() => {
                              const updated = { ...selectedStopByTrip };
                              delete updated[trip.id ?? ''];
                              setSelectedStopByTrip(updated);
                              setEnRoutePickerTripId(null);
                            }}
                           accessibilityRole="button">
                            <Ionicons name="navigate-circle-outline" size={16} color={colors.onSurfaceVariant} />
                            <Text variant="bodyMedium" color={colors.onSurfaceVariant} style={{ flex: 1 }}>Full route (from origin)</Text>
                            <Text variant="labelLarge">{formatGhs(fullFare)}</Text>
                          </Pressable></Reveal>
                        )}
                        {activeStops.map(stop => (
                          <StopRow
                            key={stop.id}
                            tripId={trip.id ?? ''}
                            stop={stop}
                            selected={selectedStop?.id === stop.id}
                            colors={colors}
                            rowStyle={styles.stopRow}
                            onPick={(fare) => {
                              setSelectedStopByTrip(prev => ({ ...prev, [trip.id ?? '']: { id: stop.id, name: stop.name, fare } }));
                              setEnRoutePickerTripId(null);
                            }}
                          />
                        ))}
                      </Entrance>
                    )}
                  </Entrance>
                  </Animated.View>
                );
              })}
            </View>
          </Entrance>
        )}
        </View>
      </ScrollView>

      {/* Filters sheet */}
      <Modal
        visible={filtersVisible}
        transparent
        animationType="slide"
        onRequestClose={() => setFiltersVisible(false)}
      >
        <Pressable style={styles.modalOverlay} onPress={() => setFiltersVisible(false)} accessibilityRole="button" accessibilityLabel="Close sort and filter">
          {/* The empty handler is deliberate: it swallows the tap so it does not
              reach the backdrop above and close the sheet the rider is using.
              It carries no accessibilityRole — as a "button" a screen reader
              announced the entire sheet as a control that does nothing. */}
          <Pressable style={[styles.modalSheet, { backgroundColor: colors.surfaceContainer }]} onPress={() => {}}>
            <View style={styles.modalHandle} />
            <Text variant="titleMedium" style={{ marginBottom: spacing.lg }}>Sort & Filter</Text>

            <Text variant="label" color={colors.onSurfaceVariant} style={{ marginBottom: spacing.sm }}>SORT BY</Text>
            {([
              { key: 'time', label: 'Soonest departure', icon: 'time-outline' },
              { key: 'priceAsc', label: 'Lowest price', icon: 'arrow-down-outline' },
              { key: 'priceDesc', label: 'Highest price', icon: 'arrow-up-outline' },
              { key: 'seats', label: 'Most seats left', icon: 'people-outline' },
            ] as const).map((opt) => {
              const active = sortBy === opt.key;
              return (
                <Pressable
                  key={opt.key}
                  style={[styles.sortRow, active && { borderColor: colors.primary, backgroundColor: colors.primary + '12' }]}
                  onPress={() => setSortBy(opt.key)}
                  accessibilityRole="radio"
                  accessibilityState={{ selected: active }}
                >
                  <Ionicons name={opt.icon} size={16} color={active ? colors.primary : colors.onSurfaceVariant} />
                  <Text variant="bodyMedium" style={{ flex: 1 }} color={active ? colors.primary : colors.onSurface}>
                    {opt.label}
                  </Text>
                  {active && <Ionicons name="checkmark-circle" size={18} color={colors.primary} />}
                </Pressable>
              );
            })}

            <Text variant="label" color={colors.onSurfaceVariant} style={{ marginTop: spacing.lg, marginBottom: spacing.sm }}>
              MINIMUM SEATS AVAILABLE
            </Text>
            <View style={styles.seatsFilterRow}>
              {[1, 2, 3, 4].map((n) => {
                const active = minSeats === n;
                return (
                  <Pressable
                    key={n}
                    style={[styles.seatsFilterChip, active && { borderColor: colors.primary, backgroundColor: colors.primary + '18' }]}
                    onPress={() => setMinSeats(n)}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: active }}
                  >
                    <Text variant="labelLarge" color={active ? colors.primary : colors.onSurfaceVariant}>{n}+</Text>
                  </Pressable>
                );
              })}
            </View>

            <View style={{ flexDirection: 'row', gap: spacing.md, marginTop: spacing.xl }}>
              <Pressable
                style={[styles.modalClose, { flex: 1, backgroundColor: colors.surfaceContainerHigh, marginTop: 0 }]}
                onPress={() => { setSortBy('time'); setMinSeats(1); }}
                accessibilityRole="button"
                accessibilityLabel="Reset filters"
              >
                <Text variant="labelLarge">Reset</Text>
              </Pressable>
              <Pressable
                style={[styles.modalClose, { flex: 1, backgroundColor: colors.primary, marginTop: 0 }]}
                onPress={() => setFiltersVisible(false)}
                accessibilityRole="button"
                accessibilityLabel="Apply filters"
              >
                <Text variant="labelLarge" color={colors.onPrimary}>Done</Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </Modal>

      {/* Fare breakdown modal */}
      <Modal
        visible={!!fareModalTrip}
        transparent
        animationType="slide"
        onRequestClose={() => setFareModalTrip(null)}
      >
        <Pressable style={styles.modalOverlay} onPress={() => setFareModalTrip(null)} accessibilityRole="button" accessibilityLabel="Close fare breakdown">
          <Pressable style={[styles.modalSheet, { backgroundColor: colors.surfaceContainer }]} onPress={() => {}}>
            <View style={styles.modalHandle} />
            <Text variant="titleMedium" style={{ marginBottom: spacing.lg }}>Fare breakdown</Text>
            {fareModalTrip && (() => {
              // BUGFIX: this used to invent the breakdown — it split the server's
              // per-seat fare into a fabricated "base fare" and a "Platform fee
              // (5%)" that exists nowhere in the pricing model. The platform
              // commission is 15% and is deducted from the DRIVER's earnings, not
              // added to the rider's fare, so showing it as a rider line item was
              // both the wrong number and the wrong party. The breakdown now
              // shows only what the rider is actually charged.
              const fare = fareModalTrip.farePerSeatPesewas ?? 0;
              const heavySurcharge = heavyLoad ? 10 : 0;
              const total = fare + heavySurcharge;
              const distKm = fareModalTrip.route?.distanceKm;
              const seats = fareModalTrip.maxSeats;
              const tripTotal = (fareModalTrip as { totalTripCostPesewas?: number }).totalTripCostPesewas;
              return (
                <View style={{ gap: spacing.sm }}>
                  {distKm ? (
                    <View style={styles.breakdownRow}>
                      <Text variant="bodyMedium" color={colors.onSurfaceVariant}>Route distance</Text>
                      <Text variant="bodyMedium">{distKm.toFixed(1)} km</Text>
                    </View>
                  ) : null}
                  {tripTotal && seats ? (
                    <View style={styles.breakdownRow}>
                      <Text variant="bodyMedium" color={colors.onSurfaceVariant}>Whole trip ÷ {seats} seats</Text>
                      <Text variant="bodyMedium">{formatGhs(tripTotal)}</Text>
                    </View>
                  ) : null}
                  <View style={styles.breakdownRow}>
                    <Text variant="bodyMedium" color={colors.onSurfaceVariant}>Your seat</Text>
                    <Text variant="bodyMedium">{formatGhs(fare)}</Text>
                  </View>
                  {heavyLoad && (
                    <View style={styles.breakdownRow}>
                      <Text variant="bodyMedium" color={colors.onSurfaceVariant}>Heavy load surcharge</Text>
                      <Text variant="bodyMedium">{formatGhs(heavySurcharge)}</Text>
                    </View>
                  )}
                  <View style={[styles.breakdownRow, styles.breakdownTotal]}>
                    <Text variant="titleSmall">Total per seat</Text>
                    <Text variant="titleSmall" color={colors.primary}>{formatGhs(total)}</Text>
                  </View>
                  <Text variant="caption" color={colors.onSurfaceVariant} style={{ marginTop: spacing.xs, textAlign: 'center' }}>
                    Fares are per seat and may include a surge multiplier during peak hours.
                  </Text>
                </View>
              );
            })()}
            <Pressable
              style={[styles.modalClose, { backgroundColor: colors.primary }]}
              onPress={() => setFareModalTrip(null)}
              accessibilityRole="button"
              accessibilityLabel="Close fare breakdown"
            >
              <Text variant="labelLarge" color={colors.onPrimary}>Got it</Text>
            </Pressable>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

// Memoized so the outgoing stage stays static during trip.tsx crossfades.
export const SelectStage = React.memo(SelectStageImpl);

const makeStyles = (colors: Colors) => StyleSheet.create({
  safe: { flex: 1, backgroundColor: 'transparent' },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing['2xl'],
    paddingVertical: spacing.base,
  },
  headerBackBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: colors.surfaceCard,
    borderWidth: 1,
    borderColor: colors.rimLight,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitleGroup: {
    flex: 1,
    alignItems: 'center',
  },
  headerTitle: {
    fontFamily: fonts.displayBold,
    fontSize: 17,
    lineHeight: 22,
    color: colors.onSurface,
    letterSpacing: -0.3,
  },
  headerSubtitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 2,
  },
  headerSubtitle: {
    fontFamily: fonts.regular,
    fontSize: 12,
    lineHeight: Math.round(12 * 1.3),
    color: colors.onSurfaceVariant,
    maxWidth: 100,
  },
  // Sits behind the header only — deep enough to keep the title/back button
  // legible over map tiles, shallow enough that the map is unmistakably a map.
  topScrim: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    height: 170,
  },
  heroWrap: {
    // Taller than the old 140 now that this is a real map window rather than a
    // decorative gradient over black.
    height: 190,
    marginTop: -32,
    zIndex: 0,
    overflow: 'hidden',
    justifyContent: 'center',
  },
  heroFade: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: 90,
  },
  dockedContent: {
    flex: 1,
    marginTop: -28,
    borderTopLeftRadius: radii['4xl'],
    borderTopRightRadius: radii['4xl'],
    backgroundColor: colors.backgroundDeep,
    paddingHorizontal: spacing['2xl'],
    paddingTop: spacing.xl,
    gap: spacing.xl,
    zIndex: 1,
  },
  searchBar: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.surfaceInput,
    borderRadius: radii.xl,
    borderWidth: 1,
    borderColor: colors.rimLight,
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 10,
  },
  searchBarText: {
    flex: 1,
    fontFamily: fonts.regular,
    fontSize: fontSizes.bodyMedium,
    lineHeight: Math.round(fontSizes.bodyMedium * 1.3),
    color: colors.onSurface,
  },
  tierPillsRow: {
    gap: 8,
    paddingVertical: 2,
    paddingHorizontal: spacing['2xl'],
  },
  tierPillsBleed: {
    marginHorizontal: -spacing['2xl'],
  },
  tierPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 999,
    backgroundColor: colors.surfaceCard,
    borderWidth: 1.5,
    borderColor: 'rgba(255,255,255,0.10)',
  },
  tierPillAllActive: {
    borderColor: colors.primary,
    backgroundColor: `${colors.primary}18`,
  },
  tierPillText: {
    fontFamily: fonts.labelCaps,
    fontSize: 11,
    lineHeight: 15,
    color: colors.onSurfaceVariant,
    letterSpacing: 0.4,
  },
  tierPillTextActive: {
    color: colors.primary,
  },
  resultsCount: {
    fontFamily: fonts.semiBold,
    fontSize: 14,
    lineHeight: Math.round(14 * 1.3),
    color: colors.onSurfaceVariant,
    letterSpacing: 0.3,
    marginBottom: spacing.md,
  },
  tripCard: {
    backgroundColor: withOpacity(colors.surfaceCard, 0.7),
    borderRadius: radii['2xl'],
    borderWidth: 1,
    borderColor: colors.rimLight,
    padding: 16,
    gap: 12,
    overflow: 'hidden',
  },
  tripCardGlow: {
    position: 'absolute',
    top: -20,
    right: -20,
    width: 100,
    height: 100,
    borderRadius: 50,
  },
  tripCardTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  tripCardDriverInfo: {
    flex: 1,
    gap: 3,
  },
  tripCardDriverName: {
    fontFamily: fonts.semiBold,
    fontSize: 16,
    lineHeight: 21,
    color: colors.onSurface,
    letterSpacing: -0.2,
  },
  tripCardRatingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  tripCardRating: {
    fontFamily: fonts.semiBold,
    fontSize: 12,
    lineHeight: Math.round(12 * 1.3),
  },
  tripCardDot: {
    color: colors.onSurfaceVariant,
    fontSize: 12,
    lineHeight: Math.round(12 * 1.3),
    marginHorizontal: 1,
  },
  tripCardVehicle: {
    flex: 1,
    fontFamily: fonts.regular,
    fontSize: 12,
    lineHeight: Math.round(12 * 1.3),
    color: colors.onSurfaceVariant,
  },
  tripCardPriceCol: {
    alignItems: 'flex-end',
  },
  tripCardPrice: {
    fontFamily: fonts.displayBold,
    fontSize: fontSizes.fareMedium,
    lineHeight: fontSizes.fareMedium * 1.25,
    color: colors.onSurface,
    letterSpacing: -0.5,
  },
  tripCardPriceStrike: {
    fontFamily: fonts.regular,
    fontSize: 12,
    lineHeight: Math.round(12 * 1.3),
    color: colors.onSurfaceVariant,
    textDecorationLine: 'line-through',
  },
  tripCardRouteRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  tierBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 3,
    flexShrink: 0,
  },
  tierBadgeText: {
    fontFamily: fonts.labelCaps,
    fontSize: 9,
    lineHeight: 13,
    letterSpacing: 0.5,
  },
  tripCardChipGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexWrap: 'wrap',
    flex: 1,
  },
  tripCardMetaText: {
    flex: 1,
    fontFamily: fonts.regular,
    fontSize: 12,
    lineHeight: Math.round(12 * 1.3),
    color: colors.onSurfaceVariant,
  },
  seatsChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 3,
    flexShrink: 0,
  },
  seatsChipText: {
    fontFamily: fonts.labelCaps,
    fontSize: 9,
    lineHeight: 13,
    letterSpacing: 0.4,
  },
  tripCardBottom: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingTop: 4,
    borderTopWidth: 1,
    borderTopColor: colors.rimLightSubtle,
  },
  fareInfoBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    alignSelf: 'flex-start',
  },
  fareInfoText: {
    fontFamily: fonts.regular,
    fontSize: 11,
    lineHeight: Math.round(11 * 1.3),
    color: colors.onSurfaceVariant,
    textDecorationLine: 'underline',
  },
  scroll: {
    paddingBottom: spacing['3xl'],
    // Lets `dockedContent` stretch to the bottom of the screen. Without it a
    // short results list left the solid sheet floating with live map tiles
    // showing underneath it.
    flexGrow: 1,
  },
  searchCta: {},
  enRouteChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: colors.primary + '18',
    borderRadius: radii.full,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderWidth: 1,
    borderColor: colors.primary + '40',
  },
  enRouteChipActive: {
    backgroundColor: colors.primary,
    borderColor: colors.primary,
  },
  enRouteChipText: {
    fontFamily: fonts.semiBold,
    fontSize: 9,
    lineHeight: Math.round(9 * 1.3),
    color: colors.primary,
    letterSpacing: 0.2,
  },
  stopPickerCard: {
    backgroundColor: colors.surfaceContainerHigh,
    borderRadius: radii.xl,
    padding: spacing.base,
    borderWidth: 1,
    borderColor: colors.outlineVariant,
    marginTop: -spacing.sm,
  },
  stopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.sm,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: 'transparent',
    marginBottom: spacing.xs,
  },
  resultsList: { gap: spacing.md },
  tripResultCard: {
    backgroundColor: colors.surfaceCard,
    borderRadius: radii.xl,
    padding: spacing.base,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.10)',
  },
  tripResultLeft: { flex: 1, gap: spacing.xs },
  routeArrowRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingLeft: 2,
  },
  routeArrowLine: { width: 16, height: 1, backgroundColor: colors.outline },
  tripResultRight: {
    alignItems: 'flex-end',
    gap: spacing.sm,
    paddingLeft: spacing.base,
  },
  // No drivers state
  noDriversCard: {
    alignItems: 'center',
    paddingVertical: spacing['2xl'],
    paddingHorizontal: spacing.xl,
  },
  noDriversCtas: {
    width: '100%',
    gap: spacing.md,
    marginTop: spacing.xl,
  },
  seatPickerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.sm,
  },
  seatStepper: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  seatStepperBtn: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surfaceContainerHigh,
    borderWidth: 1,
    borderColor: colors.outlineVariant,
  },
  payForAllRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.sm,
  },
  noDriversCtaBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    borderRadius: radii.xl,
    padding: spacing.base,
  },
  noDriversRetry: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.md,
  },
  // Fare breakdown modal
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'flex-end',
  },
  modalSheet: {
    borderTopLeftRadius: 32,
    borderTopRightRadius: 32,
    padding: spacing['2xl'],
    paddingBottom: spacing['3xl'],
  },
  modalHandle: {
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: colors.outline,
    alignSelf: 'center',
    marginBottom: spacing.xl,
  },
  breakdownRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: spacing.sm,
  },
  breakdownTotal: {
    borderTopWidth: 1,
    borderTopColor: colors.outline,
    marginTop: spacing.sm,
    paddingTop: spacing.md,
  },
  modalClose: {
    borderRadius: radii.full,
    paddingVertical: spacing.base,
    alignItems: 'center',
    marginTop: spacing.xl,
  },
  filterDot: {
    position: 'absolute',
    top: 6,
    right: 6,
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: colors.primary,
  },
  sortRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.md,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: 'transparent',
    marginBottom: spacing.xs,
  },
  seatsFilterRow: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  seatsFilterChip: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: spacing.md,
    borderRadius: radii.lg,
    borderWidth: 1.5,
    borderColor: colors.outlineVariant,
    backgroundColor: colors.surfaceContainerHigh,
  },
});
