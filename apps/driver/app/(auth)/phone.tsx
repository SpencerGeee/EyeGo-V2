import React, { useState, useRef, useMemo } from 'react';
import { View, TextInput, StyleSheet, ScrollView, Pressable } from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { SafeAreaView } from 'react-native-safe-area-context';
import { MotiView, goDeeper, notify } from '@eyego/ui';
import { useMutation } from '@tanstack/react-query';
import { driverAuthApi } from '@eyego/api';
import { ghanaLocalDigits, describeError } from '@eyego/utils';
import { fonts, fontSizes, spacing, radii, springs } from '@eyego/config';
import { Ionicons } from '@expo/vector-icons';
import { Text, Button } from '@eyego/ui';
import { useColors, type DriverColors } from '../../utils/useColors';

export default function DriverPhoneScreen() {
  const colors = useColors();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const [phone, setPhone] = useState('');
  const inputRef = useRef<TextInput>(null);
  const isValid = phone.length === 9;

  const sendOtp = useMutation({
    mutationFn: () =>
      driverAuthApi.requestOtp({ phone: `+233${phone.replace(/\s/g, '')}` }),
    onSuccess: (res) => {
      const devOtp = (res as any)?.data?.data?._dev_otp;
      goDeeper({
        pathname: '/(auth)/otp',
        // Strip '+' prefix to avoid URL encoding issues in dev builds
        params: { phone: `233${phone.replace(/\s/g, '')}`, devOtp: devOtp ?? '' },
      });
    },
    // Without this a failed request left the driver stuck on the phone screen
    // with zero feedback — the tap just did nothing.
    onError: (err) => {
      const { message } = describeError(err, 'Please check your connection and try again.');
      notify('Could not send code', message);
    },
  });

  return (
    <SafeAreaView style={styles.safe}>
      {/* The screen's one glow */}
      <MotiView
        style={styles.orb1}
        from={{ opacity: 0, scale: 0.5 }}
        animate={{ opacity: 0.16, scale: 1 }}
        transition={{ type: 'timing', duration: 800 }}
      />

      {/* keyboard-controller's avoider: the same on iOS and Android, where RN's
          'height' mode double-shifted under edge-to-edge. */}
      <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding">
        <ScrollView
          contentContainerStyle={styles.scroll}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {/* Logo + Driver badge */}
          <MotiView
            from={{ opacity: 0, translateY: -6 }}
            animate={{ opacity: 1, translateY: 0 }}
            transition={{ type: 'spring', ...springs.standard, delay: 50 }}
            style={styles.logoRow}
          >
            <Text style={styles.logo}>EyeGo</Text>
            <View style={styles.driverBadge}>
              <Text style={styles.driverBadgeText}>DRIVER</Text>
            </View>
          </MotiView>

          {/* Headline */}
          <MotiView
            from={{ opacity: 0, translateY: 10 }}
            animate={{ opacity: 1, translateY: 0 }}
            transition={{ type: 'spring', ...springs.standard, delay: 100 }}
            style={styles.headlineContainer}
          >
            <Text variant="headlineLarge" style={styles.headline}>
              Driver{'\n'}Sign In
            </Text>
            <Text variant="bodyMedium" color={colors.onSurfaceVariant} style={styles.subtext}>
              Enter your registered phone number to continue.
            </Text>
          </MotiView>

          {/* Phone input */}
          <MotiView
            from={{ opacity: 0, translateY: 10 }}
            animate={{ opacity: 1, translateY: 0 }}
            transition={{ type: 'spring', ...springs.standard, delay: 150 }}
            style={styles.inputWrapper}
          >
            <Pressable
              style={styles.phoneContainer}
              onPress={() => inputRef.current?.focus()}
             accessibilityRole="button">
              <View style={styles.countryCode}>
                <Text style={styles.flag}>🇬🇭</Text>
                <Text style={styles.code}>+233</Text>
              </View>
              <View style={styles.divider} />
              <TextInput maxFontSizeMultiplier={1.4}
                ref={inputRef}
                style={styles.phoneInput}
                // Grouped like the rider app's field: '24 000 0001' (run 48341685883 #4).
                value={[phone.slice(0, 2), phone.slice(2, 5), phone.slice(5)].filter(Boolean).join(' ')}
                onChangeText={(t) => setPhone(ghanaLocalDigits(t))}
                keyboardType="number-pad"
                textContentType="telephoneNumber"
                autoComplete="tel"
                placeholder="24 XXX XXXX"
                placeholderTextColor={colors.onSurfaceVariant}
                returnKeyType="done"
                onSubmitEditing={() => isValid && !sendOtp.isPending && sendOtp.mutate()}
                autoFocus
                selectionColor={colors.primary}
                accessibilityLabel="Phone number"
              />
              {isValid ? <Ionicons name="checkmark-circle" size={20} color={colors.primary} style={{ marginRight: spacing.base }} /> : null}
            </Pressable>
          </MotiView>

          {/* CTA */}
          <MotiView
            from={{ opacity: 0, translateY: 10 }}
            animate={{ opacity: 1, translateY: 0 }}
            transition={{ type: 'spring', ...springs.standard, delay: 180 }}
          >
            <Button
              label="Send Code"
              onPress={() => sendOtp.mutate()}
              disabled={!isValid}
              loading={sendOtp.isPending}
            />
          </MotiView>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const makeStyles = (colors: DriverColors) =>
  StyleSheet.create({
    safe: { flex: 1, backgroundColor: colors.backgroundDeep },
    scroll: {
      flexGrow: 1,
      paddingHorizontal: spacing['2xl'],
      paddingBottom: spacing['3xl'],
    },
    orb1: {
      position: 'absolute',
      width: 320,
      height: 320,
      borderRadius: 160,
      backgroundColor: colors.primary,
      top: -120,
      right: -100,
    },
    orb2: {
      position: 'absolute',
      width: 220,
      height: 220,
      borderRadius: 110,
      backgroundColor: colors.accent,
      bottom: 80,
      left: -90,
    },
    logoRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      marginTop: spacing.lg,
    },
    logo: {
      fontFamily: fonts.displayBold,
      fontSize: 22,
      lineHeight: 29,
      color: colors.primary,
      letterSpacing: -0.5,
    },
    driverBadge: {
      backgroundColor: `${colors.primary}22`,
      borderWidth: 1,
      borderColor: `${colors.primary}55`,
      borderRadius: radii.full,
      paddingHorizontal: spacing.sm,
      paddingVertical: 3,
    },
    driverBadgeText: {
      fontFamily: fonts.semiBold,
      fontSize: 10,
      lineHeight: 13,
      color: colors.primary,
      letterSpacing: 1.5,
    },
    headlineContainer: { marginTop: 52, marginBottom: spacing['2xl'] },
    headline: { letterSpacing: -1, lineHeight: 34 },
    subtext: { marginTop: spacing.sm, lineHeight: 22 },
    inputWrapper: { marginBottom: spacing.lg },
    phoneContainer: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: colors.surfaceContainer,
      borderRadius: radii.lg,
      borderWidth: 1.5,
      borderColor: colors.outline,
      height: 60,
      overflow: 'hidden',
    },
    countryCode: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: spacing.base,
      gap: spacing.xs,
      minWidth: 80,
    },
    flag: { fontSize: 20, lineHeight: 26 },
    code: {
      fontFamily: fonts.medium,
      fontSize: fontSizes.bodyMedium,
      lineHeight: Math.round(fontSizes.bodyMedium * 1.3),
      color: colors.onSurface,
    },
    divider: { width: 1, height: 28, backgroundColor: colors.outline },
    phoneInput: {
      flex: 1,
      paddingHorizontal: spacing.base,
      fontFamily: fonts.medium,
      fontSize: fontSizes.titleSmall,
      lineHeight: Math.round(fontSizes.titleSmall * 1.3),
      color: colors.onSurface,
      letterSpacing: 1,
    },
    errorText: { marginBottom: spacing.md, marginLeft: spacing.xs },
  });
