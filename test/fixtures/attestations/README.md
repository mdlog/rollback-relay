# Attestation fixtures

Saved fleet captures for the `relay attest --fleet` tests and the demo. Each
directory is one fleet; each `*.json` file is one AttestationRecord named after
its device (`<device_id>.json`).

| directory | device | what it captured | expected verdict |
|---|---|---|---|
| `all-pass/` | qnx-dev-01, qnx-dev-04 | two live devices that updated cleanly to the signed image and booted it | PASS, exit 0 |
| `bad-signature/` | qnx-dev-02 | replay of an update whose manifest signature did not verify: the candidate B was rejected before it ever booted (boot_count 0, so boot_count_at_failure is 0) and the device stayed on A | FAIL, exit 1 |
| `incomplete-write/` | qnx-dev-03 | replay of a device that lost power mid-write, rolled back after a HAM health timeout on the third boot of B | FAIL, exit 1 |

The files are plain inputs, not code: a test may edit one in a temp copy, but
the checked-in captures are what the report is validated against.
