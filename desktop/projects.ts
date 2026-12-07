// Project + autosave + export bindings. Primitives only: manifest/game-config
// semantics live in the frontend (src/project/ProjectStore.ts); this layer
// guarantees path safety, atomic writes, rotating backups, and trash.

import {
  assertSafeId,
  atomicWriteText,
  backupExisting,
  trashFile,
  type Workspace,
} from "./workspace.ts";

interface ProjectRow {
  id: string;
  name: string;
  entryScene: string;
  sceneIds: string[];
  updatedAt: string;
}

function gamesDir(ws: Workspace): string {
  return `${ws.contentDir}/games`;
}

export async function listProjects(ws: Workspace): Promise<ProjectRow[]> {
  const rows: ProjectRow[] = [];
  for await (const e of Deno.readDir(gamesDir(ws))) {
    if (!e.isDirectory) continue;
    try {
      const raw = await Deno.readTextFile(`${gamesDir(ws)}/${e.name}/manifest.json`);
      const m = JSON.parse(raw) as { manifestVersion?: number; id?: string; name?: string; entryScene?: string; scenes?: Record<string, string> };
      if (m.manifestVersion !== 1 || !m.id) continue;
      const stat = await Deno.stat(`${gamesDir(ws)}/${e.name}/manifest.json`);
      rows.push({
        id: m.id,
        name: m.name ?? m.id,
        entryScene: m.entryScene ?? "",
        sceneIds: Object.keys(m.scenes ?? {}),
        updatedAt: stat.mtime?.toISOString() ?? "",
      });
    } catch {
      // not a project folder — skip
    }
  }
  rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return rows;
}

export async function createProject(ws: Workspace, id: string): Promise<void> {
  assertSafeId(id);
  const dir = `${gamesDir(ws)}/${id}`;
  try {
    await Deno.stat(dir);
    throw new Error(`a project folder named "${id}" already exists`);
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
  await Deno.mkdir(`${dir}/scenes`, { recursive: true });
}

export async function saveScene(ws: Workspace, projectId: string, sceneId: string, json: string): Promise<{ backup: string | null }> {
  assertSafeId(projectId);
  assertSafeId(sceneId);
  JSON.parse(json); // refuse to write non-JSON — the truncation-adjacent failure mode
  const path = `${gamesDir(ws)}/${projectId}/scenes/${sceneId}.json`;
  const backup = await backupExisting(ws, `${projectId}/${sceneId}`, path);
  await atomicWriteText(path, json);
  return { backup };
}

export async function deleteScene(ws: Workspace, projectId: string, sceneId: string): Promise<void> {
  assertSafeId(projectId);
  assertSafeId(sceneId);
  await trashFile(ws, `${gamesDir(ws)}/${projectId}/scenes/${sceneId}.json`);
}

export async function writeGameFile(ws: Workspace, projectId: string, json: string): Promise<void> {
  assertSafeId(projectId);
  JSON.parse(json);
  const path = `${gamesDir(ws)}/${projectId}/game.json`;
  await backupExisting(ws, `${projectId}/game`, path);
  await atomicWriteText(path, json);
}

export async function writeProjectManifest(ws: Workspace, projectId: string, json: string): Promise<void> {
  assertSafeId(projectId);
  JSON.parse(json);
  const path = `${gamesDir(ws)}/${projectId}/manifest.json`;
  await backupExisting(ws, `${projectId}/manifest`, path);
  await atomicWriteText(path, json);
}

// ── baked lighting (Phase 90 C) ──────────────────────────────────────────────
// games/<id>/lightmaps/<sceneId>.<stamp>.png. A fresh name per bake, so the saved
// scene keeps pointing at its own image until the scene is saved with the new one.
// Older images for the scene go to the workspace trash, except the one the scene
// file on disk still uses.

/** `kind` "ao": the bake's corner-darkening image (`<scene>.ao.<stamp>.png`), pruned
 *  separately and kept while the saved scene's `bakedLighting.aoFile` names it. */
export async function writeLightmap(ws: Workspace, projectId: string, sceneId: string, base64: string, kind?: "ao"): Promise<{ file: string }> {
  assertSafeId(projectId);
  assertSafeId(sceneId);
  const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
  const PNG = [0x89, 0x50, 0x4e, 0x47];
  if (!PNG.every((b, i) => bytes[i] === b)) throw new Error("lightmap is not a PNG");
  const dir = `${gamesDir(ws)}/${projectId}/lightmaps`;
  await Deno.mkdir(dir, { recursive: true });
  const tag = kind === "ao" ? ".ao" : "";
  const name = `${sceneId}${tag}.${crypto.randomUUID().replace(/-/g, "").slice(0, 6)}.png`;
  const tmp = `${dir}/${name}.tmp`;
  await Deno.writeFile(tmp, bytes);
  await Deno.rename(tmp, `${dir}/${name}`);

  let keep: string | undefined;
  try {
    const saved = JSON.parse(await Deno.readTextFile(`${gamesDir(ws)}/${projectId}/scenes/${sceneId}.json`));
    keep = kind === "ao" ? saved?.world?.bakedLighting?.aoFile : saved?.world?.bakedLighting?.file;
  } catch { /* new scene, nothing saved yet */ }
  const mine = new RegExp(`^${sceneId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}${tag.replace(".", "\\.")}\\.[a-z0-9]{6}\\.png$`);
  for await (const e of Deno.readDir(dir)) {
    if (!e.isFile || e.name === name || !mine.test(e.name) || `lightmaps/${e.name}` === keep) continue;
    await trashFile(ws, `${dir}/${e.name}`);
  }
  return { file: `lightmaps/${name}` };
}

// ── autosave (replaces localStorage['worldeditor_autosave']) ────────────────

interface AutosaveMeta {
  projectId: string | null;
  sceneId: string | null;
  savedAt: string;
}

export async function writeAutosave(ws: Workspace, meta: { projectId: string | null; sceneId: string | null }, json: string): Promise<void> {
  JSON.parse(json);
  const full: AutosaveMeta = { ...meta, savedAt: new Date().toISOString() };
  await atomicWriteText(`${ws.stateDir}/autosave/latest.json`, json);
  await atomicWriteText(`${ws.stateDir}/autosave/latest.meta.json`, JSON.stringify(full, null, 2));
}

export async function readAutosave(ws: Workspace): Promise<{ meta: AutosaveMeta; json: string } | null> {
  try {
    const json = await Deno.readTextFile(`${ws.stateDir}/autosave/latest.json`);
    const meta = JSON.parse(await Deno.readTextFile(`${ws.stateDir}/autosave/latest.meta.json`)) as AutosaveMeta;
    return { meta, json };
  } catch {
    return null;
  }
}

export async function clearAutosave(ws: Workspace): Promise<void> {
  await Deno.remove(`${ws.stateDir}/autosave/latest.json`).catch(() => {});
  await Deno.remove(`${ws.stateDir}/autosave/latest.meta.json`).catch(() => {});
}

// ── single-file export (replaces showSaveFilePicker) ────────────────────────

export async function writeExportFile(ws: Workspace, name: string, text: string): Promise<{ path: string }> {
  assertSafeId(name);
  const path = `${ws.stateDir}/exports/${name}`;
  await backupExisting(ws, `exports/${name}`, path);
  await atomicWriteText(path, text);
  return { path };
}


// ── publish link (which hosted site a game publishes to) ────────────────────
// games/<id>/publish.json — committed with the game so the link survives a
// fresh clone. Holds NO credentials, and exportGameBundle never copies it, so
// it is not served to players. Written only when the link changes (the
// per-publish record lives in stateDir) so publishing never dirties the game.
// ONE provider per game: switching hosts replaces the link (the old site is
// left alone on its host).

export type PublishLink =
  | { provider: "netlify"; siteId: string; siteName: string; url: string }
  | { provider: "github"; owner: string; repo: string; branch: string; url: string }
  | { provider: "vercel"; projectId: string; projectName: string; teamId: string | null; url: string };

/** Drop anything that is not a field of the link's shape (nothing stray lands in a committed file). */
function cleanLink(link: PublishLink): PublishLink | null {
  if (link?.provider === "netlify" && link.siteId) {
    const { provider, siteId, siteName, url } = link;
    return { provider, siteId, siteName, url };
  }
  if (link?.provider === "github" && link.owner && link.repo) {
    const { provider, owner, repo, branch, url } = link;
    return { provider, owner, repo, branch: branch || "main", url };
  }
  if (link?.provider === "vercel" && link.projectId) {
    const { provider, projectId, projectName, teamId, url } = link;
    return { provider, projectId, projectName, teamId: teamId || null, url };
  }
  return null;
}

export async function readPublishLink(ws: Workspace, projectId: string): Promise<PublishLink | null> {
  assertSafeId(projectId);
  try {
    return cleanLink(JSON.parse(await Deno.readTextFile(`${gamesDir(ws)}/${projectId}/publish.json`)) as PublishLink);
  } catch {
    return null;
  }
}

export async function writePublishLink(ws: Workspace, projectId: string, link: PublishLink | null): Promise<void> {
  assertSafeId(projectId);
  const path = `${gamesDir(ws)}/${projectId}/publish.json`;
  if (link === null) { await trashFile(ws, path).catch(() => {}); return; }
  await Deno.stat(`${gamesDir(ws)}/${projectId}/manifest.json`);   // refuse to create a stray game folder
  const clean = cleanLink(link);
  if (!clean) throw new Error("malformed publish link");
  await atomicWriteText(path, JSON.stringify(clean, null, 2));
}
