#!/usr/bin/env python3
"""Film-free capture of a real QNX 8.0 run: runs scripts/qnx/demo_qnx.sh on a factory-new VM
and timestamps every line as it arrives - the QNX serial console (qnx/build/vm/console.log)
and the operator's terminal (the demo's stdout). The video shows these lines verbatim.

    python3 -I video/capture.py [--build]

Writes video/out/take/events.jsonl ({t, src, text}; t in seconds since the run started) and
video/out/take/take.json (date, step timings, total). Refuses a take whose demo did not pass.
"""
import json
import pathlib
import re
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone

VIDEO = pathlib.Path(__file__).resolve().parent
APP = VIDEO.parent
TAKE = VIDEO / "out" / "take"
CONSOLE = APP / "qnx" / "build" / "vm" / "console.log"
CTRL = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]|[\x00-\x08\x0b-\x1f\x7f]")


def clean(raw):
    return CTRL.sub("", raw.replace("\r", "")).rstrip()


def main():
    TAKE.mkdir(parents=True, exist_ok=True)
    events, lock = [], threading.Lock()
    t0 = time.monotonic()
    done = threading.Event()

    def emit(src, text):
        with lock:
            events.append({"t": round(time.monotonic() - t0, 3), "src": src, "text": text})

    def tail_console():
        # demo_qnx.sh truncates console.log when it boots the VM; follow it from then on.
        pos, buf, size_seen = 0, "", -1
        while not done.is_set() or pos < (CONSOLE.stat().st_size if CONSOLE.exists() else 0):
            if not CONSOLE.exists():
                time.sleep(0.05)
                continue
            size = CONSOLE.stat().st_size
            if size < pos or (size_seen == -1 and size < pos):
                pos, buf = 0, ""
            size_seen = size
            if size > pos:
                with CONSOLE.open("rb") as f:
                    f.seek(pos)
                    chunk = f.read(size - pos)
                pos = size
                buf += chunk.decode("utf-8", "replace")
                *lines, buf = buf.split("\n")
                for line in lines:
                    text = clean(line)
                    if text.strip() and text.strip() != "#":
                        emit("console", text)
            if done.is_set():
                break
            time.sleep(0.05)

    args = ["bash", str(APP / "scripts" / "qnx" / "demo_qnx.sh"), "--out", str(TAKE / "demo")]
    if "--build" not in sys.argv:
        args.insert(2, "--no-build")
    # Start from an empty console so no line of an earlier boot is captured.
    CONSOLE.parent.mkdir(parents=True, exist_ok=True)
    CONSOLE.write_text("")
    th = threading.Thread(target=tail_console, daemon=True)
    th.start()
    proc = subprocess.Popen(args, cwd=APP, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
    for line in proc.stdout:
        text = clean(line)
        print(text, flush=True)
        if text.strip():
            emit("operator", text)
    rc = proc.wait()
    time.sleep(0.3)
    done.set()
    th.join(timeout=5)
    if rc != 0:
        sys.exit(f"demo failed (exit {rc}): no take")

    events.sort(key=lambda e: e["t"])
    (TAKE / "events.jsonl").write_text("".join(json.dumps(e) + "\n" for e in events))
    steps = [e["text"] for e in events if e["src"] == "operator" and e["text"].startswith("step ")]
    total = next(e["text"] for e in events if e["src"] == "operator" and " steps in " in e["text"])
    total_ms = int(re.search(r"(\d+) ms", total).group(1))
    take = {
        "date": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
        "steps": steps,
        "totalMs": total_ms,
        "totalS": round(total_ms / 1000),
        "consoleLines": sum(1 for e in events if e["src"] == "console"),
        "operatorLines": sum(1 for e in events if e["src"] == "operator"),
    }
    (TAKE / "take.json").write_text(json.dumps(take, indent=1))
    print(json.dumps(take, indent=1))


if __name__ == "__main__":
    main()
