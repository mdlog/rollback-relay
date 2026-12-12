/*
 * relayd - the update daemon, as a QNX 8.0 resource manager.
 *
 * relayd registers /dev/relay/update in the path space. The object behaves
 * like a PPS object for its clients:
 *
 *   write  `manifest=<path>\npayload=<path>\nslot=B\n`   start an update
 *   read   `@update\nstate::...\nbytes_written::...\nsignature_status::...\nslot::B\n`
 *
 * A write is answered immediately; the update itself (verify, stream the
 * image into slot B in 512-byte chunks, re-verify, ack) runs on a worker
 * thread, so a reader polling the object sees every bytes_written step while
 * the update is still `writing` - and a power cut leaves `writing` in
 * slot.cfg, which the next start reports as incomplete_write.
 *
 * The state machine itself is updater.c (shared with the host tests); this
 * file is only the QNX message-passing front end.
 *
 * usage: relayd [--path /dev/relay/update] [--slot-cfg /data/relay/slot.cfg]
 *               [--slot-dir /data/relay/slots] [--key-dir /system/etc/relay/keys]
 *               [--chunk-delay-ms N]
 */
#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include <sys/iofunc.h>
#include <sys/dispatch.h>
#include <sys/neutrino.h>
#include <sys/resmgr.h>

#include "updater.h"

#define REQUEST_MAX 2048
#define ATTRS_MAX 512

static resmgr_connect_funcs_t connect_funcs;
static resmgr_io_funcs_t io_funcs;
static iofunc_attr_t object_attr;

/* Owned by the worker thread. */
static updater_t worker_up;

/* Shared between the message loop and the worker, under `lock`. */
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t wake = PTHREAD_COND_INITIALIZER;
static char snapshot[ATTRS_MAX];
static int snapshot_len;
static char request[REQUEST_MAX];
static size_t request_len;
static int pending;
static int busy;

static void refresh_snapshot_locked(void)
{
    snapshot_len = updater_format(&worker_up, snapshot, sizeof(snapshot));
}

static void on_publish(void *ctx, const char *name, const char *value)
{
    (void)ctx;
    (void)name;
    (void)value;
    pthread_mutex_lock(&lock);
    refresh_snapshot_locked();
    pthread_mutex_unlock(&lock);
}

static void on_log(void *ctx, const char *line)
{
    (void)ctx;
    printf("%s\n", line);
    fflush(stdout);
}

static void *worker(void *arg)
{
    (void)arg;
    char req[REQUEST_MAX];
    for (;;) {
        pthread_mutex_lock(&lock);
        while (!pending) {
            pthread_cond_wait(&wake, &lock);
        }
        memcpy(req, request, request_len);
        size_t len = request_len;
        pending = 0;
        busy = 1;
        pthread_mutex_unlock(&lock);

        int rc = updater_apply(&worker_up, req, len);

        pthread_mutex_lock(&lock);
        busy = 0;
        refresh_snapshot_locked();
        pthread_mutex_unlock(&lock);
        printf("state=%s signature_status=%s bytes_written=%ld (%s)\n", worker_up.state,
               worker_up.signature_status, worker_up.bytes_written, rc == 0 ? "slot B acked" : "slot B not acked");
        fflush(stdout);
    }
    return NULL;
}

static int io_read(resmgr_context_t *ctp, io_read_t *msg, RESMGR_OCB_T *ocb)
{
    int status = iofunc_read_verify(ctp, msg, ocb, NULL);
    if (status != EOK) {
        return status;
    }
    if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) {
        return ENOSYS;
    }

    /* Single-threaded message loop: the reply is sent before the next message,
     * so a static reply buffer is safe. */
    static char reply[ATTRS_MAX];
    pthread_mutex_lock(&lock);
    memcpy(reply, snapshot, (size_t)snapshot_len);
    int len = snapshot_len;
    pthread_mutex_unlock(&lock);

    off_t off = ocb->offset;
    size_t nbytes = 0;
    if (off < len) {
        nbytes = (size_t)(len - off);
        size_t want = _IO_READ_GET_NBYTES(msg);
        if (nbytes > want) {
            nbytes = want;
        }
    }
    _IO_SET_READ_NBYTES(ctp, nbytes);
    if (nbytes == 0) {
        return _RESMGR_NPARTS(0);
    }
    SETIOV(ctp->iov, reply + off, nbytes);
    ocb->offset += nbytes;
    ocb->attr->flags |= IOFUNC_ATTR_ATIME;
    return _RESMGR_NPARTS(1);
}

static int io_write(resmgr_context_t *ctp, io_write_t *msg, RESMGR_OCB_T *ocb)
{
    int status = iofunc_write_verify(ctp, msg, ocb, NULL);
    if (status != EOK) {
        return status;
    }
    if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) {
        return ENOSYS;
    }
    size_t nbytes = _IO_WRITE_GET_NBYTES(msg);
    if (nbytes == 0 || nbytes >= REQUEST_MAX) {
        return EINVAL;
    }
    char buf[REQUEST_MAX];
    if (resmgr_msgread(ctp, buf, nbytes, sizeof(msg->i)) == -1) {
        return errno;
    }

    pthread_mutex_lock(&lock);
    if (pending || busy) {
        pthread_mutex_unlock(&lock);
        return EBUSY; /* one update at a time */
    }
    memcpy(request, buf, nbytes);
    request_len = nbytes;
    pending = 1;
    /* Readers that poll right after this write must not see the previous
     * update's final state as this one's. */
    snapshot_len = snprintf(snapshot, sizeof(snapshot),
                            "@update\nstate::queued\nbytes_written::0\nsignature_status::NONE\nslot::B\n");
    pthread_cond_signal(&wake);
    pthread_mutex_unlock(&lock);

    _IO_SET_WRITE_NBYTES(ctp, nbytes);
    ocb->attr->flags |= IOFUNC_ATTR_MTIME | IOFUNC_ATTR_CTIME;
    return _RESMGR_NPARTS(0);
}

static const char *arg_value(int argc, char **argv, const char *name, const char *fallback)
{
    for (int i = 1; i + 1 < argc; i++) {
        if (strcmp(argv[i], name) == 0) {
            return argv[i + 1];
        }
    }
    return fallback;
}

int main(int argc, char **argv)
{
    const char *path = arg_value(argc, argv, "--path", "/dev/relay/update");
    up_config_t cfg = {
        .slot_cfg_path = arg_value(argc, argv, "--slot-cfg", "/data/relay/slot.cfg"),
        .slot_dir = arg_value(argc, argv, "--slot-dir", "/data/relay/slots"),
        .key_dir = arg_value(argc, argv, "--key-dir", "/system/etc/relay/keys"),
        .chunk_delay_ms = (unsigned)atoi(arg_value(argc, argv, "--chunk-delay-ms", "0")),
        .publish = on_publish,
        .log = on_log,
        .ctx = NULL,
    };
    setvbuf(stdout, NULL, _IOLBF, 0);

    updater_init(&worker_up, &cfg);
    pthread_mutex_lock(&lock);
    refresh_snapshot_locked();
    pthread_mutex_unlock(&lock);

    dispatch_t *dpp = dispatch_create();
    if (dpp == NULL) {
        perror("relayd: dispatch_create");
        return 1;
    }
    resmgr_attr_t rattr;
    memset(&rattr, 0, sizeof(rattr));
    rattr.nparts_max = 1;
    rattr.msg_max_size = REQUEST_MAX + 256;

    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &connect_funcs, _RESMGR_IO_NFUNCS, &io_funcs);
    io_funcs.read = io_read;
    io_funcs.write = io_write;
    iofunc_attr_init(&object_attr, S_IFCHR | 0666, NULL, NULL);

    if (resmgr_attach(dpp, &rattr, path, _FTYPE_ANY, 0, &connect_funcs, &io_funcs, &object_attr) == -1) {
        perror("relayd: resmgr_attach");
        return 1;
    }

    pthread_t tid;
    if (pthread_create(&tid, NULL, worker, NULL) != 0) {
        perror("relayd: pthread_create");
        return 1;
    }

    printf("relayd: registered %s\n", path);
    printf("relayd: state %s\n", worker_up.state);
    printf("relayd: ready\n");

    dispatch_context_t *ctp = dispatch_context_alloc(dpp);
    for (;;) {
        dispatch_context_t *next = dispatch_block(ctp);
        if (next == NULL) {
            perror("relayd: dispatch_block");
            return 1;
        }
        ctp = next;
        dispatch_handler(ctp);
    }
}
