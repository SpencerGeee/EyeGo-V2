import React, { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { View, StyleSheet, Pressable, TextInput } from 'react-native';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { driverApi } from '@eyego/api';
import { fonts, fontSizes, spacing, radii } from '@eyego/config';
import { Text, Button, Entrance, AppBackground, goBack, notify } from '@eyego/ui';
import { useColors, type DriverColors } from '../../../utils/useColors';
import { useDriverStore } from '../../../stores/driver.store';

const COMPLIMENTS = [
  { label: 'Polite', icon: 'hand-left-outline' },
  { label: 'On Time', icon: 'time-outline' },
  { label: 'Quiet', icon: 'ear-outline' },
  { label: 'Helpful', icon: 'heart-outline' },
  { label: 'Clean', icon: 'sparkles-outline' },
  { label: 'Courteous', icon: 'people-outline' },
];

// A 1-3 star rating asks what went WRONG (run 48767984711 #10: only praise was offered).
const ISSUES = [
  { label: 'Late', icon: 'time-outline' },
  { label: 'Rude', icon: 'sad-outline' },
  { label: 'Messy', icon: 'trash-outline' },
  { label: 'Damage', icon: 'construct-outline' },
  { label: 'Unsafe', icon: 'warning-outline' },
  { label: 'Wrong pickup', icon: 'location-outline' },
];
const tagsFor = (rating: number) => (rating > 0 && rating <= 3 ? ISSUES : COMPLIMENTS);
const keepShown = (rating: number, picked: string[]) => picked.filter((l) => tagsFor(rating).some((t) => t.label === l));

const STAR_MESSAGES = ['', 'Needs improvement', 'Fair passenger', 'Good', 'Great', 'Excellent passenger!'];

export default function RatePassengersScreen() {
  const colors = useColors();
  const theme = useDriverStore(s => s.theme);
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();

  const { data: tripData } = useQuery({
    queryKey: ['driver', 'trip', id],
    queryFn: () => driverApi.getTripById(id),
    select: (r) => (r.data as any)?.data?.trip ?? null,
    enabled: !!id,
  });

  /**
   * ONE CARD PER PERSON, NOT PER SEAT.
   *
   * BUGFIX ("on the rating page the passenger list shows all the seats as my
   * name and i have to rate each seat, which is all me").
   *
   * A rider who chooses "I'm paying for everyone" owns one `Booking` row per
   * covered seat — that is how the seat map, the fare and the refunds all work,
   * and it is correct. This screen mapped those rows straight to rating cards,
   * so covering twelve seats made the driver rate the same human being twelve
   * times, and `PassengerRating` is keyed on (userId, tripId) anyway: eleven of
   * those twelve writes were overwriting the first.
   *
   * Deduped on `user.id`, keeping the lowest seat number as the identity so the
   * order is stable, and carrying the full seat list so the card can say what
   * they actually booked.
   */
  const passengers = useMemo(() => {
    const bookings: any[] = (tripData as any)?.bookings ?? [];
    const byUser = new Map<string, {
      bookingId: string;
      userId: string;
      name: string;
      seatNumber: number | null;
      seatNumbers: number[];
    }>();

    for (const b of bookings) {
      if (b.status === 'CANCELLED' || !b.user?.id) continue;
      const existing = byUser.get(b.user.id);
      if (existing) {
        if (typeof b.seatNumber === 'number') existing.seatNumbers.push(b.seatNumber);
        // Keep the lowest seat as the anchor so the running order does not
        // depend on which row the server happened to return first.
        if (typeof b.seatNumber === 'number' && (existing.seatNumber == null || b.seatNumber < existing.seatNumber)) {
          existing.seatNumber = b.seatNumber;
          existing.bookingId = b.id;
        }
        continue;
      }
      byUser.set(b.user.id, {
        bookingId: b.id,
        userId: b.user.id,
        name: b.user.name ?? `Seat ${b.seatNumber}`,
        seatNumber: typeof b.seatNumber === 'number' ? b.seatNumber : null,
        seatNumbers: typeof b.seatNumber === 'number' ? [b.seatNumber] : [],
      });
    }

    return [...byUser.values()]
      .map((p) => ({ ...p, seatNumbers: [...p.seatNumbers].sort((a, b) => a - b) }))
      .sort((a, b) => (a.seatNumber ?? 99) - (b.seatNumber ?? 99));
  }, [tripData]);

  const [currentIndex, setCurrentIndex] = useState(0);
  const [ratings, setRatings] = useState<Record<string, { stars: number; comment: string; compliments: string[] }>>({});

  /**
   * STARS ALREADY GIVEN, SHOWN AS GIVEN.
   *
   * BUGFIX (item 6: "if I rate a passenger and go to the complete page and click
   * rate a passenger, it's like the rating I gave didn't go through").
   *
   * `PassengerRating` is unique on (driver, trip, passenger), so a second visit
   * to this screen is an UPDATE of a verdict already stored — but the screen
   * opened at zero stars every time, which looks exactly like the first one was
   * lost. `getTripById` now returns what this driver already wrote; seeding the
   * local map with it means the screen re-opens showing the rating rather than
   * asking for it again.
   *
   * Seeded once per fetch rather than merged on every render: a driver who is
   * mid-edit must not have their in-progress stars overwritten by a background
   * refetch of the same data they are changing.
   */
  const seededFor = useRef<string | null>(null);
  useEffect(() => {
    const t = tripData as any;
    const byUser: Record<string, number> = t?.ratedStarsByUserId ?? {};
    if (!t?.id || seededFor.current === t.id) return;
    if (passengers.length === 0) return;
    seededFor.current = t.id;
    const seeded: Record<string, { stars: number; comment: string; compliments: string[] }> = {};
    for (const p of passengers) {
      const stars = byUser[p.userId];
      if (typeof stars === 'number' && stars > 0) {
        seeded[p.bookingId] = { stars, comment: '', compliments: [] };
      }
    }
    if (Object.keys(seeded).length === 0) return;
    setRatings((prev) => ({ ...seeded, ...prev }));
    // Open on the first person who has NOT been rated — re-asking for a verdict
    // already on file is the whole complaint.
    const firstUnrated = passengers.findIndex((p) => !(p.userId in byUser));
    if (firstUnrated > 0) setCurrentIndex(firstUnrated);
  }, [tripData, passengers]);
  const [comment, setComment] = useState('');
  const [selectedCompliments, setSelectedCompliments] = useState<string[]>([]);

  const currentPassenger = passengers[currentIndex];
  const currentRating = currentPassenger ? (ratings[currentPassenger.bookingId]?.stars ?? 0) : 0;

  /**
   * BACK TO THE TRIP SUMMARY.
   *
   * BUGFIX ("on the driver complete page you need to add a button to take the
   * user back to the complete page — when i choose to rate a user and i want to
   * go back to the complete page, i can't unless i go to the homepage").
   *
   * This screen had exactly two exits and both of them were the home tab: the
   * "Skip" link, and the redirect after the last rating. There was no header and
   * nothing to press, so the earnings breakdown the driver had just been reading
   * was unreachable the moment they tapped Rate Passengers.
   *
   * `goBack()` is deliberately NOT used. The receipt reaches this screen by
   * `push`, so back would usually work — but the receipt itself is reached by
   * `router.replace` from two different trip screens, and a rating flow resumed
   * from a notification has no receipt underneath it at all. Naming the
   * destination works from every entry point; `replace` keeps the pair from
   * stacking up if a driver bounces between them.
   */
  const backToReceipt = useCallback(() => {
    router.replace(`/(trip)/complete/${id}`);
  }, [router, id]);

  const queryClient = useQueryClient();
  const submitRating = useMutation({
    mutationFn: async (data: { bookingId: string; stars: number; comment: string; compliments: string[] }) => {
      if (data.stars === 0) {
        throw new Error('Please select a star rating');
      }
      const commentText = [data.compliments.join(', '), data.comment]
        .filter(Boolean)
        .join(' — ');
      await driverApi.ratePassenger(data.bookingId, {
        stars: data.stars,
        comment: commentText || undefined,
      });
    },
    onSuccess: () => {
      // Clear inputs for next passenger
      setComment('');
      setSelectedCompliments([]);
      if (currentIndex < passengers.length - 1) {
        setCurrentIndex((prev) => prev + 1);
      } else {
        // Say it landed, and refresh the receipt so its 'Rate your passengers'
        // button goes away (run 47116823743 #18: no confirmation, button stayed).
        notify('Rating saved', 'Thanks — it helps keep every ride safe.', { tone: 'success' });
        void queryClient.invalidateQueries({ queryKey: ['driver', 'trip', 'detail', id] });
        // Back to the RECEIPT, not straight home. Rating passengers is a detour
        // off the trip summary, and ending it three screens away from the
        // earnings the driver was just looking at is what made the receipt feel
        // unreachable — see `backToReceipt`. The receipt owns the way home.
        backToReceipt();
      }
    },
    onError: (err: any) => {
      notify('Could not submit that rating', err?.message || 'Failed to submit rating. Please try again.');
    },
  });

  const handleStarPress = useCallback((star: number) => {
    if (!currentPassenger) return;
    setRatings((prev) => ({
      ...prev,
      [currentPassenger.bookingId]: {
        stars: star,
        comment,
        compliments: selectedCompliments,
      },
    }));
  }, [currentPassenger, comment, selectedCompliments]);

  const toggleCompliment = useCallback((label: string) => {
    setSelectedCompliments((prev) =>
      prev.includes(label) ? prev.filter((c) => c !== label) : [...prev, label],
    );
  }, []);

  const handleNext = useCallback(() => {
    if (!currentPassenger) return;
    const stars = currentRating || 5;
    submitRating.mutate({
      bookingId: currentPassenger.bookingId,
      stars,
      comment,
      compliments: keepShown(stars, selectedCompliments),
    });
  }, [currentPassenger, currentRating, comment, selectedCompliments, submitRating]);

  if (passengers.length === 0) {
    return (
      <SafeAreaView style={styles.safe}>
        <AppBackground isDark={theme !== 'light'} />
        <View style={styles.emptyState}>
          <Ionicons name="people-outline" size={64} color={colors.onSurfaceVariant} />
          <Text variant="bodyLarge" color={colors.onSurfaceVariant} style={{ marginTop: spacing.lg, textAlign: 'center' }}>
            No passengers to rate
          </Text>
          {/* The trip summary, not the home tab. Landing here is a dead end the
              driver did not choose, and the receipt is where they came from. */}
          <Button label="Back to trip summary" onPress={backToReceipt} style={{ marginTop: spacing.xl }} />
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safe}>
      <AppBackground isDark={theme !== 'light'} />
      {/* The way back. See `backToReceipt` — this screen had no header at all,
          so the trip summary behind it was unreachable without going home. */}
      <View style={styles.header}>
        <Pressable
          onPress={backToReceipt}
          style={styles.headerBack}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Back to trip summary"
        >
          <Ionicons name="arrow-back" size={22} color={colors.onSurface} />
        </Pressable>
        <Text variant="bodyLarge">Rate passengers</Text>
        {/* Balances the back button so the title stays optically centred. */}
        <View style={styles.headerBack} />
      </View>

      {/* flex: 1 so the list ends at the pinned footer instead of running under it: Finish Rating covered the comment box (run 48341685883 #15). */}
      <KeyboardAwareScrollView style={{ flex: 1 }} contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled" bottomOffset={24}>
        {/* Progress indicator */}
        <View style={styles.progressRow}>
          {passengers.map((_, i) => (
            <View
              key={i}
              style={[
                styles.progressDot,
                { backgroundColor: i < currentIndex ? colors.primary : i === currentIndex ? colors.onSurface : colors.outlineVariant },
              ]}
            />
          ))}
        </View>

        {/* Passenger avatar + name */}
        <Entrance animation="scaleIn" style={styles.heroSection}>
          <View style={styles.avatarCircle}>
            <Text style={styles.avatarInitial}>
              {currentPassenger?.name?.[0]?.toUpperCase() ?? '?'}
            </Text>
          </View>
          <Text style={styles.passengerName}>{currentPassenger?.name}</Text>
          <Text variant="bodySmall" color={colors.onSurfaceVariant}>
            {/* Says what they booked, so a group payer reads as one person with
                many seats rather than a name that has mysteriously collapsed. */}
            {(currentPassenger?.seatNumbers?.length ?? 0) > 1
              ? `Seats ${currentPassenger.seatNumbers.join(', ')} · paid for the group`
              : `Seat ${currentPassenger?.seatNumber ?? '—'}`}
            {' · '}{currentIndex + 1} of {passengers.length}
          </Text>
        </Entrance>

        {/* Star rating */}
        <Entrance animation="slideDown" delay={80} style={styles.starsSection}>
          <Text style={styles.sectionTitle}>Rate this passenger</Text>
          <View style={styles.starsRow}>
            {[1, 2, 3, 4, 5].map((star) => (
              <Pressable
                key={star}
                onPress={() => handleStarPress(star)}
                hitSlop={6}
                accessibilityRole="button"
                // VoiceOver read five identical '★' (run 46750844551 #22).
                accessibilityLabel={`Rate ${star} star${star === 1 ? '' : 's'}`}
                accessibilityState={{ selected: currentRating === star }}>
                <Text style={[styles.star, { color: (currentRating >= star ? '#F59E0B' : colors.outlineVariant) }]}>
                  ★
                </Text>
              </Pressable>
            ))}
          </View>
          {currentRating > 0 && (
            <Text variant="bodySmall" color={colors.onSurfaceVariant}>
              {STAR_MESSAGES[currentRating]}
            </Text>
          )}
        </Entrance>

        {/* Compliments */}
        {currentRating > 0 && (
          <Entrance animation="slideDown" delay={50} style={styles.card}>
            <Text style={styles.cardTitle}>{currentRating <= 3 ? 'What went wrong?' : 'What went well?'}</Text>
            <View style={styles.chipsWrap}>
              {tagsFor(currentRating).map((c) => {
                const active = selectedCompliments.includes(c.label);
                return (
                  <Pressable
                    key={c.label}
                    onPress={() => toggleCompliment(c.label)}
                    style={[styles.chip, active && styles.chipActive]}
                   accessibilityRole="button">
                    <Ionicons
                      name={c.icon as any}
                      size={13}
                      color={active ? colors.onPrimary : colors.onSurfaceVariant}
                    />
                    <Text style={[styles.chipLabel, active && styles.chipLabelActive]}>
                      {c.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </Entrance>
        )}

        {/* Comment */}
        {currentRating > 0 && (
          <Entrance animation="slideDown" delay={80} style={styles.card}>
            <Text style={styles.cardTitle}>Leave a comment (optional)</Text>
            <TextInput maxFontSizeMultiplier={1.4}
              style={styles.commentInput}
              value={comment}
              onChangeText={setComment}
              placeholder="Any feedback about this passenger..."
              placeholderTextColor={colors.onSurfaceVariant}
              multiline
              numberOfLines={3}
              textAlignVertical="top"
            />
          </Entrance>
        )}

      </KeyboardAwareScrollView>

      {/* Pinned, not at the end of the scroll: the tags pushed Finish below the
          screen (run 46750844551 #22). */}
      <View style={{ paddingHorizontal: spacing.xl, paddingBottom: spacing.md, gap: spacing.xs }}>
        <Button
          label={
            submitRating.isPending
              ? 'Submitting…'
              : currentIndex < passengers.length - 1
              ? 'Next Passenger'
              : 'Finish Rating'
          }
          onPress={handleNext}
          loading={submitRating.isPending}
          disabled={currentRating === 0}
        />

        {/* Skip link */}
        <Pressable
          onPress={() => router.replace('/(tabs)/home')}
          style={styles.skipLink}
         accessibilityRole="button">
          <Text variant="bodySmall" color={colors.onSurfaceVariant}>
            Skip — go to home
          </Text>
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

const makeStyles = (colors: DriverColors) =>
  StyleSheet.create({
    safe: { flex: 1, backgroundColor: 'transparent' },
    /** Back arrow + title. See the render site — this screen had no header. */
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.md,
    },
    headerBack: {
      width: 40,
      height: 40,
      alignItems: 'center',
      justifyContent: 'center',
    },
    scroll: {
      paddingHorizontal: spacing['2xl'],
      paddingTop: spacing['2xl'],
      paddingBottom: spacing['3xl'],
      gap: spacing.xl,
    },
    emptyState: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing['2xl'] },
    progressRow: {
      flexDirection: 'row',
      justifyContent: 'center',
      gap: spacing.sm,
    },
    progressDot: {
      width: 10,
      height: 10,
      borderRadius: 5,
    },
    heroSection: {
      alignItems: 'center',
      gap: spacing.sm,
    },
    avatarCircle: {
      width: 80,
      height: 80,
      borderRadius: 40,
      backgroundColor: colors.surfaceContainerHigh,
      alignItems: 'center',
      justifyContent: 'center',
      borderWidth: 2,
      borderColor: colors.primary + '60',
    },
    avatarInitial: {
      fontFamily: fonts.displayBold,
      fontSize: 32,
      lineHeight: 42,
      color: colors.primary,
    },
    passengerName: {
      fontFamily: fonts.displayBold,
      fontSize: fontSizes.titleLarge,
      lineHeight: Math.round(fontSizes.titleLarge * 1.3),
      color: colors.onSurface,
    },
    starsSection: { alignItems: 'center', gap: spacing.sm },
    sectionTitle: {
      fontFamily: fonts.semiBold,
      fontSize: fontSizes.bodyMedium,
      lineHeight: Math.round(fontSizes.bodyMedium * 1.3),
      color: colors.onSurface,
    },
    starsRow: { flexDirection: 'row', gap: spacing.md },
    star: { fontSize: 42, lineHeight: 55 },
    card: {
      backgroundColor: colors.surfaceContainer,
      borderRadius: radii['2xl'],
      padding: spacing.xl,
      borderWidth: 1,
      borderColor: colors.outlineVariant,
      gap: spacing.md,
    },
    cardTitle: {
      fontFamily: fonts.semiBold,
      fontSize: fontSizes.titleSmall,
      lineHeight: Math.round(fontSizes.titleSmall * 1.3),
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
      borderColor: colors.outlineVariant,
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
      backgroundColor: colors.surfaceContainerHigh,
      borderRadius: radii.lg,
      borderWidth: 1,
      borderColor: colors.outlineVariant,
      padding: spacing.base,
      fontFamily: fonts.regular,
      fontSize: fontSizes.bodyMedium,
      lineHeight: Math.round(fontSizes.bodyMedium * 1.4),
      color: colors.onSurface,
      minHeight: 80,
    },
    skipLink: {
      alignItems: 'center',
      paddingVertical: spacing.md,
    },
  });
