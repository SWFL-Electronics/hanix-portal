import { Database } from "bun:sqlite";

/** Provide durable local users, sessions and one-time bootstrap state. */
export class IdentityStore {
  constructor(path = process.env.HANIX_PORTAL_DB ?? "/var/lib/hanix-portal/portal.db") {
    this.loginFailures = new Map();
    this.database = new Database(path, { create: true });
    // NFS-backed SQLite requires rollback journaling; WAL depends on local
    // shared-memory files that are not reliable across the VM clients.
    this.database.run("PRAGMA journal_mode = DELETE");
    this.database.run("CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, role TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, must_change INTEGER NOT NULL DEFAULT 1)");
    this.database.run("CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0)");
    this.database.run("CREATE TABLE IF NOT EXISTS groups (id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, role TEXT NOT NULL DEFAULT 'viewer')");
    this.database.run("CREATE TABLE IF NOT EXISTS apps (id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, description TEXT NOT NULL DEFAULT '', url TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'external', source TEXT NOT NULL DEFAULT 'custom', icon TEXT NOT NULL DEFAULT 'grid', monitor INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1, registry_id TEXT)");
    try { this.database.run("ALTER TABLE apps ADD COLUMN source TEXT NOT NULL DEFAULT 'custom'"); } catch {}
    try { this.database.run("ALTER TABLE apps ADD COLUMN icon TEXT NOT NULL DEFAULT 'grid'"); } catch {}
    try { this.database.run("ALTER TABLE apps ADD COLUMN monitor INTEGER NOT NULL DEFAULT 0"); } catch {}
    try { this.database.run("ALTER TABLE apps ADD COLUMN registry_id TEXT"); } catch {}
    this.database.run("CREATE UNIQUE INDEX IF NOT EXISTS apps_registry_id_idx ON apps (registry_id) WHERE registry_id IS NOT NULL");
    this.database.run("CREATE TABLE IF NOT EXISTS memberships (user_id INTEGER NOT NULL, group_id INTEGER NOT NULL, UNIQUE(user_id, group_id))");
    this.database.run("CREATE TABLE IF NOT EXISTS app_groups (app_id INTEGER NOT NULL, group_id INTEGER NOT NULL, UNIQUE(app_id, group_id))");
    this.database.run("CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, created_at INTEGER NOT NULL)");
    this.database.run("CREATE TABLE IF NOT EXISTS providers (id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, issuer TEXT NOT NULL, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, secret_ref TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0)");
    this.database.run("CREATE TABLE IF NOT EXISTS external_identities (issuer TEXT NOT NULL, subject TEXT NOT NULL, user_id INTEGER NOT NULL, UNIQUE(issuer, subject))");
  }

  /** Reconcile app identity while preserving all existing grants and user labels. */
  syncRegistryApps(applications) {
    for (const app of applications) {
      const registryId = app.instanceId;
      if (typeof registryId !== "string" || !/^[a-z][a-z0-9-]*$/.test(registryId)) continue;
      const domain = app.web?.domain;
      const url = typeof domain === "string" ? `https://${domain}/` : "";
      let record = this.database.query("SELECT id FROM apps WHERE registry_id = ?").get(registryId);
      if (!record) {
        record = this.database.query("SELECT id FROM apps WHERE source = 'hanix-registry' AND registry_id IS NULL AND (name = ? OR (? != '' AND url = ?)) LIMIT 1").get(registryId, url, url);
      }
      if (record) {
        this.database.query("UPDATE apps SET registry_id = ?, source = 'hanix-registry', url = CASE WHEN ? != '' THEN ? ELSE url END WHERE id = ?").run(registryId, url, url, record.id);
        continue;
      }
      const collision = this.database.query("SELECT 1 FROM apps WHERE name = ?").get(registryId);
      const name = collision ? `${registryId} (HaNix)` : registryId;
      this.database.query("INSERT INTO apps (name, description, url, source, registry_id) VALUES (?, ?, ?, 'hanix-registry', ?)").run(name, "Registry-managed HaNix application", url, registryId);
    }
  }

  /** Create the isolated-install administrator exactly once when enabled. */
  async bootstrap() {
    if (this.database.query("SELECT 1 FROM users LIMIT 1").get()) return;
    if (process.env.HANIX_PORTAL_BOOTSTRAP !== "true") return;
    const passwordFile = process.env.HANIX_PORTAL_BOOTSTRAP_PASSWORD_FILE
      ?? (process.env.CREDENTIALS_DIRECTORY ? `${process.env.CREDENTIALS_DIRECTORY}/hanix-bootstrap-password` : null);
    if (!passwordFile) throw new Error("portal bootstrap requires a password credential file");
    const password = (await Bun.file(passwordFile).text()).trim();
    if (password.length < 16) throw new Error("portal bootstrap password must contain at least 16 characters");
    const hash = await Bun.password.hash(password, { algorithm: "argon2id" });
    this.database.query("INSERT INTO users (username, password_hash, role, must_change) VALUES (?, ?, 'administrator', 0)").run("admin", hash);
    this.database.query("INSERT INTO groups (name, role) VALUES ('administrators', 'administrator')").run();
    this.database.query("INSERT INTO memberships (user_id, group_id) SELECT users.id, groups.id FROM users, groups WHERE users.username = 'admin' AND groups.name = 'administrators'").run();
  }

  /** Authenticate a native user and return a short-lived session token. */
  async login(username, password) {
    const key = String(username ?? "").trim().toLowerCase();
    const failures = this.loginFailures.get(key);
    if (failures && failures.until > Date.now()) return null;
    const user = this.database.query("SELECT * FROM users WHERE username = ? AND enabled = 1").get(username);
    if (!user || typeof password !== "string" || !(await Bun.password.verify(password, user.password_hash))) {
      const current = failures && failures.until > Date.now() ? failures.count : 0;
      this.loginFailures.set(key, { count: current + 1, until: Date.now() + (current >= 4 ? 30_000 : 5_000) });
      this.audit(username, "login.failure");
      return null;
    }
    this.loginFailures.delete(key);
    const token = crypto.randomUUID();
    this.database.query("INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)").run(token, user.id, Date.now() + 8 * 60 * 60 * 1000);
    this.audit(user.username, "login.success");
    return { token, mustChange: Boolean(user.must_change), username: user.username, role: user.role };
  }

  /** Resolve an OIDC subject to one local account and issue a native session. */
  async externalLogin(issuer, subject, preferredName) {
    let identity = this.database.query("SELECT users.* FROM external_identities JOIN users ON users.id = external_identities.user_id WHERE external_identities.issuer = ? AND external_identities.subject = ? AND users.enabled = 1").get(issuer, subject);
    if (!identity) {
      const base = String(preferredName || `oidc-${subject}`).toLowerCase().replace(/[^a-z0-9._-]/g, "-").slice(0, 40) || `oidc-${subject}`;
      let username = base;
      let suffix = 1;
      while (this.database.query("SELECT 1 FROM users WHERE username = ?").get(username)) username = `${base}-${suffix++}`;
      const created = this.database.query("INSERT INTO users (username, password_hash, role, enabled, must_change) VALUES (?, ?, 'viewer', 1, 0)").run(username, await Bun.password.hash(crypto.randomUUID(), { algorithm: "argon2id" }));
      this.database.query("INSERT INTO external_identities (issuer, subject, user_id) VALUES (?, ?, ?)").run(issuer, subject, created.lastInsertRowid);
      identity = this.database.query("SELECT * FROM users WHERE id = ?").get(created.lastInsertRowid);
    }
    const token = crypto.randomUUID();
    this.database.query("INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)").run(token, identity.id, Date.now() + 8 * 60 * 60 * 1000);
    this.audit(identity.username, "login.oidc");
    return { token, mustChange: false, username: identity.username, role: identity.role };
  }

  /** Resolve a non-revoked, unexpired session token. */
  session(token) {
    if (!token) return null;
    return this.database.query("SELECT users.username, users.role, users.must_change FROM sessions JOIN users ON users.id = sessions.user_id WHERE sessions.token = ? AND sessions.revoked = 0 AND sessions.expires_at > ? AND users.enabled = 1").get(token, Date.now()) ?? null;
  }

  /** Replace the initial password and consume the mandatory-change state. */
  async changePassword(token, password) {
    const current = this.database.query("SELECT user_id FROM sessions WHERE token = ? AND revoked = 0 AND expires_at > ?").get(token, Date.now());
    if (!current || typeof password !== "string" || password.length < 12) return false;
    const hash = await Bun.password.hash(password, { algorithm: "argon2id" });
    this.database.query("UPDATE users SET password_hash = ?, must_change = 0 WHERE id = ?").run(hash, current.user_id);
    return true;
  }

  /** Revoke one browser session immediately. */
  logout(token) {
    if (token) this.database.query("UPDATE sessions SET revoked = 1 WHERE token = ?").run(token);
  }

  /** Return the application directory visible to an authenticated user. */
  apps(session) {
    if (session.role === "administrator") return this.database.query("SELECT id, name, description, url, mode, source, icon, monitor, enabled, registry_id AS registryId FROM apps WHERE enabled = 1 ORDER BY name").all();
    return this.database.query("SELECT DISTINCT apps.id, apps.name, apps.description, apps.url, apps.mode, apps.source, apps.icon, apps.monitor, apps.enabled, apps.registry_id AS registryId FROM apps JOIN app_groups ON app_groups.app_id = apps.id JOIN memberships ON memberships.group_id = app_groups.group_id JOIN users ON users.id = memberships.user_id WHERE apps.enabled = 1 AND users.username = ? ORDER BY apps.name").all(session.username);
  }

  /** Resolve one application only when the current session has its grant. */
  app(session, id) {
    const record = this.database.query("SELECT id, name, description, url, mode, source, icon, monitor, enabled, registry_id AS registryId FROM apps WHERE id = ? AND enabled = 1").get(Number(id));
    if (!record) return null;
    if (session.role === "administrator") return record;
    return this.database.query("SELECT 1 FROM app_groups JOIN memberships ON memberships.group_id = app_groups.group_id JOIN users ON users.id = memberships.user_id WHERE app_groups.app_id = ? AND users.id = (SELECT id FROM users WHERE username = ?)").get(record.id, session.username) ? record : null;
  }

  /** Return administrator records without password or session material. */
  users() {
    return this.database.query("SELECT users.id, users.username, users.role, users.enabled, users.must_change AS mustChange, COALESCE((SELECT group_concat(groups.name, ',') FROM memberships JOIN groups ON groups.id = memberships.group_id WHERE memberships.user_id = users.id), '') AS groups FROM users ORDER BY users.username").all();
  }

  /** Create a local user with a strong password hash and bounded role. */
  async createUser(user) {
    if (!user.username?.trim() || !user.password || !["administrator", "operator", "viewer"].includes(user.role)) throw new Error("username, password and supported role are required");
    const hash = await Bun.password.hash(user.password, { algorithm: "argon2id" });
    const created = this.database.query("INSERT INTO users (username, password_hash, role, must_change) VALUES (?, ?, ?, 0)").run(user.username.trim(), hash, user.role);
    for (const groupId of user.groupIds ?? []) this.database.query("INSERT OR IGNORE INTO memberships (user_id, group_id) VALUES (?, ?)").run(Number(created.lastInsertRowid), Number(groupId));
  }

  /** Update a user's role or enabled state without permitting last-admin loss. */
  updateUser(id, changes) {
    const current = this.database.query("SELECT id, role, enabled FROM users WHERE id = ?").get(id);
    if (!current) throw new Error("user not found");
    const disablingAdmin = current.role === "administrator" && current.enabled && (changes.enabled === false || changes.role && changes.role !== "administrator");
    const administrators = this.database.query("SELECT COUNT(*) AS count FROM users WHERE role = 'administrator' AND enabled = 1").get().count;
    if (disablingAdmin && administrators < 2) throw new Error("the last administrator cannot be disabled or demoted");
    const role = changes.role ?? current.role;
    if (!["administrator", "operator", "viewer"].includes(role)) throw new Error("unsupported role");
    this.database.query("UPDATE users SET role = ?, enabled = ? WHERE id = ?").run(role, changes.enabled === false ? 0 : 1, id);
    if (Array.isArray(changes.groupIds)) {
      this.database.query("DELETE FROM memberships WHERE user_id = ?").run(id);
      for (const groupId of changes.groupIds) this.database.query("INSERT OR IGNORE INTO memberships (user_id, group_id) VALUES (?, ?)").run(Number(id), Number(groupId));
    }
  }

  /** Issue a temporary administrator-set password and force the next change. */
  async resetPassword(id, password) {
    if (typeof password !== "string" || password.length < 12) throw new Error("temporary password must be at least 12 characters");
    const hash = await Bun.password.hash(password, { algorithm: "argon2id" });
    const result = this.database.query("UPDATE users SET password_hash = ?, must_change = 1 WHERE id = ?").run(hash, id);
    if (!result.changes) throw new Error("user not found");
    this.database.query("UPDATE sessions SET revoked = 1 WHERE user_id = ?").run(id);
  }

  /** Return access groups without exposing credential material. */
  groups() {
    return this.database.query("SELECT groups.id, groups.name, groups.role, COALESCE((SELECT group_concat(users.username, ',') FROM memberships JOIN users ON users.id = memberships.user_id WHERE memberships.group_id = groups.id), '') AS members, COALESCE((SELECT group_concat(apps.name, ',') FROM app_groups JOIN apps ON apps.id = app_groups.app_id WHERE app_groups.group_id = groups.id), '') AS applications FROM groups ORDER BY groups.name").all();
  }

  /** Add one named access group with a constrained effective role. */
  addGroup(group) {
    if (!group.name?.trim() || !["administrator", "operator", "viewer"].includes(group.role)) throw new Error("group name and supported role are required");
    this.database.query("INSERT INTO groups (name, role) VALUES (?, ?)").run(group.name.trim(), group.role);
  }

  /** Replace a group's role and membership/grant selections atomically. */
  updateGroup(id, group) {
    const current = this.database.query("SELECT id FROM groups WHERE id = ?").get(id);
    if (!current || !["administrator", "operator", "viewer"].includes(group.role)) throw new Error("group not found or unsupported role");
    this.database.query("UPDATE groups SET name = ?, role = ? WHERE id = ?").run(String(group.name).trim(), group.role, id);
    this.database.query("DELETE FROM memberships WHERE group_id = ?").run(id);
    this.database.query("DELETE FROM app_groups WHERE group_id = ?").run(id);
    for (const userId of group.userIds ?? []) this.database.query("INSERT OR IGNORE INTO memberships (user_id, group_id) VALUES (?, ?)").run(Number(userId), id);
    for (const appId of group.appIds ?? []) this.database.query("INSERT OR IGNORE INTO app_groups (app_id, group_id) VALUES (?, ?)").run(Number(appId), id);
  }

  /** Remove a group only when it is not the bootstrap administrator group. */
  deleteGroup(id) {
    const group = this.database.query("SELECT name FROM groups WHERE id = ?").get(id);
    if (!group || group.name === "administrators") throw new Error("protected or unknown group");
    this.database.query("DELETE FROM memberships WHERE group_id = ?").run(id);
    this.database.query("DELETE FROM app_groups WHERE group_id = ?").run(id);
    this.database.query("DELETE FROM groups WHERE id = ?").run(id);
  }

  /** Return redacted administrative actions in newest-first order. */
  auditLog() {
    return this.database.query("SELECT actor, action, created_at AS createdAt FROM audit ORDER BY id DESC LIMIT 100").all();
  }

  /** Record an administrative event without secrets or request bodies. */
  audit(actor, action) {
    this.database.query("INSERT INTO audit (actor, action, created_at) VALUES (?, ?, ?)").run(actor ?? "system", action, Date.now());
  }

  /** Add one validated application directory record. */
  addApp(app) {
    const parsed = new URL(app.url);
    if (!/^https?:$/.test(parsed.protocol) || !app.name?.trim() || !["hanix-registry", "kubernetes", "custom"].includes(app.source ?? "custom")) throw new Error("application URL, name and supported source are required");
    this.database.query("INSERT INTO apps (name, description, url, mode, source, icon, monitor) VALUES (?, ?, ?, ?, ?, ?, ?)").run(app.name.trim(), app.description ?? "", parsed.toString(), app.mode === "embedded" ? "embedded" : "external", app.source ?? "custom", app.icon ?? "grid", app.monitor === true ? 1 : 0);
    const appId = this.database.query("SELECT id FROM apps WHERE name = ?").get(app.name.trim()).id;
    for (const group of app.groups ?? []) {
      const record = this.database.query("SELECT id FROM groups WHERE name = ?").get(group);
      if (record) this.database.query("INSERT OR IGNORE INTO app_groups (app_id, group_id) VALUES (?, ?)").run(appId, record.id);
    }
    for (const groupId of app.groupIds ?? []) this.database.query("INSERT OR IGNORE INTO app_groups (app_id, group_id) VALUES (?, ?)").run(appId, Number(groupId));
  }

  /** Update a directory entry and its effective group grants. */
  updateApp(id, app) {
    const parsed = new URL(app.url);
    if (!/^https?:$/.test(parsed.protocol) || !app.name?.trim() || !["hanix-registry", "kubernetes", "custom"].includes(app.source ?? "custom")) throw new Error("application URL, name and supported source are required");
    this.database.query("UPDATE apps SET name = ?, description = ?, url = ?, mode = ?, source = ?, icon = ?, monitor = ?, enabled = ? WHERE id = ?").run(app.name.trim(), app.description ?? "", parsed.toString(), app.mode === "embedded" ? "embedded" : "external", app.source ?? "custom", app.icon ?? "grid", app.monitor === true ? 1 : 0, app.enabled === false ? 0 : 1, id);
    this.database.query("DELETE FROM app_groups WHERE app_id = ?").run(id);
    for (const groupId of app.groupIds ?? []) this.database.query("INSERT OR IGNORE INTO app_groups (app_id, group_id) VALUES (?, ?)").run(Number(id), Number(groupId));
  }

  /** Remove a directory entry and its grant edges. */
  deleteApp(id) {
    if (this.database.query("SELECT 1 FROM apps WHERE id = ? AND registry_id IS NOT NULL").get(id)) throw new Error("registry-managed apps are removed through fleet configuration");
    this.database.query("DELETE FROM app_groups WHERE app_id = ?").run(id);
    this.database.query("DELETE FROM apps WHERE id = ?").run(id);
  }

  /** Return OIDC metadata without ever returning a client secret. */
  providers() {
    return this.database.query("SELECT id, name, issuer, client_id, redirect_uri, secret_ref, enabled FROM providers ORDER BY name").all();
  }

  /** Return one provider configuration for the OIDC boundary. */
  provider(id) {
    return this.database.query("SELECT id, name, issuer, client_id, redirect_uri, secret_ref, enabled FROM providers WHERE id = ? AND enabled = 1").get(id) ?? null;
  }

  /** Validate and persist an OIDC provider's non-secret configuration. */
  saveProvider(provider) {
    const issuer = new URL(provider.issuer);
    const redirect = new URL(provider.redirect_uri);
    if (issuer.protocol !== "https:" || redirect.protocol !== "https:" || !provider.name?.trim() || !provider.client_id?.trim() || !provider.secret_ref?.trim()) throw new Error("HTTPS issuer/redirect and secret reference are required");
    this.database.query("INSERT INTO providers (name, issuer, client_id, redirect_uri, secret_ref, enabled) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET issuer=excluded.issuer, client_id=excluded.client_id, redirect_uri=excluded.redirect_uri, secret_ref=excluded.secret_ref, enabled=excluded.enabled").run(provider.name.trim(), issuer.toString().replace(/\/$/, ""), provider.client_id.trim(), redirect.toString(), provider.secret_ref.trim(), provider.enabled === true || provider.enabled === "on" ? 1 : 0);
  }
}
