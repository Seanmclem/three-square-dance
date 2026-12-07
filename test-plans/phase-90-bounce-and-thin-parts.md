# Phase 90 C3: bounce light, thin and round parts (v4.134.0)

Scene: Zombie Tower, office-1 (four stairwell lamps marked Baked).

## Setup

1. Open office-1. The Lights page's BAKED LIGHTING line reads "Out of date" if the scene
   was baked before v4.134.0 (the layout changed). That is expected.
2. Press **Bake again**, then **Save**.

## Checks

- [ ] The bake finishes in a few seconds and the status reads "Up to date".
- [ ] Play: the top rails read round (light runs smoothly over the top and fades down the
      sides), with no dark bands along their length.
- [ ] The posts read round, not as flat facets.
- [ ] The ceiling above each flight and the walls away from the lamps are dimly lit, not
      black; corners are darker than open walls.
- [ ] No bright blotches in corners next to the lamps or on walls.
- [ ] The underside of each flight is dark but not pure black where a lit floor faces it.
- [ ] Moving a lamp puts the bake out of date (lamps back to real-time); moving it back
      makes it current again.
- [ ] Frame rate in Play is unchanged from before the bake (one lightmap texture).

## Known limits

- One bounce only; no sky light through windows.
- Floors the lamps don't reach stay black.
- Rounded brush edges still get one patch per step (no chart yet).
