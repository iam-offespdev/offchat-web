// OffChat Web Internet Transport (Net Mode)
// 100% compatible with Android InternetTransport.kt & firestore.rules
// Project: assistant-38217 (default Firestore database)

const FIREBASE_CONFIG = {
  apiKey: "AIzaSyDKyJCJdY4XI3415Xnz3r1u5jC-kMVT62A",
  authDomain: "assistant-38217.firebaseapp.com",
  projectId: "assistant-38217",
  storageBucket: "assistant-38217.firebasestorage.app",
  messagingSenderId: "771801120307",
};

const PEERS_COLLECTION = "offchat_peers";
const PACKETS_COLLECTION = "offchat_packets";
const OFFLINE_LAST_SEEN = 1;
const HEARTBEAT_MS = 20000;
const ONLINE_WINDOW_MS = 65000;
const STALE_SWEEP_MS = 10000;

export class OffChatNetTransport {
  constructor({ onState, onPeers, onPacket, onLog }) {
    this.onState = onState || (() => {});
    this.onPeers = onPeers || (() => {});
    this.onPacket = onPacket || (() => {});
    this.onLog = onLog || (() => {});

    this.fb = null;
    this.auth = null;
    this.db = null;
    this.authUid = "";
    this.connected = false;
    this.peerMap = new Map();
    this.peerIdToAuthUid = new Map();

    this.localId = "";
    this.localName = "";
    this.localPubKey = "";

    this._unsubPeers = null;
    this._unsubPackets = null;
    this._hbTimer = null;
    this._sweepTimer = null;
    this._visHandler = null;
    this._unloadHandler = null;
  }

  async _loadSdk() {
    if (this.fb) return this.fb;
    this.onState("connecting", "Loading Firebase SDK...");
    const [appMod, authMod, fsMod] = await Promise.all([
      import("https://www.gstatic.com/firebasejs/11.1.0/firebase-app.js"),
      import("https://www.gstatic.com/firebasejs/11.1.0/firebase-auth.js"),
      import("https://www.gstatic.com/firebasejs/11.1.0/firebase-firestore.js"),
    ]);
    const app = appMod.getApps().length ? appMod.getApp() : appMod.initializeApp(FIREBASE_CONFIG);
    this.auth = authMod.getAuth(app);
    this.db = fsMod.getFirestore(app);
    this.fb = { appMod, authMod, fsMod };
    return this.fb;
  }

  async connect({ localId, localName, publicKey }) {
    this.localId = localId;
    this.localName = (localName || "WebNode").slice(0, 40);
    this.localPubKey = (publicKey || "").slice(0, 256);

    try {
      const { authMod } = await this._loadSdk();
      this.onState("connecting", "Signing in anonymously...");
      if (!this.auth.currentUser) {
        const cred = await authMod.signInAnonymously(this.auth);
        this.authUid = cred.user.uid;
      } else {
        this.authUid = this.auth.currentUser.uid;
      }

      this.connected = true;
      await this.publishPresence(true);
      this._attachPeersListener();
      this._attachPacketsListener();
      this._startLoops();
      this._attachLifecycle();

      this.onState("connected", `Online (${this.authUid.slice(0, 6)})`);
      this.onLog("SYS", "NET", `Connected to Firestore project ${FIREBASE_CONFIG.projectId} as uid=${this.authUid}`);
      return true;
    } catch (e) {
      this.connected = false;
      const msg = e?.code === "auth/operation-not-allowed"
        ? "Enable Anonymous Sign-In in Firebase Console → Authentication"
        : (e?.message || "Firebase connection failed");
      this.onState("error", msg);
      this.onLog("ERR", "NET", msg);
      return false;
    }
  }

  async updateProfile({ localName, publicKey }) {
    this.localName = (localName || "WebNode").slice(0, 40);
    if (publicKey !== undefined) this.localPubKey = (publicKey || "").slice(0, 256);
    if (this.connected) {
      await this.publishPresence(!document.hidden).catch(() => {});
    }
  }

  async publishPresence(isOnline) {
    if (!this.db || !this.authUid || !this.localId) return;
    const { fsMod } = this.fb;
    const lastSeen = isOnline ? Math.max(2, Date.now()) : OFFLINE_LAST_SEEN;
    await fsMod.setDoc(fsMod.doc(this.db, PEERS_COLLECTION, this.authUid), {
      uid: this.authUid,
      id: this.localId.slice(0, 64),
      name: this.localName.slice(0, 40),
      publicKey: this.localPubKey.slice(0, 256),
      lastSeen,
    }).catch((err) => {
      if (isOnline) this.onState("error", this._fmtErr("presence", err));
    });
  }

  _attachPeersListener() {
    this._unsubPeers?.();
    const { fsMod } = this.fb;
    this._unsubPeers = fsMod.onSnapshot(
      fsMod.collection(this.db, PEERS_COLLECTION),
      (snap) => {
        const now = Date.now();
        const fresh = new Set();
        snap.forEach((docSnap) => {
          const d = docSnap.data();
          const uid = d.uid || docSnap.id;
          const id = d.id || "";
          if (!id || uid === this.authUid || id === this.localId) return;
          const lastSeen = Number(d.lastSeen || 0);
          if (lastSeen <= OFFLINE_LAST_SEEN || now - lastSeen > ONLINE_WINDOW_MS) {
            this.peerMap.delete(id);
            return;
          }
          fresh.add(id);
          this.peerIdToAuthUid.set(id, uid);
          this.peerMap.set(id, {
            id,
            uid,
            name: d.name || `Peer ${id.slice(0, 6)}`,
            publicKey: d.publicKey || "",
            lastSeen,
            via: "NET",
            online: true,
          });
        });
        [...this.peerMap.keys()].forEach((id) => {
          if (!fresh.has(id)) this.peerMap.delete(id);
        });
        this.onPeers([...this.peerMap.values()]);
      },
      (err) => {
        this.onState("error", this._fmtErr("peers", err));
      }
    );
  }

  _attachPacketsListener() {
    this._unsubPackets?.();
    const { fsMod } = this.fb;
    const q = fsMod.query(
      fsMod.collection(this.db, PACKETS_COLLECTION),
      fsMod.where("receiverUid", "in", [this.authUid, "*"])
    );
    this._unsubPackets = fsMod.onSnapshot(
      q,
      (snap) => {
        snap.docChanges().forEach((chg) => {
          if (chg.type !== "added") return;
          const d = chg.doc.data();
          const senderUid = d.senderUid || "";
          const senderId = d.senderId || "";
          if (!senderId || senderUid === this.authUid || senderId === this.localId) return;
          if (senderUid) this.peerIdToAuthUid.set(senderId, senderUid);
          this.onPacket({
            id: d.id || chg.doc.id,
            senderId,
            senderName: d.senderName || senderId,
            receiverId: d.receiverId || "*",
            text: d.text || "",
            timestamp: Number(d.timestamp || Date.now()),
            ttl: Number(d.ttl ?? 5),
            hopCount: Number(d.hopCount ?? 0),
            type: d.type || "DATA",
            senderPublicKey: d.senderPublicKey || null,
            iv: d.iv || null,
            ciphertext: d.ciphertext || null,
            isEncrypted: Boolean(d.isEncrypted),
            imageBase64: d.imageBase64 || null,
          });
        });
      },
      (err) => {
        this.onState("error", this._fmtErr("receive", err));
      }
    );
  }

  async sendPacket(pkt) {
    if (!this.connected || !this.db || !this.authUid) {
      throw new Error("Net transport not connected");
    }
    const { fsMod } = this.fb;
    const receiverId = pkt.receiverId || "*";
    const receiverUid =
      receiverId === "*" ? "*" : (this.peerIdToAuthUid.get(receiverId) || receiverId);

    const payload = {
      id: String(pkt.id).slice(0, 128),
      senderUid: this.authUid,
      senderId: String(pkt.senderId).slice(0, 128),
      senderName: String(pkt.senderName || "").slice(0, 64),
      receiverUid: String(receiverUid).slice(0, 128),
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

    await fsMod.setDoc(fsMod.doc(this.db, PACKETS_COLLECTION, payload.id), payload);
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

  _fmtErr(action, err) {
    if (err?.code === "permission-denied") {
      return `PERMISSION_DENIED on ${action} — enable Anonymous Sign-In & deploy firestore.rules`;
    }
    return `Net ${action} error: ${err?.message || err}`;
  }

  async disconnect() {
    if (this.connected) {
      await this.publishPresence(false).catch(() => {});
    }
    this.connected = false;
    clearInterval(this._hbTimer);
    clearInterval(this._sweepTimer);
    this._unsubPeers?.();
    this._unsubPackets?.();
    this._unsubPeers = null;
    this._unsubPackets = null;
    this.peerMap.clear();
    this.onPeers([]);
    if (this._visHandler) document.removeEventListener("visibilitychange", this._visHandler);
    if (this._unloadHandler) window.removeEventListener("beforeunload", this._unloadHandler);
    this.onState("idle", "Disconnected");
  }
}
