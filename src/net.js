// OffChat Web Internet Transport (Net Mode)
// Zero-config global transport over public MQTT WSS brokers (NO API key, NO Firebase account!)
// Supports X25519 E2EE DMs, images, ACKs, presence heartbeat, MQTT Last Will (LWT), and custom rooms.

const BROKERS = [
  "wss://broker.emqx.io:8084/mqtt",
  "wss://broker.hivemq.com:8884/mqtt",
];
const MQTT_ESM_URLS = [
  "https://cdn.jsdelivr.net/npm/mqtt@5.10.3/dist/mqtt.esm.js",
  "https://esm.sh/mqtt@5.10.3",
];

const OFFLINE_LAST_SEEN = 1;
const HEARTBEAT_MS = 20000;
const ONLINE_WINDOW_MS = 65000;
const STALE_SWEEP_MS = 10000;

const cleanRoom = (r) =>
  String(r || "public")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 32) || "public";

export class OffChatNetTransport {
  constructor({ onState, onPeers, onPacket, onLog }) {
    this.onState = onState || (() => {});
    this.onPeers = onPeers || (() => {});
    this.onPacket = onPacket || (() => {});
    this.onLog = onLog || (() => {});

    this.mqttMod = null;
    this.client = null;
    this.brokerUrl = "";
    this.room = "public";
    this.connected = false;
    this.peerMap = new Map();

    this.localId = "";
    this.localName = "";
    this.localPubKey = "";

    this._hbTimer = null;
    this._sweepTimer = null;
    this._visHandler = null;
    this._unloadHandler = null;
  }

  _topicPrefix() {
    return `offchat/v1/${this.room}`;
  }

  async _loadSdk() {
    if (this.mqttMod) return this.mqttMod;
    this.onState("connecting", "Loading MQTT client...");
    let lastErr;
    for (const url of MQTT_ESM_URLS) {
      try {
        const mod = await import(url);
        const mqtt = mod.default || mod;
        if (typeof mqtt.connect === "function") {
          this.mqttMod = mqtt;
          return mqtt;
        }
      } catch (e) {
        lastErr = e;
      }
    }
    throw new Error("Could not load MQTT library: " + (lastErr?.message || "CDN unavailable"));
  }

  async _tryBroker(mqtt, brokerUrl) {
    const prefix = this._topicPrefix();
    const presenceTopic = `${prefix}/peers/${this.localId}`;
    const willPayload = JSON.stringify({
      id: this.localId,
      name: this.localName,
      publicKey: this.localPubKey,
      lastSeen: OFFLINE_LAST_SEEN,
    });

    return new Promise((resolve, reject) => {
      let settled = false;
      const client = mqtt.connect(brokerUrl, {
        clientId: `offchat-${this.localId}-${Math.random().toString(16).slice(2, 6)}`,
        clean: true,
        connectTimeout: 8000,
        reconnectPeriod: 4000,
        keepalive: 30,
        will: {
          topic: presenceTopic,
          payload: willPayload,
          qos: 0,
          retain: true,
        },
      });

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { client.end(true); } catch (_) {}
          reject(new Error(`Timeout connecting to ${brokerUrl}`));
        }
      }, 9000);

      client.once("connect", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(client);
      });

      client.once("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { client.end(true); } catch (_) {}
        reject(err || new Error(`Failed to connect to ${brokerUrl}`));
      });
    });
  }

  async connect({ localId, localName, publicKey, room }) {
    if (this.client) await this.disconnect();

    this.localId = localId;
    this.localName = (localName || "WebNode").slice(0, 40);
    this.localPubKey = (publicKey || "").slice(0, 256);
    this.room = cleanRoom(room);

    try {
      const mqtt = await this._loadSdk();
      let lastErr;
      for (const brokerUrl of BROKERS) {
        try {
          const host = new URL(brokerUrl).host;
          this.onState("connecting", `Connecting ${host} (#${this.room})...`);
          this.client = await this._tryBroker(mqtt, brokerUrl);
          this.brokerUrl = brokerUrl;
          break;
        } catch (e) {
          lastErr = e;
        }
      }
      if (!this.client) throw lastErr || new Error("All public MQTT brokers failed");

      this.connected = true;
      this._wireClientEvents();
      await this._subscribe();
      await this.publishPresence(true);
      this._startLoops();
      this._attachLifecycle();

      const host = new URL(this.brokerUrl).hostname;
      this.onState("connected", `Online · ${host} (#${this.room})`);
      this.onLog("SYS", "NET", `Connected to ${this.brokerUrl} room=#${this.room} (zero-config MQTT WSS)`);
      return true;
    } catch (e) {
      this.connected = false;
      const msg = e?.message || "NET connection failed";
      this.onState("error", msg);
      this.onLog("ERR", "NET", msg);
      return false;
    }
  }

  _wireClientEvents() {
    this.client.on("message", (topic, payload) => {
      let data;
      try {
        data = JSON.parse(new TextDecoder().decode(payload));
      } catch (_) {
        return;
      }
      const prefix = this._topicPrefix();
      if (topic.startsWith(`${prefix}/peers/`)) {
        this._handlePresence(data);
        return;
      }
      if (topic.startsWith(`${prefix}/packets/`)) {
        if (!data?.senderId || data.senderId === this.localId) return;
        this.onPacket({
          id: data.id || `${Date.now()}-${Math.random().toString(16).slice(2)}`,
          senderId: data.senderId,
          senderName: data.senderName || data.senderId,
          receiverId: data.receiverId || "*",
          text: data.text || "",
          timestamp: Number(data.timestamp || Date.now()),
          ttl: Number(data.ttl ?? 5),
          hopCount: Number(data.hopCount ?? 0),
          type: data.type || "DATA",
          senderPublicKey: data.senderPublicKey || null,
          iv: data.iv || null,
          ciphertext: data.ciphertext || null,
          isEncrypted: Boolean(data.isEncrypted),
          imageBase64: data.imageBase64 || null,
        });
      }
    });

    this.client.on("reconnect", () => {
      if (this.connected) this.onState("connecting", `Reconnecting (#${this.room})...`);
    });

    this.client.on("connect", () => {
      if (!this.connected) return;
      const host = new URL(this.brokerUrl).hostname;
      this._subscribe();
      this.publishPresence(!document.hidden);
      this.onState("connected", `Online · ${host} (#${this.room})`);
    });

    this.client.on("error", (err) => {
      this.onLog("ERR", "NET", err?.message || String(err));
    });
  }

  _subscribe() {
    if (!this.client) return Promise.resolve();
    const prefix = this._topicPrefix();
    const topics = [
      `${prefix}/peers/+`,
      `${prefix}/packets/broadcast`,
      `${prefix}/packets/dm/${this.localId}`,
    ];
    return new Promise((resolve) => {
      this.client.subscribe(topics, { qos: 0 }, () => resolve());
    });
  }

  _handlePresence(d) {
    const id = d?.id || "";
    if (!id || id === this.localId) return;
    const lastSeen = Number(d.lastSeen || 0);
    if (lastSeen <= OFFLINE_LAST_SEEN || Date.now() - lastSeen > ONLINE_WINDOW_MS) {
      if (this.peerMap.delete(id)) this.onPeers([...this.peerMap.values()]);
      return;
    }
    this.peerMap.set(id, {
      id,
      name: d.name || `Peer ${id.slice(0, 6)}`,
      publicKey: d.publicKey || "",
      lastSeen,
      via: "NET",
      online: true,
    });
    this.onPeers([...this.peerMap.values()]);
  }

  async updateProfile({ localName, publicKey }) {
    this.localName = (localName || "WebNode").slice(0, 40);
    if (publicKey !== undefined) this.localPubKey = (publicKey || "").slice(0, 256);
    if (this.connected) {
      await this.publishPresence(!document.hidden).catch(() => {});
    }
  }

  async publishPresence(isOnline) {
    if (!this.client || !this.localId) return;
    const topic = `${this._topicPrefix()}/peers/${this.localId}`;
    const payload = JSON.stringify({
      id: this.localId.slice(0, 64),
      name: this.localName.slice(0, 40),
      publicKey: this.localPubKey.slice(0, 256),
      lastSeen: isOnline ? Math.max(2, Date.now()) : OFFLINE_LAST_SEEN,
    });
    this.client.publish(topic, payload, { qos: 0, retain: true });
  }

  async sendPacket(pkt) {
    if (!this.connected || !this.client) {
      throw new Error("Net transport not connected");
    }
    const receiverId = pkt.receiverId || "*";
    const prefix = this._topicPrefix();
    const topic = receiverId === "*"
      ? `${prefix}/packets/broadcast`
      : `${prefix}/packets/dm/${receiverId}`;

    const payload = {
      id: String(pkt.id).slice(0, 128),
      senderId: String(pkt.senderId).slice(0, 128),
      senderName: String(pkt.senderName || "").slice(0, 64),
      receiverId: String(receiverId).slice(0, 128),
      text: String(pkt.text || "").slice(0, 4096),
      timestamp: Math.max(1, Number(pkt.timestamp || Date.now())),
      ttl: Math.min(10, Math.max(0, Number(pkt.ttl ?? 5))),
      hopCount: Math.min(20, Math.max(0, Number(pkt.hopCount ?? 0))),
      type: ["HELLO", "KEY_EXCHANGE", "DATA", "ACK"].includes(pkt.type) ? pkt.type : "DATA",
      isEncrypted: Boolean(pkt.isEncrypted),
      senderPublicKey: pkt.senderPublicKey || null,
      iv: pkt.iv || null,
      ciphertext: pkt.ciphertext || null,
      imageBase64: pkt.imageBase64 || null,
    };

    return new Promise((resolve, reject) => {
      this.client.publish(topic, JSON.stringify(payload), { qos: 0, retain: false }, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  _startLoops() {
    clearInterval(this._hbTimer);
    clearInterval(this._sweepTimer);
    this._hbTimer = setInterval(() => {
      if (this.connected && !document.hidden) this.publishPresence(true);
    }, HEARTBEAT_MS);
    this._sweepTimer = setInterval(() => {
      const now = Date.now();
      let changed = false;
      for (const [id, peer] of this.peerMap.entries()) {
        if (peer.lastSeen <= OFFLINE_LAST_SEEN || now - peer.lastSeen > ONLINE_WINDOW_MS) {
          this.peerMap.delete(id);
          changed = true;
        }
      }
      if (changed) this.onPeers([...this.peerMap.values()]);
    }, STALE_SWEEP_MS);
  }

  _attachLifecycle() {
    if (this._visHandler) document.removeEventListener("visibilitychange", this._visHandler);
    if (this._unloadHandler) window.removeEventListener("beforeunload", this._unloadHandler);
    this._visHandler = () => {
      if (!this.connected) return;
      this.publishPresence(!document.hidden);
    };
    this._unloadHandler = () => {
      if (this.connected) this.publishPresence(false);
    };
    document.addEventListener("visibilitychange", this._visHandler);
    window.addEventListener("beforeunload", this._unloadHandler);
  }

  async disconnect() {
    if (this.connected && this.client) {
      await this.publishPresence(false).catch(() => {});
    }
    this.connected = false;
    clearInterval(this._hbTimer);
    clearInterval(this._sweepTimer);
    if (this._visHandler) document.removeEventListener("visibilitychange", this._visHandler);
    if (this._unloadHandler) window.removeEventListener("beforeunload", this._unloadHandler);
    const old = this.client;
    this.client = null;
    if (old) {
      try { old.end(true); } catch (_) {}
    }
    this.peerMap.clear();
    this.onPeers([]);
    this.onState("idle", "Disconnected");
  }
}
