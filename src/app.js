import { OffChatCrypto } from "./crypto.js";
import { OffChatNetTransport } from "./net.js";
import { flashCustomBin } from "./flasher.js";

const $ = (id) => document.getElementById(id);

const NUS_SERVICE = "6e400001-b5a3-f393-e0a9-e50e24dcca9e";
const NUS_RX_CHAR = "6e400002-b5a3-f393-e0a9-e50e24dcca9e";
const NUS_TX_CHAR = "6e400003-b5a3-f393-e0a9-e50e24dcca9e";

const THEME_SPECS = {
  green: "P1 · 1979", amber: "P3 · 1982", cyan: "CGA · 1981",
  white: "P4 · 1975", blue: "PET · 1977", red: "WOPR · 1983",
  ibm: "5151 · 1981", light: "PAPER LIGHT",
};

const SKETCHES = [
  { file: "offchat_esp32_wifi_tcp.ino", label: "Wi-Fi TCP", meta: "SoftAP OffChat-ESP32 · TCP 8888" },
  { file: "offchat_esp32_ble_nus.ino", label: "BLE NUS", meta: "Nordic UART Service · Core 2.x/3.x" },
  { file: "offchat_esp32_espnow.ino", label: "ESP-NOW", meta: "Ch 1 · 240B chunking ↔ BLE" },
  { file: "offchat_esp32_nrf24.ino", label: "nRF24L01+", meta: "Ch 108 · 250 kbps · 28B chunking" },
  { file: "offchat_esp32_lora_sx1278.ino", label: "LoRa SX1278", meta: "433 MHz · SF7 · BW 125 kHz" },
];

const THREADS_KEY = "offchat_threads_v1";
const MAX_MSGS_PER_THREAD = 100;
const OCENC_PREFIX = "OCENC1:";

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const uid = () => crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
const loadJson = (k, fallback) => { try { return JSON.parse(localStorage.getItem(k) || "null") ?? fallback; } catch (_) { return fallback; } };
const saveJson = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (_) { return false; } };

function toast(msg, isErr = false) {
  const t = $("toast");
  t.textContent = msg;
  t.style.borderColor = isErr ? "var(--danger)" : "var(--border-hi)";
  t.style.display = "block";
  clearTimeout(window._ocToast);
  window._ocToast = setTimeout(() => (t.style.display = "none"), 3200);
}

// Persistent Identity
const NODE_ID = (() => {
  let id = null;
  try { id = localStorage.getItem("offchat_node_id"); } catch (_) {}
  if (!id) {
    id = "web-" + Math.random().toString(16).slice(2, 8);
    try { localStorage.setItem("offchat_node_id", id); } catch (_) {}
  }
  return id;
})();

let callsign = (() => {
  try { return localStorage.getItem("offchat_callsign") || "WEB-" + NODE_ID.slice(-4).toUpperCase(); } catch (_) { return "WEB-" + NODE_ID.slice(-4).toUpperCase(); }
})();
$("callsignInput").value = callsign;
$("nodeIdentity").textContent = `${callsign} (${NODE_ID})`;

// State
const cryptoEngine = new OffChatCrypto();
const seenIds = new Set();
const onlinePeers = new Map();
const rememberedPeers = loadJson("offchat_seen_peers_v1", {});
const threads = new Map();
const unreadCounts = new Map();
const packetEntries = [];
let outbox = loadJson("offchat_outbox_v1", []);
let activeThread = "*";
let activeTab = "chat";
let searchQuery = "";
let activeLogFilter = "ALL";
let txCount = 0;
let rxCount = 0;
let dedupCount = 0;
let relayCount = 0;
let pendingImgBase64 = null;
let bleRxChar = null;
let bleDevice = null;
let usbPort = null;
let usbReader = null;
let usbWriter = null;
let usbRunning = false;
let notifyEnabled = false;
let soundEnabled = loadJson("offchat_sound", false);
let bridgeEnabled = loadJson("offchat_bridge_mode", false);
let encryptImages = loadJson("offchat_enc_img", false);
let radarBlips = [];
let radarColors = { acc: "#33ff66", text: "#ebfff0" };
let audioCtx = null;

// Restore persisted thread history
function loadThreads() {
  const saved = loadJson(THREADS_KEY, {});
  Object.entries(saved).forEach(([tid, list]) => {
    if (Array.isArray(list)) threads.set(tid, list.slice(-MAX_MSGS_PER_THREAD));
  });
}

function saveThreads() {
  const obj = {};
  threads.forEach((list, tid) => {
    obj[tid] = list.slice(-MAX_MSGS_PER_THREAD);
  });
  if (saveJson(THREADS_KEY, obj)) return;
  // Quota fallback: strip base64 images so text chat history always persists
  const compact = {};
  threads.forEach((list, tid) => {
    compact[tid] = list.slice(-MAX_MSGS_PER_THREAD).map((m) => (
      m.imageBase64 ? { ...m, imageBase64: null, text: m.text || "[Photo]" } : m
    ));
  });
  saveJson(THREADS_KEY, compact);
}
loadThreads();

// Sync toggle checkboxes
$("chkSound").checked = Boolean(soundEnabled);
$("chkBridge").checked = Boolean(bridgeEnabled);
$("chkEncImg").checked = Boolean(encryptImages);
$("chkSound").addEventListener("change", (e) => {
  soundEnabled = e.target.checked;
  saveJson("offchat_sound", soundEnabled);
  if (soundEnabled) playChirp();
});
$("chkBridge").addEventListener("change", (e) => {
  bridgeEnabled = e.target.checked;
  saveJson("offchat_bridge_mode", bridgeEnabled);
  toast(bridgeEnabled ? "Bridge Mode ON (NET ↔ BLE ↔ USB)" : "Bridge Mode OFF");
});
$("chkEncImg").addEventListener("change", (e) => {
  encryptImages = e.target.checked;
  saveJson("offchat_enc_img", encryptImages);
  toast(encryptImages ? "E2EE Images ON (Web↔Web OCENC1)" : "Standard JPEG Images (Android compatible)");
});

function playChirp() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") audioCtx.resume();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(880, audioCtx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(1320, audioCtx.currentTime + 0.08);
    gain.gain.setValueAtTime(0.06, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.14);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + 0.15);
  } catch (_) {}
}

// Init X25519 E2EE
cryptoEngine.init().then((ok) => {
  $("cryptoStatusBadge").textContent = ok ? "X25519 READY" : "NO X25519";
  $("cryptoStatusBadge").classList.toggle("e2ee-ok", ok);
  $("localFingerprint").textContent = ok ? cryptoEngine.fingerprint : "Browser lacks WebCrypto X25519";
  updateActiveThreadHeader();
});

// Themes (8 themes including High-Contrast Light)
function refreshRadarColors() {
  const cs = getComputedStyle(document.documentElement);
  radarColors = {
    acc: cs.getPropertyValue("--accent").trim() || "#33ff66",
    text: cs.getPropertyValue("--text").trim() || "#ebfff0",
  };
  const bg = cs.getPropertyValue("--bg").trim() || "#050806";
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", bg);
}

function applyTheme(t) {
  const name = THEME_SPECS[t] ? t : "light";
  document.documentElement.setAttribute("data-theme", name);
  $("themeSpec").textContent = THEME_SPECS[name];
  document.querySelectorAll("[data-theme-set]").forEach((b) =>
    b.classList.toggle("active", b.dataset.themeSet === name)
  );
  try { localStorage.setItem("offchat_theme_v2", name); } catch (_) {}
  refreshRadarColors();
}
document.querySelectorAll("[data-theme-set]").forEach((b) =>
  b.addEventListener("click", () => applyTheme(b.dataset.themeSet))
);
try { applyTheme(localStorage.getItem("offchat_theme_v2") || "light"); } catch (_) { applyTheme("light"); }

// Navigation
document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    activeTab = btn.dataset.tab;
    $("tab-" + activeTab).classList.add("active");
    if (btn.dataset.title) $("wsTitle").textContent = btn.dataset.title;
    if (btn.dataset.desc) $("wsDesc").textContent = btn.dataset.desc;
    if (activeTab === "nodes") drawRadarOnce();
  });
});

// Notifications
$("chkNotify").addEventListener("change", async (e) => {
  if (e.target.checked && "Notification" in window) {
    const perm = await Notification.requestPermission();
    notifyEnabled = perm === "granted";
    e.target.checked = notifyEnabled;
    toast(notifyEnabled ? "Notifications enabled" : "Notifications blocked by browser", !notifyEnabled);
  } else {
    notifyEnabled = false;
  }
});

function maybeNotify(title, body) {
  if (soundEnabled) playChirp();
  if (!notifyEnabled || !document.hidden || !("Notification" in window)) return;
  try { new Notification(title, { body }); } catch (_) {}
}

// Helpers
function rememberId(id) {
  if (seenIds.has(id)) {
    dedupCount++;
    $("dedupBadge").textContent = `DEDUP: ${dedupCount}`;
    return false;
  }
  seenIds.add(id);
  if (seenIds.size > 2000) seenIds.delete(seenIds.values().next().value);
  return true;
}

// Packet Inspector with Filter Chips
function renderPacketLog() {
  const el = $("packetLog");
  const filtered = packetEntries.filter((e) => {
    if (activeLogFilter === "ALL") return true;
    return e.dir === activeLogFilter || e.via.includes(activeLogFilter) || e.kind === activeLogFilter;
  });
  if (!filtered.length) {
    el.textContent = packetEntries.length
      ? `No packets match filter "${activeLogFilter}".`
      : "Listening for Net, BLE NUS, USB Serial & Tab Mesh packets...";
    return;
  }
  el.textContent = filtered.map((e) => e.line).join("\n");
  el.scrollTop = el.scrollHeight;
}

function logPacket(dir, via, text, kind = "DATA") {
  const stamp = new Date().toLocaleTimeString();
  const line = `[${stamp}] ${dir} <${via}> ${text}`;
  packetEntries.push({ dir, via, kind, line });
  if (packetEntries.length > 400) packetEntries.splice(0, packetEntries.length - 400);
  renderPacketLog();
}

$("btnClearLog").addEventListener("click", () => {
  packetEntries.length = 0;
  renderPacketLog();
});

document.querySelectorAll("#packetFilters .filter-chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    document.querySelectorAll("#packetFilters .filter-chip").forEach((c) => c.classList.remove("active"));
    chip.classList.add("active");
    activeLogFilter = chip.dataset.filter || "ALL";
    renderPacketLog();
  });
});

function updateQueueCounters() {
  $("statQueue").textContent = outbox.length;
  $("queueCountInline").textContent = outbox.length;
}

function saveOutbox() {
  saveJson("offchat_outbox_v1", outbox.slice(-50));
  updateQueueCounters();
}

function upsertPeer(p) {
  if (!p?.id || p.id === NODE_ID) return;
  const existing = onlinePeers.get(p.id) || {};
  const merged = {
    id: p.id,
    name: p.name || existing.name || p.id,
    via: p.via || existing.via || "MESH",
    publicKey: p.publicKey || existing.publicKey || "",
    lastSeen: p.lastSeen || Date.now(),
  };
  onlinePeers.set(p.id, merged);
  rememberedPeers[p.id] = merged;
  saveJson("offchat_seen_peers_v1", rememberedPeers);
  renderConversations();
  renderNodesLists();
  updateActiveThreadHeader();
}

function shortAge(ts) {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 10) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3600)}h ago`;
}

// Conversations & Thread UI
function renderConversations() {
  const list = $("convList");
  list.innerHTML = "";

  const addItem = (id, label, online, preview, unread) => {
    const b = document.createElement("button");
    b.className = "conv-item" + (activeThread === id ? " active" : "");
    b.innerHTML = `
      <div class="conv-row-top">
        <span style="display:flex;align-items:center;gap:7px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
          <span class="conv-dot ${online ? "" : "off"}"></span>${esc(label)}
        </span>
        ${unread ? `<span class="unread-badge">${unread}</span>` : ""}
      </div>
      <div class="conv-preview mono">${esc(preview)}</div>
    `;
    b.addEventListener("click", () => selectThread(id));
    list.appendChild(b);
  };

  const bMsgs = threads.get("*") || [];
  const bLast = bMsgs[bMsgs.length - 1];
  addItem("*", "* Broadcast", true, bLast ? (bLast.imageBase64 ? "📷 Photo" : bLast.text) : "All nodes", unreadCounts.get("*") || 0);

  const ids = new Set([...onlinePeers.keys(), ...Object.keys(rememberedPeers), ...[...threads.keys()].filter((k) => k !== "*")]);
  ids.forEach((id) => {
    const p = onlinePeers.get(id) || rememberedPeers[id] || { id, name: id, via: "DM" };
    const msgs = threads.get(id) || [];
    const last = msgs[msgs.length - 1];
    const isOn = onlinePeers.has(id);
    const preview = last ? (last.imageBase64 ? "📷 Photo" : last.text) : (isOn ? `<${p.via}> online` : "offline");
    addItem(id, p.name, isOn, preview, unreadCounts.get(id) || 0);
  });

  $("peerCountBadge").textContent = `${onlinePeers.size} ONLINE`;
  $("radarCount").textContent = `${onlinePeers.size} LOCKED`;
}

function selectThread(id) {
  activeThread = id;
  unreadCounts.set(id, 0);
  updateActiveThreadHeader();
  renderConversations();
  renderActiveMessages();
}

function updateActiveThreadHeader() {
  if (activeThread === "*") {
    $("activeThreadLabel").textContent = "* Broadcast";
    $("e2eeBadge").textContent = "BROADCAST";
    $("e2eeBadge").classList.remove("e2ee-ok");
    $("btnVerifyKey").classList.add("hidden");
    return;
  }
  const p = onlinePeers.get(activeThread) || rememberedPeers[activeThread] || { id: activeThread, name: activeThread };
  $("activeThreadLabel").textContent = `${p.name} (${p.id.slice(0, 8)})`;
  const hasKey = Boolean(cryptoEngine.supported && p.publicKey);
  $("e2eeBadge").textContent = hasKey ? "E2EE · X25519" : "NO KEY";
  $("e2eeBadge").classList.toggle("e2ee-ok", hasKey);
  $("btnVerifyKey").classList.toggle("hidden", !hasKey);
}

function tickHtml(m) {
  if (!m.isSelf) return "";
  if (m.queued) return ` · <span class="msg-tick" title="Queued in outbox">◷</span>`;
  if (m.delivery === "delivered") return ` · <span class="msg-tick delivered" title="Delivered (ACK)">✓✓</span>`;
  return ` · <span class="msg-tick" title="Sent">✓</span>`;
}

function renderActiveMessages() {
  const box = $("chatMessages");
  const allMsgs = threads.get(activeThread) || [];
  const q = searchQuery.trim().toLowerCase();
  const msgs = q
    ? allMsgs.filter((m) => (m.text || "").toLowerCase().includes(q) || (m.senderName || "").toLowerCase().includes(q))
    : allMsgs;

  if (q) $("chatSearchMeta").textContent = `${msgs.length}/${allMsgs.length}`;
  if (!msgs.length) {
    box.innerHTML = q
      ? `<div class="chat-empty mono"><p>No messages match "<b>${esc(searchQuery)}</b>".</p></div>`
      : `<div class="chat-empty mono"><p>No packets in this thread. Click <b>Go Online (NET)</b> to chat with Android OffChat phones, or open a <b>second tab</b> for local Mesh!</p></div>`;
    return;
  }
  box.innerHTML = "";
  msgs.forEach((m) => {
    const div = document.createElement("div");
    div.className = "msg " + (m.isSelf ? "self" : "peer") + (m.queued ? " msg-queued" : "") + (q ? " msg-match" : "");
    const time = new Date(m.timestamp || Date.now()).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const lock = m.isEncrypted ? " · 🔒" : "";
    const status = m.queued ? " · [QUEUED]" : "";
    const imgHtml = m.imageBase64 && !m.imageBase64.startsWith(OCENC_PREFIX)
      ? `<img class="msg-img" src="data:image/jpeg;base64,${m.imageBase64}" alt="Photo" />`
      : "";
    const imgNote = m.imageBase64?.startsWith(OCENC_PREFIX)
      ? `<div class="tiny-note mono">[Encrypted image — key missing]</div>`
      : "";
    const txtHtml = m.text ? `<div class="msg-text">${esc(m.text)}</div>` : "";
    div.innerHTML = `
      <div class="msg-meta mono">
        <span class="msg-sender">${esc(m.senderName || m.senderId)}</span>
        <span>&lt;${esc(m.via || "LOCAL")}&gt;</span>
        <span>${time}${lock}${status}${tickHtml(m)}</span>
      </div>
      ${imgHtml}${imgNote}${txtHtml}
    `;
    const img = div.querySelector(".msg-img");
    if (img) img.addEventListener("click", () => { $("lightboxImg").src = img.src; $("lightbox").classList.remove("hidden"); });
    box.appendChild(div);
  });
  box.scrollTop = box.scrollHeight;
}

function pushMessage(threadId, msg) {
  if (!threads.has(threadId)) threads.set(threadId, []);
  const arr = threads.get(threadId);
  arr.push(msg);
  if (arr.length > MAX_MSGS_PER_THREAD) arr.splice(0, arr.length - MAX_MSGS_PER_THREAD);
  saveThreads();
  if (threadId === activeThread) renderActiveMessages();
  else if (!msg.isSelf) unreadCounts.set(threadId, (unreadCounts.get(threadId) || 0) + 1);
  renderConversations();
}

function markMessageDelivered(ackTargetId) {
  let updated = false;
  threads.forEach((list) => {
    list.forEach((m) => {
      if (m.id === ackTargetId && m.isSelf && m.delivery !== "delivered") {
        m.delivery = "delivered";
        m.queued = false;
        updated = true;
      }
    });
  });
  if (updated) {
    saveThreads();
    renderActiveMessages();
  }
}

$("btnClearChat").addEventListener("click", () => {
  threads.set(activeThread, []);
  saveThreads();
  renderActiveMessages();
  renderConversations();
});

// Search & Export active thread
$("btnToggleSearch").addEventListener("click", () => {
  const bar = $("chatSearchBar");
  const show = bar.classList.toggle("hidden");
  if (!show) {
    $("chatSearchInput").focus();
  } else {
    searchQuery = "";
    $("chatSearchInput").value = "";
    renderActiveMessages();
  }
});
$("btnCloseSearch").addEventListener("click", () => {
  $("chatSearchBar").classList.add("hidden");
  searchQuery = "";
  $("chatSearchInput").value = "";
  renderActiveMessages();
});
$("chatSearchInput").addEventListener("input", (e) => {
  searchQuery = e.target.value;
  renderActiveMessages();
});

$("btnExportChat").addEventListener("click", () => {
  const msgs = threads.get(activeThread) || [];
  if (!msgs.length) return toast("Nothing to export in this thread.", true);
  const label = activeThread === "*" ? "broadcast" : activeThread;
  const lines = msgs.map((m) => {
    const ts = new Date(m.timestamp || Date.now()).toISOString();
    const img = m.imageBase64 ? " [image]" : "";
    const lock = m.isEncrypted ? " [E2EE]" : "";
    return `[${ts}] ${m.senderName || m.senderId} <${m.via || "LOCAL"}>${lock}: ${m.text || ""}${img}`;
  });
  const blob = new Blob([lines.join("\n") + "\n"], { type: "text/plain;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `offchat-${label}-${Date.now()}.txt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  toast("Thread exported!");
});

// Verify Safety Number Modal
$("btnVerifyKey").addEventListener("click", () => openVerifyModal(activeThread));
$("btnCloseVerify").addEventListener("click", () => $("verifyModal").classList.add("hidden"));
$("verifyModal").addEventListener("click", (e) => { if (e.target === $("verifyModal")) $("verifyModal").classList.add("hidden"); });

async function openVerifyModal(peerId) {
  const p = onlinePeers.get(peerId) || rememberedPeers[peerId];
  if (!p?.publicKey || !cryptoEngine.supported) return toast("Peer public key unavailable.", true);
  $("verifyPeerName").textContent = `Direct channel with ${p.name} (${p.id})`;
  $("verifySafetyBox").textContent = await cryptoEngine.safetyNumber(p.publicKey);
  $("verifyLocalFp").textContent = cryptoEngine.fingerprint;
  $("verifyPeerFp").textContent = await cryptoEngine.fingerprintB64(p.publicKey);
  $("verifyModal").classList.remove("hidden");
}

// Nodes Directory
function renderNodesLists() {
  const onEl = $("onlineNodesList");
  const seenEl = $("seenNodesList");
  if (!onlinePeers.size) {
    onEl.innerHTML = `<div class="chat-empty mono" style="padding:16px">No online peers yet. Click <b>Sync NET</b> or open another browser tab.</div>`;
  } else {
    onEl.innerHTML = "";
    onlinePeers.forEach((p) => {
      const row = document.createElement("div");
      row.className = "node-row";
      row.innerHTML = `
        <div class="node-meta">
          <div class="node-name"><span class="conv-dot"></span>${esc(p.name)} <span class="pin-chip pin-hi mono">&lt;${esc(p.via)}&gt;</span></div>
          <div class="node-sub mono">${esc(p.id)} · ${p.publicKey ? "🔒 X25519" : "no key"} · ${shortAge(p.lastSeen)}</div>
        </div>
        <div class="inline-actions">
          ${p.publicKey && cryptoEngine.supported ? `<button class="btn ghost btn-xs" data-vkey="${esc(p.id)}">Key</button>` : ""}
          <button class="btn primary btn-xs" data-dm="${esc(p.id)}">Chat</button>
        </div>
      `;
      row.querySelector("[data-dm]")?.addEventListener("click", () => {
        selectThread(p.id);
        document.querySelector('[data-tab="chat"]').click();
      });
      row.querySelector("[data-vkey]")?.addEventListener("click", () => openVerifyModal(p.id));
      onEl.appendChild(row);
    });
  }

  const offlineIds = Object.keys(rememberedPeers).filter((id) => !onlinePeers.has(id));
  if (!offlineIds.length) {
    seenEl.innerHTML = `<div class="tiny-note mono">Offline peers remembered locally will appear here.</div>`;
  } else {
    seenEl.innerHTML = "";
    offlineIds.forEach((id) => {
      const p = rememberedPeers[id];
      const row = document.createElement("div");
      row.className = "node-row";
      row.innerHTML = `
        <div class="node-meta">
          <div class="node-name"><span class="conv-dot off"></span>${esc(p.name)}</div>
          <div class="node-sub mono">${esc(p.id)} · last seen ${shortAge(p.lastSeen || Date.now())}</div>
        </div>
        <button class="btn ghost btn-xs" data-dm="${esc(p.id)}">History</button>
      `;
      row.querySelector("[data-dm]").addEventListener("click", () => {
        selectThread(p.id);
        document.querySelector('[data-tab="chat"]').click();
      });
      seenEl.appendChild(row);
    });
  }
}
$("btnClearSeen").addEventListener("click", () => {
  Object.keys(rememberedPeers).forEach((k) => delete rememberedPeers[k]);
  saveJson("offchat_seen_peers_v1", rememberedPeers);
  renderNodesLists();
  renderConversations();
});

// Live SDR-style Radar Canvas (NO scanlines, paused when hidden)
function drawRadarOnce() {
  const c = $("radarCanvas");
  if (!c) return;
  const ctx = c.getContext("2d");
  const w = c.width, h = c.height;
  const cx = w / 2, cy = h / 2, R = Math.min(w, h) * 0.42;
  const { acc, text } = radarColors;
  const t = performance.now() / 1000;

  ctx.clearRect(0, 0, w, h);

  ctx.strokeStyle = acc;
  ctx.lineWidth = 1;
  [0.33, 0.66, 1].forEach((frac) => {
    ctx.globalAlpha = 0.16;
    ctx.beginPath(); ctx.arc(cx, cy, R * frac, 0, Math.PI * 2); ctx.stroke();
  });

  const angle = (t * 1.1) % (Math.PI * 2);
  ctx.globalAlpha = 0.18;
  ctx.fillStyle = acc;
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.arc(cx, cy, R, angle - 0.45, angle);
  ctx.closePath();
  ctx.fill();

  ctx.globalAlpha = 1;
  ctx.fillStyle = acc;
  ctx.shadowColor = acc; ctx.shadowBlur = 10;
  ctx.beginPath(); ctx.arc(cx, cy, 4.5, 0, Math.PI * 2); ctx.fill();
  ctx.shadowBlur = 0;

  radarBlips = [];
  const arr = [...onlinePeers.values()];
  ctx.font = "600 11px 'JetBrains Mono', monospace";
  arr.forEach((p, idx) => {
    const a = (idx / Math.max(1, arr.length)) * Math.PI * 2 + 0.4;
    const dist = p.via === "BLE" || p.via === "USB" ? R * 0.36 : p.via === "MESH" ? R * 0.6 : R * 0.84;
    const x = cx + Math.cos(a) * dist;
    const y = cy + Math.sin(a) * dist;
    radarBlips.push({ id: p.id, x, y });
    ctx.fillStyle = acc;
    ctx.shadowColor = acc; ctx.shadowBlur = 9;
    ctx.beginPath(); ctx.arc(x, y, 5, 0, Math.PI * 2); ctx.fill();
    ctx.shadowBlur = 0;
    ctx.fillStyle = text;
    ctx.fillText(p.name.slice(0, 12), x + 9, y + 4);
  });
}

function drawRadarLoop() {
  if (activeTab === "nodes" && !document.hidden) drawRadarOnce();
  requestAnimationFrame(drawRadarLoop);
}
requestAnimationFrame(drawRadarLoop);

$("radarCanvas").addEventListener("click", (e) => {
  const rect = $("radarCanvas").getBoundingClientRect();
  const sx = $("radarCanvas").width / rect.width;
  const sy = $("radarCanvas").height / rect.height;
  const x = (e.clientX - rect.left) * sx;
  const y = (e.clientY - rect.top) * sy;
  const hit = radarBlips.find((b) => Math.hypot(b.x - x, b.y - y) < 18);
  if (hit) {
    selectThread(hit.id);
    document.querySelector('[data-tab="chat"]').click();
  }
});

// Send ACK for received direct message
async function sendAck(pkt, via) {
  const ackPkt = {
    id: uid(),
    senderId: NODE_ID,
    senderName: callsign,
    receiverId: pkt.senderId,
    text: `ACK:${pkt.id}`,
    timestamp: Date.now(),
    ttl: 3,
    hopCount: 0,
    type: "ACK",
    isEncrypted: false,
    senderPublicKey: cryptoEngine.publicKeyB64 || null,
  };
  rememberId(ackPkt.id);
  const sentVia = [];
  if (via === "MESH" && meshChannel) { meshChannel.postMessage(ackPkt); sentVia.push("MESH"); }
  if (via === "NET" && netTransport.connected) {
    try { await netTransport.sendPacket(ackPkt); sentVia.push("NET"); } catch (_) {}
  }
  if (via === "BLE" && bleRxChar) {
    try { await sendBleLine(JSON.stringify(ackPkt)); sentVia.push("BLE"); } catch (_) {}
  }
  if (via === "USB" && usbWriter) {
    try { await usbWriter.write(new TextEncoder().encode(JSON.stringify(ackPkt) + "\n")); sentVia.push("USB"); } catch (_) {}
  }
  if (sentVia.length) logPacket("TX", sentVia.join("+"), `ACK -> ${pkt.id.slice(0, 8)}`, "ACK");
}

// Bridge Mode Relay (NET ↔ BLE ↔ USB, excludes origin & respects TTL)
async function maybeRelayPacket(pkt, originVia) {
  if (!bridgeEnabled || pkt.type === "HELLO" || pkt.type === "ACK") return;
  const ttl = Number(pkt.ttl ?? 0);
  if (ttl <= 1) return;

  const fwd = {
    ...pkt,
    ttl: ttl - 1,
    hopCount: Number(pkt.hopCount ?? 0) + 1,
  };
  const relayedTo = [];
  if (originVia !== "NET" && netTransport.connected) {
    try { await netTransport.sendPacket(fwd); relayedTo.push("NET"); } catch (_) {}
  }
  const hwLine = JSON.stringify({ ...fwd, imageBase64: undefined });
  if (originVia !== "BLE" && bleRxChar) {
    try { await sendBleLine(hwLine); relayedTo.push("BLE"); } catch (_) {}
  }
  if (originVia !== "USB" && usbWriter) {
    try { await usbWriter.write(new TextEncoder().encode(hwLine + "\n")); relayedTo.push("USB"); } catch (_) {}
  }
  if (relayedTo.length) {
    relayCount++;
    $("bridgeStatusBadge").textContent = `RELAY: ${relayCount}`;
    logPacket("RELAY", `${originVia}->${relayedTo.join("+")}`, `${pkt.id.slice(0, 8)} ttl=${fwd.ttl}`, "RELAY");
  }
}

// Handle Incoming Packets (with X25519 text & OCENC1 image decryption + ACK + Bridge)
async function handleIncomingPacket(pkt, via) {
  if (!pkt || typeof pkt !== "object") return;
  if (!pkt.id) pkt.id = uid();
  if (!rememberId(pkt.id)) return;
  if (pkt.senderId === NODE_ID) return;

  if (pkt.senderId) {
    upsertPeer({ id: pkt.senderId, name: pkt.senderName || pkt.senderId, via, publicKey: pkt.senderPublicKey || "" });
  }

  // Two-way Tab Mesh discovery: reply once to incoming non-reply HELLO
  if (pkt.type === "HELLO") {
    if (via === "MESH" && meshChannel && !pkt._reply) {
      meshChannel.postMessage({
        id: uid(), senderId: NODE_ID, senderName: callsign, receiverId: "*", type: "HELLO",
        _reply: true, timestamp: Date.now(), ttl: 1, hopCount: 0, text: "",
        senderPublicKey: cryptoEngine.publicKeyB64 || null,
      });
    }
    return;
  }

  // Delivery confirmation ACK
  if (pkt.type === "ACK") {
    const targetMsgId = String(pkt.text || "").replace(/^ACK:/, "");
    if (targetMsgId) markMessageDelivered(targetMsgId);
    logPacket("RX", via, `ACK <- ${targetMsgId.slice(0, 8)}`, "ACK");
    return;
  }

  const senderPub = pkt.senderPublicKey || onlinePeers.get(pkt.senderId)?.publicKey || rememberedPeers[pkt.senderId]?.publicKey;
  let displayText = pkt.text || "";
  if (pkt.isEncrypted && pkt.ciphertext && pkt.iv) {
    try {
      const dec = await cryptoEngine.decrypt(pkt.ciphertext, pkt.iv, senderPub);
      displayText = dec !== null ? dec : "[Encrypted — sender public key missing]";
    } catch (_) {
      displayText = "[Encrypted — could not decrypt]";
    }
  }

  let displayImg = pkt.imageBase64 || null;
  if (displayImg && displayImg.startsWith(OCENC_PREFIX) && senderPub && cryptoEngine.supported) {
    const parts = displayImg.slice(OCENC_PREFIX.length).split(":");
    if (parts.length === 2) {
      try {
        const decImg = await cryptoEngine.decrypt(parts[1], parts[0], senderPub);
        if (decImg) displayImg = decImg;
      } catch (_) {}
    }
  }

  logPacket(
    "RX",
    via,
    JSON.stringify({ ...pkt, text: displayText.slice(0, 80), imageBase64: displayImg ? `<${displayImg.length}b>` : undefined }),
    pkt.type || "DATA"
  );

  await maybeRelayPacket(pkt, via);

  if (pkt.receiverId && pkt.receiverId !== "*" && pkt.receiverId !== NODE_ID) return;

  rxCount++;
  $("statRx").textContent = rxCount;
  const threadId = pkt.receiverId === "*" ? "*" : pkt.senderId;
  pushMessage(threadId, { ...pkt, text: displayText, imageBase64: displayImg, via, isSelf: false });
  maybeNotify(`OffChat · ${pkt.senderName || pkt.senderId}`, displayImg ? "📷 Photo" : displayText);

  if (pkt.receiverId === NODE_ID) sendAck(pkt, via);
}

function handleIncomingRawLine(line, via) {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && (parsed.text !== undefined || parsed.type || parsed.imageBase64)) {
      handleIncomingPacket(parsed, via);
      return;
    }
  } catch (_) {}
  handleIncomingPacket({
    id: uid(), senderId: via.toLowerCase(), senderName: via, receiverId: "*",
    text: trimmed, timestamp: Date.now(), ttl: 1, hopCount: 0, type: "DATA", isEncrypted: false,
  }, via);
}

// 1. Firebase Internet (NET) Transport
const netTransport = new OffChatNetTransport({
  onState: (st, msg) => {
    $("netStatusText").textContent = `Status: ${msg}`;
    const pill = $("netPill");
    pill.classList.remove("ok", "err");
    if (st === "connected") {
      pill.textContent = "NET: LIVE"; pill.classList.add("ok");
      $("btnNetConnect").classList.add("hidden");
      $("btnNetDisconnect").classList.remove("hidden");
      $("btnQuickNet").textContent = "NET: Online";
      flushOutbox();
    } else if (st === "error") {
      pill.textContent = "NET: Error"; pill.classList.add("err");
      toast(msg, true);
    } else if (st === "connecting") {
      pill.textContent = "NET: Syncing...";
    } else {
      pill.textContent = "NET: Off";
      $("btnNetConnect").classList.remove("hidden");
      $("btnNetDisconnect").classList.add("hidden");
      $("btnQuickNet").textContent = "Go Online (NET)";
    }
  },
  onPeers: (netPeers) => {
    for (const [id, p] of onlinePeers.entries()) {
      if (p.via === "NET" && !netPeers.some((n) => n.id === id)) onlinePeers.delete(id);
    }
    netPeers.forEach((p) => upsertPeer({ ...p, via: "NET" }));
    renderConversations();
    renderNodesLists();
  },
  onPacket: (pkt) => handleIncomingPacket(pkt, "NET"),
  onLog: (dir, via, text) => logPacket(dir, via, text, dir),
});

let netRoom = (() => {
  try { return localStorage.getItem("offchat_net_room") || "public"; } catch (_) { return "public"; }
})();
$("netRoomInput").value = netRoom;
$("netRoomInput").addEventListener("input", (e) => {
  netRoom = e.target.value.trim() || "public";
  try { localStorage.setItem("offchat_net_room", netRoom); } catch (_) {}
});

async function connectNet() {
  await netTransport.connect({
    localId: NODE_ID,
    localName: callsign,
    publicKey: cryptoEngine.publicKeyB64,
    room: netRoom,
  });
}
$("btnNetConnect").addEventListener("click", connectNet);
$("btnQuickNet").addEventListener("click", () => netTransport.connected ? document.querySelector('[data-tab="link"]').click() : connectNet());
$("btnRadarSync").addEventListener("click", connectNet);
$("btnNetDisconnect").addEventListener("click", () => netTransport.disconnect());

$("callsignInput").addEventListener("input", (e) => {
  callsign = e.target.value.trim() || "WEB-" + NODE_ID.slice(-4).toUpperCase();
  $("nodeIdentity").textContent = `${callsign} (${NODE_ID})`;
  try { localStorage.setItem("offchat_callsign", callsign); } catch (_) {}
  netTransport.updateProfile({ localName: callsign, publicKey: cryptoEngine.publicKeyB64 });
});

// 2. Cross-Tab Mesh (BroadcastChannel)
const meshChannel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("offchat_web_mesh_v1") : null;
if (meshChannel) {
  meshChannel.onmessage = (ev) => handleIncomingPacket(ev.data, "MESH");
  setTimeout(() => {
    meshChannel.postMessage({
      id: uid(), senderId: NODE_ID, senderName: callsign, receiverId: "*", type: "HELLO",
      timestamp: Date.now(), ttl: 1, hopCount: 0, text: "", senderPublicKey: cryptoEngine.publicKeyB64 || null,
    });
  }, 400);
}

// 3. Web Bluetooth (BLE NUS)
async function connectBle() {
  if (!navigator.bluetooth) return toast("Web Bluetooth requires desktop Chrome/Edge.", true);
  try {
    $("bleStatusText").textContent = "Status: Scanning...";
    bleDevice = await navigator.bluetooth.requestDevice({ filters: [{ services: [NUS_SERVICE] }], optionalServices: [NUS_SERVICE] });
    bleDevice.addEventListener("gattserverdisconnected", () => {
      bleRxChar = null;
      $("blePill").textContent = "BLE: Idle"; $("blePill").classList.remove("ok");
      $("bleStatusText").textContent = "Status: Disconnected";
      $("btnBleConnect").classList.remove("hidden"); $("btnBleDisconnect").classList.add("hidden");
    });
    const server = await bleDevice.gatt.connect();
    const svc = await server.getPrimaryService(NUS_SERVICE);
    bleRxChar = await svc.getCharacteristic(NUS_RX_CHAR);
    const txChar = await svc.getCharacteristic(NUS_TX_CHAR);
    await txChar.startNotifications();
    let rxBuf = "";
    txChar.addEventListener("characteristicvaluechanged", (e) => {
      rxBuf += new TextDecoder().decode(e.target.value);
      const lines = rxBuf.split(/\r?\n/); rxBuf = lines.pop() || "";
      lines.forEach((l) => handleIncomingRawLine(l, "BLE"));
    });
    const name = bleDevice.name || "ESP32-BLE";
    $("blePill").textContent = `BLE: ${name}`; $("blePill").classList.add("ok");
    $("bleStatusText").textContent = `Status: Connected to ${name}`;
    $("btnBleConnect").classList.add("hidden"); $("btnBleDisconnect").classList.remove("hidden");
    flushOutbox();
    toast(`BLE connected: ${name}`);
  } catch (e) {
    $("bleStatusText").textContent = `Status: ${e.message}`;
    toast(e.message, true);
  }
}
async function sendBleLine(text) {
  if (!bleRxChar) return;
  const bytes = new TextEncoder().encode(text + "\n");
  for (let i = 0; i < bytes.length; i += 180) {
    const chunk = bytes.slice(i, i + 180);
    await bleRxChar.writeValueWithoutResponse(chunk).catch(() => bleRxChar.writeValue(chunk));
  }
}
$("btnBleConnect").addEventListener("click", connectBle);
$("btnBleDisconnect").addEventListener("click", () => bleDevice?.gatt?.disconnect());

// 4. Web Serial (USB 115200)
async function connectUsb() {
  if (!("serial" in navigator)) return toast("Web Serial requires desktop Chrome/Edge.", true);
  try {
    usbPort = await navigator.serial.requestPort();
    await usbPort.open({ baudRate: 115200 });
    usbWriter = usbPort.writable.getWriter();
    usbRunning = true;
    $("usbPill").textContent = "USB: Connected"; $("usbPill").classList.add("ok");
    $("usbStatusText").textContent = "Status: Connected (115200 baud)";
    $("btnUsbConnect").classList.add("hidden"); $("btnUsbDisconnect").classList.remove("hidden");
    flushOutbox();
    toast("USB Serial connected!");
    const dec = new TextDecoderStream();
    usbPort.readable.pipeTo(dec.writable).catch(() => {});
    usbReader = dec.readable.getReader();
    let buf = "";
    while (usbRunning) {
      const { value, done } = await usbReader.read();
      if (done) break;
      buf += value;
      const lines = buf.split(/\r?\n/); buf = lines.pop() || "";
      lines.forEach((l) => handleIncomingRawLine(l, "USB"));
    }
  } catch (e) {
    toast(e.message, true);
    $("usbStatusText").textContent = `Status: ${e.message}`;
  } finally {
    if (usbRunning) disconnectUsb();
  }
}
async function disconnectUsb() {
  usbRunning = false;
  try { await usbReader?.cancel(); } catch (_) {}
  try { usbWriter?.releaseLock(); } catch (_) {}
  try { await usbPort?.close(); } catch (_) {}
  usbPort = null; usbReader = null; usbWriter = null;
  $("usbPill").textContent = "USB: Idle"; $("usbPill").classList.remove("ok");
  $("usbStatusText").textContent = "Status: Not connected";
  $("btnUsbConnect").classList.remove("hidden"); $("btnUsbDisconnect").classList.add("hidden");
}
$("btnUsbConnect").addEventListener("click", connectUsb);
$("btnUsbDisconnect").addEventListener("click", disconnectUsb);

// Image Compression (<=720px JPEG Base64, matching OffChat ImageCodec)
$("btnPickImg").addEventListener("click", () => $("imgFileInput").click());
$("imgFileInput").addEventListener("change", async (e) => {
  const file = e.target.files?.[0]; e.target.value = "";
  if (!file) return;
  try {
    const img = new Image();
    img.src = URL.createObjectURL(file);
    await new Promise((res, rej) => { img.onload = res; img.onerror = rej; });
    const maxDim = 720;
    let { width, height } = img;
    if (width > maxDim || height > maxDim) {
      const ratio = Math.min(maxDim / width, maxDim / height);
      width = Math.round(width * ratio); height = Math.round(height * ratio);
    }
    const canvas = document.createElement("canvas");
    canvas.width = width; canvas.height = height;
    canvas.getContext("2d").drawImage(img, 0, 0, width, height);
    URL.revokeObjectURL(img.src);
    let q = 0.78, dataUrl = canvas.toDataURL("image/jpeg", q);
    while (dataUrl.length > 340000 && q > 0.3) { q -= 0.1; dataUrl = canvas.toDataURL("image/jpeg", q); }
    pendingImgBase64 = dataUrl.split(",")[1];
    $("pendingImgPreview").src = dataUrl;
    const encNote = activeThread !== "*" && encryptImages ? " · E2EE (Web)" : (activeThread !== "*" ? " · plain JPEG" : "");
    $("pendingImgInfo").textContent = `${width}×${height} JPEG · ${Math.round((pendingImgBase64.length * 0.75) / 1024)} KB${encNote}`;
    $("pendingImgBar").classList.remove("hidden");
  } catch (_) { toast("Could not process image.", true); }
});
$("btnRemoveImg").addEventListener("click", () => { pendingImgBase64 = null; $("pendingImgBar").classList.add("hidden"); });
$("lightboxClose").addEventListener("click", () => $("lightbox").classList.add("hidden"));
$("lightbox").addEventListener("click", (e) => { if (e.target === $("lightbox")) $("lightbox").classList.add("hidden"); });

// Dispatch packet across active transports + offline outbox queue
async function dispatchPacket(wirePkt) {
  const via = [];
  if (meshChannel) { meshChannel.postMessage(wirePkt); via.push("MESH"); }
  if (netTransport.connected) {
    try { await netTransport.sendPacket(wirePkt); via.push("NET"); } catch (e) { toast(e.message, true); }
  }
  const hwLine = JSON.stringify({ ...wirePkt, imageBase64: undefined });
  if (bleRxChar) {
    try { await sendBleLine(hwLine); via.push("BLE"); } catch (_) {}
  }
  if (usbWriter) {
    try { await usbWriter.write(new TextEncoder().encode(hwLine + "\n")); via.push("USB"); } catch (_) {}
  }
  return via;
}

async function flushOutbox() {
  if (!outbox.length) return;
  if (!netTransport.connected && !bleRxChar && !usbWriter) return;
  const remaining = [];
  for (const pkt of outbox) {
    const via = await dispatchPacket(pkt);
    if (via.some((v) => v !== "MESH")) {
      (threads.get(pkt.receiverId === "*" ? "*" : pkt.receiverId) || []).forEach((m) => {
        if (m.id === pkt.id) { m.queued = false; m.via = via.join("+"); m.delivery = "sent"; }
      });
    } else remaining.push(pkt);
  }
  outbox = remaining;
  saveOutbox();
  saveThreads();
  renderActiveMessages();
  toast("Outbox synced!");
}
$("btnFlushQueue").addEventListener("click", flushOutbox);

// Send Chat Message (auto X25519 encrypt for DM text + optional OCENC1 image)
$("chatForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $("chatInput").value.trim();
  if (!text && !pendingImgBase64) return;

  const targetId = activeThread;
  const targetPeer = targetId === "*" ? null : (onlinePeers.get(targetId) || rememberedPeers[targetId]);
  let isEncrypted = false, iv = null, ciphertext = null, wireText = text;
  let wireImg = pendingImgBase64 || null;
  const localImg = pendingImgBase64 || null;

  if (targetPeer?.publicKey && cryptoEngine.supported) {
    if (text) {
      try {
        const enc = await cryptoEngine.encrypt(text, targetPeer.publicKey);
        if (enc) { isEncrypted = true; iv = enc.iv; ciphertext = enc.ciphertext; wireText = "[Encrypted]"; }
      } catch (_) {}
    }
    if (encryptImages && wireImg) {
      try {
        const encImg = await cryptoEngine.encrypt(wireImg, targetPeer.publicKey);
        if (encImg) wireImg = `${OCENC_PREFIX}${encImg.iv}:${encImg.ciphertext}`;
      } catch (_) {}
    }
  }

  const wirePkt = {
    id: uid(), senderId: NODE_ID, senderName: callsign, receiverId: targetId,
    text: wireText, timestamp: Date.now(), ttl: Number($("ttlSelect").value || 5),
    hopCount: 0, type: "DATA", isEncrypted,
    senderPublicKey: cryptoEngine.publicKeyB64 || null,
    iv, ciphertext, imageBase64: wireImg,
  };

  rememberId(wirePkt.id);
  const via = await dispatchPacket(wirePkt);
  const queued = targetId !== "*" && !netTransport.connected && !bleRxChar && !usbWriter && !onlinePeers.has(targetId);
  if (queued) {
    outbox.push(wirePkt);
    saveOutbox();
  }

  txCount++; $("statTx").textContent = txCount;
  logPacket("TX", via.join("+") || "LOCAL", JSON.stringify({ ...wirePkt, imageBase64: wirePkt.imageBase64 ? `<${wirePkt.imageBase64.length}b>` : undefined }), "DATA");
  pushMessage(targetId, { ...wirePkt, text, imageBase64: localImg, via: via.join("+") || "LOCAL", isSelf: true, queued, delivery: queued ? "queued" : "sent" });

  $("chatInput").value = "";
  pendingImgBase64 = null;
  $("pendingImgBar").classList.add("hidden");
});

// ESP32 Sketch Viewer
let currentSketchText = "";
async function loadSketch(sk) {
  document.querySelectorAll(".sketch-btn").forEach((b) => b.classList.toggle("active", b.dataset.file === sk.file));
  $("sketchTitle").textContent = sk.file;
  $("sketchMeta").textContent = sk.meta;
  $("btnDownloadSketch").href = `./sketches/${sk.file}`;
  $("btnDownloadSketch").download = sk.file;
  $("sketchCode").textContent = "Loading...";
  try {
    const res = await fetch(`./sketches/${sk.file}`);
    currentSketchText = await res.text();
    $("sketchCode").textContent = currentSketchText;
  } catch (e) { $("sketchCode").textContent = `Could not load sketch: ${e.message}`; }
}
SKETCHES.forEach((sk, idx) => {
  const b = document.createElement("button");
  b.className = "sketch-btn" + (idx === 0 ? " active" : "");
  b.dataset.file = sk.file; b.textContent = sk.label;
  b.addEventListener("click", () => loadSketch(sk));
  $("sketchTabs").appendChild(b);
});
loadSketch(SKETCHES[0]);
$("btnCopySketch").addEventListener("click", async () => {
  if (!currentSketchText) return;
  try { await navigator.clipboard.writeText(currentSketchText); toast("Sketch copied!"); } catch (_) { toast("Copy failed.", true); }
});

// Custom .bin USB Web Flasher
function appendFlashLog(line) {
  const el = $("flashLog");
  el.textContent = (el.textContent.startsWith("Select a compiled") ? "" : el.textContent + "\n") + line;
  if (el.textContent.length > 20000) el.textContent = el.textContent.slice(-16000);
  el.scrollTop = el.scrollHeight;
}

$("btnFlashBin").addEventListener("click", () => $("flashBinInput").click());
$("flashBinInput").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file) return;
  $("btnFlashBin").disabled = true;
  $("flashLog").textContent = "";
  try {
    await flashCustomBin({
      file,
      offset: Number($("flashOffset").value || 0),
      baudrate: Number($("flashBaud").value || 115200),
      eraseAll: $("flashErase").checked,
      onLog: appendFlashLog,
      onProgress: (stage, pct) => {
        $("flashStage").textContent = stage;
        $("flashPct").textContent = `${pct}%`;
        $("flashFill").style.width = `${pct}%`;
      },
    });
    toast("ESP32 flashed successfully!");
  } catch (err) {
    appendFlashLog(`ERROR: ${err.message}`);
    $("flashStage").textContent = "Flash failed";
    toast(err.message, true);
  } finally {
    $("btnFlashBin").disabled = false;
  }
});

// Register PWA Service Worker
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  });
}

// Initial render
updateQueueCounters();
renderConversations();
renderNodesLists();
updateActiveThreadHeader();
renderActiveMessages();
