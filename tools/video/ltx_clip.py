#!/usr/bin/env python3
"""
Video clips with LTX-2.5 on the office ComfyUI, for the SteBriTra demo video's illustration
shots (never for product evidence).

    python3 tools/video/ltx_clip.py <clips.json> <out_dir>

clips.json: [{"name": "...", "prompt": "...", "seconds": 5, "seed": 42, "image": "start.png"}, ...]
            or {"style": "...", "items": [...]} ("style" is appended to every prompt).
With "image" the clip starts from that image (image to video), otherwise text to video.
Each finished clip is saved as <out_dir>/<name>.mp4 and skipped on a rerun (resume).

Runs as a gpusira job (see comfy.py).

The graph is the "Text/Image to Video (LTX-2.5)" templates (ComfyUI templates/video_ltx2_5_t2v.json,
video_ltx2_5_i2v.json) in
API form, without the prompt enhancer: a distilled pass at half size, a x2 latent upscale, then a
refining pass, decoded to video with LTX-2.5's generated audio.
"""
import json
import sys

from comfy import run_graph, run_list, upload_image

FPS = 24
WIDTH, HEIGHT = 1280, 720
NEGATIVE = "text, letters, words, watermark, logo, subtitles, blurry, distorted, deformed, morphing, extra limbs"


def graph(prompt: str, seconds: int, seed: int, prefix: str, image: str | None = None) -> dict:
    length = seconds * FPS + 1
    n = {}
    n["unet"] = {"class_type": "UNETLoader", "inputs": {"unet_name": "ltx-2.5-22b-distilled-transformer-comfy-int8-convrot.safetensors", "weight_dtype": "default"}}
    n["vvae"] = {"class_type": "VAELoader", "inputs": {"vae_name": "ltx-2.5-video-vae-bf16.safetensors"}}
    n["avae"] = {"class_type": "VAELoader", "inputs": {"vae_name": "ltx-2.5-audio-vae-bf16.safetensors"}}
    n["clip"] = {"class_type": "CLIPLoader", "inputs": {"clip_name": "gemma4-12b-with-proj-ltx-2.5-comfy-int8-convrot.safetensors", "type": "ltxv", "device": "default"}}
    n["upm"] = {"class_type": "LatentUpscaleModelLoader", "inputs": {"model_name": "ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors"}}
    n["pos"] = {"class_type": "CLIPTextEncode", "inputs": {"text": prompt, "clip": ["clip", 0]}}
    n["neg"] = {"class_type": "CLIPTextEncode", "inputs": {"text": NEGATIVE, "clip": ["clip", 0]}}
    n["cond"] = {"class_type": "LTXVConditioning", "inputs": {"positive": ["pos", 0], "negative": ["neg", 0], "frame_rate": FPS}}
    n["vlat"] = {"class_type": "EmptyLTXVLatentVideo", "inputs": {"width": WIDTH // 2, "height": HEIGHT // 2, "length": length, "batch_size": 1}}
    n["alat"] = {"class_type": "LTXVEmptyLatentAudio", "inputs": {"frames_number": length, "frame_rate": FPS, "batch_size": 1, "audio_vae": ["avae", 0]}}
    first = ["vlat", 0]
    if image:
        # Image to video: the start image guides pass 1 (strength 0.7) and is set again after the
        # upscale (strength 1), as in the "Image to Video (LTX-2.5)" template.
        n["img"] = {"class_type": "LoadImage", "inputs": {"image": image}}
        n["pre"] = {"class_type": "LTXVPreprocess", "inputs": {"image": ["img", 0], "img_compression": 18}}
        n["i2v1"] = {"class_type": "LTXVImgToVideoInplace", "inputs": {"vae": ["vvae", 0], "image": ["pre", 0], "latent": ["vlat", 0], "strength": 0.7, "bypass": False}}
        first = ["i2v1", 0]
    n["av1"] = {"class_type": "LTXVConcatAVLatent", "inputs": {"video_latent": first, "audio_latent": ["alat", 0]}}
    # Pass 1 (half size).
    n["noise1"] = {"class_type": "RandomNoise", "inputs": {"noise_seed": seed}}
    n["guide1"] = {"class_type": "LTXVDualCFGGuider", "inputs": {"model": ["unet", 0], "positive": ["cond", 0], "negative": ["cond", 1], "video_cfg": 1, "audio_cfg": 1}}
    n["samp1"] = {"class_type": "KSamplerSelect", "inputs": {"sampler_name": "euler_ancestral"}}
    n["sig1"] = {"class_type": "ManualSigmas", "inputs": {"sigmas": "1.0, 0.99375, 0.9875, 0.98125, 0.975, 0.909375, 0.725, 0.421875, 0.0"}}
    n["run1"] = {"class_type": "SamplerCustomAdvanced", "inputs": {"noise": ["noise1", 0], "guider": ["guide1", 0], "sampler": ["samp1", 0], "sigmas": ["sig1", 0], "latent_image": ["av1", 0]}}
    n["sep1"] = {"class_type": "LTXVSeparateAVLatent", "inputs": {"av_latent": ["run1", 0]}}
    # x2 latent upscale, then pass 2 (refine).
    n["up"] = {"class_type": "LTXVLatentUpsampler", "inputs": {"samples": ["sep1", 0], "upscale_model": ["upm", 0], "vae": ["vvae", 0]}}
    second = ["up", 0]
    if image:
        n["i2v2"] = {"class_type": "LTXVImgToVideoInplace", "inputs": {"vae": ["vvae", 0], "image": ["pre", 0], "latent": ["up", 0], "strength": 1, "bypass": False}}
        second = ["i2v2", 0]
    n["av2"] = {"class_type": "LTXVConcatAVLatent", "inputs": {"video_latent": second, "audio_latent": ["sep1", 1]}}
    n["noise2"] = {"class_type": "RandomNoise", "inputs": {"noise_seed": 42}}
    n["guide2"] = {"class_type": "LTXVDualCFGGuider", "inputs": {"model": ["unet", 0], "positive": ["cond", 0], "negative": ["cond", 1], "video_cfg": 1, "audio_cfg": 1}}
    n["samp2"] = {"class_type": "KSamplerSelect", "inputs": {"sampler_name": "euler_ancestral"}}
    n["sig2"] = {"class_type": "ManualSigmas", "inputs": {"sigmas": "0.85, 0.7250, 0.4219, 0.0"}}
    n["run2"] = {"class_type": "SamplerCustomAdvanced", "inputs": {"noise": ["noise2", 0], "guider": ["guide2", 0], "sampler": ["samp2", 0], "sigmas": ["sig2", 0], "latent_image": ["av2", 0]}}
    n["sep2"] = {"class_type": "LTXVSeparateAVLatent", "inputs": {"av_latent": ["run2", 0]}}
    n["dec"] = {"class_type": "VAEDecodeTiled", "inputs": {"samples": ["sep2", 0], "vae": ["vvae", 0], "tile_size": 512, "overlap": 64, "temporal_size": 64, "temporal_overlap": 16}}
    n["adec"] = {"class_type": "LTXVAudioVAEDecode", "inputs": {"samples": ["sep2", 1], "audio_vae": ["avae", 0]}}
    n["vid"] = {"class_type": "CreateVideo", "inputs": {"images": ["dec", 0], "audio": ["adec", 0], "fps": FPS}}
    n["save"] = {"class_type": "SaveVideo", "inputs": {"video": ["vid", 0], "filename_prefix": prefix, "format": "mp4", "codec": "h264"}}
    return n


def main() -> None:
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    spec = json.load(open(sys.argv[1]))
    clips, style = (spec, "") if isinstance(spec, list) else (spec["items"], spec.get("style", ""))

    def make(c: dict, out: str) -> None:
        image = upload_image(c["image"]) if c.get("image") else None
        prompt = f"{c['prompt']} {style}".strip()
        run_graph(graph(prompt, int(c.get("seconds", 5)), int(c.get("seed", 42)), f"stebritra/{c['name']}", image), out, c["name"])

    run_list(clips, sys.argv[2], "mp4", make)


if __name__ == "__main__":
    main()
