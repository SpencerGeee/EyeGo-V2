'use strict';

// A driver charged commission on a cash passenger, then cancelling before
// departure, gets it back. The refund lives in applyTransitionTx and counts
// seats still BOARDED, so cancelTrip must not end them first (run 50058627301).
jest.mock('../src/config/database', () => ({ trip: { findFirst: jest.fn() }, booking: { count: jest.fn() }, $transaction: jest.fn() }));
jest.mock('../src/services/trip-state.service', () => ({
  ...jest.requireActual('../src/services/trip-state.service'),
  applyTransitionTx: jest.fn(),
  publishCommitted: jest.fn(),
}));

const prisma = require('../src/config/database');
const tripState = require('../src/services/trip-state.service');
const { cancelTrip } = require('../src/modules/drivers/drivers.service');

it('leaves cash seats BOARDED for the transition that returns the commission', async () => {
  const seat = { id: 'b1', status: 'BOARDED', seatNumber: 3, paymentMethod: 'CASH', paymentStatus: 'PAID', commissionAmountPesewas: 120 };
  const tx = {
    booking: {
      findMany: jest.fn().mockResolvedValue([seat]),
      update: jest.fn(async ({ data }) => Object.assign(seat, data)),
    },
  };
  prisma.trip.findFirst.mockResolvedValue({ id: 't1', driverId: 'd1', status: 'SCHEDULED' });
  prisma.$transaction.mockImplementation((fn) => fn(tx));
  let seenByTransition;
  tripState.applyTransitionTx.mockImplementation(async () => {
    seenByTransition = seat.status;
    return { trip: { id: 't1', status: 'CANCELLED' } };
  });

  await cancelTrip('d1', 't1', { reason: 'SCHEDULE_CONFLICT' });

  expect(seenByTransition).toBe('BOARDED');
  expect(seat.cancellationReason).toBe('SCHEDULE_CONFLICT');
});
