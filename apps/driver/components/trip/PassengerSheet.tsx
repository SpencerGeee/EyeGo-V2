import React, { useMemo, useState } from 'react';
import { View, StyleSheet, Modal, Linking, TextInput } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import Animated, { FadeIn, FadeInDown, FadeOut, useReducedMotion } from 'react-native-reanimated';
import { fonts, fontSizes, spacing, radii } from '@eyego/config';
import { Text, Pressable, Avatar, GlassSurface } from '@eyego/ui';
import { formatGhs } from '@eyego/utils';
import { useColors, type DriverColors } from '../../utils/useColors';
import { RiderAsks } from '../RiderAsks';
import { useTripCall } from '../../hooks/useTripCall';

/**
 * ── THE PASSENGER, AS A DESIGNED SURFACE ─────────────────────────────────────
 *
 * REDESIGN ("on the manage page, the way the modal that's shown when you tap on
 * the seat is designed, it's very basic").
 *
 * It was basic because it was not designed at all: tapping a seat called
 * `Alert.alert()` with six lines of text joined by newlines and up to five
 * stacked OS buttons. That is the system's error dialog being used as a
 * passenger record. It cannot show an avatar, it cannot show money as money, it
 * gives "Call" and "Mark No-Show" identical weight, and on Android it renders in
 * Material's own colours in the middle of an app that has none of them.
 *
 * ── WHAT THE DRIVER IS ACTUALLY DOING ───────────────────────────────────────
 * Standing at a kerb, holding a phone, looking for one person in a crowd, at
 * night. So the sheet is built in that order of need:
 *
 *   IDENTITY   The face and the name, at the top, at size — this is the thing
 *              being matched against a human being. A guest booking names the
 *              traveller AND the booker, because they are two different people
 *              and the driver may need either.
 *   STATE      Three facts, as a row of chips, not a paragraph: the seat, the
 *              money, and whether they are aboard. Each is scannable alone.
 *   ACTIONS    Reach them first (call, message — the things done BEFORE a
 *              decision), then the decision itself, then the destructive one,
 *              separated and in the error colour, because "Mark No-Show" costs
 *              the passenger their ride and cannot be undone from here.
 */

export interface PassengerSheetData {
  bookingId: string | null;
  name: string;
  /** The account that booked, when that is not the traveller. */
  bookedBy?: string | null;
  /** Who is paying for this seat, when somebody else is. */
  coveredBy?: string | null;
  phone?: string | null;
  /** Masked calling: no number to show, and the call still works. */
  callable?: boolean;
  photo?: string | null;
  seatNumber?: number | null;
  /** How many seats this one booking occupies. */
  seatsHeld?: number;
  farePesewas?: number | null;
  paymentMethod?: string | null;
  paymentStatus?: string | null;
  boarded?: boolean;
  noShow?: boolean;
  /** Seat is only held, not paid for. */
  held?: boolean;
  /** Rider has verification on — a code will be asked for. */
  needsPin?: boolean;
  /** Cash already recorded for this passenger (change was settled once). */
  cashRecorded?: boolean;
  /** What they asked of the driver — see RiderAsks. */
  pickupNote?: string | null;
  ridePrefs?: string[];
}

export interface PassengerSheetProps {
  passenger: PassengerSheetData | null;
  /** The trip, so a call can be bridged through EyeGo's number (useTripCall). */
  tripId?: string;
  onClose: () => void;
  onMessage?: (p: PassengerSheetData) => void;
  onBoard?: (p: PassengerSheetData) => void;
  onNoShow?: (p: PassengerSheetData) => void;
  /** Cash handed over; resolves once recorded. Over the fare → their wallet. */
  onCashReceived?: (p: PassengerSheetData, amountPesewas: number) => Promise<void>;
}

export function PassengerSheet({
  passenger,
  onClose,
  onMessage,
  onBoard,
  onNoShow,
  onCashReceived,
  tripId,
}: PassengerSheetProps) {
  const colors = useColors();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const insets = useSafeAreaInsets();
  const reduced = useReducedMotion();
  // "No change?" — the cedis handed over, as typed. Hooks before the early return.
  const [cashText, setCashText] = useState<string | null>(null);
  const [cashBusy, setCashBusy] = useState(false);
  const tripCall = useTripCall();

  if (!passenger) return null;
  const p = passenger;
  const paid = String(p.paymentStatus ?? '').toUpperCase() === 'PAID';

  const call = () => {
    if (!p.phone && !p.callable) return;
    void Haptics.selectionAsync().catch(() => {});
    void tripCall({ tripId, bookingId: p.bookingId, phone: p.phone, name: p.name });
  };

  return (
    <Modal visible transparent animationType="none" statusBarTranslucent onRequestClose={onClose}>
      <Animated.View
        entering={reduced ? undefined : FadeIn.duration(160)}
        exiting={reduced ? undefined : FadeOut.duration(120)}
        style={styles.backdrop}
      >
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityLabel="Close" />
      </Animated.View>

      <View style={styles.dock} pointerEvents="box-none">
        <Animated.View
          // Enters from below because that is where it came from — the sheet is
          // a continuation of the row that was tapped, not a new context.
          entering={reduced ? undefined : FadeInDown.springify().damping(18).mass(0.7)}
          style={[styles.sheet, { paddingBottom: insets.bottom + spacing.lg }]}
        >
          <GlassSurface style={StyleSheet.absoluteFill} borderRadius={radii['3xl']} intensity="high" />
          <View style={styles.grabber} />

          {/* ── IDENTITY ── */}
          <View style={styles.head}>
            <Avatar uri={p.photo ?? undefined} name={p.name} size={52} />
            <View style={{ flex: 1 }}>
              <Text style={styles.name} numberOfLines={1}>
                {p.name}
              </Text>
              {p.bookedBy ? (
                <Text style={styles.sub} numberOfLines={1}>
                  Travelling as a guest · booked by {p.bookedBy}
                </Text>
              ) : p.coveredBy ? (
                <Text style={styles.sub} numberOfLines={1}>
                  Seat covered by {p.coveredBy}
                </Text>
              ) : p.phone ? (
                // Never the rider's number in clear: the call button still dials
                // it, the screen shows only the last two digits (run 48542700642 #15).
                <Text style={styles.sub} numberOfLines={1}>
                  {`Phone ending ${String(p.phone).replace(/\D/g, '').slice(-2)} · tap Call`}
                </Text>
              ) : (
                <Text style={styles.sub} numberOfLines={1}>
                  {p.callable ? 'Calls go through EyeGo — numbers stay private' : 'No phone number on this booking'}
                </Text>
              )}
            </View>
            <Pressable
              onPress={onClose}
              style={styles.close}
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel="Close"
            >
              <Ionicons name="close" size={18} color={colors.onSurfaceVariant} />
            </Pressable>
          </View>

          {/* ── STATE — three chips, each readable on its own ── */}
          <View style={styles.chips}>
            <Chip
              icon="grid-outline"
              label={
                p.seatNumber != null
                  ? p.seatsHeld && p.seatsHeld > 1
                    ? `Seat ${p.seatNumber} +${p.seatsHeld - 1}`
                    : `Seat ${p.seatNumber}`
                  : 'No seat'
              }
              tone={colors.onSurfaceVariant}
              styles={styles}
            />
            <Chip
              icon={paid ? 'checkmark-circle-outline' : 'cash-outline'}
              label={
                p.farePesewas != null
                  ? paid
                    ? `${formatGhs(p.farePesewas)} paid`
                    : `${formatGhs(p.farePesewas)} due`
                  : paid
                    ? 'Paid'
                    : 'Unpaid'
              }
              tone={paid ? colors.primary : colors.statusWarning}
              styles={styles}
            />
            <Chip
              icon={p.noShow ? 'close-circle-outline' : p.boarded ? 'person-outline' : 'time-outline'}
              label={p.noShow ? 'No show' : p.boarded ? 'Aboard' : p.held ? 'Seat held' : 'Waiting'}
              tone={p.noShow ? colors.error : p.boarded ? colors.primary : colors.onSurfaceVariant}
              styles={styles}
            />
          </View>

          <RiderAsks note={p.pickupNote} prefs={p.ridePrefs} />

          {p.needsPin && !p.boarded ? (
            <View style={styles.pinNote}>
              <Ionicons name="shield-checkmark-outline" size={14} color={colors.primary} />
              <Text style={styles.pinNoteText}>
                Ride verification is on — they will read you a 4-digit code.
              </Text>
            </View>
          ) : null}

          {/* ── REACH THEM ── */}
          <View style={styles.reachRow}>
            <Pressable
              onPress={call}
              disabled={!p.phone && !p.callable}
              style={[styles.reachBtn, !p.phone && !p.callable && { opacity: 0.4 }]}
              accessibilityRole="button"
              accessibilityLabel={`Call ${p.name}`}
            >
              <Ionicons name="call-outline" size={17} color={colors.onSurface} />
              <Text style={styles.reachText}>Call</Text>
            </Pressable>
            <Pressable
              onPress={() => onMessage?.(p)}
              disabled={!onMessage}
              style={styles.reachBtn}
              accessibilityRole="button"
              accessibilityLabel={`Message ${p.name}`}
            >
              <Ionicons name="chatbubble-outline" size={17} color={colors.onSurface} />
              <Text style={styles.reachText}>Message</Text>
            </Pressable>
          </View>

          {/* ── NO CHANGE? ── a boarded cash rider overpaid; the extra goes to their wallet. */}
          {onCashReceived && p.boarded && !p.cashRecorded && String(p.paymentMethod ?? '').toUpperCase() === 'CASH' ? (
            cashText == null ? (
              <Pressable
                onPress={() => setCashText('')}
                style={styles.reachBtn}
                accessibilityRole="button"
                accessibilityLabel="No change? Send the change to their wallet"
              >
                <Ionicons name="wallet-outline" size={17} color={colors.onSurface} />
                <Text style={styles.reachText}>No change? Send it to their wallet</Text>
              </Pressable>
            ) : (
              (() => {
                const pesewas = Math.round(parseFloat(cashText.replace(',', '.')) * 100);
                const change = Number.isFinite(pesewas) && p.farePesewas != null ? pesewas - p.farePesewas : null;
                return (
                  <View style={{ gap: spacing.sm }}>
                    <Text style={styles.sub}>Cash received (GH₵)</Text>
                    <TextInput
                      value={cashText}
                      onChangeText={(t) => setCashText(t.replace(/[^\d.,]/g, '').slice(0, 7))}
                      keyboardType="decimal-pad"
                      autoFocus
                      placeholder={p.farePesewas != null ? (p.farePesewas / 100).toFixed(2) : '0.00'}
                      placeholderTextColor={colors.onSurfaceVariant}
                      maxFontSizeMultiplier={1.4}
                      style={styles.cashInput}
                      accessibilityLabel="Cash received in cedis"
                    />
                    <Text style={styles.sub}>
                      {change == null
                        ? 'Enter what they handed you.'
                        : change < 0
                          ? `That’s less than the fare (${formatGhs(p.farePesewas ?? 0)}).`
                          : change === 0
                            ? 'Exact fare — no change.'
                            : `${formatGhs(change)} goes to their EyeGo wallet and comes off yours.`}
                    </Text>
                    <Pressable
                      disabled={cashBusy || change == null || change < 0}
                      onPress={async () => {
                        setCashBusy(true);
                        try {
                          await onCashReceived(p, pesewas);
                          setCashText(null);
                        } finally {
                          setCashBusy(false);
                        }
                      }}
                      style={[styles.primary, (cashBusy || change == null || change < 0) && { opacity: 0.5 }]}
                      accessibilityRole="button"
                      accessibilityLabel="Confirm cash received"
                    >
                      <Text style={styles.primaryText}>{cashBusy ? 'Saving…' : 'Confirm cash'}</Text>
                    </Pressable>
                  </View>
                );
              })()
            )
          ) : null}

          {/* ── THE DECISION ── */}
          {!p.boarded && !p.noShow && onBoard ? (
            <Pressable
              onPress={() => onBoard(p)}
              style={styles.primary}
              accessibilityRole="button"
              accessibilityLabel={`Mark ${p.name} boarded`}
            >
              <Ionicons name="checkmark" size={18} color={colors.onPrimary ?? '#0A0D14'} />
              <Text style={styles.primaryText}>Mark boarded</Text>
            </Pressable>
          ) : null}

          {/*
            Separated by a rule and coloured as an error, because it is the one
            action here that takes something away from somebody and cannot be
            undone from this side. In the Alert it was a button in the same
            stack as "Call".
          */}
          {!p.boarded && !p.noShow && onNoShow ? (
            <>
              <View style={styles.rule} />
              <Pressable
                onPress={() => onNoShow(p)}
                style={styles.danger}
                accessibilityRole="button"
                accessibilityLabel={`Mark ${p.name} as a no-show`}
              >
                <Ionicons name="person-remove-outline" size={16} color={colors.error} />
                <Text style={[styles.dangerText, { color: colors.error }]}>
                  Mark no-show &amp; free the seat
                </Text>
              </Pressable>
            </>
          ) : null}
        </Animated.View>
      </View>
    </Modal>
  );
}

function Chip({
  icon,
  label,
  tone,
  styles,
}: {
  icon: keyof typeof Ionicons.glyphMap;
  label: string;
  tone: string;
  styles: ReturnType<typeof makeStyles>;
}) {
  return (
    <View style={[styles.chip, { borderColor: `${tone}55`, backgroundColor: `${tone}14` }]}>
      <Ionicons name={icon} size={13} color={tone} />
      <Text style={[styles.chipText, { color: tone }]} numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
}

const makeStyles = (colors: DriverColors) =>
  StyleSheet.create({
    backdrop: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(0,0,0,0.58)' },
    dock: { flex: 1, justifyContent: 'flex-end' },
    sheet: {
      marginHorizontal: spacing.sm,
      marginBottom: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.md,
      borderRadius: radii['3xl'],
      borderWidth: 1,
      borderColor: colors.rimLight,
      backgroundColor: colors.surfaceContainerHigh,
      overflow: 'hidden',
      gap: spacing.base,
    },
    grabber: {
      alignSelf: 'center',
      width: 40,
      height: 4,
      borderRadius: 2,
      backgroundColor: colors.outline,
      marginBottom: spacing.sm,
    },

    head: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
    name: {
      fontFamily: fonts.semiBold,
      fontSize: fontSizes.titleMedium,
      color: colors.onSurface,
    },
    sub: {
      fontFamily: fonts.regular,
      fontSize: fontSizes.bodySmall,
      color: colors.onSurfaceVariant,
      marginTop: 2,
    },
    close: {
      width: 32,
      height: 32,
      borderRadius: 16,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.surfaceContainer,
    },

    chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
    chip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      paddingHorizontal: spacing.md,
      paddingVertical: 6,
      borderRadius: radii.full,
      borderWidth: 1,
    },
    chipText: {
      fontFamily: fonts.semiBold,
      fontSize: fontSizes.caption,
      fontVariant: ['tabular-nums'],
    },

    pinNote: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      padding: spacing.md,
      borderRadius: radii.lg,
      backgroundColor: `${colors.primary}12`,
      borderWidth: 1,
      borderColor: `${colors.primary}33`,
    },
    pinNoteText: {
      flex: 1,
      fontFamily: fonts.regular,
      fontSize: fontSizes.bodySmall,
      color: colors.onSurface,
      lineHeight: 18,
    },

    reachRow: { flexDirection: 'row', gap: spacing.sm },
    reachBtn: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.sm,
      minHeight: 46,
      borderRadius: radii.lg,
      backgroundColor: colors.surfaceContainer,
      borderWidth: 1,
      borderColor: colors.outlineVariant,
    },
    reachText: {
      fontFamily: fonts.medium,
      fontSize: fontSizes.bodyMedium,
      color: colors.onSurface,
    },

    primary: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.sm,
      minHeight: 52,
      borderRadius: radii.full,
      backgroundColor: colors.primary,
    },
    primaryText: {
      fontFamily: fonts.semiBold,
      fontSize: fontSizes.bodyLarge,
      color: colors.onPrimary ?? '#0A0D14',
    },

    cashInput: {
      minHeight: 52,
      borderRadius: radii.lg,
      borderWidth: 1,
      borderColor: colors.outlineVariant,
      backgroundColor: colors.surfaceContainer,
      paddingHorizontal: spacing.md,
      fontFamily: fonts.semiBold,
      fontSize: fontSizes.titleMedium,
      color: colors.onSurface,
      fontVariant: ['tabular-nums'],
    },
    rule: { height: 1, backgroundColor: colors.outlineVariant, marginTop: spacing.xs },
    danger: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.sm,
      minHeight: 46,
    },
    dangerText: {
      fontFamily: fonts.medium,
      fontSize: fontSizes.bodyMedium,
    },
  });
