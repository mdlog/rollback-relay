# Demo video pipeline

Makes `video/out/rollback-relay-demo.mp4` (under 3:00, 1080p30) from one real run on QNX 8.0.
Nothing is screen-recorded: the run is captured as text, then laid out and paced to the narration.

```bash
python3 -I video/capture.py --build   # build the QNX image, run scripts/qnx/demo_qnx.sh, log both panes
python3 -I video/tts.py --check       # every anchor line exists in the take; costs nothing
python3 -I video/tts.py               # ElevenLabs narration (key in ~/.config/elevenlabs/env), cached per beat
npm --prefix video install            # playwright-core; frames are rendered by the system Chrome
node video/frames.cjs                 # one PNG each time the screen changes
python3 -I video/captions.py          # captions.ass, captions.srt, timeline.json
python3 -I video/build.py             # MP4, .srt beside it, contact.png (a frame every 5 s)
python3 -I video/youtube.py           # youtube.md: title, description, chapters
```

| File | Job |
|---|---|
| `capture.py` | Runs the demo, tails the QEMU serial console, writes `out/take/events.jsonl` (`{t, src: console/operator, text}`) and `take.json` (date, steps, total seconds). |
| `script.json` | The beats: narration, the take line that ends each beat, and anchors (a take line that appears when the narration says a phrase). `{totalS}` comes from the take. |
| `tts.py` | ElevenLabs `/with-timestamps`, one MP3 + word timings per beat; re-synthesises only beats whose text changed. |
| `terminal.html`, `frames.cjs` | Two panes (QNX serial console, operator) with the take's lines verbatim, in their real order and pane. Between anchors the real timeline is stretched linearly, so only the pacing is edited. |
| `captions.py`, `build.py`, `youtube.py` | Captions, assembly (refuses over 3:00, loudness -16 LUFS), upload metadata. |

`video/out/` is not committed. The committed record of a run is `demo/qnx-out/`.
