import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  View,
  StyleSheet,
  ScrollView,
  Switch,
  Linking,
  Alert,
  Platform,
  AppState,
  useWindowDimensions,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { hasCoords } from '@eyego/utils';
import { safetyShareMessage } from '../../../utils/safety';
import { offlineQueue } from '../../../utils/offlineQueue';
import { useLocalSearchParams, useRouter } from 'expo-router';
// `Pressable` from @eyego/ui, never react-native — NativeWind's interop runtime
// drops the `({ pressed }) => style` function form on RN's Pressable, which
// silently deletes the whole style. See components/trip/stages/SearchStage.tsx.
import { MotiView, Pressable, goDeeper, goBack, notify, callNumber, messageNumber } from '@eyego/ui';
import { Ionicons } from '@expo/vector-icons';
import * as KeepAwake from 'expo-keep-awake';
import * as Location from 'expo-location';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { apiClient, userApi, socketEvents, connectSocket, disconnectSocket } from '@eyego/api';
import { useQuery } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { useAuthStore } from '../../../stores/auth.store';
import { useShallow } from 'zustand/react/shallow';
import { useRideStore } from '../../../stores/ride.store';
import { useTripStore } from '../../../stores/trip.store';
import { fonts, fontSizes, spacing, radii, withOpacity, springs } from '@eyego/config';
import { useColors, Colors } from '../../../utils/useColors';
import { usePlatformConfig } from '../../../hooks/usePlatformConfig';
import { Text } from '@eyego/ui';
import { currentPosition } from '../../../utils/position';

export default function SOSScreen() {
  const colors = useColors();
  // One number for both apps, editable in the console without a release. The
  // hook falls back to Ghana's unified line, so this is never empty even before
  // the first config fetch answers.
  const { emergencyNumber } = usePlatformConfig();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  // 667 pt = iPhone SE / 8. Below ~700 pt the stacked emergency bar hides the list.
  const compactBar = useWindowDimensions().height < 700;
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const { user } = useAuthStore();
  const { driverLocation } = useRideStore(useShallow((s) => ({ driverLocation: s.driverLocation })));

  const [alertSent, setAlertSent] = useState(false);
  /** The server did not answer: the alert is queued, and the screen must not claim it arrived. */
  const [alertQueued, setAlertQueued] = useState(false);
  // Who the SERVER texted: the contacts saved when the alert went out. A contact
  // added afterwards was never texted (run 48542700642 #21).
  const [textedContacts, setTextedContacts] = useState<{ phone?: string; name?: string }[]>([]);
  const [markedSafe, setMarkedSafe] = useState(false);
  const [markingSafe, setMarkingSafe] = useState(false);
  /** Recorded for the safety team, not a cancel: see markSafe on the server. */
  const markSafe = async () => {
    setMarkingSafe(true);
    try {
      await apiClient.post(`/trips/${id}/emergency/safe`);
      setMarkedSafe(true);
      // Re-arm: a new emergency on the same trip must be reportable (run 48767984711 #2).
      setAlertSent(false);
      alertSentRef.current = false;
    } catch (err: any) {
      notify("Couldn't reach the safety team", err?.response?.data?.message ?? 'Please try again, or call them.');
    } finally {
      setMarkingSafe(false);
    }
  };
  /**
   * Same fact as `alertSent`, readable from inside the streaming interval.
   *
   * The interval is created once, in a mount effect, so it closes over the
   * INITIAL `false` forever. A ref is what lets it see the flip without
   * re-arming the location watcher every time the screen re-renders.
   */
  const alertSentRef = useRef(false);
  const [loading, setLoading] = useState(false);
  const [passengerLocation, setPassengerLocation] = useState<Location.LocationObject | null>(null);
  // Same defaults as Settings > Safety (shareTrip/rideCheck ON): an unsaved
  // setting read as OFF here while Settings showed ON (run 45973299381 #24).
  const [shareTripStatus, setShareTripStatus] = useState(true);
  const [rideCheckActive, setRideCheckActive] = useState(true);
  const [nightSafetyActive, setNightSafetyActive] = useState(false);
  const rideCheckAnsweredRef = useRef(true);
  const rideCheckEscalateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // JS timers are throttled/frozen while backgrounded (especially iOS), so a
  // plain setTimeout can silently never fire — exactly the distraction/coercion
  // scenario this escalation exists to catch. Track the real deadline and
  // re-check it on foreground resume as a backstop.
  const rideCheckDeadlineRef = useRef<number | null>(null);

  // Initialize RideCheck from the rider's actually-saved preference (profile/safety.tsx)
  // instead of always defaulting off — previously this reset to off on every mount
  // regardless of what the rider had saved, so the persisted setting was functionally
  // inert.
  useEffect(() => {
    userApi.getSafetySettings()
      .then((res: any) => {
        const settings = res?.data?.data?.settings;
        if (typeof settings?.rideCheck === 'boolean') setRideCheckActive(settings.rideCheck);
        if (typeof settings?.shareTrip === 'boolean') setShareTripStatus(settings.shareTrip);
        if (typeof settings?.nightSafety === 'boolean') setNightSafetyActive(settings.nightSafety);
      })
      .catch(async () => {
        // Server unreachable — fall back to the safety screen's local cache so
        // saved protections don't silently arrive switched OFF during an
        // active trip (the worst possible moment for them to be off).
        try {
          const raw = await AsyncStorage.getItem('eyego_safety_settings');
          if (raw) {
            const cached = JSON.parse(raw);
            if (typeof cached?.rideCheck === 'boolean') setRideCheckActive(cached.rideCheck);
            if (typeof cached?.shareTrip === 'boolean') setShareTripStatus(cached.shareTrip);
            if (typeof cached?.nightSafety === 'boolean') setNightSafetyActive(cached.nightSafety);
          }
        } catch {
          // no cache either — defaults stay off, switches remain visible
        }
      });
  }, []);
  // The queued alert went out: say so.
  useEffect(() => {
    if (!alertQueued) return;
    return offlineQueue.onSent((action) => {
      if (action.type !== 'SOS' || action.data?.tripId !== id) return;
      setAlertQueued(false);
      setAlertSent(true);
    });
  }, [alertQueued, id]);

  // Ref keeps the latest location for the stream interval (avoids stale closure over `initial`)
  const locationRef = useRef<Location.LocationObject | null>(null);

  // Emergency contact: read from the synced EmergencyContact[] relation (what the
  // emergency-contacts screen now writes). Falls back to the legacy singular
  // user.emergencyContact for older accounts. Previously SOS only read the legacy
  // field, so contacts saved via the new screen never reached SOS.
  const { data: emergencyContacts } = useQuery({
    queryKey: ['user', 'emergency-contacts'],
    queryFn: () => userApi.getEmergencyContacts(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    select: (r: any) => r.data?.data?.contacts ?? r.data?.data ?? [],
    staleTime: 60_000,
  });
  const contactsList: { phone?: string; name?: string }[] = Array.isArray(emergencyContacts)
    ? emergencyContacts
    : [];
  const emergencyContact: { phone?: string; name?: string } | undefined =
    contactsList.length > 0
      ? contactsList[0]
      : (user as { emergencyContact?: { phone?: string; name?: string } })?.emergencyContact;

  KeepAwake.useKeepAwake();

  // Active Location Tracking on Mount — stream to backend via socket
  useEffect(() => {
    let locationWatcher: Location.LocationSubscription | null = null;
    let streamInterval: ReturnType<typeof setInterval> | null = null;

    async function startTracking() {
      try {
        const { status } = await Location.requestForegroundPermissionsAsync();
        if (status !== 'granted') {
          // On the SOS screen a silent console.warn is not enough — the rider
          // needs to know alerts will go out without their live position.
          Alert.alert(
            'Location Is Off',
            "Without location access, SOS alerts can't include your live position — responders will only see the driver's last reported location. You can still trigger SOS.",
            [
              { text: 'Not Now', style: 'cancel' },
              { text: 'Open Settings', onPress: () => { Linking.openSettings().catch(() => {}); } },
            ]
          );
          return;
        }

        // Get initial position quickly
        const initial = await currentPosition();
        setPassengerLocation(initial);
        locationRef.current = initial;

        // Request background location on iOS so tracking continues when app is backgrounded
        if (Platform.OS === 'ios') {
          const { status: bgStatus } = await Location.requestBackgroundPermissionsAsync();
          if (bgStatus !== 'granted') {
            console.warn('[SOS] Background location denied — streaming may pause when app is backgrounded.');
          }
        }

        // Start watching for real-time fine position changes
        locationWatcher = await Location.watchPositionAsync(
          {
            accuracy: Location.Accuracy.High,
            timeInterval: 3000,
            distanceInterval: 5,
          },
          (newLocation) => {
            setPassengerLocation(newLocation);
            locationRef.current = newLocation;
          }
        );

        /**
         * Stream location to the backend every 10 seconds for safety monitoring.
         *
         * `locationRef.current` rather than the captured `initial`, so the
         * interval always sends the latest coords — and `alertSentRef`, so it
         * sends NOTHING until an SOS has actually been raised. Reading the page
         * used to open this stream immediately, and the server turned each frame
         * into an SOS incident (see the `safety:location` handler): opening the
         * safety screen alerted the admin console, and kept alerting it. Watching
         * position from mount is still right — the fix is that watching is local
         * until the rider presses the button.
         */
        connectSocket();
        streamInterval = setInterval(() => {
          const loc = locationRef.current;
          if (loc && id && alertSentRef.current) {
            socketEvents.sendSafetyLocation?.({
              tripId: id,
              latitude: loc.coords.latitude,
              longitude: loc.coords.longitude,
            });
          }
        }, 10000);
      } catch (err) {
        console.error('[SOS] Geolocation error:', err);
      }
    }

    startTracking();

    return () => {
      if (locationWatcher) {
        locationWatcher.remove();
      }
      if (streamInterval) {
        clearInterval(streamInterval);
      }
      disconnectSocket();
    };
  }, [id]);

  // Use user's active fine location if available, otherwise fallback to driver's coordinate
  const currentCoords = passengerLocation?.coords
    ? { latitude: passengerLocation.coords.latitude, longitude: passengerLocation.coords.longitude }
    : driverLocation
    ? { latitude: driverLocation.latitude, longitude: driverLocation.longitude }
    : null;

  const coordsString = currentCoords
    ? `${currentCoords.latitude.toFixed(5)}, ${currentCoords.longitude.toFixed(5)}`
    : 'Location unavailable';

  /**
   * The public tracking id for this trip, for the link a contact opens.
   *
   * `/track/:shortId` needs the trip's SHORT id, not the cuid in the route
   * param. It comes off the live trip snapshot — the same field the trip
   * surface's Share button reads (see components/trip/stages/TrackingStage.tsx)
   * — so the two paths cannot send different links for one ride.
   */
  const tripShortId = useTripStore((s) => s.snapshot?.shortId ?? null);

  const handleSOSPress = async () => {
    if (alertSent || loading) return;
    // Heavy vibration — confirms the SOS was triggered
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    try {
      setLoading(true);

      const sosData = {
        tripId: id,
        latitude: currentCoords?.latitude,
        longitude: currentCoords?.longitude,
        passengerPhone: user?.phone,
        timestamp: new Date().toISOString(),
        // Send emergency contact info so backend can SMS them
        emergencyContactName: emergencyContact?.name ?? undefined,
        emergencyContactPhone: emergencyContact?.phone ?? undefined,
      };

      // With or without a position: an SOS with no GPS fix used to be dropped
      // here while the screen said "Alert dispatched".
      let delivered = true;
      if (id) {
        await apiClient.post(`/trips/${id}/emergency`, sosData).catch(async (err) => {
          delivered = false;
          // Log warning but allow SMS fallbacks to execute
          console.warn('[SOS] Backend notification failed, executing local fail-safe protocols.', err);

          // Enqueue critical action for background/offline sync! Once: pressing
          // again tries the network again, not a second queued alert.
          if (!alertQueued) try {
            await offlineQueue.enqueue('SOS', `/trips/${id}/emergency`, 'POST', sosData);
          } catch (queueErr) {
            console.error('[SOS] Failed to enqueue offline sync:', queueErr);
          }
        });
      }

      setTextedContacts(delivered ? contactsList : []);
      setAlertSent(delivered);
      setAlertQueued(!delivered);
      setMarkedSafe(false);
      // Opens the location trail: from here the 10 s stream is a real incident
      // being followed, not a rider reading the page.
      alertSentRef.current = true;

      // Open the SMS composer to the emergency contact. The backend already
      // SMSes them server-side via /trips/:id/emergency, so this is a direct
      // personal follow-up — NOT the only delivery path. Deliberately no
      // simultaneous tel: here: firing tel: right after sms: cancels the
      // composer before the rider can send.
      if (emergencyContact?.phone) {
        /**
         * The link a frightened contact opens. It has to be exact AND readable:
         * a bare `?q=lat,lng` drops them on a nameless pin, and a name alone is
         * unactionable — so `shareLocationText` sends both, the place name on
         * one line and the exact map link on the next. `0,0` is no longer a
         * possible fallback either; the Gulf of Guinea is not a location to send
         * anyone to in an emergency.
         */
        /**
         * The link a frightened contact opens. It has to be exact AND readable,
         * and it has to keep updating — a still pin tells them where the rider
         * WAS. `safetyShareMessage` sends the live tracking page plus the
         * current position reverse-geocoded to a street address; see
         * utils/safety.ts for why the coordinates alone were the bug.
         *
         * Awaited rather than fired: the geocode is one cached round trip, and
         * the SMS composer opening a beat later with a real address beats it
         * opening instantly with a pair of numbers.
         */
        const body = await safetyShareMessage({
          riderName: user?.name ?? 'An EyeGo rider',
          shortId: tripShortId,
          latitude: hasCoords(currentCoords as any) ? currentCoords!.latitude : null,
          longitude: hasCoords(currentCoords as any) ? currentCoords!.longitude : null,
          urgent: true,
        });
        // A composer that refuses to open used to be swallowed here, so the
        // rider believed their emergency contact had been messaged when nothing
        // had been sent. `messageNumber` surfaces that and shows the number.
        void messageNumber(emergencyContact.phone, body, { label: 'your emergency contact' });
      }
    } catch (err) {
      notify(null, 'Could not send alert. Please call emergency services directly.');
    } finally {
      setLoading(false);
    }
  };

  /**
   * The foreground backstop for the auto-escalation timer — DELETED, along with
   * the thing it was backing up.
   *
   * It existed because a JS timer can be frozen while the app is backgrounded
   * and never fire, so it re-checked the deadline on resume and escalated
   * immediately if it had passed. That made it the WORST of the auto-fire
   * paths: a rider who put the phone in their pocket through a check-in and
   * took it out ten minutes later raised an emergency the instant they looked
   * at the screen. See the RideCheck handler above for the rule.
   *
   * The refs it read are kept — they still guard against a duplicate prompt —
   * but nothing anywhere calls `handleSOSPress` except the button.
   */

  // RideCheck: monitor route deviations via socket.
  // The backend emits 'safety:check' { tripId, reason, timestamp } (driver.socket.js
  // emitSafetyCheck) — NOT 'safety:ride_check_alert', which nothing ever emits. We
  // listen to onSafetyCheck and derive a human message from the reason code.
  useEffect(() => {
    if (rideCheckActive && id) {
      connectSocket();
      const unsub = socketEvents.onSafetyCheck?.((data) => {
        // Only react to the current trip's safety checks.
        if (data?.tripId && data.tripId !== id) return;
        const reason = (data?.reason ?? '').toString().toLowerCase();
        const message =
          reason.includes('route') ? 'Your trip has deviated from the expected route. Are you safe?'
          : reason.includes('stop') ? 'Your driver has been stopped for a while. Is everything okay?'
          : 'A safety check was triggered on your trip. Are you safe?';

        /**
         * ── AN SOS IS SENT BY A PERSON, NEVER BY A TIMER ──────────────────
         *
         * "Make sure that the only time an SOS is sent to admin is when the
         * user explicitly presses the Send SOS to EyeGo button. Nothing else."
         *
         * This used to arm a 45-second timer and fire `handleSOSPress()` — a
         * real alert to the EyeGo safety console, an SMS to the rider's
         * contacts, the lot — if the rider did not tap anything. A rider whose
         * phone was in a bag, or who simply put it down, raised a live
         * emergency they never declared. False alarms are not a neutral cost
         * in a safety system: they are what teaches an operator to discount
         * the next one.
         *
         * The check itself is worth keeping and is unchanged in every other
         * respect: the prompt still appears, and "Trigger SOS" is still one tap
         * away inside it. What is gone is the machine deciding for them.
         */
        rideCheckAnsweredRef.current = true;
        rideCheckDeadlineRef.current = null;
        if (rideCheckEscalateTimerRef.current) clearTimeout(rideCheckEscalateTimerRef.current);

        Alert.alert(
          'RideCheck Alert',
          `${message}\n\nNothing is sent to EyeGo unless you ask for it.`,
          [
            { text: "I'm safe", style: 'default' },
            { text: 'Send SOS to EyeGo', style: 'destructive', onPress: () => handleSOSPress() },
          ],
          { cancelable: true },
        );
      });
      return () => { unsub?.(); };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    // handleSOSPress is a plain async function — adding it would cause infinite re-runs
  }, [rideCheckActive, id]);

  // Night Safety Check: periodic "are you OK?" prompt during night trips
  // (10pm-5am), independent of the backend-driven RideCheck event above.
  // Reuses the same answered/deadline/escalate refs — only one check-in can
  // realistically be pending at a time.
  useEffect(() => {
    if (!nightSafetyActive || !id) return;
    const NIGHT_CHECK_INTERVAL_MS = 15 * 60 * 1000;
    const RESPONSE_WINDOW_MS = 60_000;
    const isNightHour = () => {
      const h = new Date().getHours();
      return h >= 22 || h < 5;
    };
    const fireCheckIn = () => {
      if (!isNightHour()) return;
      // Same rule as the RideCheck above: prompt, never escalate. See the note
      // there for why a timer must not be able to raise a live emergency.
      rideCheckAnsweredRef.current = true;
      rideCheckDeadlineRef.current = null;
      if (rideCheckEscalateTimerRef.current) clearTimeout(rideCheckEscalateTimerRef.current);

      Alert.alert(
        'Night Safety Check',
        'Just checking in on your night trip. Everything OK?\n\nNothing is sent to EyeGo unless you ask for it.',
        [
          { text: "I'm OK", style: 'default' },
          { text: 'Send SOS to EyeGo', style: 'destructive', onPress: () => handleSOSPress() },
        ],
        { cancelable: true },
      );
    };
    const interval = setInterval(fireCheckIn, NIGHT_CHECK_INTERVAL_MS);
    return () => clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nightSafetyActive, id]);

  /**
   * CALLING 112 AND ALERTING EYEGO ARE TWO DECISIONS.
   *
   * This used to do both off one tap: `handleSOSPress()` — a live alert to the
   * EyeGo safety console — and then the dialler. That is a second path to an
   * SOS the rider did not ask for, which is exactly what item 15 rules out, and
   * it is the wrong default besides: a rider ringing the emergency services
   * directly is choosing the fastest route to actual help, not asking a ride
   * company to file a report.
   *
   * So the button does what it says on it, and offers the other thing as its
   * own choice. Both are still one tap away; neither happens by implication.
   */
  const confirmEmergencyCall = () => {
    Alert.alert(
      'Emergency Call',
      `This places a call to the emergency services on ${emergencyNumber}. Nothing is sent to EyeGo unless you also choose to.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: `Call ${emergencyNumber} only`,
          onPress: () => {
            // `callNumber` never rejects; a dialler that will not open surfaces
            // a persistent notice carrying the digits. See packages/ui/src/safety/dial.ts.
            void callNumber(emergencyNumber, { label: 'the emergency services' });
          },
        },
        {
          text: 'Call + alert EyeGo',
          style: 'destructive',
          onPress: () => {
            handleSOSPress();
            void callNumber(emergencyNumber, { label: 'the emergency services' });
          },
        },
      ]
    );
  };

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'bottom']}>
      {/* Header */}
      <View style={styles.header}>
        <Pressable onPress={() => goBack()} style={styles.backBtn} hitSlop={8} accessibilityRole="button" accessibilityLabel="Go back">
          <Ionicons name="arrow-back" size={20} color={colors.onSurface} />
        </Pressable>
        <Text style={styles.headerTitle}>Safety</Text>
        <View style={{ width: 44 }} />
      </View>

      {/* The emergency bar sits BELOW the scroll in normal flow, not absolutely
          over it: on a 375x667 phone the bar is ~40% of the screen, and an
          overlay hid Share Trip / RideCheck / Trusted contacts under it (run
          47417526545 #5). In flow, the list ends at the bar's top edge and
          scrolls, with nothing to measure. */}
      {/* flex: 1 spelled out: the default shrink did not happen on device, the bar still drew over the list (run 47968181986 #4). */}
      <ScrollView style={{ flex: 1 }} contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false}>
        {/* Reassurance card */}
        <MotiView
          from={{ opacity: 0, translateY: 12 }}
          animate={{ opacity: 1, translateY: 0 }}
          transition={{ type: 'spring', ...springs.standard }}
          style={styles.reassureCard}
        >
          <View style={styles.shieldCircle}>
            <Ionicons name="shield-checkmark" size={34} color={colors.primary} />
          </View>
          <Text style={styles.reassureTitle}>
            {alertSent ? 'Alert dispatched' : alertQueued ? 'Alert not delivered yet' : 'Your safety is our priority'}
          </Text>
          <Text style={styles.reassureSub}>
            {alertSent
              ? // Honest: an URGENT ticket always lands; on-call SMS depends on the roster (#20).
                `EyeGo safety has your alert and ${currentCoords ? `your live location (${coordsString})` : 'your trip, but not your location'}. If you are in danger, call ${emergencyNumber}.`
              : alertQueued
                ? `We could not reach EyeGo safety. Call ${emergencyNumber} now if you are in danger. Your alert goes out as soon as you have signal, or press Send SOS to try again.`
              : 'Your live location is being monitored throughout this trip.'}
          </Text>
          {/* Who was told, and the way back down (run 48448317364 #5, #8). */}
          {alertSent ? (
            <View style={{ marginTop: spacing.md, gap: spacing.sm, alignSelf: 'stretch' }}>
              <Text style={styles.reassureSub}>
                {textedContacts.length > 0
                  ? `We are also texting ${textedContacts.length === 1 ? (textedContacts[0].name || 'your trusted contact') : `your ${textedContacts.length} trusted contacts`}.`
                  : contactsList.length > 0
                    ? `${contactsList[0].name || 'Your new contact'} was added after the alert and has not been texted. Message them yourself.`
                    : 'You have no trusted contacts, so only EyeGo safety was told.'}
              </Text>
              {contactsList.length === 0 ? (
                <Pressable
                  onPress={() => goDeeper('/profile/emergency-contacts')}
                  accessibilityRole="button"
                  style={[styles.safeBtn, { borderColor: colors.primary }]}
                >
                  <Text style={[styles.safeBtnText, { color: colors.primary }]} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>Add a trusted contact</Text>
                </Pressable>
              ) : null}
              {markedSafe ? (
                <Text style={styles.reassureSub}>You told us you are safe. Our team will still check in with you.</Text>
              ) : (
                <Pressable
                  onPress={markSafe}
                  disabled={markingSafe}
                  accessibilityRole="button"
                  accessibilityLabel="I'm safe now. Tell the safety team"
                  style={[styles.safeBtn, { borderColor: colors.outline }, markingSafe && { opacity: 0.6 }]}
                >
                  <Text style={styles.safeBtnText} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>{markingSafe ? 'Telling the team…' : "I'm safe now"}</Text>
                </Pressable>
              )}
            </View>
          ) : markedSafe ? (
            <Text style={[styles.reassureSub, { marginTop: spacing.md }]}>You told us you are safe. Our team will still check in with you.</Text>
          ) : null}
        </MotiView>

        {/* Trip Protection */}
        <Text style={styles.sectionLabel}>Trip protection</Text>
        <View style={styles.group}>
          <ProtectionRow
            colors={colors}
            icon="share-outline"
            title="Share Trip Status"
            subtitle="Share your live location with family"
            value={shareTripStatus}
            onValueChange={(v) => {
              if (v && !emergencyContact?.phone) {
                notify('No contact saved', 'Add a trusted contact to share your trip status.');
                return;
              }
              setShareTripStatus(v);
              // One-time SMS composer with the live-location link on enable.
              // Ongoing updates stream silently to the backend over the socket
              // (see startTracking above) — the previous 30-second loop that
              // yanked the rider into the SMS app repeatedly is gone.
              if (v && emergencyContact?.phone) {
                const loc = locationRef.current?.coords ?? currentCoords;
                /**
                 * THE SAME LINK THE SHARE BUTTON SENDS.
                 *
                 * BUGFIX (item 16): "when I choose to share my trip it should be
                 * the shareable link that would redirect the user to the browser
                 * showing the live trip — that's what is already done for share
                 * trip, but it should be the same for the safety share live trip
                 * button."
                 *
                 * This sent a static pin. The safety path is the one where a
                 * page that keeps updating matters most, and it was the one
                 * without it.
                 */
                void safetyShareMessage({
                  riderName: user?.name ?? 'An EyeGo rider',
                  shortId: tripShortId,
                  latitude: hasCoords(loc as any) ? loc!.latitude : null,
                  longitude: hasCoords(loc as any) ? loc!.longitude : null,
                }).then((body) => {
                  void messageNumber(emergencyContact.phone, body, {
                    label: 'your emergency contact',
                  });
                });
              }
            }}
          />
          <View style={styles.divider} />
          <ProtectionRow
            colors={colors}
            icon="medkit-outline"
            title="RideCheck"
            subtitle="Unexpected stops & route detection"
            value={rideCheckActive}
            onValueChange={setRideCheckActive}
          />
        </View>

        {/* Trusted Contacts */}
        <View style={styles.contactsHeader}>
          <Text style={styles.sectionLabel}>Trusted contacts</Text>
          <Pressable onPress={() => goDeeper('/profile/emergency-contacts')} hitSlop={8} accessibilityRole="button">
            <Text style={styles.manageLink}>Manage</Text>
          </Pressable>
        </View>
        <View style={styles.contactsGrid}>
          {contactsList.slice(0, 3).map((c, i) => (
            <View key={`${c.name ?? 'contact'}-${i}`} style={styles.contactCard}>
              <Pressable
                onPress={() => goDeeper('/profile/emergency-contacts')}
                style={styles.contactClose}
                hitSlop={8}
               accessibilityRole="button" accessibilityLabel="Manage your emergency contacts">
                <Ionicons name="close" size={14} color={colors.onSurfaceVariant} />
              </Pressable>
              <View style={styles.contactAvatar}>
                <Text style={styles.contactInitial}>
                  {(c.name ?? '?').charAt(0).toUpperCase()}
                </Text>
              </View>
              <Text style={styles.contactName} numberOfLines={1}>
                {c.name ?? 'Contact'}
              </Text>
              <Text style={styles.contactPhone} numberOfLines={1}>
                {c.phone ?? ''}
              </Text>
            </View>
          ))}
          {contactsList.length < 3 && (
            <Pressable
              onPress={() => goDeeper('/profile/emergency-contacts')}
              style={styles.addCard}
             accessibilityRole="button">
              <View style={styles.addIcon}>
                <Ionicons name="person-add-outline" size={22} color={colors.primary} />
              </View>
              <Text style={styles.addLabel}>Add contact</Text>
            </Pressable>
          )}
        </View>
      </ScrollView>

      {/* Fixed bottom emergency bar */}
      <View style={styles.emergencyBar}>
        <View style={styles.emergencyHeading}>
          <Ionicons name="warning" size={16} color={colors.statusError} />
          <Text style={styles.emergencyHeadingText}>In an emergency</Text>
        </View>
        {/* Short phones (375x667) drop the hint and put both buttons on one row:
            the stacked bar took ~40% of the screen and hid RideCheck and
            Trusted contacts for a third run (48341685883 #8). */}
        {!compactBar && (
          <Text style={styles.emergencyHint}>
            Contact authorities directly. Your location will be shared with EyeGo safety.
          </Text>
        )}
        <View style={compactBar ? styles.emergencyRow : undefined}>

        {/*
          THE DEDICATED ALERT BUTTON.

          BUGFIX ("a dedicated button should be shown and clicked on before it's
          sent to the admin so it's more accurate"). Before this the ONLY way a
          rider could raise an alert from this screen was "Emergency Call", which
          dials 112 as well — so a rider who wanted EyeGo's safety team without
          placing a phone call had no control at all, and the alert instead went
          out on its own the moment the screen mounted (see the streaming note in
          startTracking). Raising an alert is now an explicit, confirmed act.

          Confirmed rather than instant: this pages a human operator, and a
          mis-tap on a screen a rider is browsing must not do that.
        */}
        <Pressable
          onPress={() => {
            if (alertSent || loading) return;
            Alert.alert(
              'Alert EyeGo safety?',
              'Our safety team will be paged with your live location and trip details. Use this if you feel unsafe.',
              [
                { text: 'Cancel', style: 'cancel' },
                { text: 'Send alert', style: 'destructive', onPress: () => { handleSOSPress(); } },
              ],
            );
          }}
          disabled={loading || alertSent}
          accessibilityRole="button"
          accessibilityLabel="Send an SOS alert to EyeGo safety"
          style={({ pressed }) => [
            styles.sosButton,
            compactBar && styles.emergencyRowButton,
            (loading || alertSent) && { opacity: 0.6 },
            pressed && { transform: [{ scale: 0.98 }] },
          ]}
        >
          <Ionicons
            name={alertSent ? 'checkmark-circle' : 'alert-circle'}
            size={20}
            color={colors.onPrimary}
          />
          {/* Short enough for 375 pt: fit-to-width does not shrink under
              Fabric, so "Send SOS to EyeGo" clipped on the SE (run 48448317364 #11).
              The full wording is the accessibility label above. */}
          <Text numberOfLines={1} style={styles.sosButtonText}>
            {alertSent ? 'Safety alerted' : loading ? 'Sending…' : 'Send SOS'}
          </Text>
        </Pressable>

        <Pressable
          onPress={confirmEmergencyCall}
          disabled={loading}
          style={({ pressed }) => [styles.emergencyButton, compactBar && styles.emergencyRowButton, pressed && { transform: [{ scale: 0.98 }] }]}
          accessibilityRole="button"
          accessibilityLabel={`Call the emergency services on ${emergencyNumber}`}
        >
          <Ionicons name="call" size={20} color={colors.statusError} />
          <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8} style={styles.emergencyButtonText}>
            {/* The number the button actually dials (operator config), never a
                hardcoded "112" that could disagree with it. */}
            {alertSent ? `Call ${emergencyNumber}` : 'Emergency call'}
          </Text>
        </Pressable>
        </View>
      </View>
    </SafeAreaView>
  );
}

function ProtectionRow({
  colors,
  icon,
  title,
  subtitle,
  value,
  onValueChange,
}: {
  colors: Colors;
  icon: keyof typeof Ionicons.glyphMap;
  title: string;
  subtitle: string;
  value: boolean;
  onValueChange: (v: boolean) => void;
}) {
  const styles = makeStyles(colors);
  return (
    <View style={styles.protRow}>
      <View style={[styles.protIcon, value && { backgroundColor: withOpacity(colors.primary, 0.12) }]}>
        <Ionicons name={icon} size={20} color={value ? colors.primary : colors.onSurfaceVariant} />
      </View>
      <View style={{ flex: 1 }}>
        <Text style={styles.protTitle}>{title}</Text>
        <Text style={styles.protSub}>{subtitle}</Text>
      </View>
      <Switch
        value={value}
        onValueChange={onValueChange}
        trackColor={{ false: colors.outlineVariant, true: withOpacity(colors.primary, 0.6) }}
        thumbColor={value ? colors.primary : colors.onSurfaceVariant}
        ios_backgroundColor={colors.outlineVariant}
      />
    </View>
  );
}

const makeStyles = (colors: Colors) => StyleSheet.create({
  safe: { flex: 1, backgroundColor: 'transparent' },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing['2xl'],
    paddingVertical: spacing.base,
  },
  backBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: colors.surfaceCard,
    borderWidth: 1,
    borderColor: colors.rimLight,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitle: {
    fontFamily: fonts.displayBold,
    fontSize: fontSizes.titleLarge,
    lineHeight: fontSizes.titleLarge * 1.3,
    color: colors.primary,
    letterSpacing: -0.3,
  },
  scroll: {
    paddingHorizontal: spacing['2xl'],
    paddingTop: spacing.sm,
    paddingBottom: spacing['2xl'],
    gap: spacing.lg,
  },
  reassureCard: {
    alignItems: 'center',
    textAlign: 'center',
    backgroundColor: colors.surfaceCard,
    borderRadius: radii['2xl'],
    borderWidth: 1,
    borderColor: withOpacity(colors.primary, 0.1),
    paddingVertical: spacing.xl,
    paddingHorizontal: spacing.lg,
  },
  shieldCircle: {
    width: 80,
    height: 80,
    borderRadius: 40,
    backgroundColor: withOpacity(colors.primary, 0.1),
    borderWidth: 1,
    borderColor: withOpacity(colors.primary, 0.2),
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: spacing.base,
  },
  reassureTitle: {
    fontFamily: fonts.semiBold,
    fontSize: fontSizes.titleSmall,
    lineHeight: fontSizes.titleSmall * 1.3,
    color: colors.onSurface,
    textAlign: 'center',
    marginBottom: spacing.xs,
  },
  safeBtn: {
    minHeight: 44,
    borderRadius: radii.full,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.lg,
  },
  safeBtnText: {
    fontFamily: fonts.semiBold,
    fontSize: fontSizes.bodyMedium,
    color: colors.onSurface,
  },
  reassureSub: {
    fontFamily: fonts.regular,
    fontSize: fontSizes.bodySmall,
    color: colors.onSurfaceVariant,
    textAlign: 'center',
    lineHeight: 18,
  },
  sectionLabel: {
    fontFamily: fonts.semiBold,
    fontSize: 11,
    lineHeight: 14,
    letterSpacing: 1,
    textTransform: 'uppercase',
    color: colors.outline,
    marginLeft: spacing.xs,
  },
  group: {
    backgroundColor: colors.surfaceCard,
    borderRadius: radii.xl,
    borderWidth: 1,
    borderColor: colors.rimLightSubtle,
    overflow: 'hidden',
  },
  divider: {
    height: 1,
    backgroundColor: colors.rimLightSubtle,
    marginHorizontal: spacing.base,
  },
  protRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.base,
    padding: spacing.base,
  },
  protIcon: {
    width: 48,
    height: 48,
    borderRadius: 14,
    backgroundColor: colors.surfaceContainerHigh,
    alignItems: 'center',
    justifyContent: 'center',
  },
  protTitle: {
    fontFamily: fonts.medium,
    fontSize: fontSizes.bodyLarge,
    lineHeight: fontSizes.bodyLarge * 1.3,
    color: colors.onSurface,
  },
  protSub: {
    fontFamily: fonts.regular,
    fontSize: fontSizes.bodySmall,
    lineHeight: Math.round(fontSizes.bodySmall * 1.3),
    color: colors.onSurfaceVariant,
    marginTop: 2,
  },
  contactsHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingRight: spacing.xs,
  },
  manageLink: {
    fontFamily: fonts.medium,
    fontSize: fontSizes.bodySmall,
    lineHeight: Math.round(fontSizes.bodySmall * 1.3),
    color: colors.primary,
  },
  contactsGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.base,
  },
  contactCard: {
    width: '47%',
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    backgroundColor: colors.surfaceCard,
    borderRadius: radii.xl,
    borderWidth: 1,
    borderColor: colors.rimLightSubtle,
    paddingVertical: spacing.lg,
    paddingHorizontal: spacing.base,
    position: 'relative',
  },
  contactClose: {
    position: 'absolute',
    top: spacing.sm,
    right: spacing.sm,
    padding: 2,
  },
  contactAvatar: {
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: withOpacity(colors.primary, 0.12),
    borderWidth: 1,
    borderColor: colors.rimLight,
    alignItems: 'center',
    justifyContent: 'center',
  },
  contactInitial: {
    fontFamily: fonts.displayBold,
    fontSize: 20,
    lineHeight: 26,
    color: colors.primary,
  },
  contactName: {
    fontFamily: fonts.medium,
    fontSize: fontSizes.bodyMedium,
    lineHeight: Math.round(fontSizes.bodyMedium * 1.3),
    color: colors.onSurface,
  },
  contactPhone: {
    fontFamily: fonts.regular,
    fontSize: 11,
    lineHeight: 14,
    color: colors.onSurfaceVariant,
  },
  addCard: {
    width: '47%',
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    borderRadius: radii.xl,
    borderWidth: 2,
    borderStyle: 'dashed',
    borderColor: colors.rimLight,
    paddingVertical: spacing.lg,
    minHeight: 132,
  },
  addIcon: {
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: colors.surfaceContainer,
    alignItems: 'center',
    justifyContent: 'center',
  },
  addLabel: {
    fontFamily: fonts.medium,
    fontSize: fontSizes.bodyMedium,
    lineHeight: Math.round(fontSizes.bodyMedium * 1.3),
    color: colors.primary,
  },
  emergencyBar: {
    backgroundColor: colors.surfaceCard,
    borderTopWidth: 1,
    borderTopColor: colors.rimLight,
    borderTopLeftRadius: radii['4xl'],
    borderTopRightRadius: radii['4xl'],
    paddingHorizontal: spacing['2xl'],
    paddingTop: spacing.lg,
    paddingBottom: spacing['2xl'],
  },
  emergencyRow: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.base },
  emergencyRowButton: { flex: 1, marginBottom: 0, paddingHorizontal: spacing.sm },
  emergencyHeading: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
  },
  emergencyHeadingText: {
    fontFamily: fonts.semiBold,
    fontSize: fontSizes.titleSmall,
    lineHeight: fontSizes.titleSmall * 1.3,
    color: colors.statusError,
  },
  emergencyHint: {
    fontFamily: fonts.regular,
    fontSize: fontSizes.bodySmall,
    lineHeight: Math.round(fontSizes.bodySmall * 1.4),
    color: colors.onSurfaceVariant,
    textAlign: 'center',
    marginTop: spacing.xs,
    marginBottom: spacing.base,
  },
  /**
   * The primary action in this bar — SOLID, where "Emergency Call" is outlined.
   * Alerting EyeGo is the thing a rider on this screen most likely wants and the
   * only one of the two that does not also dial a phone number, so it reads as
   * the primary and the call sits beneath it as the secondary.
   */
  sosButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.base + 2,
    borderRadius: radii.lg,
    backgroundColor: colors.statusError,
    marginBottom: spacing.sm,
  },
  sosButtonText: {
    fontFamily: fonts.semiBold,
    fontSize: fontSizes.titleSmall,
    lineHeight: Math.round(fontSizes.titleSmall * 1.3),
    color: colors.onPrimary,
  },
  emergencyButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.base + 2,
    borderRadius: radii.lg,
    backgroundColor: withOpacity(colors.statusError, 0.2),
    borderWidth: 1,
    borderColor: withOpacity(colors.statusError, 0.5),
  },
  emergencyButtonText: {
    fontFamily: fonts.semiBold,
    fontSize: fontSizes.titleSmall,
    lineHeight: fontSizes.titleSmall * 1.3,
    color: colors.statusError,
  },
});
