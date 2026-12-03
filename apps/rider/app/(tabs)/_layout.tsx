import React from 'react';
import { View, StyleSheet, Pressable } from 'react-native';
import { Tabs } from 'expo-router';
import { useIsFocused } from '@react-navigation/native';
import { BottomTabBarProps } from '@react-navigation/bottom-tabs';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withSpring,
  interpolate,
} from 'react-native-reanimated';
import { springs } from '@eyego/config';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';

const AnimatedIonicons = Animated.createAnimatedComponent(Ionicons);
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { fonts, type ColorTokens } from '@eyego/config';
import { Text, GlassSurface , smoothScreenLayout } from '@eyego/ui';
import { useColors } from '../../utils/useColors';
import { useThemeStore } from '../../stores/theme.store';
import { useProfileSync } from '../../hooks/useProfileSync';

type TabRoute = 'home' | 'services' | 'activity' | 'account';

/**
 * Visual height of the floating tab bar content (excluding the device bottom
 * inset). Screens under the tab bar should pad their scroll content by
 * TAB_BAR_BASE_HEIGHT + insets.bottom + breathing room.
 */
export const TAB_BAR_BASE_HEIGHT = 72;

const TAB_ICONS: Record<TabRoute, { active: keyof typeof Ionicons.glyphMap; inactive: keyof typeof Ionicons.glyphMap }> = {
  home: { active: 'home', inactive: 'home-outline' },
  services: { active: 'grid', inactive: 'grid-outline' },
  activity: { active: 'time', inactive: 'time-outline' },
  account: { active: 'person-circle', inactive: 'person-circle-outline' },
};

const TAB_LABELS: Record<TabRoute, string> = {
  home: 'HOME',
  services: 'SERVICES',
  activity: 'ACTIVITY',
  account: 'PROFILE',
};

function CustomTabBar({ state, navigation }: BottomTabBarProps) {
  const colors = useColors();
  const styles = getStyles(colors);
  const insets = useSafeAreaInsets();
  const isDark = useThemeStore((s) => s.isDark);
  return (
    <View style={styles.tabBarWrapper}>
      {/* Maximum-transparency liquid glass — LiquidGlassView on iOS 26+,
          BlurView fallback, tinted View as a last resort. */}
      <GlassSurface
        intensity="high"
        dark={isDark}
        chromaticHint
        style={StyleSheet.absoluteFill}
      />
      {/* top highlight line — native iOS glass feel */}
      <View style={styles.topBorder} />
      <View style={[styles.tabBar, { paddingBottom: Math.max(insets.bottom - 6, 10) }]}>
        {state.routes.map((route, index) => {
          const isFocused = state.index === index;
          const routeName = route.name as TabRoute;

          const handlePress = () => {
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            const event = navigation.emit({
              type: 'tabPress',
              target: route.key,
              canPreventDefault: true,
            });
            if (!isFocused && !event.defaultPrevented) {
              navigation.navigate(route.name);
            }
          };

          return (
            <TabItem
              key={route.key}
              routeName={routeName}
              isFocused={isFocused}
              onPress={handlePress}
            />
          );
        })}
      </View>
    </View>
  );
}

function TabItem({
  routeName,
  isFocused,
  onPress,
}: {
  routeName: TabRoute;
  isFocused: boolean;
  onPress: () => void;
}) {
  const colors = useColors();
  const styles = getStyles(colors);
  const scale = useSharedValue(1);
  // Animated focus progress (0 = inactive, 1 = active). Driven by springs.tab
  // so the active pill and icon ease in/out instead of snapping — the
  // Telegram/WhatsApp tab-bar feel.
  const focus = useSharedValue(isFocused ? 1 : 0);
  const icons = TAB_ICONS[routeName];

  /**
   * SPRING, NOT TIMING — INCLUDING FOR THE TAB SWAP.
   *
   * `focus` drives `activeStyle`, which is both an opacity AND a scale
   * (0.82 → 1). A duration-based scale is the one case the design system
   * explicitly rules out: it cannot be interrupted, so a rider drumming
   * across the tab bar restarts a 150 ms ease on every tap instead of the new
   * motion continuing from wherever the last one had got to. `springs.micro`
   * is the token for exactly this — icon state and chip select — and it is
   * critically damped, so the pill does not overshoot its own size.
   */
  React.useEffect(() => {
    focus.value = withSpring(isFocused ? 1 : 0, springs.micro);
  }, [isFocused, focus]);

  /**
   * ── EVERY HOOK BEFORE ANY RETURN ────────────────────────────────────────
   *
   * These three used to sit BELOW the `if (!icons) return null` guard, which
   * made them conditional hooks. It is the same defect that crashed the
   * driver's manage-trip screen with "rendered more hooks than during the
   * previous render" (see the note on `useTripStops` in
   * apps/driver/app/(trip)/active/[id].tsx) — the only reason this one has not
   * been reported is that `icons` is looked up from a static directory and so
   * has never actually flipped for a mounted tab.
   *
   * That is luck, not a design: it holds only while the tab directory stays
   * static, and it would break the moment a tab is added, renamed or gated
   * behind a flag. Three `useAnimatedStyle` calls are cheap, and the guard now
   * costs nothing but a render that returns null.
   */
  // Press feedback multiplier
  const innerStyle = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
  }));

  // Combined pill+active pill scale — both fade+scale identically.
  const activeStyle = useAnimatedStyle(() => ({
    opacity: focus.value,
    transform: [{ scale: interpolate(focus.value, [0, 1], [0.82, 1]) }],
  }));

  const inactiveIconStyle = useAnimatedStyle(() => ({
    opacity: 1 - focus.value,
  }));

  // Guard: route exists in the directory but is not a visible tab
  if (!icons) return null;

  return (
    <Pressable
      onPress={onPress}
      onPressIn={() => {
        // `springs.press` — the same critically-damped press every other
        // touchable in both apps uses (see packages/ui usePressScale). This was
        // a 100 ms ease down and a 150 ms `Easing.back(1.5)` up: `back`
        // overshoots by design, which is the inflating-blob press the shared
        // token was introduced to remove, and neither half could be interrupted.
        scale.value = withSpring(0.92, springs.press);
      }}
      onPressOut={() => { scale.value = withSpring(1, springs.press); }}
      style={styles.tabItem}
      accessibilityRole="button"
      accessibilityLabel={TAB_LABELS[routeName]}
      accessibilityState={{ selected: isFocused }}
    >
      <Animated.View style={[styles.tabItemInner, innerStyle]}>
        <Animated.View style={[styles.tabItemActive, StyleSheet.absoluteFill, activeStyle]} />
        <View style={styles.iconWrap}>
          <AnimatedIonicons
            style={[StyleSheet.absoluteFill, styles.iconLayer, inactiveIconStyle]}
            name={icons.inactive}
            size={22}
            color={colors.onSurfaceVariant}
          />
          <AnimatedIonicons
            style={[StyleSheet.absoluteFill, styles.iconLayer, activeStyle]}
            name={icons.active}
            size={22}
            color={colors.primary}
          />
        </View>
        <Text style={[styles.tabLabel, { color: isFocused ? colors.primary : colors.onSurfaceVariant }]}>
          {TAB_LABELS[routeName]}
        </Text>
      </Animated.View>
    </Pressable>
  );
}

export default function TabLayout() {
  // Reconciles the auth store's cached user with `/user/me` for the whole
  // logged-in tree, so name/avatar/dob render from the server's truth rather
  // than from the name-less payload minted at OTP time.
  useProfileSync();
  /**
   * Where-to and the trip surface are `transparentModal`s, so the tabs stay
   * mounted under them — and stayed in the VoiceOver tree: on 'Finding your
   * driver' only Home was reachable, Cancel and Boost were not (run 47116823743 #9).
   * Unfocused = something sits on top: hide this subtree from accessibility.
   */
  const focused = useIsFocused();

  return (
    <View
      style={{ flex: 1 }}
      accessibilityElementsHidden={!focused}
      importantForAccessibility={focused ? 'auto' : 'no-hide-descendants'}
    >
    <Tabs
      /* Same wrapper as the root stack — a tab swap is a transition too, and
         these are the screens a rider re-enters most often. See
         packages/ui/src/motion/smooth/smoothScreenLayout.tsx. */
      screenLayout={smoothScreenLayout}
      tabBar={(props) => <CustomTabBar {...props} />}
      screenOptions={{
        headerShown: false,
        // Bottom-tabs v7 renamed sceneContainerStyle → sceneStyle; the old
        // prop is silently ignored, which left the default (white, from the
        // navigation theme) scene container between every tab screen and the
        // root AppBackground. Transparent scenes are what let the ambient
        // orb background show through on home/services/activity/account.
        sceneStyle: { backgroundColor: 'transparent' },
        // Native tab bars (iOS UITabBarController, Uber/Bolt/Yango) switch
        // instantly — no cross-fade. 'fade' here was also the likely cause
        // of screens blanking out on fast successive tab taps: each screen's
        // own Entrance fade-in-on-mount could overlap with an in-flight tab
        // cross-fade, leaving a moment where neither scene was fully opaque.
        animation: 'none',
        /**
         * A TAB YOU ARE NOT LOOKING AT STOPS THINKING.
         *
         * Tabs are the worst case for this: every tab a rider has ever opened
         * stays mounted for the life of the session, so without freezing, a
         * socket frame or a poll tick re-rendered Home, Services, Activity and
         * Account together — four trees for one visible screen. State and
         * native views are kept; only React commits are suspended.
         */
        freezeOnBlur: true,
      }}
    >
      <Tabs.Screen name="home" />
      <Tabs.Screen name="services" />
      <Tabs.Screen name="activity" />
      <Tabs.Screen name="account" />
      {/* Legacy screens kept for deep-link routing — hidden from tab bar */}
      <Tabs.Screen name="trips" options={{ href: null }} />
      <Tabs.Screen name="notifications" options={{ href: null }} />
    </Tabs>
    </View>
  );
}

function getStyles(colors: ColorTokens) {
  return StyleSheet.create({
    tabBarWrapper: {
      position: 'absolute',
      bottom: 0,
      left: 0,
      right: 0,
      borderTopLeftRadius: 28,
      borderTopRightRadius: 28,
      borderTopWidth: 1,
      borderTopColor: colors.rimLight,
      shadowColor: '#000',
      shadowOffset: { width: 0, height: -8 },
      shadowOpacity: 0.40,
      shadowRadius: 20,
      elevation: 20,
      overflow: 'hidden',
    },
    topBorder: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      height: 1,
      backgroundColor: colors.rimLight,
      zIndex: 1,
    },
    tabBar: {
      flexDirection: 'row',
      minHeight: TAB_BAR_BASE_HEIGHT,
      alignItems: 'center',
      paddingHorizontal: 4,
      paddingTop: 8,
    },
    tabItem: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      height: '100%',
    },
    tabItemInner: {
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 12,
      paddingVertical: 6,
      gap: 3,
      minHeight: 52,
      borderRadius: 16,
      overflow: 'hidden',
    },
    tabItemActive: {
      backgroundColor: `${colors.primary}14`,
      borderRadius: 16,
    },
    iconWrap: {
      width: 22,
      height: 22,
      alignItems: 'center',
      justifyContent: 'center',
    },
    iconLayer: {
      textAlign: 'center',
    },
    tabLabel: {
      fontFamily: fonts.labelCaps,
      fontSize: 10,
      lineHeight: 14,
      letterSpacing: 0.6,
    },
  });
}
