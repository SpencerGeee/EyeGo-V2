import React, { useState, useMemo } from 'react';
import {
  View,
  StyleSheet,
  Pressable,
  TextInput,
  } from 'react-native';
import { KeyboardAwareScrollView, KeyboardStickyView } from 'react-native-keyboard-controller';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter, useLocalSearchParams } from 'expo-router';
import { MotiView, goBack, goDeeper, notify } from '@eyego/ui';
import { Ionicons } from '@expo/vector-icons';
import { spacing, radii, fonts, fontSizes, withOpacity, springs } from '@eyego/config';
import { Text, Button, GlassSurface } from '@eyego/ui';
import { useColors, Colors } from '../../../utils/useColors';
import { useShallow } from 'zustand/react/shallow';
import { useRideStore } from '../../../stores/ride.store';
import { apiClient, bookingsApi, tripsApi } from '@eyego/api';
import { shortDateTime } from '@eyego/utils';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

/**
 * "I LEFT SOMETHING IN THE CAR" IS THE MOST COMMON POST-TRIP CONTACT THERE IS,
 * AND IT WAS NOT ON THIS LIST.
 *
 * FEATURE (item 7: "if I open a completed trip and it shows me the arrived
 * safely page, there should be an option to alert if they left something in the
 * car or want to report something about the trip").
 *
 * It went first deliberately. Every other row here is a complaint that can wait
 * until the rider has calmed down; a lost phone or wallet is time-critical —
 * the driver is still nearby and the next passenger has not sat on it yet — so
 * it is the row a rider must find without reading the others.
 */
const ISSUE_TYPES: { label: string; icon: keyof typeof Ionicons.glyphMap }[] = [
  { label: 'Left something in the car', icon: 'bag-handle-outline' },
  // Reached pre-selected from "You were marked as a no-show → I was there".
  { label: 'Wrongly marked as a no-show', icon: 'person-remove-outline' },
  { label: 'Incorrect fare', icon: 'card-outline' },
  { label: 'Wrong route', icon: 'git-branch-outline' },
  { label: 'Unsafe driving', icon: 'warning-outline' },
  { label: 'Rude conduct', icon: 'sad-outline' },
  { label: 'Vehicle issue', icon: 'car-sport-outline' },
  { label: 'Other', icon: 'ellipsis-horizontal' },
];

const MAX_CHARS = 500;

export default function DisputeScreen() {
  const colors = useColors();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const router = useRouter();
  const { id, issue } = useLocalSearchParams<{ id: string; issue?: string }>();
  const { selectedTrip } = useRideStore(useShallow((s) => ({ selectedTrip: s.selectedTrip })));
  const queryClient = useQueryClient();

  /**
   * Pre-selected when the rider arrived here having already said what the
   * problem is — the receipt's "I left something in the car" row hands the
   * category over rather than making them pick it twice.
   */
  const [selectedType, setSelectedType] = useState(
    issue && ISSUE_TYPES.some((t) => t.label === issue) ? issue : '',
  );
  const [description, setDescription] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [footerHeight, setFooterHeight] = useState(112);
  // A lost item goes to the DRIVER (lost-item flow), not into the review queue.
  const isLostItem = selectedType === ISSUE_TYPES[0].label;

  const disputeMutation = useMutation({
    mutationFn: () =>
      isLostItem
        ? bookingsApi.reportLostItem(id, description)
        : apiClient.post('/bookings/' + id + '/dispute', {
            type: selectedType,
            description,
          }),
    onSuccess: () => {
      setSubmitted(true);
      queryClient.invalidateQueries({ queryKey: ['dispute-open', id] });
      // A submitted dispute IS a support ticket on the backend (submitDispute
      // creates a SupportTicket row) — without this, the ['support','tickets']
      // cache help.tsx's "My Tickets" list reads from was never told to
      // refetch, so a freshly-submitted dispute was invisible there until an
      // unrelated stale-time refetch happened to occur.
      queryClient.invalidateQueries({ queryKey: ['support', 'tickets'] });
    },
    onError: (err: any) => {
      notify('Submission Failed', err?.response?.data?.message || err?.message || 'Could not submit your report. Please try again.');
    },
  });

  const handleSubmit = () => {
    if (!selectedType) {
      notify('Select Issue', 'Please select the type of issue before submitting.');
      return;
    }
    if (isLostItem && description.trim().length < 3) {
      notify('Describe the item', 'Say what you lost — colour, brand, where you sat — so your driver can look.');
      return;
    }
    disputeMutation.mutate();
  };

  // The trip this report is about, fetched by its id: the store's
  // `selectedTrip` is whatever the rider last browsed, often nothing.
  const tripQ = useQuery({
    queryKey: ['dispute-trip', id],
    queryFn: async () => {
      try {
        const r: any = await tripsApi.getById(id);
        return r?.data?.data?.trip ?? r?.data?.trip ?? null;
      } catch {
        const r: any = await bookingsApi.getReceipt(id).catch(() => null);
        return r?.data?.data?.receipt?.trip ?? r?.receipt?.trip ?? null;
      }
    },
    enabled: !!id,
    staleTime: 60_000,
  });
  const trip = (tripQ.data ?? selectedTrip) as any;
  // An open report on this trip shows its status instead of a blank form that
  // the server would refuse with 409 (run 48542700642 #25).
  const openQ = useQuery({
    queryKey: ['dispute-open', id],
    queryFn: async () => {
      const r: any = await apiClient.get('/bookings/' + id + '/dispute');
      return (r?.data?.data?.ticket ?? null) as { id: string; status: string; subject: string; createdAt: string } | null;
    },
    enabled: !!id,
  });
  const openTicket = openQ.data ?? null;
  const dropoff: string | null =
    trip?.dropoffAddress ?? trip?.dropoffLocation?.name ?? trip?.route?.destinationName ?? trip?.route?.name ?? null;
  const vehicle: string | null = trip?.vehicle
    ? `${trip.vehicle.model ?? 'Vehicle'}${trip.vehicle.color ? ' • ' + trip.vehicle.color : ''}`
    : null;
  const tripWhen = trip?.completedAt ?? trip?.departureTime ?? trip?.createdAt ?? null;
  const tripDate = tripWhen ? shortDateTime(tripWhen) : null;

  if (submitted) {
    return (
      <SafeAreaView style={styles.safe}>
        <View style={styles.header}>
          <Pressable onPress={() => goBack()} style={styles.iconBtn} hitSlop={8} accessibilityRole="button" accessibilityLabel="Go back">
            <Ionicons name="close" size={22} color={colors.onSurface} />
          </Pressable>
          <Text variant="titleSmall">Report issue</Text>
          <View style={{ width: 40 }} />
        </View>

        <MotiView
          from={{ opacity: 0, scale: 0.9 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ type: 'spring', ...springs.standard }}
          style={styles.successContainer}
        >
          <View style={[styles.successIcon, { backgroundColor: withOpacity(colors.statusSuccess, 0.12) }]}>
            <Ionicons name="checkmark-circle" size={64} color={colors.statusSuccess} />
          </View>
          <Text variant="titleMedium" style={{ color: colors.onSurface, marginTop: spacing['2xl'] }}>
            {isLostItem ? 'Your driver has been told' : 'Report Submitted'}
          </Text>
          <Text
            variant="bodyMedium"
            style={{ color: colors.onSurfaceVariant, marginTop: spacing.md, textAlign: 'center' }}
          >
            {isLostItem
              ? 'They’ll check the car and answer here — you’ll get a notification. You can also message them now.'
              : "Status: under review. We'll reply within 24 hours — follow it in Help."}
          </Text>
          {isLostItem ? (
            <View style={{ marginTop: spacing.lg, width: '100%' }}>
              <Button label="Message your driver" variant="secondary" onPress={() => goDeeper(`/ride/${id}/chat` as never)} />
            </View>
          ) : null}
          {!isLostItem ? (
            <View style={{ marginTop: spacing.lg, width: '100%' }}>
              <Button label="View in Help" variant="secondary" onPress={() => goDeeper('/profile/help' as never)} />
            </View>
          ) : null}
          <View style={{ marginTop: spacing['3xl'], width: '100%' }}>
            <Button label="Done" onPress={() => goBack()} variant="primary" />
          </View>
        </MotiView>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safe}>
      <View style={styles.header}>
        <Pressable onPress={() => goBack()} style={styles.iconBtn} hitSlop={8} accessibilityRole="button" accessibilityLabel="Go back">
          <Ionicons name="close" size={22} color={colors.onSurface} />
        </Pressable>
        <View style={{ width: 40 }} />
      </View>

      <KeyboardAwareScrollView
        contentContainerStyle={styles.scroll}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        // Clear the footer that rides the keyboard, or it covers the text being typed (as on rate-tip).
        bottomOffset={footerHeight + spacing.base}
      >
        {openTicket ? (
          <Pressable
            onPress={() => goDeeper(`/profile/help?ticket=${openTicket.id}` as never)}
            accessibilityRole="button"
            style={{ padding: spacing.base, borderRadius: 14, marginBottom: spacing.lg, backgroundColor: withOpacity(colors.statusWarning, 0.12) }}
          >
            <Text variant="labelLarge" style={{ color: colors.onSurface }}>You already reported this trip</Text>
            <Text variant="bodySmall" style={{ color: colors.onSurfaceVariant, marginTop: 4 }}>
              {`Under review since ${shortDateTime(openTicket.createdAt)}. Tap to follow it or add details in Help. A lost item can still be reported below.`}
            </Text>
          </Pressable>
        ) : null}
        <MotiView
          from={{ opacity: 0, translateY: 8 }}
          animate={{ opacity: 1, translateY: 0 }}
          transition={{ type: 'spring', ...springs.standard }}
        >
          {/* Title block */}
          <Text variant="headlineMedium" style={styles.title}>
            Report an Issue
          </Text>
          <Text variant="bodyMedium" style={styles.subtitle}>
            Tell us what went wrong with this trip and we'll make it right.
          </Text>

          {/* Trip summary card: the REAL trip, or nothing. It used to fall
              back to a made-up "Recent Trip · Shared Van" for a private
              Economy ride (run 48448317364 #19). */}
          {dropoff ? (
          <GlassSurface borderRadius={radii['2xl']} intensity="low" style={styles.tripCard}>
            <View style={styles.tripThumb}>
              <Ionicons name="location" size={26} color={colors.primary} />
            </View>
            <View style={{ flex: 1 }}>
              <View style={styles.tripMetaRow}>
                <Text variant="labelCaps" color={colors.primary}>{String(trip?.status ?? 'TRIP').replace(/_/g, ' ')}</Text>
                {tripDate ? <Text style={styles.tripDate}>{tripDate}</Text> : null}
              </View>
              <Text variant="titleSmall" numberOfLines={1} style={{ color: colors.onSurface }}>
                {dropoff}
              </Text>
              {vehicle ? (
              <View style={styles.tripVehicleRow}>
                <Ionicons name="car" size={14} color={colors.outline} />
                <Text variant="bodySmall" color={colors.onSurfaceVariant}>
                  {vehicle}
                </Text>
              </View>
              ) : null}
            </View>
          </GlassSurface>
          ) : null}

          {/* Issue chips */}
          <Text variant="titleSmall" style={styles.sectionTitle}>
            What went wrong?
          </Text>
          <View style={styles.chipWrap}>
            {ISSUE_TYPES.map((issue) => {
              const active = selectedType === issue.label;
              return (
                <Pressable
                  key={issue.label}
                  onPress={() => setSelectedType(issue.label)}
                  style={[styles.chip, active && styles.chipActive]}
                 accessibilityRole="button">
                  <Ionicons
                    name={issue.icon}
                    size={16}
                    color={active ? colors.primary : colors.onSurfaceVariant}
                  />
                  <Text
                    style={[
                      styles.chipText,
                      { color: active ? colors.primary : colors.onSurfaceVariant },
                    ]}
                  >
                    {issue.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {/* Details */}
          <View style={styles.descriptionHeader}>
            <Text variant="titleSmall" style={{ color: colors.onSurface }}>
              Details
            </Text>
            <Text variant="bodySmall" color={isLostItem ? colors.primary : colors.outline}>
              {/* Lost items need a description; the label said Optional and
                  then blocked submit (run 48448317364 #19). */}
              {isLostItem ? 'Required' : 'Optional'}
            </Text>
          </View>
          <View style={styles.textAreaWrap}>
            <TextInput maxFontSizeMultiplier={1.4}
              value={description}
              onChangeText={(t) => setDescription(t.slice(0, MAX_CHARS))}
              placeholder="Describe what happened..."
              placeholderTextColor={colors.outlineVariant}
              multiline
              numberOfLines={5}
              style={styles.textArea}
            />
            <Text style={styles.charCount}>
              {description.length}/{MAX_CHARS}
            </Text>
          </View>
        </MotiView>
      </KeyboardAwareScrollView>

      {/* Fixed bottom CTA — rides the keyboard while the description box is focused */}
      <KeyboardStickyView>
        <View
          style={styles.footer}
          onLayout={(e) => setFooterHeight(Math.round(e.nativeEvent.layout.height))}
        >
          <Button
            label={disputeMutation.isPending ? 'Submitting...' : 'Submit Report'}
            onPress={handleSubmit}
            variant="primary"
            disabled={!selectedType || disputeMutation.isPending}
            icon={<Ionicons name="send" size={18} color={colors.onPrimary} />}
          />
        </View>
      </KeyboardStickyView>
    </SafeAreaView>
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
    iconBtn: {
      width: 40,
      height: 40,
      borderRadius: 20,
      backgroundColor: colors.surfaceContainer,
      alignItems: 'center',
      justifyContent: 'center',
    },
    scroll: {
      paddingHorizontal: spacing['2xl'],
      paddingTop: spacing.sm,
      paddingBottom: spacing['2xl'],
    },
    title: { color: colors.onSurface, marginBottom: spacing.sm },
    subtitle: { color: colors.onSurfaceVariant, marginBottom: spacing['2xl'], maxWidth: '90%' },
    tripCard: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.base,
      padding: spacing.base,
      marginBottom: spacing['2xl'],
    },
    tripThumb: {
      width: 72,
      height: 72,
      borderRadius: radii.lg,
      backgroundColor: colors.surfaceContainerHigh,
      alignItems: 'center',
      justifyContent: 'center',
    },
    tripMetaRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginBottom: 2,
    },
    tripStatus: {
      fontFamily: fonts.semiBold,
      fontSize: 10,
      lineHeight: 14,
      letterSpacing: 0.6,
      color: colors.primary,
    },
    tripDate: {
      fontFamily: fonts.medium,
      fontSize: 10,
      lineHeight: 14,
      letterSpacing: 0.6,
      color: colors.outlineVariant,
    },
    tripVehicleRow: { flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 4 },
    sectionTitle: { color: colors.onSurface, marginBottom: spacing.base },
    chipWrap: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.sm,
      marginBottom: spacing['2xl'],
    },
    chip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.base,
      paddingVertical: spacing.sm + 2,
      borderRadius: radii.full,
      borderWidth: 1,
      borderColor: colors.rimLight,
      backgroundColor: colors.surfaceContainer,
    },
    chipActive: {
      borderColor: colors.primary,
      backgroundColor: withOpacity(colors.primary, 0.1),
    },
    chipText: {
      fontFamily: fonts.medium,
      fontSize: fontSizes.bodySmall,
      lineHeight: Math.round(fontSizes.bodySmall * 1.4),
    },
    descriptionHeader: {
      flexDirection: 'row',
      alignItems: 'flex-end',
      justifyContent: 'space-between',
      marginBottom: spacing.base,
    },
    textAreaWrap: {
      position: 'relative',
      backgroundColor: colors.surfaceInput,
      borderRadius: radii.lg,
      borderWidth: 1,
      borderColor: colors.rimLight,
      overflow: 'hidden',
    },
    textArea: {
      color: colors.onSurface,
      fontFamily: fonts.regular,
      fontSize: fontSizes.bodyMedium,
      lineHeight: Math.round(fontSizes.bodyMedium * 1.4),
      padding: spacing.base,
      paddingBottom: spacing['2xl'],
      textAlignVertical: 'top',
      minHeight: 140,
    },
    charCount: {
      position: 'absolute',
      bottom: spacing.sm,
      right: spacing.base,
      fontFamily: fonts.medium,
      fontSize: 10,
      lineHeight: 14,
      letterSpacing: 0.6,
      color: colors.outline,
    },
    // In flow: absolute gave the sticky parent zero height, and Android drops
    // a button outside its parent from the accessibility tree (run 49844802711).
    footer: {
      paddingHorizontal: spacing['2xl'],
      paddingTop: spacing.base,
      paddingBottom: spacing['2xl'],
      backgroundColor: colors.backgroundDeep,
      borderTopWidth: 1,
      borderTopColor: colors.rimLightSubtle,
    },
    successContainer: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: spacing['2xl'],
    },
    successIcon: {
      width: 100,
      height: 100,
      borderRadius: 50,
      alignItems: 'center',
      justifyContent: 'center',
    },
  });
