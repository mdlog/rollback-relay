#!/usr/bin/env python3
"""Burned-in captions (ASS) and the upload SRT from the ElevenLabs word timings, laid on the
beats' real lengths (out/audio/index.json), plus out/timeline.json for build.py and the YouTube
chapters. Words are spoken as written in script.json except captionSpelling (relay-D -> relayd)."""
import json
import pathlib

VIDEO = pathlib.Path(__file__).resolve().parent
OUT = VIDEO / "out"


def cues(words, offset_s, max_chars=46, max_lines=2, min_s=1.2):
    """Fill a line to max_chars and a cue to max_lines; always end a cue at . ? ! or :"""
    out, lines, cur, start, prev_end = [], [], "", None, 0.0

    def flush(end):
        nonlocal lines, start
        if lines:
            out.append({"start": start, "end": end, "text": "\\N".join(lines)})
        lines, start = [], None

    for w in words:
        t = w["text"]
        if start is None:
            start = offset_s + w["start"]
        if cur and len(cur) + 1 + len(t) > max_chars:
            lines.append(cur)
            cur = ""
            if len(lines) == max_lines:
                flush(offset_s + prev_end)
                start = offset_s + w["start"]
        cur = (cur + " " + t).strip()
        prev_end = w["end"]
        if t.endswith((".", "?", "!", ":")):
            lines.append(cur)
            cur = ""
            flush(offset_s + prev_end)
    if cur:
        lines.append(cur)
    flush(offset_s + prev_end)
    for i, c in enumerate(out):
        nxt = out[i + 1]["start"] if i + 1 < len(out) else float("inf")
        c["end"] = max(c["end"], min(c["start"] + min_s, nxt))
    return out


def ass_time(s):
    h, rem = divmod(max(s, 0), 3600)
    m, sec = divmod(rem, 60)
    return f"{int(h)}:{int(m):02d}:{sec:05.2f}"


def srt_time(s):
    ms = int(round(max(s, 0) * 1000))
    h, ms = divmod(ms, 3600000)
    m, ms = divmod(ms, 60000)
    sec, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{sec:02d},{ms:03d}"


# libass draws the BorderStyle 3 box in OutlineColour, padded by Outline px. The panes end at
# y=898, so a two-line cue at MarginV 40 sits in the strip below them.
HEADER = """[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Cap,Inter,38,&H00FFFFFF,&H00FFFFFF,&H26130E0A,&H00000000,0,0,0,0,100,100,0,0,3,14,0,2,260,260,40,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""


def main():
    script = json.loads((VIDEO / "script.json").read_text())
    spelling = script.get("captionSpelling", {})
    chapters = {b["id"]: b["chapter"] for b in script["beats"]}
    audio = json.loads((OUT / "audio" / "index.json").read_text())
    timeline, events, srt, t = [], [], [], 0.0
    for row in audio:
        words = json.loads((OUT / "audio" / row["words"]).read_text())
        for w in words:
            for said, shown in spelling.items():
                w["text"] = w["text"].replace(said, shown)
        for c in cues(words, t + row["delayMs"] / 1000):
            events.append(f"Dialogue: 0,{ass_time(c['start'])},{ass_time(c['end'])},Cap,,0,0,0,,{c['text']}")
            srt.append((c["start"], c["end"], c["text"].replace("\\N", "\n")))
        timeline.append({"id": row["id"], "startS": round(t, 3), "segmentS": row["segmentS"], "chapter": chapters[row["id"]]})
        t += row["segmentS"]
    (OUT / "captions.ass").write_text(HEADER + "\n".join(events) + "\n")
    (OUT / "captions.srt").write_text("".join(f"{i}\n{srt_time(a)} --> {srt_time(b)}\n{x}\n\n" for i, (a, b, x) in enumerate(srt, 1)))
    (OUT / "timeline.json").write_text(json.dumps(timeline, indent=1))
    print(f"{len(srt)} cues, total {t:.1f}s -> captions.ass / captions.srt / timeline.json")


if __name__ == "__main__":
    main()
