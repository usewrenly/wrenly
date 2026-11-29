COMPONENT: Database capacity settings
PURPOSE: Let the instance owner review and change bounded resource counts without deleting data.
INPUTS: Current session, trusted origin, exact settings revision and request UUID.
OUTPUTS: Private usage counts, saved limits and an immutable audit receipt.
STEPS:

1. Lock the existing database queues, then verify the active instance owner.
2. Read or compare the singleton capacity revision; save one audited decision.
3. Admission reads these limits under the same queue locks.
   EDGE CASES:

- Lower limits never remove resources; they only prevent new admission.
- Identical request replay returns its original receipt; changed payloads are rejected.
  ERROR STATES:
- Unknown save: retain request UUID and read its acknowledgement before retrying.
- Stale revision or changed owner: refuse without changing limits.

COMPONENT: Reviewed Development retirement
PURPOSE: Release a stopped resource slot only after exact Docker data cleanup is acknowledged.
INPUTS: Project owner, current stopped local Development resource, explicit irreversible-removal confirmation.
OUTPUTS: Durable retirement operation, verified cleanup acknowledgement and retained resource tombstone.
STEPS:
  1. Apply existing account/project/queue locks and active/unresolved work blockers.
  2. Persist cleanup intent before checking the exact container, volume, image and private network identity.
  3. Refuse running clients; remove without force and verify all exact resources are absent.
  4. Only then acknowledge retirement and exclude the tombstone from capacity. Preserve backups and history.
EDGE CASES:
  - Partial cleanup keeps its reservation and requires recovery; never silently retry deletion.
  - Production and foreign/shared resources are never eligible.
ERROR STATES:
  - Changed revision, active workflow or lost lease: stop without freeing capacity.
