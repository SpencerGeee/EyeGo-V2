import React from 'react';
import { View, StyleSheet, Pressable, Platform } from 'react-native';
import { Tabs } from 'expo-router';
import { BottomTabBarProps } from '@react-navigation/bottom-tabs';
import Animated from 'react-native-reanimated';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { fonts, spacing } from '@eyego/config';
import { Text, usePressScale , smoothScreenLayout, ChromeBlurFill } from '@eyego/ui';
import { useColors, type DriverColors } from '../../utils/useColors';
import { useDriverStore } from '../../stores/driver.store';

// Liquid Glass — only available on iOS 26+; fails silently if not installed
let LiquidGlassView: React.ComponentType<any> | null = null;
let isLiquidGlassSupported = false;
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const lg = require('@callstack/liquid-glass');
  LiquidGlassView = lg.LiquidGlassView ?? null;
  isLiquidGlassSupported = lg.isLiquidGlassSupported ?? false;
} catch {
  // package not yet installed or platform unsupported — use expo-blur fallback
}

type TabRoute = 'home' | 'trips' | 'earnings' | 'notifications' | 'profile' | 'quests';

const TAB_ICONS: Record<TabRoute, { active: keyof typeof Ionicons.glyphMap; inactive: keyof typeof Ionicons.glyphMap }> = {
  home: { active: 'map', inactive: 'map-outline' },
  trips: { active: 'time', inactive: 'time-outline' },
  earnings: { active: 'wallet', inactive: 'wallet-outline' },
  notifications: { active: 'notifications', inactive: 'notifications-outline' },
  profile: { active: 'person', inactive: 'person-outline' },
  quests: { active: 'trophy', inactive: 'trophy-outline' },
};

const TAB_LABELS: Record<TabRoute, string> = {
  home: 'Drive',
  trips: 'Trips',
  earnings: 'Earnings',
  notifications: 'Alerts',
  profile: 'Profile',
  quests: 'Quests',
};

/** Renders the glassmorphism / Liquid Glass background layer */
function GlassLayer({ isDark, colors }: { isDark: boolean; colors: DriverColors }) {
  if (isLiquidGlassSupported && LiquidGlassView) {
    return <LiquidGlassView style={StyleSheet.absoluteFill} colorScheme={isDark ? 'dark' : 'light'} />;
  }
  if (Platform.OS === 'ios') {
    /**
     * `ChromeBlur`, not `BlurView`: the home tab is a full-bleed map, so this
     * bar is a full-width blur sampling live map tiles for as long as the
     * driver is online. On a device that has measured itself as struggling it
     * falls back to the same flat chrome fill Android already uses. See
     * ChromeBlur.
     */
    return (
      <ChromeBlurFill
        intensity={80}
        tint={isDark ? 'systemChromeMaterialDark' : 'systemChromeMaterialLight'}
        fallbackColor={isDark ? 'rgba(6, 15, 26, 0.94)' : 'rgba(255, 255, 255, 0.92)'}
      />
    );
  }
  return (
    <View
      style={[
        StyleSheet.absoluteFill,
        { backgroundColor: isDark ? 'rgba(6, 15, 26, 0.92)' : 'rgba(255, 255, 255, 0.85)' },
      ]}
    />
  );
}

function TabItem({ routeName, isFocused, onPress, colors, styles }: {
  routeName: TabRoute;
  isFocused: boolean;
  onPress: () => void;
  colors: DriverColors;
  styles: ReturnType<typeof makeStyles>;
}) {
  const press = usePressScale();
  const icons = TAB_ICONS[routeName];
  const animStyle = press.style;

  return (
    <Pressable
      onPress={onPress}
      {...press.handlers}
      style={styles.tabItem}
      accessibilityRole="button"
      accessibilityLabel={TAB_LABELS[routeName]}
      accessibilityState={{ selected: isFocused }}
    >
      <Animated.View style={[
        styles.tabItemInner,
        isFocused && styles.tabItemActive,
        animStyle,
      ]}>
        <Ionicons
          name={isFocused ? icons.active : icons.inactive}
          size={20}
          color={isFocused ? colors.primary : colors.onSurfaceVariant}
        />
        {isFocused && (
          <Text style={styles.tabLabel} numberOfLines={1}>
            {TAB_LABELS[routeName]}
          </Text>
        )}
      </Animated.View>
    </Pressable>
  );
}

function CustomTabBar({ state, navigation }: BottomTabBarProps) {
  const colors = useColors();
  const theme = useDriverStore(s => s.theme);
  const isDark = theme !== 'light';
  const styles = React.useMemo(() => makeStyles(colors), [colors]);

  return (
    <View style={styles.tabBarWrapper}>
      <GlassLayer isDark={isDark} colors={colors} />
      <View style={styles.topBorder} />
      <View style={styles.tabBar}>
        {state.routes.map((route, index) => {
          const isFocused = state.index === index;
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
              routeName={route.name as TabRoute}
              isFocused={isFocused}
              onPress={handlePress}
              colors={colors}
              styles={styles}
            />
          );
        })}
      </View>
    </View>
  );
}

export default function TabLayout() {
  return (
    <Tabs
      /* Same wrapper as the root stack — see the rider's tab layout. */
      screenLayout={smoothScreenLayout}
      tabBar={(props) => <CustomTabBar {...props} />}
      screenOptions={{
        headerShown: false,
        /**
         * THE WHITE BACKGROUND ON QUESTS, TRIPS, EARNINGS AND ALERTS.
         *
         * BUGFIX ("on the driver app, when I go to the quests page and the other
         * pages, the background is pure white which is wrong... the skia
         * background is the core identity of the apps").
         *
         * Bottom-tabs v7 renamed `sceneContainerStyle` → `sceneStyle`. The
         * driver never set either, so every tab scene kept the navigation
         * theme's default — opaque white — sitting between the screen and the
         * root <AppBackground />. The rider set this a while back (its tab
         * layout says so in the same words); the driver was simply never given
         * the same line, which is why the two apps disagreed on a screen that
         * is otherwise identical.
         *
         * `home.tsx` was the only driver tab that looked right, and it looked
         * right for the wrong reason: it mounts its own AppBackground, which
         * painted over the white. The five tabs that trusted the root
         * background got the white. So this is the fix for all of them, and it
         * is what lets those screens stop mounting backgrounds of their own.
         */
        sceneStyle: { backgroundColor: 'transparent' },
        /**
         * A TAB YOU ARE NOT LOOKING AT STOPS THINKING.
         *
         * Worst case for the driver: every tab stays mounted for the session,
         * so without this a single GPS fix re-rendered Home, Quests, Trips,
         * Earnings, Alerts and Profile together — six trees for one visible
         * screen, once a second, all day.
         */
        freezeOnBlur: true,
      }}
    >
      <Tabs.Screen name="home" />
      <Tabs.Screen name="quests" />
      <Tabs.Screen name="trips" />
      <Tabs.Screen name="earnings" />
      <Tabs.Screen name="notifications" />
      <Tabs.Screen name="profile" />
    </Tabs>
  );
}

const makeStyles = (colors: DriverColors) => StyleSheet.create({
  tabBarWrapper: {
    position: 'absolute',
    bottom: 24,
    left: spacing['2xl'],
    right: spacing['2xl'],
    borderRadius: 28,
    borderWidth: 1,
    borderColor: `${colors.primary}22`,
    shadowColor: colors.primary,
    shadowOffset: { width: 0, height: 12 },
    shadowOpacity: 0.30,
    shadowRadius: 24,
    elevation: 20,
    overflow: 'hidden',
  },
  topBorder: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    height: 1,
    backgroundColor: `${colors.primary}30`,
    zIndex: 1,
  },
  tabBar: {
    flexDirection: 'row',
    height: 56,
    alignItems: 'center',
    paddingHorizontal: 4,
  },
  tabItem: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    height: '100%',
    minWidth: 0,
  },
  tabItemInner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 6,
    paddingVertical: 6,
    gap: 3,
    minHeight: 36,
    borderRadius: 16,
    overflow: 'hidden',
  },
  tabItemActive: {
    backgroundColor: `${colors.primary}20`,
  },
  tabLabel: {
    fontFamily: fonts.semiBold,
    fontSize: 10,
    lineHeight: 13,
    color: colors.primary,
    flexShrink: 0,
  },
});
