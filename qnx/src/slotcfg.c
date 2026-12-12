/*
 * slotcfg - see slotcfg.h.
 */
#include "slotcfg.h"
#include "sha256.h"

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define CHECKSUM_KEY "checksum"
#define TMP_NAME "slot.cfg.tmp"

const char *sc_status_name(sc_status_t st)
{
    switch (st) {
    case SC_OK:
        return "ok";
    case SC_EMPTY:
        return "empty";
    case SC_NO_CHECKSUM:
        return "no-checksum";
    case SC_BAD_CHECKSUM:
        return "bad-checksum";
    case SC_BAD_LINE:
        return "bad-line";
    }
    return "unknown";
}

void sc_defaults(slotcfg_t *cfg)
{
    cfg->n = 0;
    sc_set(cfg, "slot_a_ok", "1");
    sc_set(cfg, "slot_b_ok", "0");
    sc_set(cfg, "active_slot", "A");
    sc_set(cfg, "boot_count_a", "0");
    sc_set(cfg, "boot_count_b", "0");
    sc_set(cfg, "last_boot_result", "none");
}

const char *sc_get(const slotcfg_t *cfg, const char *key)
{
    for (int i = 0; i < cfg->n; i++) {
        if (strcmp(cfg->e[i].key, key) == 0) {
            return cfg->e[i].val;
        }
    }
    return NULL;
}

int sc_set(slotcfg_t *cfg, const char *key, const char *val)
{
    if (strlen(key) >= SC_KEY_MAX || strlen(val) >= SC_VAL_MAX) {
        return -1;
    }
    for (int i = 0; i < cfg->n; i++) {
        if (strcmp(cfg->e[i].key, key) == 0) {
            strcpy(cfg->e[i].val, val);
            return 0;
        }
    }
    if (cfg->n >= SC_MAX_ENTRIES) {
        return -1;
    }
    strcpy(cfg->e[cfg->n].key, key);
    strcpy(cfg->e[cfg->n].val, val);
    cfg->n++;
    return 0;
}

static void checksum_of(const char *payload, size_t len, char out[17])
{
    uint8_t digest[SHA256_DIGEST_LEN];
    char hex[SHA256_HEX_LEN + 1];
    sha256(payload, len, digest);
    sha256_hex(digest, hex);
    memcpy(out, hex, 16);
    out[16] = '\0';
}

static int is_key_char(char c)
{
    return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_';
}

static void set_detail(char *detail, size_t detail_len, const char *fmt, const char *arg)
{
    if (detail != NULL && detail_len > 0) {
        snprintf(detail, detail_len, fmt, arg);
    }
}

sc_status_t sc_parse(const char *raw, size_t len, slotcfg_t *out, char *detail, size_t detail_len)
{
    sc_defaults(out);
    if (detail != NULL && detail_len > 0) {
        detail[0] = '\0';
    }

    /* Trailing NUL padding (a raw boot-sector copy) is not content. */
    while (len > 0 && raw[len - 1] == '\0') {
        len--;
    }
    int blank = 1;
    for (size_t i = 0; i < len; i++) {
        if (raw[i] != ' ' && raw[i] != '\t' && raw[i] != '\n' && raw[i] != '\r') {
            blank = 0;
            break;
        }
    }
    if (blank) {
        set_detail(detail, detail_len, "%s", "slot.cfg is empty");
        return SC_EMPTY;
    }

    slotcfg_t parsed;
    sc_defaults(&parsed);
    char payload[SC_FILE_MAX];
    size_t plen = 0;
    const char *checksum = NULL;
    size_t checksum_len = 0;

    size_t pos = 0;
    while (pos < len) {
        size_t end = pos;
        while (end < len && raw[end] != '\n') {
            end++;
        }
        size_t line_len = end - pos;
        const char *line = raw + pos;
        pos = end + 1;
        if (line_len == 0) {
            continue;
        }

        size_t k = 0;
        while (k < line_len && is_key_char(line[k])) {
            k++;
        }
        /* Same rule as the TypeScript reader: ^[A-Za-z0-9_]+=.*$ with no line terminators. */
        if (k == 0 || k >= line_len || line[k] != '=' || memchr(line, '\0', line_len) != NULL ||
            memchr(line, '\r', line_len) != NULL) {
            char shown[64];
            size_t n = line_len < sizeof(shown) - 1 ? line_len : sizeof(shown) - 1;
            memcpy(shown, line, n);
            shown[n] = '\0';
            set_detail(detail, detail_len, "malformed line: \"%s\"", shown);
            return SC_BAD_LINE;
        }
        if (k >= SC_KEY_MAX || line_len - k - 1 >= SC_VAL_MAX) {
            set_detail(detail, detail_len, "%s", "line too long");
            return SC_BAD_LINE;
        }

        char key[SC_KEY_MAX];
        char val[SC_VAL_MAX];
        memcpy(key, line, k);
        key[k] = '\0';
        memcpy(val, line + k + 1, line_len - k - 1);
        val[line_len - k - 1] = '\0';

        if (strcmp(key, CHECKSUM_KEY) == 0) {
            checksum = line + k + 1;
            checksum_len = line_len - k - 1;
            continue;
        }
        if (sc_set(&parsed, key, val) != 0 || plen + line_len + 1 >= sizeof(payload)) {
            set_detail(detail, detail_len, "%s", "too many entries");
            return SC_BAD_LINE;
        }
        memcpy(payload + plen, line, line_len);
        plen += line_len;
        payload[plen++] = '\n';
    }

    if (checksum == NULL) {
        set_detail(detail, detail_len, "%s", "slot.cfg has no checksum line");
        return SC_NO_CHECKSUM;
    }
    char expected[17];
    checksum_of(payload, plen, expected);
    if (checksum_len != 16 || memcmp(checksum, expected, 16) != 0) {
        set_detail(detail, detail_len, "checksum does not match %s", expected);
        return SC_BAD_CHECKSUM;
    }

    *out = parsed;
    return SC_OK;
}

int sc_serialize(const slotcfg_t *cfg, char *buf, size_t cap)
{
    size_t len = 0;
    for (int i = 0; i < cfg->n; i++) {
        if (strcmp(cfg->e[i].key, CHECKSUM_KEY) == 0) {
            continue;
        }
        int n = snprintf(buf + len, cap - len, "%s=%s\n", cfg->e[i].key, cfg->e[i].val);
        if (n < 0 || (size_t)n >= cap - len) {
            return -1;
        }
        len += (size_t)n;
    }
    char sum[17];
    checksum_of(buf, len, sum);
    int n = snprintf(buf + len, cap - len, CHECKSUM_KEY "=%s\n", sum);
    if (n < 0 || (size_t)n >= cap - len) {
        return -1;
    }
    return (int)(len + (size_t)n);
}

sc_status_t sc_read(const char *path, slotcfg_t *out, char *detail, size_t detail_len)
{
    char raw[SC_FILE_MAX];
    int fd = open(path, O_RDONLY);
    if (fd < 0) {
        sc_defaults(out);
        if (detail != NULL && detail_len > 0) {
            snprintf(detail, detail_len, "cannot read %s: %s", path, strerror(errno));
        }
        return SC_EMPTY;
    }
    size_t len = 0;
    for (;;) {
        ssize_t n = read(fd, raw + len, sizeof(raw) - len);
        if (n < 0 && errno == EINTR) {
            continue;
        }
        if (n <= 0) {
            break;
        }
        len += (size_t)n;
        if (len == sizeof(raw)) {
            break;
        }
    }
    close(fd);
    return sc_parse(raw, len, out, detail, detail_len);
}

static void dir_of(const char *path, char *dir, size_t cap)
{
    const char *slash = strrchr(path, '/');
    if (slash == NULL) {
        snprintf(dir, cap, ".");
    } else if (slash == path) {
        snprintf(dir, cap, "/");
    } else {
        snprintf(dir, cap, "%.*s", (int)(slash - path), path);
    }
}

static int write_all(int fd, const char *buf, size_t len)
{
    while (len > 0) {
        ssize_t n = write(fd, buf, len);
        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            return -1;
        }
        buf += n;
        len -= (size_t)n;
    }
    return 0;
}

int sc_write(const char *path, const slotcfg_t *cfg)
{
    char data[SC_FILE_MAX];
    int len = sc_serialize(cfg, data, sizeof(data));
    if (len < 0) {
        errno = ENOSPC;
        return -1;
    }

    char dir[512];
    char tmp[600];
    dir_of(path, dir, sizeof(dir));
    snprintf(tmp, sizeof(tmp), "%s/" TMP_NAME, dir);

    /* A leftover temp file is never trusted: it is truncated and rewritten. */
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0) {
        return -1;
    }
    if (write_all(fd, data, (size_t)len) != 0 || fsync(fd) != 0) {
        int saved = errno;
        close(fd);
        errno = saved;
        return -1;
    }
    if (close(fd) != 0) {
        return -1;
    }
    if (rename(tmp, path) != 0) {
        return -1;
    }
    int dfd = open(dir, O_RDONLY);
    if (dfd >= 0) {
        fsync(dfd);
        close(dfd);
    }
    return 0;
}

int sc_discard_pending_write(const char *path)
{
    char dir[512];
    char tmp[600];
    dir_of(path, dir, sizeof(dir));
    snprintf(tmp, sizeof(tmp), "%s/" TMP_NAME, dir);
    return unlink(tmp) == 0 ? 1 : 0;
}

char sc_active_slot(const slotcfg_t *cfg)
{
    const char *v = sc_get(cfg, "active_slot");
    return (v != NULL && strcmp(v, "B") == 0) ? 'B' : 'A';
}

int sc_boot_count(const slotcfg_t *cfg, char slot)
{
    const char *v = sc_get(cfg, slot == 'B' ? "boot_count_b" : "boot_count_a");
    if (v == NULL || *v == '\0') {
        return 0;
    }
    char *end;
    long n = strtol(v, &end, 10);
    if (*end != '\0' || n < 0 || n > 1000000) {
        return 0;
    }
    return (int)n;
}

char sc_slot_ok(const slotcfg_t *cfg, char slot)
{
    const char *v = sc_get(cfg, slot == 'B' ? "slot_b_ok" : "slot_a_ok");
    return (v != NULL && strcmp(v, "1") == 0) ? '1' : '0';
}

char sc_boot_slot(const slotcfg_t *cfg, sc_status_t st)
{
    int b_usable = sc_slot_ok(cfg, 'B') == '1' && sc_boot_count(cfg, 'B') < SC_MAX_SLOT_BOOTS;
    return (st == SC_OK && b_usable) ? 'B' : 'A';
}

const char *sc_reported_update_state(const char *state)
{
    if (state == NULL || *state == '\0') {
        return "none";
    }
    if (strcmp(state, "ready") == 0 || strcmp(state, "rejected") == 0 ||
        strcmp(state, "incomplete_write") == 0) {
        return state;
    }
    return "incomplete_write";
}

int sc_record_boot(const char *path, char slot)
{
    /* Same as src/boothistory.ts recordBoot: the counter is capped at the limit,
     * and the result names the rollback that led here, if there was one. */
    slotcfg_t cfg;
    sc_read(path, &cfg, NULL, 0);
    int count = sc_boot_count(&cfg, slot) + 1;
    if (count > SC_MAX_SLOT_BOOTS) {
        count = SC_MAX_SLOT_BOOTS;
    }
    char num[16];
    snprintf(num, sizeof(num), "%d", count);
    const char *reason = sc_get(&cfg, "rollback_reason");
    char result[SC_VAL_MAX];
    if (reason != NULL && *reason != '\0') {
        snprintf(result, sizeof(result), "rollback:%.140s", reason);
    } else {
        snprintf(result, sizeof(result), "booted:%c", slot == 'B' ? 'B' : 'A');
    }
    sc_set(&cfg, "active_slot", slot == 'B' ? "B" : "A");
    sc_set(&cfg, slot == 'B' ? "boot_count_b" : "boot_count_a", num);
    sc_set(&cfg, "last_boot_result", result);
    if (sc_write(path, &cfg) != 0) {
        return -1;
    }
    return count;
}

void sc_utc_timestamp(char out[32])
{
    time_t now = time(NULL);
    struct tm tm;
    gmtime_r(&now, &tm);
    strftime(out, 32, "%Y-%m-%dT%H:%M:%SZ", &tm);
}

int sc_rollback(const char *path, const char *reason, sc_rollback_event_t *ev)
{
    slotcfg_t cfg;
    sc_read(path, &cfg, NULL, 0);
    char from = sc_active_slot(&cfg);
    char target = from == 'A' ? 'B' : 'A';
    /* A is the retained known-good base slot; B is only a target when acked. */
    int switch_to = target == 'A' || sc_slot_ok(&cfg, target) == '1';

    ev->from_slot = from;
    ev->to_slot = switch_to ? target : from;
    snprintf(ev->reason, sizeof(ev->reason), "%s", reason);
    ev->boot_count_at_failure = sc_boot_count(&cfg, from);
    sc_utc_timestamp(ev->timestamp);

    char last[SC_VAL_MAX];
    snprintf(last, sizeof(last), "rollback:%.140s", reason);
    if (sc_set(&cfg, "rollback_reason", reason) != 0 || sc_set(&cfg, "last_boot_result", last) != 0) {
        errno = EINVAL;
        return -1;
    }
    if (switch_to) {
        sc_set(&cfg, from == 'B' ? "slot_b_ok" : "slot_a_ok", "0");
        sc_set(&cfg, target == 'B' ? "slot_b_ok" : "slot_a_ok", "1");
        sc_set(&cfg, "active_slot", target == 'B' ? "B" : "A");
    }
    return sc_write(path, &cfg);
}

void sc_format_rollback_event(const sc_rollback_event_t *ev, char *buf, size_t cap)
{
    snprintf(buf, cap, "from_slot=%c to_slot=%c reason=%s boot_count_at_failure=%d timestamp=%s",
             ev->from_slot, ev->to_slot, ev->reason, ev->boot_count_at_failure, ev->timestamp);
}

int sc_append_rollback_event(const char *log_path, const sc_rollback_event_t *ev)
{
    char line[512];
    sc_format_rollback_event(ev, line, sizeof(line));
    size_t len = strlen(line);
    line[len++] = '\n';
    int fd = open(log_path, O_WRONLY | O_CREAT | O_APPEND, 0644);
    if (fd < 0) {
        return -1;
    }
    int rc = write_all(fd, line, len);
    if (rc == 0) {
        rc = fsync(fd);
    }
    close(fd);
    return rc;
}
