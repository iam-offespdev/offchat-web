<div align="center">

# OffChat

**Hybrid Offline Mesh, Hardware Bridge &amp; Encrypted Net Messenger**

*No Phone Number · No Sign-Up · X25519 End-to-End Encrypted · ESP32 Ready*

![Platform](https://img.shields.io/badge/Web-PWA%20%2B%20ES%20Modules-0B6E4F)
![Android](https://img.shields.io/badge/Android-Signed%20APK%20(22%20MB)-3DDC84?logo=android&logoColor=white)
![Crypto](https://img.shields.io/badge/E2EE-X25519%20%2B%20AES--256--GCM-111310)
![Hardware](https://img.shields.io/badge/ESP32-BLE%20%7C%20ESP--NOW%20%7C%20nRF24%20%7C%20LoRa-E7352C?logo=espressif&logoColor=white)
![Themes](https://img.shields.io/badge/Themes-Paper%20Light%20%2B%207%20CRT-474D46)

[![Download Android APK](https://img.shields.io/badge/Download%20Android%20APK-v1.6%20(22%20MB)-111310?style=for-the-badge&logo=android&logoColor=white)](https://github.com/iam-offespdev/offchat-web/raw/main/downloads/offchat-v1.5-release.apk)
[![Scan QR](https://img.shields.io/badge/QR%20Install-Phone%20Ready-0B6E4F?style=for-the-badge)](./downloads/offchat-apk-qr.png)

<br>

<img src="./assets/preview.png" alt="OffChat Web Paper Light UI" width="880" />

</div>

---

## Why OffChat?

| Capability | Standard Chat Apps | **OffChat** |
| --- | --- | --- |
| **Account / Phone Number** | Mandatory | **None — instant local identity** |
| **Works Without Internet** | Stops immediately | **Yes — BLE, Wi-Fi TCP, ESP-NOW, nRF24, LoRa & Tab Mesh** |
| **Global `Net` Mode** | Proprietary servers | **Zero-config MQTT WSS + custom rooms (no API key)** |
| **Direct Message Security** | Platform-managed keys | **X25519 + HKDF-SHA256 + AES-256-GCM + Safety Number** |
| **Image Sharing** | Cloud storage | **Client-side compressed JPEG + zoom lightbox** |
| **ESP32 Hardware Ecosystem** | Not supported | **5 ready `.ino` sketches + Web Serial / Web Bluetooth** |
| **UI Themes** | Fixed light/dark | **Paper Light (default) + 7 classic CRT phosphor themes** |

---

## Key Features

### Messaging &amp; Encryption
- **Zero-Config Global `Net` Mode:** Connects over public MQTT WSS brokers (`broker.emqx.io` / `broker.hivemq.com`) with **no account or API key** — supports custom rooms, 20 s presence heartbeats, stale peer sweeping (`65 s`), and MQTT Last Will (LWT) offline signals.
- **Byte-Compatible E2EE:** `X25519` key exchange + `HKDF-SHA256` (`OffChat-X25519-Salt-v1` / `OffChat-AES256GCM-Session`) + `AES-256-GCM` (12-byte IV, 128-bit tag) with **24-hex Safety Number &amp; SHA-256 fingerprint verification**.
- **Image Sharing:** Full photo send/receive on **Android** (`PickVisualMedia` + `ImageCodec`) and **Web** (client-side JPEG compression + click-to-zoom lightbox).
- **Offline Outbox Queue:** Messages sent while disconnected stay queued locally and auto-flush on reconnect.
- **Cross-Tab Local Mesh:** Open two browser tabs to test zero-setup instant mesh messaging via `BroadcastChannel`.

### Hardware &amp; Radio Links (`LINK_CTL`)
- **Web Bluetooth (BLE NUS):** Direct pairing with ESP32 Nordic UART sketches (`6E400001-B5A3-F393-E0A9-E50E24DCCA9E`).
- **Web Serial (`115200 baud`):** USB ESP32 bridge supporting structured JSON packets and plain-text telemetry lines.
- **Live RF Radar Scope:** Canvas-based peer radar with clickable blips, online node list, and remembered offline peers.
- **5 Bundled ESP32 `.ino` Sketches** (view, copy &amp; download right inside the web app):

| Sketch | Link / Radio | Key Specs |
| --- | --- | --- |
| [`offchat_esp32_wifi_tcp.ino`](./sketches/offchat_esp32_wifi_tcp.ino) | Wi-Fi TCP | SoftAP `OffChat-ESP32` · TCP port `8888` |
| [`offchat_esp32_ble_nus.ino`](./sketches/offchat_esp32_ble_nus.ino) | BLE NUS | Nordic UART Service · Arduino Core 2.x / 3.x |
| [`offchat_esp32_espnow.ino`](./sketches/offchat_esp32_espnow.ino) | ESP-NOW | Channel `1` · 240 B chunking &harr; BLE |
| [`offchat_esp32_nrf24.ino`](./sketches/offchat_esp32_nrf24.ino) | nRF24L01+ | Channel `108` · 250 kbps · 28 B chunking |
| [`offchat_esp32_lora_sx1278.ino`](./sketches/offchat_esp32_lora_sx1278.ino) | LoRa SX1278 | `433 MHz` · SF7 · BW `125 kHz` |

### Display Themes (8 Total)
- **Default:** **`LGT` — Paper Light** *(warm cream paper, subtle graph-paper grid, emerald &amp; jet-black accents)*
- **Classic CRT Phosphor:** `GRN` (P1 · 1979) · `AMB` (P3 · 1982) · `CYN` (CGA · 1981) · `WHT` (P4 · 1975) · `BLU` (PET · 1977) · `RED` (WOPR · 1983) · `IBM` (5151 · 1981)

---

## Android Companion App

Download the **signed release APK (`22 MB`)**:

- **Direct Download:** [`downloads/offchat-v1.5-release.apk`](./downloads/offchat-v1.5-release.apk) *(built from latest v1.6 source)*
- **QR Code:** Scan [`downloads/offchat-apk-qr.png`](./downloads/offchat-apk-qr.png) directly from your phone
- **Includes:** Photo/image sending &amp; receiving, ESP32 custom hardware (`Wi-Fi TCP` &amp; `BLE Module`), `Paper Light` default theme + all 7 dark phosphor themes, and seamless upgrade signature (`v2` signed).

---

## Run Locally

```bash
python3 -m http.server 8081 --bind 127.0.0.1
```

Open **`http://127.0.0.1:8081`** in desktop **Google Chrome** or **Microsoft Edge**.
> *Note:* Web Bluetooth and Web Serial require **`localhost`** or **`HTTPS`**. For raw Wi-Fi TCP sockets (`192.168.4.1:8888`) or Nearby peer discovery, use the Android app.

---

## Repository Structure

```text
offchat-web/
├── index.html                        # 6-tab shell (Chat, Nodes, LINK_CTL, Sketches, APK, Contact)
├── manifest.json & sw.js             # Offline-capable PWA shell (v1.9)
├── assets/
│   ├── icon.svg                      # App icon
│   └── preview.png                   # Paper Light UI screenshot
├── src/
│   ├── app.js                        # UI controller, radar, threads, BLE/USB/Tab Mesh
│   ├── crypto.js                     # WebCrypto X25519 + HKDF-SHA256 + AES-256-GCM
│   ├── net.js                        # Zero-config MQTT WSS transport & custom rooms
│   ├── flasher.js                    # Web Serial ESP32 flasher helper
│   └── styles.css                    # Paper Light + 7 CRT phosphor themes
├── sketches/                         # 5 ready-to-flash Arduino ESP32 .ino bridges
└── downloads/
    ├── offchat-v1.5-release.apk      # Signed Android APK (22 MB, v1.6 w/ image send + ESP32)
    └── offchat-apk-qr.png            # Phone download QR code
```

---

## Author &amp; Contact

**Created by Abhishek**

- **Email:** [iam.abhishekkumar.dev@gmail.com](mailto:iam.abhishekkumar.dev@gmail.com)
- **Instagram:** [@anand.anku](https://instagram.com/anand.anku)
