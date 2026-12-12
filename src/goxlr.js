// GoXLR Utility's local API: read and toggle one routing cell (input -> Chat Mic).
const BASE = "http://localhost:14564";

async function status() {
  const r = await fetch(`${BASE}/api/get-devices`);
  if (!r.ok) throw new Error(`GoXLR Utility answered ${r.status}`);
  const d = await r.json();
  const serial = Object.keys(d.mixers ?? {})[0];
  if (!serial) throw new Error("No GoXLR found in GoXLR Utility");
  return { serial, mixer: d.mixers[serial] };
}

/** Is this input routed to the GoXLR Chat Mic output? */
export async function routedToChatMic(input) {
  const { mixer } = await status();
  return mixer.router?.[input]?.ChatMic === true;
}

/** Flip input -> Chat Mic. Resolves to the new state. */
export async function toggleChatMicRoute(input) {
  const { serial, mixer } = await status();
  const next = !(mixer.router?.[input]?.ChatMic === true);
  const r = await fetch(`${BASE}/api/command`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ Command: [serial, { SetRouter: [input, "ChatMic", next] }] }),
  });
  if (!r.ok) throw new Error(`GoXLR Utility refused the route change: ${r.status}`);
  return next;
}
