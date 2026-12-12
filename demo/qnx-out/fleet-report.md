# Rollback Relay attestation

---

$ relay attest --fleet demo/qnx-out/fleet
1 records: 1 PASS, 0 FAIL -> exit 0
(1 live, 0 replay)

| device | active | candidate | manifest | sig | boots | last rollback | source | verdict |
|---|---|---|---|---|---|---|---|---|
| relay-qnx-01 | A | B | ae55a892a1e8 | PASS | 2 | B->A (health_timeout) | live | PASS |

=== PASS ===

## Rollback log

| from -> to | reason | boots at failure | timestamp |
|---|---|---|---|
| B -> A | health_timeout | 1 | 2026-12-12T13:33:05Z |
