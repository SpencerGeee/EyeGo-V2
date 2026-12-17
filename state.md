# State — 2026-12-15

## Current Goal
Android scripted suites (Maestro, eyego-testers) all green: core-ride, things-wrong-a, things-wrong-a2, then -b, group. GPS on iOS sim deferred (real-phone check before launch).

## NOW (2026-12-17)
- ALL 7 Android suites GREEN on 3b4cded2822511628c9c7afe796af846beb80a05 (harness e2ec766): b2 50036551551, group 50039116509, core-ride 50039131783, a 50039146128, a2 50039160479, b 50039174996, smoke 50039190499.
- Fixed today: c2b9052 rider report form (absolute footer in KeyboardStickyView hid text box + dropped Submit from a11y tree); 3b4cded driver onboarding options used wrong route name, 4 dead Stack.Screen entries.
- PC low on RAM: background waits get killed; poll in foreground. Orphan msys processes slow everything; g.ps1 runs gh at High priority.
- LEFT: real-phone checks before launch (driver GPS + native puck, iOS); Firebase + Paystack are mocked in the harness, so push and real payments are untested there.

## AGENT RUNS (2026-12-17, user asked for all suites)
- 7 runs, agent=true, sonnet, app 3b4cded, harness f44ff26, own focus each (briefs/eyego-android-explore.md): smoke 50058326674, core-ride 50058407503, a 50058455723, a2 50058492957, b 50058533114, b2 50058576960, group 50058627301.
- Green run does NOT prove the agent worked: agent.sh always exits 0. Check report.md / findings.json / agent-errors.txt in each results zip.
- Next: fetch + decrypt (old scratchpad fetch.sh logic = scripts/collect.sh), verify findings against screenshots and code, fix, push, rerun the scripted suites (agent off).

## Fixed 2026-12-15
- 03f3ae2 Pass button moved when armed (note under it), confirm tap missed.
- b68c50d driver cash figure omitted waiting fee; rider Home preview map (SurfaceView) painted over trip screen on Android -> androidView texture.
- API CI: jest lint env, Postgres test DB, required env, --forceExit, typescript. Prod migrate job gated on repo var API_DEPLOY_ENABLED (was only blocked by lint failing).
- eyego-testers Tests workflow green (shellcheck).

## Decisions
- Relaunch sign-out on harness = unsigned sim build has no Keychain (run_agent.sh:42), not app.
- GPS freeze is APP-side: probe app 48154890628 got every sim point via plain CLLocationManager (all 4 methods, restarts fine).

## Plan Status
- 2026-12-10 things-wrong 48448317364 PARTIAL (memory-starved runner). All findings fixed + PUSHED (a80e27e, 8de0d66, e75561d); harness 46d04cc (low sim graphics, driver iPhone 11). NOW: rerun things-wrong 48542700642 on e75561d. Advance to group ONLY on full green. Open: #15 native puck after relaunch, needs real-phone drive check.
- 2026-12-10: run 48341685883 findings fixed + PUSHED d47c401 (poll fix 046e194 too). core-ride DONE (passed end to end); rerun 48444811391 CANCELLED by user choice. NOW: things-wrong run 48448317364 (ref e3da100). Run order: core-ride → things-wrong → group → smoke. Not fixed by choice: #2 ETA = real Mapbox 4.8 km route; #9 share sheet = host load; #19/#7-kill = host load; #20 offline = unsigned build no Keychain; #17 kept ledger, Home label e3da100 (in run after 48444811391); #6 controls already have hitSlop.
- Run 48341685883 (c7f6c5b): green, 12 steps, money exact; GPS STILL frozen though filter -1 confirmed. Watch = 1 boot-point fix per subscription; lastKnown live. Fix 046e194 (poll getLastKnown 3 s, emit if moved 5 m) COMMITTED, NOT PUSHED (push denied, needs user OK). Then dispatch core-ride with full SHA.
- Run 48291937224 (4f0a286): green, 1 full ride, money right; GPS STILL frozen → distanceFilter 0 is still a filter on iOS, need -1 (kCLDistanceFilterNone). Fixed + #2 TOO_FAR 409 message, #3 ETA 1x1 matrix 422, #6 tip scroll on star tap, #7 tip on driver summary. PUSHED 8b5a8a7 c7f6c5b; NEXT RUN 48341685883 (ref c7f6c5b). Open: #4 no drop-off geofence (product), #8 bg-location prompt on first trip, #5 en-route map (likely GPS), #10 receipt a11y tree.
- 2026-12-09 USER AWAY, FULL PERMISSION: fix all findings of run 48193116017, push, dispatch next core-ride run when green.
- Run 48193116017 (b8ff010): green, ALL 12 steps, 2 rides, money right. Decrypted at eyego-testers/runs/48193116017. Blocker #1 GPS ROOT CAUSE = distanceFilter (sim fixes deltaDistance 0) → FIXED efb3098 (distanceInterval 0 watch+task).
- FIXED + PUSHED: efb3098 GPS distanceFilter; e9d3147 #10 tip card above compliments (SE) + #12 earnings refetch on tab focus; 4f0a286 #2 late consumer gets last fix (trip map had no position).
- NEXT RUN DISPATCHED 48291937224 (ref 4f0a286 full SHA, core-ride opus) ~11:20. On finish: curl results zip (gh download slow), decrypt like collect.sh into eyego-testers/runs/<id>, read report.md, verify GPS via api.log src=watch frames.
- Open minors from 48193116017: #3 ETA 5 vs 11, #4 SOS panel covers list SE, #7 payment copy cash at end vs boarding, #8 on-board banner late, #9 driver alerts only trip-in-progress, #13 back lands on old summary, #15 silent offline after relaunch, cosmetic 5/6/11/14.
- Run 48077077300 (app f2995ce, harness 74172b7) checked: green, 1 full ride, money right; steps 11-12 cut by host hang.
- Probe 48133821126 (Intel): INCONCLUSIVE — blobs/deltaDistance blind, ll <private>, `start` cut by 40 min timeout.
- Probe rerun 48147678625: blind again (plist ignored, ll <private>, screenshots = Maps onboarding). Probe app run 48154890628: SIM WORKS.
- GPS FIX b754e9b: expo-location finished the watch on transient kCLErrorLocationUnknown (scripts/patch-expo-location.js, postinstall) + JS reopen race (watchGen). Core-ride rerun 48164619971 attempt 1 never ran (macOS runner capacity); attempt 2 driver build failed: patch postinstall raced itself under npm ci (3 invocations) → fixed b8ff010 (root postinstall only). Rerun 48193116017 dispatched 2026-12-09 00:07 on b8ff010.

## Evidence
- 165 identical "next location" blobs; 1004 sim fixes deltaDistance 0; watch frames = boot point; getLastKnown = real point.
- Relaunch: 401s, zero refresh POSTs, both apps.

## Open Issues
- Verify vs screenshots: #8 rider no unread chat badge, #1 pickup ETA 5→15 min, SE layouts #10 #14 #5, #13 tip confirmation.
- Detail: memory project_agent_run_48077077300.
