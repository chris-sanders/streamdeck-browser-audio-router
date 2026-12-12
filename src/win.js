// Windows-side helpers. Everything that touches the OS lives here.
import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, appendFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseProcessJson, renderDevicesFromCsv, deviceStatesFromCsv } from "./core.js";

const LOG = join(tmpdir(), "browser-audio-router.log");
export function log(...parts) {
  try {
    appendFileSync(LOG, `${new Date().toISOString()} ${parts.join(" ")}\n`);
  } catch {
    /* logging must never break the plugin */
  }
}

function run(file, args, timeout = 15000) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stderr }));
      else resolve(stdout);
    });
  });
}

/** All processes with this executable name, with parent and command line. */
export async function listProcesses(exeName) {
  const safe = basename(exeName).replace(/'/g, "");
  const ps =
    `Get-CimInstance Win32_Process -Filter "Name='${safe}'" | ` +
    `Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress`;
  const out = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps]);
  return parseProcessJson(out);
}

/** Find NirSoft SoundVolumeView: a configured path, winget's link, or winget's package folder. */
export function findSoundVolumeView(override) {
  const candidates = [];
  if (override) candidates.push(override);
  const local = process.env.LOCALAPPDATA ?? "";
  candidates.push(join(local, "Microsoft", "WinGet", "Links", "SoundVolumeView.exe"));
  for (const c of candidates) if (c && existsSync(c)) return c;
  const pkgs = join(local, "Microsoft", "WinGet", "Packages");
  try {
    for (const d of readdirSync(pkgs)) {
      if (!/^NirSoft\.SoundVolumeView/i.test(d)) continue;
      const exe = join(pkgs, d, "SoundVolumeView.exe");
      if (existsSync(exe)) return exe;
    }
  } catch {
    /* no winget packages folder */
  }
  return null;
}

/** Point one process's sound at a playback device (all roles). */
export async function setAppDevice(svv, deviceId, pid) {
  await run(svv, ["/SetAppDefault", deviceId, "all", String(pid)]);
}

/** Active playback devices, for the settings dropdown. */
export async function listRenderDevices(svv) {
  const file = join(tmpdir(), `bar-devices-${process.pid}.csv`);
  try {
    await run(svv, ["/scomma", file]);
    return renderDevicesFromCsv(readFileSync(file, "utf8"));
  } finally {
    try { unlinkSync(file); } catch { /* already gone */ }
  }
}

/** Start the browser detached so it outlives the plugin. */
export function launch(browserPath, args) {
  const child = spawn(browserPath, args, { detached: true, stdio: "ignore", windowsHide: false });
  child.on("error", (e) => log("launch error", browserPath, e.message));
  child.unref();
}

/** Close a process and its children: politely (like closing its windows), or by force. */
export async function closeProcess(pid, force = false) {
  const args = ["/PID", String(pid), "/T"];
  if (force) args.push("/F");
  try {
    await run("taskkill.exe", args, 15000);
  } catch (e) {
    // taskkill exits non-zero when some child had already gone; only log it.
    log("taskkill", args.join(" "), e.message);
  }
}

/** Folder of the installed plugin (bin/plugin.js lives one level down). */
function pluginDir() {
  return join(dirname(fileURLToPath(import.meta.url)), "..");
}

/** Save or restore a window position with scripts/window.ps1. Resolves to the script's output. */
export async function windowScript(mode, pids, placement = "") {
  const script = join(pluginDir(), "scripts", "window.ps1");
  const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-Mode", mode, "-ProcessIds", pids.join(",")];
  if (placement) args.push("-Placement", Buffer.from(placement, "utf8").toString("base64"));
  return (await run("powershell.exe", args, 45000)).trim();
}

/** Volume and mute of all playback devices, read in one export. */
export async function readDeviceStates(svv) {
  const file = join(tmpdir(), `bar-states-${process.pid}.csv`);
  try {
    await run(svv, ["/scomma", file]);
    return deviceStatesFromCsv(readFileSync(file, "utf8"));
  } finally {
    try { unlinkSync(file); } catch { /* already gone */ }
  }
}

export async function setDeviceVolume(svv, deviceId, percent) {
  await run(svv, ["/SetVolume", deviceId, String(percent)]);
}

export async function toggleDeviceMute(svv, deviceId) {
  await run(svv, ["/Switch", deviceId]);
}
