# Test plan · Phase 90 A · Shadow budget (v4.133.0)

Throwaway harness only (`deno run -A scripts/test-harness.ts zombie-tower office-1 <port>`,
`HARNESS_DIST=<a build of the working tree>`). Headless Chrome on SwiftShader, which
allows 32 textures per shader (the user's Mac allows 16: emulate it with
`__zones.setShadowTextureLimit(16)`). Stress: 14 or 30 extra shadowed point lights
(`claude_p90a_*`, half Static) up the stairwell column, removed afterwards.

## Never over the limit

- [x] A hook on `renderer.render` counts every frame: shadowed lights never exceed the
      slots (0 of 187 renders at a 16 limit, 0 of 188 at 32 with 34 lights).
- [x] No frame draws a light that wants a shadow lit without one (0 renders).
- [x] 34 shadowed lights at the real limit: 26 held, 0 shader link errors. Same scene on
      the v4.131.0 build: 6 link errors ("texture image units count exceeds"), so the
      check catches the original failure.

## Nearest lights win

- [x] Editor: focus at the bottom of the stairwell, then the top: the 10 slots move to
      the lights nearest the focus; the shader program count stays 29 → 29 (no recompile).
- [x] Play mode: slots follow the play camera (spawn → stairwell bottom reassigns).
- [ ] Play mode, walking up the full stairwell by hand on the user's machine (teleporting
      to the top drops the player down the shaft).

## Panel

- [x] Selected light far from the view: amber "Shadow: waiting. All 10 shadow slots are
      used by lights nearer the view...". Near: "Shadow: active (10 of 10 shadow slots in use)".
- [x] Lights page SHADOW SLOTS: "10 of 10 slots in use, 18 wanted." and "8 lights are
      waiting..." in amber.
- [ ] On the user's Mac: office-1 as committed (4 shadowed lights) reads about
      "4 of 9" or "4 of 10" slots, and the stairs draw.

## Cost

- [x] Settled per-frame call 1.1 to 1.4 µs; reassignment 0.11 to 0.13 ms.
