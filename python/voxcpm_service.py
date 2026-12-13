"""
VoxCPM2 Streaming TTS Microservice for CampusConnect
Loads openbmb/VoxCPM2 once as a singleton on CUDA (or CPU fallback),
caches all Voices/*.pt prompt_cache files in memory, and streams 8kHz 16-bit
mono PCM audio suitable for Twilio Media Streams and browser preview.

Run:
  uvicorn python.voxcpm_service:app --host 127.0.0.1 --port 8001
"""

import os
import glob
from pathlib import Path
from typing import Dict, Any

import numpy as np
import torch
from fastapi import FastAPI, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from scipy.signal import resample_poly

from voxcpm import VoxCPM

VOICES_DIR = Path(os.environ.get("VOXCPM_VOICES_DIR", Path(__file__).resolve().parent.parent / "Voices"))
MODEL_ID = os.environ.get("VOXCPM_MODEL_ID", "openbmb/VoxCPM2")
TARGET_SAMPLE_RATE = 8000

app = FastAPI(title="CampusConnect VoxCPM2 TTS Service")

tts_model: VoxCPM | None = None
voice_caches: Dict[str, Any] = {}
device_name: str = "cpu"


def load_voice_caches() -> None:
    """Scan Voices/*.pt and load pre-encoded prompt_cache dictionaries into memory."""
    voice_caches.clear()
    if not VOICES_DIR.exists():
        print(f"[VoxCPM] Voices directory not found: {VOICES_DIR}")
        return

    for pt_path in sorted(VOICES_DIR.glob("*.pt")):
        voice_key = f"voxcpm:{pt_path.stem}"
        try:
            cache = torch.load(str(pt_path), map_location="cpu", weights_only=True)
            voice_caches[voice_key] = cache
            print(f"[VoxCPM] Loaded voice cache: {voice_key} ({pt_path.name})")
        except Exception as exc:
            print(f"[VoxCPM] Failed to load {pt_path.name}: {exc}")


@app.on_event("startup")
def startup_event() -> None:
    global tts_model, device_name
    use_cuda = torch.cuda.is_available()
    device_name = "cuda" if use_cuda else "cpu"
    print(f"[VoxCPM] Loading {MODEL_ID} on {device_name} (load_denoiser=False)...")

    tts_model = VoxCPM.from_pretrained(
        MODEL_ID,
        load_denoiser=False,
        optimize=use_cuda,
    )
    load_voice_caches()
    print(f"[VoxCPM] Ready. Sample rate: {tts_model.tts_model.sample_rate} Hz, voices: {list(voice_caches.keys())}")


class TTSRequest(BaseModel):
    text: str
    voice_id: str = "voxcpm:atharv_voice"
    cfg_value: float = 2.0
    inference_timesteps: int = 10


def float32_to_8k_pcm16(audio_np: np.ndarray, src_rate: int) -> bytes:
    """Resample 1D float32 audio from src_rate (48000 Hz) to 8000 Hz int16 little-endian PCM."""
    if audio_np.size == 0:
        return b""
    if src_rate != TARGET_SAMPLE_RATE:
        # Exact rational resampling (48000 -> 8000 is down=6, up=1)
        gcd = int(np.gcd(src_rate, TARGET_SAMPLE_RATE))
        up = TARGET_SAMPLE_RATE // gcd
        down = src_rate // gcd
        audio_np = resample_poly(audio_np, up, down)

    clipped = np.clip(audio_np, -1.0, 1.0)
    pcm16 = (clipped * 32767.0).astype(np.int16)
    return pcm16.tobytes()


@app.get("/health")
def health() -> Dict[str, Any]:
    return {
        "status": "ok" if tts_model is not None else "loading",
        "model": MODEL_ID,
        "device": device_name,
        "sample_rate": getattr(getattr(tts_model, "tts_model", None), "sample_rate", None),
        "voices": list(voice_caches.keys()),
    }


@app.get("/voices")
def list_voices() -> Dict[str, Any]:
    load_voice_caches()
    return {
        "voices": [
            {
                "value": k,
                "label": k.replace("voxcpm:", "").replace("_", " ").title(),
                "provider": "voxcpm",
            }
            for k in voice_caches.keys()
        ]
    }


@app.post("/tts")
def synthesize(req: TTSRequest) -> StreamingResponse:
    if tts_model is None:
        raise HTTPException(status_code=503, detail="VoxCPM2 model is still loading")

    text = (req.text or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="text is required")

    voice_key = req.voice_id if req.voice_id.startswith("voxcpm:") else f"voxcpm:{req.voice_id}"
    if voice_key not in voice_caches:
        load_voice_caches()
    prompt_cache = voice_caches.get(voice_key)
    if prompt_cache is None:
        raise HTTPException(status_code=404, detail=f"Voice '{req.voice_id}' not found in {VOICES_DIR}")

    src_rate = int(tts_model.tts_model.sample_rate)

    def audio_generator():
        for wav_chunk, _, _ in tts_model.tts_model.generate_with_prompt_cache_streaming(
            target_text=text,
            prompt_cache=prompt_cache,
            cfg_value=req.cfg_value,
            inference_timesteps=req.inference_timesteps,
        ):
            chunk_np = wav_chunk.squeeze(0).detach().cpu().numpy().astype(np.float32)
            pcm_bytes = float32_to_8k_pcm16(chunk_np, src_rate)
            if pcm_bytes:
                yield pcm_bytes

    return StreamingResponse(audio_generator(), media_type="application/octet-stream")
