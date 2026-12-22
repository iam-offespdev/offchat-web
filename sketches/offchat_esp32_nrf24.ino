/*
 * OffChat ESP32 Mesh Bridge — nRF24L01+ (2.4 GHz Antenna) <-> BLE NUS
 *
 * Library required (Arduino Library Manager):
 *   - "RF24" by TMRh20
 *
 * Wiring (ESP32 VSPI -> nRF24L01+ / nRF24L01+ PA+LNA):
 *   VCC  -> 3.3V ONLY (add a 10uF-100uF capacitor across VCC & GND! Never 5V.)
 *   GND  -> GND
 *   CE   -> GPIO 4
 *   CSN  -> GPIO 5
 *   SCK  -> GPIO 18
 *   MOSI -> GPIO 23
 *   MISO -> GPIO 19
 *
 * Note: nRF24L01+ has a 32-byte hardware packet limit. This sketch automatically
 * chunks every OffChat MeshPacket JSON into 28-byte frames with a 4-byte header
 * and reassembles them reliably on the receiver.
 *
 * Phone connects via:
 *   OffChat -> Connection -> Device -> BLE Module -> Scan -> "OffChat-nRF24"
 *
 * Flash this sketch onto 2+ ESP32 + nRF24L01+ boards (change NODE_ID / DEVICE_NAME per board).
 */

#include <SPI.h>
#include <RF24.h>
#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#include <BLE2902.h>

// --- Node Identity (change per board!) ---
const char* DEVICE_NAME = "OffChat-nRF24";
const char* NODE_ID     = "nrf24-node-1";
const char* NODE_NAME   = "nRF24-1";

// --- nRF24L01+ Pins & Radio Settings ---
#define RF24_CE_PIN   4
#define RF24_CSN_PIN  5
const uint8_t RF24_CHANNEL = 108;             // 2.508 GHz (above most Wi-Fi noise)
const uint8_t PIPE_ADDR[6] = "OFCHT";         // 5-byte shared mesh address

// --- OffChat BLE NUS UUIDs ---
#define SERVICE_UUID "6E400001-B5A3-F393-E0A9-E50E24DCCA9E"
#define RX_CHAR_UUID "6E400002-B5A3-F393-E0A9-E50E24DCCA9E"
#define TX_CHAR_UUID "6E400003-B5A3-F393-E0A9-E50E24DCCA9E"

// --- 32-byte RF24 Chunking ---
const size_t RF24_MAX_FRAME  = 32;
const size_t HEADER_SIZE     = 4;
const size_t CHUNK_DATA_SIZE = RF24_MAX_FRAME - HEADER_SIZE; // 28 bytes
const uint8_t MAX_CHUNKS     = 24;                           // up to 672 bytes JSON

RF24 radio(RF24_CE_PIN, RF24_CSN_PIN);
bool rf24Ready = false;

struct ReasmSlot {
  bool active;
  uint16_t msgId;
  uint8_t total;
  uint8_t count;
  uint32_t lastMs;
  bool got[MAX_CHUNKS];
  String parts[MAX_CHUNKS];
};
const int REASM_SLOTS = 3;
ReasmSlot reasmSlots[REASM_SLOTS];

// --- Dedup cache ---
const int DEDUP_SIZE = 24;
String dedupIds[DEDUP_SIZE];
int dedupIdx = 0;

// --- BLE state ---
BLECharacteristic* pTxChar = nullptr;
volatile bool bleConnected = false;
bool wasBleConnected = false;
String bleRxBuffer;
const int BLE_Q_SIZE = 6;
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
         "\",\"ttl\":5,\"type\":\"" + type + "\"}";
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

void sendOverRf24(const String& payload) {
  if (!rf24Ready) {
    Serial.println("[nRF24] Radio not initialized");
    return;
  }
  size_t totalLen = payload.length();
  if (totalLen == 0) return;
  uint8_t totalChunks = (uint8_t)((totalLen + CHUNK_DATA_SIZE - 1) / CHUNK_DATA_SIZE);
  if (totalChunks > MAX_CHUNKS) {
    Serial.printf("[nRF24] Payload too long (%u bytes > %u max), dropping\n",
                  (unsigned)totalLen, (unsigned)(MAX_CHUNKS * CHUNK_DATA_SIZE));
    return;
  }

  radio.stopListening();
  uint16_t id = txMsgId++;
  uint8_t frame[RF24_MAX_FRAME];

  for (uint8_t idx = 0; idx < totalChunks; idx++) {
    memset(frame, 0, RF24_MAX_FRAME);
    size_t offset = idx * CHUNK_DATA_SIZE;
    size_t len = (totalLen - offset < CHUNK_DATA_SIZE) ? (totalLen - offset) : CHUNK_DATA_SIZE;
    frame[0] = (uint8_t)(id & 0xFF);
    frame[1] = (uint8_t)((id >> 8) & 0xFF);
    frame[2] = idx;
    frame[3] = totalChunks;
    memcpy(frame + HEADER_SIZE, payload.c_str() + offset, len);

    bool ok = radio.write(frame, RF24_MAX_FRAME);
    if (!ok) {
      // Broadcast-style link may not have a single ACK responder; still continue
      delay(4);
    } else {
      delay(2);
    }
  }
  radio.startListening();
}

String processRf24Chunk(const uint8_t* frame, uint8_t len) {
  if (len <= HEADER_SIZE) return "";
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
    for (uint8_t i = HEADER_SIZE; i < len; i++) {
      if (frame[i] == 0) break; // strip trailing padding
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
      } else if (c != '\r' && bleRxBuffer.length() < (MAX_CHUNKS * CHUNK_DATA_SIZE)) {
        bleRxBuffer += c;
      }
    }
  }
};

void setupRf24() {
  SPI.begin(18, 19, 23, RF24_CSN_PIN); // SCK, MISO, MOSI, SS
  if (!radio.begin()) {
    Serial.println("[ERROR] nRF24L01+ not detected! Check 3.3V power, capacitor, and SPI wiring.");
    rf24Ready = false;
    return;
  }
  radio.setChannel(RF24_CHANNEL);
  radio.setDataRate(RF24_250KBPS);     // Best range
  radio.setPALevel(RF24_PA_LOW);       // Stable with ESP32 3.3V (use HIGH only with external 3.3V reg)
  radio.setAutoAck(false);             // Broadcast mesh mode (prevents multi-node ACK collisions)
  radio.setPayloadSize(RF24_MAX_FRAME);
  radio.setCRCLength(RF24_CRC_16);
  radio.openWritingPipe(PIPE_ADDR);
  radio.openReadingPipe(1, PIPE_ADDR);
  radio.startListening();
  rf24Ready = true;
  Serial.printf("[nRF24] Ready | CH=%u | 250kbps | Broadcast addr=OFCHT\n", RF24_CHANNEL);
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
  Serial.println("\n=== OffChat ESP32 nRF24L01+ <-> BLE Bridge ===");
  setupRf24();
  setupBle();
}

void loop() {
  // 1) Phone (BLE) -> nRF24L01+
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
      Serial.printf("[BLE->nRF24] %s\n", pkt.c_str());
      sendOverRf24(pkt);
    }
  }

  // 2) nRF24L01+ -> Phone (BLE) + Serial
  while (rf24Ready && radio.available()) {
    uint8_t buf[RF24_MAX_FRAME];
    radio.read(buf, RF24_MAX_FRAME);
    String full = processRf24Chunk(buf, RF24_MAX_FRAME);
    if (full.length() == 0) continue;

    String id = extractJsonString(full, "id");
    if (markSeen(id)) {
      Serial.printf("[nRF24->BLE] %s\n", full.c_str());
      sendToBle(full);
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
      sendOverRf24(pkt);
      sendToBle(pkt);
      Serial.printf("[YOU] %s\n", msg.c_str());
    }
  }

  delay(2);
}
