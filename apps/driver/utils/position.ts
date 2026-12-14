import * as Location from 'expo-location';

/**
 * One position fix, now. `Accuracy.Balanced` alone is network/Wi-Fi only on
 * Android: with location mode "device only" (GPS), or on an emulator, it never
 * answers, so the rider had no pickup pin ("We don't have a pin for your pickup
 * yet", Android core-ride 49157271830). Recent fix first, then Balanced for at
 * most 10 s, then GPS.
 */
export async function currentPosition(): Promise<Location.LocationObject> {
  const last = await Location.getLastKnownPositionAsync({ maxAge: 60_000 }).catch(() => null);
  if (last) return last;
  try {
    return await Promise.race([
      Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('balanced fix timed out')), 10_000)),
    ]);
  } catch {
    return Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
  }
}
