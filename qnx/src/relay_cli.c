/*
 * relay - the on-device CLI (QNX 8.0 target), C counterpart of src/cli.ts.
 *
 *   relay status   [--slot-cfg <f>]
 *   relay verify   --manifest <f> --payload <f> [--key-dir <d>]
 *   relay push     --manifest <f> --payload <f> [--slot B] [--device /dev/relay/update]
 *   relay rollback --reason <r> [--slot-cfg <f>] [--rollback-log <f>] [--reboot]
 *   relay attest   [--device-id <id>] [--slot-cfg <f>] [--rollback-log <f>]
 *
 * The output lines are the TypeScript CLI's, so the host tooling (the demo,
 * `relay attest --fleet`) reads a QNX device the same way it reads the host
 * implementation. Exit codes: 0 ok, 1 failure (rejected / FAIL), 2 usage.
 */
#include "manifest.h"
#include "slotcfg.h"

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define DEFAULT_SLOT_CFG "/data/relay/slot.cfg"
#define DEFAULT_ROLLBACK_LOG "/data/relay/rollback.log"
#define DEFAULT_KEY_DIR "/system/etc/relay/keys"
#define DEFAULT_DEVICE "/dev/relay/update"

static int g_argc;
static char **g_argv;

static const char *opt(const char *name, const char *fallback)
{
    size_t n = strlen(name);
    for (int i = 2; i < g_argc; i++) {
        if (strncmp(g_argv[i], "--", 2) != 0) {
            continue;
        }
        const char *a = g_argv[i] + 2;
        if (strncmp(a, name, n) == 0 && a[n] == '=') {
            return a + n + 1;
        }
        if (strcmp(a, name) == 0) {
            if (i + 1 < g_argc && strncmp(g_argv[i + 1], "--", 2) != 0) {
                return g_argv[i + 1];
            }
            return "true";
        }
    }
    return fallback;
}

static const char *required(const char *name)
{
    const char *v = opt(name, NULL);
    if (v == NULL || strcmp(v, "true") == 0) {
        fprintf(stderr, "relay: missing --%s\n", name);
        exit(2);
    }
    return v;
}

static void usage(void)
{
    fprintf(stderr,
            "usage: relay <command> [options]\n\n"
            "commands:\n"
            "  status   [--slot-cfg <file>]\n"
            "  verify   --manifest <file> --payload <file> [--key-dir <dir>]\n"
            "  push     --manifest <file> --payload <file> [--slot B] [--device " DEFAULT_DEVICE "]\n"
            "  rollback --reason <reason> [--slot-cfg <file>] [--rollback-log <file>] [--reboot]\n"
            "  attest   [--device-id <id>] [--slot-cfg <file>] [--rollback-log <file>]\n");
}

static int cmd_status(void)
{
    const char *path = opt("slot-cfg", DEFAULT_SLOT_CFG);
    slotcfg_t cfg;
    char detail[SC_DETAIL_MAX];
    sc_status_t st = sc_read(path, &cfg, detail, sizeof(detail));
    const char *hash = sc_get(&cfg, "manifest_hash");
    const char *sig = sc_get(&cfg, "signature_status");
    const char *bytes = sc_get(&cfg, "bytes_written");
    const char *reason = sc_get(&cfg, "rollback_reason");
    if (reason != NULL && *reason == '\0') {
        reason = NULL;
    }

    printf("slot_a_ok=%s\n", sc_get(&cfg, "slot_a_ok"));
    printf("slot_b_ok=%s\n", sc_get(&cfg, "slot_b_ok"));
    printf("active_slot=%s\n", sc_get(&cfg, "active_slot"));
    printf("boot_count_a=%s boot_count_b=%s\n", sc_get(&cfg, "boot_count_a"), sc_get(&cfg, "boot_count_b"));
    printf("last_boot_result=%s\n", sc_get(&cfg, "last_boot_result"));
    printf("manifest_hash=%s\n", hash != NULL ? hash : "none");
    printf("signature_status=%s\n", sig != NULL ? sig : "NONE");
    printf("update_state=%s bytes_written=%s\n", sc_reported_update_state(sc_get(&cfg, "update_state")),
           bytes != NULL ? bytes : "0");
    printf("last_rollback_reason=%s\n", reason != NULL ? reason : "none");
    char next = sc_boot_slot(&cfg, st);
    char lower = next == 'B' ? 'b' : 'a';
    if (reason != NULL) {
        printf("boot_info: slot=%c rollback_reason=%s boot_count_%c=%d slot_%c_ok=%c\n", next, reason, lower,
               sc_boot_count(&cfg, next), lower, sc_slot_ok(&cfg, next));
    } else {
        printf("boot_info: slot=%c boot_count_%c=%d slot_%c_ok=%c\n", next, lower, sc_boot_count(&cfg, next), lower,
               sc_slot_ok(&cfg, next));
    }
    if (st != SC_OK) {
        fflush(stdout);
        fprintf(stderr, "relay status: %s unreadable (%s: %s), reporting the safe default\n", path,
                sc_status_name(st), detail);
    }
    return 0;
}

static int cmd_verify(void)
{
    const char *mpath = required("manifest");
    const char *ppath = required("payload");
    const char *key_dir = opt("key-dir", DEFAULT_KEY_DIR);
    char raw[8192];
    long len = read_small_file(mpath, raw, sizeof(raw));
    if (len < 0) {
        fprintf(stderr, "relay: cannot read %s: %s\n", mpath, strerror(errno));
        return 2;
    }
    manifest_t m;
    char detail[MF_DETAIL_MAX];
    mv_status_t st = manifest_verify(raw, (size_t)len, ppath, key_dir, &m, detail, sizeof(detail));
    if (st != MV_OK) {
        fprintf(stderr, "attestation mismatch\n  reason: %s\n  detail: %s\n", mv_status_name(st), detail);
        return 1;
    }
    printf("signature_status=PASS key=%s\n", m.signer_key_id);
    printf("image_hash=%s\n", m.image_hash);
    printf("slot=%c version=%ld\n", m.slot, m.version);
    return 0;
}

/* Read the object's attributes (`name::value` lines) into a few fields. */
static int read_attrs(const char *device, char *state, char *sig, long *bytes)
{
    int fd = open(device, O_RDONLY);
    if (fd < 0) {
        return -1;
    }
    char buf[512];
    ssize_t n = read(fd, buf, sizeof(buf) - 1);
    close(fd);
    if (n <= 0) {
        return -1;
    }
    buf[n] = '\0';
    for (char *line = strtok(buf, "\n"); line != NULL; line = strtok(NULL, "\n")) {
        if (strncmp(line, "state::", 7) == 0) {
            snprintf(state, 24, "%s", line + 7);
        } else if (strncmp(line, "signature_status::", 18) == 0) {
            snprintf(sig, 12, "%s", line + 18);
        } else if (strncmp(line, "bytes_written::", 15) == 0) {
            *bytes = strtol(line + 15, NULL, 10);
        }
    }
    return 0;
}

static int cmd_push(void)
{
    const char *manifest = required("manifest");
    const char *payload = required("payload");
    const char *slot = opt("slot", "B");
    const char *device = opt("device", DEFAULT_DEVICE);

    char abs_manifest[600], abs_payload[600], cwd[400];
    if (getcwd(cwd, sizeof(cwd)) == NULL) {
        snprintf(cwd, sizeof(cwd), "/");
    }
    snprintf(abs_manifest, sizeof(abs_manifest), "%s%s%s", manifest[0] == '/' ? "" : cwd,
             manifest[0] == '/' ? "" : "/", manifest);
    snprintf(abs_payload, sizeof(abs_payload), "%s%s%s", payload[0] == '/' ? "" : cwd, payload[0] == '/' ? "" : "/",
             payload);

    char request[1400];
    int len = snprintf(request, sizeof(request), "manifest=%s\npayload=%s\nslot=%s\n", abs_manifest, abs_payload, slot);
    int fd = open(device, O_WRONLY);
    if (fd < 0) {
        fprintf(stderr, "relay push: cannot open %s: %s (is relayd running?)\n", device, strerror(errno));
        return 2;
    }
    if (write(fd, request, (size_t)len) != len) {
        fprintf(stderr, "relay push: write to %s failed: %s\n", device, strerror(errno));
        close(fd);
        return 1;
    }
    close(fd);

    /* relayd applies the update in the background; follow it until it settles. */
    char state[24] = "", sig[12] = "";
    long bytes = -1, last_bytes = -1;
    for (int i = 0; i < 6000; i++) {
        if (read_attrs(device, state, sig, &bytes) != 0) {
            fprintf(stderr, "relay push: cannot read %s\n", device);
            return 1;
        }
        if (bytes != last_bytes && bytes > 0) {
            printf("progress bytes_written=%ld\n", bytes);
            last_bytes = bytes;
        }
        if (strcmp(state, "ready") == 0 || strcmp(state, "rejected") == 0) {
            break;
        }
        struct timespec ts = {0, 100 * 1000000L};
        nanosleep(&ts, NULL);
    }
    printf("state=%s signature_status=%s bytes_written=%ld\n", state, sig, bytes < 0 ? 0 : bytes);
    slotcfg_t cfg;
    sc_read(opt("slot-cfg", DEFAULT_SLOT_CFG), &cfg, NULL, 0);
    printf("slot_b_ok=%c\n", sc_slot_ok(&cfg, 'B'));
    return strcmp(state, "ready") == 0 && strcmp(sig, "PASS") == 0 ? 0 : 1;
}

static int cmd_rollback(void)
{
    const char *reason = required("reason");
    const char *path = opt("slot-cfg", DEFAULT_SLOT_CFG);
    const char *log = opt("rollback-log", DEFAULT_ROLLBACK_LOG);
    sc_rollback_event_t ev;
    if (sc_rollback(path, reason, &ev) != 0) {
        fprintf(stderr, "relay rollback: cannot update %s: %s\n", path, strerror(errno));
        return 1;
    }
    sc_append_rollback_event(log, &ev);
    slotcfg_t after;
    sc_read(path, &after, NULL, 0);
    char line[512];
    sc_format_rollback_event(&ev, line, sizeof(line));
    printf("rollback %s\n", line);
    printf("slot_%c_ok=%c next_boot=%c\n", ev.from_slot == 'B' ? 'b' : 'a', sc_slot_ok(&after, ev.from_slot),
           ev.to_slot);
    fflush(stdout);
    if (strcmp(opt("reboot", "false"), "true") == 0) {
        const char *cmd = getenv("RELAY_REBOOT_CMD");
        if (cmd == NULL || *cmd == '\0') {
            cmd = "/system/bin/shutdown -S reboot";
        }
        printf("relay rollback: rebooting (%s)\n", cmd);
        fflush(stdout);
        return system(cmd) == 0 ? 0 : 1;
    }
    return 0;
}

/* The last line of rollback.log, parsed back into an event. */
static int last_rollback(const char *log, sc_rollback_event_t *ev)
{
    char buf[16384];
    long len = read_small_file(log, buf, sizeof(buf) - 1);
    if (len <= 0) {
        return 0;
    }
    buf[len] = '\0';
    char *last = NULL;
    for (char *line = strtok(buf, "\n"); line != NULL; line = strtok(NULL, "\n")) {
        if (strstr(line, "from_slot=") != NULL) {
            last = line;
        }
    }
    if (last == NULL) {
        return 0;
    }
    memset(ev, 0, sizeof(*ev));
    char from = 0, to = 0;
    for (char *tok = strtok(last, " "); tok != NULL; tok = strtok(NULL, " ")) {
        if (strncmp(tok, "from_slot=", 10) == 0) {
            from = tok[10];
        } else if (strncmp(tok, "to_slot=", 8) == 0) {
            to = tok[8];
        } else if (strncmp(tok, "reason=", 7) == 0) {
            snprintf(ev->reason, sizeof(ev->reason), "%s", tok + 7);
        } else if (strncmp(tok, "boot_count_at_failure=", 22) == 0) {
            ev->boot_count_at_failure = atoi(tok + 22);
        } else if (strncmp(tok, "timestamp=", 10) == 0) {
            snprintf(ev->timestamp, sizeof(ev->timestamp), "%s", tok + 10);
        }
    }
    if ((from != 'A' && from != 'B') || (to != 'A' && to != 'B') || ev->reason[0] == '\0') {
        return 0;
    }
    ev->from_slot = from;
    ev->to_slot = to;
    return 1;
}

static int cmd_attest(void)
{
    const char *path = opt("slot-cfg", DEFAULT_SLOT_CFG);
    const char *log = opt("rollback-log", DEFAULT_ROLLBACK_LOG);
    const char *device_id = opt("device-id", NULL);
    char host[128];
    if (device_id == NULL) {
        if (gethostname(host, sizeof(host)) != 0) {
            snprintf(host, sizeof(host), "qnx-device");
        }
        device_id = host;
    }

    slotcfg_t cfg;
    sc_read(path, &cfg, NULL, 0);
    char active = sc_active_slot(&cfg);
    const char *sig = sc_get(&cfg, "signature_status");
    const char *signature = (sig != NULL && strcmp(sig, "PASS") == 0)   ? "PASS"
                            : (sig != NULL && strcmp(sig, "FAIL") == 0) ? "FAIL"
                                                                        : "NONE";
    const char *hash = sc_get(&cfg, "manifest_hash");
    sc_rollback_event_t ev;
    int have_event = last_rollback(log, &ev);

    printf("{\n");
    printf("  \"device_id\": \"%s\",\n", device_id);
    printf("  \"active_slot\": \"%c\",\n", active);
    printf("  \"candidate_slot\": \"B\",\n");
    printf("  \"manifest_hash\": \"%s\",\n",
           hash != NULL ? hash : "sha256:0000000000000000000000000000000000000000000000000000000000000000");
    printf("  \"signature_status\": \"%s\",\n", signature);
    printf("  \"boot_count\": %d,\n", sc_boot_count(&cfg, active));
    if (have_event) {
        printf("  \"last_rollback\": {\n");
        printf("    \"from_slot\": \"%c\",\n", ev.from_slot);
        printf("    \"to_slot\": \"%c\",\n", ev.to_slot);
        printf("    \"reason\": \"%s\",\n", ev.reason);
        printf("    \"boot_count_at_failure\": %d,\n", ev.boot_count_at_failure);
        printf("    \"timestamp\": \"%s\"\n", ev.timestamp);
        printf("  },\n");
    } else {
        printf("  \"last_rollback\": null,\n");
    }
    printf("  \"update_state\": \"%s\",\n", sc_reported_update_state(sc_get(&cfg, "update_state")));
    if (have_event && ev.to_slot == active && ev.from_slot != active) {
        printf("  \"rolled_back_from\": \"%c\",\n", ev.from_slot);
    }
    printf("  \"source\": \"live\"\n");
    printf("}\n");
    return 0;
}

int main(int argc, char **argv)
{
    g_argc = argc;
    g_argv = argv;
    /* Line-buffered even into a pipe (ssh, tee): push progress is followed live. */
    setvbuf(stdout, NULL, _IOLBF, 0);
    if (argc < 2 || strcmp(argv[1], "--help") == 0 || strcmp(argv[1], "-h") == 0) {
        usage();
        return argc < 2 ? 2 : 0;
    }
    const char *cmd = argv[1];
    if (strcmp(cmd, "status") == 0) {
        return cmd_status();
    }
    if (strcmp(cmd, "verify") == 0) {
        return cmd_verify();
    }
    if (strcmp(cmd, "push") == 0) {
        return cmd_push();
    }
    if (strcmp(cmd, "rollback") == 0) {
        return cmd_rollback();
    }
    if (strcmp(cmd, "attest") == 0) {
        return cmd_attest();
    }
    fprintf(stderr, "relay: unknown command %s\n", cmd);
    usage();
    return 2;
}
