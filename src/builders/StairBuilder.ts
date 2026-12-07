import * as THREE from "three";
import { ConvexGeometry } from "three/addons/geometries/ConvexGeometry.js";
import { ColliderBuilder } from "@/physics/ColliderBuilder";
import type { StairRailBarrier } from "@/physics/ColliderBuilder";
import { assetManager } from "@/core/AssetManager";
import { applyUVOffset, hash01 } from "@/builders/UVUtils";
import { computeStairLayout, computeRailPaths, computeStairRamps, frameToWorld, isPlainStair, STAIR_RAMP_THICK, STAIR_RAMP_LIFT } from "@/builders/stairLayout";
import type { LandingSpec } from "@/builders/stairLayout";
import type { StairDef, StairUndersideMode, MeshUserData, Vec3 } from "@/types";
import type RAPIER from "@dimforge/rapier3d-compat";

export interface StairBuildOutput {
  meshes:    THREE.Mesh[];
  colliders: RAPIER.Collider[];
}

const STEP_HEIGHT = 0.2;

// ── Geometry helpers ──────────────────────────────────────────────────────────

interface StepAccum {
  pos: number[];
  nrm: number[];
  uv:  number[];
  ch:  number[];    // lightmap chart per vertex (u, v, chart id); NaN = flat layout
  idx: number[];
  vi:  number;
  charts: number;   // chart ids handed out so far
}

function pushQuad(
  acc: StepAccum,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
  dx: number, dy: number, dz: number,
  nx: number, ny: number, nz: number,
  uScl: number, vScl: number,
): void {
  const { pos, nrm, uv, idx } = acc;
  pos.push(ax,ay,az, bx,by,bz, cx,cy,cz, dx,dy,dz);
  nrm.push(nx,ny,nz, nx,ny,nz, nx,ny,nz, nx,ny,nz);
  uv.push(0,0, uScl,0, uScl,vScl, 0,vScl);
  for (let k = 0; k < 12; k++) acc.ch.push(NaN);
  idx.push(acc.vi, acc.vi+2, acc.vi+1,  acc.vi, acc.vi+3, acc.vi+2);
  acc.vi += 4;
}

// Like pushQuad but with explicit per-corner UVs — used for the stringer side/underside
// faces, where UVs accumulate in world space across steps so the texture flows continuously
// instead of restarting per step.
function pushQuadUV(
  acc: StepAccum,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
  dx: number, dy: number, dz: number,
  nx: number, ny: number, nz: number,
  ua: number, va: number, ub: number, vb: number,
  uc: number, vc: number, ud: number, vd: number,
): void {
  const { pos, nrm, uv, idx } = acc;
  pos.push(ax,ay,az, bx,by,bz, cx,cy,cz, dx,dy,dz);
  nrm.push(nx,ny,nz, nx,ny,nz, nx,ny,nz, nx,ny,nz);
  uv.push(ua,va, ub,vb, uc,vc, ud,vd);
  for (let k = 0; k < 12; k++) acc.ch.push(NaN);
  idx.push(acc.vi, acc.vi+2, acc.vi+1,  acc.vi, acc.vi+3, acc.vi+2);
  acc.vi += 4;
}

/** One vertex of a curved piece: world position, world normal, texture UV and its
 *  lightmap chart coordinates (NaN = flat layout). */
interface CurveVert { p: [number, number, number]; n: [number, number, number]; uv: [number, number]; ch: [number, number, number] }

/** A triangle of a curved piece, wound so its front faces along its normals. */
function pushTri(acc: StepAccum, a: CurveVert, b: CurveVert, c: CurveVert): void {
  const ux = b.p[0] - a.p[0], uy = b.p[1] - a.p[1], uz = b.p[2] - a.p[2];
  const vx = c.p[0] - a.p[0], vy = c.p[1] - a.p[1], vz = c.p[2] - a.p[2];
  const gx = uy * vz - uz * vy, gy = uz * vx - ux * vz, gz = ux * vy - uy * vx;
  const nx = a.n[0] + b.n[0] + c.n[0], ny = a.n[1] + b.n[1] + c.n[1], nz = a.n[2] + b.n[2] + c.n[2];
  for (const v of [a, b, c]) { acc.pos.push(...v.p); acc.nrm.push(...v.n); acc.uv.push(...v.uv); acc.ch.push(...v.ch); }
  const i = acc.vi;
  if (gx * nx + gy * ny + gz * nz >= 0) acc.idx.push(i, i + 1, i + 2); else acc.idx.push(i, i + 2, i + 1);
  acc.vi += 3;
}

function accumToGeo(acc: StepAccum): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(acc.pos, 3));
  geo.setAttribute("normal",   new THREE.Float32BufferAttribute(acc.nrm, 3));
  geo.setAttribute("uv",       new THREE.Float32BufferAttribute(acc.uv,  2));
  if (acc.charts > 0) geo.setAttribute("lmChart", new THREE.Float32BufferAttribute(acc.ch, 3));
  geo.setIndex(acc.idx);
  geo.computeBoundingSphere();
  return geo;
}

// ── Builder ───────────────────────────────────────────────────────────────────

export class StairBuilder {
  /** `levelAt` maps a height to its floor level, so each flight, landing and rail is
   *  tagged with the floor it sits on (floor views dim the rest). Default: all G. */
  static async build(stair: StairDef, zoneId: string, levelAt: (y: number) => number = () => 0): Promise<StairBuildOutput> {
    const ovr     = stair.materialOverrides;
    const baseDef = assetManager.getMaterialDef(stair.material);
    const ts      = ovr?.tileScale ?? baseDef?.tileScale ?? 1.0;

    const mat = ovr
      ? await assetManager.getMaterialWithOverrides(stair.material, ovr)
          .catch(() => assetManager.getDefaultMaterial(0x6a7a8a))
      : await assetManager.getMaterial(stair.material)
          .catch(() => assetManager.getDefaultMaterial(0x6a7a8a));

    const riserOvr   = stair.riserMaterialOverrides;
    const riserMatId = stair.riserMaterial;
    const riserBaseDef = riserMatId ? assetManager.getMaterialDef(riserMatId) : null;
    const riserTs = riserOvr?.tileScale ?? riserBaseDef?.tileScale ?? ts;

    const riserMat: THREE.Material = riserMatId
      ? (riserOvr
          ? await assetManager.getMaterialWithOverrides(riserMatId, riserOvr)
              .catch(() => assetManager.getDefaultMaterial(0x6a7a8a))
          : await assetManager.getMaterial(riserMatId)
              .catch(() => assetManager.getDefaultMaterial(0x6a7a8a)))
      : mat;

    // Landing material — mirrors the riser fallback chain (absent → body).
    const landOvr   = stair.landingMaterialOverrides;
    const landMatId = stair.landingMaterial;
    const landBaseDef = landMatId ? assetManager.getMaterialDef(landMatId) : null;
    const landTs = landOvr?.tileScale ?? landBaseDef?.tileScale ?? ts;
    const landMat: THREE.Material = landMatId
      ? (landOvr
          ? await assetManager.getMaterialWithOverrides(landMatId, landOvr)
              .catch(() => assetManager.getDefaultMaterial(0x6a7a8a))
          : await assetManager.getMaterial(landMatId)
              .catch(() => assetManager.getDefaultMaterial(0x6a7a8a)))
      : mat;

    // Flight/landing layout (Phase 29). A plain stair (single flight, no
    // landing) yields exactly one FlightSpec equal to the def's start/end, so
    // the legacy geometry falls out unchanged.
    const layout = computeStairLayout(stair);
    const plain  = isPlainStair(stair);

    // Flight-1 constants — used by the legacy railing branch and the CSG cutter.
    const heightDiff = stair.end.y - stair.start.y;
    const dx         = stair.end.x - stair.start.x;
    const dz         = stair.end.z - stair.start.z;
    const horizDist  = Math.hypot(dx, dz);
    const angle      = Math.atan2(dz, dx);

    const numSteps  = layout.numSteps;
    const stepRise  = heightDiff / numSteps;
    const stepDepth = horizDist / numSteps;
    const hh = stepRise  / 2;
    const hd = stair.width / 2;

    // Underside style. "open" = current free-floating stepped boxes; "diagonal" = solid
    // wedge with a slanted soffit; "closed" = solid down to the floor.
    // `thickness` = clearance below the step undersides (the visible stringer depth). The
    // soffit drops that far below the inner step corners, so the internal drop below the
    // nosing line is clearance + stepRise (always > stepRise → side panels never invert).
    const undersideMode = stair.underside?.mode ?? "open";

    // Transform a local point + world step-center offset into world coords,
    // in flight 1's frame (legacy railing branch).
    const cosA1 = Math.cos(angle);
    const sinA1 = Math.sin(angle);
    const toWorld1 = (
      lx: number, ly: number, lz: number,
      cx: number, cy: number, cz: number,
    ): [number, number, number] => [
      lx * cosA1 - lz * sinA1 + cx,
      ly + cy,
      lx * sinA1 + lz * cosA1 + cz,
    ];

    // One set of accumulators per floor level; emitFlight / emitLanding write into
    // whichever set useLevel() last pointed body / riser / landAcc at.
    const newAcc = (): StepAccum => ({ pos: [], nrm: [], uv: [], ch: [], idx: [], vi: 0, charts: 0 });
    const byLevel = new Map<number, { body: StepAccum; riser: StepAccum; land: StepAccum }>();
    let body = newAcc(), riser = newAcc(), landAcc = newAcc();
    const useLevel = (level: number): void => {
      let a = byLevel.get(level);
      if (!a) { a = { body: newAcc(), riser: newAcc(), land: newAcc() }; byLevel.set(level, a); }
      body = a.body; riser = a.riser; landAcc = a.land;
    };

    // Edge rounding radius shared by every flight and landing (so a landing's rounded
    // side carries on the arriving flight's rounded tread edge exactly); 0 = sharp.
    const Rst = undersideMode === "open" ? 0
      : Math.min(Math.max(stair.edgeRadius ?? 0, 0), stepRise / 2 - 1e-3, stepDepth / 2 - 1e-3, stair.width / 4,
                 (layout.landingDepth ?? Infinity) / 2 - 1e-3);
    const ROUND_SEG = 3;
    // Profile direction k of ROUND_SEG between two axes ([up, out]): the same split for
    // every piece, so neighboring pieces share their seam points exactly.
    const prof = (k: number): [number, number] => { const a = ROUND_SEG - k, b = k, l = Math.hypot(a, b); return [a / l, b / l]; };
    const profAngle = (k: number) => Math.atan2(k, ROUND_SEG - k);

    // ── One flight of steps (the pre-Phase-29 per-step loop, verbatim, with
    // the flight's own start/end in place of the def's) ─────────────────────
    const emitFlight = (fStart: Vec3, fEnd: Vec3, mode: StairUndersideMode, flightIdx: number): void => {
    const fdx         = fEnd.x - fStart.x;
    const fdz         = fEnd.z - fStart.z;
    const fAngle      = Math.atan2(fdz, fdx);
    const hw          = stepDepth / 2;

    const stringerGap = Math.max(stair.underside?.thickness ?? 0.25, 0.02);
    const effThk      = stringerGap + stepRise;

    // Rotation matrix for rotation.y = -angle  (local → world direction)
    const cosA =  Math.cos(fAngle);
    const sinA =  Math.sin(fAngle);

    // Transform a local point + world step-center offset into world coords
    const toWorld = (
      lx: number, ly: number, lz: number,
      cx: number, cy: number, cz: number,
    ): [number, number, number] => [
      lx * cosA - lz * sinA + cx,
      ly + cy,
      lx * sinA + lz * cosA + cz,
    ];

    // Transform a local normal into world (no translation)
    const toWorldN = (nx: number, ny: number, nz: number): [number, number, number] => [
      nx * cosA - nz * sinA,
      ny,
      nx * sinA + nz * cosA,
    ];

    // Pre-compute world normals for the fixed face directions
    const nTop    = toWorldN(0, 1, 0);
    const nBot    = toWorldN(0, -1, 0);
    const nBack   = toWorldN(1, 0, 0);   // +X: back face of step (faces toward end)
    const nRiser  = toWorldN(-1, 0, 0);  // -X: riser face (faces toward start / viewer)
    const nSideP  = toWorldN(0, 0, 1);   // +Z side
    const nSideN  = toWorldN(0, 0, -1);  // -Z side

    const undersideMode = mode;

    // Rounded steps (edgeRadius): the front edge, the outside side edges and the corner
    // where they meet become curves of ROUND_SEG faces with smooth normals; the inside
    // creases stay sharp. Solid undersides only (an open step is a floating box with
    // more edges). The flat faces shrink back by the radius, and each curved strip ends
    // where it meets its neighbor at the crease (a miter), so the pieces close up.
    const R = undersideMode === "open" ? 0 : Rst;
    const V =(lx: number, ly: number, lz: number, cx: number, cy: number, cz: number,
               nx: number, ny: number, nz: number, uv: [number, number], ch: [number, number, number]): CurveVert =>
      ({ p: toWorld(lx, ly, lz, cx, cy, cz), n: toWorldN(nx, ny, nz), uv, ch });

    for (let i = 0; i < numSteps; i++) {
      const t  = (i + 0.5) / numSteps;
      const cx = fStart.x + fdx * t;
      const cy = fStart.y + (i + 0.5) * stepRise;
      const cz = fStart.z + fdz * t;

      // 8 corner points in world space (local coords → world)
      const [pTFL_x, pTFL_y, pTFL_z] = toWorld(-hw,  hh, -hd, cx, cy, cz); // top front left
      const [pTFR_x, pTFR_y, pTFR_z] = toWorld(-hw,  hh,  hd, cx, cy, cz); // top front right
      const [pTBL_x, pTBL_y, pTBL_z] = toWorld( hw,  hh, -hd, cx, cy, cz); // top back left
      const [pTBR_x, pTBR_y, pTBR_z] = toWorld( hw,  hh,  hd, cx, cy, cz); // top back right
      const [pBFL_x, pBFL_y, pBFL_z] = toWorld(-hw, -hh, -hd, cx, cy, cz); // bot front left
      const [pBFR_x, pBFR_y, pBFR_z] = toWorld(-hw, -hh,  hd, cx, cy, cz); // bot front right
      const [pBBL_x, pBBL_y, pBBL_z] = toWorld( hw, -hh, -hd, cx, cy, cz); // bot back left
      const [pBBR_x, pBBR_y, pBBR_z] = toWorld( hw, -hh,  hd, cx, cy, cz); // bot back right

      const wd = stepDepth / ts, wh = stepRise / ts, ww = stair.width / ts;
      const rWw = stair.width / riserTs, rWh = stepRise / riserTs;

      // ── Body faces ──────────────────────────────────────────────────────────
      // +Y top (tread). Per-step deterministic UV offset (treadUvJitter 0–1) so each
      // step-top shows a different window of the texture — same idea as the riser
      // jitter below, distinct hash lanes (2,3) so treads and risers don't shift alike.
      const jT  = stair.treadUvJitter ?? 0;
      const tU  = hash01(stair.id, flightIdx, i, 2) * jT;
      const tV  = hash01(stair.id, flightIdx, i, 3) * jT;
      if (R > 0) {
        const [aX, aY, aZ] = toWorld(-hw + R, hh, -hd + R, cx, cy, cz), [bX, bY, bZ] = toWorld(hw, hh, -hd + R, cx, cy, cz);
        const [cX, cY, cZ] = toWorld(hw, hh, hd - R, cx, cy, cz),       [dX, dY, dZ] = toWorld(-hw + R, hh, hd - R, cx, cy, cz);
        const rt = R / ts;
        pushQuadUV(body, aX,aY,aZ, bX,bY,bZ, cX,cY,cZ, dX,dY,dZ,
          ...nTop, rt+tU,rt+tV, wd+tU,rt+tV, wd+tU,ww-rt+tV, rt+tU,ww-rt+tV);
      } else {
      pushQuadUV(body,
        pTFL_x,pTFL_y,pTFL_z, pTBL_x,pTBL_y,pTBL_z, pTBR_x,pTBR_y,pTBR_z, pTFR_x,pTFR_y,pTFR_z,
        ...nTop, tU,tV, wd+tU,tV, wd+tU,ww+tV, tU,ww+tV);
      }
      // ── Underside / sides / caps (mode-gated) ─────────────────────────────────
      if (undersideMode === "open") {
        // -Y bottom
        pushQuad(body,
          pBFL_x,pBFL_y,pBFL_z, pBFR_x,pBFR_y,pBFR_z, pBBR_x,pBBR_y,pBBR_z, pBBL_x,pBBL_y,pBBL_z,
          ...nBot, wd, ww);
        // +X back
        pushQuad(body,
          pTBR_x,pTBR_y,pTBR_z, pTBL_x,pTBL_y,pTBL_z, pBBL_x,pBBL_y,pBBL_z, pBBR_x,pBBR_y,pBBR_z,
          ...nBack, ww, wh);
        // +Z right side
        pushQuad(body,
          pTFR_x,pTFR_y,pTFR_z, pTBR_x,pTBR_y,pTBR_z, pBBR_x,pBBR_y,pBBR_z, pBFR_x,pBFR_y,pBFR_z,
          ...nSideP, wd, wh);
        // -Z left side
        pushQuad(body,
          pTBL_x,pTBL_y,pTBL_z, pTFL_x,pTFL_y,pTFL_z, pBFL_x,pBFL_y,pBFL_z, pBBL_x,pBBL_y,pBBL_z,
          ...nSideN, wd, wh);
      } else {
        // Solid wedge ("diagonal") or solid to floor ("closed"). Side bottom corners are
        // constant in local coords across steps, so the soffit tiles into one watertight plane.
        const lyFB = undersideMode === "closed" ? fStart.y - cy : hh - effThk;       // front-bottom
        const lyBB = undersideMode === "closed" ? fStart.y - cy : 3 * hh - effThk;   // back-bottom
        const [sFBL_x, sFBL_y, sFBL_z] = toWorld(-hw, lyFB, -hd, cx, cy, cz);
        const [sFBR_x, sFBR_y, sFBR_z] = toWorld(-hw, lyFB,  hd, cx, cy, cz);
        const [sBBL_x, sBBL_y, sBBL_z] = toWorld( hw, lyBB, -hd, cx, cy, cz);
        const [sBBR_x, sBBR_y, sBBR_z] = toWorld( hw, lyBB,  hd, cx, cy, cz);

        // Continuous world-space UVs so the texture flows up the whole stringer instead of
        // restarting each step. Sides: u = run distance, v = world height. Soffit: u = run, v = width.
        const uF   = (i * stepDepth) / ts, uB = ((i + 1) * stepDepth) / ts;
        const vTop = (pTFR_y - fStart.y) / ts;
        const vFB  = (sFBR_y - fStart.y) / ts;
        const vBB  = (sBBR_y - fStart.y) / ts;

        if (R > 0) {
          // Side trapezoids pulled in by the radius at the top and front, and running
          // on by it at the back (to the next riser's rounded edge), except the last.
          const last = i === numSteps - 1;
          const x0 = -hw + R, x1 = last ? hw : hw + R, yT = hh - R;
          const yBot = (lx: number) => undersideMode === "closed" ? lyFB : lyFB + (lx + hw) / (2 * hw) * (lyBB - lyFB);
          const u0 = (i * stepDepth + R) / ts, u1 = (i * stepDepth + (x1 + hw)) / ts;
          const vT = (cy + yT - fStart.y) / ts, vB0 = (cy + yBot(x0) - fStart.y) / ts, vB1 = (cy + yBot(x1) - fStart.y) / ts;
          for (const sd of [1, -1] as const) {
            const z = sd * hd, n = sd > 0 ? nSideP : nSideN;
            const P = (lx: number, ly: number) => toWorld(lx, ly, z, cx, cy, cz);
            const [ax_, ay_, az_] = P(x0, yT), [bx_, by_, bz_] = P(x1, yT), [cx_, cy_, cz_] = P(x1, yBot(x1)), [dx_, dy_, dz_] = P(x0, yBot(x0));
            if (sd > 0) pushQuadUV(body, ax_,ay_,az_, bx_,by_,bz_, cx_,cy_,cz_, dx_,dy_,dz_, ...n, u0,vT, u1,vT, u1,vB1, u0,vB0);
            else        pushQuadUV(body, bx_,by_,bz_, ax_,ay_,az_, dx_,dy_,dz_, cx_,cy_,cz_, ...n, u1,vT, u0,vT, u0,vB0, u1,vB1);
            if (i === 0) {
              // The first step's strip in front of the trapezoid, below its riser.
              const uA = 0, vM = (cy - hh - fStart.y) / ts, vF = (cy + yBot(-hw) - fStart.y) / ts;
              const [ex, ey, ez] = P(-hw, -hh), [fx, fy, fz] = P(x0, -hh), [gx, gy, gz] = P(x0, yBot(x0)), [hx, hy, hz] = P(-hw, yBot(-hw));
              if (sd > 0) pushQuadUV(body, ex,ey,ez, fx,fy,fz, gx,gy,gz, hx,hy,hz, ...n, uA,vM, u0,vM, u0,vB0, uA,vF);
              else        pushQuadUV(body, fx,fy,fz, ex,ey,ez, hx,hy,hz, gx,gy,gz, ...n, u0,vM, uA,vM, uA,vF, u0,vB0);
            }
          }
        } else {
        // +Z right side trapezoid (top edge = step profile, bottom edge = stringer line)
        pushQuadUV(body,
          pTFR_x,pTFR_y,pTFR_z, pTBR_x,pTBR_y,pTBR_z, sBBR_x,sBBR_y,sBBR_z, sFBR_x,sFBR_y,sFBR_z,
          ...nSideP, uF,vTop, uB,vTop, uB,vBB, uF,vFB);
        // -Z left side trapezoid
        pushQuadUV(body,
          pTBL_x,pTBL_y,pTBL_z, pTFL_x,pTFL_y,pTFL_z, sFBL_x,sFBL_y,sFBL_z, sBBL_x,sBBL_y,sBBL_z,
          ...nSideN, uB,vTop, uF,vTop, uF,vFB, uB,vBB);
        }

        // Underside — slanted (diagonal) or flat at floor (closed)
        let nUnder: [number, number, number];
        if (undersideMode === "diagonal") {
          const L = Math.hypot(stepRise, stepDepth);
          nUnder = toWorldN(stepRise / L, -stepDepth / L, 0);   // perpendicular to the soffit, pointing down
        } else {
          nUnder = nBot;
        }
        const stepRun = undersideMode === "diagonal" ? Math.hypot(stepDepth, stepRise) : stepDepth;
        const uuF = (i * stepRun) / ts, uuB = ((i + 1) * stepRun) / ts, wUV = stair.width / ts;
        pushQuadUV(body,
          sFBL_x,sFBL_y,sFBL_z, sFBR_x,sFBR_y,sFBR_z, sBBR_x,sBBR_y,sBBR_z, sBBL_x,sBBL_y,sBBL_z,
          ...nUnder, uuF,0, uuF,wUV, uuB,wUV, uuB,0);

        // Back cap (+X) closes the top of the run (both modes)
        if (i === numSteps - 1 && R > 0) {
          // Rounded: the cap follows the tread's rounded side edges at the top, so it
          // closes their ends and doesn't stick out past a rounded landing edge.
          const cv = (ly: number, lz: number): CurveVert =>
            V(hw, ly, lz, cx, cy, cz, 1, 0, 0, [(lz + hd) / ts, (hh - ly) / ts], [NaN, NaN, NaN]);
          const ring: CurveVert[] = [cv(lyBB, -hd), cv(lyBB, hd)];
          for (let k = ROUND_SEG; k >= 0; k--) { const [up, o] = prof(k); ring.push(cv(hh - R + R * up, hd - R + R * o)); }
          for (let k = 0; k <= ROUND_SEG; k++) { const [up, o] = prof(k); ring.push(cv(hh - R + R * up, -(hd - R + R * o))); }
          const mid = cv((lyBB + hh) / 2, 0);
          for (let k = 0; k < ring.length; k++) pushTri(body, mid, ring[k], ring[(k + 1) % ring.length]);
        } else if (i === numSteps - 1) {
          pushQuad(body,
            pTBR_x,pTBR_y,pTBR_z, pTBL_x,pTBL_y,pTBL_z, sBBL_x,sBBL_y,sBBL_z, sBBR_x,sBBR_y,sBBR_z,
            ...nBack, ww, (hh - lyBB) / ts);
        }
        // Front cap (-X) — diagonal only: fills the sub-floor nose below the step-0 riser
        if (undersideMode === "diagonal" && i === 0) {
          const [fcTL_x, fcTL_y, fcTL_z] = toWorld(-hw, fStart.y - cy, -hd, cx, cy, cz);
          const [fcTR_x, fcTR_y, fcTR_z] = toWorld(-hw, fStart.y - cy,  hd, cx, cy, cz);
          pushQuad(body,
            fcTL_x,fcTL_y,fcTL_z, fcTR_x,fcTR_y,fcTR_z, sFBR_x,sFBR_y,sFBR_z, sFBL_x,sFBL_y,sFBL_z,
            ...nRiser, ww, (effThk - stepRise) / ts);
        }
      }

      // ── Riser face (-X) ─────────────────────────────────────────────────────
      // Per-step deterministic UV offset (riserUvJitter 0–1) so each riser shows
      // a different window of the texture instead of the identical crop.
      const j  = stair.riserUvJitter ?? 0;
      const oU = hash01(stair.id, flightIdx, i, 0) * j;
      const oV = hash01(stair.id, flightIdx, i, 1) * j;
      if (R > 0) {
        const [aX, aY, aZ] = toWorld(-hw, hh - R, -hd + R, cx, cy, cz), [bX, bY, bZ] = toWorld(-hw, hh - R, hd - R, cx, cy, cz);
        const [cX, cY, cZ] = toWorld(-hw, -hh, hd - R, cx, cy, cz),     [dX, dY, dZ] = toWorld(-hw, -hh, -hd + R, cx, cy, cz);
        const rr = R / riserTs;
        pushQuadUV(riser, aX,aY,aZ, bX,bY,bZ, cX,cY,cZ, dX,dY,dZ,
          ...nRiser, rr+oU,rr+oV, rWw-rr+oU,rr+oV, rWw-rr+oU,rWh+oV, rr+oU,rWh+oV);
      } else {
      pushQuadUV(riser,
        pTFL_x,pTFL_y,pTFL_z, pTFR_x,pTFR_y,pTFR_z, pBFR_x,pBFR_y,pBFR_z, pBFL_x,pBFL_y,pBFL_z,
        ...nRiser, oU,oV, rWw + oU,oV, rWw + oU,rWh + oV, oU,rWh + oV);
      }

      // ── Rounded edges and corners ───────────────────────────────────────────
      // Local axes: x up the run (front = -hw), y up, z across (sides at ±hd). Each
      // strip carries its own lightmap chart (along the edge × around the curve).
      if (R > 0) {
        const N = ROUND_SEG, last = i === numSteps - 1;
        const arc = (k: number) => R * profAngle(k);
        // Front (nosing) edge across the step: axis along z at (-hw + R, hh - R).
        {
          const id = body.charts++;
          for (let k = 0; k < N; k++) {
            const vt = (kk: number, z: number): CurveVert => {
              const [up, fr] = prof(kk);
              return V(-hw + R - R * fr, hh - R + R * up, z, cx, cy, cz, -fr, up, 0,
                [(z + hd) / ts, arc(kk) / ts], [z + hd, arc(kk), id]);
            };
            const a = vt(k, -hd + R), b = vt(k, hd - R), c = vt(k + 1, hd - R), d = vt(k + 1, -hd + R);
            pushTri(body, a, b, c); pushTri(body, a, c, d);
          }
        }
        for (const sd of [1, -1] as const) {
          // Tread side edge: axis along x at (y = hh - R, z = sd(hd - R)); line k runs from
          // the corner to where it meets the next riser's side edge (or the step's back).
          {
            const id = body.charts++;
            for (let k = 0; k < N; k++) {
              const vt = (kk: number, end: boolean): CurveVert => {
                const [up, sdC] = prof(kk);
                const x = end ? (last ? hw : hw + R - R * up) : -hw + R;
                return V(x, hh - R + R * up, sd * (hd - R + R * sdC), cx, cy, cz, 0, up, sd * sdC,
                  [(x + hw + i * stepDepth) / ts, arc(kk) / ts], [x + hw, arc(kk), id]);
              };
              const a = vt(k, false), b = vt(k, true), c = vt(k + 1, true), d = vt(k + 1, false);
              pushTri(body, a, b, c); pushTri(body, a, c, d);
            }
          }
          // Riser side edge: axis along y at (x = -hw + R, z = sd(hd - R)); line k starts
          // where it meets the step below's tread edge (the floor for the first step).
          {
            const id = body.charts++;
            for (let k = 0; k < N; k++) {
              const vt = (kk: number, top: boolean): CurveVert => {
                const [fr, sdC] = prof(kk);
                const y = top ? hh - R : (i === 0 ? -hh : -hh - R + R * fr);
                return V(-hw + R - R * fr, y, sd * (hd - R + R * sdC), cx, cy, cz, -fr, 0, sd * sdC,
                  [(cy + y - fStart.y) / ts, arc(kk) / ts], [y + hh + R, arc(kk), id]);
              };
              const a = vt(k, false), b = vt(k, true), c = vt(k + 1, true), d = vt(k + 1, false);
              pushTri(body, a, b, c); pushTri(body, a, c, d);
            }
          }
          // Corner: an eighth of a sphere joining the three edges. Point (a, b, c) with
          // a + b + c = N leans a parts up, b parts front, c parts to the side.
          {
            const pt = (a: number, b: number, c: number): CurveVert => {
              const l = Math.hypot(a, b, c), up = a / l, fr = b / l, sdC = c / l;
              const lx = -hw + R - R * fr, ly = hh - R + R * up, lz = sd * (hd - R + R * sdC);
              return V(lx, ly, lz, cx, cy, cz, -fr, up, sd * sdC, [(lx + lz) / ts, ly / ts], [NaN, NaN, NaN]);
            };
            for (let a = 0; a < N; a++) for (let b = 0; a + b < N; b++) {
              const c = N - a - b;
              pushTri(body, pt(a, b, c), pt(a + 1, b, c - 1), pt(a, b + 1, c - 1));
              if (c >= 2) pushTri(body, pt(a + 1, b, c - 1), pt(a + 1, b + 1, c - 2), pt(a, b + 1, c - 1));
            }
          }
          // A flight that starts on a landing: its body below the first step is square, so
          // close the bottom of the first riser's rounded side edge with a flat cap.
          if (i === 0 && flightIdx > 0) {
            const cp = (lx: number, lz: number): CurveVert =>
              V(lx, -hh, lz, cx, cy, cz, 0, 1, 0, [(lx + hw) / ts, (lz + hd) / ts], [NaN, NaN, NaN]);
            const corner = cp(-hw, sd * hd);
            for (let k = 0; k < N; k++) {
              const [f0, s0] = prof(k), [f1, s1] = prof(k + 1);
              pushTri(body, corner, cp(-hw + R - R * f0, sd * (hd - R + R * s0)), cp(-hw + R - R * f1, sd * (hd - R + R * s1)));
            }
          }
        }
      }
    }
    };  // end emitFlight

    // ── A landing with rounded top edges (edgeRadius) ───────────────────────
    // Landing k's frame: a = distance from the near edge (where flight k arrives and
    // flight k+1 leaves) toward the far edge, b = v across the stairwell. Rounded: the far
    // edge, both sides, and the stretches of the near edge no flight covers. Two rounded
    // edges meet in a miter (the vertical corners stay sharp, like the soffit's). A side
    // the arriving flight shares carries on that flight's rounded tread edge; where a
    // rounded edge stops against a square flight or the landing's square part, a small
    // flat cap closes it.
    const emitRoundedLanding = (l: LandingSpec, k: number): void => {
      const R = Rst, F = layout.frame, N = ROUND_SEG, EPS = 1e-6;
      const even = k % 2 === 0;
      const near = even ? l.uMin : l.uMax, sU = even ? 1 : -1;
      const D = l.uMax - l.uMin, top = l.topY, bot = l.bottomY, vMin = l.vMin, vMax = l.vMax;
      type V3 = [number, number, number];
      const W = (a: number, b: number, y: number): V3 => { const w = frameToWorld(F, near + sU * a, b, y); return [w.x, w.y, w.z]; };
      const WN = (na: number, nb: number, ny: number): V3 =>
        [sU * na * F.dir.x + nb * F.turnVec.x, ny, sU * na * F.dir.z + nb * F.turnVec.z];
      const NAN3: V3 = [NaN, NaN, NaN];
      const uOf = (a: number) => (near + sU * a - l.uMin) / landTs;
      // Flat-face vertices with the same texture mapping the square landing uses.
      const topV  = (a: number, b: number): CurveVert => ({ p: W(a, b, top), n: [0, 1, 0], uv: [uOf(a), (b - vMin) / landTs], ch: NAN3 });
      const sideV = (a: number, b: number, y: number, n: V3): CurveVert => ({ p: W(a, b, y), n, uv: [uOf(a), (top - y) / landTs], ch: NAN3 });
      const endV  = (a: number, b: number, y: number, n: V3): CurveVert => ({ p: W(a, b, y), n, uv: [(b - vMin) / landTs, (top - y) / landTs], ch: NAN3 });
      const quad = (A: CurveVert, B: CurveVert, C: CurveVert, Dd: CurveVert): void => { pushTri(landAcc, A, B, C); pushTri(landAcc, A, C, Dd); };

      // Where flights meet the near edge.
      const w2 = layout.width / 2;
      const spans: { s0: number; s1: number; arriving: boolean }[] = [{ s0: (k % 2) * layout.off - w2, s1: (k % 2) * layout.off + w2, arriving: true }];
      if (k + 1 < layout.flightsCount) spans.push({ s0: ((k + 1) % 2) * layout.off - w2, s1: ((k + 1) % 2) * layout.off + w2, arriving: false });
      spans.sort((p, q) => p.s0 - q.s0);
      const segs: [number, number][] = [];
      let c = vMin;
      for (const sp of spans) { if (sp.s0 > c + EPS) segs.push([c, Math.min(sp.s0, vMax)]); c = Math.max(c, sp.s1); }
      if (vMax > c + EPS) segs.push([c, vMax]);
      const spanAtMin = spans.find(sp => Math.abs(sp.s0 - vMin) < EPS);
      const spanAtMax = spans.find(sp => Math.abs(sp.s1 - vMax) < EPS);

      // One rounded edge: `fixed(out)` = its across coordinate on line q, `along(q, end)`
      // = where line q starts / ends; `axis` = the coordinate it runs along.
      const edge = (fixed: (out: number) => number, along: (q: number, end: boolean) => number,
                    axis: "a" | "b", na: number, nb: number): void => {
        const id = landAcc.charts++;
        const base = axis === "a" ? 0 : vMin;
        const vt = (q: number, end: boolean): CurveVert => {
          const [up, out] = prof(q), f = fixed(out), s = along(q, end), ar = R * profAngle(q);
          const [a, b] = axis === "a" ? [s, f] : [f, s];
          return { p: W(a, b, top - R + R * up), n: WN(na * out, nb * out, up), uv: [(s - base) / landTs, ar / landTs], ch: [s - base, ar, id] };
        };
        for (let q = 0; q < N; q++) quad(vt(q, false), vt(q, true), vt(q + 1, true), vt(q + 1, false));
      };
      // A flat cap over the wedge between a rounded edge's end and the square corner.
      // `at(out, up)` maps a profile point to (a, b) on the cap's plane.
      const cap = (corner: [number, number], at: (up: number, out: number) => [number, number], n: V3): void => {
        const cv = (a: number, b: number, y: number): CurveVert => ({ p: W(a, b, y), n, uv: [(a + b) / landTs, (top - y) / landTs], ch: NAN3 });
        const cc = cv(corner[0], corner[1], top);
        for (let q = 0; q < N; q++) {
          const [u0, o0] = prof(q), [u1, o1] = prof(q + 1);
          const p0 = at(u0, o0), p1 = at(u1, o1);
          pushTri(landAcc, cc, cv(p0[0], p0[1], top - R + R * u0), cv(p1[0], p1[1], top - R + R * u1));
        }
      };
      const out = (q: number) => prof(q)[1];

      // Far edge (a = D), mitered into both sides.
      edge(o => D - R + R * o, (q, end) => end ? vMax - R + R * out(q) : vMin + R - R * out(q), "b", 1, 0);
      // Sides. At the near end: flush with the arriving flight, a cap against the leaving
      // flight, or a miter into the rounded near edge.
      for (const [bEdge, sgn, sp] of [[vMin, -1, spanAtMin], [vMax, 1, spanAtMax]] as const) {
        edge(o => bEdge - sgn * (R - R * o), (q, end) => end ? D - R + R * out(q) : (sp ? 0 : R - R * out(q)), "a", 0, sgn);
        if (sp && !sp.arriving) cap([0, bEdge], (_up, o) => [0, bEdge - sgn * (R - R * o)], WN(1, 0, 0));
      }
      // Uncovered stretches of the near edge.
      for (const [s0, s1] of segs) {
        const atMin = Math.abs(s0 - vMin) < EPS, atMax = Math.abs(s1 - vMax) < EPS;
        edge(o => R - R * o, (q, end) => end ? (atMax ? vMax - R + R * out(q) : s1) : (atMin ? vMin + R - R * out(q) : s0), "b", -1, 0);
        if (!atMin) cap([0, s0], (_up, o) => [R - R * o, s0], WN(0, 1, 0));
        if (!atMax) cap([0, s1], (_up, o) => [R - R * o, s1], WN(0, -1, 0));
      }

      // Top: the middle, plus the near band where a flight covers the edge.
      quad(topV(R, vMin + R), topV(D - R, vMin + R), topV(D - R, vMax - R), topV(R, vMax - R));
      for (const sp of spans) {
        const b0 = Math.max(sp.s0, vMin + R), b1 = Math.min(sp.s1, vMax - R);
        if (b1 > b0 + EPS) quad(topV(0, b0), topV(R, b0), topV(R, b1), topV(0, b1));
      }
      // Far face and sides, up to where the rounding starts.
      const nFar = WN(1, 0, 0), nNear = WN(-1, 0, 0);
      quad(endV(D, vMin, bot, nFar), endV(D, vMax, bot, nFar), endV(D, vMax, top - R, nFar), endV(D, vMin, top - R, nFar));
      for (const [bEdge, sgn] of [[vMin, -1], [vMax, 1]] as const) {
        const n = WN(0, sgn, 0);
        quad(sideV(0, bEdge, bot, n), sideV(D, bEdge, bot, n), sideV(D, bEdge, top - R, n), sideV(0, bEdge, top - R, n));
      }
      // Near face: up to the rounding where uncovered (or where a side's rounding runs
      // past it), full height behind a flight.
      const nearPiece = (b0: number, b1: number, yTop: number): void => {
        if (b1 > b0 + EPS) quad(endV(0, b0, bot, nNear), endV(0, b1, bot, nNear), endV(0, b1, yTop, nNear), endV(0, b0, yTop, nNear));
      };
      for (const [s0, s1] of segs) nearPiece(s0, s1, top - R);
      for (const sp of spans) {
        const lo = sp === spanAtMin ? vMin + R : sp.s0, hi = sp === spanAtMax ? vMax - R : sp.s1;
        nearPiece(Math.max(sp.s0, vMin), Math.min(lo, vMax), top - R);
        nearPiece(Math.max(lo, vMin), Math.min(hi, vMax), top);
        nearPiece(Math.max(hi, vMin), Math.min(sp.s1, vMax), top - R);
      }
      // Underside (flat, as the square landing).
      const botV = (a: number, b: number): CurveVert => ({ p: W(a, b, bot), n: [0, -1, 0], uv: [uOf(a), (b - vMin) / landTs], ch: NAN3 });
      quad(botV(0, vMin), botV(0, vMax), botV(D, vMax), botV(D, vMin));
    };

    // ── One landing slab (Phase 29) ─────────────────────────────────────────
    // A box in the stairwell frame, emitted into the body accumulator so it
    // shares the tread material/overrides and stays part of the selectable
    // body mesh. Quad winding is corrected per-face because a "left" turn
    // mirrors the frame (turnVec = -right ⇒ determinant -1).
    const emitLanding = (l: LandingSpec, k: number): void => {
      if (Rst > 0) { emitRoundedLanding(l, k); return; }
      const F = layout.frame;
      const pt = (u: number, v: number, y: number): [number, number, number] => {
        const w = frameToWorld(F, u, v, y);
        return [w.x, w.y, w.z];
      };
      // Push a quad with the desired outward normal, swapping winding if the
      // frame mirroring flipped it. Rendered normal of pushQuad ∝ (c-a)×(b-a).
      const quadN = (
        a: [number, number, number], b: [number, number, number],
        c: [number, number, number], d: [number, number, number],
        n: [number, number, number], uScl: number, vScl: number,
      ): void => {
        const gx = (c[1]-a[1])*(b[2]-a[2]) - (c[2]-a[2])*(b[1]-a[1]);
        const gy = (c[2]-a[2])*(b[0]-a[0]) - (c[0]-a[0])*(b[2]-a[2]);
        const gz = (c[0]-a[0])*(b[1]-a[1]) - (c[1]-a[1])*(b[0]-a[0]);
        const flip = gx*n[0] + gy*n[1] + gz*n[2] < 0;
        if (flip) {
          // Reversed winding (a, d, c, b) with each corner keeping its own UV,
          // so mirrored frames don't transpose the U/V tiling axes.
          pushQuadUV(landAcc, ...a, ...d, ...c, ...b, ...n,
                     0, 0,  0, vScl,  uScl, vScl,  uScl, 0);
        } else {
          pushQuad(landAcc, ...a, ...b, ...c, ...d, ...n, uScl, vScl);
        }
      };

      const du = l.uMax - l.uMin, dv = l.vMax - l.vMin, dh = l.topY - l.bottomY;
      const T00 = pt(l.uMin, l.vMin, l.topY),    T10 = pt(l.uMax, l.vMin, l.topY);
      const T11 = pt(l.uMax, l.vMax, l.topY),    T01 = pt(l.uMin, l.vMax, l.topY);
      const B00 = pt(l.uMin, l.vMin, l.bottomY), B10 = pt(l.uMax, l.vMin, l.bottomY);
      const B11 = pt(l.uMax, l.vMax, l.bottomY), B01 = pt(l.uMin, l.vMax, l.bottomY);

      const dirN:  [number, number, number] = [F.dir.x, 0, F.dir.z];
      const dirNn: [number, number, number] = [-F.dir.x, 0, -F.dir.z];
      const tN:    [number, number, number] = [F.turnVec.x, 0, F.turnVec.z];
      const tNn:   [number, number, number] = [-F.turnVec.x, 0, -F.turnVec.z];

      quadN(T00, T10, T11, T01, [0, 1, 0],  du / landTs, dv / landTs);   // top (walking surface)
      quadN(B00, B01, B11, B10, [0, -1, 0], du / landTs, dv / landTs);   // underside
      quadN(T00, T10, B10, B00, tNn,  du / landTs, dh / landTs);         // side v = vMin
      quadN(T01, T11, B11, B01, tN,   du / landTs, dh / landTs);         // side v = vMax
      quadN(T00, T01, B01, B00, dirNn, dv / landTs, dh / landTs);        // side u = uMin
      quadN(T10, T11, B11, B10, dirN,  dv / landTs, dh / landTs);        // side u = uMax
    };

    // Emit every flight (upper flights downgrade "closed" to the diagonal
    // soffit — a closed column under flight k ≥ 1 would swallow the flight or
    // landing directly beneath it) and every landing.
    for (let k = 0; k < layout.flights.length; k++) {
      const effMode: StairUndersideMode =
        undersideMode === "closed" && k > 0 ? "diagonal" : undersideMode;
      useLevel(levelAt(layout.flights[k].start.y));
      emitFlight(layout.flights[k].start, layout.flights[k].end, effMode, k);
    }
    layout.landings.forEach((l, k) => { useLevel(levelAt(l.topY)); emitLanding(l, k); });

    const meshes: THREE.Mesh[] = [];

    // UV offset (Phase 10.8); riser falls back to body overrides when no separate riser material
    const rOffX = riserOvr?.offsetX ?? ovr?.offsetX ?? 0;
    const rOffY = riserOvr?.offsetY ?? ovr?.offsetY ?? 0;
    // Body / riser / landing meshes per floor level. A shared material is owned
    // (disposed) by the first mesh that uses it only, like the rails below.
    let ownsBody = !!ovr, ownsRiser = !!(riserMatId && riserOvr), ownsLand = !!(landMatId && landOvr);
    for (const [level, acc] of [...byLevel].sort((a, b) => a[0] - b[0])) {
      if (acc.body.vi > 0) {
        const bodyGeo = accumToGeo(acc.body);
        applyUVOffset(bodyGeo, ovr?.offsetX ?? 0, ovr?.offsetY ?? 0);
        const bodyMesh = new THREE.Mesh(bodyGeo, mat);
        bodyMesh.castShadow    = true;
        bodyMesh.receiveShadow = true;
        bodyMesh.userData = {
          editorId: stair.id, editorType: "stair", zoneId,
          selectable: true, floorLevel: level, _ownsMaterial: ownsBody,
        } satisfies MeshUserData;
        ownsBody = false;
        meshes.push(bodyMesh);
      }

      if (acc.riser.vi > 0) {
        const riserGeo = accumToGeo(acc.riser);
        applyUVOffset(riserGeo, rOffX, rOffY);
        const riserMesh = new THREE.Mesh(riserGeo, riserMat);
        riserMesh.castShadow    = true;
        riserMesh.receiveShadow = true;
        riserMesh.userData = {
          editorId: stair.id, editorType: "stair", zoneId,
          selectable: false, floorLevel: level, _ownsMaterial: ownsRiser,
        } satisfies MeshUserData;
        ownsRiser = false;
        meshes.push(riserMesh);
      }

      // Landing slabs get their own mesh so they can carry their own material.
      if (acc.land.vi > 0) {
        const landGeo = accumToGeo(acc.land);
        applyUVOffset(landGeo, landOvr?.offsetX ?? ovr?.offsetX ?? 0, landOvr?.offsetY ?? ovr?.offsetY ?? 0);
        const landMesh = new THREE.Mesh(landGeo, landMat);
        landMesh.castShadow    = true;
        landMesh.receiveShadow = true;
        landMesh.userData = {
          editorId: stair.id, editorType: "stair", zoneId,
          selectable: true, floorLevel: level, _ownsMaterial: ownsLand,
        } satisfies MeshUserData;
        ownsLand = false;
        meshes.push(landMesh);
      }
    }
    const splitCount = meshes.length;   // everything after this is tagged by its lowest point

    // ── Railings ─────────────────────────────────────────────────────────────
    // An open railing per side: a thin top rail following the slope, carried by
    // vertical balusters spaced up the run.
    const railBarriers: StairRailBarrier[] = [];
    if (stair.hasRailing) {
      const r           = stair.railing;
      const showTopRail = r?.topRail   ?? true;
      const showPosts   = r?.balusters ?? true;
      // Per-side baluster toggles; inner = the turn side (void side of a switchback).
      const postsInner  = r?.balustersInner ?? showPosts;
      const postsOuter  = r?.balustersOuter ?? showPosts;
      const handrailH   = r?.height        ?? 0.9;    // top rail height above the step nosings
      const railBarT    = r?.barThickness  ?? 0.1;    // top-rail cross-section
      const postT       = r?.postThickness ?? 0.06;   // baluster cross-section
      const stepEvery   = Math.max(1, Math.round(r?.stepInterval ?? 1));
      const sideInset   = r?.sideInset ?? 0.1;         // inward offset from the step's side edge
      const overhang    = r?.overhang  ?? 0.15;        // top-rail extension past the end posts, each end

      // Rail/post material — an authored material if set, else the built-in
      // metal grey. Overrides clone (owned); a plain authored material is the
      // shared cached instance (not owned); the built-in grey is owned.
      const railMatId = stair.railingMaterial;
      const railMatOvr = stair.railingMaterialOverrides;
      let railMat: THREE.Material;
      let railMatOwned: boolean;
      // COLOR mode needs no material id (getMaterialWithOverrides builds a flat color).
      if (railMatId || railMatOvr?.color) {
        railMat = railMatOvr
          ? await assetManager.getMaterialWithOverrides(railMatId ?? "", railMatOvr)
              .catch(() => assetManager.getDefaultMaterial(0x9aabb8))
          : await assetManager.getMaterial(railMatId!)
              .catch(() => assetManager.getDefaultMaterial(0x9aabb8));
        railMatOwned = !!railMatOvr;
      } else {
        railMat = new THREE.MeshStandardMaterial({ color: 0x9aabb8, roughness: 0.4, metalness: 0.4 });
        railMatOwned = true;
      }

      // Fake-round shading: side-face normals bent radially outward from the
      // bar's long axis, so square bars and posts light like cylinders while
      // the silhouette stays boxy (classic cheap-rail trick). Faces whose
      // normal points mostly along the axis — end caps, tip chamfers, miter
      // cuts — keep their flat shading so ends still read as cut.
      const roundNormals = (geo: THREE.BufferGeometry, axis: THREE.Vector3): void => {
        const pos = geo.attributes.position, nrm = geo.attributes.normal;
        const v = new THREE.Vector3(), n = new THREE.Vector3();
        for (let i = 0; i < pos.count; i++) {
          n.set(nrm.getX(i), nrm.getY(i), nrm.getZ(i));
          if (Math.abs(n.dot(axis)) > 0.5) continue;
          v.set(pos.getX(i), pos.getY(i), pos.getZ(i));
          v.addScaledVector(axis, -v.dot(axis));   // radial from the centerline
          if (v.lengthSq() < 1e-12) continue;
          v.normalize();
          nrm.setXYZ(i, v.x, v.y, v.z);
        }
        nrm.needsUpdate = true;
      };
      const X_AXIS = new THREE.Vector3(1, 0, 0);
      // Octagonal cross-section for all rail bars (across-flats = barThickness,
      // flat top face): with the radial normals the bars read as true cylinders
      // even up close, at a fraction of a real cylinder's cost.
      const SEC_R = (railBarT / 2) / Math.cos(Math.PI / 8);
      const SEC: [number, number][] = Array.from({ length: 8 }, (_, i) => {
        const a = Math.PI / 8 + i * (Math.PI / 4);
        return [SEC_R * Math.sin(a), SEC_R * Math.cos(a)];
      });
      // Rail bar UVs in meters, like the steps: u along the bar, v around it (arc
      // length), so a texture's grain runs along the rail. ConvexGeometry has no UVs
      // and is non-indexed, so each triangle is mapped on its own: faces across the
      // bar's axis (end caps, miter cuts) get a flat map, and a side triangle that
      // straddles the angle seam is unwrapped onto one side of it. The sides' map is
      // also the bar's lightmap unwrap (lmChart, one continuous strip, so baked light
      // runs smoothly around the bar); the ends are left to the flat lightmap layout.
      const railUVs = (geo: THREE.BufferGeometry, axis: THREE.Vector3, b1: THREE.Vector3, b2: THREE.Vector3): void => {
        const pos = geo.attributes.position, nrm = geo.attributes.normal;
        const uv = new Float32Array(pos.count * 2);
        const chart = new Float32Array(pos.count * 2).fill(NaN);
        const p = new THREE.Vector3(), n = new THREE.Vector3();
        for (let t = 0; t + 2 < pos.count; t += 3) {
          n.set(0, 0, 0);
          for (let k = 0; k < 3; k++) n.x += nrm.getX(t + k), n.y += nrm.getY(t + k), n.z += nrm.getZ(t + k);
          const cap = Math.abs(n.normalize().dot(axis)) > 0.5;
          const ang: number[] = [];
          for (let k = 0; k < 3; k++) {
            p.set(pos.getX(t + k), pos.getY(t + k), pos.getZ(t + k));
            const along = p.dot(axis), y = p.dot(b1), z = p.dot(b2);
            if (cap) { uv[(t + k) * 2] = y; uv[(t + k) * 2 + 1] = z; continue; }
            uv[(t + k) * 2] = along;
            ang.push(Math.atan2(z, y));
          }
          if (cap) continue;
          const wrap = Math.max(...ang) - Math.min(...ang) > Math.PI;
          for (let k = 0; k < 3; k++) {
            uv[(t + k) * 2 + 1] = (wrap && ang[k] < 0 ? ang[k] + 2 * Math.PI : ang[k]) * SEC_R;
            chart[(t + k) * 2] = uv[(t + k) * 2]!; chart[(t + k) * 2 + 1] = uv[(t + k) * 2 + 1]!;
          }
        }
        geo.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
        geo.setAttribute("lmChart", new THREE.BufferAttribute(chart, 2));
      };
      // Posts: 8-sided prisms (CylinderGeometry's side normals are already
      // smooth, so they shade round out of the box). Their 0..1 UVs become meters
      // with u along the post (like u along a rail bar), so grain runs up the post
      // and a texture has the same size on posts as on the bars.
      const postR = (postT / 2) / Math.cos(Math.PI / 8);
      const postGeo = (): THREE.BufferGeometry => {
        const geo = new THREE.CylinderGeometry(postR, postR, handrailH, 8);
        const uv = geo.attributes.uv, nrm = geo.attributes.normal;
        // The sides' meter UVs double as the post's lightmap unwrap (see railUVs); the
        // caps (normals straight up or down) are left to the flat layout.
        const chart = new Float32Array(uv.count * 2).fill(NaN);
        for (let i = 0; i < uv.count; i++) {
          uv.setXY(i, uv.getY(i) * handrailH, uv.getX(i) * 2 * Math.PI * postR);
          if (Math.abs(nrm.getY(i)) < 0.5) { chart[i * 2] = uv.getX(i); chart[i * 2 + 1] = uv.getY(i); }
        }
        geo.setAttribute("lmChart", new THREE.BufferAttribute(chart, 2));
        return geo;
      };

      let ownsMat = railMatOwned;
      const addRail = (
        geo: THREE.BufferGeometry,
        x: number, y: number, z: number,
        quat?: THREE.Quaternion,
      ): void => {
        const mesh = new THREE.Mesh(geo, railMat);
        mesh.position.set(x, y, z);
        if (quat) mesh.quaternion.copy(quat);
        mesh.castShadow = true;
        mesh.userData = {
          editorId: stair.id, editorType: "stair", zoneId,
          selectable: false, floorLevel: 0, _ownsMaterial: ownsMat,
        } satisfies MeshUserData;
        ownsMat = false;
        meshes.push(mesh);
      };

      // A thin barrier wall under one rail run (A→B along the walking/anchor
      // line), from the surface up to handrailH, so the character can't pass
      // through the rail. `quat`/`yAxis` come from the same slope basis the
      // visible rail uses; the wall is centered half a handrail height up
      // along yAxis. Built regardless of the topRail/baluster visual toggles.
      const railBarrierThk = Math.max(postT, railBarT);
      const addBarrier = (
        ax: number, ay: number, az: number,
        bx: number, by: number, bz: number,
        quat: THREE.Quaternion, yAxis: THREE.Vector3,
      ): void => {
        const len = Math.hypot(bx - ax, by - ay, bz - az);
        if (len < 1e-6) return;
        railBarriers.push({
          center: {
            x: (ax + bx) / 2 + yAxis.x * (handrailH / 2),
            y: (ay + by) / 2 + yAxis.y * (handrailH / 2),
            z: (az + bz) / 2 + yAxis.z * (handrailH / 2),
          },
          half: { x: len / 2, y: handrailH / 2, z: railBarrierThk / 2 },
          quat: { x: quat.x, y: quat.y, z: quat.z, w: quat.w },
        });
      };

      // Top-rail bar geometry along local X, spanning exactly ±len/2 (callers
      // bake any miter extension into len). Octagonal cross-section; a tapered
      // free end keeps its reach but chamfers all around (the tip section
      // shrinks toward the axis over the last `chamf` of length).
      const railBarGeo = (len: number, taperStart: boolean, taperEnd: boolean): THREE.BufferGeometry => {
        const c = 0.3 * railBarT;
        if (len < 3 * c) taperStart = taperEnd = false;
        const tipScale = Math.max(0.2, 1 - c / SEC_R);
        const pts: THREE.Vector3[] = [];
        const end = (x: number, taper: boolean, inward: 1 | -1): void => {
          for (const [oy, oz] of SEC) {
            if (taper) {
              pts.push(new THREE.Vector3(x, oy * tipScale, oz * tipScale));
              pts.push(new THREE.Vector3(x + inward * c, oy, oz));
            } else {
              pts.push(new THREE.Vector3(x, oy, oz));
            }
          }
        };
        end(-len / 2, taperStart, 1);
        end(len / 2, taperEnd, -1);
        const geo = new ConvexGeometry(pts);
        roundNormals(geo, X_AXIS);
        railUVs(geo, X_AXIS, new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1));
        return geo;
      };

      if (plain) {
        // ── Legacy single-flight railing (pre-Phase-29, unchanged) ──────────
        // Orthonormal basis aligned to the slope:
        //   xAxis → up the slope, zAxis → horizontal side, yAxis → perpendicular up.
        const xAxis = new THREE.Vector3(dx, heightDiff, dz).normalize();
        const zAxis = new THREE.Vector3(-Math.sin(angle), 0, Math.cos(angle));
        const yAxis = new THREE.Vector3().crossVectors(zAxis, xAxis).normalize();
        const slopeQuat = new THREE.Quaternion().setFromRotationMatrix(
          new THREE.Matrix4().makeBasis(xAxis, yAxis, zAxis),
        );

        for (let side = -1; side <= 1; side += 2) {
          // Local +Z is right of travel; the turn side (= inner) is right for
          // turn:"right", left otherwise.
          const sideIsInner = (side === 1) === ((stair.turn ?? "left") === "right");
          const sidePosts   = sideIsInner ? postsInner : postsOuter;
          const localZ = side * Math.max(postT / 2, hd - sideInset);   // inset from the step edge

          // Anchor on the centre of step i's tread (local x = 0), at the outer edge.
          const treadAnchor = (i: number): [number, number, number] => {
            const t  = (i + 0.5) / numSteps;
            const cx = stair.start.x + dx * t;
            const cy = stair.start.y + (i + 0.5) * stepRise;
            const cz = stair.start.z + dz * t;
            return toWorld1(0, hh, localZ, cx, cy, cz);
          };

          // Balusters: every Nth step, always including the top step for support.
          if (sidePosts) {
            const placePost = (i: number): void => {
              const [nx, ny, nz] = treadAnchor(i);
              addRail(postGeo(), nx, ny + handrailH / 2, nz);
            };
            for (let i = 0; i < numSteps; i += stepEvery) placePost(i);
            if ((numSteps - 1) % stepEvery !== 0) placePost(numSteps - 1);
          }

          // Top rail — spans first→last tread anchor + a symmetric overhang each end,
          // raised by handrailH. Grows about the fixed midpoint, so the end posts don't move.
          if (showTopRail && numSteps >= 2) {
            const [ax, ay, az] = treadAnchor(0);
            const [bx, by, bz] = treadAnchor(numSteps - 1);
            const len = Math.hypot(bx - ax, by - ay, bz - az) + 2 * overhang;
            addRail(
              railBarGeo(len, true, true),
              (ax + bx) / 2, (ay + by) / 2 + handrailH, (az + bz) / 2, slopeQuat,
            );
          }

          // Collision barrier along the run (visual toggles don't affect it).
          if (numSteps >= 2) {
            const [ax, ay, az] = treadAnchor(0);
            const [bx, by, bz] = treadAnchor(numSteps - 1);
            const dl = Math.hypot(bx - ax, by - ay, bz - az) || 1;
            const ex = ((bx - ax) / dl) * overhang, ey = ((by - ay) / dl) * overhang, ez = ((bz - az) / dl) * overhang;
            addBarrier(ax - ex, ay - ey, az - ez, bx + ex, by + ey, bz + ez, slopeQuat, yAxis);
          }
        }
      } else {
        // ── Path railing (Phase 29): continuous polylines over flights and
        // landings — sloped runs, level landing runs, corner posts. Path
        // vertices sit at walking-surface height; rails render `handrailH`
        // above, posts rise from the vertex. Interior corners are mitered on
        // the bisector plane shared by both bars (no stubs); free path ends
        // get the chamfered tip.
        const rl = computeRailPaths(stair, layout);

        for (const { position: p, side } of rl.posts) {
          if (!(side === "inner" ? postsInner : postsOuter)) continue;
          addRail(postGeo(), p.x, p.y + handrailH / 2, p.z);
        }

        // One rail bar between two lifted path vertices, built in world space
        // around the segment midpoint (mesh gets no rotation). End kinds:
        //   free  — chamfered tip (both tip corners clipped 45°)
        //   miter — bisector-plane cut shared with the adjacent bar; only used
        //           when the sections actually match on that plane (planar bends)
        //   run   — level bar runs straight through a 3D corner: extend railH
        //           past the vertex, square end (its own clean piece)
        //   butt  — sloped bar dies into the through-running level bar: vertical
        //           cut flush with that bar's side face (railH back, horizontally)
        type BarEnd =
          | { kind: "free" }
          | { kind: "miter"; adj: THREE.Vector3 }
          | { kind: "run" }
          | { kind: "butt" };
        const chamf = 0.3 * railBarT;
        const railH = railBarT / 2;
        const railBar = (
          a: THREE.Vector3, b: THREE.Vector3,
          xAxis: THREE.Vector3, yAxis: THREE.Vector3, zAxis: THREE.Vector3,
          endA: BarEnd, endB: BarEnd,
        ): THREE.BufferGeometry => {
          const mid = new THREE.Vector3().addVectors(a, b).multiplyScalar(0.5);
          const len = a.distanceTo(b);
          const pts: THREE.Vector3[] = [];
          // Point at `v` offset dx along the bar and (oy, oz) across it.
          const at = (v: THREE.Vector3, dx: number, oy: number, oz: number): THREE.Vector3 =>
            new THREE.Vector3().copy(v)
              .addScaledVector(xAxis, dx)
              .addScaledVector(yAxis, oy)
              .addScaledVector(zAxis, oz)
              .sub(mid);
          const addEnd = (v: THREE.Vector3, end: BarEnd, inward: 1 | -1): void => {
            if (end.kind === "miter") {
              const n = new THREE.Vector3().addVectors(xAxis, end.adj);
              const nd = n.lengthSq() > 1e-8 ? n.normalize().dot(xAxis) : 0;
              if (Math.abs(nd) > 1e-4) {
                // Long edges v+o+t·x̂ cut by the plane through v with normal n.
                for (const [oy, oz] of SEC) {
                  const o = new THREE.Vector3().addScaledVector(yAxis, oy).addScaledVector(zAxis, oz);
                  pts.push(at(v, -n.dot(o) / nd, oy, oz));
                }
                return;
              }
              // degenerate 180° bend → square cut below
            } else if (end.kind === "butt") {
              const H  = new THREE.Vector3(xAxis.x, 0, xAxis.z);
              const hx = H.length();
              if (hx > 1e-6) {
                H.divideScalar(hx);
                // Vertical plane through v + inward·railH·Ĥ with normal Ĥ.
                for (const [oy, oz] of SEC) {
                  const o = new THREE.Vector3().addScaledVector(yAxis, oy).addScaledVector(zAxis, oz);
                  pts.push(at(v, (inward * railH - o.dot(H)) / xAxis.dot(H), oy, oz));
                }
                return;
              }
            }
            const tip = end.kind === "free" && len >= 3 * chamf;   // square when too short
            const dx0 = end.kind === "run" ? -inward * railH : 0;
            const tipScale = Math.max(0.2, 1 - chamf / SEC_R);
            for (const [oy, oz] of SEC) {
              if (tip) {
                pts.push(at(v, 0, oy * tipScale, oz * tipScale));   // shrunk end face
                pts.push(at(v, inward * chamf, oy, oz));            // full-section shoulder
              } else {
                pts.push(at(v, dx0, oy, oz));
              }
            }
          };
          addEnd(a, endA, 1);
          addEnd(b, endB, -1);
          const geo = new ConvexGeometry(pts);
          roundNormals(geo, xAxis);
          railUVs(geo, xAxis, yAxis, zAxis);
          return geo;
        };

        // A corner is mitered only when the two bars' sections line up on the
        // bisector plane: both level (plan bend) or same horizontal heading
        // (slope→level bend in a vertical plane). At 3D corners (heading turns
        // while sloped — the void crossings) the pieces separate instead: the
        // level bar runs through, the sloped bar butts into its side.
        const EPS = 1e-6;
        const planarBend = (d1: THREE.Vector3, d2: THREE.Vector3): boolean => {
          if (Math.abs(d1.y) < EPS && Math.abs(d2.y) < EPS) return true;
          const cross = d1.x * d2.z - d1.z * d2.x;
          const dot   = d1.x * d2.x + d1.z * d2.z;
          return Math.abs(cross) < EPS && dot > 0;
        };

        for (const { points: path, endJoin } of rl.paths) {
          // Non-degenerate segments with unit directions, for miter adjacency.
          const segs: { a: THREE.Vector3; b: THREE.Vector3; dir: THREE.Vector3 }[] = [];
          for (let i = 0; i + 1 < path.length; i++) {
            const d = new THREE.Vector3(
              path[i + 1].x - path[i].x, path[i + 1].y - path[i].y, path[i + 1].z - path[i].z);
            if (d.lengthSq() < 1e-12) continue;
            segs.push({
              a: new THREE.Vector3(path[i].x, path[i].y, path[i].z),
              b: new THREE.Vector3(path[i + 1].x, path[i + 1].y, path[i + 1].z),
              dir: d.normalize(),
            });
          }
          for (let i = 0; i < segs.length; i++) {
            const { a, b, dir } = segs[i];
            const xAxis = dir;
            const zAxis = new THREE.Vector3(-dir.z, 0, dir.x).normalize();   // horizontal side
            const yAxis = new THREE.Vector3().crossVectors(zAxis, xAxis).normalize();
            const quat = new THREE.Quaternion().setFromRotationMatrix(
              new THREE.Matrix4().makeBasis(xAxis, yAxis, zAxis),
            );
            if (showTopRail) {
              const endOf = (adjIdx: number): BarEnd => {
                if (adjIdx === segs.length && endJoin) return { kind: endJoin };   // meets another rail
                if (adjIdx < 0 || adjIdx >= segs.length) return { kind: "free" };
                const adj = segs[adjIdx].dir;
                if (planarBend(dir, adj)) return { kind: "miter", adj };
                return Math.abs(dir.y) < EPS ? { kind: "run" } : { kind: "butt" };
              };
              const up = new THREE.Vector3(0, handrailH, 0);
              const geo = railBar(
                new THREE.Vector3().copy(a).add(up), new THREE.Vector3().copy(b).add(up),
                xAxis, yAxis, zAxis, endOf(i - 1), endOf(i + 1),
              );
              addRail(geo, (a.x + b.x) / 2, (a.y + b.y) / 2 + handrailH, (a.z + b.z) / 2);
            }
            addBarrier(a.x, a.y, a.z, b.x, b.y, b.z, quat, yAxis);
          }
        }
      }
    }

    // ── Climb-ramp wireframes ────────────────────────────────────────────────
    // Editor-only visualization of the invisible climb-ramp colliders (cyan).
    // Never renders in preview/play (`editorOnly`).
    for (const rmp of computeStairRamps(layout)) {
      const seg = new THREE.Vector3(rmp.b.x - rmp.a.x, rmp.b.y - rmp.a.y, rmp.b.z - rmp.a.z);
      const len = seg.length();
      if (len < 1e-6) continue;
      const x = seg.divideScalar(len);
      const z = new THREE.Vector3(-x.z, 0, x.x).normalize();
      const y = new THREE.Vector3().crossVectors(z, x);
      const boxGeo   = new THREE.BoxGeometry(len, STAIR_RAMP_THICK, stair.width);
      const edgesGeo = new THREE.EdgesGeometry(boxGeo);
      boxGeo.dispose();
      const wire = new THREE.LineSegments(
        edgesGeo,
        new THREE.LineBasicMaterial({ color: 0x00ffcc, depthTest: false, transparent: true, opacity: 0.7 }),
      );
      const off = STAIR_RAMP_LIFT - STAIR_RAMP_THICK / 2;
      wire.position.set(
        (rmp.a.x + rmp.b.x) / 2 + y.x * off,
        (rmp.a.y + rmp.b.y) / 2 + y.y * off,
        (rmp.a.z + rmp.b.z) / 2 + y.z * off,
      );
      wire.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, z));
      wire.userData = {
        editorId: stair.id, editorType: "stair", zoneId,
        selectable: false, floorLevel: 0, _ownsMaterial: true, editorOnly: true,
      } satisfies MeshUserData;
      meshes.push(wire as unknown as THREE.Mesh);
    }

    // ── CSG cutter wireframe ─────────────────────────────────────────────────
    if (stair.csgCutter) {
      const { offset, width, depth, height } = stair.csgCutter;
      const wx = stair.end.x + offset.x;
      const wy = stair.end.y + offset.y;
      const wz = stair.end.z + offset.z;

      const boxGeo   = new THREE.BoxGeometry(width, height, depth);
      const edgesGeo = new THREE.EdgesGeometry(boxGeo);
      boxGeo.dispose();
      const wireframe = new THREE.LineSegments(
        edgesGeo,
        new THREE.LineBasicMaterial({ color: 0xffdd00, depthTest: false, transparent: true, opacity: 0.8 }),
      );
      wireframe.position.set(wx, wy, wz);
      const DEG2RAD = Math.PI / 180;
      wireframe.rotation.set(
        (stair.csgCutter.rotation?.x ?? 0) * DEG2RAD,
        (stair.csgCutter.rotation?.y ?? 0) * DEG2RAD,
        (stair.csgCutter.rotation?.z ?? 0) * DEG2RAD,
      );
      wireframe.userData = {
        editorId: stair.id, editorType: "stair", zoneId,
        selectable: false, floorLevel: 0, _ownsMaterial: true, editorOnly: true,
      } satisfies MeshUserData;
      meshes.push(wireframe as unknown as THREE.Mesh);
    }

    // Rails and editor wireframes: the floor of their lowest point.
    const box = new THREE.Box3();
    for (const m of meshes.slice(splitCount)) {
      m.updateMatrixWorld(true);
      m.userData.floorLevel = levelAt(box.setFromObject(m).min.y);
    }

    const colliders = ColliderBuilder.registerStairSteps(stair);
    if (railBarriers.length) colliders.push(...ColliderBuilder.registerStairRailings(railBarriers));
    return { meshes, colliders };
  }
}
