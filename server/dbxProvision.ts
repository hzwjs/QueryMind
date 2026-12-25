export type DbxConnectionInput = {
  name: string;
  host: string;
  port: number;
  username: string;
  password: string;
  database: string;
  ssl?: boolean;
};

export function buildDbxConnectionRequest(input: DbxConnectionInput): Record<string, unknown> {
  if (!input.name.trim()) throw new Error("DBX connection name is required");
  if (!input.host.trim()) throw new Error("DBX connection host is required");
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) throw new Error("DBX connection port is invalid");
  if (!input.username.trim()) throw new Error("DBX connection username is required");
  if (!input.password) throw new Error("DBX connection password is required");
  if (!input.database.trim()) throw new Error("DBX connection database is required");
  return {
    name: input.name,
    db_type: "mysql",
    host: input.host,
    port: input.port,
    username: input.username,
    password: input.password,
    database: input.database,
    ssl: input.ssl ?? false,
  };
}
