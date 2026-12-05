#!/usr/bin/env python3
"""
Edit the SteBriTra demo video from the story, the LTX clips, the proof screenshots, the narration
and the music bed (ffmpeg only, runs on this server).

    python3 tools/video/assemble.py tools/video/story.json media/video/out/stebritra-demo.mp4

Inputs (paths relative to the repository root):
  media/video/clips/<key>.mp4          illustrated clips (ltx_clip.py)
  media/video/voice/<id>.wav           narration and durations.json (tts.py)
  media/video/music/<music>.flac       music bed (ace_music.py), optional
  segment "proof"/"proof2" images       real screenshots (stellar.expert)
  site/assets/logo-wordmark.svg         title and end card

Each segment lasts lead + narration + tail seconds. A clip shorter than that is slowed down (up to
1.4x), then its last frame is held; a segment's "clip_seconds" uses only the clip's first seconds.
On the "end" segment the clip runs at most 1.2x its length, then the end card takes over. Captions are burned in from the narration text, so the video
also works muted.
"""
import json
import os
import re
import subprocess
import sys
import tempfile

W, H, FPS = 1920, 1080, 24
LEAD, TAIL = 0.4, 0.7
FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
FONT_REG = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
NAVY = "0x0b1a44"
BADGE = {"green": "0x16a34a", "red": "0xdc2626", "orange": "0xea580c", "teal": "0x0d9488"}
MUSIC = os.environ.get("MUSIC", "media/video/music/bed-a.flac")  # MUSIC=... to try another bed
END_CARD_SECONDS = 4.0
CLIPS = os.environ.get("CLIPS_DIR", "media/video/clips")  # a draft edit can point at stand-in clips


def ff(*args: str) -> None:
    subprocess.run(["ffmpeg", "-v", "error", "-y", *args], check=True)


WORK = "media/video/work"  # intermediate files, replaced on every run
_TEXT_DIR = os.path.join(WORK, "text")


def txt(text: str) -> str:
    """drawtext options for a literal text: read from a file, so nothing needs escaping."""
    path = os.path.join(_TEXT_DIR, f"{len(os.listdir(_TEXT_DIR))}.txt")
    with open(path, "w") as f:
        f.write(text)
    return f"textfile={path}:expansion=none"


def duration(path: str) -> float:
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
                         check=True, capture_output=True, text=True).stdout
    return float(out.strip())


def badge_filter(text: str, color: str, start: float) -> str:
    # Rounded look via a thick box border; fades in over 0.3 s.
    alpha = f"if(lt(t,{start:.2f}),0,min(1,(t-{start:.2f})/0.3))"
    return (f"drawtext=fontfile={FONT}:{txt(text)}:fontsize=56:fontcolor=white:"
            f"box=1:boxcolor={BADGE[color]}@0.95:boxborderw=26:x=(w-text_w)/2:y=70:alpha='{alpha}'")


def label_filter(text: str) -> str:
    return (f"drawtext=fontfile={FONT}:{txt(text)}:fontsize=40:fontcolor=white:"
            f"box=1:boxcolor=0x0d9488@0.95:boxborderw=20:x=(w-text_w)/2:y=48")


def clip_piece(src: str, total: float, out: str, extra: list[str], use: float | None = None) -> None:
    """use: only the clip's first `use` seconds (LTX clips can drift in their last seconds)."""
    clip = min(duration(src), use or float("inf"))
    factor = min(1.4, max(1.0, total / clip))
    hold = max(0.0, total - clip * factor) + 0.1
    vf = [f"setpts={factor:.4f}*PTS", f"fps={FPS}", f"scale={W}:{H}:flags=lanczos,setsar=1",
          f"tpad=stop_mode=clone:stop_duration={hold:.2f}", f"trim=duration={total:.3f}", "setpts=PTS-STARTPTS", *extra,
          f"fade=in:st=0:d=0.25,fade=out:st={total - 0.25:.3f}:d=0.25", "format=yuv420p"]
    ff("-t", f"{clip:.3f}", "-i", src, "-an", "-vf", ",".join(vf), "-c:v", "libx264", "-crf", "14", "-preset", "medium", "-r", str(FPS), out)


def still_piece(images: list[tuple[str, str]], total: float, out: str) -> None:
    """Screenshots with a slow zoom; each (image, label) gets an equal share of the time."""
    parts = []
    share = total / len(images)
    with tempfile.TemporaryDirectory() as tmp:
        for i, (img, label) in enumerate(images):
            frames = int(round(share * FPS))
            part = os.path.join(tmp, f"{i}.mp4")
            vf = (f"scale={W * 2}:{H * 2}:force_original_aspect_ratio=decrease,pad={W * 2}:{H * 2}:(ow-iw)/2:(oh-ih)/2:color=0x24292f,"
                  f"zoompan=z='1+0.06*on/{frames}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d={frames}:s={W}x{H}:fps={FPS},"
                  f"{label_filter(label)},fade=in:st=0:d=0.25,fade=out:st={share - 0.25:.3f}:d=0.25,format=yuv420p")
            ff("-loop", "1", "-i", img, "-vf", vf, "-frames:v", str(frames), "-c:v", "libx264", "-crf", "14", "-r", str(FPS), part)
            parts.append(part)
        concat(parts, out)


def end_card(logo: str, total: float, out: str) -> None:
    lines = [("Wallets for machines", 60, 640, FONT), ("stebritra.com", 44, 740, FONT_REG),
             ("Build Your Bridge  ·  Stellar testnet", 36, 810, FONT_REG)]
    text = ",".join(f"drawtext=fontfile={f}:{txt(t)}:fontsize={s}:fontcolor=white:x=(w-text_w)/2:y={y}" for t, s, y, f in lines)
    ff("-f", "lavfi", "-i", f"color=c={NAVY}:s={W}x{H}:r={FPS}:d={total:.3f}", "-loop", "1", "-i", logo,
       "-filter_complex", f"[1:v]scale=1000:-1[l];[0:v][l]overlay=(W-w)/2:200:shortest=1,{text},"
                          f"fade=in:st=0:d=0.4,fade=out:st={total - 0.6:.3f}:d=0.6,format=yuv420p",
       "-t", f"{total:.3f}", "-c:v", "libx264", "-crf", "14", "-r", str(FPS), out)


def concat(parts: list[str], out: str) -> None:
    with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False) as f:
        f.writelines(f"file '{os.path.abspath(p)}'\n" for p in parts)
    ff("-f", "concat", "-safe", "0", "-i", f.name, "-c", "copy", out)
    os.unlink(f.name)


def ass_time(t: float) -> str:
    cs = int(round(t * 100))
    return f"{cs // 360000}:{cs // 6000 % 60:02d}:{cs // 100 % 60:02d}.{cs % 100:02d}"


def captions(cues: list[tuple[float, float, str]], path: str) -> None:
    head = ("[Script Info]\nScriptType: v4.00+\nPlayResX: 1920\nPlayResY: 1080\nWrapStyle: 0\n\n[V4+ Styles]\n"
            "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, "
            "StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n"
            "Style: Default,DejaVu Sans,46,&H00FFFFFF,&H00FFFFFF,&H00301A0B,&H80000000,0,0,0,0,100,100,0,0,1,3.2,1.5,2,160,160,48,1\n\n"
            "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n")
    with open(path, "w") as f:
        f.write(head)
        for a, b, text in cues:
            f.write(f"Dialogue: 0,{ass_time(a)},{ass_time(b)},Default,,0,0,0,,{text}\n")


def split_caption(text: str) -> list[str]:
    """Sentences, and long sentences split at a comma or colon near the middle (max ~80 chars a cue)."""
    out = []
    for s in re.split(r"(?<=[.!?])\s+", text.strip()):
        while len(s) > 80:
            cuts = [m.end() for m in re.finditer(r"[,:]\s", s)]
            cut = min(cuts, key=lambda c: abs(c - len(s) / 2)) if cuts else len(s)
            if cut >= len(s):
                break
            out.append(s[:cut].strip())
            s = s[cut:].strip()
        out.append(s)
    return out


def main() -> None:
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    story = json.load(open(sys.argv[1]))
    final = sys.argv[2]
    os.makedirs(os.path.dirname(final), exist_ok=True)
    durs = json.load(open("media/video/voice/durations.json"))
    work = WORK
    subprocess.run(["rm", "-rf", WORK], check=True)
    os.makedirs(_TEXT_DIR)
    logo = os.path.join(work, "logo.png")
    subprocess.run(["convert", "-background", "none", "-density", "150", "site/assets/logo-wordmark.svg", "-resize", "1000x", logo], check=True)

    pieces, voice_inputs, cues, t = [], [], [], 0.0
    for seg in story["segments"]:
        voice = durs[seg["id"]]["seconds"]
        total = LEAD + voice + TAIL
        piece = os.path.join(work, f"{seg['id']}.mp4")
        if "key" in seg:
            extra = []
            if seg.get("title"):
                # Wordmark and tagline over the first 4.5 s.
                extra.append(f"drawbox=x=0:y=70:w=iw:h=520:color={NAVY}@0.55:t=fill:enable='lt(t,4.5)'")
                extra.append(f"drawtext=fontfile={FONT}:{txt(seg['subtitle'])}:fontsize=58:fontcolor=white:"
                             f"x=(w-text_w)/2:y=500:enable='lt(t,4.5)'")
            if seg.get("badge"):
                extra.append(badge_filter(seg["badge"], seg["badge_color"], total * 0.45))
            src = f"{CLIPS}/{seg['key']}.mp4"
            use = seg.get("clip_seconds")
            clip_total = total
            if seg.get("end"):
                clip_total = min(total, min(duration(src), use or float("inf")) * 1.2)
            clip_piece(src, clip_total, piece, extra, use)
            if seg.get("title"):
                titled = piece.replace(".mp4", "-t.mp4")
                ff("-i", piece, "-loop", "1", "-t", f"{clip_total:.3f}", "-i", logo, "-filter_complex",
                   "[1:v]format=rgba,fade=out:st=4.0:d=0.5:alpha=1[l];[0:v][l]overlay=(W-w)/2:110:shortest=1,format=yuv420p",
                   "-c:v", "libx264", "-crf", "14", "-r", str(FPS), titled)
                piece = titled
            pieces.append(piece)
            if seg.get("end"):
                card = os.path.join(work, "end.mp4")
                end_card(logo, total - clip_total + END_CARD_SECONDS, card)
                pieces.append(card)
                total += END_CARD_SECONDS
        else:
            imgs = [(seg["proof"], seg["label"])]
            if seg.get("proof2"):
                imgs = [(seg["proof"], "Sensor next to gateway 1: gateway 1's wallet pays"),
                        (seg["proof2"], "Sensor next to gateway 3: gateway 3's wallet pays")]
            still_piece(imgs, total, piece)
            pieces.append(piece)
        voice_inputs.append((f"media/video/voice/{seg['id']}.wav", t + LEAD))
        chunks = split_caption(seg["say"])
        chars = sum(len(c) for c in chunks)
        a = t + LEAD
        for c in chunks:
            b = a + voice * len(c) / chars
            cues.append((a, b, c))
            a = b
        t += total
        print(f"{seg['id']}: {total:.1f} s (at {t:.1f} s)", flush=True)

    video = os.path.join(work, "video.mp4")
    concat(pieces, video)
    vlen = duration(video)

    # Narration: every segment's voice at its start time.
    args, chains = [], []
    for i, (wav, start) in enumerate(voice_inputs):
        args += ["-i", wav]
        chains.append(f"[{i}:a]aresample=48000,adelay={int(start * 1000)}:all=1[v{i}]")
    mix = "".join(f"[v{i}]" for i in range(len(voice_inputs)))
    narration = os.path.join(work, "narration.wav")
    ff(*args, "-filter_complex", ";".join(chains) + f";{mix}amix=inputs={len(voice_inputs)}:normalize=0,apad=whole_dur={vlen:.3f}[a]",
       "-map", "[a]", "-ac", "1", "-ar", "48000", narration)

    ass = os.path.join(work, "captions.ass")
    captions(cues, ass)
    audio_args = ["-i", narration]
    if os.path.exists(MUSIC):
        audio_args += ["-stream_loop", "-1", "-i", MUSIC]
        afilter = (f"[1:a]aresample=48000,asplit=2[n1][n2];[2:a]aresample=48000,atrim=0:{vlen:.3f},volume=0.22,"
                   f"afade=in:st=0:d=1.5,afade=out:st={vlen - 4:.3f}:d=4[m];"
                   f"[m][n1]sidechaincompress=threshold=0.03:ratio=6:attack=30:release=500[md];"
                   f"[md][n2]amix=inputs=2:normalize=0,loudnorm=I=-16:TP=-1.5:LRA=11[a]")
    else:
        afilter = "[1:a]aresample=48000,loudnorm=I=-16:TP=-1.5:LRA=11[a]"
    ff("-i", video, *audio_args, "-filter_complex", f"[0:v]ass={ass}[v];{afilter}", "-map", "[v]", "-map", "[a]",
       "-c:v", "libx264", "-crf", "18", "-preset", "slow", "-profile:v", "high", "-pix_fmt", "yuv420p", "-r", str(FPS),
       "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart", "-t", f"{vlen:.3f}", final)
    print(f"done: {final} ({duration(final):.1f} s)")


if __name__ == "__main__":
    main()
