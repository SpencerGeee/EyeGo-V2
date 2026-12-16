import React, { useMemo } from 'react';
import { formatGhs, relativeDayTime, clockTime, dayMonth, weekdayShort } from '@eyego/utils';
import { View, StyleSheet, FlatList, Alert, Pressable } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useNetworkStatus } from '../hooks/useNetworkStatus';
import { Ionicons } from '@expo/vector-icons';
import { tripsApi } from '@eyego/api';
import { fonts, fontSizes, spacing, radii } from '@eyego/config';
import { Text, Button, GradientGlowBorder, goDeeper, goBack, notify, EmptyState } from '@eyego/ui';
import { useColors, Colors } from '../utils/useColors';

const STATUS_LABEL: Record<string, string> = {
  PENDING: 'Waiting for a match',
  DISPATCHED: 'Looking for a nearby driver',
  MATCHED: 'Confirmed',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
  EXPIRED: 'Expired',
};

const LIVE_STATUSES = ['PENDING', 'DISPATCHED', 'MATCHED'];

export default function ScheduledRidesScreen() {
  const colors = useColors();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const router = useRouter();
  const queryClient = useQueryClient();

  const { isOffline } = useNetworkStatus();
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['trips', 'scheduled'],
    queryFn: () => tripsApi.getScheduledRides(),
    refetchInterval: 20000, // pending/dispatched rides can flip to MATCHED between visits
  });

  const cancel = useMutation({
    mutationFn: (id: string) => tripsApi.cancelScheduledRide(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['trips', 'scheduled'] });
    },
    onError: () => notify(null, 'Could not cancel this scheduled ride. Please try again.'),
  });

  const allIntents: any[] = data?.data?.data?.intents ?? [];
  const byTime = (a: any, b: any) =>
    new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime();

  // Nearest upcoming ride still in play gets the live hero card. It is then
  // EXCLUDED from the list below — repeating it as a plain dark row with a
  // lone Cancel button just made it look like a second, broken ride. Expired
  // and cancelled history sorts last so it can't crowd out upcoming rides.
  const liveIntents = allIntents.filter((i) => LIVE_STATUSES.includes(i.status)).sort(byTime);
  const pastIntents = allIntents.filter((i) => !LIVE_STATUSES.includes(i.status)).sort(byTime).reverse();
  const liveIntent = liveIntents[0] ?? null;
  const intents = [...liveIntents.filter((i) => i.id !== liveIntent?.id), ...pastIntents];

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'bottom']}>
      <View style={styles.header}>
        <Pressable
          onPress={() => goBack()}
          style={styles.headerBtn}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Go back"
        >
          <Ionicons name="arrow-back" size={20} color={colors.onSurface} />
        </Pressable>
        <Text style={styles.title}>Scheduled rides</Text>
        {/* Booking another is the next thing a rider on this page wants —
            Uber Reserve keeps "+ Reserve" right here. */}
        <Pressable
          onPress={() => goDeeper('/ride/schedule')}
          style={[styles.headerBtn, { backgroundColor: `${colors.primary}1F` }]}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Schedule another ride"
        >
          <Ionicons name="add" size={22} color={colors.primary} />
        </Pressable>
      </View>

      <FlatList
        data={intents}
        keyExtractor={(item) => item.id}
        refreshing={isLoading}
        onRefresh={refetch}
        contentContainerStyle={styles.list}
        ListHeaderComponent={
          liveIntent ? (
            <GradientGlowBorder
              palette="green"
              fillColor={colors.surfaceCard}
              borderRadius={radii.xl}
              glow
              style={styles.liveCard}
            >
              {/* BUGFIX (item 7 — "you tap the live scheduled card and nothing
                  happens"): the fallback branch was literally `: null`, so before
                  a driver is matched (status PENDING/DISPATCHED — i.e. most of the
                  time this card is on screen) tapping did nothing at all. The home
                  screen's copy of this card already pushed `/scheduled/[id]`;
                  matching that here means the card always leads somewhere, and
                  goes to live tracking only once there is a trip to track. */}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  liveIntent.matchedTripId ? 'Track your scheduled ride' : 'View scheduled ride details'
                }
                onPress={() =>
                  goDeeper(
                    (liveIntent.matchedTripId
                      ? `/trip?stage=assigned&tripId=${liveIntent.matchedTripId}`
                      : `/scheduled/${liveIntent.id}`) as any,
                  )
                }
              >
                <View style={styles.liveCardTopRow}>
                  <View style={styles.liveDotWrap}>
                    <View style={[styles.liveDot, { backgroundColor: liveIntent.status === 'MATCHED' ? colors.statusSuccess : colors.primary }]} />
                    <Text style={styles.liveLabel}>
                      {liveIntent.status === 'MATCHED' ? 'DRIVER CONFIRMED' : 'NEXT SCHEDULED RIDE'}
                    </Text>
                  </View>
                  <Text style={styles.liveTime}>
                    {relativeDayTime(liveIntent.scheduledAt)}
                  </Text>
                </View>
                <View style={styles.liveDestRow}>
                  <Ionicons name="navigate-outline" size={16} color={colors.tierComfort} />
                  <Text style={styles.liveDestText} numberOfLines={1}>
                    {liveIntent.route?.destinationName ?? 'Your destination'}
                  </Text>
                </View>
                <Text style={styles.liveStatus}>
                  {liveIntent.matchedTrip
                    ? `${liveIntent.matchedTrip.driverName ?? 'Driver'}${liveIntent.matchedTrip.vehicleLabel ? ` · ${liveIntent.matchedTrip.vehicleLabel}` : ''}`
                    : STATUS_LABEL[liveIntent.status]}
                </Text>
              </Pressable>
            </GradientGlowBorder>
          ) : null
        }
        ListEmptyComponent={
          /* Was a single grey sentence. An empty screen is the one moment a
             rider is guaranteed to be looking for what to do next, and "No
             scheduled rides yet." answers that with nothing — so it gets the
             shared surface and, more importantly, a verb. */
          /* A FAILED REQUEST IS NOT AN EMPTY SCHEDULE.
             `!isLoading` alone was true on failure too, so a rider with an
             airport pickup booked for the morning was told they had none —
             and offered a button to book the ride they already have. Error is
             checked first, for the same reason QueryBoundary checks it first. */
          // The one live ride is the card above, not a row: the list is empty, the schedule is not.
          liveIntent ? null : isError ? (
            <EmptyState
              icon={isOffline ? 'cloud-offline-outline' : 'alert-circle-outline'}
              title={isOffline ? "You're offline" : "Couldn't load your rides"}
              subtitle={
                isOffline
                  ? 'Your scheduled rides are safe — this will fill in as soon as you have signal.'
                  : 'Something went wrong on our side. Your scheduled rides are unaffected.'
              }
              action={{ label: 'Try again', onPress: () => void refetch() }}
            />
          ) : !isLoading ? (
            <EmptyState
              icon="calendar-outline"
              title="No scheduled rides yet"
              subtitle="Book a ride for later and we'll find you a driver shortly before your pickup time."
              action={{ label: 'Schedule a ride', onPress: () => goDeeper('/ride/schedule') }}
            />
          ) : null
        }
        renderItem={({ item }) => {
          const tone =
            item.status === 'MATCHED' ? colors.statusSuccess
            : !LIVE_STATUSES.includes(item.status) ? colors.onSurfaceVariant
            : colors.primary;
          const [dd, mon] = dayMonth(item.scheduledAt).split(' ');
          return (
          <View style={styles.card}>
            {/* The date as a calendar tile — scanned before anything else. */}
            <View style={[styles.dateTile, { borderColor: `${tone}55` }]}>
              <Text style={[styles.dateTileMon, { color: tone }]}>{(mon ?? '').toUpperCase()}</Text>
              <Text style={styles.dateTileDay}>{dd}</Text>
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.route} numberOfLines={1}>
                {item.route?.destinationName ?? 'Destination'}
              </Text>
              <Text style={styles.meta} numberOfLines={1}>
                {weekdayShort(item.scheduledAt)} · {clockTime(item.scheduledAt)}
                {' · '}{item.seatCount} seat{item.seatCount > 1 ? 's' : ''}
                {item.route?.distanceKm != null ? ` · ${item.route.distanceKm.toFixed(1)} km` : ''}
              </Text>
              {item.matchedTrip ? (
                <Text style={styles.meta}>
                  {item.matchedTrip.driverName ?? 'Driver'}
                  {item.matchedTrip.vehicleLabel ? ` · ${item.matchedTrip.vehicleLabel}` : ''}
                  {'  ·  '}{formatGhs(item.matchedTrip.farePerSeatPesewas)}/seat
                </Text>
              ) : null}
              <View style={[styles.statusPill, { backgroundColor: `${tone}1A` }]}>
                <View style={[styles.statusDot, { backgroundColor: tone }]} />
                <Text style={[styles.status, { color: tone }]} numberOfLines={1}>
                  {STATUS_LABEL[item.status] ?? item.status}
                </Text>
              </View>
            </View>
            {(item.status === 'PENDING' || item.status === 'DISPATCHED') && (
              <Button
                label="Cancel"
                variant="ghost"
                onPress={() =>
                  Alert.alert(
                    'Cancel scheduled ride?',
                    'This cannot be undone.',
                    [
                      { text: 'Keep it', style: 'cancel' },
                      { text: 'Cancel ride', style: 'destructive', onPress: () => cancel.mutate(item.id) },
                    ]
                  )
                }
                disabled={cancel.isPending}
                fullWidth={false}
                size="sm"
                style={{ paddingHorizontal: spacing.md }}
              />
            )}
          </View>
          );
        }}
      />
    </SafeAreaView>
  );
}

const makeStyles = (colors: Colors) => StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.background },
  headerBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surfaceContainerHigh,
  },
  header: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: spacing.xl, paddingVertical: spacing.md,
  },
  title: { fontFamily: fonts.displaySemiBold, fontSize: fontSizes.titleSmall, color: colors.onSurface },
  // paddingTop reserves room for the live card's glow bloom (a shadowRadius-36
  // iOS shadow). Without it the scroll container clipped the top of the halo
  // and the card read as cut off — same fix as the Activity tab's lists.
  list: {
    paddingHorizontal: spacing.xl,
    paddingTop: spacing.md,
    paddingBottom: spacing['3xl'],
    gap: spacing.md,
  },
  empty: { textAlign: 'center', marginTop: spacing['3xl'], color: colors.onSurfaceVariant, fontFamily: fonts.regular },
  card: {
    flexDirection: 'row', alignItems: 'center', gap: spacing.md,
    backgroundColor: colors.surfaceContainer, borderRadius: radii.xl,
    padding: spacing.base, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.outlineVariant,
  },
  dateTile: {
    width: 52, height: 56, borderRadius: radii.lg, borderWidth: 1,
    alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surfaceContainerHigh,
  },
  dateTileMon: { fontFamily: fonts.semiBold, fontSize: 10, letterSpacing: 0.8 },
  dateTileDay: { fontFamily: fonts.displayBold, fontSize: fontSizes.titleMedium, lineHeight: fontSizes.titleMedium + 4, color: colors.onSurface },
  statusPill: {
    flexDirection: 'row', alignItems: 'center', gap: 5, alignSelf: 'flex-start',
    paddingHorizontal: 8, paddingVertical: 3, borderRadius: radii.full, marginTop: 2,
  },
  statusDot: { width: 6, height: 6, borderRadius: 3 },
  destRow: { flexDirection: 'row', alignItems: 'center', gap: 5, marginBottom: 4 },
  route: { fontFamily: fonts.semiBold, fontSize: fontSizes.bodyLarge, color: colors.onSurface, marginBottom: 2 },
  meta: { fontFamily: fonts.regular, fontSize: fontSizes.bodySmall, color: colors.onSurfaceVariant, marginBottom: 4 },
  status: { fontFamily: fonts.semiBold, fontSize: fontSizes.caption },
  liveCard: {
    padding: spacing.lg,
    marginBottom: spacing.lg,
  },
  liveCardTopRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: spacing.sm },
  liveDotWrap: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  liveDot: { width: 7, height: 7, borderRadius: 4 },
  liveLabel: { fontFamily: fonts.semiBold, fontSize: 10, letterSpacing: 0.8, color: colors.onSurfaceVariant },
  liveTime: { fontFamily: fonts.medium, fontSize: fontSizes.bodySmall, color: colors.onSurfaceVariant },
  liveDestRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 4 },
  liveDestText: { flex: 1, fontFamily: fonts.semiBold, fontSize: fontSizes.bodyLarge, color: colors.onSurface },
  liveStatus: { fontFamily: fonts.medium, fontSize: fontSizes.bodySmall, color: colors.onSurfaceVariant },
});
