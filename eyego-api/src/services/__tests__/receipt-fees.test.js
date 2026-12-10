'use strict';

// The rider receipt itemises the booking + platform fee the driver's summary
// names (run 47417526545 #8): ride + fees must add back to the total.
const booking = { id: 'b1', tripId: 't1', userId: 'u1', paymentMethod: 'CASH', waitFeePesewas: 0, trip: null };
jest.mock('../../config/database', () => ({
  receipt: { findFirst: jest.fn(async () => null) },
  booking: { findFirst: jest.fn(async () => booking) },
  paymentTransaction: { aggregate: jest.fn(async () => ({ _sum: { amountPesewas: 0 } })) },
}));
jest.mock('../../config/redis', () => ({ get: jest.fn(async () => null), set: jest.fn(async () => 'OK'), del: jest.fn(async () => 1), on: jest.fn(), quit: jest.fn() }));
jest.mock('../../modules/bookings/bookings.service', () => ({ getTripFareForRider: jest.fn() }));

const { calculateRideFare } = require('../../modules/trips/fare.calculator');
const { getTripFareForRider } = require('../../modules/bookings/bookings.service');
const { getReceipt } = require('../../modules/cancellation/cancellation.service');

const fareOf = (total) => ({ totalPesewas: total, cargoSurchargePesewas: 0, deviationSurchargePesewas: 0, seatCount: 1, perSeatPesewas: total });

it('splits an on-demand fare into ride and fees that add up to the total', async () => {
  const q = calculateRideFare({ tier: 'ECO', distanceKm: 9.5, durationMin: 18, doorstepPickup: true, doorstepDetourKm: 0.3 });
  booking.trip = { routeId: null, bookingFeeRate: q.bookingFeeRate, platformFeePesewas: q.platformFeePesewas };
  getTripFareForRider.mockResolvedValue(fareOf(q.totalTripCostPesewas));

  const { fareBreakdown } = await getReceipt('b1', 'u1');
  expect(fareBreakdown.platformFeePesewas).toBeGreaterThan(0);
  expect(fareBreakdown.platformFeePesewas).toBe(q.bookingFeePesewas + q.platformFeePesewas);
  expect(fareBreakdown.baseFarePesewas).toBe(q.ridePesewas);
  expect(fareBreakdown.baseFarePesewas + fareBreakdown.platformFeePesewas).toBe(fareBreakdown.total);
});

it('falls back to one ride line when the total does not fit the pinned rates', async () => {
  booking.trip = { routeId: 'r1', bookingFeeRate: 0.05, platformFeePesewas: 100 };
  getTripFareForRider.mockResolvedValue(fareOf(5768));
  const { fareBreakdown } = await getReceipt('b1', 'u1');
  expect(fareBreakdown).toMatchObject({ baseFarePesewas: 5768, platformFeePesewas: 0 });
});

it('itemises the doorstep surcharge without changing the fees or the total (run 48448317364 #17)', async () => {
  const q = calculateRideFare({ tier: 'ECO', distanceKm: 9.5, durationMin: 18, doorstepPickup: true, doorstepDetourKm: 0.3 });
  expect(q.doorstepSurchargePesewas).toBeGreaterThan(0);
  booking.trip = { routeId: null, bookingFeeRate: q.bookingFeeRate, platformFeePesewas: q.platformFeePesewas, doorstepSurchargePesewas: q.doorstepSurchargePesewas };
  getTripFareForRider.mockResolvedValue(fareOf(q.totalTripCostPesewas));

  const { fareBreakdown } = await getReceipt('b1', 'u1');
  expect(fareBreakdown.doorstepSurchargePesewas).toBe(q.doorstepSurchargePesewas);
  expect(fareBreakdown.platformFeePesewas).toBe(q.bookingFeePesewas + q.platformFeePesewas);
  expect(fareBreakdown.baseFarePesewas + fareBreakdown.surcharges + fareBreakdown.platformFeePesewas).toBe(fareBreakdown.total);
});
