# Building with a database from chat

A request such as “Build a notes app that remembers notes” produces an approval card.
The owner approves setup once; the server follows saved database operations and then
admits one build using the exact saved model, Skills and source revision. A later card
shows the actual migration files before backup, rehearsal and persistent application.

The workflow remembers each next action before calling an existing service. Its UUID
and exact input survive restart, so replay reads the same receipt. The browser only
approves and observes. Unknown effects stay blocked; model text never executes SQL.
Each phase rechecks the approving session and project revision. Plan cannot create an
executable proposal. Existing database workers retain their own authorization/locks.

Admission also locks and rechecks the workflow revision inside the existing database
transaction. This closes the race between Stop and the next queued operation. Background
coordination waits for the fixed queue-lock order; temporary admission unavailability
keeps the same saved request identity for the next poll. Failed or interrupted execution
receipts still require review and are never treated as transient admission failures.

Capacity handling: retry a busy operation queue or transaction lock with the same
saved request identity. A retained-resource or backup limit is permanent until an owner
changes capacity; save a blocked card with its safe admission explanation. Never turn
that response into an endless setup spinner or silently remove data to make room.


## Fresh review of a saved revision

COMPONENT: Fresh saved-revision database review
PURPOSE: Restore the conversational approval path for a successful revision without altering failed workflow history.
INPUTS: Current project owner, request UUID, exact ready Development resource revision and successful build.
OUTPUTS: One completed attributed conversation turn and one unapproved migration review.
STEPS:
  1. Verify current authority and observe an exact prior acknowledgement under the existing queue locks.
  2. Read native migration history and the saved source without executing generated code.
  3. Recheck idle project/resource/build and store a new review with its own request identity.
  4. The existing approval path independently creates a verified backup, rehearses and applies only the reviewed source.
EDGE CASES:
  - Lost response reuses the same actor-bound request; old blocked workflows remain unchanged.
  - Resource/source changes cause the next approval to fail closed.
ERROR STATES:
  - Active or unresolved work: refuse and retain saved state.
  - Missing ownership or stale resource: no new turn and no database work.
