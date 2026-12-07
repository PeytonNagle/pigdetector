
#include <Adafruit_TinyUSB.h>
#include <bluefruit.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <ArduinoJson.h>
#include <math.h>

// ========================================
// PigDetector nRF52840 Temperature Node
// Auto / Manual / Limits / ACK
// BLE Transmission Retry Fix
// HW-7: Command Validation Fix
// ========================================

// Hardware pins
const int SENSOR_PIN = 7;
const int LED_PIN = 5;

// Default temperature thresholds
float tempOn = 18.0f;
float tempOff = 17.0f;

// Allowed threshold range (HW-7)
const float TEMP_LIMIT_MIN = -30.0f;
const float TEMP_LIMIT_MAX = 20.0f;

// Temperature sensor
OneWire oneWire(SENSOR_PIN);
DallasTemperature sensors(&oneWire);

// BLE UART
BLEUart bleuart;

// Device state
bool ledState = false;
bool manualMode = false;
float currentTemp = DEVICE_DISCONNECTED_C;

char deviceId[16];

// Command buffers
String serialBuffer = "";
String bleBuffer = "";

// Telemetry
const unsigned long SEND_INTERVAL = 2000;
unsigned long lastSendTime = 0;

// BLE transfer configuration
const size_t BLE_CHUNK_SIZE = 20;
const unsigned long BLE_RETRY_DELAY = 60;
const unsigned long BLE_CHUNK_GAP = 80;
const unsigned long BLE_CHUNK_TIMEOUT = 3000;
const unsigned long BLE_MESSAGE_GAP = 200;

// ========================================
// LED Control
// ========================================

void applyLed() {
  digitalWrite(
    LED_PIN,
    ledState ? HIGH : LOW
  );
}

void updateAutoLed() {
  if (manualMode) {
    return;
  }

  if (currentTemp == DEVICE_DISCONNECTED_C) {
    return;
  }

  // Hysteresis:
  // LED ON when temperature >= tempOn
  // LED OFF when temperature < tempOff

  if (currentTemp >= tempOn) {
    ledState = true;
  }
  else if (currentTemp < tempOff) {
    ledState = false;
  }

  applyLed();
}

// ========================================
// Reliable BLE Transmission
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

    // Allow the BLE stack to drain
    delay(BLE_CHUNK_GAP);
  }

  return true;
}

// ========================================
// Send Command ACK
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

  doc["led"] = ledState;
  doc["tempMaxC"] = tempOn;

  String packet;

  serializeJson(doc, packet);
  packet += "\n";

  Serial.print("ACK Prepared: ");
  Serial.print(packet);

  // Give previous telemetry time to drain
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

  // Avoid immediate telemetry after ACK
  delay(BLE_MESSAGE_GAP);
  lastSendTime = millis();
}

// ========================================
// Process Incoming JSON Commands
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
    sendAck(
      "",
      false,
      "invalid"
    );

    return;
  }

  String cmdId =
    doc["cmdId"] | "";

  String targetId =
    doc["deviceId"] | "";

  String action =
    doc["action"] | "";

  // Ignore commands addressed to other devices
  if (
    targetId.length() > 0 &&
    targetId != String(deviceId)
  ) {
    Serial.println(
      "Command ignored: wrong device"
    );

    return;
  }

  // ====================================
  // setMode: auto / manual
  // ====================================

  if (action == "setMode") {
    String mode =
      doc["mode"] | "";

    if (mode == "manual") {
      manualMode = true;

      Serial.println(
        "Mode changed to MANUAL"
      );

      sendAck(cmdId, true);
    }

    else if (mode == "auto") {
      manualMode = false;

      updateAutoLed();

      Serial.println(
        "Mode changed to AUTO"
      );

      sendAck(cmdId, true);
    }

    else {
      sendAck(
        cmdId,
        false,
        "invalid"
      );
    }
  }

  // ====================================
  // setLed: manual mode only
  // ====================================

  else if (action == "setLed") {
    if (!manualMode) {
      // HW-7:
      // Use the agreed error code "auto_mode"
      sendAck(
        cmdId,
        false,
        "auto_mode"
      );

      return;
    }

    if (!doc["led"].is<bool>()) {
      sendAck(
        cmdId,
        false,
        "invalid"
      );

      return;
    }

    ledState =
      doc["led"].as<bool>();

    applyLed();

    Serial.print("Manual LED: ");
    Serial.println(
      ledState ? "ON" : "OFF"
    );

    sendAck(cmdId, true);
  }

  // ====================================
  // setLimits: temperature threshold
  // ====================================

  else if (action == "setLimits") {
    JsonVariant threshold =
      doc["limits"]["tempMaxC"];

    bool valid =
      threshold.is<float>() ||
      threshold.is<double>() ||
      threshold.is<int>() ||
      threshold.is<long>();

    if (!valid) {
      sendAck(
        cmdId,
        false,
        "invalid"
      );

      return;
    }

    float newLimit =
      threshold.as<float>();

    // HW-7:
    // Only allow -30 to +20 degrees Celsius
    if (
      !isfinite(newLimit) ||
      newLimit < TEMP_LIMIT_MIN ||
      newLimit > TEMP_LIMIT_MAX
    ) {
      sendAck(
        cmdId,
        false,
        "invalid"
      );

      return;
    }

    tempOn = newLimit;
    tempOff = newLimit - 1.0f;

    updateAutoLed();

    Serial.print(
      "Temperature ON threshold: "
    );
    Serial.println(tempOn, 2);

    Serial.print(
      "Temperature OFF threshold: "
    );
    Serial.println(tempOff, 2);

    sendAck(cmdId, true);
  }

  // ====================================
  // Unknown action
  // ====================================

  else {
    sendAck(
      cmdId,
      false,
      "invalid"
    );
  }
}

// ========================================
// Read Serial Monitor Commands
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
      if (serialBuffer.length() < 255) {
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
// Read BLE Commands from ESP32-S3
// ========================================

void readBleCommands() {
  while (bleuart.available()) {
    char c = (char)bleuart.read();

    if (c == '\n') {
      String command = bleBuffer;
      bleBuffer = "";

      processCommand(command);
    }

    else if (c != '\r') {
      if (bleBuffer.length() < 255) {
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
// Measure and Send Temperature
// ========================================

void sendTemperature() {
  sensors.requestTemperatures();

  currentTemp =
    sensors.getTempCByIndex(0);

  if (currentTemp == DEVICE_DISCONNECTED_C) {
    Serial.println(
      "ERROR: DS18B20 disconnected"
    );

    return;
  }

  updateAutoLed();

  Serial.println(
    "--------------------------"
  );

  Serial.print("Device ID: ");
  Serial.println(deviceId);

  Serial.print("Temperature: ");
  Serial.print(currentTemp, 2);
  Serial.println(" C");

  Serial.print("Mode: ");
  Serial.println(
    manualMode ? "MANUAL" : "AUTO"
  );

  Serial.print("LED: ");
  Serial.println(
    ledState ? "ON" : "OFF"
  );

  Serial.print("ON threshold: ");
  Serial.println(tempOn, 2);

  Serial.print("OFF threshold: ");
  Serial.println(tempOff, 2);

  // Keep the existing gateway-compatible packet
  String packet =
    "TEMP," +
    String(currentTemp, 2) +
    ",LED," +
    String(ledState ? "ON" : "OFF") +
    "\n";

  if (
    Bluefruit.connected() &&
    bleuart.notifyEnabled()
  ) {
    bool sent = sendBLEMessage(packet);

    if (sent) {
      Serial.print("BLE Sent: ");
      Serial.print(packet);
    }
    else {
      Serial.println(
        "ERROR: Temperature BLE send failed"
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

  pinMode(LED_PIN, OUTPUT);
  digitalWrite(LED_PIN, LOW);

  sensors.begin();

  // Generate unique factory-based device ID
  uint32_t factoryId =
    NRF_FICR->DEVICEID[0];

  snprintf(
    deviceId,
    sizeof(deviceId),
    "pd-%08lx",
    (unsigned long)factoryId
  );

  // Initialize BLE
  Bluefruit.begin();

  Bluefruit.setName(
    "PigDetector_Temp"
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
    "PigDetector Temperature Node"
  );

  Serial.print("Device ID: ");
  Serial.println(deviceId);

  Serial.println(
    "BLE Reliable TX Enabled"
  );

  Serial.println(
    "Initial Mode: AUTO"
  );

  Serial.println(
    "=========================="
  );

  lastSendTime = millis();
}

// ========================================
// Main Loop
// ========================================

void loop() {
  readSerialCommands();
  readBleCommands();

  unsigned long now = millis();

  if (
    now - lastSendTime >= SEND_INTERVAL
  ) {
    lastSendTime = now;
    sendTemperature();
  }

  delay(5);
}
