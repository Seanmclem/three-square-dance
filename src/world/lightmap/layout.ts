import * as THREE from "three";

// Baked lighting (Phase 90 C1): the lightmap layout. Pure functions, shared by the
// baker (editor) and the loader (editor + runtime), so a surface lands in the same
// spot of the lightmap every time it is built.
//
// A mesh's faces are grouped into flat patches (same facing, same plane). Each patch
// is laid flat at the bake's texels per meter and the patches are packed into one
// rectangle per mesh; the bake packs those rectangles into the scene's image and
// records where each one went, keyed by the mesh's fingerprint.
//
// Everything here depends only on the patches (plane, extent, area), never on the
// order of the triangles or how a face was split into them: rebuilding the same wall
// can produce the same surface in a different triangle order.
//
// Thin and round parts: a long, thin patch is turned to lie along its length and
// stretched to at least a few texels across, so it never slips between texel centers
// (the zebra stripes on a slanted rail facet). A mesh can also bring its own
// continuous unwraps in an `lmChart` attribute (the stair rails and posts do: along the
// bar by around it; so do rounded step edges, one numbered chart per edge), so light
// runs smoothly around a round part instead of one flat value per facet.

/** Empty texels around every patch, so filtering never reads a neighbor's light. */
export const LIGHTMAP_PAD = 2;
const MIN_TEXELS   = 3;    // a flat patch is at least this many texels across...
const MAX_STRETCH  = 8;    // ...but at most this many times the bake's density
const CHART_ALONG  = 2;    // a chart's density along its length, × the bake's
const CHART_AROUND = 16;   // texels around a chart

/** World-space triangle corners, 9 floats per triangle, in draw order (index order for
 *  indexed geometry). The same order `geometry.toNonIndexed()` produces. */
export function worldTriangles(mesh: THREE.Mesh): Float32Array {
  const geo = mesh.geometry;
  const pos = geo.getAttribute("position");
  const index = geo.getIndex();
  const count = index ? index.count : pos.count;
  const out = new Float32Array(count * 3);
  const v = new THREE.Vector3();
  mesh.updateWorldMatrix(true, false);
  for (let i = 0; i < count; i++) {
    const vi = index ? index.getX(i) : i;
    v.fromBufferAttribute(pos, vi).applyMatrix4(mesh.matrixWorld);
    out[i * 3] = v.x; out[i * 3 + 1] = v.y; out[i * 3 + 2] = v.z;
  }
  return out;
}

interface Patch {
  key:   string;
  chart: boolean;        // laid out from the mesh's own lmChart, not projected on a plane
  u:     THREE.Vector3;
  v:     THREE.Vector3;
  rot:   number;         // degrees the axes were turned to follow the patch's length
  flip:  boolean;        // chart only: mirrored, so its triangles would face away in the bake
  minU: number; maxU: number; minV: number; maxV: number;
  area: number;
  m:    number[];        // area moments in the default axes: x, y, xx, xy, yy
}

/** A mesh's faces in lightmap patches (sorted by key) and which patch each triangle is in. */
export interface MeshPatches {
  patches:     Patch[];
  patchOf:     Int32Array;
  fingerprint: string;   // changes when any patch moves, grows, shrinks or gains a hole
}

/** The mesh's own lightmap unwrap: its `lmChart` attribute (meters, before the mesh's
 *  scale; an optional third component numbers separate charts, default 0), as 3 floats
 *  per triangle corner (u, v, chart) in `worldTriangles` order; NaN corners mean "lay
 *  this face out flat". Undefined when the mesh has none. */
export function meshChart(mesh: THREE.Mesh): Float32Array | undefined {
  const geo = mesh.geometry;
  const attr = geo.getAttribute("lmChart");
  if (!attr) return undefined;
  const index = geo.getIndex();
  const count = index ? index.count : attr.count;
  const out = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const vi = index ? index.getX(i) : i;
    out[i * 3] = attr.getX(vi); out[i * 3 + 1] = attr.getY(vi);
    out[i * 3 + 2] = attr.itemSize >= 3 ? attr.getZ(vi) : 0;
  }
  return out;
}

export function meshPatches(tri: Float32Array, chart?: Float32Array): MeshPatches {
  const triCount = tri.length / 9;
  const keyOf: string[] = new Array(triCount);
  const byKey = new Map<string, Patch>();
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const n = new THREE.Vector3(), e = new THREE.Vector3();
  const UP = new THREE.Vector3(0, 1, 0);
  const newPatch = (key: string, chartPatch: boolean, u: THREE.Vector3, v: THREE.Vector3): Patch =>
    ({ key, chart: chartPatch, u, v, rot: 0, flip: false, minU: Infinity, maxU: -Infinity, minV: Infinity, maxV: -Infinity, area: 0, m: [0, 0, 0, 0, 0] });
  const inChart = (t: number): boolean => {
    if (!chart) return false;
    for (let k = 0; k < 9; k++) if (!Number.isFinite(chart[t * 9 + k]!)) return false;
    return true;
  };

  // Pass 1: group the triangles, and sum each flat patch's area moments.
  for (let t = 0; t < triCount; t++) {
    const o = t * 9;
    a.fromArray(tri, o); b.fromArray(tri, o + 3); c.fromArray(tri, o + 6);
    n.subVectors(b, a).cross(e.subVectors(c, a));   // (b-a) x (c-a): faces the CCW side
    const len = n.length();
    if (inChart(t)) {
      const ch = chart!, o3 = t * 9;
      const key = `${CHART}:${Math.round(ch[o3 + 2]!)}`;
      keyOf[t] = key;
      let p = byKey.get(key);
      if (!p) { p = newPatch(key, true, new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0)); byKey.set(key, p); }
      if (Number.isFinite(len)) p.area += len / 2;
      // Signed area in the chart, summed in m[0]: negative means mirrored.
      p.m[0]! += (ch[o3 + 3]! - ch[o3]!) * (ch[o3 + 7]! - ch[o3 + 1]!) - (ch[o3 + 6]! - ch[o3]!) * (ch[o3 + 4]! - ch[o3 + 1]!);
      for (let k = 0; k < 3; k++) {
        const pu = ch[o3 + k * 3]!, pv = ch[o3 + k * 3 + 1]!;
        p.minU = Math.min(p.minU, pu); p.maxU = Math.max(p.maxU, pu);
        p.minV = Math.min(p.minV, pv); p.maxV = Math.max(p.maxV, pv);
      }
      continue;
    }
    let key: string, nq: THREE.Vector3;
    // Zero-area or non-finite (CSG leftovers draw nothing): parked in one tiny patch,
    // kept out of the fingerprint.
    if (!(len >= 1e-10) || !Number.isFinite(len)) { key = DEGENERATE; nq = UP; }
    else {
      n.divideScalar(len);
      const qx = Math.round(n.x * 20), qy = Math.round(n.y * 20), qz = Math.round(n.z * 20);
      nq = new THREE.Vector3(qx, qy, qz).normalize();   // the patch's facing, rounded: same every build
      // The plane's offset from the true facing and the triangle's center: the same for
      // every triangle of a slanted face (the rounded facing times a corner is not).
      const off = (n.x * (a.x + b.x + c.x) + n.y * (a.y + b.y + c.y) + n.z * (a.z + b.z + c.z)) / 3;
      key = `${qx},${qy},${qz},${Math.round(off * 50)}`;
    }
    keyOf[t] = key;
    let p = byKey.get(key);
    if (!p) {
      const u = Math.abs(nq.y) < 0.99 ? new THREE.Vector3().crossVectors(UP, nq).normalize() : new THREE.Vector3(1, 0, 0);
      p = newPatch(key, false, u, new THREE.Vector3().crossVectors(nq, u));
      byKey.set(key, p);
    }
    if (key === DEGENERATE) continue;
    const A = len / 2;
    p.area += A;
    // Second moments of the triangle's area (exact, so they don't depend on how a
    // face was split into triangles).
    const x0 = a.dot(p.u), x1 = b.dot(p.u), x2 = c.dot(p.u);
    const y0 = a.dot(p.v), y1 = b.dot(p.v), y2 = c.dot(p.v);
    const sx = x0 + x1 + x2, sy = y0 + y1 + y2;
    p.m[0]! += A * sx / 3;
    p.m[1]! += A * sy / 3;
    p.m[2]! += A / 12 * (x0 * x0 + x1 * x1 + x2 * x2 + sx * sx);
    p.m[3]! += A / 12 * (x0 * y0 + x1 * y1 + x2 * y2 + sx * sy);
    p.m[4]! += A / 12 * (y0 * y0 + y1 * y1 + y2 * y2 + sy * sy);
  }

  // Turn each long, thin patch to lie along its length, so a slanted strip (a rail's
  // facet, a rounded edge) runs along the texel rows instead of slipping between
  // texel centers. Rounded to whole degrees so the same patch turns the same way
  // every build; patches without a clear long direction keep the default axes.
  for (const p of byKey.values()) {
    if (p.chart) { p.flip = p.m[0]! < 0; continue; }
    if (p.key === DEGENERATE || !(p.area > 0)) continue;
    const mx = p.m[0]! / p.area, my = p.m[1]! / p.area;
    const cxx = p.m[2]! / p.area - mx * mx, cxy = p.m[3]! / p.area - mx * my, cyy = p.m[4]! / p.area - my * my;
    const mid = (cxx + cyy) / 2, rad = Math.hypot((cxx - cyy) / 2, cxy);
    const l1 = mid + rad, l2 = mid - rad;
    if (!(l1 > 0) || l1 < 4 * Math.max(l2, 0)) continue;   // less than 2:1 long
    let deg = Math.round(THREE.MathUtils.radToDeg(0.5 * Math.atan2(2 * cxy, cxx - cyy)));
    if (deg <= -90) deg += 180;
    if (deg === 0) continue;
    const r = THREE.MathUtils.degToRad(deg);
    const nrm = new THREE.Vector3().crossVectors(p.u, p.v);
    const u = p.u.clone().multiplyScalar(Math.cos(r)).addScaledVector(p.v, Math.sin(r)).normalize();
    p.u = u; p.v = new THREE.Vector3().crossVectors(nrm, u); p.rot = deg;
  }

  // Pass 2: each flat patch's extent along its final axes.
  for (let t = 0; t < triCount; t++) {
    const p = byKey.get(keyOf[t]!)!;
    if (p.chart || p.key === DEGENERATE) continue;
    for (let k = 0; k < 3; k++) {
      a.fromArray(tri, t * 9 + k * 3);
      const pu = a.dot(p.u), pv = a.dot(p.v);
      p.minU = Math.min(p.minU, pu); p.maxU = Math.max(p.maxU, pu);
      p.minV = Math.min(p.minV, pv); p.maxV = Math.max(p.maxV, pv);
    }
  }

  const degenerate = byKey.get(DEGENERATE);
  if (degenerate) { degenerate.minU = degenerate.maxU = degenerate.minV = degenerate.maxV = 0; }
  const patches = [...byKey.values()].sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  const index = new Map(patches.map((p, i) => [p.key, i]));
  const patchOf = new Int32Array(triCount);
  for (let t = 0; t < triCount; t++) patchOf[t] = index.get(keyOf[t]!)!;

  const mm = (x: number) => Math.round(x * 1000);
  const desc = LAYOUT_VERSION + patches.filter(p => p !== degenerate)
    .map(p => `${p.key}@${p.rot}${p.flip ? "f" : ""}:${mm(p.minU)},${mm(p.maxU)},${mm(p.minV)},${mm(p.maxV)},${Math.round(p.area * 1e4)}`).join(";");
  return { patches, patchOf, fingerprint: hashString(desc) };
}

function hashString(s: string): string {
  let h1 = 0x811c9dc5, h2 = 0x9747b28c;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ ch, 0x5bd1e995);
    h2 ^= h2 >>> 15;
  }
  return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
}

const DEGENERATE = "degenerate";
const CHART = "chart";
/** Bumped when the layout rules change, so an older bake reads as out of date instead
 *  of landing in the wrong texels. v2: patches follow their length, thin ones stretch,
 *  lmChart unwraps, a slanted face's triangles share one patch. v3: several numbered
 *  charts per mesh. */
const LAYOUT_VERSION = "v3|";

export interface Box { w: number; h: number }

/** Deterministic shelf packing: tallest first, rows left to right. Returns each box's
 *  corner (same order as `boxes`) and the packed size. */
export function shelfPack(boxes: Box[]): { w: number; h: number; x: number[]; y: number[] } {
  const order = boxes.map((_, i) => i).sort((a, b) =>
    boxes[b]!.h - boxes[a]!.h || boxes[b]!.w - boxes[a]!.w || a - b);
  let area = 0, maxW = 0;
  for (const b of boxes) { area += b.w * b.h; maxW = Math.max(maxW, b.w); }
  const rowW = Math.max(maxW, Math.ceil(Math.sqrt(area * 1.15)));
  const x = new Array<number>(boxes.length).fill(0);
  const y = new Array<number>(boxes.length).fill(0);
  let cx = 0, cy = 0, rowH = 0, usedW = 0;
  for (const i of order) {
    const b = boxes[i]!;
    if (cx + b.w > rowW) { cy += rowH; cx = 0; rowH = 0; }
    x[i] = cx; y[i] = cy;
    cx += b.w; rowH = Math.max(rowH, b.h); usedW = Math.max(usedW, cx);
  }
  return { w: usedW, h: cy + rowH, x, y };
}

/** Texels per meter for each patch, across u and v. Flat patches use the bake's
 *  density but stretch to at least MIN_TEXELS across (up to MAX_STRETCH times), so a
 *  thin face always covers texel centers. A chart runs CHART_ALONG times denser along
 *  its length and CHART_AROUND texels around it (2 to 6 times the density). */
function patchScales(p: Patch, tpm: number): [number, number] {
  const eu = p.maxU - p.minU, ev = p.maxV - p.minV;
  if (p.chart) return [CHART_ALONG * tpm, THREE.MathUtils.clamp(CHART_AROUND / ev, 2 * tpm, 6 * tpm)];
  const stretch = (ext: number) => ext > 0 ? Math.min(Math.max(tpm, MIN_TEXELS / ext), MAX_STRETCH * tpm) : tpm;
  return [stretch(eu), stretch(ev)];
}

/**
 * Lay a mesh flat: each patch projected onto its plane (or placed by its chart) at
 * its texels per meter with LIGHTMAP_PAD around it, the patches packed into one
 * rectangle. `local` holds 2 floats per corner (texels from the rectangle's corner),
 * matching `tri`; `texelArea` holds each triangle's surface area per texel (m²).
 * Flat patches keep their triangles counter-clockwise.
 */
export function unwrapMesh(tri: Float32Array, mp: MeshPatches, tpm: number, chart?: Float32Array): { w: number; h: number; local: Float32Array; texelArea: Float32Array } {
  const scales = mp.patches.map(p => patchScales(p, tpm));
  const boxes = mp.patches.map((p, i) => ({
    w: Math.ceil((p.maxU - p.minU) * scales[i]![0]) + 2 * LIGHTMAP_PAD + 1,
    h: Math.ceil((p.maxV - p.minV) * scales[i]![1]) + 2 * LIGHTMAP_PAD + 1,
  }));
  const pack = shelfPack(boxes);
  const triCount = tri.length / 9;
  const local = new Float32Array(triCount * 6);
  const texelArea = new Float32Array(triCount);
  const q = new THREE.Vector3();
  for (let t = 0; t < triCount; t++) {
    const pi = mp.patchOf[t]!;
    const p = mp.patches[pi]!;
    const [su, sv] = scales[pi]!;
    texelArea[t] = 1 / (su * sv);
    if (p.key === DEGENERATE) {
      for (let k = 0; k < 6; k += 2) { local[t * 6 + k] = pack.x[pi]! + LIGHTMAP_PAD; local[t * 6 + k + 1] = pack.y[pi]! + LIGHTMAP_PAD; }
      continue;
    }
    for (let k = 0; k < 3; k++) {
      let pu: number, pv: number;
      // A mirrored chart is read right to left, so its triangles face forward in the bake.
      if (p.chart) { pu = chart![t * 9 + k * 3]!; pv = chart![t * 9 + k * 3 + 1]!; if (p.flip) pu = p.minU + p.maxU - pu; }
      else { q.fromArray(tri, t * 9 + k * 3); pu = q.dot(p.u); pv = q.dot(p.v); }
      local[t * 6 + k * 2]     = pack.x[pi]! + LIGHTMAP_PAD + (pu - p.minU) * su;
      local[t * 6 + k * 2 + 1] = pack.y[pi]! + LIGHTMAP_PAD + (pv - p.minV) * sv;
    }
  }
  return { w: pack.w, h: pack.h, local, texelArea };
}
