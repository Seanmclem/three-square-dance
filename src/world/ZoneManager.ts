import * as THREE from "three";
import { enabledMovers, hasEnabledMover } from "@/world/moverDefs";
import { FloorBuilder } from "@/builders/FloorBuilder";
import { WallBuilder } from "@/builders/WallBuilder";
import { PlatformBuilder, type CutInfo } from "@/builders/PlatformBuilder";
import { StairBuilder } from "@/builders/StairBuilder";
import { levelAtHeight, onActiveLevel, setAllLevelsActive } from "@/world/levels";
import { LadderBuilder } from "@/builders/LadderBuilder";
import { ShapeBuilder } from "@/builders/ShapeBuilder";
import { ColliderBuilder } from "@/physics/ColliderBuilder";
import { physicsWorld } from "@/physics/PhysicsWorld";
import { defaultColliderFromAABB } from "@/physics/attachedColliderMath";
import { assetManager } from "@/core/AssetManager";
import { groupWallRuns, buildNodesMap } from "@/utils/wallRuns";
import { createVolumeFillMaterial } from "@/world/volumeFillMaterial";
import { volumeExtents, volumeGeometry } from "@/world/volumeShape";
import { gameState } from "@/scripting/GameState";
import { despawnedKey } from "@/scripting/entityState";
import { fadeMeshes, cancelAllFades } from "@/world/meshFade";
import { buildOverlayDecalMesh, decalProjectorBox, type DecalTextures } from "@/world/decals/DecalBuilder";
import { makeSurfaceDecalMaterial, updateSurfaceDecalUniforms, slotFromDecal, MAX_SURFACE_DECALS } from "@/world/decals/surfaceDecals";
import { Lightmaps, canBakeLight } from "@/world/lightmap/Lightmaps";
import type { ObjectPlacer } from "@/preview/ObjectPlacer";
import type { MoverSystem } from "@/world/MoverSystem";
import type { EventBus } from "@/core/EventBus";
import type { WorldState } from "@/world/WorldState";
import type { FloorDef, FloorMeshDef, WallDef, ZoneDef, PlatformDef, StairDef, LadderDef, ShapeDef, WorldObject, TriggerVolume, DecalDef, LightDef, LightmapStatus, ShadowSlotStatus } from "@/types";
import { isGameplayMode } from "@/types";
import type RAPIER from "@dimforge/rapier3d-compat";

/** How far below the world a despawned entity's physics body is parked (m). */
const PARK_DEPTH = 2000;

// A run is one or more compatible walls merged into a single mesh.
interface RunEntry {
  mesh:       THREE.Mesh;
  colliders:  RAPIER.Collider[];
  wallIds:    string[];
  trimMeshes: THREE.Mesh[];
}

interface PlatformEntry {
  meshes:   THREE.Mesh[];
  collider: RAPIER.Collider;
}

interface StairEntry {
  group:     THREE.Group;
  meshes:    THREE.Mesh[];
  colliders: RAPIER.Collider[];
  def:       StairDef;
}

interface LadderEntry {
  meshes:    THREE.Mesh[];
  colliders: RAPIER.Collider[];
  sensors:   RAPIER.Collider[];
  def:       LadderDef;
}

interface ShapeEntry {
  meshes:   THREE.Mesh[];   // [cap, side] — same transform, same editorId
  collider: RAPIER.Collider | null;
}

interface LightEntry {
  light:  THREE.PointLight | THREE.SpotLight | THREE.DirectionalLight;
  marker: THREE.Group;      // editor pick proxy (hideInGame)
  def:    LightDef;         // authored def (flicker params, base intensity)
  bounce: THREE.PointLight | null;   // fake bounce fill (def.bounce > 0); follows the light's intensity
  // Runtime flicker/scripting state (reset by _restoreLightStates)
  scriptOff:   boolean;     // light_off'd by a script — flicker paused, stays dark
  flickerT:    number;      // elapsed flicker clock (s)
  electricOn:  boolean;     // electric style: current on/off phase
  electricNext: number;     // electric style: clock time of the next flip
  // Shadow budget (Phase 90 A). light.intensity = base × fade; a light (or bounce) with
  // no shadow slot fades to 0 so it never shines through a floor unshadowed.
  base:        number;      // intensity before the fade (authored, flicker, script on/off)
  fade:        number;      // 0..1, the light's slot fade
  bounceFade:  number;      // 0..1, the bounce fill's slot fade
  fresh:       boolean;     // just built: the next assignment snaps instead of fading
}

interface ZoneEntry {
  group:          THREE.Group;
  floorsGroup:    THREE.Group;
  wallsGroup:     THREE.Group;
  platformsGroup: THREE.Group;
  stairsGroup:    THREE.Group;
  laddersGroup:   THREE.Group;
  shapesGroup:    THREE.Group;
  objectsGroup:   THREE.Group;
  lightsGroup:    THREE.Group;
  // keyed by floor.id
  floorColliders: Map<string, RAPIER.Collider>;
  // Multiple wallIds can map to the same RunEntry (all walls in a merged run)
  wallData:       Map<string, RunEntry>;
  platformEntries: Map<string, PlatformEntry>;
  stairEntries:    Map<string, StairEntry>;
  ladderEntries:   Map<string, LadderEntry>;
  shapeEntries:    Map<string, ShapeEntry>;
  objectMeshes:    Map<string, THREE.Object3D>;
  // Attached colliders per placed object (explicit colliders[] or the implicit auto-box)
  objectColliders: Map<string, RAPIER.Collider[]>;
  lightEntries:    Map<string, LightEntry>;
}

/** Spot/directional aim vector from pitch/yaw degrees (yaw 0 = -Z, pitch 90 = down). */
function lightAimDir(def: LightDef): THREE.Vector3 {
  const pitch = THREE.MathUtils.degToRad(def.pitchDeg ?? 90);
  const yaw   = THREE.MathUtils.degToRad(def.yawDeg ?? 0);
  const h     = Math.cos(pitch);
  return new THREE.Vector3(-Math.sin(yaw) * h, -Math.sin(pitch), -Math.cos(yaw) * h);
}


function makeStairGroup(stairId: string, zoneId: string): THREE.Group {
  const g = new THREE.Group();
  g.userData = { editorId: stairId, editorType: "stair", zoneId, selectable: false };
  return g;
}

// If a floor's floorMesh has nodeIds, resolve them to current node positions.
function resolveFloorMesh(floorMesh: FloorMeshDef, zone: ZoneDef): FloorMeshDef {
  if (!floorMesh.nodeIds?.length) return floorMesh;
  const points = floorMesh.nodeIds.map(id => {
    const n = zone.nodes.find(nn => nn.id === id);
    return n ? { x: n.x, z: n.z } : { x: 0, z: 0 };
  });
  return { ...floorMesh, points };
}

// A node-backed platform's nodes are authoritative; its points/size/position are a
// derived cache that can go stale (e.g. after a node drag). Re-derive them from the
// current node positions so cold load matches the rebuild path.
function resolvePlatformNodes(platform: PlatformDef, zone: ZoneDef): PlatformDef {
  if (!platform.nodeIds?.length) return platform;
  const pts = platform.nodeIds
    .map(id => zone.nodes.find(n => n.id === id))
    .filter((n): n is NonNullable<typeof n> => n != null)
    .map(n => ({ x: n.x, z: n.z }));
  if (pts.length < 3) return platform;
  const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
  const cz = pts.reduce((s, p) => s + p.z, 0) / pts.length;
  const xs = pts.map(p => p.x), zs = pts.map(p => p.z);
  return {
    ...platform,
    points:   pts,
    position: { ...platform.position, x: cx, z: cz },
    size: {
      width: Math.max(Math.max(...xs) - Math.min(...xs), 0.5),
      depth: Math.max(Math.max(...zs) - Math.min(...zs), 0.5),
    },
  };
}

/** Shadow setup shared by a placed light and its bounce fill (which must be
 *  blocked by the same floors and walls, or it shines through them). */
function configureShadow(light: THREE.PointLight | THREE.SpotLight | THREE.DirectionalLight, def: LightDef): void {
  light.castShadow = def.castShadow;
  if (def.castShadow) {
    light.shadow.mapSize.set(512, 512);   // modest — these can multiply (perf, TESTING.md §7)
    // Point / spot: no depth bias. Their range is short (far = range), so even
    // -0.001 detached the shadow enough to leak a bright line along every
    // crease above the light (a landing meeting its wall); PCF soft keeps
    // acne off without it.
    light.shadow.bias = light instanceof THREE.DirectionalLight ? -0.001 : 0;
    if (light instanceof THREE.DirectionalLight) {
      const sc = light.shadow.camera;
      sc.near = 0.5; sc.far = 100;
      sc.left = -20; sc.right = 20; sc.top = 20; sc.bottom = -20;
    } else {
      light.shadow.camera.far = def.range || 50;
    }
    if (def.staticShadow) {
      // Render the map once, then freeze — _refreshStaticShadows re-pokes it
      // when zone geometry rebuilds. Movers won't update a frozen shadow.
      light.shadow.autoUpdate = false;
      light.shadow.needsUpdate = true;
    }
  }
}

export class ZoneManager {
  private readonly _loadedZones = new Map<string, ZoneEntry>();
  private readonly _unsubs: Array<() => void> = [];

  // Door sensor colliders for preview mode proximity detection
  private readonly _doorSensors   = new Map<number, string>();           // handle → linkedZoneId
  private readonly _doorColliders = new Map<string, RAPIER.Collider[]>(); // zoneId → colliders

  // Trigger volume sensors
  private readonly _volumeSensors   = new Map<number, string>();           // handle → volumeId
  private readonly _ladderSensors   = new Map<number, string>();           // handle → ladderId (climb column + top-lip zone)
  private readonly _volumeColliders = new Map<string, RAPIER.Collider[]>(); // zoneId → colliders
  private readonly _volumeMeshes    = new Map<string, THREE.LineSegments[]>(); // zoneId → wireframes
  private readonly _volumeFills     = new Map<string, THREE.Mesh[]>();      // zoneId → gradient fills
  private readonly _animatedVolumeMats = new Set<THREE.ShaderMaterial>();   // fills with animate on
  private readonly _hoveredVolumeId  = new Map<string, string | null>();   // zoneId → hovered id
  private readonly _selectedVolumeId = new Map<string, string | null>();   // zoneId → selected id

  // Overlay decal meshes — zoneId → decalId → world-space DecalGeometry mesh
  private readonly _decalMeshes = new Map<string, Map<string, THREE.Mesh>>();

  // Surface-effect decal patches (Phase 21) — meshes whose material is a cloned,
  // shader-patched copy of the base. `original` is restored when the last decal leaves.
  private readonly _surfacePatches = new Map<string, Map<THREE.Mesh, {
    original: THREE.Material; ownedBefore: boolean; decalIds: string[];
  }>>();

  // Non-object entities hidden by a script despawn_object this preview run; restored on preview:stop.
  private readonly _despawnedIds = new Set<string>();
  // Pending faded-despawn collider-off timers; cleared on preview:stop.
  private _despawnTimers: ReturnType<typeof setTimeout>[] = [];
  // Volume interior fills render in the EDITOR only (screen-covering translucent
  // overdraw is measurable GPU cost in play modes); tracked for rebuilds mid-preview.
  private _inPreview = false;
  // True while a gameplay-mode preview has hideInGame meshes hidden — spawn_object
  // must not re-show a trigger volume's editor wireframe mid-game.
  private _hideInGameActive = false;

  get doorSensorMap():   ReadonlyMap<number, string> { return this._doorSensors; }
  get volumeSensorMap(): Map<number, string>          { return this._volumeSensors; }
  get ladderSensorMap(): Map<number, string>          { return this._ladderSensors; }

  // Pending wall rebuild requests — coalesced per microtask to avoid concurrent async races
  private readonly _pendingRebuild = new Map<string, Set<string>>();
  private _rebuildScheduled = false;

  // Serializes _rebuildWallBatch/_removeWall: both mutate wallData/wallsGroup across
  // awaits, and two in flight at once each rebuild the same surviving run → stacked
  // duplicate meshes + an orphan (undoing a wall split emits wall:updated AND
  // wall:removed in one tick and hit exactly that).
  private _wallOpChain: Promise<void> = Promise.resolve();

  // Pending polygon-platform rebuild requests — same coalescing pattern
  private readonly _pendingPlatformRebuild = new Map<string, Set<string>>();
  private _platformRebuildScheduled = false;

  // Pending floor rebuild requests — same coalescing pattern
  private readonly _pendingFloorRebuild = new Map<string, Set<string>>();
  private _floorRebuildScheduled = false;

  // Pending decal re-projections (dirty on target *:rebuilt) — same coalescing pattern
  private readonly _pendingDecalRebuild = new Map<string, Set<string>>();
  private _decalRebuildScheduled = false;

  // Cancellation tokens — increment on each new build; stale async results are discarded
  private readonly _platformBuildTokens = new Map<string, number>();
  private readonly _shapeBuildTokens    = new Map<string, number>();

  // Editor-only group visibility — group ids the user has hidden via the Groups panel
  private readonly _hiddenGroups = new Set<string>();

  // Authored light flicker runs only between preview:start/stop (mover precedent)
  private _flickerActive = false;

  // Shadow budget (Phase 90 A): see _assignShadowSlots.
  private _shadowDirty = true;
  private _shadowTexLimit = 16;                 // MAX_TEXTURE_IMAGE_UNITS, set by the host
  private readonly _shadowFocusAt = new THREE.Vector3(Infinity, 0, 0);
  private _shadowRecheckT = 0;
  private _shadowFading = false;
  private _shadowSlots = 0;
  private _shadowStatusKey = "";
  private _shadowStatus: ShadowSlotStatus = { slots: 0, used: 0, wanted: 0, active: [], waiting: [] };

  // Baked lighting (Phase 90 C). Idle, and free, unless the scene has a bake.
  private readonly _lightmaps = new Lightmaps(() => this._refreshBake());
  private _bakeLive = false;   // the bake stands in for its baked lights right now
  /** The game's folder URL (lightmap images live beside the scenes); set by the host. */
  gameBaseUrl: () => string | null = () => null;

  // Floor dimming state (non-active levels rendered translucent). Editor-only:
  // never active in the runtime shell (only the editor calls enableLevelDimming),
  // and suspended while preview/game is running.
  private _activeLevel = 0;
  private _levelDimming = false;
  private _dimSuspended = false;
  private _showAllLevels = false;   // top bar "All floors" toggle: no dimming at all
  private readonly _dimmedMeshes = new Map<THREE.Mesh, THREE.Material>();
  private readonly _dimMaterials = new Set<THREE.Material>();

  // Editor-ghosted platforms (PlatformDef.editorGhost — see-through ceilings, Phase 38).
  // Never active in the runtime shell: only the editor calls enableEditorGhosts().
  private _editorGhosts = false;
  private _ghostsSolid  = false;   // preview/game running → ghosts render solid
  private readonly _ghostedMeshes = new Map<THREE.Mesh, THREE.Material>();
  private readonly _ghostMaterials = new Set<THREE.Material>();

  constructor(
    private readonly _scene:        THREE.Scene,
    private readonly _worldState:   WorldState,
    private readonly _bus:          EventBus,
    private readonly _objectPlacer: ObjectPlacer,
    private readonly _movers:       MoverSystem,
  ) {}

  // ── Mover registration (Phase 31) ─────────────────────────────────────────
  // Called after a builder finished posing meshes; rest poses are captured from
  // the live transforms. `register` overwrites, so rebuild paths re-register
  // with the fresh meshes/body automatically.

  private _syncPlatformMover(platform: PlatformDef, meshes: THREE.Mesh[], moverBody?: RAPIER.RigidBody): void {
    // moverBody absent = mover disabled, or a CSG-cut/polygon platform (world-
    // space-baked geometry — excluded from movers, see PlatformBuilder).
    if (!moverBody || !hasEnabledMover(platform)) return;
    const a = ((platform.rotation?.y ?? 0) * Math.PI) / 180;
    this._movers.register(platform.id, enabledMovers(platform), meshes, moverBody,
      platform.position, { x: 0, y: Math.sin(a / 2), z: 0, w: Math.cos(a / 2) });
  }

  private _syncShapeMover(shape: ShapeDef, meshes: THREE.Mesh[], moverBody?: RAPIER.RigidBody): void {
    if (!hasEnabledMover(shape)) return;
    const D2R = Math.PI / 180;
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(
      shape.rotation.x * D2R, shape.rotation.y * D2R, shape.rotation.z * D2R, "XYZ",
    ));
    // moverBody may be null (degenerate hull) — the mesh still animates.
    this._movers.register(shape.id, enabledMovers(shape), meshes, moverBody ?? null, shape.position, q);
  }

  init(): void {
    this._unsubs.push(
      this._bus.on("quality:changed", () => {
        const ids = [...this._loadedZones.keys()];
        for (const id of ids) this.unloadZone(id);
        void Promise.all(ids.map(id => this.loadZone(id)));
      }),
      this._bus.on("floor:select", ({ level }) => {
        this._activeLevel = level;
        this._applyDimming();
      }),
      this._bus.on("floor:added", ({ zoneId, floor }) => {
        void this._addFloor(zoneId, floor);
      }),
      this._bus.on("floor:updated", ({ zoneId, floorId }) => {
        void this._rebuildFloor(zoneId, floorId);
      }),
      this._bus.on("floor:removed", ({ zoneId, floorId }) => {
        this._removeFloor(zoneId, floorId);
      }),
      this._bus.on("wall:added", ({ zoneId, wall }) => {
        this._queueRebuild(zoneId, wall.id);
      }),
      this._bus.on("wall:updated", ({ zoneId, wallId, changes, segmentOnly }) => {
        // Silently sync merge-criteria fields to all run-mates so the run stays
        // together after a shared edit. Skip for per-segment updates (segmentOnly)
        // so individual walls can legitimately diverge and split from the run.
        if (!segmentOnly && (
          changes.material          !== undefined ||
          changes.exteriorMaterial  !== undefined ||
          changes.height            !== undefined ||
          changes.materialOverrides !== undefined
        )) {
          const entry = this._loadedZones.get(zoneId);
          const zone  = this._worldState.zones.get(zoneId);
          if (entry && zone) {
            const re = entry.wallData.get(wallId);
            if (re && re.wallIds.length > 1) {
              const sync: Partial<WallDef> = {};
              if (changes.material          !== undefined) sync.material          = changes.material;
              if (changes.exteriorMaterial  !== undefined) sync.exteriorMaterial  = changes.exteriorMaterial;
              if (changes.height            !== undefined) sync.height            = changes.height;
              if (changes.materialOverrides !== undefined) sync.materialOverrides = changes.materialOverrides;
              for (const id of re.wallIds) {
                if (id === wallId) continue;
                // Route through updateWallSegment (segmentOnly) so the run-mate edit is
                // captured by the open undo transaction; segmentOnly skips re-syncing here.
                if (zone.walls.some(w => w.id === id)) this._worldState.updateWallSegment(zoneId, id, sync);
              }
            }
          }
        }
        this._queueRebuild(zoneId, wallId);
      }),
      this._bus.on("wall:removed", ({ zoneId, wallId }) => {
        this._enqueueWallOp(() => this._removeWall(zoneId, wallId));
      }),
      this._bus.on("node:updated", ({ zoneId, nodeId }) => {
        const zone = this._worldState.zones.get(zoneId);
        if (!zone) return;
        for (const wall of zone.walls) {
          if (wall.startNodeId === nodeId || wall.endNodeId === nodeId)
            this._queueRebuild(zoneId, wall.id);
        }
        for (const floor of zone.floors) {
          if (floor.floorMesh.nodeIds?.includes(nodeId))
            this._queueFloorRebuild(zoneId, floor.id);
        }
        for (const platform of zone.platforms) {
          if (platform.nodeIds?.includes(nodeId))
            this._queuePlatformRebuild(zoneId, platform.id);
        }
      }),
      this._bus.on("platform:added", ({ zoneId, platform }) => {
        void this._addPlatform(zoneId, platform);
      }),
      this._bus.on("platform:updated", ({ zoneId, id }) => {
        void this._rebuildPlatform(zoneId, id);
      }),
      this._bus.on("platform:removed", ({ zoneId, id }) => {
        this._removePlatform(zoneId, id);
        this._reattachVolumes(id);   // attached volumes fall back to static sensors
      }),
      this._bus.on("shape:added", ({ zoneId, shape }) => {
        void this._addShape(zoneId, shape);
      }),
      this._bus.on("shape:updated", ({ zoneId, id }) => {
        void this._rebuildShape(zoneId, id);
      }),
      this._bus.on("shape:removed", ({ zoneId, id }) => {
        this._removeShape(zoneId, id);
        this._reattachVolumes(id);   // attached volumes fall back to static sensors
      }),
      this._bus.on("ladder:added", ({ zoneId, ladder }) => {
        void this._addLadder(zoneId, ladder);
      }),
      this._bus.on("ladder:updated", ({ zoneId, id }) => {
        void this._rebuildLadder(zoneId, id);
      }),
      this._bus.on("ladder:removed", ({ zoneId, id }) => {
        this._removeLadder(zoneId, id);
      }),
      this._bus.on("stair:added", ({ zoneId, stair }) => {
        void this._addStair(zoneId, stair);
      }),
      this._bus.on("stair:updated", ({ zoneId, id }) => {
        void this._rebuildStair(zoneId, id);
      }),
      this._bus.on("stair:removed", ({ zoneId, id }) => {
        const oldDef = this._loadedZones.get(zoneId)?.stairEntries.get(id)?.def;
        this._removeStair(zoneId, id);
        if (oldDef?.csgCutter) void this._rebuildOverlapping(zoneId, oldDef);
      }),
      this._bus.on("object:added", ({ zoneId, object }) => {
        // Re-render frozen shadows after the (async) mesh actually lands in the scene.
        void this._addObject(zoneId, object).then(() => this._refreshStaticShadows(zoneId));
      }),
      this._bus.on("object:removed", ({ zoneId, id }) => {
        this._removeObject(zoneId, id);
        this._reattachVolumes(id);   // attached volumes fall back to static sensors
        this._refreshStaticShadows(zoneId);
      }),
      // Re-origin: the model file changed under an unchanged assetId, so rebuild
      // every placed copy the way remove+add would (mesh, localAABB, colliders).
      this._bus.on("asset:model-updated", ({ assetId }) => {
        for (const zoneId of this._loadedZones.keys()) {
          const objs = this._worldState.zones.get(zoneId)?.objects.filter(o => o.assetId === assetId) ?? [];
          for (const obj of objs) {
            this._removeObject(zoneId, obj.id);
            void this._addObject(zoneId, obj).then(() => this._refreshStaticShadows(zoneId));
          }
        }
      }),
      // Script-driven despawn_object for NON-object entities (platforms, stairs, walls,
      // floors, trigger volumes). Objects are handled by ObjectPlacer; a group target is
      // already fanned out to member ids by ScriptEngine before this fires.
      // With a fade, hide/collider-off happen at fade END (a thing you can still
      // see shouldn't be a ghost); ObjectPlacer fades object meshes, so an object
      // id has no meshes here and just gets the delayed collider-off.
      this._bus.on("object:despawn", ({ id, fade }) => {
        if (fade && fade > 0) {
          const meshes = this._entityMeshes(id);
          if (meshes.length) fadeMeshes(meshes, "out", fade, () => this._despawnEntity(id));
          else this._despawnTimers.push(setTimeout(() => this._despawnEntity(id), fade * 1000));
        } else {
          this._despawnEntity(id);
        }
      }),
      // spawn_object: re-show + re-enable colliders immediately (a materializing
      // thing is solid), then fade the visuals in if asked.
      this._bus.on("object:spawn", ({ id, fade }) => {
        const wasHidden = this._despawnedIds.delete(id);
        if (this._setEntityHidden(id, false) && wasHidden && fade && fade > 0) {
          fadeMeshes(this._entityMeshes(id), "in", fade);
        }
      }),
      this._bus.on("object:updated", ({ id, zoneId, changes }) => {
        // Undo/redo of a prefab re-expansion: the journal collapses remove +
        // re-add of the same id into ONE update whose payload swaps the MODEL
        // (e.g. a tile flips corner↔side when the grid grows). Transform/
        // collider patching can't render that — rebuild the object the way
        // remove+add would have (mesh, colliders, mover, shadows).
        if (changes.assetId) {
          const built = this._loadedZones.get(zoneId)?.objectMeshes.get(id)?.userData["assetId"];
          const obj   = this._worldState.zones.get(zoneId)?.objects.find(o => o.id === id);
          if (obj && built !== undefined && built !== changes.assetId) {
            this._removeObject(zoneId, id);
            void this._addObject(zoneId, { ...obj, ...changes }).then(() => this._refreshStaticShadows(zoneId));
            return;
          }
        }
        // Script move_object targeting a SHAPE (runtime-only, like object moves):
        // local-space geometry means repositioning is a pure transform update on
        // mesh + collider — no rebuild, and WorldState stays untouched by design.
        // Skipped for mover shapes: their collider is parented to a kinematic
        // body (setTranslation would fight it) and the mover owns the transform.
        if (changes.position && !this._movers.has(id)) {
          const she = this._loadedZones.get(zoneId)?.shapeEntries.get(id);
          if (she) {
            const p = changes.position;
            for (const m of she.meshes) m.position.set(p.x, p.y, p.z);
            she.collider?.setTranslation({ x: p.x, y: p.y, z: p.z });
            return;
          }
        }
        // `"colliders" in changes` (not truthiness): clearing the override back to
        // undefined — the object re-tracks the asset default — must also rebuild.
        if (changes.position || changes.rotation || changes.scale || "colliders" in changes || changes.mover || "movers" in changes || "ai" in changes) {
          const entry = this._loadedZones.get(zoneId);
          const obj   = this._worldState.zones.get(zoneId)?.objects.find(o => o.id === id);
          if (entry && obj) {
            this._removeObjectColliders(entry, id);
            // Merge changes over the data so script-driven moves (runtime-only,
            // data untouched) still carry their colliders along.
            this._buildObjectColliders(zoneId, { ...obj, ...changes }, entry);
          }
        }
        if (!changes.properties) return;
        const mesh = this._loadedZones.get(zoneId)?.objectMeshes.get(id);
        if (!mesh) return;
        const interactable = changes.properties.interactable;
        const interactLabel = changes.properties.interactLabel ?? "Interact";
        mesh.userData["interactable"] = interactable;
        mesh.userData["interactLabel"] = interactLabel;
        mesh.traverse(child => {
          child.userData["interactable"] = interactable;
          child.userData["interactLabel"] = interactLabel;
        });
      }),
      this._bus.on("triggervolume:added", ({ zoneId, volume }) => {
        this._addTriggerVolume(zoneId, volume);
      }),
      this._bus.on("triggervolume:updated", ({ zoneId, id, changes }) => {
        this._updateTriggerVolume(zoneId, id, changes);
      }),
      this._bus.on("triggervolume:removed", ({ zoneId, id }) => {
        this._removeSingleVolume(zoneId, id);
      }),
      this._bus.on("triggervolume:hover",  ({ zoneId, id }) => {
        this._hoveredVolumeId.set(zoneId, id);
        this._refreshVolumeHighlights(zoneId);
      }),
      this._bus.on("triggervolume:select", ({ zoneId, id }) => {
        this._selectedVolumeId.set(zoneId, id);
        this._refreshVolumeHighlights(zoneId);
      }),
      this._bus.on("decal:added", ({ zoneId, decal }) => {
        this._enqueueWallOp(() => this._rebuildDecal(zoneId, decal.id));
      }),
      this._bus.on("decal:updated", ({ zoneId, id }) => {
        this._enqueueWallOp(() => this._rebuildDecal(zoneId, id));
      }),
      this._bus.on("decal:removed", ({ zoneId, id }) => {
        // _rebuildDecal with no surviving def = remove the overlay mesh AND reconcile
        // surface patches (restores the shared material when the last stain leaves).
        this._enqueueWallOp(() => this._rebuildDecal(zoneId, id));
      }),
      this._bus.on("light:added", ({ zoneId, light }) => {
        const entry = this._loadedZones.get(zoneId);
        if (entry) this._buildLight(zoneId, light, entry);
        this._refreshBake();
      }),
      this._bus.on("light:updated", ({ zoneId, id }) => {
        const entry = this._loadedZones.get(zoneId);
        const def   = this._worldState.zones.get(zoneId)?.lights?.find(l => l.id === id);
        if (entry && def) this._buildLight(zoneId, def, entry);   // removes the old entry first
        this._refreshBake();
      }),
      this._bus.on("light:removed", ({ zoneId, id }) => {
        const entry = this._loadedZones.get(zoneId);
        if (entry) this._removeLight(entry, id);
        this._refreshBake();
      }),
      this._bus.on("world:baked-lighting", () => this._refreshBake()),
      // light_on/light_off/toggle_light script actions — runtime-only, via intensity
      // (light counts never change → no shader recompiles). Reset on preview:stop.
      this._bus.on("light:set", ({ targetId, op }) => this._setLightOp(targetId, op)),
      // Re-project decals whose footprint touches a rebuilt entity. Regens run
      // through _wallOpChain so they never observe a half-rebuilt run.
      this._bus.on("wall:rebuilt",     ({ zoneId, wallId })     => { this._markDecalsDirty(zoneId, wallId);     this._refreshStaticShadows(zoneId); }),
      this._bus.on("floor:rebuilt",    ({ zoneId, floorId })    => { this._markDecalsDirty(zoneId, floorId);    this._refreshStaticShadows(zoneId); }),
      this._bus.on("platform:rebuilt", ({ zoneId, platformId }) => { this._markDecalsDirty(zoneId, platformId); this._refreshStaticShadows(zoneId); }),
      this._bus.on("stair:rebuilt",    ({ zoneId, stairId })    => { this._markDecalsDirty(zoneId, stairId);    this._refreshStaticShadows(zoneId); }),
      this._bus.on("shape:rebuilt",    ({ zoneId, shapeId })    => { this._markDecalsDirty(zoneId, shapeId);    this._refreshStaticShadows(zoneId); }),
      this._bus.on("group:visibility", ({ groupId, visible }) => {
        if (visible) this._hiddenGroups.delete(groupId);
        else this._hiddenGroups.add(groupId);
        this._applyGroupVisibility();
      }),
      this._bus.on("preview:start", ({ mode }) => {
        this._flickerActive = true;
        this._inPreview = true;
        this._setVolumeFillsVisible(false);
        this._setEditorOnlyVisible(false);
        this._setHiddenWallGhostsVisible(false);
        this._ghostsSolid = true;
        this._dimSuspended = true;
        this._applyDimming();
        if (isGameplayMode(mode)) { this._hideInGameActive = true; this._setHideInGameVisible(false); }
        // Deferred past the rest of the preview:start listener chain: App's
        // handler (registered AFTER us) resets gameState on New Game or
        // restores a save on Continue — the Phase-60 despawn-state read must
        // see those final values, not last run's leftovers. (The runtime is
        // ordering-safe either way: SceneRouter restores before preview.enter.)
        queueMicrotask(() => { if (this._inPreview) this._applyStartHidden(); });
      }),
      this._bus.on("preview:stop",  () => {
        this._flickerActive = false;
        this._inPreview = false;
        this._hideInGameActive = false;
        this._setVolumeFillsVisible(true);
        this._restoreDespawned();
        this._restoreLightStates();
        this._setEditorOnlyVisible(true);
        this._setHiddenWallGhostsVisible(true);
        this._ghostsSolid = false;
        this._dimSuspended = false;
        this._applyDimming();
        this._setHideInGameVisible(true);
      }),
      this._bus.on("history:restore", () => {
        const zoneId = this._worldState.activeZoneId;
        if (!zoneId) return;
        this.unloadZone(zoneId);
        void this.loadZone(zoneId);
      }),
      this._bus.on("zone:enter", ({ zoneId }) => {
        const current = this._worldState.activeZoneId;
        if (zoneId === current) return;
        if (current) this.unloadZone(current);
        this._worldState.setActiveZone(zoneId);
        void this.loadZone(zoneId);
        const zone = this._worldState.zones.get(zoneId);
        if (zone) this._bus.emit("preview:zone-entered", { zoneName: zone.name });
      }),
    );
  }

  private _queueRebuild(zoneId: string, wallId: string): void {
    if (!this._pendingRebuild.has(zoneId))
      this._pendingRebuild.set(zoneId, new Set());
    this._pendingRebuild.get(zoneId)!.add(wallId);

    if (!this._rebuildScheduled) {
      this._rebuildScheduled = true;
      queueMicrotask(() => {
        this._rebuildScheduled = false;
        for (const [zid, ids] of this._pendingRebuild) {
          const snapshot = [...ids];
          this._pendingRebuild.delete(zid);
          this._enqueueWallOp(() => this._rebuildWallBatch(zid, snapshot));
        }
      });
    }
  }

  /** Run wall mesh ops strictly one at a time (see _wallOpChain). */
  private _enqueueWallOp(op: () => Promise<void>): void {
    this._wallOpChain = this._wallOpChain
      .then(() => op())
      .catch(err => { console.error("[ZoneManager] wall op failed", err); });
  }

  private _queuePlatformRebuild(zoneId: string, platformId: string): void {
    if (!this._pendingPlatformRebuild.has(zoneId))
      this._pendingPlatformRebuild.set(zoneId, new Set());
    this._pendingPlatformRebuild.get(zoneId)!.add(platformId);

    if (!this._platformRebuildScheduled) {
      this._platformRebuildScheduled = true;
      queueMicrotask(() => {
        this._platformRebuildScheduled = false;
        for (const [zid, ids] of this._pendingPlatformRebuild) {
          this._pendingPlatformRebuild.delete(zid);
          for (const pid of ids) void this._rebuildPlatform(zid, pid);
        }
      });
    }
  }

  private _queueFloorRebuild(zoneId: string, floorId: string): void {
    if (!this._pendingFloorRebuild.has(zoneId))
      this._pendingFloorRebuild.set(zoneId, new Set());
    this._pendingFloorRebuild.get(zoneId)!.add(floorId);

    if (!this._floorRebuildScheduled) {
      this._floorRebuildScheduled = true;
      queueMicrotask(() => {
        this._floorRebuildScheduled = false;
        for (const [zid, ids] of this._pendingFloorRebuild) {
          this._pendingFloorRebuild.delete(zid);
          for (const fid of ids) void this._rebuildFloor(zid, fid);
        }
      });
    }
  }

  async loadZone(zoneId: string): Promise<void> {
    const zone = this._worldState.zones.get(zoneId);
    if (!zone) { console.warn(`ZoneManager: zone "${zoneId}" not found`); return; }
    if (this._loadedZones.has(zoneId)) return;

    const group          = new THREE.Group();
    group.name           = `zone_${zoneId}`;
    const floorsGroup    = new THREE.Group();
    const wallsGroup     = new THREE.Group();
    const platformsGroup = new THREE.Group();
    const stairsGroup    = new THREE.Group();
    const laddersGroup   = new THREE.Group();
    const shapesGroup    = new THREE.Group();
    const objectsGroup   = new THREE.Group();
    const lightsGroup    = new THREE.Group();
    group.add(floorsGroup, wallsGroup, platformsGroup, stairsGroup, laddersGroup, shapesGroup, objectsGroup, lightsGroup);

    const floorColliders  = new Map<string, RAPIER.Collider>();
    const wallData        = new Map<string, RunEntry>();
    const platformEntries = new Map<string, PlatformEntry>();
    const stairEntries    = new Map<string, StairEntry>();
    const ladderEntries   = new Map<string, LadderEntry>();
    const shapeEntries    = new Map<string, ShapeEntry>();
    const objectMeshes    = new Map<string, THREE.Object3D>();
    const objectColliders = new Map<string, RAPIER.Collider[]>();
    const lightEntries    = new Map<string, LightEntry>();

    // ── Floors ────────────────────────────────────────────────────────────
    const floorsByLevel = new Map<number, typeof zone.floors>();
    for (const floor of zone.floors) {
      if (!floorsByLevel.has(floor.level)) floorsByLevel.set(floor.level, []);
      floorsByLevel.get(floor.level)!.push(floor);
    }
    for (const levFloors of floorsByLevel.values()) {
      for (let i = 0; i < levFloors.length; i++) {
        const floor    = levFloors[i]!;
        const resolved = { ...floor, floorMesh: resolveFloorMesh(floor.floorMesh, zone) };
        const { mesh, collider } = await FloorBuilder.build(resolved, zone.bounds, zoneId, i);
        floorsGroup.add(mesh);
        floorColliders.set(floor.id, collider);
      }
    }

    // ── Walls ─────────────────────────────────────────────────────────────
    const nodesMap = buildNodesMap(zone);
    const runs = groupWallRuns(zone, nodesMap);

    for (const run of runs) {
      const output = run.length > 1
        ? await WallBuilder.buildRun(run, zoneId, zone, nodesMap)
        : await WallBuilder.build(run[0]!, zoneId, zone, nodesMap);
      const entry: RunEntry = {
        mesh:       output.mesh,
        colliders:  output.colliders,
        wallIds:    run.map(w => w.id),
        trimMeshes: output.trimMeshes,
      };
      output.mesh.userData.wallIds = entry.wallIds;
      wallsGroup.add(output.mesh);
      for (const tm of output.trimMeshes) wallsGroup.add(tm);
      for (const w of run) wallData.set(w.id, entry);
    }

    // ── Platforms ─────────────────────────────────────────────────────────
    for (const platform of zone.platforms) {
      const resolved = resolvePlatformNodes(platform, zone);
      const { meshes, collider, moverBody } = await PlatformBuilder.build(resolved, zoneId);
      for (const m of meshes) platformsGroup.add(m);
      platformEntries.set(platform.id, { meshes, collider });
      this._syncPlatformMover(resolved, meshes, moverBody);
    }

    // ── Stairs ────────────────────────────────────────────────────────────
    for (const stair of zone.stairs) {
      const { meshes, colliders } = await StairBuilder.build(stair, zoneId, y => levelAtHeight(zone, y));
      const stairGroup = makeStairGroup(stair.id, zoneId);
      for (const m of meshes) stairGroup.add(m);
      stairsGroup.add(stairGroup);
      stairEntries.set(stair.id, { group: stairGroup, meshes, colliders, def: stair });
    }

    // ── Ladders ───────────────────────────────────────────────────────────
    for (const ladder of zone.ladders ?? []) {
      const { meshes, colliders, sensors } = await LadderBuilder.build(ladder, zoneId);
      for (const m of meshes) laddersGroup.add(m);
      ladderEntries.set(ladder.id, { meshes, colliders, sensors, def: ladder });
      for (const s of sensors) this._ladderSensors.set(s.handle, ladder.id);
    }

    // ── Shapes ────────────────────────────────────────────────────────────
    for (const shape of zone.shapes ?? []) {
      const { meshes, collider, moverBody } = await ShapeBuilder.build(shape, zoneId);
      for (const m of meshes) shapesGroup.add(m);
      shapeEntries.set(shape.id, { meshes, collider });
      this._syncShapeMover(shape, meshes, moverBody);
    }

    // ── Objects ───────────────────────────────────────────────────────────
    for (const obj of zone.objects) {
      const mesh = await this._objectPlacer.build(obj, zoneId);
      objectsGroup.add(mesh); objectMeshes.set(obj.id, mesh);
    }

    this._scene.add(group);
    const zoneEntry: ZoneEntry = {
      group, floorsGroup, wallsGroup, platformsGroup, stairsGroup, laddersGroup, shapesGroup, objectsGroup, lightsGroup,
      floorColliders, wallData, platformEntries, stairEntries, ladderEntries, shapeEntries, objectMeshes, objectColliders, lightEntries,
    };

    // ── Lights ────────────────────────────────────────────────────────────
    // A current bake replaces its baked lights (they're never added to the scene).
    this._lightmaps.setRef(this._worldState.world?.bakedLighting, this.gameBaseUrl());
    this._bakeLive = this._lightmaps.lightsCurrent(this._sceneLights());
    for (const light of zone.lights ?? []) this._buildLight(zoneId, light, zoneEntry);
    this._loadedZones.set(zoneId, zoneEntry);
    for (const obj of zone.objects) this._buildObjectColliders(zoneId, obj, zoneEntry);

    this._registerDoorSensors(zoneId);
    this._buildTriggerVolumes(zoneId, zone, group);

    // Second pass: apply CSG cuts from any stairs with cutters
    for (const stair of zone.stairs) {
      if (stair.csgCutter) await this._rebuildOverlapping(zoneId, stair);
    }

    // Decals project onto the final (CSG-cut) geometry, so build them last.
    await this._buildDecals(zoneId, zone);
    await this._refreshSurfaceDecals(zoneId);

    // Apply current dimming level after loading
    this._applyDimming();
    if (this._hiddenGroups.size > 0) this._applyGroupVisibility();

    // Zone geometry is now in the scene — let editor helpers (node dots / edge lines)
    // build themselves. _buildZone emits no per-entity rebuild event, so without this
    // NodeDragger never refreshes on a cold load.
    this._bus.emit("zone:loaded", { zoneId });
  }

  unloadZone(zoneId: string): void {
    const entry = this._loadedZones.get(zoneId);
    if (!entry) return;

    // Movers first — their kinematic bodies are freed by the collider removals below.
    for (const id of entry.platformEntries.keys()) this._movers.unregister(id);
    for (const id of entry.shapeEntries.keys())    this._movers.unregister(id);
    for (const id of entry.objectMeshes.keys())    this._movers.unregister(id);

    this._removeDoorSensors(zoneId);
    this._removeTriggerVolumes(zoneId);

    entry.floorColliders.forEach(c => physicsWorld.removeCollider(c));
    entry.floorColliders.clear();

    // Use Set to avoid double-disposing shared RunEntry instances
    const uniqueRuns = new Set(entry.wallData.values());
    for (const re of uniqueRuns) {
      re.colliders.forEach(c => physicsWorld.removeCollider(c));
    }

    for (const pe of entry.platformEntries.values()) {
      physicsWorld.removeCollider(pe.collider);
    }

    for (const se of entry.stairEntries.values()) {
      se.colliders.forEach(c => physicsWorld.removeCollider(c));
    }

    for (const le of entry.ladderEntries.values()) {
      for (const s of le.sensors) this._ladderSensors.delete(s.handle);
      [...le.colliders, ...le.sensors].forEach(c => physicsWorld.removeCollider(c));
    }

    for (const she of entry.shapeEntries.values()) {
      if (she.collider) physicsWorld.removeCollider(she.collider);
    }

    // Free light shadow-map resources; meshes/materials go with the group traverse below.
    for (const le of entry.lightEntries.values()) { le.light.dispose(); le.bounce?.dispose(); }
    this._shadowDirty = true;

    for (const id of entry.objectMeshes.keys()) {
      this._objectPlacer.remove(id);
    }
    for (const id of [...entry.objectColliders.keys()]) {
      this._removeObjectColliders(entry, id);
    }

    // Clear any dimming references for this zone's meshes
    entry.group.traverse(child => {
      if (child instanceof THREE.Mesh) {
        const orig = this._dimmedMeshes.get(child);
        if (orig !== undefined) {
          // Restore before disposal to avoid leaking dim clone
          child.material = orig;
          this._dimmedMeshes.delete(child);
        }
      }
    });

    this._scene.remove(entry.group);
    entry.group.traverse(child => {
      if (child instanceof THREE.Mesh || child instanceof THREE.Line) {
        child.geometry.dispose();
        if ((child.userData as { _ownsMaterial?: boolean })._ownsMaterial)
          (child.material as THREE.Material).dispose();
      }
    });
    // Decal meshes live in entry.group (disposed by the traverse above) — just drop the map.
    // Surface-patched clones are _ownsMaterial:true, so the traverse disposed them too.
    this._decalMeshes.delete(zoneId);
    this._surfacePatches.delete(zoneId);
    this._loadedZones.delete(zoneId);

    // Dispose any dim-cloned materials that are now orphaned
    this._pruneDimMaterials();
    if (this._lightmaps.ref) this._lightmaps.apply(this.bakeSurfaces());   // drops this zone's copies
  }

  // ── Floor helpers ─────────────────────────────────────────────────────────

  private async _addFloor(zoneId: string, floor: FloorDef): Promise<void> {
    const entry = this._loadedZones.get(zoneId);
    const zone  = this._worldState.zones.get(zoneId);
    if (!entry || !zone) return;

    const levelIndex = zone.floors.filter(f => f.level === floor.level).indexOf(floor);
    const resolved   = { ...floor, floorMesh: resolveFloorMesh(floor.floorMesh, zone) };
    const cutters    = this._getStairCuttersForFloor(zoneId, resolved);
    const { mesh, collider } = await FloorBuilder.build(resolved, zone.bounds, zoneId, levelIndex, cutters);
    for (const c of cutters) { c.geometry.dispose(); (c.material as THREE.Material).dispose(); }
    entry.floorsGroup.add(mesh);
    entry.floorColliders.set(floor.id, collider);
    this._applyDimming();
    this._bus.emit("floor:rebuilt", { zoneId, floorId: floor.id });
  }

  private async _rebuildFloor(zoneId: string, floorId: string): Promise<void> {
    const entry = this._loadedZones.get(zoneId);
    const zone  = this._worldState.zones.get(zoneId);
    if (!entry || !zone) return;

    // Remove old mesh
    const toRemove: THREE.Mesh[] = [];
    entry.floorsGroup.traverse(child => {
      if (child instanceof THREE.Mesh && child.userData["editorId"] === floorId)
        toRemove.push(child);
    });
    for (const mesh of toRemove) {
      const origMat = this._dimmedMeshes.get(mesh);
      if (origMat) { mesh.material = origMat; this._dimmedMeshes.delete(mesh); }
      mesh.geometry.dispose();
      if ((mesh.userData as { _ownsMaterial?: boolean })._ownsMaterial)
        (mesh.material as THREE.Material).dispose();
      entry.floorsGroup.remove(mesh);
    }

    const oldCollider = entry.floorColliders.get(floorId);
    if (oldCollider) { physicsWorld.removeCollider(oldCollider); entry.floorColliders.delete(floorId); }

    const floor = zone.floors.find(f => f.id === floorId);
    if (!floor) return;

    const levelIndex = zone.floors.filter(f => f.level === floor.level).indexOf(floor);
    const resolved   = { ...floor, floorMesh: resolveFloorMesh(floor.floorMesh, zone) };
    const cutters    = this._getStairCuttersForFloor(zoneId, resolved);
    const { mesh, collider } = await FloorBuilder.build(resolved, zone.bounds, zoneId, levelIndex, cutters);
    for (const c of cutters) { c.geometry.dispose(); (c.material as THREE.Material).dispose(); }
    entry.floorsGroup.add(mesh);
    entry.floorColliders.set(floorId, collider);
    this._applyDimming();
    this._bus.emit("floor:rebuilt", { zoneId, floorId });
  }

  private _removeFloor(zoneId: string, floorId: string): void {
    const entry = this._loadedZones.get(zoneId);
    if (!entry) return;

    const toRemove: THREE.Mesh[] = [];
    entry.floorsGroup.traverse(child => {
      if (child instanceof THREE.Mesh && child.userData["editorId"] === floorId)
        toRemove.push(child);
    });
    for (const mesh of toRemove) {
      const origMat = this._dimmedMeshes.get(mesh);
      if (origMat) { mesh.material = origMat; this._dimmedMeshes.delete(mesh); }
      mesh.geometry.dispose();
      if ((mesh.userData as { _ownsMaterial?: boolean })._ownsMaterial)
        (mesh.material as THREE.Material).dispose();
      entry.floorsGroup.remove(mesh);
    }

    const oldCollider = entry.floorColliders.get(floorId);
    if (oldCollider) { physicsWorld.removeCollider(oldCollider); entry.floorColliders.delete(floorId); }

    this._applyDimming();
  }

  // ── Wall helpers ──────────────────────────────────────────────────────────

  private async _rebuildWallBatch(zoneId: string, wallIds: string[]): Promise<void> {
    const entry = this._loadedZones.get(zoneId);
    const zone  = this._worldState.zones.get(zoneId);
    if (!entry || !zone) return;

    const affectedWallIds = new Set<string>(wallIds);
    for (const wallId of wallIds) {
      const w = zone.walls.find(w => w.id === wallId);
      if (!w) continue;
      for (const other of zone.walls) {
        if (other.id === wallId) continue;
        if (
          other.startNodeId === w.startNodeId || other.endNodeId === w.startNodeId ||
          other.startNodeId === w.endNodeId   || other.endNodeId === w.endNodeId
        ) affectedWallIds.add(other.id);
      }
    }

    const runEntriesToRemove = new Set<RunEntry>();
    for (const wid of affectedWallIds) {
      const re = entry.wallData.get(wid);
      if (re) {
        runEntriesToRemove.add(re);
        for (const id of re.wallIds) affectedWallIds.add(id);
      }
    }

    for (const re of runEntriesToRemove) {
      re.colliders.forEach(c => physicsWorld.removeCollider(c));
      // Restore dim if needed before disposal
      const origMat = this._dimmedMeshes.get(re.mesh);
      if (origMat) { re.mesh.material = origMat; this._dimmedMeshes.delete(re.mesh); }
      re.mesh.geometry.dispose();
      if ((re.mesh.userData as { _ownsMaterial?: boolean })._ownsMaterial)
        (re.mesh.material as THREE.Material).dispose();
      entry.wallsGroup.remove(re.mesh);
      for (const tm of re.trimMeshes) {
        const origTrim = this._dimmedMeshes.get(tm);
        if (origTrim) { tm.material = origTrim; this._dimmedMeshes.delete(tm); }
        entry.wallsGroup.remove(tm);
        tm.geometry.dispose();
        if ((tm.userData as { _ownsMaterial?: boolean })._ownsMaterial)
          (tm.material as THREE.Material).dispose();
      }
      for (const id of re.wallIds) entry.wallData.delete(id);
    }

    const nodesMap = buildNodesMap(zone);
    const allRuns  = groupWallRuns(zone, nodesMap);
    const newRuns  = allRuns.filter(r => r.some(w => affectedWallIds.has(w.id)));

    for (const run of newRuns) {
      const output = run.length > 1
        ? await WallBuilder.buildRun(run, zoneId, zone, nodesMap)
        : await WallBuilder.build(run[0]!, zoneId, zone, nodesMap);
      const newEntry: RunEntry = {
        mesh:       output.mesh,
        colliders:  output.colliders,
        wallIds:    run.map(w => w.id),
        trimMeshes: output.trimMeshes,
      };
      output.mesh.userData.wallIds = newEntry.wallIds;
      entry.wallsGroup.add(output.mesh);
      for (const tm of output.trimMeshes) entry.wallsGroup.add(tm);
      for (const w of run) entry.wallData.set(w.id, newEntry);
    }

    this._registerDoorSensors(zoneId);
    this._applyDimming();
    for (const wallId of wallIds) this._bus.emit("wall:rebuilt", { zoneId, wallId });
  }

  private async _removeWall(zoneId: string, wallId: string): Promise<void> {
    const entry = this._loadedZones.get(zoneId);
    const zone  = this._worldState.zones.get(zoneId);
    if (!entry) return;

    const re = entry.wallData.get(wallId);
    if (!re) return;

    const survivingIds = re.wallIds.filter(
      id => id !== wallId && (zone?.walls.some(w => w.id === id) ?? false),
    );

    re.colliders.forEach(c => physicsWorld.removeCollider(c));
    const origMat = this._dimmedMeshes.get(re.mesh);
    if (origMat) { re.mesh.material = origMat; this._dimmedMeshes.delete(re.mesh); }
    re.mesh.geometry.dispose();
    if ((re.mesh.userData as { _ownsMaterial?: boolean })._ownsMaterial)
      (re.mesh.material as THREE.Material).dispose();
    entry.wallsGroup.remove(re.mesh);
    for (const tm of re.trimMeshes) {
      const origTrim = this._dimmedMeshes.get(tm);
      if (origTrim) { tm.material = origTrim; this._dimmedMeshes.delete(tm); }
      entry.wallsGroup.remove(tm);
      tm.geometry.dispose();
      if ((tm.userData as { _ownsMaterial?: boolean })._ownsMaterial)
        (tm.material as THREE.Material).dispose();
    }
    for (const id of re.wallIds) entry.wallData.delete(id);

    if (survivingIds.length > 0 && zone) {
      const nodesMap = buildNodesMap(zone);
      const allRuns  = groupWallRuns(zone, nodesMap);
      const newRuns  = allRuns.filter(r => r.some(w => survivingIds.includes(w.id)));
      for (const run of newRuns) {
        const output = run.length > 1
          ? await WallBuilder.buildRun(run, zoneId, zone, nodesMap)
          : await WallBuilder.build(run[0]!, zoneId, zone, nodesMap);
        // Stale check: walls may have been removed from WorldState while awaiting rebuild
        if (!run.some(w => zone.walls.some(zw => zw.id === w.id))) {
          output.mesh.geometry.dispose();
          if ((output.mesh.userData as { _ownsMaterial?: boolean })._ownsMaterial)
            (output.mesh.material as THREE.Material).dispose();
          for (const tm of output.trimMeshes) tm.geometry.dispose();
          output.colliders.forEach(c => physicsWorld.removeCollider(c));
          continue;
        }
        const newEntry: RunEntry = {
          mesh:       output.mesh,
          colliders:  output.colliders,
          wallIds:    run.map(w => w.id),
          trimMeshes: output.trimMeshes,
        };
        entry.wallsGroup.add(output.mesh);
        for (const tm of output.trimMeshes) entry.wallsGroup.add(tm);
        for (const w of run) entry.wallData.set(w.id, newEntry);
      }
    }
    this._applyDimming();
  }

  // ── Platform helpers ──────────────────────────────────────────────────────

  private async _addPlatform(zoneId: string, platform: PlatformDef): Promise<void> {
    const entry = this._loadedZones.get(zoneId);
    if (!entry) return;
    const cutters = this._getStairCuttersForPlatform(zoneId, platform);
    const { meshes, collider, moverBody } = await PlatformBuilder.build(platform, zoneId, cutters);
    for (const c of cutters) { c.mesh.geometry.dispose(); (c.mesh.material as THREE.Material).dispose(); }
    for (const m of meshes) entry.platformsGroup.add(m);
    entry.platformEntries.set(platform.id, { meshes, collider });
    this._syncPlatformMover(platform, meshes, moverBody);
    this._reattachVolumes(platform.id);
    this._applyDimming();
    this._bus.emit("platform:rebuilt", { zoneId, platformId: platform.id });
  }

  private async _rebuildPlatform(zoneId: string, platformId: string): Promise<void> {
    const zone = this._worldState.zones.get(zoneId);
    if (!zone) return;

    // Claim a token — any older in-flight build for this platform is now stale
    const myToken = (this._platformBuildTokens.get(platformId) ?? 0) + 1;
    this._platformBuildTokens.set(platformId, myToken);

    const platform = zone.platforms.find(p => p.id === platformId);
    if (!platform) return;

    // Resolve polygon vertices from current node positions (synchronous, before the await)
    const resolved = resolvePlatformNodes(platform, zone);

    // Compute cutter meshes before the async gap so we read current stair state
    const cutters = this._getStairCuttersForPlatform(zoneId, resolved);

    // Build the geometry/material (potentially async due to material loading)
    const { meshes, collider, moverBody } = await PlatformBuilder.build(resolved, zoneId, cutters);
    for (const c of cutters) { c.mesh.geometry.dispose(); (c.mesh.material as THREE.Material).dispose(); }

    // If a newer rebuild started while we were awaiting, discard this stale result
    if (this._platformBuildTokens.get(platformId) !== myToken) {
      for (const m of meshes) {
        m.geometry.dispose();
        if ((m.userData as { _ownsMaterial?: boolean })._ownsMaterial)
          (m.material as THREE.Material).dispose();
      }
      physicsWorld.removeCollider(collider);
      return;
    }

    // Atomically swap: remove old mesh then add the fresh one
    const entry = this._loadedZones.get(zoneId);
    if (!entry) return;
    this._removePlatform(zoneId, platformId);
    for (const m of meshes) entry.platformsGroup.add(m);
    entry.platformEntries.set(platformId, { meshes, collider });
    this._syncPlatformMover(resolved, meshes, moverBody);
    this._reattachVolumes(platformId);
    this._applyDimming();
    this._bus.emit("platform:rebuilt", { zoneId, platformId });
  }

  private _removePlatform(zoneId: string, platformId: string): void {
    const entry = this._loadedZones.get(zoneId);
    if (!entry) return;

    const pe = entry.platformEntries.get(platformId);
    if (!pe) return;

    this._movers.unregister(platformId);
    physicsWorld.removeCollider(pe.collider);
    for (const mesh of pe.meshes) {
      const orig = this._dimmedMeshes.get(mesh);
      if (orig) { mesh.material = orig; this._dimmedMeshes.delete(mesh); }
      const ghostOrig = this._ghostedMeshes.get(mesh);
      if (ghostOrig) {
        this._ghostMaterials.delete(mesh.material as THREE.Material);
        (mesh.material as THREE.Material).dispose();
        mesh.material = ghostOrig;
        this._ghostedMeshes.delete(mesh);
      }
      entry.platformsGroup.remove(mesh);
      mesh.geometry.dispose();
      if ((mesh.userData as { _ownsMaterial?: boolean })._ownsMaterial)
        (mesh.material as THREE.Material).dispose();
    }
    entry.platformEntries.delete(platformId);
  }

  // ── Shape helpers ─────────────────────────────────────────────────────────

  private async _addShape(zoneId: string, shape: ShapeDef): Promise<void> {
    const entry = this._loadedZones.get(zoneId);
    if (!entry) return;
    const { meshes, collider, moverBody } = await ShapeBuilder.build(shape, zoneId);
    for (const m of meshes) entry.shapesGroup.add(m);
    entry.shapeEntries.set(shape.id, { meshes, collider });
    this._syncShapeMover(shape, meshes, moverBody);
    this._reattachVolumes(shape.id);
    this._applyDimming();
    this._bus.emit("shape:rebuilt", { zoneId, shapeId: shape.id });
  }

  private async _rebuildShape(zoneId: string, shapeId: string): Promise<void> {
    const zone = this._worldState.zones.get(zoneId);
    if (!zone) return;

    // Claim a token — any older in-flight build for this shape is now stale
    const myToken = (this._shapeBuildTokens.get(shapeId) ?? 0) + 1;
    this._shapeBuildTokens.set(shapeId, myToken);

    const shape = zone.shapes?.find(s => s.id === shapeId);
    if (!shape) return;

    const { meshes, collider, moverBody } = await ShapeBuilder.build(shape, zoneId);

    // If a newer rebuild started while we were awaiting, discard this stale result
    if (this._shapeBuildTokens.get(shapeId) !== myToken) {
      for (const m of meshes) {
        m.geometry.dispose();
        if ((m.userData as { _ownsMaterial?: boolean })._ownsMaterial)
          (m.material as THREE.Material).dispose();
      }
      if (collider) physicsWorld.removeCollider(collider);
      return;
    }

    // Atomically swap: remove old meshes then add the fresh ones
    const entry = this._loadedZones.get(zoneId);
    if (!entry) return;
    this._removeShape(zoneId, shapeId);
    for (const m of meshes) entry.shapesGroup.add(m);
    entry.shapeEntries.set(shapeId, { meshes, collider });
    this._syncShapeMover(shape, meshes, moverBody);
    this._reattachVolumes(shapeId);
    this._applyDimming();
    this._bus.emit("shape:rebuilt", { zoneId, shapeId });
  }

  private _removeShape(zoneId: string, shapeId: string): void {
    const entry = this._loadedZones.get(zoneId);
    if (!entry) return;

    const she = entry.shapeEntries.get(shapeId);
    if (!she) return;

    this._movers.unregister(shapeId);
    if (she.collider) physicsWorld.removeCollider(she.collider);
    for (const m of she.meshes) {
      const orig = this._dimmedMeshes.get(m);
      if (orig) { m.material = orig; this._dimmedMeshes.delete(m); }
      entry.shapesGroup.remove(m);
      m.geometry.dispose();
      if ((m.userData as { _ownsMaterial?: boolean })._ownsMaterial)
        (m.material as THREE.Material).dispose();
    }
    entry.shapeEntries.delete(shapeId);
  }

  // ── Ladder helpers (Phase 34) ─────────────────────────────────────────────

  private async _addLadder(zoneId: string, ladder: LadderDef): Promise<void> {
    const entry = this._loadedZones.get(zoneId);
    if (!entry) return;
    const { meshes, colliders, sensors } = await LadderBuilder.build(ladder, zoneId);
    for (const m of meshes) entry.laddersGroup.add(m);
    entry.ladderEntries.set(ladder.id, { meshes, colliders, sensors, def: ladder });
    for (const s of sensors) this._ladderSensors.set(s.handle, ladder.id);
    this._applyDimming();
  }

  private async _rebuildLadder(zoneId: string, ladderId: string): Promise<void> {
    const zone = this._worldState.zones.get(zoneId);
    if (!zone) return;
    this._removeLadder(zoneId, ladderId);
    const ladder = zone.ladders?.find(l => l.id === ladderId);
    if (!ladder) return;
    await this._addLadder(zoneId, ladder);
  }

  private _removeLadder(zoneId: string, ladderId: string): void {
    const entry = this._loadedZones.get(zoneId);
    if (!entry) return;
    const le = entry.ladderEntries.get(ladderId);
    if (!le) return;
    for (const s of le.sensors) this._ladderSensors.delete(s.handle);
    [...le.colliders, ...le.sensors].forEach(c => physicsWorld.removeCollider(c));
    for (const mesh of le.meshes) {
      const orig = this._dimmedMeshes.get(mesh);
      if (orig) { mesh.material = orig; this._dimmedMeshes.delete(mesh); }
      entry.laddersGroup.remove(mesh);
      mesh.geometry.dispose();
      if ((mesh.userData as { _ownsMaterial?: boolean })._ownsMaterial)
        (mesh.material as THREE.Material).dispose();
    }
    entry.ladderEntries.delete(ladderId);
  }

  // ── Stair helpers ─────────────────────────────────────────────────────────

  private async _addStair(zoneId: string, stair: StairDef): Promise<void> {
    const entry = this._loadedZones.get(zoneId);
    if (!entry) return;
    const zone = this._worldState.zones.get(zoneId);
    const { meshes, colliders } = await StairBuilder.build(stair, zoneId, y => levelAtHeight(zone, y));
    const stairGroup = makeStairGroup(stair.id, zoneId);
    for (const m of meshes) stairGroup.add(m);
    entry.stairsGroup.add(stairGroup);
    entry.stairEntries.set(stair.id, { group: stairGroup, meshes, colliders, def: stair });
    this._applyDimming();
    if (stair.csgCutter) await this._rebuildOverlapping(zoneId, stair);
  }

  private async _rebuildStair(zoneId: string, stairId: string): Promise<void> {
    const zone = this._worldState.zones.get(zoneId);
    if (!zone) return;
    const oldDef = this._loadedZones.get(zoneId)?.stairEntries.get(stairId)?.def;
    this._removeStair(zoneId, stairId);
    const stair = zone.stairs.find(s => s.id === stairId);
    if (!stair) return;
    await this._addStair(zoneId, stair);  // handles new csgCutter
    // If old cutter existed but new one doesn't (or moved), rebuild what old cutter covered
    if (oldDef?.csgCutter) await this._rebuildOverlapping(zoneId, oldDef);
    this._bus.emit("stair:rebuilt", { zoneId, stairId });
  }

  private _removeStair(zoneId: string, stairId: string): void {
    const entry = this._loadedZones.get(zoneId);
    if (!entry) return;

    const se = entry.stairEntries.get(stairId);
    if (!se) return;

    se.colliders.forEach(c => physicsWorld.removeCollider(c));
    for (const mesh of se.meshes) {
      const orig = this._dimmedMeshes.get(mesh);
      if (orig) { mesh.material = orig; this._dimmedMeshes.delete(mesh); }
      mesh.geometry.dispose();
      if ((mesh.userData as { _ownsMaterial?: boolean })._ownsMaterial)
        (mesh.material as THREE.Material).dispose();
    }
    entry.stairsGroup.remove(se.group);
    entry.stairEntries.delete(stairId);
  }

  // ── Object helpers ────────────────────────────────────────────────────────

  private async _addObject(zoneId: string, obj: WorldObject): Promise<void> {
    const entry = this._loadedZones.get(zoneId);
    if (!entry) return;
    const mesh = await this._objectPlacer.build(obj, zoneId);
    entry.objectsGroup.add(mesh);
    entry.objectMeshes.set(obj.id, mesh);
    this._buildObjectColliders(zoneId, obj, entry);
  }

  /**
   * Register an object's attached colliders: explicit colliders[] when set,
   * else the asset's preset colliders (baked assets ship compound boxes,
   * Phase 26), else the implicit auto-fit box from the model's local AABB when
   * the asset is collidable ([] = explicitly none). Sensor colliders join
   * _volumeSensors so TriggerSystem fires on_player_enter/exit keyed to the
   * object id.
   */
  private _buildObjectColliders(zoneId: string, obj: WorldObject, entry: ZoneEntry): void {
    let effective = obj.colliders;
    if (effective === undefined) {
      const def  = assetManager.getAssetDef(obj.assetId);
      const aabb = this._objectPlacer.getLocalAABB(obj.id);
      effective = def?.colliders
        ?? (def?.collidable && aabb ? [defaultColliderFromAABB(aabb.center, aabb.size)] : []);
    }
    // Mover path (Phase 31): solid colliders parent to one kinematic body; the
    // mesh root animates even when the object has no colliders at all. The
    // unconditional unregister clears a stale entry when the mover was just
    // disabled (no-op otherwise).
    this._movers.unregister(obj.id);
    let moverBody: RAPIER.RigidBody | undefined;
    const mesh = entry.objectMeshes.get(obj.id);
    // Phase 61: an AI-enabled enemy gets the same kinematic host as a mover —
    // solid while moving, attached volumes ride it, rest-pose reset on
    // preview:stop — registered as a DORMANT (aiDriven) entry the EnemyAI
    // system drives; a real mover def wins when both are enabled.
    const aiHost = !hasEnabledMover(obj) && !!obj.ai?.enabled;
    if ((hasEnabledMover(obj) || aiHost) && mesh) {
      if (effective.some(c => !c.isSensor)) {
        const D2R = Math.PI / 180;
        const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(
          obj.rotation.x * D2R, obj.rotation.y * D2R, obj.rotation.z * D2R, "XYZ",
        ));
        moverBody = physicsWorld.createKinematicBody(obj.position, { x: q.x, y: q.y, z: q.z, w: q.w });
      }
      this._movers.register(
        obj.id,
        // An aiDriven host entry registers NO movers (Phase 67 — the
        // floating-crab fix by construction: nothing to leak or re-arm).
        aiHost ? [] : enabledMovers(obj),
        [mesh], moverBody ?? null, obj.position, undefined, aiHost,
      );
    }
    if (!effective.length) { this._reattachVolumes(obj.id); return; }
    const colliders = ColliderBuilder.registerAttachedColliders(obj, effective, moverBody);
    colliders.forEach((c, i) => {
      if (effective![i]!.isSensor) this._volumeSensors.set(c.handle, obj.id);
    });
    entry.objectColliders.set(obj.id, colliders);
    this._reattachVolumes(obj.id);
  }

  private _removeObjectColliders(entry: ZoneEntry, objectId: string): void {
    const cols = entry.objectColliders.get(objectId);
    if (!cols) return;
    for (const c of cols) {
      this._volumeSensors.delete(c.handle);
      physicsWorld.removeCollider(c);
    }
    entry.objectColliders.delete(objectId);
  }

  private _removeObject(zoneId: string, objectId: string): void {
    const entry = this._loadedZones.get(zoneId);
    if (!entry) return;
    const mesh = entry.objectMeshes.get(objectId);
    if (!mesh) return;
    this._movers.unregister(objectId);
    this._removeObjectColliders(entry, objectId);
    this._objectPlacer.remove(objectId);
    entry.objectsGroup.remove(mesh);
    mesh.traverse(child => {
      if (child instanceof THREE.Mesh) {
        child.geometry.dispose();
        if ((child.userData as { _ownsMaterial?: boolean })._ownsMaterial)
          (child.material as THREE.Material).dispose();
      }
    });
    entry.objectMeshes.delete(objectId);
  }

  /**
   * Runtime-only despawn for a non-object entity (platform / stair / wall / floor /
   * trigger volume). Hides the mesh(es) and disables the collider(s) so it's both
   * invisible and non-interacting — a disabled sensor also stops firing enter/exit
   * triggers. Objects are despawned by ObjectPlacer; this covers everything else.
   * Script actions never touch WorldState, so the effect is purely visual/physical:
   * the ids are tracked and restored on preview:stop (exiting preview does NOT rebuild
   * the zone), so a despawned entity reappears in the editor rather than vanishing.
   */
  private _despawnEntity(id: string): void {
    if (this._setEntityHidden(id, true)) this._despawnedIds.add(id);
  }

  /** Show/hide every volume's editor-only visuals (interior fill + front arrow — the wire's children). */
  private _setVolumeFillsVisible(visible: boolean): void {
    for (const zoneId of this._loadedZones.keys())
      for (const m of this._volumeMeshes.get(zoneId) ?? [])
        for (const child of m.children) child.visible = visible;
  }

  /**
   * Hide every entity authored "start hidden" (spawn_object reveals it later).
   * Runs on preview:start — the runtime router exits/re-enters per scene, so
   * transitions are covered. Routed through the normal despawn event so both
   * mesh owners (ObjectPlacer / this) hide + track it and preview:stop restores.
   *
   * Phase 60 — despawn persistence: a saved `__despawned.<id>` state value
   * OVERRIDES the authored startHidden default (state-wins-when-present), so a
   * killed enemy stays gone and a script-spawned chest stays spawned across
   * scene re-entry and Continue. New Game resets the keys → authored defaults.
   */
  private _applyStartHidden(): void {
    for (const zoneId of this._loadedZones.keys()) {
      const zone = this._worldState.zones.get(zoneId);
      if (!zone) continue;
      const lists: { id: string; startHidden?: boolean }[][] =
        [zone.objects, zone.platforms, zone.shapes ?? [], zone.triggerVolumes ?? []];
      for (const arr of lists)
        for (const e of arr) {
          const saved  = gameState.get(despawnedKey(e.id));
          const hidden = typeof saved === "boolean" ? saved : !!e.startHidden;
          if (hidden) this._bus.emit("object:despawn", { id: e.id });
        }
    }
  }

  /** Re-show + re-enable everything despawned during this preview run. */
  private _restoreDespawned(): void {
    // Pending faded despawns must not land after the restore (they'd hide
    // editor entities); mid-flight fades must not leak clone materials.
    for (const t of this._despawnTimers) clearTimeout(t);
    this._despawnTimers = [];
    cancelAllFades();
    for (const id of this._despawnedIds) this._setEntityHidden(id, false);
    this._despawnedIds.clear();
    this._parkedBodies.clear();   // park bookkeeping is preview-scoped (handles get reused)
  }

  /**
   * The renderable meshes of a NON-object entity (the sets _setEntityHidden
   * toggles) — object meshes live in ObjectPlacer. Used for despawn/spawn fades.
   */
  private _entityMeshes(id: string): THREE.Object3D[] {
    for (const [zoneId, entry] of this._loadedZones) {
      const pe = entry.platformEntries.get(id);
      if (pe) return [...pe.meshes];
      const se = entry.stairEntries.get(id);
      if (se) return [se.group];
      const she = entry.shapeEntries.get(id);
      if (she) return [...she.meshes];
      if (entry.floorColliders.has(id))
        return entry.floorsGroup.children.filter(m => m.userData["editorId"] === id);
      const re = entry.wallData.get(id);
      if (re) return [re.mesh, ...re.trimMeshes];
      const volMeshes = [
        ...(this._volumeMeshes.get(zoneId) ?? []).filter(m => m.userData["editorId"] === id),
        ...(this._volumeFills.get(zoneId)  ?? []).filter(f => f.userData["editorId"] === id),
      ];
      if (volMeshes.length) return volMeshes;
    }
    return [];
  }

  /**
   * Toggle a non-object entity's visibility + collider across all loaded zones (the
   * despawn event carries no zoneId). Returns true if a matching entity was found.
   */
  /** Saved rest translations of bodies parked underground by _setColliderSolid. */
  private readonly _parkedBodies = new Map<number, { x: number; y: number; z: number }>();

  /** Hide/show one collider physically. setEnabled alone is NOT enough: Rapier's
   *  character controller keeps colliding with a collider disabled in place —
   *  even with its parent body disabled too — until the body's translation
   *  changes and the stale broadphase proxy is flushed (measured: a despawned
   *  crab stayed standable at exactly its live rest height, and became
   *  pass-through the moment its disabled body moved). So hiding also PARKS the
   *  body far underground; showing restores the saved translation. Safe because
   *  every collider's parent body is dedicated to one entity (createStaticCollider/
   *  createSensorCollider mint a body per collider; mover/AI kinematic hosts are
   *  per-entity), so parking never moves shared geometry. */
  private _setColliderSolid(c: RAPIER.Collider, visible: boolean): void {
    c.setEnabled(visible);
    const body = c.parent();
    if (!body) return;
    body.setEnabled(visible);
    const h = body.handle;
    if (!visible) {
      if (this._parkedBodies.has(h)) return;   // already parked (multi-collider body)
      const t = body.translation();
      this._parkedBodies.set(h, { x: t.x, y: t.y, z: t.z });
      body.setTranslation({ x: t.x, y: t.y - PARK_DEPTH, z: t.z }, false);
    } else {
      const saved = this._parkedBodies.get(h);
      this._parkedBodies.delete(h);
      // Restore only if still down there — a rest-pose reset (_resetAll) may
      // have already re-posed the body while it was parked.
      if (saved && body.translation().y < saved.y - PARK_DEPTH / 2) {
        body.setTranslation(saved, false);
      }
    }
  }

  private _setEntityHidden(id: string, hidden: boolean): boolean {
    const visible = !hidden;
    // Attached trigger volumes die with their host (v4.76.4): a despawned
    // enemy's stomp/bite zones must not keep firing at the corpse position —
    // an invisible bounce pad the player "has to walk around". spawn_object
    // re-arms them. (The sensor going dark also emits a clean volume-exit
    // for anyone standing inside, via TriggerSystem's diff.)
    for (const zoneId of this._loadedZones.keys()) {
      const vols = this._worldState.zones.get(zoneId)?.triggerVolumes?.filter(v => v.attachTo === id) ?? [];
      for (const vol of vols)
        for (const c of this._volumeColliders.get(zoneId) ?? [])
          if (this._volumeSensors.get(c.handle) === vol.id) this._setColliderSolid(c, visible);
    }
    for (const [zoneId, entry] of this._loadedZones) {
      const pe = entry.platformEntries.get(id);
      if (pe) { for (const m of pe.meshes) m.visible = visible; this._setColliderSolid(pe.collider, visible); return true; }

      const se = entry.stairEntries.get(id);
      if (se) { se.group.visible = visible; for (const c of se.colliders) this._setColliderSolid(c, visible); return true; }

      const she = entry.shapeEntries.get(id);
      if (she) { for (const m of she.meshes) m.visible = visible; if (she.collider) this._setColliderSolid(she.collider, visible); return true; }

      const fc = entry.floorColliders.get(id);
      if (fc) {
        this._setColliderSolid(fc, visible);
        entry.floorsGroup.children.forEach(m => { if (m.userData["editorId"] === id) m.visible = visible; });
        return true;
      }

      // Object: colliders only — ObjectPlacer owns the mesh hide/show for despawns.
      // ALSO toggle each collider's parent BODY (v4.76.4): Rapier's character
      // controller still collides with a setEnabled(false) collider whose body
      // is live — the despawned crab stayed standable (measured: player
      // grounded at the ghost's exact top). Object collider bodies are
      // dedicated (static) or the entity's own mover/AI kinematic body, so
      // disabling them touches nothing shared.
      const oc = entry.objectColliders.get(id);
      if (oc) {
        for (const c of oc) this._setColliderSolid(c, visible);
        return true;
      }

      // A wall id may share a merged RunEntry with other walls — despawning one hides the run.
      const re = entry.wallData.get(id);
      if (re) {
        re.mesh.visible = visible;
        for (const t of re.trimMeshes) t.visible = visible;
        for (const c of re.colliders) this._setColliderSolid(c, visible);
        return true;
      }

      // Trigger volume: wireframe + optional fill + sensor (disabling the sensor stops triggers).
      let found = false;
      for (const m of this._volumeMeshes.get(zoneId) ?? [])
        if (m.userData["editorId"] === id) { m.visible = visible && !this._hideInGameActive; found = true; }
      for (const f of this._volumeFills.get(zoneId) ?? [])
        if (f.userData["editorId"] === id) { f.visible = visible; found = true; }
      for (const c of this._volumeColliders.get(zoneId) ?? [])
        if (this._volumeSensors.get(c.handle) === id) { this._setColliderSolid(c, visible); found = true; }
      if (found) return true;
    }
    return false;
  }

  // ── CSG cutter helpers ────────────────────────────────────────────────────

  private _createCutterMesh(stair: StairDef): THREE.Mesh | null {
    if (!stair.csgCutter) return null;
    const { offset, width, depth, height, rotation } = stair.csgCutter;
    const DEG2RAD = Math.PI / 180;
    const geo  = new THREE.BoxGeometry(width + 0.05, height + 0.05, depth + 0.05);
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
    mesh.position.set(stair.end.x + offset.x, stair.end.y + offset.y, stair.end.z + offset.z);
    mesh.rotation.set(
      (rotation?.x ?? 0) * DEG2RAD,
      (rotation?.y ?? 0) * DEG2RAD,
      (rotation?.z ?? 0) * DEG2RAD,
    );
    mesh.updateMatrixWorld();
    return mesh;
  }

  private _getStairCuttersForFloor(zoneId: string, floor: FloorDef): THREE.Mesh[] {
    const zone = this._worldState.zones.get(zoneId);
    if (!zone) return [];
    const pts  = floor.floorMesh.points ?? [];
    let fMinX: number, fMaxX: number, fMinZ: number, fMaxZ: number;
    if (pts.length > 0) {
      fMinX = Math.min(...pts.map(p => p.x)); fMaxX = Math.max(...pts.map(p => p.x));
      fMinZ = Math.min(...pts.map(p => p.z)); fMaxZ = Math.max(...pts.map(p => p.z));
    } else {
      fMinX = zone.bounds.x;                  fMaxX = zone.bounds.x + zone.bounds.width;
      fMinZ = zone.bounds.z;                  fMaxZ = zone.bounds.z + zone.bounds.depth;
    }
    const fY = floor.elevation;
    const result: THREE.Mesh[] = [];
    for (const stair of zone.stairs) {
      if (!stair.csgCutter) continue;
      const { offset, width, depth, height } = stair.csgCutter;
      const cx = stair.end.x + offset.x, cy = stair.end.y + offset.y, cz = stair.end.z + offset.z;
      if (cx + width / 2  < fMinX || cx - width / 2  > fMaxX) continue;
      if (cy - height / 2 > fY + 0.1 || cy + height / 2 < fY - 0.1) continue;
      if (cz + depth / 2  < fMinZ || cz - depth / 2  > fMaxZ) continue;
      result.push(this._createCutterMesh(stair)!);
    }
    return result;
  }

  private _getStairCuttersForPlatform(zoneId: string, platform: PlatformDef): CutInfo[] {
    const zone = this._worldState.zones.get(zoneId);
    if (!zone) return [];
    const pMinX = platform.position.x - platform.size.width  / 2;
    const pMaxX = platform.position.x + platform.size.width  / 2;
    const pMinY = platform.position.y;
    const pMaxY = platform.position.y + platform.thickness;
    const pMinZ = platform.position.z - platform.size.depth  / 2;
    const pMaxZ = platform.position.z + platform.size.depth  / 2;
    const DEG2RAD = Math.PI / 180;
    const result: CutInfo[] = [];
    for (const stair of zone.stairs) {
      if (!stair.csgCutter) continue;
      const { offset, width, depth, height, rotation } = stair.csgCutter;
      const cx = stair.end.x + offset.x, cy = stair.end.y + offset.y, cz = stair.end.z + offset.z;
      if (cx + width / 2 < pMinX || cx - width / 2 > pMaxX) continue;
      if (cy + height / 2 < pMinY || cy - height / 2 > pMaxY) continue;
      if (cz + depth / 2 < pMinZ || cz - depth / 2 > pMaxZ) continue;
      result.push({
        mesh:       this._createCutterMesh(stair)!,
        worldX:     cx,
        worldZ:     cz,
        width,
        depth,
        rotX:       (rotation?.x ?? 0) * DEG2RAD,
        rotY:       (rotation?.y ?? 0) * DEG2RAD,
        rotZ:       (rotation?.z ?? 0) * DEG2RAD,
        innerTileH:      stair.csgCutter.innerTileH ?? 1,
        innerTileV:      stair.csgCutter.innerTileV ?? 1,
        innerFaceHeight: platform.thickness,
      });
    }
    return result;
  }

  private async _rebuildOverlapping(zoneId: string, stair: StairDef): Promise<void> {
    const zone = this._worldState.zones.get(zoneId);
    if (!zone || !stair.csgCutter) return;
    const { offset, width, depth, height } = stair.csgCutter;
    const cx = stair.end.x + offset.x, cy = stair.end.y + offset.y, cz = stair.end.z + offset.z;
    const cMinX = cx - width / 2, cMaxX = cx + width / 2;
    const cMinY = cy - height / 2, cMaxY = cy + height / 2;
    const cMinZ = cz - depth / 2, cMaxZ = cz + depth / 2;

    for (const floor of zone.floors) {
      const resolved = resolveFloorMesh(floor.floorMesh, zone);
      const pts = resolved.points ?? [];
      let fMinX: number, fMaxX: number, fMinZ: number, fMaxZ: number;
      if (pts.length > 0) {
        fMinX = Math.min(...pts.map(p => p.x)); fMaxX = Math.max(...pts.map(p => p.x));
        fMinZ = Math.min(...pts.map(p => p.z)); fMaxZ = Math.max(...pts.map(p => p.z));
      } else {
        fMinX = zone.bounds.x;                  fMaxX = zone.bounds.x + zone.bounds.width;
        fMinZ = zone.bounds.z;                  fMaxZ = zone.bounds.z + zone.bounds.depth;
      }
      if (cMaxX < fMinX || cMinX > fMaxX) continue;
      if (cMaxY < floor.elevation - 0.1 || cMinY > floor.elevation + 0.1) continue;
      if (cMaxZ < fMinZ || cMinZ > fMaxZ) continue;
      await this._rebuildFloor(zoneId, floor.id);
    }

    for (const platform of zone.platforms) {
      const pMinX = platform.position.x - platform.size.width  / 2;
      const pMaxX = platform.position.x + platform.size.width  / 2;
      const pMinY = platform.position.y;
      const pMaxY = platform.position.y + platform.thickness;
      const pMinZ = platform.position.z - platform.size.depth  / 2;
      const pMaxZ = platform.position.z + platform.size.depth  / 2;
      if (cMaxX < pMinX || cMinX > pMaxX) continue;
      if (cMaxY < pMinY || cMinY > pMaxY) continue;
      if (cMaxZ < pMinZ || cMinZ > pMaxZ) continue;
      await this._rebuildPlatform(zoneId, platform.id);
    }
  }

  // ── Group visibility (editor-only) ─────────────────────────────────────────

  private _isHidden(groupIds: string[] | undefined): boolean {
    return groupIds?.some(g => this._hiddenGroups.has(g)) ?? false;
  }

  /** Recompute mesh visibility for all loaded entities from the hidden-group set. */
  private _applyGroupVisibility(): void {
    for (const [zoneId, entry] of this._loadedZones) {
      const zone = this._worldState.zones.get(zoneId);
      if (!zone) continue;

      for (const obj of zone.objects) {
        const mesh = entry.objectMeshes.get(obj.id);
        if (mesh) mesh.visible = !this._isHidden(obj.groupIds);
      }

      for (const floor of zone.floors) {
        const hidden = this._isHidden(floor.groupIds);
        entry.floorsGroup.traverse(child => {
          if (child instanceof THREE.Mesh && child.userData["editorId"] === floor.id)
            child.visible = !hidden;
        });
      }

      for (const platform of zone.platforms) {
        const pe = entry.platformEntries.get(platform.id);
        if (pe) { const v = !this._isHidden(platform.groupIds); for (const m of pe.meshes) m.visible = v; }
      }

      for (const stair of zone.stairs) {
        const se = entry.stairEntries.get(stair.id);
        if (se) se.group.visible = !this._isHidden(stair.groupIds);
      }

      for (const shape of zone.shapes ?? []) {
        const she = entry.shapeEntries.get(shape.id);
        if (she) { const v = !this._isHidden(shape.groupIds); for (const m of she.meshes) m.visible = v; }
      }

      // A merged wall run spans multiple walls — hide it only when every wall in the run is hidden.
      const seenRuns = new Set<RunEntry>();
      for (const re of entry.wallData.values()) {
        if (seenRuns.has(re)) continue;
        seenRuns.add(re);
        const hidden = re.wallIds.every(id => this._isHidden(zone.walls.find(w => w.id === id)?.groupIds));
        re.mesh.visible = !hidden;
        for (const tm of re.trimMeshes) tm.visible = !hidden;
      }
    }
  }

  private _setEditorOnlyVisible(visible: boolean): void {
    for (const [, zone] of this._loadedZones) {
      for (const [, se] of zone.stairEntries) {
        for (const mesh of se.meshes) {
          if ((mesh.userData as { editorOnly?: boolean }).editorOnly)
            mesh.visible = visible;
        }
      }
      for (const [, le] of zone.ladderEntries) {
        for (const mesh of le.meshes) {
          if ((mesh.userData as { editorOnly?: boolean }).editorOnly)
            mesh.visible = visible;
        }
      }
    }
  }

  // Hidden-wall ghosts (userData.hiddenWall) are an editor-only visual — invisible in
  // both preview and game mode.
  private _setHiddenWallGhostsVisible(visible: boolean): void {
    for (const [, entry] of this._loadedZones) {
      entry.wallsGroup.traverse(o => {
        if ((o.userData as { hiddenWall?: boolean }).hiddenWall) o.visible = visible;
      });
    }
  }

  // Game mode only: hide editor helpers that stay visible in Preview (grid, trigger
  // wireframes, node dots, edge lines — anything tagged userData.hideInGame).
  private _setHideInGameVisible(visible: boolean): void {
    this._scene.traverse(o => {
      if ((o.userData as { hideInGame?: boolean }).hideInGame) o.visible = visible;
    });
  }

  // ── Floor dimming ─────────────────────────────────────────────────────────

  private _applyDimming(): void {
    // Restore all previously dimmed meshes to their original materials
    for (const [mesh, origMat] of this._dimmedMeshes) {
      mesh.material = origMat;
    }
    this._dimmedMeshes.clear();
    this._pruneDimMaterials();
    // Every build path ends here: with both swaps undone, surfaces carry their own
    // materials, so the lightmap goes onto those (and dims / ghosts copy it).
    this._restoreGhosts();
    this._sweepLightmaps();

    if (!this._levelDimming || this._dimSuspended || this._showAllLevels) {
      this._applyGhosts();
      return;
    }

    for (const [, zoneEntry] of this._loadedZones) {
      zoneEntry.group.traverse(child => {
        if (!(child instanceof THREE.Mesh)) return;
        const ud    = child.userData as { floorLevel?: number; editorType?: string; _ownsMaterial?: boolean };
        if (onActiveLevel(ud, this._activeLevel)) return;

        // Don't re-dim something that's already a dim clone
        if (this._dimMaterials.has(child.material as THREE.Material)) return;
        // Editor-ghosted meshes are already translucent — leave them to _applyGhosts
        if (this._ghostedMeshes.has(child)) return;

        const origMat = child.material as THREE.Material;
        const dimMat  = origMat.clone() as THREE.MeshStandardMaterial;
        dimMat.transparent = true;
        dimMat.opacity     = 0.15;
        dimMat.depthWrite  = false;
        this._dimMaterials.add(dimMat);
        this._dimmedMeshes.set(child, origMat);
        child.material = dimMat;
      });
    }

    // Ghosting shares the dimming lifecycle: every build path ends here, so
    // chaining keeps ghosts applied after any platform/zone rebuild.
    this._applyGhosts();
  }

  /** Editor shell only — the runtime never calls this, so every level renders
   *  solid there regardless of `_activeLevel`. */
  enableLevelDimming(): void {
    this._levelDimming = true;
    this._applyDimming();
  }

  /** Top bar "All floors": render every level solid while editing, and make every
   *  level clickable and a placement surface (what you see is what you click). */
  setShowAllLevels(on: boolean): void {
    this._showAllLevels = on;
    setAllLevelsActive(on);
    this._applyDimming();
  }

  // ── Editor-ghosted ceilings (Phase 38) ────────────────────────────────────

  /** Editor shell only — the runtime never calls this, so editorGhost platforms
   *  render solid there. */
  enableEditorGhosts(): void {
    this._editorGhosts = true;
    this._applyGhosts();
  }

  private _restoreGhosts(): void {
    for (const [mesh, origMat] of this._ghostedMeshes) {
      mesh.material = origMat;
      delete (mesh.userData as { ghostPick?: boolean }).ghostPick;
    }
    this._ghostedMeshes.clear();
    for (const m of this._ghostMaterials) m.dispose();
    this._ghostMaterials.clear();
  }

  private _applyGhosts(): void {
    // Restore all previously ghosted meshes first
    this._restoreGhosts();

    // Dimming ends here too, so this one notice covers both swaps.
    if (!this._editorGhosts || this._ghostsSolid) { this._bus.emit("materials:swapped", {}); return; }

    for (const [zoneId, entry] of this._loadedZones) {
      const zone = this._worldState.zones.get(zoneId);
      if (!zone) continue;
      for (const platform of zone.platforms) {
        if (!platform.editorGhost) continue;
        const pe = entry.platformEntries.get(platform.id);
        if (!pe) continue;
        for (const mesh of pe.meshes) {
          // Dimmed meshes are already translucent; don't double-swap
          if (this._dimmedMeshes.has(mesh)) continue;
          const origMat  = mesh.material as THREE.Material;
          const ghostMat = origMat.clone() as THREE.MeshStandardMaterial;
          ghostMat.transparent = true;
          ghostMat.opacity     = 0.15;
          ghostMat.depthWrite  = false;
          this._ghostMaterials.add(ghostMat);
          this._ghostedMeshes.set(mesh, origMat);
          mesh.material = ghostMat;
          // Click-through: SelectionManager picks ghostPick meshes only when
          // nothing solid is under the cursor (hidden-wall rule)
          (mesh.userData as { ghostPick?: boolean }).ghostPick = true;
        }
      }
    }
    this._bus.emit("materials:swapped", {});
  }

  private _pruneDimMaterials(): void {
    // Remove dim clones that are no longer referenced by any mesh
    const inUse = new Set<THREE.Material>(this._dimmedMeshes.values() as unknown as Iterable<THREE.Material>);
    // Actually: values() are the ORIGINAL mats; dim clones are in _dimMaterials
    // Rebuild inUse from current mesh materials
    const usedDimMats = new Set<THREE.Material>();
    for (const [mesh] of this._dimmedMeshes) {
      usedDimMats.add(mesh.material as THREE.Material);
    }
    for (const dimMat of this._dimMaterials) {
      if (!usedDimMats.has(dimMat)) {
        dimMat.dispose();
        this._dimMaterials.delete(dimMat);
      }
    }
    void inUse; // suppress unused warning
  }

  // ── Trigger volume helpers ────────────────────────────────────────────────

  // ── Decals (overlay kind — Phase 20) ─────────────────────────────────────────

  private async _buildDecals(zoneId: string, zone: ZoneDef): Promise<void> {
    for (const decal of zone.decals ?? []) {
      if (decal.kind !== "overlay") continue;   // surface kind lands in Phase 21
      await this._buildDecalMesh(zoneId, decal);
    }
  }

  /** Static geometry a decal can project onto (excludes objects, trims, ghost walls). */
  private _collectDecalTargets(entry: ZoneEntry): THREE.Mesh[] {
    const targets: THREE.Mesh[] = [];
    entry.group.traverse(child => {
      if (!(child instanceof THREE.Mesh)) return;
      const u = child.userData as { editorType?: string; selectable?: boolean; ghostPick?: boolean };
      if (!u.selectable || u.ghostPick) return;
      if (u.editorType === "wall" || u.editorType === "floor" || u.editorType === "platform" || u.editorType === "stair" || u.editorType === "shape")
        targets.push(child);
    });
    return targets;
  }

  private async _loadDecalTextures(textureId: string): Promise<DecalTextures | null> {
    const texDef = assetManager.getDecalDef(textureId);
    if (!texDef) {
      console.info(`ZoneManager: decal texture "${textureId}" not in registry — decal hidden`);
      return null;
    }
    const textures: DecalTextures = { map: await assetManager.loadTexture(texDef.path) };
    if (texDef.maps?.normal)    textures.normalMap    = await assetManager.loadTexture(texDef.maps.normal, THREE.NoColorSpace);
    if (texDef.maps?.roughness) textures.roughnessMap = await assetManager.loadTexture(texDef.maps.roughness, THREE.NoColorSpace);
    return textures;
  }

  private async _buildDecalMesh(zoneId: string, decal: DecalDef): Promise<void> {
    const entry = this._loadedZones.get(zoneId);
    const zone  = this._worldState.zones.get(zoneId);
    if (!entry || !zone) return;

    const textures = await this._loadDecalTextures(decal.textureId);
    if (!textures) return;

    const renderOrder = 10 + (zone.decals?.findIndex(d => d.id === decal.id) ?? 0);
    const mesh = buildOverlayDecalMesh(decal, this._collectDecalTargets(entry), textures, zoneId, renderOrder);
    if (!mesh) {
      console.info(`ZoneManager: decal "${decal.id}" projects onto nothing — def kept, mesh skipped`);
      return;
    }
    entry.group.add(mesh);
    const map = this._decalMeshes.get(zoneId) ?? new Map<string, THREE.Mesh>();
    map.set(decal.id, mesh);
    this._decalMeshes.set(zoneId, map);
  }

  /** Remove (if present) and re-project a decal. Also handles decal:added / removal of a stale mesh. */
  private async _rebuildDecal(zoneId: string, decalId: string): Promise<void> {
    this._removeDecalMesh(zoneId, decalId);
    const decal = this._worldState.zones.get(zoneId)?.decals?.find(d => d.id === decalId);
    if (decal?.kind === "overlay") await this._buildDecalMesh(zoneId, decal);
    // Any decal change may add/remove/move a surface-effect patch (no-op for overlay-only zones).
    await this._refreshSurfaceDecals(zoneId);
    this._bus.emit("decal:rebuilt", { zoneId, decalId });
  }

  private _removeDecalMesh(zoneId: string, decalId: string): void {
    const mesh = this._decalMeshes.get(zoneId)?.get(decalId);
    if (!mesh) return;
    mesh.parent?.remove(mesh);
    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();   // decal materials are always owned; textures stay cached
    this._decalMeshes.get(zoneId)!.delete(decalId);
  }

  /**
   * Surface-effect decals (Phase 21): reconcile every mesh's material against the
   * zone's `kind: "surface"` decals. A mesh whose bounds intersect a decal's projector
   * gets a CLONED, shader-patched material (never the shared cache instance); an
   * already-patched mesh gets a uniform-only update (no recompile, material.uuid
   * stable); a mesh whose last decal left gets its original material restored and the
   * clone disposed. Called from loadZone, on every decal change, and (via the dirty
   * queue) after target rebuilds — always through _wallOpChain.
   */
  private async _refreshSurfaceDecals(zoneId: string): Promise<void> {
    const entry = this._loadedZones.get(zoneId);
    const zone  = this._worldState.zones.get(zoneId);
    if (!entry || !zone) return;
    const surfaceDecals = (zone.decals ?? []).filter(d => d.kind === "surface");
    const patches = this._surfacePatches.get(zoneId) ?? new Map<THREE.Mesh, { original: THREE.Material; ownedBefore: boolean; decalIds: string[] }>();
    if (surfaceDecals.length === 0 && patches.size === 0) return;

    // Desired per-mesh decal lists (projector AABB ∩ mesh AABB, capped at MAX).
    const desired = new Map<THREE.Mesh, Array<{ decal: DecalDef; texture: THREE.Texture }>>();
    const targets = this._collectDecalTargets(entry);
    const targetBox = new THREE.Box3();
    for (const d of surfaceDecals) {
      const textures = await this._loadDecalTextures(d.textureId);
      if (!textures) continue;
      const projBox = decalProjectorBox(d);
      for (const t of targets) {
        t.updateWorldMatrix(true, false);
        targetBox.setFromObject(t);
        if (!projBox.intersectsBox(targetBox)) continue;
        const arr = desired.get(t) ?? [];
        if (arr.length >= MAX_SURFACE_DECALS) {
          console.warn(`ZoneManager: more than ${MAX_SURFACE_DECALS} surface decals on one mesh — "${d.id}" dropped there`);
          continue;
        }
        arr.push({ decal: d, texture: textures.map });
        desired.set(t, arr);
      }
    }

    // Unpatch meshes that no longer need decals (or whose mesh was disposed by a rebuild).
    for (const [mesh, rec] of patches) {
      if (desired.has(mesh) && mesh.parent) continue;
      if (mesh.parent) {
        (mesh.material as THREE.Material).dispose();
        mesh.material = rec.original;
        mesh.userData["_ownsMaterial"] = rec.ownedBefore;
      }
      patches.delete(mesh);
    }

    // Patch new meshes / update uniforms on already-patched ones.
    for (const [mesh, list] of desired) {
      const slots = list.map(({ decal, texture }) => slotFromDecal(decal, texture));
      const rec = patches.get(mesh);
      if (rec) {
        updateSurfaceDecalUniforms(mesh.material as THREE.MeshStandardMaterial, slots);
        rec.decalIds = list.map(l => l.decal.id);
      } else {
        const base = mesh.material as THREE.MeshStandardMaterial;
        mesh.material = makeSurfaceDecalMaterial(base, slots);
        patches.set(mesh, {
          original:    base,
          ownedBefore: !!mesh.userData["_ownsMaterial"],
          decalIds:    list.map(l => l.decal.id),
        });
        mesh.userData["_ownsMaterial"] = true;
      }
    }
    this._surfacePatches.set(zoneId, patches);
  }

  /**
   * A target entity's mesh was rebuilt — re-project any decal whose projector box
   * intersects the entity's NEW bounds, or that previously projected onto it
   * (userData._decalTargets — catches "target moved away", where the stale mesh
   * would otherwise float in the air).
   */
  private _markDecalsDirty(zoneId: string, entityId: string): void {
    const zone = this._worldState.zones.get(zoneId);
    const entry = this._loadedZones.get(zoneId);
    if (!zone?.decals?.length || !entry) return;
    const entityBox = this._entityAABB(entry, entityId);
    for (const d of zone.decals) {
      if (d.kind === "overlay") {
        const prevTargets = this._decalMeshes.get(zoneId)?.get(d.id)?.userData["_decalTargets"] as string[] | undefined;
        const dirty = prevTargets?.includes(entityId)
          || (entityBox !== null && decalProjectorBox(d).intersectsBox(entityBox));
        if (dirty) this._queueDecalRebuild(zoneId, d.id);
      } else {
        // Surface kind: the rebuilt entity's old mesh (possibly patched) is disposed;
        // re-resolve + re-patch when the projector touches the entity's new bounds.
        if (entityBox !== null && decalProjectorBox(d).intersectsBox(entityBox))
          this._queueDecalRebuild(zoneId, d.id);
      }
    }
  }

  private _entityAABB(entry: ZoneEntry, entityId: string): THREE.Box3 | null {
    const box = new THREE.Box3();
    let found = false;
    entry.group.traverse(child => {
      if (!(child instanceof THREE.Mesh)) return;
      const u = child.userData as { editorId?: string; wallIds?: string[] };
      if (u.editorId === entityId || (Array.isArray(u.wallIds) && u.wallIds.includes(entityId))) {
        box.expandByObject(child);
        found = true;
      }
    });
    return found ? box : null;
  }

  private _queueDecalRebuild(zoneId: string, decalId: string): void {
    if (!this._pendingDecalRebuild.has(zoneId))
      this._pendingDecalRebuild.set(zoneId, new Set());
    this._pendingDecalRebuild.get(zoneId)!.add(decalId);

    if (!this._decalRebuildScheduled) {
      this._decalRebuildScheduled = true;
      queueMicrotask(() => {
        this._decalRebuildScheduled = false;
        for (const [zid, ids] of this._pendingDecalRebuild) {
          this._pendingDecalRebuild.delete(zid);
          for (const did of ids) this._enqueueWallOp(() => this._rebuildDecal(zid, did));
        }
      });
    }
  }

  // ── Lights (Phase 35) ─────────────────────────────────────────────────────
  // Real THREE lights (rendered in editor, preview, game, runtime) + an editor
  // marker for picking/gizmo, tagged hideInGame so game mode hides it.

  private _buildLight(zoneId: string, def: LightDef, entry: ZoneEntry): void {
    this._removeLight(entry, def.id);

    const p = def.position;
    let light: LightEntry["light"];
    if (def.kind === "point") {
      light = new THREE.PointLight(def.color, def.intensity, def.range ?? 0);
    } else if (def.kind === "spot") {
      light = new THREE.SpotLight(def.color, def.intensity, def.range ?? 0,
        THREE.MathUtils.degToRad(def.angleDeg ?? 30), 0.3);
    } else {
      light = new THREE.DirectionalLight(def.color, def.intensity);
    }
    light.position.set(p.x, p.y, p.z);
    // Tagged (selectable:false) so gizmo translate drags move the light live with
    // the marker; the commit's light:updated rebuild lands on the same transform.
    light.userData = { editorId: def.id, editorType: "light", zoneId, selectable: false };
    configureShadow(light, def);
    // Baked and the bake is current: the lightmap already holds this light, so the
    // real one stays out of the scene (no shadow slot, no per-pixel cost). The entry
    // and marker remain, so it can still be picked, moved and edited.
    const inScene = !(def.baked && canBakeLight(def) && this._bakeLive);
    if (inScene) entry.lightsGroup.add(light);

    if (light instanceof THREE.SpotLight || light instanceof THREE.DirectionalLight) {
      const dir = lightAimDir(def);
      light.target.position.set(p.x + dir.x * 5, p.y + dir.y * 5, p.z + dir.z * 5);
      light.target.userData = { editorId: def.id, editorType: "light", zoneId, selectable: false };
      if (inScene) entry.lightsGroup.add(light.target);
    }

    const marker = this._buildLightMarker(zoneId, def);
    entry.lightsGroup.add(marker);
    let bounce: THREE.PointLight | null = null;
    if (def.kind !== "directional" && (def.bounce ?? 0) > 0) {
      bounce = new THREE.PointLight(def.color, 0, def.range ?? 0);
      bounce.userData = { editorId: def.id, editorType: "light", zoneId, selectable: false };
      configureShadow(bounce, def);   // same blockers as its light, same Static freeze
      if (inScene) entry.lightsGroup.add(bounce);
    }
    const le: LightEntry = {
      light, marker, def, bounce,
      scriptOff: false, flickerT: 0, electricOn: true, electricNext: 0,
      base: def.intensity, fade: 1, bounceFade: 1, fresh: true,
    };
    // Point / spot shadows wait for a slot from _assignShadowSlots (it runs before
    // the next render), so a rebuilt light never pushes a frame over the GPU limit.
    if (light.castShadow && !(light instanceof THREE.DirectionalLight)) light.castShadow = false;
    if (bounce) bounce.castShadow = false;
    entry.lightEntries.set(def.id, le);
    this._shadowDirty = true;
    this._placeBounce(entry, le);
    this._syncBounce(le);
  }

  /** Fill light's shadow follows the main light's: paused while off, frozen
   *  when Static, re-rendered whenever the main map is poked. */
  private _syncBounceShadow(le: LightEntry): void {
    if (!le.bounce?.castShadow) return;
    le.bounce.shadow.autoUpdate = le.light.shadow.autoUpdate;
    if (le.light.shadow.needsUpdate) le.bounce.shadow.needsUpdate = true;
  }

  /** Fill light's intensity follows the main light (flicker, script on/off). */
  private _syncBounce(le: LightEntry): void {
    if (le.bounce) le.bounce.intensity = le.light.intensity * Math.min(1, le.def.bounce ?? 0) * le.bounceFade;
  }

  /** light.intensity = base × slot fade, and the bounce follows. */
  private _applyIntensity(le: LightEntry): void {
    le.light.intensity = le.base * le.fade;
    this._syncBounce(le);
  }

  /** Put the bounce fill where the light a fixture throws would come back from:
   *  ~1 m out from the surfaces within 1.5 m of it (a flush ceiling light's
   *  fill sits below it and lights the ceiling head-on). With nothing near,
   *  1 m down (point) or along the aim (spot). Never through the next surface. */
  private _placeBounce(entry: ZoneEntry, le: LightEntry): void {
    if (!le.bounce) return;
    const p = le.light.position;
    const solids: THREE.Object3D[] = [];
    entry.group.updateMatrixWorld(true);
    entry.group.traverse(o => {
      if (!(o instanceof THREE.Mesh) || o.parent === entry.lightsGroup) return;
      const ud = o.userData;
      if (ud.editorOnly || ud.hideInGame || ud.ghostPick || !o.visible) return;
      solids.push(o);
    });
    const rc = new THREE.Raycaster();
    const nearHit = (dir: THREE.Vector3, far: number): number | null => {
      rc.set(p, dir); rc.far = far;
      return rc.intersectObjects(solids, false)[0]?.distance ?? null;
    };
    const REACH = 1.5;
    const away = new THREE.Vector3();
    for (const d of [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]] as const) {
      const dir = new THREE.Vector3(...d);
      const hit = nearHit(dir, REACH);
      if (hit !== null) away.addScaledVector(dir, -(1 - hit / REACH));   // nearer surface pushes harder
    }
    if (away.lengthSq() < 1e-6) {
      if (le.def.kind === "spot") { const a = lightAimDir(le.def); away.set(a.x, a.y, a.z); }
      else away.set(0, -1, 0);
    }
    away.normalize();
    const room = nearHit(away, 1.2);
    const dist = room === null ? 1 : Math.max(0, room - 0.2);
    le.bounce.position.copy(p).addScaledVector(away, dist);
  }

  private _buildLightMarker(zoneId: string, def: LightDef): THREE.Group {
    const marker = new THREE.Group();
    marker.position.set(def.position.x, def.position.y, def.position.z);

    const color = new THREE.Color(def.color);
    const bulb = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.16),
      new THREE.MeshBasicMaterial({ color }),
    );
    marker.add(bulb);
    const halo = new THREE.Mesh(
      new THREE.SphereGeometry(0.28, 12, 8),
      new THREE.MeshBasicMaterial({ color, wireframe: true, transparent: true, opacity: 0.35 }),
    );
    marker.add(halo);
    if (def.kind !== "point") {
      const arrow = new THREE.ArrowHelper(lightAimDir(def), new THREE.Vector3(0, 0, 0), 1.1, color.getHex(), 0.3, 0.15);
      // Lines pick within raycaster.params.Line.threshold (1 m by default), so the aim
      // line would steal clicks meant for a neighboring light. Bulb, halo and cone pick.
      arrow.line.raycast = () => {};
      marker.add(arrow);
    }

    marker.userData = { editorId: def.id, editorType: "light", zoneId, selectable: true, editorOnly: true, hideInGame: true };
    marker.traverse(child => {
      if (child === marker) return;
      child.userData.editorId   = def.id;
      child.userData.editorType = "light";
      child.userData.zoneId     = zoneId;
      child.userData.selectable = true;
      child.userData.editorOnly = true;
      child.userData._parentId  = def.id;
      child.userData._ownsMaterial = true;   // marker owns its materials — dispose on unload
    });
    return marker;
  }

  /** light:set — on/off/toggle via intensity + frozen shadow updates (never WorldState). */
  private _setLightOp(targetId: string, op: "on" | "off" | "toggle"): void {
    for (const [zoneId, entry] of this._loadedZones) {
      const le = entry.lightEntries.get(targetId);
      if (!le) continue;
      const def = this._worldState.zones.get(zoneId)?.lights?.find(l => l.id === targetId);
      if (!def) continue;
      const turnOn = op === "on" || (op === "toggle" && (le.scriptOff || le.base === 0));
      le.scriptOff = !turnOn;   // pauses/resumes authored flicker too
      le.base = turnOn ? def.intensity : 0;
      this._applyIntensity(le);
      if (le.light.castShadow) {
        // Off: stop paying the per-frame shadow pass. On: resume. Static maps are
        // NOT re-poked here — geometry pokes keep them fresh even while off (see
        // _refreshStaticShadows), so a fast flicker costs zero shadow renders.
        le.light.shadow.autoUpdate = turnOn && !def.staticShadow;
        if (turnOn && !def.staticShadow) le.light.shadow.needsUpdate = true;
        this._syncBounceShadow(le);
      }
    }
  }

  /** preview:stop — reset every light to its authored def (undoes light:set + flicker). */
  private _restoreLightStates(): void {
    for (const [zoneId, entry] of this._loadedZones) {
      for (const [id, le] of entry.lightEntries) {
        const def = this._worldState.zones.get(zoneId)?.lights?.find(l => l.id === id);
        if (!def) continue;
        le.scriptOff = false;
        le.flickerT = 0; le.electricOn = true; le.electricNext = 0;
        le.base = def.intensity;
        this._applyIntensity(le);
        if (le.light.castShadow) {
          le.light.shadow.autoUpdate = !def.staticShadow;
          le.light.shadow.needsUpdate = true;
          this._syncBounceShadow(le);
        }
      }
    }
  }

  // ── Authored flicker (Phase 35.2) ─────────────────────────────────────────
  // Per-frame from App/RuntimeApp's scene.onUpdate. Intensity-only (shader-stable,
  // frozen static shadows untouched). Runs only while preview/game is active —
  // mover precedent; the editor shows the steady authored intensity. Zero
  // allocations: state lives on the LightEntry.

  updateLights(dt: number): void {
    if (!this._flickerActive) return;
    for (const [, entry] of this._loadedZones) {
      for (const [, le] of entry.lightEntries) {
        const fl = le.def.flicker;
        if (!fl || le.scriptOff) continue;
        le.flickerT += dt;
        const t = le.flickerT * (fl.speed || 1);
        if (fl.style === "flame") {
          // Layered incommensurate sines → smooth organic wobble in [0, 1]
          const n = 0.5 + 0.275 * Math.sin(t * 6.3) + 0.15 * Math.sin(t * 17.1) + 0.075 * Math.sin(t * 31.7);
          le.base = le.def.intensity * (1 - fl.amount * n);
        } else {
          // electric: hard on/off phases with random irregular durations
          if (le.flickerT >= le.electricNext) {
            le.electricOn = !le.electricOn;
            const dur = le.electricOn
              ? 0.3 + Math.random() * 1.2     // lit stretches
              : 0.04 + Math.random() * 0.3;   // dark blips
            le.electricNext = le.flickerT + dur / (fl.speed || 1);
          }
          le.base = le.electricOn ? le.def.intensity : le.def.intensity * (1 - fl.amount);
        }
        this._applyIntensity(le);
      }
    }
  }

  /** Zone geometry rebuilt — frozen (static) shadow maps re-render once. Pokes
   *  script-switched-off lights too (their map must be fresh when they flick back
   *  on without a re-render — flickering lights stay zero-cost). */
  private _refreshStaticShadows(zoneId: string): void {
    const entry = this._loadedZones.get(zoneId);
    if (!entry) return;
    for (const le of entry.lightEntries.values()) {
      if (le.light.castShadow && !le.light.shadow.autoUpdate)
        le.light.shadow.needsUpdate = true;
      this._placeBounce(entry, le);   // the surfaces around it may have moved
      this._syncBounceShadow(le);
    }
  }

  // ── Shadow budget (Phase 90 A) ─────────────────────────────────────────────
  // A lit material can read MAX_TEXTURE_IMAGE_UNITS textures (16 on the user's Mac).
  // Its own maps, the environment map and every directional shadow come first; each
  // shadowed point / spot light then takes one more. Over the limit the shader fails
  // to link and three.js silently skips the mesh (the office-1 stairs, v4.129).
  // So point / spot shadows (a bounce fill's included) compete for the slots that
  // are left, nearest the view first. A light that loses its slot fades out over
  // FADE_S, then gives the slot to the waiting one in the same frame: the number of
  // shadowed lights (what three.js keys shader programs on) stays put, so a swap
  // never recompiles. Lights without CAST SHADOWS are untouched.
  //
  // Cost: a distance check per frame; the sort and a scene walk (to count material
  // textures) only when the view has moved REASSIGN_M, a light changed, or every
  // RECHECK_S (models load late). Per-frame fades only while one is running.

  /** The GPU's per-shader texture limit (renderer.capabilities.maxTextures). */
  setShadowTextureLimit(n: number): void { this._shadowTexLimit = n; this._shadowDirty = true; }

  shadowSlotStatus(): ShadowSlotStatus { return this._shadowStatus; }

  /** Per frame, before render (App / RuntimeApp scene.onUpdate). `focus` = where the
   *  view is: the editor camera's focus point, or the play camera. */
  updateShadowSlots(dt: number, focus: THREE.Vector3): void {
    const REASSIGN_M = 1, RECHECK_S = 2, FADE_S = 0.5;
    this._shadowRecheckT += dt;
    if (this._shadowDirty || this._shadowRecheckT >= RECHECK_S
        || focus.distanceToSquared(this._shadowFocusAt) > REASSIGN_M * REASSIGN_M) {
      this._shadowRecheckT = 0;
      this._shadowFocusAt.copy(focus);
      this._assignShadowSlots(focus);
    }
    if (this._shadowFading) this._stepShadowFades(dt / FADE_S);
  }

  /** Point / spot lights (and bounce fills) that want a shadow and are in the scene. */
  private _shadowCasters(focus: THREE.Vector3): Array<{ le: LightEntry; bounce: boolean; d: number }> {
    const out: Array<{ le: LightEntry; bounce: boolean; d: number }> = [];
    for (const entry of this._loadedZones.values()) {
      for (const le of entry.lightEntries.values()) {
        if (!le.def.castShadow || le.def.kind === "directional" || !le.light.parent) continue;
        const d = le.light.position.distanceTo(focus);
        out.push({ le, bounce: false, d });
        if (le.bounce?.parent) out.push({ le, bounce: true, d: d + 0.01 });   // just behind its own light
      }
    }
    return out.sort((a, b) => a.d - b.d);
  }

  /** Slots = GPU limit − the most textures any lit material reads − directional
   *  shadows − 1 spare (a model with more maps loading between rechecks). */
  private _countShadowSlots(): number {
    let maxTex = 0, dirShadows = 0;
    const env = this._scene.environment ? 1 : 0;
    const seen = new Set<THREE.Material>();
    this._scene.traverseVisible(o => {
      if (o instanceof THREE.DirectionalLight) { if (o.castShadow) dirShadows++; return; }
      const m = (o as THREE.Mesh).material;
      if (!m) return;
      for (const mat of Array.isArray(m) ? m : [m]) {
        if (seen.has(mat)) continue;
        seen.add(mat);
        const lit = mat instanceof THREE.MeshStandardMaterial || mat instanceof THREE.MeshLambertMaterial
          || mat instanceof THREE.MeshPhongMaterial || mat instanceof THREE.MeshToonMaterial
          || (mat instanceof THREE.ShaderMaterial && mat.lights);
        if (!lit) continue;
        let n = 0;
        for (const v of Object.values(mat)) if (v instanceof THREE.Texture) n++;
        if (mat instanceof THREE.ShaderMaterial)
          for (const u of Object.values(mat.uniforms)) if (u.value instanceof THREE.Texture) n++;
        if (mat instanceof THREE.MeshStandardMaterial && !mat.envMap) n += env;
        if (mat.userData?._bakedAo) n++;   // the lightmap's corner darkening image (a shader uniform)
        if (n > maxTex) maxTex = n;
      }
    });
    return Math.max(0, this._shadowTexLimit - maxTex - dirShadows - 1);
  }

  private _assignShadowSlots(focus: THREE.Vector3): void {
    const casters = this._shadowCasters(focus);
    const slots = casters.length ? this._countShadowSlots() : 0;
    this._shadowSlots = slots;
    this._shadowDirty = false;
    const held = (c: { le: LightEntry; bounce: boolean }) => (c.bounce ? c.le.bounce! : c.le.light).castShadow;
    // Over the limit (fewer slots after a model loaded, or lights just built): drop
    // the farthest held shadows at once; a failed shader is worse than a pop.
    let used = casters.filter(held).length;
    for (let i = casters.length - 1; i >= 0 && used > slots; i--) {
      if (!held(casters[i])) continue;
      this._setCasterShadow(casters[i], false);
      this._setCasterFade(casters[i], 0);
      used--;
    }
    // Fresh lights snap: on with a slot if one is free and they rank inside the budget, else dark.
    for (let i = 0; i < casters.length; i++) {
      const c = casters[i];
      if (!c.le.fresh) continue;
      if (i < slots && !held(c) && used < slots) { this._setCasterShadow(c, true); used++; }
      this._setCasterFade(c, held(c) ? 1 : 0);
    }
    for (const c of casters) c.le.fresh = false;
    this._shadowFading = true;   // the fade pass settles anything left out of place
    this._stepShadowFades(0);
    this._emitShadowStatus(casters);
  }

  /** Fade lights toward their slot (in → 1, out → 0). A light that reaches 0 hands
   *  its slot straight to the nearest waiting light in the budget. */
  private _stepShadowFades(step: number): void {
    const casters = this._shadowCasters(this._shadowFocusAt);
    const slots = this._shadowSlots;
    const held = (c: { le: LightEntry; bounce: boolean }) => (c.bounce ? c.le.bounce! : c.le.light).castShadow;
    const want = (i: number) => i < slots;
    let used = casters.filter(held).length;
    let moving = false;
    const waiting = () => casters.findIndex((c, i) => want(i) && !held(c));
    // Free slots go to waiting lights first.
    for (let w = waiting(); w >= 0 && used < slots; w = waiting()) { this._setCasterShadow(casters[w], true); used++; }
    for (let i = 0; i < casters.length; i++) {
      const c = casters[i];
      const cur = c.bounce ? c.le.bounceFade : c.le.fade;
      const target = held(c) && want(i) ? 1 : 0;
      if (cur === target) {
        if (target === 0 && held(c)) {   // faded out: hand the slot over
          this._setCasterShadow(c, false);
          const w = waiting();
          if (w >= 0) this._setCasterShadow(casters[w], true); else used--;
          moving = true;
        }
        continue;
      }
      this._setCasterFade(c, target > cur ? Math.min(1, cur + step) : Math.max(0, cur - step));
      moving = true;
    }
    if (!moving && this._shadowFading) this._emitShadowStatus(casters);
    this._shadowFading = moving;
  }

  private _setCasterShadow(c: { le: LightEntry; bounce: boolean }, on: boolean): void {
    const l = c.bounce ? c.le.bounce! : c.le.light;
    if (l.castShadow === on) return;
    l.castShadow = on;
    if (on) {
      // Same state configureShadow / _setLightOp would have left it in.
      l.shadow.autoUpdate = !c.le.def.staticShadow && !c.le.scriptOff;
      l.shadow.needsUpdate = true;   // a Static map renders once on arrival
    }
  }

  private _setCasterFade(c: { le: LightEntry; bounce: boolean }, f: number): void {
    if (c.bounce) c.le.bounceFade = f; else c.le.fade = f;
    this._applyIntensity(c.le);
  }

  private _emitShadowStatus(casters: Array<{ le: LightEntry; bounce: boolean }>): void {
    const own = casters.filter(c => !c.bounce);
    const active  = own.filter(c => c.le.light.castShadow).map(c => c.le.def.id);
    const waiting = own.filter(c => !c.le.light.castShadow).map(c => c.le.def.id);
    const used = casters.filter(c => (c.bounce ? c.le.bounce! : c.le.light).castShadow).length;
    const status: ShadowSlotStatus = { slots: this._shadowSlots, used, wanted: casters.length, active, waiting };
    const key = JSON.stringify(status);
    if (key === this._shadowStatusKey) return;
    this._shadowStatusKey = key;
    this._shadowStatus = status;
    this._bus.emit("shadow:slots", { status });
  }

  // ── Baked lighting (Phase 90 C) ───────────────────────────────────────────
  // The scene's bake (WorldConfig.bakedLighting) is applied in the dimming sweep, so
  // it lands on every rebuilt surface. With no bake, every path here returns at once.

  private _sceneLights(): LightDef[] {
    const out: LightDef[] = [];
    for (const zoneId of this._loadedZones.keys()) out.push(...(this._worldState.zones.get(zoneId)?.lights ?? []));
    return out;
  }

  /** Re-check the bake after it or a light changed. When whether it stands in for
   *  the baked lights flips, those lights are rebuilt in or out of the scene. */
  private _refreshBake(): void {
    const ref = this._worldState.world?.bakedLighting;
    if (!ref && !this._lightmaps.ref && !this._bakeLive) {
      if (this._sceneLights().some(l => l.baked)) this._emitLightmapStatus();
      return;
    }
    this._lightmaps.setRef(ref, this.gameBaseUrl());
    const live = this._lightmaps.lightsCurrent(this._sceneLights());
    if (live !== this._bakeLive) {
      this._bakeLive = live;
      for (const [zoneId, entry] of this._loadedZones)
        for (const def of this._worldState.zones.get(zoneId)?.lights ?? [])
          if (def.baked) this._buildLight(zoneId, def, entry);
    }
    this._applyDimming();   // runs the sweep
    this._emitLightmapStatus();
  }

  /** The host now knows the game's folder (editor: a project was opened). */
  refreshLightmapSource(): void {
    if (this._lightmaps.textureState !== "waiting") return;
    this._lightmaps.reload(this.gameBaseUrl());
    this._refreshBake();
  }

  private _sweepLightmaps(): void {
    if (!this._lightmaps.ref) return;
    if (this._bakeLive) this._lightmaps.apply(this.bakeSurfaces());
    else this._lightmaps.removeAll();
    this._emitLightmapStatus();
  }

  private _emitLightmapStatus(): void {
    this._bus.emit("lightmap:status", { status: this.lightmapStatus() });
  }

  /** For the Lights page: is there a bake, is it in use, what changed since. */
  lightmapStatus(): LightmapStatus {
    const ref = this._lightmaps.ref;
    const bakedLights = this._sceneLights().filter(l => l.baked && canBakeLight(l)).length;
    if (!ref) return { state: "none", bakedLights, staleSurfaces: 0 };
    const tex = this._lightmaps.textureState;
    const state = tex === "missing" ? "missing" : !this._bakeLive ? "lights-changed" : tex === "loading" || tex === "waiting" ? "loading" : "current";
    return { state, bakedLights, staleSurfaces: this._bakeLive ? this._lightmaps.staleSurfaces : 0, bakedAt: ref.bakedAt };
  }

  /** Surfaces a bake covers: walls (with trims and liners), floors, platforms, stairs
   *  and shapes that don't move, are drawn in game and are opaque. */
  bakeSurfaces(): THREE.Mesh[] {
    const out: THREE.Mesh[] = [];
    for (const entry of this._loadedZones.values()) {
      for (const g of [entry.wallsGroup, entry.floorsGroup, entry.platformsGroup, entry.stairsGroup, entry.shapesGroup])
        g.traverse(o => { if (this._bakeable(o)) out.push(o as THREE.Mesh); });
    }
    return out;
  }

  /** Things that only cast shadows into a bake: placed objects and ladders that don't move. */
  bakeOccluders(): THREE.Mesh[] {
    const out: THREE.Mesh[] = [];
    for (const entry of this._loadedZones.values()) {
      for (const g of [entry.objectsGroup, entry.laddersGroup])
        g.traverse(o => { if (this._bakeable(o)) out.push(o as THREE.Mesh); });
    }
    return out;
  }

  /** The scene's lights marked Baked that can be baked. */
  bakeLights(): LightDef[] {
    return this._sceneLights().filter(l => l.baked && canBakeLight(l));
  }

  private _bakeable(o: THREE.Object3D): boolean {
    if (!(o instanceof THREE.Mesh) || o instanceof THREE.InstancedMesh || o instanceof THREE.SkinnedMesh) return false;
    if (!o.visible) return false;
    const ud = o.userData as { editorOnly?: boolean; hideInGame?: boolean; hiddenWall?: boolean };
    if (ud.editorOnly || ud.hideInGame || ud.hiddenWall) return false;
    // Judge the surface's own material, not an editor dim / ghost copy of it.
    const own = this._dimmedMeshes.get(o) ?? this._ghostedMeshes.get(o) ?? o.material;
    for (const m of Array.isArray(own) ? own : [own])
      if (!m.visible || m.transparent || !m.colorWrite) return false;
    // A mover's meshes move: their light can't be baked in.
    for (let p: THREE.Object3D | null = o; p; p = p.parent) {
      const id = (p.userData as { editorId?: string }).editorId;
      if (id) return !this._movers.has(id);
    }
    return true;
  }

  private _removeLight(entry: ZoneEntry, id: string): void {
    const le = entry.lightEntries.get(id);
    if (!le) return;
    le.light.dispose();
    if (le.bounce) { le.bounce.dispose(); entry.lightsGroup.remove(le.bounce); }
    if ("target" in le.light && le.light.target.parent === entry.lightsGroup)
      entry.lightsGroup.remove(le.light.target);
    entry.lightsGroup.remove(le.light);
    entry.lightsGroup.remove(le.marker);
    le.marker.traverse(o => {
      if (o instanceof THREE.Mesh || o instanceof THREE.Line) {
        o.geometry.dispose();
        (o.material as THREE.Material).dispose();
      }
    });
    entry.lightEntries.delete(id);
    this._shadowDirty = true;
  }

  private _buildTriggerVolumes(zoneId: string, zone: ZoneDef, group: THREE.Group): void {
    for (const vol of zone.triggerVolumes ?? []) {
      this._buildVolumeMesh(zoneId, vol, group);
      this._buildVolumeCollider(zoneId, vol);
    }
  }

  private _buildVolumeMesh(zoneId: string, vol: TriggerVolume, group: THREE.Group): void {
    const ext = volumeExtents(vol);
    const geo = new THREE.EdgesGeometry(volumeGeometry(vol));
    const mat = new THREE.LineBasicMaterial({ color: vol.editorTint?.color ?? "#ffcc00", transparent: true, opacity: 0.9 });
    const wire = new THREE.LineSegments(geo, mat);
    wire.position.set(vol.position.x, vol.position.y + ext.y / 2, vol.position.z);
    wire.rotation.y = vol.rotation?.y ? vol.rotation.y * Math.PI / 180 : 0;
    wire.userData = { editorId: vol.id, editorType: "trigger-volume", zoneId, selectable: false, editorOnly: false, hideInGame: true };
    // Editor-only interior fill (child of the wire, so it rides position/rotation/
    // mover attachment and dies with it): 1px edges alone disappear against busy
    // scenes — a faint tinted body makes the box readable at a glance.
    // Inset a hair on every axis: a full-size fill is exactly coplanar with the
    // edge lines AND with whatever surface the volume sits flush against (a
    // ground-level kill floor's bottom face = the terrain plane) — z-fight
    // shimmer. Explicit renderOrder: fill and edges are at the SAME camera
    // distance, so the transparent sort otherwise flip-flops per frame.
    // FrontSide + hidden during preview/game: a map-wide volume's fill is
    // screen-covering translucent overdraw at retina res (measured multi-ms per
    // frame) — the editor gets the readability, play modes keep the wireframes.
    const bodyMat = new THREE.MeshBasicMaterial({
      color: vol.editorTint?.color ?? "#ffcc00",
      transparent: true,
      opacity: vol.editorTint?.opacity ?? 0.12,
      depthWrite: false,
      side: THREE.FrontSide,
    });
    const body = new THREE.Mesh(volumeGeometry(vol, 0.04), bodyMat);
    body.userData = { editorType: "trigger-volume", selectable: false };
    body.visible = !this._inPreview;
    body.renderOrder = 1;
    wire.renderOrder = 2;   // edges always draw over the fill
    wire.add(body);
    // Front arrow (v4.62.2) — spawn-marker style cone poking out of the volume's
    // front face (local −Z, what launch_player's relative "direction 0" means).
    // A child of the wire so it rides rotation/mover attachment and disposal;
    // editor-only like the interior fill (hidden in preview via the fills toggle).
    const aScale = Math.min(1.6, Math.max(0.9, Math.min(ext.x, ext.y) / 2));
    const arrow = new THREE.Mesh(
      new THREE.ConeGeometry(0.16 * aScale, 0.45 * aScale, 12),
      new THREE.MeshBasicMaterial({ color: vol.editorTint?.color ?? "#ffcc00", transparent: true, opacity: 0.9, depthWrite: false }),
    );
    arrow.rotation.x = -Math.PI / 2;                    // cone +Y → local −Z
    arrow.position.set(0, 0, -ext.z / 2 - 0.3 * aScale);
    arrow.userData = { editorType: "trigger-volume", selectable: false };
    arrow.visible = !this._inPreview;
    arrow.renderOrder = 2;
    wire.add(arrow);
    group.add(wire);
    // Attached volume (Phase 53): the wireframe rides the host's mover entry.
    // It stays a child of the zone group, so selection/dispose are untouched.
    if (vol.attachTo && this._movers.has(vol.attachTo)) this._movers.attachMeshes(vol.attachTo, [wire]);
    const arr = this._volumeMeshes.get(zoneId) ?? [];
    arr.push(wire);
    this._volumeMeshes.set(zoneId, arr);
    if (vol.visual?.enabled && vol.visual.style === "gradient") this._buildVolumeFill(zoneId, vol, group);
  }

  // Optional decorative fill — a sibling of the wireframe (NOT a child), with no
  // `hideInGame` tag so it renders in preview AND game while the wireframe is hidden.
  private _buildVolumeFill(zoneId: string, vol: TriggerVolume, group: THREE.Group): void {
    const ext  = volumeExtents(vol);
    const mat  = createVolumeFillMaterial(vol.visual!, ext.y);
    const fill = new THREE.Mesh(volumeGeometry(vol), mat);
    fill.position.set(vol.position.x, vol.position.y + ext.y / 2, vol.position.z);
    fill.rotation.y = vol.rotation?.y ? vol.rotation.y * Math.PI / 180 : 0;
    fill.userData = { editorId: vol.id, editorType: "trigger-volume", zoneId, selectable: false };
    group.add(fill);
    // The gradient fill is a runtime-visible hazard glow — it rides too (Phase 53).
    if (vol.attachTo && this._movers.has(vol.attachTo)) this._movers.attachMeshes(vol.attachTo, [fill]);
    const arr = this._volumeFills.get(zoneId) ?? [];
    arr.push(fill);
    this._volumeFills.set(zoneId, arr);
    if (vol.visual!.animate) this._animatedVolumeMats.add(mat);
  }

  // Per-frame: advance the pulse on animated fills. Called from App's scene.onUpdate.
  updateVolumeVisuals(dt: number): void {
    if (this._animatedVolumeMats.size === 0) return;
    for (const mat of this._animatedVolumeMats) mat.uniforms["uTime"]!.value += dt;
  }

  private _disposeFill(fill: THREE.Mesh): void {
    fill.parent?.remove(fill);
    fill.geometry.dispose();
    const mat = fill.material as THREE.ShaderMaterial;
    this._animatedVolumeMats.delete(mat);
    mat.dispose();
  }

  private _buildVolumeCollider(zoneId: string, vol: TriggerVolume): void {
    // Attached volume (Phase 53): parent the sensor to the host's kinematic body
    // so it rides the mover. Fallback to the classic static world-space sensor
    // whenever the host is missing, mover-disabled, or body-less (CSG/polygon
    // platforms, degenerate hulls, sensor-only objects).
    const host = vol.attachTo ? this._movers.hostFor(vol.attachTo) : null;
    const collider = ColliderBuilder.registerVolumeSensor(
      vol,
      host?.body ? { body: host.body, origin: host.origin, originQuat: host.originQuat } : undefined,
    );
    this._volumeSensors.set(collider.handle, vol.id);
    const arr = this._volumeColliders.get(zoneId) ?? [];
    arr.push(collider);
    this._volumeColliders.set(zoneId, arr);
  }

  /**
   * Phase 53: rebuild every trigger volume attached to `hostId` after the host's
   * kinematic body / mover entry changed (rebuild frees the body; register()
   * wipes attached meshes) or the host was removed (volumes fall back to static
   * sensors at their authored world pose). Volumes not yet built are skipped —
   * initial loadZone builds hosts before volumes, so this can't double-build.
   */
  private _reattachVolumes(hostId: string): void {
    for (const zoneId of this._loadedZones.keys()) {
      const vols = this._worldState.zones.get(zoneId)?.triggerVolumes?.filter(v => v.attachTo === hostId) ?? [];
      for (const vol of vols) {
        const built = (this._volumeMeshes.get(zoneId) ?? []).some(m => m.userData["editorId"] === vol.id);
        if (!built) continue;
        this._removeSingleVolume(zoneId, vol.id);
        this._addTriggerVolume(zoneId, vol);
      }
    }
  }

  private _removeTriggerVolumes(zoneId: string): void {
    const colliders = this._volumeColliders.get(zoneId);
    if (colliders) {
      for (const c of colliders) {
        this._volumeSensors.delete(c.handle);
        if (c.isValid()) physicsWorld.removeCollider(c);   // attached sensors die with their host body
      }
      this._volumeColliders.delete(zoneId);
    }
    const meshes = this._volumeMeshes.get(zoneId);
    if (meshes) {
      for (const m of meshes) {
        m.parent?.remove(m);
        m.geometry.dispose();
        (m.material as THREE.Material).dispose();
        m.traverse(o => {   // the interior-fill child
          if (o instanceof THREE.Mesh) { o.geometry.dispose(); (o.material as THREE.Material).dispose(); }
        });
      }
      this._volumeMeshes.delete(zoneId);
    }
    const fills = this._volumeFills.get(zoneId);
    if (fills) {
      for (const f of fills) this._disposeFill(f);
      this._volumeFills.delete(zoneId);
    }
    this._hoveredVolumeId.delete(zoneId);
    this._selectedVolumeId.delete(zoneId);
  }

  private _removeSingleVolume(zoneId: string, volumeId: string): void {
    // Attached volume (Phase 53): pull the visuals out of the host's mover entry
    // first. The def may already be gone from WorldState (delete path), so
    // detach by identity across all entries when the host id is unknown.
    const vol = this._worldState.zones.get(zoneId)?.triggerVolumes?.find(v => v.id === volumeId);
    // Remove wireframe
    const meshArr = this._volumeMeshes.get(zoneId) ?? [];
    const idx = meshArr.findIndex(m => m.userData["editorId"] === volumeId);
    if (idx !== -1) {
      const m = meshArr[idx]!;
      this._movers.detachMeshes(vol?.attachTo ?? null, [m]);
      m.parent?.remove(m);
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
      m.traverse(o => {   // the interior-fill child
        if (o instanceof THREE.Mesh) { o.geometry.dispose(); (o.material as THREE.Material).dispose(); }
      });
      meshArr.splice(idx, 1);
    }
    // Remove fill
    const fillArr = this._volumeFills.get(zoneId) ?? [];
    const fIdx = fillArr.findIndex(f => f.userData["editorId"] === volumeId);
    if (fIdx !== -1) {
      this._movers.detachMeshes(vol?.attachTo ?? null, [fillArr[fIdx]!]);
      this._disposeFill(fillArr[fIdx]!);
      fillArr.splice(fIdx, 1);
    }
    // Remove collider. isValid guard: an attached sensor's collider dies WITH the
    // host's freed body (host rebuild/delete) — removing it again would touch
    // freed memory. The handle map entry is dropped either way.
    const colArr = this._volumeColliders.get(zoneId) ?? [];
    const cIdx = colArr.findIndex(c => this._volumeSensors.get(c.handle) === volumeId);
    if (cIdx !== -1) {
      const c = colArr[cIdx]!;
      this._volumeSensors.delete(c.handle);
      if (c.isValid()) physicsWorld.removeCollider(c);
      colArr.splice(cIdx, 1);
    }
  }

  private _addTriggerVolume(zoneId: string, vol: TriggerVolume): void {
    const entry = this._loadedZones.get(zoneId);
    if (!entry) return;
    this._buildVolumeMesh(zoneId, vol, entry.group);
    this._buildVolumeCollider(zoneId, vol);
  }

  private _updateTriggerVolume(zoneId: string, volumeId: string, changes: Partial<TriggerVolume>): void {
    // Rebuild mesh: remove + re-add with updated data
    const zone = this._worldState.zones.get(zoneId);
    const vol  = zone?.triggerVolumes?.find(v => v.id === volumeId);
    if (!vol) return;
    this._removeSingleVolume(zoneId, volumeId);
    this._addTriggerVolume(zoneId, vol);
    // Rebuild resets materials to their build-time colors — reapply hover/select
    // state (and live-preview an editorTint edit on a selected volume).
    this._refreshVolumeHighlights(zoneId);
  }

  private _refreshVolumeHighlights(zoneId: string): void {
    const meshes     = this._volumeMeshes.get(zoneId);
    if (!meshes) return;
    const hoveredId  = this._hoveredVolumeId.get(zoneId)  ?? null;
    const selectedId = this._selectedVolumeId.get(zoneId) ?? null;
    const volDefs = this._worldState.zones.get(zoneId)?.triggerVolumes;
    for (const m of meshes) {
      const mat  = m.material as THREE.LineBasicMaterial;
      const id   = m.userData["editorId"] as string;
      const body = m.children[0] as THREE.Mesh | undefined;
      const bmat = body?.material as THREE.MeshBasicMaterial | undefined;
      // Per-volume editor shading: a custom tint owns the FILL in every state
      // (so the color picker shows its effect live while the volume is selected);
      // the EDGES keep the state colors so hover/selection stay legible.
      const tint = volDefs?.find(v => v.id === id)?.editorTint;
      if (bmat && tint) { bmat.color.set(tint.color); bmat.opacity = tint.opacity; }
      if (id === selectedId) {
        mat.color.setHex(0x00ffff); // cyan — selected
        mat.opacity = 1.0;
        if (bmat && !tint) { bmat.color.setHex(0x00ffff); bmat.opacity = 0.2; }
      } else if (id === hoveredId) {
        mat.color.setHex(0xffdd44); // light yellow — hover
        mat.opacity = 1.0;
        if (bmat && !tint) { bmat.color.setHex(0xffdd44); bmat.opacity = 0.18; }
      } else {
        mat.color.set(tint?.color ?? "#ffcc00"); // amber — idle (bright: a dim 0.45 wireframe was near-invisible)
        mat.opacity = 0.9;
        if (bmat && !tint) { bmat.color.setHex(0xffcc00); bmat.opacity = 0.12; }
      }
    }
  }

  // ── Door sensor helpers ───────────────────────────────────────────────────

  private _registerDoorSensors(zoneId: string): void {
    const zone = this._worldState.zones.get(zoneId);
    if (!zone) return;
    this._removeDoorSensors(zoneId);
    const colliders: RAPIER.Collider[] = [];
    for (const wall of zone.walls) {
      if (wall.hidden) continue;  // hidden segments have no rendered openings
      const startNode = zone.nodes.find(n => n.id === wall.startNodeId);
      const endNode   = zone.nodes.find(n => n.id === wall.endNodeId);
      if (!startNode || !endNode) continue;
      for (const opening of wall.openings) {
        if (!opening.linkedZoneId) continue;
        if (opening.type !== "door" && opening.type !== "arch") continue;
        const c = ColliderBuilder.registerDoorSensor(
          wall, opening, wall.elevation ?? 0,
          { x: startNode.x, z: startNode.z },
          { x: endNode.x, z: endNode.z },
        );
        this._doorSensors.set(c.handle, opening.linkedZoneId);
        colliders.push(c);
      }
    }
    if (colliders.length > 0) this._doorColliders.set(zoneId, colliders);
  }

  private _removeDoorSensors(zoneId: string): void {
    const colliders = this._doorColliders.get(zoneId);
    if (!colliders) return;
    for (const c of colliders) {
      this._doorSensors.delete(c.handle);
      physicsWorld.removeCollider(c);
    }
    this._doorColliders.delete(zoneId);
  }

  dispose(): void {
    this._unsubs.forEach(u => u());
    for (const zoneId of [...this._loadedZones.keys()]) this.unloadZone(zoneId);
    // Dispose remaining dim clones
    for (const mat of this._dimMaterials) mat.dispose();
    this._dimMaterials.clear();
    this._dimmedMeshes.clear();
    this._lightmaps.dispose();
  }
}
