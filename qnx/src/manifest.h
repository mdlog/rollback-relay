/*
 * manifest - parse and verify the signed update manifest, C implementation.
 *
 * Same contract as src/manifest.ts:
 *
 *   { version, slot, image_hash, ed25519_signature, signer_key_id, timestamp }
 *
 * - parsing is strict: unknown or missing fields, a hash that is not
 *   sha256:<64 lowercase hex>, a signature that is not 64 base64 bytes, a bad
 *   key id or timestamp are rejected;
 * - the ed25519 signature covers the canonical bytes: every field except the
 *   signature, sorted by name, JSON without whitespace;
 * - signer_key_id is the first 16 hex digits of sha256(SPKI DER public key),
 *   looked up among the *.pub keys of a key directory;
 * - verification is fail-closed and ordered: parse, key lookup, signature,
 *   payload hash.
 */
#ifndef RELAY_MANIFEST_H
#define RELAY_MANIFEST_H

#include <stddef.h>
#include <stdint.h>

#define MF_SIGNATURE_BYTES 64
#define MF_DETAIL_MAX 256

typedef struct {
    long version;
    char slot;
    char image_hash[80];
    char signature_b64[100];
    uint8_t signature[MF_SIGNATURE_BYTES];
    char signer_key_id[132];
    char timestamp[32];
} manifest_t;

typedef enum {
    MF_OK = 0,
    MF_NOT_JSON,
    MF_NOT_OBJECT,
    MF_UNKNOWN_FIELD,
    MF_MISSING_FIELD,
    MF_BAD_VERSION,
    MF_BAD_SLOT,
    MF_BAD_IMAGE_HASH,
    MF_BAD_SIGNATURE,
    MF_BAD_KEY_ID,
    MF_BAD_TIMESTAMP,
} mf_parse_status_t;

typedef enum {
    MV_OK = 0,
    MV_PARSE,
    MV_UNKNOWN_KEY,
    MV_BAD_SIGNATURE,
    MV_HASH_MISMATCH,
} mv_status_t;

const char *mf_parse_status_name(mf_parse_status_t st);
const char *mv_status_name(mv_status_t st);

mf_parse_status_t manifest_parse(const char *raw, size_t len, manifest_t *out, char *detail, size_t detail_len);

/* The bytes the signature covers. Returns the length, or -1 when `cap` is too small. */
int manifest_canonical(const manifest_t *m, char *buf, size_t cap);

/*
 * Full verification against a payload file and a key directory.
 * `detail` gets a human-readable reason on failure (parse failures are
 * "<parse-reason>: <detail>", as in the TypeScript verifier).
 */
mv_status_t manifest_verify(const char *raw, size_t len, const char *payload_path, const char *key_dir,
                            manifest_t *out, char *detail, size_t detail_len);

/* Read a whole (small) file. Returns the length, or -1. */
long read_small_file(const char *path, char *buf, size_t cap);

#endif
