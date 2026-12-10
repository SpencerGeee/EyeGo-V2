'use strict';

const { formatGhs, assertPesewas, percentOf } = require('../../utils/money');

const prisma = require('../../config/database');
const env = require('../../config/env');
const settings = require('../../config/settings');
const { AppError, NotFoundError, ForbiddenError } = require('../../utils/errors');
const { pushEnd } = require('../../services/live-activity-push.service');
const tripState = require('../../services/trip-state.service');
const logger = require('../../utils/logger');
const reconcile = require('../../services/trip-reconcile.service');
const riderWallet = require('../../services/rider-wallet.service');
const { seatOccupyingWhere, livePassengerWhere, riderCannotCancel } = require('../../utils/booking-status');

/**
 * EVERY SEAT THIS RIDER HOLDS ON THIS TRIP — the unit a cancellation acts on.
 *
 * A rider who covered a group owns one `Booking` row PER SEAT
 * (`isCoveredByLead`), and so does anyone who simply booked three seats for
 * their family. Both endpoints here took a single `bookingId`, and the rider app
 * has no per-seat cancel UI — there is one "cancel my booking" button. So a lead
 * booker with four seats got one of two wrong answers depending on how the
 * client behaved:
 *
 *   - call it once  → one seat cancelled, three still live and still billable,
 *                     with the rider believing they had cancelled;
 *   - call it N times → N separate late-cancellation fees, each computed against
 *                     one seat's fare, and N receipts for one cancellation.
 *
 * Neither is defensible. The fee is a penalty for cancelling a booking, not for
 * owning rows. This resolves the set once so both the quote and the cancellation
 * are computed over the same seats, in one transaction, with one fee and one
 * receipt.
 *
 * Scoped to seat-OCCUPYING statuses so a set that is half-cancelled already
 * (a retry, a partial failure) does not re-charge for seats that are gone.
 */
async function riderSeatsOnTrip(client, tripId, userId) {
  return client.booking.findMany({
    where: { tripId, userId, ...seatOccupyingWhere() },
    orderBy: { createdAt: 'asc' },
  });
}

/**
 * THE ONE DERIVATION OF "WHAT DOES CANCELLING COST".
 *
 * Read by the quote (`calculateCancellationFee`, which the rider's cancel sheet
 * shows) and by the charge (`cancelBookingWithFee`). It used to be written out
 * twice, once in each, which is how a quote and a charge come to disagree.
 *
 * TWO PRODUCTS, TWO CLOCKS.
 *
 * A seat on a bus is cancelled against the bus's departure time, and
 * `CancellationPolicy` prices that: free up to `freeCancelMin` before, half
 * after that, 100% once it has left. A HAILED RIDE HAS NO SUCH TIME — it is
 * created with `departureTime: new Date()` — so that arithmetic put every
 * hailed cancellation permanently in the "missed the bus" bucket and charged
 * the whole fare, one second after a driver accepted. A hailed ride is measured
 * from the moment a driver was assigned instead, which is when a real cost
 * (a driver already driving to the pickup) starts existing.
 *
 * @param {object} trip     needs status, tier, routeId, departureTime, assignedAt
 * @param {number} totalFarePesewas  the whole seat set's fare
 */
async function cancellationTermsFor(trip, totalFarePesewas) {
  const isHailed = trip.routeId == null;

  if (isHailed) {
    // Nobody has been sent anywhere yet — always free, whatever the knobs say.
    if (!tripState.hasDriver(trip.status)) {
      return {
        feePercentage: 0, feeAmountPesewas: 0, feeType: 'FREE',
        freeCancelSeconds: settings.get('RIDE_CANCEL_GRACE_SECONDS') ?? 120,
        secondsSinceAssigned: null,
        fareAmountPesewas: totalFarePesewas,
      };
    }

    const graceSeconds = settings.get('RIDE_CANCEL_GRACE_SECONDS') ?? 120;
    const flatFeePesewas = settings.get('RIDE_CANCEL_FEE_PESEWAS') ?? 0;
    const assignedAt = trip.assignedAt ? new Date(trip.assignedAt) : null;
    const secondsSinceAssigned = assignedAt ? Math.max(0, Math.round((Date.now() - assignedAt.getTime()) / 1000)) : 0;
    const withinGrace = secondsSinceAssigned <= graceSeconds;

    // Capped at the fare: a GH₵5 flat fee on a GH₵3 ride would charge more for
    // not taking it than for taking it.
    const fee = withinGrace ? 0 : Math.min(flatFeePesewas, totalFarePesewas);
    return {
      feePercentage: totalFarePesewas > 0 ? Math.round((fee / totalFarePesewas) * 100) : 0,
      feeAmountPesewas: fee,
      feeType: fee > 0 ? 'LATE_CANCELLATION' : 'FREE',
      freeCancelSeconds: graceSeconds,
      secondsSinceAssigned,
      fareAmountPesewas: totalFarePesewas,
    };
  }

  /**
   * ── A TRIP THAT HAS NOT LEFT CANNOT BE A NO-SHOW ──────────────────────────
   *
   * BUGFIX ("I chose to cancel the ride and the cancellation policy is telling
   * me I'll be charged 4.98 because the driver was already on the way — but the
   * trip was in FILLING status").
   *
   * Everything below this point decides the fee from ONE input: how many
   * minutes remain until `departureTime`. That is a reasonable model for a
   * scheduled bus and a completely wrong one for a trip that has not departed,
   * because `departureTime` is a PLAN and `status` is the fact. A group trip
   * still filling up has, by definition, gone nowhere and cost nobody anything
   * — and yet the moment its planned departure slipped into the past (which
   * happens on every trip that waits to fill, which is the entire point of
   * FILLING) the arithmetic below classed the rider as having missed a bus that
   * was still parked, and charged the no-show percentage.
   *
   * The status is the authority on whether anything has been spent. Before the
   * wheels turn, cancelling is free; the consequence is the rider's standing,
   * not their wallet. See `RIDE_CANCEL_FEE_PESEWAS`.
   */
  const PRE_DEPARTURE_STATUSES = ['SCHEDULED', 'FILLING', 'CONFIRMED', 'REQUESTED', 'MATCHING', 'REASSIGNING'];
  if (PRE_DEPARTURE_STATUSES.includes(trip.status)) {
    return {
      feePercentage: 0,
      feeAmountPesewas: 0,
      feeType: 'FREE',
      freeCancelMinutes: null,
      minutesUntilDeparture: Math.round(
        (new Date(trip.departureTime) - new Date()) / (1000 * 60),
      ),
      fareAmountPesewas: totalFarePesewas,
      /** Why it is free, so the sheet can say the true thing. */
      freeReason: 'NOT_DEPARTED',
    };
  }

  // ── the bus product, once it has actually set off ───────────────────────
  const policy = await prisma.cancellationPolicy.findFirst({
    where: { tier: trip.tier, isActive: true },
    orderBy: { createdAt: 'desc' },
  });

  const freeCancelMinutes = policy?.freeCancelMin ?? 60;
  const lateFeePct = policy?.lateFeePct ?? 50;
  const noShowFeePct = policy?.noShowFeePct ?? 100;

  const minutesUntilDeparture = (new Date(trip.departureTime) - new Date()) / (1000 * 60);

  let feePercentage = 0;
  let feeType = 'FREE';
  if (minutesUntilDeparture <= 0) {
    feePercentage = noShowFeePct;
    feeType = 'NO_SHOW';
  } else if (minutesUntilDeparture < freeCancelMinutes) {
    feePercentage = lateFeePct;
    feeType = 'LATE_CANCELLATION';
  }

  return {
    feePercentage,
    // ONE fee, over the whole set — not one fee per row.
    feeAmountPesewas: percentOf(totalFarePesewas, feePercentage / 100),
    feeType,
    freeCancelMinutes,
    minutesUntilDeparture: Math.round(minutesUntilDeparture),
    fareAmountPesewas: totalFarePesewas,
  };
}

/**
 * What cancelling would cost, for the rider's confirm sheet.
 *
 * Quoted for EVERY seat this rider holds on the trip — see `riderSeatsOnTrip`.
 */
/**
 * A BOOKING ID *OR* A TRIP ID — BECAUSE THE APP SENDS BOTH.
 *
 * BUGFIX — "I tried cancelling the trip I booked and it's telling me
 * cancellation failed and that booking not found."
 *
 * `/ride/[id]/cancel` is reached from four places. Three pass `booking.id`
 * (Activity, Trips, the trips banner). The fourth — `AssignedStage`, the cancel
 * button on the LIVE tracking surface, which is where a rider naturally
 * cancels — passed `tripId`, because every sibling route under `/ride/[id]/`
 * (tracking, chat, invite, sos) is keyed by trip. The screen then handed that
 * straight to `/cancellation/:bookingId/*`, which looked up a Booking by a Trip
 * id, found nothing, and reported the literal truth.
 *
 * The caller is fixed too, but this is the durable half: the two id spaces look
 * identical (both cuid), the route segment is genuinely ambiguous, and the next
 * screen to link here will make the same choice. Resolving it server-side means
 * it can only ever be wrong once.
 *
 * Trip ids resolve to the rider's OWN live seat on that trip — never anyone
 * else's — so this widens what the endpoint accepts without widening what it
 * lets you cancel.
 */
async function resolveBookingId(id, userId) {
  const direct = await prisma.booking.findUnique({ where: { id }, select: { id: true } });
  if (direct) return direct.id;

  const byTrip = await prisma.booking.findFirst({
    where: { tripId: id, userId, status: { notIn: ['CANCELLED', 'EXPIRED'] } },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  });
  if (byTrip) return byTrip.id;

  // Nothing live — but the rider may be asking about a seat they already
  // cancelled, and they are entitled to a truthful answer about that too.
  const anyOnTrip = await prisma.booking.findFirst({
    where: { tripId: id, userId },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  });
  if (anyOnTrip) return anyOnTrip.id;

  throw new NotFoundError('Booking');
}

async function calculateCancellationFee(id, userId) {
  const bookingId = await resolveBookingId(id, userId);
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: { trip: { select: { departureTime: true, tier: true, status: true, routeId: true, assignedAt: true } } },
  });
  if (!booking) throw new NotFoundError('Booking');
  if (booking.userId !== userId) throw new ForbiddenError();

  const seats = await riderSeatsOnTrip(prisma, booking.tripId, userId);
  // The booking being quoted may itself already be cancelled; the rider is still
  // entitled to a truthful answer about it, so fall back to it alone.
  const seatSet = seats.length > 0 ? seats : [booking];
  const totalFarePesewas = seatSet.reduce((sum, b) => sum + (b.fareAmountPesewas ?? 0), 0);

  const terms = await cancellationTermsFor(booking.trip, totalFarePesewas);
  return {
    ...terms,
    // So the confirm sheet can say "cancel all 4 seats" rather than implying one.
    seatCount: seatSet.length,
  };
}

/**
 * Cancel a booking with cancellation fee calculation and receipt generation.
 */
/**
 * THE FEE IS THE DRIVER'S COMPENSATION.
 *
 * A late cancellation or a no-show costs the driver who drove to the pickup or
 * held the seat — the rider paid the fee for exactly that, and it used to stay
 * with the platform in full. Paid to the driver less the trip's commission, the
 * way every fare is (Uber/Bolt). `grossPesewas` is what was actually kept from
 * the rider; nothing collected, nothing paid.
 */
async function payDriverCancellationFee(tx, trip, grossPesewas, description) {
  if (!trip?.driverId || !(grossPesewas > 0)) return 0;
  const { commissionRateFor } = require('../trips/fare.calculator');
  const net = grossPesewas - percentOf(grossPesewas, commissionRateFor(trip));
  if (net <= 0) return 0;
  await require('../wallet/wallet.service').moveDriverBalance(tx, {
    driverId: trip.driverId, deltaPesewas: net, type: 'CANCELLATION_FEE', description, tripId: trip.id,
  });
  return net;
}

async function cancelBookingWithFee(id, userId, { reason, note } = {}) {
  // Same either-id resolution as the fee quote above — the two endpoints are
  // reached from the same screen and must accept the same thing.
  const bookingId = await resolveBookingId(id, userId);
  const result = await prisma.$transaction(async (tx) => {
    const booking = await tx.booking.findUnique({
      where: { id: bookingId },
      include: {
        trip: {
          include: {
            route: { select: { originName: true, destinationName: true } },
            driver: { select: { name: true } },
          },
        },
        user: true,
      },
    });
    if (!booking) throw new NotFoundError('Booking');
    if (booking.userId !== userId) throw new ForbiddenError();

    /**
     * Cancel the rider's WHOLE seat set on this trip, not the one row named in
     * the URL. See `riderSeatsOnTrip` for why. Everything below — the fee, the
     * refund, the seat-counter decrement, the receipt — is computed once over
     * this set.
     */
    const seatSet = await riderSeatsOnTrip(tx, booking.tripId, userId);
    // Already cancelled (a retry, a double tap): nothing to do, and re-running
    // would charge a second fee for a booking that no longer holds a seat.
    if (seatSet.length === 0) {
      /**
       * ALREADY CANCELLED — WHICH SAYS NOTHING ABOUT THE TRIP.
       *
       * BUGFIX (items 3 / 4 / 12). This returned here with `transition: null`,
       * skipping the whole trip-reconciliation block at the bottom of the
       * transaction. So the second tap on Cancel — a retry, a double tap, a
       * client that fired both the row button and the sheet — left a trip in a
       * LIVE status with no passenger on it, permanently:
       *
       *   - the rider was told "you already have a ride in progress" for a ride
       *     they had cancelled twice;
       *   - the driver stayed BUSY to `isDriverAvailable` and silently left the
       *     dispatch pool;
       *   - the trip kept being advertised on every driver's Dispatch board.
       *
       * The post-commit reconcile (see below) is what closes it now — flagged
       * here so the caller runs it on this path too.
       */
      return { booking, refundAmountPesewas: 0, cancellationFeePesewas: null, receipt: null, transition: null, seatCount: 0, alreadyCancelled: true };
    }
    if (riderCannotCancel(booking.trip.status, [booking, ...seatSet])) {
      throw new AppError('This ride has already happened — if something went wrong, raise it from the receipt.', 409, 'RIDE_ALREADY_TAKEN');
    }
    const seatIds = seatSet.map((b) => b.id);

    /**
     * CLAIM THE SEATS BEFORE ANY MONEY MOVES. Two cancels at once (a double
     * tap, a retry) both read the set above as live — this is READ COMMITTED —
     * and both refunded it. The conditional write serialises them: the second
     * blocks on the row locks, then matches nothing once the first commits.
     */
    const claimed = await tx.booking.updateMany({
      where: { id: { in: seatIds }, ...seatOccupyingWhere() },
      data: { status: 'CANCELLED', seatNumber: null },
    });
    if (claimed.count === 0) {
      return { booking, refundAmountPesewas: 0, cancellationFeePesewas: null, receipt: null, transition: null, seatCount: 0, alreadyCancelled: true };
    }
    if (claimed.count !== seatIds.length) {
      throw new AppError('Your booking changed while cancelling — try again.', 409, 'CANCEL_CONFLICT');
    }
    const totalFarePesewas = seatSet.reduce((sum, b) => sum + (b.fareAmountPesewas ?? 0), 0);
    const paidSeats = seatSet.filter((b) => b.paymentStatus === 'PAID');
    const paidFarePesewas = paidSeats.reduce((sum, b) => sum + (b.fareAmountPesewas ?? 0), 0);

    const now = new Date();
    /**
     * The SAME derivation the rider was quoted — see `cancellationTermsFor`.
     * This block used to restate the policy inline, so the quote and the charge
     * were two implementations of one rule and free to drift.
     *
     * ONE fee for the cancellation, charged against the total the rider is
     * walking away from. Charging it per row would multiply the penalty by the
     * number of seats — a lead booker with four seats paid four late fees.
     */
    const terms = await cancellationTermsFor(booking.trip, totalFarePesewas);
    const cancellationFeePesewas = terms.feeAmountPesewas > 0 ? terms.feeAmountPesewas : null;

    // Refund only what was actually paid. Unpaid seats in the set (cash, or a
    // hold that never settled) owe nothing back.
    let refundAmountPesewas = 0;
    if (paidSeats.length > 0) {
      refundAmountPesewas = cancellationFeePesewas
        ? Math.max(0, paidFarePesewas - cancellationFeePesewas)
        : paidFarePesewas;

      /**
       * Back to WHOEVER PAID each seat, not to whoever sat in it.
       *
       * A group host who covered everyone pays for seats owned by guests. This
       * credited the refund to `booking.userId` — so a guest who cancelled a
       * seat the host had paid for walked off with the host's money. The fee is
       * shared across seats by fare; the last seat takes the rounding.
       * (Both the PaymentTransaction record and the ledger row go to the payer.)
       */
      if (refundAmountPesewas > 0) {
        const shares = new Map();
        let left = refundAmountPesewas;
        for (let i = 0; i < paidSeats.length; i += 1) {
          const b = paidSeats[i];
          const share = i === paidSeats.length - 1
            ? left
            : Math.floor((refundAmountPesewas * (b.fareAmountPesewas ?? 0)) / Math.max(1, paidFarePesewas));
          left -= share;
          const payer = await payerOf(tx, b.id, booking.userId);
          shares.set(payer, (shares.get(payer) ?? 0) + share);
        }
        for (const [payerId, amount] of shares) {
          if (amount <= 0) continue;
          await tx.paymentTransaction.create({
            data: {
              bookingId,
              userId: payerId,
              amountPesewas: amount,
              status: cancellationFeePesewas ? 'PARTIAL_REFUND' : 'REFUNDED',
              paystackRef: booking.paystackRef,
              gatewayResponse: cancellationFeePesewas
                ? `Refunded ${formatGhs(amount)} (fee: ${formatGhs(cancellationFeePesewas)})`
                : 'Full refund processed',
            },
          });
          await riderWallet.record({
            userId: payerId,
            type: riderWallet.TYPES.REFUND,
            amountPesewas: amount,
            description: payerId === booking.userId ? 'Refund for a cancelled ride' : 'Refund: a seat you paid for was cancelled',
            bookingId: booking.id,
            tx,
          });
        }
      }
    }

    // What the rider did not get back is the driver's, less commission.
    if (paidSeats.length > 0 && cancellationFeePesewas) {
      await payDriverCancellationFee(tx, booking.trip, paidFarePesewas - refundAmountPesewas, 'Cancellation fee — a rider cancelled late');
    }

    // Cancel every seat in the set. The fee is stamped on the named booking
    // only (below), so a report summing `cancellationFeePesewas` across rows
    // sees the one penalty that was actually charged.
    if (seatIds.length > 1) {
      await tx.booking.updateMany({
        where: { id: { in: seatIds.filter((id) => id !== bookingId) } },
        data: {
          status: 'CANCELLED',
          seatNumber: null,
          cancelledAt: now,
          cancellationReason: note ? `${reason || 'other'}: ${note}` : (reason || null),
        },
      });
    }

    // Update booking with cancellation info
    const updated = await tx.booking.update({
      where: { id: bookingId },
      data: {
        status: 'CANCELLED',
        seatNumber: null,
        cancelledAt: now,
        // Booking has no separate free-text column — fold the rider's "Other"
        // note into the reason string so it isn't silently dropped.
        cancellationReason: note ? `${reason || 'other'}: ${note}` : (reason || null),
        cancellationFeePesewas: cancellationFeePesewas,
      },
    });

    /**
     * Give back one counted seat per PAID booking cancelled.
     *
     * `confirmedSeats` is incremented only when money settles, so only the paid
     * rows in this set were ever counted. Clamped by reading the current value
     * rather than a bare `gt: 0` guard: decrementing by N when fewer than N are
     * counted would take it negative, and `availableSeats` is
     * `maxSeats - confirmedSeats`, so a negative counter advertises MORE seats
     * than the vehicle has.
     */
    if (paidSeats.length > 0) {
      const current = await tx.trip.findUnique({
        where: { id: booking.tripId },
        select: { confirmedSeats: true },
      });
      const give = Math.min(paidSeats.length, current?.confirmedSeats ?? 0);
      if (give > 0) {
        await tx.trip.update({
          where: { id: booking.tripId },
          data: { confirmedSeats: { decrement: give } },
        });
      }
    }

    // One receipt for one cancellation, carrying the set's totals.
    let receipt = null;
    if (paidSeats.length > 0) {
      receipt = await generateReceipt(
        tx,
        { ...booking, fareAmountPesewas: paidFarePesewas },
        refundAmountPesewas,
        cancellationFeePesewas,
      );
    }

    /**
     * NOBODY IS ON THE TRIP ANY MORE. WHAT HAPPENS TO THE TRIP?
     *
     * This asked only one of the two questions: "should a part-full bus go back
     * on sale?" — and answered it for FILLING and CONFIRMED. A hailed ride is
     * never in either state, so cancelling one moved the BOOKING to CANCELLED
     * and left the TRIP exactly where it was. Everything downstream then
     * believed a ride was still running that had no passenger:
     *
     *   - the driver kept the trip on their screen and drove to the pickup;
     *   - `isDriverAvailable` saw them as busy, so dispatch skipped them;
     *   - the rider could not book anything else — `POST /rides` answered
     *     "You already have a ride in progress" for a ride they had just
     *     cancelled AND paid a fee on.
     *
     * A bus with seats left goes back on sale; anything else with nobody left
     * aboard is over, and has to be said through the state machine so both apps
     * are told rather than discovering it on a refetch.
     */
    // `seatOccupyingWhere()` includes COMPLETED — a finished booking still owns
    // its seat on the record. That is right for availability and wrong here:
    // one completed row made a trip with no live passenger read as occupied, so
    // it was never cancelled. The question this asks is "is anyone still
    // expecting to travel", which is `livePassengerWhere()`.
    const activeCount = await tx.booking.count({
      where: {
        tripId: booking.tripId,
        ...livePassengerWhere(),
      },
    });
    let transition = null;
    if (activeCount === 0 && !tripState.isTerminal(booking.trip.status)) {
      if (['FILLING', 'CONFIRMED'].includes(booking.trip.status)) {
        // Last rider left a bus that has not set off: back on sale.
        transition = await tripState.applyTransitionTx(tx, booking.tripId, 'SCHEDULED', {
          actor: tripState.ACTOR.SYSTEM,
          payload: { reason: 'ALL_BOOKINGS_CANCELLED' },
        });
      } else if (booking.trip.status !== 'SCHEDULED' && booking.trip.status !== 'IN_PROGRESS') {
        // A hailed ride, or a bus already under way to a pickup with nobody on
        // it. `IN_PROGRESS` is excluded deliberately: a rider sitting in the car
        // does not cancel their way out of a moving trip — that is support's to
        // do, and the state machine refuses it for a RIDER anyway.
        transition = await tripState.applyTransitionTx(tx, booking.tripId, 'CANCELLED', {
          actor: tripState.ACTOR.RIDER,
          actorId: userId,
          data: { cancelledBy: tripState.ACTOR.RIDER, cancellationReason: reason || null },
          payload: { reason: reason || null, cancellationFeePesewas },
        });
      }
    }

    return {
      booking: updated,
      refundAmountPesewas,
      cancellationFeePesewas,
      receipt,
      transition,
      // The client says "4 seats cancelled", not "your booking was cancelled".
      seatCount: seatSet.length,
    };
  });

  // Post-commit: tell both apps what happened to the trip itself.
  tripState.publishCommitted(result.transition);

  /**
   * AND THEN CHECK THE TRIP IS ACTUALLY OVER.
   *
   * The in-transaction block above handles the case it was written for — the
   * last live booking on the trip, in a status it recognises. It has three
   * holes, and each one mints a trip in a LIVE status with nobody on it:
   *
   *   - the `alreadyCancelled` early return never reaches it at all;
   *   - `activeCount` is counted with `seatOccupyingWhere()`, which includes
   *     COMPLETED, so a trip carrying one finished booking never reads as
   *     empty;
   *   - the `else if` skips `SCHEDULED`, which a hailed ride can reach through
   *     a redispatch.
   *
   * `reconcileTrip` asks the one question that matters — are there any LIVE
   * passengers left — and is idempotent, so running it after a transition that
   * already cancelled the trip costs one indexed read and does nothing. Not
   * awaited into the response: the rider's cancellation has already succeeded
   * and must not fail on this.
   */
  reconcile
    .reconcileTrip(result.booking.tripId, { reason: 'RIDER_CANCELLED_LAST_SEAT' })
    .catch((err) => logger.debug(`[Cancellation] reconcile failed (non-blocking): ${err?.message ?? err}`));

  /**
   * And stop looking for a driver for a ride nobody is on.
   *
   * A hailed ride cancelled while it was still REASSIGNING (the driver bailed
   * and dispatch was mid-sweep) leaves an offer chain running. Without this the
   * next driver in the cascade is woken for a trip that is already CANCELLED,
   * accepts it, and gets a 409 they did nothing to deserve.
   */
  if (result.transition?.trip?.status === 'CANCELLED') {
    require('../../services/dispatch-cascade.service')
      .cancelCascade(result.transition.trip.id)
      .catch((err) => logger.debug(`[Cancellation] cascade stop failed (non-blocking): ${err?.message ?? err}`));
  }

  // Fire-and-forget: end this rider's Live Activity outside the DB
  // transaction (it's a network call to Apple, not something that should
  // hold a transaction open or roll back the cancellation if it fails).
  if (result.booking.liveActivityPushToken) {
    pushEnd(result.booking.liveActivityPushToken, { status: 'CANCELLED', statusText: 'Trip cancelled' })
      .then(() => prisma.booking.update({
        where: { id: result.booking.id },
        data: { liveActivityPushToken: null, liveActivityId: null },
      }))
      .catch((err) => logger.debug('[Cancellation] Live Activity end push failed (non-blocking):', err?.message ?? err));
  }

  return result;
}

/**
 * Generate a receipt for a completed booking.
 */
async function generateReceipt(tx, booking, refundAmountPesewas = 0, cancellationFeePesewas = null) {
  const receiptNumber = `RCT-${Date.now().toString(36).toUpperCase()}-${booking.id.slice(0, 4).toUpperCase()}`;

  // Calculate breakdown
  const platformFeePesewas = booking.commissionAmountPesewas || 0;
  const driverEarningsPesewas = booking.fareAmountPesewas - platformFeePesewas;

  const receipt = await tx.receipt.create({
    data: {
      bookingId: booking.id,
      userId: booking.userId,
      receiptNumber,
      totalPaidPesewas: refundAmountPesewas > 0 ? refundAmountPesewas : booking.fareAmountPesewas,
      platformFeePesewas: cancellationFeePesewas ? Math.min(platformFeePesewas, booking.fareAmountPesewas - refundAmountPesewas) : platformFeePesewas,
      driverEarningsPesewas: cancellationFeePesewas ? Math.max(0, driverEarningsPesewas - cancellationFeePesewas) : driverEarningsPesewas,
      discountAppliedPesewas: 0,
      cancellationFeePesewas: cancellationFeePesewas,
      paymentMethod: booking.paymentMethod,
      paidAt: refundAmountPesewas > 0 ? new Date() : booking.updatedAt,
    },
  });

  return receipt;
}

/**
 * Full (100%) refund for a booking cancelled by the driver/platform, not the rider.
 * No cancellation fee applies since the rider isn't at fault. Must be called inside
 * an existing $transaction (tx) alongside the booking status update.
 */
/**
 * Who actually paid for a seat: the payer of record on its settled charge (a
 * group host for covered seats), else the booking's own rider.
 */
async function payerOf(tx, bookingId, fallbackUserId) {
  const paid = await tx.paymentTransaction.findFirst({
    where: { bookingId, status: 'SUCCESS' },
    orderBy: { createdAt: 'asc' },
    select: { userId: true },
  });
  return paid?.userId ?? fallbackUserId;
}

async function refundBookingForDriverCancellation(tx, booking, reasonLabel = 'Driver-cancelled trip') {
  if (booking.paymentStatus !== 'PAID') return null;
  // Cash was handed to the driver; the platform never held it, so there is
  // nothing of ours to give back.
  if (booking.paymentMethod === 'CASH') return null;
  /**
   * ONCE. Whoever flips PAID → REFUNDED refunds; every later caller is a no-op.
   * The state machine refunds on every undriven ending, and several callers
   * also refund in their own transactions — without this claim a cancellation
   * that passed through both paid the rider twice.
   */
  const claimed = await tx.booking.updateMany({
    where: { id: booking.id, paymentStatus: 'PAID' },
    data: { paymentStatus: 'REFUNDED' },
  });
  if (claimed.count === 0) return null;
  // The payer, not the passenger — see `payerOf`.
  const payerId = await payerOf(tx, booking.id, booking.userId);

  await tx.paymentTransaction.create({
    data: {
      bookingId: booking.id,
      userId: payerId,
      amountPesewas: booking.fareAmountPesewas,
      status: 'REFUNDED',
      paystackRef: booking.paystackRef,
      gatewayResponse: `Refunded: ${reasonLabel}`,
    },
  });

  if (payerId) {
    /**
     * THROUGH THE LEDGER, NOT AROUND IT.
     *
     * This was a bare `walletBalancePesewas: { increment }`. The
     * `paymentTransaction` row written above is a record of the REFUND against
     * the booking — it is not a wallet ledger entry, and the comment at the
     * other refund site says as much: "does not itself move money".
     *
     * So the money moved and the rider's wallet history did not mention it.
     * Two consequences, both bad and both silent: a rider looking at their
     * wallet cannot see where the credit came from (or, when they claim they
     * were never refunded, nobody can prove otherwise), and
     * `riderWallet.reconcile()` — which sums WalletTransaction against the
     * balance — is off by the total of every refund ever issued.
     *
     * `prisma/schema.prisma` states the invariant outright: "Never write the
     * balance without writing a row." `riderWallet.record` is the only thing
     * that upholds it, and it takes `tx` so it joins this transaction rather
     * than opening a second one.
     */
    await riderWallet.record({
      userId: payerId,
      type: riderWallet.TYPES.REFUND,
      amountPesewas: booking.fareAmountPesewas,
      description: reasonLabel,
      bookingId: booking.id,
      tx,
    });
  }

  return generateReceipt(tx, booking, booking.fareAmountPesewas, null);
}

/**
 * The booking + platform fee inside an on-demand fare (fare.calculator
 * `calculateFare` on-demand: total = ride + percentOf(ride, bookingFeeRate) +
 * platformFee). Solved back from the trip's pinned rates, since only the total
 * is stored. 0 when it does not fit (seat trips, unpinned rows, a discounted
 * total), and the receipt falls back to one "Ride" line.
 * ponytail: route changes add per-delta rounding, so ±1 pesewa is accepted.
 */
function onDemandFeesIn(trip, ridePlusFees) {
  if (!trip || trip.routeId || trip.bookingFeeRate == null || !(ridePlusFees > 0)) return 0;
  const platform = trip.platformFeePesewas ?? 0;
  const est = Math.round((ridePlusFees - platform) / (1 + trip.bookingFeeRate));
  for (const ride of [est, est - 1, est + 1]) {
    if (ride > 0 && Math.abs(ride + percentOf(ride, trip.bookingFeeRate) + platform - ridePlusFees) <= 1) {
      return ridePlusFees - ride;
    }
  }
  return 0;
}

/**
 * Get receipt for a booking.
 */
async function getReceipt(bookingId, userId) {
  const TRIP_INCLUDE = {
    trip: {
      include: {
        route: { select: { originName: true, destinationName: true } },
        // No phone: a receipt outlives the ride, and the number's reason to exist does not.
        driver: { select: { name: true } },
        vehicle: { select: { make: true, model: true, plateNumber: true } },
      },
    },
  };

  const receipt = await prisma.receipt.findFirst({
    where: { bookingId, userId },
    include: { booking: { include: TRIP_INCLUDE } },
  });

  /**
   * A CASH RIDE HAS NO RECEIPT ROW, AND STILL HAS A FARE.
   *
   * BUGFIX ("on the trip complete page of the rider app it's showing that my
   * total fare is 5.75, which is supposed to be 69 since i paid for everyone").
   *
   * `Receipt` rows are minted by `generateTripReceipt`, which returns early
   * unless `paymentStatus === 'PAID'` — so a cash trip, the default in this
   * market, finishes with no row at all. This function then threw 404, the
   * rider's complete screen lost `fareBreakdown` with it, and its fallback chain
   * dropped to `activeBooking.fareAmountPesewas`: ONE booking, ONE seat. A rider
   * who covered twelve seats was shown a twelfth of what they owe.
   *
   * So the receipt ROW is now optional and only supplies the receipt number and
   * the platform fee. The fare comes from `getTripFareForRider` either way,
   * which is the same derivation every other surface reads and the only one that
   * knows about cover-all.
   */
  const booking =
    receipt?.booking ??
    (await prisma.booking.findFirst({
      where: { id: bookingId, userId },
      include: TRIP_INCLUDE,
    }));

  if (!booking) throw new NotFoundError('Receipt');

  /**
   * WHAT THE RIDER ACTUALLY PAID FOR THIS TRIP, not what one seat cost.
   *
   * BUGFIX. A `Receipt` row is per BOOKING, and a rider who chose "I'm paying for
   * everyone" owns one booking per covered seat — so the rider's trip-complete
   * screen read a single row and announced one seat's fare for a ride they had
   * paid the whole van's price for. Same defect as the driver's receipt, from the
   * other side of the same rows.
   *
   * `fareBreakdown` is the whole obligation, from the one derivation every other
   * surface now reads (bookings.service `getTripFareForRider`). The per-seat row
   * is still there underneath it, unchanged, for anyone who wants the single seat.
   */
  const { getTripFareForRider } = require('../bookings/bookings.service');
  const tripFare = await getTripFareForRider(booking.tripId, userId).catch(() => null);
  // Settled tips, as GET /bookings/:id does. This was a hardcoded 0, so the
  // receipt the app actually opens never showed one (run 47210393943 #13).
  const tips = await prisma.paymentTransaction
    .aggregate({ where: { bookingId: booking.id, gatewayResponse: 'TIP', status: 'SUCCESS' }, _sum: { amountPesewas: true } })
    .catch(() => null);

  // Its own line on the receipt; it was buried in "Ride" (run 48448317364 #17).
  const doorstep = tripFare ? Math.max(0, Number(booking.trip?.doorstepSurchargePesewas) || 0) : 0;
  const extras = tripFare
    ? tripFare.cargoSurchargePesewas + tripFare.deviationSurchargePesewas + (booking.waitFeePesewas || 0) + doorstep
    : 0;
  // Fee base unchanged: the booking fee is charged on the ride INCLUDING the
  // doorstep surcharge (fare.calculator soloRidePesewas), so it is added back.
  const riderFees = tripFare ? onDemandFeesIn(booking.trip, tripFare.totalPesewas - extras + doorstep) : 0;

  return {
    ...(receipt ?? {}),
    // Always present, Receipt row or not: a cash ride has none, and the app's
    // receipt schema requires both (packages/api schemas.ts ReceiptSchema).
    bookingId: booking.id,
    paymentMethod: receipt?.paymentMethod ?? booking.paymentMethod,
    // A cash ride genuinely has no receipt number yet. Null says so; inventing
    // one would put a reference on screen that support cannot look up.
    receiptNumber: receipt?.receiptNumber ?? null,
    booking,
    fareBreakdown: tripFare
      ? {
          // Ride + surcharges + fees = total, by construction. The wait fee is a
          // surcharge here; it used to sit inside the ride line while the app
          // also drew a "Waiting time" row, so the rows over-added.
          baseFarePesewas: tripFare.totalPesewas - extras - riderFees,
          surcharges: extras,
          doorstepSurchargePesewas: doorstep,
          // NOT Receipt.platformFeePesewas — that is the DRIVER's commission
          // (run 45876255150 #24). This is the rider's booking + platform fee,
          // the same split the driver's summary names (run 47417526545 #8).
          platformFeePesewas: riderFees,
          discount: receipt?.discountAppliedPesewas ?? 0,
          tip: tips?._sum?.amountPesewas ?? 0,
          total: tripFare.totalPesewas,
          seatCount: tripFare.seatCount,
          perSeatPesewas: tripFare.perSeatPesewas,
        }
      : undefined,
  };
}

/**
 * Generate receipt for a completed trip (called when trip completes).
 */
async function generateTripReceipt(bookingId) {
  return prisma.$transaction(async (tx) => {
    const booking = await tx.booking.findUnique({
      where: { id: bookingId },
      include: { trip: true },
    });
    if (!booking) throw new NotFoundError('Booking');
    if (booking.paymentStatus !== 'PAID') return null;

    // Check if receipt already exists
    const existing = await tx.receipt.findFirst({ where: { bookingId } });
    if (existing) return existing;

    return generateReceipt(tx, booking);
  });
}

/**
 * Get all receipts for a user.
 */
async function getUserReceipts(userId, page = 1, limit = 20) {
  const skip = (page - 1) * limit;
  const [receipts, total] = await Promise.all([
    prisma.receipt.findMany({
      where: { userId },
      include: {
        booking: {
          include: {
            trip: {
              select: {
                id: true,
                shortId: true,
                departureTime: true,
                route: { select: { originName: true, destinationName: true } },
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
    }),
    prisma.receipt.count({ where: { userId } }),
  ]);

  return { receipts, total, page, totalPages: Math.ceil(total / limit) };
}

module.exports = {
  calculateCancellationFee,
  cancelBookingWithFee,
  payDriverCancellationFee,
  refundBookingForDriverCancellation,
  payerOf,
  getReceipt,
  getUserReceipts,
  generateTripReceipt,
};
