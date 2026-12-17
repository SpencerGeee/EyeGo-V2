'use strict';

// A stalled free provider must not be asked again on the next keystroke, and its
// failure must not hide what the others found (Android run 50058576960).
jest.mock('axios');
const axios = require('axios');
const { searchPlacesDetailed } = require('../src/modules/geo/geo.service');

const calls = (host) => axios.get.mock.calls.filter(([url]) => url.includes(host)).length;

test('a failed free provider rests, the other still answers', async () => {
  axios.get.mockImplementation(async (url) => {
    if (url.includes('photon')) throw new Error('timeout of 2500ms exceeded');
    if (url.includes('nominatim')) {
      return { data: [{ place_id: 1, name: 'Oxford Street', display_name: 'Oxford Street, Osu, Accra', lat: '5.556', lon: '-0.182' }] };
    }
    return { data: { features: [], suggestions: [] } };
  });

  const first = await searchPlacesDetailed({ query: 'Oxford' });
  const second = await searchPlacesDetailed({ query: 'Oxford S' });

  expect(first.results[0].name).toBe('Oxford Street');
  expect(second.results[0].name).toBe('Oxford Street');
  expect(first.meta.providersFailed).toBe(false);
  expect(calls('photon')).toBe(1);
  expect(calls('nominatim')).toBe(2);
});
