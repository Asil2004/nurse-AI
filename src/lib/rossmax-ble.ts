// Rossmax Z5 / standart BLE Blood Pressure (0x1810 / 0x2A35) + RACP va UART fallback parser

export type BpReading = {
  sys: number;
  dia: number;
  pul: number;
  rawHex?: string;
};

export type RossmaxConnection = {
  deviceName: string;
  disconnect: () => void;
};

const BP_SERVICE_UUID = 0x1810;
const BP_MEASUREMENT_CHAR_UUID = 0x2a35;
const BP_INTERMEDIATE_CUFF_CHAR_UUID = 0x2a36;
const RACP_CHAR_UUID = 0x2a52;

const OPTIONAL_SERVICES: (number | string)[] = [
  "blood_pressure",
  0x1810,
  0x180a,
  0x1805,
  0xfff0,
  0xffe0,
  "49535343-fe7d-4ae5-8fa9-9fafd205e455", // Microchip / ISSC transparent UART
  "6e400001-b5a3-f393-e0a9-e50e24dcca9e", // Nordic UART Service
];

/** IEEE-11073 16-bit SFLOAT dekodlash */
export function decodeSfloat(raw: number): number {
  if (raw === 0x07ff || raw === 0x0800 || raw === 0x0801 || raw === 0x07fe || raw === 0x0802) {
    return NaN;
  }
  let mantissa = raw & 0x0fff;
  if (mantissa >= 0x0800) mantissa -= 0x1000;
  let exponent = (raw >> 12) & 0x0f;
  if (exponent >= 0x08) exponent -= 0x10;
  return mantissa * Math.pow(10, exponent);
}

function toHex(val: DataView): string {
  const bytes: string[] = [];
  for (let i = 0; i < val.byteLength; i++) {
    bytes.push(val.getUint8(i).toString(16).padStart(2, "0").toUpperCase());
  }
  return bytes.join(" ");
}

/** Standart Bluetooth SIG 0x2A35 Blood Pressure Measurement paketini dekodlash */
export function parseBloodPressure2A35(val: DataView): BpReading | null {
  if (val.byteLength < 7) return null;

  const flags = val.getUint8(0);
  const isKpa = Boolean(flags & 0x01);
  const hasTimestamp = Boolean(flags & 0x02);
  const hasPulseRate = Boolean(flags & 0x04);

  let sys = decodeSfloat(val.getUint16(1, true));
  let dia = decodeSfloat(val.getUint16(3, true));
  if (!Number.isFinite(sys) || !Number.isFinite(dia)) return null;

  if (isKpa) {
    sys *= 7.50062;
    dia *= 7.50062;
  }

  let offset = 7; // flags(1) + sys(2) + dia(2) + map(2)
  if (hasTimestamp) offset += 7; // year(2) + month(1) + day(1) + hour(1) + min(1) + sec(1)

  let pul = 0;
  if (hasPulseRate && val.byteLength >= offset + 2) {
    const rawPul = decodeSfloat(val.getUint16(offset, true));
    if (Number.isFinite(rawPul) && rawPul > 0 && rawPul < 300) {
      pul = Math.round(rawPul);
    }
  }

  const sysRounded = Math.round(sys);
  const diaRounded = Math.round(dia);
  if (sysRounded < 40 || sysRounded > 280 || diaRounded < 20 || diaRounded > 200 || sysRounded <= diaRounded) {
    return null;
  }

  return {
    sys: sysRounded,
    dia: diaRounded,
    pul,
    rawHex: toHex(val),
  };
}

/** Standart 0x2A35 va ASCII / UART formatdagi qon bosimi paketlarini o'qish */
export function parseGenericBpPacket(val: DataView): BpReading | null {
  const std = parseBloodPressure2A35(val);
  if (std) return std;

  let text = "";
  for (let i = 0; i < val.byteLength; i++) {
    const code = val.getUint8(i);
    if (code >= 32 && code < 127) text += String.fromCharCode(code);
  }

  if (text.length >= 5) {
    const sysMatch = text.match(/SYS[:=\s]*(\d{2,3})/i);
    const diaMatch = text.match(/DIA[:=\s]*(\d{2,3})/i);
    const pulMatch = text.match(/PUL(?:SE)?[:=\s]*(\d{2,3})/i);
    if (sysMatch && diaMatch) {
      const sys = Number(sysMatch[1]);
      const dia = Number(diaMatch[1]);
      const pul = pulMatch ? Number(pulMatch[1]) : 0;
      if (sys >= 40 && sys <= 280 && dia >= 20 && dia <= 200 && sys > dia) {
        return { sys, dia, pul, rawHex: toHex(val) };
      }
    }

    const slashMatch = text.match(/(\d{2,3})\s*\/\s*(\d{2,3})(?:[^\d]+(\d{2,3}))?/);
    if (slashMatch) {
      const sys = Number(slashMatch[1]);
      const dia = Number(slashMatch[2]);
      const pul = slashMatch[3] ? Number(slashMatch[3]) : 0;
      if (sys >= 40 && sys <= 280 && dia >= 20 && dia <= 200 && sys > dia) {
        return { sys, dia, pul, rawHex: toHex(val) };
      }
    }
  }

  return null;
}

/** Rossmax Z5 (va standart BLE tonometrlar) bilan ulanish */
export async function connectRossmaxBle(opts: {
  onReading: (r: BpReading) => void;
  onStatus?: (msg: string) => void;
  onDisconnect?: () => void;
}): Promise<RossmaxConnection> {
  const bt = (navigator as any).bluetooth;
  if (!bt) {
    throw new Error("Brauzeringiz Bluetooth'ni qo'llab-quvvatlamaydi (Google Chrome yoki Edge kerak)");
  }

  opts.onStatus?.("Rossmax tonometrini qidirmoqda...");
  const device = await bt.requestDevice({
    filters: [
      { services: ["blood_pressure"] },
      { namePrefix: "ROSSMAX" },
      { namePrefix: "Rossmax" },
      { namePrefix: "BP" },
      { namePrefix: "Z5" },
      { namePrefix: "X5" },
      { namePrefix: "X3" },
      { namePrefix: "BPM" },
    ],
    optionalServices: OPTIONAL_SERVICES,
  });

  const deviceName = device.name || "Rossmax";
  let cleanedUp = false;
  let receivedReading = false;
  let racpTimer: ReturnType<typeof setTimeout> | null = null;

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (racpTimer) {
      clearTimeout(racpTimer);
      racpTimer = null;
    }
  };

  device.addEventListener("gattserverdisconnected", () => {
    cleanup();
    opts.onStatus?.("Bluetooth uzildi");
    opts.onDisconnect?.();
  });

  opts.onStatus?.(`${deviceName} ga ulanmoqda...`);
  const server = await device.gatt.connect();

  let usedStandardBp = false;

  try {
    const bpService = await server
      .getPrimaryService("blood_pressure")
      .catch(async () => await server.getPrimaryService(BP_SERVICE_UUID));

    const bpChar = await bpService
      .getCharacteristic("blood_pressure_measurement")
      .catch(async () => await bpService.getCharacteristic(BP_MEASUREMENT_CHAR_UUID));

    // MUHIM: xarakteristika listeneri startNotifications() dan OLDIN ulanishi shart,
    // aks holda tonometr saqlangan natijalarni darhol yuborganda hodisalar tushib qoladi.
    bpChar.addEventListener("characteristicvaluechanged", (event: any) => {
      const val = event?.target?.value as DataView | undefined;
      if (!val) return;
      const reading = parseGenericBpPacket(val);
      if (reading) {
        receivedReading = true;
        opts.onReading(reading);
      } else {
        opts.onStatus?.(`Noma'lum 2A35 paket: ${toHex(val)}`);
      }
    });

    await bpChar.startNotifications();
    usedStandardBp = true;

    // Ixtiyoriy: manjetdagi jonli bosim (0x2A36 - Intermediate Cuff Pressure)
    try {
      const cuffChar = await bpService
        .getCharacteristic("intermediate_cuff_pressure")
        .catch(async () => await bpService.getCharacteristic(BP_INTERMEDIATE_CUFF_CHAR_UUID));
      cuffChar.addEventListener("characteristicvaluechanged", (event: any) => {
        const val = event?.target?.value as DataView | undefined;
        if (!val || val.byteLength < 3) return;
        const flags = val.getUint8(0);
        let pressure = decodeSfloat(val.getUint16(1, true));
        if (!Number.isFinite(pressure) || pressure <= 0) return;
        if (flags & 0x01) pressure *= 7.50062;
        opts.onStatus?.(`Manjet bosimi: ${Math.round(pressure)} mmHg`);
      });
      await cuffChar.startNotifications();
    } catch {
      // Hamma qurilmalarda 0x2A36 mavjud emas
    }

    // Ixtiyoriy: RACP (0x2A52) — agar 1.2 soniya ichida ma'lumot kelmasa, oxirgi saqlangan yozuvni so'raymiz
    try {
      const racpChar = await bpService
        .getCharacteristic("record_access_control_point")
        .catch(async () => await bpService.getCharacteristic(RACP_CHAR_UUID));

      racpChar.addEventListener("characteristicvaluechanged", (event: any) => {
        const val = event?.target?.value as DataView | undefined;
        if (val && val.byteLength >= 4 && val.getUint8(0) === 0x06) {
          const respCode = val.getUint8(3);
          if (respCode === 0x06 && !receivedReading) {
            opts.onStatus?.("Saqlangan yozuv topilmadi — START bosing");
          }
        }
      });
      await racpChar.startNotifications();

      racpTimer = setTimeout(async () => {
        if (cleanedUp || receivedReading || !device.gatt?.connected) return;
        try {
          opts.onStatus?.("Oxirgi o'lchov so'ralmoqda...");
          // 0x01 = Report stored records, 0x06 = Last record
          await racpChar.writeValue(new Uint8Array([0x01, 0x06]));
        } catch {
          // Ba'zi qurilmalarda RACP yozish qo'llab-quvvatlanmaydi
        }
      }, 1200);
    } catch {
      // RACP ixtiyoriy
    }

    opts.onStatus?.("Ulangan — o'lchovni boshlang (START)");
  } catch {
    usedStandardBp = false;
  }

  // Fallback: standart 0x1810/0x2A35 topilmasa, barcha mavjud servislarni skanerlab notify/indicate ga ulanamiz
  if (!usedStandardBp) {
    const services = await server.getPrimaryServices();
    const discoveredUuids: string[] = [];
    let subscribedCount = 0;

    for (const svc of services) {
      discoveredUuids.push(String(svc.uuid).slice(0, 8));
      let chars: any[] = [];
      try {
        chars = await svc.getCharacteristics();
      } catch {
        continue;
      }

      for (const ch of chars) {
        if (!ch.properties?.notify && !ch.properties?.indicate) continue;
        try {
          ch.addEventListener("characteristicvaluechanged", (event: any) => {
            const val = event?.target?.value as DataView | undefined;
            if (!val) return;
            const reading = parseGenericBpPacket(val);
            if (reading) {
              receivedReading = true;
              opts.onReading(reading);
            } else {
              opts.onStatus?.(`BLE paket (${String(ch.uuid).slice(4, 8)}): ${toHex(val)}`);
            }
          });
          await ch.startNotifications();
          subscribedCount++;
        } catch {
          // O'qib bo'lmaydigan xarakteristikani o'tkazib yuboramiz
        }
      }
    }

    if (subscribedCount === 0) {
      cleanup();
      try {
        if (device.gatt?.connected) device.gatt.disconnect();
      } catch {}
      throw new Error(
        `Tonometr xizmatlari topilmadi (${discoveredUuids.join(", ") || "bo'sh"}). Planshet Bluetooth sozlamasidan Rossmax bilan juftlab (Pair) qayta urining.`
      );
    }

    opts.onStatus?.(`Ulangan (${discoveredUuids.join(", ")}) — o'lchov kutilmoqda...`);
  }

  return {
    deviceName,
    disconnect: () => {
      cleanup();
      try {
        if (device.gatt?.connected) device.gatt.disconnect();
      } catch {}
    },
  };
}
