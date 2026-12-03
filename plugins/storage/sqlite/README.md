# SQLite storage plugin

The public distribution installs this standard storage plugin. The Runtime discovers its factory
from the installed catalog before opening storage. A factory instance owns one SQLite database,
its schema migrations, the operation queue, and its typed memory, usage, and prompt adapters.

The default instance opens the existing `db/pa.sqlite` under the configured Runtime data root.
The storage layer coordinates lifecycle and routing through its backend contracts. Consumers
receive domain stores from the Runtime assembly without importing a SQLite implementation.
