/*
 * updater - relayd's update state machine, independent of how requests
 * arrive (the QNX resource manager in relayd_qnx.c, or a host test).
 *
 * Same contract as src/relayd.ts:
 *
 *   idle -> writing -> verifying -> ready          (signature_status PASS)
 *   idle -> writing -> rejected                    (signature_status FAIL)
 *
 * - a request is `manifest=<path>\npayload=<path>\n` (plus optional slot=);
 * - the manifest is verified (key, signature, payload hash) while the update
 *   is `writing`; a rejected manifest prints `attestation mismatch` and clears
 *   slot_b_ok - a bootable B is never left behind;
 * - the image is streamed into the slot in 512-byte chunks, `bytes_written`
 *   published after each one and persisted to slot.cfg, so a power cut leaves
 *   `writing` on disk (reported as incomplete_write after the restart);
 * - `verifying` re-reads and re-hashes the written slot; only then is slot B
 *   acked (slot_b_ok=1) and the state `ready`.
 */
#ifndef RELAY_UPDATER_H
#define RELAY_UPDATER_H

#include <stddef.h>

#define UP_CHUNK_SIZE 512
#define UP_PATH_MAX 512

typedef struct updater updater_t;

/* Called whenever an attribute changes (name, new value). */
typedef void (*up_publish_fn)(void *ctx, const char *name, const char *value);
/* Called for every log line (no trailing newline). */
typedef void (*up_log_fn)(void *ctx, const char *line);

typedef struct {
    const char *slot_cfg_path; /* slot.cfg the boot path reads */
    const char *slot_dir;      /* directory holding slot_a.img / slot_b.img */
    const char *key_dir;       /* signer *.pub keys */
    unsigned chunk_delay_ms;   /* pause before each chunk (power-cut demos) */
    up_publish_fn publish;
    up_log_fn log;
    void *ctx;
} up_config_t;

struct updater {
    up_config_t cfg;
    char state[24];
    char signature_status[12];
    char slot[2];
    long bytes_written;
    char manifest_hash[80];
};

/* Initialize from slot.cfg: an unfinished update on disk is reported as incomplete_write. */
void updater_init(updater_t *up, const up_config_t *cfg);

/* Apply one request. Returns 0 when the slot ended `ready`, 1 when rejected/failed. */
int updater_apply(updater_t *up, const char *request, size_t len);

/* The attributes as the object serves them, PPS-style:
 *   @update\nstate::ready\nbytes_written::4096\nsignature_status::PASS\nslot::B\n
 * Returns the length written (truncated to cap). */
int updater_format(const updater_t *up, char *buf, size_t cap);

/* Path of a slot image inside slot_dir. */
void updater_slot_path(const updater_t *up, char slot, char *buf, size_t cap);

#endif
