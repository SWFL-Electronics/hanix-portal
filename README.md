# HaNix Portal

The Portal is a registry-managed HaNix app. It presents authorized apps,
personal workspaces, and normalized live HaNix observations; it does not own
fleet configuration or scheduling.

## Runtime data

The service stores accounts, access grants, preferences, workspace folders,
layouts, and audit records in its dedicated `hanix_portal` PostgreSQL database.
The fleet supplies the database password through a systemd credential. The old
`/srv/hanix/apps/hanix-portal/portal.db` file is opened read-only and imported
once; it is retained as the migration source. Current cluster observations are
read by the server from etcd. RSS and calendar sources are fetched through
authenticated server endpoints that require HTTPS and reject local/private
destinations. Grafana frames require an administrator-approved origin.

## Checks

`nix flake check` builds the browser bundle and Bun server bundle and evaluates
the NixOS module. `bun test` exercises a PostgreSQL-backed test database; set
`HANIX_PORTAL_TEST_ADMIN_URL` to a disposable PostgreSQL administrative URL.
Tests create and drop uniquely named databases and do not connect to production.

The package expects `HANIX_PORTAL_DATABASE_URL` only for local development. In
the fleet, the module reads the database password from a protected systemd
credential and builds the connection string in the Portal process.
