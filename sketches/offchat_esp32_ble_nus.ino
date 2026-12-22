/*
 * OffChat ESP32 Bridge — BLE Nordic UART Service (NUS)
 *
 * Compatible with OffChat Android app:
 *   Connection -> Device -> BLE Module -> Scan for ESP32 / BLE modules
 *
 * Exact UUIDs expected by CustomDeviceTransport.kt:
 *   Service : 6E400001-B5A3-F393-E0A9-E50E24DCCA9E
 *   RX (in) : 6E400002-B5A3-F393-E0A9-E50E24DCCA9E   (Phone writes -> ESP32 receives)
 *   TX (out): 6E400003-B5A3-F393-E0A9-E50E24DCCA9E   (ESP32 notifies -> Phone receives)
 *
 * Compatible with both ESP32 Arduino Core 2.x and 3.x (uses getData()/getLength()).
 *
 * Usage:
 *   1. Flash this sketch to your ESP32 (Serial Monitor: 115200 baud, Newline).
 *   2. In OffChat: Connection -> Device -> BLE Module -> Scan -> connect to "OffChat-ESP32-BLE".
 *   3. Type messages in OffChat OR in Arduino Serial Monitor to chat both ways!
 */

#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#include <BLE2902.h>

#define SERVICE_UUID "6E400001-B5A3-F393-E0A9-E50E24DCCA9E"
#define RX_CHAR_UUID "6E400002-B5A3-F393-E0A9-E50E24DCCA9E"
#define TX_CHAR_UUID "6E400003-B5A3-F393-E0A9-E50E24DCCA9E"

const char* DEVICE_NAME = "OffChat-ESP32-BLE";
const char* NODE_ID = "esp32-ble-node1";
const char* NODE_NAME = "ESP32-BLE";

BLECharacteristic* pTxChar = nullptr;
bool deviceConnected = false;
bool wasConnected = false;
String rxBuffer;
const int LINE_QUEUE_SIZE = 8;
String lineQueue[LINE_QUEUE_SIZE];
volatile int queueHead = 0;
volatile int queueTail = 0;
String peerId = "*";
uint32_t msgCounter = 0;

void enqueueLine(const String& line) {
  int nextHead = (queueHead + 1) % LINE_QUEUE_SIZE;
  if (nextHead != queueTail) {
    lineQueue[queueHead] = line;
    queueHead = nextHead;
  }
}

// --- Minimal JSON helpers ---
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

void sendLineChunked(const String& line) {
  if (!deviceConnected || pTxChar == nullptr) return;
  const size_t chunkSize = 20; // Safe default for all BLE MTUs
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

void sendPacket(const String& type, const String& receiverId, const String& text) {
  msgCounter++;
  String id = String(NODE_ID) + "-" + String(millis()) + "-" + String(msgCounter);
  String line = "{\"id\":\"" + id +
                "\",\"senderId\":\"" + NODE_ID +
                "\",\"senderName\":\"" + NODE_NAME +
                "\",\"receiverId\":\"" + jsonEscape(receiverId) +
                "\",\"text\":\"" + jsonEscape(text) +
                "\",\"timestamp\":" + String((unsigned long)millis()) +
                ",\"ttl\":5,\"hopCount\":0,\"type\":\"" + type +
                "\",\"isEncrypted\":false}\n";
  sendLineChunked(line);
}

void handleIncomingLine(String line) {
  line.trim();
  if (line.length() == 0) return;

  if (line.startsWith("{")) {
    String type = extractJsonString(line, "type");
    String id = extractJsonString(line, "id");
    String senderId = extractJsonString(line, "senderId");
    String senderName = extractJsonString(line, "senderName");
    String text = extractJsonString(line, "text");

    if (senderId.length() > 0 && senderId != NODE_ID) {
      peerId = senderId;
    }

    if (type == "HELLO" || type == "KEY_EXCHANGE") {
      Serial.printf("[HELLO] Peer connected: %s (%s)\n", senderName.c_str(), senderId.c_str());
      sendPacket("HELLO", peerId, "HELLO");
    } else if (type == "DATA") {
      Serial.printf("[MSG] %s: %s\n", senderName.c_str(), text.c_str());
      if (id.length() > 0 && senderId.length() > 0) {
        sendPacket("ACK", senderId, id);
      }
    } else if (type == "ACK") {
      Serial.printf("[ACK] Delivered packet: %s\n", text.c_str());
    } else {
      Serial.printf("[JSON] %s\n", line.c_str());
    }
  } else {
    Serial.printf("[RAW] %s\n", line.c_str());
  }
}

class ServerCallbacks : public BLEServerCallbacks {
  void onConnect(BLEServer* pServer) override {
    deviceConnected = true;
    Serial.println("[BLE] OffChat connected");
  }
  void onDisconnect(BLEServer* pServer) override {
    deviceConnected = false;
    Serial.println("[BLE] OffChat disconnected");
  }
};

class RxCallbacks : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic* pCharacteristic) override {
    uint8_t* data = pCharacteristic->getData();
    size_t len = pCharacteristic->getLength();
    if (data == nullptr || len == 0) return;

    for (size_t i = 0; i < len; i++) {
      char c = (char)data[i];
      if (c == '\n') {
        enqueueLine(rxBuffer);
        rxBuffer = "";
      } else if (c != '\r') {
        if (rxBuffer.length() < 4096) rxBuffer += c;
      }
    }
  }
};

void setup() {
  Serial.begin(115200);
  delay(300);

  BLEDevice::init(DEVICE_NAME);
  BLEDevice::setMTU(247);

  BLEServer* pServer = BLEDevice::createServer();
  pServer->setCallbacks(new ServerCallbacks());

  BLEService* pService = pServer->createService(SERVICE_UUID);

  // TX characteristic (ESP32 -> Phone)
  pTxChar = pService->createCharacteristic(
    TX_CHAR_UUID,
    BLECharacteristic::PROPERTY_NOTIFY
  );
  pTxChar->addDescriptor(new BLE2902());

  // RX characteristic (Phone -> ESP32)
  BLECharacteristic* pRxChar = pService->createCharacteristic(
    RX_CHAR_UUID,
    BLECharacteristic::PROPERTY_WRITE | BLECharacteristic::PROPERTY_WRITE_NR
  );
  pRxChar->setCallbacks(new RxCallbacks());

  pService->start();

  BLEAdvertising* pAdv = BLEDevice::getAdvertising();
  pAdv->addServiceUUID(SERVICE_UUID);
  pAdv->setScanResponse(true);
  pAdv->setMinPreferred(0x06);
  pAdv->setMinPreferred(0x12);
  BLEDevice::startAdvertising();

  Serial.println();
  Serial.println("=== OffChat ESP32 BLE NUS Bridge Ready ===");
  Serial.printf("BLE Name: %s\n", DEVICE_NAME);
  Serial.println("Type a message here to send it to OffChat.");
}

void loop() {
  // Process completed incoming lines outside the BLE callback
  while (queueTail != queueHead) {
    String line = lineQueue[queueTail];
    queueTail = (queueTail + 1) % LINE_QUEUE_SIZE;
    handleIncomingLine(line);
  }

  // Restart advertising after disconnect
  if (!deviceConnected && wasConnected) {
    delay(400);
    BLEDevice::startAdvertising();
    Serial.println("[BLE] Advertising restarted");
    wasConnected = false;
  }
  if (deviceConnected && !wasConnected) {
    wasConnected = true;
    delay(600);
    sendPacket("HELLO", "*", "HELLO");
  }

  // Send text typed in Arduino Serial Monitor to OffChat
  if (Serial.available()) {
    String msg = Serial.readStringUntil('\n');
    msg.trim();
    if (msg.length() > 0) {
      if (deviceConnected) {
        sendPacket("DATA", peerId, msg);
        Serial.printf("[YOU] %s\n", msg.c_str());
      } else {
        Serial.println("[WARN] No OffChat BLE client connected yet.");
      }
    }
  }

  delay(5);
}
