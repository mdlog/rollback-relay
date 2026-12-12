#!/usr/bin/env python3
"""Assembles the video: each beat's frames (out/clips.json, each held until the next one) become a
lossless 30 fps 1920x1080 segment with that beat's narration; the segments are joined, the captions burned
in, and the mix brought to -16 LUFS. Refuses to emit anything over 3:00. Writes a contact sheet."""
import json
import pathlib
import shutil
import subprocess
import sys

VIDEO = pathlib.Path(__file__).resolve().parent
OUT = VIDEO / "out"
SEG = pathlib.Path("/var/tmp/rollback-relay-video/seg")
FINAL = OUT / "rollback-relay-demo.mp4"
LIMIT_S = 180.0


def ff(*args, cwd=None):
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *args], check=True, cwd=cwd)


def probe(path, entries="format=duration"):
    return subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", entries, "-of", "csv=p=0", str(path)], text=True).strip()


def concat_list(clip):
    """ffconcat list: every frame lasts until the next one; the first starts at 0."""
    beat_dir, seg_s = pathlib.Path(clip["dir"]), clip["segmentS"]
    frames = [f for f in clip["frames"] if f["t"] < seg_s]
    lines = ["ffconcat version 1.0"]
    for i, fr in enumerate(frames):
        start = 0.0 if i == 0 else fr["t"]
        end = seg_s + 0.1 if i + 1 == len(frames) else max(frames[i + 1]["t"], start + 0.001)
        lines.append(f"file '{beat_dir / fr['f']}'")
        lines.append(f"duration {end - start:.4f}")
    lines.append(f"file '{beat_dir / frames[-1]['f']}'")
    p = SEG / f"{clip['id']}.ffconcat"
    p.write_text("\n".join(lines) + "\n")
    return p


def build_segment(clip, row):
    seg_s, d = clip["segmentS"], row["delayMs"]
    out = SEG / f"{clip['id']}.mkv"
    ff("-f", "concat", "-safe", "0", "-i", str(concat_list(clip)), "-i", str(OUT / "audio" / row["mp3"]),
       "-filter_complex",
       f"[0:v]scale=1920:1080:flags=lanczos:in_range=pc:out_range=tv,setsar=1,fps=30,trim=duration={seg_s},setpts=PTS-STARTPTS,format=yuv420p[v];"
       f"[1:a]aresample=48000,aformat=channel_layouts=stereo,adelay={d}|{d},apad,atrim=duration={seg_s}[a]",
       "-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", "-pix_fmt", "yuv420p", "-r", "30",
       "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2", "-t", f"{seg_s}", str(out))
    print(f"  {clip['id']:12} {seg_s:6.2f}s -> {float(probe(out)):6.2f}s")
    return out


def main():
    SEG.mkdir(parents=True, exist_ok=True)
    audio = {a["id"]: a for a in json.loads((OUT / "audio" / "index.json").read_text())}
    clips = json.loads((OUT / "clips.json").read_text())
    parts = [build_segment(c, audio[c["id"]]) for c in clips]
    (SEG / "list.txt").write_text("".join(f"file '{p}'\n" for p in parts))
    ff("-f", "concat", "-safe", "0", "-i", "list.txt", "-c", "copy", "concat.mkv", cwd=SEG)
    shutil.copy(OUT / "captions.ass", SEG / "captions.ass")
    # ElevenLabs narration comes out near -22 LUFS; bring it to -16 LUFS for YouTube.
    # Segments are lossless, so this is the only lossy pass; stillimage suits held terminal frames.
    ff("-i", "concat.mkv", "-vf", "ass=captions.ass", "-af", "loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000",
       "-c:v", "libx264", "-preset", "slow", "-tune", "stillimage", "-crf", "20", "-pix_fmt", "yuv420p",
       # A keyframe at most every 20 s (cuts still get one): a dense terminal keyframe costs ~190 KB.
       "-x264-params", "keyint=600:min-keyint=30",
       "-c:a", "aac", "-b:a", "96k", "-ar", "48000", "-movflags", "+faststart", str(FINAL), cwd=SEG)
    shutil.copy(OUT / "captions.srt", FINAL.with_suffix(".srt"))
    total = float(probe(FINAL))
    ff("-i", str(FINAL), "-vf", "fps=1/5,scale=480:-1,tile=6x6", "-frames:v", "1", str(OUT / "contact.png"))
    print(f"\n{FINAL.relative_to(VIDEO.parent)}: {total:.1f}s, {probe(FINAL, 'stream=width,height,r_frame_rate').splitlines()[0]}, {FINAL.stat().st_size / 1e6:.1f} MB")
    if total > LIMIT_S:
        sys.exit(f"over 3:00 by {total - LIMIT_S:.1f}s: shorten the narration")
    print("ok: under 3:00. Contact sheet: video/out/contact.png")


if __name__ == "__main__":
    main()
