/*
 * OffChat ESP32 Long-Range Mesh Bridge — LoRa SX1278 (433 MHz) <-> BLE NUS
 *
 * Library required (Arduino Library Manager):
 *   - "LoRa" by Sandeep Mistry
 *
 * Wiring (ESP32 VSPI -> SX1278 / Ra-02):
 *   VCC  -> 3.3V ONLY (never 5V!)
 *   GND  -> GND
 *   NSS  -> GPIO 5
 *   RST  -> GPIO 14
 *   DIO0 -> GPIO 2
 *   SCK  -> GPIO 18
 *   MISO -> GPIO 19
 *   MOSI -> GPIO 23
 *
 * IMPORTANT: Always connect the 433 MHz antenna BEFORE powering on / transmitting
 * to avoid damaging the SX1278 PA! Follow local ISM band power/frequency regulations.
 * (Use 868E6 or 915E6 ONLY if you have an SX1276 board rated for that band.)
 *
 * Phone connects via:
 *   OffChat -> Connection -> Device -> BLE Module -> Scan -> "OffChat-LoRa"
 *
 * Flash onto 2+ ESP32 + SX1278 boards (change NODE_ID & DEVICE_NAME per board).
 */

#include <SPI.h>
#include <LoRa.h>
#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#include <BLE2902.h>

// --- Node Identity (change per board!) ---
const char* DEVICE_NAME = "OffChat-LoRa";
const char* NODE_ID     = "lora-node-1";
const char* NODE_NAME   = "LoRa-1";

// --- SX1278 Pins & Radio Settings ---
#define LORA_SS   5
#define LORA_RST  14
#define LORA_DIO0 2

const long LORA_FREQ      = 433E6;  // SX1278 = 433 MHz
const int  LORA_SF        = 7;      // 7 = fastest, 10..12 = longer range / slower
const long LORA_BW        = 125E3;  // 125 kHz bandwidth
const int  LORA_TX_POWER  = 17;     // dBm (SX1278 supports up to 17 dBm reliably)
const int  LORA_SYNC_WORD = 0xF3;   // Shared OffChat network sync word

// --- OffChat BLE NUS UUIDs ---
#define SERVICE_UUID "6E400001-B5A3-F393-E0A9-E50E24DCCA9E"
#define RX_CHAR_UUID "6E400002-B5A3-F393-E0A9-E50E24DCCA9E"
#define TX_CHAR_UUID "6E400003-B5A3-F393-E0A9-E50E24DCCA9E"

// --- LoRa Chunking (SX1278 FIFO max = 255B) ---
const size_t HEADER_SIZE     = 4;
const size_t CHUNK_DATA_SIZE = 220;
const uint8_t MAX_CHUNKS     = 8; // up to 1760 bytes

bool loraReady = false;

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

// --- Dedup cache ---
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

void sendOverLoRa(const String& payload) {
  if (!loraReady) {
    Serial.println("[LoRa] Radio not initialized");
    return;
  }
  size_t totalLen = payload.length();
  if (totalLen == 0) return;
  uint8_t totalChunks = (uint8_t)((totalLen + CHUNK_DATA_SIZE - 1) / CHUNK_DATA_SIZE);
  if (totalChunks > MAX_CHUNKS) {
    Serial.println("[LoRa] Payload too large, dropping");
    return;
  }

  uint16_t id = txMsgId++;
  for (uint8_t idx = 0; idx < totalChunks; idx++) {
    size_t offset = idx * CHUNK_DATA_SIZE;
    size_t len = (totalLen - offset < CHUNK_DATA_SIZE) ? (totalLen - offset) : CHUNK_DATA_SIZE;
    LoRa.beginPacket();
    LoRa.write((uint8_t)(id & 0xFF));
    LoRa.write((uint8_t)((id >> 8) & 0xFF));
    LoRa.write(idx);
    LoRa.write(totalChunks);
    LoRa.write((const uint8_t*)(payload.c_str() + offset), len);
    LoRa.endPacket(); // blocking TX
    delay(25);
  }
  LoRa.receive(); // back to RX mode
}

String processLoRaChunk(const uint8_t* frame, int len) {
  if (len <= (int)HEADER_SIZE) return "";
  uint16_t msgId = (uint16_t)frame[0] | ((uint16_t)frame[1] << 8);
  uint8_t idx = frame[2];
  uint8_t total = frame[3];
  if (total == 0 || total > MAX_CHUNKS || idx >= total) return "";

  uint32_t now = millis();
  int slotIdx = -1;
  int freeIdx = -1;
  for (int i = 0; i < REASM_SLOTS; i++) {
    if (reasmSlots[i].active && (now - reasmSlots[i].lastMs > 10000)) {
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
    for (int i = HEADER_SIZE; i < len; i++) {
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
      } else if (c != '\r' && bleRxBuffer.length() < 1700) {
        bleRxBuffer += c;
      }
    }
  }
};

void setupLoRa() {
  SPI.begin(18, 19, 23, LORA_SS); // SCK, MISO, MOSI, SS
  LoRa.setPins(LORA_SS, LORA_RST, LORA_DIO0);

  if (!LoRa.begin(LORA_FREQ)) {
    Serial.println("[ERROR] SX1278 LoRa init failed! Check 3.3V, antenna, and SPI wiring.");
    loraReady = false;
    return;
  }
  LoRa.setSpreadingFactor(LORA_SF);
  LoRa.setSignalBandwidth(LORA_BW);
  LoRa.setTxPower(LORA_TX_POWER);
  LoRa.setSyncWord(LORA_SYNC_WORD);
  LoRa.enableCrc();
  LoRa.receive();
  loraReady = true;
  Serial.printf("[LoRa] Ready | %.1f MHz | SF%d | BW %.0fkHz | Sync 0x%02X\n",
                LORA_FREQ / 1e6, LORA_SF, LORA_BW / 1e3, LORA_SYNC_WORD);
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
  Serial.println("\n=== OffChat ESP32 LoRa SX1278 <-> BLE Bridge ===");
  setupLoRa();
  setupBle();
}

void loop() {
  // 1) Phone (BLE) -> LoRa SX1278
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
      Serial.printf("[BLE->LoRa] %s\n", pkt.c_str());
      sendOverLoRa(pkt);
    }
  }

  // 2) LoRa SX1278 -> Phone (BLE) + Serial
  if (loraReady) {
    int packetSize = LoRa.parsePacket();
    if (packetSize > 0 && packetSize <= 255) {
      uint8_t buf[255];
      int n = 0;
      while (LoRa.available() && n < 255) {
        buf[n++] = (uint8_t)LoRa.read();
      }
      int rssi = LoRa.packetRssi();
      float snr = LoRa.packetSnr();
      String full = processLoRaChunk(buf, n);
      if (full.length() > 0) {
        String id = extractJsonString(full, "id");
        if (markSeen(id)) {
          Serial.printf("[LoRa->BLE] (RSSI %d dBm, SNR %.1f) %s\n", rssi, snr, full.c_str());
          sendToBle(full);
        }
      }
    }
  }

  // 3) BLE advertise lifecycle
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

  // 4) Serial Monitor test input
  if (Serial.available()) {
    String msg = Serial.readStringUntil('\n');
    msg.trim();
    if (msg.length() > 0) {
      String pkt = makePacketJson("DATA", "*", msg);
      markSeen(extractJsonString(pkt, "id"));
      sendOverLoRa(pkt);
      sendToBle(pkt);
      Serial.printf("[YOU] %s\n", msg.c_str());
    }
  }

  delay(5);
}
