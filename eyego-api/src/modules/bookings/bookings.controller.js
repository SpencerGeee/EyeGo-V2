'use strict';

const { formatGhs, assertPesewas, percentOf } = require('../../utils/money');

const bookingsService = require('./bookings.service');
const prisma = require('../../config/database');
const { ok, created } = require('../../utils/response');
const { AppError } = require('../../utils/errors');

const updatePickup = async (req, res) => {
  const { lat, lng, address } = req.body;
  // Validated (validate.js runs express-validator checks before this handler) — lat/lng must
  // be finite numbers if present, so a malformed request 400s instead of writing NaN into
  // the booking's fareAmountPesewas/commissionAmountPesewas.
  const booking = await bookingsService.recomputeBookingAddons(req.params.bookingId, req.user.userId, {
    pickupLat: lat != null ? Number(lat) : undefined,
    pickupLng: lng != null ? Number(lng) : undefined,
    pickupAddress: address,
  });

  /**
   * THE DRIVER IS THE PERSON THIS CHANGE IS ABOUT.
   *
   * BUGFIX ("i chose to update the pickup point to my selected one, but it's not
   * showing on the driver app that a new pickup point has been selected by the
   * rider, so the driver knows to go to the updated pickup point").
   *
   * This handler recomputed the fare and returned 200, and that was the whole of
   * it — no socket frame, no push, nothing written to any channel the driver app
   * listens on. The rider moved their pickup, was charged the new deviation
   * surcharge for it, and the driver kept navigating to the old point. The money
   * side of the feature was wired and the operational side was not.
   *
   * Three deliveries, deliberately: the seat frame carries the new booking rows
   * so the driver's passenger list repaints; the named event is the announcement
   * (the seat frame is silent by design); and the push covers a driver whose app
   * is backgrounded, which is most of the time while they are driving.
   */
  try {
    const prisma = require('../../config/database');
    const publisher = require('../../services/trip-events.publisher');
    const full = await prisma.booking.findUnique({
      where: { id: req.params.bookingId },
      select: {
        tripId: true,
        seatNumber: true,
        pickupLat: true,
        pickupLng: true,
        pickupAddress: true,
        user: { select: { name: true } },
        trip: { select: { driverId: true, driver: { select: { fcmToken: true } } } },
      },
    });

    if (full?.tripId) {
      publisher.publishSeatUpdate(full.tripId).catch(() => {});

      const io = req.app.get('io');
      const who = full.user?.name ?? 'A passenger';
      const where = full.pickupAddress ?? 'a new pickup point';
      if (io && full.trip?.driverId) {
        io.of('/driver').to(`driver:${full.trip.driverId}`).emit('trip:pickup_changed', {
          tripId: full.tripId,
          bookingId: req.params.bookingId,
          seatNumber: full.seatNumber ?? null,
          passengerName: who,
          pickupLat: full.pickupLat ?? null,
          pickupLng: full.pickupLng ?? null,
          pickupAddress: full.pickupAddress ?? null,
        });
      }
      if (full.trip?.driver?.fcmToken) {
        require('../../services/push.service')
          .sendPush(
            full.trip.driver.fcmToken,
            'Pickup point changed',
            `${who} is now waiting at ${where}`,
            { type: 'PICKUP_CHANGED', tripId: full.tripId },
          )
          .catch(() => {});
      }
    }
  } catch {
    // Never fail the rider's own update because a notification could not go out.
  }

  ok(res, booking);
};

const updateHeavyCargo = async (req, res) => {
  const { heavyCargo } = req.body;
  const booking = await bookingsService.recomputeBookingAddons(req.params.bookingId, req.user.userId, {
    heavyCargo: !!heavyCargo,
  });
  ok(res, booking);
};

/**
 * POST /v1/bookings/preview — what a seat on this trip costs with these
 * choices, priced by the exact function `bookSeat` writes with. No row is
 * created. See bookings.service `priceSeat`.
 */
// A pin from the body, or null. bookSeat used to pass the raw values through, so
// a string coordinate skipped the deviation surcharge (`Number.isFinite('5.6')`
// is false) and was then written to a Float column — a 500 after pricing.
function point(lat, lng, address) {
  const la = Number(lat);
  const ln = Number(lng);
  if (lat == null || lng == null || !Number.isFinite(la) || !Number.isFinite(ln) || Math.abs(la) > 90 || Math.abs(ln) > 180) return null;
  return { lat: la, lng: ln, address: typeof address === 'string' ? address.slice(0, 300) : null };
}
const shortText = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

const previewSeatFare = async (req, res) => {
  const { tripId, pickupStopId, dropoffStopId, pickupLat, pickupLng, dropoffLat, dropoffLng, dropoffAddress } = req.body;
  const joinerPickup = point(pickupLat, pickupLng);
  const dropoff = point(dropoffLat, dropoffLng, dropoffAddress);
  const result = await bookingsService.previewSeatFare(tripId, {
    pickupStopId: pickupStopId ?? null,
    dropoffStopId: dropoffStopId ?? null,
    dropoff,
    joinerPickup,
  });
  ok(res, result);
};

/**
 * Walk-up boarding (Q10): the rider typed the code on the bus. Prepaid; the
 * same stretch pool and the same booking row as a seat booked ahead.
 */
const resolveWalkUp = async (req, res) => {
  ok(res, await bookingsService.resolveWalkUp(req.params.code), 'Bus found');
};

const walkUpBook = async (req, res) => {
  const { dropoffStopId, paymentMethod, dropoffLat, dropoffLng, dropoffAddress } = req.body ?? {};
  const code = req.body?.code ?? req.body?.walkUpCode;
  const seats = Math.min(20, Math.max(1, parseInt(req.body?.seats, 10) || 1));
  const result = await bookingsService.walkUpBook(req.user.userId, code, {
    dropoffStopId: dropoffStopId ?? null,
    dropoff: point(dropoffLat, dropoffLng, dropoffAddress),
    paymentMethod: paymentMethod ?? null,
    seats,
  });
  require('../../services/trip-events.publisher').publishSeatUpdate(result.tripId).catch(() => {});
  created(res, result, 'Seat on this bus held — pay to board');
};

const bookSeat = async (req, res) => {
  const tripId = req.params.tripId || req.params.id || req.body.tripId;
  let { seatNumber } = req.body;
  if (!seatNumber && req.body.seatId) {
    seatNumber = parseInt(req.body.seatId.toString().replace('seat-', ''), 10);
  }
  const { pickupStopId, dropoffStopId, paymentMethod, guestName, guestPhone, pickupLat, pickupLng, pickupAddress, dropoffLat, dropoffLng, dropoffAddress } = req.body;
  // A group-hub joiner's own pickup point (differs from the trip's main pickup) — null
  // when boarding at the trip's own pickup, the common case.
  const joinerPickup = point(pickupLat, pickupLng, pickupAddress);
  // The rider's own drop-off pin on the route map — see bookings.service `resolveDropoff`.
  const dropoff = point(dropoffLat, dropoffLng, dropoffAddress);
  // Seat picking is gone from the booking path (client 2026-10-29, D1): a
  // seat number is optional, and `seats` books N places under ONE booking (D7).
  if (req.body.walkUpCode) return walkUpBook(req, res);
  const seatNo = seatNumber == null || seatNumber === '' ? null : Number(seatNumber);
  const seats = Math.min(20, Math.max(1, parseInt(req.body.seats, 10) || 1));
  const result = await bookingsService.bookSeat(req.user.userId, tripId, seatNo, pickupStopId ?? null, paymentMethod ?? null, shortText(guestName, 60), shortText(guestPhone, 20), joinerPickup, dropoffStopId ?? null, dropoff, seats);

  // Emit real-time seat update to passengers and driver
  try {
    const io = req.app.get('io');
    if (io) {
      const prisma = require('../../config/database');
      const publisher = require('../../services/trip-events.publisher');
      // One publisher, so the frame carries the booking rows the driver screen
      // actually reads and not just the rider's seat map — see the note on
      // `publishSeatUpdate`. Not awaited: the rider's response should not wait
      // on a broadcast.
      publisher.publishSeatUpdate(tripId).catch(() => {});
      const trip = await prisma.trip.findUnique({
        where: { id: tripId },
        select: { driverId: true, driver: { select: { fcmToken: true } } },
      });
      if (trip?.driverId) {
        const who =
          result?.booking?.guestName ||
          result?.booking?.user?.name ||
          guestName ||
          'A passenger';
        const seat = result?.booking?.seatNumber ?? seatNumber ?? null;

        /**
         * AND ON A PHONE THAT IS NOT IN THE DRIVER'S HAND.
         *
         * The socket frame below only lands if the app is foregrounded and
         * connected — which for a driver waiting on passengers is the minority
         * case, and is never true on the same handset the rider just booked
         * from. A push is the only path that survives a suspended app.
         */
        if (trip.driver?.fcmToken) {
          require('../../services/push.service')
            .sendPush(
              trip.driver.fcmToken,
              'New passenger',
              seat != null ? `${who} booked seat ${seat}` : `${who} booked a seat`,
              { type: 'PASSENGER_JOINED', tripId },
            )
            .catch(() => {});
        }

        /**
         * TELL THE DRIVER SOMEBODY JUST GOT ON.
         *
         * BUGFIX ("when I booked using an invite the driver got a popup saying
         * someone just paid, but when I book directly from the suggested trip
         * card nothing happens — it just shows on the driver side"). Both halves
         * were accurate. The invite flow ends in a payment, and payment
         * settlement calls `notifyRideConfirmed` → `passengerJoined`. A direct
         * booking settles later or not at all (cash), so the only thing this
         * path ever emitted was `trip:seat_update` — a silent data frame whose
         * entire job is to refresh a seat map. The seat quietly changed colour
         * and nothing announced it.
         *
         * A named event rather than a second push: the driver is holding the
         * phone in this scenario, and the payment push still fires later when
         * the money actually arrives. Two banners for "reserved" and "paid" is
         * two real events, not a duplicate.
         */
        io.of('/driver').to(`driver:${trip.driverId}`).emit('trip:passenger_joined', {
          tripId,
          seatNumber: seat,
          passengerName: who,
        });
      }
    }
  } catch (err) {
    // Non-blocking
  }

  created(res, result, 'Seat held for 10 minutes. Complete payment to confirm.');
};

const createGroup = async (req, res) => {
  const tripId = req.params.tripId || req.params.id;
  const { isCoverAll } = req.body;
  const group = await bookingsService.createRideGroup(tripId, req.user.userId, isCoverAll);
  ok(res, { group });
};

const cancelBooking = async (req, res) => {
  const { reason, note } = req.body || {};
  const result = await bookingsService.cancelBooking(req.params.bookingId, req.user.userId, { reason, note });
  ok(res, null, 'Booking cancelled');
};

const getUserBookings = async (req, res) => {
  const { page = 1, limit = 20, status } = req.query;
  const result = await bookingsService.getUserBookings(req.user.userId, Number(page), Number(limit), status);
  ok(res, result);
};

const getBooking = async (req, res) => {
  const booking = await bookingsService.getBooking(req.params.bookingId, req.user.userId);
  ok(res, { booking });
};

/**
 * The rating this rider already gave, or null. See bookings.service.getMyRating
 * — without this read the receipt screen could only ever offer a blank form,
 * which is how a rider could silently overwrite their own verdict.
 */
const getMyRating = async (req, res) => {
  const rating = await bookingsService.getMyRating(req.user.userId, req.params.bookingId);
  ok(res, { rating });
};

const rateBooking = async (req, res) => {
  const rating = await bookingsService.rateBooking(req.user.userId, req.params.bookingId, req.body);
  ok(res, { rating }, 'Rating submitted successfully');
};

const applyPromoCode = async (req, res) => {
  const result = await bookingsService.applyPromoCode(req.user.userId, req.params.bookingId, req.body.code);
  ok(res, result, 'Promo code applied successfully');
};

const getActiveBooking = async (req, res) => {
  const booking = await bookingsService.getActiveBooking(req.user.userId);
  ok(res, { booking });
};

/** What ended, refunded or changed while the app was closed. See away-outcomes.service. */
const getOutcomes = async (req, res) => {
  const outcomes = await require('../../services/away-outcomes.service').forRider(req.user.userId, req.query.since, { days: req.query.days });
  ok(res, { outcomes });
};

const tipDriver = async (req, res) => {
  /**
   * THREE NAMES FOR ONE NUMBER, AND NO TIP EVER WENT THROUGH.
   *
   * BUGFIX. The client sends `{ amountPesewas }` (bookings.api.ts `tip`), this
   * read `amount`, and `bookingsService.tipDriver` destructures `amountPesewas`
   * — so it received `{ amount: NaN }`, the service saw `amountPesewas:
   * undefined`, and `assertPesewas` threw on every single tip. The `parseFloat`
   * was the second half of the same mistake: it treats the value as CEDIS,
   * while every money column and every guard downstream is integer pesewas, so
   * even a correctly-named `5.50` would have been rejected as fractional.
   *
   * One name, one unit, no coercion. `amount` is still accepted so an installed
   * build that sends the old key keeps working — but read as pesewas, which is
   * what any client sending that key was already sending.
   */
  const { amountPesewas, amount, phone } = req.body || {};
  const result = await bookingsService.tipDriver(req.user.userId, req.params.bookingId, {
    amountPesewas: amountPesewas ?? amount,
    phone,
  });
  ok(res, result, 'Tip payment initiated');
};

/**
 * THE ONLY HANDLER IN THE API THAT OPENED ITS OWN DATABASE CONNECTION.
 *
 * It built a fresh `new PrismaClient()` per request and tore it down in a
 * `finally`. Every other module shares `config/database`'s single client, and
 * for good reason: each PrismaClient owns a connection pool, so a rider typing
 * a promo code — the field validates as you type — opened and closed a pool
 * per keystroke. Under load that exhausts Postgres's `max_connections` long
 * before anything else in the system does, and the symptom presents as "the
 * database is down", not "the promo endpoint is greedy". The shared client
 * removes both the churn and the teardown.
 *
 * `code` also arrives from the query string, where Express will hand you an
 * array if it appears twice (`?code=A&code=B`) — `.toUpperCase()` is not a
 * method on an array, so that 500'd. String() first.
 */
const validatePromoCode = async (req, res) => {
  const { code } = req.query;
  if (!code) return res.status(400).json({ success: false, message: 'code is required' });
  const promo = await prisma.promotion.findUnique({ where: { code: String(code).toUpperCase() } });
  if (!promo || !promo.active || promo.expiry < new Date()) {
    return ok(res, { valid: false, message: 'Promo code is invalid or expired' });
  }
  if (promo.discountPercent < 0 || promo.discountPercent > 100) {
    throw new AppError('Invalid promo configuration', 500);
  }
  ok(res, {
    valid: true,
    code: promo.code,
    discountPercent: promo.discountPercent,
    maxDiscountPesewas: promo.maxDiscountPesewas,
    message: `${promo.discountPercent}% off (up to ${formatGhs(promo.maxDiscountPesewas)})`,
  });
};

const submitDispute = async (req, res) => {
  const { type, description } = req.body;
  const result = await bookingsService.submitDispute(req.user.userId, req.params.bookingId, { type, description });
  ok(res, { ticket: result }, 'Dispute submitted. We will review it within 24 hours.');
};

const getOpenDispute = async (req, res) => {
  ok(res, { ticket: await bookingsService.getOpenDispute(req.user.userId, req.params.bookingId) });
};

const reportLostItem = async (req, res) => {
  ok(res, await bookingsService.reportLostItem(req.user.userId, req.params.tripId, req.body?.description), 'Your driver has been told');
};

const generateInvite = async (req, res) => {
  const result = await bookingsService.generateInvite(req.params.bookingId, req.user.userId);
  ok(res, result);
};

const regenerateInvite = async (req, res) => {
  const result = await bookingsService.regenerateInvite(req.params.bookingId, req.user.userId);
  ok(res, result, 'New invite link generated. Old link invalidated.');
};

const getGroup = async (req, res) => {
  const result = await bookingsService.getGroup(req.params.bookingId, req.user.userId);
  ok(res, result);
};

const joinGroup = async (req, res) => {
  const result = await bookingsService.joinGroup(req.params.shareToken);
  ok(res, result);
};

module.exports = {
  walkUpBook,
  resolveWalkUp,
  previewSeatFare, bookSeat, createGroup, cancelBooking, getUserBookings, getBooking, rateBooking,
  getMyRating, applyPromoCode, validatePromoCode, getActiveBooking, getOutcomes, tipDriver, submitDispute, getOpenDispute, reportLostItem, generateInvite, regenerateInvite, getGroup, joinGroup, updatePickup, updateHeavyCargo };
