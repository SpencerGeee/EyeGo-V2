'use strict';

const prisma = require('../../config/database');
const env = require('../../config/env');
const cloudinaryService = require('../../services/cloudinary.service');
const otpService = require('../../services/otp.service');
const smsService = require('../../services/sms.service');
const pushService = require('../../services/push.service');
// One reputation model for both sides of the market — see the note at the top
// of services/standing.service.js.
const standingService = require('../../services/standing.service');
const { NotFoundError, AppError, InsufficientWalletError, ForbiddenError, ValidationError } = require('../../utils/errors');
const { assertAssetUrl } = require('../../utils/asset-url');
const { isWithinGhana } = require('../../services/mapbox.service');
const { generateTripReceipt, refundBookingForDriverCancellation } = require('../cancellation/cancellation.service');
const redis = require('../../config/redis');
const logger = require('../../utils/logger');
const { estimateFare, calculateFare, haversineKm, pinnedRatesFor } = require('../trips/fare.calculator');
const { haversineMeters } = require('../../utils/geo');
const ratingIntegrity = require('../../services/rating-integrity.service');
// The preconditions for IN_PROGRESS — somebody aboard, every asked-for code
// given. Shared with rides.service so both departure endpoints enforce one rule.
const boardingPin = require('../../services/boarding-pin.service');
const { seatOccupyingWhere, departureCountedWhere, livePassengerWhere, sumSeats } = require('../../utils/booking-status');
// A seat a passenger can be boarded on: live, and not yet aboard.
const BOARDABLE = ['PENDING', 'SEAT_HELD', 'CONFIRMED', 'PAID'];
const { isDriverAvailable } = require('../../services/driver-availability');
const supply = require('../../services/supply-index.service');
const routeGeometry = require('../../services/route-geometry.service');
const tripPublisher = require('../../services/trip-events.publisher');
const {
  expireStaleTrips,
  liveUnstartedTripFilter,
  liveInFlightTripFilter,
  IN_FLIGHT_STATUSES,
} = require('../../services/stale-trips');
const { percentOf, formatGhs, assertPesewas, wholePesewas } = require("../../utils/money");

// ─── Trip status machine ─────────────────────────────────────────────────────
// The four driver-driven transitions used to be unguarded `trip.update`s: any
// of them would happily overwrite any status, so a stale client (offline queue
// replay, double-tap, a screen resumed from the background) could walk a trip
// backwards — e.g. push IN_PROGRESS back to DRIVER_EN_ROUTE and re-notify every
// rider that the driver had "started the trip" again.
//
// Note there is no DISPATCHED→CONFIRMED→start hop for on-demand rides: those
// trips are created at DRIVER_EN_ROUTE the moment the driver accepts (see
// trip-request.service.js), so `startTrip` — the app's "Start Trip" button —
// only ever applies to a trip that was genuinely scheduled ahead of time.
// SUPERSEDED. This local four-row table was one of several private copies of
// "what may follow what", each slightly different, none enforced by the
// database and none of them consulted by the other services that also wrote
// Trip.status. The authoritative table is TRANSITIONS in
// services/trip-state.service.js, it covers every status and every actor, and
// `applyTransition` is the only thing that may perform the write.
//
// Kept only as the idempotency helper below, which is genuinely useful: a
// retried request for a transition the trip has already made should be a
// no-op success, not a 409 and a duplicate push notification.
const tripState = require('../../services/trip-state.service');
const dispatchCascade = require('../../services/dispatch-cascade.service');

/**
 * Assert `trip` may move to `next`. Idempotent: re-issuing the transition a
 * trip is already in is a no-op success (returns false, "nothing to do"), so
 * retried requests don't 409 or fire duplicate push notifications.
 */
/**
 * Wallet-transaction types that represent money the driver EARNED.
 *
 * `EARNINGS_CREDIT` is credited to the wallet (online-paid fares).
 * `CASH_EARNING` is a ledger-only record of cash handed over in person — it must
 * never touch the balance, but it is real income and every earnings report has to
 * include it. Reading `EARNINGS_CREDIT` alone is what made a cash-working
 * driver's chart and totals read as zero. See the CASH_EARNING block in
 * `arriveTrip`.
 *
 * `TRIP_EARNING` is what the OTHER completion path writes
 * (trips.service.completeTrip, reached via the `driver:arrived` socket event), and
 * it was never in this aggregation either — so which code path finished the trip
 * silently decided whether it showed up in the driver's earnings at all.
 */
const EARNING_TYPES = ['EARNINGS_CREDIT', 'TRIP_EARNING', 'CASH_EARNING', 'PROMO_SUBSIDY', 'CANCELLATION_FEE'];

/**
 * Idempotency gate in front of the real state machine.
 *
 * Returns false ("nothing to do") when the trip is already where the caller
 * wants it, so an offline-queue replay or a double-tap does not 409 and does
 * not re-fire push notifications. Anything else is delegated to the one
 * authoritative table — this function no longer decides legality itself.
 */
function needsTransition(trip, next) {
  if (trip.status === next) return false;
  tripState.assertTransition(trip.status, next, tripState.ACTOR.DRIVER);
  return true;
}

// Attach the same per-person estimate that the rider home screen shows,
// so both apps display consistent pricing for the same trip.
// Uses stored baseFarePesewas/perKmRatePesewas so pricing reflects the rates set at trip creation.
function attachFarePerSeat(trip) {
  const distanceKm = trip.route?.distanceKm ?? 0;
  // BUGFIX (reported as "the driver app said ₵80 per seat and the rider app said
  // ₵40 for the same trip"): this used to divide the trip cost by
  //   clamp(trip.availableSeats ?? confirmedSeats ?? maxSeats, min 4, max maxSeats)
  // `availableSeats` is not a column on Trip, so it was always undefined; a fresh
  // trip then fell through to `confirmedSeats` = 0, which the `Math.max(_, 4)`
  // turned into 4. Every driver-facing per-seat price was therefore
  // totalCost / 4, while riders (trips.service, bookings.service) all divide by
  // `maxSeats` — a 2× discrepancy on an 8-seater, exactly as reported.
  //
  // `maxSeats` is the capacity the driver chose for the trip and is the ONLY
  // denominator anywhere else in the system. There is now no second formula.
  const seatCount = trip.maxSeats ?? 1;
  const fareInfo = calculateFare({
    tier: trip.tier ?? 'ECO',
    distanceKm,
    seatCount,
    doorstepPickup: trip.doorstepPickup ?? false,
    heavyLoad: trip.heavyLoad ?? false,
    surgeMultiplier: trip.surgeMultiplier ?? 1.0,
    // The WHOLE price lock, fees included — see pinnedRatesFor.
    ...pinnedRatesFor(trip),
  });
  return scrubBookingSecrets({
    ...trip,
    farePerSeatPesewas: fareInfo.farePerPersonPesewas,
    commissionRate: fareInfo.commissionRate,
    driverEarningsPerSeatPesewas: fareInfo.driverEarningsPerSeatPesewas,
  });
}

/**
 * THE DRIVER MAY NOT READ THE CODE THEY ARE SUPPOSED TO BE TOLD.
 *
 * "Verify My Ride" only proves anything because the DRIVER has to demonstrate
 * they were told the number — a driver who can read it off their own screen has
 * verified nothing, and the whole check becomes theatre. `trip-view.js` gets
 * this right for the socket snapshot; this REST path did not. The driver's trip
 * query includes booking rows with no `select`, so every column came back,
 * `boardingPin` among them.
 *
 * The driver's app still needs to KNOW a code will be asked for — that is what
 * lets the seat sheet warn them before they are refused — so the fact survives
 * as a boolean and the secret does not.
 */
function scrubBookingSecrets(trip) {
  if (!trip || !Array.isArray(trip.bookings)) return trip;
  const { ridePrefsOf } = require('../../utils/ride-prefs');
  // With masked calling on, the driver never holds a rider's real number —
  // `callable` says a call is possible and /contact/call bridges it.
  const masked = require('../contact/contact.service').maskedCallingOn();
  return {
    ...trip,
    bookings: trip.bookings.map(({ boardingPin, ...b }) => {
      // The rider's ride switches (quiet / AC / luggage) — never their whole
      // preferences blob, which also carries app settings.
      const { preferences, ...user } = b.user ?? {};
      const callable = !!(b.guestPhone || user.phone);
      if (masked) delete user.phone;
      return {
        ...b,
        ...(masked ? { guestPhone: null } : {}),
        ...(b.user ? { user } : {}),
        callable,
        ridePrefs: ridePrefsOf(preferences),
        requiresBoardingPin: !!boardingPin && !b.pinVerifiedAt,
      };
    }),
  };
}

/**
 * SAY WHOSE SEATS THESE ARE, AND WHETHER THE MONEY IS IN.
 *
 * BUGFIX ("when a rider chooses to pay for the entire trip, the driver app
 * doesn't show that the seats are mapped to that group or that the whole trip is
 * paid"). The covered seats were real booking rows the whole time, but nothing in
 * the driver's payload said they belonged to one party — so twelve seats bought
 * by one host were indistinguishable from twelve strangers, and there was no
 * field anywhere that meant "this trip is settled".
 *
 * Mirrors `groupSummary` in services/trip-view.js: same rule, same words, so the
 * REST payload and the socket snapshot cannot tell the driver different things.
 * `settled` is deliberately not `paymentStatus === 'PAID'` alone — a confirmed
 * cash seat is owed to the driver in hand, which is settled from the platform's
 * point of view and is exactly what a group host paying cash produces.
 */
function attachGroupSummary(trip) {
  if (!trip) return trip;
  const bookings = trip.bookings ?? [];
  const isSettled = (b) =>
    b.paymentStatus === 'PAID' || ['CONFIRMED', 'BOARDED', 'COMPLETED'].includes(b.status);

  const paidSeatCount = bookings.filter((b) => b.paymentStatus === 'PAID').length;
  const settledSeatCount = bookings.filter(isSettled).length;

  /**
   * WHAT WAS ACTUALLY SOLD, AND THE UNIT PRICE THAT MATCHES IT.
   *
   * BUGFIX ("the trip-complete receipt says one seat at 8 cedis; the ride was 36
   * and the seat is 3"). Both numbers on that line were computed independently of
   * the money: the count came from "not cancelled" (so a held-and-abandoned seat
   * counted as a passenger) and the unit price came from
   * `trip.farePerSeatPesewas`, a separate derivation that cannot see a surcharge
   * sitting on a booking row.
   *
   * Sold seats are settled seats. The unit price is the gross with the per-booking
   * surcharges taken back out, so `seatCount × perSeatPesewas + surchargesPesewas
   * === grossPesewas` holds by construction and the receipt cannot contradict
   * itself again.
   */
  const sold = bookings.filter(isSettled);
  const grossPesewas = sold.reduce((n, b) => n + (b.fareAmountPesewas || 0), 0);
  const surchargesPesewas = sold.reduce(
    (n, b) =>
      n +
      (b.deviationSurchargePesewas || 0) +
      (b.heavyCargo ? (require('../../config/settings').get('HEAVY_LOAD_SURCHARGE_PESEWAS') ?? env.HEAVY_LOAD_SURCHARGE_PESEWAS) : 0),
    0,
  );
  const soldSummary = {
    seatCount: sold.length,
    grossPesewas,
    surchargesPesewas,
    perSeatPesewas: sold.length > 0 ? Math.round((grossPesewas - surchargesPesewas) / sold.length) : null,
    commissionPesewas: sold.reduce(
      (n, b) =>
        n +
        (b.commissionAmountPesewas != null
          ? b.commissionAmountPesewas
          : percentOf(b.fareAmountPesewas || 0, require('../trips/fare.calculator').commissionRateFor(trip))),
      0,
    ),
  };

  let group = null;
  if (trip.group) {
    const covered = trip.group.isCoverAll
      ? bookings
      : bookings.filter((b) => b.isCoveredByLead || b.userId === trip.group.leadPassengerId);
    group = {
      id: trip.group.id,
      coverAll: !!trip.group.isCoverAll,
      leadUserId: trip.group.leadPassengerId,
      leadName: trip.group.leadPassenger?.name ?? null,
      seatCount: covered.length,
      seatNumbers: covered.map((b) => b.seatNumber).filter((n) => n != null).sort((a, b) => a - b),
      totalPesewas: covered.reduce((n, b) => n + (b.fareAmountPesewas || 0), 0),
      settledSeatCount: covered.filter(isSettled).length,
      settled: covered.length > 0 && covered.every(isSettled),
      paymentMethod: covered[0]?.paymentMethod ?? null,
    };
  }

  return { ...trip, group, paidSeatCount, settledSeatCount, sold: soldSummary };
}

async function getMe(driverId) {
  const [driver, totalTrips, ratingAgg, earnedAgg] = await Promise.all([
    prisma.driver.findUnique({
      where: { id: driverId },
      select: {
        id: true, phone: true, name: true, profilePhoto: true, dateOfBirth: true,
        status: true, isOnline: true, walletBalancePesewas: true,
        ghanaCardNumber: true, createdAt: true, preferences: true,
        emergencyContact: true,
        /**
         * WHICH TERMS THIS DRIVER HAS ACCEPTED — and the same bug as the two
         * notes below it.
         *
         * `acceptTerms` writes these four columns and nothing read them back,
         * so the app had no way to answer the only question it asks them: has
         * this driver accepted the CURRENT version? Without it the consent gate
         * either re-prompts a driver who already accepted, or — worse — never
         * prompts after a terms update, and the record says they agreed to a
         * document they were never shown.
         *
         * Compare against `TERMS_VERSION` / `PRIVACY_VERSION` from
         * /v1/config/public; a mismatch means prompt.
         */
        acceptedTermsVersion: true, acceptedTermsAt: true,
        acceptedPrivacyVersion: true, acceptedPrivacyAt: true,
        vehicles: { where: { isActive: true } },
      },
    }),
    prisma.trip.count({ where: { driverId, status: 'COMPLETED' } }),
    // Chronic low-raters are excluded from the average — see
    // services/rating-integrity.service.js.
    prisma.driverRating.aggregate({
      where: await ratingIntegrity.ratingWhere({ driverId }),
      _avg: { stars: true },
      _count: { stars: true },
    }),
    // Lifetime earnings, the same rows the Earnings tab sums.
    prisma.walletTransaction.aggregate({
      where: { driverId, type: { in: EARNING_TYPES } },
      _sum: { amountPesewas: true },
    }),
  ]);
  if (!driver) throw new NotFoundError('Driver');
  // updatePreferences() writes navigationApp/theme into the preferences JSON
  // blob, but getMe() never read it back — the client's local cache of these
  // settings was the only copy that ever displayed, so a reinstall silently
  // lost them even though the account had them saved all along.
  const { preferences: preferencesJson, emergencyContact: emergencyContactJson, ...driverFields } = driver;
  let preferences = {};
  // A malformed blob must not 500 the whole profile (and with it every screen).
  try { preferences = preferencesJson ? JSON.parse(preferencesJson) : {}; } catch { preferences = {}; }
  /**
   * AND THE SAME FOR THE EMERGENCY CONTACT.
   *
   * BUGFIX, exactly the defect the note above describes — left unfixed for the
   * one field where it matters most. `(profile)/safety.tsx` reads
   * `driver.emergencyContact` from the LOCAL store and writes it back there
   * after saving; nothing ever re-read it from the server, and `getMe` did not
   * even select the column. So a driver who reinstalled, or signed in on a new
   * phone, saw an empty Emergency Contact field for an account that had one
   * saved all along — and this is the person SMS'd when they hit SOS
   * (`sos-alert.service`). Either they re-enter it, or they believe there is
   * one when the screen says there is not.
   */
  let emergencyContact = null;
  if (emergencyContactJson) {
    try {
      emergencyContact = JSON.parse(emergencyContactJson);
    } catch {
      // A malformed blob is not worth failing the whole profile read over; the
      // screen shows an empty field, which is what it did before anyway.
      emergencyContact = null;
    }
  }
  return {
    ...driverFields,
    ...preferences,
    emergencyContact,
    avatarUrl: driver.profilePhoto,
    totalTrips,
    // null when no ratings yet — frontend shows "New" instead of a number
    rating: ratingAgg._avg.stars ?? null,
    ratingCount: ratingAgg._count.stars ?? 0,
    // Was the wallet BALANCE — so "Earned" dropped every time a driver
    // withdrew. Lifetime earnings is what the label says.
    totalEarned: earnedAgg._sum.amountPesewas ?? 0,
    isActive: driver.status === 'ACTIVE',
    profileComplete: !!(driver.name && driver.profilePhoto),
  };
}

async function updateProfile(driverId, data) {
  // Anything not on this list is DROPPED, which is correct for a PATCH a client
  // controls — but silently dropping vehicle details is how the driver app's
  // onboarding form spent its whole life posting a car nobody ever stored. A
  // caller aiming at the wrong endpoint now hears about it.
  const misdirected = Object.keys(data || {}).filter((k) => /^vehicle/i.test(k));
  if (misdirected.length) {
    throw new ValidationError(
      `Vehicle details are not part of the driver profile (${misdirected.join(', ')}). ` +
        'Submit them to POST /v1/driver/verify instead.',
    );
  }

  const allowed = {};
  if (data.name) allowed.name = data.name;
  if (data.dateOfBirth) allowed.dateOfBirth = data.dateOfBirth;
  // A URL to an uploaded image, never the image itself — see utils/asset-url.
  if (data.profilePhoto) allowed.profilePhoto = assertAssetUrl(data.profilePhoto, 'profilePhoto');
  return prisma.driver.update({ where: { id: driverId }, data: allowed });
}

async function updateFcmToken(driverId, fcmToken) {
  return prisma.driver.update({ where: { id: driverId }, data: { fcmToken } });
}

/** The three tiers the fare card prices. Mirror of the pricing groups in config/settings.js. */
const VEHICLE_TIERS = ['ECO', 'COMFORT', 'PREMIUM'];
/** EyeGo is buses only (client meeting 2026-10-29): a 6-seat van at the low end, a large minibus at the top. Mirror: packages/api drivers.api.ts. */
const MIN_SEATER_COUNT = 6;
const MAX_SEATER_COUNT = 20;

/**
 * The driver's own submission of the details their account cannot work without.
 *
 * This is the ONLY path by which a Vehicle row comes into existence for a driver
 * who signed up through the app, and for a long time nothing called it: the
 * onboarding screen PATCHed the vehicle fields onto `/driver/me` instead, where
 * `updateProfile`'s allow-list silently dropped every one of them. The mutation
 * returned 200, onboarding advanced, and the driver ended up approved with no
 * vehicle — which `createTrip` and `rides.acceptRide` reject outright
 * (`NO_VEHICLE`) and `matcher.service` filters out of every tier-matched
 * dispatch. A driver in that state can go online and never legally take a ride.
 *
 * Written to be re-runnable, because onboarding is a form a driver can back out
 * of and return to: the same plate submitted twice updates the row rather than
 * failing on the unique constraint.
 */
async function completeVerification(driverId, data) {
  const { name, ghanaCardNumber, vehicle } = data || {};

  if (!vehicle || typeof vehicle !== 'object') {
    throw new ValidationError('Vehicle details are required.');
  }

  const plateNumber = String(vehicle.plateNumber || '').trim().toUpperCase();
  const make = String(vehicle.make || '').trim();
  const model = String(vehicle.model || '').trim();
  const year = Number(vehicle.year);
  const seaterCount = Number(vehicle.seaterCount);
  const tier = String(vehicle.tier || '').trim().toUpperCase();
  const colour = vehicle.colour ? String(vehicle.colour).trim() : null;

  if (!plateNumber) throw new ValidationError('A plate number is required.');
  if (!make || !model) throw new ValidationError('Vehicle make and model are required.');
  const thisYear = new Date().getFullYear();
  if (!Number.isInteger(year) || year < 1980 || year > thisYear + 1) {
    throw new ValidationError(`Enter a vehicle year between 1980 and ${thisYear + 1}.`);
  }
  if (!Number.isInteger(seaterCount) || seaterCount < MIN_SEATER_COUNT || seaterCount > MAX_SEATER_COUNT) {
    throw new ValidationError(`Seat count must be between ${MIN_SEATER_COUNT} and ${MAX_SEATER_COUNT}.`);
  }
  if (!VEHICLE_TIERS.includes(tier)) {
    throw new ValidationError(`Vehicle class must be one of ${VEHICLE_TIERS.join(', ')}.`);
  }

  // `plateNumber` is globally unique, so a typo that collides with a car
  // somebody else registered has to say so rather than surface as a raw P2002.
  const plateOwner = await prisma.vehicle.findUnique({
    where: { plateNumber },
    select: { id: true, driverId: true },
  });
  if (plateOwner && plateOwner.driverId !== driverId) {
    throw new AppError(
      'That plate number is already registered to another driver. Contact support if this is your vehicle.',
      409,
      'PLATE_ALREADY_REGISTERED',
    );
  }

  return prisma.$transaction(async (tx) => {
    const driverData = {};
    if (name) driverData.name = String(name).trim();
    if (ghanaCardNumber) driverData.ghanaCardNumber = String(ghanaCardNumber).trim();

    const driver = Object.keys(driverData).length
      ? await tx.driver.update({ where: { id: driverId }, data: driverData })
      : await tx.driver.findUniqueOrThrow({ where: { id: driverId } });

    const vehicleData = { make, model, year, seaterCount, tier, colour };

    if (plateOwner) {
      // Same plate, same driver — they came back through onboarding and edited
      // a field. Re-verification is deliberate: the admin approved a specific
      // car, so changing its details puts it back in the queue.
      await tx.vehicle.update({
        where: { id: plateOwner.id },
        data: { ...vehicleData, isActive: true, isVerified: false },
      });
    } else {
      // A driver re-registering under a NEW plate has replaced their car. The
      // old row is retired rather than deleted so completed trips keep pointing
      // at the vehicle that actually ran them.
      await tx.vehicle.updateMany({ where: { driverId, isActive: true }, data: { isActive: false } });
      await tx.vehicle.create({ data: { driverId, plateNumber, ...vehicleData } });
    }

    return tx.driver.findUnique({
      where: { id: driver.id },
      include: { vehicles: { where: { isActive: true } } },
    });
  });
}

/**
 * REAL-TIME ID CHECK — "is the person driving the person we approved?"
 *
 * Uber's check: before going online, a fresh selfie. Every DRIVER_SELFIE_CHECK_HOURS
 * (0 = off, the default) goOnline asks for one (SELFIE_REQUIRED); the driver takes
 * it with the front camera, it is stored as a SELFIE_CHECK document next to their
 * approved profile photo, and `selfieVerifiedAt` opens the gate. Admin reviews the
 * pair from the driver's documents.
 * ponytail: no automatic face match — add a provider call (Smile ID / AWS
 * Rekognition) here when one is chosen; until then the selfie is an audit trail.
 */
async function submitSelfieCheck(driverId, file) {
  if (!file?.buffer) throw new AppError('No photo received', 400, 'NO_FILE');
  const uploaded = await cloudinaryService.uploadBuffer(file.buffer, {
    folder: `eyego/drivers/${driverId}/selfies`,
    resource_type: 'image',
    public_id: `selfie_${Date.now()}`,
  });
  const url = typeof uploaded === 'string' ? uploaded : uploaded?.secure_url;
  if (!url) throw new AppError('Upload failed — the photo could not be stored', 502, 'UPLOAD_FAILED');
  const now = new Date();
  await prisma.$transaction([
    prisma.driverDocument.upsert({
      where: { driverId_type: { driverId, type: 'SELFIE_CHECK' } },
      create: { driverId, type: 'SELFIE_CHECK', url, status: 'SUBMITTED' },
      update: { url, status: 'SUBMITTED', reviewedAt: null, rejectionReason: null },
    }),
    prisma.driver.update({ where: { id: driverId }, data: { selfieVerifiedAt: now } }),
  ]);
  return { selfieVerifiedAt: now.toISOString() };
}

/** The go-online gate. Off while DRIVER_SELFIE_CHECK_HOURS is 0. */
function assertSelfieFresh(driver) {
  const hours = Number(require('../../config/settings').get('DRIVER_SELFIE_CHECK_HOURS') ?? 0);
  if (!(hours > 0)) return;
  const at = driver.selfieVerifiedAt ? new Date(driver.selfieVerifiedAt).getTime() : 0;
  if (Date.now() - at > hours * 3_600_000) {
    throw new AppError('Take a quick selfie so we know it’s you driving.', 403, 'SELFIE_REQUIRED');
  }
}

async function goOnline(driverId, lat, lng) {
  const driver = await prisma.driver.findUnique({ where: { id: driverId } });
  if (!driver) throw new NotFoundError('Driver');
  if (driver.status !== 'ACTIVE') throw new ForbiddenError('Your account must be approved before going online');

  // A driver with no vehicle could go online and then fail every accept with
  // NO_VEHICLE — online, visible, and unable to take a single trip.
  const vehicles = await prisma.vehicle.findMany({ where: { driverId, isActive: true }, select: { isVerified: true } });
  if (vehicles.length === 0) {
    throw new AppError('Add your vehicle before going online.', 403, 'NO_VEHICLE');
  }
  // The matcher skips unverified vehicles, so online-but-unverified was a
  // driver who silently never got a ride. Say so instead.
  if (!vehicles.some((v) => v.isVerified)) {
    throw new AppError('Your vehicle is waiting for approval. You can go online once it is approved.', 403, 'VEHICLE_UNVERIFIED');
  }

  // Clear out trips this driver created but never ran before they start taking
  // dispatch. Without this, one abandoned trip keeps them permanently "busy"
  // in driver-availability's filter and no rider request ever reaches them —
  // going online is exactly the moment that must be true again.
  await expireStaleTrips(prisma, { driverId });

  // Document verification gating — previously goOnline() never checked this despite
  // the app's own copy claiming unverified documents block "full trip access."
  if (env.NODE_ENV !== 'development') {
    const docs = await getDocuments(driverId);
    const required = docs.filter((d) => d.type === 'DRIVERS_LICENSE' || d.type === 'GHANA_CARD');
    const notVerified = required.find((d) => d.status !== 'VERIFIED');
    if (notVerified) {
      throw new AppError(
        `Your ${notVerified.type === 'GHANA_CARD' ? 'Ghana Card' : 'driver\'s license'} must be verified before you can go online.`,
        403,
        'DOCUMENTS_NOT_VERIFIED',
      );
    }

    /**
     * Verified is not the same as current.
     *
     * The check above asks whether somebody once approved the document. It
     * cannot ask whether the document is still valid, because `documentReview`
     * holds a status and no dates — so a licence approved in January was still
     * "VERIFIED" in December and a lapsed insurance certificate was invisible.
     * `DriverDocument` carries the dates; this refuses a driver whose paperwork
     * has run out, and says which. A driver with no dates on file is unaffected.
     */
    await require('../../services/driver-documents.service').assertDocumentsCurrent(driverId);

    // The person going online is the person we approved. See submitSelfieCheck.
    assertSelfieFresh(driver);

    /**
     * A device that has been reporting a mock GPS provider.
     *
     * Deliberately a THRESHOLD and not the first sighting. Some Android devices
     * report a mock provider for benign reasons — a developer build, a
     * navigation app that registers as one — and refusing on a single frame
     * would strand honest drivers with an error they cannot act on. A driver
     * whose device has reported it repeatedly is a different proposition.
     *
     * This is the enforcement point rather than the socket handler, for the
     * same reason document expiry is: going online is the moment the driver is
     * present and can do something. Silently withholding offers from someone
     * who believes they are online is the same outcome delivered as a mystery.
     */
    const MOCK_LOCATION_LIMIT = 5;
    if ((driver.mockLocationHits ?? 0) >= MOCK_LOCATION_LIMIT) {
      throw new AppError(
        'Your device is reporting a simulated location. Turn off any mock-location or GPS-spoofing app, then try again. If you believe this is wrong, contact support.',
        403,
        'MOCK_LOCATION_DETECTED',
      );
    }
  }

  if (driver.walletBalancePesewas < 0) {
    throw new AppError(
      `Account suspended — ${formatGhs(Math.abs(driver.walletBalancePesewas))} outstanding. Top up your wallet to go back online.`,
      402,
      'NEGATIVE_WALLET_BALANCE'
    );
  }

  /**
   * THE KNOB THAT DID NOTHING.
   *
   * `DRIVER_REQUIRED_WALLET_TO_GO_ONLINE_PESEWAS` is registered in the settings
   * console with the help text "A driver below this cannot go online. Raising
   * it takes drivers offline the moment they next try", and `publicConfig()`
   * ships it to the app. Nothing read it. The only balance test here was the
   * negative-balance one above — a debt check, not a floor — so an operator who
   * set the floor to GH₵50 got exactly the behaviour they had at GH₵0.
   *
   * Enforced from the live setting rather than the boot-time env snapshot, for
   * the same reason as the withdrawal minimum: the app is told the current
   * value, so the refusal has to use the current value or the two disagree.
   */
  const requiredFloat =
    require('../../config/settings').get('DRIVER_REQUIRED_WALLET_TO_GO_ONLINE_PESEWAS')
    ?? env.DRIVER_REQUIRED_WALLET_TO_GO_ONLINE_PESEWAS
    ?? 0;
  if (requiredFloat > 0 && driver.walletBalancePesewas < requiredFloat) {
    throw new AppError(
      `You need ${formatGhs(requiredFloat)} in your wallet to go online. You have ${formatGhs(driver.walletBalancePesewas)} — top up ${formatGhs(requiredFloat - driver.walletBalancePesewas)} and you are good to go.`,
      402,
      'WALLET_BELOW_ONLINE_MINIMUM',
    );
  }

  // Rating & acceptance-rate enforcement — the driver terms screen warns that a
  // pattern of low ratings/declines "may affect your driver level or trigger a
  // review," but nothing previously enforced it. Mirror the document/wallet gates
  // above: block going online (rather than silently suspending) once a driver has
  // enough history to judge fairly.
  if (env.NODE_ENV !== 'development') {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const [ratingAgg, accepted, declined] = await Promise.all([
      // The go-online rating gate must judge a driver on ratings that mean
      // something: a rider who 1-stars every trip cannot be what pushes a driver
      // below the threshold and off the platform.
      prisma.driverRating.aggregate({
        where: await ratingIntegrity.ratingWhere({ driverId }),
        _avg: { stars: true },
        _count: { stars: true },
      }),
      prisma.dispatchAction.count({ where: { driverId, action: 'ACCEPTED', createdAt: { gte: thirtyDaysAgo } } }),
      prisma.dispatchAction.count({ where: { driverId, action: 'DECLINED', createdAt: { gte: thirtyDaysAgo } } }),
    ]);

    if (ratingAgg._count.stars >= 5 && (ratingAgg._avg.stars ?? 5) < 3.5) {
      throw new AppError(
        'Your rating has fallen below the minimum required to accept trips. Contact support to appeal.',
        403,
        'RATING_TOO_LOW',
      );
    }

    const totalDispatches = accepted + declined;
    if (totalDispatches >= 10 && accepted / totalDispatches < 0.3) {
      throw new AppError(
        'Your acceptance rate is too low to go online. Accept more of your dispatched trips to restore access.',
        403,
        'ACCEPTANCE_RATE_TOO_LOW',
      );
    }
  }

  if (lat && lng && !isWithinGhana(lat, lng) && env.NODE_ENV !== 'development') {
    throw new AppError('Location outside of Ghana. Please check your GPS.', 400, 'INVALID_LOCATION');
  }

  // Twelve hours online without a real break → rest first. See fatigue.service.
  await require('../../services/fatigue.service').assertRested(driverId);

  const [updated] = await prisma.$transaction([
    prisma.driver.update({
      where: { id: driverId },
      data: { isOnline: true, currentLat: lat, currentLng: lng },
    }),
    // Start an online session for real hour tracking
    prisma.onlineSession.create({
      data: { driverId, startTime: new Date() },
    }),
  ]);

  // Publish location to Redis
  if (lat && lng) {
    await redis.set(`driver:${driverId}:location`, JSON.stringify({ lat, lng, heading: 0, speed: 0 }), 'EX', 3600);
    /**
     * Enter the dispatch pool NOW, not on the first location ping.
     *
     * `supply-index.service.js` documents this as intended behaviour — "a
     * driver is in the index from the moment they are eligible, not from their
     * first ping" — but nothing implemented it. The gap is a real one on a
     * cold start: the driver app's first GPS fix can be several seconds after
     * the toggle flips, and a rider requesting inside that window found no
     * supply and got NO_DRIVERS_FOUND with drivers sitting right there.
     */
    await supply.upsertDriver(driverId, lat, lng);
    // Legacy set, still read by the admin live map, heatmap and redispatch.
    await redis.geoadd('drivers:online', lng, lat, driverId).catch(() => {});
  }

  // Riders who are ALREADY searching do not learn about this driver on their
  // own — a cascade builds its candidate list from the supply that existed when
  // the request was made. Reported as "I requested a trip, then switched the
  // driver online, and the dispatch never arrived". Fire-and-forget: a driver
  // going online must never fail because someone else's search misbehaved.
  setImmediate(() => {
    dispatchCascade
      .notifySupplyAvailable(driverId)
      .catch((err) => logger.warn(`Supply wake-up failed for ${driverId}: ${err.message}`));
  });

  return updated;
}

async function goOffline(driverId) {
  const [updated] = await prisma.$transaction([
    prisma.driver.update({
      where: { id: driverId },
      data: { isOnline: false },
    }),
    // Close the most recent active online session
    prisma.onlineSession.updateMany({
      where: { driverId, endTime: null },
      data: { endTime: new Date() },
    }),
  ]);
  await redis.del(`driver:${driverId}:location`);
  // Leave the pool immediately rather than lingering for the presence TTL —
  // going offline is an explicit "stop sending me work", and 90 seconds of
  // offers after it is 90 seconds of offers the driver will decline, which
  // counts against the acceptance rate that gates going online at all.
  await supply.removeDriver(driverId);
  await redis.zrem('drivers:online', driverId).catch(() => {});
  return updated;
}

async function getActiveTrip(driverId) {
  // BUGFIX (phantom "Resume Trip" on a fresh install): this matched SCHEDULED
  // and FILLING with no time bound at all, so a trip the driver created and
  // abandoned days ago was still offered as resumable — including after the
  // app was deleted and sideloaded again, which is how it was reported. Sweep
  // those to EXPIRED first, then only accept an unstarted trip whose departure
  // is still within the grace window. Trips actually under way
  // (CONFIRMED → IN_PROGRESS) are unaffected: they stay resumable forever,
  // which is the whole point of the banner.
  await expireStaleTrips(prisma, { driverId });

  const trip = await prisma.trip.findFirst({
    where: {
      driverId,
      OR: [
        // Time-bounded: a started trip nothing has reported on for hours is
        // abandoned, not resumable. See liveInFlightTripFilter — the unbounded
        // status list that used to be here is why a midnight trip was still
        // offered as resumable the next afternoon.
        liveInFlightTripFilter(),
        liveUnstartedTripFilter(),
      ],
    },
    include: {
      route: { include: { virtualStops: { where: { isActive: true }, orderBy: { sequence: 'asc' } } } },
      vehicle: true,
      // Who is paying for whom — see attachGroupSummary.
      group: { include: { leadPassenger: { select: { id: true, name: true } } } },
      bookings: {
        where: { ...seatOccupyingWhere() },
        include: { user: { select: { id: true, name: true, phone: true, profilePhoto: true, preferences: true } } },
      },
    },
    orderBy: { createdAt: 'desc' },
  });
  return trip ? attachGroupSummary(attachFarePerSeat(trip)) : null;
}

/**
 * The trips tab: everything not yet finished, plus the latest finished ones.
 * This returned EVERY trip the driver had ever driven, each with its seats —
 * a payload that grows by twenty trips a day for a busy driver, re-fetched on
 * every visit to the tab. Older history is paged by GET /driver/trips.
 */
const ALL_TRIPS_HISTORY = 100;
async function getAllTrips(driverId) {
  const { TERMINAL_STATUSES } = require('../../services/trip-state.service');
  const query = (where, extra = {}) => prisma.trip.findMany({
    where: { driverId, ...where },
    ...extra,
    include: {
      route: true,
      vehicle: true,
      group: { include: { leadPassenger: { select: { id: true, name: true } } } },
      bookings: {
        where: { ...seatOccupyingWhere() },
        // `isCoveredByLead`/`userId`/`paymentMethod` are what tell a seat the
        // group's host bought apart from a seat somebody booked themselves —
        // without them the trip-complete receipt could only count rows, which is
        // how "one seat at 8 cedis" was printed for a 36-cedi twelve-seat ride.
        select: {
          id: true, userId: true, seatNumber: true, seats: true, fareAmountPesewas: true,
          commissionAmountPesewas: true, paymentStatus: true, paymentMethod: true,
          status: true, isOffline: true, isCoveredByLead: true, heavyCargo: true,
          deviationSurchargePesewas: true,
          // `guestPhone` alongside `guestName`: when a rider books for someone
          // else, the guest's number is the one that reaches the person at the
          // kerb. Without it the driver's seat sheet fell back to the booker's
          // phone and told them to call whoever ordered the car. See item 13.
          guestName: true, guestPhone: true, boardingPin: true, pinVerifiedAt: true,
          user: { select: { id: true, name: true } },
        },
      },
    },
  });
  const [open, ended] = await Promise.all([
    query({ status: { notIn: TERMINAL_STATUSES } }, { orderBy: { departureTime: 'asc' } }),
    query({ status: { in: TERMINAL_STATUSES } }, { orderBy: { departureTime: 'desc' }, take: ALL_TRIPS_HISTORY }),
  ]);
  const trips = [...open, ...ended].sort((a, b) => new Date(a.departureTime) - new Date(b.departureTime));
  // Compute farePerSeatPesewas using the same estimateFare formula the rider home screen uses.
  // Scrubbed like the detail endpoints: with masked calling on, the list was
  // still handing the driver a guest's real number.
  // `reportedAt` here too: the Trips tab reads THIS list, and only the history
  // endpoint carried it, so "Report passenger" never became "Reported"
  // (run 48542700642 #25).
  const reports = ended.length
    ? await prisma.tripReport.findMany({
        where: { driverId, tripId: { in: ended.map((t) => t.id) } },
        select: { tripId: true, createdAt: true },
      })
    : [];
  const reportedAt = new Map(reports.map((r) => [r.tripId, r.createdAt]));
  return trips.map((t) => ({
    ...attachGroupSummary(attachFarePerSeat(scrubBookingSecrets(t))),
    reportedAt: reportedAt.get(t.id) ?? null,
  }));
}

async function devActivate(driverId) {
  // Guard: dev-only endpoint
  if (env.NODE_ENV !== 'development') {
    throw new ForbiddenError('This endpoint is only available in development');
  }

  const minBalance = require('../../config/settings').get('DRIVER_REQUIRED_WALLET_TO_GO_ONLINE_PESEWAS') ?? env.DRIVER_REQUIRED_WALLET_TO_GO_ONLINE_PESEWAS ?? 20;
  const driver = await prisma.driver.findUnique({
    where: { id: driverId },
    select: { id: true, walletBalancePesewas: true },
  });
  if (!driver) throw new NotFoundError('Driver');

  const currentBalance = driver.walletBalancePesewas ?? 0;
  const topUp = currentBalance < minBalance ? minBalance - currentBalance : 0;

  // Atomically update status + wallet, and record the transaction
  return prisma.$transaction(async (tx) => {
    const updated = await tx.driver.update({
      where: { id: driverId },
      data: {
        status: 'ACTIVE',
        ...(topUp > 0 && { walletBalancePesewas: { increment: topUp } }),
      },
    });
    // Same as admin approval: the matcher only dispatches to a verified vehicle.
    await tx.vehicle.updateMany({ where: { driverId, isActive: true }, data: { isVerified: true } });

    if (topUp > 0) {
      await tx.walletTransaction.create({
        data: {
          driverId,
          type: 'TOP_UP',
          amountPesewas: topUp,
          description: 'Dev-activate wallet top-up',
          balanceBeforePesewas: currentBalance,
          balanceAfterPesewas: currentBalance + topUp,
        },
      });
    }

    return updated;
  });
}
async function getTripHistory(driverId, page = 1, limit = 20) {
  const skip = (page - 1) * limit;
  const [trips, total] = await Promise.all([
    prisma.trip.findMany({
      where: { driverId, status: { in: ['COMPLETED', 'CANCELLED'] } },
      include: { route: true, bookings: { select: { id: true, fareAmountPesewas: true, paymentStatus: true } } },
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
    }),
    prisma.trip.count({ where: { driverId, status: { in: ['COMPLETED', 'CANCELLED'] } } }),
  ]);
  // A filed report shows on its trip, so it is not filed twice and the driver
  // can see it landed (run 48448317364 #20).
  const reports = trips.length
    ? await prisma.tripReport.findMany({
        where: { driverId, tripId: { in: trips.map((t) => t.id) } },
        select: { tripId: true, createdAt: true },
      })
    : [];
  const reportedAt = new Map(reports.map((r) => [r.tripId, r.createdAt]));
  return {
    trips: trips.map((t) => ({ ...t, reportedAt: reportedAt.get(t.id) ?? null })),
    total,
    page,
    totalPages: Math.ceil(total / limit),
  };
}

/**
 * PRESENCE OVER HTTP — the second way into the dispatch pool.
 *
 * "On the admin dispatch page the driver shows as not dispatchable and it's
 * only socket. Is there another way to connect the driver apart from the
 * socket?"
 *
 * There was not, and that was a single point of failure for the whole platform.
 * `supply.upsertDriver` — the only thing that puts a driver in the Redis geo-set
 * `matcher.service` searches, and the only thing that refreshes the 90-second
 * presence key — was called from exactly two places: `goOnline`, once, and the
 * `driver:location_update` socket handler. So a driver whose websocket was
 * refused, blocked by a captive portal or carrier proxy, or simply dropped
 * without reconnecting, aged out of the pool 90 seconds later and became
 * invisible to dispatch while their app cheerfully showed them as online.
 *
 * This is the fallback: the same write, reachable over plain HTTP with the same
 * bearer token. It is deliberately NOT a replacement — the socket is still how
 * an offer REACHES a driver, and this endpoint says so in its response — but a
 * driver who can make an HTTP request can now stay dispatchable, and the app can
 * beat this on a slow timer whenever the socket is not connected.
 *
 * Returns the same eligibility verdict the admin dispatch panel computes, so
 * the driver app can tell the driver why they are not getting trips instead of
 * leaving them to guess.
 */
async function recordPresence(driverId, { lat, lng, heading = 0, speed = 0, ageMs } = {}) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    throw new AppError('A valid location is required.', 400, 'INVALID_LOCATION');
  }
  // Same rule as `goOnline` above and as the socket's location handler — a
  // driver must never get two different answers about the same coordinate. The
  // development exemption matches `goOnline`'s, so a simulator location does not
  // make half the platform untestable.
  if (!isWithinGhana(lat, lng) && env.NODE_ENV !== 'development') {
    throw new AppError(
      'Location outside Ghana — you will not appear online or receive trip requests until GPS reports a location inside Ghana.',
      400,
      'GEO_OUT_OF_BOUNDS',
    );
  }

  const driver = await prisma.driver.findUnique({
    where: { id: driverId },
    select: { id: true, isOnline: true, status: true, requestsPaused: true },
  });
  if (!driver) throw new NotFoundError('Driver');

  // Offline is a decision, not a network condition. Refreshing presence for a
  // driver who has deliberately gone offline would put them back in the pool.
  if (!driver.isOnline) {
    return { inPool: false, reason: 'You are offline.', dispatchable: false };
  }

  // When the GPS took it, as in driver.socket.js (run 47116823743 #5).
  const fixAgeMs = Number.isFinite(ageMs) ? Math.min(Math.max(0, ageMs), 3_600_000) : 0;
  const payload = JSON.stringify({ lat, lng, heading, speed, timestamp: Date.now(), fixAt: Date.now() - fixAgeMs });
  const [supplyResult] = await Promise.all([
    supply.upsertDriver(driverId, lat, lng),
    redis.set(`driver:${driverId}:location`, payload, 'EX', 3600).catch(() => {}),
    redis.geoadd('drivers:online', lng, lat, driverId).catch(() => {}),
    // Same channel name the socket handler publishes on (driver.socket.js's
    // LOCATION_UPDATE_CHANNEL) — riders subscribe to it by driver id, so an
    // HTTP-kept-alive driver still moves on a rider's map.
    redis.publish(`driver:${driverId}:location`, payload).catch(() => {}),
    // The admin live map reads this channel; a driver kept alive over HTTP
    // should still move on it.
    redis
      .publish(
        'admin:driver_locations',
        JSON.stringify({ driverId, lat, lng, heading, speed, timestamp: Date.now() }),
      )
      .catch(() => {}),
    prisma.driver
      .update({ where: { id: driverId }, data: { currentLat: lat, currentLng: lng, currentHeading: heading } })
      .catch(() => {}),
  ]);

  /**
   * REJOINING OVER HTTP IS STILL REJOINING.
   *
   * BUGFIX ("i request on the rider app, switch back to the driver app on the
   * same phone, and nothing shows"). The socket handler treats the
   * absent→present edge as a dispatch event and re-runs any parked search
   * (`notifySupplyAvailable`); this endpoint — the one path that works when the
   * socket is dead, which is EXACTLY the same-handset case — did not. So a
   * driver whose presence key expired while they were in the rider app came
   * back into the pool silently, and the search that had already walked past
   * them never looked again.
   *
   * Gated on the edge, like the socket, so a driver beating this every 25 s
   * pays for it once per absence rather than once per beat.
   */
  if (supplyResult?.rejoined) {
    // Lazily required: the cascade reaches back into the socket layer through
    // trip-events.publisher, and a top-level require would close that loop at
    // module load.
    require('../../services/dispatch-cascade.service')
      .notifySupplyAvailable(driverId)
      .catch(() => {});
  }

  const { explainIneligible } = require('../../services/driver-availability');
  const [ineligible] = await explainIneligible(prisma, [driverId]).catch(() => []);

  return {
    inPool: true,
    rejoined: !!supplyResult?.rejoined,
    presenceTtlSeconds: supply.PRESENCE_TTL_SECONDS,
    dispatchable: !ineligible,
    reason: ineligible?.reason ?? null,
    // Paused by the missed-offer rule rather than by the driver: the banner says
    // which (run 47369209373 #4). Set in dispatch-cascade.noteMissedOffer.
    autoPaused:
      ineligible?.reason === 'REQUESTS_PAUSED' &&
      !!(await redis.get(`dispatch:autopaused:${driverId}`).catch(() => null)),
    /**
     * Presence is not delivery. This refresh keeps the driver in the candidate
     * pool, but the OFFER itself is emitted to their socket room (and, failing
     * that, an FCM data push). A driver polling this endpoint with no socket is
     * findable but not reachable, and the app should say so rather than let them
     * believe HTTP alone is enough.
     */
    note: 'Presence refreshed. Offers still arrive over the socket or a push notification.',
  };
}

/** Farther than this from the pickup, on a fresh fix, "I have arrived" is refused (run 47116823743 #5). */
const MANUAL_ARRIVE_MAX_M = 500;
async function arriveAtPickup(driverId, tripId) {
  // The ownership `findFirst` that used to open this function is gone —
  // `requireDriverId` performs the same check inside the transaction, off the
  // row the state machine already reads. See applyTransitionTx: it removes a
  // full database round trip from the path between the driver's tap and the
  // rider's screen, and it closes a small race the outside-the-transaction
  // check had.
  //
  // Was a bare `prisma.trip.update({ status: 'ARRIVED_AT_PICKUP' })` behind a
  // local, advisory guard. Now the one guarded write path: legality, actor
  // permission, version CAS, TripEvent and the realtime fan-out in one call.
  /**
   * A FRESH FIX FAR FROM THE PICKUP IS NOT AN ARRIVAL.
   *
   * Run 47116823743 #5: "I'm at the pickup" from 1.2 km away told the rider
   * "your driver is here" and started the waiting fee. Only a fresh fix can
   * refuse — no fix or a stale one lets the driver through, because a dead
   * GPS must not strand a driver who really is at the kerb.
   */
  const fix = await redis.get(`driver:${driverId}:location`).then((r) => (r ? JSON.parse(r) : null)).catch(() => null);
  if (fix && Number.isFinite(fix.fixAt) && Date.now() - fix.fixAt <= 60_000) {
    const trip = await prisma.trip.findFirst({
      where: { id: tripId, driverId },
      select: { pickupLat: true, pickupLng: true, bookings: { where: seatOccupyingWhere(), select: { pickupLat: true, pickupLng: true } } },
    });
    const metres = trip ? routeGeometry.metersFromPickup(trip, { lat: fix.lat, lng: fix.lng }) : null;
    if (metres != null && metres > MANUAL_ARRIVE_MAX_M) {
      throw new AppError(
        `You're about ${(metres / 1000).toFixed(1)} km from the pickup. Mark arrived when you get there.`,
        409,
        'TOO_FAR_FROM_PICKUP',
      );
    }
  }

  const { trip: updated } = await tripState.applyTransition(tripId, 'ARRIVED_AT_PICKUP', {
    actor: tripState.ACTOR.DRIVER,
    actorId: driverId,
    requireDriverId: driverId,
  });

  // The "your driver has arrived" push is NOT sent here any more. It is sent by
  // services/trip-notify.service.js off the committed transition above, so that
  // every route to ARRIVED_AT_PICKUP — this one, the REST ride endpoints, an
  // admin correction — notifies the rider identically. A push written next to
  // one of several callers is a push the other callers silently don't send.
  return updated;
}

async function getTripById(driverId, tripId) {
  const trip = await prisma.trip.findFirst({
    where: { id: tripId, driverId },
    include: {
      route: { include: { virtualStops: { where: { isActive: true }, orderBy: { sequence: 'asc' } } } },
      vehicle: true,
      bookings: {
        where: { ...seatOccupyingWhere() },
        include: {
          // `id` IS LOAD-BEARING. Both driver screens that list passengers key
          // off it, and neither could ever see anybody without it:
          //
          //   chat/[id].tsx        .filter(b => [...].includes(b.status) && b.user?.id)
          //   rate-passengers/[id] .filter(b => b.status !== 'CANCELLED' && b.user?.id)
          //
          // Omitting it from the select meant `b.user` arrived as
          // `{ name, phone, profilePhoto }` with no id, so BOTH filters rejected
          // every booking and both screens rendered their empty states:
          // "No passengers yet" on a trip with riders aboard (so the rider's
          // private chat message had nobody to be addressed to), and
          // "No passengers to rate" after a completed trip with two passengers.
          // rate-passengers also posts the rating against this id, so the screen
          // could not have worked even if it had rendered.
          user: { select: { id: true, name: true, phone: true, profilePhoto: true, preferences: true } },
        },
      },
    },
  });
  if (!trip) throw new NotFoundError('Trip');

  /**
   * WHO THIS DRIVER HAS ALREADY RATED.
   *
   * BUGFIX (item 6: "if I rate a passenger and I go to the complete page and
   * click on rate a passenger, it's like the rating I gave didn't go through —
   * the rate button should be greyed out so the response is locked in").
   *
   * The rating DID go through: `PassengerRating` is unique on
   * (driverId, tripId, userId) and the write succeeded. But nothing ever read it
   * back, so the receipt's "Rate Passengers" button looked identical before and
   * after, and re-opening the flow re-asked for a verdict already recorded. A
   * driver has no way to tell a stored rating from a lost one except by being
   * shown it.
   *
   * Returned as ids rather than a boolean so the rating screen can also mark the
   * individual passengers it has already collected on a multi-passenger trip,
   * instead of the receipt knowing only "all or nothing".
   */
  const rated = await prisma.passengerRating.findMany({
    where: { driverId, tripId },
    select: { userId: true, stars: true },
  });

  /**
   * AND THE DRIVER STILL MAY NOT READ THE CODE.
   *
   * SECURITY FIX, found while adding the departure gate below. `scrubBookingSecrets`
   * exists precisely because a driver who can read the rider's Verify My Ride
   * code off their own payload has verified nothing — and it was applied to the
   * ACTIVE-trip read and not to this one. The booking `include` here has no
   * `select`, so every column came back, `boardingPin` among them, to the two
   * screens a driver spends the whole ride on.
   *
   * Now that `IN_PROGRESS` is gated on `pinVerifiedAt`, this stops being a
   * privacy slip and becomes a hole in the gate itself: a driver could read the
   * digits from the response and satisfy the check without ever asking the
   * passenger, which is exactly the failure the feature is named after.
   */
  /**
   * WHERE THE BUS IS ALONG ITS ROUTE (A7, fixes B3), 0..1 — the same frame the
   * bookings' boardRatio/alightRatio were measured in (one route line, from
   * routeLineForTrip). The driver's Stop Timeline advances past a drop once the
   * bus is beyond it, instead of sticking on the first drop until the trip ends.
   * Only while moving with passengers; null otherwise.
   * ponytail: refreshed with the screen's 30 s refetch, so the timeline can lag a
   * stop by up to 30 s; push it on the location frame if that ever matters.
   */
  let busRatio = null;
  if (trip.status === 'IN_PROGRESS') {
    const [line, me] = await Promise.all([
      require('../bookings/bookings.service').routeLineForTrip(tripId).catch(() => null),
      prisma.driver.findUnique({ where: { id: driverId }, select: { currentLat: true, currentLng: true } }),
    ]);
    if (line && me) busRatio = require('../../services/trip-position.service').busRatioFor({ status: trip.status, driver: me }, line);
  }

  // Tips live in the wallet ledger, not on the booking — the detail screen
  // left them out of 'Total earned' (run 47116823743 #10).
  const tips = await prisma.walletTransaction.aggregate({
    where: { driverId, tripId, type: 'TIP' },
    _sum: { amountPesewas: true },
  }).catch(() => null);

  return {
    ...scrubBookingSecrets(attachFarePerSeat(trip)),
    busRatio,
    tipPesewas: tips?._sum?.amountPesewas ?? 0,
    ratedUserIds: rated.map((r) => r.userId),
    ratedStarsByUserId: Object.fromEntries(rated.map((r) => [r.userId, r.stars])),
  };
}

// Statuses from which a dispatched trip may still be accepted by its driver.
// Once a trip leaves this set (cancelled, completed, already in progress, or
// already confirmed) the dispatch is stale and must be rejected.
const ACCEPTABLE_DISPATCH_STATUSES = ['SCHEDULED', 'FILLING'];

/**
 * ONE VERB FOR "I'LL TAKE THIS TRIP", WHATEVER KIND OF TRIP IT IS.
 *
 * BUGFIX — "I clicked on the accept button, it said failed to accept."
 *
 * There are three ways a driver can come to hold a trip, and each has its own
 * endpoint with its own preconditions:
 *
 *   - `acceptDispatch`  — the trip is ALREADY assigned to this driver
 *                         (`driverId` matches) and sits at SCHEDULED/FILLING.
 *   - `rides.acceptRide` — the cascade is offering it; `driverId` is still
 *                         NULL and the trip sits at MATCHING, or a previous
 *                         driver gave it back (REASSIGNING).
 *
 * The driver app had to guess which one applied from a `kind` string passed
 * through navigation params — and the dispatch list, which is where most taps
 * come from, passed no params at all. So every tap defaulted to
 * `acceptDispatch`, whose very first line is `findFirst({ id, driverId })`. On
 * a cascade offer `driverId` is NULL, that returns nothing, and the driver got
 * a 404 rendered as "Failed to accept trip."
 *
 * The trip row already knows which case it is. Nothing about that decision
 * belonged on the client.
 */
/**
 * WHAT THIS TRIP WILL TAKE OUT OF THE DRIVER'S WALLET BEFORE IT PAYS ANYTHING IN.
 *
 * A CASH seat has no payment webhook, so the platform's commission is collected
 * at BOARDING (`boardPassenger`) by debiting the driver. Card/MoMo seats settle
 * through the webhook and `completeTrip` CREDITS the driver, so they need no
 * float at all.
 *
 * Shared by `assertCanAffordTrip` below and exported so the offer payload and
 * the accept guard cannot compute two different numbers for one ride.
 */
async function walletRequiredForTrip(tripId) {
  const trip = await prisma.trip.findUnique({
    where: { id: tripId },
    select: {
      commissionRate: true,
      bookings: {
        where: seatOccupyingWhere(),
        select: {
          fareAmountPesewas: true,
          commissionAmountPesewas: true,
          paymentMethod: true,
          paymentStatus: true,
        },
      },
    },
  });
  if (!trip) return 0;
  const rate = trip.commissionRate ?? 0.15;
  return trip.bookings.reduce((n, b) => {
    if (b.paymentMethod !== 'CASH' || b.paymentStatus === 'PAID') return n;
    return n + (b.commissionAmountPesewas ?? Math.round((b.fareAmountPesewas || 0) * rate));
  }, 0);
}

/**
 * REFUSE THE RIDE AT THE OFFER, NOT AT THE KERB.
 *
 * BUGFIX ("I accepted a trip and got to the pickup point, but when I tried to
 * mark the passenger as boarded, THAT is when I got insufficient funds. The
 * drivers need to know this before they can even accept the trip").
 *
 * The only check that existed lived inside `boardPassenger`, which is the last
 * possible moment: the driver has already been dispatched, already declined
 * other work, already driven to the pickup, and the passenger is standing
 * there. Same fact, moved to the front of the trip — and it answers with the
 * numbers, so the app can say "top up GH₵4.20", not "insufficient funds".
 *
 * Deliberately in `claimTrip`, the ONE verb every accept path routes through
 * (dispatch, cascade and reassignment), so no fourth path can skip it.
 */
async function assertCanAffordTrip(driverId, tripId) {
  const required = await walletRequiredForTrip(tripId);
  if (required <= 0) return;
  const driver = await prisma.driver.findUnique({
    where: { id: driverId },
    select: { walletBalancePesewas: true },
  });
  const balance = driver?.walletBalancePesewas ?? 0;
  if (balance >= required) return;
  const err = new AppError(
    `This ride is paid in cash, so GH₵${(required / 100).toFixed(2)} of commission comes out of your wallet when you board. You have GH₵${(balance / 100).toFixed(2)}. Top up GH₵${((required - balance) / 100).toFixed(2)} and it is yours.`,
    402,
    'INSUFFICIENT_WALLET_FOR_TRIP',
  );
  err.details = {
    requiredPesewas: required,
    balancePesewas: balance,
    shortfallPesewas: required - balance,
  };
  throw err;
}

async function claimTrip(driverId, tripId) {
  const trip = await prisma.trip.findUnique({
    where: { id: tripId },
    select: { id: true, driverId: true, status: true },
  });
  if (!trip) throw new NotFoundError('Trip');

  // Before any of the three claim paths commit anything.
  await assertCanAffordTrip(driverId, tripId);

  if (trip.driverId === driverId && ACCEPTABLE_DISPATCH_STATUSES.includes(trip.status)) {
    return acceptDispatch(driverId, tripId);
  }

  // A trip a previous driver gave back (REASSIGNING) is back in the cascade,
  // so it is claimed exactly like a fresh search. It used to have its own
  // `claimReassignedTrip`, which skipped the self-ride fraud check, ignored a
  // live offer held by another driver, never stopped the cascade or took the
  // driver out of supply — and was reachable bare, without the wallet check
  // above, at POST /driver/trips/:id/claim-reassignment.
  if (trip.driverId == null && ['MATCHING', 'REASSIGNING'].includes(trip.status)) {
    // Lazy require: rides.service pulls in the cascade, which pulls in this
    // module. Resolving it at call time rather than load time keeps the cycle
    // from biting during startup.
    const rides = require('../rides/rides.service');
    await rides.acceptRide(driverId, tripId);
    // acceptRide answers with a summary; the dispatch controller and the app
    // both expect a trip-shaped object, so hand back the row it landed on.
    return prisma.trip.findUnique({ where: { id: tripId } });
  }

  if (trip.driverId && trip.driverId !== driverId) {
    throw new AppError('Another driver already took this trip.', 409, 'DISPATCH_UNAVAILABLE');
  }
  throw new AppError('This dispatch has expired or already been claimed.', 409, 'DISPATCH_UNAVAILABLE');
}

async function acceptDispatch(driverId, tripId) {
  const trip = await prisma.trip.findFirst({ where: { id: tripId, driverId } });
  if (!trip) throw new NotFoundError('Trip');

  // Atomic, guarded transition: only confirm if the trip is still in an
  // acceptable pre-dispatch state. The conditional updateMany makes concurrent
  // accepts race-safe — the first writer wins and any later/expired accept sees
  // count === 0 and is rejected with 409 (the client handles 409/410 by
  // navigating away with a "dispatch unavailable" message). The ACCEPTED action
  // is only recorded when the claim actually succeeds.
  if (!ACCEPTABLE_DISPATCH_STATUSES.includes(trip.status)) {
    throw new AppError('This dispatch has expired or already been claimed.', 409, 'DISPATCH_UNAVAILABLE');
  }

  let result;
  try {
    // The hand-rolled conditional updateMany is gone. `applyTransition` does the
    // same compare-and-swap — conditioned on status AND version — and adds the
    // legality check, the append-only event and the version bump the old write
    // could not produce. The audit row is written in the same transaction, so a
    // claim can never commit without its DispatchAction (or vice versa).
    result = await prisma.$transaction(async (tx) =>
      tripState.applyTransitionTx(tx, tripId, 'CONFIRMED', {
        actor: tripState.ACTOR.DRIVER,
        actorId: driverId,
        expectedVersion: trip.version,
        sideEffects: async (innerTx) => {
          await innerTx.dispatchAction.create({ data: { driverId, tripId, action: 'ACCEPTED' } });
        },
      }),
    );
  } catch (err) {
    if (err.code === 'VERSION_CONFLICT' || err.code === 'ILLEGAL_TRANSITION') {
      throw new AppError('This dispatch has expired or already been claimed.', 409, 'DISPATCH_UNAVAILABLE');
    }
    throw err;
  }

  tripState.publishCommitted(result);
  return result.trip;
}

/**
 * "No thanks" — routed the same way `claimTrip` routes an accept.
 *
 * Declining a cascade offer is not the same operation as declining a trip
 * already assigned to you: the first advances the cascade to the next
 * candidate and leaves the trip at MATCHING, the second releases a trip you
 * hold. `declineDispatch` only ever knew how to do the second, so passing on
 * an offer from the dispatch list 404'd exactly like accepting one did.
 */
async function declineTrip(driverId, tripId) {
  const trip = await prisma.trip.findUnique({
    where: { id: tripId },
    select: { id: true, driverId: true, status: true },
  });
  if (!trip) throw new NotFoundError('Trip');

  if (trip.driverId == null && ['MATCHING', 'REASSIGNING'].includes(trip.status)) {
    const rides = require('../rides/rides.service');
    await rides.declineRide(driverId, tripId);
    return prisma.trip.findUnique({ where: { id: tripId } });
  }
  return declineDispatch(driverId, tripId);
}

async function declineDispatch(driverId, tripId) {
  const trip = await prisma.trip.findFirst({ where: { id: tripId, driverId } });
  if (!trip) throw new NotFoundError('Trip');
  // Declining an assigned trip releases it. For an on-demand ride that means
  // REASSIGNING — the same trip goes back to dispatch keeping its id, receipt
  // and share link. Only a trip nobody else can take is cancelled outright.
  const canRedispatch = !trip.routeId && trip.status !== 'REASSIGNING';
  const target = canRedispatch ? 'REASSIGNING' : 'CANCELLED';

  const result = await prisma.$transaction(async (tx) =>
    tripState.applyTransitionTx(tx, tripId, target, {
      actor: canRedispatch ? tripState.ACTOR.SYSTEM : tripState.ACTOR.DRIVER,
      actorId: driverId,
      payload: { declinedBy: driverId },
      data: canRedispatch
        ? { driverId: null, vehicleId: null, assignedAt: null, redispatchCount: { increment: 1 } }
        : { cancelledBy: tripState.ACTOR.DRIVER, cancellationReason: 'DRIVER_DECLINED' },
      sideEffects: async (innerTx) => {
        await innerTx.dispatchAction.create({ data: { driverId, tripId, action: 'DECLINED' } });
      },
    }),
  );
  tripState.publishCommitted(result);

  if (canRedispatch) {
    // Excluded so the driver who just passed cannot immediately be re-offered it.
    dispatchCascade
      .startCascade(tripId, { kind: 'REASSIGNMENT', excludeDriverId: driverId })
      .catch((err) => logger.warn(`Redispatch after decline failed for ${tripId}: ${err.message}`));
  }
  return result.trip;
}

async function uploadDocument(driverId, file, type) {
  if (!file || !file.buffer) throw new AppError('No file provided', 400);
  if (!type) throw new AppError('Document type is required', 400);

  /**
   * `uploadBuffer` RESOLVES THE URL ITSELF. IT IS NOT A CLOUDINARY RESPONSE.
   *
   * BUGFIX ("I upload the profile picture on the driver app and nothing
   * happens"). This read `result.secure_url` off a value that is a plain
   * string — every branch of `uploadBuffer` resolves the URL, not the provider's
   * response object — so `url` was `undefined`, always. Prisma drops `undefined`
   * from an update, so the column was never written and the endpoint answered a
   * cheerful `200 {type, status: 'PENDING'}` with no `url` in it. The driver was
   * told it worked, the avatar never changed, and the same silence swallowed the
   * licence and Ghana-card uploads, which is the more serious half: a driver
   * could complete verification with nothing stored against their account.
   *
   * Tolerant of both shapes so a future change to `uploadBuffer` cannot
   * re-introduce it quietly.
   */
  const uploaded = await cloudinaryService.uploadBuffer(file.buffer, {
    folder: `eyego/drivers/${driverId}/documents`,
    resource_type: 'image',
    public_id: `${type.toLowerCase()}_${Date.now()}`,
  });
  const url = typeof uploaded === 'string' ? uploaded : uploaded?.secure_url;
  if (!url) throw new AppError('Upload failed — the image could not be stored', 502, 'UPLOAD_FAILED');

  const fieldMap = {
    DRIVERS_LICENSE: 'licensePhoto',
    PROFILE_PHOTO: 'profilePhoto',
    GHANA_CARD: 'ghanaCardPhoto',
  };

  /**
   * A PROFILE PHOTO IS NOT A LEGAL DOCUMENT.
   *
   * BUGFIX ("when I upload the profile photo at the documents page it tells me
   * it's been submitted and will take 1–2 business days"). `PROFILE_PHOTO` was
   * filed into `documentReview` alongside the licence and the Ghana card, so
   * changing your avatar queued a KYC review — and, because the review map is
   * what gates going online, an avatar change could put a working driver back
   * behind a verification wall.
   *
   * It is a picture of your face on your own profile. It saves, it shows, done.
   */
  const REVIEWABLE = ['DRIVERS_LICENSE', 'GHANA_CARD'];

  const field = fieldMap[type];
  if (field) {
    const data = { [field]: url };

    if (REVIEWABLE.includes(type)) {
      // New/re-uploaded documents go to PENDING review, not straight to VERIFIED —
      // previously any photo present flipped status to VERIFIED with zero human review.
      const current = await prisma.driver.findUnique({ where: { id: driverId }, select: { documentReview: true } });
      let review = {};
      try { review = current?.documentReview ? JSON.parse(current.documentReview) : {}; } catch { /* reset on malformed data */ }
      review[type] = { status: 'PENDING', reviewedAt: null, rejectionReason: null };
      data.documentReview = JSON.stringify(review);
    }

    await prisma.driver.update({ where: { id: driverId }, data });
  }

  return {
    url,
    // The driver app reads whichever of these it finds — keep all three so a
    // caller cannot miss the one field that matters.
    documentUrl: url,
    ...(type === 'PROFILE_PHOTO' ? { profilePhotoUrl: url } : {}),
    type,
    status: REVIEWABLE.includes(type) ? 'PENDING' : 'SAVED',
    requiresReview: REVIEWABLE.includes(type),
  };
}

/**
 * How close the driver has to be to the pickup point for starting the trip to
 * mean "I am here" rather than "I am coming".
 *
 * A driver who creates a trip does it FROM their pickup point, and when they
 * are already standing on it, telling every rider "your driver is on the way"
 * is simply false — there is no journey to watch, the ETA counts down to a
 * number that is already zero, and the rider waits for an arrival that has
 * happened. 150 m is tight enough that a driver a street away is still "on the
 * way" and loose enough to survive ordinary urban GPS drift.
 */
const PICKUP_ARRIVAL_RADIUS_M = parseInt(process.env.PICKUP_ARRIVAL_RADIUS_M, 10) || 150;

async function startTrip(driverId, tripId) {
  const trip = await prisma.trip.findFirst({
    where: { id: tripId, driverId },
    // `bookings` is what lets `effectivePickup` see a lone joiner's own moved
    // pin. Without it the arrival check below measures the driver against the
    // trip's original pickup, and a driver standing exactly on the rider's
    // chosen point is told they are still "heading to pickup".
    include: {
      bookings: {
        where: { ...seatOccupyingWhere() },
        select: { pickupLat: true, pickupLng: true },
      },
    },
  });
  if (!trip) throw new NotFoundError('Trip');

  // Where the driver actually is, as of their last ping.
  const driver = await prisma.driver.findUnique({
    where: { id: driverId },
    select: { name: true, currentLat: true, currentLng: true },
  });

  /**
   * "At the pickup" is a fact about geography, not about which button was
   * tapped. Unknown location falls through to EN_ROUTE: claiming the driver
   * has arrived on the strength of a missing coordinate is the one error here
   * that strands a rider waiting at the kerb.
   *
   * Measured against `effectivePickup`, NOT `trip.pickupLat/Lng` — a rider who
   * moved their own pin from the group hub page is collected from the point they
   * chose (and is surcharged for it), so that point is what "already there"
   * means. Measuring against the trip's original pickup is what produced
   * "heading to pickup" for a driver parked exactly where the rider asked.
   * `metersFromPickup` returns null when either end is unknown, which keeps the
   * same fall-through-to-EN_ROUTE behaviour the note above describes.
   */
  const metersToPickup = routeGeometry.metersFromPickup(trip, driver);
  const atPickup = metersToPickup != null && metersToPickup <= PICKUP_ARRIVAL_RADIUS_M;

  /**
   * ARRIVED_AT_PICKUP is only reachable FROM DRIVER_EN_ROUTE — see the
   * transition table in trip-state.service.js. A scheduled or confirmed trip
   * cannot jump straight to it, and trying would throw out of
   * `assertTransition` and fail the driver's swipe.
   *
   * So a driver who is already standing on the pickup point walks both edges:
   * en route, then arrived. Both are real events with real timestamps, which
   * is what the rider's tracking screen and the receipt both replay, and the
   * walk collapses to a single hop for the common case where the trip is
   * already DRIVER_EN_ROUTE.
   */
  const path = atPickup ? ['DRIVER_EN_ROUTE', 'ARRIVED_AT_PICKUP'] : ['DRIVER_EN_ROUTE'];
  const target = path[path.length - 1];

  /**
   * BUGFIX (#29 — "the rider tracking page does nothing and no polyline is
   * shown").
   *
   * This used to `return trip` the moment no transition was needed, and a
   * dispatched ride is created at DRIVER_EN_ROUTE the instant the driver
   * accepts (see the note at the top of this file). So for every dispatched
   * trip the driver's swipe hit that early return: no event was published, no
   * push went out, and — the visible part — `warmRouteForTrip` never ran, so
   * the rider's tracking map had no geometry to draw and sat on an empty
   * screen under a status that had not changed.
   *
   * Starting is now always an event, even when the status is already right.
   * The transition is conditional; the route warm and the publish are not.
   */
  let updated = trip;
  for (const step of path) {
    // Re-checked per hop: the first transition bumps `version`, and passing the
    // original one to the second would fail its own optimistic-concurrency
    // guard. `needsTransition` also skips a hop the trip is already on, which
    // is what makes the two-step walk collapse to one for a dispatched ride.
    if (!needsTransition(updated, step)) continue;
    ({ trip: updated } = await tripState.applyTransition(tripId, step, {
      actor: tripState.ACTOR.DRIVER,
      actorId: driverId,
      // Unpinned for the same reason as departTrip — see there.
    }));
  }

  // The live leg just became `toPickup` and its cache is empty. Compute it
  // before answering, so the client's refetch on success already has a line and
  // an ETA instead of a blank map and "Calculating ETA..." until the driver's
  // next GPS ping. Awaited deliberately: it costs one Directions call (~300ms)
  // and it is the difference between the swipe feeling instant and feeling
  // stuck. Never throws — see warmRouteForTrip.
  //
  // ...and then TELL everyone. Computing it only filled the cache, which serves
  // the next client to ASK; nobody watching the trip was pushed anything, so the
  // rider's screen kept the "Calculating ETA" it had just been reset to until the
  // driver physically moved 50 m. See publishRouteForTrip.
  tripPublisher.publishRouteForTrip(tripId, await routeGeometry.warmRouteForTrip(tripId));

  // Push notifications — non-blocking
  setImmediate(async () => {
    try {
      const bookings = await prisma.booking.findMany({
        where: { tripId, status: 'CONFIRMED', paymentStatus: 'PAID' },
        include: { user: { select: { fcmToken: true } } },
      });
      const tokens = bookings.map(b => b.user?.fcmToken).filter(Boolean);
      if (tokens.length) {
        // Say the true thing. A driver standing on the pickup point who sends
        // "is on the way" tells every rider to keep waiting indoors.
        await pushService.sendMulticastPush(
          tokens,
          atPickup ? 'Your driver is at the pickup point' : 'Driver is on the way',
          atPickup
            ? `${driver?.name ?? 'Your driver'} is waiting at the pickup point`
            : `${driver?.name ?? 'Your driver'} is driving to the pickup point`,
          { type: target, tripId },
        );
      }
    } catch (_) {}
  });

  return updated;
}

async function departTrip(driverId, tripId, { acknowledgeUnderMinimum = false } = {}) {
  const trip = await prisma.trip.findFirst({ where: { id: tripId, driverId } });
  if (!trip) throw new NotFoundError('Trip');
  if (!needsTransition(trip, 'IN_PROGRESS')) return trip;

  /**
   * SOMEBODY IS IN THE CAR, AND EVERY CODE THAT WAS ASKED FOR HAS BEEN GIVEN.
   *
   * BUGFIX (item 16: "I chose to start the trip without boarding and putting the
   * pin in, and it still started the ride"), and "gate starting a ride if no one
   * has been boarded — enforce the boarded functionality end to end".
   *
   * This is the button the report is about: the manage screen's swipe at
   * ARRIVED_AT_PICKUP lands here. Both preconditions live in
   * services/boarding-pin.service.js and are called from here AND from
   * `rides.startTrip`, because two endpoints reach IN_PROGRESS and a guard on
   * one of them is not a guard.
   *
   * Before the occupancy gate below on purpose: "you have 1 of 4 seats, depart
   * anyway?" is a question about money, and it should not be asked of a driver
   * whose passengers are still standing on the pavement.
   */
  await boardingPin.assertReadyToDepart(prisma, tripId);

  /**
   * DEPARTING UNDER MINIMUM OCCUPANCY IS A DECISION, NOT AN ACCIDENT.
   *
   * The group fare is `(base + perKm × km) × surge / maxSeats` — `maxSeats` is
   * the denominator, so a seat on a 15-seater is priced as a fifteenth of the
   * journey. That is correct when the bus is full and brutal when it is not: a
   * driver who departs with one passenger drives the entire route for one
   * fifteenth of its fare, and absorbs the whole shortfall themselves.
   *
   * `MIN_OCCUPANCY_TO_DEPART` existed but only ever gated auto-CONFIRM — nothing
   * consulted it at departure, so this was reachable in one tap with no warning
   * anywhere. The driver found out what it cost them at the end of the trip.
   *
   * Blocking departure outright is the wrong answer: sometimes one paying
   * passenger and a schedule to keep genuinely is the right call, and only the
   * driver can weigh that. So it is refused ONCE, with the numbers, and the app
   * re-sends with `acknowledgeUnderMinimum` if the driver still wants to go.
   * The acknowledgement is recorded on the transition, so "why did this trip run
   * at a loss" is answerable later instead of guessed at.
   *
   * On-demand rides price the whole vehicle and have no seat minimum, so this
   * applies to group trips only.
   */
  /**
   * A PRIVATE HIRE HAS NO EMPTY SEATS TO WAIT FOR.
   *
   * BUGFIX ("swiping to start the trip doesn't work — something is broken past
   * 'at pickup point'").
   *
   * This was `trip.maxSeats > 1`, and on an on-demand ride `maxSeats` is the
   * PARTY SIZE, not seats on sale: a rider who taps the stepper up to three
   * gets a trip with `maxSeats: 3` and exactly ONE booking, because they hired
   * the whole car for their party. The gate below then counted one booking
   * against a four-seat minimum, refused the departure with 409
   * BELOW_MIN_OCCUPANCY, and the driver — standing at the kerb with all three
   * passengers already in the car — was asked whether they really wanted to
   * "depart with empty seats". Tapping "Keep waiting", which is the honest
   * answer to a question that made no sense, left the ride unable to start at
   * all. Cash made it worse: a cash booking is not counted, so a solo party of
   * three read as zero passengers.
   *
   * `requesterId` is the fact that separates the two products — it is set when
   * a RIDER hails a car and null when a DRIVER publishes a trip for strangers
   * to book seats on (see the model note in schema.prisma). Only the latter has
   * an occupancy to be under.
   */
  const isPrivateHire = trip.requesterId != null;
  const isGroupTrip = !isPrivateHire && trip.maxSeats > 1;
  // Read per call, never captured — an operator changing this in /config must
  // take effect on the next departure, not the next deploy.
  const minToDepart =
    require('../../config/settings').get('MIN_OCCUPANCY_TO_DEPART') ?? env.MIN_OCCUPANCY_TO_DEPART;

  /**
   * COUNT PASSENGERS, NOT PAYMENTS.
   *
   * This first read `trip.confirmedSeats`, which is wrong in the one direction
   * that matters: `confirmedSeats` is incremented only when money settles or the
   * driver adds a cash passenger. Cash is the majority payment method here, and
   * a rider who books a seat in the app and pays the driver on boarding leaves
   * it untouched — so a fully sold fifteen-seater reads 0, and the gate below
   * refuses to let a FULL bus depart. Exactly backwards from its purpose.
   *
   * `departureCountedWhere()` asks the question this check actually means:
   * bookings that are committed (CONFIRMED/PAID/BOARDED), regardless of who has
   * paid yet. See the note in utils/booking-status.js for why that is also not
   * `seatOccupyingWhere()` — that set includes unpaid holds, which would let an
   * empty bus depart on the strength of seats about to age out.
   */
  const occupancy = isGroupTrip
    ? await prisma.booking.count({ where: { tripId, ...departureCountedWhere() } })
    : 0;
  if (isGroupTrip && !acknowledgeUnderMinimum && occupancy < minToDepart) {
    const err = new AppError(
      `This trip has ${occupancy} of ${minToDepart} seats needed to break even. ` +
        'Departing now means you earn only what those seats paid.',
      409,
      'BELOW_MIN_OCCUPANCY',
    );
    // The app renders the confirm sheet from these, so the numbers it shows are
    // the server's, not a second copy computed on the phone.
    err.details = { confirmedSeats: occupancy, minOccupancy: minToDepart, maxSeats: trip.maxSeats };
    throw err;
  }
  /**
   * WAITING AT THE PICKUP IS PAID FOR.
   *
   * A hailed driver who reached the pickup and waited out the free minutes was
   * paid nothing for the rest (Uber/Bolt charge it). Measured from `arrivedAt`
   * (the ARRIVED_AT_PICKUP stamp) to now, added to the fare the driver collects
   * — on-demand rides are cash — with its commission, which for a boarded cash
   * rider was already settled at boarding, so the extra is settled here.
   */
  const { waitFeeFor, commissionRateFor } = require('../trips/fare.calculator');
  const wait = isPrivateHire && trip.routeId == null ? waitFeeFor(trip.arrivedAt, trip.tier) : { minutes: 0, feePesewas: 0 };
  const addWaitFee = async (tx) => {
    const booking = await tx.booking.findFirst({ where: { tripId, ...livePassengerWhere() }, select: { id: true, paymentMethod: true } });
    if (!booking) return;
    const commission = percentOf(wait.feePesewas, commissionRateFor(trip));
    await tx.booking.update({
      where: { id: booking.id },
      data: {
        waitFeePesewas: wait.feePesewas,
        fareAmountPesewas: { increment: wait.feePesewas },
        commissionAmountPesewas: { increment: commission },
      },
    });
    if (booking.paymentMethod === 'CASH' && commission > 0) {
      await require('../wallet/wallet.service').moveDriverBalance(tx, {
        driverId, deltaPesewas: -commission, type: 'COMMISSION_DEDUCTION', tripId,
        description: `Commission on waiting time — ${wait.minutes} min`,
      });
    }
  };

  // `departedAt` is stamped by the state machine's own timestampsFor(), so the
  // clock that records a milestone is the same one that records the event.
  const { trip: updated } = await tripState.applyTransition(tripId, 'IN_PROGRESS', {
    actor: tripState.ACTOR.DRIVER,
    actorId: driverId,
    sideEffects: wait.feePesewas > 0 ? addWaitFee : undefined,
    // No pinned version: boarding fires its PASSENGER_BOARDED event a beat
    // AFTER it returns, so a driver tapping Depart right after boarding lost the
    // swap and was told the trip had 'moved on'. Status legality still guards a
    // trip that really changed (cancelled, already departed); a lost swap retries.
    // Only when it actually happened, so the event log distinguishes "departed
    // under minimum, driver accepted the shortfall" from an ordinary departure.
    payload:
      isGroupTrip && occupancy < minToDepart
        ? { departedUnderMinimum: true, confirmedSeats: occupancy, minOccupancy: minToDepart }
        : wait.feePesewas > 0
          ? { waitFeePesewas: wait.feePesewas, waitedMinutes: wait.minutes }
          : undefined,
  });

  // Departing switches the live leg from `toPickup` to `toDropoff`, whose cache
  // has never been written. Compute it now rather than leaving both apps with
  // no route line and no ETA until the next location ping — and publish it, or
  // the recompute only benefits whoever asks next. See startTrip.
  tripPublisher.publishRouteForTrip(tripId, await routeGeometry.warmRouteForTrip(tripId));

  // Departure push moved to trip-notify.service.js — see arriveAtPickup above.
  // Note this one also only reached bookings that were CONFIRMED *and* PAID, so
  // a cash rider was never told their own trip had started.
  return updated;
}

/**
 * NO CHANGE? IT GOES TO THEIR WALLET.
 *
 * A cash rider hands over GH₵50 for a GH₵37 ride and the driver has no change
 * — common enough in Ghana that Bolt built "change to balance" for it. The
 * driver says what they received; the extra is credited to the rider's EyeGo
 * wallet and debited from the driver's, in one transaction. Once per booking,
 * capped by CASH_CHANGE_MAX_PESEWAS, only for a passenger who is aboard (or
 * done) and has an account to receive it.
 */
async function recordCashReceived(driverId, tripId, bookingId, amountPesewas) {
  const received = assertPesewas(amountPesewas, 'amountPesewas', { client: true });
  const cap = require('../../config/settings').get('CASH_CHANGE_MAX_PESEWAS') ?? 0;
  const result = await prisma.$transaction(async (tx) => {
    const b = await tx.booking.findFirst({
      where: { id: bookingId, tripId, trip: { driverId } },
      select: { id: true, userId: true, paymentMethod: true, fareAmountPesewas: true, cashReceivedPesewas: true, status: true },
    });
    if (!b) throw new NotFoundError('Booking');
    if (b.paymentMethod !== 'CASH') throw new AppError('Only a cash fare can have change.', 400, 'NOT_CASH');
    if (b.cashReceivedPesewas != null) throw new AppError('Cash for this passenger is already recorded.', 409, 'CASH_ALREADY_RECORDED');
    if (!['BOARDED', 'COMPLETED'].includes(b.status)) throw new AppError('Board the passenger first.', 409, 'NOT_BOARDED');
    const change = received - b.fareAmountPesewas;
    if (change < 0) throw new AppError(`That is less than the fare (${formatGhs(b.fareAmountPesewas)}).`, 400, 'UNDERPAID');
    if (change > 0 && !b.userId) throw new AppError('This passenger has no EyeGo account to receive change.', 400, 'NO_ACCOUNT');
    if (change > cap) throw new AppError(`Change to a wallet is limited to ${formatGhs(cap)} a ride.`, 400, 'CHANGE_TOO_LARGE');

    // An atomic claim, not the read above: a double-tapped Confirm would otherwise
    // run twice past that null check and credit the rider twice.
    const claim = await tx.booking.updateMany({ where: { id: b.id, cashReceivedPesewas: null }, data: { cashReceivedPesewas: received } });
    if (claim.count !== 1) throw new AppError('Cash for this passenger is already recorded.', 409, 'CASH_ALREADY_RECORDED');
    if (change > 0) {
      await require('../../services/rider-wallet.service').record({
        userId: b.userId, type: 'CASH_CHANGE', amountPesewas: change, description: 'Change from a cash ride', bookingId: b.id, tx,
      });
      // The rider's statement is built from PaymentTransaction rows.
      await tx.paymentTransaction.create({
        data: { bookingId: b.id, userId: b.userId, amountPesewas: change, status: 'SUCCESS', gatewayResponse: 'CASH_CHANGE' },
      });
      await require('../wallet/wallet.service').moveDriverBalance(tx, {
        driverId, deltaPesewas: -change, type: 'CASH_CHANGE', tripId, description: 'Change sent to a rider’s wallet',
      });
    }
    return { changePesewas: change, userId: b.userId };
  });

  if (result.changePesewas > 0) {
    const user = await prisma.user.findUnique({ where: { id: result.userId }, select: { fcmToken: true } });
    pushService
      .sendPush(user?.fcmToken, 'Change added to your wallet', `${formatGhs(result.changePesewas)} from your cash ride is in your EyeGo wallet.`, {
        type: 'CASH_CHANGE', tripId,
      })
      .catch(() => {});
  }
  return result;
}

async function arriveTrip(driverId, tripId) {
  /**
   * ONE SETTLEMENT, NOT TWO.
   *
   * This used to be a second copy of `trips.service.completeTrip`, and the two
   * had drifted: this one recomputed commission at the env rate instead of the
   * stored one (ignoring runtime rate changes and promo adjustments), skipped
   * bookings paid as plain 'MOMO', and reported cash SEAT_HELD holds as cash
   * earnings. Group trips (which end here) and on-demand rides (which end via
   * rides.complete) now settle through the same function, so their numbers
   * cannot disagree. Ownership is checked here; completeTrip is idempotent on
   * COMPLETED, so a retried tap cannot pay twice.
   */
  const owned = await prisma.trip.findFirst({
    where: { id: tripId, driverId },
    select: { id: true, status: true },
  });
  if (!owned) throw new NotFoundError('Trip');

  const { completeTrip } = require('../trips/trips.service');
  const settled = await completeTrip(tripId);
  const trip = await prisma.trip.findUnique({ where: { id: tripId } });
  return {
    trip,
    totalEarningsPesewas: settled?.totalEarningsPesewas ?? 0,
    alreadyCompleted: owned.status === 'COMPLETED',
  };
}

/**
 * ── A SEAT IS A PERSON, AND A BOOKING CAN BE SEVERAL OF THEM ────────────────
 *
 * BUGFIX ("I booked 2 seats on the rider app, boarded with the PIN, and the
 * driver app still let me add an offline passenger — it says 1 of 2 is free. If
 * I book 3 seats and the driver verifies my PIN, all 3 seats are booked,
 * because my people are with me").
 *
 * Two distinct faults, both of them the same misreading of the data:
 *
 *  1. CAPACITY WAS COUNTED IN ROWS. An on-demand party of N is ONE Booking row
 *     carrying `seats: N` (see the schema note on `Booking.seats`) sitting in
 *     one `seatNumber`. Every check here asked "is THIS seat number taken",
 *     which for a party of two answers yes for seat 1 and no for seat 2 — so a
 *     full car reported a free seat and sold it.
 *
 *  2. A PRIVATE RIDE IS NOT A BUS. On an on-demand trip the vehicle belongs to
 *     the party that hailed it. There is no seat for a driver to sell, at any
 *     occupancy, and offering one is a safety problem before it is a billing
 *     one: it puts a stranger in a car a rider booked for their own people.
 *
 * Both paths that create an offline booking go through this, so they cannot
 * drift apart again.
 */
async function assertSeatIsSellable(tx, trip, seatNumber) {
  // `!routeId` is the same test `trip-view.js` publishes as `isOnDemand`.
  if (!trip.routeId) {
    throw new AppError(
      'This is a private ride. Every seat belongs to the passenger who booked it.',
      409,
      'PRIVATE_RIDE_NO_OFFLINE_SEATS',
    );
  }

  const occupying = await tx.booking.findMany({
    where: { tripId: trip.id, ...seatOccupyingWhere() },
    select: { seatNumber: true, seats: true },
  });

  // SUM of party sizes, never `occupying.length`.
  const taken = occupying.reduce((n, b) => n + (b.seats && b.seats > 0 ? b.seats : 1), 0);
  if (taken >= trip.maxSeats) {
    throw new AppError('Every seat on this trip is taken', 409, 'TRIP_FULL');
  }

  /**
   * A multi-seat booking occupies a RANGE. It is written with one `seatNumber`
   * — the first of the party's seats — so the seats after it look empty to a
   * bare equality check even though the people are sitting in them.
   */
  const clash = occupying.some((b) => {
    if (typeof b.seatNumber !== 'number') return false;
    const span = b.seats && b.seats > 0 ? b.seats : 1;
    return seatNumber >= b.seatNumber && seatNumber < b.seatNumber + span;
  });
  if (clash) throw new AppError('Seat already taken', 409, 'SEAT_TAKEN');
}

async function addOfflinePassenger(driverId, tripId, { phone, seatNumber }) {
  const trip = await prisma.trip.findFirst({
    where: { id: tripId, driverId },
    include: { route: true },
  });
  if (!trip) throw new NotFoundError('Trip');

  // Calculate correct per-seat fare
  const fareInfo = calculateFare({
    tier: trip.tier ?? 'ECO',
    distanceKm: trip.route?.distanceKm ?? 0,
    seatCount: trip.maxSeats,
    // The WHOLE price lock, fees included — see pinnedRatesFor.
    ...pinnedRatesFor(trip),
  });
  const seatFare = fareInfo.farePerPersonPesewas;
  const commissionAmountPesewas = fareInfo.commissionPerSeatPesewas; // the trip's pinned rate

  const driver = await prisma.driver.findUnique({ where: { id: driverId } });
  if (driver.walletBalancePesewas < commissionAmountPesewas) throw new InsufficientWalletError();

  // Fail fast outside the transaction so a full trip or a private ride costs
  // nothing, then re-assert inside it to catch a concurrent create.
  await assertSeatIsSellable(prisma, trip, seatNumber);

  const otp = otpService.generateOfflineOtp();
  const otpExp = otpService.offlineOtpExpiry();

  const booking = await prisma.$transaction(async (tx) => {
    await assertSeatIsSellable(tx, trip, seatNumber);

    return tx.booking.create({
      data: {
        tripId,
        seatNumber,
        fareAmountPesewas: seatFare, // correct per-seat fare
        commissionAmountPesewas,
        paymentMethod: 'CASH',
        paymentStatus: 'PENDING',
        isOffline: true,
        offlinePhone: phone,
        offlineOtp: otp,
        offlineOtpExp: otpExp,
        status: 'SEAT_HELD',
        /**
         * THE HOLD NOW HAS A DEADLINE.
         *
         * BUGFIX ("I chose add rider → phone + OTP, picked the number and the
         * seat but didn't go through with the OTP, and it's still showing that
         * the seat is reserved").
         *
         * SEAT_HELD is in SEAT_OCCUPYING_STATUSES, so this row counted against
         * capacity from the instant it was written — and nothing ever wrote it
         * back. `offlineOtpExp` existed but only gated whether the CODE still
         * worked; an expired code left a permanently reserved seat behind it.
         * Sharing the OTP's own expiry keeps one deadline rather than two that
         * can disagree: when the code dies, so does the seat.
         */
        holdExpiresAt: otpExp,
      },
    });
  });

  // Send SMS
  await smsService.sendOfflinePassengerOtp(
    phone,
    trip.shortId.slice(0, 8).toUpperCase(),
    'your destination',
    seatNumber,
    seatFare,
    otp
  );

  if (process.env.NODE_ENV === 'development') {
    return { booking, _dev_otp: otp };
  }
  return { booking };
}

async function addCashNoPhone(driverId, tripId, { seatNumber }) {
  const trip = await prisma.trip.findFirst({
    where: { id: tripId, driverId },
    include: { route: true },
  });
  if (!trip) throw new NotFoundError('Trip');

  // Calculate correct per-seat fare using the same formula riders see
  const fareInfo = calculateFare({
    tier: trip.tier ?? 'ECO',
    distanceKm: trip.route?.distanceKm ?? 0,
    seatCount: trip.maxSeats,
    // The WHOLE price lock, fees included — see pinnedRatesFor.
    ...pinnedRatesFor(trip),
  });
  const seatFare = fareInfo.farePerPersonPesewas;
  const commissionAmountPesewas = fareInfo.commissionPerSeatPesewas; // the trip's pinned rate

  const driver = await prisma.driver.findUnique({ where: { id: driverId } });
  if (driver.walletBalancePesewas < commissionAmountPesewas) throw new InsufficientWalletError();

  // Deduct commission immediately — seat check + booking creation inside the tx
  // to prevent concurrent overbooking from two driver taps. BUGFIX: the balance
  // check above happens BEFORE this transaction, so two concurrent cash-boarding
  // requests could both pass it and both decrement, pushing the wallet negative.
  // updateMany + gte re-checks the balance atomically at decrement time, same
  // pattern as wallet.service.js's withdraw().
  return prisma.$transaction(async (tx) => {
    // Same rule as the phone+OTP path: seats are counted as PEOPLE, and a
    // private on-demand ride has none to sell. See assertSeatIsSellable.
    await assertSeatIsSellable(tx, trip, seatNumber);

    const debited = await tx.driver.updateMany({
      where: { id: driverId, walletBalancePesewas: { gte: commissionAmountPesewas } },
      data: { walletBalancePesewas: { decrement: commissionAmountPesewas } },
    });
    if (debited.count === 0) throw new InsufficientWalletError();

    const booking = await tx.booking.create({
      data: {
        tripId, seatNumber,
        fareAmountPesewas: seatFare, // correct per-seat fare, not raw base fare
        commissionAmountPesewas,
        paymentMethod: 'CASH',
        paymentStatus: 'PAID',
        isOffline: true,
        offlineOtpVerified: true,
        status: 'BOARDED',
      },
    });

    await tx.walletTransaction.create({
      data: {
        driverId, type: 'COMMISSION_DEDUCTION',
        amountPesewas: commissionAmountPesewas,
        description: `Cash passenger commission — Seat ${seatNumber} Trip #${trip.shortId}`,
        balanceBeforePesewas: driver.walletBalancePesewas,
        balanceAfterPesewas: driver.walletBalancePesewas - commissionAmountPesewas,
        tripId,
      },
    });

    await tx.trip.update({ where: { id: tripId }, data: { confirmedSeats: { increment: 1 } } });

    // `driverApi.addCashPassenger` is typed `ApiResponse<{ bookingId }>` and the
    // controller answered `ok(res, null)` — a field the declared contract
    // promises and the server never sent. Harmless only because the one call
    // site happens to ignore the payload.
    return { bookingId: booking.id };
  });
}

/**
 * Give the seat back — the driver changed their mind at the OTP step.
 *
 * BUGFIX, the other half of the leaked seat. The expiry sweep below is the
 * backstop for a driver who walks away; this is for the far commoner case where
 * they simply back out of the screen. Waiting out an OTP window to reclaim a
 * seat the driver has already abandoned is not a fix, it is a delay.
 *
 * Idempotent and narrow: it only ever touches an UNVERIFIED offline hold on this
 * driver's own trip, so a double tap, a late retry, or a passenger who verified
 * in the meantime all resolve to "nothing to release" rather than to a cancelled
 * paying passenger.
 */
async function releaseOfflineHold(driverId, tripId, bookingId) {
  const released = await prisma.booking.updateMany({
    where: {
      id: bookingId,
      tripId,
      trip: { driverId },
      isOffline: true,
      offlineOtpVerified: false,
      status: 'SEAT_HELD',
    },
    data: {
      status: 'CANCELLED',
      cancelledAt: new Date(),
      cancellationReason: 'OTP_ABANDONED',
      // `seatOccupyingWhere` counts the STATUS, but a null seat is what makes
      // the seat map redraw — see the release rule in the booking invariants.
      seatNumber: null,
      holdExpiresAt: null,
    },
  });
  return { released: released.count > 0 };
}

/** Wrong-code counters (boarding PIN, offline OTP): 15-minute window, fail open on Redis. */
async function wrongCodeCount(key) {
  try { return Number(await redis.get(key)) || 0; } catch { return 0; }
}
async function countWrongCode(key) {
  try { await redis.multi().incr(key).expire(key, 15 * 60).exec(); } catch { /* best effort */ }
}
async function clearWrongCodes(key) {
  try { await redis.del(key); } catch { /* best effort */ }
}

async function verifyOfflineOtp(driverId, tripId, { bookingId, otp }) {
  // BUGFIX: this used `include: { trip: { where: { driverId } } }`. Prisma only
  // accepts `where` inside an include for to-MANY relations — `Booking.trip` is
  // to-one, so the client rejected the query with a PrismaClientValidationError
  // before it ever reached the database. Every "Phone + OTP" verification the
  // driver attempted returned a 500, which is why the flow never worked.
  // Verified against the generated client on 2026-07-28. The ownership check
  // belongs in the top-level `where` as a relation filter anyway.
  const booking = await prisma.booking.findFirst({
    where: { id: bookingId, tripId, trip: { driverId } },
    include: { trip: true },
  });
  if (!booking) throw new NotFoundError('Booking');
  // Already confirmed: nothing to do. A second submit used to take the
  // commission again and count the seat twice.
  if (booking.offlineOtpVerified) return booking;
  // Same cap as the boarding PIN: a guessable code confirms a passenger who
  // may not exist (departure minimums, quest counts).
  const triesKey = `offline-otp:tries:${booking.id}`;
  if ((await wrongCodeCount(triesKey)) >= 5) {
    throw new AppError('Too many wrong codes. Send the passenger a new code and try again in 15 minutes.', 429, 'OTP_LOCKED');
  }
  if (!booking.offlineOtp || booking.offlineOtp !== otp) {
    await countWrongCode(triesKey);
    throw new AppError('Invalid OTP', 400, 'OTP_INVALID');
  }
  await clearWrongCodes(triesKey);
  if (booking.offlineOtpExp < new Date()) throw new AppError('OTP expired', 400, 'OTP_EXPIRED');

  const driver = await prisma.driver.findUnique({ where: { id: driverId } });
  if (driver.walletBalancePesewas < booking.commissionAmountPesewas) throw new InsufficientWalletError();

  // BUGFIX: same TOCTOU race as addCashNoPhone above — decrement via
  // updateMany + gte so a concurrent double-tap can't both pass a pre-tx
  // balance check and push the wallet negative.
  return prisma.$transaction(async (tx) => {
    // Claim the seat first, so two concurrent submits cannot both pass the
    // checks above and both take the commission; and a hold the sweeper has
    // already expired is not brought back.
    const claimed = await tx.booking.updateMany({
      where: { id: bookingId, offlineOtpVerified: false, status: { in: BOARDABLE } },
      // Clearing the deadline is what turns a provisional hold into a real seat.
      // Leaving it set would let the sweeper cancel a boarded, paid passenger.
      data: { offlineOtpVerified: true, status: 'BOARDED', paymentStatus: 'PAID', holdExpiresAt: null },
    });
    if (claimed.count === 0) {
      throw new AppError('This passenger is already confirmed, or their seat hold ran out.', 409, 'OTP_ALREADY_USED');
    }

    const debited = await tx.driver.updateMany({
      where: { id: driverId, walletBalancePesewas: { gte: booking.commissionAmountPesewas } },
      data: { walletBalancePesewas: { decrement: booking.commissionAmountPesewas } },
    });
    if (debited.count === 0) throw new InsufficientWalletError();
    const after = (await tx.driver.findUnique({ where: { id: driverId }, select: { walletBalancePesewas: true } })).walletBalancePesewas;

    await tx.walletTransaction.create({
      data: {
        driverId, type: 'COMMISSION_DEDUCTION',
        amountPesewas: booking.commissionAmountPesewas,
        description: `Offline passenger commission — Seat ${booking.seatNumber}`,
        balanceBeforePesewas: after + booking.commissionAmountPesewas,
        balanceAfterPesewas: after,
        tripId,
      },
    });

    await tx.trip.update({ where: { id: tripId }, data: { confirmedSeats: { increment: 1 } } });
  });
}

/**
 * Pause or resume incoming offers.
 *
 * Writes one boolean. Eligibility itself is decided in driver-availability.js,
 * which is the ONLY source of truth for who can be offered a trip — putting the
 * decision anywhere else is how busy drivers started seeing offers again.
 */
async function setRequestsPaused(driverId, paused) {
  await prisma.driver.update({
    where: { id: driverId },
    data: { requestsPaused: !!paused },
  });
  // The driver's own choice now: no longer "we paused you".
  await redis.del(`dispatch:autopaused:${driverId}`).catch(() => {});
  return { paused: !!paused };
}

async function boardPassenger(driverId, tripId, bookingId, { pin = null } = {}) {
  // Same invalid `include: { trip: { where } }` as verifyOfflineOtp above —
  // Prisma rejected it outright, so boarding any passenger 500'd. See the note
  // there; ownership is expressed as a relation filter instead.
  const booking = await prisma.booking.findFirst({
    where: { id: bookingId, tripId, trip: { driverId } },
    include: { trip: true },
  });
  if (!booking) throw new NotFoundError('Booking');
  // A second tap is a no-op, not a second commission. And a cancelled, expired
  // or no-show seat is not boardable: writing BOARDED over it resurrected a
  // booking the rider may already have been refunded for.
  if (booking.status === 'BOARDED') return booking;
  if (!BOARDABLE.includes(booking.status)) {
    throw new AppError('This booking is no longer active — it was cancelled or expired.', 409, 'BOOKING_NOT_BOARDABLE');
  }

  /**
   * ONE PERSON, ONE BOARDING — however many seats they hold.
   *
   * BUGFIX ("I chose to pay for everyone… when I boarded, it didn't tick for
   * each and every one of my names since it's the same person. I had to
   * manually board each one").
   *
   * Cover-all writes one booking row per seat, all under the host's account
   * with no guest name. Those rows are one party standing at one kerb, so
   * boarding any of them boards all of them — one PIN, one tap. A NAMED guest
   * is a different person and boards on their own.
   */
  const party =
    booking.userId && !booking.guestName
      ? await prisma.booking.findMany({
          where: {
            tripId,
            userId: booking.userId,
            guestName: null,
            status: { in: BOARDABLE },
          },
        })
      : [booking];
  const toBoard = party.filter(
    (b) =>
      b.id === booking.id ||
      b.status === booking.status ||
      b.paymentStatus === 'PAID' ||
      ['CONFIRMED', 'PAID'].includes(b.status),
  );
  if (!toBoard.some((b) => b.id === booking.id)) toBoard.push(booking);

  /**
   * The party's code is the code on whichever of its rows carries one (only
   * the host's own seat is issued a PIN). Checked against that row, so tapping
   * a covered seat first cannot board the party without the code.
   */
  const pinRow = toBoard.find((b) => b.boardingPin && !b.pinVerifiedAt);
  if (pinRow) {
    const supplied = typeof pin === 'string' ? pin.trim() : '';
    if (!supplied) {
      throw new AppError(
        'This rider has ride verification on. Ask them for their 4-digit code.',
        400,
        'PIN_REQUIRED',
      );
    }
    /**
     * FIVE GUESSES, NOT TEN THOUSAND.
     *
     * A 4-digit code with unlimited tries is a code the driver can find
     * without the rider — and boarding a rider who is not in the car is how a
     * trip gets started (and charged) without them. Wrong codes count per
     * booking; five lock it for 15 minutes.
     */
    const triesKey = `boarding-pin:tries:${pinRow.id}`;
    if ((await wrongCodeCount(triesKey)) >= 5) {
      throw new AppError(
        'Too many wrong codes. Ask the rider to open their EyeGo app and read you the code, then try again in 15 minutes.',
        429,
        'PIN_LOCKED',
      );
    }
    if (supplied !== pinRow.boardingPin) {
      await countWrongCode(triesKey);
      throw new AppError(
        "That code doesn't match. Check the rider is showing you the code for this trip.",
        400,
        'PIN_INCORRECT',
      );
    }
    await clearWrongCodes(triesKey);
    await prisma.booking.updateMany({
      where: { id: { in: toBoard.filter((b) => b.boardingPin).map((b) => b.id) } },
      data: { pinVerifiedAt: new Date() },
    });
  }

  // In-app riders who chose CASH never trigger a payment webhook, so their
  // commission is taken here at boarding (see the single-seat note below).
  const cashRows = toBoard.filter((b) => b.paymentMethod === 'CASH' && b.paymentStatus !== 'PAID');
  const cashCommission = cashRows.reduce((n, b) => n + (b.commissionAmountPesewas || 0), 0);
  if (toBoard.length > 1) {
    await prisma.$transaction(async (tx) => {
      // Claim the cash rows FIRST: a concurrent board blocks on these row
      // locks, then matches nothing — so it takes no second commission.
      if (cashRows.length) {
        const claimed = await tx.booking.updateMany({
          where: { id: { in: cashRows.map((b) => b.id) }, status: { in: BOARDABLE } },
          data: { status: 'BOARDED', paymentStatus: 'PAID' },
        });
        if (claimed.count !== cashRows.length) throw new AppError('This party is already being boarded.', 409, 'ALREADY_BOARDED');
      }
      if (cashCommission > 0) {
        const driver = await tx.driver.findUnique({ where: { id: driverId } });
        const debited = await tx.driver.updateMany({
          where: { id: driverId, walletBalancePesewas: { gte: cashCommission } },
          data: { walletBalancePesewas: { decrement: cashCommission } },
        });
        if (debited.count === 0) throw new InsufficientWalletError();
        await tx.walletTransaction.create({
          data: {
            driverId,
            type: 'COMMISSION_DEDUCTION',
            amountPesewas: cashCommission,
            description: `Cash passenger commission — ${cashRows.length} seats`,
            balanceBeforePesewas: driver.walletBalancePesewas,
            balanceAfterPesewas: driver.walletBalancePesewas - cashCommission,
            tripId,
          },
        });
      }
      await tx.booking.updateMany({
        where: { id: { in: toBoard.filter((b) => !cashRows.includes(b)).map((b) => b.id) }, status: { in: BOARDABLE } },
        data: { status: 'BOARDED' },
      });
    });
    announceBoarding(tripId, bookingId);
    return prisma.booking.findUnique({ where: { id: bookingId } });
  }

  // The PIN was checked above, against the party's own row.

  // In-app riders who chose CASH never trigger a payment webhook, so unlike
  // card/MoMo bookings their commission is never deducted at confirmPayment
  // time. Deduct it here at boarding — mirrors addCashNoPhone/verifyOfflineOtp,
  // which do the same for driver-added offline passengers. Without this the
  // driver's wallet never moves for a cash trip (no debit at boarding, no
  // credit at completion since completeTrip intentionally skips cash bookings
  // to avoid double-paying commission already collected here).
  if (booking.paymentMethod === 'CASH' && booking.paymentStatus !== 'PAID') {
    const driver = await prisma.driver.findUnique({ where: { id: driverId } });
    if (driver.walletBalancePesewas < booking.commissionAmountPesewas) throw new InsufficientWalletError();

    const result = await prisma.$transaction(async (tx) => {
      // Claim first (see the party branch): a double tap used to take the
      // commission twice, because both taps read the seat as unpaid.
      const claimed = await tx.booking.updateMany({
        where: { id: bookingId, status: { in: BOARDABLE }, paymentStatus: { not: 'PAID' } },
        data: { status: 'BOARDED', paymentStatus: 'PAID' },
      });
      if (claimed.count === 0) return null;
      const updated = await tx.booking.findUnique({ where: { id: bookingId } });

      const debited = await tx.driver.updateMany({
        where: { id: driverId, walletBalancePesewas: { gte: booking.commissionAmountPesewas } },
        data: { walletBalancePesewas: { decrement: booking.commissionAmountPesewas } },
      });
      if (debited.count === 0) throw new InsufficientWalletError();
      const after = (await tx.driver.findUnique({ where: { id: driverId }, select: { walletBalancePesewas: true } })).walletBalancePesewas;

      await tx.walletTransaction.create({
        data: {
          driverId, type: 'COMMISSION_DEDUCTION',
          amountPesewas: booking.commissionAmountPesewas,
          description: `Cash passenger commission — Seat ${booking.seatNumber}`,
          balanceBeforePesewas: after + booking.commissionAmountPesewas,
          balanceAfterPesewas: after,
          tripId,
        },
      });

      return updated;
    });
    if (!result) return prisma.booking.findUnique({ where: { id: bookingId } }); // the other tap boarded them
    announceBoarding(tripId, bookingId);
    return result;
  }

  const claimed = await prisma.booking.updateMany({ where: { id: bookingId, status: { in: BOARDABLE } }, data: { status: 'BOARDED' } });
  const updated = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (claimed.count === 0 && updated?.status !== 'BOARDED') {
    throw new AppError('This booking is no longer active — it was cancelled or expired.', 409, 'BOOKING_NOT_BOARDABLE');
  }
  if (claimed.count > 0) announceBoarding(tripId, bookingId);
  return updated;
}

/**
 * TELL THE RIDER THEY ARE ABOARD.
 *
 * BUGFIX — "I just marked a passenger as boarded but on their tracking page it
 * still shows waiting to fill up and nothing shows they've been boarded."
 *
 * Boarding wrote `Booking.status = 'BOARDED'` and told nobody. It is not a TRIP
 * transition — the trip is still FILLING, correctly, because the other seats
 * have not boarded — so none of the trip-event machinery fired, and the rider's
 * tracking screen had no reason to re-read anything. The one person for whom
 * the fact was most important was the last to hear it.
 *
 * `publishSeatUpdate` is the right carrier: it already sends every live booking
 * row, `status` included, to the trip's passenger room, and the rider's
 * tracking screen already subscribes to it for the seat map. The push is for
 * the phone that is in a pocket rather than on the tracking screen.
 *
 * Fire-and-forget on purpose. A passenger is physically in the vehicle by this
 * point; a broadcast that fails must not un-board them.
 */
function announceBoarding(tripId, bookingId) {
  tripPublisher.publishSeatUpdate(tripId).catch((err) =>
    logger.warn(`Boarding broadcast failed for ${tripId}: ${err.message}`),
  );

  /**
   * AND ON THE CHANNEL THE RIDER'S TRIP SURFACE ACTUALLY LISTENS TO.
   *
   * BUGFIX (item 14: "I marked as boarded on the driver side but nothing is
   * showing on the rider tracking page that I boarded").
   *
   * `publishSeatUpdate` above emits `trip:seat_update`, and the only rider
   * screen subscribed to that is the seat picker. The trip surface — the
   * screen a boarded rider is actually looking at — is driven exclusively by
   * the sequenced `trip:event` channel, and boarding produced none: it is not
   * a Trip transition (the trip is still FILLING or ARRIVED_AT_PICKUP,
   * correctly, because the other seats have not boarded), so nothing in the
   * state machine fired. The rider's own `booking.status` had moved to BOARDED
   * in the database and there was no frame in existence that would tell their
   * phone.
   *
   * `recordEvent` is the right carrier and costs one row: it bumps the trip's
   * version, writes a replayable `TripEvent`, and publishes the FULL snapshot —
   * which is where `myBooking.status` lives. So a rider whose phone was asleep
   * gets it on replay, and one watching the screen gets it immediately.
   *
   * Fire-and-forget on purpose. A passenger is physically in the vehicle by
   * this point; a broadcast that fails must not un-board them.
   */
  tripState
    .recordEvent(tripId, 'PASSENGER_BOARDED', {
      actor: tripState.ACTOR.DRIVER,
      payload: { bookingId },
    })
    .catch((err) => logger.warn(`Boarding event failed for ${tripId}: ${err.message}`));
  (async () => {
    const b = await prisma.booking.findUnique({
      where: { id: bookingId },
      select: {
        seatNumber: true,
        user: { select: { fcmToken: true } },
        trip: { select: { route: { select: { destinationName: true } }, dropoffAddress: true } },
      },
    });
    const token = b?.user?.fcmToken;
    if (!token) return;
    const where = b.trip?.route?.destinationName ?? b.trip?.dropoffAddress ?? 'your destination';
    await pushService.sendPush(
      token,
      "You're on board",
      `Seat ${b.seatNumber ?? ''} confirmed. Next stop ${where}.`.replace('  ', ' '),
      { type: 'PASSENGER_BOARDED', tripId, bookingId },
    );
  })().catch(() => {});
}

// Statuses where riders are matched/waiting but nobody has boarded yet — a
// driver bailing here should hand the trip to another driver, not strand the
// riders back at square one with a cancellation+refund. Once IN_PROGRESS
// (someone's actually in the vehicle) a straight cancel is the right call —
// redispatching mid-ride doesn't make sense.
const REDISPATCHABLE_STATUSES = ['CONFIRMED', 'FILLING', 'DRIVER_EN_ROUTE', 'ARRIVED_AT_PICKUP'];

async function cancelTrip(driverId, tripId, { reason, note } = {}) {
  const trip = await prisma.trip.findFirst({ where: { id: tripId, driverId } });
  if (!trip) throw new NotFoundError('Trip');
  if (['COMPLETED', 'CANCELLED'].includes(trip.status)) {
    throw new AppError('Trip cannot be cancelled in its current state', 400, 'INVALID_STATUS');
  }

  if (REDISPATCHABLE_STATUSES.includes(trip.status)) {
    const activeBookingCount = await prisma.booking.count({
      where: { tripId, ...livePassengerWhere() },
    });
    if (activeBookingCount > 0) {
      return redispatchTrip(driverId, trip, { reason, note });
    }
  }

  const updatedTrip = await prisma.$transaction(async (tx) => {
    const bookingsToCancel = await tx.booking.findMany({
      where: { tripId, ...livePassengerWhere() },
    });

    // Only the reason and the refund label here. The transition below ends the
    // seats: it reads who was BOARDED to hand back cash commission, and ending
    // them first left the driver charged for a trip that never ran (50058627301 #6).
    for (const booking of bookingsToCancel) {
      await tx.booking.update({
        where: { id: booking.id },
        data: {
          cancelledAt: new Date(),
          cancellationReason: reason || 'DRIVER_CANCELLED',
        },
      });
      // Rider isn't at fault when the driver cancels — always a full refund, no fee.
      if (booking.paymentStatus === 'PAID') {
        await refundBookingForDriverCancellation(
          tx,
          booking,
          reason ? `Driver cancelled trip: ${reason}` : 'Driver cancelled trip',
        );
      }
    }

    // Seat release, refunds and the status change are one atomic fact. They
    // used to be a transaction that ended in a raw `trip.update` — so the
    // cancellation could commit without ever producing an event for the rider
    // to observe, and the rider's app only found out on its next poll.
    return tripState.applyTransitionTx(tx, tripId, 'CANCELLED', {
      actor: tripState.ACTOR.DRIVER,
      actorId: driverId,
      payload: { reason, note },
      data: {
        cancelledBy: tripState.ACTOR.DRIVER,
        cancellationReason: reason || 'DRIVER_CANCELLED',
      },
    });
  });

  tripState.publishCommitted(updatedTrip);
  logger.info('Driver cancelled trip', { driverId, tripId, reason, note });

  return updatedTrip.trip;
}

// Driver bailed on a trip riders are already matched/waiting on
// (REDISPATCHABLE_STATUSES). Instead of cancelling+refunding, keep the
// bookings intact, put the trip back through dispatch, and let the driver it
// lands on take over exactly where it was.
//
// WHAT THIS USED TO DO, AND WHY IT WAS WRONG. It ran its own dispatch: a raw
// `geosearch` against `drivers:online` (a DIFFERENT key from the dispatch pool,
// `supply:drivers:geo`), then a multicast FCM plus a `trip:assigned` frame to up
// to TWELVE drivers at once. Four invariants died in those forty lines:
//
//   - "Exactly one driver holds an offer at a time" (13). Twelve did, so twelve
//     drivers raced to claim one trip and eleven got a 409 on a card they had
//     already tapped.
//   - "An offer is never replayed; recovery goes through GET /rides/driver/state"
//     (12). No `dispatch:offer:driver:*` key was ever written, so a phone that
//     was asleep for the frame could not find the offer by any route at all.
//   - "The dispatch pool is the Redis geo-set + presence key" (11). Reading
//     `drivers:online` meant a driver whose presence had expired — a dead phone —
//     was still a candidate.
//   - "trip-notify owns notifications" (16). It sent its own rider push, on top
//     of the one `trip-notify` already sends for REASSIGNING, so riders got the
//     same news twice.
//
// It also had no offer TTL, no re-sweep and no search timeout, so a redispatch
// nobody accepted simply sat there forever.
//
// The cascade already does every one of those things correctly, and
// `rides.service#driverCancel` — the on-demand version of this exact event —
// already delegates to it. Now both do.
async function redispatchTrip(cancellingDriverId, trip, { reason, note } = {}) {
  // Detaching the driver here is what makes this a redispatch rather than a
  // cancel-and-recreate: the trip keeps its id, its bookings, its receipt and
  // its share link. `driverId` being nullable is the whole reason this edge
  // can exist at all — under the old NOT NULL column it could not.
  await tripState.applyTransition(trip.id, 'REASSIGNING', {
    actor: tripState.ACTOR.SYSTEM,
    actorId: cancellingDriverId,
    payload: { reason, note, previousDriverId: cancellingDriverId },
    data: {
      driverId: null,
      vehicleId: null,
      assignedAt: null,
      redispatchCount: { increment: 1 },
    },
  });
  const updated = await prisma.trip.findUnique({
    where: { id: trip.id },
    include: { route: true, bookings: { where: { ...seatOccupyingWhere() }, include: { user: { select: { fcmToken: true } } } } },
  });

  /**
   * `CANCELLED`, not `DECLINED` — the two are different acts and the cascade
   * now treats them differently.
   *
   * A DECLINE (or a timed-out offer) is re-offerable on a later sweep: the usual
   * cause is a driver who was not looking at their phone, and re-offering is the
   * behaviour a bug fix earlier this month deliberately restored. Abandoning a
   * trip you already ACCEPTED is not that, and `startCascade` reads these rows to
   * make sure a redispatch never hands the trip back to anyone who has already
   * walked away from it — however many times it has been redispatched.
   *
   * Durable rather than Redis-only, so the exclusion survives a deploy, a Redis
   * flush and the `clearState()` that every restart performs.
   */
  await prisma.dispatchAction.create({
    data: { driverId: cancellingDriverId, tripId: trip.id, action: 'CANCELLED' },
  }).catch(() => {});

  logger.info('Driver cancelled trip pre-boarding — redispatching', { cancellingDriverId, tripId: trip.id, reason, note });

  // ONE dispatch path. The cancelling driver is excluded so the trip they just
  // dropped cannot be handed straight back to them.
  //
  // Kicked out of band for the same reason `POST /v1/rides` does it: running a
  // cascade inline made the request take ~14 s against a 15 s client timeout,
  // and the client retry then manufactured a ghost trip. The riders' apps learn
  // about REASSIGNING from the transition above, which has already committed, so
  // nothing user-facing is waiting on this.
  setImmediate(() => {
    dispatchCascade
      .startCascade(trip.id, { kind: 'REASSIGNMENT', excludeDriverId: cancellingDriverId })
      .catch((err) => logger.error('Redispatch cascade failed to start', { tripId: trip.id, err: err?.message }));
  });

  return updated;
}

// A nearby driver claims a trip that's up for redispatch (see
// redispatchTrip above). Atomic first-claim-wins, same pattern as
// acceptDispatch — resumes the trip exactly where it left off
// (DRIVER_EN_ROUTE) under the new driver.
// ═══════════════════════════════════════════════════════════════════
// ACCOUNT DELETION
// ═══════════════════════════════════════════════════════════════════

/**
 * DELETE MY ACCOUNT — see the longer note on `users.service.deactivateAccount`,
 * which this mirrors.
 *
 * The identity is erased and the rows stay: a driver's completed trips are a
 * rider's receipts and a platform's ledger, and deleting them would leave both
 * hanging. What was missing here is the same thing that was missing on the
 * rider side — revoking the refresh tokens. Without it the anonymised account
 * kept minting fresh access tokens for the life of its refresh token, so
 * "delete my account" did not even log the phone out.
 *
 * Taking them out of the dispatch pool matters too: an anonymised driver left
 * in the Redis geo-set is still a candidate every matcher run considers.
 */
async function deleteMe(driverId, { acknowledgeBalance = false } = {}) {
  const driver = await prisma.driver.findUnique({ where: { id: driverId } });
  if (!driver) throw new NotFoundError('Driver');

  /**
   * NOT WITH RIDERS WAITING, AND NOT WITH MONEY EITHER WAY.
   *
   * Deletion used to disable the account and leave everything else standing:
   * riders booked on this driver's upcoming bus (or on the ride under way) were
   * stranded with a driver who no longer existed, earnings were left in a
   * wallet nobody could withdraw from, and commission owed on cash rides was
   * simply walked away from.
   */
  const TERMINAL = tripState.TERMINAL_STATUSES;
  const liveTrips = await prisma.trip.count({ where: { driverId, status: { notIn: TERMINAL } } });
  if (liveTrips > 0) {
    throw new AppError(
      'You have a trip in progress or published. Complete or cancel it before deleting your account.',
      409,
      'ACTIVE_TRIP',
    );
  }
  // Earnings warn, debt walls. Below the withdrawal minimum a balance can never
  // be withdrawn, so a hard block made deletion impossible; the client confirms
  // and resends with `acknowledgeBalance`. Debt is always clearable by top-up.
  if (driver.walletBalancePesewas > 0 && !acknowledgeBalance) {
    throw new AppError(
      `You have ${formatGhs(driver.walletBalancePesewas)} in your wallet. You can't withdraw it once your account is deleted — withdraw it first, or delete anyway.`,
      409,
      'WALLET_NOT_EMPTY',
    );
  }
  if (driver.walletBalancePesewas < 0) {
    throw new AppError(
      `You owe ${formatGhs(-driver.walletBalancePesewas)} in commission. Top up to clear it before deleting your account.`,
      409,
      'WALLET_IN_DEBT',
    );
  }

  const result = await prisma.$transaction(async (tx) => {
    const updated = await tx.driver.update({
      where: { id: driverId },
      data: {
        name: '[Deleted Account]',
        phone: `deleted_${driverId.slice(0, 12)}`,
        // Personal, with no record-keeping reason to survive — the emergency
        // contact is a third party's number. KYC (Ghana Card, licence) is kept:
        // its retention period is a legal decision, not this function's.
        profilePhoto: null,
        dateOfBirth: null,
        emergencyContact: null,
        status: 'DISABLED',
        isOnline: false,
        fcmToken: null,
        currentLat: null,
        currentLng: null,
      },
    });

    await tx.refreshToken.updateMany({
      where: { driverId, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    return updated;
  });

  await supply.removeDriver(driverId).catch((err) => {
    logger.warn(`[deleteMe] could not drop driver ${driverId} from the supply index: ${err.message}`);
  });

  return result;
}

// ═══════════════════════════════════════════════════════════════════
// TRIP REPORT
// ═══════════════════════════════════════════════════════════════════

/**
 * "Show me your code" — raise the rider's Verify My Ride popup.
 *
 * The digits never leave the rider's own snapshot; this only tells their app
 * that now is the moment. Returns whether a pin is actually outstanding so the
 * driver's app can skip straight to boarding when there is nothing to verify —
 * a rider who never turned the setting on must not cost the driver a keypad.
 */
async function requestBoardingPin(driverId, tripId, bookingId) {
  const booking = await prisma.booking.findFirst({
    where: { id: bookingId, tripId, trip: { driverId } },
    select: {
      id: true,
      boardingPin: true,
      pinVerifiedAt: true,
      user: { select: { fcmToken: true } },
    },
  });
  if (!booking) throw new NotFoundError('Booking');

  const required = !!booking.boardingPin && !booking.pinVerifiedAt;
  if (!required) return { required: false };

  /**
   * WRITE THE ASK DOWN BEFORE ANNOUNCING IT.
   *
   * BUGFIX ("the pin code for the verification is still not showing on the
   * rider app when I switch from the driver app to the rider app").
   *
   * `publishBoardingPinRequested` emits with `seq: null` — deliberately, it is
   * not a lifecycle transition — which means the sequenced trip channel has
   * nothing to replay it from. The socket frame is therefore the ONLY copy, and
   * a rider whose app was backgrounded (the same-handset case, every time)
   * never receives it and has no way to discover it afterwards.
   *
   * A column fixes that for every path at once: the snapshot carries it, so
   * cold start, foreground hydrate, socket replay and an ordinary refetch all
   * raise the sheet. The socket frame stays as the fast path for a rider who
   * is already looking at the screen.
   */
  await prisma.booking
    .update({ where: { id: bookingId }, data: { pinRequestedAt: new Date() } })
    .catch(() => {});

  tripPublisher.publishBoardingPinRequested(tripId, bookingId);
  // The socket is the fast path; the push is what reaches a rider whose screen
  // is off — which, standing at the kerb with a driver waiting, is most of them.
  if (booking.user?.fcmToken) {
    pushService
      .sendPush(
        booking.user.fcmToken,
        'Show your ride code',
        'Your driver is asking for your 4-digit code to confirm you are in the right vehicle.',
        { type: 'BOARDING_PIN', tripId, bookingId },
      )
      .catch(() => {});
  }
  return { required: true };
}

/**
 * REPORT A PASSENGER — A NAMED ONE.
 *
 * BUGFIX ("on the my trips page, when you click report passenger it should
 * dynamically and accurately distinguish and allow the user to select which
 * passenger they want to report — at the moment it just assumes it's one
 * person").
 *
 * The report row named only the trip. On a fourteen-seat van that is not a
 * report about anybody: nothing downstream could attach it to a rider, so a
 * passenger could be reported on every trip they took and their standing would
 * never move — which is also why "if a rider reports a driver their standing
 * should diminish" had no counterpart in the other direction.
 *
 * `bookingId` is what the driver picks (a seat on this trip); the rider behind
 * it is resolved HERE rather than trusted from the client, because a client that
 * can name the reported user can report anybody.
 *
 * A trip-level report (nothing selected) is still allowed — property damage
 * found after everyone has left has no seat to pin it to — so both columns stay
 * nullable and the caller may omit them.
 */
async function reportTrip(driverId, tripId, { type, details, bookingId = null }) {
  const trip = await prisma.trip.findFirst({
    where: { id: tripId, driverId },
    select: { id: true },
  });
  if (!trip) throw new NotFoundError('Trip');

  let reportedUserId = null;
  if (bookingId) {
    // Must be a seat on THIS trip, on a trip belonging to THIS driver. Both
    // halves matter: without the first a driver could report a stranger's
    // booking, without the second they could report a trip that is not theirs.
    const booking = await prisma.booking.findFirst({
      where: { id: bookingId, tripId },
      select: { id: true, userId: true },
    });
    if (!booking) throw new NotFoundError('Booking');
    reportedUserId = booking.userId ?? null;
  }

  return prisma.tripReport.create({
    data: {
      tripId,
      driverId,
      bookingId: bookingId || null,
      reportedUserId,
      type,
      details: details || null,
    },
  });
}

// Derives a notification history from the driver's own trips/bookings — mirrors
// the rider notifications module's "no separate Notification model needed"
// pattern. Backfills what a driver missed while the app was fully killed (the
// live socket-driven notifications store only catches events while connected).
async function getNotifications(driverId, limit = 30) {
  const take = Math.min(parseInt(limit, 10) || 30, 50);

  const trips = await prisma.trip.findMany({
    where: { driverId, status: { in: ['COMPLETED', 'CANCELLED'] } },
    include: {
      route: { select: { originName: true, destinationName: true } },
      bookings: { where: { paymentStatus: 'PAID' }, select: { id: true, fareAmountPesewas: true, seatNumber: true, updatedAt: true } },
    },
    orderBy: { updatedAt: 'desc' },
    take,
  });

  const notifications = trips.flatMap((trip) => {
    const dest = trip.route?.destinationName ?? 'your destination';
    const items = [];

    if (trip.status === 'COMPLETED') {
      items.push({
        id: `${trip.id}:completed`,
        type: 'COMPLETED',
        title: 'Trip completed',
        body: `Your trip to ${dest} is complete.`,
        tripId: trip.id,
        createdAt: (trip.arrivedAt ?? trip.updatedAt).toISOString(),
      });
    } else if (trip.status === 'CANCELLED') {
      items.push({
        id: `${trip.id}:cancelled`,
        type: 'INFO',
        title: 'Trip cancelled',
        body: `Your trip to ${dest} was cancelled.`,
        tripId: trip.id,
        createdAt: trip.updatedAt.toISOString(),
      });
    }

    for (const b of trip.bookings) {
      items.push({
        id: `${b.id}:paid`,
        type: 'PAYMENT_CONFIRMED',
        title: 'Payment confirmed',
        body: `${formatGhs(b.fareAmountPesewas)} paid for Seat #${b.seatNumber} on your trip to ${dest}.`,
        tripId: trip.id,
        createdAt: b.updatedAt.toISOString(),
      });
    }

    return items;
  });

  notifications.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  return { notifications: notifications.slice(0, take) };
}

// ─────────────────────────────────────────────────────────────────
// PENDING TRIP-REQUEST POLL FALLBACK
// Socket/FCM dispatch is fire-and-forget and racy; this REST endpoint lets the
// driver app reliably POLL for on-demand requests it may be eligible for.
// ─────────────────────────────────────────────────────────────────
async function getPendingTripRequests(driverId, { lat, lng } = {}) {
  const { haversineKm } = require('../trips/fare.calculator');
  // Same radius the cascade uses, read from the runtime settings so the two can
  // never disagree about how far "nearby" is.
  const DISPATCH_RADIUS_KM = require('../../config/settings').get('DISPATCH_RADIUS_KM') ?? 8;
  const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000);

  // BUSY-DRIVER LEAK FIX: this poll had no eligibility check at all, so even
  // when the push/socket dispatch paths correctly skipped a busy driver, that
  // driver's app polled this endpoint every few seconds and rendered the
  // dispatch card anyway — which is exactly the "I'm on my own trip and it
  // still shows me other riders" symptom. A driver who is offline, not
  // approved, or already engaged now gets an empty list, full stop.
  if (!(await isDriverAvailable(prisma, driverId))) return [];

  const requests = await prisma.tripRequest.findMany({
    where: {
      status: { in: ['PENDING', 'DISPATCHED'] },
      createdAt: { gte: fiveMinAgo },
    },
    orderBy: { createdAt: 'desc' },
    take: 50,
    include: { user: { select: { name: true } } },
  });

  const hasCoords = typeof lat === 'number' && typeof lng === 'number' && !Number.isNaN(lat) && !Number.isNaN(lng);

  const requestOffers = requests
    .filter((r) => {
      // CASCADE SCOPING: dispatch is now sequential — exactly one driver holds a
      // given request at a time (services/dispatch-cascade.service.js). This
      // poll used to hand every recent PENDING/DISPATCHED request to every
      // driver who asked, which re-created the old free-for-all broadcast behind
      // the cascade's back: a driver the cascade had already passed over, or had
      // not reached yet, could poll their way into an offer and steal it.
      //
      // While a cascade is live for a request, only its current holder sees it.
      // A request with NO live cascade (server restarted mid-flight, or it was
      // created before this shipped) falls through to the distance filter so it
      // is still claimable rather than stranded.
      // No cascade check here any more. Scheduled TripRequests are broadcast,
      // not cascaded — the 20-second exclusive offer only applies to live
      // on-demand rides, which are Trip rows dispatched through modules/rides
      // and delivered over the `trip:event` channel rather than this poll.
      if (!hasCoords) return true; // no driver coords → return all recent pending
      if (r.pickupLat == null || r.pickupLng == null) return true; // can't filter → include
      return haversineKm(lat, lng, r.pickupLat, r.pickupLng) <= DISPATCH_RADIUS_KM;
    })
    .map((r) => ({
      tripId: r.id, // this is the tripRequest id — accept via /trip-requests/:id/accept
      kind: 'REQUEST',
      routeOrigin: r.user?.name ? `${r.user.name}'s pickup` : 'Rider pickup',
      routeDestination: r.destination,
      departureTime: r.scheduledAt,
      seatCount: r.seatCount,
      pickupLat: r.pickupLat,
      pickupLng: r.pickupLng,
    }));

  // Trips a driver bailed on pre-boarding (see redispatchTrip) — reliability
  // backstop for the socket-pushed 'trip:assigned' event, same reasoning as
  // the REQUEST poll above. Excludes the driver who just cancelled it.
  const reassignments = await prisma.trip.findMany({
    where: { status: 'REASSIGNING', driverId: { not: driverId } },
    orderBy: { updatedAt: 'desc' },
    take: 20,
    include: { route: true, bookings: { where: { ...seatOccupyingWhere() }, select: { id: true, seats: true } } },
  });
  const reassignmentOffers = reassignments
    .filter((t) => {
      if (!hasCoords) return true;
      if (t.pickupLat == null || t.pickupLng == null) return true;
      return haversineKm(lat, lng, t.pickupLat, t.pickupLng) <= DISPATCH_RADIUS_KM;
    })
    .map((t) => ({
      tripId: t.id, // the trip id — accepted like any search, POST /rides/:id/accept
      kind: 'REASSIGNMENT',
      routeOrigin: 'Pickup nearby',
      routeDestination: t.route?.destinationName,
      departureTime: t.departureTime,
      seatCount: sumSeats(t.bookings),
      pickupLat: t.pickupLat,
      pickupLng: t.pickupLng,
    }));

  return [...reassignmentOffers, ...requestOffers];
}

// Upcoming scheduled trips this driver is matched to (their own SCHEDULED/FILLING
// trips with a future departure). ScheduledRideIntent has no driver link until it
// is matched onto a Trip, so driver-facing "scheduled awareness" is the trips the
// driver owns that haven't departed yet.
async function getUpcomingScheduledTrips(driverId) {
  const trips = await prisma.trip.findMany({
    where: {
      driverId,
      status: { in: ['SCHEDULED', 'FILLING'] },
      departureTime: { gte: new Date() },
    },
    orderBy: { departureTime: 'asc' },
    take: 50,
    include: {
      route: { select: { originName: true, destinationName: true, originLat: true, originLng: true, destLat: true, destLng: true } },
      bookings: { where: { ...seatOccupyingWhere() }, select: { seats: true } },
    },
  });

  return trips.map((t) => ({
    tripId: t.id,
    kind: 'SCHEDULED',
    status: t.status,
    routeOrigin: t.route?.originName ?? null,
    routeDestination: t.route?.destinationName ?? null,
    departureTime: t.departureTime,
    seatCount: t.maxSeats,
    confirmedSeats: t.confirmedSeats,
    bookedSeats: sumSeats(t.bookings),
    pickupLat: t.pickupLat ?? t.route?.originLat ?? null,
    pickupLng: t.pickupLng ?? t.route?.originLng ?? null,
  }));
}

/**
 * Stamp the current terms and privacy versions on the DRIVER row.
 *
 * Not on User: a Driver is its own identity with its own phone and no userId,
 * and driver terms are a different document from rider terms besides — someone
 * who is both accepts two.
 */
const acceptTerms = async (driverId, { termsVersion, privacyVersion }) => {
  const now = new Date();
  return prisma.driver.update({
    where: { id: driverId },
    data: {
      acceptedTermsVersion: termsVersion || null,
      acceptedTermsAt: termsVersion ? now : null,
      acceptedPrivacyVersion: privacyVersion || null,
      acceptedPrivacyAt: privacyVersion ? now : null,
    },
    select: {
      acceptedTermsVersion: true, acceptedTermsAt: true,
      acceptedPrivacyVersion: true, acceptedPrivacyAt: true,
    },
  });
};

module.exports = {
  acceptTerms,
  getMe, updateProfile, updateFcmToken, completeVerification,
  goOnline, goOffline, getActiveTrip, getTripHistory, getAllTrips, devActivate,
  getNotifications,
  startTrip, departTrip, arriveAtPickup, arriveTrip, cancelTrip, recordPresence, recordCashReceived, submitSelfieCheck,
  getTripById, acceptDispatch, claimTrip, declineDispatch, declineTrip, uploadDocument, reviewDocument,
  walletRequiredForTrip, assertCanAffordTrip,
  addOfflinePassenger, addCashNoPhone, verifyOfflineOtp, releaseOfflineHold, boardPassenger, requestBoardingPin, setRequestsPaused,
  getPerformance, getRatings, getDocuments, updateEmergencyContact, updatePreferences, ratePassenger,
  setDestinationFilter, getDestinationFilter, deleteDestinationFilter,
  startShift, endShift, getCurrentShift, getShiftHistory,
  getEarningsBreakdown, getWalletTransactions,
  getSupportTickets, createSupportTicket, replyToTicket, ticketUserFor, getLostItems, answerLostItem,
  scheduleInspection, getInspections,
  deleteMe, reportTrip,
  getPendingTripRequests, getUpcomingScheduledTrips,
};

// ── Rate passenger (driver rates rider after trip) ────────────────
async function ratePassenger(driverId, bookingId, { stars, comment }) {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: { trip: true },
  });
  if (!booking) throw new NotFoundError('Booking');
  if (!booking.trip || booking.trip.driverId !== driverId) throw new ForbiddenError('Not your trip');
  if (!booking.userId) throw new AppError('Cannot rate offline passenger', 400);
  if (booking.trip.status !== 'COMPLETED') throw new AppError('Can only rate after trip completion', 400, 'TRIP_NOT_COMPLETED');

  const s = Number(stars);
  if (isNaN(s) || s < 1 || s > 5) {
    throw new AppError('Stars must be between 1 and 5', 400);
  }

  const rating = await prisma.passengerRating.upsert({
    where: {
      driverId_tripId_userId: {
        driverId,
        tripId: booking.tripId,
        userId: booking.userId,
      },
    },
    update: { stars: s, comment: comment ?? undefined },
    create: {
      driverId,
      userId: booking.userId,
      tripId: booking.tripId,
      stars: s,
      comment,
    },
  });

  // ── Push notification to rider ───────────────────────────────────
  setImmediate(async () => {
    try {
      const pushService = require('../../services/push.service');
      // Fetch the passenger's FCM token separately — booking.trip query doesn't load driver relation
      const passenger = await prisma.user.findUnique({ where: { id: booking.userId }, select: { fcmToken: true } });
      if (passenger?.fcmToken) {
        await pushService.sendPush(
          passenger.fcmToken,
          '✨ Your driver rated you!',
          `Your driver gave you ${s} star${s !== 1 ? 's' : ''}`,
          { type: 'PASSENGER_RATING', tripId: booking.tripId, stars: String(s) },
        );
      }
    } catch (err) {
      // Non-blocking
    }
  });

  return { rating };
}

// ── Performance stats ──────────────────────────────────────────────
async function getPerformance(driverId) {
  const now = new Date();
  const weekAgo = new Date(now);
  weekAgo.setDate(weekAgo.getDate() - 7);

  /**
   * The app shows these under "This week", so they ARE this week. They were
   * lifetime ratios over every trip ever created — scheduled-but-not-run trips
   * counted as incomplete, and a rider's cancellation counted against the
   * driver. Now: trips that finished in the last 7 days, and only the ones the
   * DRIVER cancelled. The weekly goal counts completed trips, not created ones.
   */
  // The weekly goal runs on the calendar week (Sun–Sat), like the Earnings chart.
  const weekStart = new Date(now);
  weekStart.setDate(weekStart.getDate() - weekStart.getDay());
  weekStart.setHours(0, 0, 0, 0);

  const [
    completedTrips, weekTrips, weekDriverCancelled, weekEarnings,
    acceptedDispatches, declinedDispatches, onlineSessions, goalTrips,
  ] = await Promise.all([
    prisma.trip.count({ where: { driverId, status: 'COMPLETED' } }),
    prisma.trip.count({ where: { driverId, status: 'COMPLETED', completedAt: { gte: weekAgo } } }),
    prisma.trip.count({ where: { driverId, status: 'CANCELLED', cancelledBy: 'DRIVER', cancelledAt: { gte: weekAgo } } }),
    prisma.walletTransaction.aggregate({
      // Cash fares included — see EARNING_TYPES.
      where: { driverId, type: { in: EARNING_TYPES }, createdAt: { gte: weekAgo } },
      _sum: { amountPesewas: true },
    }),
    // Real dispatch tracking
    prisma.dispatchAction.count({ where: { driverId, action: 'ACCEPTED', createdAt: { gte: weekAgo } } }),
    prisma.dispatchAction.count({ where: { driverId, action: 'DECLINED', createdAt: { gte: weekAgo } } }),
    // Real online session hours
    prisma.onlineSession.findMany({
      where: { driverId, startTime: { gte: weekAgo } },
      select: { startTime: true, endTime: true },
    }),
    prisma.trip.count({ where: { driverId, status: 'COMPLETED', completedAt: { gte: weekStart } } }),
  ]);

  // Calculate real acceptance rate
  const totalDispatches = acceptedDispatches + declinedDispatches;
  const acceptanceRate = totalDispatches > 0
    ? Math.round((acceptedDispatches / totalDispatches) * 100)
    : null;

  // Calculate real online hours this week
  const onlineHoursThisWeek = onlineSessions.reduce((total, session) => {
    const end = session.endTime ?? now;
    const hours = (end.getTime() - session.startTime.getTime()) / (1000 * 60 * 60);
    return total + hours;
  }, 0);

  const weekFinished = weekTrips + weekDriverCancelled;
  return {
    acceptanceRate,
    // null = nothing finished this week; the app shows "—", not a fake 100%.
    completionRate: weekFinished > 0 ? Math.round((weekTrips / weekFinished) * 100) : null,
    cancellationRate: weekFinished > 0 ? Math.round((weekDriverCancelled / weekFinished) * 100) : null,
    onlineHoursThisWeek: Math.round(onlineHoursThisWeek * 10) / 10,
    tripsThisWeek: weekTrips,
    earningsThisWeek: weekEarnings._sum.amountPesewas ?? 0,
    ...levelFor(completedTrips),
    // A TRIP count, not money — the app once rendered it as "GH₵0.20".
    weeklyGoal: 20,
    weeklyGoalProgress: goalTrips,
  };
}

/**
 * Tier by completed trips — the ONE table. The app used to keep its own copy
 * (50/200/500) against this one (20/50/100), so "150 trips to Gold" was shown
 * to drivers who were already Gold. It now reads `nextLevel`/`tripsToNextLevel`.
 */
const DRIVER_LEVELS = [
  { level: 'BRONZE', minTrips: 0 },
  { level: 'SILVER', minTrips: 20 },
  { level: 'GOLD', minTrips: 50 },
  { level: 'PLATINUM', minTrips: 100 },
];
function levelFor(completedTrips) {
  const idx = DRIVER_LEVELS.reduce((at, l, i) => (completedTrips >= l.minTrips ? i : at), 0);
  const next = DRIVER_LEVELS[idx + 1] ?? null;
  return {
    level: DRIVER_LEVELS[idx].level,
    completedTrips,
    nextLevel: next?.level ?? null,
    tripsToNextLevel: next ? next.minTrips - completedTrips : 0,
  };
}

// Canonical compliment tags the rider app lets riders attach to a rating
// (apps/rider/app/ride/[id]/rate-tip.tsx). They're sent as a comma-joined
// prefix on the free-text comment (e.g. "Punctual, Friendly — great driver!"),
// so we count real occurrences here instead of returning made-up numbers.
const COMPLIMENT_TAGS = [
  { label: 'Punctual', icon: 'time-outline' },
  { label: 'Safe Driver', icon: 'shield-checkmark-outline' },
  { label: 'Clean Vehicle', icon: 'sparkles-outline' },
  { label: 'Friendly', icon: 'happy-outline' },
  { label: 'Helpful', icon: 'heart-outline' },
  { label: 'Smooth Ride', icon: 'car-sport-outline' },
];

// ── Ratings ────────────────────────────────────────────────────────
/**
 * ── A RATING IS ANONYMOUS, AND ANONYMITY IS A SERVER PROPERTY ───────────────
 *
 * FEATURE ("make sure on the ratings of the driver app the driver isn't able to
 * view the ratings made by riders — it needs to be anonymous so riders can
 * freely share how they felt").
 *
 * This used to return the last ten individual ratings, each with its `tripId`,
 * its exact `createdAt` and its free-text comment, and it joined `user: { name
 * }` on top. Even with the name dropped from the response, a driver reading
 * "2 stars, Tuesday, trip #4821" knows precisely which rider left it — they
 * drove them. That is not a leak at the edges, it is the whole identification:
 * a rider who can be worked out is a rider who will not say anything true.
 *
 * What a driver legitimately needs is their own STANDING, and that survives
 * intact: the average, the star histogram, how many ratings it rests on, the
 * compliment tallies, and the behavioural band. Every one of those is an
 * aggregate over the whole population of their riders and none of them can be
 * traced back to a person.
 *
 * The individual rows are removed HERE rather than hidden in the app, because a
 * client-side omission is a decision any future screen (or anyone reading the
 * response in a proxy) can quietly undo. The payload simply does not contain
 * them.
 *
 * Riders' own comments still reach the people who need to act on them — support
 * and the admin console read `DriverRating` directly, and the standing rollup
 * already turns a pattern of low scores into a band the driver can see move.
 */
async function getRatings(driverId) {
  // The headline average and the star breakdown both exclude chronic low-raters
  // so the two agree with each other and with what riders are shown.
  const countableWhere = await ratingIntegrity.ratingWhere({ driverId });
  // Counted in the database: this loaded every rating the driver had ever
  // received, comment text and all, to count stars and tags in JS.
  const [aggregate, byStars, tagCounts] = await Promise.all([
    prisma.driverRating.aggregate({ where: countableWhere, _avg: { stars: true }, _count: true }),
    prisma.driverRating.groupBy({ by: ['stars'], where: countableWhere, _count: { _all: true } }),
    Promise.all(COMPLIMENT_TAGS.map(({ label }) =>
      prisma.driverRating.count({ where: { ...countableWhere, comment: { contains: label } } }))),
  ]);
  const totalRated = byStars.reduce((n, g) => n + g._count._all, 0);

  /**
   * The last thirty days as ONE number, so a driver can still tell whether they
   * are improving without being able to point at a rider. Deliberately a mean
   * over a window and not a list: it moves when their driving changes and says
   * nothing about who rated them.
   */
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const recentAgg = await prisma.driverRating.aggregate({
    where: { ...countableWhere, createdAt: { gte: since } },
    _avg: { stars: true },
    _count: true,
  });

  // Build star breakdown
  const breakdown = [5, 4, 3, 2, 1].map((stars) => {
    const count = byStars.find((g) => g.stars === stars)?._count._all ?? 0;
    return {
      stars,
      count,
      percentage: totalRated > 0 ? Math.round((count / totalRated) * 100) : 0,
    };
  });

  // Real compliment counts — how many ratings' comment text mentions each tag.
  const compliments = COMPLIMENT_TAGS.map(({ label, icon }, i) => ({
    label,
    icon,
    count: tagCounts[i],
  })).filter((c) => c.count > 0);

  /**
   * The driver's own standing, on the same terms a rider's is measured.
   *
   * `average` above is the all-time filtered mean and stays as it is — it is
   * the number the ratings screen has always shown. `standing` adds what the
   * behaviour system actually acts on: a recency-weighted rating, reliability
   * from completions vs abandoned trips, and upheld disputes. "If a rider
   * reports a driver, their standing should diminish" is this field — an upheld
   * dispute drops the band, and the band is what every consumer keys off.
   *
   * Non-fatal, like everywhere else standing is read: a ratings screen must
   * still render if the rollup fails.
   */
  const standing = await standingService.driverStanding(driverId).catch(() => null);

  return {
    average: aggregate._avg.stars ?? 5.0,
    total: aggregate._count,
    standing,
    breakdown,
    compliments,
    /**
     * The 30-day trend, as an aggregate. Replaces the per-rating `recent` list —
     * see the note on this function. `count` is how many ratings the window
     * rests on, so the app can hide the figure rather than present a mean of
     * one as a trend.
     */
    last30Days: {
      average: recentAgg._avg.stars ?? null,
      count: recentAgg._count,
    },
  };
}

// ── Documents ──────────────────────────────────────────────────────
async function getDocuments(driverId) {
  const driver = await prisma.driver.findUnique({
    where: { id: driverId },
    select: { ghanaCardPhoto: true, licensePhoto: true, profilePhoto: true, documentReview: true },
  });
  if (!driver) throw new NotFoundError('Driver');

  let review = {};
  try { review = driver.documentReview ? JSON.parse(driver.documentReview) : {}; } catch { /* ignore malformed data */ }

  // Dates live in DriverDocument (written when a reviewer approves).
  const dated = await prisma.driverDocument.findMany({
    where: { driverId, type: { in: ['DRIVERS_LICENSE', 'GHANA_CARD'] } },
    select: { type: true, expiresAt: true },
  });
  const expiresAtFor = (type) => dated.find((d) => d.type === type)?.expiresAt ?? undefined;

  const statusFor = (type, hasPhoto) => {
    if (!hasPhoto) return 'MISSING';
    // Grandfather photos uploaded before this review system existed — otherwise every
    // already-active driver would be retroactively gated offline pending re-review.
    // Only uploads made through the (now PENDING-by-default) upload flow have a
    // review entry at all, so its absence here specifically means "predates review."
    const status = review[type]?.status ?? 'VERIFIED';
    // Same rule the go-online gate applies (driver-documents.service isExpired).
    const exp = expiresAtFor(type);
    return status === 'VERIFIED' && exp && exp.getTime() < Date.now() ? 'EXPIRED' : status;
  };

  const docs = [
    { id: 'license', type: 'DRIVERS_LICENSE', status: statusFor('DRIVERS_LICENSE', !!driver.licensePhoto), url: driver.licensePhoto ?? undefined, rejectionReason: review.DRIVERS_LICENSE?.rejectionReason ?? undefined, expiresAt: expiresAtFor('DRIVERS_LICENSE') },
    { id: 'ghana_card', type: 'GHANA_CARD', status: statusFor('GHANA_CARD', !!driver.ghanaCardPhoto), url: driver.ghanaCardPhoto ?? undefined, rejectionReason: review.GHANA_CARD?.rejectionReason ?? undefined, expiresAt: expiresAtFor('GHANA_CARD') },
    /**
     * A PROFILE PHOTO IS NOT REVIEWED — see `uploadDocument`. It is either
     * there or it is not, and `requiresReview: false` is what lets the app stop
     * telling drivers their own face will take 1–2 business days to approve.
     */
    { id: 'profile', type: 'PROFILE_PHOTO', status: driver.profilePhoto ? 'VERIFIED' : 'MISSING', url: driver.profilePhoto ?? undefined, requiresReview: false },
  ].map((d) => ({ requiresReview: true, ...d }));
  return docs;
}

/**
 * Admin approve/reject a specific driver document. Previously there was no
 * per-document review path at all — status was a binary present→VERIFIED.
 */
/** The only documents that exist. getDocuments() reads exactly these keys. */
const REVIEWABLE_DOCUMENT_TYPES = ['DRIVERS_LICENSE', 'GHANA_CARD', 'PROFILE_PHOTO'];

async function reviewDocument(driverId, type, { approve, rejectionReason, expiresOn, reviewedById } = {}) {
  /**
   * `type` comes straight off the URL and was written into the JSON blob
   * unchecked, so POST /drivers/:id/documents/banana/review answered 200
   * "Document approved", stored a `banana` key nobody reads, and wrote an
   * audit row saying a compliance document had been reviewed. The document
   * itself stayed exactly as it was. An approval that approves nothing while
   * claiming otherwise is worse than an error, because the queue looks done.
   */
  if (!REVIEWABLE_DOCUMENT_TYPES.includes(type)) {
    throw new AppError(
      `Unknown document type "${type}". Expected one of: ${REVIEWABLE_DOCUMENT_TYPES.join(', ')}`,
      400,
      'UNKNOWN_DOCUMENT_TYPE',
    );
  }

  /**
   * THE EXPIRY DATE IS WRITTEN HERE OR NOWHERE.
   *
   * `DriverDocument.expiresAt` feeds the go-online expiry gate and the nightly
   * 30/7-day warnings — and nothing ever wrote it, so both were dead code and a
   * licence verified once stayed "fine" for ever. The reviewer reads the date
   * off the photo they are approving; that is the one moment it is known.
   */
  let expiresAt = null;
  if (approve && expiresOn) {
    expiresAt = new Date(`${String(expiresOn).slice(0, 10)}T23:59:59.000Z`);
    if (Number.isNaN(expiresAt.getTime())) throw new AppError('expiresOn must be a date (YYYY-MM-DD)', 400, 'VALIDATION_ERROR');
    if (expiresAt.getTime() < Date.now()) throw new AppError('That document has already expired', 400, 'DOCUMENT_EXPIRED');
  }

  const driver = await prisma.driver.findUnique({
    where: { id: driverId },
    select: { documentReview: true, licensePhoto: true, ghanaCardPhoto: true },
  });
  if (!driver) throw new NotFoundError('Driver');

  let review = {};
  try { review = driver.documentReview ? JSON.parse(driver.documentReview) : {}; } catch { /* reset on malformed data */ }

  const reviewedAt = new Date();
  review[type] = {
    status: approve ? 'VERIFIED' : 'REJECTED',
    reviewedAt: reviewedAt.toISOString(),
    rejectionReason: approve ? null : (rejectionReason || 'Document rejected by review team'),
  };

  const url = type === 'DRIVERS_LICENSE' ? driver.licensePhoto : type === 'GHANA_CARD' ? driver.ghanaCardPhoto : null;
  await prisma.$transaction([
    prisma.driver.update({ where: { id: driverId }, data: { documentReview: JSON.stringify(review) } }),
    ...(type === 'PROFILE_PHOTO'
      ? []
      : [
          prisma.driverDocument.upsert({
            where: { driverId_type: { driverId, type } },
            create: { driverId, type, url, expiresAt, status: review[type].status, rejectionReason: review[type].rejectionReason, reviewedAt, reviewedById: reviewedById ?? null },
            // A rejection keeps the last good date; an approval replaces it.
            update: {
              url,
              status: review[type].status,
              rejectionReason: review[type].rejectionReason,
              reviewedAt,
              reviewedById: reviewedById ?? null,
              // A new date is a new countdown: the expiry reminders start over.
              ...(approve ? { expiresAt, expiryNoticeDays: null } : {}),
            },
          }),
        ]),
  ]);
  return { ...review[type], expiresAt };
}

// ── Emergency contact ───────────────────────────────────────────────
async function updateEmergencyContact(driverId, data) {
  const { name, phone, relationship } = data;
  if (!name || !phone) throw new AppError('Name and phone are required', 400);

  const driver = await prisma.driver.update({
    where: { id: driverId },
    data: { emergencyContact: JSON.stringify({ name, phone, relationship: relationship || null }) },
    select: { emergencyContact: true },
  });
  return JSON.parse(driver.emergencyContact);
}

// ── Preferences ─────────────────────────────────────────────────────
async function updatePreferences(driverId, data) {
  const driver = await prisma.driver.findUnique({
    where: { id: driverId },
    select: { preferences: true },
  });

  const currentPrefs = driver?.preferences ? JSON.parse(driver.preferences) : {};
  // The keys the driver app writes, each checked. `{ ...currentPrefs, ...data }`
  // stored any key of any size the request carried.
  const patch = {};
  if (typeof data?.notificationsEnabled === 'boolean') patch.notificationsEnabled = data.notificationsEnabled;
  if (typeof data?.navigationApp === 'string' && data.navigationApp.length <= 32) patch.navigationApp = data.navigationApp;
  if (typeof data?.theme === 'string' && data.theme.length <= 16) patch.theme = data.theme;
  const merged = { ...currentPrefs, ...patch };

  await prisma.driver.update({
    where: { id: driverId },
    data: { preferences: JSON.stringify(merged) },
  });
  return merged;
}

// ═══════════════════════════════════════════════════════════════════
// DESTINATION FILTER
// ═══════════════════════════════════════════════════════════════════

async function setDestinationFilter(driverId, { destLat, destLng, destName }) {
  if (!destLat || !destLng || !destName) {
    throw new AppError('Destination coordinates and name are required', 400);
  }
  const filter = await prisma.driverDestinationPreference.upsert({
    where: { driverId },
    update: { destLat, destLng, destName, isActive: true },
    create: { driverId, destLat, destLng, destName },
  });
  return filter;
}

async function getDestinationFilter(driverId) {
  const filter = await prisma.driverDestinationPreference.findUnique({
    where: { driverId },
  });
  return filter ?? null;
}

async function deleteDestinationFilter(driverId) {
  await prisma.driverDestinationPreference.deleteMany({ where: { driverId } });
  return { success: true };
}

// ═══════════════════════════════════════════════════════════════════
// SHIFT TRACKING
// ═══════════════════════════════════════════════════════════════════

async function startShift(driverId) {
  // End any active shift first
  await prisma.driverShift.updateMany({
    where: { driverId, status: 'ACTIVE' },
    data: {
      status: 'ENDED',
      endTime: new Date(),
    },
  });

  const shift = await prisma.driverShift.create({
    data: {
      driverId,
      startTime: new Date(),
      status: 'ACTIVE',
    },
  });
  return shift;
}

async function endShift(driverId) {
  const shift = await prisma.driverShift.findFirst({
    where: { driverId, status: 'ACTIVE' },
    orderBy: { startTime: 'desc' },
  });
  if (!shift) throw new AppError('No active shift found', 400);

  // Calculate shift earnings from trips completed during the shift
  const completedTrips = await prisma.walletTransaction.aggregate({
    where: {
      driverId,
      // Cash fares count toward a shift's earnings too — see EARNING_TYPES.
      type: { in: EARNING_TYPES },
      createdAt: { gte: shift.startTime },
    },
    _sum: { amountPesewas: true },
    _count: { amountPesewas: true },
  });

  const updated = await prisma.driverShift.update({
    where: { id: shift.id },
    data: {
      status: 'ENDED',
      endTime: new Date(),
      earningsPesewas: completedTrips._sum.amountPesewas ?? 0,
      tripsCount: completedTrips._count.amountPesewas ?? 0,
    },
  });
  return updated;
}

async function getCurrentShift(driverId) {
  const shift = await prisma.driverShift.findFirst({
    where: { driverId, status: 'ACTIVE' },
    orderBy: { startTime: 'desc' },
  });
  if (!shift) return null;

  // Update live earnings/trip count
  const completedTrips = await prisma.walletTransaction.aggregate({
    where: {
      driverId,
      // Cash fares count toward a shift's earnings too — see EARNING_TYPES.
      type: { in: EARNING_TYPES },
      createdAt: { gte: shift.startTime },
    },
    _sum: { amountPesewas: true },
    _count: { amountPesewas: true },
  });

  const hoursElapsed = (Date.now() - new Date(shift.startTime).getTime()) / (1000 * 60 * 60);

  return {
    ...shift,
    earningsPesewas: completedTrips._sum.amountPesewas ?? 0,
    tripsCount: completedTrips._count.amountPesewas ?? 0,
    hoursElapsed: Math.round(hoursElapsed * 10) / 10,
    hourlyRatePesewas: hoursElapsed > 0
      ? wholePesewas((completedTrips._sum.amountPesewas ?? 0) / hoursElapsed)
      : 0,
  };
}

async function getShiftHistory(driverId, page = 1, limit = 20) {
  const skip = (page - 1) * limit;
  const [shifts, total] = await Promise.all([
    prisma.driverShift.findMany({
      where: { driverId },
      orderBy: { startTime: 'desc' },
      skip,
      take: limit,
    }),
    prisma.driverShift.count({ where: { driverId } }),
  ]);
  return { shifts, total, page, totalPages: Math.ceil(total / limit) };
}

// ═══════════════════════════════════════════════════════════════════
// EARNINGS BREAKDOWN
// ═══════════════════════════════════════════════════════════════════

async function getEarningsBreakdown(driverId, period = 'week') {
  const now = new Date();
  let startDate;

  /**
   * Calendar periods, matching the Earnings chart (Sun–Sat week, 1st of the
   * month). They were rolling windows, so the statement under the chart summed
   * different days than the bars above it — and the app sends 'today', which
   * fell through to the 7-day default: "Today" showed a week's money.
   */
  switch (period) {
    case 'day':
    case 'today':
      startDate = new Date(now);
      startDate.setHours(0, 0, 0, 0);
      break;
    case 'week':
      startDate = new Date(now);
      startDate.setDate(startDate.getDate() - startDate.getDay());
      startDate.setHours(0, 0, 0, 0);
      break;
    case 'month':
      startDate = new Date(now.getFullYear(), now.getMonth(), 1);
      break;
    case 'year':
      startDate = new Date(now);
      startDate.setFullYear(startDate.getFullYear() - 1);
      break;
    default:
      startDate = new Date(now);
      startDate.setDate(startDate.getDate() - 7);
  }

  // Cash commission is taken at boarding, the fare row lands at completion: a
  // trip in flight showed "Fares 7.16 / Net 0.00" (run 47464816272 #12). Its
  // commission joins the statement with its fare.
  const inFlightIds = (await prisma.trip.findMany({
    where: { driverId, status: { in: [...IN_FLIGHT_STATUSES] } },
    select: { id: true },
  })).map((t) => t.id);
  const [earningsAgg, tipsAgg, deductionsAgg, bonusAgg, tripsData, dailyRows] = await Promise.all([
    // EARNINGS_CREDIT (online-paid, wallet-credited) + CASH_EARNING (collected in
    // person, ledger-only). Counting only the former reported zero earnings and
    // zero trips for any driver working cash fares — see the CASH_EARNING note in
    // arriveTrip for why cash cannot be a wallet credit.
    prisma.walletTransaction.aggregate({
      where: { driverId, type: { in: EARNING_TYPES }, createdAt: { gte: startDate } },
      _sum: { amountPesewas: true },
      _count: true,
    }),
    prisma.walletTransaction.aggregate({
      where: { driverId, type: 'TIP', createdAt: { gte: startDate } },
      _sum: { amountPesewas: true },
    }),
    // Commission only. Withdrawals used to be in here too, so "Net" fell every
    // time a driver cashed out — moving your own money is not a deduction.
    // COMMISSION_REFUND (a trip that never went ahead, a shortened route) nets
    // it back down; both store a positive amount.
    prisma.walletTransaction.groupBy({
      by: ['type'],
      where: {
        driverId,
        type: { in: ['COMMISSION_DEDUCTION', 'COMMISSION_REFUND'] },
        createdAt: { gte: startDate },
        ...(inFlightIds.length ? { OR: [{ tripId: null }, { tripId: { notIn: inFlightIds } }] } : {}),
      },
      _sum: { amountPesewas: true },
    }),
    prisma.walletTransaction.aggregate({
      where: { driverId, type: 'QUEST_BONUS', createdAt: { gte: startDate } },
      _sum: { amountPesewas: true },
    }),
    prisma.trip.findMany({
      where: { driverId, status: 'COMPLETED', completedAt: { gte: startDate } },
      select: { id: true, shortId: true, createdAt: true, completedAt: true, baseFarePesewas: true },
      orderBy: { completedAt: 'desc' },
    }),
    /**
     * Daily breakdown.
     *
     * BUGFIX: this was a `$queryRaw` against `wallet_transactions`, selecting
     * `created_at`, `amount` and `driver_id`. None of those exist. The model has
     * no `@@map`, so Postgres holds it as `"WalletTransaction"` with quoted
     * camelCase columns, and the money column is `amountPesewas`, not `amount`.
     * Every call to this endpoint answered `relation "wallet_transactions" does
     * not exist` — a 500 for the whole breakdown, not just the daily part.
     *
     * Grouped in JS rather than re-written as SQL: the row set is one driver's
     * earning rows over at most a year, and hand-written identifiers are exactly
     * what drifted from the schema in the first place. Prisma's own query cannot.
     */
    // Gross per day: fares, tips and bonuses — the same set the app's hourly
    // "Today" bars use, so switching period never changes what a bar means.
    prisma.walletTransaction.findMany({
      where: { driverId, type: { in: [...EARNING_TYPES, 'TIP', 'QUEST_BONUS'] }, createdAt: { gte: startDate } },
      select: { amountPesewas: true, createdAt: true, type: true },
      orderBy: { createdAt: 'desc' },
    }),
  ]);

  const byDay = new Map();
  for (const row of dailyRows) {
    const date = row.createdAt.toISOString().slice(0, 10);
    const acc = byDay.get(date) ?? { date, earnings: 0, trips: 0 };
    acc.earnings += row.amountPesewas ?? 0;
    byDay.set(date, acc);
  }
  for (const t of tripsData) {
    const date = t.completedAt.toISOString().slice(0, 10);
    const acc = byDay.get(date) ?? { date, earnings: 0, trips: 0 };
    acc.trips += 1;
    byDay.set(date, acc);
  }
  const dailyBreakdown = [...byDay.values()].sort((a, b) => (a.date < b.date ? 1 : -1));
  const commissionOf = (type) => Math.abs(deductionsAgg.find((g) => g.type === type)?._sum.amountPesewas ?? 0);
  const deductions = Math.max(0, commissionOf('COMMISSION_DEDUCTION') - commissionOf('COMMISSION_REFUND'));
  // Every earning row is already NET of commission (TRIP_EARNING, and CASH_EARNING
  // = fare − commission), and every commission row is cash commission. So Fares
  // adds it back and Net does not take it off again: the statement subtracted
  // cash commission twice (run 47417526545 #9, Net 46.66 against a true 54.67).
  const earnings = earningsAgg._sum.amountPesewas ?? 0;

  return {
    totalEarningsPesewas: earnings + deductions,
    // Trips, not ledger rows — one trip writes up to three earning rows
    // (fare, cash, promo subsidy), so the row count over-counted.
    totalTrips: tripsData.length,
    totalTips: tipsAgg._sum.amountPesewas ?? 0,
    totalBonuses: bonusAgg._sum.amountPesewas ?? 0,
    // Commission rows store a positive amount — see signedLedgerAmount.
    totalDeductions: deductions,
    netEarnings: earnings + (tipsAgg._sum.amountPesewas ?? 0) + (bonusAgg._sum.amountPesewas ?? 0),
    averagePerTripPesewas: tripsData.length > 0
      ? wholePesewas((earningsAgg._sum.amountPesewas ?? 0) / tripsData.length)
      : 0,
    dailyBreakdown: Array.isArray(dailyBreakdown) ? dailyBreakdown : [],
    recentTrips: tripsData.slice(0, 10),
    period,
  };
}

/**
 * The ledger's sign convention is mixed: COMMISSION_DEDUCTION and WITHDRAWAL
 * store a POSITIVE amount and move the balance down; ADMIN_DEBIT stores a
 * negative one. The app trusted the sign, so every commission and withdrawal
 * rendered as a green "+" credit. The balance movement is the truth; a
 * ledger-only row (CASH_EARNING: before === after) is income.
 */
const DEBIT_TYPES = new Set(['WITHDRAWAL', 'COMMISSION_DEDUCTION', 'ADMIN_DEBIT']);
function signedLedgerAmount(tx) {
  const abs = Math.abs(tx.amountPesewas ?? 0);
  const delta = (tx.balanceAfterPesewas ?? 0) - (tx.balanceBeforePesewas ?? 0);
  if (tx.balanceAfterPesewas != null && tx.balanceBeforePesewas != null && delta !== 0) return delta < 0 ? -abs : abs;
  return DEBIT_TYPES.has(tx.type) ? -abs : abs;
}

async function getWalletTransactions(driverId, page = 1, limit = 20) {
  const skip = (page - 1) * limit;
  const [transactions, total] = await Promise.all([
    prisma.walletTransaction.findMany({
      where: { driverId },
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
    }),
    prisma.walletTransaction.count({ where: { driverId } }),
  ]);

  // WalletTransaction only stores a scalar tripId (no relation), so batch-fetch
  // shortIds separately instead of an invalid Prisma `include`.
  const tripIds = [...new Set(transactions.map((tx) => tx.tripId).filter(Boolean))];
  const trips = tripIds.length
    ? await prisma.trip.findMany({ where: { id: { in: tripIds } }, select: { id: true, shortId: true } })
    : [];
  const shortIdByTripId = new Map(trips.map((t) => [t.id, t.shortId]));

  return {
    transactions: transactions.map((tx) => ({
      id: tx.id,
      type: tx.type,
      amountPesewas: signedLedgerAmount(tx),
      description: tx.description,
      balanceBeforePesewas: tx.balanceBeforePesewas,
      balanceAfterPesewas: tx.balanceAfterPesewas,
      // Home's "Trips today" counts distinct tripIds; without it, always 0 (run 45973299381 #31).
      tripId: tx.tripId ?? null,
      tripShortId: tx.tripId ? (shortIdByTripId.get(tx.tripId) ?? null) : null,
      createdAt: tx.createdAt.toISOString(),
    })),
    total,
    page,
    totalPages: Math.ceil(total / limit),
  };
}

// ═══════════════════════════════════════════════════════════════════
// SUPPORT TICKETS (Driver-side)
// ═══════════════════════════════════════════════════════════════════

const DRIVER_TICKET_CATEGORIES = ['GENERAL', 'PAYMENT', 'TRIP', 'ACCOUNT', 'TECHNICAL', 'LOST_ITEM'];

/**
 * SupportTicket.userId is a User FK, and a driver is not a User. Every driver
 * ticket hangs off a User row with the driver's phone (found, or made here).
 * The driver SOS path wrote `userId: driverId` instead — the FK refused it and
 * a `.catch(() => null)` hid that, so no SOS ever reached the support queue.
 */
async function ticketUserFor(driverId) {
  const driver = await prisma.driver.findUnique({ where: { id: driverId } });
  if (!driver) throw new NotFoundError('Driver');
  return (
    (await prisma.user.findUnique({ where: { phone: driver.phone } })) ??
    prisma.user.create({ data: { phone: driver.phone, name: driver.name || 'Driver' } })
  );
}

/** Lost items riders reported on this driver's trips (not the driver's own tickets). */
async function getLostItems(driverId) {
  const me = await prisma.driver.findUnique({ where: { id: driverId }, select: { phone: true } });
  const tickets = await prisma.supportTicket.findMany({
    where: { driverId, category: 'LOST_ITEM', createdAt: { gte: new Date(Date.now() - 30 * 86_400_000) }, NOT: { user: { phone: me?.phone ?? '-' } } },
    select: {
      id: true, tripId: true, status: true, createdAt: true,
      user: { select: { name: true } },
      messages: { select: { text: true, senderRole: true, createdAt: true }, orderBy: { createdAt: 'asc' } },
    },
    orderBy: { createdAt: 'desc' },
    take: 30,
  });
  return tickets.map((t) => ({
    ticketId: t.id,
    tripId: t.tripId,
    status: t.status,
    reportedAt: t.createdAt,
    riderName: t.user?.name ?? 'Rider',
    description: t.messages.find((m) => m.senderRole === 'USER')?.text ?? '',
    myAnswer: t.messages.filter((m) => m.senderRole === 'DRIVER').pop()?.text ?? null,
  }));
}

/** The driver answers: found it, or it is not in the car. The rider is told. */
async function answerLostItem(driverId, ticketId, { found, note }) {
  const me = await prisma.driver.findUnique({ where: { id: driverId }, select: { phone: true } });
  const ticket = await prisma.supportTicket.findFirst({
    where: { id: ticketId, driverId, category: 'LOST_ITEM', NOT: { user: { phone: me?.phone ?? '-' } } },
    select: { id: true, user: { select: { fcmToken: true } } },
  });
  if (!ticket) throw new NotFoundError('Lost item');
  const extra = String(note ?? '').trim().slice(0, 500);
  const text = (found ? 'Your driver found it. ' : 'Your driver checked and it isn’t in the car. ') + extra;
  await prisma.$transaction([
    prisma.ticketMessage.create({ data: { ticketId, senderId: driverId, senderRole: 'DRIVER', text: text.trim() } }),
    prisma.supportTicket.update({ where: { id: ticketId }, data: { status: found ? 'IN_PROGRESS' : 'OPEN' } }),
  ]);
  pushService
    .sendPush(ticket.user?.fcmToken, found ? 'Your driver found your item' : 'Update on your lost item', text.trim(), { type: 'SUPPORT_REPLY', ticketId })
    .catch(() => {});
  return { ticketId, found: !!found };
}

async function createSupportTicket(driverId, { subject, category, description }) {
  if (!String(subject ?? '').trim() || !String(description ?? '').trim()) {
    throw new AppError('Subject and description are required', 400);
  }
  // Free text went straight into the column; the admin queue filters on it.
  category = DRIVER_TICKET_CATEGORIES.includes(category) ? category : 'GENERAL';

  const user = await ticketUserFor(driverId);

  return prisma.$transaction(async (tx) => {
    const ticket = await tx.supportTicket.create({
      data: {
        userId: user.id,
        driverId,
        subject,
        category: category || 'GENERAL',
        status: 'OPEN',
        priority: 'MEDIUM',
      },
    });

    await tx.ticketMessage.create({
      data: {
        ticketId: ticket.id,
        senderId: user.id,
        senderRole: 'USER',
        text: description,
      },
    });

    return ticket;
  });
}

async function getSupportTickets(driverId) {
  const driver = await prisma.driver.findUnique({ where: { id: driverId }, select: { phone: true } });
  if (!driver) throw new NotFoundError('Driver');

  const user = await prisma.user.findUnique({ where: { phone: driver.phone } });

  // Two sources, combined: (1) the driver's own tickets, matched by a rider
  // account sharing their phone number — the original (fragile) mechanism;
  // (2) tickets actually filed by riders ABOUT this driver's trips, via the
  // dedicated driverId column that submitDispute now populates. Previously
  // only (1) was queried, so a rider's dispute about a driver's trip was
  // invisible on the driver's side unless they coincidentally shared a phone
  // number with that rider's account.
  const tickets = await prisma.supportTicket.findMany({
    where: {
      OR: [
        ...(user ? [{ userId: user.id }] : []),
        // Never a SAFETY complaint about them — see bookings.submitDispute.
        { driverId, category: { not: 'SAFETY' } },
      ],
    },
    include: {
      messages: {
        orderBy: { createdAt: 'asc' },
        select: { id: true, text: true, senderRole: true, senderId: true, createdAt: true },
      },
    },
    orderBy: { updatedAt: 'desc' },
    take: 50, // the latest; every ticket ever, with every message, was the whole history
  });

  /**
   * Who wrote each message, from the driver's side. A driver's own ticket is
   * filed through the rider account sharing their phone, so their messages are
   * senderRole USER — and the app labelled the driver's own words "Rider".
   * `fromMe` is the answer; `filedByMe` tells a dispute from a request.
   */
  const mine = new Set([driverId, ...(user ? [user.id] : [])]);
  return {
    tickets: tickets.map((t) => ({
      ...t,
      filedByMe: !!user && t.userId === user.id,
      messages: t.messages.map(({ senderId, ...m }) => ({ ...m, fromMe: mine.has(senderId) })),
    })),
  };
}

async function replyToTicket(driverId, ticketId, { message }) {
  if (!message) throw new AppError('Message is required', 400);

  const driver = await prisma.driver.findUnique({ where: { id: driverId }, select: { phone: true } });
  if (!driver) throw new NotFoundError('Driver');

  const user = await prisma.user.findUnique({ where: { phone: driver.phone } });

  /**
   * A DRIVER MAY ANSWER EVERY TICKET THEY CAN SEE.
   *
   * `getSupportTickets` above deliberately returns two sets — tickets the
   * driver raised (matched through a rider account that shares their phone
   * number) AND tickets riders filed ABOUT this driver's trips, via the
   * `driverId` column. This function only ever matched the first set, and threw
   * `NotFoundError('User account')` outright for a driver with no rider account
   * at all. So a driver could open a dispute raised against them, read it, and
   * find that replying failed — which is the whole of "on the driver app you
   * can view extra details on my tickets" being unusable.
   *
   * `senderId` is a free-form String column with no foreign key (see the
   * schema), which is exactly why it can carry a driver id when there is no
   * user account behind the driver.
   */
  const ticket = await prisma.supportTicket.findFirst({
    where: {
      id: ticketId,
      OR: [...(user ? [{ userId: user.id }] : []), { driverId, category: { not: 'SAFETY' } }],
    },
  });
  if (!ticket) throw new NotFoundError('Ticket');

  return prisma.$transaction(async (tx) => {
    await tx.ticketMessage.create({
      data: {
        ticketId,
        // The driver's own rider account when they have one (so their replies
        // group with anything they wrote from the rider app), else the driver.
        senderId: user?.id ?? driverId,
        senderRole: user && ticket.userId === user.id ? 'USER' : 'DRIVER',
        text: message,
      },
    });

    await tx.supportTicket.update({
      where: { id: ticketId },
      data: { status: 'OPEN', updatedAt: new Date() },
    });
  });
}

// ═══════════════════════════════════════════════════════════════════
// VEHICLE INSPECTION SCHEDULING
// ═══════════════════════════════════════════════════════════════════

async function scheduleInspection(driverId, { vehicleId, scheduledDate, notes }) {
  if (!vehicleId || !scheduledDate) {
    throw new AppError('Vehicle and scheduled date are required', 400);
  }

  // Verify vehicle belongs to driver
  const vehicle = await prisma.vehicle.findFirst({
    where: { id: vehicleId, driverId },
  });
  if (!vehicle) throw new NotFoundError('Vehicle');

  const inspection = await prisma.vehicleInspection.create({
    data: {
      vehicleId,
      driverId,
      scheduledDate: new Date(scheduledDate),
      status: 'SCHEDULED',
      notes: notes || null,
    },
  });

  return inspection;
}

async function getInspections(driverId, page = 1, limit = 20) {
  const skip = (page - 1) * limit;
  const [inspections, total] = await Promise.all([
    prisma.vehicleInspection.findMany({
      where: { driverId },
      include: { vehicle: { select: { plateNumber: true, make: true, model: true } } },
      orderBy: { scheduledDate: 'desc' },
      skip,
      take: limit,
    }),
    prisma.vehicleInspection.count({ where: { driverId } }),
  ]);

  return { inspections, total, page, totalPages: Math.ceil(total / limit) };
}
