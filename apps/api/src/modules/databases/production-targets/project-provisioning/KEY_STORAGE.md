# Production provisioning key storage

Creating a project's Production database needs a private key for its provisioning
credentials. For example, an instance can already have Development backups before
its owner creates the first Production database.

That new key must not interpret Development backup archives as evidence that its
own key was lost. Its archive guard uses `production-project-backups`, while the
Development key keeps the existing `database-backups` guard. Saved Production
provisioning records still require the original key; no replacement is generated.

The regression test covers unrelated Development archives, reuse of an existing
key, refusal after key loss with saved credentials, and refusal with scoped archives.
