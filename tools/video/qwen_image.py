#!/usr/bin/env python3
"""
Still images with Qwen-Image 2.1 on the office ComfyUI: the character sheet and the keyframes of
the SteBriTra demo video's illustrated shots.

    python3 tools/video/qwen_image.py <images.json> <out_dir>

images.json: {"style": "...", "items": [{"name": "...", "prompt": "...", "seed": 1,
              "width": 1280, "height": 720, "refs": ["path/to/ref.png", ...]}, ...]}
"style" is appended to every prompt. With "refs" (edit mode) the model keeps the characters of the
reference images. Each image is saved as <out_dir>/<name>.png and skipped on a rerun.
Runs as a gpusira job (see comfy.py).
"""
import json
import sys

from comfy import run_graph, run_list, upload_image

NEGATIVE = "text, letters, words, numbers, watermark, logo, signature, photorealistic, 3d render, blurry, extra limbs"


def graph(prompt: str, seed: int, width: int, height: int, refs: list[str], prefix: str) -> dict:
    enc = {"clip": ["clip", 0], "prompt": prompt, "negative_prompt": NEGATIVE, "resolution": 1024}
    n = {
        "unet": {"class_type": "UNETLoader", "inputs": {"unet_name": "qwen_image_2.1_int8_convrot.safetensors", "weight_dtype": "default"}},
        "model": {"class_type": "QwenImage21Cache", "inputs": {"model": ["unet", 0], "device": "auto", "dtype": "default"}},
        "clip": {"class_type": "CLIPLoader", "inputs": {"clip_name": "qwen3vl_8b_int8_convrot.safetensors", "type": "qwen_image", "device": "default"}},
        "vae": {"class_type": "VAELoader", "inputs": {"vae_name": "qwen_image_2.1_vae_bf16.safetensors"}},
        "lat": {"class_type": "EmptyLatentImage", "inputs": {"width": width, "height": height, "batch_size": 1}},
        "enc": {"class_type": "TextEncodeQwenImage21", "inputs": enc},
        "ks": {"class_type": "KSampler", "inputs": {"model": ["model", 0], "seed": seed, "steps": 25, "cfg": 1, "sampler_name": "euler",
                                                    "scheduler": "simple", "positive": ["enc", 0], "negative": ["enc", 1],
                                                    "latent_image": ["lat", 0], "denoise": 1}},
        "dec": {"class_type": "VAEDecode", "inputs": {"samples": ["ks", 0], "vae": ["vae", 0]}},
        "save": {"class_type": "SaveImage", "inputs": {"images": ["dec", 0], "filename_prefix": prefix}},
    }
    if refs:
        enc["vae"] = ["vae", 0]
        for i, ref in enumerate(refs, 1):
            n[f"ref{i}"] = {"class_type": "LoadImage", "inputs": {"image": upload_image(ref)}}
            enc[f"images.image_{i}"] = [f"ref{i}", 0]
    return n


def main() -> None:
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    spec = json.load(open(sys.argv[1]))
    style = spec.get("style", "")

    def make(it: dict, out: str) -> None:
        prompt = f"{it['prompt']} {style}".strip()
        g = graph(prompt, int(it.get("seed", 1)), int(it.get("width", 1280)), int(it.get("height", 720)),
                  it.get("refs", []), f"stebritra/{it['name']}")
        run_graph(g, out, it["name"], timeout_s=1200)

    run_list(spec["items"], sys.argv[2], "png", make)


if __name__ == "__main__":
    main()
