// Web Serial API orqali ESP32 ga Wi-Fi va Token yozish
export interface Esp32Config {
  ssid: string;
  pass: string;
  deviceId: string;
  token: string;
}

export async function flashConfigToEsp32(config: Esp32Config, onProgress?: (msg: string) => void): Promise<boolean> {
  if (!("serial" in navigator)) {
    throw new Error("Sizning brauzeringiz Web Serial'ni qo'llab-quvvatlamaydi (Google Chrome yoki Edge ishlatish tavsiya etiladi)");
  }

  onProgress?.("USB portni tanlang...");
  const port = await (navigator as any).serial.requestPort();

  onProgress?.("Port ochilmoqda (115200 baud)...");
  try {
    await port.open({ baudRate: 115200 });
  } catch (err: any) {
    throw new Error(
      "USB portni ochib bo'lmadi (port band bo'lishi mumkin — Arduino IDE Serial Monitor ni yoping): " +
        (err?.message || String(err))
    );
  }

  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  let confirmed = false;
  let stopReading = false;

  try {
    // ESP32 DevKit port ochilganda DTR/RTS tufayli qayta yuklanishi mumkin — signallarni bo'shatamiz
    try {
      await port.setSignals({ dataTerminalReady: false, requestToSend: false });
    } catch {}

    onProgress?.("ESP32 tayyorlanmoqda (1.5s)...");
    await new Promise((r) => setTimeout(r, 1500));

    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    reader = port.readable.getReader();
    writer = port.writable.getWriter();

    let rxBuffer = "";
    const readLoop = (async () => {
      try {
        while (!stopReading && reader) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) {
            rxBuffer += decoder.decode(value, { stream: true });
            if (rxBuffer.includes('"status":"ok"') || rxBuffer.includes("NVS xotiraga saqlandi")) {
              confirmed = true;
              break;
            }
            if (rxBuffer.length > 4096) {
              rxBuffer = rxBuffer.slice(-1024);
            }
          }
        }
      } catch {
        // Port yopilganda yoki bekor qilinganda normal holat
      }
    })();

    const payloadObj: Record<string, string> = { cmd: "set_config" };
    if (config.ssid.trim()) payloadObj.ssid = config.ssid.trim();
    if (config.pass) payloadObj.pass = config.pass;
    if (config.deviceId.trim()) payloadObj.device_id = config.deviceId.trim();
    if (config.token.trim()) payloadObj.token = config.token.trim();

    // Oldingi chiqindi baytlarni tozalash uchun boshiga va oxiriga \n qo'shamiz
    const payloadBytes = encoder.encode("\n" + JSON.stringify(payloadObj) + "\n");

    // ESP32 tasdiq ("status":"ok") qaytarguncha har 800ms da qayta yuboramiz (12 soniyagacha)
    const maxAttempts = 15;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (confirmed) break;
      onProgress?.(`Sozlamalar yuborilmoqda (${attempt}/${maxAttempts})...`);
      await writer.write(payloadBytes);

      const waitUntil = Date.now() + 800;
      while (!confirmed && Date.now() < waitUntil) {
        await new Promise((r) => setTimeout(r, 100));
      }
    }

    stopReading = true;
    try {
      await reader.cancel();
    } catch {}
    await readLoop;

    if (!confirmed) {
      throw new Error(
        "ESP32 dan tasdiq javobi kelmadi. To'g'ri COM port tanlanganini, ESP32 da yangi mikrodastur borligini va Arduino Serial Monitor yopiqligini tekshiring."
      );
    }

    onProgress?.("Tasdiqlandi! Sozlamalar ESP32 xotirasiga yozildi, qurilma qayta ishga tushmoqda...");
    await new Promise((r) => setTimeout(r, 600));
    return true;
  } finally {
    stopReading = true;
    if (reader) {
      try {
        await reader.cancel();
      } catch {}
      try {
        reader.releaseLock();
      } catch {}
    }
    if (writer) {
      try {
        writer.releaseLock();
      } catch {}
    }
    try {
      await port.close();
    } catch {}
  }
}
