#!/usr/bin/env python3
"""
Narration for the SteBriTra demo video with Kokoro TTS (local, CPU).

    .tools/tts-venv/bin/python tools/video/tts.py tools/video/story.json media/video/voice

Writes <out>/<segment id>.wav (24 kHz mono) for every segment with "say", and <out>/durations.json.
A segment is regenerated only when its text, voice or speed changed (hash kept in durations.json).
story.json "pronounce" maps a word to its phonemes (Kokoro/misaki notation), e.g. the brand name.
"""
import hashlib
import json
import os
import sys

import numpy as np
import soundfile as sf
from kokoro import KPipeline

RATE = 24000


def main() -> None:
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    story = json.load(open(sys.argv[1]))
    out = sys.argv[2]
    os.makedirs(out, exist_ok=True)
    index_path = os.path.join(out, "durations.json")
    index = json.load(open(index_path)) if os.path.exists(index_path) else {}
    voice, speed = story["voice"], float(story.get("speed", 1.0))
    pipe = KPipeline(lang_code=voice[0], repo_id="hexgrad/Kokoro-82M")
    pronounce = story.get("pronounce", {})
    for seg in story["segments"]:
        text = seg.get("say")
        if not text:
            continue
        for word, phonemes in pronounce.items():
            text = text.replace(word, f"[{word}](/{phonemes}/)")
        digest = hashlib.sha256(f"{voice}|{speed}|{text}".encode()).hexdigest()[:16]
        wav = os.path.join(out, f"{seg['id']}.wav")
        if index.get(seg["id"], {}).get("hash") == digest and os.path.exists(wav):
            continue
        audio = np.concatenate([a for _, _, a in pipe(text, voice=voice, speed=speed)])
        sf.write(wav, audio, RATE)
        index[seg["id"]] = {"hash": digest, "seconds": round(len(audio) / RATE, 3)}
        print(f"{seg['id']}: {index[seg['id']]['seconds']} s", flush=True)
        json.dump(index, open(index_path, "w"), indent=1)
    print("total", round(sum(v["seconds"] for v in index.values()), 1), "s")


if __name__ == "__main__":
    main()
