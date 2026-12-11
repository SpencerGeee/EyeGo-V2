import { apiClient } from './client';
import { EarningsBreakdownSchema, DriverWalletBalanceSchema, assertShape } from './schemas';
import type { ApiResponse } from '@eyego/types';
import type { TripDriver } from '@eyego/types';
import type { AwayOutcome } from './bookings.api';

/**
 * Destination mode — the driver's "I'm heading home" filter.
 *
 * `expiresAtServerMs` is SERVER time, like every other deadline in this API;
 * render it against `serverNowMs`, never against `Date.now()`.
 */
export interface DestinationMode {
  active: boolean;
  lat: number | null;
  lng: number | null;
  address: string | null;
  expiresAtServerMs: number | null;
  usesToday: number;
  usesRemaining: number;
  maxUsesPerDay: number;
  serverNowMs: number;
}

// ── Driver-facing (used by driver app) ───────────────────────────────────────
export interface DriverProfile {
  id: string;
  name: string;
  phone: string;
  profilePhoto?: string;
  avatarUrl?: string;       // alias for profilePhoto, populated by backend
  dateOfBirth?: string;
  status: string;
  rating: number;
  ratingCount: number;
  totalTrips: number;
  totalEarned: number;
  walletBalancePesewas: number;
  isOnline: boolean;
  isActive: boolean;
  profileComplete: boolean;
  createdAt: string;
  ghanaCardNumber?: string;
  emergencyContact?: { name: string; phone: string; relationship: string };
  navigationApp?: 'google_maps' | 'waze' | 'apple_maps';
  theme?: 'dark' | 'light';
  notificationsEnabled?: boolean;
  vehicles?: Array<{
    id: string;
    make: string;
    model: string;
    year: number;
    plateNumber: string;
    seaterCount: number;
    tier: string;
    colour?: string | null;
    isVerified: boolean;
    isActive: boolean;
  }>;
}

/** The three tiers the fare card prices — see `config/settings.js`. */
export const VEHICLE_TIERS = ['ECO', 'COMFORT', 'PREMIUM'] as const;
export type VehicleTier = (typeof VEHICLE_TIERS)[number];

/** Smallest and largest vehicle a driver may register. Mirrors drivers.service.js. */
export const MIN_SEATER_COUNT = 6; // buses only — mirror of drivers.service.js
export const MAX_SEATER_COUNT = 20;

/** Body of `POST /v1/driver/verify` — see `driverApi.submitVerification`. */
export interface DriverVerificationInput {
  name?: string;
  ghanaCardNumber?: string;
  vehicle: {
    plateNumber: string;
    make: string;
    model: string;
    year: number;
    seaterCount: number;
    tier: VehicleTier;
    colour?: string;
  };
}

export type DriverLevel = 'BRONZE' | 'SILVER' | 'GOLD' | 'PLATINUM';

export interface DriverPerformance {
  /** null until the driver has been offered anything this week. */
  acceptanceRate: number | null;
  /** Last 7 days; null when no trip finished (completed or driver-cancelled). */
  completionRate: number | null;
  cancellationRate: number | null;
  onlineHoursThisWeek: number;
  tripsThisWeek: number;
  earningsThisWeek: number;
  level: DriverLevel;
  completedTrips: number;
  /** null at the top tier. Thresholds live server-side only. */
  nextLevel: DriverLevel | null;
  tripsToNextLevel: number;
  /** Weekly goal in TRIPS (not money). */
  weeklyGoal: number;
  weeklyGoalProgress: number;
}

/**
 * A driver's own standing. Aggregates ONLY — there is deliberately no list of
 * individual ratings on this type.
 *
 * A rating is anonymous, and `recent: { tripId, stars, comment, createdAt }[]`
 * was not: a driver holding a trip id and a timestamp knows exactly which rider
 * left the score, because they drove them. The server no longer returns those
 * rows at all (see `getRatings` in drivers.service.js), so removing the field
 * here keeps the contract honest rather than describing data that is gone.
 */
export interface DriverRatings {
  average: number;
  total: number;
  breakdown: { stars: number; count: number; percentage: number }[];
  compliments: { label: string; count: number; icon: string }[];
  /** Rolling 30-day mean. `average` is null until the window has any ratings. */
  last30Days?: { average: number | null; count: number };
}

export interface DriverDocument {
  id: string;
  type: 'DRIVERS_LICENSE' | 'VEHICLE_INSURANCE' | 'VEHICLE_REGISTRATION' | 'PROFILE_PHOTO' | 'GHANA_CARD';
  status: 'PENDING' | 'VERIFIED' | 'REJECTED' | 'EXPIRED' | 'MISSING';
  expiresAt?: string;
  url?: string;
  rejectionReason?: string;
}

export interface CreateTripPayload {
  // Ad-hoc pickup/destination — the group/on-demand booking model: the driver sets an exact
  // map pickup point and destination for this trip instead of choosing from a predefined route.
  originLat: number;
  originLng: number;
  originName: string;
  destLat: number;
  destLng: number;
  destinationName: string;
  departureTime: string;
  availableSeats: number;
  tier?: 'ECONOMY' | 'COMFORT' | 'PREMIUM';
  vehicleId?: string;
  // Legacy path — an admin-curated fixed route. Still accepted server-side for
  // backward compatibility, but the create-trip screen no longer offers it.
  routeId?: string;
}

export interface DriverTrip {
  id: string;
  shortId?: string;
  /**
   * A PRIVATE RIDE VERSUS A SHARED ONE — the distinction the offline-passenger
   * flow turns on.
   *
   * `!routeId` is how the server derives it (`trip-view.js`), and it is already
   * published on every snapshot; it was simply missing from this type, so the
   * screens that need it had to re-derive it from `routeId` and a truthiness
   * check on `route`. On an on-demand trip the vehicle belongs to the party that
   * hailed it and the driver has no seat to sell — see `assertSeatIsSellable`.
   */
  isOnDemand?: boolean;
  routeId: string;
  route: {
    id: string;
    name: string;
    originName: string;
    destinationName: string;
    originLat: number;
    originLng: number;
    destLat: number;
    destLng: number;
    distanceKm: number;
  };
  departureTime: string;
  departedAt?: string;
  arrivedAt?: string;
  maxSeats: number;
  confirmedSeats: number;
  // UI convenience alias — equals baseFarePesewas from backend
  farePerSeatPesewas: number;
  // Real per-seat commission split, computed server-side (attachFarePerSeat) —
  // use these instead of guessing a commission rate/split client-side.
  commissionRate?: number;
  driverEarningsPerSeatPesewas?: number;
  baseFarePesewas: number;
  // CONFIRMED (dispatch accepted, not yet departed), DRIVER_ASSIGNED (a driver
  // is attached but has not set off — an admin assignment, a reassignment, a
  // claimed scheduled trip) and REASSIGNING (driver bailed pre-boarding,
  // awaiting another driver) all exist in the Prisma schema and are returned by
  // the API. They were missing from this union, so screens comparing against
  // them were flagged as impossible comparisons — which is how a status a
  // driver can genuinely sit in ends up with no button and a greyed-out
  // progress rail. Keep in step with `TripStatus` in @eyego/types.
  status: 'SCHEDULED' | 'FILLING' | 'CONFIRMED' | 'DRIVER_ASSIGNED' | 'DRIVER_EN_ROUTE' | 'ARRIVED_AT_PICKUP' | 'IN_PROGRESS' | 'REASSIGNING' | 'COMPLETED' | 'CANCELLED';
  totalEarningsPesewas?: number;
  bookings?: Array<{
    id: string;
    userId?: string;
    seatNumber?: number;
    /**
     * How many people this ONE row is carrying. An on-demand party of three is a
     * single booking with `seats: 3`; a group/bus seat is a row of one. Absent
     * on legacy rows, which are one seat — always read it through `seatsOf`.
     */
    seats?: number;
    fareAmountPesewas: number;
    paymentStatus: string;
    status: string;
    isOffline: boolean;
    user?: { name: string; phone: string; profilePhoto?: string };
  }>;
  vehicle?: { plateNumber: string; make: string; model: string; tier: string };
  createdAt: string;
}

// ── Dispatch reliability: poll fallback for missed socket/FCM dispatch ────────
// A nearby on-demand rider request the driver can accept (first-come). Mirrors
// the `trip:assigned` socket payload so the dispatch screen params are identical
// whether the request arrived via socket, FCM, or this poll fallback.
export interface PendingTripRequest {
  tripId: string;
  kind: 'REQUEST';
  routeOrigin: string;
  routeDestination: string;
  departureTime: string;
  seatCount: number;
  pickupLat: number;
  pickupLng: number;
}

// An upcoming scheduled ride already owned by this driver — surfaced so the
// driver knows about rides ahead of time.
export interface UpcomingScheduledTrip {
  tripId: string;
  kind: 'SCHEDULED';
  status: string;
  routeOrigin: string;
  routeDestination: string;
  departureTime: string;
  seatCount: number;
  confirmedSeats: number;
  bookedSeats: number;
  pickupLat: number;
  pickupLng: number;
}

/**
 * The three networks Paystack Ghana settles mobile money through, named on the
 * wire exactly as `paystack.client.js` maps them (MOMO_TELECEL is the network
 * formerly branded Vodafone). Shared so the top-up picker and the payout-account
 * form cannot offer different sets.
 */
export type MomoNetwork = 'MOMO_MTN' | 'MOMO_TELECEL' | 'MOMO_AIRTELTIGO';

export const MOMO_NETWORKS: ReadonlyArray<{ value: MomoNetwork; label: string }> = [
  { value: 'MOMO_MTN', label: 'MTN MoMo' },
  { value: 'MOMO_TELECEL', label: 'Telecel Cash' },
  { value: 'MOMO_AIRTELTIGO', label: 'AirtelTigo Money' },
];

export const driverApi = {
  // Profile
  getMe: () =>
    apiClient.get<ApiResponse<DriverProfile>>('/driver/me'),

  updateMe: (data: Partial<Pick<DriverProfile, 'name' | 'avatarUrl' | 'dateOfBirth' | 'profilePhoto'>>) =>
    apiClient.patch<ApiResponse<DriverProfile>>('/driver/me', data),

  /**
   * Record consent against the DRIVER row.
   *
   * Not `userApi.acceptTerms()`: that posts to /user/me/accept-terms, whose
   * middleware accepts a PASSENGER token only, so a driver calling it came
   * back 401 'Invalid token role' and the consent gate never lifted. A
   * driver is its own identity — not a row hanging off User — so consent is
   * written on Driver, and getMe() reads these same four columns back.
   */
  acceptTerms: () =>
    apiClient.post<ApiResponse<{
      acceptedTermsVersion: string | null;
      acceptedTermsAt: string | null;
      acceptedPrivacyVersion: string | null;
      acceptedPrivacyAt: string | null;
    }>>('/driver/accept-terms'),

  /**
   * Submit the vehicle (and optionally the name / Ghana Card number) the account
   * is verified against.
   *
   * This is what creates the driver's `Vehicle` row, and nothing else does.
   * Without it the account can pass review and go online but cannot accept a
   * single trip — `createTrip` and `rides.acceptRide` reject with
   * `NO_VEHICLE`, and tier-matched dispatch filters the driver out. Onboarding
   * used to send these fields to `updateMe`, which dropped them silently.
   *
   * Safe to call more than once: the same plate updates the existing row, a new
   * plate retires the old car and registers the new one. Either way the vehicle
   * returns to unverified and goes back through admin review.
   */
  submitVerification: (data: DriverVerificationInput) =>
    apiClient.post<ApiResponse<{ driver: DriverProfile }>>('/driver/verify', data),

  // Dev-only: immediately activate a PENDING_REVIEW account
  devActivate: () =>
    apiClient.post<ApiResponse<DriverProfile>>('/driver/dev-activate'),

  // All non-cancelled trips with route data (for the trips tab segments)
  getAllTrips: () =>
    apiClient.get<ApiResponse<{ trips: DriverTrip[] }>>('/driver/trips/all'),

  // Single trip detail by ID
  getTripById: (tripId: string) =>
    apiClient.get<ApiResponse<{ trip: DriverTrip }>>(`/driver/trips/${tripId}`),

  // Availability
  goOnline: (data: { lat?: number; lng?: number }) =>
    apiClient.post<ApiResponse<{ driver: { isOnline: boolean } }>>('/driver/go-online', data),

  goOffline: () =>
    apiClient.post<ApiResponse<{ isOnline: boolean }>>('/driver/go-offline'),

  // Destination mode — "only send me rides heading my way".
  // Rationed server-side; `usesRemaining` is what the UI should gate on.
  getDestinationMode: () =>
    apiClient.get<ApiResponse<DestinationMode>>('/driver/destination'),

  setDestinationMode: (data: { lat: number; lng: number; address?: string | null }) =>
    apiClient.post<ApiResponse<DestinationMode>>('/driver/destination', data),

  clearDestinationMode: () =>
    apiClient.delete<ApiResponse<DestinationMode>>('/driver/destination'),

  /**
   * Fare preview for the create-trip flow. Pass the route endpoints whenever
   * they are known: the server then measures the SAME road distance it will
   * store on the trip, so the preview equals what riders are charged.
   * `distanceKm` alone is only a fallback for callers with no coordinates.
   */
  getFareEstimate: (params: {
    distanceKm: number;
    tier?: string;
    availableSeats?: number;
    originLat?: number;
    originLng?: number;
    destLat?: number;
    destLng?: number;
  }) =>
    apiClient.get<ApiResponse<{ fareEstimate: { farePerPersonPesewas: number; totalTripCostPesewas: number; driverEarningsPerSeatPesewas: number; commissionPerSeatPesewas: number; commissionRate: number }; surgeMultiplier: number; distanceKm: number }>>('/driver/fare-estimate', { params }),

  // Trip management
  //
  // Idempotency-Key: publishing a trip is a create, and a create that runs
  // twice puts two identical trips in front of every rider ("i created one trip
  // on the driver app and it showed as two trips on the rider app"). The key is
  // per-attempt — a fresh one each time the driver taps Publish — so a genuine
  // second publish still works, but a double-tap or a transport-level replay of
  // the SAME attempt collapses into one Trip row server-side.
  createTrip: (data: CreateTripPayload, idempotencyKey?: string) =>
    apiClient.post<ApiResponse<{ trip: DriverTrip }>>('/driver/trips', data, {
      headers: {
        'Idempotency-Key':
          idempotencyKey ?? `trip_${Date.now()}_${Math.floor(Math.random() * 1e9).toString(36)}`,
      },
    }),

  getTrips: (params?: { page?: number; limit?: number }) =>
    apiClient.get<ApiResponse<{ trips: DriverTrip[]; total: number; page: number; totalPages: number }>>('/driver/trips', { params }),

  getActiveTrip: () =>
    apiClient.get<ApiResponse<{ trip: DriverTrip } | null>>('/driver/trips/active'),

  /** Trips ended, seats moved, money — while the app was closed. See away-outcomes.service. */
  outcomes: (sinceMs?: number, days?: number) =>
    apiClient.get<ApiResponse<{ outcomes: AwayOutcome[] }>>('/driver/outcomes', {
      params: { since: sinceMs || undefined, days },
    }),

  /** Lost items riders reported on this driver's trips. */
  getLostItems: () =>
    apiClient.get<ApiResponse<{ items: {
      ticketId: string; tripId: string | null; status: string; reportedAt: string;
      riderName: string; description: string; myAnswer: string | null;
    }[] }>>('/driver/lost-items'),

  /** Found it, or it is not in the car — the rider is told. */
  answerLostItem: (ticketId: string, body: { found: boolean; note?: string }) =>
    apiClient.post<ApiResponse<{ ticketId: string; found: boolean }>>(`/driver/lost-items/${ticketId}/answer`, body),

  /** Cash a passenger handed over; anything over the fare goes to their EyeGo wallet. */
  cashReceived: (tripId: string, bookingId: string, amountPesewas: number) =>
    apiClient.post<ApiResponse<{ changePesewas: number }>>(`/driver/trips/${tripId}/bookings/${bookingId}/cash-received`, { amountPesewas }),

  /** Reached a stop the rider added mid-trip; the route moves on to the next place. */
  nextStop: (tripId: string) =>
    apiClient.post<ApiResponse<{ tripId: string }>>(`/driver/trips/${tripId}/next-stop`),

  startTrip: (tripId: string) =>
    apiClient.post<ApiResponse<DriverTrip>>(`/driver/trips/${tripId}/start`),

  // DH2: transition DRIVER_EN_ROUTE → ARRIVED_AT_PICKUP
  arriveAtPickup: (tripId: string) =>
    apiClient.post<ApiResponse<DriverTrip>>(`/driver/trips/${tripId}/arrive-at-pickup`),

  /**
   * `acknowledgeUnderMinimum` is the driver's answer to a 409
   * `BELOW_MIN_OCCUPANCY`. Omit it on the first attempt: the server refuses once,
   * with `details: { confirmedSeats, minOccupancy, maxSeats }` for the confirm
   * sheet, and only departs on a second call carrying this. Never send it
   * unprompted — that reinstates the silent under-minimum departure it exists to
   * stop.
   */
  departTrip: (tripId: string, opts?: { acknowledgeUnderMinimum?: boolean }) =>
    apiClient.post<ApiResponse<DriverTrip>>(`/driver/trips/${tripId}/depart`, opts ?? {}),

  arriveTrip: (tripId: string) =>
    apiClient.post<ApiResponse<DriverTrip & { earningsThisTrip: number }>>(`/driver/trips/${tripId}/arrive`),

  // Offline passenger boarding
  addOfflinePassenger: (tripId: string, data: { seatNumber: number; phone: string }) =>
    apiClient.post<ApiResponse<{ bookingId: string }>>(`/driver/trips/${tripId}/add-offline-passenger`, data),

  addCashPassenger: (tripId: string, data: { seatNumber: number }) =>
    apiClient.post<ApiResponse<{ bookingId: string }>>(`/driver/trips/${tripId}/add-cash-no-phone`, data),

  verifyPassengerOtp: (tripId: string, data: { bookingId: string; otp: string }) =>
    apiClient.post<ApiResponse<{ verified: boolean }>>(`/driver/trips/${tripId}/verify-otp`, data),

  /**
   * Abandon an unverified Phone + OTP hold and give the seat back immediately.
   *
   * BUGFIX ("I didn't go through with the OTP but it's still showing that the
   * seat is reserved"). Creating the hold reserves the seat — it has to, or two
   * drivers could sell the same one — but nothing gave it back when the driver
   * walked away. There is a server-side expiry sweep as a backstop; this is the
   * fast path, and it is idempotent, so calling it on an already-verified
   * booking is a no-op rather than a cancelled passenger.
   */
  releaseOfflineHold: (tripId: string, bookingId: string) =>
    apiClient.post<ApiResponse<{ released: boolean }>>(
      `/driver/trips/${tripId}/offline-hold/${bookingId}/release`,
    ),

  /**
   * Mark a passenger aboard.
   *
   * `pin` is "Verify My Ride" — required only for bookings whose rider turned
   * the setting on. The server rejects a missing or wrong code with
   * PIN_REQUIRED / PIN_INCORRECT; it is enforced there, not here, because a
   * check that lives only in the client is not a check.
   */
  boardPassenger: (tripId: string, bookingId: string, pin?: string) =>
    apiClient.post<ApiResponse<{ boarded: boolean }>>(
      `/driver/trips/${tripId}/board/${bookingId}`,
      pin ? { pin } : {},
    ),

  /**
   * Ask this rider to show their Verify My Ride code.
   *
   * Raises the popup on their tracking screen (and pushes, for a dark screen).
   * The digits are NOT in the response — a driver who could read the code would
   * not have to be told it. `required: false` means this rider never turned the
   * setting on, so the driver's app should board them without a keypad.
   */
  requestBoardingPin: (tripId: string, bookingId: string) =>
    apiClient.post<ApiResponse<{ required: boolean }>>(
      `/driver/trips/${tripId}/board/${bookingId}/request-pin`,
      {},
    ),

  /**
   * Stop or resume back-to-back offers without going offline.
   *
   * Distinct from the online toggle: going offline for a break costs the driver
   * their place in the supply index, so they decline instead and pay for it in
   * acceptance rate. Read by driver-availability.js.
   */
  setRequestsPaused: (paused: boolean) =>
    apiClient.patch<ApiResponse<{ paused: boolean }>>('/driver/requests-paused', { paused }),

  // Cancel a self-created trip (only allowed before COMPLETED/CANCELLED)
  cancelTrip: (tripId: string, reason?: string, note?: string) =>
    apiClient.post<ApiResponse<DriverTrip>>(`/driver/trips/${tripId}/cancel`, { reason, note }),

  // Whole-trip driver no-show (nobody boarded) — dedicated endpoint under the
  // trips module: correct pre-departure state guard + refund + rider push
  // copy ("driver no-show"), instead of reusing the generic cancel action.
  driverNoShow: (tripId: string) =>
    apiClient.post<ApiResponse<{ tripId: string; refundedCount: number }>>(`/trips/${tripId}/driver-no-show`),

  /**
   * ONE passenger did not board. The trip still runs.
   *
   * The counterpart to `driverNoShow`, and a different decision: that one kills
   * the whole trip and refunds everybody, this one marks a single booking
   * NO_SHOW, releases its seat number back into the map, and issues no refund.
   * On a minibus those are not the same event, and the driver terms explicitly
   * instruct a driver to "follow the in-app no-show flow … do not depart with an
   * unboarded reserved seat still marked as occupied" — an instruction that
   * could not be followed, because the endpoint had no caller anywhere in the
   * app. Meanwhile the abandoned seat kept counting toward the minimum-occupancy
   * check that decides whether the bus may leave.
   *
   * Pre-departure only, and the server enforces it: the booking must still be
   * CONFIRMED or SEAT_HELD, so a driver cannot no-show somebody they already
   * picked up.
   */
  riderNoShow: (tripId: string, bookingId: string) =>
    apiClient.post<ApiResponse<{ bookingId: string; seatNumber: number | null }>>(
      `/trips/${tripId}/rider-no-show/${bookingId}`,
    ),

  // Admin dispatch — accept or decline an assigned trip
  acceptDispatch: (tripId: string) =>
    apiClient.post<ApiResponse<DriverTrip>>(`/driver/trips/${tripId}/accept`),

  declineDispatch: (tripId: string, reason?: string) =>
    apiClient.post<ApiResponse<{ trip: DriverTrip }>>(`/driver/trips/${tripId}/decline`, { reason }),

  // On-demand trip requests — first driver to accept becomes the owning driver
  acceptTripRequest: (requestId: string) =>
    apiClient.post<ApiResponse<{ trip: DriverTrip }>>(`/driver/trip-requests/${requestId}/accept`),

  // Dispatch reliability POLL fallback — PENDING/DISPATCHED requests <5min old
  // within 8km of the driver, in case the live socket/FCM dispatch was missed.
  getPendingTripRequests: (lat?: number, lng?: number) =>
    apiClient.get<ApiResponse<{ requests: PendingTripRequest[] }>>('/driver/trip-requests/pending', {
      params: lat != null && lng != null ? { lat, lng } : undefined,
    }),

  // Upcoming scheduled rides owned by this driver (scheduled awareness).
  getUpcomingScheduled: () =>
    apiClient.get<ApiResponse<{ scheduled: UpcomingScheduledTrip[] }>>('/driver/scheduled/upcoming'),

  // Push notifications — register/update FCM device token.
  // Backend validates body('fcmToken') (drivers.routes.js) — sending { token }
  // returned 400 and the driver's token never registered.
  updateFcmToken: (token: string) =>
    apiClient.post<ApiResponse<void>>('/driver/fcm-token', { fcmToken: token }),

  // Performance stats — acceptance/completion rates, online hours, level
  getPerformance: () =>
    apiClient.get<ApiResponse<DriverPerformance>>('/driver/performance'),

  /**
   * PRESENCE OVER HTTP — the second way into the dispatch pool.
   *
   * The server has had `POST /driver/presence` since the "is there another way
   * to connect the driver apart from the socket?" pass, and nothing in this
   * package ever called it — so the fallback built to stop a dead socket taking
   * a driver out of dispatch was unreachable code.
   *
   * That gap is the whole of "I request on the rider app, switch back to the
   * driver app on the same phone, and nothing shows": one handset can only
   * foreground one app, the backgrounded driver app's socket dies, the
   * 90-second presence key expires, and the driver silently leaves the pool
   * while their own screen still says Online.
   *
   * The response is the same eligibility verdict the admin dispatch panel
   * computes, so the app can say WHY a driver is getting nothing instead of
   * leaving them to guess.
   */
  presence: (body: { lat: number; lng: number; heading?: number; speed?: number; ageMs?: number }) =>
    apiClient.post<ApiResponse<{
      inPool: boolean;
      rejoined?: boolean;
      dispatchable?: boolean;
      reason?: string | null;
      /** REQUESTS_PAUSED set by the missed-offer rule, not by the driver. */
      autoPaused?: boolean;
      presenceTtlSeconds?: number;
      note?: string;
    }>>('/driver/presence', body),

  // Ratings — star breakdown, compliments and the 30-day trend. Aggregates
  // only: individual ratings are anonymous. See DriverRatings.
  getRatings: () =>
    apiClient.get<ApiResponse<DriverRatings>>('/driver/ratings'),

  // KYC documents — list all with status
  getDocuments: () =>
    apiClient.get<ApiResponse<DriverDocument[]>>('/driver/documents'),

  // Upload a KYC document (multipart/form-data)
  uploadDocument: (type: string, formData: FormData) =>
    apiClient.post<ApiResponse<{ id: string; status: string }>>('/driver/documents', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    }),

  /** Real-time ID check: a front-camera selfie before going online. */
  selfieCheck: (formData: FormData) =>
    apiClient.post<ApiResponse<{ selfieVerifiedAt: string }>>('/driver/selfie-check', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    }),

  // Emergency contact
  updateEmergencyContact: (data: { name: string; phone: string; relationship: string }) =>
    apiClient.patch<ApiResponse<void>>('/driver/emergency-contact', data),

  // SOS — creates a real SosEvent, notifies admin + trip riders, and SMS's the
  // driver's saved emergency contact (not just a bare `tel:191` dialer call).
  emergencyAlert: (tripId: string, data: { latitude?: number; longitude?: number; timestamp?: string }) =>
    apiClient.post<ApiResponse<{ alertReceived: boolean }>>(`/driver/trips/${tripId}/emergency`, data),
  /** Stand the driver's SOS down: recorded on the ticket, safety still checks in. */
  emergencySafe: (tripId: string) =>
    apiClient.post<ApiResponse<{ sosId: string; markedSafeAt: string }>>(`/driver/trips/${tripId}/emergency/safe`),

  // App preferences — navigation app choice, theme, notifications, etc
  // (merged JSON blob server-side, read back via getMe())
  updatePreferences: (data: { navigationApp?: 'google_maps' | 'waze' | 'apple_maps'; theme?: 'dark' | 'light'; notificationsEnabled?: boolean }) =>
    apiClient.patch<ApiResponse<void>>('/driver/preferences', data),

  // Rate a passenger after trip completion (driver rates rider)
  ratePassenger: (bookingId: string, data: { stars: number; comment?: string }) =>
    apiClient.post<ApiResponse<{ ratingId: string }>>(`/driver/rate-passenger/${bookingId}`, data),

  // ── Driver wallet (DISTINCT from the rider /wallet/* routes) ──────────────
  // The driver earnings ledger lives at /driver/wallet/*. Using the shared
  // walletApi (which targets /wallet/*) made withdraw 404 and earnings read the
  // wrong (rider) ledger.
  getWalletBalance: () =>
    apiClient
      .get<ApiResponse<{ balancePesewas: number; currency: string; lastUpdated: string }>>(
        '/driver/wallet/balance',
      )
      .then((res) => {
        // Signed, unlike the rider's: a driver who owes commission on cash
        // fares is legitimately below zero, and `goOnline` refuses them until
        // they top up. Rejecting the negative would hide the reason.
        assertShape(DriverWalletBalanceSchema, res.data?.data, 'driverWalletBalance');
        return res;
      }),

  /**
   * The server's own earnings arithmetic for a period.
   *
   * This endpoint existed for a long time with no caller: the earnings screen
   * re-derived the same totals on the phone from a page of wallet
   * transactions, which is where the flat-zero chart bug came from — a period
   * longer than the page under-reports by construction. The server aggregates
   * over the whole period regardless of page size, so these are the numbers to
   * trust when the two disagree.
   */
  getEarningsBreakdown: (period: 'today' | 'day' | 'week' | 'month' | 'year' = 'week') =>
    apiClient.get<ApiResponse<{
      totalEarningsPesewas: number;
      totalTrips: number;
      totalTips: number;
      /** Quest bonuses in the period. */
      totalBonuses?: number;
      /** Commission only, as a positive number. */
      totalDeductions: number;
      /** Fares + tips + bonuses − commission. Withdrawals are not deductions. */
      netEarnings: number;
      averagePerTripPesewas: number;
      /**
       * One row per day the driver earned on, newest first.
       *
       * `earnings`, not `amountPesewas` — this was typed as the latter and the
       * server has never sent it (`drivers.service.js` groups into
       * `{ date, earnings, trips }`). Anything charting off `amountPesewas`
       * therefore read `undefined` for every bar, which is indistinguishable
       * from a day with no work.
       */
      dailyBreakdown: { date: string; earnings: number; trips: number }[];
      recentTrips: { id: string; shortId: string | null; createdAt: string; baseFarePesewas: number | null }[];
      period?: string;
    }>>('/driver/earnings/breakdown', { params: { period } }).then((res) => {
      // These are the numbers a driver decides whether to keep driving on, and
      // the ones they will quote back at support. Fatal on a bad shape: an
      // earnings screen that renders a wrong total is worse than one that says
      // it cannot load, because the driver has no way to tell.
      assertShape(EarningsBreakdownSchema, res.data?.data, 'earnings');
      return res;
    }),

  getWalletTransactions: (params?: { page?: number; limit?: number }) =>
    apiClient.get<ApiResponse<{ transactions: Array<{ id: string; type: string; amountPesewas: number; description: string; createdAt: string }> }>>(
      '/driver/earnings/transactions',
      { params },
    ),

  // Derived notification history (trip completed/cancelled + payments) —
  // backfills what the live socket-driven store missed while the app was killed.
  getNotifications: (params?: { limit?: number }) =>
    apiClient.get<ApiResponse<{ notifications: Array<{ id: string; type: string; title: string; body: string; tripId?: string; createdAt: string }> }>>(
      '/driver/notifications',
      { params },
    ),

  withdraw: (data: { amountPesewas: number }) =>
    apiClient.post<ApiResponse<{ reference: string; message: string }>>('/driver/wallet/withdraw', data),

  /**
   * Put money IN. There was no client for this, so a driver whose wallet went
   * negative (commission owed on cash fares) had no way back above zero and
   * `goOnline` refused them forever with "Account suspended — top up your
   * wallet", pointing at a screen that had no top-up on it.
   *
   * `simulated: true` in the response means no payment gateway is configured
   * and the balance was credited immediately — see env.PAYMENTS_SIMULATED. The
   * caller must SAY so rather than claiming a MoMo prompt is coming.
   *
   * Idempotency-Key is per attempt: a retried request never double-credits, a
   * deliberate second top-up always does.
   */
  topUp: (data: { amountPesewas: number; method?: MomoNetwork }, idempotencyKey?: string) =>
    apiClient.post<
      ApiResponse<{
        reference: string;
        simulated: boolean;
        status?: string;
        balancePesewas?: number;
        message?: string;
        authorizationUrl?: string;
      }>
    >('/driver/wallet/topup', data, {
      headers: {
        'Idempotency-Key':
          idempotencyKey ?? `topup_${Date.now()}_${Math.floor(Math.random() * 1e9).toString(36)}`,
      },
    }),

  // Support tickets — backend already had /driver/support-tickets wired
  // (drivers.routes.js) but no client ever called it; the driver app's help
  // screen saved "tickets" to AsyncStorage only, so nothing ever reached
  // support/admin despite the confirmation message telling the driver it had.
  getSupportTickets: () =>
    apiClient.get<ApiResponse<{ tickets: DriverSupportTicket[] }>>('/driver/support-tickets'),

  createSupportTicket: (data: { subject: string; category: string; description: string }) =>
    apiClient.post<ApiResponse<{ ticket: DriverSupportTicket }>>('/driver/support-tickets', data),

  replyToTicket: (ticketId: string, data: { message: string }) =>
    apiClient.post<ApiResponse<void>>(`/driver/support-tickets/${ticketId}/reply`, data),
};

export interface DriverSupportTicket {
  id: string;
  subject: string;
  category: string;
  status: string;
  priority: string;
  createdAt: string;
  updatedAt: string;
  /** false = a rider's ticket about one of this driver's trips. */
  filedByMe?: boolean;
  messages: Array<{ id: string; text: string; senderRole: string; createdAt: string; fromMe?: boolean }>;
}
