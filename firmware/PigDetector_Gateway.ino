
#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <PubSubClient.h>
#include <NimBLEDevice.h>
#include <ArduinoJson.h>
#include <time.h>
#include <sys/time.h>
#include <math.h>
#include "secrets.h"

// ========================================
// PigDetector ESP32-S3 Gateway
// Two BLE Nodes + AWS IoT Core
// Manual / Auto / Limits / ACK
// Offline RAM Buffer + Recovery
//
// NEW SERIAL COMMANDS:
// OFFLINE - Disable ESP32 Wi-Fi
// ONLINE  - Reconnect Wi-Fi
// STATUS  - Show gateway status
// ========================================

const char* TEMP_ID = "pd-a414476f";
const char* DOOR_ID = "pd-57fb8703";

const NimBLEUUID NUS_SERVICE(
  "6E400001-B5A3-F393-E0A9-E50E24DCCA9E"
);

const NimBLEUUID NUS_TX(
  "6E400003-B5A3-F393-E0A9-E50E24DCCA9E"
);

const NimBLEUUID NUS_RX(
  "6E400002-B5A3-F393-E0A9-E50E24DCCA9E"
);

enum {
  TEMP_NODE = 0,
  DOOR_NODE = 1,
  NODE_COUNT = 2
};

// ========================================
// Configuration
// ========================================

const uint16_t BUFFER_CAPACITY = 720;

const unsigned long WIFI_RETRY_MS = 10000;
const unsigned long MQTT_RETRY_MS = 10000;
const unsigned long BLE_RETRY_MS = 5000;
const unsigned long RECOVERY_INTERVAL_MS = 100;

const uint64_t MIN_EPOCH_MS =
  1577836800000ULL;

// NEW: Manual offline test state
bool offlineTestMode = false;

// ========================================
// BLE Node State
// ========================================

struct BLESlot {
  const char* name;
  const char* deviceId;

  NimBLEClient* client;
  NimBLERemoteCharacteristic* rx;

  char line[384];
  size_t used;

  bool hasReading;

  float tempC;
  bool doorOpen;
  uint32_t openSec;

  bool led;
  bool manualMode;

  float tempMaxC;
  uint32_t openMaxSec;
};

BLESlot nodes[NODE_COUNT] = {};

// ========================================
// Data Structures
// ========================================

struct SensorReading {
  uint64_t timestampMs;
  uint32_t captureMillis;

  float tempC;
  float tempMaxC;

  uint32_t openSec;
  uint32_t openMaxSec;

  uint8_t node;

  bool doorOpen;
  bool led;
  bool manualMode;
};

struct BLELine {
  uint8_t node;
  uint32_t captureMillis;
  uint64_t timestampMs;
  char text[384];
};

struct Command {
  uint8_t node;
  char json[256];
};

// ========================================
// AWS MQTT
// ========================================

WiFiClientSecure secureClient;
PubSubClient mqtt(secureClient);

// ========================================
// FreeRTOS Queues
// ========================================

QueueHandle_t bleQueue = nullptr;
QueueHandle_t commandQueue = nullptr;

// ========================================
// Offline Circular Buffer
// ========================================

SensorReading offlineBuffer[BUFFER_CAPACITY];

uint16_t bufferHead = 0;
uint16_t bufferCount = 0;

uint32_t recoveredCount = 0;
uint32_t overflowCount = 0;

// ========================================
// Timing
// ========================================

unsigned long lastWiFiAttempt = 0;
unsigned long lastMQTTAttempt = 0;
unsigned long lastBLEAttempt = 0;
unsigned long lastRecoveryAttempt = 0;
unsigned long lastClockWarning = 0;

bool ntpConfigured = false;

char serialBuffer[256];
size_t serialUsed = 0;

// ========================================
// Time Utilities
// ========================================

uint64_t currentUTC() {
  struct timeval tv;
  gettimeofday(&tv, nullptr);

  uint64_t timestamp =
    (uint64_t)tv.tv_sec * 1000ULL +
    (uint64_t)tv.tv_usec / 1000ULL;

  return timestamp >= MIN_EPOCH_MS
    ? timestamp
    : 0;
}

bool clockValid() {
  return currentUTC() != 0;
}

uint64_t resolveTimestamp(
  const SensorReading& reading
) {
  if (reading.timestampMs >= MIN_EPOCH_MS) {
    return reading.timestampMs;
  }

  uint64_t nowUTC = currentUTC();

  if (nowUTC == 0) {
    return 0;
  }

  uint32_t elapsed =
    (uint32_t)(
      millis() - reading.captureMillis
    );

  if (nowUTC < elapsed) {
    return 0;
  }

  uint64_t reconstructed =
    nowUTC - elapsed;

  return reconstructed >= MIN_EPOCH_MS
    ? reconstructed
    : 0;
}

// ========================================
// Initialize Nodes
// ========================================

void initializeNodes() {
  nodes[TEMP_NODE].name = "PigDetector_Temp";
  nodes[TEMP_NODE].deviceId = TEMP_ID;
  nodes[TEMP_NODE].tempMaxC = 18.0f;
  nodes[TEMP_NODE].openMaxSec = 30;

  nodes[DOOR_NODE].name = "PigDetector_Door";
  nodes[DOOR_NODE].deviceId = DOOR_ID;
  nodes[DOOR_NODE].tempMaxC = 18.0f;
  nodes[DOOR_NODE].openMaxSec = 30;
}

// ========================================
// NEW: Print Gateway Status
// ========================================

void printStatus() {
  Serial.println();
  Serial.println("========== GATEWAY STATUS ==========");

  Serial.print("Test Mode: ");
  Serial.println(
    offlineTestMode ? "OFFLINE" : "NORMAL"
  );

  Serial.print("WiFi: ");
  Serial.println(
    WiFi.status() == WL_CONNECTED
      ? "CONNECTED"
      : "DISCONNECTED"
  );

  Serial.print("MQTT: ");
  Serial.println(
    mqtt.connected()
      ? "CONNECTED"
      : "DISCONNECTED"
  );

  Serial.print("UTC clock: ");
  Serial.println(
    clockValid()
      ? "VALID"
      : "WAITING FOR NTP"
  );

  Serial.print("Temperature BLE: ");
  Serial.println(
    nodes[TEMP_NODE].client &&
    nodes[TEMP_NODE].client->isConnected()
      ? "CONNECTED"
      : "DISCONNECTED"
  );

  Serial.print("Door BLE: ");
  Serial.println(
    nodes[DOOR_NODE].client &&
    nodes[DOOR_NODE].client->isConnected()
      ? "CONNECTED"
      : "DISCONNECTED"
  );

  Serial.print("Stored readings: ");
  Serial.println(bufferCount);

  Serial.print("Buffer capacity: ");
  Serial.println(BUFFER_CAPACITY);

  Serial.print("Recovered this session: ");
  Serial.println(recoveredCount);

  Serial.print("Overflow dropped: ");
  Serial.println(overflowCount);

  Serial.println("====================================");
}

// ========================================
// NEW: Force ESP32-S3 Offline
// ========================================

void enterOfflineMode() {
  if (offlineTestMode) {
    Serial.println(
      "Already in OFFLINE test mode"
    );
    return;
  }

  Serial.println();
  Serial.println("===== OFFLINE TEST STARTED =====");

  // Disable automatic reconnect first.
  offlineTestMode = true;

  // Disconnect AWS MQTT.
  if (mqtt.connected()) {
    mqtt.disconnect();
  }

  // Disable only ESP32-S3 Wi-Fi.
  // Keep USB power and BLE running.
  WiFi.disconnect(true, false);
  WiFi.mode(WIFI_OFF);

  Serial.println("ESP32-S3 WiFi disabled");
  Serial.println("AWS MQTT disconnected");
  Serial.println("BLE collection remains enabled");
  Serial.println("Sensor readings will be buffered");
  Serial.println("Wait 5 minutes, then type ONLINE");
  Serial.println("==============================");

  printStatus();
}

// ========================================
// NEW: Return ESP32-S3 Online
// ========================================

void exitOfflineMode() {
  if (!offlineTestMode) {
    Serial.println(
      "Already in NORMAL mode"
    );
    return;
  }

  Serial.println();
  Serial.println("===== ONLINE TEST STARTED =====");

  // Re-enable normal reconnect logic.
  offlineTestMode = false;

  // Wi-Fi station mode.
  WiFi.mode(WIFI_STA);

  // Reconnect using existing credentials.
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  // Allow immediate retry checks.
  lastWiFiAttempt = millis();
  lastMQTTAttempt = 0;

  Serial.println("ESP32-S3 WiFi reconnect started");
  Serial.println("Pending data will be recovered");
  Serial.println("once AWS MQTT reconnects");
  Serial.println("==============================");
}

// ========================================
// Offline Buffer
// ========================================

void bufferReading(
  const SensorReading& reading
) {
  if (bufferCount >= BUFFER_CAPACITY) {
    bufferHead =
      (bufferHead + 1) % BUFFER_CAPACITY;

    bufferCount--;
    overflowCount++;

    Serial.println(
      "WARNING: Buffer full; oldest record dropped"
    );
  }

  uint16_t tail =
    (bufferHead + bufferCount) %
    BUFFER_CAPACITY;

  offlineBuffer[tail] = reading;
  bufferCount++;

  Serial.printf(
    "BUFFERED [%s] pending=%u/%u\n",
    nodes[reading.node].name,
    (unsigned)bufferCount,
    (unsigned)BUFFER_CAPACITY
  );
}

// ========================================
// Build Sensor JSON
// ========================================

bool buildSensorJSON(
  const SensorReading& reading,
  uint64_t timestampMs,
  char* output,
  size_t outputSize
) {
  StaticJsonDocument<384> doc;

  doc["deviceId"] =
    nodes[reading.node].deviceId;

  doc["type"] =
    reading.node == TEMP_NODE
      ? "temp"
      : "door";

  doc["mode"] =
    reading.manualMode
      ? "manual"
      : "auto";

  doc["led"] = reading.led;

  JsonObject limits =
    doc.createNestedObject("limits");

  if (reading.node == TEMP_NODE) {
    doc["tempC"] = reading.tempC;
    limits["tempMaxC"] = reading.tempMaxC;
  }
  else {
    doc["door"] =
      reading.doorOpen ? "open" : "closed";

    doc["openSec"] = reading.openSec;
    limits["openMaxSec"] = reading.openMaxSec;
  }

  doc["ack"] = nullptr;
  doc["ackErr"] = nullptr;
  doc["ts"] = timestampMs;

  size_t needed =
    measureJson(doc);

  if (needed >= outputSize) {
    return false;
  }

  serializeJson(doc, output, outputSize);
  return true;
}

// ========================================
// MQTT Publish
// ========================================

bool publishReading(
  const SensorReading& reading,
  bool recovered
) {
  if (
    offlineTestMode ||
    !mqtt.connected()
  ) {
    return false;
  }

  uint64_t timestampMs =
    resolveTimestamp(reading);

  if (timestampMs == 0) {
    if (
      lastClockWarning == 0 ||
      millis() - lastClockWarning >= 5000
    ) {
      lastClockWarning = millis();
      Serial.println(
        "WAITING: UTC timestamp unavailable"
      );
    }

    return false;
  }

  char topic[100];
  char payload[512];

  snprintf(
    topic,
    sizeof(topic),
    "pigdetector/%s/%s",
    nodes[reading.node].deviceId,
    recovered ? "recovered" : "state"
  );

  if (!buildSensorJSON(
    reading,
    timestampMs,
    payload,
    sizeof(payload)
  )) {
    Serial.println(
      "ERROR: Cannot build sensor JSON"
    );
    return false;
  }

  bool sent =
    mqtt.publish(topic, payload);

  if (sent) {
    Serial.printf(
      "%s %s: %s\n",
      recovered ? "RECOVERED SENT" : "MQTT SENT",
      topic,
      payload
    );
  }
  else {
    Serial.println(
      "ERROR: MQTT publish failed"
    );
  }

  return sent;
}

// ========================================
// Handle Reading
// ========================================

void handleReading(
  const SensorReading& reading
) {
  if (
    offlineTestMode ||
    bufferCount > 0 ||
    WiFi.status() != WL_CONNECTED ||
    !mqtt.connected() ||
    !clockValid()
  ) {
    bufferReading(reading);
    return;
  }

  if (!publishReading(reading, false)) {
    bufferReading(reading);
  }
}

// ========================================
// Recover Buffered Data
// ========================================

void recoverOfflineData() {
  if (
    offlineTestMode ||
    bufferCount == 0 ||
    WiFi.status() != WL_CONNECTED ||
    !mqtt.connected() ||
    !clockValid()
  ) {
    return;
  }

  if (
    millis() - lastRecoveryAttempt <
    RECOVERY_INTERVAL_MS
  ) {
    return;
  }

  lastRecoveryAttempt = millis();

  SensorReading& reading =
    offlineBuffer[bufferHead];

  if (reading.timestampMs == 0) {
    reading.timestampMs =
      resolveTimestamp(reading);
  }

  if (reading.timestampMs == 0) {
    Serial.println(
      "WAITING: Cannot reconstruct timestamp yet"
    );
    return;
  }

  if (!publishReading(reading, true)) {
    // Keep the reading for retry.
    return;
  }

  bufferHead =
    (bufferHead + 1) % BUFFER_CAPACITY;

  bufferCount--;
  recoveredCount++;

  Serial.printf(
    "RECOVERY PROGRESS: remaining=%u\n",
    (unsigned)bufferCount
  );

  if (bufferCount == 0) {
    Serial.println();
    Serial.println(
      "===== OFFLINE RECOVERY COMPLETE ====="
    );
    Serial.print("Recovered readings: ");
    Serial.println(recoveredCount);
    Serial.println(
      "Real-time MQTT publishing resumed"
    );
    Serial.println(
      "====================================="
    );
  }
}

// ========================================
// BLE Notification Queue
// ========================================

void queueBLELine(
  uint8_t node,
  const char* text
) {
  if (!bleQueue) {
    return;
  }

  BLELine event = {};

  event.node = node;
  event.captureMillis = millis();
  event.timestampMs = currentUTC();

  strlcpy(
    event.text,
    text,
    sizeof(event.text)
  );

  if (
    xQueueSend(
      bleQueue,
      &event,
      0
    ) != pdTRUE
  ) {
    Serial.println(
      "WARNING: BLE event queue full"
    );
  }
}

// ========================================
// Assemble BLE Notifications
// ========================================

void receiveBLE(
  uint8_t node,
  uint8_t* data,
  size_t length
) {
  BLESlot& slot = nodes[node];

  for (size_t i = 0; i < length; i++) {
    char c = (char)data[i];

    if (c == '\n') {
      slot.line[slot.used] = '\0';

      if (slot.used > 0) {
        queueBLELine(node, slot.line);
      }

      slot.used = 0;
    }
    else if (c != '\r') {
      if (
        slot.used <
        sizeof(slot.line) - 1
      ) {
        slot.line[slot.used++] = c;
      }
      else {
        slot.used = 0;
        Serial.println(
          "ERROR: BLE message overflow"
        );
      }
    }
  }
}

// ========================================
// BLE Callbacks
// ========================================

void onTemperatureData(
  NimBLERemoteCharacteristic* chr,
  uint8_t* data,
  size_t length,
  bool isNotify
) {
  receiveBLE(TEMP_NODE, data, length);
}

void onDoorData(
  NimBLERemoteCharacteristic* chr,
  uint8_t* data,
  size_t length,
  bool isNotify
) {
  receiveBLE(DOOR_NODE, data, length);
}

// ========================================
// Publish ACK State
// ========================================

void publishAckState(
  uint8_t node,
  const char* cmdId,
  const char* error
) {
  BLESlot& slot = nodes[node];

  if (
    offlineTestMode ||
    !mqtt.connected() ||
    !slot.hasReading ||
    !clockValid()
  ) {
    return;
  }

  StaticJsonDocument<384> doc;

  doc["deviceId"] = slot.deviceId;

  doc["type"] =
    node == TEMP_NODE ? "temp" : "door";

  doc["mode"] =
    slot.manualMode ? "manual" : "auto";

  doc["led"] = slot.led;

  JsonObject limits =
    doc.createNestedObject("limits");

  if (node == TEMP_NODE) {
    doc["tempC"] = slot.tempC;
    limits["tempMaxC"] = slot.tempMaxC;
  }
  else {
    doc["door"] =
      slot.doorOpen ? "open" : "closed";

    doc["openSec"] = slot.openSec;
    limits["openMaxSec"] = slot.openMaxSec;
  }

  if (cmdId && cmdId[0]) {
    doc["ack"] = cmdId;
  }
  else {
    doc["ack"] = nullptr;
  }

  if (error && error[0]) {
    doc["ackErr"] = error;
  }
  else {
    doc["ackErr"] = nullptr;
  }

  doc["ts"] = currentUTC();

  char topic[100];
  char payload[512];

  snprintf(
    topic,
    sizeof(topic),
    "pigdetector/%s/state",
    slot.deviceId
  );

  serializeJson(
    doc,
    payload,
    sizeof(payload)
  );

  bool sent = mqtt.publish(topic, payload);

  Serial.printf(
    "%s ACK STATE %s: %s\n",
    sent ? "MQTT SENT" : "MQTT FAILED",
    topic,
    payload
  );
}

// ========================================
// Process Sensor JSON ACK
// ========================================

void processAck(
  uint8_t node,
  const char* json
) {
  StaticJsonDocument<384> doc;

  if (deserializeJson(doc, json)) {
    Serial.println(
      "ERROR: Invalid BLE ACK JSON"
    );
    return;
  }

  BLESlot& slot = nodes[node];

  const char* id =
    doc["deviceId"] | "";

  if (strcmp(id, slot.deviceId)) {
    Serial.println(
      "ERROR: ACK device ID mismatch"
    );
    return;
  }

  const char* cmdId =
    doc["cmdId"] | "";

  const char* error =
    doc["ackErr"] | "";

  bool success =
    doc["ack"] | false;

  if (success) {
    const char* mode =
      doc["mode"] | "";

    if (!strcmp(mode, "manual")) {
      slot.manualMode = true;
    }
    else if (!strcmp(mode, "auto")) {
      slot.manualMode = false;
    }

    if (doc["led"].is<bool>()) {
      slot.led = doc["led"].as<bool>();
    }

    if (node == TEMP_NODE) {
      if (
        doc["tempMaxC"].is<float>() ||
        doc["tempMaxC"].is<int>()
      ) {
        slot.tempMaxC =
          doc["tempMaxC"].as<float>();
      }
    }
    else {
      if (doc["openMaxSec"].is<int>()) {
        slot.openMaxSec =
          doc["openMaxSec"].as<uint32_t>();
      }
    }
  }

  Serial.printf(
    "BLE ACK %s: cmdId=%s success=%d error=%s\n",
    slot.name,
    cmdId,
    success,
    error
  );

  publishAckState(
    node,
    cmdId,
    success
      ? nullptr
      : (
        error[0]
          ? error
          : "command_failed"
      )
  );
}

// ========================================
// Process BLE Data
// ========================================

void processBLELine(
  const BLELine& event
) {
  BLESlot& slot = nodes[event.node];

  Serial.printf(
    "BLE [%s]: %s\n",
    slot.name,
    event.text
  );

  if (event.text[0] == '{') {
    processAck(event.node, event.text);
    return;
  }

  SensorReading reading = {};

  reading.node = event.node;
  reading.captureMillis =
    event.captureMillis;
  reading.timestampMs =
    event.timestampMs;

  if (event.node == TEMP_NODE) {
    float temperature = 0;
    char ledText[8] = {};

    int parsed = sscanf(
      event.text,
      "TEMP,%f,LED,%7s",
      &temperature,
      ledText
    );

    if (
      parsed != 2 ||
      !isfinite(temperature)
    ) {
      return;
    }

    if (
      strcmp(ledText, "ON") &&
      strcmp(ledText, "OFF")
    ) {
      return;
    }

    slot.tempC = temperature;
    slot.led = !strcmp(ledText, "ON");

    reading.tempC = slot.tempC;
    reading.tempMaxC = slot.tempMaxC;
  }
  else {
    char doorText[8] = {};
    char ledText[8] = {};
    unsigned long seconds = 0;

    int parsed = sscanf(
      event.text,
      "DOOR,%7[^,],%lu,%7s",
      doorText,
      &seconds,
      ledText
    );

    if (parsed != 3) {
      return;
    }

    if (
      strcmp(doorText, "OPEN") &&
      strcmp(doorText, "CLOSED")
    ) {
      return;
    }

    if (
      strcmp(ledText, "ON") &&
      strcmp(ledText, "OFF")
    ) {
      return;
    }

    slot.doorOpen =
      !strcmp(doorText, "OPEN");

    slot.openSec = (uint32_t)seconds;
    slot.led = !strcmp(ledText, "ON");

    reading.doorOpen = slot.doorOpen;
    reading.openSec = slot.openSec;
    reading.openMaxSec = slot.openMaxSec;
  }

  slot.hasReading = true;

  reading.led = slot.led;
  reading.manualMode = slot.manualMode;

  handleReading(reading);
}

// ========================================
// Validate and Queue Commands
// ========================================

bool enqueueCommand(
  const char* json,
  int expectedNode = -1
) {
  StaticJsonDocument<320> doc;

  if (deserializeJson(doc, json)) {
    Serial.println(
      "ERROR: Invalid command JSON"
    );
    return false;
  }

  const char* id =
    doc["deviceId"] | "";

  const char* cmdId =
    doc["cmdId"] | "";

  const char* action =
    doc["action"] | "";

  int target = -1;

  if (!strcmp(id, TEMP_ID)) {
    target = TEMP_NODE;
  }
  else if (!strcmp(id, DOOR_ID)) {
    target = DOOR_NODE;
  }

  if (
    target < 0 ||
    (
      expectedNode >= 0 &&
      expectedNode != target
    )
  ) {
    Serial.println(
      "ERROR: Command target mismatch"
    );
    return false;
  }

  if (!cmdId[0]) {
    Serial.println(
      "ERROR: Missing cmdId"
    );
    return false;
  }

  if (!strcmp(action, "setMode")) {
    const char* mode =
      doc["mode"] | "";

    if (
      strcmp(mode, "auto") &&
      strcmp(mode, "manual")
    ) {
      return false;
    }
  }
  else if (!strcmp(action, "setLed")) {
    if (!doc["led"].is<bool>()) {
      return false;
    }
  }
  else if (!strcmp(action, "setLimits")) {
    if (target == TEMP_NODE) {
      if (
        !doc["limits"]["tempMaxC"].is<float>() &&
        !doc["limits"]["tempMaxC"].is<int>()
      ) {
        return false;
      }
    }
    else {
      if (
        !doc["limits"]["openMaxSec"].is<int>()
      ) {
        return false;
      }
    }
  }
  else {
    return false;
  }

  if (strlen(json) >= 256) {
    return false;
  }

  Command command = {};
  command.node = (uint8_t)target;

  strlcpy(
    command.json,
    json,
    sizeof(command.json)
  );

  if (
    xQueueSend(
      commandQueue,
      &command,
      0
    ) != pdTRUE
  ) {
    Serial.println(
      "ERROR: Command queue full"
    );
    return false;
  }

  Serial.printf(
    "Command queued for %s\n",
    nodes[target].name
  );

  return true;
}

// ========================================
// AWS MQTT Command Callback
// ========================================

void onMQTT(
  char* topic,
  uint8_t* payload,
  unsigned int length
) {
  if (length >= 256) {
    return;
  }

  char json[256];
  memcpy(json, payload, length);
  json[length] = '\0';

  char tempTopic[100];
  char doorTopic[100];

  snprintf(
    tempTopic,
    sizeof(tempTopic),
    "pigdetector/%s/cmd",
    TEMP_ID
  );

  snprintf(
    doorTopic,
    sizeof(doorTopic),
    "pigdetector/%s/cmd",
    DOOR_ID
  );

  if (!strcmp(topic, tempTopic)) {
    enqueueCommand(json, TEMP_NODE);
  }
  else if (!strcmp(topic, doorTopic)) {
    enqueueCommand(json, DOOR_NODE);
  }
}

// ========================================
// Send Commands via BLE
// ========================================

void sendBLECommand(
  const Command& command
) {
  BLESlot& slot = nodes[command.node];

  if (
    !slot.client ||
    !slot.client->isConnected() ||
    !slot.rx
  ) {
    Serial.printf(
      "ERROR: BLE node unavailable: %s\n",
      slot.name
    );
    return;
  }

  String message =
    String(command.json) + "\n";

  Serial.printf(
    "BLE SEND -> %s: %s",
    slot.name,
    message.c_str()
  );

  const size_t CHUNK_SIZE = 20;

  for (
    size_t pos = 0;
    pos < message.length();
    pos += CHUNK_SIZE
  ) {
    size_t remaining =
      message.length() - pos;

    size_t length =
      remaining < CHUNK_SIZE
        ? remaining
        : CHUNK_SIZE;

    bool sent = slot.rx->writeValue(
      (const uint8_t*)message.c_str() + pos,
      length,
      false
    );

    if (!sent) {
      Serial.println(
        "ERROR: BLE command write failed"
      );
      return;
    }

    delay(25);
  }

  Serial.println(
    "BLE command transmitted; waiting for ACK"
  );
}

// ========================================
// Wi-Fi and NTP
// ========================================

void startWiFi() {
  // NEW: Do not reconnect during
  // a deliberate offline test.
  if (offlineTestMode) {
    return;
  }

  if (WiFi.status() == WL_CONNECTED) {
    return;
  }

  Serial.println(
    "Connecting to WiFi..."
  );

  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
}

void configureNTP() {
  if (
    offlineTestMode ||
    WiFi.status() != WL_CONNECTED
  ) {
    return;
  }

  if (!ntpConfigured) {
    Serial.println(
      "Starting NTP synchronization..."
    );

    configTime(
      0,
      0,
      "pool.ntp.org",
      "time.google.com"
    );

    ntpConfigured = true;
  }
}

// ========================================
// AWS Connection
// ========================================

void connectAWS() {
  if (
    offlineTestMode ||
    mqtt.connected() ||
    WiFi.status() != WL_CONNECTED ||
    !clockValid()
  ) {
    return;
  }

  Serial.println(
    "Connecting to AWS IoT Core..."
  );

  if (!mqtt.connect(AWS_CLIENT_ID)) {
    Serial.printf(
      "AWS MQTT failed: %d\n",
      mqtt.state()
    );
    return;
  }

  Serial.println(
    "AWS IoT Core connected"
  );

  for (int i = 0; i < NODE_COUNT; i++) {
    char topic[100];

    snprintf(
      topic,
      sizeof(topic),
      "pigdetector/%s/cmd",
      nodes[i].deviceId
    );

    bool ok = mqtt.subscribe(topic);

    Serial.printf(
      "SUBSCRIBE %s: %s\n",
      topic,
      ok ? "OK" : "FAILED"
    );
  }

  if (bufferCount > 0) {
    Serial.printf(
      "RECOVERY READY: %u readings\n",
      (unsigned)bufferCount
    );
  }
}

// ========================================
// BLE Node Connection
// ========================================

bool connectNode(uint8_t node) {
  BLESlot& slot = nodes[node];

  if (
    slot.client &&
    slot.client->isConnected()
  ) {
    return true;
  }

  Serial.printf(
    "Searching BLE: %s\n",
    slot.name
  );

  NimBLEScan* scan =
    NimBLEDevice::getScan();

  scan->setActiveScan(true);

  NimBLEScanResults results =
    scan->getResults(5000, false);

  bool connected = false;

  for (int i = 0; i < results.getCount(); i++) {
    const NimBLEAdvertisedDevice* dev =
      results.getDevice(i);

    if (
      !dev->isAdvertisingService(
        NUS_SERVICE
      ) ||
      !dev->haveName() ||
      dev->getName() != slot.name
    ) {
      continue;
    }

    slot.client =
      NimBLEDevice::createClient();

    if (
      !slot.client ||
      !slot.client->connect(dev)
    ) {
      break;
    }

    NimBLERemoteService* service =
      slot.client->getService(
        NUS_SERVICE
      );

    if (!service) {
      break;
    }

    NimBLERemoteCharacteristic* tx =
      service->getCharacteristic(
        NUS_TX
      );

    slot.rx =
      service->getCharacteristic(
        NUS_RX
      );

    if (
      !tx ||
      !tx->canNotify() ||
      !slot.rx ||
      !(
        slot.rx->canWrite() ||
        slot.rx->canWriteNoResponse()
      )
    ) {
      Serial.println(
        "ERROR: BLE UART characteristics unavailable"
      );
      break;
    }

    slot.used = 0;

    if (node == TEMP_NODE) {
      connected = tx->subscribe(
        true,
        onTemperatureData
      );
    }
    else {
      connected = tx->subscribe(
        true,
        onDoorData
      );
    }

    if (connected) {
      Serial.printf(
        "BLE Connected: %s\n",
        slot.name
      );
    }

    break;
  }

  scan->clearResults();

  if (!connected) {
    if (slot.client) {
      if (slot.client->isConnected()) {
        slot.client->disconnect();
      }

      NimBLEDevice::deleteClient(
        slot.client
      );

      slot.client = nullptr;
      slot.rx = nullptr;
    }
  }

  return connected;
}

// ========================================
// Serial Monitor Commands
// ========================================

void processSerialLine(
  const char* text
) {
  if (!strcmp(text, "STATUS")) {
    printStatus();
  }
  else if (!strcmp(text, "OFFLINE")) {
    enterOfflineMode();
  }
  else if (!strcmp(text, "ONLINE")) {
    exitOfflineMode();
  }
  else {
    // Existing sensor JSON commands
    enqueueCommand(text);
  }
}

void readSerialCommands() {
  while (Serial.available()) {
    char c = (char)Serial.read();

    if (c == '\n') {
      serialBuffer[serialUsed] = '\0';

      if (serialUsed > 0) {
        processSerialLine(serialBuffer);
      }

      serialUsed = 0;
    }
    else if (c != '\r') {
      if (
        serialUsed <
        sizeof(serialBuffer) - 1
      ) {
        serialBuffer[serialUsed++] = c;
      }
      else {
        serialUsed = 0;
        Serial.println(
          "ERROR: Serial input too long"
        );
      }
    }
  }
}

// ========================================
// Setup
// ========================================

void setup() {
  Serial.begin(115200);
  delay(1500);

  Serial.println();
  Serial.println(
    "=================================="
  );
  Serial.println(
    "PigDetector ESP32-S3 Gateway"
  );
  Serial.println(
    "BLE + AWS + Offline Recovery"
  );
  Serial.println(
    "OFFLINE / ONLINE / STATUS Enabled"
  );
  Serial.println(
    "=================================="
  );

  initializeNodes();

  bleQueue = xQueueCreate(
    64,
    sizeof(BLELine)
  );

  commandQueue = xQueueCreate(
    12,
    sizeof(Command)
  );

  if (!bleQueue || !commandQueue) {
    Serial.println(
      "ERROR: Queue allocation failed"
    );

    while (true) {
      delay(1000);
    }
  }

  secureClient.setCACert(
    AWS_ROOT_CA
  );

  secureClient.setCertificate(
    AWS_DEVICE_CERT
  );

  secureClient.setPrivateKey(
    AWS_PRIVATE_KEY
  );

  mqtt.setServer(
    AWS_ENDPOINT,
    AWS_PORT
  );

  mqtt.setBufferSize(1024);
  mqtt.setKeepAlive(30);
  mqtt.setSocketTimeout(10);
  mqtt.setCallback(onMQTT);

  NimBLEDevice::init(
    "PigDetector_Gateway"
  );

  startWiFi();

  Serial.println("Gateway ready");
  Serial.println(
    "Commands: OFFLINE, ONLINE, STATUS"
  );
}

// ========================================
// Main Loop
// ========================================

void loop() {
  unsigned long now = millis();

  // Wi-Fi reconnection only in normal mode
  if (!offlineTestMode) {
    if (
      WiFi.status() != WL_CONNECTED &&
      (
        lastWiFiAttempt == 0 ||
        now - lastWiFiAttempt >= WIFI_RETRY_MS
      )
    ) {
      lastWiFiAttempt = now;
      startWiFi();
    }

    if (WiFi.status() == WL_CONNECTED) {
      configureNTP();

      if (
        !mqtt.connected() &&
        (
          lastMQTTAttempt == 0 ||
          now - lastMQTTAttempt >= MQTT_RETRY_MS
        )
      ) {
        lastMQTTAttempt = now;
        connectAWS();
      }
    }

    if (mqtt.connected()) {
      mqtt.loop();
    }
  }

  // BLE connections remain active
  // even during an offline test.
  if (
    lastBLEAttempt == 0 ||
    now - lastBLEAttempt >= BLE_RETRY_MS
  ) {
    lastBLEAttempt = now;

    for (int i = 0; i < NODE_COUNT; i++) {
      if (
        nodes[i].client &&
        nodes[i].client->isConnected()
      ) {
        continue;
      }

      if (nodes[i].client) {
        NimBLEDevice::deleteClient(
          nodes[i].client
        );

        nodes[i].client = nullptr;
        nodes[i].rx = nullptr;
      }

      connectNode(i);
    }
  }

  // Process BLE notifications
  BLELine event;
  int handled = 0;

  while (
    handled++ < 24 &&
    xQueueReceive(
      bleQueue,
      &event,
      0
    ) == pdTRUE
  ) {
    processBLELine(event);
  }

  // Process Serial Monitor commands
  readSerialCommands();

  // Send commands to sensors
  Command command;

  if (
    xQueueReceive(
      commandQueue,
      &command,
      0
    ) == pdTRUE
  ) {
    sendBLECommand(command);
  }

  // Recovery is disabled while OFFLINE
  recoverOfflineData();

  if (
    !offlineTestMode &&
    mqtt.connected()
  ) {
    mqtt.loop();
  }

  delay(20);
}
