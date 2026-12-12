// Property inspector for "Browser to Audio Device". Stream Deck calls
// connectElgatoStreamDeckSocket when this page loads.
let ws;
let uuid;
let action;
let settings = {};
let controller = "Keypad";
const FIELDS = ["label", "mode", "volumeStep", "muteColor", "longTouch", "device", "dataDir", "url", "appWindow", "ifRunning", "restorePosition", "browserPath", "svvPath"];

function $(id) { return document.getElementById(id); }

function send(msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function save() {
  for (const f of FIELDS) {
    const el = $(f);
    settings[f] = el.type === "checkbox" ? el.checked : el.value.trim();
  }
  send({ event: "setSettings", context: uuid, payload: settings });
  showModeFields();
}

function load() {
  for (const f of FIELDS) {
    const el = $(f);
    const v = settings[f];
    if (el.type === "checkbox") el.checked = v === true || v === "true";
    else if (v !== undefined && el.tagName !== "SELECT") el.value = v;
    else if (v !== undefined) el.value = v;
  }
  showModeFields();
}

function describePlacement(json) {
  try {
    const p = JSON.parse(json);
    const where = p.maximized ? "maximized" : `${p.w}\u00d7${p.h} at ${p.x},${p.y}`;
    return `Saved: ${where} on ${p.monitor.replace("\\\\.\\", "")} (${p.monitorW}\u00d7${p.monitorH})`;
  } catch {
    return "Open the browser, place its window, then press Save.";
  }
}

function showModeFields() {
  const dial = controller === "Encoder";
  for (const el of document.querySelectorAll(".dial-only")) el.style.display = dial ? "" : "none";
  for (const el of document.querySelectorAll(".key-only")) el.style.display = dial ? "none" : "";
  const launch = dial || $("mode").value === "launch";
  for (const el of document.querySelectorAll(".launch-only")) el.style.display = launch ? "" : "none";
}

function fillDevices(devices) {
  const sel = $("device");
  const current = settings.device || "";
  sel.innerHTML = "";
  const none = document.createElement("option");
  none.value = "";
  none.textContent = devices.length ? "Choose a device…" : "No devices found";
  sel.appendChild(none);
  let found = false;
  for (const d of devices) {
    const o = document.createElement("option");
    o.value = d.id;
    o.textContent = `${d.name} (${d.deviceName})`;
    if (d.id === current) found = true;
    sel.appendChild(o);
  }
  if (current && !found) {
    // Keep a saved device even if it's unplugged right now.
    const o = document.createElement("option");
    o.value = current;
    o.textContent = `${current} (not connected)`;
    sel.appendChild(o);
  }
  sel.value = current;
}

// eslint-disable-next-line no-unused-vars
function connectElgatoStreamDeckSocket(port, inUUID, registerEvent, info, actionInfo) {
  uuid = inUUID;
  const ai = JSON.parse(actionInfo);
  action = ai.action;
  settings = ai.payload.settings || {};
  controller = ai.payload.controller || "Keypad";
  ws = new WebSocket(`ws://127.0.0.1:${port}`);
  ws.onopen = () => {
    send({ event: registerEvent, uuid });
    load();
  };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.event === "sendToPropertyInspector") {
      if (m.payload.saved) {
        settings.placement = m.payload.saved;
        settings.restorePosition = true;
        load();
        return;
      }
      if (m.payload.saveError) {
        $("posStatus").textContent = m.payload.saveError;
        return;
      }
      $("svv-warn").style.display = m.payload.svvFound ? "none" : "block";
      fillDevices(m.payload.devices || []);
    } else if (m.event === "didReceiveSettings") {
      settings = m.payload.settings || {};
      load();
    }
  };
}

for (const f of FIELDS) {
  const el = $(f);
  el.addEventListener(el.tagName === "SELECT" || el.type === "checkbox" ? "change" : "input", save);
}
$("refresh").addEventListener("click", () => {
  $("device").innerHTML = '<option value="">Loading devices…</option>';
  send({ event: "sendToPlugin", action, context: uuid, payload: { refresh: true } });
});

$("savePos").addEventListener("click", () => {
  $("posStatus").textContent = "Saving\u2026";
  send({ event: "sendToPlugin", action, context: uuid, payload: { savePosition: true, settings } });
});
