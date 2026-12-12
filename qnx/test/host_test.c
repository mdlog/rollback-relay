/*
 * host_test - unit tests for the portable C core (sha256, slotcfg, manifest),
 * run on the build host with the system compiler.
 *
 * The vectors are the TypeScript implementation's own output (a slot.cfg
 * written by src/slotcfg.ts, the checked-in manifests and key), so a pass
 * means the C code reads and writes the same bytes as the TypeScript code.
 *
 * usage: host_test <repo-root>
 */
#include "manifest.h"
#include "sha256.h"
#include "slotcfg.h"
#include "updater.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int failures = 0;
static int checks = 0;

#define CHECK(cond, ...)                                    \
    do {                                                    \
        checks++;                                           \
        if (!(cond)) {                                      \
            failures++;                                     \
            fprintf(stderr, "FAIL %s:%d: ", __FILE__, __LINE__); \
            fprintf(stderr, __VA_ARGS__);                   \
            fprintf(stderr, "\n");                          \
        }                                                   \
    } while (0)

static void test_sha256(void)
{
    uint8_t d[SHA256_DIGEST_LEN];
    char hex[SHA256_HEX_LEN + 1];
    sha256("", 0, d);
    sha256_hex(d, hex);
    CHECK(strcmp(hex, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855") == 0, "sha256('') = %s", hex);
    sha256("abc", 3, d);
    sha256_hex(d, hex);
    CHECK(strcmp(hex, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad") == 0, "sha256(abc) = %s", hex);
    /* Two-block message (56 bytes) exercises the padding boundary. */
    const char *m = "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq";
    sha256(m, strlen(m), d);
    sha256_hex(d, hex);
    CHECK(strcmp(hex, "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1") == 0, "sha256(2 blocks) = %s", hex);
}

/* A slot.cfg exactly as src/slotcfg.ts wrote it during a `relay push`. */
static const char TS_SLOT_CFG[] =
    "slot_a_ok=1\n"
    "slot_b_ok=1\n"
    "active_slot=A\n"
    "boot_count_a=0\n"
    "boot_count_b=0\n"
    "last_boot_result=none\n"
    "update_state=ready\n"
    "bytes_written=0\n"
    "signature_status=PASS\n"
    "manifest_hash=sha256:d41d438c379110c7f7b2c561b1f04f26c1b4549110791f8e022f48974280c13e\n"
    "checksum=ad37c5782bb4ede4\n";

static void test_slotcfg_roundtrip(void)
{
    slotcfg_t cfg;
    char detail[SC_DETAIL_MAX];
    sc_status_t st = sc_parse(TS_SLOT_CFG, strlen(TS_SLOT_CFG), &cfg, detail, sizeof(detail));
    CHECK(st == SC_OK, "TypeScript slot.cfg parses: %s (%s)", sc_status_name(st), detail);
    CHECK(strcmp(sc_get(&cfg, "signature_status"), "PASS") == 0, "signature_status read");
    CHECK(sc_boot_slot(&cfg, st) == 'B', "acked B under its boot limit boots B");

    char out[SC_FILE_MAX];
    int n = sc_serialize(&cfg, out, sizeof(out));
    CHECK(n == (int)strlen(TS_SLOT_CFG) && memcmp(out, TS_SLOT_CFG, (size_t)n) == 0,
          "serialize reproduces the TypeScript bytes:\n%.*s", n, out);
}

static void test_slotcfg_torn(void)
{
    slotcfg_t cfg;
    /* Every truncation of the file (a torn write) must fall back to slot A. */
    size_t full = strlen(TS_SLOT_CFG);
    int all_safe = 1;
    for (size_t cut = 0; cut < full; cut++) {
        sc_status_t st = sc_parse(TS_SLOT_CFG, cut, &cfg, NULL, 0);
        /* A cut that only drops the final newline still carries the whole checksum. */
        if (cut == full - 1) {
            continue;
        }
        if (st == SC_OK || sc_boot_slot(&cfg, st) != 'A') {
            all_safe = 0;
            fprintf(stderr, "  cut=%zu -> %s\n", cut, sc_status_name(st));
        }
    }
    CHECK(all_safe, "every torn slot.cfg selects A");

    char flipped[sizeof(TS_SLOT_CFG)];
    memcpy(flipped, TS_SLOT_CFG, sizeof(TS_SLOT_CFG));
    flipped[strlen("slot_a_ok=1\nslot_b_ok=")] = '0';
    sc_status_t st = sc_parse(flipped, strlen(flipped), &cfg, NULL, 0);
    CHECK(st == SC_BAD_CHECKSUM, "a flipped flag fails the checksum: %s", sc_status_name(st));

    st = sc_parse("slot_b_ok=1\n", 12, &cfg, NULL, 0);
    CHECK(st == SC_NO_CHECKSUM && sc_boot_slot(&cfg, st) == 'A', "no checksum -> A");

    st = sc_parse("garbage\nchecksum=0\n", 19, &cfg, NULL, 0);
    CHECK(st == SC_BAD_LINE, "garbage line rejected: %s", sc_status_name(st));

    char padded[600];
    memset(padded, 0, sizeof(padded));
    memcpy(padded, TS_SLOT_CFG, strlen(TS_SLOT_CFG));
    st = sc_parse(padded, sizeof(padded), &cfg, NULL, 0);
    CHECK(st == SC_OK, "NUL-padded sector copy still verifies: %s", sc_status_name(st));
}

static void test_slotcfg_file_ops(void)
{
    char dir[] = "/tmp/relay-host-test-XXXXXX";
    CHECK(mkdtemp(dir) != NULL, "mkdtemp");
    char path[256], log[256];
    snprintf(path, sizeof(path), "%s/slot.cfg", dir);
    snprintf(log, sizeof(log), "%s/rollback.log", dir);

    slotcfg_t cfg;
    sc_status_t st = sc_read(path, &cfg, NULL, 0);
    CHECK(st == SC_EMPTY && sc_boot_slot(&cfg, st) == 'A', "missing slot.cfg -> A");

    sc_defaults(&cfg);
    sc_set(&cfg, "slot_b_ok", "1");
    CHECK(sc_write(path, &cfg) == 0, "write slot.cfg");
    CHECK(access(path, F_OK) == 0, "slot.cfg exists");
    char tmp[300];
    snprintf(tmp, sizeof(tmp), "%s/slot.cfg.tmp", dir);
    CHECK(access(tmp, F_OK) != 0, "no temp file left behind");

    /* Boot B three times: the third boot exhausts it for the boot path. */
    for (int i = 1; i <= 3; i++) {
        slotcfg_t now;
        sc_status_t s = sc_read(path, &now, NULL, 0);
        CHECK(sc_boot_slot(&now, s) == 'B', "boot %d selects B", i);
        CHECK(sc_record_boot(path, 'B') == i, "boot_count_b=%d", i);
    }
    sc_status_t s = sc_read(path, &cfg, NULL, 0);
    CHECK(s == SC_OK && sc_boot_slot(&cfg, s) == 'A', "B over its boot limit -> A");

    /* HAM's rollback from B: B loses its ack, A becomes active, reason recorded. */
    sc_rollback_event_t ev;
    CHECK(sc_rollback(path, "health_timeout", &ev) == 0, "rollback");
    CHECK(ev.from_slot == 'B' && ev.to_slot == 'A' && ev.boot_count_at_failure == 3, "event B->A at 3 boots");
    CHECK(sc_append_rollback_event(log, &ev) == 0, "append rollback.log");
    s = sc_read(path, &cfg, NULL, 0);
    CHECK(s == SC_OK, "slot.cfg still verifies after rollback");
    CHECK(sc_slot_ok(&cfg, 'B') == '0' && sc_active_slot(&cfg) == 'A', "B unbootable, A active");
    CHECK(strcmp(sc_get(&cfg, "last_boot_result"), "rollback:health_timeout") == 0, "last_boot_result");

    char line[512];
    sc_format_rollback_event(&ev, line, sizeof(line));
    const char *prefix = "from_slot=B to_slot=A reason=health_timeout boot_count_at_failure=3 timestamp=";
    CHECK(strncmp(line, prefix, strlen(prefix)) == 0 && strlen(line) == strlen(prefix) + 20,
          "rollback.log line: %s", line);

    CHECK(strcmp(sc_reported_update_state("writing"), "incomplete_write") == 0, "writing -> incomplete_write");
    CHECK(strcmp(sc_reported_update_state("verifying"), "incomplete_write") == 0, "verifying -> incomplete_write");
    CHECK(strcmp(sc_reported_update_state("ready"), "ready") == 0, "ready stays ready");
    CHECK(strcmp(sc_reported_update_state(NULL), "none") == 0, "absent -> none");

    unlink(log);
    unlink(path);
    rmdir(dir);
}

static void verify_fixture(const char *root, const char *name, mv_status_t expected, const char *detail_prefix)
{
    char mpath[512], ppath[512], kdir[512];
    snprintf(mpath, sizeof(mpath), "%s/manifests/%s", root, name);
    snprintf(ppath, sizeof(ppath), "%s/manifests/slot_b.img", root);
    snprintf(kdir, sizeof(kdir), "%s/keys", root);
    char raw[4096];
    long len = read_small_file(mpath, raw, sizeof(raw));
    CHECK(len > 0, "read %s", mpath);
    if (len <= 0) {
        return;
    }
    manifest_t m;
    char detail[MF_DETAIL_MAX] = "";
    mv_status_t st = manifest_verify(raw, (size_t)len, ppath, kdir, &m, detail, sizeof(detail));
    CHECK(st == expected, "%s: expected %s, got %s (%s)", name, mv_status_name(expected), mv_status_name(st), detail);
    if (detail_prefix != NULL) {
        CHECK(strncmp(detail, detail_prefix, strlen(detail_prefix)) == 0, "%s detail: %s", name, detail);
    }
}

static void test_manifest_fixtures(const char *root)
{
    verify_fixture(root, "good.json", MV_OK, NULL);
    verify_fixture(root, "tampered-hash.json", MV_BAD_SIGNATURE, "signature does not verify with key 979cde79e02ed8f1");
    verify_fixture(root, "bad-signature.json", MV_PARSE, "bad-signature: ");
}

static void test_manifest_canonical(const char *root)
{
    char mpath[512];
    snprintf(mpath, sizeof(mpath), "%s/manifests/good.json", root);
    char raw[4096];
    long len = read_small_file(mpath, raw, sizeof(raw));
    manifest_t m;
    CHECK(len > 0 && manifest_parse(raw, (size_t)len, &m, NULL, 0) == MF_OK, "good.json parses");
    char canonical[512];
    manifest_canonical(&m, canonical, sizeof(canonical));
    CHECK(strcmp(canonical,
                 "{\"image_hash\":\"sha256:d41d438c379110c7f7b2c561b1f04f26c1b4549110791f8e022f48974280c13e\","
                 "\"signer_key_id\":\"979cde79e02ed8f1\",\"slot\":\"B\",\"timestamp\":\"2026-12-11T00:00:00Z\","
                 "\"version\":1}") == 0,
          "canonical bytes: %s", canonical);
}

static mf_parse_status_t parse_str(const char *json)
{
    manifest_t m;
    return manifest_parse(json, strlen(json), &m, NULL, 0);
}

static void test_manifest_strictness(void)
{
    const char *sig = "+UCDL0gUtnDq8co3E4mJiv0TdoR4cuirq+WKc8VGKuU1KQAGeF+zgwpwq+z5om7cE5q5hLVdJj3CxaHJoirjBA==";
    const char *hash = "sha256:d41d438c379110c7f7b2c561b1f04f26c1b4549110791f8e022f48974280c13e";
    char doc[1024];

#define DOC(version, slot, h, s, key, ts, extra)                                                        \
    snprintf(doc, sizeof(doc),                                                                          \
             "{\"version\":%s,\"slot\":%s,\"image_hash\":%s,\"ed25519_signature\":%s,"                  \
             "\"signer_key_id\":%s,\"timestamp\":%s%s}",                                                \
             version, slot, h, s, key, ts, extra)

    char qhash[100], qsig[120];
    snprintf(qhash, sizeof(qhash), "\"%s\"", hash);
    snprintf(qsig, sizeof(qsig), "\"%s\"", sig);
    const char *key = "\"979cde79e02ed8f1\"";
    const char *ts = "\"2026-12-11T00:00:00Z\"";

    DOC("1", "\"B\"", qhash, qsig, key, ts, "");
    CHECK(parse_str(doc) == MF_OK, "well-formed manifest parses");
    DOC("1", "\"B\"", qhash, qsig, key, ts, ",\"extra\":1");
    CHECK(parse_str(doc) == MF_UNKNOWN_FIELD, "unknown field rejected");
    snprintf(doc, sizeof(doc), "{\"version\":1}");
    CHECK(parse_str(doc) == MF_MISSING_FIELD, "missing field rejected");
    DOC("0", "\"B\"", qhash, qsig, key, ts, "");
    CHECK(parse_str(doc) == MF_BAD_VERSION, "version 0 rejected");
    DOC("\"1\"", "\"B\"", qhash, qsig, key, ts, "");
    CHECK(parse_str(doc) == MF_BAD_VERSION, "string version rejected");
    DOC("1", "\"C\"", qhash, qsig, key, ts, "");
    CHECK(parse_str(doc) == MF_BAD_SLOT, "slot C rejected");
    DOC("1", "\"B\"", "\"sha256:D41D\"", qsig, key, ts, "");
    CHECK(parse_str(doc) == MF_BAD_IMAGE_HASH, "short/uppercase hash rejected");
    DOC("1", "\"B\"", qhash, "\"AAAA\"", key, ts, "");
    CHECK(parse_str(doc) == MF_BAD_SIGNATURE, "short signature rejected");
    DOC("1", "\"B\"", qhash, qsig, "\"-bad\"", ts, "");
    CHECK(parse_str(doc) == MF_BAD_KEY_ID, "bad key id rejected");
    DOC("1", "\"B\"", qhash, qsig, key, "\"2026-13-11T00:00:00Z\"", "");
    CHECK(parse_str(doc) == MF_BAD_TIMESTAMP, "month 13 rejected");
    CHECK(parse_str("[1,2]") == MF_NOT_OBJECT, "array is not an object");
    CHECK(parse_str("{\"version\":") == MF_NOT_JSON, "truncated JSON rejected");
    DOC("1", "\"B\"", qhash, qsig, key, ts, "} trailing");
    CHECK(parse_str(doc) == MF_NOT_JSON, "trailing data rejected");
#undef DOC
}

static int published_bytes_writing = 0;
static int published_any_bytes = 0;
static char last_state_seen[24] = "";

static void on_publish(void *ctx, const char *name, const char *value)
{
    (void)ctx;
    if (strcmp(name, "state") == 0) {
        snprintf(last_state_seen, sizeof(last_state_seen), "%s", value);
    }
    if (strcmp(name, "bytes_written") == 0 && strcmp(value, "0") != 0) {
        published_any_bytes++;
        /* Every progress delta is published while the update is still `writing`. */
        if (strcmp(last_state_seen, "writing") == 0) {
            published_bytes_writing++;
        }
    }
}

static void on_log(void *ctx, const char *line)
{
    (void)ctx;
    (void)line;
}

static void test_updater(const char *root)
{
    char dir[] = "/tmp/relay-updater-test-XXXXXX";
    CHECK(mkdtemp(dir) != NULL, "mkdtemp");
    char cfg_path[256], keys[512], req[2048];
    snprintf(cfg_path, sizeof(cfg_path), "%s/slot.cfg", dir);
    snprintf(keys, sizeof(keys), "%s/keys", root);

    up_config_t cfg = {cfg_path, dir, keys, 0, on_publish, on_log, NULL};
    updater_t up;
    updater_init(&up, &cfg);
    CHECK(strcmp(up.state, "idle") == 0, "fresh device starts idle");

    /* The device already rolled an earlier image back from B 3 times. */
    slotcfg_t used;
    sc_defaults(&used);
    sc_set(&used, "boot_count_b", "3");
    sc_set(&used, "rollback_reason", "health_timeout");
    CHECK(sc_write(cfg_path, &used) == 0, "seed a used slot.cfg");

    /* A good manifest: written, re-verified, then B is acked. */
    int n = snprintf(req, sizeof(req), "manifest=%s/manifests/good.json\npayload=%s/manifests/slot_b.img\nslot=B\n",
                     root, root);
    CHECK(updater_apply(&up, req, (size_t)n) == 0, "good manifest applies");
    CHECK(strcmp(up.state, "ready") == 0 && strcmp(up.signature_status, "PASS") == 0, "ready / PASS");
    CHECK(up.bytes_written == 4096, "4096 bytes written, got %ld", up.bytes_written);
    CHECK(published_any_bytes == 8 && published_bytes_writing == 8, "8 progress deltas, all while writing (%d/%d)",
          published_bytes_writing, published_any_bytes);
    slotcfg_t sc;
    CHECK(sc_read(cfg_path, &sc, NULL, 0) == SC_OK, "slot.cfg verifies");
    CHECK(sc_slot_ok(&sc, 'B') == '1', "slot_b_ok=1 after the verified write");
    CHECK(sc_boot_count(&sc, 'B') == 0, "the new candidate gets a fresh boot budget, got %d", sc_boot_count(&sc, 'B'));
    CHECK(sc_boot_slot(&sc, SC_OK) == 'B', "the acked update is booted next");
    CHECK(strcmp(sc_get(&sc, "update_state"), "ready") == 0, "update_state=ready persisted");

    /* A bad signature: rejected, and B is not left bootable. */
    n = snprintf(req, sizeof(req), "manifest=%s/manifests/tampered-hash.json\npayload=%s/manifests/slot_b.img\n", root,
                 root);
    CHECK(updater_apply(&up, req, (size_t)n) == 1, "tampered manifest rejected");
    CHECK(strcmp(up.state, "rejected") == 0 && strcmp(up.signature_status, "FAIL") == 0, "rejected / FAIL");
    sc_read(cfg_path, &sc, NULL, 0);
    CHECK(sc_slot_ok(&sc, 'B') == '0', "slot_b_ok cleared by the rejection");

    /* A power cut mid-write leaves `writing` on disk: the restart reports incomplete_write. */
    sc_set(&sc, "update_state", "writing");
    sc_set(&sc, "bytes_written", "2048");
    sc_write(cfg_path, &sc);
    updater_t restarted;
    updater_init(&restarted, &cfg);
    CHECK(strcmp(restarted.state, "incomplete_write") == 0, "restart reports incomplete_write, got %s",
          restarted.state);
    char attrs[256];
    updater_format(&restarted, attrs, sizeof(attrs));
    CHECK(strstr(attrs, "state::incomplete_write\n") != NULL, "attributes: %s", attrs);

    char img[300];
    updater_slot_path(&up, 'B', img, sizeof(img));
    unlink(img);
    unlink(cfg_path);
    rmdir(dir);
}

int main(int argc, char **argv)
{
    const char *root = argc > 1 ? argv[1] : "..";
    test_updater(root);
    test_sha256();
    test_slotcfg_roundtrip();
    test_slotcfg_torn();
    test_slotcfg_file_ops();
    test_manifest_fixtures(root);
    test_manifest_canonical(root);
    test_manifest_strictness();
    printf("host_test: %d checks, %d failures\n", checks, failures);
    return failures == 0 ? 0 : 1;
}
