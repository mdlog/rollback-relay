/*
 * sha256 - a self-contained SHA-256 (FIPS 180-4).
 *
 * The boot-time slot selector runs from the QNX image filesystem before any
 * shared library is guaranteed to be present, so slot.cfg's checksum is
 * computed here without OpenSSL. relayd and relay use the same code for the
 * payload image hash.
 */
#ifndef RELAY_SHA256_H
#define RELAY_SHA256_H

#include <stddef.h>
#include <stdint.h>

#define SHA256_DIGEST_LEN 32
#define SHA256_HEX_LEN 64

typedef struct {
    uint32_t state[8];
    uint64_t bitlen;
    uint8_t buf[64];
    size_t buflen;
} sha256_ctx;

void sha256_init(sha256_ctx *ctx);
void sha256_update(sha256_ctx *ctx, const void *data, size_t len);
void sha256_final(sha256_ctx *ctx, uint8_t out[SHA256_DIGEST_LEN]);

/* One-shot digest of a buffer. */
void sha256(const void *data, size_t len, uint8_t out[SHA256_DIGEST_LEN]);

/* Lowercase hex of a digest; `hex` must hold SHA256_HEX_LEN + 1 bytes. */
void sha256_hex(const uint8_t digest[SHA256_DIGEST_LEN], char hex[SHA256_HEX_LEN + 1]);

/* Digest of a whole file, as lowercase hex. Returns 0, or -1 with errno set. */
int sha256_file_hex(const char *path, char hex[SHA256_HEX_LEN + 1]);

#endif
