/*
 * manifest - see manifest.h.
 *
 * ed25519 and the SPKI key encoding come from OpenSSL (libcrypto); the
 * payload hash uses the self-contained sha256.c.
 */
#include "manifest.h"
#include "sha256.h"

#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include <openssl/evp.h>
#include <openssl/pem.h>
#include <openssl/x509.h>

const char *mf_parse_status_name(mf_parse_status_t st)
{
    static const char *names[] = {
        "ok",          "not-json",       "not-object",    "unknown-field", "missing-field", "bad-version",
        "bad-slot",    "bad-image-hash", "bad-signature", "bad-key-id",    "bad-timestamp",
    };
    return (st >= 0 && st <= MF_BAD_TIMESTAMP) ? names[st] : "unknown";
}

const char *mv_status_name(mv_status_t st)
{
    static const char *names[] = {"ok", "parse", "unknown-key", "bad-signature", "hash-mismatch"};
    return (st >= 0 && st <= MV_HASH_MISMATCH) ? names[st] : "unknown";
}

long read_small_file(const char *path, char *buf, size_t cap)
{
    int fd = open(path, O_RDONLY);
    if (fd < 0) {
        return -1;
    }
    size_t len = 0;
    for (;;) {
        if (len == cap) {
            close(fd);
            errno = EFBIG;
            return -1;
        }
        ssize_t n = read(fd, buf + len, cap - len);
        if (n < 0 && errno == EINTR) {
            continue;
        }
        if (n < 0) {
            int saved = errno;
            close(fd);
            errno = saved;
            return -1;
        }
        if (n == 0) {
            break;
        }
        len += (size_t)n;
    }
    close(fd);
    return (long)len;
}

/* ------------------------------------------------------------------------- */
/* A strict, small JSON reader: enough for one flat manifest object.          */
/* ------------------------------------------------------------------------- */

typedef struct {
    const char *p;
    const char *end;
} cursor_t;

enum { V_STRING, V_NUMBER, V_OTHER };

typedef struct {
    int present;
    int type;
    char str[200];
    double num;
} field_t;

static void skip_ws(cursor_t *c)
{
    while (c->p < c->end && (*c->p == ' ' || *c->p == '\t' || *c->p == '\n' || *c->p == '\r')) {
        c->p++;
    }
}

static int hexval(char ch)
{
    if (ch >= '0' && ch <= '9') {
        return ch - '0';
    }
    if (ch >= 'a' && ch <= 'f') {
        return ch - 'a' + 10;
    }
    if (ch >= 'A' && ch <= 'F') {
        return ch - 'A' + 10;
    }
    return -1;
}

/* Parse a JSON string into `out` (UTF-8). Returns 0, -1 on syntax error, -2 when too long. */
static int parse_string(cursor_t *c, char *out, size_t cap)
{
    if (c->p >= c->end || *c->p != '"') {
        return -1;
    }
    c->p++;
    size_t n = 0;
    int too_long = 0;
    while (c->p < c->end) {
        unsigned char ch = (unsigned char)*c->p++;
        if (ch == '"') {
            if (out != NULL) {
                out[n < cap ? n : cap - 1] = '\0';
            }
            return too_long ? -2 : 0;
        }
        if (ch < 0x20) {
            return -1;
        }
        unsigned long cp = ch;
        int raw = 1;
        if (ch == '\\') {
            raw = 0;
            if (c->p >= c->end) {
                return -1;
            }
            char esc = *c->p++;
            switch (esc) {
            case '"': cp = '"'; break;
            case '\\': cp = '\\'; break;
            case '/': cp = '/'; break;
            case 'b': cp = '\b'; break;
            case 'f': cp = '\f'; break;
            case 'n': cp = '\n'; break;
            case 'r': cp = '\r'; break;
            case 't': cp = '\t'; break;
            case 'u': {
                if (c->end - c->p < 4) {
                    return -1;
                }
                cp = 0;
                for (int i = 0; i < 4; i++) {
                    int v = hexval(c->p[i]);
                    if (v < 0) {
                        return -1;
                    }
                    cp = (cp << 4) | (unsigned long)v;
                }
                c->p += 4;
                break;
            }
            default:
                return -1;
            }
        }
        /* Encode the code point (raw bytes are copied as they are). */
        char enc[4];
        size_t elen;
        if (raw || cp < 0x80) {
            enc[0] = (char)cp;
            elen = 1;
        } else if (cp < 0x800) {
            enc[0] = (char)(0xc0 | (cp >> 6));
            enc[1] = (char)(0x80 | (cp & 0x3f));
            elen = 2;
        } else {
            enc[0] = (char)(0xe0 | (cp >> 12));
            enc[1] = (char)(0x80 | ((cp >> 6) & 0x3f));
            enc[2] = (char)(0x80 | (cp & 0x3f));
            elen = 3;
        }
        for (size_t i = 0; i < elen; i++) {
            if (out != NULL && n + 1 < cap) {
                out[n] = enc[i];
            } else if (out != NULL) {
                too_long = 1;
            }
            n++;
        }
    }
    return -1;
}

static int parse_number(cursor_t *c, double *out)
{
    const char *start = c->p;
    if (c->p < c->end && *c->p == '-') {
        c->p++;
    }
    if (c->p >= c->end || !isdigit((unsigned char)*c->p)) {
        return -1;
    }
    if (*c->p == '0') {
        c->p++;
    } else {
        while (c->p < c->end && isdigit((unsigned char)*c->p)) {
            c->p++;
        }
    }
    if (c->p < c->end && *c->p == '.') {
        c->p++;
        if (c->p >= c->end || !isdigit((unsigned char)*c->p)) {
            return -1;
        }
        while (c->p < c->end && isdigit((unsigned char)*c->p)) {
            c->p++;
        }
    }
    if (c->p < c->end && (*c->p == 'e' || *c->p == 'E')) {
        c->p++;
        if (c->p < c->end && (*c->p == '+' || *c->p == '-')) {
            c->p++;
        }
        if (c->p >= c->end || !isdigit((unsigned char)*c->p)) {
            return -1;
        }
        while (c->p < c->end && isdigit((unsigned char)*c->p)) {
            c->p++;
        }
    }
    char tmp[64];
    size_t len = (size_t)(c->p - start);
    if (len >= sizeof(tmp)) {
        len = sizeof(tmp) - 1;
    }
    memcpy(tmp, start, len);
    tmp[len] = '\0';
    *out = strtod(tmp, NULL);
    return 0;
}

static int skip_value(cursor_t *c, int depth);

static int skip_container(cursor_t *c, int depth, char open, char close)
{
    if (depth > 32) {
        return -1;
    }
    c->p++; /* open */
    skip_ws(c);
    if (c->p < c->end && *c->p == close) {
        c->p++;
        return 0;
    }
    for (;;) {
        skip_ws(c);
        if (open == '{') {
            if (parse_string(c, NULL, 0) == -1) {
                return -1;
            }
            skip_ws(c);
            if (c->p >= c->end || *c->p != ':') {
                return -1;
            }
            c->p++;
            skip_ws(c);
        }
        if (skip_value(c, depth + 1) != 0) {
            return -1;
        }
        skip_ws(c);
        if (c->p < c->end && *c->p == ',') {
            c->p++;
            continue;
        }
        if (c->p < c->end && *c->p == close) {
            c->p++;
            return 0;
        }
        return -1;
    }
}

static int skip_literal(cursor_t *c, const char *lit)
{
    size_t n = strlen(lit);
    if ((size_t)(c->end - c->p) < n || memcmp(c->p, lit, n) != 0) {
        return -1;
    }
    c->p += n;
    return 0;
}

static int skip_value(cursor_t *c, int depth)
{
    if (c->p >= c->end) {
        return -1;
    }
    switch (*c->p) {
    case '"':
        return parse_string(c, NULL, 0) == -1 ? -1 : 0;
    case '{':
        return skip_container(c, depth, '{', '}');
    case '[':
        return skip_container(c, depth, '[', ']');
    case 't':
        return skip_literal(c, "true");
    case 'f':
        return skip_literal(c, "false");
    case 'n':
        return skip_literal(c, "null");
    default: {
        double d;
        return parse_number(c, &d);
    }
    }
}

static const char *FIELD_NAMES[6] = {
    "version", "slot", "image_hash", "ed25519_signature", "signer_key_id", "timestamp",
};

static int field_index(const char *name)
{
    for (int i = 0; i < 6; i++) {
        if (strcmp(name, FIELD_NAMES[i]) == 0) {
            return i;
        }
    }
    return -1;
}

/* ------------------------------------------------------------------------- */
/* Field validation                                                          */
/* ------------------------------------------------------------------------- */

static int valid_image_hash(const char *s)
{
    if (strncmp(s, "sha256:", 7) != 0 || strlen(s) != 7 + 64) {
        return 0;
    }
    for (const char *p = s + 7; *p; p++) {
        if (!((*p >= '0' && *p <= '9') || (*p >= 'a' && *p <= 'f'))) {
            return 0;
        }
    }
    return 1;
}

static int valid_key_id(const char *s)
{
    size_t n = strlen(s);
    if (n < 1 || n > 128 || !isalnum((unsigned char)s[0])) {
        return 0;
    }
    for (size_t i = 1; i < n; i++) {
        unsigned char ch = (unsigned char)s[i];
        if (!(isalnum(ch) || ch == '.' || ch == '_' || ch == ':' || ch == '-')) {
            return 0;
        }
    }
    return 1;
}

static int digits(const char *s, int n)
{
    for (int i = 0; i < n; i++) {
        if (!isdigit((unsigned char)s[i])) {
            return 0;
        }
    }
    return 1;
}

static int valid_timestamp(const char *s)
{
    /* YYYY-MM-DDTHH:MM:SSZ, and a real calendar instant. */
    if (strlen(s) != 20 || !digits(s, 4) || s[4] != '-' || !digits(s + 5, 2) || s[7] != '-' ||
        !digits(s + 8, 2) || s[10] != 'T' || !digits(s + 11, 2) || s[13] != ':' || !digits(s + 14, 2) ||
        s[16] != ':' || !digits(s + 17, 2) || s[19] != 'Z') {
        return 0;
    }
    int year = atoi(s);
    int month = atoi(s + 5);
    int day = atoi(s + 8);
    int hour = atoi(s + 11);
    int minute = atoi(s + 14);
    int second = atoi(s + 17);
    static const int mdays[12] = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};
    if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
        return 0;
    }
    int leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    int max_day = mdays[month - 1] + (month == 2 && leap ? 1 : 0);
    return day >= 1 && day <= max_day;
}

static int b64val(char ch)
{
    if (ch >= 'A' && ch <= 'Z') {
        return ch - 'A';
    }
    if (ch >= 'a' && ch <= 'z') {
        return ch - 'a' + 26;
    }
    if (ch >= '0' && ch <= '9') {
        return ch - '0' + 52;
    }
    if (ch == '+') {
        return 62;
    }
    if (ch == '/') {
        return 63;
    }
    return -1;
}

/* Canonical standard base64 of exactly 64 bytes (86 chars, optional '=' padding). */
static int decode_signature(const char *s, uint8_t out[MF_SIGNATURE_BYTES])
{
    size_t n = strlen(s);
    while (n > 0 && s[n - 1] == '=') {
        n--;
    }
    if (n != 86) {
        return 0;
    }
    uint32_t acc = 0;
    int bits = 0;
    size_t o = 0;
    for (size_t i = 0; i < n; i++) {
        int v = b64val(s[i]);
        if (v < 0) {
            return 0;
        }
        acc = (acc << 6) | (uint32_t)v;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out[o++] = (uint8_t)(acc >> bits);
        }
    }
    /* The 4 leftover bits of the last character must be zero (canonical encoding). */
    return o == MF_SIGNATURE_BYTES && (acc & ((1u << bits) - 1)) == 0;
}

#define FAIL(code, ...)                                         \
    do {                                                        \
        if (detail != NULL && detail_len > 0) {                 \
            snprintf(detail, detail_len, __VA_ARGS__);          \
        }                                                       \
        return (code);                                          \
    } while (0)

mf_parse_status_t manifest_parse(const char *raw, size_t len, manifest_t *out, char *detail, size_t detail_len)
{
    memset(out, 0, sizeof(*out));
    cursor_t c = {raw, raw + len};
    skip_ws(&c);
    if (c.p >= c.end) {
        FAIL(MF_NOT_JSON, "Unexpected end of JSON input");
    }
    if (*c.p != '{') {
        if (skip_value(&c, 0) == 0) {
            skip_ws(&c);
            if (c.p == c.end) {
                FAIL(MF_NOT_OBJECT, "manifest must be a JSON object");
            }
        }
        FAIL(MF_NOT_JSON, "manifest is not valid JSON");
    }

    field_t fields[6];
    memset(fields, 0, sizeof(fields));
    char unknown[128] = "";

    c.p++;
    skip_ws(&c);
    if (c.p < c.end && *c.p == '}') {
        c.p++;
    } else {
        for (;;) {
            skip_ws(&c);
            char name[128];
            int rc = parse_string(&c, name, sizeof(name));
            if (rc == -1) {
                FAIL(MF_NOT_JSON, "manifest is not valid JSON");
            }
            skip_ws(&c);
            if (c.p >= c.end || *c.p != ':') {
                FAIL(MF_NOT_JSON, "manifest is not valid JSON");
            }
            c.p++;
            skip_ws(&c);

            int idx = rc == 0 ? field_index(name) : -1;
            if (idx < 0 && unknown[0] == '\0') {
                snprintf(unknown, sizeof(unknown), "%s", rc == 0 ? name : "(long name)");
            }
            field_t scratch;
            field_t *f = idx >= 0 ? &fields[idx] : &scratch;
            memset(f, 0, sizeof(*f)); /* JSON.parse: the last duplicate wins */
            f->present = 1;
            if (c.p < c.end && *c.p == '"') {
                int src = parse_string(&c, f->str, sizeof(f->str));
                if (src == -1) {
                    FAIL(MF_NOT_JSON, "manifest is not valid JSON");
                }
                f->type = src == 0 ? V_STRING : V_OTHER; /* too long: never a valid value */
            } else if (c.p < c.end && (*c.p == '-' || isdigit((unsigned char)*c.p))) {
                if (parse_number(&c, &f->num) != 0) {
                    FAIL(MF_NOT_JSON, "manifest is not valid JSON");
                }
                f->type = V_NUMBER;
            } else {
                if (skip_value(&c, 1) != 0) {
                    FAIL(MF_NOT_JSON, "manifest is not valid JSON");
                }
                f->type = V_OTHER;
            }
            skip_ws(&c);
            if (c.p < c.end && *c.p == ',') {
                c.p++;
                continue;
            }
            if (c.p < c.end && *c.p == '}') {
                c.p++;
                break;
            }
            FAIL(MF_NOT_JSON, "manifest is not valid JSON");
        }
    }
    skip_ws(&c);
    if (c.p != c.end) {
        FAIL(MF_NOT_JSON, "unexpected data after the manifest object");
    }

    if (unknown[0] != '\0') {
        FAIL(MF_UNKNOWN_FIELD, "unknown field \"%s\"", unknown);
    }
    for (int i = 0; i < 6; i++) {
        if (!fields[i].present) {
            FAIL(MF_MISSING_FIELD, "missing field %s", FIELD_NAMES[i]);
        }
    }

    field_t *version = &fields[0], *slot = &fields[1], *hash = &fields[2], *sig = &fields[3];
    field_t *key = &fields[4], *ts = &fields[5];

    if (version->type != V_NUMBER || version->num < 1 || version->num > 2147483647.0 ||
        floor(version->num) != version->num) {
        FAIL(MF_BAD_VERSION, "version is not a positive integer");
    }
    if (slot->type != V_STRING || (strcmp(slot->str, "A") != 0 && strcmp(slot->str, "B") != 0)) {
        FAIL(MF_BAD_SLOT, "slot is not A or B");
    }
    if (hash->type != V_STRING || !valid_image_hash(hash->str)) {
        FAIL(MF_BAD_IMAGE_HASH, "image_hash is not sha256:<64 hex>");
    }
    if (sig->type != V_STRING || !decode_signature(sig->str, out->signature)) {
        FAIL(MF_BAD_SIGNATURE, "ed25519_signature is not 64 base64-encoded bytes");
    }
    if (key->type != V_STRING || !valid_key_id(key->str)) {
        FAIL(MF_BAD_KEY_ID, "signer_key_id is malformed");
    }
    if (ts->type != V_STRING || !valid_timestamp(ts->str)) {
        FAIL(MF_BAD_TIMESTAMP, "timestamp is not an ISO-8601 UTC instant");
    }

    out->version = (long)version->num;
    out->slot = slot->str[0];
    snprintf(out->image_hash, sizeof(out->image_hash), "%s", hash->str);
    snprintf(out->signature_b64, sizeof(out->signature_b64), "%s", sig->str);
    snprintf(out->signer_key_id, sizeof(out->signer_key_id), "%s", key->str);
    snprintf(out->timestamp, sizeof(out->timestamp), "%s", ts->str);
    return MF_OK;
}

int manifest_canonical(const manifest_t *m, char *buf, size_t cap)
{
    /* Sorted by name, no whitespace. Every value is regex-restricted, so no escaping is needed. */
    int n = snprintf(buf, cap,
                     "{\"image_hash\":\"%s\",\"signer_key_id\":\"%s\",\"slot\":\"%c\",\"timestamp\":\"%s\","
                     "\"version\":%ld}",
                     m->image_hash, m->signer_key_id, m->slot, m->timestamp, m->version);
    return (n < 0 || (size_t)n >= cap) ? -1 : n;
}

/* ------------------------------------------------------------------------- */
/* Keys and verification                                                     */
/* ------------------------------------------------------------------------- */

static int key_id_of(EVP_PKEY *pkey, char out[17])
{
    unsigned char *der = NULL;
    int len = i2d_PUBKEY(pkey, &der);
    if (len <= 0) {
        return -1;
    }
    uint8_t digest[SHA256_DIGEST_LEN];
    char hex[SHA256_HEX_LEN + 1];
    sha256(der, (size_t)len, digest);
    OPENSSL_free(der);
    sha256_hex(digest, hex);
    memcpy(out, hex, 16);
    out[16] = '\0';
    return 0;
}

static int ends_with(const char *s, const char *suffix)
{
    size_t n = strlen(s), m = strlen(suffix);
    return n >= m && strcmp(s + n - m, suffix) == 0;
}

/* Find the *.pub key in `dir` whose key id is `key_id`. Caller frees the key. */
static EVP_PKEY *find_signer_key(const char *dir, const char *key_id)
{
    DIR *d = opendir(dir);
    if (d == NULL) {
        return NULL;
    }
    EVP_PKEY *found = NULL;
    struct dirent *ent;
    while (found == NULL && (ent = readdir(d)) != NULL) {
        if (!ends_with(ent->d_name, ".pub")) {
            continue;
        }
        char path[1024];
        snprintf(path, sizeof(path), "%s/%s", dir, ent->d_name);
        FILE *fp = fopen(path, "r");
        if (fp == NULL) {
            continue;
        }
        EVP_PKEY *pkey = PEM_read_PUBKEY(fp, NULL, NULL, NULL);
        fclose(fp);
        if (pkey == NULL) {
            continue;
        }
        char id[17];
        if (key_id_of(pkey, id) == 0 && strcmp(id, key_id) == 0) {
            found = pkey;
        } else {
            EVP_PKEY_free(pkey);
        }
    }
    closedir(d);
    return found;
}

static int ed25519_verify(EVP_PKEY *pkey, const uint8_t *sig, const char *msg, size_t msg_len)
{
    if (EVP_PKEY_id(pkey) != EVP_PKEY_ED25519) {
        return 0;
    }
    EVP_MD_CTX *ctx = EVP_MD_CTX_new();
    if (ctx == NULL) {
        return 0;
    }
    int ok = EVP_DigestVerifyInit(ctx, NULL, NULL, NULL, pkey) == 1 &&
             EVP_DigestVerify(ctx, sig, MF_SIGNATURE_BYTES, (const unsigned char *)msg, msg_len) == 1;
    EVP_MD_CTX_free(ctx);
    return ok;
}

mv_status_t manifest_verify(const char *raw, size_t len, const char *payload_path, const char *key_dir,
                            manifest_t *out, char *detail, size_t detail_len)
{
    char pdetail[MF_DETAIL_MAX];
    mf_parse_status_t pst = manifest_parse(raw, len, out, pdetail, sizeof(pdetail));
    if (pst != MF_OK) {
        FAIL(MV_PARSE, "%s: %s", mf_parse_status_name(pst), pdetail);
    }

    EVP_PKEY *key = find_signer_key(key_dir, out->signer_key_id);
    if (key == NULL) {
        FAIL(MV_UNKNOWN_KEY, "no signer key %s in %s", out->signer_key_id, key_dir);
    }

    char canonical[512];
    int clen = manifest_canonical(out, canonical, sizeof(canonical));
    int sig_ok = clen > 0 && ed25519_verify(key, out->signature, canonical, (size_t)clen);
    EVP_PKEY_free(key);
    if (!sig_ok) {
        FAIL(MV_BAD_SIGNATURE, "signature does not verify with key %s", out->signer_key_id);
    }

    char hex[SHA256_HEX_LEN + 1];
    if (sha256_file_hex(payload_path, hex) != 0) {
        FAIL(MV_HASH_MISMATCH, "cannot read payload %s: %s", payload_path, strerror(errno));
    }
    if (strcmp(out->image_hash + 7, hex) != 0) {
        FAIL(MV_HASH_MISMATCH, "image is sha256:%s, manifest declares %s", hex, out->image_hash);
    }
    return MV_OK;
}
