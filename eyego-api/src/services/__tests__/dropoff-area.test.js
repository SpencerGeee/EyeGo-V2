'use strict';

// Run 46902192220 #10: the offer said only "Heading S". It now names the
// drop-off's neighbourhood, never its street.
jest.mock('../../config/redis', () => ({}));
jest.mock('../scheduled-task.service', () => ({ registerHandler: () => {} }));
jest.mock('../../config/database', () => ({}));
jest.mock('../trip-events.publisher', () => ({}));

const { dropoffArea } = require('../dispatch-cascade.service');

test('neighbourhood, not the street', () => {
  expect(dropoffArea({ dropoffAddress: 'Oxford Street, Ringway Estates, Accra' })).toBe('Ringway Estates');
  expect(dropoffArea({ dropoffAddress: 'Oxford Street, Accra' })).toBe('Accra');
});

test('nothing to say -> null, route name as fallback', () => {
  expect(dropoffArea({ dropoffAddress: 'Accra' })).toBeNull();
  expect(dropoffArea({})).toBeNull();
  expect(dropoffArea({ dropoffAddress: null, route: { destinationName: 'Circle, Accra' } })).toBe('Accra');
});
