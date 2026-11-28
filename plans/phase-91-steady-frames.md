# Phase 91 · Steady frames: automatic quality and a frame-rate cap

> Status: **SHIPPED** (2026-11-28, v4.131.0).

User, after the play window felt laggy and the profiling notes pointed at battery saver's
30 FPS cap: "any way we can improve how it might feel in those situations? Like capping the
frames for low power devices so they don't spike and dip". Picked from four options:
**1. automatic quality** and **2. a frame-rate cap** (not yet: detecting low power, fixed
physics steps with interpolation).

## 1. What feels bad, and what each part fixes

- **Dips**: frames late because the GPU has too much (big window, pixel density 2, soft
  shadows). They add input lag too. Automatic quality renders fewer pixels and smaller
  shadow maps while frames keep running late, and goes back up when there's headroom.
- **Ragged rate**: 120 Hz screens drawing anywhere from 70 to 120. A steady 60 (or 30) feels
  better; the cap draws every second (or fourth) screen refresh.
- A steady 30 FPS from battery saver is not a dip: the monitor ignores steady rates.

## 2. Settings

- **The game's** (game.json `graphics`, main menu → **Graphics**): QUALITY **Auto** (default)
  / **High** (always full) / **Low** (always the lightest); FRAME RATE **Auto** (the screen's
  rate, default) / **60** / **30**; "Players can change these in the pause menu" (default on).
- **The player's**: the pause menu's GRAPHICS (same two), saved on their device per game, win
  when allowed.
- Applies while playing (the editor's Play preview and the play window / exported games).
  Editing is never capped or scaled.

## 3. Automatic quality

Levels (each cheaper than the last; none recompiles shaders):

| Level | Pixel density | Shadow maps |
|---|---|---|
| 0 | up to 2 | full |
| 1 | up to 1.5 | full |
| 2 | 1.25 | half size |
| 3 | 1 | half size |

Every second the monitor looks at that second's frames: **trouble** = 3 or more frames over
1.7× the second's median interval, or a median well above the best seen with an uneven
rate (a steady cap is even, so it never counts). Two troubled seconds in a row step down;
ten good seconds step up, but not back to a level that troubled in the last 30 s. One
loading hitch is one late frame: no step.

## 4. Order (each step verified)

1. `FrameGovernor` (cap gate + monitor + levels) in `SceneManager`'s loop; a no-op while
   editing → regression recording SAME.
2. Settings: `GameConfig.graphics`, player overrides, preview / runtime wiring.
3. Editor page (main menu → Graphics), pause menu GRAPHICS, the FPS counter and perf log
   show the level and cap.
4. Headless: a 30 cap renders every 4th tick of a 120 Hz clock; Auto steps down under a
   slow renderer and High stays at 0. Guide, architecture doc, test plan.
