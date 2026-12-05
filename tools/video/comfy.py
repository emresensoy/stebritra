"""
Shared helpers for the demo video tools: ComfyUI HTTP calls and the GPU queue job contract
(progress reports through the `gpusira` CLI when present; exit code 75 when GPUSIRA_STOP exists).
COMFY_URL is the ComfyUI server, e.g. http://127.0.0.1:8188.
"""
import json
import os
import subprocess
import sys
import time
import urllib.parse
import urllib.request
import uuid

COMFY = os.environ.get("COMFY_URL", "http://127.0.0.1:8188").rstrip("/")


def progress(done: int, total: int) -> None:
    try:
        subprocess.run(["gpusira", "progress", str(done), str(total)], check=False, timeout=10,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception:
        pass


def stop_requested() -> bool:
    flag = os.environ.get("GPUSIRA_STOP")
    return bool(flag) and os.path.exists(flag)


def exit_if_stopped() -> None:
    if stop_requested():
        print("stop requested", flush=True)
        sys.exit(75)


def http_json(url: str, body: dict | None = None) -> dict:
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"} if data else {})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read())


def upload_image(path: str) -> str:
    """Upload a local image to ComfyUI's input folder (subfolder stebritra); returns the LoadImage name."""
    boundary = uuid.uuid4().hex
    name = os.path.basename(path)
    with open(path, "rb") as f:
        payload = f.read()
    parts = [
        f'--{boundary}\r\nContent-Disposition: form-data; name="subfolder"\r\n\r\nstebritra\r\n'.encode(),
        f'--{boundary}\r\nContent-Disposition: form-data; name="overwrite"\r\n\r\ntrue\r\n'.encode(),
        f'--{boundary}\r\nContent-Disposition: form-data; name="image"; filename="{name}"\r\n'
        f'Content-Type: application/octet-stream\r\n\r\n'.encode() + payload + b"\r\n",
        f"--{boundary}--\r\n".encode(),
    ]
    req = urllib.request.Request(f"{COMFY}/upload/image", data=b"".join(parts),
                                 headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
    with urllib.request.urlopen(req, timeout=120) as r:
        res = json.loads(r.read())
    return f"{res['subfolder']}/{res['name']}" if res.get("subfolder") else res["name"]


def run_graph(graph: dict, out_path: str, label: str, timeout_s: int = 3600) -> None:
    """Queue an API-format graph, wait for it, save its first output file to out_path (atomic)."""
    exit_if_stopped()
    res = http_json(f"{COMFY}/prompt", {"prompt": graph, "client_id": "stebritra-" + uuid.uuid4().hex[:8]})
    pid = res["prompt_id"]
    print(f"{label}: prompt {pid}", flush=True)
    t0 = time.time()
    while True:
        time.sleep(3)
        h = http_json(f"{COMFY}/history/{pid}")
        if pid in h:
            entry = h[pid]
            status = entry.get("status", {})
            if status.get("status_str") == "error":
                raise RuntimeError(f"{label}: ComfyUI error: {json.dumps(status)[:800]}")
            files = [f for o in entry.get("outputs", {}).values() for k in ("images", "videos", "gifs", "audio") for f in o.get(k, [])]
            if not files:
                raise RuntimeError(f"{label}: no output: {json.dumps(entry.get('outputs'))[:400]}")
            f = files[0]
            q = urllib.parse.urlencode({"filename": f["filename"], "subfolder": f.get("subfolder", ""), "type": f.get("type", "output")})
            tmp = out_path + ".part"
            with urllib.request.urlopen(f"{COMFY}/view?{q}", timeout=300) as r, open(tmp, "wb") as w:
                w.write(r.read())
            os.replace(tmp, out_path)
            print(f"{label}: saved {out_path} after {time.time() - t0:.0f} s", flush=True)
            return
        # On a cancel the dispatcher interrupts our prompt; nothing partial is kept.
        exit_if_stopped()
        if time.time() - t0 > timeout_s:
            raise RuntimeError(f"{label}: timed out")


def run_list(items: list[dict], out_dir: str, ext: str, make) -> None:
    """Run make(item, out_path) for every item whose <out_dir>/<name>.<ext> is missing (resume)."""
    os.makedirs(out_dir, exist_ok=True)
    path = lambda it: os.path.join(out_dir, f"{it['name']}.{ext}")
    done = sum(os.path.exists(path(it)) for it in items)
    progress(done, len(items))
    for it in items:
        if os.path.exists(path(it)):
            continue
        make(it, path(it))
        done += 1
        progress(done, len(items))
