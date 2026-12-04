# SQLite replication

This package implements SQLite transaction capture and replay for storage adapters.
It exposes durable replication and synchronous prepare, commit, and rollback.
Storage plugins decide which backend to register and supply any legacy record routes.

The synchronous protocols identify compatible peers across package boundaries.
The primary passes immutable logical changes and a read-only, transaction-scoped
source description for cross-format projection. The receiving backend owns
schema validation, local row identities, and the write queue.
