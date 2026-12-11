import axios, { AxiosInstance, AxiosRequestConfig, InternalAxiosRequestConfig } from 'axios';
// Every failed request leaves this file wearing a message a rider can read.
// See `humanize` at the bottom of the interceptor chain.
import { describeError, looksMachineWritten } from '@eyego/utils';

/**
 * Resolve the API base URL at runtime.
 *
 * In development Expo always knows the machine's current IP through its dev-server
 * host URI (e.g. "192.168.1.42:8081"). We strip the port and attach the API port
 * so the URL stays correct even when your Wi-Fi IP changes between sessions.
 *
 * Priority:
 *   1. Auto-detected from Expo dev-server host (DEV only)
 *   2. EXPO_PUBLIC_API_URL env var
 *   3. localhost fallback
 */
function resolveBaseUrl(): string {
  if (typeof __DEV__ !== 'undefined' && __DEV__) {
    try {
      // expo-constants is available in every Expo app at runtime
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const Constants = require('expo-constants').default;
      const hostUri: string | undefined =
        Constants.expoConfig?.hostUri ??
        (Constants.manifest2 as any)?.extra?.expoGo?.debuggerHost ??
        (Constants.manifest as any)?.debuggerHost;

      if (hostUri) {
        const host = hostUri.split(':')[0]; // "192.168.1.42:8081" → "192.168.1.42"
        if (host && host !== 'localhost' && host !== '127.0.0.1') {
          const port = process.env.EXPO_PUBLIC_API_PORT ?? '3000';
          return `http://${host}:${port}/v1`;
        }
      }
    } catch (_) {
      // Not running inside Expo (unit tests, SSR) — fall through
    }
  }
  return process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:3000/v1';
}

const BASE_URL = resolveBaseUrl();

// In production builds, warn about HTTP (but don't crash — sideloaded dev builds
// on a LAN need HTTP since there's no HTTPS cert for a local IP).
if (typeof __DEV__ !== 'undefined' && !__DEV__ && BASE_URL.startsWith('http://')) {
  console.warn(
    '[EyeGo] API base URL is HTTP. For production App Store builds, set EXPO_PUBLIC_API_URL to an https:// URL.',
  );
}

// Token storage callbacks — set by the app on boot
let getAccessToken: (() => string | null) = () => null;
let getRefreshToken: (() => string | null) = () => null;
let onTokenRefreshed: ((tokens: { accessToken: string; refreshToken: string }) => void) = () => {};
let onLogout: (() => void) = () => {};
let getRefreshUrl: (() => string) = () => '/auth/refresh';

export function configureApiClient(opts: {
  getAccessToken: () => string | null;
  getRefreshToken: () => string | null;
  onTokenRefreshed: (tokens: { accessToken: string; refreshToken: string }) => void;
  onLogout: () => void;
  getRefreshUrl?: () => string;
}) {
  getAccessToken = opts.getAccessToken;
  getRefreshToken = opts.getRefreshToken;
  onTokenRefreshed = opts.onTokenRefreshed;
  onLogout = opts.onLogout;
  if (opts.getRefreshUrl) getRefreshUrl = opts.getRefreshUrl;
  logoutCalled = false;
}

/**
 * The cold-start gate: hold every request until the session has been read back
 * out of SecureStore.
 *
 * BUGFIX (same report as the query-cache note in the rider's `_layout.tsx`:
 * "reopening the app mid-trip made me sign in again"). Both apps configure this
 * client and THEN call `loadFromStorage()`, which is asynchronous — SecureStore
 * has no synchronous read. For the handful of hundreds of milliseconds in
 * between, `getAccessToken()` and `getRefreshToken()` both answer `null` even
 * though a perfectly valid 30-day session is sitting on disk.
 *
 * Any request that went out in that window carried no Authorization header,
 * came back 401, and hit the refresh path — where "no refresh token available"
 * is classified as a DEFINITIVE rejection (`AuthRefreshRejected`) and logs the
 * user out. A store that had not finished loading was indistinguishable from a
 * store with nothing in it, so the app concluded the session had ended on the
 * strength of not having looked yet.
 *
 * "I have not read it yet" must never be reported as "there is nothing there".
 * The gate is one-shot: once it resolves the reference is dropped, so the steady
 * state costs nothing per request.
 */
let authReady: Promise<void> | null = null;
/** The real load, without the 5 s ceiling: see the refresh path. */
let authLoaded: Promise<void> = Promise.resolve();
export function setAuthReadyGate(promise: Promise<void>): void {
  authLoaded = promise.catch(() => undefined);
  // Never let a rejected/hung bootstrap wedge the whole client: a 5 s ceiling
  // means the worst case is the old behaviour, not a permanently mute app.
  authReady = Promise.race([
    promise.catch(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, 5000)),
  ]).then(() => {
    authReady = null;
  });
}

/**
 * Override the API base URL at runtime (e.g. from SecureStore).
 * Used in sideloaded production builds where the PC LAN IP isn't known at
 * build time. Call before any API requests are made.
 */
export function setApiBaseUrl(url: string): void {
  apiClient.defaults.baseURL = url;
}

/**
 * WHO IS CALLING, AND WHICH BUILD.
 *
 * Every request carries the app name and its native version. Two things need
 * it and neither can work without it:
 *
 *   1. The force-upgrade gate. A native build that is already in a store cannot
 *      be recalled — the only lever is refusing to serve it. The API compares
 *      this against `minSupportedVersion` and answers 426 on write routes, so a
 *      client too old to be trusted with money or dispatch is stopped at the
 *      boundary rather than left to misbehave.
 *   2. Crash triage. A Sentry issue that does not name the build it came from
 *      is a report you cannot act on.
 *
 * The version reported is `expoConfig.version` — the one in app.json — rather
 * than a native query, so this needs no extra native module. The caveat that
 * comes with that: an OTA update ships its own app.json, so an OTA CAN move
 * this number without the installed binary changing. That is survivable only
 * because of the standing rule in this project that the version is bumped for
 * native changes; an OTA must leave it alone. If that rule is ever broken, the
 * gate starts measuring the wrong thing, and `expo-application`'s
 * `nativeApplicationVersion` is the correct replacement.
 */
function clientIdentity(): { app: string; version: string; platform: string } {
  try {
    // Guarded: this module is also imported by the admin console's Node
    // process, where neither of these exists.

    const { Platform } = require('react-native');

    const Constants = require('expo-constants').default;
    const slug = String(Constants?.expoConfig?.slug ?? '');
    return {
      app: slug.includes('driver') ? 'driver' : slug.includes('rider') ? 'rider' : '',
      version: String(Constants?.expoConfig?.version ?? ''),
      platform: String(Platform?.OS ?? ''),
    };
  } catch {
    return { app: '', version: '', platform: '' };
  }
}

const IDENTITY = clientIdentity();

export const apiClient: AxiosInstance = axios.create({
  baseURL: BASE_URL,
  timeout: 15000,
  headers: {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    ...(IDENTITY.app ? { 'x-eyego-app': IDENTITY.app } : {}),
    ...(IDENTITY.version ? { 'x-eyego-version': IDENTITY.version } : {}),
    ...(IDENTITY.platform ? { 'x-eyego-platform': IDENTITY.platform } : {}),
  },
});

/** What this build reports itself as. Exported so the upgrade gate can show it. */
export const clientBuild = IDENTITY;

// Attach JWT to every request. Async so the auth-ready gate above can hold the
// very first requests of a cold start until the stored session is in memory —
// see setAuthReadyGate for why sending one token-less request is enough to log
// a mid-trip rider out.
apiClient.interceptors.request.use(async (config: InternalAxiosRequestConfig) => {
  if (authReady) await authReady;
  let token = getAccessToken();
  // Refresh BEFORE expiry, not after a 401 (run 48767984711 #3: a driver's
  // offer-ack 401'd, the reactive refresh landed after the 35 s ack window and
  // the offer was dropped). A failed early refresh falls through to the 401 path.
  if (token && expiresWithin(token, 60)) {
    token = await refreshAccessToken().catch(() => token);
  }
  if (token && config.headers) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

// Token refresh on 401 — Promise-based lock prevents duplicate refresh calls
// when multiple requests 401 simultaneously (avoids refresh token rotation race).
let refreshPromise: Promise<string> | null = null;
let logoutCalled = false;

/**
 * Thrown only when the server has definitively refused the refresh token, as
 * opposed to us being unable to reach the server at all. The distinction is the
 * difference between "your session ended" and "you went through a tunnel", and
 * only the former may log the user out.
 */
class AuthRefreshRejected extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthRefreshRejected';
  }
}

/** True when the JWT's `exp` is less than `secs` away. Unreadable → false (let the server decide). */
function expiresWithin(token: string, secs: number): boolean {
  try {
    const b64 = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const { exp } = JSON.parse(globalThis.atob(b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), '=')));
    return typeof exp === 'number' && exp - secs <= Date.now() / 1000;
  } catch {
    return false;
  }
}

/** One refresh at a time: concurrent callers piggyback (refresh-token rotation race). */
function refreshAccessToken(): Promise<string> {
  if (!refreshPromise) {
    refreshPromise = (async (): Promise<string> => {
          let storedRefresh = getRefreshToken();
          // The 5 s gate can lapse before SecureStore answers on a slow phone; the
          // token-less request 401s, and "not read yet" was taken for "no session"
          // (run 48041360857: both apps signed out on relaunch, no refresh sent).
          if (!storedRefresh) {
            await Promise.race([authLoaded, new Promise((r) => setTimeout(r, 30000))]);
            storedRefresh = getRefreshToken();
          }
          if (!storedRefresh) throw new AuthRefreshRejected('No refresh token available');

          // Retry the refresh itself through transient failures. Access tokens
          // live 15 minutes, so this call fires roughly every 15 minutes for the
          // whole session — on a phone that is regularly in and out of signal,
          // on a bus, that is a lot of chances to catch one bad moment.
          let lastErr: unknown;
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              const { data } = await axios.post(
                `${apiClient.defaults.baseURL}${getRefreshUrl()}`,
                { refreshToken: storedRefresh },
                { timeout: 15000 },
              );
              const { accessToken, refreshToken: newRefresh } = data.data;
              logoutCalled = false;
              onTokenRefreshed({ accessToken, refreshToken: newRefresh });
              return accessToken;
            } catch (e: any) {
              lastErr = e;
              const status = e?.response?.status;
              // The server has actually rejected this refresh token (expired,
              // revoked outside the grace window, malformed). Retrying cannot
              // help and the session really is over.
              if (status === 401 || status === 403) {
                throw new AuthRefreshRejected('Refresh token rejected');
              }
              // Network error, timeout or 5xx — the token is probably still
              // perfectly good, we just could not reach the server.
              if (attempt < 2) {
                await new Promise((r) => setTimeout(r, Math.pow(2, attempt) * 1000));
              }
            }
          }
          throw lastErr;
    })().finally(() => {
      refreshPromise = null;
    });
  }
  return refreshPromise;
}

apiClient.interceptors.response.use(
  (response) => response,
  async (error) => {
    const original = error.config as AxiosRequestConfig & { _retry?: boolean };

    if (error.response?.status === 401 && !original._retry) {
      original._retry = true;

      try {
        const newToken = await refreshAccessToken();
        if (original.headers) original.headers.Authorization = `Bearer ${newToken}`;
        return apiClient(original);
      } catch (refreshError) {
        // BUGFIX ("the app logs me out after some time", reported on both the
        // rider and the driver app). This used to log out on ANY refresh
        // failure. The refresh call fires every ~15 minutes when the access
        // token expires, and a single unreachable-server moment — walking into
        // a lift, a 3s server hiccup, switching from Wi-Fi to mobile data —
        // threw, hit this catch, and wiped SecureStore. The refresh token was
        // valid for 30 days the entire time; nothing about the session had
        // actually ended.
        //
        // A failure to ASK is not an answer of "no". Only tear the session down
        // when the server has genuinely rejected the token; otherwise surface
        // the original error and leave the credentials alone, so the next
        // request (or the next screen focus) simply tries again.
        if (refreshError instanceof AuthRefreshRejected) {
          if (!logoutCalled) {
            logoutCalled = true;
            onLogout();
          }
          return Promise.reject(humanize(error));
        }
        /**
         * A REFRESH WE COULD NOT SEND IS A CONNECTIVITY FAILURE, NOT A 401.
         *
         * BUGFIX ("after switching apps the rider acts like it's not connecting
         * — balance, top-up and payment methods all empty — while the driver
         * works"). iOS suspends the rider (it has no background mode), the
         * 15-minute token lapses, and the first requests back from the app
         * switcher 401 and race a refresh over sockets iOS has just torn down.
         * When that refresh failed transiently this re-threw the ORIGINAL 401 —
         * and the rider's query client, correctly, never retries a 401. Every
         * screen froze in `error` until something remounted it.
         *
         * The refresh's own error is the truth: nothing was refused, we simply
         * could not ask. As a network error it is retried like any other.
         */
        return Promise.reject(humanize(refreshError as any));
      }
    }

    // Retry on network error or 5xx (up to 3 times with exponential backoff).
    //
    // ONLY for requests that are safe to send twice. This used to retry every
    // method, which is how one tap on the driver's "Publish trip" button became
    // two trips in the rider's list (one of them wearing the positional "TOP
    // PICK" badge): a POST whose response is lost to a flaky phone network has
    // still been received and committed by the server, and the retry created a
    // second Trip row. Nothing downstream could tell the two apart — they are
    // genuinely distinct trips as far as the database is concerned.
    //
    // A write is only replayable if the server can recognise the replay. That
    // means either the method is idempotent by definition, or the caller sent
    // an Idempotency-Key that middleware/idempotency.js can dedupe against.
    // Everything else fails once and surfaces the error, which the caller can
    // retry deliberately.
    const retryCount = (original as any)._retryCount ?? 0;
    const isNetworkError = !error.response;
    const isServerError = error.response?.status >= 500;
    const method = (original.method ?? 'get').toLowerCase();
    const hasIdempotencyKey = Boolean(
      (original.headers as Record<string, unknown> | undefined)?.['Idempotency-Key']
    );
    const isReplayable =
      method === 'get' || method === 'head' || method === 'options' || hasIdempotencyKey;

    /**
     * "A request with this Idempotency-Key is already being processed."
     *
     * BUGFIX (group pay-for-all failing with exactly that message).
     *
     * This is OUR OWN retry colliding with OUR OWN first attempt. A slow write
     * — pay-for-all charges every booking on the trip and waits on Paystack —
     * outlives the network timeout, we retry after 1s, and the server, entirely
     * correctly, sees the first attempt still in flight and answers 409
     * IDEMPOTENCY_IN_PROGRESS. The rider is shown a raw conflict message for a
     * payment that is at that moment succeeding.
     *
     * Waiting is the right answer, and it is safe for the same reason the retry
     * was allowed at all: the key means the server can recognise the replay.
     * Once the original finishes, the next attempt is served its cached
     * response instead of charging anyone twice.
     */
    const isIdempotencyInFlight =
      error.response?.status === 409 &&
      ((error.response?.data as any)?.code === 'IDEMPOTENCY_IN_PROGRESS' ||
        (error.response?.data as any)?.error?.code === 'IDEMPOTENCY_IN_PROGRESS');

    if (
      isReplayable &&
      (isNetworkError || isServerError || isIdempotencyInFlight) &&
      retryCount < 3 &&
      !original._retry
    ) {
      (original as any)._retryCount = retryCount + 1;
      const delay = Math.pow(2, retryCount) * 1000; // 1s, 2s, 4s
      await new Promise((resolve) => setTimeout(resolve, delay));
      return apiClient(original);
    }

    return Promise.reject(humanize(error));
  }
);

/**
 * THE LAST THING THAT HAPPENS TO A FAILED REQUEST.
 *
 * Both apps are full of `Alert.alert('Error', (err as Error).message)` and
 * `err?.response?.data?.message ?? err.message ?? '…'` — around forty sites.
 * Every one of them is correct right up to the moment the server does not
 * answer in prose, at which point the rider is shown "Request failed with
 * status code 409" or "Network Error". That is the whole of bug report #9, and
 * patching forty call sites would leave the forty-first.
 *
 * So the fix is here, once: by the time an error escapes this interceptor its
 * `message` is already the sentence we want a human to read. Existing call
 * sites need no change and new ones cannot get it wrong by accident.
 *
 * Nothing is lost. The original string moves to `technicalMessage`, and the
 * structured form lands on `friendly` for callers that want the title, the
 * code, or `retryable` — see `describeError` in @eyego/utils.
 */
function humanize(error: any): any {
  try {
    if (!error || error.__humanized) return error;
    const friendly = describeError(error);
    // Keep the raw string reachable for logs and crash reporting.
    error.technicalMessage = typeof error.message === 'string' ? error.message : null;
    error.friendly = friendly;
    error.message = friendly.message;
    error.userTitle = friendly.title;
    error.retryable = friendly.retryable;
    error.__humanized = true;

    /**
     * The other half of the same problem. Many call sites read
     * `err.response.data.message` FIRST and only fall back to `err.message`, so
     * fixing `err.message` alone leaves them showing whatever the server sent.
     *
     * Server copy is usually prose (AppError messages are written for riders)
     * and is left exactly as it is — it is more specific than anything we could
     * substitute. It is replaced ONLY when it reads as machine output: a bare
     * SCREAMING_SNAKE code, a Prisma message, a serialized payload. The raw
     * value is preserved next to it.
     */
    const data = error.response?.data;
    if (data && typeof data === 'object') {
      const serverMsg = data.message ?? data.error;
      if (typeof serverMsg === 'string' && looksMachineWritten(serverMsg)) {
        data.technicalMessage = serverMsg;
        data.message = friendly.message;
      }
    }
  } catch {
    // Never let the thing that formats an error become an error.
  }
  return error;
}
