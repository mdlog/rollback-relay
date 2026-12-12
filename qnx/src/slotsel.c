/*
 * slotsel - the A/B slot selector that runs during QNX boot.
 *
 * Started from the image's startup script (mkqnximage post_start), before any
 * slot firmware runs. It is the boot path's decision, made from on-disk
 * metadata only - never from a launcher argument:
 *
 *   1. discard a slot.cfg.tmp left by an interrupted write (never trusted);
 *   2. read and verify slot.cfg; a missing, torn or bad-checksum file means
 *      the safe default, slot A;
 *   3. pick B only when slot_b_ok=1 and B is under its boot limit (3);
 *   4. print the decision on the console - "Booting slot A|B" - and record
 *      the boot (active_slot, boot_count_<slot>, last_boot_result);
 *   5. with --exec, run that slot's firmware image. If slot B's image cannot
 *      be started, the boot is rolled back (reason boot_failure) and slot A's
 *      firmware runs instead.
 *
 * usage: slotsel --slot-cfg <path> --slot-dir <dir> [--rollback-log <path>] [--exec]
 */
#include "slotcfg.h"

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static const char *arg_value(int argc, char **argv, const char *name, const char *fallback)
{
    size_t n = strlen(name);
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], name) == 0 && i + 1 < argc) {
            return argv[i + 1];
        }
        if (strncmp(argv[i], name, n) == 0 && argv[i][n] == '=') {
            return argv[i] + n + 1;
        }
    }
    return fallback;
}

static int has_flag(int argc, char **argv, const char *name)
{
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], name) == 0) {
            return 1;
        }
    }
    return 0;
}

static void slot_image(const char *dir, char slot, char *buf, size_t cap)
{
    snprintf(buf, cap, "%s/slot_%c.img", dir, slot == 'B' ? 'b' : 'a');
}

static void exec_slot(const char *dir, char slot)
{
    char path[600];
    slot_image(dir, slot, path, sizeof(path));
    chmod(path, 0755);
    char slot_arg[2] = {slot, '\0'};
    char *args[] = {path, "--slot", slot_arg, NULL};
    fflush(stdout);
    execv(path, args);
    fprintf(stderr, "slotsel: cannot start slot %c firmware %s: %s\n", slot, path, strerror(errno));
}

int main(int argc, char **argv)
{
    const char *cfg_path = arg_value(argc, argv, "--slot-cfg", "/data/relay/slot.cfg");
    const char *slot_dir = arg_value(argc, argv, "--slot-dir", "/data/relay/slots");
    const char *log_path = arg_value(argc, argv, "--rollback-log", "/data/relay/rollback.log");
    int do_exec = has_flag(argc, argv, "--exec");

    setvbuf(stdout, NULL, _IOLBF, 0);

    if (sc_discard_pending_write(cfg_path)) {
        printf("slotsel: discarded an interrupted slot.cfg write (slot.cfg.tmp)\n");
    }

    slotcfg_t cfg;
    char detail[SC_DETAIL_MAX];
    sc_status_t st = sc_read(cfg_path, &cfg, detail, sizeof(detail));
    if (st == SC_OK) {
        printf("slotsel: %s verified\n", cfg_path);
    } else {
        printf("slotsel: %s unreadable (%s: %s), using the safe default\n", cfg_path, sc_status_name(st), detail);
    }

    const char *reason = sc_get(&cfg, "rollback_reason");
    printf("slot metadata: active_slot=%c boot_count_a=%d boot_count_b=%d slot_b_ok=%c rollback_reason=%s\n",
           sc_active_slot(&cfg), sc_boot_count(&cfg, 'A'), sc_boot_count(&cfg, 'B'), sc_slot_ok(&cfg, 'B'),
           reason != NULL ? reason : "none");

    char slot = sc_boot_slot(&cfg, st);
    if (slot == 'A' && st == SC_OK && sc_slot_ok(&cfg, 'B') == '1') {
        printf("slotsel: slot B used its %d boots, not trying it again\n", SC_MAX_SLOT_BOOTS);
    }
    printf("Booting slot %c\n", slot);

    int count = sc_record_boot(cfg_path, slot);
    slotcfg_t after;
    sc_read(cfg_path, &after, NULL, 0);
    const char *result = sc_get(&after, "last_boot_result");
    printf("boot: slot=%c boot_count_%c=%d last_boot_result=%s\n", slot, slot == 'B' ? 'b' : 'a', count,
           result != NULL ? result : "none");

    if (!do_exec) {
        return 0;
    }
    exec_slot(slot_dir, slot);

    if (slot == 'B') {
        /* B's firmware cannot even start: give it up now, boot A's firmware. */
        sc_rollback_event_t ev;
        if (sc_rollback(cfg_path, "boot_failure", &ev) == 0) {
            sc_append_rollback_event(log_path, &ev);
            char line[512];
            sc_format_rollback_event(&ev, line, sizeof(line));
            printf("rollback %s\n", line);
        }
        printf("Booting slot A\n");
        sc_record_boot(cfg_path, 'A');
        exec_slot(slot_dir, 'A');
    }
    return 1;
}
