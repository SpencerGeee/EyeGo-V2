// Primitives
export { Text } from './Text';
export { Pressable } from './Pressable';
export type { TextVariant } from './Text';

// Theming
export { ColorsProvider, useThemedColors } from './ColorsContext';

// Inputs & Forms
export { Button } from './Button';
export { BrandIntro } from './BrandIntro';
export { OutcomeSheet, type OutcomeSheetProps, type OutcomeRow } from './OutcomeSheet';
export { Input } from './Input';
export { OTPInput } from './OTPInput';
export type { OTPInputRef } from './OTPInput';
export type { ButtonVariant, ButtonSize } from './Button';

// Layout & Display
export { Card } from './Card';
export { GlassCard } from './GlassCard';
export { Skeleton } from './Skeleton';
// A figure that has not loaded must not render as zero — see the note in the file.
export { SkeletonValue } from './SkeletonValue';
export { Avatar } from './Avatar';
export { Toggle } from './Toggle';
export { Radio } from './Radio';
export { EmptyState } from './EmptyState';
export { Screen, ScreenHeader, LargeTitle, ListSection, ListRow, SkeletonRows } from './page/Page';
export type { ScreenProps, ScreenHeaderProps, ListSectionProps, ListRowProps } from './page/Page';
export { QueryBoundary } from './QueryBoundary';
export { OfflineBanner } from './OfflineBanner';
export type { OfflineBannerProps } from './OfflineBanner';
export type { QueryBoundaryProps } from './QueryBoundary';
export { AnnouncementBanner } from './AnnouncementBanner';
export type { AnnouncementBannerProps, AnnouncementLevel } from './AnnouncementBanner';
export { Loader } from './Loader';
export { ShinyText } from './ShinyText';

// Badges & Status
export { CarMarker } from './CarMarker';
export type { CarMarkerProps } from './CarMarker';
export { SwipeToConfirm } from './SwipeToConfirm';
export type { SwipeToConfirmProps } from './SwipeToConfirm';
export { TierBadge } from './TierBadge';
export { getTierTheme, normalizeTier, tierToWire, RIDER_TIERS } from './tierTheme';
export type { TierId, TierTheme } from './tierTheme';
export { StatusBadge, BOOKING_STATUS_LABELS, bookingStatusLabel } from './StatusBadge';
export { SeatBadge } from './SeatBadge';

// Ride Components
export { SeatBar } from './SeatBar';
export { TierSelector } from './TierSelector';
export { DriverInfoCard } from './DriverInfoCard';
export { AnimatedFareText } from './AnimatedFareText';
export { RollingDigits } from './RollingDigits';
// Moti with the platform's spring instead of Reanimated 3's bouncy default —
// import from here, never from 'moti'. See Motion.tsx.
export { MotiView, MotiText, AnimatePresence } from './Motion';
export { RideCard } from './RideCard';

// Premium Effects
export { GradientGlowBorder, PREMIUM_RING_COLORS, PREMIUM_RING_LOCATIONS, RING_PALETTES } from './effects/GradientGlowBorder';
export type { GradientGlowBorderHandle, RingPalette } from './effects/GradientGlowBorder';
export { LightfallBackground } from './effects/LightfallBackground';
export type { LightfallBackgroundProps } from './effects/LightfallBackground';
export { CardAuroraGlow } from './effects/CardAuroraGlow';
export type { CardAuroraGlowProps } from './effects/CardAuroraGlow';
export { LightPillarBackground } from './effects/LightPillarBackground';
export type { LightPillarBackgroundProps } from './effects/LightPillarBackground';
export { AmbientRotationProvider, useAmbientRotation } from './effects/useAmbientRotation';
export { GlassSurface } from './effects/GlassSurface';
export { ChromeBlur, ChromeBlurFill } from './effects/ChromeBlur';
export { loopingLayerProps, staticLoopingLayerProps } from './effects/hardwareTexture';
export { useLoopsActive } from './effects/useLoopsActive';
export { useFrameHealth, gradeFrameHealth } from './effects/useFrameHealth';
export { FrameHealthBadge } from './effects/FrameHealthBadge';
export type { FrameHealth } from './effects/useFrameHealth';
export { LensSheen } from './effects/LensSheen';
export { GlowSearchInput, GlowSearchPressable } from './effects/GlowSearchInput';
export { usePerformanceTier } from './effects/usePerformanceTier';
export type { PerformanceTier } from './effects/usePerformanceTier';
export { AppBackground } from './effects/AppBackground';
export { setBackgroundBusy, subscribeBackgroundBusy, backgroundScrollPauseProps } from './effects/backgroundActivity';
export { useShaderSlot, shaderSlotWaiters } from './effects/shaderSlot';
export { MorphProvider, MorphSource, MorphTarget, MorphBackSwipeDetector, useMorph, useMorphOptional, morphSurfaceHidden } from './morph';
export type { MorphRect, MorphSourceHandle } from './morph';
export { PulseRing } from './effects/PulseRing';

// Animation Primitives
// The press-down scale for every touchable. Never hand-roll a withSpring for a
// press — see usePressScale.ts for what that drifted into.
export { usePressScale } from './usePressScale';
export { Entrance, StaggerList, AnimatedList } from './animations';
export type { EntranceProps, EntranceAnimation, ExitAnimation, StaggerListProps, AnimatedListProps } from './animations';
export type { PulseRingProps } from './effects/PulseRing';
export { AnimatedCheckmark } from './effects/AnimatedCheckmark';
export type { AnimatedCheckmarkProps } from './effects/AnimatedCheckmark';
export { PanelSheet, InlayPanel, usePanelMotion, usePanelLifecycle, panelSpring } from './panel';
export type { PanelSheetProps, InlayPanelProps, PanelState, PanelSnapPoints, PanelMotionOptions } from './panel';
export {
  MorphSheet,
  MORPH_SHEET_SPRING,
  SnapSheet,
  SheetMetricsProvider,
  useSheetMetrics,
  useCreateSheetMetrics,
  createSheetMetrics,
} from './panel';
export type { MorphSheetProps, SnapSheetProps, SheetMetrics } from './panel';
export { MorphCTA } from './MorphCTA';
export type { MorphCTAProps } from './MorphCTA';
export {
  sheetContentLayout,
  rowLayout,
  contentEnter,
  contentExit,
} from './motion/layoutTransitions';
export { Reveal, revealEnter, revealExit } from './motion/Reveal';
export { Celebrate, WalkDots } from './motion/SignatureMoments';
export { LottieMoment } from './motion/LottieMoment';
export type { LottieMomentName, LottieMomentProps } from './motion/LottieMoment';
export { depthIncoming, depthOutgoing, depthEnter, depthEnterAfter, depthEnterBack, depthExit, useDepthMotion } from './motion/depth';
export type { DepthDirection } from './motion/depth';
export { Cascade, type CascadeStrength } from './motion/Cascade';

/**
 * THE SMOOTHNESS SYSTEM — one import path for the whole of it.
 * See packages/ui/src/motion/smooth/index.ts for what it is and how to adopt it.
 */
export {
  SmoothScreen,
  SmoothDefer,
  SmoothIn,
  SmoothSection,
  useSmoothScreen,
  useSettled,
  goDeeper,
  goLateral,
  goInstead,
  goBack,
  goOut,
  goFresh,
  enableSmoothNavigation,
  SmoothNavigationProvider,
  smoothScreenLayout,
  isTransitioning,
  beginTransition,
  subscribeTransition,
  afterTransition,
  TRANSITION_MS,
} from './motion/smooth';
export type { SmoothScreenProps, SmoothScreenState, SmoothInProps, SmoothNavigationProviderProps } from './motion/smooth';

/**
 * THE NOTICE SYSTEM — the in-app replacement for 143 blocking OS modals.
 * See packages/ui/src/notify/notice.ts for the classification that produced it.
 */
export {
  notify,
  notifySuccess,
  notifyInfo,
  dismissNotice,
  subscribeNotices,
  currentNotice,
  reportNetwork,
} from './notify/notice';
export type { Notice, NoticeTone, NotifyOptions } from './notify/notice';
export { NoticeHost } from './notify/NoticeHost';
/**
 * Wrap ANY root-mounted floating surface in this. On iOS a root sibling of the
 * navigator is underneath every native modal — see the header for the whole
 * story. This is why the driver's toast "only showed on the homepage".
 */
export { OverlayPortal } from './notify/OverlayPortal';

/**
 * Dialling and texting that cannot fail silently. Use these instead of
 * `Linking.openURL('tel:…')` anywhere a failure matters — see
 * packages/ui/src/safety/dial.ts for the five SOS call sites that did not.
 */
export { callNumber, messageNumber } from './safety/dial';

/**
 * The release gate — the only way to stop a native build that is already
 * installed on a phone. See packages/ui/src/gate/ReleaseGate.tsx.
 */
export { ReleaseGate } from './gate/ReleaseGate';
export type { ReleaseGateProps } from './gate/ReleaseGate';
export { ConsentGate } from './gate/ConsentGate';
export type { ConsentGateProps } from './gate/ConsentGate';

/**
 * The map+sheet shell. Lifted out of apps/rider so the driver's surface is the
 * same object rather than a second implementation — see the note in sheetSlot.
 */
export { MapSheetHost } from './shell/MapSheetHost';
export type { MapSheetHostProps, SheetChrome } from './shell/MapSheetHost';
export { SheetContent, SheetSections, useSheetSlots } from './shell/sheetSlot';
export type { SheetContentProps, SheetSectionsProps } from './shell/sheetSlot';
export { useBiometricGate, BiometricLock } from './security/BiometricGate';
export { WaitingMeter } from './WaitingMeter';
export type { WaitingMeterProps } from './WaitingMeter';
export { installFatalGuard } from './fatalGuard';
