/*
 * OffChat ESP32 Mesh Bridge — ESP-NOW <-> BLE NUS
 *
 * Phone connects to ESP32 via BLE Nordic UART Service (NUS):
 *   OffChat -> Connection -> Device -> BLE Module -> Scan -> "OffChat-ESP-NOW"
 * ESP32 forwards every MeshPacket JSON over ESP-NOW broadcast (no router needed!).
 *
 * No extra libraries required (built-in ESP32 WiFi, esp_now, BLEDevice).
 * Arduino IDE setting: Tools -> Partition Scheme -> "Huge APP (3MB No OTA/1MB SPIFFS)"
 * (Needed on 4MB ESP32 because Wi-Fi/ESP-NOW + BLE together exceed default 1.2MB app slot.)
 *
 * Compatible with both ESP32 Arduino Core 2.x and 3.x.
 *
 * Flash this same sketch onto 2+ ESP32 boards (give each a unique NODE_ID & DEVICE_NAME).
 */

#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#include <BLE2902.h>

// --- Node Identity (change per board!) ---
const char* DEVICE_NAME = "OffChat-ESP-NOW";
const char* NODE_ID     = "espnow-node-1";
const char* NODE_NAME   = "ESP-NOW-1";
const uint8_t ESPNOW_CHANNEL = 1;

// --- OffChat BLE NUS UUIDs ---
#define SERVICE_UUID "6E400001-B5A3-F393-E0A9-E50E24DCCA9E"
#define RX_CHAR_UUID "6E400002-B5A3-F393-E0A9-E50E24DCCA9E"
#define TX_CHAR_UUID "6E400003-B5A3-F393-E0A9-E50E24DCCA9E"

// --- ESP-NOW Chunking (max 250B per frame) ---
const size_t HEADER_SIZE     = 4;
const size_t CHUNK_DATA_SIZE = 240;
const uint8_t MAX_CHUNKS     = 8;
const uint8_t BROADCAST_MAC[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};

struct RawFrame {
  uint16_t len;
  uint8_t data[250];
};

const int RADIO_Q_SIZE = 12;
RawFrame radioQueue[RADIO_Q_SIZE];
volatile int radioHead = 0;
volatile int radioTail = 0;

struct ReasmSlot {
  bool active;
  uint16_t msgId;
  uint8_t total;
  uint8_t count;
  uint32_t lastMs;
  bool got[MAX_CHUNKS];
  String parts[MAX_CHUNKS];
};
const int REASM_SLOTS = 4;
ReasmSlot reasmSlots[REASM_SLOTS];

// --- Dedup cache for multi-hop safety ---
const int DEDUP_SIZE = 32;
String dedupIds[DEDUP_SIZE];
int dedupIdx = 0;

// --- BLE state ---
BLECharacteristic* pTxChar = nullptr;
volatile bool bleConnected = false;
bool wasBleConnected = false;
String bleRxBuffer;
const int BLE_Q_SIZE = 8;
String bleLineQueue[BLE_Q_SIZE];
volatile int bleHead = 0;
volatile int bleTail = 0;

uint16_t txMsgId = 1;
uint32_t localMsgSeq = 0;

// --- Helpers ---
bool markSeen(const String& id) {
  if (id.length() == 0) return true;
  for (int i = 0; i < DEDUP_SIZE; i++) {
    if (dedupIds[i] == id) return false;
  }
  dedupIds[dedupIdx] = id;
  dedupIdx = (dedupIdx + 1) % DEDUP_SIZE;
  return true;
}

String jsonEscape(const String& s) {
  String out;
  out.reserve(s.length() + 8);
  for (size_t i = 0; i < s.length(); i++) {
    char c = s[i];
    if (c == '\\') out += "\\\\";
    else if (c == '"') out += "\\\"";
    else if (c == '\n') out += "\\n";
    else if (c == '\r') out += "\\r";
    else out += c;
  }
  return out;
}

String extractJsonString(const String& json, const char* key) {
  String pattern = String("\"") + key + "\":\"";
  int start = json.indexOf(pattern);
  if (start < 0) return "";
  start += pattern.length();
  String val;
  for (int i = start; i < (int)json.length(); i++) {
    char c = json[i];
    if (c == '\\' && i + 1 < (int)json.length()) {
      char next = json[++i];
      if (next == 'n') val += '\n';
      else if (next == 'r') val += '\r';
      else val += next;
    } else if (c == '"') {
      break;
    } else {
      val += c;
    }
  }
  return val;
}

String makePacketJson(const String& type, const String& receiverId, const String& text) {
  localMsgSeq++;
  String id = String(NODE_ID) + "-" + String(millis()) + "-" + String(localMsgSeq);
  return "{\"id\":\"" + id +
         "\",\"senderId\":\"" + NODE_ID +
         "\",\"senderName\":\"" + NODE_NAME +
         "\",\"receiverId\":\"" + jsonEscape(receiverId) +
         "\",\"text\":\"" + jsonEscape(text) +
         "\",\"timestamp\":" + String((unsigned long)millis()) +
         ",\"ttl\":5,\"hopCount\":0,\"type\":\"" + type +
         "\",\"isEncrypted\":false}";
}

// --- BLE TX ---
void sendToBle(const String& lineNoNewline) {
  if (!bleConnected || pTxChar == nullptr) return;
  String line = lineNoNewline + "\n";
  const size_t chunkSize = 20;
  size_t total = line.length();
  size_t offset = 0;
  while (offset < total) {
    size_t len = (total - offset < chunkSize) ? (total - offset) : chunkSize;
    pTxChar->setValue((uint8_t*)(line.c_str() + offset), len);
    pTxChar->notify();
    offset += len;
    delay(15);
  }
}

// --- ESP-NOW TX (chunked) ---
void sendOverEspNow(const String& payload) {
  size_t totalLen = payload.length();
  if (totalLen == 0) return;
  uint8_t totalChunks = (uint8_t)((totalLen + CHUNK_DATA_SIZE - 1) / CHUNK_DATA_SIZE);
  if (totalChunks > MAX_CHUNKS) {
    Serial.println("[ESP-NOW] Payload too large, dropping");
    return;
  }
  uint16_t id = txMsgId++;
  uint8_t frame[HEADER_SIZE + CHUNK_DATA_SIZE];

  for (uint8_t idx = 0; idx < totalChunks; idx++) {
    size_t offset = idx * CHUNK_DATA_SIZE;
    size_t len = (totalLen - offset < CHUNK_DATA_SIZE) ? (totalLen - offset) : CHUNK_DATA_SIZE;
    frame[0] = (uint8_t)(id & 0xFF);
    frame[1] = (uint8_t)((id >> 8) & 0xFF);
    frame[2] = idx;
    frame[3] = totalChunks;
    memcpy(frame + HEADER_SIZE, payload.c_str() + offset, len);
    esp_now_send(BROADCAST_MAC, frame, HEADER_SIZE + len);
    delay(6);
  }
}

// --- ESP-NOW RX callback (Core 2.x & 3.x safe) ---
void enqueueRadioFrame(const uint8_t* data, int len) {
  if (len <= (int)HEADER_SIZE || len > 250) return;
  int next = (radioHead + 1) % RADIO_Q_SIZE;
  if (next == radioTail) return; // queue full
  radioQueue[radioHead].len = (uint16_t)len;
  memcpy(radioQueue[radioHead].data, data, len);
  radioHead = next;
}

#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
void onEspNowRecv(const esp_now_recv_info_t* info, const uint8_t* data, int len) {
  (void)info;
  enqueueRadioFrame(data, len);
}
#else
void onEspNowRecv(const uint8_t* mac, const uint8_t* data, int len) {
  (void)mac;
  enqueueRadioFrame(data, len);
}
#endif

// --- Chunk reassembly ---
String processRadioChunk(const uint8_t* frame, uint16_t len) {
  uint16_t msgId = (uint16_t)frame[0] | ((uint16_t)frame[1] << 8);
  uint8_t idx = frame[2];
  uint8_t total = frame[3];
  if (total == 0 || total > MAX_CHUNKS || idx >= total) return "";

  uint32_t now = millis();
  int slotIdx = -1;
  int freeIdx = -1;
  for (int i = 0; i < REASM_SLOTS; i++) {
    if (reasmSlots[i].active && (now - reasmSlots[i].lastMs > 5000)) {
      reasmSlots[i].active = false;
    }
    if (reasmSlots[i].active && reasmSlots[i].msgId == msgId && reasmSlots[i].total == total) {
      slotIdx = i;
      break;
    }
    if (!reasmSlots[i].active && freeIdx < 0) freeIdx = i;
  }

  if (slotIdx < 0) {
    slotIdx = (freeIdx >= 0) ? freeIdx : 0;
    reasmSlots[slotIdx].active = true;
    reasmSlots[slotIdx].msgId = msgId;
    reasmSlots[slotIdx].total = total;
    reasmSlots[slotIdx].count = 0;
    for (int j = 0; j < MAX_CHUNKS; j++) {
      reasmSlots[slotIdx].got[j] = false;
      reasmSlots[slotIdx].parts[j] = "";
    }
  }

  ReasmSlot& slot = reasmSlots[slotIdx];
  slot.lastMs = now;
  if (!slot.got[idx]) {
    String part;
    part.reserve(len - HEADER_SIZE);
    for (uint16_t i = HEADER_SIZE; i < len; i++) {
      part += (char)frame[i];
    }
    slot.parts[idx] = part;
    slot.got[idx] = true;
    slot.count++;
  }

  if (slot.count == slot.total) {
    String full;
    for (uint8_t i = 0; i < slot.total; i++) full += slot.parts[i];
    slot.active = false;
    return full;
  }
  return "";
}

// --- BLE callbacks ---
class BleServerCb : public BLEServerCallbacks {
  void onConnect(BLEServer* s) override {
    (void)s;
    bleConnected = true;
    Serial.println("[BLE] OffChat connected");
  }
  void onDisconnect(BLEServer* s) override {
    (void)s;
    bleConnected = false;
    Serial.println("[BLE] OffChat disconnected");
  }
};

class BleRxCb : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic* ch) override {
    uint8_t* data = ch->getData();
    size_t len = ch->getLength();
    if (!data || len == 0) return;
    for (size_t i = 0; i < len; i++) {
      char c = (char)data[i];
      if (c == '\n') {
        int next = (bleHead + 1) % BLE_Q_SIZE;
        if (next != bleTail) {
          bleLineQueue[bleHead] = bleRxBuffer;
          bleHead = next;
        }
        bleRxBuffer = "";
      } else if (c != '\r' && bleRxBuffer.length() < 1800) {
        bleRxBuffer += c;
      }
    }
  }
};

void setupEspNow() {
  WiFi.mode(WIFI_STA);
  WiFi.disconnect();
  esp_wifi_set_channel(ESPNOW_CHANNEL, WIFI_SECOND_CHAN_NONE);

  if (esp_now_init() != ESP_OK) {
    Serial.println("[ERROR] esp_now_init failed");
    return;
  }
  esp_now_register_recv_cb(onEspNowRecv);

  esp_now_peer_info_t peerInfo = {};
  memcpy(peerInfo.peer_addr, BROADCAST_MAC, 6);
  peerInfo.channel = ESPNOW_CHANNEL;
  peerInfo.encrypt = false;
  if (!esp_now_is_peer_exist(BROADCAST_MAC)) {
    esp_now_add_peer(&peerInfo);
  }
  Serial.printf("[ESP-NOW] Ready on channel %u | MAC: %s\n", ESPNOW_CHANNEL, WiFi.macAddress().c_str());
}

void setupBle() {
  BLEDevice::init(DEVICE_NAME);
  BLEDevice::setMTU(247);

  BLEServer* server = BLEDevice::createServer();
  server->setCallbacks(new BleServerCb());

  BLEService* service = server->createService(SERVICE_UUID);
  pTxChar = service->createCharacteristic(TX_CHAR_UUID, BLECharacteristic::PROPERTY_NOTIFY);
  pTxChar->addDescriptor(new BLE2902());

  BLECharacteristic* rxChar = service->createCharacteristic(
    RX_CHAR_UUID,
    BLECharacteristic::PROPERTY_WRITE | BLECharacteristic::PROPERTY_WRITE_NR
  );
  rxChar->setCallbacks(new BleRxCb());

  service->start();

  BLEAdvertising* adv = BLEDevice::getAdvertising();
  adv->addServiceUUID(SERVICE_UUID);
  adv->setScanResponse(true);
  BLEDevice::startAdvertising();
  Serial.printf("[BLE] Advertising as %s\n", DEVICE_NAME);
}

void setup() {
  Serial.begin(115200);
  delay(300);
  Serial.println("\n=== OffChat ESP32 ESP-NOW <-> BLE Bridge ===");
  setupEspNow();
  setupBle();
}

void loop() {
  // 1) Forward incoming Phone (BLE) lines -> ESP-NOW
  while (bleTail != bleHead) {
    String line = bleLineQueue[bleTail];
    bleTail = (bleTail + 1) % BLE_Q_SIZE;
    line.trim();
    if (line.length() == 0) continue;

    String pkt = line.startsWith("{") ? line : makePacketJson("DATA", "*", line);
    String id = extractJsonString(pkt, "id");
    String type = extractJsonString(pkt, "type");
    if (type == "HELLO") {
      sendToBle(makePacketJson("HELLO", "*", "HELLO"));
    }
    if (markSeen(id)) {
      Serial.printf("[BLE->ESPNOW] %s\n", pkt.c_str());
      sendOverEspNow(pkt);
    }
  }

  // 2) Forward incoming ESP-NOW frames -> Phone (BLE) + Serial
  while (radioTail != radioHead) {
    RawFrame rf = radioQueue[radioTail];
    radioTail = (radioTail + 1) % RADIO_Q_SIZE;
    String full = processRadioChunk(rf.data, rf.len);
    if (full.length() == 0) continue;

    String id = extractJsonString(full, "id");
    if (markSeen(id)) {
      Serial.printf("[ESPNOW->BLE] %s\n", full.c_str());
      sendToBle(full);
    }
  }

  // 3) BLE connect / advertise lifecycle
  if (!bleConnected && wasBleConnected) {
    delay(400);
    BLEDevice::startAdvertising();
    Serial.println("[BLE] Advertising restarted");
    wasBleConnected = false;
  }
  if (bleConnected && !wasBleConnected) {
    wasBleConnected = true;
    delay(500);
    sendToBle(makePacketJson("HELLO", "*", "HELLO"));
  }

  // 4) Serial Monitor test input (broadcasts to both ESP-NOW and BLE)
  if (Serial.available()) {
    String msg = Serial.readStringUntil('\n');
    msg.trim();
    if (msg.length() > 0) {
      String pkt = makePacketJson("DATA", "*", msg);
      markSeen(extractJsonString(pkt, "id"));
      sendOverEspNow(pkt);
      sendToBle(pkt);
      Serial.printf("[YOU] %s\n", msg.c_str());
    }
  }

  delay(5);
}
