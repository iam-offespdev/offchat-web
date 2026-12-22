/*
 * OffChat ESP32 Bridge — Wi-Fi TCP (SoftAP mode)
 *
 * Compatible with OffChat Android app:
 *   Connection -> Device -> Wi-Fi TCP -> 192.168.4.1 : 8888
 *
 * Protocol: Newline-delimited MeshPacket JSON (or plain UTF-8 text lines).
 * No external libraries required — uses built-in ESP32 WiFi.h only.
 *
 * Usage:
 *   1. Flash this sketch to your ESP32 (Serial Monitor: 115200 baud, Newline).
 *   2. Connect your phone to Wi-Fi network:  OffChat-ESP32  (pass: 12345678).
 *   3. In OffChat: Connection -> Device -> Wi-Fi TCP -> IP 192.168.4.1, Port 8888 -> Connect Device.
 *   4. Type messages in OffChat OR in Arduino Serial Monitor to chat both ways!
 */

#include <WiFi.h>

// --- Wi-Fi SoftAP & TCP Settings ---
const char* AP_SSID = "OffChat-ESP32";
const char* AP_PASS = "12345678"; // min 8 chars
const uint16_t TCP_PORT = 8888;

// --- OffChat Node Identity ---
const char* NODE_ID = "esp32-tcp-node1";
const char* NODE_NAME = "ESP32-Node";

WiFiServer server(TCP_PORT);
WiFiClient client;
String rxBuffer;
String peerId = "*";
uint32_t msgCounter = 0;

// --- Minimal JSON helpers (no ArduinoJson needed) ---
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

void sendPacket(const String& type, const String& receiverId, const String& text) {
  if (!client || !client.connected()) return;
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
  client.print(line);
  client.flush();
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
      // Send delivery ACK so OffChat shows Delivered checkmark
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

void setup() {
  Serial.begin(115200);
  delay(300);

  WiFi.mode(WIFI_AP);
  bool apOk = WiFi.softAP(AP_SSID, AP_PASS);
  if (!apOk) {
    Serial.println("[ERROR] Failed to start SoftAP");
    return;
  }

  server.begin();
  server.setNoDelay(true);

  Serial.println();
  Serial.println("=== OffChat ESP32 Wi-Fi TCP Bridge Ready ===");
  Serial.printf("AP SSID : %s\n", AP_SSID);
  Serial.printf("AP PASS : %s\n", AP_PASS);
  Serial.printf("TCP IP  : %s\n", WiFi.softAPIP().toString().c_str());
  Serial.printf("TCP PORT: %u\n", TCP_PORT);
  Serial.println("Type a message here to send it to OffChat.");
}

void loop() {
  // Accept incoming OffChat connection
  if (server.hasClient()) {
    WiFiClient newClient = server.available();
    if (newClient) {
      if (client && client.connected()) {
        client.stop();
      }
      client = newClient;
      client.setNoDelay(true);
      rxBuffer = "";
      Serial.printf("[TCP] OffChat connected from %s\n", client.remoteIP().toString().c_str());
      sendPacket("HELLO", "*", "HELLO");
    }
  }

  // Read newline-delimited data from OffChat
  while (client && client.connected() && client.available()) {
    char c = (char)client.read();
    if (c == '\n') {
      handleIncomingLine(rxBuffer);
      rxBuffer = "";
    } else if (c != '\r') {
      if (rxBuffer.length() < 4096) rxBuffer += c;
    }
  }

  // Send text typed in Arduino Serial Monitor to OffChat
  if (Serial.available()) {
    String msg = Serial.readStringUntil('\n');
    msg.trim();
    if (msg.length() > 0) {
      if (client && client.connected()) {
        sendPacket("DATA", peerId, msg);
        Serial.printf("[YOU] %s\n", msg.c_str());
      } else {
        Serial.println("[WARN] No OffChat client connected yet.");
      }
    }
  }

  delay(5);
}
