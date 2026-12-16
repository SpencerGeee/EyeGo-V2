import { useCallback, useRef } from 'react';
import { Alert } from 'react-native';
import { useFocusEffect } from 'expo-router';
import * as Location from 'expo-location';
import { ridesApi } from '@eyego/api';
import { formatGhs, placeLabel } from '@eyego/utils';
import { reverseGeocode } from '../utils/geocoding';
import { goDeeper, notify } from '@eyego/ui';
import { consumePickedPlace } from '../utils/placePickerResult';
import { expectTripSurfaceReturn } from '../utils/tripSurfaceReturn';

type Kind = 'destination' | 'stop';

/**
 * CHANGE THE DESTINATION OR ADD A STOP, MID-RIDE (hailed rides).
 *
 * Pick a place → see the new fare → confirm. The server prices it against the
 * trip's own card (rides.applyRouteChange) and tells the driver; the route
 * redraws on the next snapshot. If traffic moved the price between the quote
 * and the confirm, the server answers FARE_CHANGED with the new figure and the
 * rider is asked once more — never charged a number they did not see.
 */
export function useRouteChange(tripId: string | null | undefined) {
  const pending = useRef<Kind | null>(null);

  const start = useCallback((kind: Kind) => {
    pending.current = kind;
    expectTripSurfaceReturn();
    goDeeper({
      pathname: '/profile/place-picker',
      params: { title: kind === 'stop' ? 'Add a stop' : 'Change destination', focusSearch: '1' },
    } as any);
  }, []);

  const confirm = useCallback(
    (kind: Kind, place: { lat: number; lng: number; address: string }, farePesewas: number, deltaPesewas: number) =>
      new Promise<boolean>((resolve) => {
        const change = deltaPesewas === 0 ? 'no change to the fare' : `${deltaPesewas > 0 ? '+' : '−'}${formatGhs(Math.abs(deltaPesewas))}`;
        Alert.alert(
          kind === 'stop' ? `Add a stop at ${place.address}?` : `Go to ${place.address} instead?`,
          `New fare ${formatGhs(farePesewas)} (${change}). Your driver is told straight away.`,
          [
            { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
            { text: `Confirm ${formatGhs(farePesewas)}`, onPress: () => resolve(true) },
          ],
        );
      }),
    [],
  );

  const apply = useCallback(
    async (kind: Kind, place: { lat: number; lng: number; address: string }) => {
      if (!tripId) return;
      try {
        let quote = await ridesApi.quoteRouteChange(tripId, { kind, ...place });
        for (let attempt = 0; attempt < 2; attempt++) {
          if (!(await confirm(kind, place, quote.farePesewas, quote.deltaPesewas))) return;
          try {
            await ridesApi.applyRouteChange(tripId, { kind, ...place, expectedFarePesewas: quote.farePesewas });
            notify(kind === 'stop' ? 'Stop added' : 'Destination changed', 'Your driver has the new route.', { tone: 'success' });
            return;
          } catch (err: any) {
            const fresh = err?.response?.data?.details?.farePesewas;
            if (err?.response?.data?.code !== 'FARE_CHANGED' || !Number.isFinite(fresh)) throw err;
            quote = { ...quote, deltaPesewas: quote.deltaPesewas + (fresh - quote.farePesewas), farePesewas: fresh };
          }
        }
      } catch (err: any) {
        notify(
          kind === 'stop' ? "Couldn't add the stop" : "Couldn't change the destination",
          err?.response?.data?.message ?? 'Please try again.',
        );
      }
    },
    [tripId, confirm],
  );

  // Back from the picker: price and confirm what was chosen.
  useFocusEffect(
    useCallback(() => {
      const kind = pending.current;
      if (!kind) return;
      pending.current = null;
      const p = consumePickedPlace();
      if (!p) return;
      void apply(kind, {
        lat: p.latitude,
        lng: p.longitude,
        address: p.name?.trim() || p.fullAddress?.trim() || 'Pinned location',
      });
    }, [apply]),
  );

  /**
   * End the ride early, where the rider is now: a destination change to the
   * current spot, priced and confirmed like any other, so the fare is fair and
   * the driver is told (run 48448317364 #10: no way to get out early).
   */
  const endHere = useCallback(async () => {
    // A fresh fix, in a moving bus: a cached one up to a minute old priced the
    // ride back to the pickup (things-wrong-b 49557993155).
    const pos =
      (await Promise.race([
        Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High }),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000)),
      ]).catch(() => null)) ??
      (await Location.getLastKnownPositionAsync({ maxAge: 10_000 }).catch(() => null));
    if (!pos) {
      notify("Couldn't find where you are", 'Ask your driver to end the trip here.');
      return;
    }
    // A real street on the receipt and the driver's summary, not a literal
    // "Here (ending early)" (run 48542700642 #24).
    const { latitude, longitude } = pos.coords;
    const hit = await reverseGeocode(latitude, longitude).catch(() => null);
    const address = (hit && (placeLabel(hit.name, hit.fullAddress) ?? hit.fullAddress ?? hit.name)) || 'Where you got out';
    await apply('destination', { lat: latitude, lng: longitude, address });
  }, [apply]);

  return { changeDestination: () => start('destination'), addStop: () => start('stop'), endHere };
}
