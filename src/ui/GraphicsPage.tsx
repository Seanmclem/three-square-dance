import type { FrameCap, GameGraphics, GraphicsQuality, GraphicsSettings } from "@/core/FrameGovernor";

/**
 * Phase 91: QUALITY and FRAME RATE while playing. The editor's main menu → Graphics edits
 * the game's defaults (with "players can change"); the pause menu shows the same two rows
 * for the player's own choice.
 */
export const QUALITY_OPTIONS: Array<{ v: GraphicsQuality; label: string; tip: string }> = [
  { v: "auto", label: "AUTO", tip: "Lowers the sharpness and shadow detail while frames run late, and raises them again when there's room" },
  { v: "high", label: "HIGH", tip: "Always full sharpness and shadows" },
  { v: "low",  label: "LOW",  tip: "Always the lightest: fewer pixels and smaller shadow maps" },
];
export const CAP_OPTIONS: Array<{ v: FrameCap; label: string; tip: string }> = [
  { v: 0,  label: "SCREEN", tip: "As fast as the screen refreshes" },
  { v: 60, label: "60",     tip: "A steady 60 frames a second, even on 120 Hz screens" },
  { v: 30, label: "30",     tip: "A steady 30: smoother than a rate that dips, and easier on batteries" },
];

const LABEL: React.CSSProperties = { color: "#c2cadb", fontSize: 10, fontWeight: 600, letterSpacing: 1 };
const NOTE:  React.CSSProperties = { color: "#c2cadb", fontSize: 11, lineHeight: 1.5, marginTop: 8 };

export function Segments<T extends string | number>({ label, value, options, onChange }: {
  label: string; value: T; options: Array<{ v: T; label: string; tip: string }>; onChange: (v: T) => void;
}) {
  return (
    <div style={{ marginBottom: 12 }}>
      <div style={LABEL}>{label}</div>
      <div style={{ display: "flex", gap: 4, marginTop: 4 }}>
        {options.map(o => (
          <button key={String(o.v)} onClick={() => onChange(o.v)} title={o.tip} aria-pressed={value === o.v}
            style={{
              flex: 1, padding: "6px 0", borderRadius: 4, fontSize: 11, fontFamily: "monospace", cursor: "pointer",
              border: "1px solid " + (value === o.v ? "rgba(80,140,255,0.5)" : "rgba(255,255,255,0.12)"),
              background: value === o.v ? "rgba(80,140,255,0.25)" : "rgba(46,46,46,0.9)",
              color: value === o.v ? "#80aaff" : "#dde3f0",
            }}>
            {o.label}
          </button>
        ))}
      </div>
      <div style={NOTE}>{options.find(o => o.v === value)?.tip}</div>
    </div>
  );
}

/** The two rows, shared by the editor page and the pause menu. */
export function GraphicsRows({ value, onChange }: { value: GraphicsSettings; onChange: (g: GraphicsSettings) => void }) {
  return (
    <>
      <Segments label="QUALITY" value={value.quality ?? "auto"} options={QUALITY_OPTIONS}
        onChange={q => onChange({ ...value, quality: q === "auto" ? undefined : q })} />
      <Segments label="FRAME RATE" value={value.frameCap ?? 0} options={CAP_OPTIONS}
        onChange={c => onChange({ ...value, frameCap: c || undefined })} />
    </>
  );
}

export function graphicsSummary(g: GameGraphics | undefined): string {
  return `${(g?.quality ?? "auto")} · ${g?.frameCap ? `${g.frameCap} fps` : "screen rate"}`;
}

/** Main menu → Graphics: the game's defaults (game.json `graphics`). */
export function GraphicsPage({ graphics, onChange }: { graphics: GameGraphics | undefined; onChange: (g: GameGraphics | undefined) => void }) {
  const g = graphics ?? {};
  const write = (next: GameGraphics) => {
    const clean = Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined)) as GameGraphics;
    onChange(Object.keys(clean).length ? clean : undefined);
  };
  return (
    <div style={{ padding: "12px 16px" }}>
      <div style={{ ...NOTE, marginTop: 0, marginBottom: 12 }}>
        How the game draws while it's played (Play, the play window, exported games). Editing always draws at full quality.
      </div>
      <GraphicsRows value={g} onChange={v => write({ ...v, playersCanChange: g.playersCanChange })} />
      <label style={{ display: "flex", gap: 8, alignItems: "center", color: "#dde3f0", fontSize: 12, cursor: "pointer" }}>
        <input type="checkbox" aria-label="Players can change these" checked={g.playersCanChange !== false}
          onChange={e => write({ ...g, playersCanChange: e.target.checked ? undefined : false })} />
        Players can change these in the pause menu
      </label>
    </div>
  );
}
