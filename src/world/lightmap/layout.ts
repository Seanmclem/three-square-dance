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

/** Empty texels around every patch, so filtering never reads a neighbor's light. */
export const LIGHTMAP_PAD = 2;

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
  key:  string;
  u:    THREE.Vector3;
  v:    THREE.Vector3;
  minU: number; maxU: number; minV: number; maxV: number;
  area: number;
}

/** A mesh's flat patches (sorted by plane) and which patch each triangle is in. */
export interface MeshPatches {
  patches:     Patch[];
  patchOf:     Int32Array;
  fingerprint: string;   // changes when any patch moves, grows, shrinks or gains a hole
}

export function meshPatches(tri: Float32Array): MeshPatches {
  const triCount = tri.length / 9;
  const keyOf: string[] = new Array(triCount);
  const byKey = new Map<string, Patch>();
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const n = new THREE.Vector3(), e = new THREE.Vector3();
  const UP = new THREE.Vector3(0, 1, 0);

  for (let t = 0; t < triCount; t++) {
    const o = t * 9;
    a.fromArray(tri, o); b.fromArray(tri, o + 3); c.fromArray(tri, o + 6);
    n.subVectors(b, a).cross(e.subVectors(c, a));   // (b-a) x (c-a): faces the CCW side
    const len = n.length();
    let key: string, nq: THREE.Vector3;
    // Zero-area or non-finite (CSG leftovers draw nothing): parked in one tiny patch,
    // kept out of the fingerprint.
    if (!(len >= 1e-10) || !Number.isFinite(len)) { key = DEGENERATE; nq = UP; }
    else {
      n.divideScalar(len);
      const qx = Math.round(n.x * 20), qy = Math.round(n.y * 20), qz = Math.round(n.z * 20);
      nq = new THREE.Vector3(qx, qy, qz).normalize();   // the patch's facing, rounded: same every build
      key = `${qx},${qy},${qz},${Math.round(nq.dot(a) * 50)}`;
    }
    keyOf[t] = key;
    let p = byKey.get(key);
    if (!p) {
      const u = Math.abs(nq.y) < 0.99 ? new THREE.Vector3().crossVectors(UP, nq).normalize() : new THREE.Vector3(1, 0, 0);
      p = { key, u, v: new THREE.Vector3().crossVectors(nq, u), minU: Infinity, maxU: -Infinity, minV: Infinity, maxV: -Infinity, area: 0 };
      byKey.set(key, p);
    }
    if (key === DEGENERATE) continue;
    p.area += len / 2;
    for (const q of [a, b, c]) {
      const pu = q.dot(p.u), pv = q.dot(p.v);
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
  const desc = patches.filter(p => p !== degenerate).map(p => `${p.key}:${mm(p.minU)},${mm(p.maxU)},${mm(p.minV)},${mm(p.maxV)},${Math.round(p.area * 1e4)}`).join(";");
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

/**
 * Lay a mesh flat: each patch projected onto its plane at `tpm` texels per meter with
 * LIGHTMAP_PAD around it, the patches packed into one rectangle. `local` holds 2
 * floats per corner (texels from the rectangle's corner), matching `tri`. Patches
 * keep their triangles counter-clockwise.
 */
export function unwrapMesh(tri: Float32Array, mp: MeshPatches, tpm: number): { w: number; h: number; local: Float32Array } {
  const boxes = mp.patches.map(p => ({
    w: Math.ceil((p.maxU - p.minU) * tpm) + 2 * LIGHTMAP_PAD + 1,
    h: Math.ceil((p.maxV - p.minV) * tpm) + 2 * LIGHTMAP_PAD + 1,
  }));
  const pack = shelfPack(boxes);
  const triCount = tri.length / 9;
  const local = new Float32Array(triCount * 6);
  const q = new THREE.Vector3();
  for (let t = 0; t < triCount; t++) {
    const pi = mp.patchOf[t]!;
    const p = mp.patches[pi]!;
    if (p.key === DEGENERATE) {
      for (let k = 0; k < 6; k += 2) { local[t * 6 + k] = pack.x[pi]! + LIGHTMAP_PAD; local[t * 6 + k + 1] = pack.y[pi]! + LIGHTMAP_PAD; }
      continue;
    }
    for (let k = 0; k < 3; k++) {
      q.fromArray(tri, t * 9 + k * 3);
      local[t * 6 + k * 2]     = pack.x[pi]! + LIGHTMAP_PAD + (q.dot(p.u) - p.minU) * tpm;
      local[t * 6 + k * 2 + 1] = pack.y[pi]! + LIGHTMAP_PAD + (q.dot(p.v) - p.minV) * tpm;
    }
  }
  return { w: pack.w, h: pack.h, local };
}
