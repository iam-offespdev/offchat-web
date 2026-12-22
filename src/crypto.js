// OffChat Web E2E Crypto — 100% wire-compatible with Android X25519CryptoEngine.kt
// X25519 ECDH (SPKI / PKCS8) + HKDF-SHA256 + AES-256-GCM (12-byte IV, 128-bit tag)

const HKDF_SALT = new TextEncoder().encode("OffChat-X25519-Salt-v1");
const HKDF_INFO = new TextEncoder().encode("OffChat-AES256GCM-Session");
const STORAGE_KEY = "offchat_web_x25519_v1";

function toB64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin);
}

function fromB64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export class OffChatCrypto {
  constructor() {
    this.supported = false;
    this.privateKey = null;
    this.publicKeyB64 = "";
    this.fingerprint = "UNAVAILABLE";
    this._aesCache = new Map();
  }

  async init() {
    if (!globalThis.crypto?.subtle) return false;
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      if (saved?.pkcs8 && saved?.spki) {
        const priv = await crypto.subtle.importKey(
          "pkcs8",
          fromB64(saved.pkcs8),
          { name: "X25519" },
          false,
          ["deriveBits"]
        );
        this.privateKey = priv;
        this.publicKeyB64 = saved.spki;
        this.fingerprint = await this.fingerprintB64(saved.spki);
        this.supported = true;
        return true;
      }

      const kp = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
      const spki = await crypto.subtle.exportKey("spki", kp.publicKey);
      const pkcs8 = await crypto.subtle.exportKey("pkcs8", kp.privateKey);
      const spkiB64 = toB64(spki);
      const pkcs8B64 = toB64(pkcs8);

      // Re-import private key as non-extractable for runtime use
      this.privateKey = await crypto.subtle.importKey(
        "pkcs8",
        pkcs8,
        { name: "X25519" },
        false,
        ["deriveBits"]
      );
      this.publicKeyB64 = spkiB64;
      this.fingerprint = await this.fingerprintB64(spkiB64);
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ pkcs8: pkcs8B64, spki: spkiB64 }));
      } catch (_) {}
      this.supported = true;
      return true;
    } catch (_) {
      this.supported = false;
      return false;
    }
  }

  async fingerprintB64(pubKeyB64) {
    if (!pubKeyB64 || !globalThis.crypto?.subtle) return "--";
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", fromB64(pubKeyB64)));
    return [...digest.slice(0, 8)].map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
  }

  async safetyNumber(peerPubB64) {
    if (!this.publicKeyB64 || !peerPubB64 || !globalThis.crypto?.subtle) return "KEY UNAVAILABLE";
    const ordered = [this.publicKeyB64, peerPubB64].sort().join(":");
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ordered))
    );
    const groups = [];
    for (let i = 0; i < 12; i += 2) {
      groups.push(
        digest[i].toString(16).toUpperCase().padStart(2, "0") +
        digest[i + 1].toString(16).toUpperCase().padStart(2, "0")
      );
    }
    return groups.join(" ");
  }

  async _deriveAesKey(peerPubB64) {
    if (this._aesCache.has(peerPubB64)) return this._aesCache.get(peerPubB64);
    const peerPub = await crypto.subtle.importKey(
      "spki",
      fromB64(peerPubB64),
      { name: "X25519" },
      false,
      []
    );
    const sharedBits = await crypto.subtle.deriveBits(
      { name: "X25519", public: peerPub },
      this.privateKey,
      256
    );
    // Exact HKDF-SHA256 matching X25519CryptoEngine.hkdfSha256
    const hkdfKey = await crypto.subtle.importKey("raw", sharedBits, "HKDF", false, ["deriveKey"]);
    const aesKey = await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: HKDF_SALT, info: HKDF_INFO },
      hkdfKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
    this._aesCache.set(peerPubB64, aesKey);
    return aesKey;
  }

  async encrypt(plaintext, peerPubB64) {
    if (!this.supported || !peerPubB64) return null;
    const key = await this._deriveAesKey(peerPubB64);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, tagLength: 128 },
      key,
      new TextEncoder().encode(plaintext)
    );
    return { iv: toB64(iv), ciphertext: toB64(ct) };
  }

  async decrypt(ciphertextB64, ivB64, senderPubB64) {
    if (!this.supported || !ciphertextB64 || !ivB64 || !senderPubB64) return null;
    const key = await this._deriveAesKey(senderPubB64);
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromB64(ivB64), tagLength: 128 },
      key,
      fromB64(ciphertextB64)
    );
    return new TextDecoder().decode(pt);
  }
}
