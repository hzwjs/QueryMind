# QueryMind server deployment

This deployment runs QueryMind with a server-owned DBX MCP child process over stdio. It does not use DBX Desktop, macOS Keychain, a user home directory, or a copied local DBX database.

## Provisioning boundary

Create the DBX connection with the headless provisioning interface supported by the pinned `dbx-mcp` release. QueryMind includes `npm run provision:dbx` for this step. The provisioning target is the production MySQL endpoint supplied outside this repository. Store the connection profile in `DBX_DATA_DIR` and encrypt its password with the key in `DBX_SECRET_KEY_FILE`.

The provisioning command reads the database password from `DBX_PROVISION_PASSWORD_FILE`, checks its private permissions, calls the DBX `dbx_add_connection` tool, and verifies the database catalog. It prints only the generated connection ID and verification status.

Use a server secret path for the provisioning password.

```sh
DBX_MCP_COMMAND=/opt/querymind/dbx/bin/dbx-mcp \
DBX_MCP_ARGS='["--transport","stdio"]' \
DBX_DATA_DIR=/var/lib/querymind/dbx \
DBX_SECRET_KEY_FILE=/run/secrets/querymind-dbx-secret-key \
DBX_PROVISION_PASSWORD_FILE=/run/secrets/querymind-db-password \
DBX_PROVISION_NAME=replace-with-connection-name \
DBX_PROVISION_HOST=replace-with-database-host \
DBX_PROVISION_PORT=replace-with-database-port \
DBX_PROVISION_USERNAME=replace-with-database-user \
DBX_PROVISION_DATABASE=replace-with-database-name \
npm run provision:dbx
```

Do not edit `dbx.db` with SQLite and do not copy a desktop DBX profile. The deployment must fail when the pinned DBX release lacks a supported headless provisioning interface.

The DBX connection must have a read-only database account, a fixed connection ID, and a database allowlist. Put every approved business database in `DBX_DATABASES` and keep `DBX_DATABASE` as one member of that list for unqualified SQL. The QueryMind service receives the connection ID and database names, never the database password.

For one database, QueryMind passes the database as the DBX child scope. For multiple databases, QueryMind omits the singular DBX scope because the stdio DBX interface has no multi-database scope variable. QueryMind filters the DBX catalog and rejects schema or SQL requests outside `DBX_DATABASES`. The read-only MySQL grants remain the hard source boundary.

## Secret injection

Use systemd credentials or a server secret manager for the DBX secret key. The example unit maps the credential to a private runtime path through `DBX_SECRET_KEY_FILE`. The database password is consumed during DBX connection provisioning and remains in the encrypted DBX profile.

The service account owns `/var/lib/querymind/dbx` with mode `0700`. The secret file uses mode `0400`. QueryMind validates both paths before it starts a DBX child.

## Start and restart

1. Install the pinned `dbx-mcp` binary at `/opt/querymind/dbx/bin/dbx-mcp`.
2. Provision the DBX data directory and connection profile.
3. Install `querymind.service.example` as the server unit after replacing placeholders.
4. Install `querymind.env.example` as a server-managed environment file.
5. Run `systemctl daemon-reload` and `systemctl enable --now querymind`.
6. Use `systemctl restart querymind` for application restarts. QueryMind starts the DBX MCP child through stdio.

The provisioning environment uses `DBX_MCP_ALLOW_WRITES=1` for the one-time connection creation process. The QueryMind service unit does not set this variable.

## Verification

Run the repository script from the deployed application directory with the same service environment.

```sh
npm run verify:dbx
```

The script checks the DBX database catalog and table catalog and prints database names, completeness flags, and a table count. It does not print connection details, credentials, or business rows.

The release gate also checks the following.

- DBX tools include `dbx_list_databases`, `dbx_list_tables`, `dbx_get_schema_context`, and `dbx_execute_query`.
- Every configured database is present in the filtered catalog.
- Schema discovery returns a complete or explicitly partial result.
- A read-only `SELECT 1` smoke query passes through the QueryMind DBX tool path.
- DBX write and DDL capabilities are unavailable.
- The process tree contains the server DBX binary and no DBX Desktop process.
- Process arguments, logs, and repository files contain no database password.
