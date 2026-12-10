
#include <Adafruit_TinyUSB.h>
#include <bluefruit.h>
#include <ArduinoJson.h>

// ========================================
// PigDetector nRF52840 Door Node
// Auto / Manual / Limits / JSON ACK
// Reliable BLE Transmission
// ========================================

// Hardware pins
const int REED_PIN = 7;
const int LED_PIN = 5;

// Timing
const unsigned long DEBOUNCE_MS = 50;
const unsigned long REPORT_INTERVAL = 2000;

// Default door threshold: 30 seconds
unsigned long doorLimitMs = 30000;

// BLE
BLEUart bleuart;

// Factory-based device ID
char deviceId[16];

// Door states
bool doorOpen = false;
bool lastReading = false;

// LED states
bool doorLedState = false;
bool manualLedState = false;

// Mode
bool manualMode = false;

// Timing variables
unsigned long lastChange = 0;
unsigned long doorOpenTime = 0;
unsigned long lastReport = 0;

// Command buffers
String serialBuffer = "";
String bleBuffer = "";

// BLE reliable transmission settings
const size_t BLE_CHUNK_SIZE = 20;
const unsigned long BLE_RETRY_DELAY = 60;
const unsigned long BLE_CHUNK_GAP = 80;
const unsigned long BLE_CHUNK_TIMEOUT = 3000;
const unsigned long BLE_MESSAGE_GAP = 200;

// ========================================
// Get door open duration
// ========================================

unsigned long getOpenSeconds(unsigned long now) {
  if (!doorOpen) {
    return 0;
  }

  return (now - doorOpenTime) / 1000UL;
}

// ========================================
// Update LED
// ========================================

void updateLED(unsigned long now) {

  if (manualMode) {
    doorLedState = manualLedState;
  }
  else {
    doorLedState =
      doorOpen &&
      (now - doorOpenTime >= doorLimitMs);
  }

  digitalWrite(
    LED_PIN,
    doorLedState ? HIGH : LOW
  );
}

// ========================================
// Reliable BLE message transmission
// ========================================

bool sendBLEMessage(const String& message) {

  if (
    !Bluefruit.connected() ||
    !bleuart.notifyEnabled()
  ) {
    Serial.println(
      "BLE TX: Gateway not connected"
    );

    return false;
  }

  const uint8_t* data =
    (const uint8_t*)message.c_str();

  size_t totalLength = message.length();
  size_t position = 0;

  while (position < totalLength) {

    size_t remaining =
      totalLength - position;

    size_t chunkSize =
      remaining < BLE_CHUNK_SIZE
        ? remaining
        : BLE_CHUNK_SIZE;

    size_t chunkWritten = 0;

    unsigned long chunkStart = millis();

    while (chunkWritten < chunkSize) {

      if (
        !Bluefruit.connected() ||
        !bleuart.notifyEnabled()
      ) {
        Serial.println(
          "ERROR: BLE disconnected during TX"
        );

        return false;
      }

      size_t requested =
        chunkSize - chunkWritten;

      size_t written = bleuart.write(
        data + position + chunkWritten,
        requested
      );

      if (written > requested) {
        Serial.println(
          "ERROR: Unexpected BLE write result"
        );

        return false;
      }

      if (written > 0) {
        chunkWritten += written;
        continue;
      }

      if (
        millis() - chunkStart >=
        BLE_CHUNK_TIMEOUT
      ) {
        Serial.println(
          "ERROR: BLE TX timeout"
        );

        Serial.print("Bytes accepted: ");
        Serial.print(position + chunkWritten);
        Serial.print("/");
        Serial.println(totalLength);

        return false;
      }

      delay(BLE_RETRY_DELAY);
    }

    position += chunkSize;

    delay(BLE_CHUNK_GAP);
  }

  return true;
}

// ========================================
// Send JSON acknowledgement
// Compatible with ESP32-S3 gateway
// ========================================

void sendAck(
  String cmdId,
  bool success,
  String error = ""
) {

  StaticJsonDocument<256> doc;

  doc["deviceId"] = deviceId;
  doc["cmdId"] = cmdId;
  doc["ack"] = success;
  doc["ackErr"] = error;

  doc["mode"] =
    manualMode ? "manual" : "auto";

  doc["led"] = doorLedState;

  doc["openMaxSec"] =
    doorLimitMs / 1000UL;

  String packet;

  serializeJson(doc, packet);
  packet += "\n";

  Serial.print("ACK Prepared: ");
  Serial.print(packet);

  // Allow queued telemetry to finish
  delay(BLE_MESSAGE_GAP);

  bool sent = sendBLEMessage(packet);

  if (sent) {
    Serial.println(
      "BLE ACK transmitted successfully"
    );
  }
  else {
    Serial.println(
      "ERROR: BLE ACK transmission failed"
    );
  }

  // Prevent immediate telemetry overlap
  delay(BLE_MESSAGE_GAP);

  lastReport = millis();
}

// ========================================
// Process command
// ========================================

void processCommand(String command) {

  command.trim();

  if (command.length() == 0) {
    return;
  }

  Serial.print("Command received: ");
  Serial.println(command);

  StaticJsonDocument<384> doc;

  DeserializationError error =
    deserializeJson(doc, command);

  if (error) {
    Serial.println(
      "ERROR: Invalid JSON command"
    );

    sendAck(
      "",
      false,
      "invalid_json"
    );

    return;
  }

  String targetId =
    doc["deviceId"] | "";

  String cmdId =
    doc["cmdId"] | "";

  String action =
    doc["action"] | "";

  // Ignore commands for another node
  if (
    targetId.length() > 0 &&
    targetId != String(deviceId)
  ) {
    Serial.println(
      "Command ignored: Device ID mismatch"
    );

    return;
  }

  // ====================================
  // setMode
  // ====================================

  if (action == "setMode") {

    String mode =
      doc["mode"] | "";

    if (mode == "manual") {

      // Preserve current LED state
      manualLedState = doorLedState;
      manualMode = true;

      updateLED(millis());

      Serial.println(
        "Mode changed to MANUAL"
      );

      sendAck(cmdId, true);
    }

    else if (mode == "auto") {

      manualMode = false;

      updateLED(millis());

      Serial.println(
        "Mode changed to AUTO"
      );

      sendAck(cmdId, true);
    }

    else {
      sendAck(
        cmdId,
        false,
        "invalid_mode"
      );
    }
  }

  // ====================================
  // setLed
  // ====================================

  else if (action == "setLed") {

    if (!manualMode) {
      sendAck(
        cmdId,
        false,
        "manual_mode_required"
      );

      return;
    }

    if (!doc["led"].is<bool>()) {
      sendAck(
        cmdId,
        false,
        "invalid_led_value"
      );

      return;
    }

    manualLedState =
      doc["led"].as<bool>();

    updateLED(millis());

    Serial.print("Manual LED: ");

    Serial.println(
      doorLedState ? "ON" : "OFF"
    );

    sendAck(cmdId, true);
  }

  // ====================================
  // setLimits
  // ====================================

  else if (action == "setLimits") {

    JsonVariant limit =
      doc["limits"]["openMaxSec"];

    if (!limit.is<int>() &&
        !limit.is<long>()) {

      sendAck(
        cmdId,
        false,
        "invalid_open_limit"
      );

      return;
    }

    long newLimit =
      limit.as<long>();

    // Accept 5 to 600 seconds
    if (
      newLimit < 5 ||
      newLimit > 600
    ) {
      sendAck(
        cmdId,
        false,
        "open_limit_out_of_range"
      );

      return;
    }

    doorLimitMs =
      (unsigned long)newLimit * 1000UL;

    updateLED(millis());

    Serial.print(
      "Door threshold changed to: "
    );

    Serial.print(
      doorLimitMs / 1000UL
    );

    Serial.println(" seconds");

    sendAck(cmdId, true);
  }

  // ====================================
  // Unknown command
  // ====================================

  else {
    sendAck(
      cmdId,
      false,
      "unknown_action"
    );
  }
}

// ========================================
// Read Serial Monitor commands
// ========================================

void readSerialCommands() {

  while (Serial.available()) {

    char c = (char)Serial.read();

    if (c == '\n') {

      String command = serialBuffer;
      serialBuffer = "";

      processCommand(command);
    }

    else if (c != '\r') {

      if (
        serialBuffer.length() < 255
      ) {
        serialBuffer += c;
      }
      else {
        serialBuffer = "";

        Serial.println(
          "ERROR: Serial command too long"
        );
      }
    }
  }
}

// ========================================
// Read commands from ESP32-S3 via BLE
// ========================================

void readBLECommands() {

  while (bleuart.available()) {

    char c = (char)bleuart.read();

    if (c == '\n') {

      String command = bleBuffer;
      bleBuffer = "";

      processCommand(command);
    }

    else if (c != '\r') {

      if (
        bleBuffer.length() < 255
      ) {
        bleBuffer += c;
      }
      else {
        bleBuffer = "";

        Serial.println(
          "ERROR: BLE command too long"
        );
      }
    }
  }
}

// ========================================
// Read reed switch with debounce
// ========================================

void readDoorSensor(unsigned long now) {

  // HIGH = magnet away = door OPEN
  // LOW  = magnet near = door CLOSED

  bool reading =
    (digitalRead(REED_PIN) == HIGH);

  if (reading != lastReading) {

    lastChange = now;
    lastReading = reading;
  }

  if (
    (now - lastChange >= DEBOUNCE_MS) &&
    reading != doorOpen
  ) {

    doorOpen = reading;

    if (doorOpen) {
      doorOpenTime = now;
    }

    Serial.println(
      doorOpen
        ? "Door OPEN"
        : "Door CLOSED"
    );
  }
}

// ========================================
// Report door state
// ========================================

void reportDoorState(unsigned long now) {

  unsigned long openSec =
    getOpenSeconds(now);

  Serial.println(
    "--------------------------"
  );

  Serial.print("Device ID: ");
  Serial.println(deviceId);

  Serial.print("Door: ");
  Serial.println(
    doorOpen ? "OPEN" : "CLOSED"
  );

  Serial.print("Mode: ");
  Serial.println(
    manualMode ? "MANUAL" : "AUTO"
  );

  Serial.print("Open Time: ");
  Serial.print(openSec);
  Serial.println(" sec");

  Serial.print("LED: ");
  Serial.println(
    doorLedState ? "ON" : "OFF"
  );

  Serial.print("Open threshold: ");
  Serial.print(
    doorLimitMs / 1000UL
  );
  Serial.println(" sec");

  // Preserve the original BLE packet
  // format expected by the gateway.

  String packet =
    String("DOOR,") +
    (doorOpen ? "OPEN" : "CLOSED") +
    "," +
    String(openSec) +
    "," +
    (doorLedState ? "ON" : "OFF") +
    "\n";

  if (
    Bluefruit.connected() &&
    bleuart.notifyEnabled()
  ) {

    bool sent =
      sendBLEMessage(packet);

    if (sent) {

      Serial.print("BLE Sent: ");
      Serial.print(packet);
    }
    else {

      Serial.println(
        "ERROR: Door BLE send failed"
      );
    }
  }
  else {
    Serial.println(
      "BLE waiting for gateway..."
    );
  }
}

// ========================================
// Setup
// ========================================

void setup() {

  Serial.begin(115200);

  pinMode(REED_PIN, INPUT_PULLUP);
  pinMode(LED_PIN, OUTPUT);

  digitalWrite(LED_PIN, LOW);

  // Factory device ID
  uint32_t factoryId =
    NRF_FICR->DEVICEID[0];

  snprintf(
    deviceId,
    sizeof(deviceId),
    "pd-%08lx",
    (unsigned long)factoryId
  );

  // Initial door state
  doorOpen =
    (digitalRead(REED_PIN) == HIGH);

  lastReading = doorOpen;

  if (doorOpen) {
    doorOpenTime = millis();
  }

  lastChange = millis();

  updateLED(millis());

  // BLE initialization
  Bluefruit.begin();

  Bluefruit.setName(
    "PigDetector_Door"
  );

  bleuart.begin();

  Bluefruit.Advertising.addFlags(
    BLE_GAP_ADV_FLAGS_LE_ONLY_GENERAL_DISC_MODE
  );

  Bluefruit.Advertising.addTxPower();

  Bluefruit.Advertising.addService(
    bleuart
  );

  Bluefruit.ScanResponse.addName();

  Bluefruit.Advertising.restartOnDisconnect(
    true
  );

  Bluefruit.Advertising.start(0);

  Serial.println();
  Serial.println(
    "=========================="
  );

  Serial.println(
    "PigDetector Door Node"
  );

  Serial.print("Device ID: ");
  Serial.println(deviceId);

  Serial.println(
    "BLE JSON ACK Enabled"
  );

  Serial.println(
    "BLE Reliable TX Enabled"
  );

  Serial.println(
    "Initial Mode: AUTO"
  );

  Serial.println(
    "Default threshold: 30 seconds"
  );

  Serial.println(
    "=========================="
  );

  lastReport = millis();
}

// ========================================
// Main loop
// ========================================

void loop() {

  unsigned long now = millis();

  // Read physical door sensor
  readDoorSensor(now);

  // Update LED
  updateLED(now);

  // Receive commands
  readSerialCommands();
  readBLECommands();

  // Send door state every 2 seconds
  now = millis();

  if (
    now - lastReport >=
    REPORT_INTERVAL
  ) {

    lastReport = now;

    reportDoorState(now);
  }

  delay(10);
}
