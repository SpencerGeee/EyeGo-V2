'use strict';

const { formatGhs, percentOf, assertPesewas } = require('../../utils/money');

const prisma = require('../../config/database');
const env = require('../../config/env');
const { calculateFare, estimateFare, haversineKm, normalizeTier, pinnedRatesFor, commissionRateFor, seatFareData } = require('./fare.calculator');
const { availableDriverWhere } = require('../../services/driver-availability');
const { NotFoundError, ConflictError, ForbiddenError, AppError } = require('../../utils/errors');
const { v4: uuidv4 } = require('uuid');
const surgeService = require('./surge.service');
const pushService = require('../../services/push.service');
const pubSub = require('../../graphql/pubsub');
const logger = require('../../utils/logger');
const { singleFlight } = require('../../utils/single-flight');
const mapboxService = require('../../services/mapbox.service');
const ratingIntegrity = require('../../services/rating-integrity.service');
const tripState = require('../../services/trip-state.service');
const { seatOccupyingWhere, sumSeats } = require('../../utils/booking-status');
const { settledIntentStatus, LIVE_INTENT_STATUSES } = require('../../utils/scheduled-intent');
const routeGeometry = require('../../services/route-geometry.service');
const { ensureVirtualStops } = require('../../services/virtual-stops.service');

async function createTrip(driverId, data) {
  const {
    routeId, vehicleId: requestedVehicleId, departureTime, doorstepPickup, pickupLat, pickupLng, pickupAddress, heavyLoad, availableSeats,
    // Ad-hoc pickup/destination — the group/on-demand booking model: the driver sets an exact
    // map pickup point and destination for THIS trip instead of picking from a predefined route.
    originLat, originLng, originName, destLat, destLng, destinationName,
  } = data;
  /**
   * STORE THE WIRE VALUE, NOT THE UI'S NAME FOR IT.
   *
   * BUGFIX. This wrote `data.tier` through untouched and defaulted to
   * `'ECONOMY'` — which is the id the apps use in their tier pickers
   * (`packages/ui/src/tierTheme.ts`), not the value this system stores.
   * Everything that keys off `Trip.tier` expects the wire value `'ECO'`:
   *
   *   - `matcher.service` filters `d.vehicles.some(v => v.tier === tier)`, and
   *     every `Vehicle.tier` is one of ECO/COMFORT/PREMIUM (VEHICLE_TIERS). An
   *     'ECONOMY' trip matched no car at all, so the tier filter fell through to
   *     its "any car rather than no ride" fallback — silently inert for the
   *     whole driver-created product;
   *   - `cancellation.service` looks up `CancellationPolicy` by tier, and found
   *     none;
   *   - pricing survived only because `calculateFare` normalises on the way in.
   *
   * Normalised once, here, at the boundary that persists it.
   */
  const tier = normalizeTier(data.tier || 'ECO');

  // A trip needs a real departure. Missing became `new Date(undefined)` and a
  // 500 from Prisma; one in the past was published SCHEDULED and was never
  // listed (search wants a future departure) — a trip nobody could find.
  // Five minutes of grace covers a phone clock that runs a little fast.
  const departure = new Date(departureTime);
  if (!departureTime || Number.isNaN(departure.getTime())) {
    throw new AppError('Choose when this trip leaves.', 400, 'INVALID_DEPARTURE');
  }
  if (departure.getTime() < Date.now() - 5 * 60 * 1000) {
    throw new AppError('That departure time has already passed. Pick a later time.', 400, 'DEPARTURE_IN_PAST');
  }
  if (departure.getTime() - Date.now() > 30 * 24 * 60 * 60 * 1000) {
    throw new AppError('Trips can be published up to 30 days ahead.', 400, 'DEPARTURE_TOO_FAR_OUT');
  }

  // Auto-select vehicle: use provided vehicleId or fall back to driver's first active vehicle
  let vehicle;
  if (requestedVehicleId) {
    vehicle = await prisma.vehicle.findFirst({ where: { id: requestedVehicleId, driverId, isActive: true } });
  } else {
    vehicle = await prisma.vehicle.findFirst({ where: { driverId, isActive: true } });
  }

  // DEV MODE: auto-seed a trial vehicle + activate driver if missing
  if (!vehicle && env.NODE_ENV === 'development') {
    const devPlate = `DEV-${driverId.slice(0, 8).toUpperCase()}`;
    const [devVehicle] = await prisma.$transaction(async (tx) => {
      // Activate driver + top up wallet to minimum
      const minBalance = require('../../config/settings').get('DRIVER_REQUIRED_WALLET_TO_GO_ONLINE_PESEWAS') ?? env.DRIVER_REQUIRED_WALLET_TO_GO_ONLINE_PESEWAS ?? 20;
      const driver = await tx.driver.findUnique({ where: { id: driverId }, select: { id: true, walletBalancePesewas: true, status: true } });
      if (driver) {
        const currentBalance = driver.walletBalancePesewas ?? 0;
        const topUp = currentBalance < minBalance ? minBalance - currentBalance : 0;
        const updates = { status: 'ACTIVE' };
        if (topUp > 0) {
          updates.walletBalancePesewas = { increment: topUp };
        }
        await tx.driver.update({ where: { id: driverId }, data: updates });
        if (topUp > 0) {
          await tx.walletTransaction.create({
            data: {
              driverId,
              type: 'TOP_UP',
              amountPesewas: topUp,
              description: 'Dev-createTrip wallet top-up',
              balanceBeforePesewas: currentBalance,
              balanceAfterPesewas: currentBalance + topUp,
            },
          });
        }
      }

      // Remove any previously created dev vehicles for this driver to avoid plateNumber conflict
      await tx.vehicle.deleteMany({ where: { driverId, plateNumber: { startsWith: 'DEV-' } } });

      // Create trial vehicle
      return Promise.all([
        tx.vehicle.create({
          data: {
            driverId,
            plateNumber: devPlate,
            make: 'Toyota',
            model: 'Hiace',
            year: 2024,
            seaterCount: 14,
            tier: 'ECO',
            isVerified: true,
            isActive: true,
          },
        }),
      ]);
    });
    vehicle = devVehicle;
  }

  if (!vehicle) throw new AppError('No vehicle registered. Please add a vehicle in your profile before publishing a trip.', 400, 'NO_VEHICLE');

  /**
   * THE SEAT COUNT THE DRIVER CHOSE, OR A REFUSAL — NEVER A SILENT DOWNGRADE.
   *
   * BUGFIX ("on the driver app i chose 14 seats but on the tracking page it's
   * showing just 12"). `maxSeats` was written as
   *
   *   (availableSeats > 0 && availableSeats <= vehicle.seaterCount)
   *     ? availableSeats : vehicle.seaterCount
   *
   * so a request for 14 against a vehicle row that says 12 fell through the
   * ternary and published a 12-seat trip, with a 201 and no mention of it. The
   * driver's own create screen caps its stepper at the vehicle's capacity, but it
   * defaults to 14 while that query is in flight and whenever the driver has no
   * ACTIVE vehicle row to read it from — so the two sides disagree exactly when
   * the vehicle record is the thing that is wrong.
   *
   * A 12-seater genuinely cannot carry 14, so the capacity stays authoritative;
   * what changes is that exceeding it is now an error the driver can see and act
   * on (fix the vehicle record) rather than a number that quietly changed under
   * them after they published. Everything downstream — the per-seat fare
   * denominator, the seat map, the rider listing — is derived from `maxSeats`,
   * which is why a wrong one cannot be allowed through quietly.
   */
  if (availableSeats != null) {
    const requested = Number(availableSeats);
    if (!Number.isInteger(requested) || requested < 1) {
      throw new AppError('Seat count must be a whole number of at least 1.', 400, 'INVALID_SEAT_COUNT');
    }
    if (requested > vehicle.seaterCount) {
      throw new AppError(
        `You selected ${requested} seats but ${vehicle.plateNumber ?? 'your vehicle'} is registered as a ` +
          `${vehicle.seaterCount}-seater. Update the vehicle in your profile, or publish ${vehicle.seaterCount} seats.`,
        400,
        'SEATS_EXCEED_VEHICLE',
      );
    }
  }

  if (!routeId && (originLat == null || originLng == null || destLat == null || destLng == null)) {
    throw new AppError('Pickup and destination locations are required.', 400, 'MISSING_LOCATION');
  }
  if (routeId) {
    const existingRoute = await prisma.route.findUnique({ where: { id: routeId } });
    if (!existingRoute) throw new NotFoundError('Route');
  }

  /**
   * THE RATES THIS TRIP IS LOCKED TO — FROM THE CARD THAT ACTUALLY PRICES IT.
   *
   * These two columns are the price lock: whatever is stamped here is what
   * `calculateFare` uses for the life of the trip, so a rider mid-booking cannot
   * be re-priced by an operator retuning the console. They therefore have to be
   * the rates the calculator READS, and it now reads the on-demand tier card for
   * group trips too (see the note above `calculateFare`). Stamping the retired
   * shared-trip knobs here would have locked every new group trip to the old
   * two-part model and made the new card unreachable.
   *
   * `settings.get` rather than `env.*`: these are runtime-tunable, and a trip
   * created after an operator changed a rate should carry the changed rate.
   */
  const normalizedTier = tier === 'COMFORT' ? 'COMFORT' : tier === 'PREMIUM' ? 'PREMIUM' : 'ECO';
  const settings = require('../../config/settings');
  const baseFarePesewas = settings.get(`RIDE_${normalizedTier}_START_FARE_PESEWAS`);
  const perKmRatePesewas = settings.get(`RIDE_${normalizedTier}_PER_KM_PESEWAS`);

  // Record supply and get surge multiplier — use the trip's real origin (ad-hoc
  // pickup point) when there's no separate doorstep-pickup override.
  const surgeLat = pickupLat ?? originLat;
  const surgeLng = pickupLng ?? originLng;
  let surgeMultiplier = 1.0;
  if (surgeLat && surgeLng) {
    await surgeService.recordSupply(surgeLat, surgeLng, driverId);
    surgeMultiplier = await surgeService.getSurgeMultiplier(surgeLat, surgeLng);
  }

  // Ad-hoc distance is resolved BEFORE the transaction — it is an outbound HTTP
  // call and must never run inside a serializable transaction.
  //
  // BUGFIX (the ₵700-vs-₵350 fare split between the two apps): this used to be a
  // haversine straight line between the two pins, while the driver's create-trip
  // preview priced the ROAD distance it had already fetched for the route line.
  // Road distance is 1.3–2× the straight line, so the preview and the persisted
  // trip disagreed by that factor and every downstream fare inherited it.
  // `roadDistanceKm` is now the single answer to "how far is it".
  let adHocDistanceKm = null;
  if (!routeId) {
    const resolved = await mapboxService.roadDistanceKm(originLat, originLng, destLat, destLng);
    adHocDistanceKm = Math.max(resolved.distanceKm, 0.1);
  }

  // Ad-hoc route + Trip creation wrapped in one transaction: if Trip.create fails for any
  // reason (bad departureTime, DB error), the just-created ad-hoc Route row rolls back with
  // it instead of being left as a permanent orphan — Route.isAdHoc rows should exist 1:1 with
  // a live Trip, since nothing else in the app (admin included) ever reads/reuses one.
  const trip = await prisma.$transaction(async (tx) => {
    let route;
    if (routeId) {
      route = await tx.route.findUnique({ where: { id: routeId } });
    } else {
      // Ad-hoc trip: driver set an exact pickup + destination on the map instead of choosing
      // from a predefined route. Reuses the Route/Trip relation as-is (no Trip schema change) —
      // same pattern trip-request.service.js already uses for rider-initiated on-demand requests.
      const distanceKm = adHocDistanceKm ?? Math.max(haversineKm(originLat, originLng, destLat, destLng), 0.1);
      route = await tx.route.create({
        data: {
          name: `${originName ?? 'Pickup'} → ${destinationName ?? 'Destination'}`,
          originName: originName ?? 'Pickup point',
          destinationName: destinationName ?? 'Destination',
          originLat, originLng, destLat, destLng,
          distanceKm,
          isAdHoc: true,
        },
      });
    }

    // Pinned at publish (D5): an operator editing the corridor later never
    // reprices a bus already selling seats — same rule as the rest of the lock.
    const corridor = await require('../../services/corridor.service').corridorFor(tx, route);

    return tx.trip.create({
      data: {
        driverId,
        vehicleId: vehicle.id,
        routeId: route.id,
        tier: normalizedTier,
        product: 'SEAT',
        corridorId: corridor?.id ?? null,
        corridorSeatPricePesewas: corridor?.seatPricePesewas ?? null,
        boardingCode: require('../../utils/boarding-code').newBoardingCode(),
        departureTime: new Date(departureTime),
        // Published from a recurring schedule (B4) — the materialiser's dedupe key.
        ...(data.pulseScheduleId ? { pulseScheduleId: String(data.pulseScheduleId) } : {}),
        doorstepPickup: doorstepPickup || false,
        pickupLat, pickupLng, pickupAddress,
        heavyLoad: heavyLoad || false,
        baseFarePesewas,
        perKmRatePesewas,
        surgeMultiplier,
        /**
         * The fee half of the price lock, taken at creation.
         *
         * The two rates above are the driver's own numbers and were always
         * pinned; the fees were read live at every later calculation, so an
         * operator adjusting one repriced buses that riders had already paid to
         * board. Pinning them here means the seat map, the receipt and the
         * driver's earnings all rebuild from the same card this trip was
         * listed under.
         */
        bookingFeeRate: settings.get('RIDE_BOOKING_FEE_RATE'),
        platformFeePesewas: settings.get('RIDE_PLATFORM_FEE_PESEWAS'),
        commissionRate: settings.get('PLATFORM_COMMISSION'),
        // Validated above, so this is the driver's own number whenever they sent
        // one — no fall-through that changes it behind their back.
        maxSeats: availableSeats != null ? Number(availableSeats) : vehicle.seaterCount,
        status: 'SCHEDULED',
      },
      include: { route: true, vehicle: true, driver: { select: { name: true, profilePhoto: true } } },
    });
  });

  /**
   * Derive the stops a passenger may board or alight at, for a route that has
   * none. See services/virtual-stops.service.
   *
   * AFTER the transaction and deliberately unawaited: it makes a Directions
   * call and up to six geocoder lookups, and none of that may sit between a
   * driver tapping "create" and their trip existing. It is idempotent and
   * swallows its own failures, so the worst case is a trip whose riders are
   * only offered "ride to the end" — exactly the behaviour before this existed.
   */
  if (trip.routeId) void ensureVirtualStops(trip.routeId);

  // "Notify me": riders waiting for a trip like this hear about it now.
  // Unawaited — publishing must never wait on pushes.
  require('../../services/trip-notify.service')
    .notifyTripAlertMatches(trip.id)
    .catch((err) => logger.warn(`[trips] trip-alert match failed for ${trip.id}: ${err?.message ?? err}`));

  // Attach farePerSeatPesewas + totalTripCostPesewas immediately so the driver app shows the
  // same per-seat price the rider will see — no waiting for the next refetch.
  // Always use maxSeats as the denominator: that is the capacity the driver
  // chose for this trip and must match what riders see on the listing.
  const fareInfo = seatFareData(trip);
  trip.farePerSeatPesewas = fareInfo.farePerPersonPesewas;
  trip.totalTripCostPesewas = fareInfo.totalTripCostPesewas;

  // NO DISPATCH HERE. This creates a driver-owned group/bus trip — the driver
  // is already attached, so there is nobody to dispatch to.
  //
  // What used to be here was `setImmediate(() => dispatchToNearbyDrivers(trip))`:
  // the SECOND dispatch path. It broadcast to five drivers at once with no
  // rider-facing progress, so which experience a rider got depended on which
  // booking flow created the trip — one of them gave "driver 2 of 8, 20s left",
  // the other gave a silent spinner. It was also unawaited, so if it threw, the
  // request had already returned 200 and nothing ever dispatched, with no error
  // anywhere. On-demand dispatch is now the single path in modules/rides.
  return trip;
}

/** Statuses at which a trip is still a public, joinable listing. */
const PUBLICLY_VISIBLE_TRIP_STATUSES = ['SCHEDULED', 'FILLING'];

/**
 * Trip detail.
 *
 * PRIVACY FIX (item: "riders and drivers confined to their own environments"):
 * this took only an id and returned everything to any authenticated caller.
 * Because ids are the same cuids the client already holds, any rider could
 * read ANY trip — including one already under way for somebody else — and the
 * payload handed over the driver's live GPS coordinates plus every booking's
 * `userId`, `guestName`, seat and payment status. Enumerating other people's
 * rides and watching their driver move required nothing but a trip id.
 *
 * Access is now: the trip is a public listing anyone may browse, OR the caller
 * is actually on it (has a live booking). Anything else 404s — deliberately
 * "not found" rather than "forbidden", so the endpoint can't be used to probe
 * which trip ids exist. Co-passenger identities and driver telemetry are only
 * attached for callers who are genuinely on the trip.
 *
 * @param {string} id
 * @param {string|null} viewerUserId authenticated rider's id (controller supplies it)
 */
async function getTrip(id, viewerUserId = null) {
  const trip = await prisma.trip.findUnique({
    where: { id },
    include: {
      route: { include: { virtualStops: { where: { isActive: true }, orderBy: { sequence: 'asc' } } } },
      vehicle: true,
      // `currentHeading` matters as much as the coordinates: without it the
      // rider's vehicle marker renders pointing due north until the SECOND live
      // socket fix arrives (the client can only derive a bearing once it has two
      // positions), so the car sat on the map facing the wrong way.
      driver: {
        select: {
          id: true, name: true, profilePhoto: true,
          currentLat: true, currentLng: true, currentHeading: true,
        },
      },
      bookings: {
        where: { ...seatOccupyingWhere() },
        // `fareAmountPesewas` is what was actually charged. It is the only
        // record of an on-demand ride's price — see the fare block below — so
        // it has to be selected here, before the privacy remap strips the
        // bookings down for a browsing stranger.
        select: {
          id: true, seatNumber: true, status: true, paymentStatus: true,
          // `guestPhone` is deliberately NOT here. This endpoint is reachable by
          // any rider on the trip and by anyone browsing a public listing; the
          // driver's own payload (drivers.service.js) is where a guest's number
          // belongs, because the driver is the only person who needs to ring it.
          userId: true, isOffline: true, guestName: true, fareAmountPesewas: true, seats: true,
        },
      },
    },
  });
  if (!trip) throw new NotFoundError('Trip');

  /**
   * Backfill the alight/board stops for a route minted before they were derived
   * at creation. Unawaited on purpose — this read is on the rider's critical
   * path and the stops are for the NEXT read, not this one. Idempotent, so the
   * repeated calls a polling client makes cost one lookup each and nothing more.
   */
  if (trip.routeId && trip.route?.virtualStops?.length === 0) {
    void ensureVirtualStops(trip.routeId);
  }

  // Captured, then removed from the payload again: it is needed for the
  // aggregate below, and nothing on the wire should gain a per-passenger price
  // it did not have before — on a shared trip a promo or a deviation surcharge
  // makes those differ, and one passenger does not get to read another's.
  const chargedFaresPesewas = trip.bookings.map((b) => b.fareAmountPesewas ?? 0);
  for (const b of trip.bookings) delete b.fareAmountPesewas;

  const isOnTrip = !!viewerUserId && trip.bookings.some((b) => b.userId === viewerUserId);
  const isPublicListing =
    PUBLICLY_VISIBLE_TRIP_STATUSES.includes(trip.status) && trip.route?.isActive !== false;

  if (!isOnTrip && !isPublicListing) throw new NotFoundError('Trip');

  if (!isOnTrip) {
    // Browsing a listing needs seat occupancy, not who is in those seats, and
    // certainly not where the driver physically is right now.
    trip.bookings = trip.bookings.map((b) => ({
      id: b.id,
      seatNumber: b.seatNumber,
      status: b.status,
      isOffline: b.isOffline,
      seats: b.seats,
    }));
    if (trip.driver) {
      trip.driver = { ...trip.driver, currentLat: null, currentLng: null, currentHeading: null };
    }
  }

  if (trip.route) {
    // Divide by maxSeats — the fixed capacity the driver chose for this trip.
    // This keeps farePerSeatPesewas stable and identical to what the listing showed.
    const fareInfo = seatFareData(trip);
    trip.farePerSeatPesewas = fareInfo.farePerPersonPesewas;
    trip.fare = fareInfo.farePerPersonPesewas; // kept for backwards-compat with older clients
    // Full trip cost — what a rider pays when they choose "I'm paying for everyone".
    trip.totalTripCostPesewas = fareInfo.totalTripCostPesewas;
  } else {
    /**
     * AN ON-DEMAND RIDE HAS NO ROUTE, BY CONSTRUCTION.
     *
     * `rides.service.requestRide` creates the Trip with `routeId: null` — that
     * is the whole point of the on-demand shape ("no driver, no vehicle, no
     * route"). This block used to read `trip.route.distanceKm` unconditionally,
     * so `GET /v1/trips/:id` threw `Cannot read properties of null` and returned
     * 500 for EVERY on-demand ride. Both of the rider screens that call it hit
     * that: `ride/[id]/chat.tsx` (so rider→driver chat could not open on a
     * normal ride at all) and Activity's tap-through to `/ride/[id]`.
     *
     * The price is not recomputed here even in principle. No distance was ever
     * stored on the Trip — only inside the seq-0 TripEvent payload — and a fare
     * re-derived from a straight line would quietly disagree with the signed
     * quote the rider was actually charged. The booking row IS the price.
     *
     * On-demand is priced as the whole car (the quote passes `seatCount: 1`),
     * so the per-seat figure and the total are the same number.
     */
    const chargedTotal = chargedFaresPesewas.reduce((sum, n) => sum + n, 0);
    trip.farePerSeatPesewas = chargedTotal;
    trip.fare = chargedTotal;
    trip.totalTripCostPesewas = chargedTotal;
  }

  /**
   * ONE ANSWER TO "HOW MANY SEATS ARE LEFT".
   *
   * BUGFIX. Four different formulas existed for this and they disagreed the
   * moment a seat was held but unpaid — which is exactly what sharing an invite
   * does, since the host holds every remaining seat:
   *
   *   graphql/dataloaders.js  maxSeats - confirmedSeats          (ignores holds)
   *   rider ride/[id].tsx     maxSeats - bookings.length         (counts holds)
   *   rider home.tsx          maxSeats - confirmedSeats - pending
   *   rider join/[token].tsx  maxSeats - confirmedSeats          (ignores holds)
   *
   * So the same trip read "0 seats left" on the booking page and "4 seats left"
   * on the home card, and a rider tapping between them watched the number
   * change.
   *
   * `trip.bookings` is already filtered to `seatOccupyingWhere()`, so its
   * length IS the occupancy — holds included, no-shows and cancellations
   * excluded. Computed once, here, and every client reads this field instead of
   * doing its own arithmetic.
   */
  // SEATS, not rows — an on-demand party of three is one row (see sumSeats).
  trip.occupiedSeats = sumSeats(trip.bookings);
  trip.availableSeats = Math.max(0, trip.maxSeats - trip.occupiedSeats);

  // Attach driver's average rating
  if (trip.driver) {
    // Chronic low-raters excluded — one rating model for both apps.
    const { rating, ratingCount } = await ratingIntegrity.getDriverRating(trip.driverId);
    trip.driver.rating = rating;
    trip.driver.ratingCount = ratingCount;
  }

  /**
   * THE ROAD THE TRIP DRIVES, for the seat page's drop-off map.
   *
   * FEATURE ("highlight the whole trip route on the map and only let the user
   * mark a drop-off on it"). A rider choosing where to get off needs the same
   * polyline the server will measure their pin against (`resolveDropoff`), so
   * it rides the trip payload. `ensureRouteForTrip` computes it once per trip
   * pre-departure and serves the cache afterwards — the same one-call-per-trip
   * rule the snapshot's preview uses. Best-effort: a trip page with no line is
   * a worse page, never a failed request.
   */
  try {
    const r = await routeGeometry.ensureRouteForTrip(trip);
    if (r?.geometry) {
      trip.path = {
        leg: r.leg,
        geometry: r.geometry,
        distanceKm: r.distanceKm,
        etaMinutes: r.durationMin != null ? Math.max(1, Math.round(r.durationMin)) : null,
      };
    }
  } catch {
    // see above
  }

  return trip;
}

async function getTripByShareToken(shareToken) {
  const group = await prisma.rideGroup.findUnique({
    where: { shareToken },
    include: {
      trip: {
        include: {
          route: true,
          vehicle: true,
          driver: { select: { id: true, name: true, profilePhoto: true } },
          bookings: {
            where: { ...seatOccupyingWhere() },
            select: { seatNumber: true, status: true, seats: true },
          },
        },
      },
    },
  });
  if (!group) throw new NotFoundError('Ride');

  // ── Share token expiration validation ────────────────────────────────
  // RideGroup.expiresAt is set to 2 hours after creation. If it's past expiry,
  // the invite link is dead — return a clear error so the join screen can show
  // a graceful "This invite has expired" message instead of a generic 404.
  if (group.expiresAt < new Date()) {
    throw new AppError('This invite link has expired', 410, 'INVITE_EXPIRED');
  }

  const fare = seatFareData(group.trip);

  // Flatten so the rider's group hub can read `trip.fare` / `trip.totalTripCostPesewas`
  // the same way every other rider screen does — single source of truth.
  group.trip.fare = fare.farePerPersonPesewas;
  group.trip.farePerSeatPesewas = fare.farePerPersonPesewas;
  group.trip.totalTripCostPesewas = fare.totalTripCostPesewas;

  // Same one derivation as getTrip and searchTrips. The invite/join screens
  // were computing `maxSeats - confirmedSeats` locally, which ignores the
  // held-but-unpaid seats the host is holding precisely BECAUSE they shared
  // this link — so the page under-reported occupancy to the people being
  // invited into the van.
  group.trip.occupiedSeats = sumSeats(group.trip.bookings);
  group.trip.availableSeats = Math.max(0, group.trip.maxSeats - group.trip.occupiedSeats);

  /**
   * THE ROAD, NOT A STRAIGHT LINE.
   *
   * BUGFIX ("on the invite page, when i share the link and open it in the
   * browser, the pickup and destination show a straight line and it doesn't
   * follow the road polyline").
   *
   * This returned `route.origin*` / `route.dest*` and nothing else, so the
   * invite page had no geometry and did the only thing two points allow: a
   * dashed line through whatever lay between them — buildings, water, the wrong
   * side of a motorway. Someone deciding whether to join was being shown a
   * route no vehicle can take.
   *
   * The geometry already exists: `route-geometry.service` computes and caches
   * the live leg of every trip, and an unstarted group trip (SCHEDULED /
   * FILLING) has a well-defined one — pickup to dropoff. Nothing asked for it.
   *
   * `getRouteForTrip`, not `peekRouteForTrip`: an invite link is often the FIRST
   * thing to look at this trip, so a peek would miss on a cold cache and hand
   * back the straight line again — the bug itself. This writes through, so
   * every later viewer of the same link is served from cache, which is also
   * most of the "it takes a while to load".
   *
   * Best-effort — a trip whose line cannot be drawn is still joinable, and the
   * page keeps its straight-line fallback for exactly that case.
   */
  const path = await routeGeometry
    .getRouteForTrip(group.trip, group.trip.driver ?? null)
    .catch(() => null);

  return { group, trip: group.trip, fareEstimate: fare, path };
}

/**
 * Who is sitting where on a trip.
 *
 * @param {string} tripId
 * @param {string|null} [viewerUserId] marks the viewer's own seats as `isMine`
 */
async function getSeatMap(tripId, viewerUserId = null) {
  const trip = await prisma.trip.findUnique({
    where: { id: tripId },
    select: { maxSeats: true, confirmedSeats: true, tier: true },
  });
  if (!trip) throw new NotFoundError('Trip');

  const bookings = await prisma.booking.findMany({
    where: { tripId, ...seatOccupyingWhere() },
    select: { seatNumber: true, status: true, userId: true, isOffline: true, guestName: true, isCoveredByLead: true },
  });

  const seats = Array.from({ length: trip.maxSeats }, (_, i) => {
    const booking = bookings.find((b) => b.seatNumber === i + 1);
    if (booking) {
      // SEAT_HELD = payment not yet confirmed — show as "PENDING" so other riders
      // can see it's being considered but it's not permanently blocked.
      // CONFIRMED / COMPLETED / BOARDED = fully taken.
      const displayStatus = booking.status === 'SEAT_HELD' ? 'PENDING' : booking.status;
      return {
        number: i + 1,
        status: displayStatus,
        isOffline: booking?.isOffline || false,
        isMine: !!viewerUserId && booking.userId === viewerUserId,
        // The viewer's OWN unpaid hold — the one seat createBooking releases
        // and re-books for them (see "staleHold" there). The picker treats it
        // as theirs to choose rather than as somebody else's seat on hold;
        // a guest's seat or a cover-all seat is never this.
        isMyHold:
          !!viewerUserId &&
          booking.userId === viewerUserId &&
          booking.status === 'SEAT_HELD' &&
          !booking.guestName &&
          !booking.isCoveredByLead,
      };
    }
    // A SEAT WITH NO BOOKING IS FREE. Nothing else is defensible.
    //
    // This used to fabricate occupancy for unbooked seats — `((hash(tripId) + i)
    // % maxSeats) < confirmedSeats` — inventing a passenger with no booking row
    // behind them. It is the "phantom seat" in "two seats are blocked, one is
    // genuinely the offline passenger the driver added, the other one is not."
    //
    // It also broke booking outright, because the group-hub screen reserves "the
    // first AVAILABLE seat" from this map. Phantoms ate the free seats, the
    // screen fell back to seat 1, seat 1 belonged to the offline rider, and the
    // resulting SeatTakenError surfaced as "could not reserve a seat, the trip
    // may be full" on a trip that was nearly empty.
    return {
      number: i + 1,
      status: 'AVAILABLE',
      isOffline: false,
      isMine: false,
      isMyHold: false,
    };
  });

  // Derived from the rows, not from the counter column: `confirmedSeats` is
  // maintained by several writers and a drifted value must not be able to paint
  // seats that nobody booked.
  const takenCount = seats.filter((s) => s.status !== 'AVAILABLE').length;

  return { seats, maxSeats: trip.maxSeats, confirmedSeats: takenCount };
}

async function getPulseSchedules() {
  const today = new Date();
  const dayOfWeek = today.getDay();

  // daysOfWeek is a JSON-encoded string column (e.g. "[1,2,3,4,5]"), not a
  // native list — Prisma's `has` filter only works on real list fields and
  // throws a validation error on every call. Filter in JS after fetch instead.
  const allActiveSchedules = await prisma.pulseSchedule.findMany({
    where: { isActive: true },
    include: {
      route: true,
      trips: {
        where: {
          departureTime: { gte: today },
          status: { in: ['SCHEDULED', 'FILLING'] },
        },
        orderBy: { departureTime: 'asc' },
        take: 1,
        include: {
          bookings: { where: { ...seatOccupyingWhere() }, select: { id: true, seats: true } },
        },
      },
    },
    orderBy: { departureTime: 'asc' },
  });

  // BUGFIX (B4): admin stores "MON,TUE" but this only read JSON "[1,2]", so
  // every schedule was filtered out. One parser now reads both.
  const { scheduleDays } = require('../../services/pulse-materialiser.service');
  const schedules = allActiveSchedules.filter((s) => scheduleDays(s.daysOfWeek).has(dayOfWeek));

  return schedules.map((s) => ({
    ...s,
    nextTrip: s.trips[0] || null,
    seatsAvailable: s.trips[0] ? Math.max(0, s.maxSeats - sumSeats(s.trips[0].bookings)) : s.maxSeats,
  }));
}

async function searchTrips(query) {
  // BUGFIX: the client (SearchTripsParams / SelectStage.tsx) has only ever sent
  // `destinationLat`/`destinationLng` — this destructured the wrong names
  // (`destLat`/`destLng`), so the proximity filter below was silently a no-op
  // on every real request and this returned EVERY upcoming trip regardless of
  // how far it was from the rider's actual pickup/destination. Accept both
  // names so any other caller using the legacy `destLat/destLng` still works.
  const { destination, originLat, originLng, destinationLat, destinationLng, destLat, destLng, radius = 5, page = 1, limit = 50 } = query;
  const finalDestLat = destinationLat ?? destLat;
  const finalDestLng = destinationLng ?? destLng;

  // PRIVACY FIX: this listed DRIVER_EN_ROUTE and IN_PROGRESS trips, which are
  // by definition already serving a specific rider — including the private
  // one-off trips created when a driver accepts an on-demand request
  // (trip-request.service.js). Every rider's "Suggested for you" therefore
  // showed other people's live rides, and each row carried the driver's real
  // -time coordinates (see `include` below). A trip you cannot book a seat on
  // has no business in a search result: only SCHEDULED/FILLING are joinable.
  //
  // `route.isActive` is the public-listing gate. Driver-created map-pin trips
  // get an ad-hoc route that is active (and so stay listed — that is the
  // group/on-demand product); routes minted for a specific rider's request are
  // created with `isActive: false` precisely so they never surface here.
  //
  // A FILLING TRIP IS STILL BOARDING AFTER ITS PLANNED TIME. `departureTime >=
  // now` for every status hid exactly the trips "Boarding now" exists for: a
  // van waiting at the kerb to fill has outlived its planned minute by
  // definition. Scheduled trips still need a future departure; a filling one
  // stays listed for three hours past it (the lifecycle sweep expires the
  // abandoned ones).
  const now = new Date();
  const where = {
    OR: [
      { status: 'SCHEDULED', departureTime: { gte: now } },
      { status: 'FILLING', departureTime: { gte: new Date(now.getTime() - 3 * 60 * 60 * 1000) } },
    ],
    route: { isActive: true },
  };

  if (destination) {
    // Merge, don't overwrite — reassigning `where.route` here would have
    // dropped the `isActive` public-listing gate set above and put private
    // on-demand routes back into text searches. Postgres `contains` is
    // case-sensitive, so "osu" used to miss "Osu".
    where.route = {
      ...where.route,
      OR: [
        { destinationName: { contains: destination, mode: 'insensitive' } },
        { virtualStops: { some: { name: { contains: destination, mode: 'insensitive' } } } },
      ],
    };
  }

  const pageNum = Math.max(1, Number(page));
  const take = Math.min(Number(limit), 100);
  const skip = (pageNum - 1) * take;
  const hasGeoFilter = originLat && originLng && finalDestLat && finalDestLng;

  const include = {
    route: { include: { virtualStops: { where: { isActive: true }, orderBy: { sequence: 'asc' } } } },
    vehicle: true,
    // The driver's live fix is read HERE for running buses only (to place the
    // bus on its road) and stripped before the response — a public listing
    // must not hand every browsing rider each driver's live GPS.
    driver: { select: { id: true, name: true, profilePhoto: true, currentLat: true, currentLng: true } },
    bookings: {
      where: { ...seatOccupyingWhere() },
      select: { id: true, seatNumber: true, status: true, seats: true, boardRatio: true, alightRatio: true },
    },
  };

  let trips, totalCount;

  if (hasGeoFilter) {
    const oLat = parseFloat(originLat);
    const oLng = parseFloat(originLng);
    const dLat = parseFloat(finalDestLat);
    const dLng = parseFloat(finalDestLng);
    const rad = parseFloat(radius);

    /**
     * ── BUSES ALREADY ON THE ROAD ARE IN THE LIST (client 2026-10-29) ───────
     *
     * "Bus to Shiashie passing your stop in 4 min, 1 seat free." Running public
     * trips join the candidates (fresh only — same abandonment bound the busy
     * filter uses), and every candidate is placed on its own road:
     *   • the rider's pickup and destination must both lie near the route,
     *     IN ORDER (pickup before drop-off — the old check matched either end
     *     in either direction);
     *   • a running bus must not have passed the pickup;
     *   • seats are counted over the rider's stretch, not the whole trip.
     */
    const RUNNING = ['DRIVER_EN_ROUTE', 'ARRIVED_AT_PICKUP', 'IN_PROGRESS'];
    const candidates = await prisma.trip.findMany({
      where: {
        ...where,
        OR: [
          ...where.OR,
          { status: { in: RUNNING }, updatedAt: { gte: new Date(now.getTime() - 6 * 60 * 60 * 1000) } },
        ],
      },
      include,
      orderBy: { departureTime: 'asc' },
      take: 500,
    });

    const { chainFor, placeOnChain, nearestStop } = require('../../utils/route-chain');
    const { freeSeatsOnSpan } = require('../../utils/segment-seats');
    const placed = [];
    for (const trip of candidates) {
      const chain = chainFor(trip.route);
      const a = placeOnChain(chain, oLat, oLng);
      const b = placeOnChain(chain, dLat, dLng);
      if (!a || !b || a.offKm > rad || b.offKm > rad || !(b.ratio > a.ratio)) continue;
      const running = RUNNING.includes(trip.status);
      let busRatio = 0;
      if (running) {
        const bus = placeOnChain(chain, trip.driver?.currentLat, trip.driver?.currentLng);
        if (!bus) continue; // a running bus we cannot place is not offered
        busRatio = bus.ratio;
        if (a.ratio <= busRatio) continue; // it has passed this rider
      }
      const pickupStop = nearestStop(chain, a.ratio);
      const dropoffStop = nearestStop(chain, b.ratio, { after: pickupStop?.ratio ?? -1 });
      trip.riderSpan = { from: a.ratio, to: b.ratio };
      trip.availableSeats = freeSeatsOnSpan(trip.bookings, trip.maxSeats, a.ratio, b.ratio);
      trip.isRunning = running;
      // Yango altpins, seat edition: how far the rider walks to that stop.
      if (pickupStop && Number.isFinite(pickupStop.lat)) {
        pickupStop.walkM = Math.round(haversineKm(oLat, oLng, pickupStop.lat, pickupStop.lng) * 1000);
      }
      trip.suggestedPickupStop = pickupStop;
      trip.suggestedDropoffStop = dropoffStop;
      // Km of road from the bus to the rider's stop, for the ETA below.
      trip.kmToPickup = running ? (a.ratio - busRatio) * a.lengthKm : null;
      trip.walkToPickupKm = Math.round(a.offKm * 100) / 100;
      placed.push(trip);
    }

    /**
     * ETA for running buses only, and only for the page being returned: one
     * cached ETA call each (eta.service falls back to free-flow, never throws).
     */
    placed.sort((x, y) => (x.isRunning === y.isRunning ? 0 : x.isRunning ? -1 : 1) || (x.kmToPickup ?? 0) - (y.kmToPickup ?? 0));
    totalCount = placed.length;
    trips = placed.slice(skip, skip + take);
    const eta = require('../../services/eta.service');
    await Promise.all(trips.filter((t) => t.isRunning).map(async (t) => {
      const pick = t.suggestedPickupStop
        ? t.route.virtualStops.find((s) => s.id === t.suggestedPickupStop.id) ?? { lat: oLat, lng: oLng }
        : { lat: oLat, lng: oLng };
      const r = await eta
        .etaSeconds({ lat: t.driver.currentLat, lng: t.driver.currentLng }, { lat: pick.lat, lng: pick.lng })
        .catch(() => null);
      t.etaToPickupSec = r?.seconds != null ? Math.round(r.seconds) : null;
    }));
    trips.sort((x, y) => (x.isRunning === y.isRunning ? 0 : x.isRunning ? -1 : 1) || (x.etaToPickupSec ?? 1e9) - (y.etaToPickupSec ?? 1e9));

    // Unmet demand for the admin view (client item 9). Fire-and-forget.
    if (placed.length === 0) {
      const d = new Date();
      const hourOfWeek = ((d.getUTCDay() + 6) % 7) * 24 + d.getUTCHours(); // Accra = UTC
      prisma.demandSignal
        .create({ data: { kind: 'SEARCH_EMPTY', originLat: oLat, originLng: oLng, destLat: dLat, destLng: dLng, hourOfWeek, userId: query.userId ?? null } })
        .catch(() => {});
    }
  } else {
    [totalCount, trips] = await Promise.all([
      prisma.trip.count({ where }),
      prisma.trip.findMany({ where, include, orderBy: { departureTime: 'asc' }, skip, take }),
    ]);
  }

  trips.forEach(trip => {
    // Always use maxSeats as the denominator so the listed price matches exactly
    // what a rider is charged when they book — eliminating the home/payment mismatch.
    const fareInfo = seatFareData(trip);
    trip.farePerSeatPesewas = fareInfo.farePerPersonPesewas;
    trip.fare = fareInfo.farePerPersonPesewas; // backwards-compat
    trip.totalTripCostPesewas = fareInfo.totalTripCostPesewas;

    /**
     * THE FIELD THE LISTING FILTERS ON, WHICH THIS ENDPOINT NEVER SENT.
     *
     * BUGFIX — the rider's trip list was ALWAYS EMPTY.
     *
     * `SelectStage` filters `(t.availableSeats ?? 0) >= minSeats` and `minSeats`
     * defaults to 1. This endpoint returned no `availableSeats` at all, so the
     * comparison was `0 >= 1` for every trip and every trip was dropped. Worse,
     * `filtersActive` is `minSeats > 1`, so the UI showed no filter badge
     * either: the rider saw a plainly empty list with nothing to explain it,
     * and searching harder could not fix it.
     *
     * (The `availableSeats` a few lines above is unrelated — that is the fare
     * DENOMINATOR passed into estimateFare, and `maxSeats` is correct there.)
     *
     * `trip.bookings` is filtered to `seatOccupyingWhere()`, so its length is
     * the real occupancy. Same derivation as `getTrip`, so the listing and the
     * detail page can no longer disagree.
     */
    // Seats, not rows: one booking can hold several (Booking.seats).
    const occupied = sumSeats(trip.bookings ?? []);
    trip.occupiedSeats = occupied;
    if (trip.riderSpan) {
      // Free seats over THIS rider's stretch were set above (segment-seats),
      // and the price is the stretch's share of the full-route seat — the same
      // ratio bookSeat charges (it measures the real road; this is the chain).
      const { calculateSegmentFareByRatio } = require('./fare.calculator');
      const ratio = trip.riderSpan.to - trip.riderSpan.from;
      trip.riderFarePesewas = calculateSegmentFareByRatio({ fullFarePerSeatPesewas: fareInfo.farePerPersonPesewas, ratio }).farePerSeatPesewas;
    } else {
      trip.availableSeats = Math.max(0, trip.maxSeats - occupied);
    }
    // Used to place the bus; never sent to a browsing rider.
    if (trip.driver) {
      delete trip.driver.currentLat;
      delete trip.driver.currentLng;
    }
    delete trip.kmToPickup;
  });

  // The driver's rating, for the browse row — same integrity filter as the
  // profile, one grouped query for the page.
  const ratings = await ratingIntegrity.getDriverRatings([...new Set(trips.map((t) => t.driverId).filter(Boolean))]);
  trips.forEach((trip) => {
    const r = ratings.get(trip.driverId);
    if (trip.driver) {
      trip.driver.rating = r?.rating ?? null;
      trip.driver.ratingCount = r?.ratingCount ?? 0;
    }
  });

  return { trips, total: totalCount, page: Number(page), totalPages: Math.ceil(totalCount / take) };
}

async function getActiveTrip(userId) {
  const booking = await prisma.booking.findFirst({
    where: {
      userId,
      status: { in: ['CONFIRMED', 'PAID', 'BOARDED'] },
      trip: {
        status: { in: ['SCHEDULED', 'FILLING', 'DRIVER_EN_ROUTE', 'IN_PROGRESS'] }
      }
    },
    include: {        trip: {
          include: {
            route: { include: { virtualStops: { where: { isActive: true }, orderBy: { sequence: 'asc' } } } },
            vehicle: true,
            driver: { select: { id: true, name: true, profilePhoto: true, currentLat: true, currentLng: true } } // phone excluded — use contact relay
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

  if (!booking) {
    throw new NotFoundError('No active trip found');
  }

  return booking;
}

/**
 * Store (or clear) the ActivityKit push token for the rider's Live Activity
 * on a given trip. Scoped to the rider's own CONFIRMED/PAID/BOARDED booking
 * for that trip — a rider can only register a token for their own booking.
 *
 * `activityId` is the native Activity's local id (from LiveActivity.startActivity
 * on-device); it's stored mainly for debugging/log correlation, the push
 * itself only needs `pushToken`.
 */
async function saveLiveActivityToken(userId, tripId, { pushToken, activityId }) {
  const booking = await prisma.booking.findFirst({
    where: { tripId, userId, status: { in: ['CONFIRMED', 'PAID', 'BOARDED'] } },
    select: { id: true },
  });
  if (!booking) {
    throw new NotFoundError('No active booking found for this trip');
  }

  await prisma.booking.update({
    where: { id: booking.id },
    data: {
      liveActivityPushToken: pushToken || null,
      liveActivityId: activityId || null,
    },
  });

  return { bookingId: booking.id };
}

/** Clear the stored token — called once the activity ends (COMPLETED/CANCELLED/NO_SHOW). */
async function clearLiveActivityToken(bookingId) {
  return prisma.booking.update({
    where: { id: bookingId },
    data: { liveActivityPushToken: null, liveActivityId: null },
  }).catch(() => null); // non-critical — booking may already be gone/reassigned
}

/**
 * Settle a trip, retrying a lost compare-and-swap.
 *
 * The completion reads the trip's version and swaps it inside one
 * transaction; any event that commits in between (a boarding announced a beat
 * late, a link-lost frame) makes the swap fail and the whole transaction roll
 * back — so a driver's "Complete" tap came back as an error on a trip that
 * was perfectly completable. Nothing has committed when it throws, and the
 * function is idempotent on COMPLETED, so running it again is the fix.
 */
async function completeTrip(tripId) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const result = await completeTripOnce(tripId);
      // A referred rider's first completed, paid ride pays both of them. After
      // the commit, never inside it; never able to fail a completion.
      setImmediate(() => {
        prisma.booking
          .findMany({ where: { tripId, status: 'COMPLETED', userId: { not: null } }, select: { userId: true } })
          .then((rows) => require('../../services/referral.service').rewardFirstRides(rows.map((r) => r.userId)))
          .catch((err) => logger.warn(`Referral reward check failed for ${tripId}: ${err.message}`));
      });
      return result;
    } catch (err) {
      if (err?.code !== 'VERSION_CONFLICT' || attempt >= 3) throw err;
      await new Promise((r) => setTimeout(r, 60 * attempt));
    }
  }
}

async function completeTripOnce(tripId) {
  let completionTransition = null; // published after commit, never inside
  let totalSubsidy = 0; // promo top-up credited to the driver — see below
  // Quest inputs, captured inside the tx and spent after commit. See the
  // post-commit block below for why quests no longer run inside it.
  let questDriverId = null;
  let questEarningsPesewas = 0;

  await prisma.$transaction(async (tx) => {
    const trip = await tx.trip.findUnique({
      where: { id: tripId },
      select: { status: true, driverId: true, departureTime: true, version: true, commissionRate: true },
    });
    if (!trip) throw new NotFoundError('Trip');
    // Idempotency guard: if already completed, return early to prevent double wallet credits
    if (trip.status === 'COMPLETED') {
      return tx.trip.findUnique({ where: { id: tripId } });
    }

    const completedAt = new Date();

    // Update trip status through the one guarded write path, in this
    // transaction, so the completion, the booking closures and the driver's
    // earnings settle or fail together.
    completionTransition = await tripState.applyTransitionTx(tx, tripId, 'COMPLETED', {
      actor: tripState.ACTOR.DRIVER,
      actorId: trip.driverId,
      expectedVersion: trip.version,
    });

    /**
     * Close the bookings that were actually RIDDEN — see the identical note in
     * drivers.service.js `arriveTrip`.
     *
     * BUGFIX ("closed the app on the group hub without paying and the driver
     * still saw a paid passenger"). SEAT_HELD was in this list, so an unpaid hold
     * — which the group hub creates the instant it opens — graduated to
     * COMPLETED, i.e. to a passenger who rode, on every receipt and earnings
     * screen. A hold that was never paid for expires and gives its seat back.
     */
    await tx.booking.updateMany({
      where: { tripId, status: { in: ['PENDING', 'SEAT_HELD'] } },
      data: { status: 'EXPIRED', seatNumber: null },
    });

    /**
     * ORDER MATTERS HERE, AND IT WAS WRONG.
     *
     * BUGFIX: A CASH TRIP SETTLED NOTHING AT ALL — no commission, no earnings,
     * no receipt. Measured end to end: a completed cash ride moved the driver's
     * wallet by 0 and left the only ledger row the dev top-up.
     *
     * The sweep to COMPLETED used to run HERE, before the two queries that
     * depend on the statuses it overwrites:
     *
     *   1. the cash auto-settle below asks for `CONFIRMED | PAID | BOARDED` —
     *      every one of which had just become COMPLETED, so it found nothing
     *      and never flipped `paymentStatus` to PAID;
     *   2. `paidBookings` further down asks for `paymentStatus: 'PAID'` — which,
     *      because of (1), was still PENDING. So it was empty too, and with it
     *      went the receipts, the commission, the wallet movement and the
     *      CASH_EARNING row the driver's earnings chart is built from.
     *
     * CASH is the default payment method in this market, and boarding each
     * passenger by hand — the other path that flips `paymentStatus` — is
     * exactly the step the auto-settle block below exists because drivers skip.
     * So this was the ordinary outcome, not an edge case.
     *
     * The sweep now runs AFTER the settle. `paidBookings` already accepts
     * COMPLETED alongside CONFIRMED, so it still sees everything.
     */

    // ── Auto-settle any still-unpaid CASH bookings ───────────────────────
    // Boarding a cash passenger (which flips paymentStatus to PAID and
    // deducts commission) is a manual per-seat driver action — easy to skip.
    // Without this, a completed trip could leave a cash booking's
    // paymentStatus stuck at PENDING forever even though the rider rode and
    // paid the driver directly, making the admin dashboard show a finished,
    // paid trip as permanently "pending" and letting the platform miss the
    // commission entirely.
    const unsettledCash = await tx.booking.findMany({
      where: {
        tripId,
        paymentMethod: 'CASH',
        paymentStatus: { not: 'PAID' },
        // Only real fares settle. Excluding just CANCELLED/NO_SHOW let
        // SEAT_HELD and PENDING holds through, and debited the driver
        // commission on seats nobody ever booked — see the long note on the
        // identical query in drivers.service.js arriveTrip.
        status: { in: ['CONFIRMED', 'PAID', 'BOARDED'] },
      },
      select: { id: true, commissionAmountPesewas: true },
    });
    if (unsettledCash.length > 0) {
      const totalCommissionOwed = unsettledCash.reduce((sum, b) => sum + (b.commissionAmountPesewas || 0), 0);
      await tx.booking.updateMany({
        where: { id: { in: unsettledCash.map((b) => b.id) } },
        data: { paymentStatus: 'PAID' },
      });
      if (totalCommissionOwed > 0) {
        const driverBeforeSettle = await tx.driver.findUnique({ where: { id: trip.driverId }, select: { walletBalancePesewas: true } });
        await tx.driver.update({
          where: { id: trip.driverId },
          data: { walletBalancePesewas: { decrement: totalCommissionOwed } },
        });
        await tx.walletTransaction.create({
          data: {
            driverId: trip.driverId,
            type: 'COMMISSION_DEDUCTION',
            amountPesewas: totalCommissionOwed,
            description: `Cash commission auto-settled at trip completion — ${unsettledCash.length} seat(s) not marked boarded`,
            balanceBeforePesewas: driverBeforeSettle?.walletBalancePesewas ?? 0,
            balanceAfterPesewas: (driverBeforeSettle?.walletBalancePesewas ?? 0) - totalCommissionOwed,
            tripId,
          },
        });
      }
    }

    /**
     * Close the bookings that were actually RIDDEN.
     *
     * Deliberately AFTER the cash auto-settle above — see the long note before
     * it. Holds were expired further up, so what is left here is only real
     * fares.
     */
    await tx.booking.updateMany({
      where: {
        tripId,
        status: { in: ['CONFIRMED', 'BOARDED', 'PAID'] },
      },
      data: { status: 'COMPLETED' },
    });

    // Credit driver wallet: sum fareAmountPesewas from paid+confirmed bookings, minus 15% platform fee
    const paidBookings = await tx.booking.findMany({
      where: {
        tripId,
        status: { in: ['CONFIRMED', 'COMPLETED'] },
        paymentStatus: 'PAID',
      },
      select: {
        id: true, userId: true, fareAmountPesewas: true, commissionAmountPesewas: true, promoSubsidyPesewas: true,
        paymentMethod: true, updatedAt: true,
        paymentTxs: { where: { status: 'SUCCESS' }, select: { createdAt: true }, take: 1, orderBy: { createdAt: 'desc' } },
      },
    });

    let totalNetEarnings = 0;
    // What the driver earned on the trip, cash included. totalNetEarnings is
    // only the wallet credit (cash is kept in hand), so the "you earned" alert
    // and earnings quests read GH₵0.00 on every cash ride (run 45973299381 #36).
    let allNetEarnings = 0;
    let totalCommission = 0;

    if (paidBookings.length > 0) {
      // Per-rider Receipt rows, built in the loop and written in ONE statement.
      // A `create` per booking is a round trip per seat, and a full minibus is
      // fourteen of them inside a transaction that is already latency-bound.
      const receiptRows = [];
      for (const b of paidBookings) {
        // The fallback used a hardcoded 0.15 while the rest of the platform
        // read `PLATFORM_COMMISSION` — so changing the commission rate moved
        // every figure except the one on a receipt whose booking predated the
        // commission column. One knob.
        const commission =
          b.commissionAmountPesewas != null
            ? b.commissionAmountPesewas
            : percentOf(b.fareAmountPesewas, commissionRateFor(trip));
        const driverEarningsPesewas = b.fareAmountPesewas - commission;
        allNetEarnings += driverEarningsPesewas;
        // CASH bookings already had their commission deducted at boarding
        // (or in the auto-settle step above) and the driver keeps the fare
        // cash directly — crediting the wallet with driverEarningsPesewas again
        // here would double-pay them. Still generate their receipt below.
        if (b.paymentMethod !== 'CASH') {
          totalNetEarnings += driverEarningsPesewas;
          totalCommission += commission;
        }

        const receiptNumber = `RCP-${Date.now()}-${b.id.slice(-6).toUpperCase()}`;
        receiptRows.push({
          bookingId: b.id,
          userId: b.userId,
          receiptNumber,
          totalPaidPesewas: b.fareAmountPesewas,
          platformFeePesewas: commission,
          driverEarningsPesewas,
          discountAppliedPesewas: 0,
          paymentMethod: b.paymentMethod ?? 'MOMO',
          paidAt: b.paymentTxs?.[0]?.createdAt ?? b.updatedAt,
        });
      }
      if (receiptRows.length) {
        // `skipDuplicates` guards the unique receiptNumber against a retry of a
        // completion whose transaction rolled back after this point.
        await tx.receipt.createMany({ data: receiptRows, skipDuplicates: true });
      }

      if (totalNetEarnings > 0) {
        // Credit driver wallet — the balance is a scalar on Driver. Before/after
        // come from the post-increment value (under our row lock), so the ledger
        // still chains when another wallet movement lands concurrently.
        const { walletBalancePesewas: after } = await tx.driver.update({
          where: { id: trip.driverId },
          data: { walletBalancePesewas: { increment: totalNetEarnings } },
          select: { walletBalancePesewas: true },
        });
        await tx.walletTransaction.create({
          data: {
            driverId: trip.driverId,
            type: 'TRIP_EARNING',
            amountPesewas: totalNetEarnings,
            description: `Trip earnings — ${paidBookings.length} paid seat(s)`,
            balanceBeforePesewas: after - totalNetEarnings,
            balanceAfterPesewas: after,
            tripId,
          },
        });
      }

      /**
       * THE PLATFORM'S SHARE OF A PROMO, PAID TO THE DRIVER.
       *
       * A discount bigger than a seat's commission is carried on the booking
       * (`promoSubsidyPesewas`, see applyPromoCode). Cash or online, the driver
       * collected or was credited the DISCOUNTED fare — this tops them back up
       * so no promo ever comes out of a driver's pocket.
       */
      totalSubsidy = paidBookings.reduce((n, b) => n + (b.promoSubsidyPesewas || 0), 0);
      if (totalSubsidy > 0) {
        const { walletBalancePesewas: after } = await tx.driver.update({
          where: { id: trip.driverId },
          data: { walletBalancePesewas: { increment: totalSubsidy } },
          select: { walletBalancePesewas: true },
        });
        await tx.walletTransaction.create({
          data: {
            driverId: trip.driverId,
            type: 'PROMO_SUBSIDY',
            amountPesewas: totalSubsidy,
            description: 'Promo discount covered by EyeGo',
            balanceBeforePesewas: after - totalSubsidy,
            balanceAfterPesewas: after,
            tripId,
          },
        });
      }

      // Cash fares: reporting-only ledger row, no wallet movement.
      // The loop above deliberately EXCLUDES cash from totalNetEarnings (the
      // driver was handed the money and commission was already debited), but the
      // driver app's earnings chart and the /earnings summary are built from
      // wallet transactions — so with no row at all, a cash trip was invisible
      // there and the chart stayed blank. `balanceBeforePesewas === balanceAfterPesewas` makes
      // it explicit that this moves nothing; see EARNING_TYPES in
      // drivers.service.js for which reports opt into it.
      const cashEarningsTotal = paidBookings
        .filter((b) => b.paymentMethod === 'CASH')
        .reduce((sum, b) => sum + (b.fareAmountPesewas - (b.commissionAmountPesewas ?? 0)), 0);
      if (cashEarningsTotal > 0) {
        const balanceNow = (await tx.driver.findUnique({
          where: { id: trip.driverId }, select: { walletBalancePesewas: true },
        }))?.walletBalancePesewas ?? 0;
        await tx.walletTransaction.create({
          data: {
            driverId: trip.driverId,
            type: 'CASH_EARNING',
            amountPesewas: cashEarningsTotal,
            description: 'Cash fare, after commission',
            balanceBeforePesewas: balanceNow,
            balanceAfterPesewas: balanceNow,
            tripId,
          },
        });
      }

      // Generate DriverReceipt for this trip
      const driverReceiptNumber = `DRP-${Date.now()}-${tripId.slice(-6).toUpperCase()}`;
      await tx.driverReceipt.create({
        data: {
          driverId: trip.driverId,
          tripId,
          receiptNumber: driverReceiptNumber,
          totalEarningsPesewas: totalNetEarnings,
          commissionDeductedPesewas: totalCommission,
          periodStart: trip.departureTime,
          periodEnd: completedAt,
          status: 'PAID',
          paidAt: completedAt,
        },
      });
    }

    questDriverId = trip.driverId ?? null;
    questEarningsPesewas = allNetEarnings + totalSubsidy;
  }, {
    /**
     * THE SETTLEMENT DOES NOT FIT IN PRISMA'S DEFAULT 20 SECONDS.
     *
     * Completing a trip is ~18 sequential round trips: the transition, the
     * booking sweeps, the cash auto-settle, a receipt per rider, the wallet
     * movement, its ledger row and the driver receipt. Every one is a network
     * hop, and this system's database is not local to its API — the production
     * pair measures ~280 ms per query, which puts a one-passenger completion at
     * five seconds and a full minibus far past twenty.
     *
     * It fitted before only because it was doing nothing: the status sweep ran
     * ahead of the queries that depended on it, so `unsettledCash` and
     * `paidBookings` were both always empty and the whole second half of this
     * transaction was skipped. Fixing that (see the long note above) is what
     * made the real cost visible. The quest round trips were moved out for
     * exactly this reason once already — see the note below.
     *
     * Raised rather than split: completion and payment must settle or fail
     * together, so there is no honest place to cut this in half.
     */
    timeout: 60_000,
    maxWait: 10_000,
  });

  // ── Quest progress: RIDES_COUNT and EARNINGS ─────────────────────────────
  // POST-COMMIT — see the same note in drivers.service.arriveTrip. Inside the
  // transaction its serial round trips were charged against the interactive
  // transaction budget and expired the whole completion.
  if (questDriverId) {
    setImmediate(async () => {
      const { incrementProgress } = require('../quests/quests.service');
      try {
        await incrementProgress(questDriverId, 'RIDES_COUNT', 1);
        if (questEarningsPesewas > 0) {
          await incrementProgress(questDriverId, 'EARNINGS', questEarningsPesewas);
        }
      } catch (err) {
        logger.warn(`Quest progress for driver ${questDriverId} failed: ${err.message}`);
      }
    });
  }

  // Post-commit fan-out on the one channel. Both apps get the same versioned
  // COMPLETED event; neither has to infer it from a push notification or a
  // refetch, which is how they used to end up disagreeing about whether the
  // ride was over.
  //
  // The rider's "you have arrived" push and the GraphQL TRIP_STATUS publish are
  // trip-notify's, fired by this transition. They were ALSO sent from here — a
  // second push per rider, whose copy claimed "You saved GH₵<the fare> vs a
  // private ride" — and a second subscription event.
  tripState.publishCommitted(completionTransition);

  return { tripId, totalEarningsPesewas: questEarningsPesewas };
}

/**
 * The rider's receipt for a trip — ALL of it.
 *
 * `Receipt` is per-BOOKING, and one rider routinely has several bookings on one
 * trip: their own seat plus a seat per guest, or every seat on the vehicle when
 * they chose "I'm paying for everyone". This used `findFirst` and returned an
 * arbitrary one of them, so the receipt for a 12-seat cover-all purchase showed
 * a single seat's fare — the tail of "the trip complete page says the gross fare
 * was 1 seat at 8 cedis when the ride was 36 paid".
 *
 * Now every receipt the rider holds for this trip is summed into one figure, and
 * `seatCount` says how many seats it covers so the breakdown can be honest about
 * what the number is. Identity fields (driver, vehicle, route) come from the
 * newest receipt — they are the same trip on every row.
 */
async function getTripReceipt(tripId, userId) {
  const receipts = await prisma.receipt.findMany({
    where: {
      booking: { tripId, userId },
    },
    orderBy: { createdAt: 'desc' },
    include: {
      booking: {
        include: {
          trip: {
            include: {
              route: { select: { originName: true, destinationName: true } },
              driver: { select: { name: true, phone: true } },
              vehicle: { select: { make: true, model: true, plateNumber: true } },
            },
          },
        },
      },
    },
  });
  if (receipts.length === 0) throw new NotFoundError('Receipt not found for this trip');

  const receipt = receipts[0];
  const sum = (pick) => receipts.reduce((total, r) => total + (pick(r) || 0), 0);

  const trip = receipt.booking.trip;
  return {
    receiptNumber: receipt.receiptNumber,
    farePesewas: sum((r) => r.totalPaidPesewas),
    platformFeePesewas: sum((r) => r.platformFeePesewas),
    driverEarningsPesewas: sum((r) => r.driverEarningsPesewas),
    discountAppliedPesewas: sum((r) => r.discountAppliedPesewas),
    /** How many seats the total above covers — 1 for a normal ride, N for cover-all. */
    seatCount: receipts.length,
    /** Only meaningful when seatCount === 1; kept for older clients. */
    farePerSeatPesewas: Math.round(sum((r) => r.totalPaidPesewas) / receipts.length),
    paymentMethod: receipt.paymentMethod,
    paidAt: receipt.paidAt,
    seatNumber: receipt.booking.seatNumber,
    /** Every seat this rider paid for, so a breakdown can list them. */
    seatNumbers: receipts.map((r) => r.booking.seatNumber).filter((n) => n != null),
    /**
     * A hailed ride has no Route row, so reading `trip.route.originName` alone
     * left both of these `undefined` on every on-demand receipt — the one line
     * a receipt exists to state. Same routeless shape as getTrip and
     * getTrackingData: fall back to the addresses the trip itself carries.
     */
    origin: trip.route?.originName ?? trip.pickupAddress ?? null,
    destination: trip.route?.destinationName ?? trip.dropoffAddress ?? null,
    departureTime: trip.departureTime,
    driver: trip.driver
      ? { name: trip.driver.name, phone: trip.driver.phone, vehicle: trip.vehicle }
      : null,
  };
}

async function driverNoShow(tripId, reportingUserId) {
  // Collect push data outside the transaction so we can fire after commit
  let refundedTokens = [];
  let unpaidTokens = [];
  let tripRouteLabel = 'your trip';
  let cancelTransition = null;

  const result = await prisma.$transaction(async (tx) => {
    const trip = await tx.trip.findUnique({
      where: { id: tripId },
      include: {
        /**
         * EVERY SEAT THAT IS STILL A SEAT — not just the CONFIRMED ones.
         *
         * BUGFIX (the missing refunds). `status: 'CONFIRMED'` and the refund
         * test `paymentStatus === 'PAID'` describe different columns, and the
         * rows that most need refunding fail the first one: a booking whose
         * card or MoMo payment has settled is moved to status PAID, not left at
         * CONFIRMED. So the loop below iterated a list that could not contain a
         * paid booking, and the driver-no-show refund had never once been
         * written. Cash riders were missed too, in the other direction: their
         * booking is PENDING, so they were not even notified.
         */
        bookings: {
          where: { status: { in: ['PENDING', 'SEAT_HELD', 'CONFIRMED', 'PAID', 'BOARDED'] } },
          include: { user: { select: { fcmToken: true } } },
        },
        route: { select: { originName: true, destinationName: true } },
      },
    });
    if (!trip) throw new NotFoundError('Trip');
    if (trip.driverId !== reportingUserId) {
      throw new ForbiddenError('You are not the driver assigned to this trip');
    }
    /**
     * A NO-SHOW IS SOMETHING THAT HAPPENS *BEFORE* THE RIDE.
     *
     * BUGFIX ("guard the no-show button properly so a driver can't pick a rider
     * up and then no-show en route").
     *
     * Once a passenger is in the car the ride HAPPENED, and calling it a
     * no-show would cancel their booking, refund them, and hand the driver an
     * unpaid trip they actually drove — or, read the other way, let a driver
     * carry someone and then erase the record of it. IN_PROGRESS is refused by
     * name so the driver is told which thing they are doing wrong rather than
     * being given a generic state error.
     *
     * DRIVER_ASSIGNED and ARRIVED_AT_PICKUP are added because they were missing:
     * a dispatched trip sits at one or the other for its entire pre-ride life,
     * so the action the driver could see was refused by the server for most of
     * the window in which it is the right action.
     */
    if (trip.status === 'IN_PROGRESS') {
      throw new AppError(
        'This ride is already under way — you picked the rider up. Use Cancel Trip if you cannot finish it.',
        400,
        'RIDE_ALREADY_STARTED',
      );
    }
    const NO_SHOW_ALLOWED = [
      'SCHEDULED', 'FILLING', 'CONFIRMED',
      'DRIVER_ASSIGNED', 'DRIVER_EN_ROUTE', 'ARRIVED_AT_PICKUP',
    ];
    if (!NO_SHOW_ALLOWED.includes(trip.status)) {
      throw new AppError('Trip cannot be marked as driver no-show in current state', 400);
    }
    // Nobody can fail to show at a pickup the driver has not reached, and the
    // rider gets the same grace as riderNoShow (run 48542700642 #18).
    if (['DRIVER_ASSIGNED', 'DRIVER_EN_ROUTE'].includes(trip.status)) {
      throw new AppError('Reach the pickup first. No-show is available once you have waited there.', 409, 'NO_SHOW_TOO_EARLY');
    }
    if (trip.status === 'ARRIVED_AT_PICKUP' && trip.arrivedAt) {
      const graceMin = require('../../config/settings').get('NO_SHOW_GRACE_MINUTES') ?? 3;
      const waitUntil = new Date(new Date(trip.arrivedAt).getTime() + graceMin * 60_000);
      if (Date.now() < waitUntil.getTime()) {
        const err = new AppError(`Give them until ${graceMin} minutes after you reached the pickup.`, 409, 'NO_SHOW_TOO_EARLY');
        err.details = { waitUntil: waitUntil.toISOString() };
        throw err;
      }
    }

    /**
     * TWO DIFFERENT THINGS TO SAY, BECAUSE TWO DIFFERENT THINGS HAPPENED.
     *
     * A rider who paid by MoMo or card has money with us and is owed it back;
     * a cash rider never paid anything and telling them about a refund would be
     * a lie that generates a support ticket. Same cancellation, same fault,
     * different sentence.
     */
    const wasPrepaid = (b) =>
      b.paymentStatus === 'PAID' && ['MOMO', 'CARD', 'WALLET'].includes(b.paymentMethod);
    refundedTokens = trip.bookings.filter(wasPrepaid).map((b) => b.user?.fcmToken).filter(Boolean);
    unpaidTokens = trip.bookings.filter((b) => !wasPrepaid(b)).map((b) => b.user?.fcmToken).filter(Boolean);
    if (trip.route?.originName && trip.route?.destinationName) {
      tripRouteLabel = `${trip.route.originName} → ${trip.route.destinationName}`;
    }

    // Cancel the trip
    cancelTransition = await tripState.applyTransitionTx(tx, tripId, 'CANCELLED', {
      actor: tripState.ACTOR.DRIVER,
      actorId: trip.driverId,
      payload: { reason: 'DRIVER_NO_SHOW' },
      data: { cancelledBy: tripState.ACTOR.DRIVER, cancellationReason: 'DRIVER_NO_SHOW' },
    });

    /**
     * Cancel the seats AND RELEASE THE SEAT NUMBERS.
     *
     * `seatNumber: null` is not cosmetic — `Booking` carries
     * `@@unique([tripId, seatNumber])`, so a cancelled row that keeps seat 3
     * makes seat 3 unbookable for the life of the trip. The same omission is
     * documented in `riderNoShow` below; this was the third exit from a booking
     * that still had it.
     */
    await tx.booking.updateMany({
      where: { tripId, status: { in: ['PENDING', 'SEAT_HELD', 'CONFIRMED', 'PAID', 'BOARDED'] } },
      data: { status: 'CANCELLED', seatNumber: null },
    });

    // The refund itself happens in the CANCELLED transition above (trip-state
    // refunds paid seats on every undriven ending). This loop used to write a
    // "REFUNDED" record and move no money at all — while the push below told
    // the rider they had been refunded in full.

    logger.info('Driver no-show recorded', {
      tripId, reportingUserId, refunded: refundedTokens.length, unpaid: unpaidTokens.length,
    });
    return {
      tripId,
      refundedCount: trip.bookings.filter(
        (b) => b.paymentStatus === 'PAID' && ['MOMO', 'CARD', 'WALLET'].includes(b.paymentMethod),
      ).length,
    };
  });

  // Notify affected riders — non-blocking, must not fail the response.
  // Prepaid riders are told about their money; cash riders are told the plain
  // fact, because there is no refund to promise them.
  if (refundedTokens.length > 0) {
    pushService
      .sendMulticastPush(
        refundedTokens,
        'Your driver cancelled',
        `${tripRouteLabel} will not run. You have been refunded in full — it can take a few minutes to appear.`,
        { type: 'TRIP_CANCELLED', tripId, refunded: 'true' },
      )
      .catch(() => {});
  }
  if (unpaidTokens.length > 0) {
    pushService
      .sendMulticastPush(
        unpaidTokens,
        'Your driver cancelled',
        `${tripRouteLabel} will not run, and you have not been charged. Book again to find another driver.`,
        { type: 'TRIP_CANCELLED', tripId, refunded: 'false' },
      )
      .catch(() => {});
  }

  // Notify GraphQL subscribers of trip cancellation
  pubSub.publish(`TRIP_STATUS:${tripId}`, {
    tripId,
    status: 'CANCELLED',
    driverLat: null,
    driverLng: null,
    updatedAt: new Date().toISOString(),
  });

  tripState.publishCommitted(cancelTransition);
  return result;
}

/**
 * THE PASSENGER WHO IS MARKED ABSENT HAS TO BE TOLD THEY WERE.
 *
 * BUGFIX, found by the E2E harness — nothing static could see it, because the
 * code that was missing is code that was never written.
 *
 * This function marked the booking NO_SHOW, released the seat, decremented the
 * counter, wrote a log line and returned. That is everything EXCEPT telling the
 * one person it happened to. Their seat is gone, their booking is dead, and
 * their app is still sitting on "your driver is arriving" — with nothing on any
 * channel that will ever move it off that screen.
 *
 * Its sibling `driverNoShow` does not have this bug, and the reason is
 * instructive: that one CANCELS THE TRIP, so it goes through
 * `applyTransitionTx` and the whole trip-event machinery announces it for free.
 * A rider no-show does not cancel the trip — the bus drives on with everybody
 * else aboard — so it never touched that machinery and therefore announced
 * nothing. The notification was a side effect of a transition, and this is the
 * one path with no transition to have it.
 *
 * `recordEvent` is the right carrier, and it is the same one `announceBoarding`
 * uses for the mirror-image fact: it bumps the trip version, writes a replayable
 * `TripEvent`, and publishes the FULL snapshot — inside which is
 * `myBooking.status`. So a rider watching the screen sees it immediately and one
 * whose phone was asleep gets it on replay.
 */
/**
 * "The bus is at this stop" (Phase A, item 6). Stamps `stopArrivedAt` on the
 * named passengers who are still waiting, so the no-show grace has a start and
 * the rider is told to come out. Idempotent: an already-stamped row keeps its
 * first time (the grace must not restart on a second tap).
 */
async function markStopArrived(tripId, bookingIds, reportingUserId) {
  const ids = Array.isArray(bookingIds) ? bookingIds.filter((x) => typeof x === 'string').slice(0, 50) : [];
  if (ids.length === 0) throw new AppError('Name the passengers at this stop.', 400, 'NO_BOOKINGS');
  const trip = await prisma.trip.findUnique({ where: { id: tripId }, select: { id: true, driverId: true } });
  if (!trip) throw new NotFoundError('Trip');
  if (trip.driverId !== reportingUserId) throw new ForbiddenError('You are not the driver assigned to this trip');
  const now = new Date();
  const { count } = await prisma.booking.updateMany({
    where: { id: { in: ids }, tripId, stopArrivedAt: null, status: { in: ['CONFIRMED', 'SEAT_HELD', 'PAID'] } },
    data: { stopArrivedAt: now },
  });
  const graceMin = require('../../config/settings').get('NO_SHOW_GRACE_MINUTES') ?? 3;
  // Tell each waiting passenger; one owner for notifications.
  require('../../services/trip-notify.service')
    .notifyBusAtStop?.(tripId, ids)
    ?.catch?.(() => {});
  return { stamped: count, noShowAllowedAt: new Date(now.getTime() + graceMin * 60_000) };
}

async function riderNoShow(tripId, bookingId, reportingUserId) {
  const result = await prisma.$transaction(async (tx) => {
    const trip = await tx.trip.findUnique({ where: { id: tripId }, select: { id: true, driverId: true, commissionRate: true, arrivedAt: true } });
    if (!trip) throw new NotFoundError('Trip');
    if (trip.driverId !== reportingUserId) {
      throw new ForbiddenError('You are not the driver assigned to this trip');
    }

    const booking = await tx.booking.findUnique({ where: { id: bookingId } });
    if (!booking) throw new NotFoundError('Booking');
    if (booking.tripId !== tripId) throw new AppError('Booking does not belong to this trip', 400);
    if (!['CONFIRMED', 'SEAT_HELD'].includes(booking.status)) {
      throw new AppError('Booking is not in a confirmable state', 400);
    }

    /**
     * THE GRACE (client 2026-10-29, item 6; D6 = 3 min). "Be at the stop on
     * time" cuts both ways: the bus must have actually reached the passenger
     * before they can be written off. The clock starts at the driver's
     * "at this stop" (stopArrivedAt), or — for a passenger boarding at the
     * trip's own start — the trip's pickup arrival. A mid-route passenger has
     * no other honest start, so without the stamp the no-show is refused.
     */
    const graceMin = require('../../config/settings').get('NO_SHOW_GRACE_MINUTES') ?? 3;
    const midRoute = (booking.boardRatio ?? 0) > 0;
    const startedAt = booking.stopArrivedAt ?? (midRoute ? null : trip.arrivedAt);
    if (midRoute && !startedAt) {
      throw new AppError('Mark the bus at this passenger’s stop first.', 409, 'NO_SHOW_TOO_EARLY');
    }
    if (startedAt) {
      const waitUntil = new Date(new Date(startedAt).getTime() + graceMin * 60_000);
      if (Date.now() < waitUntil.getTime()) {
        const err = new AppError(`Give them until ${graceMin} minutes after you reached the stop.`, 409, 'NO_SHOW_TOO_EARLY');
        err.details = { waitUntil: waitUntil.toISOString() };
        throw err;
      }
    }

    /**
     * Mark no-show — no refund — and RELEASE THE SEAT NUMBER.
     *
     * `seatNumber: null` is not cosmetic. `Booking` carries
     * `@@unique([tripId, seatNumber])`, so a NO_SHOW row that keeps seat 3
     * makes seat 3 unbookable for the life of the trip: the next rider to pick
     * it fails on the unique constraint, which surfaces as an opaque error on a
     * seat the map is (now correctly) drawing as free.
     *
     * `cancelBooking` already did this; the two other exits from a booking —
     * here and in cancellation.service — did not, which is why the seat came
     * back in the counts but not in reality.
     */
    // Conditional: a double tap paid the driver the no-show fee twice, and a
    // rider cancel landing at the same moment was refunded AND kept as a fee.
    const claimed = await tx.booking.updateMany({
      where: { id: bookingId, status: { in: ['CONFIRMED', 'SEAT_HELD'] } },
      data: { status: 'NO_SHOW', seatNumber: null },
    });
    if (claimed.count === 0) {
      throw new AppError('This passenger is no longer waiting — they boarded or cancelled.', 409, 'BOOKING_CHANGED');
    }
    // Payment state as of the claim (the payment confirm locks this row).
    booking.paymentStatus = (await tx.booking.findUnique({ where: { id: bookingId }, select: { paymentStatus: true } })).paymentStatus;

    /**
     * Release the seat — but only if it was ever counted.
     *
     * BUGFIX. `confirmedSeats` is incremented ONLY when payment settles
     * (payments.service.js) or when the driver adds a cash passenger
     * (drivers.service.js). `bookSeat` does not increment it. This decrement
     * was unconditional while the guard above deliberately admits SEAT_HELD
     * bookings — which are, by definition, unpaid and therefore never counted.
     * Marking one of those a no-show subtracted a seat that had never been
     * added.
     *
     * The consequence runs the WRONG WAY. `availableSeats` is
     * `Math.max(0, maxSeats - confirmedSeats)`, so a negative counter produces
     * `maxSeats + n` — the trip advertises more seats than the vehicle has, and
     * the clamp only protects the harmless direction. It also skews
     * `orderBy: { confirmedSeats: 'desc' }` in the dispatch pool and the
     * MIN_OCCUPANCY_TO_DEPART check.
     *
     * Guarded exactly the way cancellation.service.js already guards its own
     * decrement, so the two agree on what they are counting.
     */
    if (booking.paymentStatus === 'PAID') {
      // `updateMany` with a `gt: 0` filter is the floor: the decrement simply
      // does not apply when there is nothing to subtract. `update` would have
      // taken the counter negative, which is the state that oversells a
      // vehicle. Defence in depth behind the PAID guard above.
      await tx.trip.updateMany({
        where: { id: tripId, confirmedSeats: { gt: 0 } },
        data: { confirmedSeats: { decrement: 1 } },
      });
    }

    // The no-show seat's fare is kept (no refund): the driver's, less commission.
    if (booking.paymentStatus === 'PAID') {
      await require('../cancellation/cancellation.service').payDriverCancellationFee(
        tx, trip, booking.fareAmountPesewas, 'No-show fee — a passenger didn’t turn up',
      );
    }

    logger.info('Rider no-show recorded', { tripId, bookingId });
    return { bookingId, userId: booking.userId, seatNumber: booking.seatNumber };
  });

  /**
   * After the commit, never inside it.
   *
   * Both of these are announcements about a fact that is already true. Doing
   * them in the transaction would let a dead FCM token or a disconnected socket
   * roll back a no-show the driver has already acted on — and the driver is
   * standing at the kerb about to depart.
   */
  tripState
    .recordEvent(tripId, 'PASSENGER_NO_SHOW', {
      actor: tripState.ACTOR.DRIVER,
      actorId: reportingUserId,
      payload: { bookingId, seatNumber: result.seatNumber ?? null },
    })
    .catch((err) => logger.warn(`Rider no-show event failed for ${tripId}: ${err.message}`))
    /**
     * Nobody left to carry? End the trip NOW (run 48542700642 #13). A private
     * ride's only passenger no-showing left the trip at ARRIVED_AT_PICKUP: the
     * driver stuck on an empty trip with a "Start the ride" button, the rider
     * still told "Your driver is here", until a later sweep cancelled it as
     * "driver cancelled". reconcileTrip is a no-op while anyone is still live.
     */
    .then(() => require('../../services/trip-reconcile.service').reconcileTrip(tripId, { reason: 'RIDER_NO_SHOW' }));

  // The stretch is for sale again right now (Phase A) — tell riders waiting
  // further down this bus's road instead of waiting for the next sweep.
  require('../../services/trip-notify.service')
    .notifySeatPassing(tripId)
    .catch((err) => logger.debug(`[trips] seat-passing after no-show failed: ${err?.message ?? err}`));

  (async () => {
    if (!result.userId) return;
    const user = await prisma.user.findUnique({
      where: { id: result.userId },
      select: { fcmToken: true },
    });
    if (!user?.fcmToken) return;
    // Positional, like every other caller — `sendPush(token, title, body, data)`.
    await pushService.sendPush(
      user.fcmToken,
      'Your driver marked you as a no-show',
      // No refund promised: a rider no-show is explicitly NOT refunded (see the
      // transaction above), and telling them otherwise buys a support ticket.
      'They could not find you at the pickup and have released your seat.',
      { type: 'RIDER_NO_SHOW', tripId, bookingId },
    );
  })().catch((err) => logger.warn(`Rider no-show push failed for ${bookingId}: ${err.message}`));

  return { bookingId: result.bookingId };
}

// Group/on-demand pivot: riders no longer pick a fixed Route — they give a
// pickup point + free-text (or map-picked) destination, same as the on-demand
// request flow. ScheduledRideIntent.routeId is still a required FK (DB schema
// kept internal-only per the pivot), so we transparently create an ad-hoc,
// non-searchable Route row here — mirroring trip-request.service's
// acceptTripRequest — instead of asking the rider to select one.
async function scheduleTrip(userId, { destination, scheduledAt, seatCount = 1, pickupLat, pickupLng, destLat, destLng, pickupName }) {
  const departureTime = new Date(scheduledAt);
  if (isNaN(departureTime.getTime())) throw new AppError('Invalid scheduledAt date', 400);
  if (departureTime <= new Date()) throw new AppError('Scheduled time must be in the future', 400);

  // Cap how far out a rider can schedule — nothing processes intents indefinitely into the future.
  const maxAheadMs = 30 * 24 * 60 * 60 * 1000; // 30 days
  if (departureTime.getTime() - Date.now() > maxAheadMs) {
    throw new AppError('Trips can only be scheduled up to 30 days in advance', 400, 'SCHEDULE_TOO_FAR_OUT');
  }

  if (pickupLat == null || pickupLng == null) {
    throw new AppError('A pickup location is required to schedule a ride', 400, 'MISSING_PICKUP_COORDS');
  }

  let resolvedDestLat = destLat;
  let resolvedDestLng = destLng;
  if (resolvedDestLat == null || resolvedDestLng == null) {
    const mapboxService = require('../../services/mapbox.service');
    const geo = await mapboxService.forwardGeocode(destination).catch(() => null)
      ?? await mapboxService.nominatimForwardGeocode(destination).catch(() => null);
    if (geo) { resolvedDestLat = geo.lat; resolvedDestLng = geo.lng; }
  }
  if (resolvedDestLat == null || resolvedDestLng == null) {
    throw new AppError(
      `Could not determine a location for "${destination}". Please pick a destination on the map and try again.`,
      400,
      'MISSING_DEST_COORDS',
    );
  }

  // Check user doesn't already have a pending scheduled-ride intent in the same
  // time window (±30 min). Each intent now owns its own ad-hoc route, so this can
  // no longer be scoped by routeId — scope by rider + time instead.
  const windowStart = new Date(departureTime.getTime() - 30 * 60 * 1000);
  const windowEnd   = new Date(departureTime.getTime() + 30 * 60 * 1000);
  // One at a time per rider: the duplicate check and the create were two steps,
  // so a double tap scheduled the same ride twice. Route + intent are one write,
  // so a failed intent no longer leaves an orphaned route behind.
  return singleFlight(`schedule:${userId}`, async () => {
    const existingIntent = await prisma.scheduledRideIntent.findFirst({
      where: { userId, status: 'PENDING', scheduledAt: { gte: windowStart, lte: windowEnd } },
    });
    if (existingIntent) {
      throw new AppError('You already have a scheduled ride around that time', 409, 'DUPLICATE_SCHEDULE');
    }

    const distanceKm = Math.max(haversineKm(pickupLat, pickupLng, resolvedDestLat, resolvedDestLng), 1);
    return prisma.$transaction(async (tx) => {
      const route = await tx.route.create({
        data: {
          name: `Scheduled: ${destination}`.slice(0, 120),
          originName: (pickupName || 'Pickup location').slice(0, 120),
          destinationName: destination,
          originLat: pickupLat, originLng: pickupLng,
          destLat: resolvedDestLat, destLng: resolvedDestLng,
          distanceKm,
          isActive: false, // ad-hoc route for this scheduled intent only, not publicly searchable
        },
      });

      return tx.scheduledRideIntent.create({
        data: {
          userId,
          routeId: route.id,
          scheduledAt: departureTime,
          seatCount,
          status: 'PENDING',
        },
      });
    });
  });
}

/**
 * List the calling rider's scheduled ride intents (upcoming + past), newest scheduledAt first.
 */
async function getScheduledRides(userId) {
  const intents = await prisma.scheduledRideIntent.findMany({
    where: { userId },
    // Coordinates travel with the names so the rider's card can fall back to a
    // rounded lat/lng rather than the word "Unknown" for an ad-hoc route that
    // never had anything to name it. See placeLabel() in the activity screen.
    include: {
      route: {
        select: {
          originName: true, destinationName: true, distanceKm: true,
          originLat: true, originLng: true, destLat: true, destLng: true,
        },
      },
    },
    orderBy: { scheduledAt: 'desc' },
    take: 50,
  });

  // The list screen only had a route name + seat count to show — once an intent is MATCHED
  // there's a real Trip (driver, vehicle, fare) behind it that was never surfaced, so the card
  // looked identical (and detail-less) whether it was still pending or already confirmed.
  const matchedTripIds = intents.map((i) => i.matchedTripId).filter(Boolean);
  const ridesOf = await intentRides(intents);
  const matchedTrips = matchedTripIds.length
    ? await prisma.trip.findMany({
        where: { id: { in: matchedTripIds } },
        select: {
          id: true,
          tier: true,
          maxSeats: true,
          baseFarePesewas: true,
          perKmRatePesewas: true,
          // The fee half of the lock. Omitting these does not fail — it silently
          // falls back to the live setting, which is the bug the pin exists to end.
          bookingFeeRate: true,
          platformFeePesewas: true,
          commissionRate: true,
          corridorSeatPricePesewas: true,
          surgeMultiplier: true,
          doorstepPickup: true,
          heavyLoad: true,
          route: { select: { distanceKm: true } },
          driver: {
            select: {
              name: true,
              vehicles: { where: { isActive: true }, select: { make: true, model: true, plateNumber: true }, take: 1 },
            },
          },
        },
      })
    : [];
  const tripById = new Map(matchedTrips.map((t) => {
    const fare = seatFareData(t);
    const vehicle = t.driver?.vehicles?.[0];
    return [t.id, {
      tier: t.tier,
      farePerSeatPesewas: fare.farePerPersonPesewas,
      driverName: t.driver?.name ?? null,
      vehicleLabel: vehicle ? `${vehicle.make} ${vehicle.model} · ${vehicle.plateNumber}` : null,
    }];
  }));

  return intents.map((intent) => ({
    ...intent,
    status: settledIntentStatus(intent, ridesOf(intent)),
    matchedTrip: intent.matchedTripId ? tripById.get(intent.matchedTripId) ?? null : null,
  }));
}

/**
 * For each intent, the ride it became: its trip's status and whether the rider
 * still holds a seat on it (see utils/scheduled-intent). Two queries for any
 * number of intents. Returns a lookup `intent → { tripStatus, riderOn } | null`.
 */
async function intentRides(intents) {
  const tripIds = [...new Set(intents.map((i) => i.matchedTripId).filter(Boolean))];
  if (!tripIds.length) return () => null;
  const [trips, seats] = await Promise.all([
    prisma.trip.findMany({ where: { id: { in: tripIds } }, select: { id: true, status: true } }),
    prisma.booking.findMany({
      where: { tripId: { in: tripIds }, userId: { in: [...new Set(intents.map((i) => i.userId))] }, ...seatOccupyingWhere() },
      select: { tripId: true, userId: true },
    }),
  ]);
  const statusOf = new Map(trips.map((t) => [t.id, t.status]));
  const on = new Set(seats.map((b) => `${b.tripId}|${b.userId}`));
  return (intent) => (statusOf.has(intent.matchedTripId)
    ? { tripStatus: statusOf.get(intent.matchedTripId), riderOn: on.has(`${intent.matchedTripId}|${intent.userId}`) }
    : null);
}

/**
 * Write the settled status back for intents whose time has passed, so the
 * admin counts and anything else reading the column agree with the rider's
 * screen. The read path above never depends on this having run.
 */
async function settlePastIntents(now) {
  const open = await prisma.scheduledRideIntent.findMany({
    where: { status: { in: LIVE_INTENT_STATUSES }, scheduledAt: { lt: now } },
    select: { id: true, userId: true, status: true, scheduledAt: true, matchedTripId: true },
    take: 500,
  });
  const ridesOf = await intentRides(open);
  for (const intent of open) {
    const next = settledIntentStatus(intent, ridesOf(intent), now.getTime());
    // PENDING → EXPIRED stays with the sweep below: it tells the rider.
    if (next === intent.status || (intent.status === 'PENDING' && !intent.matchedTripId)) continue;
    await prisma.scheduledRideIntent.updateMany({ where: { id: intent.id, status: intent.status }, data: { status: next } });
  }
}

/**
 * Cancel a rider's own pending scheduled-ride intent.
 */
async function cancelScheduledRide(userId, intentId) {
  const intent = await prisma.scheduledRideIntent.findUnique({ where: { id: intentId } });
  if (!intent) throw new NotFoundError('ScheduledRideIntent');
  if (intent.userId !== userId) throw new ForbiddenError();
  // DISPATCHED (handed off to live on-demand dispatch, no driver matched yet)
  // is still a live, cancellable intent — only MATCHED/CANCELLED/EXPIRED are
  // terminal. Previously only PENDING was accepted, so a rider whose intent
  // had already been dispatched (the common case once processScheduledRideIntents
  // runs) got a hard 400 on the one action the list screen offers them.
  if (intent.status !== 'PENDING' && intent.status !== 'DISPATCHED') {
    throw new AppError('This scheduled ride can no longer be cancelled', 400, 'INVALID_STATUS');
  }
  return prisma.scheduledRideIntent.update({ where: { id: intentId }, data: { status: 'CANCELLED' } });
}

/**
 * Periodic worker (called from server.js on an interval): processes ScheduledRideIntent
 * rows whose scheduledAt has arrived or is imminent. For each PENDING intent:
 *   1. Try to seat the rider on an existing Trip for the same route within a ±30 min window.
 *   2. If no Trip exists, hand it off to the same live on-demand dispatch used by
 *      "Request a Trip" so nearby drivers get notified close to the actual pickup time,
 *      instead of silently doing nothing (the previous behavior).
 * Intents whose scheduledAt has passed by more than 1 hour with no match are marked EXPIRED.
 */
class TripFull extends Error {}

async function processScheduledRideIntents() {
  const now = new Date();
  await settlePastIntents(now).catch((err) => logger.warn('Scheduled intent settle failed (non-blocking):', err.message));
  const lookAheadMs = 15 * 60 * 1000; // start trying to match 15 min before departure
  const dispatchHorizon = new Date(now.getTime() + lookAheadMs);

  const dueIntents = await prisma.scheduledRideIntent.findMany({
    where: { status: 'PENDING', scheduledAt: { lte: dispatchHorizon } },
    include: { route: true },
  });

  for (const intent of dueIntents) {
    try {
      const staleMs = now.getTime() - intent.scheduledAt.getTime();
      if (staleMs > 60 * 60 * 1000) {
        // Over an hour past its scheduled time with nobody having matched it — give up.
        // Only reachable when the sweeper missed the window (API down), so the rider
        // would otherwise just find their ride gone. No money moves: an intent holds none.
        const expired = await prisma.scheduledRideIntent.updateMany({ where: { id: intent.id, status: 'PENDING' }, data: { status: 'EXPIRED' } });
        if (expired.count === 0) continue; // another instance got there first
        const rider = await prisma.user.findUnique({ where: { id: intent.userId }, select: { fcmToken: true } });
        if (rider?.fcmToken) {
          await pushService.sendPush(
            rider.fcmToken,
            'Scheduled ride not arranged',
            `We couldn't arrange your scheduled ${intent.route?.destinationName ?? ''} trip. Book again whenever you're ready.`.replace('  ', ' '),
            { type: 'SCHEDULE_EXPIRED', intentId: intent.id },
          ).catch(() => {});
        }
        continue;
      }

      const windowStart = new Date(intent.scheduledAt.getTime() - 30 * 60 * 1000);
      const windowEnd = new Date(intent.scheduledAt.getTime() + 30 * 60 * 1000);

      const candidateTrip = await prisma.trip.findFirst({
        where: {
          routeId: intent.routeId,
          status: { in: ['SCHEDULED', 'FILLING'] },
          departureTime: { gte: windowStart, lte: windowEnd },
        },
        orderBy: { confirmedSeats: 'desc' }, // prefer filling up an already-popular trip
      });

      /**
       * A SEAT THE RIDER ACTUALLY HAS — ONE ROW PER SEAT, COMMITTED, NUMBERED.
       *
       * BUGFIX. This created ONE unpaid `SEAT_HELD` row (no seat number, no
       * `seats`, no `holdExpiresAt`) for the whole party and bumped the PAYMENT
       * counter `confirmedSeats` by the party size. Nobody is at a checkout for a
       * scheduled ride, so the seat-hold sweep cancelled that row ~15 min later —
       * after the rider had been pushed "Scheduled ride confirmed" — and the
       * counter was never given back, so the trip advertised fewer seats forever.
       *
       * Now it is what a cash checkout produces (confirmPayment): CONFIRMED,
       * paymentStatus PENDING (cash on boarding), one numbered row per seat, and
       * `confirmedSeats` moved by the same count that path moves it. Capacity is
       * read off the seats actually free, not the payment counter.
       */
      const matched = candidateTrip
        ? await prisma.$transaction(async (tx) => {
            // Claim the intent first. Every API instance runs this sweep; two
            // that both read it PENDING both seated the rider — the second, once
            // the first had committed, on different free seats.
            const claim = await tx.scheduledRideIntent.updateMany({
              where: { id: intent.id, status: 'PENDING' },
              data: { status: 'MATCHED', matchedTripId: candidateTrip.id },
            });
            if (claim.count === 0) return 'TAKEN';
            const taken = new Set(
              (await tx.booking.findMany({
                where: { tripId: candidateTrip.id, ...seatOccupyingWhere(), seatNumber: { not: null } },
                select: { seatNumber: true },
              })).map((b) => b.seatNumber),
            );
            const free = [];
            for (let n = 1; n <= candidateTrip.maxSeats && free.length < intent.seatCount; n += 1) if (!taken.has(n)) free.push(n);
            if (free.length < intent.seatCount) throw new TripFull(); // roll the claim back; live dispatch below

            const fare = seatFareData({ ...candidateTrip, route: intent.route });
            for (const seatNumber of free) {
              await tx.booking.create({
                data: {
                  tripId: candidateTrip.id,
                  userId: intent.userId,
                  seatNumber,
                  fareAmountPesewas: fare.farePerPersonPesewas,
                  commissionAmountPesewas: fare.commissionPerSeatPesewas,
                  paymentMethod: 'CASH',
                  paymentStatus: 'PENDING',
                  status: 'CONFIRMED',
                },
              });
            }
            await tx.trip.update({
              where: { id: candidateTrip.id },
              data: { confirmedSeats: { increment: free.length } },
            });
            return true;
          }).catch((err) => { if (err instanceof TripFull) return false; throw err; })
        : false;

      if (matched === 'TAKEN') continue;
      if (matched) {

        const rider = await prisma.user.findUnique({ where: { id: intent.userId }, select: { fcmToken: true } });
        if (rider?.fcmToken) {
          await pushService.sendPush(
            rider.fcmToken,
            'Scheduled ride confirmed',
            `A seat has been booked for your ${intent.route.destinationName} trip.`,
            { type: 'SCHEDULE_MATCHED', tripId: candidateTrip.id },
          ).catch(() => {});
        }

        // ── Ahead-of-time driver reminder ────────────────────────────
        // Tell the matched trip's driver a scheduled rider is joining, with the
        // departure time + pickup location, so they know to be there. Delivered
        // both as a live socket event (trip:scheduled_reminder) and FCM, since
        // the reminder may fire while the app is backgrounded.
        try {
          const driver = await prisma.driver.findUnique({
            where: { id: candidateTrip.driverId },
            select: { fcmToken: true },
          });
          const reminderPayload = {
            tripId: candidateTrip.id,
            kind: 'SCHEDULED',
            routeOrigin: intent.route.originName,
            routeDestination: intent.route.destinationName,
            departureTime: candidateTrip.departureTime?.toISOString?.() ?? null,
            seatCount: intent.seatCount,
            pickupLat: intent.route.originLat,
            pickupLng: intent.route.originLng,
          };
          try {
            const io = require('../../app').get('io');
            if (io) io.of('/driver').to(`driver:${candidateTrip.driverId}`).emit('trip:scheduled_reminder', reminderPayload);
          } catch (_) { /* socket layer optional */ }
          if (driver?.fcmToken) {
            await pushService.sendPush(
              driver.fcmToken,
              'Scheduled rider joining',
              `A rider joins your ${intent.route.destinationName} trip. Pickup at ${intent.route.originName}.`,
              { type: 'SCHEDULED_REMINDER', tripId: candidateTrip.id },
            ).catch(() => {});
          }
        } catch (remErr) {
          logger.warn('Scheduled-ride driver reminder failed (non-blocking):', remErr.message);
        }
        logger.info('Scheduled ride matched to existing trip', { intentId: intent.id, tripId: candidateTrip.id });
      } else {
        /**
         * NO BUS TO SEAT THEM ON — BOOK A CAR THROUGH THE LIVE DISPATCH.
         *
         * BUGFIX. This handed the ride to `trip-request.service`, the retired
         * dispatch engine: neither app creates or accepts TripRequests any more
         * (the driver's offer board lists cascade trips only, and nothing calls
         * /driver/trip-requests/:id/accept), so every scheduled ride without a
         * matching bus went to a queue no driver could see and was never
         * picked up — while the intent read DISPATCHED.
         *
         * Now it is an ordinary on-demand request (signed quote → requestRide →
         * dispatch cascade), keyed on the intent so a retried tick cannot book
         * twice, and only from DISPATCH_LEAD_MS before pickup so the driver is
         * not waiting (and the waiting fee is not running) a quarter-hour early.
         */
        const DISPATCH_LEAD_MS = 8 * 60 * 1000;
        if (intent.scheduledAt.getTime() - now.getTime() > DISPATCH_LEAD_MS) continue;
        const r = intent.route;
        const quote = await require('../../services/fare-quote.service').createQuote({
          userId: intent.userId,
          tier: 'ECO',
          pickupLat: r.originLat, pickupLng: r.originLng,
          dropoffLat: r.destLat, dropoffLng: r.destLng,
          seatCount: intent.seatCount,
        });
        const ride = await require('../rides/rides.service').requestRide(intent.userId, {
          quoteId: quote.quoteId,
          pickupLat: r.originLat, pickupLng: r.originLng, pickupAddress: r.originName,
          dropoffLat: r.destLat, dropoffLng: r.destLng, dropoffAddress: r.destinationName,
          seatCount: intent.seatCount,
          paymentMethod: 'CASH',
          idempotencyKey: `scheduled-intent:${intent.id}`,
          // Their own booking, made in advance — not a double-tap to guard against.
          allowConcurrent: true,
        });
        await prisma.scheduledRideIntent.update({ where: { id: intent.id }, data: { matchedTripId: ride.tripId } });
        const rider = await prisma.user.findUnique({ where: { id: intent.userId }, select: { fcmToken: true } });
        pushService
          .sendPush(rider?.fcmToken, 'Finding your driver', `Your scheduled ride to ${r.destinationName} is being matched with a driver now.`, {
            type: 'SCHEDULE_MATCHED', tripId: ride.tripId,
          })
          .catch(() => {});
        // Mark as handed off so this worker doesn't keep re-dispatching it every
        // tick. This is NOT the same as EXPIRED — the intent is still actively
        // trying to find a driver via live dispatch, just via a different
        // mechanism now. Reusing EXPIRED here made every just-scheduled ride
        // that didn't immediately match an existing trip (the common case)
        // look identical to one that had genuinely timed out with no match —
        // the rider's scheduled-rides list showed nothing BUT "expired" rows.
        await prisma.scheduledRideIntent.update({ where: { id: intent.id }, data: { status: 'DISPATCHED' } });
        logger.info('Scheduled ride handed off to live dispatch (no matching trip)', { intentId: intent.id });
      }
    } catch (err) {
      logger.warn('Failed to process scheduled ride intent (non-blocking):', { intentId: intent.id, error: err.message });
    }
  }

  return { processed: dueIntents.length };
}

/**
 * Preview the deviation surcharge (if any) for a group-hub joiner picking their
 * own pickup point instead of the trip's main pickup — lets the rider see the
 * extra cost before committing to book at that spot.
 */
async function estimateDeviationSurcharge(tripId, lat, lng) {
  const trip = await prisma.trip.findUnique({
    where: { id: tripId },
    select: {
      perKmRatePesewas: true,
      pickupLat: true, pickupLng: true, dropoffLat: true, dropoffLng: true,
      route: { select: { originLat: true, originLng: true, destLat: true, destLng: true } },
    },
  });
  if (!trip) throw new NotFoundError('Trip');

  // An on-demand trip has no Route row, and its endpoints live on the Trip
  // itself. Reading `trip.route.originLat` blind threw a 500 the moment the
  // invite screen priced a joiner's own pickup on one.
  const fromLat = trip.route ? trip.route.originLat : trip.pickupLat;
  const fromLng = trip.route ? trip.route.originLng : trip.pickupLng;
  const toLat = trip.route ? trip.route.destLat : trip.dropoffLat;
  const toLng = trip.route ? trip.route.destLng : trip.dropoffLng;
  if ([fromLat, fromLng, toLat, toLng].some((n) => typeof n !== 'number')) {
    // Nothing to measure a detour against. Say so rather than answering with a
    // surcharge derived from NaN, which would reach the rider as "GH₵ NaN".
    throw new AppError(
      'This trip has no pickup or destination coordinates yet, so a detour cannot be priced.',
      409,
      'TRIP_ROUTE_MISSING',
    );
  }

  const { detourKm, calculateDeviationSurcharge } = require('./fare.calculator');
  const extraKm = detourKm({
    fromLat, fromLng,
    viaLat: lat, viaLng: lng,
    toLat, toLng,
  });
  const surcharge = calculateDeviationSurcharge({ extraKm, perKmRatePesewas: trip.perKmRatePesewas });
  return { extraKm: Math.round(extraKm * 100) / 100, surcharge };
}

async function getTrackingData(shortId) {
  const trip = await prisma.trip.findUnique({
    where: { shortId },
    include: {
      route: { select: { id: true, name: true, originName: true, destinationName: true, originLat: true, originLng: true, destLat: true, destLng: true } },
      driver: { select: { id: true, name: true, profilePhoto: true, currentLat: true, currentLng: true, currentHeading: true } },
      vehicle: { select: { make: true, model: true, plateNumber: true, tier: true } },
    },
  });
  if (!trip) throw new NotFoundError('Trip');

  /**
   * AN ON-DEMAND RIDE HAS NO ROUTE ROW — GIVE THE PAGE ONE ANYWAY.
   *
   * `public/tracking/index.html` reads `data.route.originName`,
   * `data.route.destLng` and so on, and nothing else: the header, the two
   * address rows, the pickup/destination markers and the map's own bounds are
   * all derived from it. An on-demand trip is created with `routeId: null`
   * (rides.service.requestRide), so a rider who shared the ride they were
   * actually on — the primary product — sent their contact a page with a blank
   * header, no addresses and no pins.
   *
   * Synthesised HERE rather than fixed in the HTML so the shape the page
   * consumes has exactly one definition, and so the ended-trip branch below
   * keeps its privacy rule for free: it copies the names out of this object and
   * drops the coordinates, whichever kind of trip produced it.
   */
  const trackedRoute = trip.route ?? (
    trip.pickupLat != null || trip.dropoffLat != null
      ? {
        id: null,
        name: null,
        originName: trip.pickupAddress || 'Pickup',
        destinationName: trip.dropoffAddress || 'Destination',
        originLat: trip.pickupLat,
        originLng: trip.pickupLng,
        destLat: trip.dropoffLat,
        destLng: trip.dropoffLng,
      }
      : null
  );

  /**
   * A SHARE LINK DIES WITH THE TRIP.
   *
   * This endpoint is unauthenticated by design — that is the whole point of
   * "share my ride with my sister". But it was not lifecycle-gated, so once the
   * ride ended the link kept answering with the driver's CURRENT coordinates,
   * their photo, and their plate number. Whoever held the link — the trusted
   * contact, anyone they forwarded it to, anyone who found it in a chat
   * backup — had a permanent live tracker on that driver, for every trip they
   * drove afterwards.
   *
   * After a terminal status the page gets enough to render "this trip has
   * ended" and nothing else. No position, no vehicle, no photo.
   */
  if (!tripState.isLive(trip.status)) {
    return {
      tripId: trip.id,
      shortId: trip.shortId,
      status: trip.status,
      tier: trip.tier,
      departureTime: trip.departureTime,
      arrivedAt: trip.arrivedAt,
      // Names only. The public page needs them to say what journey this was;
      // the coordinates would place a stranger at someone's front door.
      route: trackedRoute
        ? {
            id: trackedRoute.id,
            name: trackedRoute.name,
            originName: trackedRoute.originName,
            destinationName: trackedRoute.destinationName,
          }
        : null,
      path: null,
      driver: null,
      vehicle: null,
      ended: true,
    };
  }

  /**
   * THE ROAD LINE AND THE REAL ETA.
   *
   * This payload used to carry neither, and the public page did the only two
   * things it could with what it had: it drew a two-point LineString between
   * origin and destination — a line straight through buildings, reported as
   * "the route is giving me a straight line, not following the road" — and it
   * counted down to `departureTime`, which is a completely different quantity
   * from the driver's ETA. That is the "64 mins on the web, 16 mins in the
   * apps" discrepancy: not a miscalculation, two different clocks.
   *
   * Both now come from `route-geometry`, the same service the apps read, so
   * the shared link cannot disagree with the app that produced it. `peek` —
   * not `get` — because this endpoint is unauthenticated and polled: it serves
   * whatever the trip's own traffic has already computed and never issues a
   * billable Directions call of its own.
   */
  let path = null;
  try {
    const cached = await routeGeometry.peekRouteForTrip(trip);
    if (cached) {
      path = {
        leg: cached.leg,
        geometry: cached.geometry,
        distanceKm: cached.distanceKm,
        etaMinutes: cached.durationMin != null ? Math.max(1, Math.round(cached.durationMin)) : null,
      };
    }
  } catch {
    // A missing line is a cosmetic loss; never fail the page over it.
  }

  return {
    tripId: trip.id,
    shortId: trip.shortId,
    status: trip.status,
    tier: trip.tier,
    departureTime: trip.departureTime,
    arrivedAt: trip.arrivedAt,
    route: trackedRoute,
    /**
     * The live leg: road geometry plus the ETA in minutes.
     * `leg` is 'toPickup' while the driver is fetching the rider and
     * 'toDropoff' once they are aboard — the page labels itself from it, so it
     * cannot claim "arriving at destination" while the driver is still coming.
     */
    path,
    driver: trip.driver ? {
      name: trip.driver.name,
      profilePhoto: trip.driver.profilePhoto,
      lat: trip.driver.currentLat,
      lng: trip.driver.currentLng,
      heading: trip.driver.currentHeading,
    } : null,
    vehicle: trip.vehicle,
    confirmedSeats: trip.confirmedSeats,
    maxSeats: trip.maxSeats,
  };
}

/**
 * Available drivers near a point, as bare id + position.
 *
 * Reuses the one availability rule (services/driver-availability.js) so the pins
 * a rider sees match the drivers dispatch would actually offer to — showing a
 * busy driver as an available car is worse than showing nothing.
 *
 * Positions are the drivers' last reported DB coordinates, rounded to ~11 m.
 * That is precise enough to place a car on the right street and coarse enough
 * that the endpoint cannot be used to follow an individual driver around.
 */
async function getNearbyAvailableDrivers({ lat, lng, radiusKm = 6 }) {
  const drivers = await prisma.driver.findMany({
    where: {
      ...availableDriverWhere(),
      currentLat: { not: null },
      currentLng: { not: null },
    },
    select: {
      id: true,
      currentLat: true,
      currentLng: true,
      // The car class, so the ride picker can say how far the nearest car of
      // EACH tier is ("Comfort · 4 min away") instead of one ETA for all.
      vehicles: { where: { isActive: true }, select: { tier: true }, take: 1 },
    },
    take: 60,
  });

  const rows = drivers
    .map((d) => ({
      id: d.id,
      latitude: Math.round(d.currentLat * 1e4) / 1e4,
      longitude: Math.round(d.currentLng * 1e4) / 1e4,
      distanceKm: haversineKm(lat, lng, d.currentLat, d.currentLng),
      tier: d.vehicles?.[0]?.tier ?? null,
    }))
    .filter((d) => Number.isFinite(d.distanceKm) && d.distanceKm <= radiusKm)
    .sort((a, b) => a.distanceKm - b.distanceKm)
    .slice(0, 20)
    // Distance from the asker's own pickup, to 0.1 km — no finer than the
    // already-coarsened position, and nothing that identifies the driver.
    .map(({ id, latitude, longitude, distanceKm, tier }) => ({
      id, latitude, longitude, tier, distanceKm: Math.round(distanceKm * 10) / 10,
    }));

  // Road ETA for the nearest car of each class, from the matrix dispatch ranks
  // by. The ride card's straight-line guess said "4 min away" for a 12-min,
  // 4.8 km pickup (run 47210393943 #1). One per tier keeps it to a few lookups.
  const nearestPerTier = [...new Map([...rows].reverse().map((d) => [d.tier, d])).values()];
  const etas = await require('../../services/eta.service')
    .etaMatrix({ lat, lng }, nearestPerTier.map((d) => ({ driverId: d.id, lat: d.latitude, lng: d.longitude })))
    .catch(() => null);
  return rows.map((d) => {
    const sec = etas?.get(d.id)?.seconds;
    return Number.isFinite(sec) ? { ...d, etaSeconds: Math.round(sec) } : d;
  });
}

// ── "Notify me" alerts ──────────────────────────────────────────────────────
const TRIP_ALERT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_OPEN_TRIP_ALERTS = 5;

/** A rider asks to hear when a shared trip to `destName` opens (24 h, one-shot). */
async function createTripAlert(userId, body = {}) {
  const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
  const destLat = num(body.destinationLat ?? body.destLat);
  const destLng = num(body.destinationLng ?? body.destLng);
  const destName = String(body.destinationName ?? body.destName ?? '').trim();
  if (!Number.isFinite(destLat) || !Number.isFinite(destLng) || !destName) {
    throw new AppError('Choose where you want to go', 400, 'VALIDATION_ERROR');
  }
  const originLat = num(body.originLat);
  const originLng = num(body.originLng);
  const now = new Date();

  const open = await prisma.tripAlert.findMany({
    where: { userId, notifiedAt: null, expiresAt: { gt: now } },
    select: { id: true, destLat: true, destLng: true },
  });
  // The same place twice is a refresh, not a second alert.
  const same = open.find((a) => haversineKm(a.destLat, a.destLng, destLat, destLng) < 0.5);
  if (same) {
    return prisma.tripAlert.update({ where: { id: same.id }, data: { expiresAt: new Date(now.getTime() + TRIP_ALERT_TTL_MS), destName } });
  }
  if (open.length >= MAX_OPEN_TRIP_ALERTS) {
    throw new AppError(`You can watch up to ${MAX_OPEN_TRIP_ALERTS} places at a time. Remove one first.`, 409, 'TOO_MANY_ALERTS');
  }
  return prisma.tripAlert.create({
    data: {
      userId,
      destName,
      destLat,
      destLng,
      originLat: Number.isFinite(originLat) ? originLat : null,
      originLng: Number.isFinite(originLng) ? originLng : null,
      expiresAt: new Date(now.getTime() + TRIP_ALERT_TTL_MS),
    },
  });
}

async function listTripAlerts(userId) {
  return prisma.tripAlert.findMany({
    where: { userId, notifiedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: 'desc' },
  });
}

async function deleteTripAlert(userId, id) {
  const { count } = await prisma.tripAlert.deleteMany({ where: { id, userId } });
  if (count === 0) throw new NotFoundError('Alert');
  return { deleted: true };
}

module.exports = { createTripAlert, listTripAlerts, deleteTripAlert, getNearbyAvailableDrivers, createTrip, getTrip, getTripByShareToken, getSeatMap, getPulseSchedules, searchTrips, getActiveTrip, completeTrip, getTripReceipt, driverNoShow, riderNoShow, markStopArrived, scheduleTrip, getTrackingData, getScheduledRides, cancelScheduledRide, processScheduledRideIntents, saveLiveActivityToken, clearLiveActivityToken, estimateDeviationSurcharge };
