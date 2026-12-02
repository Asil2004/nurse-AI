import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

const BodySchema = z.object({
  bpm: z.number().optional(),
  spo2: z.number().optional(),
  systolic: z.number().optional(),
  diastolic: z.number().optional(),
  air_temp: z.number().optional(),
  humidity: z.number().optional(),
  water_temp: z.number().optional(),
  liquid_empty: z.boolean().optional(),
});

// 0.1s tezkor so'rovlarda tarixiy jadvallar to'lib ketmasligi uchun eng so'nggi yozish vaqtlarini eslab turamiz
const lastHistoryInsertMs = new Map<string, number>();
const activeLiquidAlertDevices = new Set<string>();
const HISTORY_INSERT_INTERVAL_MS = 5_000;

export const Route = createFileRoute("/api/public/device/vitals")({
  server: {
    handlers: {
      OPTIONS: async () => new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "content-type, x-device-id, x-device-token",
        },
      }),
      POST: async ({ request }) => {
        const cors = { "Access-Control-Allow-Origin": "*", "Content-Type": "application/json" };
        const deviceId = request.headers.get("x-device-id")?.trim();
        const token = request.headers.get("x-device-token")?.trim();
        if (!deviceId || !token) {
          return new Response(JSON.stringify({ error: "Missing device credentials" }), { status: 401, headers: cors });
        }
        const raw = await request.json().catch(() => null);
        const parsed = BodySchema.safeParse(raw);
        if (!parsed.success) {
          return new Response(JSON.stringify({ error: "Invalid body", details: parsed.error.issues }), { status: 400, headers: cors });
        }
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const { data: device, error } = await supabaseAdmin.from("devices").select("*").eq("device_id", deviceId).maybeSingle();
        if (error || !device || device.pairing_token?.trim() !== token) {
          console.error(`[API Vitals 401] DevId: "${deviceId}", Token: "${token}", DB Token: "${device?.pairing_token}", Error:`, error);
          return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: cors });
        }
        const b = parsed.data;
        const nowIso = new Date().toISOString();
        const nowMs = Date.now();

        let patientId: string | null = device.assigned_patient_id ?? null;
        if (!patientId) {
          const { data: pList } = await supabaseAdmin
            .from("patients")
            .select("id")
            .eq("device_id", deviceId)
            .order("updated_at", { ascending: false })
            .limit(1);
          if (pList?.[0]?.id) {
            patientId = pList[0].id;
            await supabaseAdmin.from("devices").update({ assigned_patient_id: patientId, last_seen_at: nowIso }).eq("device_id", deviceId);
          } else {
            await supabaseAdmin.from("devices").update({ last_seen_at: nowIso }).eq("device_id", deviceId);
          }
        } else {
          await supabaseAdmin.from("devices").update({ last_seen_at: nowIso }).eq("device_id", deviceId);
        }

        const dev = device as { bp_measure_requested?: boolean; antiseptic_start_requested?: boolean; antiseptic_duration_s?: number; heater_off_c?: number; heater_manual_on?: boolean; alerts_armed?: boolean };
        const heaterOffC = Number(dev.heater_off_c ?? 37);
        const alertsArmed = Boolean(dev.alerts_armed);

        if (!alertsArmed) {
          activeLiquidAlertDevices.delete(deviceId);
        }

        let prevHeaterManualOn = false;
        let autoTurnedOffHeater = false;
        const dbTasks: PromiseLike<unknown>[] = [];

        if (patientId) {
          const { data: pData } = await supabaseAdmin.from("patients").select("current_vitals").eq("id", patientId).maybeSingle();
          const prevVitals = (pData?.current_vitals as any) || {};
          prevHeaterManualOn = Boolean(prevVitals.heaterManualOn || dev.heater_manual_on);

          const effectiveWaterTemp = b.water_temp !== undefined ? b.water_temp : (prevVitals.waterTemp || 0);

          // Agar isitish yoqiq bo'lib, suv harorati yuqori chegaraga (heaterOffC) yetsa -> avtomatik o'chiramiz
          let nextHeaterStartedAt: string | null = prevVitals.heaterStartedAt ?? null;
          let nextHeaterStoppedAt: string | null = prevVitals.heaterStoppedAt ?? null;
          let nextHeaterLastDurationSec: number | null = prevVitals.heaterLastDurationSec ?? null;

          if (prevHeaterManualOn && b.water_temp !== undefined && b.water_temp >= heaterOffC) {
            prevHeaterManualOn = false;
            autoTurnedOffHeater = true;
            const startedMs = prevVitals.heaterStartedAt ? Date.parse(prevVitals.heaterStartedAt) : NaN;
            nextHeaterLastDurationSec = Number.isFinite(startedMs)
              ? Math.max(0, Math.round((nowMs - startedMs) / 1000))
              : (prevVitals.heaterLastDurationSec ?? null);
            nextHeaterStartedAt = null;
            nextHeaterStoppedAt = nowIso;
          }

          const current = {
            bpm: (b.bpm && b.bpm > 0) ? b.bpm : (prevVitals.bpm || 0),
            spo2: (b.spo2 && b.spo2 > 0) ? b.spo2 : (prevVitals.spo2 || 0),
            systolic: (b.systolic && b.systolic > 0) ? b.systolic : (prevVitals.systolic || 0),
            diastolic: (b.diastolic && b.diastolic > 0) ? b.diastolic : (prevVitals.diastolic || 0),
            bpPulse: prevVitals.bpPulse || (b.bpm || 0),
            airTemp: b.air_temp !== undefined ? b.air_temp : (prevVitals.airTemp || 0),
            humidity: b.humidity !== undefined ? b.humidity : (prevVitals.humidity || 0),
            waterTemp: effectiveWaterTemp,
            liquidEmpty: b.liquid_empty !== undefined ? Boolean(b.liquid_empty) : (prevVitals.liquidEmpty || false),
            heaterManualOn: prevHeaterManualOn,
            heaterStartedAt: nextHeaterStartedAt,
            heaterStoppedAt: nextHeaterStoppedAt,
            heaterLastDurationSec: nextHeaterLastDurationSec,
            updatedAt: nowIso
          };

          dbTasks.push(supabaseAdmin.from("patients").update({ current_vitals: current }).eq("id", patientId));

          if (alertsArmed && b.liquid_empty) {
            if (!activeLiquidAlertDevices.has(deviceId)) {
              activeLiquidAlertDevices.add(deviceId);
              dbTasks.push(supabaseAdmin.from("liquid_events").insert({ patient_id: patientId, device_id: deviceId }));
            }
          } else if (b.liquid_empty === false) {
            activeLiquidAlertDevices.delete(deviceId);
          }
        } else {
          prevHeaterManualOn = Boolean(dev.heater_manual_on);
          if (prevHeaterManualOn && b.water_temp !== undefined && b.water_temp >= heaterOffC) {
            prevHeaterManualOn = false;
            autoTurnedOffHeater = true;
          }
        }

        if (autoTurnedOffHeater) {
          // devices jadvalidagi heater_manual_on ustunini ham (agar mavjud bo'lsa) xavfsiz tarzda o'chirib qo'yamiz
          dbTasks.push(
            supabaseAdmin
              .from("devices")
              .update({ heater_manual_on: false } as any)
              .eq("device_id", deviceId)
              .then(() => null, () => null)
          );
        }

        // Bemor biriktirilgan bo'lmasa ham, sensor ma'lumotlarini vitals jadvaliga saqlaymiz (har 5 soniyada 1 marta)
        if (nowMs - (lastHistoryInsertMs.get(deviceId) ?? 0) >= HISTORY_INSERT_INTERVAL_MS) {
          lastHistoryInsertMs.set(deviceId, nowMs);
          dbTasks.push(
            supabaseAdmin.from("vitals").insert({
              patient_id: patientId ?? null,
              device_id: deviceId,
              bpm: b.bpm ?? null,
              spo2: b.spo2 ?? null,
              systolic: (b.systolic && b.systolic > 0) ? b.systolic : null,
              diastolic: (b.diastolic && b.diastolic > 0) ? b.diastolic : null,
              air_temp: b.air_temp ?? null,
              humidity: b.humidity ?? null,
            })
          );
        }

        // Commands: BP + antiseptic. Also return upper heater shutoff threshold for the device.
        const measureBp = Boolean(dev.bp_measure_requested);
        const startAntiseptic = Boolean(dev.antiseptic_start_requested);
        const updates: { bp_measure_requested?: boolean; antiseptic_start_requested?: boolean } = {};
        if (measureBp) updates.bp_measure_requested = false;
        if (startAntiseptic) updates.antiseptic_start_requested = false;
        if (Object.keys(updates).length) {
          dbTasks.push(supabaseAdmin.from("devices").update(updates).eq("device_id", deviceId));
        }
        if (startAntiseptic && patientId) {
          dbTasks.push(
            supabaseAdmin.from("antiseptic_events").insert({
              patient_id: patientId,
              device_id: deviceId,
              duration_s: dev.antiseptic_duration_s ?? 15,
              source: "web",
            })
          );
        }

        if (dbTasks.length) {
          await Promise.all(dbTasks);
        }

        const heaterManual = prevHeaterManualOn;

        return new Response(JSON.stringify({
          ok: true,
          measure_bp: measureBp,
          start_antiseptic: startAntiseptic,
          heater_manual_on: heaterManual,
          antiseptic_duration_s: dev.antiseptic_duration_s ?? 15,
          heater_off_c: heaterOffC,
          alerts_armed: alertsArmed,
        }), { status: 200, headers: cors });
      },
    },
  },
});
