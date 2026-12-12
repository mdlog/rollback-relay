#!/usr/bin/env python3
"""Writes out/youtube.md: title, description and chapters (from out/timeline.json)."""
import json
import pathlib

OUT = pathlib.Path(__file__).resolve().parent / "out"
timeline = json.loads((OUT / "timeline.json").read_text())
take = json.loads((OUT / "take" / "take.json").read_text())


def stamp(s):
    s = int(s)
    return f"{s // 60}:{s % 60:02d}"


chapters = "\n".join(f"{stamp(0 if i == 0 else row['startS'])} {row['chapter']}" for i, row in enumerate(timeline))
title = "Rollback Relay: signed A/B OTA updates that roll themselves back on QNX 8.0"
assert len(title) <= 80, len(title)
md = f"""# YouTube upload

**Title** ({len(title)} chars)

{title}

**Visibility:** Public. Not made for kids. **Captions:** upload `rollback-relay-demo.srt` (English).

**Description**

Rollback Relay is a signed A/B over-the-air updater for QNX devices. When a new firmware image boots and then stops responding, the device rolls itself back to the last good slot, with no one touching it, and reports what happened to the fleet.

Everything in this video is one real run on QNX 8.0 (QNX SDP 8.0, x86_64 on QEMU/KVM), captured {take['date']}: the left pane is the QNX serial console, the right pane is the host demo script. The lines are verbatim; only the pacing follows the narration. The whole run, image build included, took {take['totalS']} seconds.

What runs on QNX:
- relayd, a QNX resource manager (/dev/relay/update) that verifies the signed manifest, streams the image into slot B with resumable progress, and re-hashes it before marking it bootable
- a boot-time slot selector that reads the slot metadata and picks A or B
- firmware supervised by QNX HAM (High Availability Manager): missed heartbeats make HAM run the rollback and reboot
- relay attest: an attestation record (active and candidate slot, manifest hash, signature check, last rollback) that the host turns into a fleet report

Code (MIT): https://github.com/mdlog/rollback-relay

Built for the QNX Global Hackathon (Automotive & Mobility).

**Chapters**

{chapters}
"""
(OUT / "youtube.md").write_text(md)
print(md)
