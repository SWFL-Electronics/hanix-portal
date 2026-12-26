import { expect, test } from "bun:test";
import postgres from "postgres";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, parseNodeRecords } from "../server/server.js";
import { IdentityStore } from "../server/auth.js";
import { PortalStore } from "../server/store.js";
import { validatePublicUrl } from "../server/widgets.js";

function databaseUrl(name) {
  const url = new URL(process.env.HANIX_PORTAL_TEST_ADMIN_URL);
  url.pathname = `/${name}`;
  return url.toString();
}

async function createDatabase() {
  const name = `portal_test_${crypto.randomUUID().replaceAll("-", "")}`;
  const admin = postgres(process.env.HANIX_PORTAL_TEST_ADMIN_URL);
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  await admin.end();
  return { name, url: databaseUrl(name) };
}

async function dropDatabase(name) {
  const admin = postgres(process.env.HANIX_PORTAL_TEST_ADMIN_URL);
  await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.end();
}

test("keeps node, application, and service-unit observations together", () => {
  const record = (key, value) => ({ key: btoa(key), value: btoa(JSON.stringify(value)) });
  const nodes = parseNodeRecords({ kvs: [
    record("/hanix/v1/nodes/node1/resources", { address: "192.168.2.201", hostname: "node1", role: "master" }),
    record("/hanix/v1/nodes/node1/apps/hanix-portal", { status: "healthy", ready: true }),
    record("/hanix/v1/nodes/node1/units/hanix-portal.service", { activeState: "active", subState: "running" }),
  ] });
  expect(nodes.get("192.168.2.201")).toMatchObject({
    hostname: "node1",
    applications: { "hanix-portal": { status: "healthy", ready: true } },
    units: { "hanix-portal.service": { activeState: "active", subState: "running" } },
  });
});

test("blocks non-HTTPS and local widget sources", async () => {
  await expect(validatePublicUrl("http://example.com/feed.xml")).rejects.toThrow("public HTTPS");
  await expect(validatePublicUrl("https://127.0.0.1/calendar.ics")).rejects.toThrow("private and local");
  await expect(validatePublicUrl("https://portal.local/feed.xml")).rejects.toThrow("private and local");
});

test("imports legacy SQLite data once without changing its source", async () => {
  const { name, url } = await createDatabase();
  const directory = mkdtempSync(join(tmpdir(), "hanix-portal-import-"));
  const legacyPath = join(directory, "portal.db");
  const legacy = new IdentityStore(legacyPath);
  legacy.database.run("INSERT INTO users (username, password_hash, role, must_change) VALUES ('legacy-reader', 'fixture-hash', 'viewer', 0)");
  legacy.database.run("INSERT INTO groups (name, role) VALUES ('legacy-readers', 'viewer')");
  legacy.database.run("INSERT INTO memberships (user_id, group_id) SELECT users.id, groups.id FROM users, groups WHERE users.username = 'legacy-reader' AND groups.name = 'legacy-readers'");
  legacy.database.run("INSERT INTO apps (name, url, mode, source) VALUES ('Legacy status', 'https://status.example.test/', 'embedded', 'custom')");
  legacy.database.run("INSERT INTO audit (actor, action, created_at) VALUES ('legacy-reader', 'legacy.check', 1234)");
  legacy.database.close();

  const store = new PortalStore(url, legacyPath);
  try {
    await store.initialize();
    await store.initialize();
    expect((await store.users()).map((user) => user.username)).toContain("legacy-reader");
    expect((await store.groups()).map((group) => group.name)).toContain("legacy-readers");
    expect((await store.auditLog()).some((entry) => entry.action === "legacy.check")).toBe(true);
    expect(existsSync(legacyPath)).toBe(true);
    const source = new IdentityStore(legacyPath);
    expect(source.database.query("SELECT name FROM apps").get().name).toBe("Legacy status");
    source.database.close();
    const [marker] = await store.database`SELECT count(*)::integer AS count FROM portal_migrations WHERE name = 'sqlite-import-v1'`;
    expect(marker.count).toBe(1);
  } finally {
    await store.close();
    rmSync(directory, { recursive: true, force: true });
    await dropDatabase(name);
  }
});

test("consumes one-time OIDC state across Portal instances", async () => {
  const { name, url } = await createDatabase();
  const first = new PortalStore(url, join(tmpdir(), "missing-oidc-legacy.db"));
  const second = new PortalStore(url, join(tmpdir(), "missing-oidc-legacy.db"));
  try {
    await first.initialize();
    await second.initialize();
    const [provider] = await first.database`INSERT INTO providers (name, issuer, client_id, redirect_uri, secret_ref, enabled) VALUES ('oidc-test', 'https://identity.example.test', 'portal-test', 'https://portal.example.test/api/oidc/callback', 'oidc-test-secret-reference', true) RETURNING id`;
    const transaction = {
      providerId: Number(provider.id),
      verifier: "v".repeat(43),
      nonce: "n".repeat(43),
      expiresAt: Date.now() + 60_000,
    };
    const state = "s".repeat(43);
    await first.createOidcTransaction(state, transaction);
    expect(await second.consumeOidcTransaction(state)).toEqual(transaction);
    expect(await first.consumeOidcTransaction(state)).toBeNull();

    const expiredState = "e".repeat(43);
    await first.createOidcTransaction(expiredState, { ...transaction, expiresAt: Date.now() - 1 });
    expect(await second.consumeOidcTransaction(expiredState)).toBeNull();
  } finally {
    await first.close();
    await second.close();
    await dropDatabase(name);
  }
});

test("persists user-owned workspaces and preferences through server restart", async () => {
  const { name, url } = await createDatabase();
  const directory = mkdtempSync(join(tmpdir(), "hanix-portal-server-"));
  const passwordFile = join(directory, "bootstrap-password");
  const password = "secure-portal-bootstrap-test-password";
  writeFileSync(passwordFile, password);
  const oldEnvironment = {
    url: process.env.HANIX_PORTAL_DATABASE_URL,
    legacy: process.env.HANIX_PORTAL_LEGACY_DB,
    bootstrap: process.env.HANIX_PORTAL_BOOTSTRAP,
    passwordFile: process.env.HANIX_PORTAL_BOOTSTRAP_PASSWORD_FILE,
    port: process.env.HANIX_PORTAL_PORT,
  };
  process.env.HANIX_PORTAL_DATABASE_URL = url;
  process.env.HANIX_PORTAL_LEGACY_DB = join(directory, "missing-legacy.db");
  process.env.HANIX_PORTAL_BOOTSTRAP = "true";
  process.env.HANIX_PORTAL_BOOTSTRAP_PASSWORD_FILE = passwordFile;
  process.env.HANIX_PORTAL_PORT = "0";
  let server;
  try {
    server = await createServer();
    const base = `http://localhost:${server.port}`;
    const login = await fetch(`${base}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "admin", password }) });
    expect(login.status).toBe(200);
    const cookie = login.headers.get("set-cookie").split(";", 1)[0];
    const headers = { cookie, "content-type": "application/json" };
    const blockedFeed = await fetch(`${base}/api/widgets/rss?url=${encodeURIComponent("https://127.0.0.1/feed.xml")}`, { headers: { cookie } });
    expect(blockedFeed.status).toBe(400);
    const preferences = await fetch(`${base}/api/preferences`, { method: "PUT", headers, body: JSON.stringify({ theme: "dark", homeLayout: "cards", unexpected: "ignored" }) });
    expect(await preferences.json()).toEqual({ theme: "dark", homeLayout: "cards" });
    const groupResponse = await fetch(`${base}/api/workspaces/groups`, { method: "POST", headers, body: JSON.stringify({ name: "Dev" }) });
    expect(groupResponse.status).toBe(201);
    const group = await groupResponse.json();
    const layout = [{ id: "clock-1", type: "widget", widgetType: "clock", x: 0, y: 0, w: 4, h: 3 }];
    const workspaceResponse = await fetch(`${base}/api/workspaces`, { method: "POST", headers, body: JSON.stringify({ name: "Main", groupId: group.id, layout }) });
    expect(workspaceResponse.status).toBe(201);
    const workspace = await workspaceResponse.json();
    const savedLayout = [{ ...layout[0], config: {}, minimized: false, maximized: false }];
    expect(workspace.layout).toEqual(savedLayout);
    const unfiledResponse = await fetch(`${base}/api/workspaces`, { method: "POST", headers, body: JSON.stringify({ name: "Side workspace", layout: [] }) });
    expect(unfiledResponse.status).toBe(201);
    const unfiledWorkspace = await unfiledResponse.json();
    const filedResponse = await fetch(`${base}/api/workspaces/${unfiledWorkspace.id}`, { method: "PATCH", headers, body: JSON.stringify({ groupId: group.id }) });
    expect((await filedResponse.json())).toMatchObject({ id: unfiledWorkspace.id, groupId: group.id, sortOrder: 1 });
    const earlierResponse = await fetch(`${base}/api/workspaces/${unfiledWorkspace.id}`, { method: "PATCH", headers, body: JSON.stringify({ sortOrder: 0 }) });
    expect((await earlierResponse.json())).toMatchObject({ id: unfiledWorkspace.id, groupId: group.id, sortOrder: 0 });
    const oversized = await fetch(`${base}/api/workspaces/${workspace.id}`, { method: "PATCH", headers, body: JSON.stringify({ layout: Array.from({ length: 17 }, (_, index) => ({ id: `clock-${index}`, type: "widget", widgetType: "clock", x: 0, y: 0, w: 1, h: 1 })) }) });
    expect(oversized.status).toBe(400);

    const secondUser = await fetch(`${base}/api/admin/users`, { method: "POST", headers, body: JSON.stringify({ username: "other-user", password: "other-user-secure-password", role: "viewer" }) });
    expect(secondUser.status).toBe(201);
    const otherLogin = await fetch(`${base}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "other-user", password: "other-user-secure-password" }) });
    const otherCookie = otherLogin.headers.get("set-cookie").split(";", 1)[0];
    const denied = await fetch(`${base}/api/workspaces/${workspace.id}`, { method: "PATCH", headers: { cookie: otherCookie, "content-type": "application/json" }, body: JSON.stringify({ name: "stolen" }) });
    expect(denied.status).toBe(404);
    expect((await (await fetch(`${base}/api/workspaces`, { headers: { cookie: otherCookie } })).json()).workspaces).toEqual([]);
    server.stop();
    await server.portalStore.close();
    server = await createServer();
    const restartedBase = `http://localhost:${server.port}`;
    expect(await (await fetch(`${restartedBase}/api/preferences`, { headers: { cookie } })).json()).toEqual({ theme: "dark", homeLayout: "cards" });
    const restored = await (await fetch(`${restartedBase}/api/workspaces`, { headers: { cookie } })).json();
    expect(restored.workspaces.find((item) => item.id === workspace.id).layout).toEqual(savedLayout);
    expect(restored.groups.find((item) => item.id === group.id).name).toBe("Dev");
  } finally {
    if (server) {
      server.stop();
      await server.portalStore.close();
    }
    for (const [key, value] of Object.entries({
      HANIX_PORTAL_DATABASE_URL: oldEnvironment.url,
      HANIX_PORTAL_LEGACY_DB: oldEnvironment.legacy,
      HANIX_PORTAL_BOOTSTRAP: oldEnvironment.bootstrap,
      HANIX_PORTAL_BOOTSTRAP_PASSWORD_FILE: oldEnvironment.passwordFile,
      HANIX_PORTAL_PORT: oldEnvironment.port,
    })) value === undefined ? delete process.env[key] : process.env[key] = value;
    rmSync(directory, { recursive: true, force: true });
    await dropDatabase(name);
  }
});
