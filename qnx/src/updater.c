/*
 * updater - see updater.h.
 */
#include "updater.h"
#include "manifest.h"
#include "sha256.h"
#include "slotcfg.h"

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

static void up_log(updater_t *up, const char *fmt, const char *a, const char *b)
{
    char line[600];
    snprintf(line, sizeof(line), fmt, a, b);
    if (up->cfg.log != NULL) {
        up->cfg.log(up->cfg.ctx, line);
    }
}

static void publish(updater_t *up, const char *name, const char *value)
{
    if (up->cfg.publish != NULL) {
        up->cfg.publish(up->cfg.ctx, name, value);
    }
}

static void set_state(updater_t *up, const char *next)
{
    if (strcmp(up->state, next) == 0) {
        return;
    }
    up_log(up, "relayd: state %s -> %s", up->state, next);
    snprintf(up->state, sizeof(up->state), "%s", next);
    publish(up, "state", next);
}

static void set_signature(updater_t *up, const char *status)
{
    if (strcmp(up->signature_status, status) == 0) {
        return;
    }
    snprintf(up->signature_status, sizeof(up->signature_status), "%s", status);
    publish(up, "signature_status", status);
}

static void set_bytes(updater_t *up, long bytes)
{
    up->bytes_written = bytes;
    char num[24];
    snprintf(num, sizeof(num), "%ld", bytes);
    publish(up, "bytes_written", num);
}

/* Persist the update progress, and optionally slot_b_ok / manifest_hash, durably. */
static int persist(updater_t *up, const char *slot_b_ok)
{
    slotcfg_t cfg;
    sc_read(up->cfg.slot_cfg_path, &cfg, NULL, 0);
    char num[24];
    snprintf(num, sizeof(num), "%ld", up->bytes_written);
    sc_set(&cfg, "update_state", up->state);
    sc_set(&cfg, "bytes_written", num);
    sc_set(&cfg, "signature_status", up->signature_status);
    if (up->manifest_hash[0] != '\0') {
        sc_set(&cfg, "manifest_hash", up->manifest_hash);
    }
    if (slot_b_ok != NULL) {
        sc_set(&cfg, "slot_b_ok", slot_b_ok);
        if (strcmp(slot_b_ok, "1") == 0) {
            /* A newly acked candidate gets a fresh boot budget: the boots an
             * earlier, rolled-back image used must not count against it. */
            sc_set(&cfg, "boot_count_b", "0");
        }
    }
    return sc_write(up->cfg.slot_cfg_path, &cfg);
}

void updater_slot_path(const updater_t *up, char slot, char *buf, size_t cap)
{
    snprintf(buf, cap, "%s/slot_%c.img", up->cfg.slot_dir, slot == 'A' ? 'a' : 'b');
}

void updater_init(updater_t *up, const up_config_t *cfg)
{
    memset(up, 0, sizeof(*up));
    up->cfg = *cfg;
    snprintf(up->state, sizeof(up->state), "idle");
    snprintf(up->signature_status, sizeof(up->signature_status), "NONE");
    snprintf(up->slot, sizeof(up->slot), "B");

    slotcfg_t sc;
    sc_status_t st = sc_read(cfg->slot_cfg_path, &sc, NULL, 0);
    if (st != SC_OK) {
        return;
    }
    const char *state = sc_get(&sc, "update_state");
    const char *reported = sc_reported_update_state(state);
    if (strcmp(reported, "none") != 0) {
        snprintf(up->state, sizeof(up->state), "%s", reported);
    }
    const char *sig = sc_get(&sc, "signature_status");
    if (sig != NULL) {
        snprintf(up->signature_status, sizeof(up->signature_status), "%s", sig);
    }
    const char *bytes = sc_get(&sc, "bytes_written");
    if (bytes != NULL) {
        up->bytes_written = strtol(bytes, NULL, 10);
    }
    const char *hash = sc_get(&sc, "manifest_hash");
    if (hash != NULL) {
        snprintf(up->manifest_hash, sizeof(up->manifest_hash), "%s", hash);
    }
    if (state != NULL && strcmp(reported, "incomplete_write") == 0 && strcmp(state, "incomplete_write") != 0) {
        up_log(up, "relayd: found update_state=%s on start, reporting %s", state, reported);
    }
}

/* Extract `key=value` from a request (one per line). */
static int request_field(const char *req, size_t len, const char *key, char *out, size_t cap)
{
    size_t klen = strlen(key);
    size_t pos = 0;
    while (pos < len) {
        size_t end = pos;
        while (end < len && req[end] != '\n') {
            end++;
        }
        if (end - pos > klen && memcmp(req + pos, key, klen) == 0 && req[pos + klen] == '=') {
            size_t vlen = end - pos - klen - 1;
            while (vlen > 0 && (req[pos + klen + 1 + vlen - 1] == '\r' || req[pos + klen + 1 + vlen - 1] == ' ')) {
                vlen--;
            }
            if (vlen >= cap) {
                return -1;
            }
            memcpy(out, req + pos + klen + 1, vlen);
            out[vlen] = '\0';
            return 0;
        }
        pos = end + 1;
    }
    return -1;
}

static void sleep_ms(unsigned ms)
{
    struct timespec ts = {ms / 1000, (long)(ms % 1000) * 1000000L};
    while (nanosleep(&ts, &ts) != 0 && errno == EINTR) {
    }
}

static int reject(updater_t *up, const char *reason, const char *detail)
{
    up_log(up, "%s%s", "attestation mismatch", "");
    up_log(up, "  reason: %s%s", reason, "");
    up_log(up, "  detail: %s%s", detail, "");
    set_signature(up, "FAIL");
    set_state(up, "rejected");
    /* Never leave a bootable B behind a rejected manifest. */
    persist(up, "0");
    return 1;
}

int updater_apply(updater_t *up, const char *request, size_t len)
{
    char manifest_path[UP_PATH_MAX], payload_path[UP_PATH_MAX], slot[8] = "B";
    int have_manifest = request_field(request, len, "manifest", manifest_path, sizeof(manifest_path)) == 0;
    int have_payload = request_field(request, len, "payload", payload_path, sizeof(payload_path)) == 0;
    request_field(request, len, "slot", slot, sizeof(slot));

    /* A new update starts from idle; it is never resumed half-way. */
    snprintf(up->state, sizeof(up->state), "idle");
    up->manifest_hash[0] = '\0';
    set_bytes(up, 0);
    set_signature(up, "NONE");

    if (!have_manifest || !have_payload) {
        set_state(up, "writing");
        return reject(up, "request", "a write needs manifest= and payload=");
    }
    if (strcmp(slot, "B") != 0) {
        set_state(up, "writing");
        return reject(up, "request", "only the candidate slot B is written; A is the known-good base");
    }

    set_state(up, "writing");
    set_signature(up, "PENDING");
    persist(up, "0");

    char raw[8192];
    long rlen = read_small_file(manifest_path, raw, sizeof(raw));
    if (rlen < 0) {
        char d[600];
        snprintf(d, sizeof(d), "cannot read manifest %s: %s", manifest_path, strerror(errno));
        return reject(up, "parse", d);
    }
    manifest_t m;
    char detail[MF_DETAIL_MAX];
    mv_status_t vst = manifest_verify(raw, (size_t)rlen, payload_path, up->cfg.key_dir, &m, detail, sizeof(detail));
    if (vst != MV_OK) {
        return reject(up, mv_status_name(vst), detail);
    }
    if (m.slot != 'B') {
        return reject(up, "slot", "manifest targets slot A; only B is written");
    }
    snprintf(up->manifest_hash, sizeof(up->manifest_hash), "%s", m.image_hash);
    set_signature(up, "PASS");
    up_log(up, "relayd: manifest verified (key %s, %s)", m.signer_key_id, m.image_hash);

    /* Stream the payload into the slot, one chunk at a time. */
    char slot_path[UP_PATH_MAX + 32];
    updater_slot_path(up, 'B', slot_path, sizeof(slot_path));
    int in = open(payload_path, O_RDONLY);
    int out = open(slot_path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (in < 0 || out < 0) {
        if (in >= 0) {
            close(in);
        }
        if (out >= 0) {
            close(out);
        }
        return reject(up, "io", strerror(errno));
    }
    char chunk[UP_CHUNK_SIZE];
    long total = 0;
    for (;;) {
        if (up->cfg.chunk_delay_ms > 0) {
            sleep_ms(up->cfg.chunk_delay_ms);
        }
        ssize_t n = read(in, chunk, sizeof(chunk));
        if (n < 0 && errno == EINTR) {
            continue;
        }
        if (n <= 0) {
            break;
        }
        if (write(out, chunk, (size_t)n) != n || fsync(out) != 0) {
            close(in);
            close(out);
            return reject(up, "io", strerror(errno));
        }
        total += n;
        set_bytes(up, total);
        persist(up, "0");
    }
    close(in);
    close(out);

    /* Re-read and re-hash what is actually in the slot before acking it. */
    set_state(up, "verifying");
    persist(up, "0");
    char hex[SHA256_HEX_LEN + 1];
    if (sha256_file_hex(slot_path, hex) != 0 || strcmp(hex, m.image_hash + 7) != 0) {
        return reject(up, "hash-mismatch", "slot B does not hold the image the manifest describes");
    }
    up_log(up, "relayd: post-write verification OK (%s)%s", m.image_hash, "");
    set_state(up, "ready");
    persist(up, "1");
    return 0;
}

int updater_format(const updater_t *up, char *buf, size_t cap)
{
    int n = snprintf(buf, cap, "@update\nstate::%s\nbytes_written::%ld\nsignature_status::%s\nslot::%s\n",
                     up->state, up->bytes_written, up->signature_status, up->slot);
    if (n < 0) {
        return 0;
    }
    return (size_t)n < cap ? n : (int)cap - 1;
}
