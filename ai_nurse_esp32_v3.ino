/**********************************************************************
 *  AI NURSE — ESP32 SMART CABIN FIRMWARE  (v4, Kiosk & Web-Serial Ready)
 *  Board: ESP32 Dev Module  |  Arduino IDE (ESP32 core 2.x/3.x)
 *
 *  Xususiyatlar:
 *   • MAX30105  → BPM + SpO2 (real-time, SparkFun algoritmi)
 *   • AHT10     → Havo harorati + namlik (I2C 0x38)
 *   • NTC 10K   → Suv harorati (PIN 34) + isitgich relyesi (PIN 18, hysterezis)
 *   • XKC-Y28   → Suyuqlik sensori (PIN 25) + servo klapan (PIN 13)
 *   • Antiseptik relyesi (PIN 19) — Planshet/Web buyrug'i orqali
 *   • Buzzer (PIN 33) — alerts_armed bo'lganda ogohlantirish signali
 *   • Web Serial (USB) → Wi-Fi SSID, Parol, Device ID va Tokenni
 *     Admin paneldan to'g'ridan-to'g'ri o'rnatish va NVS (Flash) xotirada saqlash!
 *   • Wi-Fi aloqasi doimiy va uzluksiz (BLE olib tashlangan, planshetga ko'chirilgan)
 *
 *  KUTUBXONALAR (Library Manager orqali o'rnating):
 *   - ArduinoJson (by Benoit Blanchon, v6 yoki v7)
 *   - Adafruit AHTX0 (+ Adafruit Unified Sensor)
 *   - SparkFun MAX3010x Pulse and Proximity Sensor Library
 *   - ESP32Servo
 **********************************************************************/

#include <Wire.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <Preferences.h>
#include <Adafruit_AHTX0.h>
#include "MAX30105.h"
#include "spo2_algorithm.h"
#include <ESP32Servo.h>

// ========================= DEFAULT SOZLAMALAR =========================
#define DEFAULT_WIFI_SSID    "cail"
#define DEFAULT_WIFI_PASS    "12345678"
#define DEFAULT_DEVICE_ID    "box1"
#define DEFAULT_PAIRING_TOKEN "6fe0f0ab6c104b109446120681afcad9"

#define API_HOST             "nurse-ai.onrender.com"
#define API_PORT             443
#define API_PATH             "/api/public/device/vitals"
#define CLOUD_PERIOD_MS      100   // 0.1 soniya (tezkor yangilanish)

// ---- Pinlar ----
#define PIN_BUZZER           33
#define PIN_LIQUID           25
#define PIN_HEATER_RELAY     18
#define PIN_ANTISEPTIC       19
#define PIN_SERVO            13
#define PIN_NTC              34
#define PIN_SDA              21
#define PIN_SCL              22

// ---- NTC Parametrlari ----
#define NTC_R_SERIES         10000.0f
#define NTC_R_NOMINAL        10000.0f
#define NTC_T_NOMINAL        25.0f
#define NTC_BETA             3950.0f
#define ADC_MAX              4095.0f

// NTC kuchlanish manbai (millivoltda):
// - Agar NTC bo'lgichi 5V (VIN) ga ulangan bo'lsa: 5000.0f
// - Agar NTC bo'lgichi 3.3V ga ulangan bo'lsa:     3300.0f
#define NTC_VCC_MV           5000.0f

// Ulanish sxemasi:
// true:  VCC -> 10k Rezistor -> PIN 34 -> NTC -> GND (Ko'p tarqalgan)
// false: VCC -> NTC -> PIN 34 -> 10k Rezistor -> GND
#define NTC_CONNECTED_TO_GND true

#define LIQUID_PRESENT_LEVEL LOW
#define SERVO_IDLE_DEG       0
#define SERVO_RUN_DEG        90

// ========================= KALIT (RELE MODULI — ACTIVE-LOW) =========================
// Oddiy 5V/3.3V rele modullari (PIN 18 isitgich va PIN 19 antiseptik):
// IN = LOW (0V) berilganda rele YOQILADI.
// IN = HIGH (3.3V) berilganda rele O'CHIRILADI.
#define SWITCH_ON            LOW    // Active-LOW rele uchun LOW (0) = YOQISH
#define SWITCH_OFF           HIGH   // Active-LOW rele uchun HIGH (1) = O'CHIRISH
#define RELAY_ON             SWITCH_ON
#define RELAY_OFF            SWITCH_OFF

// ========================= GLOBAL HOZIRGI HOLAT =========================
Preferences preferences;

String wifi_ssid     = DEFAULT_WIFI_SSID;
String wifi_pass     = DEFAULT_WIFI_PASS;
String device_id     = DEFAULT_DEVICE_ID;
String pairing_token = DEFAULT_PAIRING_TOKEN;

Adafruit_AHTX0 aht;
MAX30105        maxSensor;
Servo             antisepticServo;

SemaphoreHandle_t i2cMutex;
SemaphoreHandle_t stateMutex;

struct Vitals {
  float bpm        = 0;
  float spo2       = 0;
  float airTemp    = 0;
  float humidity   = 0;
  float waterTemp  = 0;
  bool  liquidEmpty = false;
} vitals;

volatile bool  alertsArmed         = false;
volatile bool  antisepticRunning   = false;
volatile int   antisepticDurationS = 15;
volatile float heaterOffC          = 37.0f; // Saytdan beriladigan yuqori o'chirish harorati
volatile bool  heaterManualOn      = false; // Saytdagi tugma orqali qizdirish (pastki chegara yo'q)
volatile bool  wifiReady           = false;

TaskHandle_t            cloudTaskHandle     = NULL;
volatile unsigned long  antisepticStartedMs = 0;
bool           maxSensorOk         = false;
bool           ahtOk               = false;

// ========================= YORDAMCHI FUNKSIYALAR =========================
inline void beep(int ms) {
  digitalWrite(PIN_BUZZER, HIGH);
  delay(ms);
  digitalWrite(PIN_BUZZER, LOW);
}

float readNtcTempC() {
  uint32_t mvAcc = 0;
  for (int i = 0; i < 16; i++) {
    mvAcc += analogReadMilliVolts(PIN_NTC);
    delay(1);
  }
  float mv = mvAcc / 16.0f;
  if (mv < 5.0f || mv >= NTC_VCC_MV - 5.0f) return 0.0f;

#if NTC_CONNECTED_TO_GND
  // VCC -> 10k Rezistor -> PIN 34 -> NTC -> GND
  // Harorat oshganda NTC qarshiligi pasayadi -> mv pasayadi -> r2 pasayadi -> tempC OSHADI
  float r2 = NTC_R_SERIES * mv / (NTC_VCC_MV - mv);
#else
  // VCC -> NTC -> PIN 34 -> 10k Rezistor -> GND
  float r2 = NTC_R_SERIES * (NTC_VCC_MV - mv) / mv;
#endif

  if (r2 <= 0.0f) return 0.0f;
  float tK = 1.0f / (1.0f / (NTC_T_NOMINAL + 273.15f)
             + (1.0f / NTC_BETA) * logf(r2 / NTC_R_NOMINAL));
  float tempC = tK - 273.15f;

  static unsigned long lastNtcLog = 0;
  if (millis() - lastNtcLog > 3000) {
    lastNtcLog = millis();
    Serial.printf("[NTC 10K] mV: %.0f | R_ntc: %.0f Ohm | Harorat: %.1f C (VCC=%.0fmV)\n",
                  mv, r2, tempC, NTC_VCC_MV);
  }

  return constrain(tempC, -10.0f, 100.0f);
}

void startAntiseptic(int durationS) {
  if (durationS < 1) durationS = 1;
  if (durationS > 600) durationS = 600;
  antisepticDurationS = durationS;
  digitalWrite(PIN_ANTISEPTIC, SWITCH_ON);
  antisepticServo.write(SERVO_RUN_DEG);
  antisepticStartedMs = millis();
  antisepticRunning = true;
  Serial.printf("[ANTISEPTIK] Ishga tushdi: %d s (RELE 19: LOW)\n", durationS);
}

void stopAntiseptic() {
  digitalWrite(PIN_ANTISEPTIC, SWITCH_OFF);
  antisepticServo.write(SERVO_IDLE_DEG);
  antisepticRunning = false;
  Serial.println("[ANTISEPTIK] To'xtatildi (RELE 19: HIGH)");
}

void updateAntiseptic() {
  if (antisepticRunning &&
      millis() - antisepticStartedMs >= (unsigned long)antisepticDurationS * 1000UL) {
    stopAntiseptic();
    Serial.println("[ANTISEPTIK] Ish yakunlandi");
  }
}

// ========================= PREFERENCES (FLASH SAQLASH) =========================
void loadConfig() {
  preferences.begin("ai_nurse", false);
  wifi_ssid     = preferences.getString("ssid", DEFAULT_WIFI_SSID);
  wifi_pass     = preferences.getString("pass", DEFAULT_WIFI_PASS);
  device_id     = preferences.getString("dev_id", DEFAULT_DEVICE_ID);
  pairing_token = preferences.getString("token", DEFAULT_PAIRING_TOKEN);
  preferences.end();
  Serial.println("[CONFIG] Xotiradan yuklandi:");
  Serial.printf("  SSID: %s\n  DevID: %s\n  Token: %s\n", wifi_ssid.c_str(), device_id.c_str(), pairing_token.c_str());
}

void saveConfig(String newSsid, String newPass, String newDevId, String newToken) {
  newSsid.trim();
  newDevId.trim();
  newToken.trim();
  preferences.begin("ai_nurse", false);
  if (newSsid.length() > 0)   preferences.putString("ssid", newSsid);
  if (newPass.length() > 0)   preferences.putString("pass", newPass);
  if (newDevId.length() > 0)  preferences.putString("dev_id", newDevId);
  if (newToken.length() > 0)  preferences.putString("token", newToken);
  preferences.end();
  Serial.println("[CONFIG] Yangi sozlamalar NVS xotiraga saqlandi!");
}

// ========================= WEB SERIAL (USB ORQALI SOZLASH) =========================
void handleSerialCommands() {
  if (Serial.available()) {
    String input = Serial.readStringUntil('\n');
    input.trim();
    if (input.startsWith("{") && input.endsWith("}")) {
      StaticJsonDocument<512> doc;
      DeserializationError err = deserializeJson(doc, input);
      if (!err) {
        String cmd = doc["cmd"] | "";
        if (cmd == "set_config") {
          String s = doc["ssid"] | "";
          String p = doc["pass"] | "";
          String d = doc["device_id"] | "";
          String t = doc["token"] | "";
          saveConfig(s, p, d, t);
          Serial.println("{\"status\":\"ok\",\"message\":\"Sozlamalar saqlandi. Qayta ishga tushmoqda...\"}");
          delay(500);
          ESP.restart();
        } else if (cmd == "get_info") {
          StaticJsonDocument<256> resp;
          resp["status"] = "ok";
          resp["device_id"] = device_id;
          resp["ssid"] = wifi_ssid;
          resp["wifi_connected"] = (WiFi.status() == WL_CONNECTED);
          resp["ip"] = WiFi.localIP().toString();
          String out;
          serializeJson(resp, out);
          Serial.println(out);
        } else if (cmd == "test_relays" || cmd == "test_mosfet") {
          Serial.println("{\"status\":\"ok\",\"message\":\"MOSFET 18 va 19 sinovi boshlandi...\"}");
          digitalWrite(PIN_HEATER_RELAY, SWITCH_ON);
          delay(500);
          digitalWrite(PIN_HEATER_RELAY, SWITCH_OFF);
          delay(200);
          digitalWrite(PIN_ANTISEPTIC, SWITCH_ON);
          delay(500);
          digitalWrite(PIN_ANTISEPTIC, SWITCH_OFF);
          Serial.println("{\"status\":\"ok\",\"message\":\"MOSFET sinovi muvaffaqiyatli!\"}");
        } else if (cmd == "toggle_heater") {
          heaterManualOn = !heaterManualOn;
          digitalWrite(PIN_HEATER_RELAY, heaterManualOn ? SWITCH_ON : SWITCH_OFF);
          Serial.printf("{\"status\":\"ok\",\"heater_manual_on\":%s}\n", heaterManualOn ? "true" : "false");
        }
      }
    }
  }
}

// ========================= WIFI =========================
void wifiConnect() {
  WiFi.mode(WIFI_STA);
  WiFi.begin(wifi_ssid.c_str(), wifi_pass.c_str());
  Serial.printf("[WIFI] Ulanmoqda: %s", wifi_ssid.c_str());
  unsigned long t0 = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t0 < 15000) {
    delay(300);
    Serial.print(".");
    handleSerialCommands();
  }
  wifiReady = (WiFi.status() == WL_CONNECTED);
  if (wifiReady) {
    Serial.print("  OK! IP: ");
    Serial.println(WiFi.localIP());
  } else {
    Serial.println("  XATO (Ulana olmadi)");
  }
}

// ========================= CLOUD POST =========================
WiFiClientSecure cloudClient;
HTTPClient       cloudHttp;
bool             cloudClientConfigured = false;

bool cloudPostOnce() {
  if (WiFi.status() != WL_CONNECTED) {
    wifiReady = false;
    cloudClient.stop();
    return false;
  }
  wifiReady = true;

  if (!cloudClientConfigured) {
    cloudClient.setInsecure();
    cloudHttp.setReuse(true);
    cloudClientConfigured = true;
  }

  String url = String("https://") + API_HOST + API_PATH;
  if (!cloudHttp.begin(cloudClient, url)) return false;

  cloudHttp.setTimeout(2500);
  cloudHttp.addHeader("Content-Type", "application/json");
  cloudHttp.addHeader("x-device-id", device_id);
  cloudHttp.addHeader("x-device-token", pairing_token);

  Vitals v;
  if (xSemaphoreTake(stateMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
    v = vitals;
    xSemaphoreGive(stateMutex);
  }

  StaticJsonDocument<512> doc;
  if (v.bpm > 0)       doc["bpm"]       = (int)v.bpm;
  if (v.spo2 > 0)      doc["spo2"]      = (int)v.spo2;
  if (v.airTemp != 0)  doc["air_temp"]  = v.airTemp;
  if (v.humidity != 0) doc["humidity"]  = v.humidity;
  if (v.waterTemp != 0) doc["water_temp"] = v.waterTemp;
  doc["liquid_empty"] = v.liquidEmpty;

  String body;
  serializeJson(doc, body);

  int code = cloudHttp.POST(body);
  bool ok = (code == 200);
  if (ok) {
    String resp = cloudHttp.getString();
    StaticJsonDocument<512> rdoc;
    DeserializationError err = deserializeJson(rdoc, resp);
    if (!err) {
      if (rdoc["start_antiseptic"] == true && !antisepticRunning) {
        int d = rdoc["antiseptic_duration_s"] | (int)antisepticDurationS;
        startAntiseptic(d);
      }
      if (rdoc.containsKey("antiseptic_duration_s") && !antisepticRunning)
        antisepticDurationS = rdoc["antiseptic_duration_s"] | (int)antisepticDurationS;
      if (rdoc.containsKey("heater_off_c"))     heaterOffC = rdoc["heater_off_c"] | (float)heaterOffC;
      if (rdoc.containsKey("heater_manual_on")) heaterManualOn = rdoc["heater_manual_on"].as<bool>();
      if (rdoc.containsKey("alerts_armed"))     alertsArmed = rdoc["alerts_armed"].as<bool>();
    }
  } else {
    Serial.printf("[CLOUD] POST xatosi: %d\n", code);
    cloudClient.stop();
  }
  cloudHttp.end(); // setReuse(true) sababli TLS ulanish ochiq qoladi, faqat headerlar tozalanadi
  return ok;
}

void cloudTask(void *pv) {
  unsigned long lastPost = 0;
  for (;;) {
    if (wifiReady && millis() - lastPost >= CLOUD_PERIOD_MS) {
      lastPost = millis();
      cloudPostOnce();
    } else if (!wifiReady && millis() - lastPost >= 5000) {
      lastPost = millis();
      wifiConnect();
    }
    vTaskDelay(pdMS_TO_TICKS(20));
  }
}

// ========================= SENSORLAR =========================
#define HR_BUFFER_LEN 100

void sensorTask(void *pv) {
  uint32_t irBuf[HR_BUFFER_LEN];
  uint32_t redBuf[HR_BUFFER_LEN];
  int32_t  spo2, hr; int8_t spo2Ok, hrOk;
  bool fingerLast = false;
  unsigned long lastMaxRetry = 0;

  for (;;) {
    if (!maxSensorOk && millis() - lastMaxRetry > 4000) {
      lastMaxRetry = millis();
      if (xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
        maxSensorOk = maxSensor.begin(Wire, I2C_SPEED_FAST);
        if (maxSensorOk) {
          maxSensor.setup(60, 4, 2, 100, 411, 4096);
          Serial.println("[MAX30105] Ulanganligi aniqlandi va ishga tushdi!");
        }
        xSemaphoreGive(i2cMutex);
      }
    }

    if (maxSensorOk) {
      if (xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(200)) == pdTRUE) {
        bool finger = maxSensor.getIR() > 50000;
        if (finger) {
          for (int i = 0; i < HR_BUFFER_LEN; i++) {
            while (maxSensor.available() == false) maxSensor.check();
            redBuf[i] = maxSensor.getRed();
            irBuf[i]  = maxSensor.getIR();
            maxSensor.nextSample();
          }
          maxim_heart_rate_and_oxygen_saturation(
            irBuf, HR_BUFFER_LEN, redBuf,
            &spo2, &spo2Ok, &hr, &hrOk);
          xSemaphoreGive(i2cMutex);
          if (xSemaphoreTake(stateMutex, pdMS_TO_TICKS(150)) == pdTRUE) {
            if (hrOk && hr > 30 && hr < 220)        vitals.bpm  = hr;
            if (spo2Ok && spo2 > 70 && spo2 <= 100) vitals.spo2 = spo2;
            xSemaphoreGive(stateMutex);
          }
          fingerLast = true;
        } else {
          maxSensor.nextSample();
          xSemaphoreGive(i2cMutex);
          if (fingerLast) {
            if (xSemaphoreTake(stateMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
              vitals.bpm = 0; vitals.spo2 = 0;
              xSemaphoreGive(stateMutex);
            }
            fingerLast = false;
          }
        }
      }
    }
    vTaskDelay(pdMS_TO_TICKS(40));
  }
}

void envTask(void *pv) {
  unsigned long lastAhtRetry = 0;
  unsigned long lastAhtRead  = 0;
  unsigned long lastAhtLog   = 0;
  unsigned long lastBeepMs   = 0;
  for (;;) {
    // --- AHT10 (har 500ms da o'qiladi) ---
    if (!ahtOk && millis() - lastAhtRetry > 4000) {
      lastAhtRetry = millis();
      if (xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
        ahtOk = aht.begin(&Wire);
        if (ahtOk) Serial.println("[AHT10] Ulanganligi aniqlandi va ishga tushdi!");
        xSemaphoreGive(i2cMutex);
      }
    }

    if (ahtOk && millis() - lastAhtRead >= 500) {
      lastAhtRead = millis();
      if (xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(200)) == pdTRUE) {
        sensors_event_t humidity, temp;
        bool ok = aht.getEvent(&humidity, &temp);
        xSemaphoreGive(i2cMutex);
        if (ok) {
          if (xSemaphoreTake(stateMutex, pdMS_TO_TICKS(150)) == pdTRUE) {
            vitals.airTemp  = temp.temperature;
            vitals.humidity = humidity.relative_humidity;
            xSemaphoreGive(stateMutex);
          }
          if (millis() - lastAhtLog > 3000) {
            lastAhtLog = millis();
            Serial.printf("[AHT10] Xona harorati: %.1f C | Namlik: %.1f %%\n",
                          temp.temperature, humidity.relative_humidity);
          }
        }
      }
    }

    // --- NTC suv harorati (har 100ms da yangilanadi) ---
    float wt = readNtcTempC();
    if (xSemaphoreTake(stateMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
      vitals.waterTemp = wt;
      xSemaphoreGive(stateMutex);
    }

    // --- Isitgich boshqaruvi (RELE MODULI, PIN 18) ---
    // Pastki chegara olib tashlangan: qizdirish FAQAT sayt tugmasi (heaterManualOn == true) bosilganda ishlaydi.
    // Suv harorati saytdan berilgan yuqori chegaraga (heaterOffC) yetganda avtomatik O'CHADI.
    bool shouldHeat = false;
    if (heaterManualOn) {
      if (wt >= heaterOffC) {
        shouldHeat = false;
        heaterManualOn = false; // Yuqori haroratga yetdi -> qizdirishni to'xtatamiz
        Serial.printf("[RELE 18] Belgilangan yuqori haroratga (%.1f C >= %.1f C) yetdi -> AVTO O'CHDI!\n",
                      wt, heaterOffC);
      } else {
        shouldHeat = true;
      }
    }

    // Mutlaq favqulodda xavfsizlik chegarasi (qaynab ketishning oldini olish)
    if (wt >= 90.0f) {
      shouldHeat = false;
      heaterManualOn = false;
    }

    static bool heaterState = false;
    static unsigned long lastHeaterCheck = 0;
    if (millis() - lastHeaterCheck > 3000) {
      lastHeaterCheck = millis();
      Serial.printf("[RELE 18 / ISITGICH] Suv: %.1f C | O'chirish chegarasi: %.1f C | Sayt tugmasi: %s | Holat: %s\n",
                    wt, heaterOffC, heaterManualOn ? "YOQILGAN" : "O'CHIQ", heaterState ? "LOW (YOQIQ)" : "HIGH (O'CHIQ)");
    }

    if (shouldHeat && !heaterState) {
      heaterState = true;
      digitalWrite(PIN_HEATER_RELAY, SWITCH_ON);
      Serial.printf("[RELE 18] ISITGICH YOQILDI (Sayt tugmasi, maqsad: %.1f C, PIN 18 -> LOW (YOQIQ))\n", heaterOffC);
    } else if (!shouldHeat && heaterState) {
      heaterState = false;
      digitalWrite(PIN_HEATER_RELAY, SWITCH_OFF);
      Serial.println("[RELE 18] ISITGICH O'CHIRILDI (PIN 18 -> HIGH (O'CHIQ))");
    }

    // --- Suyuqlik datchigi (XKC-Y28, PIN 25) ---
    int rawLiquid = digitalRead(PIN_LIQUID);
    bool present = (rawLiquid == LIQUID_PRESENT_LEVEL);
    bool empty = !present;

    static int lastRaw = -1;
    if (rawLiquid != lastRaw) {
      lastRaw = rawLiquid;
      Serial.printf("[LIQUID] Sensor PIN 25: %d -> Suyuqlik: %s\n", 
                    rawLiquid, present ? "BOR (Normal)" : "TUGADI (Signal!)");
    }

    if (xSemaphoreTake(stateMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
      vitals.liquidEmpty = empty;
      xSemaphoreGive(stateMutex);
    }

    if (alertsArmed && empty) {
      antisepticServo.write(SERVO_RUN_DEG);
      if (millis() - lastBeepMs >= 2000) {
        lastBeepMs = millis();
        beep(120);
      }
    } else {
      if (!antisepticRunning) antisepticServo.write(SERVO_IDLE_DEG);
    }

    vTaskDelay(pdMS_TO_TICKS(100));
  }
}

// ========================= SETUP =========================
void setup() {
  Serial.begin(115200);
  Serial.setTimeout(100);
  delay(300);
  Serial.println("\n--- AI NURSE CABIN FIRMWARE (v4) ---");
  handleSerialCommands();

  pinMode(PIN_BUZZER, OUTPUT);       digitalWrite(PIN_BUZZER, LOW);
  pinMode(PIN_HEATER_RELAY, OUTPUT); digitalWrite(PIN_HEATER_RELAY, SWITCH_OFF);
  pinMode(PIN_ANTISEPTIC, OUTPUT);   digitalWrite(PIN_ANTISEPTIC, SWITCH_OFF);
  pinMode(PIN_LIQUID, INPUT_PULLUP);
  analogReadResolution(12);
  analogSetPinAttenuation(PIN_NTC, ADC_11db);

  // Rele modullari (Active-LOW) ishga tushish testi
  Serial.println("[RELE TEST] PIN 18 va 19 sinovi boshlandi...");
  digitalWrite(PIN_HEATER_RELAY, SWITCH_ON);
  delay(250);
  digitalWrite(PIN_HEATER_RELAY, SWITCH_OFF);
  delay(100);
  digitalWrite(PIN_ANTISEPTIC, SWITCH_ON);
  delay(250);
  digitalWrite(PIN_ANTISEPTIC, SWITCH_OFF);
  Serial.println("[RELE TEST] Tugadi (Relelar dastlabki holatda O'CHIQ).\n");

  Wire.begin(PIN_SDA, PIN_SCL);
  Wire.setClock(400000);

  i2cMutex   = xSemaphoreCreateMutex();
  stateMutex = xSemaphoreCreateMutex();

  // Sozlamalarni xotiradan yuklash
  loadConfig();

  // Servo
  antisepticServo.setPeriodHertz(50);
  antisepticServo.attach(PIN_SERVO, 500, 2400);
  antisepticServo.write(SERVO_IDLE_DEG);

  // AHT10
  ahtOk = aht.begin(&Wire);
  Serial.println(ahtOk ? "[AHT10] Tayyor" : "[AHT10] Topilmadi");

  // MAX30105
  maxSensorOk = maxSensor.begin(Wire, I2C_SPEED_FAST);
  if (maxSensorOk) {
    maxSensor.setup(60, 4, 2, 100, 411, 4096);
    Serial.println("[MAX30105] Tayyor");
  } else Serial.println("[MAX30105] Topilmadi");

  // Wi-Fi ulanish
  wifiConnect();

  // FreeRTOS Tasklar
  xTaskCreatePinnedToCore(sensorTask, "sensors", 8192, NULL, 3, NULL, 1);
  xTaskCreatePinnedToCore(envTask,    "env",     6144, NULL, 2, NULL, 1);
  xTaskCreatePinnedToCore(cloudTask,  "cloud",   8192, NULL, 2, &cloudTaskHandle, 0);

  beep(80); delay(60); beep(80);
}

void loop() {
  updateAntiseptic();
  handleSerialCommands(); // USB orqali keladigan buyruqlarni doimiy eshitib turish
  delay(20);
}
