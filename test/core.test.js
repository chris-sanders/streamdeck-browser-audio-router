import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  normalizeDir, userDataDirOf, findMainProcess, findAudioProcess, parseProcessJson,
  renderDevicesFromCsv, shortDeviceName, step, launchArgs, keyTitle, keyImage, STATUS_COLOURS,
} from "../src/core.js";

const BRAVE = "\"C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe\"";
// Three Brave instances: normal (default profile), Game, Sample. Each has a renderer
// and an audio service child, as Chromium does on Windows.
const procs = [
  { ProcessId: 100, ParentProcessId: 1, CommandLine: `${BRAVE} ` },
  { ProcessId: 101, ParentProcessId: 100, CommandLine: `${BRAVE} --type=renderer --user-data-dir="C:\\Users\\player\\AppData\\Local\\BraveSoftware\\Brave-Browser\\User Data"` },
  { ProcessId: 102, ParentProcessId: 100, CommandLine: `${BRAVE} --type=utility --utility-sub-type=audio.mojom.AudioService --lang=en-US` },
  { ProcessId: 200, ParentProcessId: 1, CommandLine: `${BRAVE} --user-data-dir="C:\\Temp\\BrowserGame" https://game.example.com` },
  { ProcessId: 201, ParentProcessId: 200, CommandLine: `${BRAVE} --type=renderer --user-data-dir="C:\\Temp\\BrowserGame"` },
  { ProcessId: 7908, ParentProcessId: 1, CommandLine: `${BRAVE} --user-data-dir=C:\\Temp\\BraveClips https://www.youtube.com` },
  { ProcessId: 36364, ParentProcessId: 7908, CommandLine: `${BRAVE} --type=utility --utility-sub-type=audio.mojom.AudioService --user-data-dir=C:\\Temp\\BraveClips` },
];
const GAME = "TC-HELICON GoXLR Mini\\Device\\Game\\Render";
const SAMPLE = "TC-HELICON GoXLR Mini\\Device\\Sample\\Render";

test("data folders compare regardless of quotes, case, slashes and trailing slash", () => {
  assert.equal(normalizeDir('"C:/Temp/BrowserGame/"'), "c:\\temp\\browsergame");
  assert.equal(userDataDirOf(`${BRAVE} --user-data-dir="C:\\Temp\\Browser Game" x`), "c:\\temp\\browser game");
  assert.equal(userDataDirOf(`${BRAVE} --user-data-dir=C:\\Temp\\BraveClips https://x`), "c:\\temp\\braveclips");
  assert.equal(userDataDirOf(`${BRAVE} https://x`), null);
});

test("finds each instance's main process, ignoring child processes and other instances", () => {
  assert.equal(findMainProcess(procs, "C:\\Temp\\BrowserGame").ProcessId, 200);
  assert.equal(findMainProcess(procs, "c:/temp/braveclips/").ProcessId, 7908);
  assert.equal(findMainProcess(procs, "C:\\Temp\\Nope"), null);
  assert.equal(findMainProcess(procs, ""), null);
});

test("finds the audio service child of the right instance only", () => {
  assert.equal(findAudioProcess(procs, 7908).ProcessId, 36364);
  assert.equal(findAudioProcess(procs, 100).ProcessId, 102);
  assert.equal(findAudioProcess(procs, 200), null); // Game hasn't played anything yet
});

test("PowerShell JSON: one object or many", () => {
  assert.deepEqual(parseProcessJson('{"ProcessId":1,"ParentProcessId":0,"CommandLine":"x"}'), [{ ProcessId: 1, ParentProcessId: 0, CommandLine: "x" }]);
  assert.equal(parseProcessJson('[{"ProcessId":1},{"ProcessId":2}]').length, 2);
  assert.deepEqual(parseProcessJson(""), []);
});

test("device list from a real SoundVolumeView export (GoXLR Mini + Realtek)", () => {
  const csv = readFileSync(new URL("./fixtures/svv-devices.csv", import.meta.url), "utf8");
  const devs = renderDevicesFromCsv(csv);
  const ids = devs.map((d) => d.id);
  for (const n of ["Chat", "Game", "Music", "Sample", "System"]) assert.ok(ids.includes(`TC-HELICON GoXLR Mini\\Device\\${n}\\Render`), n);
  assert.ok(!ids.some((i) => /Capture$/.test(i)), "no recording devices");
  assert.ok(!devs.some((d) => d.name === "Brave Browser"), "no app sessions");
  assert.equal(shortDeviceName(GAME), "Game");
});

test("poll steps: closed -> waiting -> routed once -> re-routes when the audio process restarts", () => {
  const cfg = { dataDir: "C:\\Temp\\BraveClips", device: SAMPLE };
  let r = step({}, [], cfg);
  assert.equal(r.status, "closed");
  r = step(r.state, procs.filter((p) => p.ProcessId !== 36364), cfg);
  assert.equal(r.status, "waiting");
  assert.equal(r.apply, null);
  r = step(r.state, procs, cfg);
  assert.deepEqual(r.apply, { pid: 36364, device: SAMPLE });
  r = step(r.state, procs, cfg);
  assert.equal(r.status, "routed");
  assert.equal(r.apply, null, "no repeat while the same audio process lives");
  const restarted = procs.map((p) => (p.ProcessId === 36364 ? { ...p, ProcessId: 40000 } : p));
  r = step(r.state, restarted, cfg);
  assert.deepEqual(r.apply, { pid: 40000, device: SAMPLE });
  r = step(r.state, restarted, { ...cfg, device: GAME });
  assert.deepEqual(r.apply, { pid: 40000, device: GAME }, "changing the device re-applies");
});

test("launch arguments and key titles", () => {
  assert.deepEqual(launchArgs({ dataDir: "C:\\Temp\\BrowserGame", url: "https://f", appWindow: false }), ["--user-data-dir=C:\\Temp\\BrowserGame", "https://f"]);
  assert.deepEqual(launchArgs({ dataDir: "C:\\Temp\\BrowserGame", url: "https://f", appWindow: true }), ["--user-data-dir=C:\\Temp\\BrowserGame", "--app=https://f"]);
  assert.equal(keyTitle({ label: "Arcade", device: GAME }), "Arcade\nGame");
  assert.equal(keyTitle({ label: "", device: SAMPLE }), "Sample", "blank label: no label line, no default");
  assert.equal(keyTitle({ label: "", device: "" }), "");
});

test("key image colour follows status", () => {
  for (const [status, colour] of Object.entries(STATUS_COLOURS)) {
    assert.ok(decodeURIComponent(keyImage(status)).includes(`stroke="${colour}"`), status);
  }
});
