/*
 * slotcfg - the durable A/B metadata store (slot.cfg), C implementation.
 *
 * Byte-compatible with src/slotcfg.ts and src/slotstate.ts: the same
 * `key=value` lines, the same trailing `checksum=<first 16 hex of
 * sha256(payload)>` line, the same atomic write (temp file, fsync, rename,
 * directory fsync) and the same safe default (slot A) for a missing, torn or
 * unreadable file.
 *
 * Keys keep their order: defaults first, then keys in file order, so a
 * read-modify-write by the C tools produces the same bytes as the TypeScript
 * tools for the same metadata.
 */
#ifndef RELAY_SLOTCFG_H
#define RELAY_SLOTCFG_H

#include <stddef.h>

#define SC_MAX_ENTRIES 32
#define SC_KEY_MAX 64
#define SC_VAL_MAX 160
#define SC_FILE_MAX 4096
#define SC_DETAIL_MAX 256

/* A slot may be booted this many times before it is given up on. */
#define SC_MAX_SLOT_BOOTS 3

typedef struct {
    char key[SC_KEY_MAX];
    char val[SC_VAL_MAX];
} sc_entry_t;

typedef struct {
    int n;
    sc_entry_t e[SC_MAX_ENTRIES];
} slotcfg_t;

typedef enum {
    SC_OK = 0,
    SC_EMPTY,
    SC_NO_CHECKSUM,
    SC_BAD_CHECKSUM,
    SC_BAD_LINE,
} sc_status_t;

typedef struct {
    char from_slot;
    char to_slot;
    char reason[SC_VAL_MAX];
    int boot_count_at_failure;
    char timestamp[32];
} sc_rollback_event_t;

const char *sc_status_name(sc_status_t st);

/* Defaults: slot_a_ok=1 slot_b_ok=0 active_slot=A boot counts 0, last_boot_result=none. */
void sc_defaults(slotcfg_t *cfg);
const char *sc_get(const slotcfg_t *cfg, const char *key);
/* Set (replace in place, or append). Returns 0, or -1 when full / too long. */
int sc_set(slotcfg_t *cfg, const char *key, const char *val);

/*
 * Verify raw slot.cfg bytes. On success `out` is defaults merged with the
 * file; on failure `out` is the safe default and `detail` says why.
 */
sc_status_t sc_parse(const char *raw, size_t len, slotcfg_t *out, char *detail, size_t detail_len);

/* Serialize: payload lines then the checksum line. Returns the length, or -1. */
int sc_serialize(const slotcfg_t *cfg, char *buf, size_t cap);

/* Read and verify a slot.cfg file (missing file -> SC_EMPTY + defaults). */
sc_status_t sc_read(const char *path, slotcfg_t *out, char *detail, size_t detail_len);

/* Durable write: slot.cfg.tmp, fsync, rename over `path`, fsync the directory. */
int sc_write(const char *path, const slotcfg_t *cfg);

/* Unlink a stale slot.cfg.tmp left by an interrupted write. Returns 1 if one was removed. */
int sc_discard_pending_write(const char *path);

/* Typed accessors with the TypeScript semantics. */
char sc_active_slot(const slotcfg_t *cfg);
int sc_boot_count(const slotcfg_t *cfg, char slot);
char sc_slot_ok(const slotcfg_t *cfg, char slot);

/* The slot the boot path picks: B only when verified, acked and under its boot limit. */
char sc_boot_slot(const slotcfg_t *cfg, sc_status_t st);

/* An update_state as a reader reports it (non-final -> incomplete_write, absent -> none). */
const char *sc_reported_update_state(const char *state);

/* A boot of `slot` happened: increment its counter, record it as active. Returns the new count. */
int sc_record_boot(const char *path, char slot);

/*
 * Roll back from the active slot: clear its ok flag, ack the other slot and
 * make it active (B only when already acked), record the reason. Fills `ev`.
 */
int sc_rollback(const char *path, const char *reason, sc_rollback_event_t *ev);

/* One rollback.log line (no newline). */
void sc_format_rollback_event(const sc_rollback_event_t *ev, char *buf, size_t cap);

/* Append an event line to rollback.log. */
int sc_append_rollback_event(const char *log_path, const sc_rollback_event_t *ev);

/* Current UTC time as 2026-12-12T09:38:21Z. */
void sc_utc_timestamp(char out[32]);

#endif
