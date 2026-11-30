# Correcting an organization before the first publication

A typo in the Gitea organization can stop publishing before a repository exists.
Changing instance configuration cannot move a project's saved destination by itself.

COMPONENT: Uncreated organization recovery
PURPOSE: Correct an untouched first publication without replaying an uncertain create.
INPUTS: Exact settled interrupted attempt, explicit confirmation and replacement organization.
OUTPUTS: Failed historical attempt and corrected saved organization; no publication is started.
STEPS:
1. Acquire the existing operation lock and verify the empty Production effect journal.
2. Use authenticated Gitea administrator enumeration to establish full organization visibility and that the replacement exists. Check the exact old repository separately; an existing old organization is allowed only when that repository is absent.
3. Run existing exact preparatory cleanup. Reject any saved remote identity or later publication.
4. Compare saved state under transaction locks before changing the organization and closing the attempt.
5. Require a separate Publish action.
EDGE CASES: Existing repositories, hidden organizations, bounded enumeration exhaustion, changed state and remote effects remain blocked.
ERROR STATES: Uncertain provider access or cleanup retains the reservation and history.

This command deliberately requires Gitea administrator visibility. An ordinary token's
404 could mean a private resource is hidden, which is insufficient proof of absence.
