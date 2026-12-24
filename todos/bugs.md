# Active bugs and backlog

- [x] For game circuit. Go through all biome errors and fix code (done 2026-12-13: whole-repo biome pass, 0 errors left)

## Server security (deferred 2026-12-24, needs a design decision)

- [ ] `DELETE /api/models` has no ownership check: any caller presenting any
      well-formed uuid can wipe a group's models (`handleModelsDelete` in
      `server/src/http.ts`). An ownership filter would break the "clear a group
      that another browser trained" flow (remote reload copies another client's
      model into a local group), so the fix needs an admin token or an override.
- [ ] Score verification is trust-based: the verifier identity and
      `confirmedScore` are both self-declared, so a second uuid can echo a score
      back and mark it verified (`handleVerify` in `server/src/http.ts`). A real
      fix binds verification to a server-side replay.

## Client refactors (debt survey 2026-12-24)

- [ ] Highway bypasses `RaceBase`: `src/games/highway/main.ts` re-implements
      the race lifecycle (`spawnStudents`, `setupMixed`, `keepTrainedBrain`,
      `endExperiment`) that `src/utilities/race/RaceBase.ts` already shares with
      cave, circuit and climb. Extract a `HighwayRace` like the other three.
- [x] The four games' `Controls` classes were near-copies (keyboard listener +
      held keys + gamepad poll + dispose); they now share the `DriveControls`
      base in `src/utilities/inputs/` with the key map in `moveKeys.ts` (done
      2026-12-24). The enumerable-field contract holds: shared state is real
      private, hooks are prototype methods, `Object.keys(controls)` still
      equals the brain output count.
- [x] The shared side panel kept dead option knobs (`buttonColor`,
      `networkColor`, `initialFollow`) and two unused public members
      (`isOpen`, `network`) after the groupColor consolidation; removed
      (done 2026-12-24).
- [ ] The four `main.ts` files repeat the same HUD scaffold composition
      (stage, canvas, storage, scoreboard, side panel, cockpit, frame meter,
      legend, loop); a `createHudScaffold` helper would shrink each.
- [x] `Circuit.#generate` was one 395-line function
      (`src/games/circuit/classes/Circuit.ts`); it is now eight named build
      stages. Every map is byte-identical over 69 seeds, and a fingerprint
      test pins the order the seeded draws are consumed (done 2026-12-24)
