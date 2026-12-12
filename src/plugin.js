// Stream Deck plugin entry: speaks the Stream Deck plugin protocol over a WebSocket.
import WebSocket from "ws";
import { basename } from "node:path";
import { normalizeDir, findMainProcess, step, launchArgs, keyTitle, keyImage, dialFeedback, muteColour, goxlrInputFor, clamp, shortDeviceName } from "./core.js";
import * as win from "./win.js";
import * as goxlr from "./goxlr.js";

export const ACTION = "com.chrissanders.browser-audio.route";
export const DIAL_ACTION = "com.chrissanders.browser-audio.dial";
export const CLOSE_APP_ACTION = "com.chrissanders.browser-audio.closeapp";
const CLOSE_WAIT_MS = 15000;
const POLL_MS = 2500;
export const LONG_PRESS_MS = 500; // hold a key this long to toggle Chat Mic
export const GRACE_MS = 120000; // after a press, wait this long for the browser to start
const DEFAULT_BROWSER = "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe";

/** Fill in defaults so every code path sees a complete config. */
export function withDefaults(s = {}) {
  return {
    label: s.label ?? "",
    mode: s.mode === "watch" || s.mode === "close" ? s.mode : "launch",
    browserPath: s.browserPath || DEFAULT_BROWSER,
    dataDir: s.dataDir ?? "",
    url: s.url ?? "",
    appWindow: s.appWindow === true || s.appWindow === "true",
    device: s.device ?? "",
    ifRunning: s.ifRunning === "window" ? "window" : "nothing",
    svvPath: s.svvPath ?? "",
    restorePosition: s.restorePosition === true || s.restorePosition === "true",
    placement: s.placement ?? "",
    volumeStep: clamp(parseInt(s.volumeStep, 10) || 2, 1, 10),
    longTouch: s.longTouch === "none" ? "none" : "chatmic", // older settings said "discord"
    muteColor: muteColour(s.muteColor),
  };
}

/** The main process and its direct children: the windows of one browser instance belong to these. */
export function instancePids(procs, main) {
  return procs.filter((p) => p.ProcessId === main.ProcessId || p.ParentProcessId === main.ProcessId).map((p) => p.ProcessId);
}

/**
 * Watches are keyed by data folder. A watch lives while a visible key shows it
 * or while its browser is running, so a press from inside a multi-action keeps
 * routing until that browser closes.
 */
export class Router {
  constructor(deps) {
    this.deps = {
      now: Date.now,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (t) => clearTimeout(t),
      ...deps,
    }; // { send, listProcesses, setAppDevice, findSvv, launch, log, now }
    this.watches = new Map(); // dir -> { cfg, contexts:Set, visible:Set, state, status, lastTitle:Map }
    this.dials = new Set(); // contexts that are dials: their screen is drawn by DialController
    this.downAt = new Map(); // key context -> when it was pressed down
    this.chatMic = new Map(); // key context -> true/false (sent to Chat Mic), for keys with long press set
    this.busy = false;
    // Saved window positions by data folder, shared by every action that uses that folder,
    // so a copy inside a multi-action restores the position saved on the key or dial.
    this.placements = new Map();
  }

  /** Remember an action's saved position for its data folder. Returns true if it changed. */
  rememberPlacement(cfg) {
    const dir = normalizeDir(cfg.dataDir);
    if (!dir || !cfg.placement || this.placements.get(dir) === cfg.placement) return false;
    this.placements.set(dir, cfg.placement);
    this.deps.onPlacements?.(Object.fromEntries(this.placements));
    return true;
  }

  /** Load positions kept in the plugin's global settings; positions on actions take priority. */
  loadPlacements(saved = {}) {
    for (const [dir, placement] of Object.entries(saved)) {
      if (typeof placement === "string" && placement && !this.placements.has(dir)) this.placements.set(dir, placement);
    }
  }

  placementFor(cfg) {
    return cfg.placement || this.placements.get(normalizeDir(cfg.dataDir)) || "";
  }

  watchFor(cfg) {
    const dir = normalizeDir(cfg.dataDir);
    if (!dir) return null;
    let w = this.watches.get(dir);
    if (!w) {
      w = { cfg, contexts: new Set(), visible: new Set(), state: {}, status: "closed", lastTitle: new Map() };
      this.watches.set(dir, w);
    }
    w.cfg = cfg;
    return w;
  }

  appear(context, settings) {
    const cfg = withDefaults(settings);
    this.rememberPlacement(cfg);
    // A key may have been re-pointed at another folder: forget it everywhere first.
    this.disappear(context);
    const w = this.watchFor(cfg);
    if (!w) return this.show(context, cfg, "closed", null);
    w.contexts.add(context);
    w.visible.add(context);
    this.show(context, cfg, w.status, w);
  }

  disappear(context) {
    for (const [dir, w] of this.watches) {
      w.visible.delete(context);
      w.contexts.delete(context);
      w.lastTitle.delete(context);
      if (this.expired(w)) this.watches.delete(dir);
    }
  }

  /** Drop a watch only when no key shows it, its browser is closed, and no press is pending. */
  expired(w) {
    return !w.visible.size && w.status === "closed" && !(w.keepUntil > this.deps.now());
  }

  /** Update a key's title and status colour, sending only what changed. */
  show(context, cfg, status, w) {
    if (this.dials.has(context)) return this.deps.onDialStatus?.(context, status);
    // The label is drawn into the image (inset from the key's rounded edges), so the
    // Stream Deck title is left empty. A title typed in Stream Deck still shows on top.
    const label = keyTitle(cfg).replace(/\n/g, " ");
    const chatMic = this.chatMicFor(context, cfg);
    const key = `${label}|${status}|${chatMic}`;
    if (w && w.lastTitle.get(context) === key) return;
    const first = !w || !w.lastTitle.has(context);
    if (w) w.lastTitle.set(context, key);
    if (first) this.deps.send({ event: "setTitle", context, payload: { title: "", target: 0 } });
    this.deps.send({ event: "setImage", context, payload: { image: keyImage(status, chatMic, label), target: 0 } });
  }

  /** null when this key has no Chat Mic long press, else its last known route state. */
  chatMicFor(context, cfg) {
    if (cfg.longTouch !== "chatmic" || !goxlrInputFor(cfg.device)) return null;
    return this.chatMic.get(context) ?? false;
  }

  /** Key pressed: if it's still held after LONG_PRESS_MS, toggle Chat Mic right then. */
  keyDown(context, settings) {
    this.cancelHold(context);
    const hold = { fired: false, timer: null };
    hold.timer = this.deps.setTimer(() => {
      hold.fired = true;
      this.toggleChatMic(context, withDefaults(settings));
    }, LONG_PRESS_MS);
    this.downAt.set(context, hold);
  }

  cancelHold(context) {
    const hold = this.downAt.get(context);
    if (hold) this.deps.clearTimer(hold.timer);
    this.downAt.delete(context);
    return hold;
  }

  /** Key released: after a hold, nothing more to do; after a short press, launch / place. */
  async keyUp(context, settings) {
    const hold = this.cancelHold(context);
    if (hold?.fired) return;
    return this.press(context, settings);
  }

  async toggleChatMic(context, cfg) {
    const input = goxlrInputFor(cfg.device);
    if (cfg.longTouch !== "chatmic" || !input || !this.deps.toggleChatMicRoute) {
      return this.deps.send({ event: "showAlert", context });
    }
    try {
      this.chatMic.set(context, await this.deps.toggleChatMicRoute(input));
      this.deps.log("chat mic route", input, this.chatMic.get(context));
      const w = this.watchFor(cfg);
      this.show(context, cfg, w?.status ?? "closed", w);
    } catch (e) {
      this.deps.log("chat mic route failed", e.message);
      this.deps.send({ event: "showAlert", context });
    }
  }

  async press(context, settings) {
    const cfg = withDefaults(settings);
    if (cfg.mode === "close") return this.close(context, cfg);
    if (!cfg.dataDir || !cfg.device) {
      this.deps.log("press without data folder or device", context);
      return this.deps.send({ event: "showAlert", context });
    }
    const w = this.watchFor(cfg);
    w.contexts.add(context);
    w.state = {}; // force a fresh apply on the next poll
    w.keepUntil = this.deps.now() + GRACE_MS;
    if (cfg.mode === "launch") {
      let running = false;
      try {
        running = !!findMainProcess(await this.deps.listProcesses(basename(cfg.browserPath)), cfg.dataDir);
      } catch (e) {
        this.deps.log("process list failed", e.message);
      }
      if (!running || cfg.ifRunning === "window") {
        this.deps.launch(cfg.browserPath, launchArgs(cfg));
        this.deps.log("launched", cfg.browserPath, cfg.dataDir);
      }
      const placement = this.placementFor(cfg);
      if (cfg.restorePosition && placement) this.restoreWindow({ ...cfg, placement }); // runs in the background
    }
    this.deps.send({ event: "showOk", context });
    await this.poll();
  }

  /**
   * Close the browser instance that uses this data folder: ask its windows to close, as clicking
   * X does (so it exits normally and saves its session), and force it only if it is still running
   * after a wait, e.g. when the browser is showing a "close all tabs?" prompt.
   */
  async close(context, cfg) {
    if (!cfg.dataDir) {
      this.deps.log("close without data folder", context);
      return this.deps.send({ event: "showAlert", context });
    }
    const exe = basename(cfg.browserPath);
    try {
      const main = findMainProcess(await this.deps.listProcesses(exe), cfg.dataDir);
      if (main) {
        try {
          const procs = await this.deps.listProcesses(exe);
          this.deps.log("close", cfg.dataDir, await this.deps.windowScript("Close", instancePids(procs, main)));
        } catch (e) {
          this.deps.log("close windows failed", cfg.dataDir, e.message); // still forced below if it stays open
        }
        const deadline = this.deps.now() + CLOSE_WAIT_MS;
        let still = main;
        while (still && this.deps.now() < deadline) {
          await this.deps.sleep(500);
          still = findMainProcess(await this.deps.listProcesses(exe), cfg.dataDir);
        }
        if (still) {
          this.deps.log("browser did not close, forcing", cfg.dataDir);
          await this.deps.closeProcess(still.ProcessId, true);
        }
        this.deps.log("closed", cfg.dataDir);
      }
      this.deps.send({ event: "showOk", context });
    } catch (e) {
      this.deps.log("close failed", cfg.dataDir, e.message);
      this.deps.send({ event: "showAlert", context });
    }
    await this.poll();
  }

  /**
   * Close every running copy of an app (e.g. obs64.exe) the way clicking X does. Forced only if
   * forceAfter seconds is set and it is still running then: some apps (OBS) warn on next launch
   * after a forced close, so the default is never to force.
   */
  async closeApp(context, settings = {}) {
    let exe = basename(String(settings.exe ?? "").trim().replace(/^"|"$/g, ""));
    if (!exe) {
      this.deps.log("close app without an app name", context);
      return this.deps.send({ event: "showAlert", context });
    }
    if (!/\.exe$/i.test(exe)) exe += ".exe";
    const forceAfter = clamp(parseInt(settings.forceAfter, 10) || 0, 0, 120);
    try {
      let procs = await this.deps.listProcesses(exe);
      this.deps.log("close app", exe, `${procs.length} process(es) running`);
      if (procs.length) {
        try {
          this.deps.log("close app", exe, await this.deps.windowScript("Close", procs.map((p) => p.ProcessId)));
        } catch (e) {
          this.deps.log("close app windows failed", exe, e.message);
        }
        if (forceAfter) {
          const deadline = this.deps.now() + forceAfter * 1000;
          while (procs.length && this.deps.now() < deadline) {
            await this.deps.sleep(500);
            procs = await this.deps.listProcesses(exe);
          }
          // Force only the top of each process tree; /T takes the children with it.
          const ids = new Set(procs.map((p) => p.ProcessId));
          for (const p of procs.filter((p) => !ids.has(p.ParentProcessId))) {
            this.deps.log("app did not close, forcing", exe, p.ProcessId);
            await this.deps.closeProcess(p.ProcessId, true);
          }
        }
      }
      this.deps.send({ event: "showOk", context });
    } catch (e) {
      this.deps.log("close app failed", exe, e.message);
      this.deps.send({ event: "showAlert", context });
    }
  }

  /** Wait for the instance's window, then put it where it was saved. */
  async restoreWindow(cfg) {
    const deadline = this.deps.now() + 30000;
    while (this.deps.now() < deadline) {
      try {
        const procs = await this.deps.listProcesses(basename(cfg.browserPath));
        const main = findMainProcess(procs, cfg.dataDir);
        if (main) {
          const out = await this.deps.windowScript("Restore", instancePids(procs, main), cfg.placement);
          this.deps.log("window", cfg.dataDir, out);
          return true;
        }
      } catch (e) {
        this.deps.log("window restore failed", cfg.dataDir, e.message);
        return false;
      }
      await this.deps.sleep(1000);
    }
    this.deps.log("window restore gave up: browser never started", cfg.dataDir);
    return false;
  }

  /** Record where the instance's window is now. Resolves to the placement JSON, or throws. */
  async saveWindow(cfg) {
    const procs = await this.deps.listProcesses(basename(cfg.browserPath));
    const main = findMainProcess(procs, cfg.dataDir);
    if (!main) throw new Error("That browser isn't open. Launch it and place the window first.");
    return this.deps.windowScript("Save", instancePids(procs, main));
  }

  async poll() {
    if (!this.watches.size) return;
    if (this.busy) {
      // A check is already running: run another right after it, so a press is never lost.
      this.again = true;
      return this.running;
    }
    this.busy = true;
    this.running = this.pollOnce().finally(() => { this.busy = false; });
    await this.running;
    if (this.again) {
      this.again = false;
      await this.poll();
    }
  }

  async pollOnce() {
    {
      const svv = this.deps.findSvv([...this.watches.values()][0]?.cfg.svvPath);
      const byExe = new Map();
      for (const [dir, w] of this.watches) {
        const exe = basename(w.cfg.browserPath).toLowerCase();
        if (!byExe.has(exe)) byExe.set(exe, await this.deps.listProcesses(exe).catch((e) => {
          this.deps.log("process list failed", e.message);
          return null;
        }));
        const procs = byExe.get(exe);
        if (!procs) continue;
        const r = step(w.state, procs, w.cfg);
        w.state = r.state;
        w.status = r.status;
        if (r.apply) {
          if (!svv) {
            this.deps.log("SoundVolumeView not found");
            for (const c of w.contexts) this.deps.send({ event: "showAlert", context: c });
            w.state = {};
          } else {
            try {
              await this.deps.setAppDevice(svv, r.apply.device, r.apply.pid);
              this.deps.log("routed", dir, "pid", r.apply.pid, "->", r.apply.device);
            } catch (e) {
              this.deps.log("route failed", dir, e.message);
              w.state = {};
            }
          }
        }
        for (const c of w.contexts) {
          if (!this.dials.has(c) && this.deps.routedToChatMic && this.chatMicFor(c, w.cfg) !== null) {
            const input = goxlrInputFor(w.cfg.device);
            this.chatMic.set(c, await this.deps.routedToChatMic(input).catch(() => this.chatMic.get(c) ?? false));
          }
          this.show(c, w.cfg, w.status, w);
        }
        if (r.status !== "closed") w.keepUntil = 0; // seen running: now live until it closes
        if (this.expired(w)) this.watches.delete(dir);
      }
    }
  }
}


/**
 * Dials: turn = device volume, press = mute, tap the screen = launch/place the browser,
 * long touch = toggle this channel into the GoXLR Chat Mic. The browser part is
 * the same Router the keys use, so a dial and a key with the same data folder share one
 * browser instance.
 */
export class DialController {
  constructor(router, deps) {
    this.router = router;
    this.deps = { now: Date.now, ...deps }; // { send, findSvv, readDeviceStates, setDeviceVolume, toggleDeviceMute, routedToChatMic, toggleChatMicRoute, log, now }
    this.dials = new Map(); // context -> { cfg, status, volume, muted, toChatMic, heldUntil }
    router.deps.onDialStatus = (context, status) => {
      const d = this.dials.get(context);
      if (d) { d.status = status; this.draw(context); }
    };
  }

  appear(context, settings) {
    const cfg = withDefaults({ ...settings, mode: "launch" });
    const prev = this.dials.get(context);
    this.dials.set(context, { status: "closed", volume: null, muted: false, toChatMic: false, heldUntil: 0, ...prev, cfg });
    this.router.dials.add(context);
    this.router.appear(context, cfg);
    this.draw(context);
  }

  disappear(context) {
    this.dials.delete(context);
    this.router.dials.delete(context);
    this.router.disappear(context);
  }

  draw(context) {
    const d = this.dials.get(context);
    if (!d) return;
    const title = d.cfg.label || (d.cfg.device ? shortDeviceName(d.cfg.device) : "Set device");
    const chatMicAvailable = d.cfg.longTouch === "chatmic" && !!goxlrInputFor(d.cfg.device);
    this.deps.send({ event: "setFeedback", context, payload: dialFeedback({ ...d, title, chatMicAvailable, muteColor: d.cfg.muteColor }) });
  }

  svv(d) {
    const svv = this.deps.findSvv(d.cfg.svvPath);
    if (!svv) this.deps.log("SoundVolumeView not found");
    return svv;
  }

  async rotate(context, ticks) {
    const d = this.dials.get(context);
    if (!d?.cfg.device || d.volume == null) return;
    d.volume = clamp(d.volume + ticks * d.cfg.volumeStep);
    d.heldUntil = this.deps.now() + 1500; // don't let a poll undo the turn while it lands
    this.draw(context);
    const svv = this.svv(d);
    if (svv) await this.deps.setDeviceVolume(svv, d.cfg.device, d.volume).catch((e) => this.deps.log("volume failed", e.message));
  }

  async press(context) {
    const d = this.dials.get(context);
    if (!d?.cfg.device) return this.deps.send({ event: "showAlert", context });
    d.muted = !d.muted;
    d.heldUntil = this.deps.now() + 1500;
    this.draw(context);
    const svv = this.svv(d);
    if (svv) await this.deps.toggleDeviceMute(svv, d.cfg.device).catch((e) => this.deps.log("mute failed", e.message));
  }

  async touch(context, hold) {
    const d = this.dials.get(context);
    if (!d) return;
    if (!hold) return this.router.press(context, d.cfg);
    const input = goxlrInputFor(d.cfg.device);
    if (d.cfg.longTouch !== "chatmic" || !input) return this.deps.send({ event: "showAlert", context });
    try {
      d.toChatMic = await this.deps.toggleChatMicRoute(input);
      this.deps.log("chat mic route", input, d.toChatMic);
      this.draw(context);
    } catch (e) {
      this.deps.log("chat mic route failed", e.message);
      this.deps.send({ event: "showAlert", context });
    }
  }

  /** Refresh volume, mute and the Chat Mic badge for every dial. */
  async poll() {
    if (!this.dials.size) return;
    const any = [...this.dials.values()][0];
    const svv = this.deps.findSvv(any.cfg.svvPath);
    let states = null;
    if (svv) states = await this.deps.readDeviceStates(svv).catch((e) => { this.deps.log("device states failed", e.message); return null; });
    for (const [context, d] of this.dials) {
      const input = goxlrInputFor(d.cfg.device);
      if (d.cfg.longTouch === "chatmic" && input) {
        d.toChatMic = await this.deps.routedToChatMic(input).catch(() => d.toChatMic);
      } else d.toChatMic = false;
      const st = states?.get(d.cfg.device);
      if (st && this.deps.now() >= d.heldUntil) { d.volume = st.volume; d.muted = st.muted; }
      this.draw(context);
    }
  }
}

/** Wire the router to Stream Deck. Only runs when launched by Stream Deck. */
export function start(argv = process.argv) {
  const arg = (n) => argv[argv.indexOf(n) + 1];
  const port = arg("-port");
  const uuid = arg("-pluginUUID");
  const registerEvent = arg("-registerEvent");
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const send = (msg) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(msg));
  const router = new Router({
    send,
    listProcesses: win.listProcesses,
    setAppDevice: win.setAppDevice,
    findSvv: win.findSoundVolumeView,
    launch: win.launch,
    closeProcess: win.closeProcess,
    windowScript: win.windowScript,
    onPlacements: (placements) => send({ event: "setGlobalSettings", context: uuid, payload: { placements } }),
    routedToChatMic: goxlr.routedToChatMic,
    toggleChatMicRoute: goxlr.toggleChatMicRoute,
    log: win.log,
  });
  const dials = new DialController(router, {
    send,
    findSvv: win.findSoundVolumeView,
    readDeviceStates: win.readDeviceStates,
    setDeviceVolume: win.setDeviceVolume,
    toggleDeviceMute: win.toggleDeviceMute,
    routedToChatMic: goxlr.routedToChatMic,
    toggleChatMicRoute: goxlr.toggleChatMicRoute,
    log: win.log,
  });

  ws.on("open", () => {
    send({ event: registerEvent, uuid });
    send({ event: "getGlobalSettings", context: uuid });
    win.log("registered", uuid);
  });
  ws.on("message", async (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const settings = m.payload?.settings ?? {};
    switch (m.event) {
      case "didReceiveGlobalSettings":
        router.loadPlacements(m.payload?.settings?.placements);
        break;
      case "willAppear":
      case "didReceiveSettings":
        if (m.action === ACTION) router.appear(m.context, settings);
        if (m.action === DIAL_ACTION) dials.appear(m.context, settings);
        break;
      case "willDisappear":
        if (m.action === ACTION) router.disappear(m.context);
        if (m.action === DIAL_ACTION) dials.disappear(m.context);
        break;
      case "keyDown":
        if (m.action === ACTION) router.keyDown(m.context, settings);
        break;
      case "keyUp":
        if (m.action !== ACTION) win.log("keyUp", m.action, JSON.stringify(settings));
        if (m.action === CLOSE_APP_ACTION) await router.closeApp(m.context, settings);
        if (m.action === ACTION) await router.keyUp(m.context, settings);
        break;
      case "dialRotate":
        if (m.action === DIAL_ACTION) await dials.rotate(m.context, m.payload.ticks);
        break;
      case "dialUp":
        if (m.action === DIAL_ACTION) await dials.press(m.context);
        break;
      case "touchTap":
        if (m.action === DIAL_ACTION) await dials.touch(m.context, m.payload.hold === true);
        break;
      case "sendToPlugin":
        if (m.payload?.savePosition) {
          const s = m.payload.settings ?? {};
          try {
            const placement = await router.saveWindow(withDefaults(s));
            const next = { ...s, placement, restorePosition: true };
            send({ event: "setSettings", context: m.context, payload: next });
            send({ event: "sendToPropertyInspector", action: m.action, context: m.context, payload: { saved: placement } });
            if (m.action === DIAL_ACTION) dials.appear(m.context, next);
            else router.appear(m.context, next);
          } catch (e) {
            win.log("save position failed", e.message);
            send({ event: "sendToPropertyInspector", action: m.action, context: m.context, payload: { saveError: e.message } });
          }
          break;
        }
      // falls through: a refresh request lists devices
      case "propertyInspectorDidAppear": {
        const svv = win.findSoundVolumeView(withDefaults(settings).svvPath);
        let devices = [];
        if (svv) devices = await win.listRenderDevices(svv).catch((e) => { win.log("devices failed", e.message); return []; });
        send({ event: "sendToPropertyInspector", action: m.action, context: m.context, payload: { svvFound: !!svv, devices } });
        break;
      }
    }
  });
  ws.on("close", () => process.exit(0));
  setInterval(() => router.poll(), POLL_MS);
  setInterval(() => dials.poll().catch((e) => win.log("dial poll failed", e.message)), POLL_MS);
}

if (process.argv.includes("-pluginUUID")) start();
