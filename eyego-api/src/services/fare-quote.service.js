'use strict';

const crypto = require('crypto');
const redis = require('../config/redis');
const env = require('../config/env');
const { AppError } = require('../utils/errors');
const { calculateRideFare } = require('../modules/trips/fare.calculator');
const { roadDistanceKm } = require('./mapbox.service');
const { haversineMeters } = require('../utils/geo');

/**
 * How far off the road network a pickup pin has to sit before collecting the
 * rider is a doorstep pickup rather than a kerbside one.
 *
 * 40 m is roughly "not on the road you can see from the road" — past the
 * combined error of a phone fix and the road centreline, and short enough that
 * a compound set back from a lane still counts. Below it there is no detour to
 * price: the driver stops where they were going to stop anyway.
 */
const DOORSTEP_OFFSET_METERS = Number(process.env.DOORSTEP_OFFSET_METERS ?? 40);

/**
 * Past this, the pin is not a doorstep a driver can reach — it is a place with
 * no road to it. 800 m is a long private drive or a compound at the back of an
 * unmapped lane, and well short of "you dropped the pin in the sea".
 */
const DOORSTEP_MAX_OFFSET_METERS = Number(process.env.DOORSTEP_MAX_OFFSET_METERS ?? 800);
const { getSurgeMultiplier } = require('../modules/trips/surge.service');
const logger = require('../utils/logger');
// Owns the whole reputation model — see the note where the discount is applied.
const standingService = require('./standing.service');

/**
 * Upfront pricing: the rider is quoted a price, and that exact price is what
 * they are charged.
 *
 * WHY A SIGNED QUOTE. Before this, the price shown on the request screen and
 * the price written to the booking were two independent computations that
 * happened to use the same inputs. Any drift between them — a surge tick, a
 * rounding difference, a client sending a stale distance — silently became a
 * charge the rider never agreed to, with nothing to point at afterwards.
 *
 * A quote is now a server-issued artefact:
 *
 *   quoteId   64 hex chars, HMAC of the priced inputs under a server secret.
 *             The client cannot mint one and cannot alter one.
 *   expiresAt short-lived. Prices move; a quote from twenty minutes ago is not
 *             a promise, so booking against it fails 409 FARE_EXPIRED rather
 *             than charging yesterday's surge.
 *   one-shot  redeemed atomically in Redis, so a replayed quote cannot buy two
 *             rides at one price.
 *
 * Changing the destination voids the quote — the priced inputs no longer match
 * the ride, and re-quoting is the honest answer.
 */

const QUOTE_TTL_SECONDS = parseInt(process.env.FARE_QUOTE_TTL_SECONDS, 10) || 120;
/** How long a re-quote of the same trip returns the first price (see createQuote). */
// 30 min: must outlive a full search (~17 min) plus its "Try again" (run 47116823743 #6).
const PRICE_LOCK_SECONDS = parseInt(process.env.FARE_PRICE_LOCK_SECONDS, 10) || 1800;

/**
 * The HMAC key.
 *
 * This read `env.JWT_SECRET`, which IS NOT A KEY IN THE ENV SCHEMA — the
 * schema defines `JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET`, and zod strips
 * anything it does not define. So `SECRET` was `undefined`, and
 * `crypto.createHmac('sha256', undefined)` throws a TypeError: EVERY call to
 * `createQuote` failed with a 500 before it priced anything, which meant no
 * rider could get as far as a fare on the request screen.
 *
 * Asserted at load rather than defaulted. A quote signed with a fallback
 * secret is a quote anyone can mint, and this file exists specifically to stop
 * a client naming its own price.
 */
const SECRET = env.JWT_ACCESS_SECRET;
if (!SECRET) {
  throw new Error(
    'fare-quote.service: JWT_ACCESS_SECRET is required to sign fare quotes. ' +
      'Without it a quote is unverifiable and a client could name its own price.',
  );
}
const quoteKey = (id) => `fare:quote:${id}`;

/** The exact fields the price depends on. Anything not here cannot change it. */
function canonicalInputs(q) {
  return JSON.stringify([
    q.userId,
    q.tier,
    Number(q.pickupLat).toFixed(5),
    Number(q.pickupLng).toFixed(5),
    Number(q.dropoffLat).toFixed(5),
    Number(q.dropoffLng).toFixed(5),
    q.seatCount,
    q.doorstepPickup ? 1 : 0,
    // Part of the price, so part of the signature. Left out, a client could
    // redeem a quote priced for a 3 km detour against a booking claiming none.
    // Fixed precision for the same reason `distanceKm` has it: the signed text
    // must be the same string on both sides.
    q.doorstepDetourKm == null ? 'n' : Number(q.doorstepDetourKm).toFixed(3),
    q.heavyLoad ? 1 : 0,
    q.distanceKm.toFixed(3),
    q.surgeMultiplier.toFixed(2),
    // An integer number of pesewas, so it signs as itself. When this was a
    // float the signed text was whatever `JSON.stringify` chose to print for
    // it, and a value that re-derived as 25.500000000000004 on the redeem side
    // would fail its own signature check for no visible reason.
    q.amountPesewas,
  ]);
}

function sign(inputs) {
  return crypto.createHmac('sha256', SECRET).update(inputs).digest('hex');
}

/**
 * Price a ride and issue a redeemable quote.
 *
 * Distance comes from the routing engine, not from the client and not from a
 * straight line — the rider is quoted for the road they will actually travel.
 */
async function createQuote({
  userId,
  tier = 'ECO',
  pickupLat,
  pickupLng,
  dropoffLat,
  dropoffLng,
  seatCount = 1,
  /**
   * NO DEFAULT ON PURPOSE — `undefined` MEANS "THE RIDER HAS NOT SAID".
   *
   * This used to default to `false`, which made "not stated" and "declined"
   * the same value. The derivation below needs to tell them apart: an off-road
   * pin the rider has said nothing about IS a doorstep pickup, while one they
   * explicitly declined moves the pickup to the kerb. With the default in
   * place every quote looked like a decline and the fee could never apply.
   */
  doorstepPickup,
  heavyLoad = false,
  /** The trip's own pickup point, when this quote is for joining an existing
   *  trip. Only used to measure a door-pickup detour — see below. */
  routePickupLat = null,
  routePickupLng = null,
}) {
  if (![pickupLat, pickupLng, dropoffLat, dropoffLng].every(Number.isFinite)) {
    throw new AppError('Pickup and dropoff coordinates are required', 400, 'MISSING_COORDS');
  }
  // Destination = pickup priced a 0.1 km ride at the minimum fare and let it be
  // requested (run 48542700642 #12). Every booking path is quoted here first.
  if (haversineMeters(pickupLat, pickupLng, dropoffLat, dropoffLng) < 200) {
    throw new AppError('Your destination is too close to your pickup. Choose somewhere further away.', 422, 'TOO_CLOSE');
  }

  // BUGFIX ("couldn't send request — could not measure the route for this
  // trip", on every single on-demand request). `roadDistanceKm` resolves to an
  // OBJECT — `{ distanceKm, durationMin, source }` — and has done since it
  // grew a straight-line fallback. This call assigned that object straight to
  // `distanceKm`, and `Number.isFinite({...})` is unconditionally false, so the
  // guard below fired on every quote no matter how good the route was. The
  // fallback path made it worse by guaranteeing the function never throws and
  // never returns a bad distance, so the failure could only ever be here.
  // Every other caller in the codebase already destructures `.distanceKm`.
  const route = await roadDistanceKm(pickupLat, pickupLng, dropoffLat, dropoffLng);
  const distanceKm = route?.distanceKm;
  if (!Number.isFinite(distanceKm) || distanceKm <= 0) {
    throw new AppError('Could not measure the route for this trip', 422, 'ROUTE_UNAVAILABLE');
  }

  const surgeMultiplier = await getSurgeMultiplier(pickupLat, pickupLng).catch(() => 1.0);

  /**
   * DOOR PICKUP IS PRICED BY ITS DETOUR.
   *
   * `routePickupLat/Lng` is the trip's own pickup point — the one the driver
   * set. When the rider asks to be collected somewhere else, the extra cost is
   * the extra ROAD distance: out to them and back onto the route, which is what
   * the two legs below measure. Straight-line would systematically undercharge
   * exactly where it matters (a river, a one-way system, a closed junction).
   *
   * Left null for an on-demand ride, where the rider's own location IS the
   * pickup and there is no detour to price.
   */
  /**
   * ── DOORSTEP IS A FACT ABOUT THE PIN, NOT A CHECKBOX ────────────────────
   *
   * BUGFIX (item 6: "I don't really think the doorstep pickup implementation is
   * fully done — all it does is increase the price when it's checked, but it's
   * not enforced. On the where-to field I can set the pickup point to my exact
   * doorstep, and then on the seats-and-extras page choose NOT to select
   * doorstep pickup, and it wouldn't be").
   *
   * The rider was being asked a question whose answer they had already given by
   * dropping a pin, and the two answers were allowed to disagree. Whichever way
   * they disagreed, somebody lost: untick it and the driver still drives down
   * the lane for nothing; tick it standing on a main road and the rider pays a
   * detour fee for a detour that does not exist.
   *
   * What the fee is actually for is the driver LEAVING THE ROAD NETWORK to
   * reach you, and that is measurable. Every routing answer is snapped to the
   * road graph, so the first coordinate of the geometry we already fetched is
   * the nearest point a car can reach; the distance from the rider's pin to it
   * is the walk they would otherwise make. Nothing extra is requested — this
   * value was being thrown away.
   *
   * So the server decides, and the client's flag becomes a REFUSAL only:
   *
   *   pin off-road + rider said nothing  → doorstep, priced
   *   pin off-road + rider said "no"     → pickup MOVES to the kerb point, free
   *   pin on-road                        → never doorstep, whatever was sent
   *
   * The third case is what stops the fee being charged for nothing; the second
   * is what makes declining it mean something, because the pickup coordinate
   * the driver navigates to changes with the answer. The rider can no longer
   * hold a doorstep pin and a kerb price at the same time.
   */
  const snapped = route?.geometry?.coordinates?.[0];
  const kerbOffsetMeters =
    Array.isArray(snapped) && snapped.length === 2
      ? haversineMeters(pickupLat, pickupLng, snapped[1], snapped[0])
      : null;
  const offsetKnown = Number.isFinite(kerbOffsetMeters);
  const isOffRoad = offsetKnown && kerbOffsetMeters >= DOORSTEP_OFFSET_METERS;

  /**
   * PAST THIS, IT IS NOT A DOORSTEP — IT IS SOMEWHERE A CAR CANNOT GO.
   *
   * Measured: a pin dropped in the sea two kilometres off Labadi snaps to the
   * coast road and reports a 2.4 km offset. Pricing that as a doorstep pickup
   * would quote a fare for a collection that cannot happen, and the driver
   * would arrive at a beach. Refused rather than priced, for the same reason
   * `DETOUR_TOO_FAR` refuses the shared-trip version below.
   */
  if (offsetKnown && kerbOffsetMeters > DOORSTEP_MAX_OFFSET_METERS) {
    throw new AppError(
      'We cannot reach that pickup point by road. Move the pin closer to a road you can be picked up from.',
      422,
      'PICKUP_UNREACHABLE',
    );
  }

  // Only for on-demand. A shared trip prices doorstep by its detour from the
  // driver's own pickup point (below), which is a different question.
  const onDemand = !Number.isFinite(routePickupLat) || !Number.isFinite(routePickupLng);
  let kerbPickup = null;
  if (onDemand) {
    if (!offsetKnown) {
      /**
       * ROUTING IS DOWN, SO WE DO NOT KNOW.
       *
       * `roadDistanceKm` falls back to a straight-line estimate with no
       * geometry, and there is then nothing to snap against. Forcing `false`
       * here would silently drop a fee the rider explicitly asked for and make
       * the whole feature vanish whenever the routing provider is degraded —
       * a pricing behaviour that changes with an upstream outage is worse than
       * either answer. So the client's own flag stands, unmeasured, for exactly
       * as long as we cannot measure it.
       */
      doorstepPickup = !!doorstepPickup;
    } else if (isOffRoad && doorstepPickup !== false) {
      doorstepPickup = true;
    } else if (isOffRoad && doorstepPickup === false) {
      // Declined. Move the pickup to the point a car can actually stop at, and
      // charge nothing — the fee and the detour end together.
      kerbPickup = { lat: snapped[1], lng: snapped[0], walkMeters: Math.round(kerbOffsetMeters) };
      pickupLat = snapped[1];
      pickupLng = snapped[0];
      doorstepPickup = false;
    } else {
      doorstepPickup = false;
    }
  }

  let doorstepDetourKm = null;
  if (doorstepPickup && Number.isFinite(routePickupLat) && Number.isFinite(routePickupLng)) {
    const [toRider, backToRoute] = await Promise.all([
      roadDistanceKm(routePickupLat, routePickupLng, pickupLat, pickupLng).catch(() => null),
      roadDistanceKm(pickupLat, pickupLng, routePickupLat, routePickupLng).catch(() => null),
    ]);
    const out = toRider?.distanceKm;
    const back = backToRoute?.distanceKm;
    if (Number.isFinite(out) && Number.isFinite(back)) {
      doorstepDetourKm = out + back;
      // Past this it is not a pickup, it is a second trip. Refused rather than
      // priced, so a rider cannot quietly drag a driver across town for a fee
      // that no longer covers it.
      // The console's 'Maximum door detour' — env is only its boot default.
      if (doorstepDetourKm > (require('../config/settings').get('DOORSTEP_MAX_DETOUR_KM') ?? env.DOORSTEP_MAX_DETOUR_KM) * 2) {
        throw new AppError(
          'That pickup point is too far from this trip\'s route.',
          422,
          'DETOUR_TOO_FAR',
        );
      }
    }
  }

  /**
   * THE ON-DEMAND CARD, NOT THE SHARED-TRIP ONE.
   *
   * This called `calculateFare` with `seatCount: 1`, which prices a whole
   * MINIBUS and then divides it by one — so a single rider hiring a saloon car
   * was charged the vehicle's ₵30 start and ₵11/km, and the fare had no time
   * component at all (a 4 km crawl and a 4 km clear run cost the same).
   * `calculateRideFare` is the operator's five-part on-demand card: start,
   * distance, time, waiting, minimum, plus the booking and platform fees.
   *
   * `durationMin` comes from the same routing answer the distance does, so the
   * time the rider is quoted for is the time the road actually takes.
   */
  const fare = calculateRideFare({
    tier,
    distanceKm,
    durationMin: route?.durationMin,
    doorstepPickup,
    doorstepDetourKm,
    heavyLoad,
    surgeMultiplier,
    /**
     * THE PARTY IS PART OF THE PRICE.
     *
     * BUGFIX ("the group booking has the same price as an on-demand ride, and
     * it's wrong — if 2 people book it should be priced differently to 8").
     *
     * `seatCount` has been a parameter of this function, and part of the signed
     * quote inputs, since the group flow was built — and it was never handed to
     * the fare. So the picker moved a number the price could not see, and every
     * party size from one to eight quoted the same figure.
     *
     * Because it is already inside `canonicalInputs`, the signature covers it:
     * a rider cannot change their party size after quoting and redeem the
     * cheaper price. See `partySize` in fare.calculator.js for the model.
     */
    partySize: seatCount,
  });

  // An on-demand ride is priced as one seat = the whole car, so per-person and
  // total are the same number. Taking `farePerPersonPesewas` (not `totalTripCostPesewas`)
  // keeps this identical to the one fare formula every other surface uses.
  const listPricePesewas = fare.farePerPersonPesewas;
  if (!Number.isInteger(listPricePesewas) || listPricePesewas <= 0) {
    throw new AppError('Fare could not be calculated for this trip', 422, 'FARE_UNAVAILABLE');
  }

  /**
   * RIDER STANDING DISCOUNT — "fewer cancellations should mean better pricing".
   *
   * Applied HERE and nowhere else, for the same reason surge is: this function
   * is the only place a price is minted, and the number it produces is signed.
   * A discount applied later — at booking, at payment — would be a second
   * pricing path the signature does not cover, which is exactly the hole this
   * service exists to close.
   *
   * The size of it is decided by `standing.service`, which owns the whole
   * reputation model (rating window, reliability window, report handling) so
   * that pricing, the driver's passenger card and the admin console cannot form
   * three different opinions of the same rider.
   *
   * NEVER FATAL. A rider whose standing cannot be read pays the list price, not
   * an error — a reputation lookup must not be able to stop somebody getting a
   * car. `discountBps` is 0 in that case and everything below is a no-op.
   *
   * Floored at 30% of list as a hard structural guard. The tuned cap is 7%, but
   * a setting is a thing a person can type into, and a fare that can be driven
   * arbitrarily low by a misconfigured knob is a way to lose money silently.
   */
  let discountBps = 0;
  let standingBand = null;
  if (userId) {
    try {
      const standing = await standingService.riderStanding(userId);
      discountBps = standing.loyaltyDiscountBps ?? 0;
      standingBand = standing.band ?? null;
    } catch (err) {
      logger.warn(`Standing lookup failed for ${userId}, pricing at list: ${err.message}`);
    }
  }
  const rawDiscount = Math.round((listPricePesewas * discountBps) / 10_000);
  const loyaltyDiscountPesewas = Math.max(
    0,
    Math.min(rawDiscount, Math.floor(listPricePesewas * 0.3)),
  );
  /**
   * THE PRICE A RIDER WAS SHOWN IS THE PRICE THEY PAY, FOR PRICE_LOCK_SECONDS.
   *
   * Run 46750844551 #4/#8/#9: one ride showed 52.66, 52.64, 52.78 and 52.80.
   * Each was an honest re-quote — the shown quote expired on Review, then a
   * lapsed search's "Try again" re-priced with live traffic — but four numbers
   * for one trip read as a bait and switch. Every quote path routes through
   * here, so the lock lives here: the same rider asking for the same trip
   * (same tier, party, extras; pickup within 150 m, drop-off within 50 m) gets
   * the first price back until the lock lapses.
   */
  const lockKey = userId
    ? `fare:lock:${userId}:${tier}:${seatCount}:${doorstepPickup ? 1 : 0}:${heavyLoad ? 1 : 0}`
    : null;
  let p = null;
  if (lockKey) {
    const held = await redis.get(lockKey).then((raw) => (raw ? JSON.parse(raw) : null)).catch(() => null);
    if (
      held &&
      haversineMeters(held.dropoffLat, held.dropoffLng, dropoffLat, dropoffLng) < 50 &&
      haversineMeters(held.pickupLat, held.pickupLng, pickupLat, pickupLng) < 150
    ) {
      p = held.price;
      // Sliding: a rider still asking for this trip keeps its price. A fixed
      // 15 min lapsed mid-search, so "Try again" re-priced 60.81 → 61.00
      // (run 47116823743 #6).
      await redis.expire(lockKey, PRICE_LOCK_SECONDS).catch(() => null);
    }
  }
  if (!p) {
    p = {
      distanceKm,
      surgeMultiplier,
      doorstepDetourKm,
      amountPesewas: listPricePesewas - loyaltyDiscountPesewas,
      listPricePesewas,
      loyaltyDiscountPesewas,
      breakdown: fare,
      durationMin: route?.durationMin ?? null,
    };
    if (lockKey) {
      await redis
        .set(lockKey, JSON.stringify({ pickupLat, pickupLng, dropoffLat, dropoffLng, price: p }), 'EX', PRICE_LOCK_SECONDS)
        .catch(() => null);
    }
  }
  const { amountPesewas } = p;

  const expiresAtMs = Date.now() + QUOTE_TTL_SECONDS * 1000;
  const priced = {
    userId,
    tier,
    pickupLat,
    pickupLng,
    dropoffLat,
    dropoffLng,
    seatCount,
    doorstepPickup,
    doorstepDetourKm: p.doorstepDetourKm,
    heavyLoad,
    distanceKm: p.distanceKm,
    surgeMultiplier: p.surgeMultiplier,
    amountPesewas,
    listPricePesewas: p.listPricePesewas,
    loyaltyDiscountPesewas: p.loyaltyDiscountPesewas,
    standingBand,
  };
  const quoteId = sign(canonicalInputs(priced));

  await redis.set(
    quoteKey(quoteId),
    JSON.stringify({ ...priced, expiresAtMs, breakdown: p.breakdown, durationMin: p.durationMin ?? null }),
    'EX',
    QUOTE_TTL_SECONDS,
  );

  return {
    quoteId,
    amountPesewas,
    currency: 'GHS',
    distanceKm: p.distanceKm,
    surgeMultiplier: p.surgeMultiplier,
    breakdown: p.breakdown,
    /**
     * What the ride would have cost, and what standing saved.
     *
     * Both returned, and both zero-safe: a rider who has not earned a discount
     * sees `loyaltyDiscountPesewas: 0` and a `listPricePesewas` equal to the
     * amount, so the fare card can render the saving without having to guess
     * whether there is one. A discount the rider cannot see is a discount that
     * changes nobody's behaviour, which defeats the point of tying it to
     * cancellations in the first place.
     */
    listPricePesewas: p.listPricePesewas,
    loyaltyDiscountPesewas: p.loyaltyDiscountPesewas,
    standingBand,
    doorstepDetourKm: p.doorstepDetourKm,
    /**
     * What the server decided about the pin, so the seats-and-extras page can
     * state it instead of asking. `kerbPickup` is non-null only when the rider
     * declined a doorstep pickup and their pickup point therefore MOVED — the
     * app has to show them where to, and how far they will walk.
     */
    doorstepPickup,
    doorstepOffsetMeters: Number.isFinite(kerbOffsetMeters) ? Math.round(kerbOffsetMeters) : null,
    kerbPickup,
    pickupLat,
    pickupLng,
    durationMin: p.durationMin ?? route?.durationMin ?? null,
    /**
     * The road the price was measured along, so the ride picker can draw it.
     *
     * Deliberately NOT stored in the Redis quote blob: it is a few kilobytes of
     * coordinates, it has no bearing on whether the quote is valid, and the
     * booking that redeems the quote gets its own authoritative geometry from
     * `route-geometry.service`. This is presentation, and it lives exactly as
     * long as the response does.
     */
    geometry: route?.geometry ?? null,
    expiresAtServerMs: expiresAtMs,
    serverNowMs: Date.now(),
    expiresInSeconds: QUOTE_TTL_SECONDS,
  };
}

/**
 * Redeem a quote. Single use.
 *
 * `DEL` returning 1 is the atomic claim: two concurrent redemptions of the
 * same quote cannot both succeed, so a retried request cannot buy a second
 * ride at the same price.
 */
async function redeemQuote(quoteId, userId) {
  if (!quoteId || typeof quoteId !== 'string' || !/^[0-9a-f]{64}$/.test(quoteId)) {
    throw new AppError('Invalid fare quote', 422, 'INVALID_FARE_ID');
  }
  const raw = await redis.get(quoteKey(quoteId));
  if (!raw) {
    throw new AppError('This price has expired — please confirm the new fare.', 409, 'FARE_EXPIRED');
  }
  const quote = JSON.parse(raw);
  if (quote.userId !== userId) {
    throw new AppError('Invalid fare quote', 422, 'INVALID_FARE_ID');
  }
  // Re-verify the signature: a quote whose stored body was tampered with in
  // Redis will not re-derive its own id.
  if (sign(canonicalInputs(quote)) !== quoteId) {
    throw new AppError('Invalid fare quote', 422, 'INVALID_FARE_ID');
  }
  const claimed = await redis.del(quoteKey(quoteId));
  if (claimed !== 1) {
    throw new AppError('This price has already been used', 409, 'FARE_ALREADY_USED');
  }
  return quote;
}

/**
 * Un-redeem a quote whose ride did not happen.
 *
 * WHY THIS EXISTS. Redemption is destructive and it runs BEFORE the work it
 * pays for can fail. `requestRide` redeemed the quote, wrote the Trip, then
 * awaited dispatch — and when dispatch could not start, the rider got
 * "we could not start looking for a driver", tapped Confirm again, and the
 * retry sent the same quoteId at a key that no longer existed. The second
 * error was "this price has expired — please confirm the new fare", on a quote
 * that had another ninety seconds left and had never bought anything. The
 * rider could not get out of the loop, because every retry burned nothing and
 * still failed the same way.
 *
 * Restoring is safe precisely because the id is an HMAC of the priced inputs:
 * putting the same body back under the same key cannot mint a different price,
 * and the remaining TTL is carried from the original `expiresAtMs` so a
 * restore can never extend the window a rider was quoted.
 *
 * Returns false when the quote had already aged out anyway — the caller has
 * nothing to apologise for in that case, the price really did expire.
 */
async function restoreQuote(quoteId, quote) {
  if (!quoteId || !quote || !Number.isFinite(quote.expiresAtMs)) return false;
  const ttlSeconds = Math.ceil((quote.expiresAtMs - Date.now()) / 1000);
  if (ttlSeconds <= 0) return false;
  const written = await redis
    .set(quoteKey(quoteId), JSON.stringify(quote), 'EX', ttlSeconds)
    .catch(() => null);
  return written !== null;
}

/** Peek without redeeming — for showing the rider what they are about to pay. */
async function readQuote(quoteId) {
  const raw = await redis.get(quoteKey(quoteId)).catch(() => null);
  return raw ? JSON.parse(raw) : null;
}

module.exports = { createQuote, redeemQuote, restoreQuote, readQuote, QUOTE_TTL_SECONDS };
