import postgres from "postgres";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";

const roles = ["administrator", "operator", "viewer"];
const widgetTypes = ["clock", "rss", "notifications", "calendar", "grafana"];

/** Own Portal identity, access, and personal workspace data in PostgreSQL. */
export class PortalStore {
  constructor(databaseUrl, legacyPath = "/srv/hanix/apps/hanix-portal/portal.db") {
    this.database = postgres(databaseUrl, { max: 10, idle_timeout: 20, connect_timeout: 5, onnotice: () => {} });
    this.legacyPath = legacyPath;
    this.loginFailures = new Map();
  }

  /** Create the versioned Portal schema and import any existing SQLite data. */
  async initialize() {
    await this.database`
      CREATE TABLE IF NOT EXISTS portal_migrations (
        name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
      )`;
    await this.database`
      CREATE TABLE IF NOT EXISTS users (
        id bigserial PRIMARY KEY, username text UNIQUE NOT NULL, password_hash text NOT NULL,
        role text NOT NULL CHECK (role IN ('administrator','operator','viewer')),
        enabled boolean NOT NULL DEFAULT true, must_change boolean NOT NULL DEFAULT true
      )`;
    await this.database`CREATE TABLE IF NOT EXISTS sessions (
      token text PRIMARY KEY, user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at bigint NOT NULL, revoked boolean NOT NULL DEFAULT false
    )`;
    await this.database`CREATE TABLE IF NOT EXISTS groups (
      id bigserial PRIMARY KEY, name text UNIQUE NOT NULL,
      role text NOT NULL DEFAULT 'viewer' CHECK (role IN ('administrator','operator','viewer'))
    )`;
    await this.database`CREATE TABLE IF NOT EXISTS apps (
      id bigserial PRIMARY KEY, name text UNIQUE NOT NULL, description text NOT NULL DEFAULT '',
      url text NOT NULL, mode text NOT NULL DEFAULT 'external', source text NOT NULL DEFAULT 'custom',
      icon text NOT NULL DEFAULT 'grid', monitor boolean NOT NULL DEFAULT false,
      enabled boolean NOT NULL DEFAULT true, registry_id text UNIQUE
    )`;
    await this.database`CREATE TABLE IF NOT EXISTS memberships (
      user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      group_id bigint NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      UNIQUE(user_id, group_id)
    )`;
    await this.database`CREATE TABLE IF NOT EXISTS app_groups (
      app_id bigint NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
      group_id bigint NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      UNIQUE(app_id, group_id)
    )`;
    await this.database`CREATE TABLE IF NOT EXISTS audit (
      id bigserial PRIMARY KEY, actor text NOT NULL, action text NOT NULL,
      created_at bigint NOT NULL
    )`;
    await this.database`CREATE TABLE IF NOT EXISTS providers (
      id bigserial PRIMARY KEY, name text UNIQUE NOT NULL, issuer text NOT NULL,
      client_id text NOT NULL, redirect_uri text NOT NULL, secret_ref text NOT NULL,
      enabled boolean NOT NULL DEFAULT false
    )`;
    await this.database`CREATE TABLE IF NOT EXISTS oidc_transactions (
      state_hash text PRIMARY KEY, provider_id bigint NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
      verifier text NOT NULL, nonce text NOT NULL, expires_at bigint NOT NULL
    )`;
    await this.database`CREATE INDEX IF NOT EXISTS oidc_transactions_expiry_idx ON oidc_transactions (expires_at)`;
    await this.database`CREATE TABLE IF NOT EXISTS external_identities (
      issuer text NOT NULL, subject text NOT NULL,
      user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      UNIQUE(issuer, subject)
    )`;
    await this.database`CREATE TABLE IF NOT EXISTS user_preferences (
      user_id bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      preferences jsonb NOT NULL DEFAULT '{}'::jsonb, updated_at timestamptz NOT NULL DEFAULT now()
    )`;
    await this.database`CREATE TABLE IF NOT EXISTS workspace_groups (
      id bigserial PRIMARY KEY, user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      parent_id bigint REFERENCES workspace_groups(id) ON DELETE CASCADE,
      name text NOT NULL, sort_order integer NOT NULL DEFAULT 0,
      UNIQUE(user_id, parent_id, name)
    )`;
    await this.database`CREATE TABLE IF NOT EXISTS workspaces (
      id bigserial PRIMARY KEY, user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      group_id bigint REFERENCES workspace_groups(id) ON DELETE SET NULL,
      name text NOT NULL, sort_order integer NOT NULL DEFAULT 0,
      layout jsonb NOT NULL DEFAULT '[]'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(user_id, name)
    )`;
    await this.importLegacy();
  }

  /** Import old records once while leaving their SQLite source untouched. */
  async importLegacy() {
    if (!existsSync(this.legacyPath)) return;
    const already = await this.database`SELECT 1 FROM portal_migrations WHERE name = 'sqlite-import-v1'`;
    if (already.length) return;
    const legacy = new Database(this.legacyPath, { readonly: true, create: false });
    try {
      const tables = new Set(legacy.query("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((item) => item.name));
      const rows = (table) => tables.has(table) ? legacy.query(`SELECT * FROM ${table}`).all() : [];
      await this.database.begin(async (tx) => {
        for (const row of rows("users")) await tx`INSERT INTO users (id, username, password_hash, role, enabled, must_change) VALUES (${row.id}, ${row.username}, ${row.password_hash}, ${row.role}, ${Boolean(row.enabled)}, ${Boolean(row.must_change)}) ON CONFLICT (id) DO NOTHING`;
        for (const row of rows("groups")) await tx`INSERT INTO groups (id, name, role) VALUES (${row.id}, ${row.name}, ${row.role ?? "viewer"}) ON CONFLICT (id) DO NOTHING`;
        for (const row of rows("apps")) await tx`INSERT INTO apps (id, name, description, url, mode, source, icon, monitor, enabled, registry_id) VALUES (${row.id}, ${row.name}, ${row.description ?? ""}, ${row.url}, ${row.mode ?? "external"}, ${row.source ?? "custom"}, ${row.icon ?? "grid"}, ${Boolean(row.monitor)}, ${row.enabled !== 0}, ${row.registry_id ?? null}) ON CONFLICT (id) DO NOTHING`;
        for (const row of rows("memberships")) await tx`INSERT INTO memberships (user_id, group_id) VALUES (${row.user_id}, ${row.group_id}) ON CONFLICT DO NOTHING`;
        for (const row of rows("app_groups")) await tx`INSERT INTO app_groups (app_id, group_id) VALUES (${row.app_id}, ${row.group_id}) ON CONFLICT DO NOTHING`;
        for (const row of rows("sessions")) await tx`INSERT INTO sessions (token, user_id, expires_at, revoked) VALUES (${row.token}, ${row.user_id}, ${row.expires_at}, ${Boolean(row.revoked)}) ON CONFLICT (token) DO NOTHING`;
        for (const row of rows("audit")) await tx`INSERT INTO audit (id, actor, action, created_at) VALUES (${row.id}, ${row.actor}, ${row.action}, ${row.created_at}) ON CONFLICT (id) DO NOTHING`;
        for (const row of rows("providers")) await tx`INSERT INTO providers (id, name, issuer, client_id, redirect_uri, secret_ref, enabled) VALUES (${row.id}, ${row.name}, ${row.issuer}, ${row.client_id}, ${row.redirect_uri}, ${row.secret_ref}, ${Boolean(row.enabled)}) ON CONFLICT (id) DO NOTHING`;
        for (const row of rows("external_identities")) await tx`INSERT INTO external_identities (issuer, subject, user_id) VALUES (${row.issuer}, ${row.subject}, ${row.user_id}) ON CONFLICT (issuer, subject) DO NOTHING`;
        for (const table of ["users", "groups", "apps", "audit", "providers"]) {
          await tx.unsafe(`SELECT setval(pg_get_serial_sequence('${table}', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM ${table}), 1), 1), EXISTS (SELECT 1 FROM ${table}))`);
        }
        await tx`INSERT INTO portal_migrations (name) VALUES ('sqlite-import-v1')`;
      });
    } finally {
      legacy.close();
    }
  }

  /** Create the initial administrator only when the protected bootstrap is enabled. */
  async bootstrap() {
    const [existing] = await this.database`SELECT 1 FROM users LIMIT 1`;
    if (existing || process.env.HANIX_PORTAL_BOOTSTRAP !== "true") return;
    const passwordFile = process.env.HANIX_PORTAL_BOOTSTRAP_PASSWORD_FILE
      ?? (process.env.CREDENTIALS_DIRECTORY ? `${process.env.CREDENTIALS_DIRECTORY}/hanix-bootstrap-password` : null);
    if (!passwordFile) throw new Error("portal bootstrap requires a password credential file");
    const password = (await Bun.file(passwordFile).text()).trim();
    if (password.length < 16) throw new Error("portal bootstrap password must contain at least 16 characters");
    const hash = await Bun.password.hash(password, { algorithm: "argon2id" });
    await this.database.begin(async (tx) => {
      const [user] = await tx`INSERT INTO users (username, password_hash, role, must_change) VALUES ('admin', ${hash}, 'administrator', false) RETURNING id`;
      const [group] = await tx`INSERT INTO groups (name, role) VALUES ('administrators', 'administrator') ON CONFLICT (name) DO UPDATE SET role = EXCLUDED.role RETURNING id`;
      await tx`INSERT INTO memberships (user_id, group_id) VALUES (${user.id}, ${group.id}) ON CONFLICT DO NOTHING`;
    });
  }

  /** Authenticate a native account with bounded per-user retry delay. */
  async login(username, password) {
    const key = String(username ?? "").trim().toLowerCase();
    const failures = this.loginFailures.get(key);
    if (failures && failures.until > Date.now()) return null;
    const [user] = await this.database`SELECT * FROM users WHERE username = ${username} AND enabled`;
    if (!user || typeof password !== "string" || !(await Bun.password.verify(password, user.password_hash))) {
      const current = failures && failures.until > Date.now() ? failures.count : 0;
      this.loginFailures.set(key, { count: current + 1, until: Date.now() + (current >= 4 ? 30_000 : 5_000) });
      await this.audit(username, "login.failure");
      return null;
    }
    this.loginFailures.delete(key);
    const token = crypto.randomUUID();
    await this.database`INSERT INTO sessions (token, user_id, expires_at) VALUES (${token}, ${user.id}, ${Date.now() + 8 * 60 * 60 * 1000})`;
    await this.audit(user.username, "login.success");
    return { token, mustChange: user.must_change, username: user.username, role: user.role };
  }

  /** Resolve an OIDC subject and issue a native Portal session. */
  async externalLogin(issuer, subject, preferredName) {
    let [identity] = await this.database`SELECT users.* FROM external_identities JOIN users ON users.id = external_identities.user_id WHERE external_identities.issuer = ${issuer} AND external_identities.subject = ${subject} AND users.enabled`;
    if (!identity) {
      const base = String(preferredName || `oidc-${subject}`).toLowerCase().replace(/[^a-z0-9._-]/g, "-").slice(0, 40) || `oidc-${subject}`;
      let username = base;
      for (let suffix = 1; (await this.database`SELECT 1 FROM users WHERE username = ${username}`).length; suffix++) username = `${base}-${suffix}`;
      const hash = await Bun.password.hash(crypto.randomUUID(), { algorithm: "argon2id" });
      [identity] = await this.database.begin(async (tx) => {
        const [user] = await tx`INSERT INTO users (username, password_hash, role, enabled, must_change) VALUES (${username}, ${hash}, 'viewer', true, false) RETURNING *`;
        await tx`INSERT INTO external_identities (issuer, subject, user_id) VALUES (${issuer}, ${subject}, ${user.id})`;
        return [user];
      });
    }
    const token = crypto.randomUUID();
    await this.database`INSERT INTO sessions (token, user_id, expires_at) VALUES (${token}, ${identity.id}, ${Date.now() + 8 * 60 * 60 * 1000})`;
    await this.audit(identity.username, "login.oidc");
    return { token, mustChange: false, username: identity.username, role: identity.role };
  }

  /** Resolve one active session token. */
  async session(token) {
    if (!token) return null;
    const [row] = await this.database`SELECT users.id, users.username, users.role, users.must_change FROM sessions JOIN users ON users.id = sessions.user_id WHERE sessions.token = ${token} AND NOT sessions.revoked AND sessions.expires_at > ${Date.now()} AND users.enabled`;
    return row ?? null;
  }

  /** Replace a password and clear the initial-change requirement. */
  async changePassword(token, password) {
    const [current] = await this.database`SELECT user_id FROM sessions WHERE token = ${token} AND NOT revoked AND expires_at > ${Date.now()}`;
    if (!current || typeof password !== "string" || password.length < 12) return false;
    const hash = await Bun.password.hash(password, { algorithm: "argon2id" });
    await this.database`UPDATE users SET password_hash = ${hash}, must_change = false WHERE id = ${current.user_id}`;
    return true;
  }

  /** Revoke a browser session immediately. */
  async logout(token) { if (token) await this.database`UPDATE sessions SET revoked = true WHERE token = ${token}`; }

  /** Reconcile registry applications without changing existing access grants. */
  async syncRegistryApps(applications) {
    for (const app of applications) {
      const registryId = app.instanceId;
      if (typeof registryId !== "string" || !/^[a-z][a-z0-9-]*$/.test(registryId)) continue;
      const domain = app.web?.domain;
      const url = typeof domain === "string" ? `https://${domain}/` : "";
      const [record] = await this.database`SELECT id FROM apps WHERE registry_id = ${registryId}`;
      if (record) {
        if (url) await this.database`UPDATE apps SET source = 'hanix-registry', url = ${url} WHERE id = ${record.id}`;
        continue;
      }
      const [legacy] = await this.database`SELECT id FROM apps WHERE source = 'hanix-registry' AND registry_id IS NULL AND (name = ${registryId} OR (${url} != '' AND url = ${url})) LIMIT 1`;
      if (legacy) {
        await this.database`UPDATE apps SET registry_id = ${registryId}, source = 'hanix-registry', url = CASE WHEN ${url} != '' THEN ${url} ELSE url END WHERE id = ${legacy.id}`;
        continue;
      }
      const [collision] = await this.database`SELECT 1 FROM apps WHERE name = ${registryId}`;
      await this.database`INSERT INTO apps (name, description, url, source, registry_id) VALUES (${collision ? `${registryId} (HaNix)` : registryId}, 'Registry-managed HaNix application', ${url}, 'hanix-registry', ${registryId}) ON CONFLICT (registry_id) DO NOTHING`;
    }
  }

  /** Return the enabled application directory allowed by the user's grants. */
  async apps(session) {
    if (session.role === "administrator") return this.database`SELECT id, name, description, url, mode, source, icon, monitor, enabled, registry_id AS "registryId" FROM apps WHERE enabled ORDER BY name`;
    return this.database`SELECT DISTINCT apps.id, apps.name, apps.description, apps.url, apps.mode, apps.source, apps.icon, apps.monitor, apps.enabled, apps.registry_id AS "registryId" FROM apps JOIN app_groups ON app_groups.app_id = apps.id JOIN memberships ON memberships.group_id = app_groups.group_id JOIN users ON users.id = memberships.user_id WHERE apps.enabled AND users.username = ${session.username} ORDER BY apps.name`;
  }

  /** Resolve one enabled app only when the user has an effective grant. */
  async app(session, id) {
    const [record] = await this.database`SELECT id, name, description, url, mode, source, icon, monitor, enabled, registry_id AS "registryId" FROM apps WHERE id = ${Number(id)} AND enabled`;
    if (!record) return null;
    if (session.role === "administrator") return record;
    const [grant] = await this.database`SELECT 1 FROM app_groups JOIN memberships ON memberships.group_id = app_groups.group_id JOIN users ON users.id = memberships.user_id WHERE app_groups.app_id = ${record.id} AND users.id = ${session.id}`;
    return grant ? record : null;
  }

  /** Return redacted user administration rows. */
  async users() {
    return this.database`SELECT users.id, users.username, users.role, users.enabled, users.must_change AS "mustChange", COALESCE((SELECT string_agg(groups.name, ',') FROM memberships JOIN groups ON groups.id = memberships.group_id WHERE memberships.user_id = users.id), '') AS groups FROM users ORDER BY users.username`;
  }

  /** Create one native account and optional group memberships. */
  async createUser(user) {
    if (!user.username?.trim() || !user.password || !roles.includes(user.role)) throw new Error("username, password and supported role are required");
    const hash = await Bun.password.hash(user.password, { algorithm: "argon2id" });
    await this.database.begin(async (tx) => {
      const [created] = await tx`INSERT INTO users (username, password_hash, role, must_change) VALUES (${user.username.trim()}, ${hash}, ${user.role}, false) RETURNING id`;
      for (const groupId of user.groupIds ?? []) await tx`INSERT INTO memberships (user_id, group_id) VALUES (${created.id}, ${Number(groupId)}) ON CONFLICT DO NOTHING`;
    });
  }

  /** Update role, enabled state, and optional memberships with last-admin protection. */
  async updateUser(id, changes) {
    const [current] = await this.database`SELECT id, role, enabled FROM users WHERE id = ${id}`;
    if (!current) throw new Error("user not found");
    const disablingAdmin = current.role === "administrator" && current.enabled && (changes.enabled === false || (changes.role && changes.role !== "administrator"));
    const [{ count }] = await this.database`SELECT count(*)::integer AS count FROM users WHERE role = 'administrator' AND enabled`;
    if (disablingAdmin && count < 2) throw new Error("the last administrator cannot be disabled or demoted");
    const role = changes.role ?? current.role;
    if (!roles.includes(role)) throw new Error("unsupported role");
    await this.database.begin(async (tx) => {
      await tx`UPDATE users SET role = ${role}, enabled = ${changes.enabled !== false} WHERE id = ${id}`;
      if (Array.isArray(changes.groupIds)) {
        await tx`DELETE FROM memberships WHERE user_id = ${id}`;
        for (const groupId of changes.groupIds) await tx`INSERT INTO memberships (user_id, group_id) VALUES (${id}, ${Number(groupId)}) ON CONFLICT DO NOTHING`;
      }
    });
  }

  /** Set a temporary password and revoke all sessions for that account. */
  async resetPassword(id, password) {
    if (typeof password !== "string" || password.length < 12) throw new Error("temporary password must be at least 12 characters");
    const hash = await Bun.password.hash(password, { algorithm: "argon2id" });
    const updated = await this.database`UPDATE users SET password_hash = ${hash}, must_change = true WHERE id = ${id} RETURNING id`;
    if (!updated.length) throw new Error("user not found");
    await this.database`UPDATE sessions SET revoked = true WHERE user_id = ${id}`;
  }

  /** Return access groups and their member/app labels. */
  async groups() {
    return this.database`SELECT groups.id, groups.name, groups.role, COALESCE((SELECT string_agg(users.username, ',') FROM memberships JOIN users ON users.id = memberships.user_id WHERE memberships.group_id = groups.id), '') AS members, COALESCE((SELECT string_agg(apps.name, ',') FROM app_groups JOIN apps ON apps.id = app_groups.app_id WHERE app_groups.group_id = groups.id), '') AS applications FROM groups ORDER BY groups.name`;
  }

  /** Add one access group. */
  async addGroup(group) {
    if (!group.name?.trim() || !roles.includes(group.role)) throw new Error("group name and supported role are required");
    await this.database`INSERT INTO groups (name, role) VALUES (${group.name.trim()}, ${group.role})`;
  }

  /** Replace a group's role, membership, and application grants atomically. */
  async updateGroup(id, group) {
    if (!roles.includes(group.role) || !group.name?.trim()) throw new Error("group name and supported role are required");
    const result = await this.database.begin(async (tx) => {
      const changed = await tx`UPDATE groups SET name = ${group.name.trim()}, role = ${group.role} WHERE id = ${id} RETURNING id`;
      if (!changed.length) throw new Error("group not found");
      await tx`DELETE FROM memberships WHERE group_id = ${id}`;
      await tx`DELETE FROM app_groups WHERE group_id = ${id}`;
      for (const userId of group.userIds ?? []) await tx`INSERT INTO memberships (user_id, group_id) VALUES (${Number(userId)}, ${id}) ON CONFLICT DO NOTHING`;
      for (const appId of group.appIds ?? []) await tx`INSERT INTO app_groups (app_id, group_id) VALUES (${Number(appId)}, ${id}) ON CONFLICT DO NOTHING`;
      return changed;
    });
    return result;
  }

  /** Remove a non-protected group and its grant edges. */
  async deleteGroup(id) {
    const [group] = await this.database`SELECT name FROM groups WHERE id = ${id}`;
    if (!group || group.name === "administrators") throw new Error("protected or unknown group");
    await this.database`DELETE FROM groups WHERE id = ${id}`;
  }

  /** Return the newest redacted Portal audit entries. */
  async auditLog() { return this.database`SELECT actor, action, created_at AS "createdAt" FROM audit ORDER BY id DESC LIMIT 100`; }

  /** Record a redacted administrative action. */
  async audit(actor, action) { await this.database`INSERT INTO audit (actor, action, created_at) VALUES (${actor ?? "system"}, ${action}, ${Date.now()})`; }

  /** Add one app after validating its URL, source, and grants. */
  async addApp(app) {
    const parsed = validateApp(app);
    await this.database.begin(async (tx) => {
      const [created] = await tx`INSERT INTO apps (name, description, url, mode, source, icon, monitor) VALUES (${app.name.trim()}, ${app.description ?? ""}, ${parsed.toString()}, ${app.mode === "embedded" ? "embedded" : "external"}, ${app.source ?? "custom"}, ${app.icon ?? "grid"}, ${app.monitor === true}) RETURNING id`;
      for (const groupId of app.groupIds ?? []) await tx`INSERT INTO app_groups (app_id, group_id) VALUES (${created.id}, ${Number(groupId)}) ON CONFLICT DO NOTHING`;
    });
  }

  /** Update one app and replace its group grants. */
  async updateApp(id, app) {
    const parsed = validateApp(app);
    await this.database.begin(async (tx) => {
      const changed = await tx`UPDATE apps SET name = ${app.name.trim()}, description = ${app.description ?? ""}, url = ${parsed.toString()}, mode = ${app.mode === "embedded" ? "embedded" : "external"}, source = ${app.source ?? "custom"}, icon = ${app.icon ?? "grid"}, monitor = ${app.monitor === true}, enabled = ${app.enabled !== false} WHERE id = ${id} RETURNING id`;
      if (!changed.length) throw new Error("application not found");
      await tx`DELETE FROM app_groups WHERE app_id = ${id}`;
      for (const groupId of app.groupIds ?? []) await tx`INSERT INTO app_groups (app_id, group_id) VALUES (${id}, ${Number(groupId)}) ON CONFLICT DO NOTHING`;
    });
  }

  /** Remove a custom app and its grants. */
  async deleteApp(id) {
    const [existing] = await this.database`SELECT registry_id FROM apps WHERE id = ${id}`;
    if (existing?.registry_id) throw new Error("registry-managed apps are removed through fleet configuration");
    await this.database`DELETE FROM apps WHERE id = ${id}`;
  }

  /** Return OIDC provider settings without client-secret values. */
  async providers() { return this.database`SELECT id, name, issuer, client_id, redirect_uri, secret_ref, enabled FROM providers ORDER BY name`; }

  /** Return one enabled OIDC provider. */
  async provider(id) { const [row] = await this.database`SELECT id, name, issuer, client_id, redirect_uri, secret_ref, enabled FROM providers WHERE id = ${id} AND enabled`; return row ?? null; }

  /** Store one short-lived OIDC handoff for any active Portal instance. */
  async createOidcTransaction(state, transaction) {
    if (typeof state !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(state)) throw new Error("OIDC state is invalid");
    if (!Number.isSafeInteger(transaction.providerId) || transaction.providerId < 1 || typeof transaction.verifier !== "string" || typeof transaction.nonce !== "string" || !Number.isSafeInteger(transaction.expiresAt)) throw new Error("OIDC transaction is invalid");
    const stateHash = createHash("sha256").update(state).digest("hex");
    await this.database`DELETE FROM oidc_transactions WHERE expires_at <= ${Date.now()}`;
    await this.database`INSERT INTO oidc_transactions (state_hash, provider_id, verifier, nonce, expires_at) VALUES (${stateHash}, ${transaction.providerId}, ${transaction.verifier}, ${transaction.nonce}, ${transaction.expiresAt})`;
  }

  /** Consume one OIDC handoff atomically and reject expired state. */
  async consumeOidcTransaction(state) {
    if (typeof state !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(state)) return null;
    const stateHash = createHash("sha256").update(state).digest("hex");
    const [row] = await this.database`DELETE FROM oidc_transactions WHERE state_hash = ${stateHash} RETURNING provider_id, verifier, nonce, expires_at`;
    if (!row || Number(row.expires_at) <= Date.now()) return null;
    return { providerId: Number(row.provider_id), verifier: row.verifier, nonce: row.nonce, expiresAt: Number(row.expires_at) };
  }

  /** Validate and upsert non-secret OIDC provider settings. */
  async saveProvider(provider) {
    const issuer = new URL(provider.issuer);
    const redirect = new URL(provider.redirect_uri);
    if (issuer.protocol !== "https:" || redirect.protocol !== "https:" || !provider.name?.trim() || !provider.client_id?.trim() || !provider.secret_ref?.trim()) throw new Error("HTTPS issuer/redirect and secret reference are required");
    await this.database`INSERT INTO providers (name, issuer, client_id, redirect_uri, secret_ref, enabled) VALUES (${provider.name.trim()}, ${issuer.toString().replace(/\/$/, "")}, ${provider.client_id.trim()}, ${redirect.toString()}, ${provider.secret_ref.trim()}, ${provider.enabled === true || provider.enabled === "on"}) ON CONFLICT(name) DO UPDATE SET issuer=EXCLUDED.issuer, client_id=EXCLUDED.client_id, redirect_uri=EXCLUDED.redirect_uri, secret_ref=EXCLUDED.secret_ref, enabled=EXCLUDED.enabled`;
  }

  /** Load the authenticated user's preference object. */
  async preferences(userId) {
    const [row] = await this.database`SELECT preferences FROM user_preferences WHERE user_id = ${userId}`;
    return row?.preferences ?? {};
  }

  /** Validate and persist bounded per-user preferences. */
  async savePreferences(userId, preferences) {
    const clean = { theme: preferences.theme === "light" ? "light" : "dark", homeLayout: preferences.homeLayout === "list" ? "list" : "cards" };
    await this.database`INSERT INTO user_preferences (user_id, preferences) VALUES (${userId}, ${this.database.json(clean)}) ON CONFLICT (user_id) DO UPDATE SET preferences = EXCLUDED.preferences, updated_at = now()`;
    return clean;
  }

  /** List workspace folders and workspaces owned by one user. */
  async workspaceData(userId) {
    const groups = await this.database`SELECT id, parent_id AS "parentId", name, sort_order AS "sortOrder" FROM workspace_groups WHERE user_id = ${userId} ORDER BY sort_order, name`;
    const workspaces = await this.database`SELECT id, group_id AS "groupId", name, sort_order AS "sortOrder", layout, updated_at AS "updatedAt" FROM workspaces WHERE user_id = ${userId} ORDER BY sort_order, name`;
    return { groups, workspaces };
  }

  /** Create a workspace folder under the current user's account. */
  async createWorkspaceGroup(userId, input) {
    const name = validateName(input.name, "folder");
    const parentId = input.parentId ? Number(input.parentId) : null;
    if (parentId) {
      const [parent] = await this.database`SELECT id FROM workspace_groups WHERE id = ${parentId} AND user_id = ${userId}`;
      if (!parent) throw new Error("parent folder not found");
    }
    const [{ nextOrder }] = await this.database`SELECT COALESCE(MAX(sort_order) + 1, 0)::integer AS "nextOrder" FROM workspace_groups WHERE user_id = ${userId} AND parent_id IS NOT DISTINCT FROM ${parentId}`;
    const sortOrder = validateOrder(input.sortOrder, nextOrder);
    const [created] = await this.database`INSERT INTO workspace_groups (user_id, parent_id, name, sort_order) VALUES (${userId}, ${parentId}, ${name}, ${sortOrder}) RETURNING id, parent_id AS "parentId", name, sort_order AS "sortOrder"`;
    return created;
  }

  /** Create a named personal workspace with a bounded validated layout. */
  async createWorkspace(userId, input) {
    const name = validateName(input.name, "workspace");
    const groupId = input.groupId ? Number(input.groupId) : null;
    if (groupId) {
      const [group] = await this.database`SELECT id FROM workspace_groups WHERE id = ${groupId} AND user_id = ${userId}`;
      if (!group) throw new Error("workspace folder not found");
    }
    const layout = validateLayout(input.layout ?? []);
    const [{ nextOrder }] = await this.database`SELECT COALESCE(MAX(sort_order) + 1, 0)::integer AS "nextOrder" FROM workspaces WHERE user_id = ${userId} AND group_id IS NOT DISTINCT FROM ${groupId}`;
    const sortOrder = validateOrder(input.sortOrder, nextOrder);
    const [created] = await this.database`INSERT INTO workspaces (user_id, group_id, name, sort_order, layout) VALUES (${userId}, ${groupId}, ${name}, ${sortOrder}, ${this.database.json(layout)}) RETURNING id, group_id AS "groupId", name, sort_order AS "sortOrder", layout, updated_at AS "updatedAt"`;
    return created;
  }

  /** Update one user's workspace name, folder, order, or layout. */
  async updateWorkspace(userId, id, input) {
    const [current] = await this.database`SELECT id, group_id AS "groupId", name, sort_order AS "sortOrder", layout FROM workspaces WHERE user_id = ${userId} AND id = ${id}`;
    if (!current) throw new Error("workspace not found");
    const groupId = input.groupId === undefined ? current.groupId : (input.groupId ? Number(input.groupId) : null);
    if (groupId) {
      const [group] = await this.database`SELECT id FROM workspace_groups WHERE id = ${groupId} AND user_id = ${userId}`;
      if (!group) throw new Error("workspace folder not found");
    }
    const name = input.name === undefined ? current.name : validateName(input.name, "workspace");
    const groupChanged = String(groupId ?? "") !== String(current.groupId ?? "");
    let order = validateOrder(input.sortOrder, current.sortOrder);
    if (input.sortOrder === undefined && groupChanged) {
      const [{ nextOrder }] = await this.database`SELECT COALESCE(MAX(sort_order) + 1, 0)::integer AS "nextOrder" FROM workspaces WHERE user_id = ${userId} AND group_id IS NOT DISTINCT FROM ${groupId}`;
      order = nextOrder;
    }
    const layout = input.layout === undefined ? current.layout : validateLayout(input.layout);
    const [updated] = await this.database`UPDATE workspaces SET group_id = ${groupId}, name = ${name}, sort_order = ${order}, layout = ${this.database.json(layout)}, updated_at = now() WHERE user_id = ${userId} AND id = ${id} RETURNING id, group_id AS "groupId", name, sort_order AS "sortOrder", layout, updated_at AS "updatedAt"`;
    return updated;
  }

  /** Remove one of the current user's workspaces. */
  async deleteWorkspace(userId, id) {
    const result = await this.database`DELETE FROM workspaces WHERE user_id = ${userId} AND id = ${id} RETURNING id`;
    if (!result.length) throw new Error("workspace not found");
  }

  /** Rename or move one personal folder. */
  async updateWorkspaceGroup(userId, id, input) {
    const name = validateName(input.name, "folder");
    const parentId = input.parentId ? Number(input.parentId) : null;
    if (parentId) {
      if (parentId === Number(id)) throw new Error("folder cannot contain itself");
      const [parent] = await this.database`SELECT id FROM workspace_groups WHERE id = ${parentId} AND user_id = ${userId}`;
      if (!parent) throw new Error("parent folder not found");
      const [cycle] = await this.database`WITH RECURSIVE descendants AS (
        SELECT id FROM workspace_groups WHERE id = ${Number(id)} AND user_id = ${userId}
        UNION ALL
        SELECT child.id FROM workspace_groups child JOIN descendants parent ON child.parent_id = parent.id WHERE child.user_id = ${userId}
      ) SELECT 1 FROM descendants WHERE id = ${parentId}`;
      if (cycle) throw new Error("folder cannot be moved inside its own subfolder");
    }
    const current = await this.database`SELECT sort_order AS "sortOrder" FROM workspace_groups WHERE user_id = ${userId} AND id = ${id}`;
    const [updated] = await this.database`UPDATE workspace_groups SET parent_id = ${parentId}, name = ${name}, sort_order = ${validateOrder(input.sortOrder, current[0]?.sortOrder ?? 0)} WHERE user_id = ${userId} AND id = ${id} RETURNING id, parent_id AS "parentId", name, sort_order AS "sortOrder"`;
    if (!updated) throw new Error("folder not found");
    return updated;
  }

  /** Remove one personal folder and move its workspaces to the root. */
  async deleteWorkspaceGroup(userId, id) {
    const result = await this.database`DELETE FROM workspace_groups WHERE user_id = ${userId} AND id = ${id} RETURNING id`;
    if (!result.length) throw new Error("folder not found");
  }

  /** Close database connections during orderly process shutdown. */
  async close() { await this.database.end({ timeout: 2 }); }
}

function validateName(value, kind) {
  const name = String(value ?? "").trim();
  if (!name || name.length > 64 || /[\u0000-\u001f]/.test(name)) throw new Error(`${kind} name must be 1–64 readable characters`);
  return name;
}

function validateOrder(value, fallback) {
  const order = value === undefined ? Number(fallback) : Number(value);
  if (!Number.isInteger(order) || order < 0 || order > 10000) throw new Error("display order must be a whole number from 0 to 10000");
  return order;
}

function validateLayout(layout) {
  if (!Array.isArray(layout) || layout.length > 16) throw new Error("workspace layout must contain at most 16 elements");
  const ids = new Set();
  return layout.map((element) => {
    if (!element || typeof element.id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(element.id) || ids.has(element.id)) throw new Error("workspace element ID is invalid or repeated");
    ids.add(element.id);
    if (element.type === "app") {
      if (!Number.isInteger(Number(element.appId))) throw new Error("workspace app element needs a numeric app ID");
    } else if (element.type === "widget") {
      if (!widgetTypes.includes(element.widgetType)) throw new Error("workspace widget type is not supported");
    } else throw new Error("workspace element type is not supported");
    const position = {};
    for (const key of ["x", "y", "w", "h"]) {
      const value = Number(element[key]);
      const maximum = key === "x" ? 11 : key === "y" ? 36 : 12;
      if (!Number.isInteger(value) || value < (key === "w" || key === "h" ? 1 : 0) || value > maximum) throw new Error("workspace element position is outside the supported layout");
      position[key] = value;
    }
    if (position.x + position.w > 12 || position.y + position.h > 48) throw new Error("workspace element exceeds the 12-column canvas");
    return element.type === "app"
      ? { id: element.id, type: "app", appId: Number(element.appId), ...position, minimized: element.minimized === true, maximized: element.maximized === true }
      : { id: element.id, type: "widget", widgetType: element.widgetType, config: validateWidgetConfig(element.widgetType, element.config ?? {}), ...position, minimized: element.minimized === true, maximized: element.maximized === true };
  });
}

function validateWidgetConfig(type, config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("widget configuration must be an object");
  if (type === "rss" || type === "calendar" || type === "grafana") {
    const url = new URL(config.url);
    if (url.protocol !== "https:" || url.username || url.password) throw new Error("widget source must use HTTPS without embedded credentials");
    if (type === "grafana") {
      const approved = (process.env.HANIX_PORTAL_GRAFANA_ORIGINS ?? "").split(",").map((origin) => origin.trim()).filter(Boolean);
      if (!approved.includes(url.origin)) throw new Error("Grafana origin is not approved by the Portal administrator");
    }
    return { url: url.toString() };
  }
  return {};
}

function validateApp(app) {
  const parsed = new URL(app.url);
  if (!/^https?:$/.test(parsed.protocol) || !app.name?.trim() || !["hanix-registry", "kubernetes", "custom"].includes(app.source ?? "custom")) throw new Error("application URL, name and supported source are required");
  return parsed;
}
