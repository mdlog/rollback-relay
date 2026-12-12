#!/bin/sh
# relay_boot.sh - the Rollback Relay boot sequence on QNX 8.0.
#
# Run from mkqnximage's post_start (local/snippets/post_start.custom) at the end
# of system startup, on every boot:
#
#   1. seed the factory firmware into slot A on the very first boot;
#   2. start HAM (the QNX high-availability manager) - the firmware attaches
#      to it and HAM runs the rollback when the firmware's heartbeat stops;
#   3. start relayd, the update resource manager (/dev/relay/update);
#   4. run slotsel: it reads /data/relay/slot.cfg, picks the slot, records the
#      boot and execs that slot's firmware.
#
# Everything prints to the console, so the serial log is the boot record.

RELAY=/data/relay
mkdir -p $RELAY/slots $RELAY/inbox

if [ ! -f $RELAY/slots/slot_a.img ]; then
    cp /system/bin/fwapp-v1 $RELAY/slots/slot_a.img
    chmod 555 $RELAY/slots/slot_a.img
    echo "relay_boot: first boot, factory firmware 1.0.0 installed in slot A"
fi

/system/bin/ham -t none -d &
waitfor /proc/ham 10 || echo "relay_boot: ham did not come up"

/system/bin/relayd --chunk-delay-ms ${RELAY_CHUNK_DELAY_MS:-150} &
waitfor /dev/relay/update 10 || echo "relay_boot: relayd did not come up"

/system/bin/slotsel --exec &
