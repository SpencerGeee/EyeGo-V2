#!/usr/bin/env node
/**
 * expo-location (19.0.x) iOS ends a watchPositionAsync stream on ANY CoreLocation
 * error. kCLErrorLocationUnknown is transient: Apple's docs say CoreLocation
 * "keeps trying" and the error should be ignored. Every simulated `simctl location
 * set`/`clear` fires one, and a real phone does in tunnels/at cold start, so the
 * driver's watch died on the first one and went silent (eyego-testers probe
 * 48154890628: a plain CLLocationManager kept streaming through all 15).
 *
 * Not a patch-package patch: expo-location is installed per app
 * (apps/<app>/node_modules), which patch-package cannot target. Idempotent; fails
 * the install if the anchor moved (expo-location upgraded: re-check the bug).
 * Root postinstall ONLY: it patches every app; per-app postinstalls ran in
 * parallel under npm ci and read each other's half-written file (run 48164619971).
 * Check: `yarn test:invariants`.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const REL = 'expo-location/ios/Providers/LocationsStreamer.swift';
const ANCHOR = 'func locationManager(_ manager: CLLocationManager, didFailWithError error: any Error) {\n';
const MARK = 'eyego-patch: locationUnknown is transient';
const GUARD = `    // ${MARK} (scripts/patch-expo-location.js)\n    if (error as? CLError)?.code == .locationUnknown { return }\n`;

const candidates = [path.join(ROOT, 'node_modules', REL)];
for (const app of fs.readdirSync(path.join(ROOT, 'apps'))) {
  candidates.push(path.join(ROOT, 'apps', app, 'node_modules', REL));
}

let found = 0;
for (const file of candidates) {
  if (!fs.existsSync(file)) continue;
  found++;
  const src = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  if (src.includes(MARK)) continue;
  if (!src.includes(ANCHOR)) {
    console.error(`[patch-expo-location] anchor not found in ${file}: expo-location changed, re-check the transient-error bug`);
    process.exit(1);
  }
  fs.writeFileSync(file, src.replace(ANCHOR, ANCHOR + GUARD));
  console.log(`[patch-expo-location] patched ${path.relative(ROOT, file)}`);
}
if (!found) console.warn('[patch-expo-location] expo-location not installed; nothing to patch');
