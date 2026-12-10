import React, { useState, useMemo, useRef } from 'react';
import {
  View,
  StyleSheet,
  Platform,
  Pressable,
  ScrollView,
} from 'react-native';
import { Image } from 'expo-image';
import { useRouter } from 'expo-router';
import { Entrance, notify } from '@eyego/ui';
import * as ImagePicker from 'expo-image-picker';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import DateTimePicker from '@react-native-community/datetimepicker';
import { userApi } from '@eyego/api';
import { useAuthStore } from '../../stores/auth.store';
import { fonts, fontSizes, spacing, radii } from '@eyego/config';
import { useColors, Colors } from '../../utils/useColors';
import { Text, Button, Input } from '@eyego/ui';
import { getInitials } from '@eyego/utils';
import { Ionicons } from '@expo/vector-icons';
import { leaveAuthScene } from '../../components/intro/authScene';
import * as SecureStore from 'expo-secure-store';
import type { Href } from 'expo-router';
import { consumeReturnTo } from '../../utils/returnTo';

export default function RegisterScreen() {
  const colors = useColors();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const router = useRouter();
  // The intro tour plays once. A rider who saw it before signing in goes
  // straight on, instead of meeting the same six slides after creating the account.
  const afterProfile = async () => {
    const seen = await SecureStore.getItemAsync('eyego_onboarded').catch(() => null);
    router.replace((seen === 'true' ? consumeReturnTo() ?? '/(tabs)/home' : '/(onboarding)') as Href);
  };
  const { user, updateUser } = useAuthStore();
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [dob, setDob] = useState('');
  const [dobError, setDobError] = useState('');
  const [showDatePicker, setShowDatePicker] = useState(false);
  const [avatarUri, setAvatarUri] = useState<string | null>(null);
  const scrollRef = useRef<ScrollView>(null);
  // The iOS wheel opened under the fold on an SE, and the date it showed was not
  // written to the field until the wheel moved. Commit what is shown, bring it
  // into view (a Done control sits under it).
  const openDatePicker = () => {
    if (!dob) onDateChange(null, new Date(2000, 0, 1));
    setShowDatePicker(true);
    setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 60);
  };
  const [nameError, setNameError] = useState('');

  const handleDobChange = (text: string) => {
    let clean = text.replace(/\D/g, '');
    if (clean.length > 8) clean = clean.slice(0, 8);

    let formatted = '';
    if (clean.length > 0) {
      formatted += clean.slice(0, 2);
    }
    if (clean.length > 2) {
      formatted += ' / ' + clean.slice(2, 4);
    }
    if (clean.length > 4) {
      formatted += ' / ' + clean.slice(4, 8);
    }
    setDob(formatted);
    setDobError('');
  };

  const onDateChange = (event: any, selectedDate?: Date) => {
    if (Platform.OS === 'android') {
      setShowDatePicker(false);
    }
    if (selectedDate) {
      const d = selectedDate.getDate().toString().padStart(2, '0');
      const m = (selectedDate.getMonth() + 1).toString().padStart(2, '0');
      const y = selectedDate.getFullYear().toString();
      setDob(`${d} / ${m} / ${y}`);
      setDobError('');
    }
  };

  const updateProfile = useMutation({
    mutationFn: async () => {
      let avatarUrl: string | undefined;
      if (avatarUri) {
        avatarUrl = await userApi.uploadAvatar(avatarUri);
      }
      // Pass both name and DOB
      const { data } = await userApi.updateProfile({ 
        name: name.trim(), 
        avatarUrl,
        dob: dob.trim() 
      } as any);
      // Spreading a bare `avatarUrl` blanked the server's saved photo whenever
      // the rider skipped the picker, because the local variable is `undefined`
      // in that case and `undefined` still overwrites on spread.
      return {
        ...data.data,
        dob: dob.trim(),
        ...(avatarUrl ? { avatarUrl } : {}),
      };
    },
    onSuccess: (updatedUser) => {
      updateUser(updatedUser as any);
      // The copy of /user/me that React Query fetched on sign-in still says
      // `name: ''` — the placeholder the row is created with — and it stays
      // fresh for 60s. Without this, useProfileSync re-merges that blank over
      // the name we just saved and index.tsx bounces straight back here.
      qc.invalidateQueries({ queryKey: ['user', 'profile'] });
      // The scene plays its exit, then the intro tour.
      leaveAuthScene(() => void afterProfile());
    },
    onError: (err: any) => {
      notify('Couldn\'t save profile', err?.response?.data?.message ?? err?.message ?? 'Please check your connection and try again.');
    },
  });

  const pickImage = async () => {
    const { status } = await ImagePicker.requestMediaLibraryPermissionsAsync();
    /*
     * SAY SO. A DENIED PERMISSION IS NOT A REASON TO DO NOTHING.
     *
     * This used to `return` in silence, so tapping the avatar did nothing at
     * all and gave no hint why. iOS only ever asks once — after a denial the
     * OS returns 'denied' without showing a prompt — so the control was
     * permanently dead for anyone who declined the first time, with no way to
     * discover that Settings is where it gets fixed.
     */
    if (status !== 'granted') {
      notify('Permission required', 'Please allow access to your photos in Settings to choose a picture.');
      return;
    }

    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ImagePicker.MediaTypeOptions.Images,
      allowsEditing: true,
      aspect: [1, 1],
      quality: 0.8,
    });

    if (!result.canceled && result.assets[0]) {
      setAvatarUri(result.assets[0].uri);
    }
  };

  const handleContinue = () => {
    if (name.trim().length < 2) {
      setNameError('Please enter your full name');
      return;
    }
    setNameError('');

    if (dob.length !== 14) {
      setDobError(dob ? 'Enter your date of birth as DD / MM / YYYY' : 'Your date of birth is required');
      return;
    }
    setDobError('');

    updateProfile.mutate();
  };

  return (
    // Inside the sign-in scene's sheet, which rides the keyboard itself, so a
    // plain scroll - not a keyboard-aware one that would lift a second time.
    <View style={styles.safe}>
      <ScrollView
        ref={scrollRef}
        style={{ flex: 1 }}
        contentContainerStyle={styles.scroll}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
          <View style={styles.grabber} />
          {/* Header */}
          <Entrance animation="slideUp" delay={50}>
            <Text style={styles.headline}>Create your account</Text>
            <Text variant="bodyMedium" color={colors.onSurfaceVariant} style={styles.subtext}>
              Join group rides across Accra. Two details and you are in.
            </Text>
          </Entrance>

          {/* Avatar picker */}
          <Entrance animation="scaleIn" delay={100} style={styles.avatarSection}>
            <Pressable onPress={pickImage} style={styles.avatarContainer} accessibilityRole="button" accessibilityLabel="Add profile photo">
              {avatarUri ? (
                <Image source={{ uri: avatarUri }} style={styles.avatar} />
              ) : (
                <View style={styles.avatarPlaceholder}>
                  <Text style={styles.avatarInitials}>
                    {name ? getInitials(name) : '?'}
                  </Text>
                </View>
              )}
              <View style={styles.avatarEditBadge}>
                <Ionicons name="pencil" size={12} color={colors.onPrimary} />
              </View>
            </Pressable>
            <Text variant="caption" color={colors.onSurfaceVariant} style={{ marginTop: spacing.sm }}>
              Tap to add photo
            </Text>
          </Entrance>

          {/* Name input */}
          <Entrance animation="slideUp" delay={120} style={styles.inputSection}>
            <Input
              label="Full name"
              value={name}
              onChangeText={(t) => { setName(t); setNameError(''); }}
              autoCapitalize="words"
              autoCorrect={false}
              returnKeyType="done"
              onSubmitEditing={handleContinue}
              error={nameError}
            />
          </Entrance>

          {/* Date of Birth input */}
          <Entrance animation="slideUp" delay={150} style={styles.inputSection}>
            <Input
              label="Date of birth (required)"
              value={dob}
              onChangeText={handleDobChange}
              keyboardType="numeric"
              placeholder="DD / MM / YYYY"
              error={dobError}
              rightIcon={
                <Pressable
              onPress={openDatePicker}
              hitSlop={10}
              accessibilityLabel="Open date picker"
            >
                  <Ionicons name="calendar-outline" size={22} color={colors.primary} />
                </Pressable>
              }
            />

            {showDatePicker && (
              <DateTimePicker
                // The picked date, not a constant: a fixed value snapped the
                // iOS wheel back to 2000 after every turn.
                value={(() => {
                  const p = dob.split(' / ');
                  return p.length === 3 ? new Date(+p[2], +p[1] - 1, +p[0]) : new Date(2000, 0, 1);
                })()}
                mode="date"
                display={Platform.OS === 'ios' ? 'spinner' : 'default'}
                // Riders must be 16 or over (Terms §3).
                maximumDate={new Date(new Date().getFullYear() - 16, new Date().getMonth(), new Date().getDate())}
                minimumDate={new Date(1900, 0, 1)}
                onChange={onDateChange}
              />
            )}
            {showDatePicker && Platform.OS === 'ios' && (
              <Pressable
                onPress={() => setShowDatePicker(false)}
                style={{ alignSelf: 'flex-end', paddingVertical: spacing.sm, paddingHorizontal: spacing.md }}
                accessibilityRole="button"
                accessibilityLabel="Done choosing date of birth"
              >
                <Text style={{ color: colors.primary, fontFamily: fonts.semiBold }}>Done</Text>
              </Pressable>
            )}
          </Entrance>

          {/* CTA */}
          <Entrance animation="slideUp" delay={160} style={styles.ctaSection}>
            <Button
              label="Continue"
              onPress={handleContinue}
              // Enabled so a tap explains what is missing: disabled, it did
              // nothing and said nothing (run 48448317364 #12).
              disabled={updateProfile.isPending}
              loading={updateProfile.isPending}
            />
            {updateProfile.isError && (
              <Text variant="caption" color={colors.error} style={styles.errorText}>
                Something went wrong. Please try again.
              </Text>
            )}
          </Entrance>

          {/* Skip */}
          <Entrance animation="fadeIn" delay={180} duration={400}>
            <Pressable
              onPress={() => void afterProfile()}
              style={styles.skipButton}
              accessibilityRole="button"
              accessibilityLabel="Skip profile setup"
            >
              <Text variant="bodySmall" color={colors.onSurfaceVariant}>
                Skip for now
              </Text>
            </Pressable>
          </Entrance>
      </ScrollView>
    </View>
  );
}

const makeStyles = (colors: Colors) => StyleSheet.create({
  safe: {
    flex: 1,
    backgroundColor: 'transparent',
  },
  scroll: {
    flexGrow: 1,
    paddingHorizontal: spacing['2xl'],
    paddingBottom: 160,
  },
  grabber: { alignSelf: 'center', width: 40, height: 4, borderRadius: 2, backgroundColor: 'rgba(255,255,255,0.18)', marginTop: 10, marginBottom: spacing.lg },
  headline: {
    fontFamily: fonts.displayBold,
    fontSize: 26,
    lineHeight: 31,
    letterSpacing: -0.5,
    color: colors.onSurface,
  },
  subtext: {
    marginTop: spacing.sm,
    lineHeight: 22,
  },
  avatarSection: {
    alignItems: 'center',
    marginTop: spacing.xl,
    marginBottom: spacing.xl,
  },
  avatarContainer: {
    position: 'relative',
    width: 100,
    height: 100,
  },
  avatar: {
    width: 100,
    height: 100,
    borderRadius: 50,
    borderWidth: 2.5,
    borderColor: colors.primary,
  },
  avatarPlaceholder: {
    width: 100,
    height: 100,
    borderRadius: 50,
    backgroundColor: colors.surfaceContainerHigh,
    borderWidth: 2,
    borderColor: colors.outline,
    alignItems: 'center',
    justifyContent: 'center',
    borderStyle: 'dashed',
  },
  avatarInitials: {
    fontFamily: fonts.displayBold,
    fontSize: fontSizes.headlineMedium,
    lineHeight: fontSizes.headlineMedium * 1.25,
    color: colors.onSurfaceVariant,
  },
  avatarEditBadge: {
    position: 'absolute',
    bottom: 2,
    right: 2,
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarEditIcon: {
    fontSize: 14,
    lineHeight: Math.round(14 * 1.3),
    color: colors.onPrimary,
  },
  inputSection: {
    marginBottom: spacing.xl,
  },
  ctaSection: {
    marginBottom: spacing.base,
  },
  errorText: {
    textAlign: 'center',
    marginTop: spacing.sm,
  },
  skipButton: {
    alignItems: 'center',
    paddingVertical: spacing.base,
  },
});
