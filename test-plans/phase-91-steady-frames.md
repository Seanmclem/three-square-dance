# Test plan · Phase 91 · Steady frames: automatic quality and a frame-rate cap (v4.131.0)

Throwaway harness only (`deno run -A scripts/test-harness.ts platfrom-obby level_3 <port>`).
Timing checks drive the loop with a manual clock (rAF and `performance.now` replaced, as in
the regression recorder) so every interval is exact.

## Regression

- [x] `scripts/regression/character-anim.mjs`: SAME on every frame (player + crab), last
      commit vs this build (defaults: auto quality, no cap).

## Frame cap (manual clock)

- [x] Editing ignores a 30 cap: 120 draws in 120 refreshes.
- [x] Playing at 120 Hz: uncapped 120 draws, 30 cap 30 (every 4th), 60 cap 60 (every 2nd).
- [x] Game time unchanged: update callbacks receive 1.000 s of dt over one second at
      every cap (120 / 30 / 60 calls). Game dt clamps start at 0.05 s, above a 30 cap frame.
- [x] 60 cap on a 144 Hz screen draws 60 a second (not 48).

## Automatic quality (manual clock)

- [x] Steady 120: stays at level 0.
- [x] About 10 late frames a second for 6 s: steps down (to 3); the sun's 1024 shadow
      map becomes 512.
- [x] Then smooth: no step back up within 30 s of trouble at that level; steps up after.
- [x] A steady 30 (battery saver) never steps; one 400 ms hitch never steps.
- [x] HIGH stays at 0 under the same jitter; LOW sits at 3.
- [x] Player's choice wins (`graphics:changed`); the game's when `playersCanChange` is off.
- [x] Leaving Play: not governed, level 0, 1024 shadow map, no cap.

## Editor (real clicks)

- [x] Main menu (nothing selected) has **Graphics** "auto · screen rate".
- [x] LOW + 30 writes `graphics: { quality: "low", frameCap: 30 }` to game.json.
- [x] Play runs at level 3 with a 30 cap; the FPS counter shows "30 CAP · Q3".
- [x] Pause menu GRAPHICS: HIGH + SCREEN apply at once and are saved
      (`worldbuilder.playerGraphics.v1`); USE THE GAME'S GRAPHICS goes back to LOW + 30.
- [x] Back in the editor: not governed.
- [x] "Players can change these" off writes `playersCanChange: false`; the pause menu then
      has no GRAPHICS section.
- [x] No page errors.

## By hand (desktop shell, real screen)

- [ ] On a 120 Hz screen with FRAME RATE 60, camera panning looks steady and the counter
      reads about 60.
- [ ] On battery with Low Power Mode on, AUTO does not drop quality just because of the
      steady 30.
- [ ] The play window (top-bar play) and an exported game pick up the game's Graphics
      setting.
