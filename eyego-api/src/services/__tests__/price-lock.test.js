'use strict';

// Run 46750844551: one ride showed four prices. A re-quote of the same trip
// must return the first price; a different trip must not.
const mockStore = new Map();
jest.mock('../../config/redis', () => ({
  get: async (k) => mockStore.get(k) ?? null,
  set: async (k, v) => { mockStore.set(k, v); return 'OK'; },
  del: async (k) => (mockStore.delete(k) ? 1 : 0),
  // The lock slides on every re-quote (run 47116823743 #6).
  expire: async (k) => (mockStore.has(k) ? 1 : 0),
}));
let mockKm = 9.5;
jest.mock('../mapbox.service', () => ({
  roadDistanceKm: async () => ({ distanceKm: mockKm, durationMin: 15, source: 'test' }),
  snapToRoad: async () => null,
}));
jest.mock('../../modules/trips/surge.service', () => ({ getSurgeMultiplier: async () => 1 }));
jest.mock('../standing.service', () => ({ riderStanding: async () => ({ loyaltyDiscountPesewas: 0 }) }));

const { createQuote } = require('../fare-quote.service');

const trip = { userId: 'u1', tier: 'ECO', pickupLat: 5.6, pickupLng: -0.18, dropoffLat: 5.56, dropoffLng: -0.2, doorstepPickup: true };

describe('price lock', () => {
  it('re-quoting the same trip returns the first price', async () => {
    const a = await createQuote(trip);
    mockKm = 9.6; // live traffic moved the route
    const b = await createQuote({ ...trip, pickupLat: 5.6005 }); // pickup drifted ~55 m
    expect(b.amountPesewas).toBe(a.amountPesewas);
    expect(b.quoteId).not.toBe(a.quoteId);
  });
  it('a different drop-off is a new price', async () => {
    mockKm = 20;
    const a = await createQuote(trip);
    const c = await createQuote({ ...trip, dropoffLat: 5.7 });
    expect(c.amountPesewas).not.toBe(a.amountPesewas);
  });
});
