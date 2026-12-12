// Pure logic: no Windows calls here, so it can be unit-tested anywhere.

/** Lower-case, back-slashed, no trailing slash, no quotes. */
export function normalizeDir(dir) {
  if (!dir) return "";
  return String(dir)
    .trim()
    .replace(/^"+|"+$/g, "")
    .replace(/\//g, "\\")
    .replace(/\\+$/, "")
    .toLowerCase();
}

/** Pull the --user-data-dir value out of a Chromium command line. */
export function userDataDirOf(commandLine) {
  if (!commandLine) return null;
  const m = commandLine.match(/--user-data-dir=(?:"([^"]+)"|(\S+))/i);
  return m ? normalizeDir(m[1] ?? m[2]) : null;
}

/**
 * The browser's main process for one data folder: no --type= switch, and the
 * data folder named on its command line. Returns the process or null.
 */
export function findMainProcess(procs, dataDir) {
  const want = normalizeDir(dataDir);
  if (!want) return null;
  return (
    procs.find(
      (p) => p.CommandLine && !/--type=/i.test(p.CommandLine) && userDataDirOf(p.CommandLine) === want
    ) ?? null
  );
}

/** Chromium plays all sound from one utility process: the audio service. */
export function findAudioProcess(procs, mainPid) {
  return (
    procs.find(
      (p) => p.ParentProcessId === mainPid && /audio\.mojom\.AudioService/i.test(p.CommandLine ?? "")
    ) ?? null
  );
}

/** Normalise PowerShell's ConvertTo-Json output (one object or an array). */
export function parseProcessJson(text) {
  const t = (text ?? "").trim();
  if (!t) return [];
  const v = JSON.parse(t);
  return Array.isArray(v) ? v : [v];
}

/** Minimal CSV parser for SoundVolumeView's /scomma output (quoted fields allowed). */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  const s = text.replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n") { row.push(field.replace(/\r$/, "")); rows.push(row); row = []; field = ""; }
    else field += c;
  }
  if (field || row.length) { row.push(field.replace(/\r$/, "")); rows.push(row); }
  return rows.filter((r) => r.length > 1);
}

/** Active playback devices from a SoundVolumeView export: [{id, name, deviceName}]. */
export function renderDevicesFromCsv(text) {
  const rows = parseCsv(text);
  if (!rows.length) return [];
  const hdr = rows[0];
  const col = (r, n) => r[hdr.indexOf(n)] ?? "";
  return rows
    .slice(1)
    .filter((r) => col(r, "Type") === "Device" && col(r, "Direction") === "Render" && col(r, "Device State") === "Active")
    .map((r) => ({ id: col(r, "Command-Line Friendly ID"), name: col(r, "Name"), deviceName: col(r, "Device Name") }))
    .filter((d) => d.id)
    .sort((a, b) => a.deviceName.localeCompare(b.deviceName) || a.name.localeCompare(b.name));
}

/** Short device label for a key: "TC-HELICON GoXLR Mini\Device\Game\Render" -> "Game". */
export function shortDeviceName(id) {
  if (!id) return "?";
  const m = String(id).match(/\\Device\\(.+)\\Render$/i);
  return m ? m[1] : String(id);
}

/**
 * One poll step for one watched browser instance.
 * state: { appliedAudioPid } (mutated copy returned)
 * Returns { state, status, apply } where apply is null or { pid, device }.
 *   status: "closed"    - no browser using this data folder
 *           "waiting"   - browser running, no audio process yet (nothing has played)
 *           "routed"    - audio process pinned to the device
 */
export function step(prev, procs, cfg) {
  const state = { ...prev };
  const main = findMainProcess(procs, cfg.dataDir);
  if (!main) {
    state.appliedAudioPid = null;
    return { state, status: "closed", apply: null };
  }
  const audio = findAudioProcess(procs, main.ProcessId);
  if (!audio) return { state, status: "waiting", apply: null };
  if (audio.ProcessId === state.appliedAudioPid && cfg.device === state.appliedDevice) {
    return { state, status: "routed", apply: null };
  }
  state.appliedAudioPid = audio.ProcessId;
  state.appliedDevice = cfg.device;
  return { state, status: "routed", apply: { pid: audio.ProcessId, device: cfg.device } };
}

/** Arguments to launch a Chromium browser for one data folder. */
export function launchArgs(cfg) {
  const args = [`--user-data-dir=${cfg.dataDir}`];
  if (cfg.url) args.push(cfg.appWindow ? `--app=${cfg.url}` : cfg.url);
  return args;
}

/** Key title: an optional label line, then the device. Status is shown by the key's colour. */
export function keyTitle(cfg) {
  const dev = cfg.device ? shortDeviceName(cfg.device) : "";
  return [cfg.label, dev].filter(Boolean).join("\n");
}

export const STATUS_COLOURS = { routed: "#3fb950", waiting: "#d29922", closed: "#8b8b8b" };
export const MUTED_COLOUR = "#e5534b";
const KEY_BG = "#000000";

/** Browser window + sound waves, stroked in the status colour. */
export function browserIconSvg(status, { size = 144, background = null } = {}) {
  const fg = STATUS_COLOURS[status] ?? STATUS_COLOURS.closed;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 100 100">` +
    (background ? `<rect width="100" height="100" fill="${background}"/>` : "") +
    `<g fill="none" stroke="${fg}" stroke-width="7" stroke-linejoin="round" stroke-linecap="round">` +
    `<rect x="10" y="20" width="58" height="52" rx="8"/><path d="M10 35H68"/>` +
    `<path d="M78.5 47A14 14 0 0 1 78.5 69"/><path d="M86 40.5A24 24 0 0 1 86 75.5"/></g></svg>`
  );
}

function escapeXml(t) {
  return String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

/**
 * Key image, drawn inside a safe inset so nothing sits on the key's rounded edges:
 * an optional "-> Chat Mic" pill (grey = off, green = on), the status-coloured icon,
 * and the label. chatMic: null = no pill.
 */
export function keyImage(status, chatMic = null, label = "") {
  const fg = STATUS_COLOURS[status] ?? STATUS_COLOURS.closed;
  const font = `font-family="Segoe UI, Arial, sans-serif" font-weight="700" text-anchor="middle"`;
  let body = "";
  if (chatMic !== null) {
    const pill = chatMic ? BADGE.on : BADGE.off;
    body +=
      `<rect x="13" y="13" width="74" height="17" rx="4" fill="${pill.background}"/>` +
      `<text x="50" y="25.5" font-size="10" fill="${pill.color}" ${font}>\u2192 Chat Mic</text>`;
  }
  const iconY = chatMic !== null ? 33 : 22;
  body +=
    `<g transform="translate(30 ${iconY}) scale(0.4)" fill="none" stroke="${fg}" stroke-width="8" stroke-linejoin="round" stroke-linecap="round">` +
    `<rect x="10" y="20" width="58" height="52" rx="8"/><path d="M10 35H68"/>` +
    `<path d="M78.5 47A14 14 0 0 1 78.5 69"/><path d="M86 40.5A24 24 0 0 1 86 75.5"/></g>`;
  if (label) {
    const text = label.length > 10 ? label.slice(0, 9) + "\u2026" : label;
    body += `<text x="50" y="82" font-size="15" fill="#ffffff" ${font}>${escapeXml(text)}</text>`;
  }
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 100 100">` +
    `<rect width="100" height="100" fill="${KEY_BG}"/>${body}</svg>`;
  return "data:image/svg+xml;charset=utf8," + encodeURIComponent(svg);
}

/** Small status icon for the dial screen (base64 data URL, as layouts expect). */
export function dialIcon(status) {
  return "data:image/svg+xml;base64," + Buffer.from(browserIconSvg(status, { size: 48 })).toString("base64");
}

/** Volume and mute of every playback device in a SoundVolumeView export: Map id -> {volume, muted}. */
export function deviceStatesFromCsv(text) {
  const rows = parseCsv(text);
  const out = new Map();
  if (!rows.length) return out;
  const hdr = rows[0];
  const col = (r, n) => r[hdr.indexOf(n)] ?? "";
  for (const r of rows.slice(1)) {
    if (col(r, "Type") !== "Device" || col(r, "Direction") !== "Render") continue;
    const id = col(r, "Command-Line Friendly ID");
    const volume = parseFloat(col(r, "Volume Percent"));
    if (!id || Number.isNaN(volume)) continue;
    out.set(id, { volume: Math.round(volume), muted: /^yes$/i.test(col(r, "Muted")) });
  }
  return out;
}

/** GoXLR Utility input that a GoXLR playback device feeds, e.g. "...\Device\Sample\Render" -> "Samples". */
export function goxlrInputFor(deviceId) {
  if (!/goxlr/i.test(deviceId ?? "")) return null;
  const map = { sample: "Samples", chat: "Chat", music: "Music", game: "Game", system: "System" };
  return map[shortDeviceName(deviceId).toLowerCase()] ?? null;
}

export function clamp(v, lo = 0, hi = 100) {
  return Math.min(hi, Math.max(lo, v));
}

/** Everything the dial screen shows, as setFeedback values. */
export const BADGE = {
  on: { background: "#2ea043", color: "#ffffff" },
  off: { background: "#3a3a3f", color: "#8b8b8b" },
};

/** A "#rrggbb" colour from settings, or the default red. */
export function muteColour(value) {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value.trim()) ? value.trim().toLowerCase() : MUTED_COLOUR;
}

export function dialFeedback({ title, status, volume, muted, toChatMic, chatMicAvailable = true, muteColor = MUTED_COLOUR }) {
  const colour = muted ? muteColour(muteColor) : "#ffffff";
  return {
    title,
    icon: { value: dialIcon(status) },
    value: { value: volume == null ? "\u2014" : muted ? "Muted" : `${volume}%`, color: colour },
    indicator: { value: volume ?? 0, bar_fill_c: colour },
    badge: chatMicAvailable
      ? { value: "\u2192 Chat Mic", enabled: true, ...(toChatMic ? BADGE.on : BADGE.off) }
      : { value: "", enabled: false },
  };
}
