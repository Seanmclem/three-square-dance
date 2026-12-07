import * as THREE from "three";
import type { BakedLighting, LightDef } from "@/types";
import { meshChart, meshPatches, shelfPack, unwrapMesh, worldTriangles, type MeshPatches } from "@/world/lightmap/layout";
import { lightHash } from "@/world/lightmap/Lightmaps";
import { MeshBVH } from "three-mesh-bvh";

// Baked lighting (Phase 90 C2): renders the light of the scene's Baked lights into a
// lightmap, on the GPU, with the same light math the game uses (three.js Lambert:
// distance falloff, spot cones, shadows). Each surface is drawn flat into its place
// in the image (its lightmap layout) instead of onto the screen, and the lights are
// nudged a few centimeters per pass so the averaged shadows come out soft.
//
// Bounce light (Phase 90 C3): the direct light is read back, and the light each lit
// texel reflects (its irradiance × its surface's color × its area) is handed to a few
// hundred small "bounce lights" placed on the lit surfaces, picked in proportion to how
// much light they reflect. Each shines out like a matte surface does (brightest
// straight out, nothing along the surface) with its own shadow, and is drawn into a
// second image the same way as the direct light. A blur within each surface hides the
// grain, and the result is added to the direct light. One bounce; no sky yet.
//
// Corner darkening (ambient occlusion): for each texel, rays out over the half-space it
// faces (three-mesh-bvh, on the CPU) find how much is close by within AO_RADIUS. The
// result darkens the baked bounce light (which on its own over-fills tight creases)
// and is saved as a second, grey image in the same layout; the game multiplies the
// scene's ambient and sky (environment) light by it on lightmapped surfaces, so creases
// and the spaces under things go darker. The direct lamp light is left alone (its
// shadows are already exact).

const MAX_SIZE        = 2048;   // image side limit (16 MB on the GPU at the most)
const START_TPM       = 16;     // texels per meter tried first (6 cm); lowered until it fits
const SAMPLES         = 48;     // passes averaged for soft shadows
const LIGHTS_PER_PASS = 8;      // each shadowed light reads a texture slot
const JITTER          = 0.08;   // m, how far a light wanders between passes (shadow softness)
const BOUNCE_LIGHTS   = 768;    // bounce lights the reflected light is split into
const BOUNCE_NEAR     = 0.25;   // m, a bounce light stops getting brighter closer than this (no hot spots)
const BOUNCE_BLUR     = 3;      // texels, radius of the cleanup blur within a surface
const BOUNCE_STEPS    = 16;     // progress steps the bounce counts for (direct light: SAMPLES)
const AO_RAYS         = 16;     // rays per texel for corner darkening
const AO_RADIUS       = 0.6;    // m, how far away something still darkens a corner
const AO_BLUR         = 2;      // texels, radius of its cleanup blur within a surface
const AO_STEPS        = 16;     // progress steps the corner darkening counts for
const STEPS           = SAMPLES + BOUNCE_STEPS + AO_STEPS + 2;

export interface BakeResult {
  lighting: Omit<BakedLighting, "file" | "aoFile" | "bakedAt">;
  png:      Blob;
  aoPng?:   Blob;   // corner darkening (grey, same layout); absent when it couldn't be made
}

interface Surface { mesh: THREE.Mesh; tri: Float32Array; chart: Float32Array | undefined; mp: MeshPatches }

const srgbToLinear = (c: number) => c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);

/** A texture's average color (linear), from an 8 × 8 copy; mid grey if it can't be read. */
const averages = new WeakMap<THREE.Texture, THREE.Color>();
function textureAverage(tex: THREE.Texture): THREE.Color {
  let c = averages.get(tex);
  if (c) return c;
  c = new THREE.Color(0.5, 0.5, 0.5);
  try {
    const cv = new OffscreenCanvas(8, 8);
    const ctx = cv.getContext("2d")!;
    ctx.drawImage(tex.image as CanvasImageSource, 0, 0, 8, 8);
    const d = ctx.getImageData(0, 0, 8, 8).data;
    let r = 0, g = 0, b = 0;
    for (let i = 0; i < d.length; i += 4) { r += srgbToLinear(d[i]! / 255); g += srgbToLinear(d[i + 1]! / 255); b += srgbToLinear(d[i + 2]! / 255); }
    c.setRGB(r / 64, g / 64, b / 64);
  } catch { /* not drawable (still loading, compressed): grey */ }
  averages.set(tex, c);
  return c;
}

/** How much light a surface reflects, per color: its material's color × its texture's
 *  average (the first material of a multi-material mesh), at most 0.9. */
function albedoOf(mesh: THREE.Mesh): THREE.Color {
  const mat = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as THREE.MeshStandardMaterial | undefined;
  const c = new THREE.Color(1, 1, 1);
  if (mat?.color) c.copy(mat.color);
  if (mat?.map?.image) c.multiply(textureAverage(mat.map));
  c.setRGB(Math.min(c.r, 0.9), Math.min(c.g, 0.9), Math.min(c.b, 0.9));
  return c;
}

/** Corner normals in world space, in the same order as worldTriangles. */
function worldNormals(mesh: THREE.Mesh, tri: Float32Array): Float32Array {
  const geo = mesh.geometry;
  const nAttr = geo.getAttribute("normal");
  const index = geo.getIndex();
  const out = new Float32Array(tri.length);
  const nm = new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld);
  const v = new THREE.Vector3(), a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  for (let i = 0; i < tri.length / 3; i++) {
    if (nAttr) {
      v.fromBufferAttribute(nAttr, index ? index.getX(i) : i).applyMatrix3(nm).normalize();
    } else {
      const t = Math.floor(i / 3) * 9;
      a.fromArray(tri, t); b.fromArray(tri, t + 3); c.fromArray(tri, t + 6);
      v.subVectors(b, a).cross(c.sub(a)).normalize();
    }
    out[i * 3] = v.x; out[i * 3 + 1] = v.y; out[i * 3 + 2] = v.z;
  }
  return out;
}

function makeLight(def: LightDef): THREE.PointLight | THREE.SpotLight {
  const light = def.kind === "spot"
    ? new THREE.SpotLight(def.color, def.intensity, def.range ?? 0, THREE.MathUtils.degToRad(def.angleDeg ?? 30), 0.3)
    : new THREE.PointLight(def.color, def.intensity, def.range ?? 0);
  light.position.set(def.position.x, def.position.y, def.position.z);
  // Always shadowed: in a bake a shadow costs nothing in game, and without one the
  // light would shine through floors and walls.
  light.castShadow = true;
  light.shadow.mapSize.set(1024, 1024);
  light.shadow.bias = -0.0005;
  light.shadow.normalBias = 0.02;
  light.shadow.camera.near = 0.05;
  light.shadow.camera.far = def.range || 50;
  if (light instanceof THREE.SpotLight) {
    const pitch = THREE.MathUtils.degToRad(def.pitchDeg ?? 90), yaw = THREE.MathUtils.degToRad(def.yawDeg ?? 0);
    const h = Math.cos(pitch);
    light.target.position.set(def.position.x - Math.sin(yaw) * h * 5, def.position.y - Math.sin(pitch) * 5, def.position.z - Math.cos(yaw) * h * 5);
  }
  return light;
}

/** Yield to the event loop. A message, not a timer: timers slow to once a second while
 *  the window is in the background, which would stall a bake left running. */
const yieldTask = () => new Promise<void>(resolve => {
  const ch = new MessageChannel();
  ch.port1.onmessage = () => resolve();
  ch.port2.postMessage(null);
});

const toSrgb = (c: number) => c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;

/**
 * Bake `lights` onto `surfaces` (which also cast shadows); `occluders` only cast
 * shadows. Resolves with the layout record and the PNG to save beside the scene.
 */
export async function bakeLightmap(opts: {
  renderer:    THREE.WebGLRenderer;
  surfaces:    THREE.Mesh[];
  occluders:   THREE.Mesh[];
  lights:      LightDef[];
  onProgress?: (fraction: number) => void;
}): Promise<BakeResult> {
  const { renderer, lights } = opts;
  if (lights.length === 0) throw new Error("No lights are marked Baked.");

  // ── Layout: one place per distinct surface, at the finest density that fits ──
  const byHash = new Map<string, Surface>();
  for (const mesh of opts.surfaces) {
    const tri = worldTriangles(mesh);
    if (tri.length === 0) continue;
    const chart = meshChart(mesh);
    const mp = meshPatches(tri, chart);
    if (!byHash.has(mp.fingerprint)) byHash.set(mp.fingerprint, { mesh, tri, chart, mp });
  }
  const surfaces = [...byHash.values()];
  if (surfaces.length === 0) throw new Error("Nothing to bake onto (no walls, floors, platforms, stairs or shapes).");

  let tpm = START_TPM;
  let layouts = surfaces.map(s => unwrapMesh(s.tri, s.mp, tpm, s.chart));
  let pack = shelfPack(layouts);
  while (Math.max(pack.w, pack.h) > MAX_SIZE) {
    tpm = Math.round(tpm * Math.max(0.5, 0.95 * MAX_SIZE / Math.max(pack.w, pack.h)) * 1000) / 1000;
    if (tpm < 0.5) throw new Error("The scene is too big to bake into one image.");
    layouts = surfaces.map(s => unwrapMesh(s.tri, s.mp, tpm, s.chart));
    pack = shelfPack(layouts);
  }
  const W = Math.ceil(pack.w / 4) * 4, H = Math.ceil(pack.h / 4) * 4;

  // ── The bake scene: every surface drawn flat at its place in the image ──
  const weight = { value: 1 / SAMPLES };
  const unwrapMat = new THREE.MeshLambertMaterial({ color: 0xffffff, side: THREE.DoubleSide });
  unwrapMat.depthTest = false;
  unwrapMat.depthWrite = false;
  unwrapMat.blending = THREE.CustomBlending;   // passes add up in the image
  unwrapMat.blendSrc = THREE.OneFactor;
  unwrapMat.blendDst = THREE.OneFactor;
  unwrapMat.blendEquation = THREE.AddEquation;
  unwrapMat.onBeforeCompile = shader => {
    shader.uniforms.bakeWeight = weight;
    shader.vertexShader = "attribute vec2 bakeUv;\n"
      + shader.vertexShader.replace(/}\s*$/, "\tgl_Position = vec4(bakeUv * 2.0 - 1.0, 0.0, 1.0);\n}");
    // Lambert outputs irradiance × white / π; the lightmap stores irradiance.
    shader.fragmentShader = "uniform float bakeWeight;\n"
      + shader.fragmentShader.replace(/}\s*$/, "\tgl_FragColor = vec4(gl_FragColor.rgb * PI * bakeWeight, bakeWeight);\n}");
  };
  unwrapMat.customProgramCacheKey = () => "lightmap-bake";
  const occluderMat = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, depthTest: false, side: THREE.DoubleSide });

  const scene = new THREE.Scene();
  const geometries: THREE.BufferGeometry[] = [];
  const bakeMeshes: THREE.Mesh[] = [];
  const lighting: BakeResult["lighting"] = { width: W, height: H, scale: 1, texelsPerMeter: tpm, meshes: {}, lights: {} };
  surfaces.forEach((s, i) => {
    const lay = layouts[i]!;
    const x = pack.x[i]!, y = pack.y[i]!;
    lighting.meshes[s.mp.fingerprint] = [x, y, lay.w, lay.h];
    const uv = new Float32Array(lay.local.length);
    for (let k = 0; k < uv.length; k += 2) {
      uv[k]     = (lay.local[k]!     + x) / W;
      uv[k + 1] = (lay.local[k + 1]! + y) / H;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(s.tri, 3));
    geo.setAttribute("normal", new THREE.BufferAttribute(worldNormals(s.mesh, s.tri), 3));
    geo.setAttribute("bakeUv", new THREE.BufferAttribute(uv, 2));
    // For the bounce: which surface each texel is on, and how much area it stands for.
    geo.setAttribute("bakeSurf", new THREE.BufferAttribute(new Float32Array(s.tri.length / 3).fill(i), 1));
    const area = new Float32Array(s.tri.length / 3);
    for (let k = 0; k < area.length; k++) area[k] = lay.texelArea[Math.floor(k / 3)]!;
    geo.setAttribute("bakeArea", new THREE.BufferAttribute(area, 1));
    geometries.push(geo);
    const m = new THREE.Mesh(geo, unwrapMat);
    m.castShadow = m.receiveShadow = true;
    m.frustumCulled = false;
    scene.add(m);
    bakeMeshes.push(m);
  });
  for (const o of opts.occluders) {
    o.updateWorldMatrix(true, false);
    const m = new THREE.Mesh(o.geometry, occluderMat);
    m.matrixAutoUpdate = false;
    m.matrix.copy(o.matrixWorld);
    m.castShadow = true;
    m.frustumCulled = false;
    scene.add(m);
  }
  const bakeLights = lights.map(def => {
    lighting.lights[def.id] = lightHash(def);
    const l = makeLight(def);
    scene.add(l);
    if (l instanceof THREE.SpotLight) scene.add(l.target);
    return { def, l };
  });
  const passes: typeof bakeLights[] = [];
  for (let i = 0; i < bakeLights.length; i += LIGHTS_PER_PASS) passes.push(bakeLights.slice(i, i + LIGHTS_PER_PASS));

  // ── Render: SAMPLES × passes, each light nudged, all summed into the target ──
  const rt = new THREE.WebGLRenderTarget(W, H, {
    type: THREE.HalfFloatType, depthBuffer: false, generateMipmaps: false,
    minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
  });
  const camera = new THREE.PerspectiveCamera();
  const jitter = new THREE.Vector3();
  const withTarget = (fn: () => void) => {
    const prev = {
      target: renderer.getRenderTarget(), autoClear: renderer.autoClear,
      color: renderer.getClearColor(new THREE.Color()), alpha: renderer.getClearAlpha(),
      shadows: renderer.shadowMap.enabled, shadowAuto: renderer.shadowMap.autoUpdate,
    };
    renderer.setRenderTarget(rt);
    renderer.autoClear = false;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.autoUpdate = true;
    try { fn(); } finally {
      renderer.setRenderTarget(prev.target);
      renderer.autoClear = prev.autoClear;
      renderer.setClearColor(prev.color, prev.alpha);
      renderer.shadowMap.enabled = prev.shadows;
      renderer.shadowMap.autoUpdate = prev.shadowAuto;
    }
  };

  try {
    withTarget(() => { renderer.setClearColor(0x000000, 0); renderer.clear(); });
    for (let s = 0; s < SAMPLES; s++) {
      withTarget(() => {
        for (const pass of passes) {
          for (const { l } of bakeLights) l.visible = pass.some(p => p.l === l);
          for (const { def, l } of pass) {
            do jitter.set(Math.random() * 2 - 1, Math.random() * 2 - 1, Math.random() * 2 - 1);
            while (jitter.lengthSq() > 1);
            l.position.set(def.position.x, def.position.y, def.position.z).addScaledVector(jitter, s === 0 ? 0 : JITTER);
          }
          renderer.render(scene, camera);
        }
      });
      opts.onProgress?.((s + 1) / STEPS);
      await yieldTask();   // let the editor draw a frame
    }

    // ── Read back, fill the gaps around patches, encode ──
    const half = new Uint16Array(W * H * 4);
    renderer.readRenderTargetPixels(rt, 0, 0, W, H, half);
    const rgb = new Float32Array(W * H * 3);
    const covered = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) {
      if (THREE.DataUtils.fromHalfFloat(half[i * 4 + 3]!) <= 0) continue;
      covered[i] = 1;
      for (let c = 0; c < 3; c++) rgb[i * 3 + c] = Math.max(0, THREE.DataUtils.fromHalfFloat(half[i * 4 + c]!));
    }
    // ── Bounce light, added to the direct light; corner darkening ──
    for (const { l } of bakeLights) l.visible = false;
    const gbuf = renderGBuffer({ renderer, scene, camera, W, H, bakeMeshes });
    let ao: Float32Array | null = null;
    if (gbuf) {
      const bounce = await bakeBounce({
        renderer, scene, camera, W, H, direct: rgb, pos: gbuf.pos, nrm: gbuf.nrm, bakeMeshes,
        albedo: surfaces.map(s => albedoOf(s.mesh)),
        lightsOff: () => { for (const { l } of bakeLights) l.visible = false; },
        onPass: (k, n) => opts.onProgress?.((SAMPLES + (k + 1) / n * BOUNCE_STEPS) / STEPS),
      });
      ao = await bakeAo({
        W, H, pos: gbuf.pos, nrm: gbuf.nrm,
        tris: [...surfaces.map(s => s.tri), ...opts.occluders.map(o => worldTriangles(o))],
        onProgress: f => opts.onProgress?.((SAMPLES + BOUNCE_STEPS + f * AO_STEPS) / STEPS),
      });
      for (let i = 0; i < W * H; i++) if (!covered[i]) ao[i] = 1;
      // The bounce darkened by it too: the bounce lights stop brightening inside
      // BOUNCE_NEAR and their shadows are coarse, so on their own they over-fill
      // tight creases. The direct light keeps its exact shadows.
      if (bounce) for (let i = 0; i < W * H; i++) {
        if (!covered[i]) continue;
        for (let c = 0; c < 3; c++) rgb[i * 3 + c] = rgb[i * 3 + c]! + bounce[i * 3 + c]! * ao[i]!;
      }
    }

    // Texels a patch only partly covers were never drawn; filtering reads them, so
    // grow each patch outward a few texels (the padding around every patch).
    for (let pass = 0; pass < 3; pass++) {
      const add: number[] = [];
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const i = y * W + x;
        if (covered[i]) continue;
        let n = 0, r = 0, g = 0, b = 0, a = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
          const j = yy * W + xx;
          if (covered[j] !== 1) continue;
          n++; r += rgb[j * 3]!; g += rgb[j * 3 + 1]!; b += rgb[j * 3 + 2]!;
          if (ao) a += ao[j]!;
        }
        if (n) { rgb[i * 3] = r / n; rgb[i * 3 + 1] = g / n; rgb[i * 3 + 2] = b / n; if (ao) ao[i] = a / n; add.push(i); }
      }
      for (const i of add) covered[i] = 1;
    }
    opts.onProgress?.((STEPS - 1) / STEPS);

    // Scale: white = the 99.5th percentile, so a few hot texels right at a bulb
    // don't flatten the rest into the dark end of 8 bits.
    const sample: number[] = [];
    const stride = Math.max(1, Math.floor((W * H) / 250_000));
    for (let i = 0; i < W * H; i += stride) if (covered[i]) sample.push(Math.max(rgb[i * 3]!, rgb[i * 3 + 1]!, rgb[i * 3 + 2]!));
    sample.sort((a, b) => a - b);
    const top = sample.length ? sample[Math.min(sample.length - 1, Math.floor(sample.length * 0.995))]! : 0;
    lighting.scale = Number(Math.max(top, 1e-4).toPrecision(4));

    const img = new ImageData(W, H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const o = ((H - 1 - y) * W + x) * 4;   // GPU rows run bottom-up; image rows top-down
      for (let c = 0; c < 3; c++) img.data[o + c] = Math.round(255 * toSrgb(Math.min(1, rgb[i * 3 + c]! / lighting.scale)));
      img.data[o + 3] = 255;
    }
    const canvas = new OffscreenCanvas(W, H);
    canvas.getContext("2d")!.putImageData(img, 0, 0);
    const png = await canvas.convertToBlob({ type: "image/png" });
    let aoPng: Blob | undefined;
    if (ao) {
      const aoImg = new ImageData(W, H);
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const v = Math.round(255 * Math.min(1, Math.max(0, ao[y * W + x]!)));
        const o = ((H - 1 - y) * W + x) * 4;
        aoImg.data[o] = aoImg.data[o + 1] = aoImg.data[o + 2] = v;
        aoImg.data[o + 3] = 255;
      }
      canvas.getContext("2d")!.putImageData(aoImg, 0, 0);
      aoPng = await canvas.convertToBlob({ type: "image/png" });
    }
    opts.onProgress?.(1);
    return { lighting, png, aoPng };
  } finally {
    rt.dispose();
    for (const g of geometries) g.dispose();
    unwrapMat.dispose();
    occluderMat.dispose();
    for (const { l } of bakeLights) l.dispose();
  }
}

/** Bounce lights in one pass: each reads a shadow texture, like the direct lights. */
const BOUNCE_PER_PASS = 8;

/** Each texel's world position + surface index + 1 (`pos`, 0 = no surface) and smooth
 *  normal + area per texel (`nrm`), 4 floats each; null when the GPU can't render
 *  full-precision floats. Hides the scene's lights and placed objects while it draws. */
function renderGBuffer(o: {
  renderer: THREE.WebGLRenderer; scene: THREE.Scene; camera: THREE.Camera;
  W: number; H: number; bakeMeshes: THREE.Mesh[];
}): { pos: Float32Array; nrm: Float32Array } | null {
  const { renderer, scene, camera, W, H, bakeMeshes } = o;
  if (!renderer.extensions.has("EXT_color_buffer_float")) {
    console.warn("[lightmap] this GPU can't render full-precision positions; baked without bounce light or corner darkening");
    return null;
  }
  const N = W * H;
  const gbufMat = new THREE.ShaderMaterial({
    uniforms: { mode: { value: 0 } },
    vertexShader: `attribute vec2 bakeUv; attribute float bakeSurf; attribute float bakeArea;
      varying vec3 vP; varying vec3 vN; varying float vS; varying float vA;
      void main() { vP = position; vN = normal; vS = bakeSurf; vA = bakeArea; gl_Position = vec4(bakeUv * 2.0 - 1.0, 0.0, 1.0); }`,
    fragmentShader: `uniform int mode; varying vec3 vP; varying vec3 vN; varying float vS; varying float vA;
      void main() { gl_FragColor = mode == 0 ? vec4(vP, vS + 1.0) : vec4(normalize(vN), vA); }`,
    side: THREE.DoubleSide, depthTest: false, depthWrite: false, blending: THREE.NoBlending,
  });
  const gRt = new THREE.WebGLRenderTarget(W, H, {
    type: THREE.FloatType, depthBuffer: false, generateMipmaps: false,
    minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
  });
  const pos = new Float32Array(N * 4), nrm = new Float32Array(N * 4);
  const prevTarget = renderer.getRenderTarget(), prevAuto = renderer.autoClear;
  const prevColor = renderer.getClearColor(new THREE.Color()), prevAlpha = renderer.getClearAlpha();
  const restoreMat = bakeMeshes[0]?.material as THREE.Material;
  const hidden = scene.children.filter(c => c.visible && !bakeMeshes.includes(c as THREE.Mesh));
  try {
    for (const c of hidden) c.visible = false;
    renderer.setRenderTarget(gRt);
    renderer.setClearColor(0x000000, 0);
    renderer.autoClear = false;
    for (const m of bakeMeshes) m.material = gbufMat;
    for (const [mode, out] of [[0, pos], [1, nrm]] as const) {
      gbufMat.uniforms.mode!.value = mode;
      renderer.clear();
      renderer.render(scene, camera);
      renderer.readRenderTargetPixels(gRt, 0, 0, W, H, out);
    }
  } finally {
    for (const c of hidden) c.visible = true;
    for (const m of bakeMeshes) m.material = restoreMat;
    renderer.setRenderTarget(prevTarget);
    renderer.autoClear = prevAuto;
    renderer.setClearColor(prevColor, prevAlpha);
    gbufMat.dispose();
    gRt.dispose();
  }
  return { pos, nrm };
}

/** Average with nearby texels on the same surface facing the same way (radius `R`). */
function blurWithinSurface(src: Float32Array, ch: number, pos: Float32Array, nrm: Float32Array, W: number, H: number, R: number): Float32Array {
  const out = new Float32Array(src.length);
  const acc = new Float64Array(ch);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, sid = pos[i * 4 + 3]!;
    if (!(sid > 0)) continue;
    const nx = nrm[i * 4]!, ny = nrm[i * 4 + 1]!, nz = nrm[i * 4 + 2]!;
    let n = 0;
    acc.fill(0);
    for (let dy = -R; dy <= R; dy++) {
      const yy = y + dy;
      if (yy < 0 || yy >= H) continue;
      for (let dx = -R; dx <= R; dx++) {
        const xx = x + dx;
        if (xx < 0 || xx >= W) continue;
        const j = yy * W + xx;
        if (pos[j * 4 + 3] !== sid) continue;
        if (nx * nrm[j * 4]! + ny * nrm[j * 4 + 1]! + nz * nrm[j * 4 + 2]! < 0.8) continue;
        n++;
        for (let c = 0; c < ch; c++) acc[c] += src[j * ch + c]!;
      }
    }
    for (let c = 0; c < ch; c++) out[i * ch + c] = acc[c]! / n;
  }
  return out;
}

/**
 * The first bounce, as irradiance per texel (same layout as `direct`), or null when
 * nothing is lit. Leaves `scene` with its surfaces back on their bake material and the
 * bounce lights removed.
 */
async function bakeBounce(o: {
  renderer: THREE.WebGLRenderer; scene: THREE.Scene; camera: THREE.Camera;
  W: number; H: number; direct: Float32Array; pos: Float32Array; nrm: Float32Array;
  bakeMeshes: THREE.Mesh[]; albedo: THREE.Color[];
  lightsOff: () => void;
  onPass: (k: number, n: number) => void;
}): Promise<Float32Array | null> {
  const { renderer, scene, camera, W, H, direct, bakeMeshes, albedo, pos, nrm } = o;
  const N = W * H;
  const restoreMat = bakeMeshes[0]?.material as THREE.Material;
  o.lightsOff();
  const prevTarget = renderer.getRenderTarget(), prevAuto = renderer.autoClear;
  const prevColor = renderer.getClearColor(new THREE.Color()), prevAlpha = renderer.getClearAlpha();
  const prevShadows = renderer.shadowMap.enabled, prevShadowAuto = renderer.shadowMap.autoUpdate;
  const vpls: THREE.SpotLight[] = [];
  const bounceRt = new THREE.WebGLRenderTarget(W, H, {
    type: THREE.HalfFloatType, depthBuffer: false, generateMipmaps: false,
    minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
  });
  const bounceMat = new THREE.MeshLambertMaterial({ color: 0xffffff, side: THREE.DoubleSide });
  try {
    renderer.setClearColor(0x000000, 0);
    renderer.autoClear = false;

    // ── Where the light gets reflected: pick bounce lights in proportion to it ──
    const flux = new Float32Array(N * 3);
    const cdf = new Float64Array(N);
    let total = 0;
    for (let i = 0; i < N; i++) {
      const sid = pos[i * 4 + 3]!;
      if (sid > 0) {
        const al = albedo[Math.round(sid) - 1]!, a = nrm[i * 4 + 3]!;
        flux[i * 3]     = al.r * direct[i * 3]!     * a;
        flux[i * 3 + 1] = al.g * direct[i * 3 + 1]! * a;
        flux[i * 3 + 2] = al.b * direct[i * 3 + 2]! * a;
        total += flux[i * 3] + flux[i * 3 + 1] + flux[i * 3 + 2];
      }
      cdf[i] = total;
    }
    if (!(total > 0)) return null;
    // Stratified picks: one per equal slice of the total, so bright areas get many.
    const picks: number[] = [];
    for (let k = 0; k < BOUNCE_LIGHTS; k++) {
      const x = (k + Math.random()) / BOUNCE_LIGHTS * total;
      let lo = 0, hi = N - 1;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (cdf[mid]! < x) lo = mid + 1; else hi = mid; }
      picks.push(lo);
    }

    // ── Draw the bounce lights into the bounce image ──
    // A matte surface sends light out brightest straight ahead, falling off with the
    // cosine and nothing along the surface: the spot cone is swapped for that, and the
    // falloff stops growing inside BOUNCE_NEAR so a light on a wall doesn't burn a spot
    // into the corner next to it.
    const pars = THREE.ShaderChunk.lights_pars_begin;
    const parsBounce = pars
      .replace("max( pow( lightDistance, decayExponent ), 0.01 )", "max( pow( lightDistance, decayExponent ), bakeNear2 )")
      .replace("return smoothstep( coneCosine, penumbraCosine, angleCosine );", "return max( angleCosine, 0.0 );");
    if (parsBounce.split("bakeNear2").length !== 2 || !parsBounce.includes("max( angleCosine, 0.0 )")) {
      console.warn("[lightmap] three.js light code changed; baked without bounce light");
      return null;
    }
    bounceMat.depthTest = false;
    bounceMat.depthWrite = false;
    bounceMat.blending = THREE.CustomBlending;
    bounceMat.blendSrc = THREE.OneFactor;
    bounceMat.blendDst = THREE.OneFactor;
    bounceMat.blendEquation = THREE.AddEquation;
    bounceMat.onBeforeCompile = shader => {
      shader.vertexShader = "attribute vec2 bakeUv;\n"
        + shader.vertexShader.replace(/}\s*$/, "\tgl_Position = vec4(bakeUv * 2.0 - 1.0, 0.0, 1.0);\n}");
      shader.fragmentShader = `uniform float bakeNear2;\n`
        + shader.fragmentShader
          .replace("#include <lights_pars_begin>", parsBounce)
          .replace(/}\s*$/, "\tgl_FragColor = vec4(gl_FragColor.rgb * PI, 0.0);\n}");
      shader.uniforms.bakeNear2 = { value: BOUNCE_NEAR * BOUNCE_NEAR };
    };
    bounceMat.customProgramCacheKey = () => "lightmap-bounce";
    for (const m of bakeMeshes) m.material = bounceMat;
    for (let k = 0; k < BOUNCE_PER_PASS; k++) {
      const l = new THREE.SpotLight(0xffffff, 0, 0, THREE.MathUtils.degToRad(85), 0, 2);
      l.castShadow = true;
      l.shadow.mapSize.set(512, 512);
      l.shadow.bias = -0.0005;
      l.shadow.normalBias = 0.02;
      l.shadow.camera.near = 0.02;
      l.shadow.camera.far = 60;
      scene.add(l, l.target);
      vpls.push(l);
    }
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.autoUpdate = true;
    renderer.setRenderTarget(bounceRt);
    renderer.clear();
    const passes = Math.ceil(picks.length / BOUNCE_PER_PASS);
    const share = 1 / picks.length;
    for (let pass = 0; pass < passes; pass++) {
      for (let k = 0; k < BOUNCE_PER_PASS; k++) {
        const l = vpls[k]!;
        const i = picks[pass * BOUNCE_PER_PASS + k];
        if (i === undefined) { l.intensity = 0; continue; }
        const w = (flux[i * 3]! + flux[i * 3 + 1]! + flux[i * 3 + 2]!) / total;   // chance it was picked
        // Its share of the reflected light, as a matte emitter's peak intensity (flux / π).
        const r = flux[i * 3]! / w * share / Math.PI, g = flux[i * 3 + 1]! / w * share / Math.PI, b = flux[i * 3 + 2]! / w * share / Math.PI;
        const peak = Math.max(r, g, b, 1e-12);
        l.color.setRGB(r / peak, g / peak, b / peak);
        l.intensity = peak;
        const nx = nrm[i * 4]!, ny = nrm[i * 4 + 1]!, nz = nrm[i * 4 + 2]!;
        l.position.set(pos[i * 4]! + nx * 0.02, pos[i * 4 + 1]! + ny * 0.02, pos[i * 4 + 2]! + nz * 0.02);
        l.target.position.set(l.position.x + nx, l.position.y + ny, l.position.z + nz);
        l.target.updateMatrixWorld();
      }
      renderer.render(scene, camera);
      if (pass % 4 === 3) { o.onPass(pass, passes); renderer.setRenderTarget(prevTarget); await yieldTask(); renderer.setRenderTarget(bounceRt); }
    }
    const half = new Uint16Array(N * 4);
    renderer.readRenderTargetPixels(bounceRt, 0, 0, W, H, half);
    const raw = new Float32Array(N * 3);
    for (let i = 0; i < N; i++) for (let c = 0; c < 3; c++) raw[i * 3 + c] = Math.max(0, THREE.DataUtils.fromHalfFloat(half[i * 4 + c]!));
    await yieldTask();

    // ── Cleanup blur: average with nearby texels on the same surface facing the same way ──
    return blurWithinSurface(raw, 3, pos, nrm, W, H, BOUNCE_BLUR);
  } finally {
    renderer.setRenderTarget(prevTarget);
    renderer.autoClear = prevAuto;
    renderer.setClearColor(prevColor, prevAlpha);
    renderer.shadowMap.enabled = prevShadows;
    renderer.shadowMap.autoUpdate = prevShadowAuto;
    for (const m of bakeMeshes) m.material = restoreMat;
    for (const l of vpls) { scene.remove(l, l.target); l.dispose(); }
    bounceMat.dispose();
    bounceRt.dispose();
  }
}

/**
 * Corner darkening per texel (1 = open, 0 = enclosed), from AO_RAYS rays per texel over
 * the half-space it faces, each weighted by how close its hit is (nothing within
 * AO_RADIUS counts as open), then blurred within each surface. CPU, three-mesh-bvh.
 */
async function bakeAo(o: {
  W: number; H: number; pos: Float32Array; nrm: Float32Array; tris: Float32Array[];
  onProgress: (fraction: number) => void;
}): Promise<Float32Array> {
  const { W, H, pos, nrm } = o;
  const N = W * H;
  let total = 0;
  for (const t of o.tris) total += t.length;
  const all = new Float32Array(total);
  let off = 0;
  for (const t of o.tris) { all.set(t, off); off += t.length; }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(all, 3));
  const bvh = new MeshBVH(geo);
  const raw = new Float32Array(N).fill(1);
  const ray = new THREE.Ray();
  const t1 = new THREE.Vector3(), t2 = new THREE.Vector3(), n = new THREE.Vector3();
  // A fixed set of cosine-weighted directions (stratified), turned per texel by a
  // pseudo-random angle so neighbors sample differently and the blur averages them.
  const SQ = Math.round(Math.sqrt(AO_RAYS));
  const dirs: [number, number, number][] = [];
  for (let a = 0; a < SQ; a++) for (let b = 0; b < SQ; b++) {
    const u1 = (a + 0.5) / SQ, u2 = (b + 0.5) / SQ;
    const r = Math.sqrt(u1), phi = 2 * Math.PI * u2;
    dirs.push([r * Math.cos(phi), r * Math.sin(phi), Math.sqrt(1 - u1)]);
  }
  let done = 0;
  for (let i = 0; i < N; i++) {
    if (!(pos[i * 4 + 3]! > 0)) continue;
    n.set(nrm[i * 4]!, nrm[i * 4 + 1]!, nrm[i * 4 + 2]!);
    if (n.lengthSq() < 0.5) continue;
    t1.set(Math.abs(n.x) < 0.9 ? 1 : 0, Math.abs(n.x) < 0.9 ? 0 : 1, 0).cross(n).normalize();
    t2.crossVectors(n, t1);
    const rot = ((i * 0.6180339887) % 1) * 2 * Math.PI, cr = Math.cos(rot), sr = Math.sin(rot);
    let occ = 0;
    for (const [dx0, dy0, dz] of dirs) {
      const dx = dx0 * cr - dy0 * sr, dy = dx0 * sr + dy0 * cr;
      ray.direction.set(
        t1.x * dx + t2.x * dy + n.x * dz,
        t1.y * dx + t2.y * dy + n.y * dz,
        t1.z * dx + t2.z * dy + n.z * dz);
      ray.origin.set(pos[i * 4]! + n.x * 0.01, pos[i * 4 + 1]! + n.y * 0.01, pos[i * 4 + 2]! + n.z * 0.01);
      const hit = bvh.raycastFirst(ray, THREE.DoubleSide, 0, AO_RADIUS);
      if (hit) occ += 1 - hit.distance / AO_RADIUS;
    }
    raw[i] = 1 - occ / dirs.length;
    if (++done % 20000 === 0) { o.onProgress(i / N); await yieldTask(); }
  }
  geo.dispose();
  o.onProgress(1);
  await yieldTask();
  const out = blurWithinSurface(raw, 1, pos, nrm, W, H, AO_BLUR);
  for (let i = 0; i < N; i++) if (!(pos[i * 4 + 3]! > 0)) out[i] = 1;
  return out;
}
