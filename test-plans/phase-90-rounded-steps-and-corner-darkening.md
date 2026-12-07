# Rounded steps and baked corner darkening (v4.135.0, landings v4.135.1)

Scene: Zombie Tower, office-1 (diagonal underside, four stairwell lamps marked Baked).

## Rounded steps

1. Select the stair. Under UNDERSIDE, set **EDGE ROUNDING (cm)** to 2.
   - [ ] Each step's front edge, its outside side edges and the corner where they meet
         are rounded; the crease where a riser meets the step below stays sharp.
   - [ ] No gaps or slivers where the rounded pieces meet (look along a side edge from
         below and from above, and at the first and last step).
   - [ ] 0 puts the steps back to sharp.
   - [ ] With UNDERSIDE Open the field is greyed out and says "Diagonal or To floor only".
   - [ ] Landings: the far edge, both sides and the open stretch of the near edge between
         the two flights are rounded; a landing side runs straight on from the arriving
         flight's rounded step edge with no step; the far corners meet in a clean miter.
   - [ ] Where a rounded landing edge stops against the flight leaving it, a small square
         notch closes it (no hole, no see-through sliver).
2. Walk up and down in Play: movement is unchanged (the collision stays square).
3. Bake again: the rounded edges show a soft line of light, with no dark bands.

## Corner darkening

1. Bake again on the Lights page, then Save.
   - [ ] `lightmaps/` gains an `office-1.ao.<stamp>.png` beside the lightmap.
   - [ ] Creases (riser meets tread, step meets wall, floor meets wall) are darker than
         open faces; open walls look as before.
   - [ ] The lamp pools are as bright as before (only ambient and sky light is darkened).
   - [ ] Concrete still shows its own texture detail (its own occlusion map still works).
2. Bake again twice, then Save: older `office-1.ao.*.png` files go to the workspace trash,
   the saved scene's one stays.
3. Export the game: the bundle has both images.
4. Clear bake: corners go back to undarkened.

## Known limits

- A landing's vertical corners and its underside edges stay sharp.
- Corner darkening is not applied to the player, enemies or placed objects.
