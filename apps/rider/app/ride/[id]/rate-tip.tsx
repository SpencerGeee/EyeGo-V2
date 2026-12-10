import React, { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import {
  View,
  StyleSheet,
  Pressable,
  TextInput,
  Alert,
  } from 'react-native';
import { KeyboardAwareScrollView, KeyboardStickyView } from 'react-native-keyboard-controller';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { MotiView, notify } from '@eyego/ui';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withSequence,
  withSpring,
} from 'react-native-reanimated';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ionicons } from '@expo/vector-icons';
import { bookingsApi, queryKeys, ridesApi } from '@eyego/api';
import { useShallow } from 'zustand/react/shallow';
import { useRideStore } from '../../../stores/ride.store';
import { useAuthStore } from '../../../stores/auth.store';
import { fonts, fontSizes, spacing, radii, withOpacity, springs } from '@eyego/config';
import { useColors, Colors } from '../../../utils/useColors';
import { useThemeStore } from '../../../stores/theme.store';
import { Text, Button, Avatar, AppBackground } from '@eyego/ui';
import { formatGhs, pesewasFromCedis } from "@eyego/utils";

const COMPLIMENTS = [
  { label: 'Punctual', icon: 'time-outline' },
  { label: 'Safe Driver', icon: 'shield-checkmark-outline' },
  { label: 'Clean Vehicle', icon: 'sparkles-outline' },
  { label: 'Friendly', icon: 'happy-outline' },
  { label: 'Helpful', icon: 'heart-outline' },
  { label: 'Smooth Ride', icon: 'car-sport-outline' },
];

// Presets in PESEWAS. These were bare cedis literals (2, 5, 10) that were sent
// straight to the tip endpoint; once the server started reading pesewas, a
// "GHS 5" tap would have tipped the driver five pesewas.
const TIP_OPTIONS = [
  { amountPesewas: 0, label: 'No tip' },
  { amountPesewas: 200, label: 'GH₵2' },
  { amountPesewas: 500, label: 'GH₵5' },
  { amountPesewas: 1000, label: 'GH₵10' },
  { amountPesewas: 0, label: 'Custom', isCustom: true },
];

const STAR_MESSAGES = ['', 'Poor', 'Fair', 'Good', 'Great', 'Excellent!'];

export default function RateTipScreen() {
  const colors = useColors();
  const isDark = useThemeStore((s) => s.isDark);
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const { id, bookingId: paramBookingId } = useLocalSearchParams<{ id: string; bookingId?: string }>();
  const router = useRouter();
  const { activeBooking: storeBooking, selectedTrip, clearRideState } = useRideStore(useShallow((s) => ({ activeBooking: s.activeBooking, selectedTrip: s.selectedTrip, clearRideState: s.clearRideState })));
  /**
   * THIS TRIP'S BOOKING, OR NONE. The ride store's `activeBooking` is whatever
   * the rider booked last — opening an older trip's receipt from Activity while
   * another ride is live used to show (and RATE / TIP) that other booking.
   */
  const activeBooking = storeBooking && (storeBooking as any).tripId === id ? storeBooking : null;
  const user = useAuthStore((s) => s.user);
  const queryClient = useQueryClient();

  // Fallback: fetch active booking from API if store was cleared before we arrived here
  const { data: fetchedBooking } = useQuery({
    queryKey: ['booking', 'active-for-rating'],
    queryFn: () => bookingsApi.getActive(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    // Only if it is THIS trip's — the active booking may belong to another ride.
    select: (r: any) => { const b = r.data?.data?.booking ?? null; return b?.tripId === id ? b : null; },
    enabled: !paramBookingId && !activeBooking?.id,
    staleTime: 0,
  });

  const { data: snapshot } = useQuery({
    queryKey: ['ride', 'snapshot', id],
    queryFn: () => ridesApi.events(id, 0),
    select: (r: any) => r?.snapshot ?? r?.data?.snapshot ?? null,
    enabled: !!id,
    staleTime: 5 * 60_000,
  });
  /**
   * The trip snapshot carries the rider's own booking. It is the only source
   * that survives completion: `getActive()` returns nothing once the ride has
   * ended and the store is cleared, which left the id '' and every rate/tip
   * failing "Could not identify your booking" (agent run 45838978641 #25).
   */
  const snapshotBookingId: string | undefined = (snapshot as any)?.booking?.id;

  // R13: Stabilize resolvedBookingId — derive once on mount using a ref so it
  // doesn't change mid-render. Prefer URL param, fall back to store, then API.
  const resolvedBookingIdRef = useRef<string | null>(null);
  if (resolvedBookingIdRef.current === null) {
    resolvedBookingIdRef.current = paramBookingId || activeBooking?.id || fetchedBooking?.id || snapshotBookingId || '';
  }
  // Update ref if we get a new value from API fetch and ref is still empty
  if (!resolvedBookingIdRef.current && (fetchedBooking?.id || snapshotBookingId)) {
    resolvedBookingIdRef.current = fetchedBooking?.id || snapshotBookingId || '';
  }
  const resolvedBookingId = resolvedBookingIdRef.current;

  // Fetch the specific booking by ID to get its actual fareAmountPesewas (the real price paid)
  // This prevents showing the estimate fare instead of the confirmed paid amount.
  // R20: The double .data unwrap is needed because axios wraps the response body in
  // { data: ... } and our API returns { data: { booking: ... } } — so it's axios.data.apiData.booking.
  const { data: resolvedBooking } = useQuery({
    queryKey: ['booking', 'by-id', resolvedBookingId],
    queryFn: () => resolvedBookingId ? bookingsApi.getById(resolvedBookingId) : Promise.reject(new Error('No booking id')),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    select: (r: any) => {
      const booking = r.data?.data?.booking ?? r.data?.data ?? null;
      if (!booking) {
        console.warn('[RateTipScreen] resolvedBooking unexpectedly null for id:', resolvedBookingId);
      }
      return booking;
    },
    enabled: !!resolvedBookingId && !activeBooking?.fareAmountPesewas,
    staleTime: 0,
  });

  const [rating, setRating] = useState(0);
  // A star tap scrolls the tip chips into view: on an iPhone SE they sit under
  // the Submit footer even with the tip card first (run 48291937224 #6).
  const scrollRef = useRef<React.ElementRef<typeof KeyboardAwareScrollView>>(null);
  const tipY = useRef(0);
  const [hoveredRating, setHoveredRating] = useState(0);

  /**
   * ── A TRIP ALREADY RATED IS SHOWN, NOT RE-ASKED ────────────────────────────
   *
   * BUGFIX ("make sure that rating the trip is dynamic and completely wired —
   * what if I already rated the trip? It means I can override the rating there,
   * which is wrong").
   *
   * The receipt screen no longer funnels a rider here once a rating exists, but
   * this screen is reachable directly (a push, a deep link, the back stack), so
   * it has to hold the same rule rather than rely on its caller. The stars are
   * seeded from the server's answer and locked; the TIP stays open, because a
   * tip is a separate act and one is not spent by the other.
   *
   * The server refuses a second rating outright (409 `ALREADY_RATED`) — this is
   * the UI agreeing with it, not the enforcement.
   */
  const { data: existingRating } = useQuery({
    queryKey: ['booking', 'my-rating', resolvedBookingId],
    queryFn: () => bookingsApi.myRating(resolvedBookingId as string),
    select: (r: any) => (r?.data?.data?.rating ?? r?.data?.rating ?? null) as
      | { stars: number; comment: string | null }
      | null,
    enabled: !!resolvedBookingId,
    staleTime: 60_000,
  });
  const alreadyRated = (existingRating?.stars ?? 0) > 0;
  useEffect(() => {
    if (alreadyRated) setRating(existingRating!.stars);
  }, [alreadyRated, existingRating]);
  const [selectedCompliments, setSelectedCompliments] = useState<string[]>([]);
  const ratedRef = useRef(false);
  const [selectedTipIndex, setSelectedTipIndex] = useState<number | null>(null);
  const [customTip, setCustomTip] = useState('');
  const [comment, setComment] = useState('');
  /**
   * Height of the sticky footer, so the comment box can be scrolled clear of it
   * rather than underneath it. Seeded with a realistic default so the very first
   * focus (before layout has reported) is already close to right.
   */
  const [footerHeight, setFooterHeight] = useState(112);

  const displayRating = hoveredRating || rating;
  const isCustom = selectedTipIndex !== null && TIP_OPTIONS[selectedTipIndex]?.isCustom;
  // The custom field is typed by a human, so it is cedis and converts here.
  const finalTipPesewas = isCustom
    ? pesewasFromCedis(parseFloat(customTip) || 0)
    : selectedTipIndex !== null
    ? TIP_OPTIONS[selectedTipIndex].amountPesewas
    : 0;

  const toggleCompliment = useCallback((label: string) => {
    setSelectedCompliments((prev) =>
      prev.includes(label) ? prev.filter((c) => c !== label) : [...prev, label]
    );
  }, []);

  const submitFeedback = useMutation({
    mutationFn: async () => {
      // The snapshot query may not have landed yet (slow network): resolve the
      // booking now instead of failing the tap (agent run 45876255150 #16).
      const resolvedBookingId =
        resolvedBookingIdRef.current ||
        ((await ridesApi.events(id, 0).catch(() => null)) as any)?.snapshot?.booking?.id ||
        '';
      if (!resolvedBookingId) {
        throw new Error('Could not identify your booking. Please try again.');
      }
      resolvedBookingIdRef.current = resolvedBookingId;
      const commentText = [selectedCompliments.join(', '), comment]
        .filter(Boolean)
        .join(' — ');

      // Never re-post a rating that already exists: the server answers 409 and
      // the rider would be shown a failure for having done nothing wrong.
      // `ratedRef`: a tip that fails AFTER the rating landed is retried
      // without re-rating — the stale `alreadyRated` query used to re-post it
      // and turn every retry into a 409.
      if (rating > 0 && !alreadyRated && !ratedRef.current) {
        try {
          await bookingsApi.rate(resolvedBookingId, { rating, comment: commentText });
        } catch (err: any) {
          if (err?.response?.data?.code !== 'ALREADY_RATED') throw err;
        }
        ratedRef.current = true;
      }
      if (finalTipPesewas > 0) {
        const r: any = await bookingsApi.tip(resolvedBookingId, { amountPesewas: finalTipPesewas, phone: user?.phone });
        const body = r?.data?.data ?? r?.data ?? {};
        return { tipSettled: body.status === 'success' };
      }
      return { tipSettled: false };
    },
    onSuccess: (res) => {
      if (finalTipPesewas > 0 && res?.tipSettled) {
        // Already settled (no prompt to wait for): say it landed.
        notify('Tip sent', `${formatGhs(finalTipPesewas)} is on its way to your driver. Thank you!`, { tone: 'success', duration: 12000 });
      } else if (finalTipPesewas > 0) {
        // A tip is a MoMo charge: nothing moves until the rider approves the
        // prompt, so say so instead of leaving silently.
        // 12 s, not 7: this is the only confirmation the rider gets after the
        // screen closes (run 48341685883 #13).
        notify('Thanks! Approve the prompt on your phone', `Your rating is in. Your ${formatGhs(finalTipPesewas)} tip is sent once you approve it.`, {
          tone: 'info',
          duration: 12000,
        });
      } else {
        notify('Thanks for rating', 'Your feedback helps keep every ride great.', { tone: 'success', duration: 6000 });
      }
      clearRideState();
      // Refresh trips (Past tab) and profile trip count
      queryClient.invalidateQueries({ queryKey: queryKeys.bookings.myHistory() });
      queryClient.invalidateQueries({ queryKey: ['bookings', 'completed', 'count'] });
      // The receipt now carries the tip; drop the cached one (run 46902192220 #21).
      queryClient.invalidateQueries({ queryKey: ['receipt'] });
      router.replace('/(tabs)/home' as Href);
    },
    onError: (err: any) => {
      notify(
        'Submission failed',
        err?.response?.data?.message ?? (err as Error).message ?? 'Something went wrong. Please try again.',
      );
    },
  });

  const handleFinish = useCallback(() => {
    // Money moves only after an explicit yes naming amount and source
    // (run 47210393943 #12: tip charged "by MoMo" with no confirm step).
    if (finalTipPesewas > 0) {
      if (!user?.phone) {
        notify('Add a mobile money number', 'Tips are paid by mobile money. Add a number in Payment, then try again.', { tone: 'info' });
        return;
      }
      Alert.alert(
        `Send a ${formatGhs(finalTipPesewas)} tip?`,
        `We'll request ${formatGhs(finalTipPesewas)} from your mobile money number ${String(user.phone).replace(/\d(?=\d{3})/g, '•')}. You approve it on your phone.`,
        [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Send tip', onPress: () => submitFeedback.mutate() },
        ],
      );
      return;
    }
    if (rating > 0) {
      submitFeedback.mutate();
    } else {
      clearRideState();
      router.replace('/(tabs)/home' as Href);
    }
  }, [rating, finalTipPesewas, submitFeedback, clearRideState, router, user?.phone]);

  const handleSkip = useCallback(() => {
    clearRideState();
    router.replace('/(tabs)/home' as Href);
  }, [clearRideState, router]);

  /**
   * THE DRIVER'S ACTUAL NAME.
   *
   * BUGFIX (item 7: "on the rate driver page it showed 'Your Driver' as
   * placeholder text instead of the actual name of my driver").
   *
   * Both sources this read are in-memory ride-store slices: `selectedTrip` is
   * only ever set by the GROUP flow's trip picker, and `activeBooking` is
   * cleared the moment the ride ends — which is, precisely, when this screen
   * opens. So for an on-demand ride the chain was null → null → the placeholder,
   * every single time, and being asked to rate "Your Driver" is being asked to
   * rate nobody.
   *
   * The snapshot is the record: `services/trip-view.js` carries the driver's
   * name and photo for the trip this screen names in its own route param, and it
   * survives a cold start, a kill mid-ride, and arriving here from a push.
   * `CONTACTABLE_STATUSES` strips their PHONE number on a finished trip, which
   * is the intended privacy rule and does not touch the name.
   */
  const snapDriver = (snapshot as any)?.driver ?? null;

  const driverName =
    snapDriver?.name ??
    selectedTrip?.driver?.name ??
    activeBooking?.trip?.driver?.name ??
    'Your Driver';
  const driverAvatar =
    snapDriver?.photo ??
    (selectedTrip?.driver as any)?.profilePhoto ??
    selectedTrip?.driver?.avatarUrl ??
    null;
  const tripFare = activeBooking?.fareAmountPesewas ?? resolvedBooking?.fareAmountPesewas ?? 0;
  const vehicle = ((snapshot as any)?.vehicle ?? selectedTrip?.vehicle) as any;
  const vehicleLabel = vehicle
    ? [vehicle.model ?? vehicle.make, vehicle.plate ?? vehicle.plateNumber].filter(Boolean).join(' • ')
    : 'Shared Van';

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'bottom']}>
      <AppBackground variant="static" isDark={isDark} />
      {/* Header */}
      <View style={styles.header}>
        <Pressable onPress={handleSkip} style={styles.headerBtn} hitSlop={8} accessibilityRole="button" accessibilityLabel="Close">
          <Ionicons name="close" size={22} color={colors.onSurface} />
        </Pressable>
        <Text variant="titleSmall" style={{ color: colors.onSurface }}>Rate driver</Text>
        <View style={{ width: 44 }} />
      </View>

      <View style={{ flex: 1 }}>
        {/*
          THE COMMENT BOX HAS TO END UP ABOVE THE FOOTER, NOT JUST ABOVE THE
          KEYBOARD.

          BUGFIX ("on the rate driver page, when I try to put a comment it
          doesn't come up for the view — I can't see what I'm typing").

          `bottomOffset` is the gap `KeyboardAwareScrollView` leaves between the
          focused input and the top of the keyboard. It was a flat 24, but this
          screen also has a `KeyboardStickyView` footer (Submit + "Maybe later")
          that rises WITH the keyboard and paints on top of that gap — roughly
          110 pt of it. So the scroll view dutifully parked the comment box 24 pt
          above the keyboard and the footer then covered it completely: the
          caret was on screen, the text was not.

          Measured rather than guessed, because the footer's height moves with
          the label (a tip amount makes the button text longer and can wrap) and
          with the device's safe-area inset.
        */}
        <KeyboardAwareScrollView
          ref={scrollRef}
          contentContainerStyle={[styles.scroll, { paddingBottom: footerHeight + spacing.xl }]}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          bottomOffset={footerHeight + spacing.base}
        >
          {/* Title block */}
          <MotiView
            from={{ opacity: 0, translateY: -10 }}
            animate={{ opacity: 1, translateY: 0 }}
            transition={{ type: 'spring', ...springs.standard }}
            style={styles.titleBlock}
          >
            <Text variant="headlineMedium" style={styles.screenTitle}>How was your ride?</Text>
            <Text variant="bodyLarge" style={styles.screenSubtitle}>Your feedback helps us improve.</Text>
          </MotiView>

          {/* Glass driver card */}
          <MotiView
            from={{ opacity: 0, scale: 0.96 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ type: 'spring', ...springs.standard, delay: 60 }}
            style={styles.driverCard}
          >
            <View style={styles.avatarWrap}>
              <View style={styles.avatarGlow} />
              <View style={styles.avatarRing}>
                <Avatar size={80} name={driverName} uri={driverAvatar} />
              </View>
              <View style={styles.verifiedBadge}>
                <Ionicons name="checkmark" size={14} color={colors.onPrimary} />
              </View>
            </View>
            <Text style={styles.heroName}>{driverName}</Text>
            <View style={styles.vehiclePill}>
              <Ionicons name="car-outline" size={13} color={colors.onSurfaceVariant} />
              <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8} style={styles.vehiclePillText}>{vehicleLabel}</Text>
            </View>
            {tripFare > 0 && (
              <View style={styles.farePill}>
                <Ionicons name="receipt-outline" size={12} color={colors.primary} />
                <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8} style={styles.farePillText}>{formatGhs(tripFare)} paid</Text>
              </View>
            )}
          </MotiView>

          {/* Stars */}
          <MotiView
            from={{ opacity: 0, scale: 0.9 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ type: 'spring', ...springs.standard, delay: 100 }}
            style={styles.starsSection}
          >
            <View style={styles.starsRow}>
              {[1, 2, 3, 4, 5].map((star) => (
                <StarButton
                  key={star}
                  star={star}
                  isActive={displayRating >= star}
                  // Locked once a rating exists — see `alreadyRated`. The stars
                  // are showing the rider what they said, not asking again.
                  onPress={() => {
                    if (alreadyRated) return;
                    setRating(star);
                    scrollRef.current?.scrollTo({ y: tipY.current - spacing.base, animated: true });
                  }}
                  onHover={() => { if (!alreadyRated) setHoveredRating(star); }}
                  onHoverOut={() => setHoveredRating(0)}
                  colors={colors}
                />
              ))}
            </View>
            {displayRating > 0 && (
              <MotiView
                from={{ opacity: 0, translateY: 4 }}
                animate={{ opacity: 1, translateY: 0 }}
                transition={{ type: 'spring', ...springs.standard }}
              >
                <Text style={[styles.starMessage, { color: displayRating === 5 ? colors.primary : colors.onSurface }]}>
                  {STAR_MESSAGES[displayRating]}
                </Text>
              </MotiView>
            )}
          </MotiView>

          {/* Tip section: above the compliments, so on an iPhone SE the chips are on screen
              after a star tap instead of peeking under the Submit footer, where a
              tap on them submitted without the tip (run 48193116017 #10). */}
          <MotiView
            from={{ opacity: 0, translateY: 8 }}
            animate={{ opacity: 1, translateY: 0 }}
            transition={{ type: 'spring', ...springs.standard, delay: 150 }}
            onLayout={(e) => { tipY.current = e.nativeEvent.layout.y; }}
            style={[styles.card, styles.tipCard]}
          >
            <View style={styles.tipHeader}>
              <Text style={styles.cardTitle}>Add a tip</Text>
              <View style={styles.tipBadge}>
                <Ionicons name="heart" size={10} color={colors.primary} />
                <Text style={styles.tipBadgeText}>100% to driver</Text>
              </View>
            </View>

            {/* Where the money comes from, before it moves (run 47116823743 #8).
                Always rendered, two lines reserved: inserting it on the first tip
                tap pushed the chips and compliments down 46 pt under the finger
                (run 48341685883 #12). */}
            <Text numberOfLines={2} style={[styles.tipBadgeText, { marginBottom: spacing.sm, minHeight: 32 }]} accessibilityLiveRegion="polite">
              {!user?.phone
                ? 'Add a mobile money number in Payment to send a tip.'
                : finalTipPesewas > 0
                  ? `Charged by mobile money to ${String(user.phone).replace(/\d(?=\d{3})/g, '•')}. You approve it on your phone.`
                  : 'Tips are paid by mobile money. You approve it on your phone.'}
            </Text>
            <View style={styles.tipGrid}>
              {TIP_OPTIONS.map((opt, i) => {
                const isSelected = selectedTipIndex === i;
                return (
                  <Pressable
                    key={i}
                    onPress={() => setSelectedTipIndex(isSelected ? null : i)}
                    style={[styles.tipOption, isSelected && styles.tipOptionActive]}
                   accessibilityRole="button">
                    {isSelected && (
                      <View style={styles.tipCheck}>
                        <Ionicons name="checkmark" size={10} color={colors.onPrimary} />
                      </View>
                    )}
                    <Text style={[styles.tipOptionLabel, isSelected && styles.tipOptionLabelActive]}>
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {isCustom && (
              <MotiView
                from={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: 52 }}
                transition={{ type: 'spring', ...springs.standard }}
                style={{ overflow: 'hidden', marginTop: spacing.md }}
              >
                <View style={styles.customInputWrap}>
                  <Text style={styles.customInputPrefix}>GHS</Text>
                  <TextInput maxFontSizeMultiplier={1.4}
                    style={styles.customInput}
                    value={customTip}
                    onChangeText={setCustomTip}
                    placeholder="0.00"
                    placeholderTextColor={colors.onSurfaceVariant}
                    keyboardType="decimal-pad"
                    autoFocus
                  />
                </View>
              </MotiView>
            )}
          </MotiView>

          {/* Compliments — only show after rating */}
          {rating > 0 && (
            <MotiView
              from={{ opacity: 0, translateY: 8 }}
              animate={{ opacity: 1, translateY: 0 }}
              transition={{ type: 'spring', ...springs.standard, delay: 50 }}
              style={styles.card}
            >
              <Text style={styles.cardTitle}>What went well?</Text>
              <View style={styles.chipsWrap}>
                {COMPLIMENTS.map((c, i) => {
                  const active = selectedCompliments.includes(c.label);
                  return (
                    <MotiView
                      key={c.label}
                      from={{ opacity: 0, scale: 0.88 }}
                      animate={{ opacity: 1, scale: 1 }}
                      transition={{ type: 'spring', ...springs.standard, delay: i * 35 }}
                    >
                      <Pressable
                        onPress={() => toggleCompliment(c.label)}
                        style={[styles.chip, active && styles.chipActive]}
                        accessibilityRole="button" accessibilityLabel={`${c.label}${active ? ' (selected)' : ''}`}
                      >
                        <Ionicons
                          name={c.icon as keyof typeof Ionicons.glyphMap}
                          size={13}
                          color={active ? colors.onPrimary : colors.onSurfaceVariant}
                        />
                        <Text style={[styles.chipLabel, active && styles.chipLabelActive]}>
                          {c.label}
                        </Text>
                      </Pressable>
                    </MotiView>
                  );
                })}
              </View>
            </MotiView>
          )}

          {/* Comment */}
          <MotiView
            from={{ opacity: 0, translateY: 8 }}
            animate={{ opacity: 1, translateY: 0 }}
            transition={{ type: 'spring', ...springs.standard, delay: 200 }}
            style={styles.card}
          >
            <Text style={styles.cardTitle}>Leave a comment</Text>
            <TextInput maxFontSizeMultiplier={1.4}
              style={styles.commentInput}
              value={comment}
              onChangeText={setComment}
              placeholder="Anything you'd like to share? (optional)"
              placeholderTextColor={colors.onSurfaceVariant}
              multiline
              numberOfLines={3}
              textAlignVertical="top"
            />
          </MotiView>
        </KeyboardAwareScrollView>

        {/* Sticky footer — rides the keyboard while the comment box is focused */}
        <KeyboardStickyView>
        <MotiView
          from={{ opacity: 0, translateY: 16 }}
          animate={{ opacity: 1, translateY: 0 }}
          transition={{ type: 'spring', ...springs.standard, delay: 250 }}
          style={styles.footer}
          onLayout={(e) => {
            const h = Math.round(e.nativeEvent.layout.height);
            // Guard the set: MotiView's entrance animation can fire layout more
            // than once, and re-rendering the scroll view on every pixel would
            // fight the keyboard animation it is meant to cooperate with.
            setFooterHeight((prev: number) => (Math.abs(prev - h) > 2 ? h : prev));
          }}
        >
          <Button
            variant="glow"
            label={
              submitFeedback.isPending
                ? 'Submitting…'
                : rating > 0 && !alreadyRated
                ? `Submit${finalTipPesewas > 0 ? ` + Tip ${formatGhs(finalTipPesewas)}` : ''}`
                : finalTipPesewas > 0
                ? // No stars chosen: a tip only, not a rating (run 47116823743 #8).
                  `Send tip ${formatGhs(finalTipPesewas)}`
                : 'Finish'
            }
            onPress={handleFinish}
            loading={submitFeedback.isPending}
            fullWidth
          />
          <Pressable onPress={handleSkip} style={styles.skipLink} hitSlop={10} accessibilityRole="button" accessibilityLabel="Skip rating">
            <Text style={styles.skipText}>Maybe later</Text>
          </Pressable>
        </MotiView>
        </KeyboardStickyView>
      </View>
    </SafeAreaView>
  );
}

function StarButton({
  star,
  isActive,
  onPress,
  onHover,
  onHoverOut,
  colors,
}: {
  star: number;
  isActive: boolean;
  onPress: () => void;
  onHover: () => void;
  onHoverOut: () => void;
  colors: Colors;
}) {
  const scale = useSharedValue(1);
  const animStyle = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));

  return (
    <Pressable
      /* Five identical glyphs need five different labels, and the state matters
         as much as the position: "3 stars, selected" is the only announcement
         that tells a screen-reader user what their rating currently is. */
      accessibilityRole="button"
      accessibilityLabel={`Rate ${star} star${star === 1 ? '' : 's'}`}
      accessibilityState={{ selected: isActive }}
      onPress={() => {
        // A star being awarded is one of the few things allowed to bounce —
        // but through `springs.accent` (ζ 0.75, 2.8 % overshoot), not the old
        // ζ 0.27 wobble, and from 1.2 rather than 1.35 so the star does not
        // collide with the one beside it.
        scale.value = withSequence(
          withSpring(1.2, springs.accent),
          withSpring(1, springs.micro)
        );
        onPress();
      }}
      onPressIn={onHover}
      onPressOut={onHoverOut}
      hitSlop={6}
    >
      <Animated.Text
        style={[
          {
            fontSize: 46,
            lineHeight: 54,
            color: isActive ? colors.primary : colors.outlineVariant,
          },
          animStyle,
        ]}
      >
        ★
      </Animated.Text>
    </Pressable>
  );
}

const makeStyles = (colors: Colors) =>
  StyleSheet.create({
    safe: { flex: 1, backgroundColor: 'transparent' },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: spacing['2xl'],
      paddingVertical: spacing.base,
    },
    headerBtn: {
      width: 44,
      height: 44,
      borderRadius: 22,
      backgroundColor: colors.surfaceCard,
      borderWidth: 1,
      borderColor: colors.rimLight,
      alignItems: 'center',
      justifyContent: 'center',
    },
    scroll: {
      paddingHorizontal: spacing['2xl'],
      paddingTop: spacing.sm,
      paddingBottom: spacing.xl,
      gap: spacing.xl,
    },
    titleBlock: { alignItems: 'center', gap: spacing.xs },
    screenTitle: { color: colors.onSurface, textAlign: 'center' },
    screenSubtitle: { color: colors.onSurfaceVariant, textAlign: 'center' },
    driverCard: {
      alignItems: 'center',
      backgroundColor: colors.surfaceCard,
      borderRadius: radii['2xl'],
      borderWidth: 1,
      borderColor: colors.rimLightSubtle,
      paddingVertical: spacing.xl,
      paddingHorizontal: spacing.lg,
      gap: spacing.sm,
    },
    avatarWrap: { position: 'relative', marginBottom: spacing.xs },
    avatarGlow: {
      position: 'absolute',
      top: -4,
      left: -4,
      right: -4,
      bottom: -4,
      borderRadius: 60,
      backgroundColor: colors.primary,
      opacity: 0.18,
    },
    avatarRing: {
      padding: 4,
      borderRadius: 999,
      borderWidth: 2,
      borderColor: withOpacity(colors.primary, 0.5),
      shadowColor: colors.primary,
      shadowOffset: { width: 0, height: 0 },
      shadowOpacity: 0.4,
      shadowRadius: 14,
      elevation: 8,
    },
    verifiedBadge: {
      position: 'absolute',
      bottom: -2,
      right: -2,
      width: 28,
      height: 28,
      borderRadius: 14,
      backgroundColor: colors.primary,
      borderWidth: 2,
      borderColor: colors.surfaceCard,
      alignItems: 'center',
      justifyContent: 'center',
    },
    vehiclePill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      backgroundColor: colors.surfaceDim,
      borderWidth: 1,
      borderColor: colors.rimLightSubtle,
      borderRadius: radii.full,
      paddingHorizontal: spacing.md,
      paddingVertical: 5,
    },
    vehiclePillText: {
      fontFamily: fonts.regular,
      fontSize: fontSizes.bodySmall,
      lineHeight: Math.round(fontSizes.bodySmall * 1.3),
      color: colors.onSurfaceVariant,
    },
    heroName: {
      fontFamily: fonts.displayBold,
      fontSize: fontSizes.titleLarge,
      lineHeight: fontSizes.titleLarge * 1.3,
      color: colors.onSurface,
      letterSpacing: -0.3,
    },
    farePill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      marginTop: spacing.xs,
      backgroundColor: withOpacity(colors.primary, 0.1),
      borderWidth: 1,
      borderColor: withOpacity(colors.primary, 0.25),
      borderRadius: radii.full,
      paddingHorizontal: spacing.sm,
      paddingVertical: 4,
    },
    farePillText: {
      fontFamily: fonts.semiBold,
      fontSize: 11,
      lineHeight: 14,
      color: colors.primary,
    },
    starsSection: {
      alignItems: 'center',
      gap: spacing.sm,
    },
    starsRow: {
      flexDirection: 'row',
      gap: spacing.md,
    },
    starMessage: {
      fontFamily: fonts.semiBold,
      fontSize: fontSizes.bodyMedium,
      lineHeight: Math.round(fontSizes.bodyMedium * 1.3),
      letterSpacing: 0.2,
    },
    card: {
      backgroundColor: colors.surfaceContainer,
      borderRadius: radii['2xl'],
      padding: spacing.xl,
      borderWidth: 1,
      borderColor: colors.rimLight,
      gap: spacing.md,
    },
    tipCard: {
      borderColor: withOpacity(colors.primary, 0.2),
    },
    cardTitle: {
      fontFamily: fonts.semiBold,
      fontSize: fontSizes.titleSmall,
      lineHeight: fontSizes.titleSmall * 1.3,
      color: colors.onSurface,
    },
    tipHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    tipBadge: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      backgroundColor: withOpacity(colors.primary, 0.08),
      borderRadius: radii.full,
      paddingHorizontal: spacing.sm,
      paddingVertical: 3,
    },
    tipBadgeText: {
      fontFamily: fonts.medium,
      fontSize: 10,
      lineHeight: 13,
      color: colors.primary,
    },
    tipGrid: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.sm,
    },
    tipOption: {
      flex: 1,
      minWidth: '28%',
      paddingVertical: spacing.md,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radii.lg,
      backgroundColor: colors.surfaceContainerHigh,
      borderWidth: 1,
      borderColor: colors.rimLight,
      position: 'relative',
    },
    tipOptionActive: {
      backgroundColor: colors.primary,
      borderColor: colors.primary,
      shadowColor: colors.primary,
      shadowOffset: { width: 0, height: 4 },
      shadowOpacity: 0.3,
      shadowRadius: 8,
      elevation: 6,
    },
    tipCheck: {
      position: 'absolute',
      top: 4,
      right: 4,
      width: 14,
      height: 14,
      borderRadius: 7,
      backgroundColor: withOpacity(colors.scrim, 0.25),
      alignItems: 'center',
      justifyContent: 'center',
    },
    tipOptionLabel: {
      fontFamily: fonts.semiBold,
      fontSize: fontSizes.bodySmall,
      lineHeight: Math.round(fontSizes.bodySmall * 1.3),
      color: colors.onSurface,
    },
    tipOptionLabelActive: {
      color: colors.onPrimary,
    },
    customInputWrap: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: colors.surfaceContainerHigh,
      borderRadius: radii.lg,
      borderWidth: 1,
      borderColor: withOpacity(colors.primary, 0.4),
      paddingHorizontal: spacing.base,
      height: 52,
    },
    customInputPrefix: {
      fontFamily: fonts.semiBold,
      fontSize: fontSizes.bodyMedium,
      lineHeight: Math.round(fontSizes.bodyMedium * 1.3),
      color: colors.primary,
      marginRight: spacing.xs,
    },
    customInput: {
      flex: 1,
      fontFamily: fonts.regular,
      fontSize: fontSizes.bodyLarge,
      lineHeight: Math.round(fontSizes.bodyLarge * 1.4),
      color: colors.onSurface,
    },
    chipsWrap: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.sm,
    },
    chip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radii.full,
      backgroundColor: colors.surfaceContainerHigh,
      borderWidth: 1,
      borderColor: colors.rimLight,
    },
    chipActive: {
      backgroundColor: colors.primary,
      borderColor: colors.primary,
    },
    chipLabel: {
      fontFamily: fonts.medium,
      fontSize: 12,
      lineHeight: 16,
      color: colors.onSurface,
    },
    chipLabelActive: {
      color: colors.onPrimary,
    },
    commentInput: {
      backgroundColor: colors.surfaceInput,
      borderRadius: radii.lg,
      borderWidth: 1,
      borderColor: colors.rimLight,
      padding: spacing.base,
      fontFamily: fonts.regular,
      fontSize: fontSizes.bodyMedium,
      lineHeight: Math.round(fontSizes.bodyMedium * 1.4),
      color: colors.onSurface,
      minHeight: 96,
    },
    footer: {
      paddingHorizontal: spacing['2xl'],
      paddingBottom: spacing.xl,
      paddingTop: spacing.base,
      gap: spacing.sm,
      borderTopWidth: 1,
      borderTopColor: colors.rimLightSubtle,
      backgroundColor: colors.backgroundDeep,
    },
    skipLink: {
      alignItems: 'center',
      paddingVertical: spacing.xs,
    },
    skipText: {
      fontFamily: fonts.regular,
      fontSize: fontSizes.bodySmall,
      lineHeight: Math.round(fontSizes.bodySmall * 1.3),
      color: colors.onSurfaceVariant,
    },
  });
