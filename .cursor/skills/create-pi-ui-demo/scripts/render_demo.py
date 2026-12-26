#!/usr/bin/env python3
"""Deterministic 2x Retina 1080p60 / Native 4K60 / Fast 720p60 demo renderer with anti-banding H.264 pipeline."""

from __future__ import annotations

import argparse
import base64
from concurrent.futures import ProcessPoolExecutor
from io import BytesIO
from pathlib import Path
import shutil
import struct
import subprocess
import tempfile
import time


def find_chrome(explicit: str | None = None) -> str:
    """Resolve Chrome/Chromium executable across macOS and Linux."""
    if explicit:
        path = Path(explicit)
        if not path.is_file():
            raise FileNotFoundError(f"Chrome executable not found: {explicit}")
        return str(path)
    candidates = [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ]
    for candidate in candidates:
        if Path(candidate).is_file():
            return candidate
    for name in ("google-chrome-stable", "google-chrome", "chromium", "chromium-browser"):
        found = shutil.which(name)
        if found:
            return found
    raise FileNotFoundError("Chrome/Chromium executable not found; pass --chrome <path>.")


def render_preview_sheet(
    html_uri: str,
    chrome_bin: str,
    out_dir: Path,
    width: int,
    height: int,
    stamps: list[float],
    crop_stamps: list[float],
    native_4k: bool,
) -> None:
    """Render key timestamps at 2x Retina into a contact sheet plus 1:1 sharpness crops."""
    from PIL import Image
    from playwright.sync_api import sync_playwright

    thumbs: list[Image.Image] = []
    crops: list[tuple[float, Image.Image]] = []
    out_w = width * 2 if native_4k else width
    out_h = height * 2 if native_4k else height

    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=chrome_bin, headless=True)
        try:
            page = browser.new_page(viewport={"width": width, "height": height}, device_scale_factor=2)
            page.goto(html_uri, wait_until="load")
            page.evaluate("() => document.fonts.ready")
            for s in stamps:
                page.evaluate("(t) => window.renderAt(t)", s)
                raw = page.screenshot(type="png")
                im_2x = Image.open(BytesIO(raw))
                expected_2x = (width * 2, height * 2)
                if im_2x.size != expected_2x:
                    raise RuntimeError(f"Preview expected 2x capture {expected_2x}, got {im_2x.size}")
                im_target = im_2x if native_4k else im_2x.resize((width, height), Image.Resampling.LANCZOS)
                if any(abs(s - cs) < 1e-4 for cs in crop_stamps):
                    crop = im_target.crop(
                        (int(out_w * 0.36), int(out_h * 0.16), int(out_w * 0.94), int(out_h * 0.88))
                    )
                    crops.append((s, crop))
                thumbs.append(im_target.resize((640, 360), Image.Resampling.LANCZOS))
        finally:
            browser.close()

    cols = 4 if len(thumbs) > 12 else 3
    rows = (len(thumbs) + cols - 1) // cols
    sheet = Image.new("RGB", (640 * cols, 360 * rows), (10, 10, 14))
    for i, im in enumerate(thumbs):
        r, c = divmod(i, cols)
        sheet.paste(im, (c * 640, r * 360))
    sheet_path = out_dir / "preview_sheet.png"
    sheet.save(sheet_path)

    if len(crops) == 1 and not native_4k:
        crop_path = out_dir / "sharpness_1to1.png"
        crops[0][1].save(crop_path)
        print(f"Saved preview sheet ({out_w}x{out_h}): {sheet_path} and 1:1 crop: {crop_path}")
    else:
        print(f"Saved preview sheet ({out_w}x{out_h}): {sheet_path}")
        for s, crop in crops:
            tag = "4k_" if native_4k else ""
            crop_path = out_dir / f"sharpness_{tag}1to1_{s:.2f}s.png"
            crop.save(crop_path)
            print(f"Saved 1:1 crop: {crop_path}")


def _render_chunk(
    args: tuple[int, int, int, float, str, str, str, int, int, int, int, str, int, bool, bool],
) -> str:
    (
        chunk_id,
        start_f,
        end_f,
        start_s,
        out_path,
        html_uri,
        chrome_bin,
        width,
        height,
        fps,
        crf,
        preset,
        dpr,
        native_4k,
        scale_720p,
    ) = args

    if scale_720p:
        vf = (
            "scale=1280:720:in_range=pc:out_color_matrix=bt709:out_range=tv:"
            "flags=lanczos+accurate_rnd+full_chroma_int,format=yuv420p"
        )
        level = "4.2"
    elif native_4k:
        # Native 3840x2160: 10-bit deband + Floyd-Steinberg error-diffusion dither eliminates 8-bit dark banding
        vf = (
            "scale=in_range=pc:out_color_matrix=bt709:out_range=tv:flags=accurate_rnd+full_chroma_int,"
            "format=yuv420p10le,"
            "deband=1thr=0.012:2thr=0.012:3thr=0.012:range=16:blur=1,"
            "scale=flags=accurate_rnd+full_chroma_int:sws_dither=ed,"
            "format=yuv420p"
        )
        level = "5.2"
    else:
        vf = (
            f"scale={width}:{height}:in_range=pc:out_color_matrix=bt709:out_range=tv:"
            "flags=lanczos+accurate_rnd+full_chroma_int,"
            "format=yuv420p10le,"
            "deband=1thr=0.012:2thr=0.012:3thr=0.012:range=16:blur=1,"
            "scale=flags=accurate_rnd+full_chroma_int:sws_dither=ed,"
            "format=yuv420p"
        )
        level = "4.2"

    ffmpeg_cmd = [
        "ffmpeg",
        "-y",
        "-loglevel", "error",
        "-f", "image2pipe",
        "-vcodec", "png",
        "-framerate", str(fps),
        "-i", "-",
        "-vf", vf,
        "-c:v", "libx264",
        "-profile:v", "high",
        "-level", level,
        "-preset", preset,
        "-crf", str(crf),
        "-x264-params", "aq-mode=3:aq-strength=0.95:deblock=-1,-1",
        "-g", str(fps),
        "-pix_fmt", "yuv420p",
        "-color_primaries", "bt709",
        "-color_trc", "bt709",
        "-colorspace", "bt709",
        out_path,
    ]
    proc = subprocess.Popen(ffmpeg_cmd, stdin=subprocess.PIPE)
    assert proc.stdin is not None
    expected_capture = (width * dpr, height * dpr)
    failed = False
    try:
        from playwright.sync_api import sync_playwright

        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=chrome_bin, headless=True)
            try:
                page = browser.new_page(viewport={"width": width, "height": height}, device_scale_factor=dpr)
                page.goto(html_uri, wait_until="load")
                page.evaluate("() => document.fonts.ready")
                cdp = page.context.new_cdp_session(page)
                # Explicit CDP device metrics override prevents headless Page.captureScreenshot from silently falling back to 1x DPR
                cdp.send(
                    "Emulation.setDeviceMetricsOverride",
                    {"width": width, "height": height, "deviceScaleFactor": dpr, "mobile": False},
                )

                for f in range(start_f, end_f):
                    t = start_s + f / fps
                    page.evaluate("(t) => window.renderAt(t)", t)
                    res = cdp.send(
                        "Page.captureScreenshot",
                        {"format": "png", "fromSurface": True, "optimizeForSpeed": True},
                    )
                    raw = base64.b64decode(res["data"])
                    if f == start_f:
                        actual_capture = struct.unpack(">II", raw[16:24])
                        if actual_capture != expected_capture:
                            raise RuntimeError(
                                f"Chunk {chunk_id}: expected {expected_capture} PNG capture, got {actual_capture}"
                            )
                    proc.stdin.write(raw)
            finally:
                browser.close()
    except BaseException:
        failed = True
        raise
    finally:
        try:
            proc.stdin.close()
        except OSError:
            pass
        if failed:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
        else:
            ret = proc.wait()
            if ret != 0:
                raise RuntimeError(f"ffmpeg chunk {chunk_id} exited with {ret}")
    return out_path


def render_full(
    html_uri: str,
    chrome_bin: str,
    audio_path: Path | None,
    out_mp4: Path,
    width: int,
    height: int,
    fps: int,
    start_s: float,
    duration: float,
    workers: int,
    crf: int,
    preset: str,
    native_4k: bool,
    scale_720p: bool,
) -> None:
    t0 = time.time()
    dpr = 1 if scale_720p else 2
    total_frames = int(round(duration * fps))
    chunks_dir = Path(tempfile.mkdtemp(prefix=f".chunks-{out_mp4.stem}-", dir=out_mp4.parent))

    try:
        # Align chunk boundaries to whole seconds so GOP keyframes line up for lossless -c:v copy concat
        total_secs = max(1, (total_frames + fps - 1) // fps)
        secs_per = max(1, (total_secs + workers - 1) // workers)
        jobs = []
        for i in range(workers):
            sf = i * secs_per * fps
            ef = min(total_frames, (i + 1) * secs_per * fps)
            if sf >= ef:
                break
            jobs.append(
                (
                    i,
                    sf,
                    ef,
                    start_s,
                    str(chunks_dir / f"part_{i:02d}.mp4"),
                    html_uri,
                    chrome_bin,
                    width,
                    height,
                    fps,
                    crf,
                    preset,
                    dpr,
                    native_4k,
                    scale_720p,
                )
            )

        if scale_720p:
            mode_desc = f"Fast 720p (1280x720@{fps}fps, start={start_s:.1f}s)"
        elif native_4k:
            mode_desc = f"Native 4K ({width*2}x{height*2}@{fps}fps, crf={crf}, preset={preset})"
        else:
            mode_desc = f"2x Retina ({width*2}x{height*2} -> Lanczos {width}x{height}@{fps}fps, crf={crf})"
        print(f"Rendering {total_frames} frames at {mode_desc} across {len(jobs)} workers...")

        with ProcessPoolExecutor(max_workers=len(jobs)) as ex:
            parts = list(ex.map(_render_chunk, jobs))

        concat_txt = chunks_dir / "concat.txt"
        concat_txt.write_text("\n".join(f"file '{Path(p).resolve()}'" for p in parts) + "\n")

        cmd = ["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(concat_txt)]
        if audio_path is not None:
            if start_s > 0.0:
                audio_dur_raw = subprocess.check_output(
                    [
                        "ffprobe", "-v", "error", "-show_entries", "format=duration",
                        "-of", "default=noprint_wrappers=1:nokey=1", str(audio_path),
                    ]
                ).decode().strip()
                audio_dur = float(audio_dur_raw) if audio_dur_raw else 0.0
                if audio_dur <= start_s:
                    raise ValueError(
                        f"--audio ({audio_dur:.2f}s) is shorter than --start ({start_s:.2f}s); cannot slice audio."
                    )
                audio_slice = chunks_dir / "audio_slice.wav"
                fade_out = max(0.0, duration - 0.35)
                subprocess.run(
                    [
                        "ffmpeg", "-y", "-loglevel", "error",
                        "-ss", str(start_s), "-t", str(duration), "-i", str(audio_path),
                        "-af", f"afade=t=in:st=0:d=0.25,afade=t=out:st={fade_out:.3f}:d=0.35",
                        str(audio_slice),
                    ],
                    check=True,
                )
                mux_audio = audio_slice
            else:
                mux_audio = audio_path
            cmd += ["-i", str(mux_audio), "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-shortest"]
        else:
            cmd += ["-c:v", "copy"]
        cmd += ["-movflags", "+faststart", str(out_mp4)]
        subprocess.run(cmd, check=True)
        elapsed = time.time() - t0
        size_mb = out_mp4.stat().st_size / 1024 / 1024
        print(f"Done in {elapsed:.1f}s -> {out_mp4} ({size_mb:.2f} MB)")
    finally:
        shutil.rmtree(chunks_dir, ignore_errors=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--html", required=True, help="Path to demo HTML file exposing window.renderAt(t).")
    parser.add_argument("--audio", help="Optional WAV/AAC audio file to mux with video.")
    parser.add_argument("--out", help="Output MP4 path (or preview output directory when --preview is set).")
    parser.add_argument("--start", type=float, default=0.0, help="Start timestamp in seconds (default: 0.0).")
    parser.add_argument("--duration", type=float, default=38.0, help="Duration in seconds (default: 38.0).")
    parser.add_argument("--fps", type=int, default=60, help="Frame rate (default: 60).")
    parser.add_argument("--width", type=int, default=1920, help="Logical viewport width (default: 1920).")
    parser.add_argument("--height", type=int, default=1080, help="Logical viewport height (default: 1080).")
    parser.add_argument("--native-4k", action="store_true", help="Output native 3840x2160 (2x logical) without downscaling.")
    parser.add_argument("--scale-720p", action="store_true", help="Fast 1x DPR 1280x720 output for quick motion prototypes.")
    parser.add_argument("--workers", type=int, default=6, help="Parallel Chromium workers (default: 6).")
    parser.add_argument("--crf", type=int, help="H.264 CRF quality (default: 14 for 4K, 17 for 720p, 13 for 1080p).")
    parser.add_argument("--preset", help="libx264 preset (default: fast for 4K/720p, medium for 1080p).")
    parser.add_argument("--chrome", help="Chrome/Chromium executable path (auto-detected if omitted).")
    parser.add_argument("--preview", action="store_true", help="Render contact sheet + 1:1 crop(s) instead of full MP4.")
    parser.add_argument("--stamps", help="Comma-separated preview timestamps in seconds.")
    parser.add_argument("--crop-stamps", help="Comma-separated timestamps in --stamps to save as 1:1 sharpness crops.")
    args = parser.parse_args()

    if args.native_4k and args.scale_720p:
        raise ValueError("--native-4k and --scale-720p are mutually exclusive.")

    chrome_bin = find_chrome(args.chrome)
    html_path = Path(args.html).resolve()
    if not html_path.is_file():
        raise FileNotFoundError(f"HTML file not found: {html_path}")
    html_uri = html_path.as_uri()

    if args.preview:
        if args.stamps:
            stamps = [float(s.strip()) for s in args.stamps.split(",") if s.strip()]
        else:
            stamps = [round(args.duration * (i + 0.5) / 12.0, 2) for i in range(12)]
        if args.crop_stamps:
            crop_stamps = [float(s.strip()) for s in args.crop_stamps.split(",") if s.strip()]
        else:
            crop_stamps = [stamps[len(stamps) // 2]]
        out_dir = Path(args.out).resolve() if args.out else html_path.parent
        out_dir.mkdir(parents=True, exist_ok=True)
        render_preview_sheet(html_uri, chrome_bin, out_dir, args.width, args.height, stamps, crop_stamps, args.native_4k)
        return

    out_mp4 = Path(args.out).resolve() if args.out else html_path.with_suffix(".mp4")
    out_mp4.parent.mkdir(parents=True, exist_ok=True)
    audio_path = Path(args.audio).resolve() if args.audio else None
    if audio_path is not None and not audio_path.is_file():
        raise FileNotFoundError(f"Audio file not found: {audio_path}")

    crf = args.crf if args.crf is not None else (17 if args.scale_720p else (14 if args.native_4k else 13))
    preset = args.preset if args.preset else ("fast" if (args.native_4k or args.scale_720p) else "medium")

    render_full(
        html_uri,
        chrome_bin,
        audio_path,
        out_mp4,
        args.width,
        args.height,
        args.fps,
        args.start,
        args.duration,
        args.workers,
        crf,
        preset,
        args.native_4k,
        args.scale_720p,
    )


if __name__ == "__main__":
    main()
