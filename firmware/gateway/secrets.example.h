
#ifndef PIGDETECTOR_SECRETS_H
#define PIGDETECTOR_SECRETS_H

// ========================================
// PigDetector ESP32-S3 Gateway
// Example Configuration File
// ========================================
//
// Copy this file to "secrets.h" before
// compiling the gateway firmware.
//
// Replace the placeholders with your
// own Wi-Fi and AWS IoT Core credentials.
//
// NEVER commit secrets.h, passwords,
// device certificates or private keys.
// ========================================

// Wi-Fi credentials
const char* WIFI_SSID = "YOUR_WIFI_SSID";
const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";

// AWS IoT Core settings
const char* AWS_ENDPOINT =
  "YOUR_AWS_ENDPOINT-ats.iot.us-west-1.amazonaws.com";

const int AWS_PORT = 8883;

const char* AWS_CLIENT_ID = "pd-gw-01";

// Amazon Root CA
// Paste the trusted Amazon Root CA certificate
// into your local secrets.h file.
const char* AWS_ROOT_CA = R"PEM(
-----BEGIN CERTIFICATE-----
PASTE_AMAZON_ROOT_CA_HERE
-----END CERTIFICATE-----
)PEM";

// AWS IoT device certificate
// Paste your own AWS IoT device certificate
// into your local secrets.h file.
const char* AWS_DEVICE_CERT = R"PEM(
-----BEGIN CERTIFICATE-----
PASTE_DEVICE_CERTIFICATE_HERE
-----END CERTIFICATE-----
)PEM";

// AWS IoT device private key
// Never share or commit the actual private key.
const char* AWS_PRIVATE_KEY = R"PEM(
-----BEGIN PRIVATE KEY-----
PASTE_PRIVATE_KEY_HERE
-----END PRIVATE KEY-----
)PEM";

#endif
