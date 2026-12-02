import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useState, useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { useServerFn } from "@tanstack/react-start";
import { startAntisepticNow, toggleHeaterNow, updateDeviceSettings, saveBpReading } from "@/lib/devices-bp.functions";
import { connectRossmaxBle, type RossmaxConnection } from "@/lib/rossmax-ble";
import { isDeviceOnline, formatDurationSec } from "@/lib/types";
import { CailFooter } from "@/components/CailFooter";
import { 
  Heart, 
  Wind, 
  Thermometer, 
  Droplet, 
  Sparkles, 
  Activity, 
  AlertTriangle,
  Bluetooth,
  Maximize,
  Minimize,
  ArrowLeft,
  ShieldCheck,
  CheckCircle2,
  Flame,
  Loader2,
  Wifi,
  WifiOff,
  Minus,
  Plus,
  Save,
  Timer
} from "lucide-react";

type KioskSearchParams = {
  patientId?: string;
  deviceId?: string;
};

export const Route = createFileRoute("/_authenticated/kiosk")({
  validateSearch: (search: Record<string, unknown>): KioskSearchParams => {
    return {
      patientId: search.patientId as string | undefined,
      deviceId: search.deviceId as string | undefined,
    };
  },
  head: () => ({ meta: [{ title: "AI Nurse — Palata Monitoring Ekrani" }] }),
  component: MedicalKioskPage,
});

function MedicalKioskPage() {
  const navigate = useNavigate();
  const search = Route.useSearch();

  const [selectedDevice, setSelectedDevice] = useState<string>(search.deviceId || "box1");
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [antisepticLoading, setAntisepticLoading] = useState(false);
  const [bleReading, setBleReading] = useState<{ sys?: number; dia?: number; pul?: number } | null>(null);
  const [bleConnecting, setBleConnecting] = useState(false);
  const [bleConnected, setBleConnected] = useState(false);
  const [bleStatus, setBleStatus] = useState<string>("");
  const bleConnRef = useRef<RossmaxConnection | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, []);

  // Qurilmalar ro'yxati (har 0.1 soniyada yangilanadi — last_seen_at / online holati uchun)
  const { data: devices, refetch: refetchDevices } = useQuery({
    queryKey: ["kiosk-devices"],
    queryFn: async () => {
      const { data } = await supabase.from("devices").select("*");
      return data ?? [];
    },
    refetchInterval: 100,
    refetchIntervalInBackground: false,
  });

  const selectedDeviceObj = (devices || []).find((d) => d.device_id === selectedDevice) ?? null;
  const isOnline = isDeviceOnline(selectedDeviceObj?.last_seen_at, now);
  const isAlertsArmed = Boolean((selectedDeviceObj as { alerts_armed?: boolean } | null)?.alerts_armed);

  // Bemor ma'lumotlari (patientId bo'lsa ID bo'yicha, aks holda deviceId bo'yicha, har 0.1 soniyada)
  const { data: currentPatient, refetch } = useQuery({
    queryKey: ["kiosk-patient", search.patientId, selectedDevice, selectedDeviceObj?.assigned_patient_id],
    queryFn: async () => {
      if (search.patientId) {
        const { data } = await supabase.from("patients").select("*").eq("id", search.patientId).maybeSingle();
        if (data?.device_id) setSelectedDevice(data.device_id);
        return data;
      } else {
        if (selectedDeviceObj?.assigned_patient_id) {
          const { data: p } = await supabase.from("patients").select("*").eq("id", selectedDeviceObj.assigned_patient_id).maybeSingle();
          if (p) return p;
        }
        const { data: pList } = await supabase
          .from("patients")
          .select("*")
          .eq("device_id", selectedDevice)
          .order("updated_at", { ascending: false })
          .limit(1);
        return pList?.[0] || null;
      }
    },
    refetchInterval: 100,
    refetchIntervalInBackground: false,
  });

  // Realtime yangilanish (patients + devices)
  useEffect(() => {
    const channel = supabase
      .channel("kiosk-realtime")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "patients" },
        () => refetch()
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "devices" },
        () => refetchDevices()
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [refetch, refetchDevices]);

  // Agar bemor biriktirilmagan bo'lsa ham kabinaning jismoniy sensorlaridan (vitals jadvali) oxirgi ko'rsatkichlarni olish
  const { data: cabinFallbackVitals } = useQuery({
    queryKey: ["kiosk-cabin-vitals", selectedDevice],
    queryFn: async () => {
      if (!selectedDevice) return null;
      const { data } = await supabase
        .from("vitals")
        .select("*")
        .eq("device_id", selectedDevice)
        .order("recorded_at", { ascending: false })
        .limit(1);
      return data?.[0] || null;
    },
    refetchInterval: 100,
    refetchIntervalInBackground: false,
    enabled: !currentPatient,
  });

  const rawVitals = (currentPatient?.current_vitals as any) || (cabinFallbackVitals ? {
    bpm: cabinFallbackVitals.bpm || 0,
    spo2: cabinFallbackVitals.spo2 || 0,
    airTemp: cabinFallbackVitals.air_temp || 0,
    humidity: cabinFallbackVitals.humidity || 0,
    systolic: cabinFallbackVitals.systolic || 0,
    diastolic: cabinFallbackVitals.diastolic || 0,
  } : {});

  // Qurilma oflayn bo'lsa, eski sensor qiymatlarini ko'rsatmaslik uchun faqat qon bosimi/manual tugma qoladi
  const vitals = isOnline ? rawVitals : {
    systolic: rawVitals.systolic || 0,
    diastolic: rawVitals.diastolic || 0,
    bpPulse: rawVitals.bpPulse || 0,
    heaterManualOn: Boolean(rawVitals.heaterManualOn),
    heaterStartedAt: rawVitals.heaterStartedAt ?? null,
    heaterStoppedAt: rawVitals.heaterStoppedAt ?? null,
    heaterLastDurationSec: rawVitals.heaterLastDurationSec ?? null,
  };

  const startAntisepticFn = useServerFn(startAntisepticNow);
  const toggleHeaterFn = useServerFn(toggleHeaterNow);
  const updateSettingsFn = useServerFn(updateDeviceSettings);
  const [heaterLoading, setHeaterLoading] = useState(false);
  const [savingHeaterOff, setSavingHeaterOff] = useState(false);
  const [heaterOffInput, setHeaterOffInput] = useState<string>("37");
  const isHeaterOn = Boolean(vitals.heaterManualOn);

  const heaterStartedMs = vitals.heaterStartedAt ? Date.parse(vitals.heaterStartedAt) : NaN;
  const heaterLiveSec =
    isHeaterOn && Number.isFinite(heaterStartedMs)
      ? Math.max(0, Math.floor((now - heaterStartedMs) / 1000))
      : null;
  const heaterDisplaySec: number | null =
    heaterLiveSec !== null ? heaterLiveSec : (vitals.heaterLastDurationSec ?? null);

  const savedHeaterOffC = Number(selectedDeviceObj?.heater_off_c ?? 37);

  useEffect(() => {
    if (selectedDeviceObj?.heater_off_c != null) {
      setHeaterOffInput(String(selectedDeviceObj.heater_off_c));
    }
  }, [selectedDeviceObj?.device_id, selectedDeviceObj?.heater_off_c]);

  const handleSaveHeaterOff = async (nextVal?: number) => {
    const val = nextVal !== undefined ? nextVal : Number(heaterOffInput);
    if (!Number.isFinite(val) || val < 10 || val > 90) {
      toast.error("Harorat 10°C dan 90°C gacha bo'lishi kerak");
      return;
    }
    const clamped = Math.round(val * 10) / 10;
    setHeaterOffInput(String(clamped));
    setSavingHeaterOff(true);
    try {
      await updateSettingsFn({ data: { deviceId: selectedDevice, heaterOffC: clamped } });
      refetchDevices();
      toast.success(`O'chirish harorati ${clamped}°C qilib saqlandi`);
    } catch (e: any) {
      toast.error(e.message || "Saqlashda xatolik");
    } finally {
      setSavingHeaterOff(false);
    }
  };

  // Isitgichni yoqish / o'chirish (Sayt tugmasi orqali)
  const handleToggleHeater = async () => {
    if (!isHeaterOn && isOnline && vitals.waterTemp && vitals.waterTemp >= savedHeaterOffC) {
      toast.warning(`Suv harorati (${vitals.waterTemp.toFixed(1)}°C) belgilangan ${savedHeaterOffC}°C chegaradan yuqori. Avval yuqori chegarani oshiring.`);
      return;
    }
    setHeaterLoading(true);
    try {
      const res = await toggleHeaterFn({ data: { deviceId: selectedDevice } });
      refetch();
      toast.success(
        res.heaterOn
          ? `🔥 Suvni qizdirish yoqildi! (${savedHeaterOffC}°C da avtomatik o'chadi)`
          : "Suvni qizdirish to'xtatildi."
      );
    } catch (e: any) {
      toast.error(e.message || "Xatolik yuz berdi");
    } finally {
      setTimeout(() => setHeaterLoading(false), 800);
    }
  };

  // Antiseptikni yoqish
  const handleStartAntiseptic = async () => {
    setAntisepticLoading(true);
    try {
      await startAntisepticFn({ data: { deviceId: selectedDevice } });
      toast.success("Antiseptik purkagich ishga tushirildi!");
    } catch (e: any) {
      toast.error(e.message || "Xatolik yuz berdi");
    } finally {
      setTimeout(() => setAntisepticLoading(false), 2000);
    }
  };

  // Fullscreen almashtirish
  const toggleFullscreen = () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen();
      setIsFullscreen(true);
    } else {
      document.exitFullscreen();
      setIsFullscreen(false);
    }
  };

  // Bemor profiliga qaytish
  const handleBackToPatient = () => {
    if (currentPatient?.id) {
      navigate({ to: `/patients/${currentPatient.id}` as any });
    } else {
      navigate({ to: "/dashboard" });
    }
  };

  const saveBpFn = useServerFn(saveBpReading);
  const patientIdRef = useRef<string | undefined>(currentPatient?.id);
  const selectedDeviceRef = useRef<string>(selectedDevice);
  useEffect(() => { patientIdRef.current = currentPatient?.id; }, [currentPatient?.id]);
  useEffect(() => { selectedDeviceRef.current = selectedDevice; }, [selectedDevice]);
  useEffect(() => () => { bleConnRef.current?.disconnect(); }, []);

  // Rossmax Z5 Web Bluetooth
  const connectRossmax = async () => {
    if (bleConnected && bleConnRef.current) {
      bleConnRef.current.disconnect();
      bleConnRef.current = null;
      setBleConnected(false);
      setBleStatus("");
      return;
    }

    setBleConnecting(true);
    setBleStatus("Rossmax Z5 qidirilmoqda...");
    try {
      toast.info("Rossmax Z5 tonometrini yoqing...");
      const conn = await connectRossmaxBle({
        onStatus: (msg) => setBleStatus(msg),
        onDisconnect: () => {
          bleConnRef.current = null;
          setBleConnected(false);
        },
        onReading: async ({ sys, dia, pul }) => {
          setBleReading({ sys, dia, pul });
          setBleStatus(`Oxirgi natija: ${sys}/${dia} mmHg${pul > 0 ? ` · PUL ${pul}` : ""}`);
          toast.success(`Qon bosimi: ${sys}/${dia} mmHg`);

          const pid = patientIdRef.current;
          if (pid) {
            try {
              await saveBpFn({
                data: {
                  patientId: pid,
                  deviceId: selectedDeviceRef.current,
                  systolic: sys,
                  diastolic: dia,
                  pulse: pul || 0,
                },
              });
              refetch();
            } catch (saveErr: any) {
              toast.error("Natijani saqlashda xato: " + (saveErr?.message || ""));
            }
          }
        },
      });
      bleConnRef.current = conn;
      setBleConnected(true);
      toast.success(`${conn.deviceName} ulandi! O'lchov kutilmoqda...`);
    } catch (err: any) {
      if (err?.name !== "NotFoundError") {
        setBleStatus(err?.message || "Ulanishda xatolik");
        toast.error("Bluetooth xatosi: " + (err?.message || "Noma'lum xato"));
      } else {
        setBleStatus("");
      }
    } finally {
      setBleConnecting(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50/80 text-slate-800 p-4 sm:p-6 lg:p-8 flex flex-col justify-between select-none">
      {/* Yuqori Tibbiy Panel */}
      <div className="bg-white rounded-3xl p-4 sm:p-5 shadow-sm border border-slate-200/80 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3.5">
          {/* Ortga Bemor profiliga qaytish tugmasi */}
          <Button
            variant="outline"
            size="sm"
            onClick={handleBackToPatient}
            className="rounded-2xl border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700 font-semibold px-3 py-5 gap-2 shadow-sm"
          >
            <ArrowLeft className="h-4 w-4 text-sky-600" />
            <span>Ortga (Bemor profili)</span>
          </Button>

          <div className="h-10 w-px bg-slate-200 hidden sm:block mx-1"></div>

          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-slate-900">AI NURSE</h1>
              <span className="bg-sky-100 text-sky-700 text-xs font-semibold px-2.5 py-0.5 rounded-full">
                PALATA MONITORI
              </span>
              <span
                className={`inline-flex items-center gap-1.5 text-xs font-bold px-2.5 py-0.5 rounded-full ${
                  isOnline
                    ? "bg-emerald-100 text-emerald-700"
                    : "bg-rose-100 text-rose-700"
                }`}
              >
                {isOnline ? <Wifi className="h-3.5 w-3.5" /> : <WifiOff className="h-3.5 w-3.5" />}
                {isOnline ? "ONLINE" : "OFFLINE"}
              </span>
            </div>
            <p className="text-xs sm:text-sm text-slate-500 mt-0.5">
              Kabina: <span className="font-semibold text-slate-700">{selectedDevice}</span>
              {currentPatient ? (
                <span className="ml-3 font-medium text-slate-700">
                  · Bemor: <b className="text-sky-700">{currentPatient.name}</b> ({currentPatient.age} yosh)
                </span>
              ) : (
                <span className="ml-3 text-slate-400 italic">· Bemor biriktirilmagan</span>
              )}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2.5">
          {/* Qurilma tanlash */}
          <select 
            value={selectedDevice} 
            onChange={(e) => setSelectedDevice(e.target.value)}
            className="bg-slate-100/90 border border-slate-300 text-slate-700 text-sm font-medium rounded-xl px-3 py-2 focus:outline-none focus:ring-2 focus:ring-sky-500"
          >
            {(devices || []).map((d) => (
              <option key={d.device_id} value={d.device_id}>
                {d.device_id} {d.label ? `(${d.label})` : ""}
              </option>
            ))}
          </select>

          {/* Fullscreen */}
          <Button 
            variant="outline" 
            size="icon" 
            onClick={toggleFullscreen}
            className="rounded-xl border-slate-200 bg-white hover:bg-slate-100 text-slate-600 shadow-sm"
          >
            {isFullscreen ? <Minimize className="h-4 w-4" /> : <Maximize className="h-4 w-4" />}
          </Button>
        </div>
      </div>

      {/* Sensor Kartochkalari */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5 sm:gap-6 my-6 flex-1">
        
        {/* 1. Yurak Pulsi (BPM) */}
        <div className="bg-white rounded-3xl p-6 sm:p-7 border border-rose-100 shadow-sm hover:shadow-md transition-shadow flex flex-col justify-between relative overflow-hidden">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className="p-2 rounded-xl bg-rose-50 text-rose-500">
                <Heart className={`h-5 w-5 ${vitals.bpm > 0 ? "animate-bounce" : ""}`} />
              </div>
              <span className="text-sm font-bold tracking-wide text-slate-600 uppercase">Yurak Pulsi</span>
            </div>
            <span className="text-xs font-semibold px-2.5 py-1 rounded-full bg-rose-50 text-rose-600">MAX30105</span>
          </div>

          <div className="my-5 flex items-baseline gap-3">
            <span className="text-6xl sm:text-7xl font-extrabold text-slate-900 font-mono tracking-tight">
              {vitals.bpm > 0 ? Math.round(vitals.bpm) : "--"}
            </span>
            <span className="text-lg font-medium text-slate-400">zarba/daq</span>
          </div>

          <div className="flex items-center gap-2 text-xs text-slate-500 border-t border-slate-100 pt-3">
            <span className={`h-2.5 w-2.5 rounded-full ${vitals.bpm > 0 ? "bg-emerald-500 animate-pulse" : "bg-slate-300"}`}></span>
            {vitals.bpm > 0 ? "Barmoq aniqlandi, o'lchanmoqda" : "Barmoqni datchikka qo'ying"}
          </div>
        </div>

        {/* 2. Kislorod (SpO2 %) */}
        <div className="bg-white rounded-3xl p-6 sm:p-7 border border-sky-100 shadow-sm hover:shadow-md transition-shadow flex flex-col justify-between relative overflow-hidden">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className="p-2 rounded-xl bg-sky-50 text-sky-500">
                <Droplet className="h-5 w-5" />
              </div>
              <span className="text-sm font-bold tracking-wide text-slate-600 uppercase">Kislorod To'yinganligi</span>
            </div>
            <span className="text-xs font-semibold px-2.5 py-1 rounded-full bg-sky-50 text-sky-600">SpO2</span>
          </div>

          <div className="my-5 flex items-baseline gap-3">
            <span className="text-6xl sm:text-7xl font-extrabold text-slate-900 font-mono tracking-tight">
              {vitals.spo2 > 0 ? `${Math.round(vitals.spo2)}%` : "--"}
            </span>
            <span className="text-lg font-medium text-slate-400">to'yinganlik</span>
          </div>

          <div className="flex items-center gap-2 text-xs text-slate-500 border-t border-slate-100 pt-3">
            <CheckCircle2 className="h-4 w-4 text-sky-500" />
            Normal me'yor: 95% - 100%
          </div>
        </div>

        {/* 3. Qon Bosimi (Rossmax Z5) */}
        <div className="bg-white rounded-3xl p-6 sm:p-7 border border-indigo-100 shadow-sm hover:shadow-md transition-shadow flex flex-col justify-between relative overflow-hidden">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className="p-2 rounded-xl bg-indigo-50 text-indigo-500">
                <Activity className="h-5 w-5" />
              </div>
              <span className="text-sm font-bold tracking-wide text-slate-600 uppercase">Qon Bosimi</span>
            </div>
            <Button 
              size="sm" 
              onClick={connectRossmax}
              disabled={bleConnecting}
              className={`rounded-xl font-semibold text-xs border gap-1.5 shadow-none ${
                bleConnected
                  ? "bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border-emerald-300"
                  : "bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border-indigo-200"
              }`}
            >
              <Bluetooth className={`h-3.5 w-3.5 ${bleConnecting ? "animate-spin" : ""}`} />
              {bleConnecting ? "Ulanmoqda..." : bleConnected ? "Ulangan (Uzish)" : "Rossmax Ulanish"}
            </Button>
          </div>

          <div className="my-5 flex items-baseline gap-2">
            <span className="text-5xl sm:text-6xl font-extrabold text-slate-900 font-mono tracking-tight">
              {(bleReading?.sys || vitals.systolic) ? `${bleReading?.sys || vitals.systolic}/${bleReading?.dia || vitals.diastolic}` : "--/--"}
            </span>
            <span className="text-base font-medium text-slate-400 ml-1">mmHg</span>
          </div>

          <div className="flex items-center justify-between text-xs text-slate-500 border-t border-slate-100 pt-3 gap-2">
            <span className="truncate">{bleStatus || "Rossmax Z5 (Bluetooth)"}</span>
            {(bleReading?.pul || vitals.bpPulse || vitals.bpm) ? (
              <span className="font-semibold text-indigo-600 shrink-0">PUL: {bleReading?.pul || vitals.bpPulse || vitals.bpm} /min</span>
            ) : null}
          </div>
        </div>

        {/* 4. Kabina Havosi (AHT10) */}
        <div className="bg-white rounded-3xl p-6 sm:p-7 border border-teal-100 shadow-sm hover:shadow-md transition-shadow flex flex-col justify-between relative overflow-hidden">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className="p-2 rounded-xl bg-teal-50 text-teal-600">
                <Wind className="h-5 w-5" />
              </div>
              <span className="text-sm font-bold tracking-wide text-slate-600 uppercase">Kabina Iqlimi</span>
            </div>
            <span className="text-xs font-semibold px-2.5 py-1 rounded-full bg-teal-50 text-teal-700">AHT10</span>
          </div>

          <div className="my-5 flex items-baseline justify-between">
            <div>
              <div className="text-4xl sm:text-5xl font-extrabold text-slate-900 font-mono tracking-tight">
                {vitals.airTemp ? `${vitals.airTemp.toFixed(1)}°C` : "--"}
              </div>
              <span className="text-xs font-medium text-slate-400">Harorat</span>
            </div>
            <div className="text-right">
              <div className="text-4xl sm:text-5xl font-extrabold text-slate-900 font-mono tracking-tight">
                {vitals.humidity ? `${Math.round(vitals.humidity)}%` : "--"}
              </div>
              <span className="text-xs font-medium text-slate-400">Namlik</span>
            </div>
          </div>

          <div className="text-xs text-slate-500 border-t border-slate-100 pt-3">
            Toza va qulay iqlim nazorati
          </div>
        </div>

        {/* 5. Suv Harorati (NTC 10K + Isitgich) */}
        <div className="bg-white rounded-3xl p-6 sm:p-7 border border-amber-100 shadow-sm hover:shadow-md transition-shadow flex flex-col justify-between relative overflow-hidden">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className="p-2 rounded-xl bg-amber-50 text-amber-600">
                <Thermometer className="h-5 w-5" />
              </div>
              <span className="text-sm font-bold tracking-wide text-slate-600 uppercase">Suv Harorati</span>
            </div>
            <span className="text-xs font-semibold px-2.5 py-1 rounded-full bg-amber-50 text-amber-700">NTC 10K</span>
          </div>

          <div className="my-5 flex items-baseline justify-between gap-2">
            <span className="text-5xl sm:text-6xl font-extrabold text-slate-900 font-mono tracking-tight">
              {vitals.waterTemp ? `${vitals.waterTemp.toFixed(1)}°C` : "--"}
            </span>
            <Button
              size="sm"
              variant={isHeaterOn ? "default" : "outline"}
              onClick={handleToggleHeater}
              disabled={heaterLoading}
              className={`rounded-xl gap-1.5 font-bold ${
                isHeaterOn 
                  ? "bg-amber-600 hover:bg-amber-700 text-white animate-pulse" 
                  : "text-amber-700 border-amber-300 hover:bg-amber-50"
              }`}
            >
              {heaterLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Flame className="h-3.5 w-3.5" />}
              {isHeaterOn ? "Isitilmoqda (ON)" : "Qizdirish"}
            </Button>
          </div>

          <div className="border-t border-slate-100 pt-3 space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="text-xs font-medium text-slate-600">O'chirish harorati (maks):</span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => handleSaveHeaterOff(Math.max(10, Number(heaterOffInput || savedHeaterOffC) - 1))}
                  disabled={savingHeaterOff}
                  className="h-7 w-7 rounded-lg border border-amber-200 bg-amber-50 hover:bg-amber-100 text-amber-800 grid place-items-center transition-colors disabled:opacity-50"
                  title="-1°C"
                >
                  <Minus className="h-3.5 w-3.5" />
                </button>
                <div className="relative flex items-center">
                  <input
                    type="number"
                    min={10}
                    max={90}
                    step={0.5}
                    value={heaterOffInput}
                    onChange={(e) => setHeaterOffInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handleSaveHeaterOff();
                    }}
                    className="w-16 h-7 rounded-lg border border-slate-200 bg-white px-2 pr-5 text-center text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-amber-400"
                  />
                  <span className="pointer-events-none absolute right-1.5 text-[10px] font-semibold text-slate-400">°C</span>
                </div>
                <button
                  type="button"
                  onClick={() => handleSaveHeaterOff(Math.min(90, Number(heaterOffInput || savedHeaterOffC) + 1))}
                  disabled={savingHeaterOff}
                  className="h-7 w-7 rounded-lg border border-amber-200 bg-amber-50 hover:bg-amber-100 text-amber-800 grid place-items-center transition-colors disabled:opacity-50"
                  title="+1°C"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => handleSaveHeaterOff()}
                  disabled={savingHeaterOff}
                  className="h-7 px-2 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-semibold inline-flex items-center gap-1 transition-colors disabled:opacity-50"
                >
                  {savingHeaterOff ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
                  Saqlash
                </button>
              </div>
            </div>
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2 text-[11px] text-slate-500">
                <span className={`h-2 w-2 rounded-full ${isHeaterOn ? "bg-amber-500 animate-pulse" : "bg-slate-300"}`}></span>
                <span>Tugma bilan yoqiladi · {savedHeaterOffC}°C ga yetganda avtomatik o'chadi</span>
              </div>
              {heaterDisplaySec !== null && (
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-bold font-mono ${
                    isHeaterOn
                      ? "bg-amber-100 text-amber-800 animate-pulse"
                      : "bg-emerald-100 text-emerald-800"
                  }`}
                >
                  <Timer className="h-3 w-3" />
                  {isHeaterOn
                    ? `Qizimoqda: ${formatDurationSec(heaterDisplaySec)}`
                    : `Qizish vaqti: ${formatDurationSec(heaterDisplaySec)}`}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* 6. Suyuqlik Datchigi (XKC-Y28) */}
        <div className={`rounded-3xl p-6 sm:p-7 border shadow-sm flex flex-col justify-between relative overflow-hidden transition-all ${
          !isOnline
            ? "bg-slate-50 border-slate-200 text-slate-500"
            : vitals.liquidEmpty && isAlertsArmed
              ? "bg-rose-50 border-rose-300 text-rose-900" 
              : vitals.liquidEmpty
                ? "bg-amber-50/70 border-amber-200 text-amber-900"
                : "bg-white border-slate-200 text-slate-800"
        }`}>
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className={`p-2 rounded-xl ${
                !isOnline
                  ? "bg-slate-200 text-slate-500"
                  : vitals.liquidEmpty && isAlertsArmed
                    ? "bg-rose-200 text-rose-700"
                    : vitals.liquidEmpty
                      ? "bg-amber-100 text-amber-700"
                      : "bg-emerald-50 text-emerald-600"
              }`}>
                <AlertTriangle className="h-5 w-5" />
              </div>
              <span className="text-sm font-bold tracking-wide uppercase">Suyuqlik / Dori</span>
            </div>
            <span className={`text-xs font-semibold px-2.5 py-1 rounded-full ${
              !isOnline
                ? "bg-slate-200 text-slate-600"
                : vitals.liquidEmpty && isAlertsArmed
                  ? "bg-rose-200 text-rose-800"
                  : vitals.liquidEmpty
                    ? "bg-amber-100 text-amber-800"
                    : "bg-emerald-50 text-emerald-700"
            }`}>
              XKC-Y28
            </span>
          </div>

          <div className="my-5">
            <div className={`text-3xl sm:text-4xl font-extrabold tracking-tight ${
              !isOnline
                ? "text-slate-400"
                : vitals.liquidEmpty && isAlertsArmed
                  ? "text-rose-600 animate-pulse"
                  : vitals.liquidEmpty
                    ? "text-amber-700"
                    : "text-emerald-600"
            }`}>
              {!isOnline
                ? "Oflayn"
                : vitals.liquidEmpty && isAlertsArmed
                  ? "TUGADI! (Xavf)"
                  : vitals.liquidEmpty
                    ? "Suyuqlik yo'q (Ogohlantirish o'chiq)"
                    : "Yetarli (Normal)"}
            </div>
          </div>

          <div className="text-xs text-slate-500 border-t border-slate-100 pt-3">
            {!isOnline
              ? "Qurilma o'chiq yoki Wi-Fi uzilgan"
              : vitals.liquidEmpty && isAlertsArmed
                ? "Klapan avtomatik tarzda yopildi"
                : vitals.liquidEmpty
                  ? "Dori quyish bosilganda ogohlantirish yoqiladi"
                  : "Suyuqlik me'yorida ta'minlanmoqda"}
          </div>
        </div>

      </div>

      {/* Pastki Harakatlar Paneli */}
      <div className="bg-white rounded-3xl p-4 sm:p-5 shadow-sm border border-slate-200/80 flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <CailFooter compact />
          <div className={`flex items-center gap-2 text-xs ${isOnline ? "text-slate-500" : "text-rose-600 font-semibold"}`}>
            {isOnline ? (
              <>
                <ShieldCheck className="h-4 w-4 text-emerald-600" />
                <span>AI Nurse Smart Cabin tizimi faol (Online) · 0.1s yangilanish</span>
              </>
            ) : (
              <>
                <WifiOff className="h-4 w-4 text-rose-600" />
                <span>Qurilma oflayn (Wi-Fi uzilgan yoki o'chiq) — ma'lumot kelmayapti</span>
              </>
            )}
          </div>
        </div>

        <div className="flex items-center gap-3">
          {/* Suvni Qizdirish Tugmasi (MOSFET 18) */}
          <Button
            size="lg"
            onClick={handleToggleHeater}
            disabled={heaterLoading}
            className={`font-bold px-7 py-6 rounded-2xl shadow-sm hover:shadow-md transition-all text-base gap-2 ${
              isHeaterOn
                ? "bg-amber-600 hover:bg-amber-700 text-white animate-pulse"
                : "bg-amber-100 hover:bg-amber-200 text-amber-900 border border-amber-300"
            }`}
          >
            {heaterLoading ? <Loader2 className="h-5 w-5 animate-spin" /> : <Flame className="h-5 w-5" />}
            {isHeaterOn ? "🔥 Qizdirish YOQIQ (O'chirish)" : "🔥 Suvni Qizdirish"}
          </Button>

          {/* Antiseptik Tugmasi */}
          <Button
            size="lg"
            onClick={handleStartAntiseptic}
            disabled={antisepticLoading}
            className="bg-emerald-600 hover:bg-emerald-700 text-white font-bold px-7 py-6 rounded-2xl shadow-sm hover:shadow-md transition-all text-base gap-2"
          >
            <Sparkles className="h-5 w-5" />
            {antisepticLoading ? "Purkalmoqda..." : "🧴 Antiseptik Purkash (15s)"}
          </Button>
        </div>
      </div>
    </div>
  );
}
