# OffChat Web v1.5 — Hybrid Offline Mesh, Hardware & Net Messenger

**Created by Abhishek** · 7 CRT Phosphor Themes · Zero Scanlines

OffChat Web is the browser companion for the **OffChat** native Android messenger. It works seamlessly with **OffChat Android phones over Internet (`Net` mode with X25519 E2EE)**, **ESP32 hardware bridges (BLE NUS & USB Serial)**, and **instant cross-tab local mesh (`BroadcastChannel`)**.

---

## Features

- **Real `Net` Mode (Firebase Anonymous Auth + Cloud Firestore)**
  - Connects directly to the same `assistant-38217` Firestore database as the Android OffChat app (`offchat_peers` & `offchat_packets`).
  - Foreground 20 s heartbeat, `lastSeen = 1` offline sentinel on tab hide/close, and 10 s stale peer sweeper (`65 s` timeout).
- **Real X25519 + HKDF-SHA256 + AES-256-GCM E2E Encryption**
  - Byte-for-byte compatible with Android `X25519CryptoEngine.kt` (`OffChat-X25519-Salt-v1`, `OffChat-AES256GCM-Session`, 12-byte IV, 128-bit GCM tag).
  - Automatic direct message encryption + **24-hex Safety Number & SHA-256 Fingerprint verification modal**.
- **Conversations & Image Sharing**
  - `* Broadcast` + individual DM threads with unread badges and online status dots.
  - Client-side JPEG compression (`≤720 px` max dimension, Base64 safe under Firestore's limit) + full-screen click-to-zoom lightbox.
- **RF Radar Scope & Nodes Directory**
  - Live phosphor radar scope (`<canvas>`, zero scanlines) with clickable peer blips.
  - Online nodes list + locally remembered **Previously Seen** offline peers (`localStorage`).
- **Hardware Links (`LINK_CTL`)**
  - **Web Bluetooth (BLE NUS):** Direct pairing with ESP32 Nordic UART sketches (`6E400001-B5A3-F393-E0A9-E50E24DCCA9E`).
  - **Web Serial (115200 baud):** USB ESP32 bridge supporting `MeshPacket` JSON and plain-text lines (e.g. `TEMP=29C`).
  - **Cross-Tab Mesh:** Open 2 browser tabs for instant zero-setup local mesh testing.
  - **Offline Outbox Queue:** Messages sent while disconnected stay queued in `localStorage` and auto-flush on reconnect.
- **5 Bundled ESP32 `.ino` Sketches (`sketches/`)**
  - In-browser **View, Copy & Download `.ino`** for `wifi_tcp`, `ble_nus`, `espnow`, `nrf24`, and `lora_sx1278`, plus **nRF24L01+** & **LoRa SX1278 (433 MHz)** VSPI wiring tables.
- **Signed Android APK Download (`downloads/offchat-v1.5-release.apk`)**
  - Direct download of OffChat v1.5 (`22 MB`, Android 8.0+, v2/v3 signed).
- **7 Live CRT Phosphor Themes** *(no scanlines, persisted in `localStorage`)*
  - `GRN` (P1 · 1979), `AMB` (P3 · 1982), `CYN` (CGA · 1981), `WHT` (P4 · 1975), `BLU` (PET · 1977), `RED` (WOPR · 1983), `IBM 5151` (1981).

---

## Run Locally

```bash
python3 -m http.server 8081
```
Open **`http://localhost:8081`** in desktop **Google Chrome** or **Microsoft Edge** (Web Bluetooth and Web Serial require `localhost` or `HTTPS`).

> *Browser platform note:* Browsers cannot open raw Wi-Fi TCP sockets (`192.168.4.1:8888`) or Google Nearby `P2P_CLUSTER` — use the Android app for those links.

---

## Project Structure

```text
offchat-web/
├── index.html                        # 6-tab CRT shell (Chat, Nodes, LINK_CTL, Sketches, APK, Contact)
├── src/
│   ├── app.js                        # UI controller, Radar, Threads, BLE/USB/Mesh transports
│   ├── crypto.js                     # WebCrypto X25519 + HKDF-SHA256 + AES-256-GCM engine
│   ├── net.js                        # Firebase Auth + Firestore transport (assistant-38217)
│   └── styles.css                    # 7 phosphor themes (zero scanlines)
├── sketches/                         # 5 Arduino ESP32 .ino bridges
└── downloads/
    └── offchat-v1.5-release.apk      # Signed OffChat v1.5 Android APK (22 MB)
```

---

## Author & Contact

**Created by Abhishek**

- **Gmail:** [iam.abhishekkumar.dev@gmail.com](mailto:iam.abhishekkumar.dev@gmail.com)
- **WhatsApp:** [+91 6205279858](https://wa.me/916205279858)
- **Instagram:** [@anand.anku](https://instagram.com/anand.anku)
