import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

export const requestBpMeasurement = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data) => z.object({ deviceId: z.string().min(1) }).parse(data))
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;

    // Verify caller is admin OR is the assigned nurse for a patient linked to this device
    const { data: isAdminRow } = await supabase.rpc("has_role", { _user_id: userId, _role: "admin" });
    const isAdmin = Boolean(isAdminRow);

    if (!isAdmin) {
      const { data: patient } = await supabase
        .from("patients")
        .select("id, assigned_nurse_id")
        .eq("device_id", data.deviceId)
        .maybeSingle();
      if (!patient || patient.assigned_nurse_id !== userId) {
        throw new Error("Forbidden");
      }
    }

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { error } = await supabaseAdmin
      .from("devices")
      .update({ bp_measure_requested: true })
      .eq("device_id", data.deviceId);
    if (error) throw new Error(error.message);
    return { ok: true };
  });

async function assertAllowed(supabase: { rpc: (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown }>; from: (t: string) => { select: (s: string) => { eq: (c: string, v: string) => { maybeSingle: () => Promise<{ data: { id: string; assigned_nurse_id: string | null } | null }> } } } }, userId: string, deviceId: string) {
  const { data: isAdminRow } = await supabase.rpc("has_role", { _user_id: userId, _role: "admin" });
  if (isAdminRow) return;
  const { data: pList } = await (supabase.from("patients") as any).select("id, assigned_nurse_id").eq("device_id", deviceId).limit(1);
  const patient = pList?.[0];
  if (!patient || patient.assigned_nurse_id !== userId) throw new Error("Forbidden");
}

export const startAntisepticNow = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data) => z.object({ deviceId: z.string().min(1) }).parse(data))
  .handler(async ({ data, context }) => {
    await assertAllowed(context.supabase as never, context.userId, data.deviceId);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { error } = await supabaseAdmin
      .from("devices")
      .update({ antiseptic_start_requested: true })
      .eq("device_id", data.deviceId);
    if (error) throw new Error(error.message);
    return { ok: true };
  });

export const toggleHeaterNow = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data) => z.object({ deviceId: z.string().min(1), enable: z.boolean().optional() }).parse(data))
  .handler(async ({ data, context }) => {
    await assertAllowed(context.supabase as never, context.userId, data.deviceId);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    // 1. Ushbu qurilma biriktirilgan bemorni aniqlash
    const { data: dev } = await supabaseAdmin
      .from("devices")
      .select("assigned_patient_id")
      .eq("device_id", data.deviceId)
      .maybeSingle();

    let targetPatientId = dev?.assigned_patient_id;
    if (!targetPatientId) {
      const { data: pList } = await supabaseAdmin.from("patients").select("id").eq("device_id", data.deviceId).order("updated_at", { ascending: false }).limit(1);
      targetPatientId = pList?.[0]?.id;
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let nextState = data.enable;
    let nextStartedAt: string | null = null;
    let nextStoppedAt: string | null = null;
    let nextLastDurationSec: number | null = null;

    if (targetPatientId) {
      const { data: pData } = await supabaseAdmin.from("patients").select("current_vitals").eq("id", targetPatientId).maybeSingle();
      const vitals = (pData?.current_vitals as any) || {};
      if (nextState === undefined) {
        nextState = !Boolean(vitals.heaterManualOn);
      }
      if (nextState) {
        nextStartedAt = nowIso;
        nextStoppedAt = null;
        nextLastDurationSec = vitals.heaterLastDurationSec ?? null;
      } else {
        const startedMs = vitals.heaterStartedAt ? Date.parse(vitals.heaterStartedAt) : NaN;
        const elapsedSec = Number.isFinite(startedMs)
          ? Math.max(0, Math.round((nowMs - startedMs) / 1000))
          : (vitals.heaterLastDurationSec ?? null);
        nextStartedAt = null;
        nextStoppedAt = nowIso;
        nextLastDurationSec = elapsedSec;
      }
      await supabaseAdmin.from("patients").update({
        current_vitals: {
          ...vitals,
          heaterManualOn: nextState,
          heaterStartedAt: nextStartedAt,
          heaterStoppedAt: nextStoppedAt,
          heaterLastDurationSec: nextLastDurationSec,
          updatedAt: nowIso
        }
      }).eq("id", targetPatientId);
    }

    // Devices jadvalida ham saqlab qo'yish (agar ustun mavjud bo'lsa)
    try {
      await supabaseAdmin.from("devices").update({ heater_manual_on: nextState } as any).eq("device_id", data.deviceId);
    } catch {
      // ustun bo'lmasa xato bermaydi
    }

    return {
      ok: true,
      heaterOn: nextState,
      heaterStartedAt: nextStartedAt,
      heaterLastDurationSec: nextLastDurationSec,
    };
  });

export const updateDeviceSettings = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data) => z.object({
    deviceId: z.string().min(1),
    antisepticDurationS: z.number().int().min(1).max(600).optional(),
    heaterOffC: z.number().min(10).max(90).optional(),
  }).parse(data))
  .handler(async ({ data, context }) => {
    await assertAllowed(context.supabase as never, context.userId, data.deviceId);
    const patch: { antiseptic_duration_s?: number; heater_off_c?: number } = {};
    if (data.antisepticDurationS != null) patch.antiseptic_duration_s = data.antisepticDurationS;
    if (data.heaterOffC != null) patch.heater_off_c = data.heaterOffC;
    if (!Object.keys(patch).length) return { ok: true };
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { error } = await supabaseAdmin.from("devices").update(patch).eq("device_id", data.deviceId);
    if (error) throw new Error(error.message);
    return { ok: true, heaterOffC: data.heaterOffC };
  });

export const setDeviceAlertsArmed = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data) => z.object({ deviceId: z.string().min(1), armed: z.boolean() }).parse(data))
  .handler(async ({ data, context }) => {
    await assertAllowed(context.supabase as never, context.userId, data.deviceId);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { error } = await supabaseAdmin
      .from("devices")
      .update({ alerts_armed: data.armed })
      .eq("device_id", data.deviceId);
    if (error) throw new Error(error.message);
    return { ok: true };
  });

export const saveBpReading = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data) => z.object({
    patientId: z.string().min(1),
    deviceId: z.string().nullable().optional(),
    systolic: z.number().int().min(40).max(280),
    diastolic: z.number().int().min(20).max(200),
    pulse: z.number().int().min(0).max(300).optional(),
  }).parse(data))
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const { data: isAdminRow } = await supabase.rpc("has_role", { _user_id: userId, _role: "admin" });
    const isAdmin = Boolean(isAdminRow);

    if (!isAdmin) {
      const { data: patient } = await supabase
        .from("patients")
        .select("id, assigned_nurse_id")
        .eq("id", data.patientId)
        .maybeSingle();
      if (!patient || patient.assigned_nurse_id !== userId) {
        throw new Error("Forbidden");
      }
    }

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: pData, error: fetchErr } = await supabaseAdmin
      .from("patients")
      .select("current_vitals, device_id")
      .eq("id", data.patientId)
      .maybeSingle();
    if (fetchErr) throw new Error(fetchErr.message);

    const prevVitals = (pData?.current_vitals as Record<string, unknown> | null) || {};
    const pulse = data.pulse && data.pulse > 0 ? data.pulse : undefined;
    const nowIso = new Date().toISOString();

    const nextVitals = {
      ...prevVitals,
      systolic: data.systolic,
      diastolic: data.diastolic,
      ...(pulse ? { bpPulse: pulse, bpm: pulse } : {}),
      updatedAt: nowIso,
    };

    const { error: upErr } = await supabaseAdmin
      .from("patients")
      .update({ current_vitals: nextVitals })
      .eq("id", data.patientId);
    if (upErr) throw new Error(upErr.message);

    const { error: insErr } = await supabaseAdmin.from("vitals").insert({
      patient_id: data.patientId,
      device_id: data.deviceId ?? pData?.device_id ?? null,
      systolic: data.systolic,
      diastolic: data.diastolic,
      bpm: pulse ?? null,
    });
    if (insErr) throw new Error(insErr.message);

    return { ok: true, currentVitals: nextVitals };
  });
