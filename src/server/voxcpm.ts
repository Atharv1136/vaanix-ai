import fs from "fs";
import path from "path";

export interface CustomVoiceProfile {
  provider: "voxcpm";
  value: string;
  label: string;
  gender: string;
  fileName: string;
}

const VOICES_DIR = path.resolve(process.cwd(), "Voices");

let runtimeVoxCpmUrl: string = "";

export function setRuntimeVoxCpmUrl(url: string): string {
  runtimeVoxCpmUrl = (url || "").trim().replace(/\/+$/, "");
  return getVoxCpmServiceUrl();
}

export function getVoxCpmServiceUrl(): string {
  return (runtimeVoxCpmUrl || process.env.VOXCPM_SERVICE_URL || "http://127.0.0.1:8001").replace(/\/+$/, "");
}

export function isVoxCpmVoice(voiceId?: string | null): boolean {
  return Boolean(voiceId && voiceId.startsWith("voxcpm:"));
}

function formatVoiceLabel(stem: string): string {
  const clean = stem.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  return `${clean} (Cloned .pt)`;
}

/**
 * Scans Voices/*.pt so all pre-encoded VoxCPM2 voice profiles are immediately
 * selectable in the UI for any assistant.
 */
export function listVoxCpmVoices(): CustomVoiceProfile[] {
  try {
    if (!fs.existsSync(VOICES_DIR)) return [];
    const files = fs.readdirSync(VOICES_DIR).filter((f) => f.endsWith(".pt")).sort();
    return files.map((file) => {
      const stem = path.basename(file, ".pt");
      return {
        provider: "voxcpm",
        value: `voxcpm:${stem}`,
        label: formatVoiceLabel(stem),
        gender: "Cloned",
        fileName: file,
      };
    });
  } catch (err: any) {
    console.warn("[VoxCPM] Failed to scan Voices directory:", err.message);
    return [];
  }
}

export async function getVoxCpmHealth(): Promise<{
  online: boolean;
  device?: string;
  voices?: string[];
}> {
  try {
    const res = await fetch(`${getVoxCpmServiceUrl()}/health`, {
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return { online: false };
    const data = (await res.json()) as any;
    return {
      online: data?.status === "ok",
      device: data?.device,
      voices: Array.isArray(data?.voices) ? data.voices : [],
    };
  } catch {
    return { online: false };
  }
}

export async function isVoxCpmServiceHealthy(): Promise<boolean> {
  const health = await getVoxCpmHealth();
  return health.online;
}

/**
 * Calls the VoxCPM2 Python microservice to synthesize 8kHz 16-bit mono PCM audio.
 */
export async function getVoxCpmAudio(
  text: string,
  voiceId: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  const url = `${getVoxCpmServiceUrl()}/tts`;
  const timeoutSignal = AbortSignal.timeout(25000);
  const combinedSignal = signal
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;

  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      text,
      voice_id: voiceId,
      cfg_value: 2.0,
      inference_timesteps: 10,
    }),
    signal: combinedSignal,
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`VoxCPM service error (${response.status}): ${errText || response.statusText}`);
  }

  const arrayBuffer = await response.arrayBuffer();
  return Buffer.from(arrayBuffer);
}
