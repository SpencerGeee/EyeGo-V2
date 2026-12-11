'use strict';

const prisma = require('../../config/database');
const env = require('../../config/env');
const { calculateFare, calculateSegmentFare, calculateSegmentFareByRatio, detourKm, calculateDeviationSurcharge, pinnedRatesFor, commissionRateFor, seatFareData } = require('../trips/fare.calculator');
const { SeatTakenError, NotFoundError, AppError, ForbiddenError } = require('../../utils/errors');
const tripState = require('../../services/trip-state.service');
const { seatOccupyingWhere, SEAT_RELEASING_STATUSES, sumSeats, riderCannotCancel } = require('../../utils/booking-status');
const routeGeometry = require('../../services/route-geometry.service');
const reconcile = require('../../services/trip-reconcile.service');
const boardingPin = require('../../services/boarding-pin.service');
const { percentOf, sum, formatGhs, assertPesewas } = require('../../utils/money');
// Invite links follow the origin the API is being reached at, not the baked-in
// APP_URL — see utils/publicUrl.js.
const { inviteUrl } = require('../../utils/publicUrl');
const logger = require('../../utils/logger');
const { singleFlight } = require('../../utils/single-flight');
const { v4: uuidv4 } = require('uuid');
const crypto = require('crypto');

// Read per booking: a module-level constant froze the boot value, so after an
// admin change the hold the server stamped and the countdown /config/public
// told the app disagreed.
const settings = () => require('../../config/settings');
const seatHoldMs = () => (settings().get('SEAT_HOLD_DURATION_MINUTES') ?? env.SEAT_HOLD_DURATION_MINUTES) * 60 * 1000;
const { freeSeatsOnSpan, isJoinableSpan } = require('../../utils/segment-seats');
const { busRatioFor, routeLengthM } = require('../../services/trip-position.service');

// Map the rider-facing method to a value we persist on the booking.
// MoMo defaults to the MTN provider key Paystack expects; the rider can still
// pay with another network at the prompt. CASH/WALLET/CARD are stored verbatim.
const VALID_PAYMENT_METHODS = ['MOMO', 'CARD', 'CASH', 'WALLET', 'MOMO_MTN', 'MOMO_TELECEL', 'MOMO_AIRTELTIGO'];
function normalizePaymentMethod(method) {
  if (!method) return 'MOMO_MTN';
  if (method === 'MOMO') return 'MOMO_MTN';
  if (!VALID_PAYMENT_METHODS.includes(method)) return 'MOMO_MTN';
  return method;
}

// Deviation surcharge (own pickup point) + heavy-cargo surcharge, applied on top
// of an already-computed per-person base fare (which may itself already be an
// en-route-boarding-discounted fare). Shared by bookSeat and the two post-booking
// update endpoints so there is exactly one place that combines these add-ons —
// applying them independently in multiple spots is what let the old client-only
// "heavy cargo" toggle drift out of sync with the actual charge.
/**
 * The heavy-cargo surcharge for one booking, in one place.
 *
 * `Booking.heavyCargo` is a boolean; the money it means is env-driven. Deriving
 * it in more than one spot is how the group hub ended up showing a total that
 * did not contain a surcharge the booking row had already been charged.
 */
function cargoSurchargeFor(booking) {
  // The live knob, like fare.calculator — env is only its boot default. Reading env
  // here charged a different surcharge from the one the fare quoted after an edit.
  return booking?.heavyCargo ? (require('../../config/settings').get('HEAVY_LOAD_SURCHARGE_PESEWAS') ?? env.HEAVY_LOAD_SURCHARGE_PESEWAS) : 0;
}

function applyFareAddons(baseFarePerPerson, { trip, pickupLat, pickupLng, heavyCargo }) {
  let deviationSurchargePesewas = 0;
  if (pickupLat != null && pickupLng != null && Number.isFinite(pickupLat) && Number.isFinite(pickupLng) && trip.route) {
    const extraKm = detourKm({
      fromLat: trip.route.originLat, fromLng: trip.route.originLng,
      viaLat: pickupLat, viaLng: pickupLng,
      toLat: trip.route.destLat, toLng: trip.route.destLng,
    });
    deviationSurchargePesewas = calculateDeviationSurcharge({ extraKm, perKmRatePesewas: trip.perKmRatePesewas });
  }
  const cargoSurcharge = cargoSurchargeFor({ heavyCargo });
  // All three terms are already whole pesewas, so the sum is exact — no
  // rounding step, and therefore no place for a rounding disagreement.
  const fareAmountPesewas = sum(baseFarePerPerson, deviationSurchargePesewas, cargoSurcharge);
  const commissionAmountPesewas = percentOf(fareAmountPesewas, commissionRateFor(trip));
  return { fareAmountPesewas, commissionAmountPesewas, deviationSurchargePesewas, cargoSurcharge };
}

/**
 * Recompute a SEAT_HELD booking's fare after the rider changes their pickup point
 * and/or heavy-cargo flag post-booking (the booking is created immediately when the
 * invite screen mounts, before the rider has had any chance to set either). Whichever
 * add-on isn't passed in this call is preserved from the booking's current value —
 * so setting pickup doesn't silently clear a previously-set cargo flag or vice versa.
 * Runs the read-check-write as one atomic unit so a concurrent cancel/expiry between
 * the read and the write can't leave a CANCELLED booking with a freshly-written fare.
 */
async function recomputeBookingAddons(bookingId, userId, { pickupLat, pickupLng, pickupAddress, heavyCargo } = {}) {
  return prisma.$transaction(
    async (tx) => {
      const booking = await tx.booking.findUnique({
        where: { id: bookingId },
        include: { trip: { include: { route: true } } },
      });
      if (!booking) throw new NotFoundError('Booking');
      if (booking.userId !== userId) throw new ForbiddenError();
      // PENDING is pre-payment too — a cash booking sits there until the seat
      // is held. Excluding it meant toggling Heavy cargo on the group hub for a
      // cash ride answered "this booking is already confirmed", which is both
      // wrong and unactionable.
      if (booking.status !== 'SEAT_HELD' && booking.status !== 'PENDING') {
        throw new AppError('This booking is already confirmed and can no longer be changed', 400, 'BOOKING_LOCKED');
      }

      const trip = booking.trip;
      // Ad-hoc trips created by the group/on-demand pivot reuse the Route model
      // as a throwaway row, and a trip whose Route was never created (or was
      // cleaned up) reaches here with `route: null`. Reading `.distanceKm` off
      // that threw a TypeError, which surfaced to the rider as an opaque 500 on
      // an otherwise valid pickup change.
      if (!trip.route) {
        throw new AppError(
          'This trip has no route information yet, so pickup changes are unavailable.',
          409,
          'TRIP_ROUTE_MISSING',
        );
      }
      const baseFareData = seatFareData(trip);
      // Preserve any existing en-route-boarding discount ratio this booking already had.
      const baseFarePerPerson = booking.enRouteRatio != null
        ? Math.round(baseFareData.farePerPersonPesewas * booking.enRouteRatio)
        : baseFareData.farePerPersonPesewas;

      const finalPickupLat = pickupLat !== undefined ? pickupLat : booking.pickupLat;
      const finalPickupLng = pickupLng !== undefined ? pickupLng : booking.pickupLng;
      const finalPickupAddress = pickupAddress !== undefined ? pickupAddress : booking.pickupAddress;
      const finalHeavyCargo = heavyCargo !== undefined ? heavyCargo : booking.heavyCargo;

      const addons = applyFareAddons(baseFarePerPerson, {
        trip, pickupLat: finalPickupLat, pickupLng: finalPickupLng, heavyCargo: finalHeavyCargo,
      });

      const result = await tx.booking.updateMany({
        where: { id: bookingId, status: { in: ['SEAT_HELD', 'PENDING'] } },
        data: {
          pickupLat: finalPickupLat ?? null,
          pickupLng: finalPickupLng ?? null,
          pickupAddress: finalPickupAddress ?? null,
          heavyCargo: !!finalHeavyCargo,
          deviationSurchargePesewas: addons.deviationSurchargePesewas,
          fareAmountPesewas: addons.fareAmountPesewas,
          commissionAmountPesewas: addons.commissionAmountPesewas,
        },
      });
      if (result.count === 0) {
        throw new AppError('This booking is already confirmed and can no longer be changed', 400, 'BOOKING_LOCKED');
      }
      return tx.booking.findUnique({ where: { id: bookingId } });
    },
    // 20 s = the app-wide default (config/database.js). A stricter 10 s here 500ed
    // bookings whenever the DB was slow for a moment — a refusal the rider cannot act on.
    { isolationLevel: 'Serializable', maxWait: 5000, timeout: 20000 },
  ).then(async (updated) => {
    /**
     * TELL THE DRIVER. "I updated the pickup point on the group hub but it
     * never updates on the driver app, so everything seems as though it's the
     * same."
     *
     * It was: this wrote the new coordinates to the row and announced nothing.
     * The driver's app has no reason to re-read a booking it already has, so
     * it went on drawing — and driving to — the old point. A pickup the
     * passenger has moved and the driver cannot see is the one kind of stale
     * data on this screen that wastes somebody's fuel.
     *
     * The snapshot already carries each booking's own pickup (TRIP_INCLUDE
     * selects pickupLat/Lng/Address), so publishing the event is the whole fix
     * — there is nothing extra for the client to fetch.
     */
    if (updated?.tripId) {
      await tripState
        .recordEvent(updated.tripId, 'BOOKING_UPDATED', {
          actor: tripState.ACTOR.RIDER,
          payload: {
            bookingId,
            pickupLat: updated.pickupLat,
            pickupLng: updated.pickupLng,
            pickupAddress: updated.pickupAddress,
            heavyCargo: updated.heavyCargo,
          },
        })
        .catch(() => {});

      // The cached leg to the OLD pickup is now a route to the wrong place.
      // Dropping it forces the next ETA pass to re-route from scratch rather
      // than serving a line that no longer ends where the passenger is.
      await routeGeometry.clearRouteForTrip(updated.tripId).catch(() => {});
    }
    return updated;
  });
}


/** How far off the road a drop-off pin may land and still count as "on the route". */
const DROPOFF_MAX_OFF_ROUTE_M = 150;

/**
 * The road a group/bus trip drives, origin → destination, as `[lng, lat][]`.
 * Null when no geometry can be had (no token, no cache) — in which case a free
 * drop-off is refused rather than measured against a straight line.
 */
async function routeLineForTrip(tripId) {
  const trip = await prisma.trip.findUnique({
    where: { id: tripId },
    select: {
      id: true, status: true, driverId: true,
      pickupLat: true, pickupLng: true, dropoffLat: true, dropoffLng: true,
      route: { select: { originLat: true, originLng: true, destLat: true, destLng: true } },
    },
  });
  if (!trip) return null;
  const r = await routeGeometry.ensureRouteForTrip(trip).catch(() => null);
  const coords = r?.geometry?.coordinates;
  return Array.isArray(coords) && coords.length >= 2 ? coords : null;
}

/**
 * A rider's own drop-off, measured ALONG the road.
 *
 * FEATURE ("let the user mark a drop-off on the map — only on the route, or
 * not far off it"). The pin is projected onto the trip's polyline; more than
 * `DROPOFF_MAX_OFF_ROUTE_M` off it is refused with a code the app turns into
 * "drag the pin onto the road". The share of the route ridden is the distance
 * along the line from where the rider boards to where they alight, over the
 * line's length — a straight line between the two would under-charge every
 * ride that bends. The snapped point is what gets stored, so the driver is
 * sent to the kerb on the route rather than the rider's rough thumb.
 */
function resolveDropoff(trip, routeLine, dropoff, board) {
  const { projectOntoPolyline } = require('../../utils/geo');
  if (!routeLine) {
    throw new AppError('The route for this trip is not available yet — try again in a moment.', 503, 'ROUTE_UNAVAILABLE');
  }
  const proj = projectOntoPolyline(dropoff.lat, dropoff.lng, routeLine);
  if (!proj || proj.distanceM > DROPOFF_MAX_OFF_ROUTE_M) {
    throw new AppError('Your drop-off has to be on the route this trip drives.', 422, 'DROPOFF_OFF_ROUTE');
  }
  const boardProj = board ? projectOntoPolyline(board.lat, board.lng, routeLine) : null;
  const alongBoard = boardProj?.alongM ?? 0;
  const ridden = proj.alongM - alongBoard;
  if (ridden <= 0) {
    throw new AppError('Your drop-off must come after your pickup', 400, 'INVALID_STOP_ORDER');
  }
  const ratio = proj.totalM > 0 ? Math.min(1, ridden / proj.totalM) : 1;
  // The passenger's stretch on the same ruler (Phase A, utils/segment-seats).
  const boardRatio = proj.totalM > 0 ? alongBoard / proj.totalM : 0;
  const alightRatio = proj.totalM > 0 ? Math.min(1, proj.alongM / proj.totalM) : 1;
  return { lat: proj.point.lat, lng: proj.point.lng, address: dropoff.address ?? null, ratio, boardRatio, alightRatio };
}

/**
 * Where on the road two stops (absent = the trip's own end) sit, as 0..1
 * ratios — the passenger's stretch for seat capacity. Null when either stop is
 * too far off the line to place honestly, or there is no road: the caller then
 * stores no span, which counts as the whole route (never oversells).
 */
function stopSpan(routeLine, board, alight) {
  if (!routeLine) return null;
  const { projectOntoPolyline } = require('../../utils/geo');
  const at = (stop) => {
    if (!stop) return null;
    const p = projectOntoPolyline(stop.lat, stop.lng, routeLine);
    return p && p.distanceM <= DROPOFF_MAX_OFF_ROUTE_M ? p : undefined;
  };
  const b = at(board);
  const a = at(alight);
  if (b === undefined || a === undefined) return null;
  const total = (a ?? b)?.totalM;
  if (!total) return null;
  const from = b ? b.alongM / total : 0;
  const to = a ? Math.min(1, a.alongM / total) : 1;
  return to > from ? { from, to } : null;
}

/**
 * The share of the road a passenger rides between two stops (absent = the
 * trip's own start / end), or null when either stop is too far off the line
 * to place on it honestly — the caller then falls back to the straight line.
 */
function alongRouteRatio(routeLine, board, alight) {
  const { projectOntoPolyline } = require('../../utils/geo');
  const at = (stop) => {
    if (!stop) return null;
    const p = projectOntoPolyline(stop.lat, stop.lng, routeLine);
    return p && p.distanceM <= DROPOFF_MAX_OFF_ROUTE_M ? p : undefined;
  };
  const b = at(board);
  const a = at(alight);
  if (b === undefined || a === undefined) return null;
  const total = (a ?? b)?.totalM ?? null;
  if (!total) return null;
  const from = b ? b.alongM : 0;
  const to = a ? a.alongM : total;
  if (to <= from) return null; // order is the stops' `sequence` to judge, above
  return Math.min(1, (to - from) / total);
}

/**
 * ── ONE PRICE FOR ONE SEAT ──────────────────────────────────────────────────
 *
 * BUGFIX ("it was showing I was going to pay 11 cedis and when I confirmed
 * the payment as cash the price dropped to 3.61"). Both numbers were right and
 * neither screen knew about the other: the seat page priced the whole route
 * off `trip.farePerSeatPesewas`, and only `bookSeat` — at confirm — applied
 * the drop-off the rider had chosen. A price that changes at the moment money
 * moves is indistinguishable from a bug, whichever way it moves.
 *
 * This is the pricing, extracted from the write path so the app can ask for
 * the number BEFORE the row exists (`previewSeatFare`) and be shown exactly
 * what `bookSeat` will write. Pure: no DB, no clock.
 *
 * @param trip  Trip row WITH `route` (incl. active `virtualStops`)
 */
function priceSeat(trip, { pickupStopId = null, dropoffStopId = null, dropoff = null, joinerPickup = null, routeLine = null } = {}) {
  // One seat over the whole route — the pinned corridor price when there is
  // one, else vehicle fare ÷ maxSeats. See fare.calculator `seatFareData`.
  const fareData = seatFareData(trip);

  let finalFareAmount = fareData.farePerPersonPesewas;
  let finalCommission = fareData.commissionPerSeatPesewas;
  let enRouteRatio = null;
  let resolvedPickupStopId = null;
  let resolvedDropoffStopId = null;
  let resolvedDropoff = null;
  // The passenger's stretch (Phase A). Null = whole route — the safe default.
  let boardRatio = null;
  let alightRatio = null;

  const findStop = (id, what) => {
    if (!id) return null;
    const stop = trip.route.virtualStops.find((s) => s.id === id);
    if (!stop) throw new AppError(`Invalid ${what} stop for this route`, 400, 'INVALID_STOP');
    return stop;
  };
  const board = findStop(pickupStopId, 'pickup');

  if (dropoff && Number.isFinite(dropoff.lat) && Number.isFinite(dropoff.lng)) {
    // A free pin on the road wins over a named stop: it IS the alighting point.
    const boardPoint = board ? { lat: board.lat, lng: board.lng } : null;
    resolvedDropoff = resolveDropoff(trip, routeLine, dropoff, boardPoint);
    const segment = calculateSegmentFareByRatio({
      fullFarePerSeatPesewas: fareData.farePerPersonPesewas,
      ratio: resolvedDropoff.ratio,
    });
    finalFareAmount = segment.farePerSeatPesewas;
    finalCommission = percentOf(finalFareAmount, commissionRateFor(trip));
    enRouteRatio = segment.ratio;
    resolvedPickupStopId = pickupStopId ?? null;
    boardRatio = resolvedDropoff.boardRatio;
    alightRatio = resolvedDropoff.alightRatio;
  } else if (pickupStopId || dropoffStopId) {
    /**
     * ── THE PASSENGER'S SEGMENT, BOTH ENDS ────────────────────────────────
     * Each end is a `VirtualStop` — a point ON the route — so neither costs
     * the driver a detour, and the fare is the proportion of the route this
     * passenger actually rides. Resolved together: boarding halfway AND
     * alighting halfway is not two 50 % discounts.
     */
    const alight = findStop(dropoffStopId, 'drop-off');
    // A passenger cannot get off before they get on. `sequence` is the only
    // ordering that means anything on a road that doubles back.
    if (board && alight && alight.sequence <= board.sequence) {
      throw new AppError('Your drop-off stop must come after your pickup stop', 400, 'INVALID_STOP_ORDER');
    }
    /**
     * ALONG THE ROAD, THE SAME AS A PIN ("it should accurately calculate the
     * fare based on the distance from the start of the trip to where they are
     * alighting, so it's super fair"). A stop was priced on the straight line
     * between the two ends while a pin at the same kerb was priced along the
     * road — on any route that bends, picking the named stop was cheaper than
     * dropping a pin on it. Both now measure the road; the straight line is
     * only the fallback when no road geometry exists.
     */
    const roadRatio = routeLine ? alongRouteRatio(routeLine, board, alight) : null;
    const segment = roadRatio != null
      ? calculateSegmentFareByRatio({ fullFarePerSeatPesewas: fareData.farePerPersonPesewas, ratio: roadRatio })
      : calculateSegmentFare({
          fullFarePerSeatPesewas: fareData.farePerPersonPesewas,
          // Absent stop = the trip's own end. Boarding at the origin and riding
          // to the destination is ratio 1, i.e. exactly the undiscounted fare.
          boardLat: board?.lat ?? trip.route.originLat,
          boardLng: board?.lng ?? trip.route.originLng,
          alightLat: alight?.lat ?? trip.route.destLat,
          alightLng: alight?.lng ?? trip.route.destLng,
          totalRouteKm: trip.route.distanceKm,
        });
    finalFareAmount = segment.farePerSeatPesewas;
    finalCommission = percentOf(finalFareAmount, commissionRateFor(trip));
    enRouteRatio = segment.ratio;
    resolvedPickupStopId = pickupStopId ?? null;
    resolvedDropoffStopId = dropoffStopId ?? null;
    const span = stopSpan(routeLine, board, alight);
    if (span) {
      boardRatio = span.from;
      alightRatio = span.to;
    }
  }

  // Group-hub joiner picking their own pickup point — surcharge only the
  // genuinely large detours, per fare.calculator.
  const addons = applyFareAddons(finalFareAmount, {
    trip, pickupLat: joinerPickup?.lat, pickupLng: joinerPickup?.lng, heavyCargo: false,
  });
  finalFareAmount = addons.fareAmountPesewas;
  finalCommission = addons.commissionAmountPesewas;

  return {
    fareData,
    finalFareAmount,
    finalCommission,
    enRouteRatio,
    resolvedPickupStopId,
    resolvedDropoffStopId,
    resolvedDropoff,
    deviationSurchargePesewas: addons.deviationSurchargePesewas,
    boardRatio,
    alightRatio,
  };
}

/**
 * What `bookSeat` WOULD write for this seat, without writing it. The seat and
 * payment pages call this as the rider moves the pin, so the number they show
 * is the number they are charged.
 */
async function previewSeatFare(tripId, { pickupStopId = null, dropoffStopId = null, dropoff = null, joinerPickup = null } = {}) {
  const trip = await prisma.trip.findUnique({
    where: { id: tripId },
    include: { route: { include: { virtualStops: { where: { isActive: true } } } } },
  });
  if (!trip) throw new NotFoundError('Trip');
  if (!trip.route) throw new AppError('This trip has no route to price against', 400, 'NO_ROUTE');
  const routeLine = dropoff || pickupStopId || dropoffStopId ? await routeLineForTrip(tripId).catch(() => null) : null;
  const priced = priceSeat(trip, { pickupStopId, dropoffStopId, dropoff, joinerPickup, routeLine });
  return {
    farePerSeatPesewas: priced.finalFareAmount,
    fullFarePerSeatPesewas: priced.fareData.farePerPersonPesewas,
    enRouteRatio: priced.enRouteRatio,
    deviationSurchargePesewas: priced.deviationSurchargePesewas,
    dropoff: priced.resolvedDropoff
      ? { lat: priced.resolvedDropoff.lat, lng: priced.resolvedDropoff.lng, address: priced.resolvedDropoff.address }
      : null,
  };
}

/** Booking a moving bus is allowed from these (Phase A). Public group trips only. */
const JOINABLE_STATUSES = ['SCHEDULED', 'FILLING', 'CONFIRMED', 'DRIVER_EN_ROUTE', 'ARRIVED_AT_PICKUP', 'IN_PROGRESS'];
const RUNNING_STATUSES = new Set(['DRIVER_EN_ROUTE', 'ARRIVED_AT_PICKUP', 'IN_PROGRESS']);

async function bookSeat(userId, tripId, seatNumber, pickupStopId = null, paymentMethod = null, guestName = null, guestPhone = null, joinerPickup = null, dropoffStopId = null, dropoff = null, seatsRequested = 1, { walkUp = false } = {}) {
  // The road this trip drives — for a drop-off pin, a stop's place on the line,
  // and where the bus is now. Fetched BEFORE the serializable transaction: it
  // may be a Mapbox round trip, and a network call inside a Serializable tx is a
  // lock held for the length of the internet. Only when a stretch was chosen —
  // and a seat on a moving bus always names one (refused below otherwise).
  const routeLine = dropoff || pickupStopId || dropoffStopId ? await routeLineForTrip(tripId).catch(() => null) : null;
  const seats = Math.max(1, Number(seatsRequested) || 1);
  // Use $transaction with Serializable isolation to prevent race conditions.
  // This ensures two riders can't book the same seat simultaneously and the
  // capacity check races are eliminated.
  const result = await prisma.$transaction(
    async (tx) => {
      // Re-read trip INSIDE the serializable transaction so we see the latest state
      const trip = await tx.trip.findUnique({
        where: { id: tripId },
        include: {
          route: { include: { virtualStops: { where: { isActive: true } } } },
          driver: { select: { currentLat: true, currentLng: true } },
        },
      });
      if (!trip) throw new NotFoundError('Trip');
      /**
       * A BUS ALREADY ON THE ROAD STILL SELLS SEATS (client 2026-10-29, item 1).
       *
       * This refused everything past FILLING, so a seat freed at Kaneshie could
       * never be sold to someone waiting at Odorkor. Running trips are bookable
       * now for a stretch still ahead of the bus (checked below). Private
       * on-demand trips are minted on an INACTIVE route and never take a stranger.
       */
      if (!JOINABLE_STATUSES.includes(trip.status) || trip.route?.isActive === false) {
        throw new AppError('This trip is no longer accepting bookings', 400, 'TRIP_UNAVAILABLE');
      }
      const running = RUNNING_STATUSES.has(trip.status);
      // Seat picking left the booking path (D1): a seat number is optional, but
      // when one is sent it must exist — seat 99 on a 14-seater is not a seat.
      if (seatNumber != null && (!Number.isInteger(seatNumber) || seatNumber < 1 || seatNumber > trip.maxSeats)) {
        throw new AppError('That seat does not exist on this vehicle', 400, 'INVALID_SEAT');
      }
      if (seatNumber != null && seats > 1) {
        throw new AppError('Book several seats without choosing a seat number.', 400, 'INVALID_SEAT');
      }
      // Pay first, be there on time (item 6, D8): a moving bus can't wait for a
      // cash rider to settle at the door, and a no-show must be chargeable.
      if (running && normalizePaymentMethod(paymentMethod) === 'CASH' && settings().get('MIDROUTE_PREPAY_REQUIRED') !== false) {
        throw new AppError('This bus is already on the road — pay in the app to hold your seat.', 409, 'PREPAY_REQUIRED');
      }

      /**
       * ONE LIVE RIDE PER PERSON.
       *
       * BUGFIX — "I'm already in a trip and I tap on another trip from the
       * suggested trips section, it allows me to book another ride… I'm now in
       * 2 live trips."
       *
       * Nothing anywhere refused this. `bookSeat` checked the TRIP's capacity
       * and the SEAT's availability, both of which were fine; what it never
       * asked was whether this rider is already sitting in a different vehicle.
       * A person can only be in one car at a time, so two live bookings is not
       * an edge case to reconcile later — it is a state that cannot be true.
       *
       * The exception is the whole reason the rule needs stating rather than
       * assuming: booking FOR SOMEONE ELSE is legitimate mid-ride, and is in
       * fact when it is most likely (you are in the car, sending a friend a
       * ride). A guest booking carries `guestName`, so it is exempt — as is a
       * second seat on the trip the rider is ALREADY on, which is how a rider
       * adds a companion beside them.
       *
       * Uber and Bolt both draw the line in exactly this place.
       */
      // Both sides use the rider-live window: a seat on tomorrow's bus neither
      // blocks a ride now nor is blocked by one (tripState.isLiveForRider).
      if (!guestName && tripState.isLiveForRider(trip)) {
        let liveElsewhere = await tx.booking.findFirst({
          where: {
            userId,
            tripId: { not: tripId },
            guestName: null,
            status: { in: LIVE_BOOKING_STATUSES },
            trip: tripState.liveForRiderWhere(),
          },
          select: { id: true, tripId: true },
        });
        /**
         * SELF-HEAL BEFORE REFUSING.
         *
         * BUGFIX (item 12). A booking row can outlive its trip — the trip goes
         * terminal, or ages past the lifecycle deadline, and nothing walks back
         * to the seat. The rider's surfaces read the TRIP and show nothing; this
         * guard reads the BOOKING and refuses; the rider is locked out with no
         * explanation on screen. `releaseOrphanBooking` will only let go of a
         * booking whose trip is genuinely finished, so a rider actually on a
         * ride is still refused — see services/trip-reconcile.service.js.
         */
        if (liveElsewhere && (await reconcile.releaseOrphanBooking(tx, liveElsewhere.id))) {
          liveElsewhere = null;
        }
        if (liveElsewhere) {
          const err = new AppError(
            'You are already on a ride. Finish or cancel it first, or book this one for someone else.',
            409,
            'ALREADY_ON_A_RIDE',
          );
          // The app needs the id to offer "open my current ride" instead of a
          // dead end. Attached rather than passed: AppError takes three args.
          err.details = { activeTripId: liveElsewhere.tripId, activeBookingId: liveElsewhere.id };
          throw err;
        }
      }

      // Release the hold this PASSENGER already has on this trip — the "go back
      // and pick a different seat" flow, which would otherwise leave a ghost
      // seat behind. Null the seatNumber too, or the cancelled row keeps it and
      // re-picking that seat collides on @@unique([tripId, seatNumber]).
      //
      // THIS MUST RUN BEFORE THE CAPACITY COUNT. It used to run after, which
      // caused both halves of a single report:
      //
      //   "book and invite my group said 'could not reserve a seat, the trip
      //    may be full' — the only person on it was one offline rider the
      //    driver added"
      //   "when i go back to seat selection, 2 seats are reserved instead of
      //    the one offline seat"
      //
      // The group-hub screen creates a booking the moment it mounts. Re-enter
      // it — after a back, a retry, a failed payment — and the rider arrives
      // already holding a seat. The capacity count includes every non-cancelled
      // booking, so it counted the rider's OWN outstanding hold against them:
      // one offline rider + the rider's own stale hold reached `maxSeats` and
      // the trip reported itself full to the very person whose seat it was.
      //
      // Worse, throwing there meant this release never ran, so the stale hold
      // was preserved by the failure — the seat map legitimately showed two
      // reserved seats for one passenger, and each retry could strand another.
      // Releasing first makes the count mean what it says: seats held by
      // SOMEONE ELSE.
      //
      // BUGFIX (reported: "I booked for Sophia, then booked my own seat, and
      // the driver only ever sees one seat taken"). This used to key on
      // `{ tripId, userId }` alone. One account can legitimately hold SEVERAL
      // seats on one trip — their own plus a seat booked for each guest — and
      // every one of those rows carries the booker's userId. So the moment the
      // rider confirmed their own seat, this cancelled the guest's seat they
      // had just paid attention to, and the trip went back down to one booking.
      //
      // The unit of "same seat request" is the PASSENGER, not the account: a
      // guest is identified by the name/phone the booker entered, and the
      // booker themselves is the row with no guest attached.
      //
      // BUGFIX ("I chose pay for everyone, the hub said 36, then the tracking
      // page said 8 and the driver's receipt said one seat"). A COVERED SEAT IS
      // NOT THIS PASSENGER RE-PICKING A SEAT. `{ guestName: null }` alone matches
      // every seat the host is holding on the group's behalf — those rows carry
      // the host's userId and no guest — so the next `bookSeat` on the trip
      // cancelled all of them. And there is always a next one: the group hub
      // creates a booking whenever it mounts without one, and the payment screen
      // creates one whenever the stored hold does not match its checkout.
      //
      // So the flow "turn on pay-for-everyone → go to payment" silently
      // destroyed eleven of the twelve seats it had just claimed, which is why
      // every downstream number was one seat's worth: the snapshot summed one
      // booking, and the driver's receipt counted one passenger. Cover-all seats
      // are released by `syncCoveredSeatsTx` and nothing else.
      const samePassenger = guestName
        ? { guestName, guestPhone: guestPhone ?? null }
        : { guestName: null, isCoveredByLead: false };
      /**
       * AT MOST ONE ROW. This was an `updateMany`, and the identity it matches on
       * is not unique: two guests can share a name, and `guestPhone` is optional,
       * so booking a second seat for a second "Ama" with no phone number matched
       * BOTH rows and cancelled the first Ama's seat along with the stale hold it
       * was meant to clear. Booking several seats for people you only have first
       * names for is the normal case for this feature, not an edge case.
       *
       * The intent here is narrow — "this passenger is moving to a different
       * seat, drop the seat they were holding" — and that is exactly one row. So
       * take the most recent matching hold and release only that. If the match is
       * ambiguous the older rows are left alone; the worst case becomes a stale
       * hold that expires on its own timer, instead of a paid guest silently
       * losing their seat.
       */
      const staleHold = await tx.booking.findFirst({
        where: { tripId, userId, status: 'SEAT_HELD', ...samePassenger },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      });
      if (staleHold) {
        await tx.booking.update({
          where: { id: staleHold.id },
          data: { status: 'CANCELLED', seatNumber: null },
        });
      }

      /**
       * PRICED BY THE SAME FUNCTION THE PREVIEW USES — see `priceSeat`. The
       * seat page and the payment page show `previewSeatFare`'s answer, and
       * this writes it; the two cannot disagree, which is what "it said 11 and
       * then charged 3.61" was. Priced FIRST now: the price also yields the
       * passenger's stretch, which is what capacity is measured over.
       */
      const priced = priceSeat(trip, { pickupStopId, dropoffStopId, dropoff, joinerPickup, routeLine });
      const {
        fareData,
        finalFareAmount: perSeatFare,
        finalCommission: perSeatCommission,
        enRouteRatio,
        resolvedPickupStopId,
        resolvedDropoffStopId,
        deviationSurchargePesewas,
        resolvedDropoff,
      } = priced;
      // One booking, N seats (D7): one total, one payment, one pass.
      const finalFareAmount = perSeatFare * seats;
      const finalCommission = perSeatCommission * seats;
      const from = priced.boardRatio ?? 0;
      const to = priced.alightRatio ?? 1;

      // A moving bus only sells stretches still ahead of it, with a margin to
      // pay and walk out to the road (JOIN_AHEAD_MARGIN_M).
      // A walk-up rider is standing AT the bus (they typed its code), so the
      // "still ahead of the bus" rule does not apply to them.
      if (running && !walkUp) {
        // Without the road we cannot tell whether the bus has passed the
        // rider, so we refuse rather than sell a seat behind the bus.
        if (!routeLine || priced.boardRatio == null) {
          throw new AppError('Choose the stop where you will board this bus.', 400, 'PICKUP_STOP_REQUIRED');
        }
        const busRatio = busRatioFor(trip, routeLine);
        const lengthM = routeLengthM(routeLine);
        const marginM = settings().get('JOIN_AHEAD_MARGIN_M') ?? 150;
        const aheadMargin = lengthM > 0 ? marginM / lengthM : 0;
        if (!isJoinableSpan({ busRatio, from, to, aheadMargin })) {
          throw new AppError('This bus has already passed your stop.', 409, 'BUS_PASSED_STOP');
        }
      }

      // ── Capacity, over THIS passenger's stretch ─────────────────────────
      // Counted AFTER the stale-hold release above, so it is seats held by
      // everyone else. `seatOccupyingWhere()` rather than "not cancelled": a
      // NO_SHOW, an EXPIRED hold and a REFUNDED booking all release their seat.
      // Per stretch, not per trip: a seat freed at Kaneshie is sold to Odorkor
      // (utils/segment-seats — the only place capacity is decided).
      const occupying = await tx.booking.findMany({
        where: { tripId, ...seatOccupyingWhere() },
        select: { boardRatio: true, alightRatio: true, seats: true },
      });
      if (freeSeatsOnSpan(occupying, trip.maxSeats, from, to) < seats) {
        throw new AppError('This trip is full', 400, 'TRIP_FULL');
      }

      // A chosen seat number must not be held by someone else. Optional now
      // (D1); the unique key ignores nulls.
      if (seatNumber != null) {
        const existing = await tx.booking.findFirst({
          where: { tripId, seatNumber, ...seatOccupyingWhere() },
        });
        if (existing) throw new SeatTakenError();
      }

      const boardingQr = crypto.randomBytes(16).toString('hex');
      // A seat on a moving bus is held briefly: it arrives in minutes, and an
      // unpaid hold must not block the next stop's riders for ten.
      // ponytail: flat 4-minute cap; bound it by the bus's ETA to the stop if
      // holds are seen expiring after the bus has passed.
      const holdMs = running ? Math.min(seatHoldMs(), 4 * 60 * 1000) : seatHoldMs();
      const holdExpiry = new Date(Date.now() + holdMs);

      const booking = await tx.booking.create({
        data: {
          tripId,
          userId,
          seatNumber,
          seats,
          boardRatio: priced.boardRatio,
          alightRatio: priced.alightRatio,
          walkUp,
          fareAmountPesewas: finalFareAmount,
          commissionAmountPesewas: finalCommission,
          paymentMethod: normalizePaymentMethod(paymentMethod),
          status: 'SEAT_HELD',
          /**
           * THE HOLD HAS TO EXPIRE IN THE DATABASE, NOT JUST IN THE RESPONSE.
           *
           * BUGFIX ("I chose to book my seat and invite my group, went back and
           * chose to book just one seat, but it's showing that one seat is
           * reserved — which I guess is mine — and if I choose to book again it
           * would take another one").
           *
           * `holdExpiry` was computed here and handed to the client as a
           * countdown, and that is all it ever was. The ROW carried no deadline,
           * and SEAT_HELD is in SEAT_OCCUPYING_STATUSES, so the seat counted
           * against capacity from the moment it was written and nothing ever
           * wrote it back. Opening the group-invite hub creates one of these
           * before the rider has agreed to anything; backing out of that screen
           * left a seat sold to nobody, for the life of the trip.
           *
           * The offline-passenger path (drivers.service `addOfflinePassenger`)
           * already set this and the expiry sweep already looks for it — this
           * side simply never filled it in. Same column, same sweep, so an
           * abandoned hold now dies on its own even if every client-side release
           * fails.
           */
          holdExpiresAt: holdExpiry,
          boardingQr,
          guestName,
          guestPhone,
          // Either end of the segment is enough to make the ratio meaningful,
          // so the ratio is written whenever EITHER stop was chosen.
          ...((resolvedPickupStopId || resolvedDropoffStopId || resolvedDropoff) && { enRouteRatio }),
          ...(resolvedPickupStopId && { pickupStopId: resolvedPickupStopId }),
          ...(resolvedDropoffStopId && { dropoffStopId: resolvedDropoffStopId }),
          ...(resolvedDropoff && {
            dropoffLat: resolvedDropoff.lat,
            dropoffLng: resolvedDropoff.lng,
            dropoffAddress: resolvedDropoff.address ?? null,
          }),
          ...(joinerPickup?.lat != null && {
            pickupLat: joinerPickup.lat,
            pickupLng: joinerPickup.lng,
            pickupAddress: joinerPickup.address ?? null,
            deviationSurchargePesewas,
          }),
        },
      });

      // Update trip status to FILLING if first booking. Through the state
      // machine so the driver's app learns a seat was taken from the same
      // event stream as everything else, in the same transaction as the seat.
      let transition = null;
      if (trip.status === 'SCHEDULED') {
        transition = await tripState.applyTransitionTx(tx, tripId, 'FILLING', {
          actor: tripState.ACTOR.SYSTEM,
          payload: { firstBookingId: booking.id },
        });
      }

      /*
       * "Verify My Ride" — same transaction as the seat, for the same reason
       * as the on-demand path in rides.service.js. On a shared van this matters
       * more, not less: every passenger boards separately and each one needs
       * their own answer to "is this my car".
       */
      await boardingPin.issuePinForBooking(tx, { bookingId: booking.id, userId });

      return { booking, fareData, holdExpiry, transition };
    },
    {
      isolationLevel: 'Serializable', // Prevent double-booking race conditions
      maxWait: 5000, // Wait up to 5s for the transaction to begin
      // 20 s = the app-wide default (config/database.js). 10 s 500ed real bookings
      // whenever the DB was slow for a moment (seen against the Frankfurt DB).
      timeout: 20000,
    },
  );

  // Post-commit only — a SCHEDULED→FILLING event emitted from inside a
  // serializable transaction that then retried would tell the driver a seat
  // was taken twice.
  if (result.transition) tripState.publishCommitted(result.transition);
  return result;
}

/**
 * ── WALK-UP BOARDING (Q10) ───────────────────────────────────────────────────
 *
 * A rider at a stop with no booking types the short code shown on/inside the
 * bus (Uber's directed dispatch, Bolt's PinToMatch — the trotro mate, in an
 * app). The seat is sold from the same stretch pool as everyone else's, priced
 * for the stretch from where the bus is NOW to the rider's drop-off, and must be
 * paid in-app like any mid-route seat. Everything else is `bookSeat`.
 */
async function walkUpBook(userId, rawCode, { dropoffStopId = null, dropoff = null, paymentMethod = null, seats = 1 } = {}) {
  const { tripId, pickupStopId } = await resolveWalkUp(rawCode);
  const result = await bookSeat(userId, tripId, null, pickupStopId, paymentMethod, null, null, null, dropoffStopId, dropoff, seats, { walkUp: true });
  return { ...result, tripId };
}

/** Which bus a boarding code names, and the stop it is at now. Lookup only. */
async function resolveWalkUp(rawCode) {
  const { normalizeBoardingCode } = require('../../utils/boarding-code');
  const code = normalizeBoardingCode(rawCode);
  if (code.length < 4) throw new AppError('Enter the 4-character code shown on the bus.', 400, 'BOARDING_CODE_INVALID');
  const trip = await prisma.trip.findFirst({
    where: {
      boardingCode: code,
      status: { in: JOINABLE_STATUSES },
      route: { isActive: true },
      updatedAt: { gte: new Date(Date.now() - 12 * 60 * 60 * 1000) },
    },
    orderBy: { updatedAt: 'desc' },
    select: {
      id: true, status: true,
      driver: { select: { currentLat: true, currentLng: true } },
      route: { select: { originName: true, originLat: true, originLng: true, destinationName: true, destLat: true, destLng: true, virtualStops: { where: { isActive: true }, select: { id: true, name: true, lat: true, lng: true, sequence: true } } } },
    },
  });
  if (!trip) throw new AppError('No bus on the road has that code. Check the sticker and try again.', 404, 'BOARDING_CODE_UNKNOWN');

  // Board at the stop the bus is at (or just reached) — the rider is beside it.
  let pickupStopId = null;
  if (RUNNING_STATUSES.has(trip.status)) {
    const { chainFor, placeOnChain, nearestStop } = require('../../utils/route-chain');
    const chain = chainFor(trip.route);
    const bus = placeOnChain(chain, trip.driver?.currentLat, trip.driver?.currentLng);
    pickupStopId = bus ? nearestStop(chain, bus.ratio)?.id ?? null : null;
  }
  return { tripId: trip.id, pickupStopId, destinationName: trip.route?.destinationName ?? null };
}

/**
 * Create the ride group, or update the one that exists.
 *
 * TWO BUGS LIVED HERE, and together they made "I'll pay for everyone" a
 * checkbox that changed a number on one screen and nothing else.
 *
 * 1. `if (existing) return existing` — the group is created when the invite
 *    LINK is generated, which always happens before the host reaches the
 *    cover-all toggle. So by the time the toggle fired this call, the group
 *    already existed and the new `isCoverAll` was thrown away unread. The
 *    settlement code in payments.service reads `group.isCoverAll` and was
 *    therefore looking at a flag that could never become true.
 *
 * 2. Even with the flag set, settlement only covers seats that ALREADY have a
 *    held booking on them. A host who pays for everyone before anyone has
 *    joined has no siblings to settle, so the charge was one seat — which is
 *    the reported "I paid for everyone and the fare is 4.80", and the same
 *    root cause as the driver seeing one passenger and one seat of earnings:
 *    with no rows for the other seats, there was nothing for either app to
 *    count.
 *
 * So turning cover-all ON now claims the free seats for the host, as real
 * bookings flagged `isCoveredByLead`. That makes the seat map, the occupancy
 * count, the driver's earnings and the host's charge all fall out of the same
 * rows, with no second notion of "how many seats did they really buy".
 */
async function createRideGroup(tripId, userId, isCoverAll = false) {
  // Wrap in serializable transaction to eliminate TOCTOU race between check and insert.
  // Without this, concurrent calls could both see no existing group and both create one,
  // violating the unique constraint or creating duplicate groups.
  return prisma.$transaction(
    async (tx) => {
      /**
       * A GROUP IS LED BY SOMEONE ON THE TRIP.
       *
       * Anyone signed in could POST /trips/:id/group on any open bus: with no
       * group yet they became its permanent lead, and with cover-all on,
       * `syncCoveredSeatsTx` held EVERY free seat in their name — a whole bus
       * blocked by someone who never booked. The invite screen holds the
       * host's own seat before this can be reached, so the app always has one.
       */
      const ownSeat = await tx.booking.findFirst({
        where: { tripId, userId, isCoveredByLead: false, ...seatOccupyingWhere() },
        select: { id: true },
      });
      if (!ownSeat) throw new ForbiddenError('Book your own seat first, then invite your group.');

      const existing = await tx.rideGroup.findUnique({ where: { tripId } });

      let group;
      if (existing) {
        // Only the lead may change how the group pays.
        if (existing.leadPassengerId !== userId) return existing;
        group =
          existing.isCoverAll === !!isCoverAll
            ? existing
            : await tx.rideGroup.update({
                where: { tripId },
                data: { isCoverAll: !!isCoverAll },
              });
      } else {
        const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24h — matches generateInvite
        group = await tx.rideGroup.create({
          data: { tripId, leadPassengerId: userId, isCoverAll: !!isCoverAll, expiresAt },
        });
      }

      await syncCoveredSeatsTx(tx, tripId, userId, !!isCoverAll);
      return group;
    },
    { isolationLevel: 'Serializable', maxWait: 5000, timeout: 15000 },
  ).then(async (group) => {
    // Post-commit. Claiming (or releasing) every free seat changes what the
    // driver's seat map and passenger count should say, and the driver has no
    // reason to refetch on their own — without this the app keeps showing seats
    // as free until something else happens to reload it.
    await tripState
      .recordEvent(tripId, 'SEAT_UPDATE', {
        actor: tripState.ACTOR.RIDER,
        payload: { reason: isCoverAll ? 'COVER_ALL_ON' : 'COVER_ALL_OFF', leadPassengerId: userId },
      })
      .catch(() => {});
    return group;
  });
}

/**
 * Make the trip's seat rows agree with the host's cover-all choice.
 *
 * ON  — hold every remaining free seat for the host, priced identically to
 *       their own seat, flagged `isCoveredByLead` so it is distinguishable
 *       from a seat they deliberately booked for a named companion.
 * OFF — release only the seats claimed this way. A real joiner's booking is
 *       never touched, and neither is anything already paid for: money that
 *       has moved is not ours to undo here.
 */
async function syncCoveredSeatsTx(tx, tripId, leadUserId, coverAll) {
  const trip = await tx.trip.findUnique({
    where: { id: tripId },
    select: {
      maxSeats: true,
      tier: true,
      doorstepPickup: true,
      heavyLoad: true,
      surgeMultiplier: true,
      baseFarePesewas: true,
      perKmRatePesewas: true,
      // The fee half of the lock. Omitting these does not fail — it silently
      // falls back to the live setting, which is the bug the pin exists to end.
      bookingFeeRate: true,
      platformFeePesewas: true,
      commissionRate: true,
      // The corridor pin is part of the price — see seatFareData.
      corridorSeatPricePesewas: true,
      route: { select: { distanceKm: true } },
    },
  });
  if (!trip) return;

  if (!coverAll) {
    await tx.booking.updateMany({
      where: {
        tripId,
        userId: leadUserId,
        isCoveredByLead: true,
        status: 'SEAT_HELD',
        paymentStatus: { notIn: ['PAID', 'CASH_PENDING'] },
      },
      /**
       * `seatNumber: null` is load-bearing.
       *
       * BUGFIX — turning cover-all OFF permanently destroyed those seats.
       *
       * The unique key is `@@unique([tripId, seatNumber])` with no status in
       * it, so a CANCELLED row that keeps `seatNumber: 3` blocks seat 3 for the
       * life of the trip. Two things then went wrong at once: no joiner could
       * ever take those seats (SeatTakenError on a seat the map draws as free),
       * and `createMany({ skipDuplicates: true })` below silently skipped them
       * if the host toggled cover-all back ON — so the host could not re-hold
       * the van they had just released either.
       *
       * Toggling this switch twice is not an edge case; it is the first thing
       * anyone does when they are deciding whether to pay for everyone.
       */
      data: {
        status: 'CANCELLED',
        seatNumber: null,
        cancelledAt: new Date(),
        cancellationReason: 'COVER_ALL_OFF',
      },
    });
    return;
  }

  const taken = await tx.booking.findMany({
    where: { tripId, ...seatOccupyingWhere() },
    select: { seatNumber: true },
  });
  const takenSeats = new Set(taken.map((b) => b.seatNumber).filter((n) => n != null));

  const free = [];
  for (let n = 1; n <= trip.maxSeats; n += 1) if (!takenSeats.has(n)) free.push(n);
  if (free.length === 0) return;

  // The same denominator the host's own seat was priced with (`maxSeats`), so
  // every seat on this trip costs the same and the total is exactly the trip's
  // total cost rather than a second, separately-derived number.
  const fareData = seatFareData(trip);

  const lead = await tx.booking.findFirst({
    where: { tripId, userId: leadUserId, isCoveredByLead: false, ...seatOccupyingWhere() },
    select: { paymentMethod: true },
  });

  await tx.booking.createMany({
    data: free.map((seatNumber) => ({
      tripId,
      userId: leadUserId,
      seatNumber,
      fareAmountPesewas: fareData.farePerPersonPesewas,
      commissionAmountPesewas: fareData.commissionPerSeatPesewas,
      paymentMethod: lead?.paymentMethod ?? 'CASH',
      status: 'SEAT_HELD',
      isCoveredByLead: true,
      boardingQr: crypto.randomBytes(16).toString('hex'),
    })),
    skipDuplicates: true,
  });
}

/**
 * WHAT THIS RIDER OWES FOR THIS TRIP. One number, one derivation.
 *
 * BUGFIX (reported three ways: "heavy cargo doesn't change the total", "the hub
 * said 36 and the tracking page said 8", "the receipt says one seat at 8 while
 * the ride was 36"). Every surface was inventing its own answer:
 *
 *   group hub      trip.totalTripCostPesewas, or perSeat × members — client math
 *                  that structurally CANNOT contain a per-booking surcharge, so
 *                  the heavy-cargo line said "includes surcharge" next to a
 *                  number that did not
 *   payment screen the same client guess, while `initiatePayment` charged
 *                  booking + siblings — display and charge were two numbers
 *   tracking       Σ of the rider's booking rows (correct, and the only one)
 *   receipt        the driver's own reduce over whatever rows it could see
 *
 * The rider's obligation is not derivable from the trip; it is the SUM OF THE
 * BOOKING ROWS THEY OWN, which is where every surcharge, discount and covered
 * seat already lives. This returns exactly that, plus the components broken out
 * so a screen can name them WITHOUT adding anything up itself. No caller may
 * re-derive a total from a per-seat price again.
 *
 * `seatOccupyingWhere()` and not "not cancelled": a released hold, a no-show or
 * a refund is not money this rider owes.
 */
async function getTripFareForRider(tripId, userId, { tx = prisma, bookingId = null } = {}) {
  const SELECT = {
    id: true,
    userId: true,
    seatNumber: true,
    fareAmountPesewas: true,
    deviationSurchargePesewas: true,
    heavyCargo: true,
    isCoveredByLead: true,
    paymentStatus: true,
    paymentMethod: true,
    status: true,
    seats: true,
  };
  const group = await tx.rideGroup.findUnique({
    where: { tripId },
    select: { isCoverAll: true, leadPassengerId: true },
  });
  const isCoverAll = !!(group?.isCoverAll && group.leadPassengerId === userId);

  /**
   * The rows this rider is settling — THE SAME SET `initiatePayment` charges for
   * and `confirmPayment` marks paid (payments.service.js: the booking in hand,
   * plus every other still-held seat on the trip when its owner is the cover-all
   * lead). It has to be the same set, or the group hub shows one number and the
   * gateway takes another, which is the whole class of defect this function
   * exists to end.
   *
   * `bookingId` scopes it to one checkout — pass it wherever a specific booking
   * is about to be paid for. Omitted (the tracking page, a receipt), the answer is
   * the rider's whole obligation on the trip, which for anyone who is not booking
   * for guests is the same rows.
   */
  const own = bookingId
    ? { id: bookingId, userId, ...seatOccupyingWhere() }
    : { userId, ...seatOccupyingWhere() };
  const bookings = await tx.booking.findMany({
    where: isCoverAll ? { tripId, OR: [own, { status: 'SEAT_HELD' }] } : { tripId, ...own },
    select: SELECT,
  });

  const totalPesewas = sum(...bookings.map((b) => b.fareAmountPesewas || 0));
  const cargoSurchargePesewas = sum(...bookings.map(cargoSurchargeFor));
  const deviationSurchargePesewas = sum(...bookings.map((b) => b.deviationSurchargePesewas || 0));
  // SEATS, not rows — an on-demand party of three is one row of three seats.
  const seats = (rows) => sumSeats(rows);
  const seatCount = seats(bookings);
  // The clean unit price: the total with the extras taken back out. Derived FROM
  // the total rather than the total being derived from it, so the two can never
  // disagree by a rounding step.
  const baseTotal = totalPesewas - cargoSurchargePesewas - deviationSurchargePesewas;
  const perSeatPesewas = seatCount > 0 ? Math.round(baseTotal / seatCount) : 0;

  // "Committed" is the honest word for a cash seat: the rider has confirmed the
  // booking and owes the driver on boarding, but no money has moved yet. A
  // SEAT_HELD row is neither — it is a reservation with a timer on it.
  const isCommitted = (b) =>
    b.paymentStatus === 'PAID' || ['CONFIRMED', 'BOARDED', 'COMPLETED'].includes(b.status);

  return {
    currency: 'GHS',
    /** THE number. What this rider owes / has paid for this trip. */
    totalPesewas,
    seatCount,
    perSeatPesewas,
    cargoSurchargePesewas,
    deviationSurchargePesewas,
    committedSeatCount: seats(bookings.filter(isCommitted)),
    paidSeatCount: seats(bookings.filter((b) => b.paymentStatus === 'PAID')),
    heldSeatCount: seats(bookings.filter((b) => b.status === 'SEAT_HELD')),
    coveredSeatCount: seats(bookings.filter((b) => b.isCoveredByLead)),
    seatNumbers: bookings.map((b) => b.seatNumber).filter((n) => n != null).sort((a, b) => a - b),
    isCoverAll,
    /** Seats on this trip owned by somebody else that this rider is covering. */
    seatsCoveredForOthers: seats(bookings.filter((b) => b.userId !== userId)),
  };
}

async function cancelBooking(bookingId, userId, { reason, note } = {}) {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: { trip: { select: { status: true } } },
  });
  if (!booking) throw new NotFoundError('Booking');
  /**
   * OWNERSHIP, WITH NO NULL ESCAPE HATCH.
   *
   * SECURITY FIX. This read `if (booking.userId !== null && booking.userId !==
   * userId) throw` — so when `userId` WAS null the check passed and any
   * authenticated rider could cancel the booking, given only its id.
   *
   * The comment justified it as "guest bookings have userId=null", but that is
   * not where guest bookings come from. A rider booking on someone else's
   * behalf gets the BOOKER's userId plus guestName/guestPhone (see the
   * `passenger` handling in rides.service). The only rows with a null userId
   * are the driver's own offline/cash passengers, created by `addCashNoPhone` —
   * people who are not app users at all and whose seats a stranger has no
   * business releasing.
   *
   * Those are cancelled through the driver's endpoints, which authorise on trip
   * ownership. Nothing legitimate reaches this function with a null userId.
   */
  if (booking.userId === null || booking.userId !== userId) throw new ForbiddenError();
  if (riderCannotCancel(booking.trip?.status, [booking])) {
    throw new AppError('This ride has already happened — if something went wrong, raise it from the receipt.', 409, 'RIDE_ALREADY_TAKEN');
  }
  const paidError = () => new AppError('Cannot cancel a paid booking here. Contact support.', 400, 'BOOKING_PAID');
  if (booking.paymentStatus === 'PAID') throw paidError();

  // Conditional, so a payment that settles between the read above and this
  // write wins — an unconditional update cancelled a just-paid seat with no refund.
  const claimed = await prisma.booking.updateMany({
    where: { id: bookingId, paymentStatus: { not: 'PAID' }, status: { notIn: ['BOARDED', 'COMPLETED'] } },
    data: { status: 'CANCELLED', seatNumber: null },
  });
  if (claimed.count === 0) throw paidError();
  const updated = { ...booking, status: 'CANCELLED', seatNumber: null };

  /**
   * THE HOST WALKED AWAY, SO THE SEATS THEY WERE COVERING GO TOO.
   *
   * BUGFIX ("I chose book and invite my group, went back and chose book my
   * seat… the continue button was grayed out", then home showed a live card
   * for a ride I never booked). Leaving the group hub cancels the host's own
   * hold, but the seats pay-for-everyone had claimed stayed SEAT_HELD under
   * their account — the van looked full to them and they looked "on a ride".
   */
  if (!booking.isCoveredByLead && !booking.guestName) {
    try {
      const group = await prisma.rideGroup.findUnique({
        where: { tripId: booking.tripId },
        select: { id: true, isCoverAll: true, leadPassengerId: true },
      });
      if (group?.isCoverAll && group.leadPassengerId === userId) {
        await prisma.$transaction(async (tx) => {
          await syncCoveredSeatsTx(tx, booking.tripId, userId, false);
          await tx.rideGroup.update({ where: { id: group.id }, data: { isCoverAll: false } });
        });
      }
    } catch (err) {
      logger.warn(`Cover-all release failed for ${bookingId}: ${err.message}`);
    }
  }

  // If this was the last active booking on the trip and the trip hasn't started,
  // revert the trip status back to SCHEDULED so it still shows up in search
  try {
    const activeCount = await prisma.booking.count({
      where: {
        tripId: booking.tripId,
        ...seatOccupyingWhere(),
      },
    });
    if (activeCount === 0 && booking.trip?.status === 'FILLING') {
      await tripState.applyTransition(booking.tripId, 'SCHEDULED', {
        actor: tripState.ACTOR.SYSTEM,
        payload: { reason: 'LAST_BOOKING_RELEASED' },
      });
    }
  } catch (_) {
    // Non-blocking
  }

  return updated;
}

async function getUserBookings(userId, page = 1, limit = 20, status) {
  const take = Math.min(Math.max(1, parseInt(limit) || 20), 100);
  const skip = (Math.max(1, parseInt(page) || 1) - 1) * take;
  const where = { userId };
  if (status) {
    // Support comma-separated statuses: "CONFIRMED,SEAT_HELD,BOARDED"
    const statuses = status.split(',').map(s => s.trim()).filter(Boolean);
    if (statuses.length === 1) {
      where.status = statuses[0];
    } else if (statuses.length > 1) {
      where.status = { in: statuses };
    }
  }
  const [bookings, total] = await Promise.all([
    prisma.booking.findMany({
      where,
      include: {
        trip: {
          include: {
            route: true,
            driver: { select: { name: true, profilePhoto: true } },
            vehicle: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take,
    }),
    prisma.booking.count({ where }),
  ]);

  // Fetch passenger ratings (how driver rated each passenger) in a separate
  // query — Booking model has no direct Prisma relation to PassengerRating,
  // so we join on userId + tripId manually.
  let enrichedBookings = bookings;
  if (bookings.length > 0) {
    const tripIds = [...new Set(bookings.map(b => b.tripId))];
    const userIds = [...new Set(bookings.map(b => b.userId).filter(Boolean))];
    const passengerRatings = userIds.length > 0 && tripIds.length > 0
      ? await prisma.passengerRating.findMany({
          where: { userId: { in: userIds }, tripId: { in: tripIds } },
          select: { userId: true, tripId: true, stars: true },
        })
      : [];
    const ratingMap = new Map(
      passengerRatings.map(r => [`${r.userId}:${r.tripId}`, r.stars])
    );
    enrichedBookings = bookings.map(b => ({
      ...b,
      passengerRating: b.userId ? (ratingMap.get(`${b.userId}:${b.tripId}`) ?? null) : null,
    }));
  }

  return { bookings: enrichedBookings, total, page: Math.max(1, parseInt(page) || 1), totalPages: Math.ceil(total / take) };
}

async function getBooking(bookingId, userId) {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: {
      trip: { include: { route: true, driver: { select: { name: true, profilePhoto: true } } } },
    },
  });
  if (!booking) throw new NotFoundError('Booking');
  if (booking.userId !== userId) throw new ForbiddenError();

  /**
   * THE RECEIPT'S NUMBERS, FROM THE ONE DERIVATION.
   *
   * This is the endpoint the rider's trip-complete screen calls, and it returned
   * the bare `Booking` row. The screen wants a `fareBreakdown` — its API type has
   * declared one all along — so with none present it fell through to its own
   * fallback: one booking's `fareAmountPesewas`, with `seatCount` defaulting to 1.
   *
   * That is, precisely, "the trip complete page says the gross fare was 1 seat
   * priced at 8 cedis, meanwhile the ride is 36 paid". The 8 was a single seat's
   * fare (floored to the per-seat minimum) and the "1 seat" was the client's
   * hardcoded default — because a cover-all host owns ONE BOOKING PER COVERED
   * SEAT, and this endpoint only ever looked at one of them.
   *
   * `getTripFareForRider` is the single fare derivation the group hub, the
   * tracking page and the cancellation quote all already use, so attaching it
   * here is what makes the receipt agree with every other screen instead of
   * being a fifth opinion. Field names match the client's declared contract
   * (`total`, not `totalPesewas`) — the mismatch is why even the cancellation
   * path's `fareBreakdown` was being ignored.
   *
   * Best-effort: a receipt that cannot price itself is still a valid receipt, and
   * the client keeps its fallback for exactly that case.
   */
  let fareBreakdown = null;
  try {
    const f = await getTripFareForRider(booking.tripId, userId, { bookingId });
    const surcharges = (f.cargoSurchargePesewas || 0) + (f.deviationSurchargePesewas || 0);
    // Settled tips, not a hardcoded 0: a tip the driver was paid must show on
    // the receipt (run 46902192220 #21). `settleTip` marks them SUCCESS.
    const tips = await prisma.paymentTransaction.aggregate({
      where: { bookingId, gatewayResponse: 'TIP', status: 'SUCCESS' },
      _sum: { amountPesewas: true },
    });
    fareBreakdown = {
      total: f.totalPesewas,
      seatCount: f.seatCount,
      perSeatPesewas: f.perSeatPesewas,
      surcharges,
      baseFarePesewas: f.totalPesewas - surcharges,
      cargoSurchargePesewas: f.cargoSurchargePesewas,
      deviationSurchargePesewas: f.deviationSurchargePesewas,
      seatNumbers: f.seatNumbers,
      isCoverAll: f.isCoverAll,
      // The rider is not billed a platform fee — commission is taken from the
      // driver's side — so this is 0 rather than a number invented to fill a field.
      platformFeePesewas: 0,
      discount: 0,
      tip: tips._sum.amountPesewas ?? 0,
      currency: f.currency,
    };
  } catch (err) {
    logger.warn(`[bookings] fareBreakdown unavailable for ${bookingId}: ${err.message}`);
  }

  return { ...booking, fareBreakdown };
}

async function rateBooking(userId, bookingId, { rating, comment }) {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: { trip: { include: { driver: { select: { name: true, fcmToken: true } } } }, user: { select: { name: true } } }
  });
  if (!booking) throw new NotFoundError('Booking');
  if (booking.userId !== userId) throw new ForbiddenError('Not authorized');

  /**
   * YOU MAY ONLY RATE A RIDE THAT HAPPENED.
   *
   * There was no state check here at all — existence, ownership and the 1-5
   * range were the only gates. So a rider could rate a driver on a trip that was
   * CANCELLED before the driver ever arrived, on a request that expired with no
   * driver attached, or on a seat they were marked NO_SHOW for.
   *
   * That is not a cosmetic data-quality problem. `rating-integrity.service`
   * feeds driver averages into the go-online gate AND the dispatch ranking, so a
   * one-star rating on a ride that never took place can suppress a driver's
   * eligibility for real work. It is also the obvious griefing vector: cancel,
   * rate one star, repeat.
   *
   * `trip.status === 'COMPLETED'` is the authority — `Trip.status` is the
   * lifecycle, per the state-machine contract. The booking is checked separately
   * because a trip can complete while THIS passenger never travelled (their seat
   * was released as NO_SHOW, cancelled or refunded).
   */
  if (booking.trip?.status !== 'COMPLETED') {
    throw new AppError(
      'You can only rate a trip after it has been completed',
      400,
      'TRIP_NOT_COMPLETED',
    );
  }
  if (SEAT_RELEASING_STATUSES.includes(booking.status)) {
    throw new AppError(
      'This booking was not travelled, so it cannot be rated',
      400,
      'BOOKING_NOT_TRAVELLED',
    );
  }

  const stars = Number(rating);
  // `Number.isInteger` — the message promised an integer and the check never
  // enforced it, so 4.5 stars was accepted and stored.
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
    throw new AppError('Stars must be an integer between 1 and 5', 400);
  }

  /**
   * ── A RATING IS CAST ONCE ───────────────────────────────────────────────
   *
   * BUGFIX ("you need to make sure that rating the trip is dynamic and
   * completely wired on that page, because what if I already rated the trip? It
   * means I can override the rating there, which is wrong").
   *
   * This was an `upsert` whose `update` branch silently replaced the stars and
   * the comment. Two things wrong with that, and the second is the serious one:
   *
   *   1. The client had no way to know a rating existed — there was no read for
   *      it — so it always drew an empty five-star row and any rider who
   *      re-opened a completed trip was invited to rate it again from scratch.
   *      Tapping three stars on a ride they had given five to silently
   *      rewrote it.
   *   2. A driver's average is money. A rating that can be quietly changed
   *      after the fact, from a screen the rider can reach from their history
   *      at any time, is a rating a driver cannot rely on — and
   *      `rating-integrity.service` is built on the assumption that each
   *      (user, trip) pair contributes exactly one considered verdict.
   *
   * So the write is now a `create` that refuses a second one, and `getMyRating`
   * below is how the client knows which state to draw. A rider who genuinely
   * needs a rating changed goes through support, where it is a deliberate act
   * with a record, rather than a stray tap on a receipt.
   */
  const existing = await prisma.driverRating.findUnique({
    where: { userId_tripId: { userId, tripId: booking.tripId } },
    select: { stars: true, comment: true, createdAt: true },
  });
  if (existing) {
    throw new AppError(
      `You already rated this trip ${existing.stars} out of 5. Contact support if that needs to change.`,
      409,
      'ALREADY_RATED',
    );
  }

  const driverRating = await prisma.driverRating.create({
    data: {
      driverId: booking.trip.driverId,
      userId,
      tripId: booking.trip.id,
      stars,
      comment: typeof comment === 'string' ? comment.trim().slice(0, 1000) || null : null,
    },
  }).catch((err) => {
    // A double tap passes the check above twice; the unique index answers the
    // second — as "already rated", not the generic "already in use on another account".
    if (err.code === 'P2002') throw new AppError('You already rated this trip.', 409, 'ALREADY_RATED');
    throw err;
  });

  // ── Push notification to driver ───────────────────────────────────
  setImmediate(async () => {
    try {
      const pushService = require('../../services/push.service');
      const riderName = booking.user?.name || 'A rider';
      const starEmoji = ['', '⭐', '⭐⭐', '⭐⭐⭐', '⭐⭐⭐⭐', '⭐⭐⭐⭐⭐'][stars] || '⭐';
      if (booking.trip?.driver?.fcmToken) {
        await pushService.sendPush(
          booking.trip.driver.fcmToken,
          `🚀 New rating: ${stars}/5`,
          `${riderName} rated you ${starEmoji}`,
          { type: 'DRIVER_RATING', tripId: booking.tripId, stars: String(stars) },
        );
      }
    } catch (err) {
      // Non-blocking
    }
  });

  return driverRating;
}

/**
 * The rating THIS rider already gave for the trip a booking belongs to.
 *
 * The client had no way to ask this, which is why the receipt screen always
 * offered a blank rating form — see the note in `rateBooking`. Returns `null`
 * rather than throwing when there is none: "not rated yet" is the ordinary
 * answer, not an error.
 *
 * Scoped to the caller's own booking, so this can never read somebody else's
 * verdict on a shared trip.
 */
async function getMyRating(userId, bookingId) {
  const booking = await prisma.booking.findFirst({
    where: { id: bookingId, userId },
    select: { tripId: true },
  });
  if (!booking?.tripId) return null;

  const rating = await prisma.driverRating.findUnique({
    where: { userId_tripId: { userId, tripId: booking.tripId } },
    select: { stars: true, comment: true, createdAt: true },
  });
  return rating ?? null;
}

async function applyPromoCode(userId, bookingId, code) {
  return prisma.$transaction(async (tx) => {
    // Row lock: two applies at once both read "no promo yet" — the redemption
    // was counted twice, or a second code overwrote the first after it was counted.
    await tx.$queryRaw`SELECT id FROM "Booking" WHERE id = ${bookingId} FOR UPDATE`;
    const booking = await tx.booking.findUnique({
      where: { id: bookingId },
      include: { trip: true }
    });
    if (!booking) throw new NotFoundError('Booking');
    if (booking.userId !== userId) throw new ForbiddenError();
    if (booking.paymentStatus === 'PAID') {
      throw new AppError('Cannot apply promo to a paid booking', 400);
    }
    // Before boarding only: a cash seat's commission is taken at boarding, and a
    // dead booking has nothing to discount.
    if (!['PENDING', 'SEAT_HELD', 'CONFIRMED'].includes(booking.status)) {
      throw new AppError('A promo can only be added before the ride starts.', 400, 'PROMO_TOO_LATE');
    }
    if (booking.promotionId) {
      throw new AppError('Booking already has a promo code applied', 400);
    }

    const promo = await tx.promotion.findUnique({ where: { code } });
    if (!promo) throw new NotFoundError('Promotion');
    if (!promo.active || promo.expiry < new Date()) {
      throw new AppError('Promotion is inactive or expired', 400);
    }
    if (promo.maxRedemptions != null && promo.usageCount >= promo.maxRedemptions) {
      throw new AppError('Promo code has reached its usage limit', 400);
    }

    // Calculate discount
    // Whole pesewas: 4550 × 15% is 682.5, and `fareAmountPesewas` is an Int
    // column — the unrounded write threw and the promo never landed.
    let discount = Math.round((booking.fareAmountPesewas * promo.discountPercent) / 100);
    if (discount > promo.maxDiscountPesewas) {
      discount = promo.maxDiscountPesewas;
    }

    const newFare = Math.max(0, booking.fareAmountPesewas - discount);

    // Per-rider limit (`perUserLimit`, default 1; null = reusable). Without it
    // a single account could spend a global code on every booking it made.
    if (promo.perUserLimit != null) {
      const usedBefore = await tx.booking.count({
        where: {
          userId,
          promotionId: promo.id,
          id: { not: bookingId },
          status: { notIn: ['CANCELLED', 'EXPIRED'] },
        },
      });
      if (usedBefore >= promo.perUserLimit) {
        throw new AppError(
          promo.perUserLimit === 1
            ? 'You have already used this promo code'
            : `You have used this promo code the maximum ${promo.perUserLimit} times`,
          400,
          'PROMO_ALREADY_USED',
        );
      }
    }

    // The limit checked AND taken in one statement. Read-then-increment let
    // two riders at the last redemption both through.
    if (promo.maxRedemptions != null) {
      const taken = await tx.promotion.updateMany({
        where: { id: promo.id, usageCount: { lt: promo.maxRedemptions } },
        data: { usageCount: { increment: 1 } },
      });
      if (taken.count === 0) throw new AppError('Promo code has reached its usage limit', 400);
    } else {
      await tx.promotion.update({ where: { id: promo.id }, data: { usageCount: { increment: 1 } } });
    }

    /**
     * THE PLATFORM PAYS FOR ITS PROMO, NOT THE DRIVER.
     *
     * Driver pay is `fare − stored commission` everywhere. Lowering the fare
     * and leaving the commission as quoted made every discount come straight
     * out of the driver's earnings. The commission absorbs the discount; what
     * it cannot absorb (commission floors at 0 — the money schemas reject
     * negatives) is recorded as `promoSubsidyPesewas` and credited to the
     * driver at settlement. Driver pay is therefore unchanged by any promo.
     */
    const commission = booking.commissionAmountPesewas ?? 0;
    const absorbed = Math.min(commission, discount);
    const updatedBooking = await tx.booking.update({
      where: { id: bookingId },
      data: {
        promotionId: promo.id,
        fareAmountPesewas: newFare,
        commissionAmountPesewas: commission - absorbed,
        promoSubsidyPesewas: discount - absorbed,
      },
    });

    return { booking: updatedBooking, discountAppliedPesewas: discount };
  });
}

/**
 * Trip statuses that still count as "the rider is on a live trip".
 *
 * BUGFIX — this list used to be
 *   ['SCHEDULED', 'FILLING', 'DRIVER_EN_ROUTE', 'IN_PROGRESS']
 * and it was missing BOTH:
 *
 *   * ARRIVED_AT_PICKUP — the driver has pulled up but nobody has moved yet.
 *   * CONFIRMED — set by confirmPayment once a trip reaches MIN_OCCUPANCY_TO_DEPART.
 *
 * So from the instant the driver tapped "I've arrived", this endpoint reported
 * that the rider had NO active booking. Downstream that read as "the trip is
 * over": the home screen's live-trip card lost its data, and the rider's
 * tracking screen (which inferred completion from a missing active booking)
 * pushed them into the arrived + rate-your-trip flow mid-ride. Reported as three
 * separate defects — the wrong live-trip card, "showed me an arrived safely page
 * during a live trip", and "clicking I've arrived ended the ride" — all from this
 * one array.
 *
 * Derive it by exclusion so a newly-added mid-trip status can never silently
 * fall out of it again: everything that is not terminal is live.
 */
/*
 * The trip half of "live" is no longer an exclusion list kept here: it is
 * `tripState.liveForRiderWhere()`, built from the state machine's own status
 * sets, so it cannot drift from TripStatus — and it adds the departure window
 * (an upcoming seat is not the active ride).
 */

/**
 * A HELD SEAT IS NOT A RIDE.
 *
 * BUGFIX ("I chose to book a trip and invite my group, went to the invite page,
 * came back — it showed my seat was booked and the live card was on the home
 * screen. I didn't finish booking the ride.")
 *
 * Generating an invite holds seats at SEAT_HELD so nobody else can take them
 * while the host shares the link. That is a reservation with a timer on it, not
 * a booking: no money has moved and the host has not committed to anything. But
 * this query excluded only the TERMINAL statuses, so a hold read as the rider's
 * active ride — the home screen drew the live-trip card for it and the seat map
 * showed the seat as theirs, for a trip they had not booked.
 *
 * Allow-list instead of deny-list, because the failure mode of getting this
 * wrong is claiming a ride exists. CONFIRMED covers cash bookings, whose
 * paymentStatus stays PENDING by design, so this does not require payment to
 * have cleared — only that the rider actually committed to the seat.
 */
const LIVE_BOOKING_STATUSES = ['CONFIRMED', 'PAID', 'BOARDED'];

async function getActiveBooking(userId) {
  const booking = await prisma.booking.findFirst({
    where: {
      userId,
      status: { in: LIVE_BOOKING_STATUSES },
      // Same window as rides/active — an upcoming seat is not the active one.
      trip: tripState.liveForRiderWhere(),
    },
    include: {        trip: {
          include: {
            route: true,
            driver: { select: { name: true, profilePhoto: true } }, // phone intentionally excluded — use contact relay
            vehicle: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    return booking ?? null;
}

/**
 * The mobile-money networks a charge can actually name — mirrors
 * `MOBILE_MONEY_PROVIDERS` in payments/paystack.client.js. `CASH`, `CARD` and
 * `WALLET` are payment METHODS but not networks, which is the distinction the
 * tip flow used to miss.
 */
const MOMO_METHODS = new Set(['MOMO_MTN', 'MOMO_TELECEL', 'MOMO_AIRTELTIGO']);
const DEFAULT_TIP_MOMO_METHOD = 'MOMO_MTN';

async function tipDriver(userId, bookingId, { amountPesewas, phone }) {
  const { v4: uuidv4 } = require('uuid');
  const paystack = require('../payments/provider');

  // A tip arrives from the client, so it is guarded rather than trusted:
  // `assertPesewas` rejects NaN, negatives, fractions (which would mean the
  // app is still sending cedis) and absurd amounts.
  assertPesewas(amountPesewas, 'tip amount', { client: true });
  if (amountPesewas <= 0) throw new AppError('Tip amount must be greater than 0', 400);

  const prepared = await prisma.$transaction(async (tx) => {
    const booking = await tx.booking.findUnique({
      where: { id: bookingId },
      include: { user: true, trip: { include: { driver: { select: { fcmToken: true } } } } },
    });
    if (!booking) throw new NotFoundError('Booking');
    if (booking.userId !== userId) throw new ForbiddenError();

    /**
     * A TIP IS FOR A RIDE THAT HAPPENED. This had no state check either, and
     * unlike a stray rating this one moves real money: a rider whose trip was
     * cancelled — or who was marked NO_SHOW, or whose seat was refunded — could
     * be charged a MoMo tip for a driver who never carried them. Same gate as
     * `rateBooking`, for the same reason.
     */
    if (booking.trip?.status !== 'COMPLETED') {
      throw new AppError(
        'You can only tip after the trip has been completed',
        400,
        'TRIP_NOT_COMPLETED',
      );
    }
    if (SEAT_RELEASING_STATUSES.includes(booking.status)) {
      throw new AppError(
        'This booking was not travelled, so it cannot be tipped',
        400,
        'BOOKING_NOT_TRAVELLED',
      );
    }

    const reference = `eyego_tip_${uuidv4().replace(/-/g, '').slice(0, 16)}`;
    const email = booking.user?.email || `${booking.user.phone}@eyego.app`;
    const payPhone = phone || booking.user.phone;

    /**
     * A TIP IS ITS OWN PAYMENT — IT DOES NOT INHERIT THE RIDE'S METHOD.
     *
     * BUGFIX. This passed `booking.paymentMethod` straight into a mobile-money
     * charge. On the most common booking in this market that value is `CASH`,
     * which is not a MoMo provider, so `initiateMomoCharge` threw
     * "Unsupported MoMo method: CASH" and the rate-and-tip screen answered every
     * cash rider with a 500. `CARD` and `WALLET` fail the same way, for the same
     * reason: none of them names a network.
     *
     * The ride's method says how the FARE was settled, which is finished
     * business by the time anyone is tipping. A tip is charged to a MoMo wallet
     * on the phone number given, so the only thing worth inheriting is the
     * network — and only when the ride was itself paid by MoMo.
     */
    // The NUMBER names the network — a MoMo wallet is the SIM. It wins over
    // the booking's stored method, which `normalizePaymentMethod` writes as
    // MOMO_MTN for every bare "MOMO": defaulting to that sent a Telecel or
    // AirtelTigo rider's tip prompt to a network they are not on.
    const method =
      paystack.momoMethodForPhone(payPhone) ??
      (MOMO_METHODS.has(booking.paymentMethod) ? booking.paymentMethod : DEFAULT_TIP_MOMO_METHOD);

    // The intent is written FIRST, inside the transaction: a charge with no
    // record of it is money nobody can trace back to a driver.
    await tx.paymentTransaction.create({
      data: {
        bookingId,
        userId: booking.userId,
        amountPesewas,
        status: 'INTENT',
        paystackRef: reference,
        gatewayResponse: 'TIP',
      },
    });
    return { reference, email, payPhone, method };
  });

  /**
   * The gateway call OUTSIDE the transaction. It used to run inside one, and
   * Paystack's 30 s timeout outlives Prisma's 5 s transaction: a slow prompt
   * charged the rider and then rolled back the only record of it.
   */
  const payments = require('../payments/payments.service');
  if (env.PAYMENTS_SIMULATED || paystack.isMock) {
    // No gateway will call back — settle now, as every simulated charge does.
    await payments.settleTip(prepared.reference);
    return { reference: prepared.reference, simulated: true, status: 'success' };
  }
  try {
    const result = await paystack.initiateMomoCharge({
      email: prepared.email,
      amountPesewas,
      phone: prepared.payPhone,
      method: prepared.method,
      reference: prepared.reference,
      metadata: { bookingId, userId, type: 'TIP' },
    });
    // The driver hears about it when the money lands (`settleTip`), not now.
    return { reference: prepared.reference, ...result };
  } catch (err) {
    await prisma.paymentTransaction.updateMany({
      where: { paystackRef: prepared.reference, status: 'INTENT' },
      data: { status: 'FAILED' },
    });
    throw err;
  }
}

/**
 * The rider's open dispute on this trip, if any: a filed report had no status
 * anywhere and the form opened blank again (run 48542700642 #25). Same either-id
 * lookup as submitDispute.
 */
async function getOpenDispute(userId, bookingId) {
  const booking = await prisma.booking.findFirst({
    where: { OR: [{ id: bookingId }, { tripId: bookingId, userId }] },
    select: { tripId: true, userId: true },
    orderBy: { createdAt: 'desc' },
  });
  if (!booking || booking.userId !== userId) return null;
  return prisma.supportTicket.findFirst({
    where: { userId, tripId: booking.tripId, category: { in: ['TRIP', 'SAFETY'] }, status: { notIn: ['CLOSED', 'RESOLVED'] } },
    select: { id: true, status: true, subject: true, createdAt: true },
    orderBy: { createdAt: 'desc' },
  });
}

async function submitDispute(userId, bookingId, { type, description }) {
  type = String(type ?? '').trim().slice(0, 60) || 'Other';
  description = typeof description === 'string' ? description.trim().slice(0, 2000) : '';
  /**
   * EITHER ID. BUGFIX: every caller in the rider app is on `/ride/[id]/…`,
   * where `[id]` is the TRIP id, and posts it here as `:bookingId`. Looked up
   * as a booking id it matched nothing, so every dispute — "I was there",
   * "incorrect fare", "unsafe driving" — answered 404 "Booking not found".
   */
  const booking = await prisma.booking.findFirst({
    where: { OR: [{ id: bookingId }, { tripId: bookingId, userId }] },
    include: { trip: { select: { shortId: true, driverId: true, driver: { select: { fcmToken: true } } } } },
    orderBy: { createdAt: 'desc' },
  });
  if (!booking) throw new NotFoundError('Booking');
  if (booking.userId !== userId) throw new ForbiddenError();

  const subject = `Dispute — ${type} — Booking #${bookingId.slice(0, 8)}`;
  /**
   * A COMPLAINT ABOUT THE DRIVER IS NOT THE DRIVER'S TO READ.
   *
   * "Unsafe driving" and "Rude conduct" were filed exactly like a fare
   * query: the accused driver was pushed the rider's words, could open the
   * whole thread and reply into it — while knowing where that rider is picked
   * up. Support sees it (driverId still names who it is about); the driver's
   * ticket list and reply exclude SAFETY, and nobody pushes them.
   */
  const aboutDriver = /unsafe|rude|conduct|harass|safety|assault|threat|inappropriate/i.test(String(type ?? ''));
  const category = aboutDriver ? 'SAFETY' : 'TRIP';

  // One open dispute per trip and kind: there was no check at all, so every
  // tap filed another ticket and pushed the driver again.
  return singleFlight(`dispute:${userId}:${booking.tripId}:${category}`, async () => {
    const open = await prisma.supportTicket.findFirst({
      where: { userId, tripId: booking.tripId, category, status: { notIn: ['CLOSED', 'RESOLVED'] } },
      select: { id: true },
    });
    if (open) throw new AppError('You already have an open dispute about this trip — add to it from Help.', 409, 'ALREADY_DISPUTED');

    const ticket = await prisma.$transaction(async (tx) => {
      const t = await tx.supportTicket.create({
        data: {
          userId,
          tripId: booking.tripId,
          // Was never set, despite the schema having a dedicated driverId
          // column for exactly this — the driver-side ticket list had no real
          // way to associate a dispute with the trip it was about (it fell
          // back to matching on a shared phone number between accounts, which
          // only works by coincidence). Priority/category also defaulted to
          // MEDIUM/GENERAL, so a rider-safety dispute sorted identically to a
          // routine "how does this work" question.
          driverId: booking.trip?.driverId ?? null,
          subject,
          status: 'OPEN',
          priority: aboutDriver ? 'URGENT' : 'HIGH',
          category,
        },
      });

      await tx.ticketMessage.create({
        data: {
          ticketId: t.id,
          senderId: userId,
          senderRole: 'USER',
          text: `Issue type: ${type}\n\nDescription: ${description || 'No description provided.'}`,
        },
      });

      return t;
    });

    // Notify the driver so a dispute is impossible to miss, not just something
    // that shows up if they happen to open their tickets list.
    if (!aboutDriver && booking.trip?.driver?.fcmToken) {
      const pushService = require('../../services/push.service');
      pushService.sendPush(
        booking.trip.driver.fcmToken,
        'A rider filed a dispute about your trip',
        `${type}${description ? ` — ${description.slice(0, 80)}` : ''}`,
        { type: 'DISPUTE', ticketId: ticket.id },
      ).catch(() => {});
    }

    return ticket;
  });
}

/**
 * "I LEFT MY PHONE IN THE CAR."
 *
 * Lost item used to be a ticket category the driver never heard about — support
 * had to ring round. Now (Uber's flow): from a finished trip, within
 * LOST_ITEM_DAYS, the rider describes it; a LOST_ITEM ticket names the trip and
 * its driver, the driver is pushed and sees it in their away sheet / Lost items
 * list, answers Found / Not in my car (a ticket message the rider is told
 * about), and the two can message on the trip chat, which stays open after a
 * trip for exactly this.
 */
const LOST_ITEM_DAYS = 7;

async function reportLostItem(userId, tripId, description) {
  const text = String(description ?? '').replace(/\s+/g, ' ').trim().slice(0, 1000);
  if (text.length < 3) throw new AppError('Say what you lost — colour, brand, where you sat.', 400, 'DESCRIPTION_REQUIRED');
  const booking = await prisma.booking.findFirst({
    // A seat that rode. A booking cancelled before departure is still a row on
    // the trip, and it let someone who was never in the car message the driver.
    where: { tripId, userId, status: 'COMPLETED' },
    select: {
      id: true,
      trip: { select: { id: true, shortId: true, status: true, completedAt: true, driverId: true, driver: { select: { fcmToken: true } } } },
    },
  });
  if (!booking) throw new NotFoundError('Trip');
  const t = booking.trip;
  if (t.status !== 'COMPLETED' || !t.driverId) throw new AppError('Lost items can be reported once a trip has finished.', 409, 'TRIP_NOT_FINISHED');
  if (t.completedAt && Date.now() - new Date(t.completedAt).getTime() > LOST_ITEM_DAYS * 86_400_000) {
    throw new AppError(`It’s been more than ${LOST_ITEM_DAYS} days — contact support from Help instead.`, 409, 'TOO_LATE');
  }
  // Single-flight: the check below and the create were two steps, so a double
  // tap filed two tickets and pushed the driver twice.
  const ticket = await singleFlight(`lost-item:${userId}:${tripId}`, async () => {
    const open = await prisma.supportTicket.findFirst({ where: { userId, tripId, category: 'LOST_ITEM', status: { not: 'CLOSED' } }, select: { id: true } });
    if (open) throw new AppError('You’ve already reported a lost item on this trip — check Help for replies.', 409, 'ALREADY_REPORTED');

    return prisma.$transaction(async (tx) => {
      const created = await tx.supportTicket.create({
        data: { userId, driverId: t.driverId, tripId, subject: `Lost item — Trip #${String(t.shortId ?? tripId).slice(0, 8)}`, status: 'OPEN', priority: 'HIGH', category: 'LOST_ITEM' },
      });
      await tx.ticketMessage.create({ data: { ticketId: created.id, senderId: userId, senderRole: 'USER', text } });
      return created;
    });
  });

  require('../../services/push.service')
    .sendPush(t.driver?.fcmToken, 'A rider left something in your car', text.length > 100 ? `${text.slice(0, 97)}…` : text, {
      type: 'LOST_ITEM_REPORTED', ticketId: ticket.id, tripId,
    })
    .catch(() => {});
  return { ticketId: ticket.id };
}

async function generateInvite(bookingId, userId) {
  const booking = await prisma.booking.findFirst({
    where: { id: bookingId, userId },
    include: { trip: { select: { id: true, status: true, maxSeats: true } } },
  });
  if (!booking) throw new NotFoundError('Booking');

  // Upsert: create group if it doesn't exist, otherwise return existing
  const group = await prisma.rideGroup.upsert({
    where: { tripId: booking.tripId },
    update: {},
    create: {
      tripId: booking.tripId,
      leadPassengerId: userId,
      shareToken: crypto.randomBytes(12).toString('hex'),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000), // 24h
    },
  });

  const inviteLink = inviteUrl(group.shareToken);
  return { inviteToken: group.shareToken, inviteLink };
}

// Regenerate a new share token for an existing ride group (token rotation).
// This invalidates the old invite link — any previously shared link will
// stop working. Useful if the old token was leaked or compromised.
async function regenerateInvite(bookingId, userId) {
  const booking = await prisma.booking.findFirst({
    where: { id: bookingId, userId },
    include: { trip: { select: { id: true, group: true } } },
  });
  if (!booking) throw new NotFoundError('Booking');
  if (!booking.trip.group) {
    // No group exists yet — delegate to generateInvite instead of erroring
    return generateInvite(bookingId, userId);
  }

  const group = await prisma.rideGroup.update({
    where: { id: booking.trip.group.id },
    data: {
      shareToken: crypto.randomBytes(12).toString('hex'),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    },
  });

  const inviteLink = inviteUrl(group.shareToken);
  return { inviteToken: group.shareToken, inviteLink };
}

async function getGroup(bookingId, userId) {
  const booking = await prisma.booking.findFirst({
    where: { id: bookingId, userId },
    include: {
      trip: {
        include: {
          group: true,
          bookings: {
            where: { ...seatOccupyingWhere() },
            include: { user: { select: { id: true, name: true, profilePhoto: true } } },
            orderBy: { createdAt: 'asc' },
          },
        },
      },
    },
  });
  if (!booking) throw new NotFoundError('Booking');

  const group = booking.trip.group;
  const inviteLink = group ? inviteUrl(group.shareToken) : '';

  // The group hub's money, computed here rather than on the phone. See
  // getTripFareForRider — the hub used to multiply a per-seat price by the
  // member count, which is why toggling heavy cargo moved a booking row and
  // nothing on screen.
  // Scoped to THIS booking, so the figure is exactly what pressing Pay will
  // charge for it (see getTripFareForRider).
  const fare = await getTripFareForRider(booking.tripId, userId, { bookingId });

  const members = booking.trip.bookings
    .filter(b => b.userId !== userId) // exclude the requesting user (shown as "You")
    .map(b => ({
      bookingId: b.id,
      // Guest first — a booking made for someone else carries both, and the
      // person in the seat is the one the driver needs named.
      passengerName: b.guestName ?? b.user?.name ?? 'Passenger',
      avatarUrl: b.user?.profilePhoto ?? null,
      seatNumber: b.seatNumber,
      joinedAt: b.createdAt.toISOString(),
    }));

  return {
    id: group?.id ?? '',
    inviteToken: group?.shareToken ?? '',
    inviteLink,
    hostBookingId: bookingId,
    members,
    maxSize: booking.trip.maxSeats,
    isCoverAll: !!group?.isCoverAll,
    // Every number the hub renders, already added up. Integer pesewas.
    fare,
  };
}

async function joinGroup(shareToken) {
  const group = await prisma.rideGroup.findUnique({
    where: { shareToken },
    // BUGFIX: the Route model field is `destinationName`, not `destName`. The old
    // select referenced a non-existent field, so Prisma threw on every call and
    // EVERY joiner saw "Invalid Link" — the join flow was fully broken. We also
    // include the coords + baseFarePesewas/seat fields the join screen renders.
    include: {
      trip: {
        include: { route: { select: { id: true, name: true, originName: true, destinationName: true, originLat: true, originLng: true, destLat: true, destLng: true } } },
      },
    },
  });
  if (!group) throw new NotFoundError('Invite link is invalid');
  if (group.expiresAt < new Date()) throw new AppError('This invite link has expired', 410, 'INVITE_EXPIRED');

  return { tripId: group.tripId, trip: group.trip };
}

module.exports = { getOpenDispute,
  previewSeatFare,
  routeLineForTrip,
  priceSeat, bookSeat, walkUpBook, resolveWalkUp, normalizePaymentMethod, createRideGroup, generateInvite, regenerateInvite, getGroup, joinGroup, cancelBooking, getUserBookings, getBooking, rateBooking, getMyRating, applyPromoCode, getActiveBooking, tipDriver, submitDispute, reportLostItem, recomputeBookingAddons, getTripFareForRider, cargoSurchargeFor };
