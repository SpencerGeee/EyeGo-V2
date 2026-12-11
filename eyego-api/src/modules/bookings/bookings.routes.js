'use strict';

const { Router } = require('express');
const { body } = require('express-validator');
const controller = require('./bookings.controller');
const authenticate = require('../../middleware/auth');
const validate = require('../../middleware/validate');
const { bookingCreateLimiter, walkUpCodeLimiter } = require('../../middleware/rateLimiter');
// Platform-wide maintenance switch — see middleware/killSwitch.js.
const { requireBookingEnabled } = require('../../middleware/killSwitch');

const router = Router();

// GET /v1/bookings/promos/validate?code=X — validate a promo code without a booking (no auth required)
router.get('/promos/validate', controller.validatePromoCode);

router.use(authenticate);

// GET /v1/bookings          — list my bookings
// GET /v1/bookings/active   — current active booking (must be before /:bookingId)
// GET /v1/bookings/:id      — single booking receipt
router.get('/', controller.getUserBookings);
router.post(
  '/preview',
  body('tripId').isString().notEmpty(),
  body('dropoffLat').optional().isFloat({ min: -90, max: 90 }),
  body('dropoffLng').optional().isFloat({ min: -180, max: 180 }),
  validate,
  controller.previewSeatFare,
);
router.post('/', requireBookingEnabled, bookingCreateLimiter, controller.bookSeat);
// Walk-up boarding (Q10): POST { code, dropoffStopId?, dropoffLat?, dropoffLng?, paymentMethod, seats? }
router.post('/walk-up', requireBookingEnabled, bookingCreateLimiter, controller.walkUpBook);
router.get('/walk-up/:code', walkUpCodeLimiter, controller.resolveWalkUp);
// Fixed-segment routes MUST come before /:bookingId to avoid param capture
router.get('/active', controller.getActiveBooking);
router.get('/outcomes', controller.getOutcomes);
// POST /bookings/join/:shareToken — must be before /:bookingId/* routes
router.post('/join/:shareToken', requireBookingEnabled, controller.joinGroup);

router.get('/:bookingId', controller.getBooking);
router.post('/:bookingId/cancel', controller.cancelBooking);
// DELETE /:bookingId  — kept for backward compat (cancels without reason)
router.delete('/:bookingId', controller.cancelBooking);
router.get('/:bookingId/rating', controller.getMyRating);
router.post('/:bookingId/rating', controller.rateBooking);
router.post('/:bookingId/tip', controller.tipDriver);
router.post('/:bookingId/apply-promo', controller.applyPromoCode);
router.post('/:bookingId/dispute', controller.submitDispute);
router.get('/:bookingId/dispute', controller.getOpenDispute);
// Left something in the car — keyed on the TRIP (a party shares one).
router.post('/trips/:tripId/lost-item', controller.reportLostItem);
// Group-hub joiner setting/changing their own pickup point — pre-payment only.
// Validated: a malformed/missing lat or lng must 400 here, not flow through as
// NaN into the booking's recomputed fareAmountPesewas/commissionAmountPesewas.
router.patch(
  '/:bookingId/pickup',
  body('lat').isFloat({ min: -90, max: 90 }),
  body('lng').isFloat({ min: -180, max: 180 }),
  body('address').optional().isString(),
  validate,
  controller.updatePickup,
);
router.patch(
  '/:bookingId/heavy-cargo',
  body('heavyCargo').isBoolean(),
  validate,
  controller.updateHeavyCargo,
);

// ── Group Hub ──────────────────────────────────────────────────────────────
router.post('/:bookingId/invite', controller.generateInvite);
// POST to regenerate — invalidates old token, issues new one
router.post('/:bookingId/invite/regenerate', controller.regenerateInvite);
router.get('/:bookingId/group', controller.getGroup);

module.exports = router;
