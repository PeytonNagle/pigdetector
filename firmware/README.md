
# PigDetector Firmware

Firmware for the ECE 513 PigDetector IoT project.

## Hardware

- ESP32-S3: BLE-to-AWS IoT gateway
- nRF52840: Temperature sensor node
- nRF52840: Door sensor node
- DS18B20: Waterproof temperature sensor
- Reed switch: Door open/closed detection
- LEDs: Sensor status indicators

## Directory Structure

- `gateway/PigDetector_Gateway.ino` - ESP32-S3 gateway firmware
- `gateway/secrets.example.h` - Example Wi-Fi and AWS configuration
- `node/PigDetector_Temperature_Node.ino` - Temperature sensor firmware
- `node/PigDetector_Door_Node.ino` - Door sensor firmware

## Features

### Temperature Node
- DS18B20 temperature measurements
- Automatic and manual LED control
- Configurable temperature limit (-30 to 20 degrees Celsius)
- BLE UART command handling and acknowledgements

### Door Node
- Reed switch detection with debouncing
- Door-open duration tracking
- Automatic and manual LED control
- Configurable door-open threshold
- BLE UART command handling and acknowledgements

### ESP32-S3 Gateway
- Simultaneous BLE connections to both sensor nodes
- AWS IoT Core MQTT communication over TLS
- Device-specific command routing
- Command acknowledgement forwarding
- Automatic BLE reconnection
- Offline telemetry buffering and recovery
- Original timestamps preserved for recovered data

## Required Arduino Libraries

### Temperature Node
- Adafruit TinyUSB
- Adafruit Bluefruit nRF52
- OneWire
- DallasTemperature
- ArduinoJson

### Door Node
- Adafruit TinyUSB
- Adafruit Bluefruit nRF52
- ArduinoJson

### Gateway
- NimBLE-Arduino
- ArduinoJson
- MQTT library and ESP32 networking libraries

## Configuration

1. Open `gateway/secrets.example.h`.
2. Copy its contents to a local file named `secrets.h`.
3. Replace placeholder values with Wi-Fi credentials, AWS IoT endpoint, device certificate, private key, and Amazon Root CA.
4. Keep `secrets.h` private. Never commit credentials or private keys to GitHub.

## Pin Connections

### Temperature Node (nRF52840)
- DS18B20 data: D7
- LED: D5

### Door Node (nRF52840)
- Reed switch: D7 and GND
- LED: D5

## Device IDs

- Temperature: `pd-a414476f`
- Door: `pd-57fb8703`
- Gateway MQTT client ID: `pd-gw-01`

Each node builds its device ID from the nRF52840's factory ID and prints it on serial at boot. Nodes are identified by device ID in three ways:

- **Command replies:** every command reply a node sends over BLE is JSON that carries its own `deviceId`. The gateway accepts a reply only if that ID matches the node it expects on that link.
- **Commands:** each command carries the target `deviceId`. The gateway writes it only to that node's BLE link, and the node ignores any command whose `deviceId` isn't its own.
- **Readings:** the regular 2-second readings are short text lines (`TEMP,…` / `DOOR,…`) sent on the node's own BLE connection. The gateway knows which node is on each connection, adds that node's `deviceId`, and publishes the reading to `pigdetector/{deviceId}/state`.

## Testing

The firmware has been tested for:

- BLE communication from both sensor nodes
- AWS IoT MQTT telemetry publishing
- Automatic and manual LED commands
- Configurable sensor thresholds
- BLE command acknowledgements
- BLE reconnection after sensor disconnection
- Offline buffering and recovery after an interrupted Wi-Fi connection

## Security

Wi-Fi passwords, AWS IoT certificates, and private keys must only be stored locally in `secrets.h`.
