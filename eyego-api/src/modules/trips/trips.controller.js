'use strict';

const tripsService = require('./trips.service');
const surgeService = require('./surge.service');
const { estimateFare } = require('./fare.calculator');
const { ok } = require('../../utils/response');
const tripRequestService = require('./trip-request.service');
const prisma = require('../../config/database');
const { NotFoundError, ForbiddenError } = require('../../utils/errors');

const getFareEstimate = async (req, res) => {
  const { lat, lng, tier, distanceKm, doorstepPickup, heavyLoad, availableSeats } = req.query;

  // Record demand
  if (lat && lng) {
    await surgeService.recordDemand(parseFloat(lat), parseFloat(lng), req.user.userId);
  }

  const surgeMultiplier = (lat && lng) ? await surgeService.getSurgeMultiplier(parseFloat(lat), parseFloat(lng)) : 1.0;

  const fare = estimateFare({
    tier: tier || 'ECO',
    distanceKm: parseFloat(distanceKm) || 0,
    doorstepPickup: doorstepPickup === 'true',
    heavyLoad: heavyLoad === 'true',
    surgeMultiplier,
    ...(availableSeats ? { availableSeats: parseInt(availableSeats, 10) } : {}),
  });

  ok(res, { fareEstimate: fare, surgeMultiplier });
};

const getDeviationEstimate = async (req, res) => {
  const { lat, lng } = req.query;
  const result = await tripsService.estimateDeviationSurcharge(req.params.id, parseFloat(lat), parseFloat(lng));
  ok(res, result);
};

const createTrip = async (req, res) => {
  const trip = await tripsService.createTrip(req.user.userId, req.body);
  ok(res, { trip }, 'Trip created', 201);
};

const getTrip = async (req, res) => {
  // Viewer identity drives visibility — see tripsService.getTrip. Without it
  // any rider could read any trip, live driver coordinates included.
  const trip = await tripsService.getTrip(req.params.id, req.user?.userId ?? null);
  ok(res, { trip });
};

const getTripByShareToken = async (req, res) => {
  const result = await tripsService.getTripByShareToken(req.params.shareToken);
  ok(res, result);
};

const getSeatMap = async (req, res) => {
  // The viewer's id is what lets the group-hub screen re-use the seat it
  // already holds instead of trying to reserve a second one. `userId`, not
  // `id`: the JWT carries `userId`, and `req.user.id` was always undefined —
  // so `isMine` was false for every seat, every rider, since it was written.
  const seatMap = await tripsService.getSeatMap(req.params.id, req.user?.userId ?? null);
  ok(res, seatMap);
};

const getPulseSchedules = async (req, res) => {
  const schedules = await tripsService.getPulseSchedules();
  ok(res, { schedules });
};

const searchTrips = async (req, res) => {
  const result = await tripsService.searchTrips(req.query);
  ok(res, {
    trips: result.trips,
    total: result.total,
    page: result.page,
    totalPages: result.totalPages,
  });
};

const getActiveTrip = async (req, res) => {
  const booking = await tripsService.getActiveTrip(req.user.userId);
  ok(res, { booking });
};

const emergencyAlert = async (req, res) => {
  const { latitude, longitude, passengerPhone, timestamp, emergencyContactPhone } = req.body;
  const tripId = req.params.id;
  const userId = req.user.userId;

  /**
   * The caller must actually be on this trip.
   *
   * Without this, any authenticated account could POST an arbitrary trip id and
   * set the whole escalation chain running — the URGENT support ticket, the FCM
   * fan-out and, the expensive one, the on-call SMS. That is a way to wake a
   * human at 3am, for free, about a trip that has nothing to do with the
   * sender, and to bury real alerts underneath it. `SosEvent.userId` carries no
   * foreign key, so nothing downstream would have rejected it either.
   *
   * One indexed lookup on (tripId, userId), awaited BEFORE the response rather
   * than inside the `setImmediate` below, because a rejection has to be a 403
   * rather than a cheerful "alert dispatched". With the database colocated this
   * costs a fraction of a millisecond; the latency the fire-and-forget shape
   * was avoiding was a cross-region round trip that no longer exists.
   *
   * Any booking counts, not just a seat-occupying one: someone whose booking
   * was just cancelled mid-trip is exactly the person who might be in danger.
   */
  const membership = await prisma.trip.findFirst({
    where: {
      id: tripId,
      // Either way of being on this trip counts. A shared-trip passenger holds
      // a Booking; the rider who hailed an on-demand ride is its requester, and
      // checking only one of the two would refuse an SOS from half the product.
      OR: [{ requesterId: userId }, { bookings: { some: { userId } } }],
    },
    select: { id: true },
  });

  if (!membership) {
    throw new ForbiddenError('You can only raise an emergency alert on a trip you are on.');
  }

  // Return immediately — SOS must be instant
  ok(res, { alertReceived: true }, 'Emergency alert dispatched');

  // Fire-and-forget all downstream work
  setImmediate(async () => {
    // OUTSIDE the try: it was declared inside it, so the catch below — the one
    // line that records a failed SOS — threw "logger is not defined" instead.
    const logger = require('../../utils/logger');
    try {
      const prisma = require('../../config/database');
      const pushService = require('../../services/push.service');

      const lat = Number.isFinite(parseFloat(latitude)) && Math.abs(parseFloat(latitude)) <= 90 ? parseFloat(latitude) : null; // never NaN on an SOS
      const lng = Number.isFinite(parseFloat(longitude)) && Math.abs(parseFloat(longitude)) <= 180 ? parseFloat(longitude) : null;

      // Persist SOS event
      const sosEvent = await prisma.sosEvent.create({
        data: { tripId, userId, lat, lng },
      }).catch((err) => {
        // BUGFIX: this swallowed DB failures on the actual SOS audit record with zero
        // logging — if this write failed, there was no trace ANYWHERE that a rider
        // SOS was ever triggered, even though the ticket/push notification below might
        // still succeed independently.
        logger.error("Failed to persist rider SOS event record", { tripId, userId, error: err.message });
        return null;
      });

      // Wake a human. The FCM fan-out below reaches admin devices that have
      // registered a token through the MOBILE endpoint — which the web console
      // never calls, so on a normal deployment it reaches nobody. This is the
      // channel that actually rings: SMS to the on-call roster.
      // Deliberately not awaited — an SMS provider round-trip must not sit
      // between a rider pressing panic and the response coming back.
      if (sosEvent) {
        require('../../services/sos-alert.service')
          .dispatchAlert(sosEvent)
          .catch((err) => logger.error('[sos] rider alert dispatch failed', { error: err.message }));
      }

      // Create urgent support ticket
      // URGENT is a valid `priority`, not a `status` — SupportTicket.status only
      // ever transitions OPEN → IN_PROGRESS → CLOSED. Setting status:'URGENT'
      // made SOS tickets invisible to the admin queue's default status filters.
      const ticket = await prisma.supportTicket.create({
        data: {
          userId,
          subject: `🚨 EMERGENCY ALERT — Trip #${tripId.slice(0, 8)}`,
          status: 'OPEN',
          priority: 'URGENT',
          category: 'TRIP',
        },
      });

      // The rider reads this thread in Help, so it is written for a person: no
      // raw database ids (run 48448317364 #5). Ops still has the trip link.
      const [sosUser, sosTrip] = await Promise.all([
        prisma.user.findUnique({ where: { id: userId }, select: { name: true, phone: true } }),
        prisma.trip.findUnique({ where: { id: tripId }, select: { shortId: true } }),
      ]);
      const where = require('../../utils/geo-links').describeLocation({ lat, lng });
      await prisma.ticketMessage.create({
        data: {
          ticketId: ticket.id,
          senderId: userId,
          senderRole: 'USER',
          text:
            `SOS from ${sosUser?.name || 'a rider'} (${passengerPhone || sosUser?.phone || 'no phone'}) ` +
            `on trip ${sosTrip?.shortId || tripId.slice(0, 8)}.\nLocation: ${where}\n` +
            `Time: ${timestamp || new Date().toISOString()}`,
        },
      });

      // Admin devices only. NEVER the driver: the person a rider is alerting
      // about may be the driver, and a silent alarm must stay silent.
      const redis = require('../../config/redis');
      const adminTokenRaw = await redis.smembers('admin:fcm_tokens').catch(() => []);
      const fcmTargets = [...adminTokenRaw].filter(Boolean);

      if (fcmTargets.length > 0) {
        await pushService.sendMulticastPush(
          fcmTargets,
          '🚨 Rider SOS Alert!',
          `Passenger triggered SOS on trip ${tripId.slice(0, 8)}. Check admin panel.`,
          { type: 'SOS', tripId },
        );
      }

      /**
       * ── SMS to the rider's emergency contacts ───────────────────────────
       *
       * BUGFIX: this texted ONLY the single `emergencyContactPhone` the client
       * happened to put in the request body, and did nothing at all if the
       * field was absent. Emergency contacts are a server-side table with many
       * rows per user, so whether anyone was told a rider had hit SOS depended
       * on whether the screen that fired it had loaded its contacts cache —
       * and an SOS replayed from the offline queue carries whatever the
       * payload was frozen with, which may be nothing.
       *
       * The saved contacts are the source of truth. Any phone the client sent
       * is unioned in rather than trusted alone, so a contact added on the
       * device but not yet synced is still reached.
       */
      try {
        const smsService = require('../../services/sms.service');
        const [user, savedContacts] = await Promise.all([
          prisma.user.findUnique({ where: { id: userId }, select: { name: true } }),
          prisma.emergencyContact.findMany({ where: { userId }, select: { phone: true } }),
        ]);

        const recipients = [
          ...new Set(
            [emergencyContactPhone, ...savedContacts.map((c) => c.phone)]
              .filter(Boolean)
              .map((p) => String(p).trim())
              .filter((p) => p.length > 0),
          ),
        ];

        if (recipients.length === 0) {
          // Not an error, but it IS the difference between an SOS someone hears
          // about and one that only lands in a support queue. Worth a log line.
          logger.warn('SOS raised with no emergency contacts to notify', { tripId, userId });
        }

        const riderName = user?.name || 'A rider';
        // Same helper the driver-side SOS uses — and the same reason `lat && lng`
        // had to go: a coordinate of exactly 0 is valid and was being treated as
        // "no location". See src/utils/geo-links.js.
        const googleMapsLink = require('../../utils/geo-links').describeLocation({ lat, lng });
        const body = `🚨 EMERGENCY: ${riderName} has triggered an SOS alert on EyeGo! Trip ID: ${tripId.slice(0, 8)}. Location: ${googleMapsLink}. Please contact them immediately.`;

        // One failing number must not stop the rest being told.
        await Promise.allSettled(recipients.map((phone) => smsService.sendSms(phone, body)));
      } catch (smsErr) {
        logger.warn('Failed to send SOS SMS to emergency contacts:', smsErr.message);
      }

      logger.warn('SOS emergency alert', { tripId, userId, lat, lng });
    } catch (err) {
      // BUGFIX: the response is already sent above (setImmediate runs after), so
      // catching here was never actually needed to "not block" anything — but
      // swallowing it silently meant a failure anywhere in the SOS pipeline (ticket
      // creation, push notification, etc.) left ZERO trace that an emergency alert
      // was ever triggered. Log loudly instead — this is a life-safety path.
      logger.error("SOS emergency alert pipeline failed", { tripId, userId, error: err.message, stack: err.stack });
    }
  });
};

/**
 * POST /v1/trips/:id/emergency/safe: the rider says they are safe now.
 *
 * Recorded, NOT resolved. A rider can be made to tap "I'm safe", so the alert
 * stays with the safety team, who close it after they have spoken to the
 * rider. What changes is the urgency they read (run 48448317364 #5: an SOS had
 * no way to say "false alarm" or "I'm fine").
 */
const markSafe = async (req, res) => {
  const prisma = require('../../config/database');
  const logger = require('../../utils/logger');
  const tripId = req.params.id;
  const userId = req.user.userId;
  const sos = await prisma.sosEvent.findFirst({
    where: { tripId, userId, resolvedAt: null },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  });
  if (!sos) throw new NotFoundError('There is no open SOS alert on this trip.');
  const ticket = await prisma.supportTicket.findFirst({
    // A driver's SOS ticket is filed under a ticket user with `driverId` set.
    where: { OR: [{ userId }, { driverId: userId }], priority: 'URGENT', subject: { contains: tripId.slice(0, 8) }, status: { not: 'CLOSED' } },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  });
  const at = new Date().toISOString();
  const isDriver = req.user.role === 'DRIVER' || req.baseUrl?.includes('/driver');
  if (ticket) {
    await prisma.ticketMessage.create({
      data: { ticketId: ticket.id, senderId: userId, senderRole: isDriver ? 'DRIVER' : 'USER', text: `${isDriver ? 'Driver' : 'Rider'} marked themselves safe at ${at}.` },
    });
  }
  logger.warn('SOS marked safe', { tripId, userId, sosId: sos.id });
  ok(res, { sosId: sos.id, markedSafeAt: at }, 'Thanks. Our safety team will still check in with you.');
};

const getTripReceipt = async (req, res) => {
  const receipt = await tripsService.getTripReceipt(req.params.id, req.user.userId);
  ok(res, { receipt });
};

const scheduleTrip = async (req, res) => {
  const intent = await tripsService.scheduleTrip(req.user.userId, req.body);
  ok(res, { intent }, 'Ride scheduled. We will notify you when a driver is available.', 201);
};

const getScheduledRides = async (req, res) => {
  const intents = await tripsService.getScheduledRides(req.user.userId);
  ok(res, { intents });
};

const cancelScheduledRide = async (req, res) => {
  const intent = await tripsService.cancelScheduledRide(req.user.userId, req.params.id);
  ok(res, { intent }, 'Scheduled ride cancelled');
};

const getTrackingData = async (req, res) => {
  const data = await tripsService.getTrackingData(req.params.shortId);
  ok(res, data);
};

const getJoinData = async (req, res) => {
  const data = await tripsService.getTripByShareToken(req.params.shareToken);
  ok(res, data);
};

const driverNoShow = async (req, res) => {
  const result = await tripsService.driverNoShow(req.params.id, req.user.userId);
  ok(res, result, 'Driver no-show recorded — affected riders will be refunded');
};

const riderNoShow = async (req, res) => {
  const result = await tripsService.riderNoShow(req.params.id, req.params.bookingId, req.user.userId);
  ok(res, result, 'Rider no-show recorded');
};

const markStopArrived = async (req, res) => {
  const result = await tripsService.markStopArrived(req.params.id, req.body?.bookingIds, req.user.userId);
  ok(res, result, 'Passengers told the bus is here');
};

const requestTrip = async (req, res) => {
  const { destination, scheduledAt, seatCount, coverAll, pickupLat, pickupLng, destLat, destLng } = req.body;
  const result = await tripRequestService.createRequest(req.user.userId, {
    destination,
    scheduledAt,
    seatCount,
    coverAll,
    pickupLat,
    pickupLng,
    destLat,
    destLng,
  });
  ok(res, result, result.message, 201);
};

const getTripRequestStatus = async (req, res) => {
  const request = await prisma.tripRequest.findFirst({
    where: { id: req.params.id, userId: req.user.userId },
    select: { id: true, status: true, matchedTripId: true },
  });
  if (!request) throw new NotFoundError('TripRequest');
  ok(res, request);
};

const cancelTripRequest = async (req, res) => {
  const result = await tripRequestService.cancelRequest(req.user.userId, req.params.id);
  ok(res, result, 'Trip request cancelled');
};

// POST /v1/trips/:id/live-activity-token — rider registers/refreshes the
// ActivityKit push token for their Live Activity on this trip.
const saveLiveActivityToken = async (req, res) => {
  const { pushToken, activityId } = req.body;
  const result = await tripsService.saveLiveActivityToken(req.user.userId, req.params.id, { pushToken, activityId });
  ok(res, result, 'Live Activity token saved');
};

/**
 * GET /v1/trips/nearby-drivers?lat=&lng=&radiusKm=
 *
 * Ambient driver pins for the rider's "looking for a driver" map.
 *
 * PRIVACY: returns ids and coordinates ONLY — no name, phone, vehicle or
 * rating. A rider who has not been matched with anyone has no business knowing
 * who these drivers are; they exist on the map purely as context so the search
 * does not look like it is happening in an empty city.
 */
const getNearbyDrivers = async (req, res) => {
  const lat = parseFloat(req.query.lat);
  const lng = parseFloat(req.query.lng);
  const radiusKm = Math.min(Math.max(parseFloat(req.query.radiusKm) || 6, 0.5), 15);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return ok(res, []);
  }
  const drivers = await tripsService.getNearbyAvailableDrivers({ lat, lng, radiusKm });
  return ok(res, drivers);
};

const createTripAlert = async (req, res) => {
  const alert = await tripsService.createTripAlert(req.user.userId, req.body);
  ok(res, { alert }, 'We’ll let you know');
};

const listTripAlerts = async (req, res) => {
  ok(res, { alerts: await tripsService.listTripAlerts(req.user.userId) });
};

const deleteTripAlert = async (req, res) => {
  ok(res, await tripsService.deleteTripAlert(req.user.userId, req.params.id), 'Alert removed');
};

module.exports = { createTripAlert, listTripAlerts, deleteTripAlert, getNearbyDrivers, createTrip, getTrip, getTripByShareToken, getSeatMap, getPulseSchedules, searchTrips, getActiveTrip, getFareEstimate, getDeviationEstimate, emergencyAlert, markSafe, getTripReceipt, driverNoShow, riderNoShow, markStopArrived, scheduleTrip, getScheduledRides, cancelScheduledRide, getTrackingData, getJoinData, requestTrip, getTripRequestStatus, cancelTripRequest, saveLiveActivityToken };
