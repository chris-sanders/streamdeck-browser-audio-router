import { test } from "node:test";
import assert from "node:assert/strict";
import { Router } from "../src/plugin.js";

const BRAVE = "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe";
const GAME = "TC-HELICON GoXLR Mini\\Device\\Game\\Render";

function harness(initialProcs = []) {
  const h = { procs: initialProcs, sent: [], applied: [], launched: [], logs: [] };
  h.router = new Router({
    send: (m) => h.sent.push(m),
    listProcesses: async () => h.procs,
    setAppDevice: async (svv, dev, pid) => h.applied.push({ svv, dev, pid }),
    findSvv: () => "C:\\svv\\SoundVolumeView.exe",
    launch: (path, args) => {
      h.launched.push({ path, args });
      // Simulate Brave starting: main process now, audio service once something plays.
      h.procs = [{ ProcessId: 200, ParentProcessId: 1, CommandLine: `"${BRAVE}" ${args.map((a) => a.includes(" ") ? `"${a}"` : a).join(" ")}` }];
    },
    log: (...p) => h.logs.push(p.join(" ")),
  });
  h.titles = () => h.sent.filter((m) => m.event === "setTitle").map((m) => m.payload.title);
  h.colours = () => h.sent.filter((m) => m.event === "setImage").map((m) => decodeURIComponent(m.payload.image).match(/stroke="(#[0-9a-f]+)"/)[1]);
  h.router.deps.setTimer = () => null;
  h.router.deps.clearTimer = () => {};
  return h;
}

const game = { label: "Arcade", mode: "launch", dataDir: "C:\\Temp\\BrowserGame", url: "https://game.example.com", device: GAME };

test("launch mode: press launches, then routes once the audio process appears", async () => {
  const h = harness();
  h.router.appear("ctx1", game);
  assert.equal(h.titles().at(-1), "", "Stream Deck title left empty");
  assert.ok(decodeURIComponent(h.sent.filter((m) => m.event === "setImage").at(-1).payload.image).includes(">Arcade Ga\u2026</text>"), "long labels are shortened to fit");
  assert.equal(h.colours().at(-1), "#8b8b8b", "grey: closed");
  await h.router.press("ctx1", game);
  assert.equal(h.launched.length, 1);
  assert.deepEqual(h.launched[0].args, ["--user-data-dir=C:\\Temp\\BrowserGame", "https://game.example.com"]);
  await h.router.poll();
  assert.equal(h.colours().at(-1), "#d29922", "amber: waiting for sound");
  h.procs.push({ ProcessId: 250, ParentProcessId: 200, CommandLine: `"${BRAVE}" --type=utility --utility-sub-type=audio.mojom.AudioService` });
  await h.router.poll();
  assert.deepEqual(h.applied, [{ svv: "C:\\svv\\SoundVolumeView.exe", dev: GAME, pid: 250 }]);
  assert.equal(h.colours().at(-1), "#3fb950", "green: routed");
  assert.equal(h.titles().length, 1, "title sent once, not on every status change");
  await h.router.poll();
  assert.equal(h.applied.length, 1, "not re-applied every poll");
});

test("launch mode: a second press while running doesn't open another window, but re-applies", async () => {
  const h = harness();
  await h.router.press("ctx1", game);
  h.procs.push({ ProcessId: 250, ParentProcessId: 200, CommandLine: `"${BRAVE}" --type=utility --utility-sub-type=audio.mojom.AudioService` });
  await h.router.poll();
  await h.router.press("ctx1", game);
  assert.equal(h.launched.length, 1);
  assert.equal(h.applied.length, 2, "press forces a fresh apply (fixes anything Windows reset)");
});

test("inside a multi-action (no willAppear): press keeps routing until the browser closes", async () => {
  const h = harness();
  await h.router.press("multi-ctx", { ...game, mode: "watch" });
  assert.equal(h.launched.length, 0, "watch mode never launches");
  h.procs = [
    { ProcessId: 200, ParentProcessId: 1, CommandLine: `"${BRAVE}" --user-data-dir="C:\\Temp\\BrowserGame"` },
    { ProcessId: 250, ParentProcessId: 200, CommandLine: `"${BRAVE}" --type=utility --utility-sub-type=audio.mojom.AudioService` },
  ];
  await h.router.poll();
  assert.equal(h.applied.at(-1).pid, 250);
  h.procs = [];
  await h.router.poll();
  assert.equal(h.router.watches.size, 0, "watch dropped once the browser closed and no key shows it");
});

test("watch-only press before the browser starts waits for it (multi-action order)", async () => {
  const h = harness();
  let t = 1000;
  h.router.deps.now = () => t;
  await h.router.press("multi-ctx", { ...game, mode: "watch" });
  await h.router.poll();
  assert.equal(h.router.watches.size, 1, "still waiting during the grace period");
  t += 60000;
  h.procs = [
    { ProcessId: 200, ParentProcessId: 1, CommandLine: `"${BRAVE}" --user-data-dir="C:\\Temp\\BrowserGame"` },
    { ProcessId: 250, ParentProcessId: 200, CommandLine: `"${BRAVE}" --type=utility --utility-sub-type=audio.mojom.AudioService` },
  ];
  await h.router.poll();
  assert.equal(h.applied.at(-1).pid, 250);
  t += 600000;
  await h.router.poll();
  assert.equal(h.router.watches.size, 1, "kept while the browser runs, however long");
});

test("watch-only press with no browser ever starting gives up after the grace period", async () => {
  const h = harness();
  let t = 1000;
  h.router.deps.now = () => t;
  await h.router.press("multi-ctx", { ...game, mode: "watch" });
  t += 121000;
  await h.router.poll();
  assert.equal(h.router.watches.size, 0);
});

test("missing device or folder: alert, nothing launched", async () => {
  const h = harness();
  await h.router.press("ctx1", { ...game, device: "" });
  assert.equal(h.launched.length, 0);
  assert.equal(h.sent.at(-1).event, "showAlert");
});

test("SoundVolumeView missing: alert on the key and retry later", async () => {
  const h = harness();
  h.router.deps.findSvv = () => null;
  h.router.appear("ctx1", game);
  await h.router.press("ctx1", game);
  h.procs.push({ ProcessId: 250, ParentProcessId: 200, CommandLine: `"${BRAVE}" --type=utility --utility-sub-type=audio.mojom.AudioService` });
  await h.router.poll();
  assert.ok(h.sent.some((m) => m.event === "showAlert"));
  h.router.deps.findSvv = () => "C:\\svv\\SoundVolumeView.exe";
  await h.router.poll();
  assert.equal(h.applied.length, 1, "applies once SoundVolumeView is installed");
});

test("window: a press restores the saved position once the browser's process appears", async () => {
  const h = harness();
  const calls = [];
  h.router.deps.windowScript = async (mode, pids, placement) => { calls.push({ mode, pids, placement }); return "placed"; };
  h.router.deps.sleep = async () => {};
  const placement = '{"monitor":"\\\\\\\\.\\\\DISPLAY2","x":0,"y":0,"w":1440,"h":1280,"maximized":false}';
  await h.router.press("ctx1", { ...game, restorePosition: true, placement });
  await new Promise((r) => setImmediate(r)); // let the background restore run
  h.procs.push({ ProcessId: 201, ParentProcessId: 200, CommandLine: `"${BRAVE}" --type=renderer` });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].mode, "Restore");
  assert.ok(calls[0].pids.includes(200), "main process included");
  assert.equal(calls[0].placement, placement);
});

test("window: no restore when the setting is off or nothing is saved", async () => {
  const h = harness();
  const calls = [];
  h.router.deps.windowScript = async (...a) => { calls.push(a); return ""; };
  await h.router.press("ctx1", { ...game, restorePosition: false, placement: "{}" });
  await h.router.press("ctx2", { ...game, restorePosition: true, placement: "" });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(calls.length, 0);
});

test("window: saving needs the browser open, and passes all its processes", async () => {
  const h = harness();
  h.router.deps.windowScript = async (mode, pids) => JSON.stringify({ mode, pids });
  await assert.rejects(h.router.saveWindow({ ...game, browserPath: BRAVE }), /isn't open/);
  h.procs = [
    { ProcessId: 200, ParentProcessId: 1, CommandLine: `"${BRAVE}" --user-data-dir="C:\\Temp\\BrowserGame"` },
    { ProcessId: 201, ParentProcessId: 200, CommandLine: `"${BRAVE}" --type=gpu-process` },
    { ProcessId: 999, ParentProcessId: 1, CommandLine: `"${BRAVE}"` },
  ];
  const out = JSON.parse(await h.router.saveWindow({ ...game, browserPath: BRAVE }));
  assert.deepEqual(out, { mode: "Save", pids: [200, 201] });
});

test("key: short press launches, a hold toggles Chat Mic and the top bar turns green", async () => {
  const h = harness();
  let t = 1000, route = false, input = null;
  Object.assign(h.router.deps, {
    now: () => t,
    routedToChatMic: async () => route,
    toggleChatMicRoute: async (i) => { input = i; route = !route; return route; },
  });
  let pending = null;
  Object.assign(h.router.deps, { setTimer: (fn) => (pending = fn), clearTimer: () => (pending = null) });
  const music = { label: "", dataDir: "C:\\Temp\\BraveMusic", url: "https://music.example.com", device: "TC-HELICON GoXLR Mini\\Device\\Music\\Render" };
  const img = () => decodeURIComponent(h.sent.filter((m) => m.event === "setImage").at(-1).payload.image);
  const pill = () => img().match(/<rect x="13" y="13" width="74" height="17" rx="4" fill="(#[0-9a-f]+)"/)?.[1];
  h.router.appear("K1", music);
  assert.equal(pill(), "#3a3a3f", "grey pill: not sent to Chat Mic");
  assert.ok(img().includes(">Music</text>"), "label drawn in the image");
  h.router.keyDown("K1", music);
  await h.router.keyUp("K1", music); // released before the hold time
  assert.equal(h.launched.length, 1, "short press launches");
  assert.equal(input, null);
  h.router.keyDown("K1", music);
  await pending(); // hold time reached while still held
  assert.equal(input, "Music");
  assert.equal(pill(), "#2ea043", "green pill shows while the key is still held");
  await h.router.keyUp("K1", music);
  assert.equal(h.launched.length, 1, "releasing after a hold doesn't launch");
});

test("key: no Chat Mic bar when hold is set to nothing", async () => {
  const h = harness();
  h.router.appear("K1", { ...game, longTouch: "none" });
  const img = decodeURIComponent(h.sent.filter((m) => m.event === "setImage").at(-1).payload.image);
  assert.ok(!img.includes("Chat Mic"));
  assert.ok(img.includes('fill="#000000"'), "black background");
});

test("key inside a multi-action (instant down/up) always launches", async () => {
  const h = harness();
  h.router.keyDown("M1", game);
  await h.router.keyUp("M1", game);
  assert.equal(h.launched.length, 1);
});

test("window: a multi-action copy with no saved position uses the one saved on the key or dial", async () => {
  const h = harness();
  const calls = [];
  const saved = [];
  h.router.deps.windowScript = async (mode, pids, placement) => { calls.push(placement); return "placed"; };
  h.router.deps.onPlacements = (p) => saved.push(p);
  h.router.deps.sleep = async () => {};
  const placement = '{"monitor":"\\\\\\\\.\\\\DISPLAY2","x":10,"y":0,"w":800,"h":600,"maximized":false}';
  h.router.appear("dial", { ...game, restorePosition: true, placement });
  assert.equal(saved.length, 1, "shared positions are persisted");
  // The copy in the multi-action has restore on but no position of its own (folder spelt differently).
  await h.router.press("multi", { ...game, dataDir: "c:/temp/browsergame/", restorePosition: true, placement: "" });
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(calls, [placement]);
});

test("window: positions from global settings are used, but never override an action's own", () => {
  const h = harness();
  h.router.loadPlacements({ "c:\\temp\\browsergame": "from-global" });
  assert.equal(h.router.placementFor({ dataDir: "C:\\Temp\\BrowserGame", placement: "" }), "from-global");
  h.router.appear("dial", { ...game, placement: "from-dial" });
  h.router.loadPlacements({ "c:\\temp\\browsergame": "older" });
  assert.equal(h.router.placementFor({ dataDir: "C:\\Temp\\BrowserGame", placement: "" }), "from-dial");
});

test("close: asks the browser to close, and forces it only if it is still running", async () => {
  const h = harness([{ ProcessId: 200, ParentProcessId: 1, CommandLine: `"${BRAVE}" --user-data-dir="C:\\Temp\\BrowserGame"` }]);
  const closes = [];
  let t = 0;
  h.router.deps.now = () => t;
  h.router.deps.sleep = async (ms) => { t += ms; };
  h.router.deps.windowScript = async (mode, pids) => { closes.push({ mode, pids }); h.procs = []; return "asked 1 window(s) to close"; };
  h.router.deps.closeProcess = async (pid, force) => closes.push({ pid, force });
  await h.router.press("d20", { mode: "close", dataDir: "C:\\Temp\\BrowserGame" });
  assert.deepEqual(closes, [{ mode: "Close", pids: [200] }], "closing the windows was enough, nothing forced");
  assert.ok(h.sent.some((m) => m.event === "showOk"));

  const stubborn = harness([{ ProcessId: 300, ParentProcessId: 1, CommandLine: `"${BRAVE}" --user-data-dir="C:\\Temp\\BrowserGame"` }]);
  const closes2 = [];
  let t2 = 0;
  stubborn.router.deps.now = () => t2;
  stubborn.router.deps.sleep = async (ms) => { t2 += ms; };
  stubborn.router.deps.windowScript = async (mode, pids) => { closes2.push({ mode, pids }); return "asked 1 window(s) to close"; };
  stubborn.router.deps.closeProcess = async (pid, force) => { closes2.push({ pid, force }); if (force) stubborn.procs = []; };
  await stubborn.router.press("d20", { mode: "close", dataDir: "C:\\Temp\\BrowserGame" });
  assert.deepEqual(closes2, [{ mode: "Close", pids: [300] }, { pid: 300, force: true }]);
});

test("close: nothing to do when that browser isn't open, and no device is needed", async () => {
  const h = harness();
  const closes = [];
  h.router.deps.closeProcess = async (...a) => closes.push(a);
  h.router.deps.windowScript = async (...a) => { closes.push(a); return ""; };
  await h.router.press("d20", { mode: "close", dataDir: "C:\\Temp\\BrowserGame" });
  assert.equal(closes.length, 0);
  assert.ok(h.sent.some((m) => m.event === "showOk"));
  assert.ok(!h.sent.some((m) => m.event === "showAlert"));
});

test("close app: closes every copy's windows, never forces unless asked", async () => {
  const h = harness([
    { ProcessId: 500, ParentProcessId: 1, CommandLine: "obs64.exe" },
    { ProcessId: 501, ParentProcessId: 500, CommandLine: "obs-browser-page.exe" },
  ]);
  const calls = [];
  h.router.deps.windowScript = async (mode, pids) => { calls.push({ mode, pids }); return "asked 1 window(s) to close"; };
  h.router.deps.closeProcess = async (...a) => calls.push({ force: a });
  let asked;
  h.router.deps.listProcesses = async (exe) => { asked = exe; return h.procs; };
  await h.router.closeApp("k", { exe: "obs64" });
  assert.equal(asked, "obs64.exe", ".exe is added");
  assert.deepEqual(calls, [{ mode: "Close", pids: [500, 501] }], "no force by default");
  assert.ok(h.sent.some((m) => m.event === "showOk"));
});

test("close app: with force set, forces only the top of a tree that is still running", async () => {
  const h = harness([
    { ProcessId: 500, ParentProcessId: 1, CommandLine: "obs64.exe" },
    { ProcessId: 501, ParentProcessId: 500, CommandLine: "child" },
  ]);
  const forced = [];
  let t = 0;
  h.router.deps.now = () => t;
  h.router.deps.sleep = async (ms) => { t += ms; };
  h.router.deps.windowScript = async () => "";
  h.router.deps.closeProcess = async (pid, force) => forced.push({ pid, force });
  await h.router.closeApp("k", { exe: "obs64.exe", forceAfter: "10" });
  assert.deepEqual(forced, [{ pid: 500, force: true }]);
});

test("close app: no app name is an alert", async () => {
  const h = harness();
  await h.router.closeApp("k", {});
  assert.ok(h.sent.some((m) => m.event === "showAlert"));
});
