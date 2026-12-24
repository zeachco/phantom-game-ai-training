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

- [x] Highway's race lifecycle now lives in
      `src/games/highway/classes/HighwayRace.ts` (done 2026-12-24): the model
      libraries, the distillation state, the car spawning, the trained-weight
      handoff and the final save pass moved out of the entry point (779 → 402
      lines), which keeps the road, the death rays, the simulation step and
      the HUD like the other three games. It deliberately does not extend
      `RaceBase`: highway has no seeds or tracks, ends in one save pass
      instead of per-group promotion, and mutates from a best-worst layer
      ladder, so sharing the base would generalize it for a single game. Seven
      lifecycle tests pin the spawn contract, the student handoff and the
      final save (`tests/highway-race.test.ts`).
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
