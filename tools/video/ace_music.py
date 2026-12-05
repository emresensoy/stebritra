#!/usr/bin/env python3
"""
Instrumental music with ACE-Step 1.5 (turbo, all-in-one checkpoint) on the office ComfyUI, for the
SteBriTra demo video's music bed.

    python3 tools/video/ace_music.py <music.json> <out_dir>

music.json: [{"name": "...", "tags": "...", "seconds": 160, "bpm": 110, "key": "C major", "seed": 1}, ...]
Each track is saved as <out_dir>/<name>.flac and skipped on a rerun. Runs as a gpusira job (comfy.py).
The graph is ComfyUI's "ACE-Step 1.5 Music Generation AIO" template in API form.
"""
import json
import sys

from comfy import run_graph, run_list


def graph(t: dict, prefix: str) -> dict:
    sec = float(t.get("seconds", 120))
    return {
        "ckpt": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "ace_step_1.5_turbo_aio.safetensors"}},
        "samp": {"class_type": "ModelSamplingAuraFlow", "inputs": {"model": ["ckpt", 0], "shift": 3}},
        "enc": {"class_type": "TextEncodeAceStepAudio1.5", "inputs": {
            "clip": ["ckpt", 1], "tags": t["tags"], "lyrics": "[Instrumental]", "seed": int(t.get("seed", 1)),
            "bpm": int(t.get("bpm", 110)), "duration": sec, "timesignature": "4", "language": "en",
            "keyscale": t.get("key", "C major"), "generate_audio_codes": True, "cfg_scale": 2,
            "temperature": 0.85, "top_p": 0.9, "top_k": 0, "min_p": 0}},
        "zero": {"class_type": "ConditioningZeroOut", "inputs": {"conditioning": ["enc", 0]}},
        "lat": {"class_type": "EmptyAceStep1.5LatentAudio", "inputs": {"seconds": sec, "batch_size": 1}},
        "ks": {"class_type": "KSampler", "inputs": {"model": ["samp", 0], "seed": int(t.get("seed", 1)), "steps": 8, "cfg": 1,
                                                    "sampler_name": "euler", "scheduler": "simple", "positive": ["enc", 0],
                                                    "negative": ["zero", 0], "latent_image": ["lat", 0], "denoise": 1}},
        "dec": {"class_type": "VAEDecodeAudio", "inputs": {"samples": ["ks", 0], "vae": ["ckpt", 2]}},
        "save": {"class_type": "SaveAudioAdvanced", "inputs": {"audio": ["dec", 0], "filename_prefix": prefix, "format": "flac"}},
    }


def main() -> None:
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    tracks = json.load(open(sys.argv[1]))
    run_list(tracks, sys.argv[2], "flac", lambda t, out: run_graph(graph(t, f"stebritra/{t['name']}"), out, t["name"], timeout_s=1800))


if __name__ == "__main__":
    main()
