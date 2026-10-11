# Test plan · Phase 90 C1 + C2 · Baked lighting (v4.130.0)

Throwaway harness only (`deno run -A scripts/test-harness.ts zombie-tower office-1 <port>`).
office-1's four stairwell lights, marked BAKED. Before restarting the harness with a tab
still open, stub that tab's `fetch`: its exit autosave lands in the new harness otherwise.

## No bake (nothing should change)

- [x] A scene with no bake and no Baked lights: status "none", all lights in the scene,
      no surface has a lightmap.
- [x] Ticking BAKED on a light with no bake yet keeps it lit in real time; the Lights page
      says "4 lights marked Baked, not baked yet."

## Bake

- [x] Lights page → Bake lighting: progress percentage, then "Up to date: 4 lights baked …"
      (about 7 s, 1492 x 1620 at 16 texels per meter, 170 surfaces).
- [x] After the bake: 0 baked lights in the scene, all 170 surfaces lightmapped.
- [x] The PNG shows light pools under each bulb and railing shadows on the stair sides.
- [x] Ambient and environment at 0.05: the baked view matches the real-time view's pools and
      falloff (Clear bake to compare).
- [x] Clear bake: all 4 lights back, no lightmaps, status "none".

## Out of date

- [x] Move a baked light 0.5 m: "Out of date: a baked light changed", 4 lights back, 0
      lightmapped. Move it back: up to date again.
- [x] Move a wall node 0.3 m (`updateNode` with both x and z): 9 surfaces changed, the rest
      keep their light. Move it back: 0 changed.

## Save and load

- [x] Save: the scene file has `world.bakedLighting` (170 entries) and `lightmaps/office-1.<stamp>.png`.
- [x] Reload: up to date, 170 lightmapped, 0 changed, 0 lights in the scene.
- [x] Image missing (fresh workspace without the PNG): status "missing", 4 lights back.
- [x] `writeLightmap` keeps the image the saved scene uses and other scenes' images, trashes
      the rest of this scene's.

## Play and publish

- [x] Play: 0 lights, 170 lightmapped; the stairwell trigger's light_off / light_on change nothing.
- [x] `runtime.html?manifest=/games/zombie-tower/manifest.json` → Start: 0 lights, 170 lightmapped.
- [x] `exportGameBundle` copies `lightmaps/office-1.<stamp>.png`; nothing missing.

## By hand

- [ ] In the desktop app (restart it first: the shell gained `writeLightmap`): bake office-1,
      walk the stairwell in Play, check FPS against the real-time lights.
- [ ] A spot light, baked.
- [ ] A scene with more than 8 baked lights (two passes per sample).
