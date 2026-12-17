import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, AppState, View, Text as RNText, BackHandler } from 'react-native';
import { CommonActions, useIsFocused, useNavigation, useRoute } from '@react-navigation/native';
import Animated, {
  FadeIn,
  interpolate,
  useSharedValue,
  useAnimatedStyle,
  withSpring,
  runOnJS,
} from 'react-native-reanimated';
import { useFocusEffect, useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { LinearGradient } from 'expo-linear-gradient';
import { bookingsApi } from '@eyego/api';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaFrame, useSafeAreaInsets } from 'react-native-safe-area-context';
import { withOpacity, springs, fonts, fontSizes, spacing, radii, MAX_SEATS_PER_BOOKING } from '@eyego/config';
import { SheetMetricsProvider, useCreateSheetMetrics, AppBackground, Pressable, goBack, goOut, afterTransition, morphSurfaceHidden, useDepthMotion, getTierTheme } from '@eyego/ui';
import { HeroBusProvider, minibus } from '@eyego/maps';
import { LIVERY, type RideTierId } from '../components/trip/RidePicker';
import { useRideEnded } from '../stores/rideEnded.store';
import { useColors } from '../utils/useColors';
import { useThemeStore } from '../stores/theme.store';
import { useTripFlow, CLIENT_OWNED_STAGES, TRIP_STAGE_ORDER, type TripStage } from '../stores/tripFlow.store';
import { useTripStore, stageForStatus, isTerminal } from '../stores/trip.store';
import { useRideStore } from '../stores/ride.store';
import { consumeTripSurfaceReturn, noteTripSurfaceBlur } from '../utils/tripSurfaceReturn';
import { seedDestination } from '../utils/journey';
import { TripMap } from '../components/trip/TripMap';
import { SearchStage } from '../components/trip/stages/SearchStage';
import { ConfigureStage } from '../components/trip/stages/ConfigureStage';
import { SelectStage } from '../components/trip/stages/SelectStage';
import { RequestStage } from '../components/trip/stages/RequestStage';
import { AssignedStage } from '../components/trip/stages/AssignedStage';
import { TrackingStage } from '../components/trip/stages/TrackingStage';
import { TripSheetHost } from '../components/trip/TripSheetHost';
import { BoardedCelebration } from '../components/BoardedCelebration';

/**
 * ONE SPRING, NOT A DURATION.
 *
 * This was `withTiming(700ms, Easing.out(Easing.cubic))`. A fixed duration is
 * the wrong instrument for a surface that is physically changing shape: the
 * outgoing stage, the incoming stage and the panel geometry underneath them all
 * have to arrive together, and a duration cannot adapt to a swap that starts
 * while the previous one is still settling.
 *
 * Note what this does NOT buy, because an earlier version of this comment
 * claimed it: `progress` is reset to 0 on every swap (see the effect below), so
 * there is no velocity handoff. There cannot be — the two layers are re-pointed
 * at a different pair of stages at that moment, so the value's OLD meaning does
 * not survive into the new one, and carrying its velocity across would be
 * carrying a number about the previous pair. What the spring gives here is a
 * settle whose shape matches the sheet's own height spring underneath it, so
 * the contents and the container stop moving together rather than one landing
 * first and waiting.
 *
 * `springs.morph` is the established container-transform token — the same spring
 * MorphTarget uses to grow the Where-To card into this surface — so a stage swap
 * reads as the one panel continuing to deform rather than as a second, unrelated
 * animation. (`MOTION_PROFILES.FLUID_MORPH` is the role-named alias for this
 * same spring, ζ ≈ 1.0 at response ≈ 0.46 s; the token is used directly here to
 * keep every surface in the flow reading from one name.) Critically damped, so
 * `progress` never leaves [0, 1] and the opacity it drives cannot overshoot into
 * a flash.
 */
const STAGE_TRANSITION_CFG = springs.morph;

/**
 * THE TRANSITION MATRIX (spec v2 §7, read off Yango's named state-pair
 * transitions). One named spring per rider-phase pair; anything unnamed keeps
 * the fade-through on STAGE_TRANSITION_CFG. "Bus found" is the ONE swap allowed
 * to overshoot — it is good news and should land like it; everything else is
 * critically damped.
 */
type StageSpring = { stiffness: number; damping: number; mass: number };
const STAGE_TRANSITIONS: Partial<Record<string, StageSpring>> = {
  // Forward through the Where-To pages: the panel's own spring (paged flow).
  'search>configure': springs.morph,
  'configure>select': springs.morph,
  'search>select': springs.morph, // Book-a-seat skips configure
  // Committing: quick and decisive.
  'select>request': springs.standard, // seat booked → finding
  'configure>request': springs.standard, // private bus requested → finding
  'request>assigned': springs.accent, // bus found: the one overshoot
  'assigned>tracking': springs.standard, // on board: no fuss
  // Setbacks: slower, never bouncy — bad news should not spring.
  'request>select': springs.emphasized, // no bus → pick another
  'request>configure': springs.emphasized, // no bus → change the ride
  'assigned>request': springs.emphasized, // driver dropped out → searching again
  // Leaving the trip (completed / cancelled → home search): the long settle.
  'request>search': springs.system,
  'assigned>search': springs.system,
  'tracking>search': springs.system,
  // Back through the Where-To pages.
  'select>configure': springs.morph,
  'configure>search': springs.morph,
  'select>search': springs.morph,
};
const transitionFor = (from: TripStage, to: TripStage): StageSpring => STAGE_TRANSITIONS[`${from}>${to}`] ?? STAGE_TRANSITION_CFG;

/**
 * WHICH STAGE SWAPS ARE THE SAME PANEL, AND WHICH ARE DIFFERENT PAGES.
 *
 * Every swap used to be one uniform cross-dissolve: both stages at ~50 %
 * opacity through the middle of the spring, each sliding ±12–16 pt. That is
 * the right gesture for `search → configure → select`, which really is a paged
 * flow — three separate screens of the Where-To questionnaire, and the small
 * slide is what tells the rider they moved forward through it.
 *
 * It is the wrong gesture for the three swaps below. `select → request →
 * assigned → tracking` is not paging; it is ONE panel whose contents change as
 * the trip progresses — pick a tier, we're finding you a driver, here is your
 * driver, here is the ride. The panel never leaves, and the sheet underneath is
 * already animating its own height continuously across these swaps. Dissolving
 * the contents against that moving container is what made these three read as
 * cheap: mid-flight you see two half-transparent panels stacked on a third
 * shape that is still resizing, and the eye reads three surfaces where there
 * is one.
 *
 * So these three get a container transform instead — a fade-THROUGH, not a
 * cross-fade. The outgoing content is gone before the incoming appears, so the
 * two never overlap and there is no double-exposure; the incoming grows the
 * last few per cent into place, which reads as the container's contents
 * re-forming. No translation at all: translation is precisely the signal that
 * says "a different page arrived", and here nothing arrived.
 *
 * Keyed by destination stage, because the flow only reaches each of these from
 * one place; a swap into a stage not listed here keeps the paged dissolve.
 */
const CONTAINER_TRANSFORM_INTO: Partial<Record<TripStage, readonly TripStage[]>> = {
  request: ['select'],
  assigned: ['request'],
  tracking: ['assigned'],
};

/**
 * The crossover point of the fade-through, as a fraction of the spring.
 *
 * Below it the outgoing content finishes leaving; above it the incoming starts
 * arriving. They must not overlap — an overlap is a cross-fade, which is the
 * thing being replaced. 0.35 rather than 0.5 because `springs.morph` is
 * critically damped and spends its back half decelerating: splitting at the
 * midpoint of PROGRESS would give the incoming content most of the wall-clock
 * time and make the exit feel clipped.
 */
const FADE_THROUGH_PIVOT = 0.35;

/**
 * Paged swaps: the windows of spring progress over which the outgoing page
 * leaves and the incoming one (and the map, when it is arriving) appears.
 * They overlap by design — see `incomingStyle`.
 */
const OVERLAP_OUT = [0, 0.55];
const OVERLAP_IN = [0.06, 0.6];

/**
 * Where a control has to sit to clear TripMap's recentre chip.
 *
 * That chip is `top: insets.top + 12` and 40 pt tall (`styles.recenter` in
 * TripMap.tsx). 12 + 40 + 10 of breathing room. Named rather than inlined
 * because the two files have to agree and the failure is silent overlap.
 */
const RECENTER_CHIP_CLEARANCE = 62;

/**
 * WHY THERE IS NO SCALE HERE, WHICH A CONTAINER TRANSFORM NORMALLY HAS.
 *
 * The textbook fade-through grows the incoming content the last few per cent
 * into place. That needs a transform origin at the container's own anchor, and
 * these two layers are `StyleSheet.absoluteFill` — full-screen — so a `scale`
 * on them resolves about the SCREEN's centre. For content that sits low on the
 * display, scaling about the screen centre translates it: starting at 0.94
 * would lift the panel roughly a dozen points and drop it into place, which
 * reads as a slide — the exact signal this transition is trying not to send.
 * (This codebase has been caught by "RN scales about the centre" before.)
 *
 * `transformOrigin: 'bottom center'` is available on RN 0.81 and is used
 * elsewhere in the UI package, so this is fixable — but only once the panel's
 * real anchor is established, and the panel is hosted by `TripSheetHost`, a
 * SIBLING of these layers, not by the layers themselves. Getting that wrong is
 * worse than omitting it: a mis-anchored scale is a slide with extra steps.
 *
 * The fade-through alone is the part that carries the change, because it is the
 * overlap that was making these three swaps look cheap — two half-transparent
 * panels over a sheet that is itself still resizing. Removing the overlap
 * leaves one surface changing its contents, and the sheet's own height spring
 * supplies the container continuity. The scale is an enhancement on top of
 * that, and it is left for a pass that can watch it on a device.
 */



/**
 * The persistent trip surface — ONE route hosting the whole booking flow as
 * stages (search → select → request → assigned → tracking) so the map and
 * panel stay mounted while only stage content changes. Route config mirrors
 * the old where-to screen: animation 'none' + transparentModal, because the
 * MorphProvider clone owns the entrance/exit choreography.
 *
 * Stage swaps crossfade through one shared progress value: the outgoing
 * stage fades/lifts away while the incoming one fades/rises in, both mounted
 * for the duration — no unmount jump-cuts, exactly the Yango morph feel.
 *
 * ALL FIVE stages now live here. `assigned` and `tracking` used to bridge out
 * to `/ride/[id]/tracking`, a 1754-line screen with its own MapView, its own
 * camera and its own Directions retry ladder — so the one moment the rider
 * cares most about (a car approaching) was the one moment the map was torn
 * down and rebuilt. That route is no longer reachable from the flow.
 */
/**
 * ── THE ONE BACKGROUND, AND THE MAP THAT IS NOT ALWAYS THERE ────────────────
 *
 * WHAT WAS WRONG. Four of the six stages mounted their OWN `<AppBackground />`
 * — a full-screen Skia canvas — on top of the root one this route already sits
 * over. `/trip` is a `transparentModal` with a transparent `contentStyle` (see
 * app/_layout.tsx), which means the app's ambient shader has been visible
 * through this surface the whole time; every per-stage background was a second
 * canvas painted over a first, opaquely, to hide it.
 *
 * The cost lands exactly where it hurts most. During a stage swap BOTH stages
 * are mounted, so tapping "Order Ride" (search → configure) meant, in one
 * frame: the root shader, a live MapLibre view underneath, the outgoing
 * stage's static Skia canvas, and the incoming stage's ANIMATED one — four
 * full-screen surfaces plus two React trees, competing for the frame the morph
 * spring needed. That is the reported "very jumpy and laggy".
 *
 * WHAT IT IS NOW. Stages are transparent. The root `AppBackground` is the
 * background for all of them, so a stage change composites two content trees
 * and nothing else, and the shader is never torn down and rebuilt — which also
 * means the ambient light does not visibly restart every time the flow moves
 * forward.
 *
 * THE MAP. `search` does not draw one — it covered it with an opaque backdrop,
 * so MapLibre was rendering every frame to be looked at by nobody, through the
 * transition the rider complained about most. From `configure` onward the map
 * IS the route preview and must be there: `configure` opens on "Choose your
 * ride", where the whole point of the screen is comparing prices for a journey,
 * and a journey you cannot see is a number with nothing attached to it.
 *
 * So it is mounted lazily — and once mounted it stays, because the one thing
 * worse than a map you cannot see is a map torn down and rebuilt while a rider
 * watches a car approach.
 */
const MAP_STAGES: readonly TripStage[] = ['configure', 'select', 'request', 'assigned', 'tracking'];

/**
 * Where the map starts WARMING.
 *
 * `search` is now the last stage before the map is needed. It is a long-dwell
 * stage — the rider is typing a destination and confirming a pickup — so
 * MapLibre's initialisation lands in a quiet frame instead of on top of the
 * search→configure transition. The mount is additionally deferred through
 * `runAfterInteractions` below, so it cannot land on the home→search morph
 * either. By the time `configure` renders the map is already alive and the
 * crossfade is pure compositing.
 */
const MAP_WARM_STAGE: TripStage = 'search';

function renderStage(stage: TripStage) {
  switch (stage) {
    case 'search': return <SearchStage />;
    // Steps 3-5 of the paged Where-to flow; SearchStage owns 1-2.
    case 'configure': return <ConfigureStage />;
    case 'select': return <SelectStage />;
    case 'request': return <RequestStage />;
    case 'assigned': return <AssignedStage />;
    case 'tracking': return <TrackingStage />;
    default: return null;
  }
}

export default function TripScreen() {
  const colors = useColors();
  // Drives this screen's own copy of the ambient background — see the note on
  // `opaqueFloor` in the render for why it has one.
  const isDark = useThemeStore((s) => s.isDark);
  const { height: screenHeight } = useSafeAreaFrame();
  /**
   * The channel the sheet publishes its top edge on and the map reads its
   * camera padding from. Scoped to this surface rather than global: a module
   * singleton would be shared with any other map in the process, and the
   * rider's sheet would silently pad someone else's camera.
   */
  const sheetMetrics = useCreateSheetMetrics(screenHeight);
  const params = useLocalSearchParams<{
    stage?: string; tier?: string; type?: string; morphId?: string; bookingId?: string;
    /** Home's product choice: seat · bus · ride (client 2026-10-29, item 8). */
    product?: string;
    /**
     * The pending on-demand request this surface was opened to show.
     *
     * Home's "looking for a driver" card passes it. It was NOT declared here,
     * so the reset guard below could not see it, and tapping that card rendered
     * the request stage for a frame and then threw the rider onto the Where-To
     * sheet — "it takes me to the looking for a driver page then redirects to
     * the where to page". Same class of bug as `bookingId`, same fix.
     */
    resumeRequestId?: string;
    /**
     * One specific trip to show — an upcoming seat (not yet "active", see
     * SCHEDULED_RIDE_BLOCK_MINUTES) or the ride a "you already have one"
     * refusal pointed at. Watched before hydrating, so it wins.
     */
    tripId?: string;
    /** A destination chosen elsewhere (Browse) — applied after the re-seed. */
    destName?: string; destAddress?: string; destLat?: string; destLng?: string; seats?: string;
  }>();
  const stage = useTripFlow((s) => s.stage);
  const seed = useTripFlow((s) => s.seed);
  const popStage = useTripFlow((s) => s.popStage);
  const syncFromServer = useTripFlow((s) => s.syncFromServer);
  const tripStatus = useTripStore((s) => s.snapshot?.status ?? null);
  const hydrate = useTripStore((s) => s.hydrate);
  const router = useRouter();
  const insets = useSafeAreaInsets();

  /**
   * ── A COVERED SURFACE PAINTS NOTHING ───────────────────────────────────────
   *
   * BUGFIX ("I chose to decline the trip I just joined and when I came back to
   * the homepage, the homepage seemed to be on top of the map — the Skia
   * background obviously isn't showing since the map is at the back. All the
   * other pages like Services and Activity are behind the map too. Fix this at
   * the core so I don't have to fix it again.")
   *
   * Exactly right, and it is structural. This route is a `transparentModal`
   * over `(tabs)`, and `(tabs)`' own scenes are transparent so the ROOT
   * `AppBackground` shader can show through every tab. That arrangement has one
   * hard rule attached to it, which nothing was enforcing: a transparent stack
   * only works if every screen in it that paints something opaque is the one on
   * top. This surface paints three opaque things — an opaque floor, its own
   * shader, and a full-screen MapLibre view — and any navigation that leaves it
   * MOUNTED underneath a newly-pushed screen (declining out of a joined trip,
   * a deep link, a push notification, anything that pushes rather than
   * dismisses) turns those three into the background of whatever landed on top.
   *
   * Chasing the navigation calls one at a time is what produced the previous
   * partial fixes — `surfaceRetired` handles exactly one of the paths (a trip
   * reaching a terminal status) and nothing else. The rule belongs here, on the
   * screen that owns the pixels: if this surface is not the one being looked
   * at, it draws nothing. `useIsFocused` is false for a screen that is still
   * mounted but covered, which is precisely the condition, and it is the same
   * flag TripMap already uses to park its camera loop.
   *
   * Hidden rather than unmounted: the map must survive being covered for the
   * length of a ride (the rider opens their wallet and comes back), and tearing
   * a MapLibre view down and rebuilding it is the expensive, crash-prone thing
   * this whole surface exists to avoid.
   */
  const isFocused = useIsFocused();

  // Seed the stage machine once per surface open, from route params.
  useEffect(() => {
    const seeded = (params.stage as TripStage) ?? 'search';
    /**
     * THE TIER THE RIDER PICKED HAS TO SURVIVE THE TRIP TO THE PICKER.
     *
     * BUGFIX ("I chose Premium on Services, set my trip, and Choose Your Ride
     * came up on Economy"). Exactly right: `seed()` stored the tier on the FLOW
     * store, and `ConfigureStage` reads `rideTier` off the RIDE store, which
     * nothing ever wrote — so it kept its `'ECO'` initial value and the rider's
     * choice was silently discarded one screen before the screen that shows it.
     *
     * The two stores also disagree on spelling: Services links out with the
     * card's own id (`economy`/`comfort`/`premium`) while the wire values are
     * `ECO`/`COMFORT`/`PREMIUM`, so this normalises rather than upper-casing —
     * `'ECONOMY'` is not a tier the quote endpoint knows.
     */
    const tierParam = params.tier?.toUpperCase();
    const seededTier =
      tierParam === 'PREMIUM'
        ? 'PREMIUM'
        : tierParam === 'COMFORT'
        ? 'COMFORT'
        : tierParam === 'ECONOMY' || tierParam === 'ECO'
        ? 'ECO'
        : null;
    // A NEW BOOKING STARTS CLEAN. An abandoned one left Doorstep, Heavy load, the
    // note and an 8-seat party in the store, and the next ride was priced with
    // them unseen (Android run 50058455723 #11).
    if (seeded === 'search' || seeded === 'configure') {
      const ride = useRideStore.getState();
      ride.setRideOptions({ doorstepPickup: null, heavyLoad: false, pickupNote: '' });
      ride.setRequestSeats(Math.min(MAX_SEATS_PER_BOOKING, Math.max(1, Number(params.seats) || 1)), true);
    }
    if (seededTier) useRideStore.getState().setRideOptions({ rideTier: seededTier });
    /**
     * A GROUP RIDE STARTS AT TWO.
     *
     * BUGFIX, the last mile of "when I tap on the group ride thing it just takes
     * me to the normal flow". Even with a group-specific picker, a flow that
     * opens on one seat is the solo flow wearing a different heading — the rider
     * has to do work before it becomes the thing they asked for. Two is the
     * smallest number that is a group; the picker goes to eight from there.
     */
    /**
     * THE THREE PRODUCTS (client 2026-10-29, item 8). Home asks first:
     *   seat → join a bus passing you: search, then the bus list (SelectStage)
     *   bus  → book the whole bus: the group flow, party preset to a full bus
     *   ride → a private bus on demand: the ordinary configure flow
     */
    const flowType = params.product === 'bus' ? 'group' : params.product === 'seat' ? 'seat' : params.type;
    if (flowType === 'group') {
      const ride = useRideStore.getState();
      const min = params.product === 'bus' ? MAX_SEATS_PER_BOOKING : 2;
      if (ride.requestSeatCount < min) ride.setRequestSeats(min, ride.requestCoverAll);
    }
    seed({
      stage: seeded,
      tier: params.tier,
      type: flowType,
      morphId: params.morphId,
      bookingId: params.bookingId,
    });
    // After `seed`, which clears the search place: a destination picked on
    // another screen arrives as if typed into Where-To.
    const destLat = Number(params.destLat);
    const destLng = Number(params.destLng);
    if (params.destName && Number.isFinite(destLat) && Number.isFinite(destLng)) {
      seedDestination({
        name: params.destName,
        fullAddress: params.destAddress || params.destName,
        latitude: destLat,
        longitude: destLng,
      });
    }
    // ONE-CALL REHYDRATION. If a ride is already live — cold start, app killed
    // mid-trip, deep link — this is what makes the surface open on the right
    // stage instead of dropping the rider back on 'search' as though nothing
    // were happening. Neither app had an equivalent before.
    //
    // The fallback matters as much as the hydration: every entry point that
    // used to push `/ride/[id]/tracking` now seeds a live stage (`assigned`)
    // so the surface opens on the panel instead of flashing the search sheet.
    // If that ride has since ended, there is no snapshot for the stage to
    // render and `stageForStatus` returns null for terminal statuses — so
    // without this the rider would sit on an empty tracking panel forever.
    if (params.tripId) useTripStore.getState().watch(params.tripId);
    void hydrate().then(({ trip, ok }) => {
      // BUGFIX (three reports, one line): "after paying I land on Where To",
      // "the live tracking card takes me to Where To", "book + send invite
      // sends me to Where To".
      //
      // `hydrate()` resolves the rider's active SOLO ride via `rides/active`.
      // A seat on a driver-created GROUP trip is not one, so `trip` is
      // legitimately null for every group flow — and this fallback then threw
      // the rider onto the search sheet from a perfectly live booking. The
      // same happened whenever the call merely FAILED, because the old
      // `catch { return null }` made offline look identical to no-trip.
      //
      // So: never reset on a failed lookup, and never reset a stage that was
      // seeded for a specific booking — that booking is the thing being shown.
      if (!ok) return;
      if (trip) return;
      if (params.bookingId || params.tripId) return;
      // Same reasoning as `bookingId`: the surface was opened to show ONE
      // specific pending request, and `rides/active` legitimately returns null
      // for it, so a null lookup is not evidence that there is nothing to show.
      if (params.resumeRequestId) return;
      if (CLIENT_OWNED_STAGES.includes(seeded)) return;
      syncFromServer('search');
    });

    /**
     * THE RIDER ASKED FOR THE SEARCH SHEET. LET THEM HAVE IT.
     *
     * BUGFIX — "if you go to the Where To page it just takes you to the live
     * ride."
     *
     * `/where-to` redirects here with `stage=search`, and the projection effect
     * below then reads the live trip's status and overwrites that stage on the
     * very next frame. Correct for a RESUME; wrong for a deliberate tap, which
     * is why the search sheet was unreachable for the whole of a ride.
     *
     * `params.stage` is the discriminator, and it is a reliable one: a resume
     * seeds a LIVE stage ('assigned'/'tracking') or nothing at all, while every
     * deliberate route into the sheet names a client-owned one. So a
     * client-owned seed pins the surface, and — because a person can only be in
     * one car — flips the booking to a guest booking.
     */
    if (CLIENT_OWNED_STAGES.includes(seeded)) {
      void bookingsApi
        .getActive()
        .then((res: any) => {
          const live = res?.data?.data ?? null;
          useTripFlow.getState().pinToSearch(!!live?.id);
        })
        // A lookup that failed is not evidence of no ride — but it IS evidence
        // the rider asked to be here, so pin without the guest switch and let
        // the server refuse a second self-booking if there is one.
        .catch(() => useTripFlow.getState().pinToSearch(false));
    }
    /**
     * RE-SEED WHEN THE PARAMS CHANGE, NOT ONLY WHEN THE SCREEN MOUNTS.
     *
     * BUGFIX ("I choose Economy on Services and I get redirected to Where To
     * with my trip in Comfort"). `/trip` is one route. Tapping a second tier
     * card pushes it again with different params, and expo-router updates the
     * params on the SAME mounted screen — so an effect keyed on `[]` never ran
     * a second time and the surface kept whichever tier opened it first. The
     * seeding code was correct; it simply was not reached.
     *
     * Keyed on the params that decide what this surface IS. Everything inside
     * is idempotent for a given set of them.
     */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.stage, params.tier, params.type, params.product, params.morphId, params.bookingId, params.resumeRequestId, params.tripId, params.destLat, params.destLng]);

  /**
   * THE PROJECTION. Once a trip exists its status decides the stage, full
   * stop. The client no longer navigates itself forward and then has to
   * defend that decision against contradicting pushes — which is what made
   * the request flow feel inconsistent.
   */
  useEffect(() => {
    const derived = stageForStatus(tripStatus);
    if (derived) syncFromServer(derived);
  }, [tripStatus, syncFromServer]);

  /**
   * ── A LIVE RIDE IS A NEW CHAPTER: NOTHING BEHIND IT BUT HOME ───────────────
   *
   * BUGFIX ("I searched a new destination from the Where-To I was linked to,
   * tapped request, and it took me back to the 'no rides yet — notify me'
   * page… pages you get to through other pages show you the page you came
   * from, when they should take you home").
   *
   * This surface is a transparentModal, so whatever opened it — Browse, a trip
   * card, a seat page — stays mounted underneath: every exit unwinds onto it,
   * and any moment this surface paints nothing, it shows through. Once the
   * stage belongs to the server (a request is out, a driver is coming, the
   * ride is on), that history is finished business. So the stack is cut to
   * [root, this surface, …whatever sits above it] by RESET with the same route
   * keys — nothing that stays is remounted — and every way out lands on Home.
   */
  const navigation = useNavigation();
  const routeKey = useRoute().key;
  useEffect(() => {
    if (CLIENT_OWNED_STAGES.includes(stage)) return;
    const state = navigation.getState();
    if (!state) return;
    const mine = state.routes.findIndex((r) => r.key === routeKey);
    if (mine <= 1) return;
    navigation.dispatch(
      CommonActions.reset({
        ...state,
        routes: [state.routes[0], ...state.routes.slice(mine)],
        index: state.index - (mine - 1),
      } as any),
    );
  }, [stage, navigation, routeKey]);

  /**
   * THE TERMINAL HAND-OFF. `stageForStatus` deliberately returns null for
   * COMPLETED/CANCELLED/etc, so without this the surface would sit on the last
   * live stage forever. The legacy tracking screen owned this exit; now the
   * surface does, which is why that route can retire.
   *
   * Guarded by a ref rather than by the status alone: the same terminal
   * snapshot arrives again on every reconnect replay, and `router.replace`
   * fired twice stacks two receipts.
   */
  const handedOff = useRef(false);
  /**
   * Mirrors `handedOff` as state, purely so the map can be torn down.
   *
   * BUGFIX ("i finished the trip but the homepage shown afterwards is under the
   * map — the background is the opaque map instead of the skia background").
   *
   * `router.replace` swaps THIS route's entry, but the rider reached the trip
   * surface through the invite/booking flow, so the surface was not the only
   * thing on the stack and the replace did not take the map with it. The tab
   * scenes are deliberately transparent — that is what lets the root
   * AppBackground show through every tab — so a still-mounted MapLibre view
   * anywhere below them is what the rider sees as their home background.
   *
   * Unmounting the map on the terminal transition fixes it for every stack
   * shape, rather than for the one navigation path that happened to be tested.
   * There is nothing left to render on it at this point either: the trip is
   * over and the channel has already been stopped.
   */
  const [surfaceRetired, setSurfaceRetired] = useState(false);
  const snapshot = useTripStore((s) => s.snapshot);
  const unwatch = useTripStore((s) => s.unwatch);
  useEffect(() => {
    if (!isTerminal(tripStatus) || handedOff.current || !snapshot) return;
    /**
     * NOBODY FOUND IS ANSWERED WHERE IT HAPPENED.
     *
     * FEATURE ("the waiting-to-be-matched page … make it complete like Uber and
     * Bolt"; no-drivers choice: "the map stays, with Try again, Schedule this
     * ride, and a seat on a group bus"). Retiring the surface here threw the
     * rider to Home mid-thought and explained it with a sheet. The request
     * stage now owns this ending: it keeps the map and offers the next move,
     * and it releases the trip itself on whichever exit the rider takes.
     */
    if ((tripStatus === 'NO_DRIVERS_FOUND' || tripStatus === 'EXPIRED') && stage === 'request') return;
    handedOff.current = true;
    setSurfaceRetired(true);
    // Stop the channel BEFORE navigating: a socket still applying events to a
    // dead trip is what kept the old flow's "reconnecting" chip alive on the
    // receipt screen.
    unwatch();
    if (tripStatus === 'COMPLETED') {
      // The journey is over. Its pickup outlived it: the next booking went out
      // from the OLD pickup, 7 km from the rider (run 48542700642 #5). With
      // origin null, Where-to seeds the pickup from GPS again.
      useRideStore.setState({ origin: null, destination: null });
      const bid = snapshot.booking?.id;
      router.replace(
        `/ride/${snapshot.tripId}/complete${bid ? `?bookingId=${bid}` : ''}` as Href,
      );
    } else {
      /**
       * ── SAY WHY. ALWAYS. ───────────────────────────────────────────────────
       *
       * BUGFIX, two reports with one cause:
       *
       *   "I requested a trip and had a call, about 7 mins, and when I came
       *    back I was on the homepage with nothing showing I was even
       *    requesting a trip."
       *   "I waited to see what happens when it expires and nothing happens —
       *    it just redirects me to the homepage. Nothing tells me the ride
       *    expired or no one picked."
       *
       * The explanation existed and had exactly ONE owner: `TripStatusListener`,
       * which raises the RideEndedSheet notice from a LIVE `trip:status` socket
       * frame. That is the wrong (and only) place for it, because the socket is
       * precisely what a rider does not have during a seven-minute phone call.
       * iOS suspends the app, the frame is published to nobody, and the client
       * learns the trip is dead the other way — the channel's replay, or the
       * REST snapshot on foreground — neither of which passes through that
       * listener. So the surface tore itself down and dropped the rider on Home
       * with no notice raised, which is a silent redirect.
       *
       * The rule now: whoever LEARNS the trip ended raises the notice, and the
       * store's `raise` is last-one-wins so a socket frame and a replayed
       * snapshot describing the same ending are one piece of news, not two.
       *
       * Read off the snapshot rather than a socket payload, because a snapshot
       * is the one thing every path produces.
       */
      const fare = (snapshot as any)?.fare ?? null;
      const prepaid =
        ['MOMO', 'CARD', 'WALLET'].includes(String(fare?.paymentMethod ?? '')) &&
        String(fare?.paymentStatus ?? '') === 'PAID';
      // The snapshot carries `cancellation: { by, reason }` (trip-view.js).
      // This read a top-level `cancelledBy` that never existed, so every
      // cancel with a driver attached, the rider's own included, was announced
      // as "Your driver cancelled" (run 48542700642 #8, #16).
      const cancellation = (snapshot as any)?.cancellation ?? null;
      const cancelledBy = String(cancellation?.by ?? (snapshot as any)?.cancelledBy ?? '');
      const riderNoShow =
        (snapshot as any)?.booking?.status === 'NO_SHOW' || cancellation?.reason === 'RIDER_NO_SHOW';
      useRideEnded.getState().raise({
        reason:
          tripStatus === 'NO_DRIVERS_FOUND'
            ? 'NO_DRIVERS'
            : tripStatus === 'EXPIRED'
              ? 'EXPIRED'
              : riderNoShow
                ? 'RIDER_NO_SHOW'
              : cancelledBy === 'ADMIN'
                ? 'CANCELLED_BY_EYEGO'
              : tripStatus === 'NO_SHOW' || cancelledBy === 'DRIVER'
                ? cancelledBy === 'DRIVER' && tripStatus !== 'NO_SHOW'
                  ? 'DRIVER_CANCELLED'
                  : 'DRIVER_NO_SHOW'
                : cancelledBy === 'RIDER' || !(snapshot as any)?.driver
                  ? // Nobody accepted it, so no driver could have cancelled it.
                    'RIDER_CANCELLED'
                  : 'DRIVER_CANCELLED',
        refunded: prepaid,
        destinationLabel:
          (snapshot as any)?.dropoffAddress ??
          useRideStore.getState().destination?.address ??
          null,
        tripId: snapshot.tripId,
      });
      router.replace('/(tabs)/home' as Href);
    }
  }, [tripStatus, snapshot, unwatch, router, stage]);

  /**
   * CATCH UP THE MOMENT THE APP COMES BACK.
   *
   * The other half of the seven-minute phone call. The trip channel replays
   * from `lastSeq` on reconnect, but a socket that was killed while the process
   * was suspended can take seconds to notice — and if the trip was retired
   * server-side while we were away there may be nothing left in the room to
   * replay. `hydrate()` is one REST call that settles the whole question, and
   * it is the same call the cold-start path already trusts.
   *
   * Only while a trip is actually being followed: on the search sheet there is
   * nothing to catch up on and this would be a request per app switch.
   */
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next !== 'active') return;
      if (handedOff.current) return;
      if (!useTripStore.getState().snapshot) return;
      void hydrate();
    });
    return () => sub.remove();
  }, [hydrate]);

  /**
   * WHERE-TO IS AN ENTRANCE, NOT A DESTINATION.
   *
   * "if i click the back button on any page it shouldnt take me to the where to
   * page even if its in the stack. going back from another page should take me
   * to the homepage."
   *
   * The trip surface is a single route. Everything downstream of it — payment,
   * invite, guest selection — pushes ON TOP of it, so every `goBack()`
   * from those screens necessarily lands back here, and here re-seeds from
   * `params.stage`, which for a normal booking was never set and therefore
   * defaulted to 'search'. Backing out of payment dropped the rider on the
   * Where-To sheet with the booking they had just made invisible behind it.
   *
   * Patching each caller would need every screen that can ever sit above this
   * one to know what it is sitting above. Instead the rule lives in the one
   * place that can enforce it: a client-owned stage is only ever valid on the
   * focus that CREATED it. Regain focus on 'search' or 'select' and the rider
   * got here by backing into it, so send them home. A deliberate tap on the
   * Where-To pill is a fresh push, which is a first focus, which is untouched.
   */
  const firstFocus = useRef(true);
  useFocusEffect(
    useCallback(() => {
      // Blur, returned from EVERY path below. An expectation set before a push
      // is only spendable once this has run, so a focus event arriving while
      // the child is still on top cannot eat it — see utils/tripSurfaceReturn.
      const onBlur = () => noteTripSurfaceBlur();

      if (firstFocus.current) {
        firstFocus.current = false;
        return onBlur;
      }
      // ...EXCEPT when the surface opened that screen itself. The Where-To
      // sheet pushes its own children — the place picker, saved places, the
      // schedule screen — and coming back from one of those is the sheet's own
      // round trip, not a rider backing in from downstream. The stage looks
      // identical either way, so the screen that navigated declares the intent
      // and this consumes it once. Without it, choosing a destination (or
      // merely opening the picker and pressing back) threw the rider onto the
      // home screen and lost the search they were part-way through.
      if (consumeTripSurfaceReturn()) return onBlur;
      if (CLIENT_OWNED_STAGES.includes(useTripFlow.getState().stage)) {
        goOut('/(tabs)/home');
      }
      return onBlur;
    }, [router]),
  );

  // Hardware back for stages past the root — the search stage registers its
  // own handler (morph-back to the home pill). Registered per-stage so the
  // search handler wins whenever search is the active stage.
  /**
   * Leave the surface without ending the ride.
   *
   * `dismissTo` rather than `push`: the trip surface is a transparentModal over
   * the tab navigator, so pushing home would stack a second home screen behind
   * a modal that is still mounted. Dismissing unwinds to the real one, and the
   * live-ride card there is what brings the rider back.
   */
  const goHomeKeepingRide = useCallback(() => {
    goOut('/(tabs)/home');
  }, [router]);

  useEffect(() => {
    if (stage === 'search') return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      // `popStage` answers null on a server-owned stage — the ride cannot go
      // backwards. That is not a reason to trap the rider on the screen; see
      // the Home pill for the full reasoning.
      if (popStage() == null) goHomeKeepingRide();
      return true;
    });
    return () => sub.remove();
  }, [stage, popStage, goHomeKeepingRide]);

  // ── Stage crossfade: outgoing fades/lifts, incoming fades/rises ──
  const progress = useSharedValue(1);
  const [rendered, setRendered] = useState<{ current: TripStage; previous: TripStage | null }>(
    { current: stage, previous: null },
  );
  const renderedRef = useRef(rendered);
  renderedRef.current = rendered;

  useEffect(() => {
    if (stage === renderedRef.current.current) return;
    const from = renderedRef.current.current;
    setRendered({ current: stage, previous: from });
    progress.value = 0;
    progress.value = withSpring(1, transitionFor(from, stage), (finished?: boolean) => {
      'worklet';
      if (finished) runOnJS(setRendered)({ current: stage, previous: null });
    });
  }, [stage, progress]);

  /**
   * Lazy, one-way map mount — see MAP_STAGES above.
   *
   * `runAfterInteractions` rather than a bare effect: the flag flips during the
   * same commit that starts a stage spring, and mounting a MapLibre view is
   * native work on the main thread, which is the one thread the spring cannot
   * afford to share. Deferring it until the animation queue drains costs the
   * map a few frames of head start and costs the transition nothing.
   */
  /** See the note at `<AppBackground>` — the shader waits for the morph. */
  /**
   * `afterTransition`, NOT `runAfterInteractions`.
   *
   * BUGFIX ("the where-to button doesn't morph as smooth as I want it"). The
   * morph flight is a Reanimated spring, and a spring registers no
   * InteractionManager handle — so "after interactions" resolved on the very
   * next frame and MapLibre (a main-thread mount) came up UNDER the flight,
   * freezing the thread the clone was flying on. The morph now holds the
   * transition clock until its clone has crossfaded (see MorphProvider), and
   * `afterTransition` waits for that clock AND the interaction queue.
   */
  const [backgroundMounted, setBackgroundMounted] = useState(false);
  useEffect(() => {
    if (backgroundMounted) return;
    return afterTransition(() => setBackgroundMounted(true));
  }, [backgroundMounted]);

  const mapNeededNow =
    MAP_STAGES.includes(rendered.current) ||
    (rendered.previous != null && MAP_STAGES.includes(rendered.previous)) ||
    rendered.current === MAP_WARM_STAGE;
  const [mapMounted, setMapMounted] = useState(false);
  useEffect(() => {
    if (!mapNeededNow || mapMounted) return;
    return afterTransition(() => setMapMounted(true));
  }, [mapNeededNow, mapMounted]);

  /**
   * The map's visibility, crossfaded on the SAME spring as the stage swap.
   *
   * Driven off `rendered` rather than `stage` so it moves with the outgoing and
   * incoming panels instead of snapping a frame ahead of them. When the previous
   * stage also drew no map the fade has nothing to do and both ends are 0.
   */
  /** Stages that draw their own top-left control — see the home pill below. */
  const stageOwnsTopLeft = stage === 'request';
  const currentStageDrawsMap = MAP_STAGES.includes(rendered.current);
  const previousStageDrawsMap =
    rendered.previous == null ? currentStageDrawsMap : MAP_STAGES.includes(rendered.previous);
  const mapVeilStyle = useAnimatedStyle(() => {
    const from = previousStageDrawsMap ? 1 : 0;
    const to = currentStageDrawsMap ? 1 : 0;
    // Arrives on the incoming page's own window (OVERLAP below), so the map
    // and the sheet over it come in together and the floor never shows.
    const t = interpolate(Math.min(progress.value, 1), OVERLAP_IN, [0, 1], 'clamp');
    return { opacity: from + (to - from) * t };
  }, [currentStageDrawsMap, previousStageDrawsMap]);

  /**
   * Is THIS swap the same panel changing its contents, or a new page?
   *
   * Read off `rendered`, not `stage`, for the same reason the map veil is: the
   * styles have to describe the pair currently on screen. `previous == null`
   * means the spring has settled and only one stage is mounted, in which case
   * the answer does not matter — the incoming style is already at rest.
   */
  const isContainerTransform =
    rendered.previous != null &&
    (CONTAINER_TRANSFORM_INTO[rendered.current]?.includes(rendered.previous) ?? false);

  /**
   * THE PAGE TURN IS 3D ("from the where to page to the live request page,
   * everything should be having a 3D effect that morphs and moves"): the old
   * page tilts back and recedes while the new one rises flat into place — see
   * motion/depth. A low-tier phone or Reduce Motion keeps the flat dissolve.
   */
  const depthOn = useDepthMotion();
  /**
   * Forward or back through the flow — Back from Configure to Where-to turns
   * the deck the other way instead of replaying the forward move.
   *
   * And with depth on, EVERY swap turns — including the three "same panel"
   * swaps above (select → request → assigned → tracking). Those dissolved in
   * place, which is why the request and live pages "didn't do anything".
   */
  const depthDir =
    rendered.previous != null && TRIP_STAGE_ORDER.indexOf(rendered.current) < TRIP_STAGE_ORDER.indexOf(rendered.previous) ? -1 : 1;

  /**
   * PAGED SWAPS OVERLAP — NEVER FADE THROUGH THE FLOOR.
   *
   * BUGFIX (device recording 2026-10-30: "no morphing", "looks cheap"). The
   * depth turn was a fade-THROUGH: the old page gone by 30 % of the spring, the
   * new one starting at 30 %. On every stage that owns the screen that is a
   * frame-exact moment with nothing on it but the black floor — measured at
   * ~300 ms of pure black on Where-to → Available rides and Ready → Choose
   * ride. Yango and Uber never show the floor: the next screen (and the map
   * under it) is already arriving while the last one is still leaving.
   */
  const incomingStyle = useAnimatedStyle(() => {
    if (!isContainerTransform) {
      // Opacity clamped; the rise reads the raw spring so it may overshoot.
      return {
        opacity: interpolate(Math.min(progress.value, 1), OVERLAP_IN, [0, 1], 'clamp'),
        transform: [{ translateY: (1 - progress.value) * 28 * depthDir }],
      };
    }
    // Container transform: nothing until the outgoing content has gone, then
    // fade in on the spot. No translation — see the note on scale above.
    return {
      opacity: interpolate(progress.value, [FADE_THROUGH_PIVOT, 1], [0, 1], 'clamp'),
      transform: [{ translateY: 0 }],
    };
  }, [isContainerTransform, depthDir]);

  const outgoingStyle = useAnimatedStyle(() => {
    if (!isContainerTransform) {
      const p = Math.min(progress.value, 1);
      return {
        opacity: interpolate(p, OVERLAP_OUT, [1, 0], 'clamp'),
        transform: [{ translateY: p * -18 * depthDir }],
      };
    }
    /**
     * Leaves early and stays put. Holding position is the whole point: a
     * container's contents do not slide away from their container, and the
     * sheet underneath is resizing at the same time — any movement here would
     * be read as belonging to that resize.
     */
    return {
      opacity: interpolate(progress.value, [0, FADE_THROUGH_PIVOT], [1, 0], 'clamp'),
      transform: [{ translateY: 0 }, { scale: 1 }],
    };
  }, [isContainerTransform, depthDir]);

  /**
   * The hero bus, in the livery of the class the rider has chosen — one object
   * carried from Where-to to the pickup. See @eyego/maps three/HeroBus.
   */
  const heroTier = (useRideStore((s) => s.rideTier) ?? 'ECO') as RideTierId;
  const heroModel = useMemo(
    () => minibus({ accent: getTierTheme(colors, heroTier).accent, body: (LIVERY[heroTier] ?? LIVERY.ECO).body }),
    [colors, heroTier],
  );

  /**
   * The scrim behind the top chips.
   *
   * It was named `mapGradient` and was not one: a flat 220 pt rectangle filled
   * at 55 % opacity. A constant-alpha fill has to STOP somewhere, and where it
   * stopped there was a hard horizontal seam across the map — reported as "a
   * visible border that's a bit transparent at the top of the tracking page,
   * it's not as fullscreen as the driver app".
   *
   * A real vertical fade has no edge to see. It also starts weaker (0.45) and
   * reaches zero well before the bottom, so the map is genuinely full-bleed the
   * way the driver's is; the scrim still does its one job, which is keeping the
   * connection chip legible when the map underneath is a pale road.
   */
  const scrimColors = useMemo(
    () =>
      [
        // Lighter as well as shorter. 0.45 was dark enough to read as a panel
        // over the map rather than as shading behind a chip.
        // Opaque enough BEHIND THE STATUS BAR that map labels cannot draw over
        // the clock (run 48448317364 #22), then the same light fade as before.
        withOpacity(colors.backgroundDeep, 0.78),
        withOpacity(colors.backgroundDeep, 0.6),
        withOpacity(colors.backgroundDeep, 0.12),
        withOpacity(colors.backgroundDeep, 0),
      ] as const,
    [colors],
  );

  // GOING HOME: THE FLIGHT FIRST, THE POP AFTER.
  //
  // This screen is a transparentModal over home, so home is already painted
  // beneath it. `SearchStage` closes with `morphBack(…, { popAfterFlight })`:
  // the provider raises `morphSurfaceHidden`, this whole surface goes
  // transparent on the UI thread — no React commit — and the clone flies back
  // over a live home. Only when it has landed does the pop run, so the
  // MapLibre + Skia teardown that used to eat the reverse flight's opening
  // frames happens behind a settled screen. Reset on mount: a value left at 1
  // by the last departure must not blank a fresh deep-link entry.
  useEffect(() => { morphSurfaceHidden.value = 0; }, []);
  const departedStyle = useAnimatedStyle(() => ({ opacity: 1 - morphSurfaceHidden.value }));

  return (
    // The 250ms fade used to be the loudest thing on screen: it faded the map,
    // the header AND the card in together, well before the morph clone had
    // finished travelling, so the whole transition registered as "a quick fade"
    // rather than a card growing. Stretched to roughly the morph's own travel
    // time so it reads as the background settling in behind the morph instead
    // of racing it. The card itself is no longer part of this story — its
    // reveal is driven by morph progress in MorphTarget.
    <Animated.View
      style={[styles.root, !isFocused && styles.covered, departedStyle]}
      // Covered means covered: no touch of ours may reach past the screen that
      // is on top of us. See `isFocused` above.
      pointerEvents={isFocused ? 'box-none' : 'none'}
      entering={FadeIn.duration(420)}
    >
      <SheetMetricsProvider value={sheetMetrics}>
      <HeroBusProvider model={heroModel} spinKey={heroTier} spinDir={depthDir} accent={colors.primary} reduced={!depthOn}>
      {/*
        THE FLOOR OF THIS SCREEN — AND WHY IT IS NOT SIMPLY TRANSPARENT.

        BUGFIX ("on the set your trip page the background is transparent so the
        homepage elements are bleeding into the page"). Exactly right, and the
        layering explains it: `/trip` is a `transparentModal` over `(tabs)`, and
        `(tabs)` is ITSELF transparent so the root `AppBackground` can show
        through it. So the stack was, bottom to top, shader → the home screen's
        real content → this screen. Being transparent did not reveal the shader,
        it revealed the where-to card, the tab bar and the trip cards sitting in
        between.

        The brief was "these pages share the Skia background and nothing else",
        so that is what this pair does: an opaque fill that ends the home screen,
        and the same `AppBackground` painted back on top of it. The result is
        pixel-identical to the ambient background the rest of the app shows,
        with none of home's furniture in it.

        The morph is unaffected — clones fly in the `MorphProvider` overlay,
        which is mounted above the whole navigator, not between these layers.
      */}
      <View
        style={[styles.opaqueFloor, { backgroundColor: colors.backgroundDeep }]}
        pointerEvents="none"
      />
      {/*
        THE SHADER MOUNTS AFTER THE MORPH HAS LANDED, NOT DURING IT.
        (Item 12: "the morphing animation is still as laggy as ever, especially
        the where-to field… you need to change the approach at the root.")

        The morph primitive itself was the other half of that fix — see the
        rewrite in MorphProvider. This is the half that lives here. A morph into
        this surface arms its spring from the destination's FIRST layout pass,
        which means the flight's opening frames run concurrently with this
        screen's mount. Creating a Skia canvas is main-thread native work, and
        on the new architecture the main thread is the thread Reanimated drives
        the spring on — so the shader's construction was being paid for out of
        the first ~100 ms of every entrance animation into the booking flow.
        That is felt, precisely, as the morph stuttering at the start.

        Deferring it costs nothing visually: `opaqueFloor` directly above is
        already painting `backgroundDeep`, which is the shader's own ground
        colour, so the handful of frames before it arrives are the right colour
        with no ambient movement in them. Same instrument, same reasoning as the
        map's deferred mount below.
      */}
      {backgroundMounted && <AppBackground isDark={isDark} />}

      {/* The map, from the first stage that draws one until the trip ends. See
          MAP_STAGES for why it is not mounted before that, and `surfaceRetired`
          for why it must go at the end: past that point this view is not a map
          any more, it is the home screen's background. */}
      {/*
        THE MAP IS HIDDEN ON THE STAGES THAT ARE NOT ABOUT THE MAP.

        BUGFIX ("the search stage has the map as its background and it's
        confusing — the content isn't legible; replace it with the Skia
        background like the driver's create-trip flow").

        `MAP_STAGES` says `search` draws no map, and the mount is deliberately
        ONE-WAY (see the note there: a map torn down and rebuilt mid-ride is
        worse than an idle one). Those two facts contradict each other the moment
        a rider steps BACKWARD — configure → search to change the destination, or
        any bounce through search, which is also the map's warm-up stage. From
        then on the map is mounted, the stages above it are transparent by
        design, and the search card would be floating over live satellite-bright
        map tiles with no backdrop of its own. Fading it back out is what puts
        `search` back on the Skia background that belongs to it, in both
        directions.

        Fading the map's own layer, rather than painting an opaque veil over it,
        is what keeps this cheap: the `AppBackground` shader is ALREADY mounted
        directly underneath, so hiding the map reveals it. A veil would need a
        second full-screen Skia canvas to look the same, and stacked canvases are
        the documented way this app cooks a phone.
      */}
      {!surfaceRetired && mapMounted && (
        <Animated.View
          style={[StyleSheet.absoluteFill, mapVeilStyle]}
          // An invisible map must not eat the pan that belongs to the card
          // sitting on it.
          pointerEvents={currentStageDrawsMap ? 'auto' : 'none'}
        >
          <TripMap />
        </Animated.View>
      )}
      <LinearGradient
        colors={scrimColors as unknown as readonly [string, string, ...string[]]}
        // Weighted toward the top so the fade is imperceptible rather than a
        // linear ramp you can still pick out the end of.
        locations={[0, Math.min(0.6, insets.top / 118), Math.min(0.8, insets.top / 118 + 0.2), 1]}
        style={styles.topScrim}
        pointerEvents="none"
      />

      {/*
        THE WAY OUT OF A LIVE RIDE.

        BUGFIX — "the rider tracking page needs a button that would allow the
        user to go to the homepage. At the moment, when on the tracking page,
        it's impossible to go back."

        Exactly right, and it was structural rather than an oversight. Hardware
        back calls `popStage()`, which returns null on any server-owned stage —
        deliberately, because the ride cannot go backwards — so back did
        nothing, and no stage drew a header of its own. The rider was sealed
        into the tracking surface for the whole ride.

        The mistake was treating "the stage cannot go back" as "the rider cannot
        leave". They are different questions: the ride stays exactly as live
        when the rider is looking at their wallet, and the home screen already
        carries a live-ride card to bring them back. So this MINIMISES rather
        than closing — the wording matters, which is why it says Home and not a
        back chevron that would imply undoing something.

        Only on server-owned stages. On search/configure/select the panel has
        its own back affordance and this would be a second, contradictory one.
      */}
      {/*
        NOT ON `request` AT ALL.

        BUGFIX ("the right side is showing the recenter icon and then
        underneath there's the home button, which doesn't make sense because
        there's visibly a back button on the left"). Two prior fixes moved this
        pill from corner to corner to dodge the stage's own arrow and the map's
        recentre chip; the rider still read it as a second, contradictory back.
        The keep-the-ride-live exit already exists INSIDE the request panel
        ("Leave without cancelling — keep searching in the background"), so the
        pill has nothing to add there. It stays for the stages with no back of
        their own.
      */}
      {!surfaceRetired && !CLIENT_OWNED_STAGES.includes(stage) && !stageOwnsTopLeft && (
        <Animated.View
          entering={FadeIn.duration(260)}
          /**
           * SIDE DEPENDS ON WHETHER THE STAGE ALREADY OWNS THE TOP-LEFT.
           *
           * BUGFIX. The note above claims this only appears where no panel has
           * its own back affordance — but `request` is server-owned AND draws
           * its own floating arrow, at this exact inset. Two 44 pt controls
           * sat on top of each other with OPPOSITE meanings: the arrow asks
           * "stop looking for a driver?" and cancels, this one leaves and
           * keeps the ride live. Whichever won the z-order, the rider was one
           * tap from the wrong outcome.
           */
          /**
           * ...AND THEN IT COLLIDED WITH THE MAP'S OWN CONTROL.
           *
           * BUGFIX ("the home button is overlapping the recenter button on the
           * top right so it's not properly done").
           *
           * Moving this pill out of the request stage's back arrow put it in the
           * one other place on this screen that is already spoken for: TripMap
           * draws its recentre chip at `right: 16, top: insets.top + 12`. Two
           * floating controls, same corner, same inset — the second fix
           * recreated the first bug in the opposite corner.
           *
           * Corners are the wrong unit. The top-right belongs to the MAP (that
           * is where every hailing app puts locate/recentre and where a thumb
           * expects it); navigation chrome stacks BELOW it. `RECENTER_CHIP` is
           * that control's height plus its inset, so this clears it exactly
           * rather than by a guessed margin.
           */
          style={[
            stageOwnsTopLeft ? styles.homePillWrapRight : styles.homePillWrap,
            { top: insets.top + (stageOwnsTopLeft ? RECENTER_CHIP_CLEARANCE : 8) },
          ]}
          pointerEvents="box-none"
        >
          <Pressable
            onPress={goHomeKeepingRide}
            accessibilityRole="button"
            accessibilityLabel="Back to home. Your ride stays live."
            hitSlop={8}
            style={({ pressed }) => [
              styles.homePill,
              {
                backgroundColor: withOpacity(colors.backgroundDeep, 0.82),
                borderColor: withOpacity(colors.onSurface, 0.14),
                opacity: pressed ? 0.8 : 1,
              },
            ]}
          >
            <Ionicons name="chevron-down" size={15} color={colors.onSurface} />
            <RNText style={[styles.homePillText, { color: colors.onSurface }]}>Home</RNText>
          </Pressable>
        </Animated.View>
      )}

      {rendered.previous && (
        <Animated.View style={[StyleSheet.absoluteFill, outgoingStyle]} pointerEvents="none">
          {renderStage(rendered.previous)}
        </Animated.View>
      )}
      {/*
        BUGFIX ("on the rider tracking page i can't move the map, it's like it's
        frozen, but the card underneath is completely movable").
        This layer is `absoluteFill` and sits directly on top of `<TripMap />`.
        Without `box-none` it is a screen-sized invisible touch target: every
        pan, pinch and rotate landed on it and stopped there, so the map never
        received a single gesture while the panel inside this very layer stayed
        perfectly interactive — which is exactly the split the report describes.
        `box-none` lets the view itself decline touches while its real children
        (the stage panel) keep receiving them normally.
      */}
      <Animated.View style={[StyleSheet.absoluteFill, incomingStyle]} pointerEvents="box-none">
        {renderStage(rendered.current)}
      </Animated.View>

      {/*
        THE ONE SHEET, hosted above every stage.

        It takes stage NAMES, never nodes: names are strings, so this component
        re-rendering when a panel's content changes cannot re-render the trip
        surface, and therefore cannot re-render the stages that publish into it.
        The stages hand their panel bodies to `SheetContent`, which routes them
        here through the slot store.

        It is rendered last so it sits above the stage chrome — the sheet is the
        foreground object in this scene, and the headers and chips float on the
        map behind it.
      */}
      <TripSheetHost
        current={rendered.current}
        previous={rendered.previous}
        retired={surfaceRetired}
      />

      {/*
        "You're on board" — one shot, above the sheet, eats no touches.

        Mounted on the surface rather than inside a stage because boarding can
        land while the rider is on `assigned` OR `tracking`, and a component
        that unmounts with its stage would miss the transition it exists to
        announce. See components/BoardedCelebration.tsx.
      */}
      <BoardedCelebration />
      </HeroBusProvider>
      </SheetMetricsProvider>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: 'transparent' },
  /**
   * Covered by another screen — see `isFocused`. Opacity rather than
   * `display: 'none'`: collapsing the layout would report a zero size to the
   * native map, and a MapLibre camera attached to a zero-size map is the
   * documented `-[MLRNCamera _setInitialCamera]` SIGABRT.
   */
  covered: { opacity: 0 },
  /**
   * Ends the home screen. `/trip` sits over `(tabs)` as a transparentModal and
   * `(tabs)` is itself transparent, so without this the layer directly behind
   * this screen is home's furniture rather than the shader. The colour is
   * applied at the call site because this sheet is theme-less. See the render.
   */
  opaqueFloor: StyleSheet.absoluteFillObject,
  homePillWrap: { position: 'absolute', left: spacing.lg, zIndex: 20 },
  /** Same pill, opposite corner — see the note at the render. */
  homePillWrapRight: { position: 'absolute', right: spacing.lg, zIndex: 20 },
  homePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingLeft: spacing.sm,
    paddingRight: spacing.md,
    paddingVertical: 7,
    borderRadius: radii.full,
    borderWidth: StyleSheet.hairlineWidth,
  },
  homePillText: { fontFamily: fonts.semiBold, fontSize: fontSizes.bodySmall, letterSpacing: 0.1 },
  topScrim: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    // 200 pt covered a third of the screen. With the stage panel occupying the
    // bottom, that left only a band across the middle of the map actually
    // clear — and the scrim was still plainly visible, which was the whole
    // complaint. It only has to reach far enough to sit behind the status bar
    // and the connection chip; past that it is darkening map for no reason.
    height: 118,
  },
});
