import { expect, test } from "bun:test";
import { mkdtempSync, unlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, parseNodeRecords } from "../server/server.js";
import { IdentityStore } from "../server/auth.js";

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

test("preserves custom applications and grants across portal restarts", () => {
  const path = `/tmp/hanix-portal-acl-${crypto.randomUUID()}.db`;
  const first = new IdentityStore(path);
  first.database.run("INSERT INTO users (username, password_hash, role, must_change) VALUES ('reader', 'fixture', 'viewer', 0)");
  first.database.run("INSERT INTO groups (name, role) VALUES ('readers', 'viewer')");
  first.database.run("INSERT INTO memberships (user_id, group_id) SELECT users.id, groups.id FROM users, groups WHERE users.username = 'reader' AND groups.name = 'readers'");
  first.database.run("INSERT INTO apps (name, url, mode, source) VALUES ('Custom status', 'https://status.example.test/', 'external', 'custom')");
  first.database.run("INSERT INTO app_groups (app_id, group_id) SELECT apps.id, groups.id FROM apps, groups WHERE apps.name = 'Custom status' AND groups.name = 'readers'");
  first.syncRegistryApps([{ instanceId: "registry-app", web: { domain: "registry.example.test" } }]);
  first.database.run("UPDATE apps SET mode = 'embedded' WHERE registry_id = 'registry-app'");
  first.database.run("INSERT INTO app_groups (app_id, group_id) SELECT apps.id, groups.id FROM apps, groups WHERE apps.registry_id = 'registry-app' AND groups.name = 'readers'");
  first.database.close();

  const restarted = new IdentityStore(path);
  try {
    restarted.syncRegistryApps([{ instanceId: "registry-app", web: { domain: "registry-new.example.test" } }]);
    const visible = restarted.apps({ username: "reader", role: "viewer" });
    expect(visible.map((app) => app.name)).toEqual(["Custom status", "registry-app"]);
    expect(visible.find((app) => app.registryId === "registry-app").url).toBe("https://registry-new.example.test/");
    expect(visible.find((app) => app.registryId === "registry-app").mode).toBe("embedded");
  } finally {
    restarted.database.close();
    unlinkSync(path);
  }
});

test("serves health and portal shell", async () => {
  process.env.HANIX_PORTAL_PORT = "0";
  const server = await createServer();
  try {
    expect((await fetch(`http://localhost:${server.port}/health`)).status).toBe(200);
    expect((await fetch(`http://localhost:${server.port}/api/status`)).status).toBe(401);
    expect((await fetch(`http://localhost:${server.port}/api/status/history`)).status).toBe(401);
  } finally {
    server.stop();
  }
});

test("bootstraps admin from a protected password credential", async () => {
  process.env.HANIX_PORTAL_PORT = "0";
  process.env.HANIX_PORTAL_BOOTSTRAP = "true";
  const directory = mkdtempSync(join(tmpdir(), "hanix-portal-bootstrap-"));
  const passwordFile = join(directory, "password");
  const databasePath = join(directory, "portal.db");
  writeFileSync(passwordFile, "secure-portal-bootstrap-test-password");
  process.env.HANIX_PORTAL_BOOTSTRAP_PASSWORD_FILE = passwordFile;
  process.env.HANIX_PORTAL_DB = databasePath;
  const server = await createServer();
  try {
    const denied = await fetch(`http://localhost:${server.port}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "admin", password: "admin" }) });
    expect(denied.status).toBe(401);
    const identity = new IdentityStore(databasePath);
    const result = await identity.login("admin", "secure-portal-bootstrap-test-password");
    expect(result).not.toBeNull();
    expect(result.mustChange).toBe(false);
    identity.database.close();
    const cookie = `hanix_session=${result.token}`;
    const users = await fetch(`http://localhost:${server.port}/api/admin/users`, { headers: { cookie } });
    expect(users.status).toBe(200);
    expect((await fetch(`http://localhost:${server.port}/api/apps/999/frame`, { headers: { cookie } })).status).toBe(403);
    const crossOrigin = await fetch(`http://localhost:${server.port}/api/admin/groups`, { method: "POST", headers: { cookie, origin: "https://attacker.invalid", "content-type": "application/json" }, body: JSON.stringify({ name: "blocked", role: "viewer" }) });
    expect(crossOrigin.status).toBe(403);
    const groups = await fetch(`http://localhost:${server.port}/api/admin/groups`, { headers: { cookie } });
    expect(groups.status).toBe(200);
    const fleet = await fetch(`http://localhost:${server.port}/api/admin/fleet`, { headers: { cookie } });
    expect(fleet.status).toBe(200);
    const provider = await fetch(`http://localhost:${server.port}/api/admin/providers`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ name: "Test IdP", issuer: "https://idp.example.test", client_id: "client", redirect_uri: "https://portal.example.test/api/oidc/callback", secret_ref: "OIDC_TEST_SECRET", enabled: true }) });
    expect(provider.status).toBe(200);
    const providers = await fetch(`http://localhost:${server.port}/api/providers`);
    expect((await providers.json()).length).toBe(1);
    const start = await fetch(`http://localhost:${server.port}/api/oidc/1/start`, { redirect: "manual" });
    expect(start.status).toBe(503);
    const created = await fetch(`http://localhost:${server.port}/api/admin/groups`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ name: "operators", role: "operator" }) });
    expect(created.status).toBe(201);
    const user = await fetch(`http://localhost:${server.port}/api/admin/users`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ username: "operator", password: "operator-secure-password", role: "operator" }) });
    expect(user.status).toBe(201);
    const lastAdmin = await fetch(`http://localhost:${server.port}/api/admin/users/1`, { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ enabled: false }) });
    expect(lastAdmin.status).toBe(400);
    const application = await fetch(`http://localhost:${server.port}/api/admin/apps`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ name: "Status", url: "https://status.example.test/", mode: "embedded", groups: ["administrators"] }) });
    expect(application.status).toBe(201);
    const createdApp = (await (await fetch(`http://localhost:${server.port}/api/apps`, { headers: { cookie } })).json()).find((app) => app.name === "Status");
    const frame = await fetch(`http://localhost:${server.port}/api/apps/${createdApp.id}/frame`, { headers: { cookie }, redirect: "manual" });
    expect(frame.status).toBe(302);
    expect(frame.headers.get("location")).toBe("https://status.example.test/");
    expect(frame.headers.get("content-security-policy")).toBeNull();
    const operatorLogin = await fetch(`http://localhost:${server.port}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "operator", password: "operator-secure-password" }) });
    const operatorCookie = operatorLogin.headers.get("set-cookie").split(";", 1)[0];
    expect((await fetch(`http://localhost:${server.port}/api/apps/${createdApp.id}/frame`, { headers: { cookie: operatorCookie }, redirect: "manual" })).status).toBe(403);
    const visible = await fetch(`http://localhost:${server.port}/api/apps`, { headers: { cookie } });
    expect((await visible.json()).length).toBe(1);
    expect((await fetch(`http://localhost:${server.port}/api/logout`, { method: "POST", headers: { cookie } })).status).toBe(200);
    expect((await fetch(`http://localhost:${server.port}/api/me`, { headers: { cookie } })).status).toBe(401);
  } finally {
    server.stop();
    delete process.env.HANIX_PORTAL_BOOTSTRAP;
    delete process.env.HANIX_PORTAL_BOOTSTRAP_PASSWORD_FILE;
    delete process.env.HANIX_PORTAL_DB;
    rmSync(directory, { recursive: true, force: true });
  }
});
