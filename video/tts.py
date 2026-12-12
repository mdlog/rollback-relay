#!/usr/bin/env python3
"""Narration with ElevenLabs, one MP3 per beat, with word timings (the /with-timestamps endpoint
returns per-character alignment) for captions and for anchoring on-screen lines to phrases.

The API key is read from ~/.config/elevenlabs/env and never printed. A beat is synthesised only
when its text or the voice settings change, so edits cost credits for the changed beats only.
Numbers in the narration ({totalS}) come from the take (out/take/take.json), never typed in.

    python3 -I video/tts.py --check   # validate script + take, estimate length, spend nothing
    python3 -I video/tts.py           # synthesise what changed, write out/audio/index.json
"""
import base64
import hashlib
import json
import pathlib
import re
import subprocess
import sys
import urllib.request

VIDEO = pathlib.Path(__file__).resolve().parent
OUT = VIDEO / "out" / "audio"
TAKE = VIDEO / "out" / "take"
MODEL = "eleven_multilingual_v2"
SETTINGS = {"stability": 0.55, "similarity_boost": 0.75, "style": 0.0, "use_speaker_boost": True}
GAP_S = 0.5
LIMIT_S = 170.0


def api_key():
    for line in (pathlib.Path.home() / ".config/elevenlabs/env").read_text().splitlines():
        if line.startswith("ELEVENLABS_API_KEY="):
            return line.split("=", 1)[1].strip().strip('"')
    raise SystemExit("ELEVENLABS_API_KEY not found in ~/.config/elevenlabs/env")


def load():
    script = json.loads((VIDEO / "script.json").read_text())
    take = json.loads((TAKE / "take.json").read_text())
    events = [json.loads(line) for line in (TAKE / "events.jsonl").read_text().splitlines()]
    for b in script["beats"]:
        b["text"] = b["text"].format(**take)
    return script, take, events


def check(script, events):
    """Every anchor line exists in the take inside its beat, in order; every phrase is spoken."""
    problems, start = [], 0.0
    for b in script["beats"]:
        if b["layout"] != "terminal":
            continue
        end = next((e["t"] for e in events if e["src"] == b["until"]["src"] and re.search(b["until"]["match"], e["text"]) and e["t"] >= start), None)
        if end is None:
            problems.append(f"{b['id']}: end marker /{b['until']['match']}/ not in the take")
            continue
        last_t, last_pos = start, -1
        for a in b.get("anchors", []):
            hit = next((e for e in events if start <= e["t"] <= end and e["src"] == a["src"] and re.search(a["match"], e["text"])), None)
            if hit is None:
                problems.append(f"{b['id']}: anchor /{a['match']}/ not in the take between {start}s and {end}s")
                continue
            pos = b["text"].find(a["at"])
            if pos < 0:
                problems.append(f"{b['id']}: phrase '{a['at']}' is not in the narration")
            if hit["t"] < last_t or pos < last_pos:
                problems.append(f"{b['id']}: anchor /{a['match']}/ out of order")
            last_t, last_pos = hit["t"], pos
        start = end
    return problems


def duration_s(path):
    out = subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)], text=True)
    return float(out.strip())


def segment_seconds(audio_s, delay_ms, min_visual_ms):
    return max(audio_s + delay_ms / 1000 + GAP_S, min_visual_ms / 1000)


def words_from_alignment(al):
    """Group the per-character alignment into words (text keeps its punctuation)."""
    words, cur, start, end = [], "", None, None
    for ch, s, e in zip(al["characters"], al["character_start_times_seconds"], al["character_end_times_seconds"]):
        if ch.isspace():
            if cur:
                words.append({"start": start, "end": end, "text": cur})
            cur, start = "", None
            continue
        if start is None:
            start = s
        cur += ch
        end = e
    if cur:
        words.append({"start": start, "end": end, "text": cur})
    return words


def synth(key, voice_id, text):
    body = {"text": text, "model_id": MODEL, "voice_settings": {**SETTINGS, "speed": 1.0}}
    req = urllib.request.Request(
        f"https://api.elevenlabs.io/v1/text-to-speech/{voice_id}/with-timestamps?output_format=mp3_44100_128",
        data=json.dumps(body).encode(),
        headers={"xi-api-key": key, "Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=120) as r:
        d = json.load(r)
    return base64.b64decode(d["audio_base64"]), d["alignment"]


def main():
    script, take, events = load()
    problems = check(script, events)
    chars = sum(len(b["text"]) for b in script["beats"])
    words = sum(len(b["text"].split()) for b in script["beats"])
    print(f"{len(script['beats'])} beats, {chars} characters, {words} words (~{words / 150 * 60:.0f}s at 150 wpm)")
    if problems:
        print("\n".join(problems))
        sys.exit(1)
    if "--check" in sys.argv:
        print("check ok: nothing synthesised")
        return
    OUT.mkdir(parents=True, exist_ok=True)
    voice = script["voice"]["id"]
    key, index = None, []
    for b in script["beats"]:
        mp3, words_f, meta_f = OUT / f"{b['id']}.mp3", OUT / f"{b['id']}.words.json", OUT / f"{b['id']}.meta.json"
        h = hashlib.sha256(json.dumps([b["text"], voice, MODEL, SETTINGS]).encode()).hexdigest()[:16]
        cached = meta_f.exists() and json.loads(meta_f.read_text()).get("hash") == h and mp3.exists()
        if not cached:
            key = key or api_key()
            audio, al = synth(key, voice, b["text"])
            mp3.write_bytes(audio)
            words_f.write_text(json.dumps(words_from_alignment(al), indent=1, ensure_ascii=False))
            meta_f.write_text(json.dumps({"hash": h, "chars": len(b["text"])}))
        audio_s = duration_s(mp3)
        seg = segment_seconds(audio_s, b["delayMs"], b["minVisualMs"])
        index.append({"id": b["id"], "mp3": mp3.name, "words": words_f.name, "delayMs": b["delayMs"],
                      "audioS": round(audio_s, 3), "segmentS": round(seg, 3)})
        print(f"  {b['id']:12} {audio_s:6.2f}s speech -> {seg:6.2f}s segment{'  (cached)' if cached else ''}")
    total = sum(r["segmentS"] for r in index)
    (OUT / "index.json").write_text(json.dumps(index, indent=1))
    print(f"total {total:.1f}s (limit {LIMIT_S:.0f}s)")
    if total > LIMIT_S:
        sys.exit("over the limit: shorten the narration in video/script.json")


if __name__ == "__main__":
    main()
