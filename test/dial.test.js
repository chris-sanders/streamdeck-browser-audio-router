import { test } from "node:test";
import assert from "node:assert/strict";
import { Router, DialController } from "../src/plugin.js";
import { dialFeedback, goxlrInputFor, deviceStatesFromCsv } from "../src/core.js";
import { readFileSync } from "node:fs";

const BRAVE = "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe";
const SAMPLE = "TC-HELICON GoXLR Mini\\Device\\Sample\\Render";
const GAME = "TC-HELICON GoXLR Mini\\Device\\Game\\Render";

function harness() {
  const h = { procs: [], sent: [], launched: [], vol: [], mutes: [], route: false, t: 1000 };
  h.states = new Map([[SAMPLE, { volume: 60, muted: false }], [GAME, { volume: 100, muted: false }]]);
  const send = (m) => h.sent.push(m);
  h.router = new Router({
    send,
    listProcesses: async () => h.procs,
    setAppDevice: async () => {},
    findSvv: () => "svv.exe",
    launch: (path, args) => { h.launched.push(args); h.procs = [{ ProcessId: 300, ParentProcessId: 1, CommandLine: `"${BRAVE}" ${args[0]}` }]; },
    windowScript: async () => "",
    log: () => {},
    now: () => h.t,
  });
  h.dials = new DialController(h.router, {
    send,
    findSvv: () => "svv.exe",
    readDeviceStates: async () => h.states,
    setDeviceVolume: async (svv, dev, v) => { h.vol.push(v); h.states.set(dev, { ...h.states.get(dev), volume: v }); },
    toggleDeviceMute: async (svv, dev) => { h.mutes.push(dev); const s = h.states.get(dev); h.states.set(dev, { ...s, muted: !s.muted }); },
    routedToChatMic: async () => h.route,
    toggleChatMicRoute: async (input) => { h.routeInput = input; h.route = !h.route; return h.route; },
    log: () => {},
    now: () => h.t,
  });
  h.screen = () => h.sent.filter((m) => m.event === "setFeedback").at(-1)?.payload;
  return h;
}

const sample = { label: "", device: SAMPLE, dataDir: "C:\\Temp\\BraveSample", url: "https://sample.example.com", browserPath: BRAVE };

test("dial shows the device, its volume and status colour", async () => {
  const h = harness();
  h.dials.appear("D3", sample);
  await h.dials.poll();
  const s = h.screen();
  assert.equal(s.title, "Sample", "blank label: device name");
  assert.equal(s.value.value, "60%");
  assert.equal(s.indicator.value, 60);
  assert.ok(decodeURIComponent(atob(s.icon.value.split(",")[1])).includes('stroke="#8b8b8b"'), "grey icon: browser closed");
  assert.equal(s.badge.enabled, true, "badge always shown when long touch is Chat Mic");
  assert.equal(s.badge.background, "#3a3a3f", "grey: not sent to Chat Mic");
});

test("turning changes volume by the step and clamps at 0-100", async () => {
  const h = harness();
  h.dials.appear("D3", { ...sample, volumeStep: 5 });
  await h.dials.poll();
  await h.dials.rotate("D3", 2);
  assert.equal(h.vol.at(-1), 70);
  assert.equal(h.screen().value.value, "70%", "screen updates straight away");
  await h.dials.rotate("D3", 20);
  assert.equal(h.vol.at(-1), 100);
  await h.dials.rotate("D3", -30);
  assert.equal(h.vol.at(-1), 0);
});

test("a poll right after a turn doesn't snap the screen back", async () => {
  const h = harness();
  h.dials.appear("D3", sample);
  await h.dials.poll();
  await h.dials.rotate("D3", 5); // 60 -> 70
  h.states.set(SAMPLE, { volume: 60, muted: false }); // Windows hasn't caught up yet
  await h.dials.poll();
  assert.equal(h.screen().value.value, "70%");
  h.t += 2000;
  await h.dials.poll();
  assert.equal(h.screen().value.value, "60%", "after the hold, the real value wins");
});

test("pressing mutes and unmutes", async () => {
  const h = harness();
  h.dials.appear("D3", sample);
  await h.dials.poll();
  await h.dials.press("D3");
  assert.deepEqual(h.mutes, [SAMPLE]);
  assert.equal(h.screen().value.value, "Muted");
  assert.equal(h.screen().value.color, "#e5534b", "muted text is red");
  assert.equal(h.screen().indicator.bar_fill_c, "#e5534b", "muted bar is red");
  await h.dials.press("D3");
  assert.equal(h.screen().value.value, "60%");
  assert.equal(h.screen().indicator.bar_fill_c, "#ffffff");
});

test("tapping the screen launches the browser and the screen turns amber", async () => {
  const h = harness();
  h.dials.appear("D3", sample);
  await h.dials.touch("D3", false);
  assert.deepEqual(h.launched[0], ["--user-data-dir=C:\\Temp\\BraveSample", "https://sample.example.com"]);
  assert.ok(atob(h.screen().icon.value.split(",")[1]).includes('stroke="#d29922"'), "amber icon: waiting for sound");
  h.procs.push({ ProcessId: 301, ParentProcessId: 300, CommandLine: `"${BRAVE}" --type=utility --utility-sub-type=audio.mojom.AudioService` });
  await h.router.poll();
  assert.ok(atob(h.screen().icon.value.split(",")[1]).includes('stroke="#3fb950"'), "green icon: routed");
});

test("long touch toggles Samples -> Chat Mic and shows the Discord badge", async () => {
  const h = harness();
  h.dials.appear("D3", sample);
  await h.dials.touch("D3", true);
  assert.equal(h.routeInput, "Samples");
  assert.equal(h.screen().badge.background, "#2ea043", "green: sent to Chat Mic");
  assert.equal(h.screen().badge.value, "\u2192 Chat Mic");
  assert.equal(h.launched.length, 0, "long touch doesn't launch");
  await h.dials.touch("D3", true);
  assert.equal(h.screen().badge.background, "#3a3a3f", "back to grey");
});

test("the badge follows changes made elsewhere (e.g. the Clip to Discord key)", async () => {
  const h = harness();
  h.dials.appear("D3", sample);
  h.route = true;
  await h.dials.poll();
  assert.equal(h.screen().badge.background, "#2ea043");
});

test("long touch set to nothing, or a non-GoXLR device: alert, no route change", async () => {
  const h = harness();
  h.dials.appear("D3", { ...sample, longTouch: "none" });
  await h.dials.touch("D3", true);
  assert.equal(h.routeInput, undefined);
  assert.equal(h.sent.at(-1).event, "showAlert");
  h.dials.draw("D3");
  assert.equal(h.screen().badge.enabled, false, "no badge when long touch is off");
  assert.equal(goxlrInputFor("Realtek(R) Audio\\Device\\Speakers\\Render"), null);
  assert.equal(goxlrInputFor(GAME), "Game");
});

test("a dial and a key on the same data folder share one browser instance", async () => {
  const h = harness();
  h.dials.appear("D3", sample);
  h.router.appear("K1", { ...sample, label: "Clips" });
  await h.dials.touch("D3", false);
  await h.router.press("K1", { ...sample, label: "Clips" });
  assert.equal(h.launched.length, 1, "second press finds it running");
});

test("device volume and mute parsed from a real export", () => {
  const states = deviceStatesFromCsv(readFileSync(new URL("./fixtures/svv-devices.csv", import.meta.url), "utf8"));
  const s = states.get(SAMPLE);
  assert.equal(typeof s.volume, "number");
  assert.equal(typeof s.muted, "boolean");
  assert.ok(states.has(GAME));
});

test("feedback before the first poll shows a dash, not 0%", () => {
  assert.equal(dialFeedback({ title: "Sample", status: "closed", volume: null, muted: false, toChatMic: false }).value.value, "\u2014");
});

test("mute colour: default red, custom colour when set, white when not muted", () => {
  const base = { title: "Game", status: "routed", volume: 40, toChatMic: false };
  assert.equal(dialFeedback({ ...base, muted: true }).indicator.bar_fill_c, "#e5534b");
  const custom = dialFeedback({ ...base, muted: true, muteColor: "#FF00AA" });
  assert.equal(custom.value.color, "#ff00aa");
  assert.equal(custom.indicator.bar_fill_c, "#ff00aa");
  assert.equal(custom.indicator.value, 40, "bar still shows the level it will unmute at");
  assert.equal(dialFeedback({ ...base, muted: false, muteColor: "#ff00aa" }).value.color, "#ffffff");
  assert.equal(dialFeedback({ ...base, muted: true, muteColor: "red; bad" }).value.color, "#e5534b", "invalid colour falls back");
});
