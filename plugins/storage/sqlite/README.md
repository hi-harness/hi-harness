# SQLite storage plugin

The public distribution installs this standard storage plugin and registers SQLite v2.
The Runtime discovers the factory from its installed catalog. SQLite v2 stores account data in
a shared database and keeps separate databases per assistant and data domain.

The storage manager coordinates lifecycle and routing through its backend contracts. Consumers
receive domain stores from the Runtime assembly. The file importer can read a legacy SQLite
database when a separately supplied v1 backend registers the matching source format and
provides the legacy collection routes. The same routes are used when replaying writes from v1.
