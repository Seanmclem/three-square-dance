import * as THREE from "three";
import type { BakedLighting, LightDef } from "@/types";
import { meshPatches, shelfPack, unwrapMesh, worldTriangles, type MeshPatches } from "@/world/lightmap/layout";
import { lightHash } from "@/world/lightmap/Lightmaps";

// Baked lighting (Phase 90 C2): renders the light of the scene's Baked lights into a
// lightmap, on the GPU, with the same light math the game uses (three.js Lambert:
// distance falloff, spot cones, shadows). Each surface is drawn flat into its place
// in the image (its lightmap layout) instead of onto the screen, and the lights are
// nudged a few centimeters per pass so the averaged shadows come out soft. Direct
// light only: light bouncing off walls is a later step (C3).

const MAX_SIZE        = 2048;   // image side limit (16 MB on the GPU at the most)
const START_TPM       = 16;     // texels per meter tried first (6 cm); lowered until it fits
const SAMPLES         = 48;     // passes averaged for soft shadows
const LIGHTS_PER_PASS = 8;      // each shadowed light reads a texture slot
const JITTER          = 0.08;   // m, how far a light wanders between passes (shadow softness)

export interface BakeResult {
  lighting: Omit<BakedLighting, "file" | "bakedAt">;
  png:      Blob;
}

interface Surface { mesh: THREE.Mesh; tri: Float32Array; mp: MeshPatches }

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
    const mp = meshPatches(tri);
    if (!byHash.has(mp.fingerprint)) byHash.set(mp.fingerprint, { mesh, tri, mp });
  }
  const surfaces = [...byHash.values()];
  if (surfaces.length === 0) throw new Error("Nothing to bake onto (no walls, floors, platforms, stairs or shapes).");

  let tpm = START_TPM;
  let layouts = surfaces.map(s => unwrapMesh(s.tri, s.mp, tpm));
  let pack = shelfPack(layouts);
  while (Math.max(pack.w, pack.h) > MAX_SIZE) {
    tpm = Math.round(tpm * Math.max(0.5, 0.95 * MAX_SIZE / Math.max(pack.w, pack.h)) * 1000) / 1000;
    if (tpm < 0.5) throw new Error("The scene is too big to bake into one image.");
    layouts = surfaces.map(s => unwrapMesh(s.tri, s.mp, tpm));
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
    geometries.push(geo);
    const m = new THREE.Mesh(geo, unwrapMat);
    m.castShadow = m.receiveShadow = true;
    m.frustumCulled = false;
    scene.add(m);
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
      opts.onProgress?.((s + 1) / (SAMPLES + 2));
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
    // Texels a patch only partly covers were never drawn; filtering reads them, so
    // grow each patch outward a few texels (the padding around every patch).
    for (let pass = 0; pass < 3; pass++) {
      const add: number[] = [];
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const i = y * W + x;
        if (covered[i]) continue;
        let n = 0, r = 0, g = 0, b = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
          const j = yy * W + xx;
          if (covered[j] !== 1) continue;
          n++; r += rgb[j * 3]!; g += rgb[j * 3 + 1]!; b += rgb[j * 3 + 2]!;
        }
        if (n) { rgb[i * 3] = r / n; rgb[i * 3 + 1] = g / n; rgb[i * 3 + 2] = b / n; add.push(i); }
      }
      for (const i of add) covered[i] = 1;
    }
    opts.onProgress?.((SAMPLES + 1) / (SAMPLES + 2));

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
    opts.onProgress?.(1);
    return { lighting, png };
  } finally {
    rt.dispose();
    for (const g of geometries) g.dispose();
    unwrapMat.dispose();
    occluderMat.dispose();
    for (const { l } of bakeLights) l.dispose();
  }
}
