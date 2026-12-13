import { getElevenLabsVoiceStream, linearPCMToMulaw } from "../elevenlabs";

export type FillerKey = "thinking" | "ack" | "booking" | "checking";

const EN_FILLERS: Record<FillerKey, string> = {
  thinking: "Umm, one moment.",
  ack: "Okay, got it.",
  booking: "Okay, let me book that for you.",
  checking: "Sure, let me check that.",
};

const HI_FILLERS: Record<FillerKey, string> = {
  thinking: "हम्म, एक सेकंड।",
  ack: "जी, ठीक है।",
  booking: "ठीक है, मैं अभी बुक कर रही हूँ।",
  checking: "जी, मैं अभी चेक कर रही हूँ।",
};

const mulawCache = new Map<string, Buffer>();
const warmingKeys = new Set<string>();

function cacheKey(key: FillerKey, voiceId?: string, language?: string): string {
  return `${voiceId || "default"}::${language || "en-US"}::${key}`;
}

function getFillerText(key: FillerKey, language?: string): string {
  const isIndic = language?.startsWith("hi") || language?.startsWith("mr");
  return isIndic ? HI_FILLERS[key] : EN_FILLERS[key];
}

/**
 * Returns a pre-synthesized μ-law audio buffer for instant (<1ms) playback, or null if not yet cached.
 */
export function getCachedFillerMulaw(
  key: FillerKey,
  voiceId?: string,
  language?: string,
): Buffer | null {
  return mulawCache.get(cacheKey(key, voiceId, language)) ?? null;
}

/**
 * Pre-warms short conversational fillers in memory for the given voice/language.
 * Safe to call fire-and-forget at call start.
 */
export function warmFillerCache(voiceId?: string, language?: string): void {
  const keys: FillerKey[] = ["thinking", "ack", "booking", "checking"];

  for (const key of keys) {
    const ck = cacheKey(key, voiceId, language);
    if (mulawCache.has(ck) || warmingKeys.has(ck)) continue;
    warmingKeys.add(ck);

    const text = getFillerText(key, language);
    getElevenLabsVoiceStream(text, voiceId, undefined, language)
      .then((pcm) => {
        if (pcm && pcm.length > 0) {
          mulawCache.set(ck, linearPCMToMulaw(pcm));
        }
      })
      .catch(() => {
        // Non-fatal: filler simply won't play if TTS isn't available
      })
      .finally(() => {
        warmingKeys.delete(ck);
      });
  }
}

/**
 * Maps a tool name to the most natural filler clip.
 */
export function fillerKeyForTool(toolName: string): FillerKey {
  const lower = toolName.toLowerCase();
  if (lower.includes("book") || lower.includes("schedule") || lower.includes("appointment")) {
    return "booking";
  }
  return "checking";
}
