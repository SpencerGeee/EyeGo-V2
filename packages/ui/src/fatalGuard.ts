type Handler = (error: unknown, isFatal?: boolean) => void;

/** expo-updates rolls a broken update back on a fatal error this early; let it. */
const LAUNCH_WINDOW_MS = 12_000;

/**
 * An error in a timer, socket frame or tap handler must not end the app.
 *
 * React Native tears the whole UI down on one: the rider was left on a blank
 * white window when a trip was cancelled (Android run 50058492957). Render
 * errors never come here; the error boundary shows its restart screen. After
 * launch, report the error and carry on, as a web page would.
 */
export function installFatalGuard(report: (error: unknown) => void): void {
  const utils = (globalThis as { ErrorUtils?: { getGlobalHandler(): Handler; setGlobalHandler(h: Handler): void } }).ErrorUtils;
  if (__DEV__ || !utils) return;
  const startedAt = Date.now();
  const previous = utils.getGlobalHandler();
  utils.setGlobalHandler((error, isFatal) => {
    if (isFatal) report(error);
    if (!isFatal || Date.now() - startedAt < LAUNCH_WINDOW_MS) return previous?.(error, isFatal);
    console.error('[FatalGuard] kept running after:', error instanceof Error ? error.stack ?? error.message : error);
  });
}
