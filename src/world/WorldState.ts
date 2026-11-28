import type { EventBus } from "@/core/EventBus";
import { DEFAULT_PLAYER_SETTINGS, SETTINGS_PAGES, resolvePlayerSettings, type SettingsPage } from "@/shared/playerSettingsDefaults";
import type { AudioMix, PlayerSettings, CharacterDef, BakedLighting } from "@/types";
import type { HistoryManager, Change, ChangeKind } from "@/editor/HistoryManager";
import type {
  SceneMetadata, WorldConfig, TerrainDef,
  ZoneDef, TransitionDef, FloorDef, WallDef, WallNode, PlatformDef, StairDef, LadderDef, ShapeDef, WorldObject,
  SceneFile, Opening, SpawnDef, TriggerVolume, CheckpointDef, DecalDef, GroupDef, NodeLinks, LightDef,
  ItemDef, StateSchema, PrefabDef, PrefabInstanceRecord, UiElementDef, ScriptDef,
} from "@/types";
import { DEFAULT_STATE_SCHEMA } from "@/scripting/GameState";

const SPAWN_ID = "__spawn__";

export class WorldState {
  metadata: SceneMetadata | null = null;
  world:    WorldConfig   | null = null;
  terrain:  TerrainDef    | null = null;

  readonly zones       = new Map<string, ZoneDef>();
  readonly transitions = new Map<string, TransitionDef>();
  activeZoneId: string | null = null;
  groups: GroupDef[] = [];

  // Project/game-level shared config (game.json, Phase 33) — session-only, set
  // by App (project open) and SceneRouter (runtime). NOT serialized: toJSON()
  // hand-builds its output from the listed fields (activeZoneId precedent).
  gameItems?:       ItemDef[];
  // Phase 68 — game-wide player-settings defaults (game.json) + this scene's
  // sparse override layer. In memory `world.playerSettings` is ALWAYS the
  // resolved merge (defaults ← game ← overrides) so every consumer keeps
  // reading it untouched; toJSON persists only the sparse layer.
  private _gamePlayerSettings?: PlayerSettings;
  scenePlayerOverrides: Partial<PlayerSettings> = {};
  // Phase 68 Part 2 — game lighting/mixer defaults + the scene's ownership.
  private _gameLighting?: NonNullable<import("@/types").GameConfig["lighting"]>;
  private _gameAudioMix?: AudioMix;
  private _sceneAudioMix?: AudioMix;
  sceneOwnsAudioMix = false;
  gameStateSchema?: Record<string, StateSchema>;
  gameUiElements?:  UiElementDef[];
  gameScripts?:     ScriptDef[];   // Phase 77 — game.json scripts, indexed in every scene (non-serialized, like gameItems)
  gameInput?:       import("@/types").GameConfig["input"];   // Phase 89: the game's controls (was the interact binding only)
  gameGraphics?:    import("@/types").GameConfig["graphics"];   // Phase 91: quality + frame cap while playing
  gameId?:          string;                                  // Phase 89: keys a player's own control changes (device-local)
  // Prefab library (Phase 44) — session-only mirror of the App's library state
  // (game.json prefabs when a project is open, else the localStorage session
  // library). Same non-serialized contract as gameItems.
  prefabLibrary?:   PrefabDef[];
  gameCharacters?:  CharacterDef[];   // Phase 86: game.json characters (non-serialized, like gameItems)

  // ── Undo journal ────────────────────────────────────────────────────────────
  private _history:  HistoryManager | null = null;
  private _journal:  Map<string, Change> | null = null;
  private _txDepth   = 0;
  private _txLabel   = "";
  private _txCoalesce: string | undefined;
  private _applying  = false;

  constructor(private readonly _bus: EventBus) {}

  setHistory(h: HistoryManager): void { this._history = h; }

  // ── Transactions ────────────────────────────────────────────────────────────
  // Wrap a user gesture so every entity it touches (incl. cascades / run-mate sync)
  // becomes one undo step. Nested transactions join the outer one.

  transaction<T>(label: string, fn: () => T, coalesce?: string): T {
    this.beginTransaction(label, coalesce);
    try { const r = fn(); this.commitTransaction(); return r; }
    catch (e) { this.abortTransaction(); throw e; }
  }

  beginTransaction(label: string, coalesce?: string): void {
    if (this._txDepth++ === 0) { this._txLabel = label; this._txCoalesce = coalesce; this._journal = new Map(); }
  }

  commitTransaction(): void {
    if (this._txDepth === 0) return;
    if (--this._txDepth > 0) return;
    const journal = this._journal;
    this._journal = null;
    if (!journal) return;
    const changes: Change[] = [];
    for (const c of journal.values()) {
      const after = this._cloneEntity(c.kind, c.zoneId, c.id);
      if (!this._eq(c.before, after)) changes.push({ ...c, after });
    }
    if (changes.length) this._history?.push({ label: this._txLabel, changes, ...(this._txCoalesce ? { coalesce: this._txCoalesce } : {}) });
  }

  abortTransaction(): void { this._txDepth = 0; this._journal = null; }

  /** Capture an entity's pre-mutation state into the open journal (first touch wins). */
  private _touch(kind: ChangeKind, zoneId: string | undefined, id: string | undefined): void {
    if (!this._journal || this._applying) return;
    const key = `${kind}:${zoneId ?? ""}:${id ?? ""}`;
    if (this._journal.has(key)) return;
    this._journal.set(key, { kind, zoneId, id, before: this._cloneEntity(kind, zoneId, id), after: null });
  }

  // ── Group mutations ──────────────────────────────────────────────────────────

  addGroup(group: GroupDef): void {
    this._touch("group", undefined, group.id);
    this.groups.push(group);
    this._bus.emit("group:added", { group });
  }

  removeGroup(id: string): void {
    this._touch("group", undefined, id);
    this.groups = this.groups.filter(g => g.id !== id);
    this._bus.emit("group:removed", { id });
  }

  updateGroup(id: string, name: string): void {
    const g = this.groups.find(g => g.id === id);
    if (!g) return;
    this._touch("group", undefined, id);
    g.name = name;
    this._bus.emit("group:updated", { id, name });
  }

  // ── Zone mutations ───────────────────────────────────────────────────────────

  addZone(zone: ZoneDef): void {
    this.zones.set(zone.id, zone);
    this._bus.emit("zone:added", { zone });
  }

  /** Unjournaled, like addZone. Exists for the prefab edit mode's staging zone
   *  (Phase 47) — nothing else removes zones (single-zone-per-scene model). */
  removeZone(zoneId: string): void {
    this.zones.delete(zoneId);
  }

  setActiveZone(zoneId: string): void {
    this.activeZoneId = zoneId;
    this._bus.emit("zone:activated", { zoneId });
  }

  // ── Floor mutations ──────────────────────────────────────────────────────────

  addFloor(zoneId: string, floor: FloorDef): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    this._touch("floor", zoneId, floor.id);
    zone.floors.push(floor);
    this._bus.emit("floor:added", { zoneId, floor });
  }

  updateFloor(zoneId: string, floorId: string, changes: Partial<FloorDef>): void {
    const zone  = this.zones.get(zoneId);
    const floor = zone?.floors.find(f => f.id === floorId);
    if (!floor) return;
    this._touch("floor", zoneId, floorId);
    if (changes.floorMesh) Object.assign(floor.floorMesh, changes.floorMesh);
    if (changes.elevation          !== undefined) floor.elevation          = changes.elevation;
    if (changes.ceilingHeight      !== undefined) floor.ceilingHeight      = changes.ceilingHeight;
    if ('materialOverrides' in changes)           floor.materialOverrides  = changes.materialOverrides;
    this._bus.emit("floor:updated", { zoneId, floorId, changes });
  }

  removeFloor(zoneId: string, floorId: string): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    this._touch("floor", zoneId, floorId);
    zone.floors = zone.floors.filter(f => f.id !== floorId);
    this._pruneOrphanNodes(zone, zoneId);  // drop the deleted polygon floor's now-unreferenced nodes
    this._bus.emit("floor:removed", { zoneId, floorId });
  }

  // ── Node mutations ───────────────────────────────────────────────────────────

  addNode(zoneId: string, node: WallNode): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    this._touch("node", zoneId, node.id);
    zone.nodes.push(node);
  }

  updateNode(zoneId: string, nodeId: string, pos: { x: number; z: number }): void {
    const zone = this.zones.get(zoneId);
    const node = zone?.nodes.find(n => n.id === nodeId);
    if (!node || !zone) return;
    this._touch("node", zoneId, nodeId);
    node.x = pos.x;
    node.z = pos.z;
    this._bus.emit("node:updated", { zoneId, nodeId, pos });

    this.propagateNodeLink(zoneId, nodeId);
  }

  /** Linked corners (copy-to-floor): pushes a node's position onto every
   *  link-mate, so dragging one floor's corner moves the stacked floors. Each
   *  mate emits its own `node:updated` so its walls rebuild through the normal
   *  path (a mate lives on another floor — the dragged node's rebuild won't
   *  cover it). Public because callers that mutate `zone.nodes` directly
   *  (NodeDragger's rect-corner sync) must still propagate. */
  propagateNodeLink(zoneId: string, nodeId: string): void {
    const zone = this.zones.get(zoneId);
    const node = zone?.nodes.find(n => n.id === nodeId);
    if (!zone || !node?.linkId) return;
    const pos = { x: node.x, z: node.z };
    for (const mate of zone.nodes) {
      if (mate.id === nodeId || mate.linkId !== node.linkId) continue;
      if (mate.x === pos.x && mate.z === pos.z) continue;   // already in sync — no redundant rebuild
      this._touch("node", zoneId, mate.id);
      mate.x = pos.x;
      mate.z = pos.z;
      this._bus.emit("node:updated", { zoneId, nodeId: mate.id, pos });
    }
  }

  /** Joins a node to a cross-floor link group (data-only, like unlinkNodes). */
  setNodeLink(zoneId: string, nodeId: string, linkId: string): void {
    const node = this.zones.get(zoneId)?.nodes.find(n => n.id === nodeId);
    if (!node) return;
    this._touch("node", zoneId, nodeId);
    node.linkId = linkId;
  }

  /** Drops the cross-floor corner link on the given nodes (data-only — no
   *  geometry changes, so no rebuild events). */
  unlinkNodes(zoneId: string, nodeIds: string[]): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    for (const id of nodeIds) {
      const node = zone.nodes.find(n => n.id === id);
      if (!node?.linkId) continue;
      this._touch("node", zoneId, id);
      delete node.linkId;
    }
  }

  removeNode(zoneId: string, nodeId: string): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    const hasWalls = zone.walls.some(w => w.startNodeId === nodeId || w.endNodeId === nodeId);
    if (hasWalls) return;
    this._touch("node", zoneId, nodeId);
    zone.nodes = zone.nodes.filter(n => n.id !== nodeId);
  }

  getNode(zoneId: string, nodeId: string): WallNode | undefined {
    return this.zones.get(zoneId)?.nodes.find(n => n.id === nodeId);
  }

  /** Every entity referencing a node — walls (start/end), floors (floorMesh.nodeIds),
   *  platforms (nodeIds). Same reference model as _pruneOrphanNodes. */
  getNodeLinks(zoneId: string, nodeId: string): NodeLinks {
    const zone = this.zones.get(zoneId);
    if (!zone) return { wallIds: [], floorIds: [], platformIds: [] };
    return {
      wallIds:     zone.walls.filter(w => w.startNodeId === nodeId || w.endNodeId === nodeId).map(w => w.id),
      floorIds:    zone.floors.filter(f => f.floorMesh.nodeIds?.includes(nodeId)).map(f => f.id),
      platformIds: zone.platforms.filter(p => p.nodeIds?.includes(nodeId)).map(p => p.id),
    };
  }

  // ── Wall mutations ───────────────────────────────────────────────────────────

  addWall(zoneId: string, wall: WallDef): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    this._touch("wall", zoneId, wall.id);
    zone.walls.push(wall);
    this._bus.emit("wall:added", { zoneId, wall });
  }

  updateWall(zoneId: string, wallId: string, changes: Partial<WallDef>): void {
    const zone = this.zones.get(zoneId);
    const wall = zone?.walls.find(w => w.id === wallId);
    if (!wall) return;
    this._touch("wall", zoneId, wallId);
    Object.assign(wall, changes);
    this._bus.emit("wall:updated", { zoneId, wallId, changes });
  }

  /** Like updateWall but marks the change as per-segment — skips run-mate sync in ZoneManager. */
  updateWallSegment(zoneId: string, wallId: string, changes: Partial<WallDef>): void {
    const zone = this.zones.get(zoneId);
    const wall = zone?.walls.find(w => w.id === wallId);
    if (!wall) return;
    this._touch("wall", zoneId, wallId);
    Object.assign(wall, changes);
    this._bus.emit("wall:updated", { zoneId, wallId, changes, segmentOnly: true });
  }

  removeWall(zoneId: string, wallId: string): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    this._touch("wall", zoneId, wallId);
    zone.walls = zone.walls.filter(w => w.id !== wallId);
    this._bus.emit("wall:removed", { zoneId, wallId });
  }

  updateOpening(zoneId: string, wallId: string, openingId: string, changes: Partial<Opening>): void {
    const zone    = this.zones.get(zoneId);
    const wall    = zone?.walls.find(w => w.id === wallId);
    const opening = wall?.openings.find(o => o.id === openingId);
    if (!opening || !wall) return;
    this._touch("wall", zoneId, wallId);  // openings live on the wall
    Object.assign(opening, changes);
    this._bus.emit("wall:updated", { zoneId, wallId, changes: { openings: wall.openings } });
  }

  addOpening(zoneId: string, wallId: string, opening: Opening): void {
    const zone = this.zones.get(zoneId);
    const wall = zone?.walls.find(w => w.id === wallId);
    if (!wall) return;
    this._touch("wall", zoneId, wallId);
    wall.openings.push(opening);
    this._bus.emit("wall:updated", { zoneId, wallId, changes: { openings: wall.openings } });
  }

  removeOpening(zoneId: string, wallId: string, openingId: string): void {
    const zone = this.zones.get(zoneId);
    const wall = zone?.walls.find(w => w.id === wallId);
    if (!wall) return;
    this._touch("wall", zoneId, wallId);
    wall.openings = wall.openings.filter(o => o.id !== openingId);
    this._bus.emit("wall:updated", { zoneId, wallId, changes: { openings: wall.openings } });
  }

  // ── Platform mutations ───────────────────────────────────────────────────────

  addPlatform(zoneId: string, platform: PlatformDef): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    this._touch("platform", zoneId, platform.id);
    zone.platforms.push(platform);
    this._bus.emit("platform:added", { zoneId, platform });
  }

  updatePlatform(zoneId: string, id: string, changes: Partial<PlatformDef>): void {
    const zone     = this.zones.get(zoneId);
    const platform = zone?.platforms.find(p => p.id === id);
    if (!platform) return;
    this._touch("platform", zoneId, id);
    Object.assign(platform, changes);
    this._bus.emit("platform:updated", { zoneId, id, changes });
  }

  removePlatform(zoneId: string, id: string): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    this._touch("platform", zoneId, id);
    zone.platforms = zone.platforms.filter(p => p.id !== id);
    this._pruneOrphanNodes(zone, zoneId);  // drop the deleted polygon platform's now-unreferenced nodes
    this._bus.emit("platform:removed", { zoneId, id });
  }

  // ── Stair mutations ──────────────────────────────────────────────────────────

  addStair(zoneId: string, stair: StairDef): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    this._touch("stair", zoneId, stair.id);
    zone.stairs.push(stair);
    this._bus.emit("stair:added", { zoneId, stair });
  }

  updateStair(zoneId: string, id: string, changes: Partial<StairDef>): void {
    const zone = this.zones.get(zoneId);
    const stair = zone?.stairs.find(s => s.id === id);
    if (!stair) return;
    this._touch("stair", zoneId, id);
    Object.assign(stair, changes);
    this._bus.emit("stair:updated", { zoneId, id, changes });
  }

  removeStair(zoneId: string, id: string): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    this._touch("stair", zoneId, id);
    zone.stairs = zone.stairs.filter(s => s.id !== id);
    this._bus.emit("stair:removed", { zoneId, id });
  }

  // ── Ladder mutations (Phase 34) ──────────────────────────────────────────────

  addLadder(zoneId: string, ladder: LadderDef): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    if (!zone.ladders) zone.ladders = [];
    this._touch("ladder", zoneId, ladder.id);
    zone.ladders.push(ladder);
    this._bus.emit("ladder:added", { zoneId, ladder });
  }

  updateLadder(zoneId: string, id: string, changes: Partial<LadderDef>): void {
    const zone   = this.zones.get(zoneId);
    const ladder = zone?.ladders?.find(l => l.id === id);
    if (!ladder) return;
    this._touch("ladder", zoneId, id);
    Object.assign(ladder, changes);
    this._bus.emit("ladder:updated", { zoneId, id, changes });
  }

  removeLadder(zoneId: string, id: string): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    this._touch("ladder", zoneId, id);
    zone.ladders = (zone.ladders ?? []).filter(l => l.id !== id);
    this._bus.emit("ladder:removed", { zoneId, id });
  }

  // ── Shape mutations ──────────────────────────────────────────────────────────

  addShape(zoneId: string, shape: ShapeDef): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    if (!zone.shapes) zone.shapes = [];
    this._touch("shape", zoneId, shape.id);
    zone.shapes.push(shape);
    this._bus.emit("shape:added", { zoneId, shape });
  }

  updateShape(zoneId: string, id: string, changes: Partial<ShapeDef>): void {
    const zone  = this.zones.get(zoneId);
    const shape = zone?.shapes?.find(s => s.id === id);
    if (!shape) return;
    // Guard the top Phase-23 hazard: `mesh` is replaced wholesale by the shallow
    // merge, so a writer that sends vertices without the existing faces silently
    // reverts a face-brush to a convex hull.
    if (import.meta.env.DEV && changes.mesh && shape.mesh?.faces?.length && !changes.mesh.faces) {
      console.warn(`WorldState.updateShape("${id}"): changes.mesh drops existing faces — face topology will be lost. Send { mesh: { ...shape.mesh, vertices } }.`);
    }
    this._touch("shape", zoneId, id);
    Object.assign(shape, changes);
    this._bus.emit("shape:updated", { zoneId, id, changes });
  }

  removeShape(zoneId: string, id: string): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    this._touch("shape", zoneId, id);
    zone.shapes = (zone.shapes ?? []).filter(s => s.id !== id);
    this._bus.emit("shape:removed", { zoneId, id });
  }

  // ── Object mutations ─────────────────────────────────────────────────────────

  addObject(zoneId: string, object: WorldObject): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    this._touch("object", zoneId, object.id);
    zone.objects.push(object);
    this._bus.emit("object:added", { zoneId, object });
  }

  updateObject(zoneId: string, id: string, changes: Partial<WorldObject>): void {
    const zone = this.zones.get(zoneId);
    const obj  = zone?.objects.find(o => o.id === id);
    if (!obj) return;
    this._touch("object", zoneId, id);
    Object.assign(obj, changes);
    this._bus.emit("object:updated", { id, zoneId, changes });
  }

  removeObject(zoneId: string, id: string): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    this._touch("object", zoneId, id);
    zone.objects = zone.objects.filter(o => o.id !== id);
    this._bus.emit("object:removed", { zoneId, id });
  }

  setDefaultSpawn(spawn: SpawnDef): void {
    if (!this.world) {
      this.world = {
        size: { width: 200, depth: 200 },
        ambientLight: { color: "#aabbcc", intensity: 0.5 },
        sunLight: { color: "#fff4e0", intensity: 2.0, position: { x: 30, y: 50, z: 20 } },
        skybox: "sky", fogColor: "#1a1f2e", fogDensity: 0.012,
        playerSettings: { ...DEFAULT_PLAYER_SETTINGS },
      };
    }
    this._touch("spawn", undefined, SPAWN_ID);
    this.world.defaultSpawn = spawn;
  }

  // ── Trigger volume mutations ─────────────────────────────────────────────────

  addTriggerVolume(zoneId: string, volume: TriggerVolume): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    if (!zone.triggerVolumes) zone.triggerVolumes = [];
    this._touch("triggerVolume", zoneId, volume.id);
    zone.triggerVolumes.push(volume);
    this._bus.emit("triggervolume:added", { zoneId, volume });
  }

  updateTriggerVolume(zoneId: string, id: string, changes: Partial<TriggerVolume>): void {
    const zone   = this.zones.get(zoneId);
    const volume = zone?.triggerVolumes?.find(v => v.id === id);
    if (!volume) return;
    this._touch("triggerVolume", zoneId, id);
    Object.assign(volume, changes);
    this._bus.emit("triggervolume:updated", { zoneId, id, changes });
  }

  removeTriggerVolume(zoneId: string, id: string): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    this._touch("triggerVolume", zoneId, id);
    zone.triggerVolumes = (zone.triggerVolumes ?? []).filter(v => v.id !== id);
    this._bus.emit("triggervolume:removed", { zoneId, id });
  }

  // ── Checkpoint mutations ─────────────────────────────────────────────────────

  addCheckpoint(zoneId: string, checkpoint: CheckpointDef): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    if (!zone.checkpoints) zone.checkpoints = [];
    this._touch("checkpoint", zoneId, checkpoint.id);
    zone.checkpoints.push(checkpoint);
    this._bus.emit("checkpoint:added", { zoneId, checkpoint });
  }

  updateCheckpoint(zoneId: string, id: string, changes: Partial<CheckpointDef>): void {
    const zone = this.zones.get(zoneId);
    const cp   = zone?.checkpoints?.find(c => c.id === id);
    if (!cp) return;
    this._touch("checkpoint", zoneId, id);
    Object.assign(cp, changes);
    this._bus.emit("checkpoint:updated", { zoneId, id, changes });
  }

  removeCheckpoint(zoneId: string, id: string): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    this._touch("checkpoint", zoneId, id);
    zone.checkpoints = (zone.checkpoints ?? []).filter(c => c.id !== id);
    this._bus.emit("checkpoint:removed", { zoneId, id });
  }

  // ── Light mutations ──────────────────────────────────────────────────────────

  addLight(zoneId: string, light: LightDef): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    if (!zone.lights) zone.lights = [];
    this._touch("light", zoneId, light.id);
    zone.lights.push(light);
    this._bus.emit("light:added", { zoneId, light });
  }

  updateLight(zoneId: string, id: string, changes: Partial<LightDef>): void {
    const zone  = this.zones.get(zoneId);
    const light = zone?.lights?.find(l => l.id === id);
    if (!light) return;
    this._touch("light", zoneId, id);
    Object.assign(light, changes);
    this._bus.emit("light:updated", { zoneId, id, changes });
  }

  removeLight(zoneId: string, id: string): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    this._touch("light", zoneId, id);
    zone.lights = (zone.lights ?? []).filter(l => l.id !== id);
    this._bus.emit("light:removed", { zoneId, id });
  }

  /** World-level ambient/sun/environment edit. Journaled ("worldLighting") inside a transaction. */
  updateWorldLighting(changes: { ambient?: Partial<WorldConfig["ambientLight"]>; sun?: Partial<WorldConfig["sunLight"]>; envIntensity?: number; quality?: "fancy" | "fast" }): void {
    if (!this.world) {
      // Fresh session with no loaded/saved world yet — seed the default config
      // (same block setDefaultSpawn uses) so the edit has somewhere to live.
      this.world = {
        size: { width: 200, depth: 200 },
        ambientLight: { color: "#aabbcc", intensity: 0.5 },
        sunLight: { color: "#fff4e0", intensity: 2.0, position: { x: 30, y: 50, z: 20 } },
        skybox: "sky", fogColor: "#1a1f2e", fogDensity: 0.012,
        playerSettings: { ...DEFAULT_PLAYER_SETTINGS },
      };
    }
    this._touch("worldLighting", undefined, undefined);
    if (changes.ambient || changes.sun || changes.envIntensity !== undefined) this.world.lightingFromGame = undefined;   // Phase 68 — editing takes ownership
    if (changes.ambient) this.world.ambientLight = { ...this.world.ambientLight, ...changes.ambient };
    if (changes.sun)     this.world.sunLight     = { ...this.world.sunLight,     ...changes.sun };
    if (changes.envIntensity !== undefined) this.world.envIntensity = changes.envIntensity;
    if (changes.quality !== undefined) this.world.lightingQuality = changes.quality;
    this._emitWorldLighting();
  }

  private _emitWorldLighting(): void {
    if (!this.world) return;
    this._bus.emit("world:lighting", {
      ambient: { color: this.world.ambientLight.color, intensity: this.world.ambientLight.intensity },
      sun:     { color: this.world.sunLight.color,     intensity: this.world.sunLight.intensity },
      envIntensity: this.world.envIntensity ?? 1,
      quality: this.world.lightingQuality ?? "fancy",
    });
  }

  /** Scene-level audio edit (ambient/music/mix). Not journaled (matches lighting/playerSettings). */
  updateWorldAudio(changes: Partial<NonNullable<WorldConfig["audio"]>>): void {
    if (!this.world) {
      this.world = {
        size: { width: 200, depth: 200 },
        ambientLight: { color: "#aabbcc", intensity: 0.5 },
        sunLight: { color: "#fff4e0", intensity: 2.0, position: { x: 30, y: 50, z: 20 } },
        skybox: "sky", fogColor: "#1a1f2e", fogDensity: 0.012,
        playerSettings: { ...DEFAULT_PLAYER_SETTINGS },
      };
    }
    if (changes.mix) { this.sceneOwnsAudioMix = true; this._sceneAudioMix = { ...this._sceneAudioMix, ...changes.mix } as AudioMix; }
    this.world.audio = { ...this.world.audio, ...changes };
    this._bus.emit("world:audio", { audio: this.world.audio });
  }

  /** Bake or clear the scene's baked lighting (Phase 90 C). Not journaled: the image is
   *  already on disk, so undo couldn't bring the old one back. */
  setBakedLighting(bakedLighting: BakedLighting | undefined): void {
    if (!this.world) return;
    if (bakedLighting) this.world.bakedLighting = bakedLighting;
    else delete this.world.bakedLighting;
    this._bus.emit("world:baked-lighting", { bakedLighting });
  }

  /** Scene-level skybox selection ("sky" = procedural, else a SkyboxDef id). Not journaled
   *  (matches lighting/audio/playerSettings). Applied live via world:sky in SceneManager. */
  updateWorldSky(skybox: string): void {
    if (!this.world) {
      this.world = {
        size: { width: 200, depth: 200 },
        ambientLight: { color: "#aabbcc", intensity: 0.5 },
        sunLight: { color: "#fff4e0", intensity: 2.0, position: { x: 30, y: 50, z: 20 } },
        skybox: "sky", fogColor: "#1a1f2e", fogDensity: 0.012,
        playerSettings: { ...DEFAULT_PLAYER_SETTINGS },
      };
    }
    this.world.lightingFromGame = undefined;   // Phase 68 — editing takes ownership
    this.world.skybox = skybox;
    this._bus.emit("world:sky", { skybox });
  }

  // ── Player settings (Phase 68: game defaults + per-scene overrides) ─────────

  get gamePlayerSettings(): PlayerSettings | undefined { return this._gamePlayerSettings; }

  /** Set/replace the game-wide defaults (game.json) and re-resolve. */
  setGamePlayerSettings(ps: PlayerSettings | undefined): void {
    this._gamePlayerSettings = ps;
    this._resolvePlayerSettings();
  }

  /** Scene-scope edit: lands in the override layer AND the resolved view. */
  updateScenePlayerSettings(changes: Partial<PlayerSettings>): void {
    this.scenePlayerOverrides = { ...this.scenePlayerOverrides, ...changes };
    this._resolvePlayerSettings();
  }

  /** Flip one page's override: ON copies the page's current effective values
   *  into the scene layer (nothing visibly changes); OFF deletes them (the
   *  page snaps to game defaults). */
  setSettingsPageOverride(page: SettingsPage, on: boolean): void {
    const next = { ...this.scenePlayerOverrides };
    const eff = this.world?.playerSettings ?? resolvePlayerSettings(this._gamePlayerSettings, this.scenePlayerOverrides);
    for (const k of SETTINGS_PAGES[page]) {
      if (on) (next as Record<string, unknown>)[k] = eff[k];
      else delete (next as Record<string, unknown>)[k];
    }
    this.scenePlayerOverrides = next;
    this._resolvePlayerSettings();
  }

  /** "Make these the game defaults": returns the resolved settings (the new
   *  game layer — caller persists to game.json) and clears every override. */
  promoteSettingsToGame(): PlayerSettings {
    const resolved = resolvePlayerSettings(this._gamePlayerSettings, this.scenePlayerOverrides);
    this._gamePlayerSettings = resolved;
    this.scenePlayerOverrides = {};
    this._resolvePlayerSettings();
    return resolved;
  }

  private _resolvePlayerSettings(): void {
    if (!this.world) return;
    this.world.playerSettings = resolvePlayerSettings(this._gamePlayerSettings, this.scenePlayerOverrides);
  }

  // ── Lighting / audio-mix game defaults (Phase 68 Part 2) ───────────────────

  get gameLighting(): import("@/types").GameConfig["lighting"] { return this._gameLighting; }
  get gameAudioMix(): AudioMix | undefined { return this._gameAudioMix; }

  setGameLighting(l: import("@/types").GameConfig["lighting"]): void {
    this._gameLighting = l ?? undefined;
    this._resolveLighting(true);
  }
  setGameAudioMix(mix: AudioMix | undefined): void {
    this._gameAudioMix = mix ? { ...mix } : undefined;
    this._resolveAudioMix(true);
  }

  /** "Use game defaults": the scene follows the game's lighting again. */
  inheritLighting(): void {
    if (!this.world) return;
    this.world.lightingFromGame = true;
    this._resolveLighting(true);
  }
  /** "Use game defaults" for the mixer. */
  inheritAudioMix(): void {
    this.sceneOwnsAudioMix = false;
    this._sceneAudioMix = undefined;
    this._resolveAudioMix(true);
  }
  /** Promote this scene's lighting to the game defaults (caller persists). */
  promoteLightingToGame(): NonNullable<import("@/types").GameConfig["lighting"]> {
    const w = this.world!;
    this._gameLighting = {
      ambientLight: { ...w.ambientLight }, sunLight: { ...w.sunLight },
      envIntensity: w.envIntensity, skybox: w.skybox, fogColor: w.fogColor, fogDensity: w.fogDensity,
    };
    w.lightingFromGame = true;
    return structuredClone(this._gameLighting);
  }
  /** Promote this scene's mixer to the game default (caller persists). */
  promoteAudioMixToGame(): AudioMix {
    const mix: AudioMix = { master: 1, music: 1, sfx: 1, ambient: 1, ...this._sceneAudioMix ?? this._gameAudioMix };
    this._gameAudioMix = { ...mix };
    this.sceneOwnsAudioMix = false;
    this._sceneAudioMix = undefined;
    this._resolveAudioMix(true);
    return mix;
  }

  private _resolveLighting(emit: boolean): void {
    const w = this.world;
    if (!w || !w.lightingFromGame || !this._gameLighting) return;
    const g = this._gameLighting;
    w.ambientLight = { ...g.ambientLight };
    w.sunLight     = { ...g.sunLight };
    w.envIntensity = g.envIntensity;
    w.skybox       = g.skybox;
    w.fogColor     = g.fogColor;
    w.fogDensity   = g.fogDensity;
    if (emit) {
      this._bus.emit("world:lighting", {
        ambient: { color: w.ambientLight.color, intensity: w.ambientLight.intensity },
        sun:     { color: w.sunLight.color,     intensity: w.sunLight.intensity },
        envIntensity: w.envIntensity ?? 1,
        quality: w.lightingQuality ?? "fancy",
      });
      this._bus.emit("world:sky", { skybox: w.skybox });
    }
  }
  private _resolveAudioMix(emit = false): void {
    const w = this.world;
    if (!w) return;
    const mix = this.sceneOwnsAudioMix ? this._sceneAudioMix : this._gameAudioMix;
    w.audio = { ...w.audio, mix: mix ? { ...mix } : undefined };
    if (emit) this._bus.emit("world:audio", { audio: w.audio });
  }

  // ── Decal mutations ──────────────────────────────────────────────────────────

  addDecal(zoneId: string, decal: DecalDef): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    if (!zone.decals) zone.decals = [];
    this._touch("decal", zoneId, decal.id);
    zone.decals.push(decal);
    this._bus.emit("decal:added", { zoneId, decal });
  }

  updateDecal(zoneId: string, id: string, changes: Partial<DecalDef>): void {
    const zone  = this.zones.get(zoneId);
    const decal = zone?.decals?.find(d => d.id === id);
    if (!decal) return;
    this._touch("decal", zoneId, id);
    Object.assign(decal, changes);
    this._bus.emit("decal:updated", { zoneId, id, changes });
  }

  removeDecal(zoneId: string, id: string): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    this._touch("decal", zoneId, id);
    zone.decals = (zone.decals ?? []).filter(d => d.id !== id);
    this._bus.emit("decal:removed", { zoneId, id });
  }

  // ── Prefab instance records (Phase 44) ───────────────────────────────────────
  // Pure link metadata for placed prefab instances — no meshes, no ZoneManager
  // listener; journaled so undoing an instance delete restores the link.

  addPrefabInstance(zoneId: string, record: PrefabInstanceRecord): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    if (!zone.prefabInstances) zone.prefabInstances = [];
    this._touch("prefabInstance", zoneId, record.id);
    zone.prefabInstances.push(record);
    this._bus.emit("prefabinstance:added", { zoneId, record });
  }

  updatePrefabInstance(zoneId: string, id: string, changes: Partial<PrefabInstanceRecord>): void {
    const zone = this.zones.get(zoneId);
    const rec  = zone?.prefabInstances?.find(r => r.id === id);
    if (!rec) return;
    this._touch("prefabInstance", zoneId, id);
    Object.assign(rec, changes);
    this._bus.emit("prefabinstance:updated", { zoneId, id, changes });
  }

  removePrefabInstance(zoneId: string, id: string): void {
    const zone = this.zones.get(zoneId);
    if (!zone) return;
    this._touch("prefabInstance", zoneId, id);
    zone.prefabInstances = (zone.prefabInstances ?? []).filter(r => r.id !== id);
    this._bus.emit("prefabinstance:removed", { zoneId, id });
  }

  // ── Transition mutations ─────────────────────────────────────────────────────

  addTransition(transition: TransitionDef): void {
    this._touch("transition", undefined, transition.id);
    this.transitions.set(transition.id, transition);
    this._bus.emit("transition:added", { transition });
  }

  // ── Undo/redo apply (called by HistoryManager) ───────────────────────────────

  /** Replay a transaction's per-entity diffs. dir "before" = undo, "after" = redo. */
  _applyChanges(changes: Change[], dir: "before" | "after"): void {
    this._applying = true;
    // Phase 1 — set all data first so events read a consistent world.
    for (const c of changes) {
      const v = dir === "before" ? c.before : c.after;
      this._setEntity(c.kind, c.zoneId, c.id, v == null ? null : structuredClone(v));
    }
    // Phase 2 — emit the existing per-entity events so ZoneManager rebuilds only what changed.
    // No blanket deselect: the selection survives undo/redo the same way it survives live
    // edits — `*:removed` prunes deleted entities, `*:rebuilt`/`*:updated` re-attach the rest.
    for (const c of changes) this._emitChange(c, dir);
    this._applying = false;
  }

  private _emitChange(c: Change, dir: "before" | "after"): void {
    const target = dir === "before" ? c.before : c.after;
    const source = dir === "before" ? c.after  : c.before;
    const state: "added" | "removed" | "updated" =
      target == null ? "removed" : source == null ? "added" : "updated";
    const z = c.zoneId as string;
    const id = c.id as string;
    switch (c.kind) {
      case "floor":
        if (state === "added")        this._bus.emit("floor:added", { zoneId: z, floor: target as FloorDef });
        else if (state === "removed") this._bus.emit("floor:removed", { zoneId: z, floorId: id });
        else                          this._bus.emit("floor:updated", { zoneId: z, floorId: id, changes: target as Partial<FloorDef> });
        break;
      case "wall":
        if (state === "added")        this._bus.emit("wall:added", { zoneId: z, wall: target as WallDef });
        else if (state === "removed") this._bus.emit("wall:removed", { zoneId: z, wallId: id });
        else                          this._bus.emit("wall:updated", { zoneId: z, wallId: id, changes: target as Partial<WallDef> });
        break;
      case "node":
        // Only position changes have an event; add/remove rely on the co-changed wall/floor.
        if (state === "updated") { const n = target as WallNode; this._bus.emit("node:updated", { zoneId: z, nodeId: id, pos: { x: n.x, z: n.z } }); }
        break;
      case "platform":
        if (state === "added")        this._bus.emit("platform:added", { zoneId: z, platform: target as PlatformDef });
        else if (state === "removed") this._bus.emit("platform:removed", { zoneId: z, id });
        else                          this._bus.emit("platform:updated", { zoneId: z, id, changes: target as Partial<PlatformDef> });
        break;
      case "stair":
        if (state === "added")        this._bus.emit("stair:added", { zoneId: z, stair: target as StairDef });
        else if (state === "removed") this._bus.emit("stair:removed", { zoneId: z, id });
        else                          this._bus.emit("stair:updated", { zoneId: z, id, changes: target as Partial<StairDef> });
        break;
      case "shape":
        if (state === "added")        this._bus.emit("shape:added", { zoneId: z, shape: target as ShapeDef });
        else if (state === "removed") this._bus.emit("shape:removed", { zoneId: z, id });
        else                          this._bus.emit("shape:updated", { zoneId: z, id, changes: target as Partial<ShapeDef> });
        break;
      case "ladder":
        if (state === "added")        this._bus.emit("ladder:added", { zoneId: z, ladder: target as LadderDef });
        else if (state === "removed") this._bus.emit("ladder:removed", { zoneId: z, id });
        else                          this._bus.emit("ladder:updated", { zoneId: z, id, changes: target as Partial<LadderDef> });
        break;
      case "object":
        if (state === "added")        this._bus.emit("object:added", { zoneId: z, object: target as WorldObject });
        else if (state === "removed") this._bus.emit("object:removed", { zoneId: z, id });
        else                          this._bus.emit("object:updated", { id, zoneId: z, changes: target as Partial<WorldObject> });
        break;
      case "triggerVolume":
        if (state === "added")        this._bus.emit("triggervolume:added", { zoneId: z, volume: target as TriggerVolume });
        else if (state === "removed") this._bus.emit("triggervolume:removed", { zoneId: z, id });
        else                          this._bus.emit("triggervolume:updated", { zoneId: z, id, changes: target as Partial<TriggerVolume> });
        break;
      case "decal":
        if (state === "added")        this._bus.emit("decal:added", { zoneId: z, decal: target as DecalDef });
        else if (state === "removed") this._bus.emit("decal:removed", { zoneId: z, id });
        else                          this._bus.emit("decal:updated", { zoneId: z, id, changes: target as Partial<DecalDef> });
        break;
      case "checkpoint":
        // v4.79.63 — undo/redo finally moves the marker too (the long-known
        // "checkpoint undo reverts data but not the marker" gap): CheckpointTool
        // builds/rebuilds/removes markers off these same events.
        if (state === "added")        this._bus.emit("checkpoint:added", { zoneId: z, checkpoint: target as CheckpointDef });
        else if (state === "removed") this._bus.emit("checkpoint:removed", { zoneId: z, id });
        else                          this._bus.emit("checkpoint:updated", { zoneId: z, id, changes: target as Partial<CheckpointDef> });
        break;
      case "light":
        if (state === "added")        this._bus.emit("light:added", { zoneId: z, light: target as LightDef });
        else if (state === "removed") this._bus.emit("light:removed", { zoneId: z, id });
        else                          this._bus.emit("light:updated", { zoneId: z, id, changes: target as Partial<LightDef> });
        break;
      case "group":
        if (state === "added")        this._bus.emit("group:added", { group: target as GroupDef });
        else if (state === "removed") this._bus.emit("group:removed", { id });
        else                          this._bus.emit("group:updated", { id, name: (target as GroupDef).name });
        break;
      case "spawn":
        if (target) this._bus.emit("spawn:updated", { position: (target as SpawnDef).position });
        break;
      case "worldLighting":
        this._emitWorldLighting();
        break;
      case "transition":
        if (state !== "removed") this._bus.emit("transition:added", { transition: target as TransitionDef });
        break;
      case "prefabInstance":
        if (state === "added")        this._bus.emit("prefabinstance:added", { zoneId: z, record: target as PrefabInstanceRecord });
        else if (state === "removed") this._bus.emit("prefabinstance:removed", { zoneId: z, id });
        else                          this._bus.emit("prefabinstance:updated", { zoneId: z, id, changes: target as Partial<PrefabInstanceRecord> });
        break;
    }
  }

  // ── Journal helpers ──────────────────────────────────────────────────────────

  private _eq(a: unknown, b: unknown): boolean { return JSON.stringify(a) === JSON.stringify(b); }

  private _cloneEntity(kind: ChangeKind, zoneId: string | undefined, id: string | undefined): unknown | null {
    const e = this._findEntity(kind, zoneId, id);
    return e == null ? null : structuredClone(e);
  }

  private _findEntity(kind: ChangeKind, zoneId: string | undefined, id: string | undefined): unknown | undefined {
    if (kind === "group")      return this.groups.find(g => g.id === id);
    if (kind === "spawn")      return this.world?.defaultSpawn;
    if (kind === "worldLighting") {
      const w = this.world;
      return w && { ambientLight: w.ambientLight, sunLight: w.sunLight, envIntensity: w.envIntensity,
                    lightingQuality: w.lightingQuality, lightingFromGame: w.lightingFromGame };
    }
    if (kind === "transition") return this.transitions.get(id!);
    return this._zoneArr(kind, zoneId)?.find(e => (e as { id: string }).id === id);
  }

  private _setEntity(kind: ChangeKind, zoneId: string | undefined, id: string | undefined, value: unknown | null): void {
    if (kind === "group") {
      this.groups = this.groups.filter(g => g.id !== id);
      if (value) this.groups.push(value as GroupDef);
      return;
    }
    if (kind === "spawn") {
      if (this.world && value) this.world.defaultSpawn = value as SpawnDef;
      return;
    }
    if (kind === "worldLighting") {
      if (this.world && value) Object.assign(this.world, value as Partial<WorldConfig>);
      return;
    }
    if (kind === "transition") {
      if (value) this.transitions.set(id!, value as TransitionDef);
      else this.transitions.delete(id!);
      return;
    }
    const arr = this._zoneArr(kind, zoneId);
    if (!arr) return;
    const idx = arr.findIndex(e => (e as { id: string }).id === id);
    if (value == null) { if (idx >= 0) arr.splice(idx, 1); }
    else if (idx >= 0)   arr[idx] = value;
    else                 arr.push(value);
  }

  private _zoneArr(kind: ChangeKind, zoneId: string | undefined): unknown[] | null {
    const zone = zoneId ? this.zones.get(zoneId) : undefined;
    if (!zone) return null;
    switch (kind) {
      case "floor":         return zone.floors;
      case "wall":          return zone.walls;
      case "node":          return zone.nodes;
      case "platform":      return zone.platforms;
      case "stair":         return zone.stairs;
      case "ladder":        return (zone.ladders ??= []);
      case "shape":         return (zone.shapes ??= []);
      case "object":        return zone.objects;
      case "triggerVolume": return (zone.triggerVolumes ??= []);
      case "checkpoint":    return (zone.checkpoints ??= []);
      case "decal":         return (zone.decals ??= []);
      case "light":         return (zone.lights ??= []);
      case "prefabInstance": return (zone.prefabInstances ??= []);
      default:              return null;
    }
  }

  /** Journaled version of WorldLoader.pruneOrphanNodes — captures each removed node first. */
  private _pruneOrphanNodes(zone: ZoneDef, zoneId: string): void {
    if (!zone.nodes?.length) return;
    const ref = new Set<string>();
    for (const w of zone.walls)     { ref.add(w.startNodeId); ref.add(w.endNodeId); }
    for (const f of zone.floors)    f.floorMesh.nodeIds?.forEach(id => ref.add(id));
    for (const p of zone.platforms) p.nodeIds?.forEach(id => ref.add(id));
    for (const n of zone.nodes) if (!ref.has(n.id)) this._touch("node", zoneId, n.id);
    zone.nodes = zone.nodes.filter(n => ref.has(n.id));
  }

  // ── Serialization ────────────────────────────────────────────────────────────

  toJSON(): SceneFile {
    return {
      metadata:    { ...(this.metadata ?? { name: "Untitled", version: "1", author: "", created: new Date().toISOString(), lastModified: new Date().toISOString() }), uvVersion: 1 },  // Phase 10.8: every save is world-space-UV
      world:       (this.world ? { ...this.world, playerSettings: this.scenePlayerOverrides as PlayerSettings,
                       ...(this.world.audio ? { audio: { ...this.world.audio, mix: this.sceneOwnsAudioMix ? this._sceneAudioMix : undefined } } : {}) } : undefined) ?? { size: { width: 200, depth: 200 }, ambientLight: { color: "#aabbcc", intensity: 0.5 }, sunLight: { color: "#fff4e0", intensity: 2.0, position: { x: 30, y: 50, z: 20 } }, skybox: "sky", fogColor: "#1a1f2e", fogDensity: 0.012, playerSettings: { ...DEFAULT_PLAYER_SETTINGS }, stateSchema: DEFAULT_STATE_SCHEMA },
      terrain:     this.terrain  ?? null,
      // The prefab / brush edit modes' staging zones must NEVER serialize (belt-and-
      // braces on top of the App's save/autosave gates — Phase 47).
      zones:       [...this.zones.values()].filter(z => z.id !== "__prefab_edit__" && z.id !== "__brush_edit__"),
      transitions: [...this.transitions.values()],
      groups:      this.groups,
    };
  }

  loadFromJSON(file: SceneFile): void {
    this.metadata = file.metadata;
    this.world    = file.world;
    // Phase 68 — whatever the file carries (full legacy settings or a sparse
    // override layer) IS the scene's override layer; resolve into memory.
    this.scenePlayerOverrides = { ...(file.world?.playerSettings ?? {}) } as Partial<PlayerSettings>;
    this._resolvePlayerSettings();
    // Phase 68 Part 2 — audio-mix ownership is presence-based; lighting follows
    // the game layer when the scene says so.
    this._sceneAudioMix = file.world?.audio?.mix ? { ...file.world.audio.mix } : undefined;
    this.sceneOwnsAudioMix = !!file.world?.audio?.mix;
    this._resolveAudioMix();
    this._resolveLighting(false);
    this.terrain  = file.terrain;
    this.zones.clear();
    this.transitions.clear();
    for (const zone of file.zones)        this.zones.set(zone.id, zone);
    for (const trans of file.transitions) this.transitions.set(trans.id, trans);
    this.groups       = file.groups ?? [];
    this.activeZoneId = file.zones[0]?.id ?? null;
    this._bus.emit("world:loaded", { metadata: file.metadata });
    if (this.world) this._bus.emit("world:lighting", {
      ambient: { color: this.world.ambientLight.color, intensity: this.world.ambientLight.intensity },
      sun:     { color: this.world.sunLight.color,     intensity: this.world.sunLight.intensity },
      envIntensity: this.world.envIntensity ?? 1,
      quality: this.world.lightingQuality ?? "fancy",
    });
    if (this.world?.audio) this._bus.emit("world:audio", { audio: this.world.audio });
    this._bus.emit("world:sky", { skybox: this.world?.skybox ?? "sky" });
  }
}
