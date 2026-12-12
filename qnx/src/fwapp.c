/*
 * fwapp - the firmware that lives in an A/B slot, supervised by QNX HAM.
 *
 * slotsel execs the image of the slot it booted. The firmware:
 *
 *   1. attaches itself to HAM as an entity with a 1 s heartbeat
 *      (ham_attach_self, missed-heartbeat thresholds 3/3);
 *   2. registers what HAM must do when 3 heartbeats are missed: run
 *      `relay rollback --reason=health_timeout --reboot` (CONDHBEATMISSEDHIGH
 *      -> ham_action_execute);
 *   3. beats once a second (ham_heartbeat).
 *
 * HAM never picks a boot slot. It only runs the rollback command, which
 * clears the failed slot's ok flag in slot.cfg; the boot selector reads that
 * flag on the next boot.
 *
 * Build-time knobs (see Makefile):
 *   FW_VERSION        version string printed on the console
 *   FW_HEALTHY_BEATS  beats before the simulated defect stops the heartbeat
 *                     (-1: never - a healthy build)
 */
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include <ha/ham.h>

#ifndef FW_VERSION
#define FW_VERSION "1.0.0"
#endif
#ifndef FW_HEALTHY_BEATS
#define FW_HEALTHY_BEATS (-1)
#endif

#define HEARTBEAT_NS 1000000000ULL
#define MISSED_LOW 3
#define MISSED_HIGH 3
#define ROLLBACK_CMD "/system/bin/relay rollback --reason=health_timeout --reboot"

static const char *slot_arg(int argc, char **argv)
{
    for (int i = 1; i + 1 < argc; i++) {
        if (strcmp(argv[i], "--slot") == 0) {
            return argv[i + 1];
        }
    }
    return "?";
}

int main(int argc, char **argv)
{
    const char *slot = slot_arg(argc, argv);
    setvbuf(stdout, NULL, _IOLBF, 0);
    printf("fwapp %s: firmware running from slot %s\n", FW_VERSION, slot);

    char ename[32];
    snprintf(ename, sizeof(ename), "fwapp-%s", slot);
    ham_entity_t *self = NULL;
    if (ham_connect(0) == -1) {
        printf("fwapp: ham_connect failed (%s) - is ham running? continuing unsupervised\n", strerror(errno));
    } else if ((self = ham_attach_self(ename, HEARTBEAT_NS, MISSED_LOW, MISSED_HIGH, 0)) == NULL) {
        printf("fwapp: ham_attach_self failed (%s) - continuing unsupervised\n", strerror(errno));
    } else {
        ham_condition_t *missed = ham_condition(self, CONDHBEATMISSEDHIGH, "heartbeat-missed", 0);
        if (missed == NULL) {
            printf("fwapp: ham_condition failed (%s)\n", strerror(errno));
        } else if (ham_action_execute(missed, "rollback", ROLLBACK_CMD, 0) == NULL) {
            printf("fwapp: ham_action_execute failed (%s)\n", strerror(errno));
        } else {
            printf("fwapp: HAM supervises %s: 1 s heartbeat, %d misses -> %s\n", ename, MISSED_HIGH, ROLLBACK_CMD);
        }
    }

    long beats = 0;
    int defect_reported = 0;
    for (;;) {
        int healthy = FW_HEALTHY_BEATS < 0 || beats < FW_HEALTHY_BEATS;
        if (healthy) {
            if (self != NULL) {
                ham_heartbeat();
            }
            beats++;
            if (beats <= 3 || beats % 10 == 0) {
                printf("fwapp %s: heartbeat %ld\n", FW_VERSION, beats);
            }
        } else if (!defect_reported) {
            printf("fwapp %s: stopped sending heartbeats (simulated defect after %ld beats)\n", FW_VERSION, beats);
            defect_reported = 1;
        }
        struct timespec ts = {1, 0};
        while (nanosleep(&ts, &ts) != 0 && errno == EINTR) {
        }
    }
}
