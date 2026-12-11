'use strict';

const { cleanNote } = require('../../utils/ride-prefs');
const prisma = require('../../config/database');
const redis = require('../../config/redis');
const logger = require('../../utils/logger');
const { AppError, NotFoundError } = require('../../utils/errors');
const tripState = require('../../services/trip-state.service');
const cascade = require('../../services/dispatch-cascade.service');
const fareQuote = require('../../services/fare-quote.service');
const boardingPin = require('../../services/boarding-pin.service');
const scheduledTasks = require('../../services/scheduled-task.service');
const supply = require('../../services/supply-index.service');
const { isDriverAvailable, explainIneligible } = require('../../services/driver-availability');
const routeGeometry = require('../../services/route-geometry.service');
const { effectivePickup } = routeGeometry;
const { haversineMeters } = require('../../utils/geo');
const { seatOccupyingWhere, livePassengerWhere } = require('../../utils/booking-status');
// The one party-size ceiling, shared with the route validator and the rider
// app's picker — see the clamp in `requestRide`.
const { MAX_SEATS_PER_BOOKING } = require('../../config/booking');
const env = require('../../config/env');
// Settlement lives here and only here — see completeTrip below for why this is
// a delegation rather than a second implementation.
const tripsService = require('../trips/trips.service');
// The one derivation of "is this trip still a real live ride" — see the module
// header for the three reports that share its root cause.
const reconcile = require('../../services/trip-reconcile.service');
const {
  TRIP_INCLUDE,
  buildTripSnapshot,
  buildTripSnapshotWithPath,
  findActiveTripForUser,
  findActiveTripForDriver,
} = require('../../services/trip-view');

const { TRIP_STATUS: S, ACTOR } = tripState;
const MAX_CONCURRENT_RIDES = 3;

/**
 * The only states `failTripHard` may force to NO_DRIVERS_FOUND.
 *
 * Every one of them is "the trip exists and nobody has taken it". A trip that
 * has left this set has a driver attached, and forcing it terminal would cancel
 * a live ride — see the note in `failTripHard`.
 */
const FORCEABLE_STATUSES = [S.REQUESTED, S.MATCHING, S.REASSIGNING];

/**
 * How close counts as "at the pickup point". Kept identical to the copy in
 * sockets/driver.socket.js — one number, two entry points, or a driver could
 * arrive on the ping and not on the accept.
 */
const ARRIVAL_RADIUS_M = Number(env.ARRIVAL_RADIUS_M ?? 75);
/** A fix older than this cannot prove the driver is at the pickup (run 47116823743 #5). */
const ARRIVAL_FIX_MAX_AGE_MS = 60_000;

/**
 * On-demand rides — the single canonical path.
 *
 * WHAT THIS REPLACES. Two divergent dispatch flows. One booking route ran the
 * sequential cascade and gave the rider a live "driver 2 of 8, 20s left"
 * experience; the other ran `setImmediate(() => dispatchToNearbyDrivers(trip))`
 * — an unawaited broadcast that emitted no rider progress at all and, if it
 * threw, threw after the request had already returned 200, so nothing ever
 * dispatched and nobody found out. Same product, two behaviours. That is a
 * direct cause of "it's not consistent".
 *
 * There is now one entry point, and it is synchronous with respect to its own
 * failure: if dispatch cannot start, the caller gets an error, not a 200 and a
 * spinner.
 *
 * THE OTHER STRUCTURAL CHANGE. A ride is a `Trip` row from the instant the
 * rider taps Confirm — status REQUESTED, `driverId` null. Previously a Trip
 * could not exist without a driver, so "requested but not yet matched" had no
 * representation, the rider and driver ended up on two different rows
 * (`Booking` vs `Trip`) with two independent status strings, and a driver
 * cancelling meant inventing a brand-new trip and losing the receipt, the share
 * link and the support thread. Now a driver cancel sends THIS trip back to
 * dispatch.
 */

/** Trips a rider may still be charged a cancellation fee against. */
const FREE_CANCEL_STATUSES = [S.REQUESTED, S.MATCHING, S.REASSIGNING];
/** How long a REQUESTED/MATCHING trip may sit before the system gives up. Same knob as the
 *  cascade search window: env-only 300 here killed every trip at 5 min whatever the setting said. */
const requestExpirySeconds = () => cascade.searchTimeoutSeconds();
/** Redispatch attempts after driver cancels before the rider is told no. */
const MAX_REDISPATCH = parseInt(process.env.RIDE_MAX_REDISPATCH, 10) || 2;

const TASK_REQUEST_EXPIRY = 'RIDE_REQUEST_EXPIRY';

/**
 * How long the durable dispatch-start row waits before assuming the in-process
 * kick never happened. Long enough that it never races a healthy start (which
 * happens on the next tick of the event loop), short enough that a rider whose
 * request landed on a process that then died is not left watching nothing.
 */
const DISPATCH_START_RECOVERY_SECONDS = 8;

// ── idempotency ──────────────────────────────────────────────────────────────

/**
 * Ride creation is money-adjacent and phone networks retry. Without a key, a
 * flaky connection during Confirm books two rides and charges twice.
 *
 * Returns the previously-created tripId when this key has been seen, so a
 * retry replays the original result instead of creating a second ride.
 */
async function withIdempotency(key, userId, fn) {
  if (!key) return fn();
  const k = `idem:ride:${userId}:${key}`;
  const claimed = await redis.set(k, 'PENDING', 'EX', 600, 'NX');
  if (!claimed) {
    const existing = await redis.get(k);
    if (existing && existing !== 'PENDING') return { replayed: true, tripId: existing };
    throw new AppError('That request is still being processed', 409, 'IDEMPOTENT_IN_FLIGHT');
  }
  try {
    const result = await fn();
    await redis.set(k, result.tripId ?? result.id ?? 'DONE', 'EX', 600);
    return result;
  } catch (err) {
    await redis.del(k).catch(() => {});
    throw err;
  }
}

// ── rider: request a ride ────────────────────────────────────────────────────

/**
 * Quote a ride. Pure read; issues a signed, short-lived, single-use price.
 */
async function quoteRide(userId, params) {
  return fareQuote.createQuote({ userId, ...params });
}

/**
 * Put a trip into a terminal state, and mean it.
 *
 * This used to be `applyTransition(...).catch(() => {})`, and the swallow was
 * the whole bug. The Trip and Booking rows are committed BEFORE dispatch is
 * attempted, so when dispatch failed and the transition also failed — a guard
 * rejection, a dropped connection, anything — the ride stayed at REQUESTED with
 * a CONFIRMED booking and no driver, permanently. The rider's home screen reads
 * a non-terminal booking as a live ride, so it drew the trip card with every
 * field fallen through to its placeholder ("Your driver", "your destination");
 * tapping it opened tracking, which had nothing to track and bounced straight
 * back to the map.
 *
 * The state machine stays the first choice, because it writes the TripEvent
 * that every downstream consumer replays. But a trip that cannot be
 * transitioned must still not be left looking live, so the fallback writes the
 * terminal status directly and cancels the seat with it — for the pre-driver
 * states ONLY. See the note in the catch block for why that qualification is
 * the whole safety of this function.
 */
async function failTripHard(tripId, reason, error) {
  try {
    await tripState.applyTransition(tripId, S.NO_DRIVERS_FOUND, {
      actor: ACTOR.SYSTEM,
      payload: { reason, error },
    });
    return;
  } catch (transitionErr) {
    /**
     * ONE REASON THE TRANSITION FAILS IS THAT IT SHOULD HAVE.
     *
     * `ILLEGAL_TRANSITION` from a trip that now has a driver is not a fault to
     * force past — it is the state machine reporting that somebody else won.
     * Dispatch giving up and a driver tapping Accept are two independent
     * timers, and they can land in the same instant: the cascade's last offer
     * expires, `failTripHard` runs, and the driver's accept has already moved
     * the trip to DRIVER_EN_ROUTE. Forcing NO_DRIVERS_FOUND on top of that
     * killed a live, accepted ride and cancelled every seat on it — the rider
     * watched a driver arrive on the map and then the trip vanish.
     *
     * So: re-read, and only force a trip that is still waiting for a driver.
     * Anything else is somebody's live ride.
     */
    const current = await prisma.trip
      .findUnique({ where: { id: tripId }, select: { status: true } })
      .catch(() => null);
    if (current && !FORCEABLE_STATUSES.includes(current.status)) {
      logger.warn(
        `Not forcing trip ${tripId} terminal: it is ${current.status}, which means ` +
          `it was claimed while dispatch was giving up. (${transitionErr.message})`,
      );
      return;
    }
    logger.error(
      `applyTransition to NO_DRIVERS_FOUND failed for trip ${tripId}: ` +
        `${transitionErr.message}. Forcing the terminal status directly.`,
    );
  }

  await prisma
    .$transaction(async (tx) => {
      // `status: { in: FORCEABLE_STATUSES }` makes this a compare-and-swap
      // rather than a blind write, so the same race cannot slip through between
      // the re-read above and this update.
      const forced = await tx.trip.updateMany({
        where: { id: tripId, status: { in: FORCEABLE_STATUSES } },
        data: {
          status: S.NO_DRIVERS_FOUND,
          cancelledAt: new Date(),
          version: { increment: 1 },
        },
      });
      if (forced.count === 0) {
        logger.warn(`Trip ${tripId} left alone — it moved out of a pre-driver state mid-force.`);
        return;
      }
      await tx.booking.updateMany({
        where: { tripId, ...livePassengerWhere() },
        // `seatNumber: null` — this was the ONE seat-release site in the codebase
        // that did not null it (see utils/booking-status.js, and the twelve other
        // release sites that all do). `Booking` carries
        // `@@unique([tripId, seatNumber])`, so a cancelled row that keeps its
        // seat number permanently blocks that seat from being re-sold. It matters
        // even on a dead trip: this same trip row is what a re-dispatch or an
        // admin recovery would reuse, and the blocked seat would follow it.
        data: { status: 'CANCELLED', seatNumber: null },
      });
    })
    .catch((forceErr) => {
      // Nothing left to try. Log loudly: this is a trip that will need sweeping.
      logger.error(`Could not force trip ${tripId} terminal: ${forceErr.message}`);
    });
}

/**
 * Create the ride and start dispatch.
 *
 * The Trip row exists before any driver does. Dispatch is awaited far enough to
 * know it started; the cascade itself then runs on durable timers.
 */
async function requestRide(userId, body) {
  const {
    quoteId,
    pickupLat,
    pickupLng,
    pickupAddress,
    dropoffLat,
    dropoffLng,
    dropoffAddress,
    paymentMethod = 'CASH',
    doorstepPickup = false,
    /**
     * How many people are travelling — a CROSS-CHECK against the signed quote,
     * not the source of truth. Deliberately un-defaulted: see
     * `requestedPartySize` below for why `undefined` and `1` must stay
     * distinguishable here.
     */
    seatCount,
    idempotencyKey = null,
    /**
     * The rider has SEEN the "you already have a ride" prompt and chosen to
     * book a second one anyway.
     *
     * The guard below exists to stop a double-tap on Confirm putting two
     * searches into dispatch, and for that it must stay the default. But it was
     * also the only answer to a legitimate request — booking a car for someone
     * else while your own ride is still running, which is the case Uber and
     * Bolt both support. An accidental second request and a deliberate one look
     * identical to the server, so the client has to say which it is.
     */
    allowConcurrent = false,
    /**
     * Who is actually travelling, when it is not the account holder.
     *
     * Stored on the BOOKING as guestName/guestPhone — the columns the group
     * flow already uses for exactly this, so the driver's passenger list, the
     * seat map and the receipt all render the right name with no new plumbing.
     * The booker still owns the trip: they pay, they see the tracking, and
     * they are who cancellation and support act on.
     */
    passenger = null,
    pickupNote = null,
  } = body;

  // Clamped server-side as well as validated at the route: this becomes the
  // trip's capacity, and a bad value would publish a trip claiming seats the
  // vehicle does not have.
  /**
   * SIX WAS NOT THE NUMBER THE RIDER WAS SHOWN.
   *
   * BUGFIX ("on the group ride option, when I choose 8 it books just the 8th
   * seat and not a party size of 8"). The group picker offers up to
   * `MAX_SEATS_PER_BOOKING` (8) and this clamp quietly cut it to six, so the
   * trip was created for a party the rider never chose — and the seat map the
   * driver saw then disagreed with the number on the rider's own summary.
   *
   * Now the same constant as the picker and the route validator. See
   * config/booking.js.
   */
  /**
   * ABSENT IS NOT THE SAME AS DISAGREEING.
   *
   * BUGFIX ("I tried booking a ride for 4 seats and the request page says: we
   * couldn't send that — your party size changed after this price was quoted").
   *
   * `seatCount` defaulted to 1 at the destructure, so an absent field and an
   * explicit `1` were indistinguishable by the time the comparison below ran.
   * Every client path that loses the field — axios dropping an `undefined`, a
   * retry rebuilt from a partial body, a caller that quotes with the party and
   * requests without it — therefore did not fall back to the priced party. It
   * asserted a party of ONE against a quote signed for four and was refused,
   * with a message about a change the rider never made and a "confirm the new
   * fare" instruction that leads nowhere, because re-quoting produces the same
   * disagreement again.
   *
   * The quote is the only party size anybody signed, so it is the authority.
   * The body's copy is a cross-check, and a cross-check that was never sent
   * cannot fail. Note this gives up nothing: the trip is built from
   * `quotedPartySize` either way, so a rider still cannot quote for two and
   * travel with eight — that path sends an explicit, different number and is
   * still refused below.
   */
  const requestedPartySize =
    seatCount === undefined || seatCount === null || seatCount === ''
      ? null
      : Math.min(Math.max(Math.trunc(Number(seatCount)) || 1, 1), MAX_SEATS_PER_BOOKING);

  const guestName = typeof passenger?.name === 'string' ? passenger.name.trim() || null : null;
  const guestPhone = typeof passenger?.phone === 'string' ? passenger.phone.trim() || null : null;

  return withIdempotency(idempotencyKey, userId, async () => {
    // One live ride at a time unless the rider has explicitly asked for a
    // second — see `allowConcurrent`. Without this, a double-tap on Confirm
    // puts two trips into dispatch and the rider watches two searches fight.
    if (!allowConcurrent) {
      const existing = await findActiveTripForUser(userId);
      /**
       * …BUT ONLY IF IT IS A REAL ONE.
       *
       * BUGFIX (item 3: "I ended my trip and it was showing I wasn't on any
       * trip, but I tried ordering another one and it's saying I already have a
       * ride").
       *
       * `findActiveTripForUser` asks the Trip row, and the Trip row is exactly
       * what a half-finished cancellation leaves behind — a LIVE status with no
       * passenger on it. The rider's own Activity tab reads BOOKINGS and
       * correctly showed nothing; this guard read the trip and correctly showed
       * a ride; both were right about different rows, and the rider was locked
       * out with no way to see what was blocking them.
       *
       * `stillLive` is the one derivation of the question, and it TERMINATES a
       * ghost rather than merely stepping over it — so the driver it was pinning
       * out of the dispatch pool is freed by the same call. See
       * services/trip-reconcile.service.js.
       */
      if (existing && (await reconcile.stillLive(existing))) {
        const err = new AppError(
          'You already have a ride in progress.',
          409,
          'RIDE_ALREADY_ACTIVE',
        );
        // So "open my ride" opens THAT ride — see ALREADY_ON_A_RIDE in bookSeat.
        err.details = { activeTripId: existing.id };
        throw err;
      }
    } else {
      // Booking for someone else is allowed; an unlimited number is not — each
      // live ride is offers on real drivers' phones. Uber caps it the same way.
      const live = await prisma.trip.count({
        where: { requesterId: userId, routeId: null, status: { notIn: tripState.TERMINAL_STATUSES } },
      });
      if (live >= MAX_CONCURRENT_RIDES) {
        throw new AppError(`You can have up to ${MAX_CONCURRENT_RIDES} rides going at once.`, 409, 'TOO_MANY_RIDES');
      }
    }

    // Redeeming the quote is what makes the quoted price the charged price —
    // and it is single-use, so a replayed quote cannot buy a second ride.
    const quote = await fareQuote.redeemQuote(quoteId, userId);

    /**
     * ── THE PARTY IN THE PRICE IS THE PARTY THAT TRAVELS ──────────────────
     *
     * The party size is now an input to the fare, which makes the number in the
     * request body a thing worth lying about: quote for two, create for eight,
     * and a rider would ride a minibus at a saloon's price.
     *
     * The quote is HMAC-signed over its own inputs, `seatCount` among them, so
     * the quote's copy is the only trustworthy one — the body's is a hint that
     * has to agree with it. Where they differ the quote wins and the request is
     * refused rather than silently downgraded, because silently giving a rider
     * a smaller trip than they paid for is the bug this whole item is about.
     */
    const quotedPartySize = Math.min(
      Math.max(Math.trunc(Number(quote.seatCount)) || 1, 1),
      MAX_SEATS_PER_BOOKING,
    );
    /**
     * Only an EXPLICIT disagreement is refused — see `requestedPartySize`.
     *
     * And it is refused with its own code. `FARE_EXPIRED` sends the client into
     * its automatic re-quote-and-retry, which re-prices for the same party and
     * fails in exactly the same way: two round trips to reach the same dead
     * end, with a message about an expired price that never expired. A party
     * mismatch is not a stale price, it is a client bug, so it says so and says
     * which two numbers disagreed.
     */
    if (requestedPartySize !== null && requestedPartySize !== quotedPartySize) {
      throw new AppError(
        `This price was quoted for ${quotedPartySize} ${quotedPartySize === 1 ? 'person' : 'people'}, ` +
          `but the request is for ${requestedPartySize}. Please confirm the fare again.`,
        409,
        'PARTY_SIZE_MISMATCH',
      );
    }
    const partySize = quotedPartySize;

    /**
     * Everything below this line has already spent the quote, and any of it can
     * still fail. A failure that leaves the quote spent is not recoverable from
     * the rider's side: they retry, the server says the price expired, and the
     * only way out is to back all the way to the map and re-quote. So every
     * failure path from here on hands the quote back before it rethrows.
     */
    const giveQuoteBack = () =>
      fareQuote.restoreQuote(quoteId, quote).catch(() => false);

    /**
     * THE QUOTE DECIDES THE PICKUP, NOT THE BODY THAT ASKED FOR IT.
     *
     * BUGFIX (item 6). `doorstepPickup` came off the request body and was
     * written to the trip verbatim, so it was whatever the last screen happened
     * to send — with no relationship to where the pin actually was. The quote
     * now derives it from the road-snap offset and, when the rider declines a
     * doorstep pickup, moves the pickup coordinate to the kerb point it priced
     * (see fare-quote.service). Reading those two values back off the redeemed
     * quote is what makes the price, the flag and the coordinate the driver
     * navigates to one decision instead of three.
     */
    const effectiveDoorstep = quote.doorstepPickup ?? doorstepPickup;
    const effectivePickupLat = Number.isFinite(quote.pickupLat) ? quote.pickupLat : pickupLat;
    const effectivePickupLng = Number.isFinite(quote.pickupLng) ? quote.pickupLng : pickupLng;

    const trip = await prisma.$transaction(async (tx) => {
      const created = await tx.trip.create({
        data: {
          requesterId: userId,
          // No driver, no vehicle, no route. This is the shape the old schema
          // could not express.
          driverId: null,
          vehicleId: null,
          routeId: null,
          tier: quote.tier,
          status: S.REQUESTED,
          version: 0,
          doorstepPickup: effectiveDoorstep,
          // Kept so the receipt can show it as its own line (run 48448317364 #17).
          doorstepSurchargePesewas: effectiveDoorstep ? Number(quote.breakdown?.doorstepSurchargePesewas) || 0 : 0,
          pickupLat: effectivePickupLat,
          pickupLng: effectivePickupLng,
          pickupAddress,
          dropoffLat,
          dropoffLng,
          dropoffAddress,
          departureTime: new Date(),
          requestedAt: new Date(),
          baseFarePesewas: quote.breakdown.baseFarePesewas,
          perKmRatePesewas: quote.breakdown.perKmRatePesewas,
          pricedDistanceKm: Number.isFinite(quote.distanceKm) ? quote.distanceKm : null,
          pricedDurationMin: Number.isFinite(quote.durationMin) ? Math.max(1, Math.round(quote.durationMin)) : null,
          surgeMultiplier: quote.surgeMultiplier,
          commissionRate: quote.breakdown.commissionRate,
          // The rest of the price lock. Without these two the fees were read
          // live at every later calculation, so an operator adjusting a fee
          // repriced trips that had already been quoted and accepted — and any
          // path that RE-derives the fare (receipt, dispute, earnings) then
          // disagreed with the ledger row that was actually charged.
          bookingFeeRate: quote.breakdown.bookingFeeRate,
          platformFeePesewas: quote.breakdown.platformFeePesewas,
          /**
           * Party size — AND a pricing input, which is why the guard above
           * exists.
           *
           * BUGFIX — this was hardcoded to 1 while the rider's seat stepper
           * happily let them pick up to four, and nothing carried the choice to
           * the server. Three people waited at a kerb for a driver whose app
           * said one passenger.
           *
           * This comment used to claim the fare was unaffected and that the
           * quote passes `seatCount: 1` deliberately. That has not been true
           * since the party became an input to the price (`partySize` in
           * fare.calculator.js), and believing it is what made the rider app
           * quote for one and request for three — which this function then
           * correctly refused with 409 `FARE_EXPIRED` on every multi-seat
           * request. The party is priced, signed, and must agree end to end.
           */
          maxSeats: partySize,
          confirmedSeats: partySize,
        },
      });

      // The rider's money-and-seat row. It carries no lifecycle: "where is my
      // driver" is answered by Trip.status and nothing else.
      const bookingRow = await tx.booking.create({
        data: {
          tripId: created.id,
          userId,
          seatNumber: 1,
          /**
           * THE PARTY, ON THE ROW THAT REPRESENTS IT.
           *
           * BUGFIX ("I booked 3 seats but the driver's tracking page says 1/1
           * boarded"). `maxSeats` above has carried the party size since the
           * seat stepper was wired up, but the driver counts PASSENGERS, and
           * passengers were counted as `bookings.length` — which is 1 here and
           * always will be: an on-demand ride is deliberately one booking (one
           * payment, one cancellation, one person to phone), not N.
           *
           * So the number lived on the trip and every consumer looked for it on
           * the booking. It now lives on both, and every count sums this rather
           * than counting rows — see packages/utils/src/trip-endpoints.ts.
           */
          seats: partySize,
          fareAmountPesewas: quote.amountPesewas,
          commissionAmountPesewas: quote.breakdown.commissionPerSeatPesewas,
          paymentMethod,
          paymentStatus: 'PENDING',
          status: 'CONFIRMED',
          pickupLat: effectivePickupLat,
          pickupLng: effectivePickupLng,
          pickupAddress,
          // Null for the ordinary case; set when booking on someone's behalf.
          guestName,
          guestPhone,
          pickupNote: cleanNote(pickupNote),
        },
      });

      /*
       * "Verify My Ride". Minted inside the same transaction as the booking —
       * a booking that exists without the pin it is supposed to have is one the
       * driver cannot board. No-ops for riders who have the setting off, which
       * is everyone by default.
       */
      await boardingPin.issuePinForBooking(tx, { bookingId: bookingRow.id, userId });

      await tx.tripEvent.create({
        data: {
          tripId: created.id,
          seq: 0,
          type: S.REQUESTED,
          actor: ACTOR.RIDER,
          actorId: userId,
          payload: {
            quoteId,
            amountPesewas: quote.amountPesewas,
            distanceKm: quote.distanceKm,
            surgeMultiplier: quote.surgeMultiplier,
          },
        },
      });

      // Nobody is going to answer forever. Armed in the same transaction so it
      // cannot be lost by a deploy — the failure mode that used to leave riders
      // searching indefinitely.
      await scheduledTasks.enqueueTx(tx, {
        type: TASK_REQUEST_EXPIRY,
        dedupeKey: created.id,
        tripId: created.id,
        runAt: new Date(Date.now() + requestExpirySeconds() * 1000),
        payload: { tripId: created.id },
      });

      /**
       * The search, armed on disk before the response is written.
       *
       * This is what lets the cascade run OUT of the request (see below). If the
       * in-process kick never happens — a crash, a deploy, a throw between the
       * commit and the `setImmediate` — this row starts the search a couple of
       * seconds later instead of leaving the rider on a spinner. `startCascade`
       * cancels it the moment the real search begins, so it normally expires
       * unused.
       */
      await scheduledTasks.enqueueTx(tx, {
        type: cascade.TASK_DISPATCH_START,
        dedupeKey: created.id,
        tripId: created.id,
        runAt: new Date(Date.now() + DISPATCH_START_RECOVERY_SECONDS * 1000),
        payload: { tripId: created.id, kind: 'ON_DEMAND' },
      });

      return created;
    }).catch(async (err) => {
      // Nothing was written, so the quote bought nothing. Hand it back before
      // the error leaves — otherwise the retry fails as FARE_EXPIRED instead of
      // as whatever actually went wrong, and the rider is stuck.
      await giveQuoteBack();
      throw err;
    });

    /**
     * DISPATCH RUNS AFTER THE RESPONSE, NOT INSIDE IT.
     *
     * This used to be `await cascade.startCascade(...)`, with a comment arguing
     * that awaiting meant "the rider finds out now" instead of getting a 200 and
     * a spinner. The argument was right about spinners and wrong about the cost.
     * Measured against the production Postgres, whose round trip is ~300 ms, the
     * awaited version put the whole funnel inside the HTTP call:
     *
     *     REQUESTED :16 → MATCHING :20 → SEARCHING :25 → OFFERED :30
     *
     * Fourteen seconds, against a fifteen-second client timeout. The rider was
     * shown "we couldn't reach the server" for a request that had succeeded, and
     * their retry hit "you already have a ride in progress" — because it did.
     * Every ghost trip in the activity list came from this.
     *
     * The spinner the old comment feared is covered properly instead of by
     * blocking: `TASK_DISPATCH_START` above guarantees the search starts even if
     * this process dies, and `TASK_REQUEST_EXPIRY` guarantees it ends. A rider
     * cannot be stranded by a dispatch that silently never began.
     */
    /**
     * App-review accounts get a scripted driver instead of the real cascade.
     *
     * Apple reviews from Cupertino and Google from wherever their reviewer is;
     * neither has an EyeGo driver anywhere near, so a real cascade finds nobody
     * and the reviewer files that the app's core function does not work. The
     * script drives the REAL state machine with a seeded driver — see
     * services/reviewer-dispatch.service.js for why it is not a fake trip.
     *
     * Checked here rather than inside `startCascade` so the two paths are
     * visibly exclusive: a reviewer's request never enters the dispatch pool,
     * and a real rider's never touches the script.
     */
    setImmediate(async () => {
      const reviewer = require('../../services/reviewer-dispatch.service');
      try {
        if (await reviewer.isReviewerTrip(trip.id)) {
          reviewer.startScriptedDispatch(trip.id);
          return;
        }
      } catch (err) {
        // Never let the reviewer check block a real rider's dispatch. Falling
        // through to the cascade is the safe direction: the worst case is that
        // a reviewer sees the ordinary "no drivers" path, which is what they
        // would have seen before this existed.
        logger.warn(`[reviewer] check failed for trip ${trip.id}, using normal dispatch: ${err.message}`);
      }

      cascade.startCascade(trip.id, { kind: 'ON_DEMAND' }).catch(async (err) => {
        logger.error(`Dispatch failed to start for trip ${trip.id}: ${err.message}`);
        // The rider already has a 200 and a trip on screen, so failing has to be
        // said on the trip's own channel rather than as an HTTP error.
        await failTripHard(trip.id, 'DISPATCH_START_FAILED', err.message).catch(() => {});
        await giveQuoteBack();
      });
    });

    const full = await prisma.trip.findUnique({ where: { id: trip.id }, include: TRIP_INCLUDE });
    return { tripId: trip.id, snapshot: buildTripSnapshot(full, { forUserId: userId }) };
  });
}

// ── rider: read ──────────────────────────────────────────────────────────────

/**
 * ONE-CALL REHYDRATION.
 *
 * Neither app had this. Cold start, foreground and reconnect each assembled
 * "where am I" from whatever queries the current screen happened to run, so an
 * app that was killed mid-trip came back not knowing it was on one. Both
 * dossiers name this single endpoint as killing an entire bug class.
 */
async function getActiveRide(userId) {
  const trip = await findActiveTripForUser(userId);
  if (!trip) return { trip: null, serverNowMs: Date.now() };
  /**
   * THE SAME LAZY GUARD THE REQUEST PATH USES.
   *
   * Without it the rider's home screen keeps a "live ride" card pointing at a
   * trip with no passenger on it, and tapping it opens a surface with nothing to
   * render — while `POST /rides` (which now reconciles) says the ride is over.
   * The two answers have to come from the same rule.
   */
  if (!(await reconcile.stillLive(trip))) return { trip: null, serverNowMs: Date.now() };
  const snapshot = await buildTripSnapshotWithPath(trip, { forUserId: userId });
  const dispatchState = [S.REQUESTED, S.MATCHING, S.REASSIGNING].includes(trip.status)
    ? await cascade.getCascadeState(trip.id)
    : null;
  return { trip: snapshot, dispatch: dispatchState, serverNowMs: Date.now() };
}

/** Replay. The client sends the last seq it applied; it gets everything after. */
async function getRideEvents(tripId, viewerId, sinceSeq = 0) {
  /**
   * POLLING FLOOR (Q6): nothing moved since `sinceSeq` → answer from Redis, no
   * DB. Only when the recorded version is known AND equals what the rider has;
   * a missing key (seat change, restart, expiry) always falls through to the
   * full read, so this can never hide a change.
   */
  if (sinceSeq > 0) {
    const { versionKey } = require('../../services/trip-events.publisher');
    const known = await require('../../config/redis').get(versionKey(tripId)).catch(() => null);
    if (known != null && Number(known) === sinceSeq) {
      return { unchanged: true, version: sinceSeq, serverNowMs: Date.now() };
    }
  }
  const trip = await prisma.trip.findUnique({ where: { id: tripId }, include: TRIP_INCLUDE });
  if (!trip) throw new NotFoundError('Trip');
  const isParticipant =
    trip.requesterId === viewerId ||
    trip.driverId === viewerId ||
    trip.bookings.some((b) => b.userId === viewerId);
  if (!isParticipant) throw new AppError('Not authorized', 403, 'FORBIDDEN');

  const events = await tripState.eventsSince(tripId, sinceSeq);
  return {
    tripId,
    snapshot: await buildTripSnapshotWithPath(trip, { forUserId: viewerId }),
    events,
    serverNowMs: Date.now(),
  };
}

// ── rider: while searching ───────────────────────────────────────────────────

/** Statuses with no driver yet — the only window in which the ride may change. */
const SEARCHING = [S.REQUESTED, S.MATCHING, S.REASSIGNING];
/** The boost steps the rider app offers, as % of the fare they requested at. */
const BOOST_STEPS = [10, 20, 30];
/** Cumulative ceiling, as % of the requested fare. */
const BOOST_CAP_PCT = 50;
/** How far a pickup may move without re-requesting (Uber's ~200 m grey circle). */
const PICKUP_MOVE_MAX_M = 200;

/**
 * Load the rider's own live seat rows for a searching trip, inside `tx`, or
 * refuse with the sentence the rider needs.
 */
async function searchingTripForRider(tx, tripId, userId) {
  const trip = await tx.trip.findUnique({
    where: { id: tripId },
    select: {
      status: true, requesterId: true, pickupLat: true, pickupLng: true,
      bookings: {
        where: { userId, ...livePassengerWhere() },
        select: { id: true, fareAmountPesewas: true, paymentStatus: true },
      },
    },
  });
  if (!trip) throw new NotFoundError('Trip');
  if (trip.requesterId !== userId) throw new AppError('Not authorized', 403, 'FORBIDDEN');
  if (!SEARCHING.includes(trip.status)) {
    throw new AppError(
      'A driver has already taken this ride, so it can no longer be changed.',
      409,
      'RIDE_LOCKED',
    );
  }
  if (trip.bookings.length === 0) throw new AppError('This request has no live seat to change.', 409, 'NO_LIVE_SEAT');
  return trip;
}

/**
 * RAISE THE FARE TO FIND A DRIVER FASTER.
 *
 * FEATURE (rider "finding your driver" screen): +10 / +20 / +30 % chips,
 * capped at +50 % of the fare the ride was requested at, and ALL of it goes to
 * the driver. Bolt's version still takes commission on the extra; ours does not,
 * and that is said on the chip.
 *
 * How "all of it" is guaranteed: the boost is added to `fareAmountPesewas` and
 * `commissionAmountPesewas` is left exactly as quoted. Every driver-pay figure
 * in the system — the held offer, the board row, settlement — is
 * `fare − stored commission` (see `offerMoney` in dispatch-cascade), so the
 * extra lands whole on the driver's side everywhere without a second formula.
 *
 * Percentages are of the REQUESTED fare, not compounding: the requested total
 * is recovered as `current − Σ prior boosts`, read from this trip's own
 * FARE_BOOSTED events inside the same transaction that writes the next one, so
 * two quick taps cannot both slip under the cap.
 */
async function boostFare(userId, tripId, percent) {
  const pct = Number(percent);
  if (!BOOST_STEPS.includes(pct)) {
    throw new AppError(`A boost is one of ${BOOST_STEPS.join(', ')} percent.`, 400, 'INVALID_BOOST');
  }

  const { trip, event } = await tripState.recordEvent(tripId, 'FARE_BOOSTED', {
    actor: ACTOR.RIDER,
    actorId: userId,
    sideEffects: async (tx) => {
      const t = await searchingTripForRider(tx, tripId, userId);
      /**
       * NOT AFTER MONEY HAS MOVED. Refunds and wallet credits are computed from
       * `fareAmountPesewas`; raising it on a booking that is already paid (or
       * being paid) would refund more than was ever charged.
       */
      if (t.bookings.some((b) => b.paymentStatus !== 'PENDING')) {
        throw new AppError(
          'This ride is already paid for, so its fare can no longer change.',
          409,
          'BOOST_AFTER_PAYMENT',
        );
      }
      const prior = await tx.tripEvent.findMany({
        where: { tripId, type: 'FARE_BOOSTED' },
        select: { payload: true },
      });
      const boostedSoFar = prior.reduce((n, e) => n + (Number(e.payload?.addedPesewas) || 0), 0);
      const currentPesewas = t.bookings.reduce((n, b) => n + b.fareAmountPesewas, 0);
      const requestedPesewas = currentPesewas - boostedSoFar;
      const addedPesewas = Math.round((requestedPesewas * pct) / 100);
      const capPesewas = Math.round((requestedPesewas * BOOST_CAP_PCT) / 100);
      if (addedPesewas <= 0) throw new AppError('This fare cannot be boosted.', 409, 'BOOST_NOT_AVAILABLE');
      if (boostedSoFar + addedPesewas > capPesewas) {
        throw new AppError(
          `That would take the boost past +${BOOST_CAP_PCT}%. Pick a smaller step.`,
          409,
          'BOOST_CAP_REACHED',
        );
      }

      // Split across the rider's own rows by their share of the fare; the last
      // row takes the rounding so the parts sum to exactly `addedPesewas`.
      let left = addedPesewas;
      for (let i = 0; i < t.bookings.length; i++) {
        const b = t.bookings[i];
        const share =
          i === t.bookings.length - 1 ? left : Math.round((addedPesewas * b.fareAmountPesewas) / currentPesewas);
        left -= share;
        if (share !== 0) {
          await tx.booking.update({ where: { id: b.id }, data: { fareAmountPesewas: { increment: share } } });
        }
      }

      return {
        percent: pct,
        addedPesewas,
        totalBoostPesewas: boostedSoFar + addedPesewas,
        requestedPesewas,
        farePesewas: currentPesewas + addedPesewas,
        capPesewas,
      };
    },
  });

  // The driver being asked right now sees the raise on their card at once;
  // everyone else's board row re-reads it on the next poll.
  await cascade.refreshHeldOffer(tripId).catch((err) =>
    logger.warn(`refreshHeldOffer after boost failed for ${tripId}: ${err.message}`),
  );

  return { tripId, version: trip?.version ?? null, ...(event?.payload ?? {}) };
}

// ── mid-trip route changes ───────────────────────────────────────────────────

/**
 * CHANGE THE DESTINATION, OR ADD A STOP, ON THE WAY.
 *
 * Uber's model: the rider picks a new place, sees the new fare, confirms; the
 * driver is told and the route redraws. No driver consent. Hailed rides only —
 * a shared trip follows its route.
 *
 * What keeps routing, ETAs, maps and navigation untouched: the trip's
 * `dropoff*` is always WHERE THE CAR GOES NEXT, and `onwardStops` is the queue
 * after it (the last entry being the final destination). Adding a stop puts it
 * in front of the final destination; the driver's "next stop" pops the queue.
 * Every existing consumer of `dropoff*` therefore heads to the right place.
 *
 * Priced as a delta over the remaining path (from the driver when under way,
 * else from the pickup) — see `routeChangeDelta`.
 */
const ROUTE_CHANGE_STATUSES = [S.DRIVER_ASSIGNED, S.DRIVER_EN_ROUTE, S.ARRIVED_AT_PICKUP, S.IN_PROGRESS];
const MAX_MID_TRIP_STOPS = 2;

function placeOf({ lat, lng, address }) {
  const p = {
    lat: Number(lat),
    lng: Number(lng),
    address: typeof address === 'string' && address.trim() ? address.trim().slice(0, 240) : null,
  };
  if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng)) {
    throw new AppError('Pick a place on the map.', 400, 'INVALID_PLACE');
  }
  if (!require('../../services/mapbox.service').isWithinGhana(p.lat, p.lng)) {
    throw new AppError('That place is outside our service area.', 422, 'OUT_OF_AREA');
  }
  return p;
}

async function routeChangeTrip(db, tripId, userId) {
  const trip = await db.trip.findUnique({
    where: { id: tripId },
    select: {
      id: true, status: true, requesterId: true, routeId: true, driverId: true, tier: true,
      perKmRatePesewas: true, surgeMultiplier: true, bookingFeeRate: true, commissionRate: true,
      pickupLat: true, pickupLng: true, dropoffLat: true, dropoffLng: true, dropoffAddress: true, onwardStops: true,
      bookings: {
        where: livePassengerWhere(),
        select: { id: true, paymentMethod: true, status: true, fareAmountPesewas: true },
      },
    },
  });
  if (!trip) throw new NotFoundError('Trip');
  if (trip.requesterId !== userId) throw new AppError('Only the rider who booked can change the route.', 403, 'FORBIDDEN');
  if (trip.routeId) throw new AppError('A shared trip follows its route — choose your drop-off stop instead.', 409, 'SHARED_TRIP');
  if (!ROUTE_CHANGE_STATUSES.includes(trip.status)) {
    throw new AppError('The route can be changed once a driver is on the way, until you arrive.', 409, 'ROUTE_LOCKED');
  }
  if (!trip.bookings.length) throw new AppError('This ride has no booking to reprice.', 409, 'NO_BOOKING');
  return trip;
}

const pathOf = (trip) => [
  { lat: trip.dropoffLat, lng: trip.dropoffLng, address: trip.dropoffAddress },
  ...(Array.isArray(trip.onwardStops) ? trip.onwardStops : []),
];

async function pathCost(anchor, path) {
  const { roadDistanceKm } = require('../../services/mapbox.service');
  const legs = await Promise.all(
    path.map((p, i) => {
      const from = i === 0 ? anchor : path[i - 1];
      return roadDistanceKm(from.lat, from.lng, p.lat, p.lng);
    }),
  );
  return legs.reduce((s, l) => ({ km: s.km + (l?.distanceKm ?? 0), min: s.min + (l?.durationMin ?? 0) }), { km: 0, min: 0 });
}

async function priceRouteChange(userId, tripId, { kind, ...place }) {
  if (!['destination', 'stop'].includes(kind)) {
    throw new AppError('Say whether this is a new destination or a stop.', 400, 'INVALID_KIND');
  }
  const trip = await routeChangeTrip(prisma, tripId, userId);
  const target = placeOf(place);
  const before = pathOf(trip);
  if (kind === 'stop' && before.length - 1 >= MAX_MID_TRIP_STOPS) {
    throw new AppError(`You can add up to ${MAX_MID_TRIP_STOPS} stops.`, 409, 'TOO_MANY_STOPS');
  }
  const final = before[before.length - 1];
  const after = kind === 'destination' ? [...before.slice(0, -1), target] : [...before.slice(0, -1), target, final];

  // From the car once it is moving with the rider in it; from the pickup before.
  let anchor = { lat: trip.pickupLat, lng: trip.pickupLng };
  if (trip.status === S.IN_PROGRESS && trip.driverId) {
    anchor = (await supply.driverPosition(trip.driverId).catch(() => null)) ?? anchor;
  }
  const [a, b] = await Promise.all([pathCost(anchor, before), pathCost(anchor, after)]);
  const { routeChangeDelta } = require('../trips/fare.calculator');
  const delta = routeChangeDelta(trip, b.km - a.km, b.min - a.min);
  const booking = trip.bookings[0];
  const current = booking.fareAmountPesewas;
  const fare = Math.max(current + delta.totalPesewas, delta.minFarePesewas ?? 0);
  // Commission moves with the RIDE part of what actually changed (fees carry none).
  const changed = fare - current;
  const rideChange = delta.totalPesewas ? Math.round(changed * (delta.ridePesewas / delta.totalPesewas)) : 0;
  return { trip, booking, after, kind, target, current, fare, changed, rideChange };
}

/** The price of a route change, without making it. */
async function quoteRouteChange(userId, tripId, change) {
  const p = await priceRouteChange(userId, tripId, change);
  return {
    farePesewas: p.fare,
    deltaPesewas: p.changed,
    stops: p.after.slice(0, -1),
    destination: p.after[p.after.length - 1],
  };
}

async function applyRouteChange(userId, tripId, { expectedFarePesewas, ...change }) {
  const p = await priceRouteChange(userId, tripId, change);
  const expected = Number(expectedFarePesewas);
  // The rider confirmed a price seconds ago; traffic may have moved it a little.
  if (!Number.isFinite(expected) || Math.abs(p.fare - expected) > Math.max(100, Math.round(expected * 0.05))) {
    const err = new AppError('The fare for this change has moved — check the new price.', 409, 'FARE_CHANGED');
    err.details = { farePesewas: p.fare };
    throw err;
  }
  /**
   * Charge EXACTLY what the rider confirmed. Inside the tolerance this wrote
   * the fresh re-quote instead, so "End the trip here" at GH₵44.72 billed
   * GH₵45.99 (run 48542700642 #24). The tolerance absorbs drift; it never
   * lets the price move after the rider has said yes.
   */
  if (expected !== p.fare) {
    const changed = expected - p.current;
    p.rideChange = p.changed ? Math.round(changed * (p.rideChange / p.changed)) : 0;
    p.fare = expected;
    p.changed = changed;
  }
  const { percentOf, formatGhs } = require('../../utils/money');
  const { commissionRateFor } = require('../trips/fare.calculator');

  const { trip } = await tripState.recordEvent(tripId, p.kind === 'stop' ? 'STOP_ADDED' : 'DESTINATION_CHANGED', {
    actor: ACTOR.RIDER,
    actorId: userId,
    sideEffects: async (tx) => {
      const t = await routeChangeTrip(tx, tripId, userId); // still changeable inside the write
      // Priced against a fare that has not moved since — so a double-tapped
      // Confirm (or a retry) cannot apply the commission change twice.
      if (t.bookings.find((b) => b.id === p.booking.id)?.fareAmountPesewas !== p.current) {
        // Not FARE_CHANGED: the app re-asks on that, and this is usually the
        // first tap having already gone through.
        throw new AppError('Your route was already updated — check the trip for the new fare.', 409, 'ROUTE_CHANGED_MEANWHILE');
      }
      const [next, ...onward] = p.after;
      const final = p.after[p.after.length - 1];
      await tx.trip.update({
        where: { id: tripId },
        data: { dropoffLat: next.lat, dropoffLng: next.lng, dropoffAddress: next.address, onwardStops: onward },
      });
      const commission = percentOf(p.rideChange, commissionRateFor(t));
      await tx.booking.update({
        where: { id: p.booking.id },
        data: {
          dropoffLat: final.lat,
          dropoffLng: final.lng,
          dropoffAddress: final.address,
          fareAmountPesewas: p.fare,
          commissionAmountPesewas: { increment: commission },
        },
      });
      // A boarded cash rider's commission was settled at boarding — settle the change too.
      if (p.booking.paymentMethod === 'CASH' && p.booking.status === 'BOARDED' && commission !== 0 && t.driverId) {
        await require('../wallet/wallet.service').moveDriverBalance(tx, {
          driverId: t.driverId,
          deltaPesewas: -commission,
          tripId,
          type: commission > 0 ? 'COMMISSION_DEDUCTION' : 'COMMISSION_REFUND',
          description: 'Commission on a route change',
        });
      }
      return { kind: p.kind, place: p.target, farePesewas: p.fare, deltaPesewas: p.changed, stops: p.after.length - 1 };
    },
  });

  // Same as a departure: the live leg's end moved, so redraw it now.
  await routeGeometry.clearRouteForTrip(tripId).catch(() => {});
  require('../../services/trip-events.publisher').publishRouteForTrip(tripId, await routeGeometry.warmRouteForTrip(tripId));

  if (p.trip.driverId) {
    const d = await prisma.driver.findUnique({ where: { id: p.trip.driverId }, select: { fcmToken: true } });
    require('../../services/push.service')
      .sendPush(
        d?.fcmToken,
        p.kind === 'stop' ? 'Your rider added a stop' : 'Your rider changed the destination',
        `${p.target.address ?? 'A new place on the map'} · fare now ${formatGhs(p.fare)}`,
        { type: 'ROUTE_CHANGED', tripId },
      )
      .catch(() => {});
  }
  return { tripId, version: trip?.version ?? null, farePesewas: p.fare, deltaPesewas: p.changed };
}

/** The driver reached a mid-trip stop: head for the next place in the queue. */
async function continueToNextStop(driverId, tripId) {
  const { trip } = await tripState.recordEvent(tripId, 'STOP_REACHED', {
    actor: ACTOR.DRIVER,
    actorId: driverId,
    sideEffects: async (tx) => {
      const t = await tx.trip.findUnique({
        where: { id: tripId },
        select: { driverId: true, status: true, dropoffAddress: true, onwardStops: true },
      });
      if (!t || t.driverId !== driverId) throw new AppError('Not your trip.', 403, 'FORBIDDEN');
      const queue = Array.isArray(t.onwardStops) ? t.onwardStops : [];
      if (t.status !== S.IN_PROGRESS || !queue.length) {
        throw new AppError('There is no next stop — this is the final destination.', 409, 'NO_NEXT_STOP');
      }
      const [next, ...rest] = queue;
      await tx.trip.update({
        where: { id: tripId },
        data: { dropoffLat: next.lat, dropoffLng: next.lng, dropoffAddress: next.address, onwardStops: rest },
      });
      return { reached: t.dropoffAddress, next: next.address, remaining: rest.length };
    },
  });
  await routeGeometry.clearRouteForTrip(tripId).catch(() => {});
  require('../../services/trip-events.publisher').publishRouteForTrip(tripId, await routeGeometry.warmRouteForTrip(tripId));
  return { tripId, version: trip?.version ?? null };
}

/**
 * NUDGE THE PICKUP WITHOUT STARTING AGAIN.
 *
 * Uber's rule, because it is the right one: once, within ~200 m, while no
 * driver has accepted. The fare was quoted for a pickup a short walk away and
 * stands; anything further is a different ride and is re-requested. The held
 * offer is re-sent so the driver being asked sees where they are going.
 */
async function movePickup(userId, tripId, { lat, lng, address }) {
  const nLat = Number(lat);
  const nLng = Number(lng);
  if (!Number.isFinite(nLat) || !Number.isFinite(nLng)) {
    throw new AppError('A pickup needs a latitude and a longitude.', 400, 'INVALID_PICKUP');
  }

  const { trip } = await tripState.recordEvent(tripId, 'PICKUP_MOVED', {
    actor: ACTOR.RIDER,
    actorId: userId,
    sideEffects: async (tx) => {
      const t = await searchingTripForRider(tx, tripId, userId);
      const already = await tx.tripEvent.count({ where: { tripId, type: 'PICKUP_MOVED' } });
      if (already > 0) {
        throw new AppError(
          'You can move the pickup once while we look for a driver. Cancel and request again to change it more.',
          409,
          'PICKUP_ALREADY_MOVED',
        );
      }
      if (t.pickupLat == null || t.pickupLng == null) {
        throw new AppError('This ride has no pickup to move.', 409, 'NO_PICKUP');
      }
      const movedM = Math.round(haversineMeters(t.pickupLat, t.pickupLng, nLat, nLng));
      if (movedM > PICKUP_MOVE_MAX_M) {
        throw new AppError(
          `That is ${movedM} m away — a pickup can move up to ${PICKUP_MOVE_MAX_M} m. Cancel and request again for somewhere further.`,
          409,
          'PICKUP_TOO_FAR',
        );
      }
      const label = typeof address === 'string' && address.trim() ? address.trim().slice(0, 240) : null;
      await tx.trip.update({
        where: { id: tripId },
        data: { pickupLat: nLat, pickupLng: nLng, ...(label ? { pickupAddress: label } : {}) },
      });
      await tx.booking.updateMany({
        where: { id: { in: t.bookings.map((b) => b.id) } },
        data: { pickupLat: nLat, pickupLng: nLng, ...(label ? { pickupAddress: label } : {}) },
      });
      return { from: { lat: t.pickupLat, lng: t.pickupLng }, to: { lat: nLat, lng: nLng }, movedM };
    },
  });

  await cascade.refreshHeldOffer(tripId).catch((err) =>
    logger.warn(`refreshHeldOffer after pickup move failed for ${tripId}: ${err.message}`),
  );
  return { tripId, version: trip?.version ?? null };
}

// ── rider: cancel ────────────────────────────────────────────────────────────

async function cancelRide(userId, tripId, reason = null) {
  const trip = await prisma.trip.findUnique({ where: { id: tripId } });
  if (!trip) throw new NotFoundError('Trip');
  /**
   * ONLY THE RIDER WHO BOOKED THE RIDE CANCELS THE RIDE.
   *
   * This used to let anyone with ANY booking on the trip through — and then
   * cancel the WHOLE trip. On a driver's bus (`requesterId` null) that meant
   * one passenger, even one whose own seat was cancelled last week, could call
   * POST /rides/:id/cancel and cancel every passenger's seat at once; on a
   * hailed ride a party guest could cancel the host's car. A bus passenger
   * gives back their own seat through the booking (cancellation.service).
   */
  if (trip.routeId) {
    throw new AppError('This is a shared trip — cancel your own seat from your booking.', 409, 'SHARED_TRIP');
  }
  if (trip.requesterId !== userId) {
    throw new AppError('Only the rider who booked this ride can cancel it.', 403, 'FORBIDDEN');
  }

  /**
   * ALREADY CANCELLED IS WHAT THE RIDER ASKED FOR.
   *
   * The Cancel button on the searching screen is a big target on a screen the
   * rider is anxious to leave, and it gets double-tapped. The second tap used to
   * come back `TRIP_ALREADY_IN_STATE` (409) and RequestStage would raise "Could
   * not cancel" over a ride that was, in fact, cancelled.
   */
  if (trip.status === S.CANCELLED) {
    return { tripId, status: trip.status, version: trip.version, freeCancel: true, alreadyCancelled: true };
  }

  // Kill the offer chain first so no further driver is disturbed by a ride the
  // rider has already walked away from.
  await cascade.cancelCascade(tripId);

  const freeCancel = FREE_CANCEL_STATUSES.includes(trip.status);
  let updated;
  try {
    ({ trip: updated } = await tripState.applyTransition(tripId, S.CANCELLED, {
      actor: ACTOR.RIDER,
      actorId: userId,
      payload: { reason, freeCancel },
      data: { cancelledBy: ACTOR.RIDER, cancellationReason: reason },
      // Paid seats are refunded by the CANCELLED transition itself (see the
      // terminal release in trip-state) — free cancellation, full refund.
      sideEffects: async (tx) => {
        await tx.booking.updateMany({
          where: { tripId, status: { in: ['PENDING', 'SEAT_HELD', 'CONFIRMED', 'PAID', 'BOARDED'] } },
          data: { status: 'CANCELLED', cancelledAt: new Date(), cancellationReason: reason },
        });
      },
    }));
  } catch (err) {
    /**
     * The one refusal a rider deserves a sentence about.
     *
     * `applyTransition` now retries a lost compare-and-swap, so what reaches
     * here is a genuine "no": the trip moved somewhere a rider may not cancel
     * from — it finished, or (the case that matters) a driver accepted in the
     * same instant and the ride is under way with a real person on the way.
     * `ILLEGAL_TRANSITION`/`TRIP_TERMINAL` said neither of those things.
     */
    /**
     * ACTOR_NOT_PERMITTED WAS FALLING THROUGH AS A RAW 403.
     *
     * `IN_PROGRESS → CANCELLED` is `A_SYS` on purpose: a rider cannot cancel a
     * ride they are sitting in. But that refusal arrived at the app as the
     * generic `ACTOR_NOT_PERMITTED` copy — "You cannot make this change." — with
     * no hint of what to do instead, on a screen whose only other control is
     * Back. Reported as "it tells me I cannot make this change" with no way out.
     *
     * Folded in with the other legitimate refusals below so the rider gets a
     * sentence naming the state and the way forward.
     */
    if (
      err?.code === 'ILLEGAL_TRANSITION' ||
      err?.code === 'TRIP_TERMINAL' ||
      err?.code === 'TRIP_ALREADY_IN_STATE' ||
      err?.code === 'ACTOR_NOT_PERMITTED'
    ) {
      const now = await prisma.trip.findUnique({ where: { id: tripId }, select: { status: true, version: true } });
      if (now?.status === S.CANCELLED) {
        return { tripId, status: now.status, version: now.version, freeCancel: true, alreadyCancelled: true };
      }
      if (now?.status === S.IN_PROGRESS) {
        throw new AppError(
          'Your ride is already under way, so it can no longer be cancelled. ' +
            'Ask your driver to end the trip, or use Help if something is wrong.',
          409,
          'RIDE_UNDER_WAY',
        );
      }
      throw new AppError(
        now && tripState.hasDriver(now.status)
          ? 'A driver has already accepted this ride. Cancel it from your trip screen so they are told.'
          : 'This ride can no longer be cancelled — check your Activity tab for what happened to it.',
        409,
        'CANCEL_TOO_LATE',
      );
    }
    throw err;
  }

  return { tripId, status: updated.status, version: updated.version, freeCancel };
}

// ── driver ───────────────────────────────────────────────────────────────────

/**
 * Driver accepts an offer.
 *
 * The claim is a compare-and-swap inside `applyTransition`: conditioned on both
 * the status and the version we read, so two drivers tapping Accept in the same
 * millisecond resolve to exactly one winner and the loser gets a 409.
 *
 * The offer timer is stopped BEFORE the transaction (otherwise the next offer
 * fires at a second driver while this claim is in flight) and the winner is
 * announced AFTER it commits. Those used to be one call made before the
 * transaction, which meant a driver about to lose a 409 still told the rider
 * "matched with driver X" and killed the cascade.
 */
async function acceptRide(driverId, tripId, { offerId = null, lat = null, lng = null } = {}) {
  if (!(await isDriverAvailable(prisma, driverId))) {
    // Say WHICH rule refused. Every refusal read "Finish your current trip",
    // including a paused or offline driver with no trip at all (run 46397229453 #6).
    const [why] = await explainIneligible(prisma, [driverId]).catch(() => []);
    const reason = why?.reason ?? 'BUSY';
    if (reason === 'REQUESTS_PAUSED') {
      throw new AppError('Your requests are paused. Resume them on Home to take rides.', 409, 'REQUESTS_PAUSED');
    }
    if (reason === 'OFFLINE') throw new AppError('Go online to take rides.', 409, 'DRIVER_OFFLINE');
    if (reason.startsWith('NOT_ACTIVE')) {
      throw new AppError('Your account is not approved for rides yet.', 403, 'DRIVER_NOT_ACTIVE');
    }
    throw new AppError('Finish your current trip before accepting another.', 409, 'DRIVER_BUSY');
  }

  /**
   * NOBODY DRIVES THEMSELVES.
   *
   * A driver whose own phone number is also a rider account could request a
   * ride and accept it, producing a completed trip with a real fare, a real
   * commission line and a real earnings credit — from nothing. It is the
   * cheapest fraud available against a ride-hailing platform and it needs no
   * tooling at all: two apps, one person, one SIM.
   *
   * Matched on phone number rather than on an id, because Driver and User are
   * separate identities here with no foreign key between them — the phone is
   * the only thing that links the same human across both tables.
   *
   * Checked at accept rather than at dispatch so it also catches a self-request
   * claimed off the open Dispatch board, which never went through an offer.
   */
  const [driverRow, trip] = await Promise.all([
    prisma.driver.findUnique({ where: { id: driverId }, select: { phone: true } }),
    prisma.trip.findUnique({
      where: { id: tripId },
      select: { requester: { select: { phone: true } } },
    }),
  ]);

  const driverPhone = driverRow?.phone?.trim();
  const riderPhone = trip?.requester?.phone?.trim();
  if (driverPhone && riderPhone && driverPhone === riderPhone) {
    logger.warn(`[fraud] driver ${driverId} tried to accept their own ride request ${tripId}`);
    throw new AppError(
      'You cannot accept a ride you requested yourself.',
      403,
      'SELF_RIDE_REFUSED',
    );
  }

  /**
   * A RIDE NOBODY IS HOLDING IS TAKEABLE BY ANYONE WHO CAN SEE IT.
   *
   * BUGFIX (item 1: "I'm the only driver available but now it's saying it's in
   * queue", and "when I tap on the 1 live request card, nothing happens").
   *
   * The Dispatch board deliberately lists every live SEARCH, not just the
   * exclusive offer — a search runs for five minutes while an offer is a
   * 45-second window, and a driver who missed the window could see the row and
   * do nothing with it. Claiming is already first-claim-wins (the transition
   * below is a version compare-and-swap), so the only thing that ever needed
   * guarding was fairness to a driver mid-decision.
   *
   * That is exactly what this checks and no more: refuse only while somebody
   * ELSE holds a LIVE exclusive offer. Parked, exhausted, mid-resweep, or held
   * by a deadline that has already passed — all claimable, which is what makes
   * the row on the board mean something.
   */
  /**
   * OFFER PROTOCOL v2 (Q7). An accept that names an offer must name the LIVE
   * one: a card that lapsed and was re-offered (to this driver or another) has
   * a different id, so a late tap on the old card is refused instead of
   * winning a ride the cascade has already moved on from. Older apps that send
   * no offerId keep the previous behaviour.
   */
  if (offerId) {
    const live = await cascade.currentOfferId(tripId, { exceptDriverId: driverId }).catch(() => null);
    if (live && live !== offerId) {
      throw new AppError('That request has already moved on.', 409, 'OFFER_INVALID');
    }
  }
  // The position at the moment of accepting (Uber sends it too): the rider's
  // first ETA should come from where the driver actually is, not a stale ping.
  if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
    prisma.driver.update({ where: { id: driverId }, data: { currentLat: lat, currentLng: lng } }).catch(() => {});
  }

  const holder = await cascade.currentHolder(tripId).catch(() => null);
  if (holder && holder !== driverId) {
    throw new AppError(
      'Another driver is being asked about this ride right now. It comes back to the board if they pass.',
      409,
      'OFFER_HELD_BY_ANOTHER',
    );
  }

  const vehicle = await prisma.vehicle.findFirst({
    where: { driverId, isActive: true },
    orderBy: { isVerified: 'desc' },
  });
  if (!vehicle) {
    throw new AppError('No active vehicle registered.', 400, 'NO_VEHICLE');
  }

  /**
   * THE FOURTH PATH.
   *
   * `assertCanAffordTrip` lives in `claimTrip`, whose comment says it sits
   * there because that is "the ONE verb every accept path routes through
   * (dispatch, cascade and reassignment), so no fourth path can skip it."
   *
   * This is the fourth path. `POST /rides/:id/accept` is what the root-mounted
   * offer sheet calls — the ordinary swipe-to-accept on a one-rider cascade
   * offer, which is the accept the average driver performs every day. It
   * reaches `acceptRide`, not `claimTrip`, and so it never asked whether the
   * driver could cover the cash commission.
   *
   * The consequence is the precise scenario the wallet rules exist to prevent:
   * the driver swipes, drives to the pickup, and is refused at boarding with
   * the passenger standing there. The harness did not catch it because
   * `wallet-commission.mjs` drives `/driver/trips/:id/accept`, the path that
   * always had the gate.
   *
   * Required lazily: drivers.service requires this module back (it does the
   * same in the other direction at its own call sites), and a top-level
   * require would close the cycle at load time.
   */
  const { assertCanAffordTrip } = require('../drivers/drivers.service');
  await assertCanAffordTrip(driverId, tripId);

  await cascade.stopOfferTimer(tripId);

  let result;
  try {
    result = await tripState.applyTransition(tripId, S.DRIVER_ASSIGNED, {
      actor: ACTOR.DRIVER,
      actorId: driverId,
      data: { driverId, vehicleId: vehicle.id },
      payload: { vehicleId: vehicle.id },
    });
  } catch (err) {
    // This driver lost, or the trip moved on. Hand the cascade back its work
    // rather than leaving the rider stranded on a stopped chain.
    await cascade.resumeAfterFailedClaim(tripId, driverId).catch(() => {});
    if (err.code === 'VERSION_CONFLICT' || err.code === 'ILLEGAL_TRANSITION') {
      throw new AppError('This trip is no longer available', 409, 'TRIP_UNAVAILABLE');
    }
    throw err;
  }

  // Committed — only now is anyone told.
  await cascade.announceWinner(tripId, driverId);
  // A driver on a trip is not dispatchable supply.
  await supply.removeDriver(driverId);
  // The acceptance rate (performance screen, go-online gate) counts these rows;
  // the cascade never wrote one, so for every hailed ride the rate was empty.
  prisma.dispatchAction.create({ data: { driverId, tripId, action: 'ACCEPTED' } }).catch(() => {});

  // A driver who accepted from the kerb outside the pickup is already there.
  const arrived = await autoArriveIfAtPickup(tripId, driverId);

  /**
   * ACCEPTING *IS* SETTING OFF.
   *
   * BUGFIX (item 15: "on the driver app it shows heading to pickup but on the
   * rider tracking page it says driver confirmed … when I swiped on the manage
   * page for the first time it moved it to heading to pickup, but I was already
   * heading to pickup. Make sure that if a rider requests a trip and the driver
   * accepts, he's driving toward them immediately — skip the whole filling-up
   * thing.")
   *
   * `DRIVER_ASSIGNED` is a real state for a SCHEDULED trip: a driver commits to
   * a bus run on Tuesday and drives it on Wednesday, and the gap between the two
   * is what that status is for. An on-demand hail has no such gap — the driver
   * taps Accept and pulls away — so the trip sat in a status describing a wait
   * that was not happening. The rider read "Driver confirmed" for the whole
   * approach, and the driver's first swipe logged a departure they had already
   * made.
   *
   * Stepped through rather than skipped: the table keeps its
   * MATCHING → DRIVER_ASSIGNED → DRIVER_EN_ROUTE path so the timeline, the
   * receipts and the driver's history stay comparable with every other ride.
   * Doing it in the same call is what makes the intermediate state
   * unobservable, which is the whole of what "skip it" means — the same
   * reasoning, and the same shape, as `autoArriveIfAtPickup` above.
   *
   * Only for the on-demand product (`routeId == null`) and only when auto-arrive
   * did not already carry the trip further.
   */
  if (!arrived) {
    try {
      const t = await prisma.trip.findUnique({
        where: { id: tripId },
        select: { status: true, routeId: true },
      });
      if (t && t.routeId == null && t.status === S.DRIVER_ASSIGNED) {
        await tripState.applyTransition(tripId, S.DRIVER_EN_ROUTE, {
          actor: ACTOR.SYSTEM,
          actorId: driverId,
          payload: { auto: true, reason: 'ACCEPT_IS_DEPARTURE' },
        });
      }
    } catch (err) {
      // Never fail an accept over this. The worst case is the old behaviour:
      // the driver taps "Head to Pickup" once, as they used to.
      logger.debug(`[accept] auto en-route skipped for ${tripId}: ${err?.message ?? err}`);
    }
  }

  /**
   * DRAW THE LINE NOW, NOT ON THE NEXT PING.
   *
   * The other half of item 15 ("the route polyline to the pickup point is
   * showing a straight line instead of following the road"). Snapshots are
   * built with `peekRouteForTrip`, which is read-only by design — so with no
   * cached `toPickup` leg the rider's map had no road geometry at all and the
   * only line on screen was their own dashed walk-to-the-kerb hint, which is
   * straight because it is a hint rather than a route. It stayed that way until
   * the driver's next location fix happened to compute one.
   *
   * The transition is the right moment to pay for it: once, user-initiated, and
   * exactly when the answer changes. Best-effort — a ride whose line could not
   * be drawn is still an accepted ride.
   */
  void routeGeometry.warmRouteForTrip(tripId).catch(() => {});

  const full = await prisma.trip.findUnique({ where: { id: tripId }, include: TRIP_INCLUDE });
  return {
    tripId,
    status: full?.status ?? result.trip.status,
    version: full?.version ?? result.trip.version,
    snapshot: buildTripSnapshot(full, {}),
    arrivedAtPickup: arrived,
  };
}

/**
 * WHEN THE DRIVER IS ALREADY THERE, SKIP "HEADING TO PICKUP" ENTIRELY.
 *
 * BUGFIX ("the driver tracking page is showing that the driver is at the pickup
 * point (eta) but it's still showing the text heading to pickup ... I think you
 * need to make sure that if the driver is at the pickup point, they skip the
 * heading to pickup status altogether and it moves straight to the at pickup
 * status. That would fix the discrepancy between the driver and rider apps.")
 *
 * The two apps were never disagreeing with each other — they were both rendering
 * DRIVER_EN_ROUTE correctly, because nothing could move the trip off it except
 * the driver tapping "I've arrived". A driver who accepted a ride from the very
 * kerb they were being sent to therefore spent the whole wait "on the way".
 *
 * Runs on accept; the location handler in driver.socket.js runs the same rule on
 * every fix for the driver who accepts from further out. Both go through
 * `applyTransition`, so the change is published on the trip channel like any
 * other and neither app has to compute anything.
 *
 * @returns {Promise<boolean>} whether the trip was moved to ARRIVED_AT_PICKUP.
 */
async function autoArriveIfAtPickup(tripId, driverId) {
  try {
    const trip = await prisma.trip.findUnique({
      where: { id: tripId },
      select: {
        id: true, status: true, pickupLat: true, pickupLng: true,
        bookings: {
          where: { ...seatOccupyingWhere() },
          select: { pickupLat: true, pickupLng: true },
        },
      },
    });
    if (!trip || (trip.status !== S.DRIVER_ASSIGNED && trip.status !== S.DRIVER_EN_ROUTE)) return false;

    const pickup = effectivePickup(trip);
    if (!pickup || !Number.isFinite(pickup.lat) || !Number.isFinite(pickup.lng)) return false;

    // Redis holds every fix; the Driver row is written through only every 15 s
    // or 60 m, so it can be a block behind at exactly the moment this matters.
    let where = null;
    try {
      const raw = await redis.get(`driver:${driverId}:location`);
      if (raw) {
        const p = JSON.parse(raw);
        // An old fix proves nothing about where the driver is NOW: a frozen GPS
        // re-sent by the heartbeat auto-arrived a driver 1.2 km from the rider
        // (run 47116823743 #5). No proof, no arrival — the driver swipes.
        if (Number.isFinite(p?.fixAt) && Date.now() - p.fixAt > ARRIVAL_FIX_MAX_AGE_MS) return false;
        if (Number.isFinite(p?.lat) && Number.isFinite(p?.lng)) where = { lat: p.lat, lng: p.lng };
      }
    } catch { /* fall through to the row */ }
    // The Driver row carries no fix time, so it can never prove an arrival.
    if (!where) return false;

    const metres = haversineMeters(where.lat, where.lng, pickup.lat, pickup.lng);
    if (!(metres <= ARRIVAL_RADIUS_M)) return false;

    // The table has no DRIVER_ASSIGNED → ARRIVED_AT_PICKUP edge, and it should
    // not grow one: every ride passes through EN_ROUTE so the timeline, the
    // receipts and the driver's own history stay comparable. Stepping through it
    // in the same breath is what makes the intermediate state unobservable,
    // which is the whole of what "skip it" means here.
    if (trip.status === S.DRIVER_ASSIGNED) {
      await tripState.applyTransition(tripId, S.DRIVER_EN_ROUTE, {
        actor: ACTOR.SYSTEM, actorId: driverId,
        payload: { auto: true, reason: 'ALREADY_AT_PICKUP' },
      });
    }
    await tripState.applyTransition(tripId, S.ARRIVED_AT_PICKUP, {
      actor: ACTOR.SYSTEM, actorId: driverId,
      payload: { auto: true, distanceM: Math.round(metres) },
    });
    logger.info(`[arrival] driver ${driverId} accepted trip ${tripId} from ${Math.round(metres)}m — landed at pickup`);
    return true;
  } catch (err) {
    // Never let this fail an accept. The worst case is the old behaviour.
    logger.debug(`[arrival] auto-arrive on accept skipped for ${tripId}: ${err?.message ?? err}`);
    return false;
  }
}

async function declineRide(driverId, tripId) {
  const advanced = await cascade.declineOffer(tripId, driverId);
  return { tripId, advanced };
}

/** Driver-side lifecycle. Every one of these is the same guarded write. */
async function driverAdvance(driverId, tripId, to, payload = {}) {
  const trip = await prisma.trip.findUnique({ where: { id: tripId }, select: { driverId: true } });
  if (!trip) throw new NotFoundError('Trip');
  if (trip.driverId !== driverId) throw new AppError('Not your trip', 403, 'FORBIDDEN');

  const { trip: updated } = await tripState.applyTransition(tripId, to, {
    actor: ACTOR.DRIVER,
    actorId: driverId,
    payload,
  });
  return { tripId, status: updated.status, version: updated.version };
}

const startEnRoute = (d, t) => driverAdvance(d, t, S.DRIVER_EN_ROUTE);
const markArrived = (d, t) => driverAdvance(d, t, S.ARRIVED_AT_PICKUP);
/**
 * STARTING A RIDE HAS PRECONDITIONS, AND THEY ARE THE SAME ON BOTH ENDPOINTS.
 *
 * BUGFIX (item 16, plus "gate starting a ride if no one has been boarded —
 * enforce the boarded functionality end to end"): somebody has to be in the
 * car, and any rider who asked for a Verify My Ride code has to have given it.
 * Neither was checked here; `boardPassenger` held the PIN rule and nothing at
 * all held the boarding rule, so both were steps a driver could swipe past.
 *
 * And it is the SAME start: delegated to `drivers.departTrip`, as `complete`
 * delegates to settlement. This path had the boarding guard but not the rest
 * of departure — a hailed ride started here never charged the rider's wait
 * at the pickup (`waitFeeFor`), so the two start buttons billed differently.
 */
const startTrip = async (d, t) => {
  const trip = await require('../drivers/drivers.service').departTrip(d, t);
  return { tripId: t, status: trip.status, version: trip.version ?? null };
};

/**
 * Complete a trip — and settle it.
 *
 * BUG THIS FIXES: THE DRIVER WAS NOT PAID.
 *
 * This used to run its own `applyTransition` to COMPLETED plus a booking
 * sweep, and stop there. All of the money — the commission decrement, the
 * wallet credit, the cash auto-settle for seats never marked boarded, the
 * `WalletTransaction` ledger rows, the rider Receipts and the DriverReceipt —
 * lives in `trips.service.completeTrip`, which was only ever reached through
 * the legacy `driver:arrived` SOCKET event. The rewired driver app completes
 * over `POST /rides/:id/complete`, which lands here. So on the new path the
 * ride ended, the rider was charged, and nothing was credited to anyone: no
 * earnings, no commission taken, no receipt, and a cash booking left
 * `paymentStatus: PENDING` forever.
 *
 * The fix is delegation, not duplication. Two implementations of settlement
 * is how the numbers drift apart — and `trips.service.completeTrip` already
 * does the whole thing inside ONE transaction (so completion and payment
 * settle or fail together), applies the transition itself via
 * `applyTransitionTx`, and guards its own idempotency on the trip status.
 * That guard is also why the transition cannot happen here first: this
 * function marking the trip COMPLETED would make the settlement bail out
 * early and move no money at all — precisely the failure documented at
 * drivers.service.js's boardPassenger.
 */
async function completeTrip(driverId, tripId) {
  const trip = await prisma.trip.findUnique({ where: { id: tripId }, select: { driverId: true } });
  if (!trip) throw new NotFoundError('Trip');
  if (trip.driverId !== driverId) throw new AppError('Not your trip', 403, 'FORBIDDEN');

  // Transition + booking closure + full settlement, in one transaction.
  await tripsService.completeTrip(tripId);

  const updated = await prisma.trip.findUnique({
    where: { id: tripId },
    select: { status: true, version: true },
  });

  // Back into the pool, immediately, without waiting for the next ping.
  const driver = await prisma.driver.findUnique({
    where: { id: driverId },
    select: { currentLat: true, currentLng: true, isOnline: true },
  });
  if (driver?.isOnline && driver.currentLat != null) {
    await supply.upsertDriver(driverId, driver.currentLat, driver.currentLng);
  }
  return { tripId, status: updated?.status ?? S.COMPLETED, version: updated?.version ?? 0 };
}

/**
 * Driver cancels an assigned ride.
 *
 * The trip goes to REASSIGNING and back into dispatch — SAME trip id, same
 * receipt, same share link, same support thread. That is what
 * `driverId String?` bought. Under the old NOT-NULL model the only way to
 * recover was to mint a new trip and lose all of it.
 */
async function driverCancel(driverId, tripId, reason = null) {
  const trip = await prisma.trip.findUnique({
    where: { id: tripId },
    select: { driverId: true, status: true, redispatchCount: true, routeId: true },
  });
  if (!trip) throw new NotFoundError('Trip');
  if (trip.driverId !== driverId) throw new AppError('Not your trip', 403, 'FORBIDDEN');

  const canRedispatch = !trip.routeId && trip.redispatchCount < MAX_REDISPATCH;

  if (!canRedispatch) {
    const { trip: updated } = await tripState.applyTransition(tripId, S.CANCELLED, {
      actor: ACTOR.DRIVER,
      actorId: driverId,
      payload: { reason, redispatchExhausted: trip.redispatchCount >= MAX_REDISPATCH },
      data: { cancelledBy: ACTOR.DRIVER, cancellationReason: reason },
    });
    return { tripId, status: updated.status, version: updated.version, redispatched: false };
  }

  await tripState.applyTransition(tripId, S.REASSIGNING, {
    actor: ACTOR.SYSTEM,
    actorId: driverId,
    payload: { reason, previousDriverId: driverId },
    data: {
      driverId: null,
      vehicleId: null,
      assignedAt: null,
      redispatchCount: { increment: 1 },
    },
  });

  /**
   * Record the abandonment before restarting the search.
   *
   * `excludeDriverId` below only covers THIS restart. On the second or third
   * redispatch of the same trip, the driver who dropped it first would be a
   * candidate again — `startCascade` clears the previous run's state, so nothing
   * in Redis remembers them. It reads these rows instead, which survive the
   * clear, a deploy and a Redis flush.
   *
   * `CANCELLED` rather than `DECLINED` on purpose: a decline is re-offerable on
   * a later sweep, abandoning an accepted trip is not. It also stops a
   * cancellation counting against the driver's decline rate, which is measured
   * from `action: 'DECLINED'` specifically.
   */
  await prisma.dispatchAction
    .create({ data: { driverId, tripId, action: 'CANCELLED' } })
    .catch(() => {});

  // A fresh search window: the re-search expired on the ORIGINAL request's
  // clock, so a rider dropped at minute 6 got 4 minutes (run 48542700642 #17).
  // Same dedupeKey = re-armed, not duplicated.
  await scheduledTasks.enqueue({
    type: TASK_REQUEST_EXPIRY,
    dedupeKey: tripId,
    tripId,
    runAt: new Date(Date.now() + requestExpirySeconds() * 1000),
    payload: { tripId },
  }).catch((err) => logger.warn(`[rides] re-arm expiry after driver cancel failed: ${err?.message ?? err}`));

  // The cancelling driver is excluded so they cannot immediately be re-offered
  // the ride they just dropped.
  await cascade.startCascade(tripId, { kind: 'REASSIGNMENT', excludeDriverId: driverId });

  const updated = await prisma.trip.findUnique({ where: { id: tripId } });
  return { tripId, status: updated.status, version: updated.version, redispatched: true };
}

/** Driver one-call rehydration. */
async function getDriverState(driverId) {
  const [driver, trip, offer, pendingRequests] = await Promise.all([
    prisma.driver.findUnique({
      where: { id: driverId },
      select: { id: true, name: true, status: true, isOnline: true, requestsPaused: true, currentLat: true, currentLng: true, walletBalancePesewas: true },
    }),
    findActiveTripForDriver(driverId),
    // "Is anyone waiting on me right now?" An offer is pushed over a socket
    // and never replayed — it carries no trip seq — so a phone that was asleep
    // or reconnecting for those twenty seconds has no other way to find out.
    cascade.getOfferForDriver(driverId).catch(() => null),
    /**
     * EVERY LIVE SEARCH, NOT JUST THE ONE OFFER.
     *
     * BUGFIX ("if I go to the dispatch page on the alerts page, I should be
     * able to see if there's an unaccepted offer").
     *
     * The exclusive offer above is a 45-second window and evaporates with its
     * own Redis TTL. The SEARCH behind it runs for five minutes, and for all of
     * that time there is a rider waiting who this driver could still take. That
     * is the durable fact a foregrounding app needs, and until now nothing
     * served it — which is why a driver who was a minute late back had no way
     * to discover the ride existed at all.
     */
    cascade.listSearchesForDriver(driverId).catch(() => []),
  ]);
  if (!driver) throw new NotFoundError('Driver');

  return {
    driver: {
      id: driver.id,
      name: driver.name,
      status: driver.status,
      isOnline: driver.isOnline,
      requestsPaused: driver.requestsPaused,
      lat: driver.currentLat,
      lng: driver.currentLng,
      walletBalancePesewas: driver.walletBalancePesewas,
    },
    trip: trip ? await buildTripSnapshotWithPath(trip, {}) : null,
    // Suppressed while already on a trip: a driver mid-ride cannot take a new
    // offer, and surfacing one would put a modal over their live trip screen.
    offer: trip ? null : offer,
    // Same rule for the list — but it is a LIST, not a modal, so it is only
    // suppressed from the offer card's point of view. The alerts screen still
    // asks for it separately.
    // And while paused: "Requests are paused" over "1 open to claim" whose
    // slider could only be refused (run 46397229453 #6).
    pendingRequests: trip || driver.requestsPaused ? [] : pendingRequests,
    serverNowMs: Date.now(),
  };
}

/**
 * FOREGROUND RESYNC — one call, everything true again.
 *
 * BUGFIX ("I need it to come as soon as I switch over to the driver app and the
 * app is foregrounded… fix this background and foreground thing so it's fixed
 * once and for all").
 *
 * `getDriverState` is a READ. It answers "is anyone waiting on me" perfectly
 * well, and it is what the app polls — but it cannot make anything happen, and
 * the failing case needs something to happen: a cascade parked on a driver who
 * was unreachable has to be told to look again, and an offer published into an
 * empty socket room has to be re-published now that the room has somebody in
 * it. Neither is a side effect a GET is allowed to have.
 *
 * So the app's foreground handler makes exactly one POST, and this is it. It
 * nudges the cascade first, then answers with the state — in that order, so a
 * search that was resweeped into an offer by the nudge is already in the reply
 * rather than waiting on the next poll.
 */
async function resyncDriver(driverId) {
  const { nudged } = await cascade.resyncDriver(driverId).catch(() => ({ nudged: 0 }));
  const state = await getDriverState(driverId);
  return { ...state, nudged };
}

// ── durable timer: nobody answered ───────────────────────────────────────────

scheduledTasks.registerHandler(TASK_REQUEST_EXPIRY, async (task) => {
  const { tripId } = task.payload || {};
  if (!tripId) return;
  const trip = await prisma.trip.findUnique({ where: { id: tripId }, select: { status: true } });
  if (!trip || !tripState.isLive(trip.status)) return;
  if (![S.REQUESTED, S.MATCHING, S.REASSIGNING].includes(trip.status)) return;

  await cascade.cancelCascade(tripId).catch(() => {});
  await tripState.applyTransition(tripId, S.EXPIRED, {
    actor: ACTOR.SYSTEM,
    payload: { reason: 'NO_DRIVER_IN_TIME', afterSeconds: requestExpirySeconds() },
  });
  logger.info(`Ride request ${tripId} expired — no driver in ${requestExpirySeconds()}s`);
});

module.exports = {
  quoteRide,
  requestRide,
  getActiveRide,
  getRideEvents,
  boostFare,
  movePickup,
  quoteRouteChange,
  applyRouteChange,
  continueToNextStop,
  cancelRide,
  acceptRide,
  declineRide,
  startEnRoute,
  markArrived,
  startTrip,
  completeTrip,
  driverCancel,
  getDriverState,
  resyncDriver,
  TASK_REQUEST_EXPIRY,
};
