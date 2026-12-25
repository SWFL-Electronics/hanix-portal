import { expect, test } from "bun:test";
import { registryApps } from "../server/server.js";

test("discovers generic enabled apps and applies persistent registry ACLs", async () => {
  const records = {
    "/hanix/v1/manifest/current": {
      applications: [
        { instanceId: "ready-app", web: { enable: true, serveVip: true, domain: "ready.example.test" } },
        { instanceId: "failed-app", web: { enable: true, serveVip: true, domain: "failed.example.test" } },
      ],
    },
    "/hanix/v1/assignments/ready-app": { node_id: "slave-a", session_id: "session-a", generation: 8, specDigest: "digest-a", desiredState: "running" },
    "/hanix/v1/nodes/slave-a/apps/ready-app": { status: "healthy", ready: true, sessionId: "session-a", generation: 8, specDigest: "digest-a" },
    "/hanix/v1/apps/failed-app/status": { state: "blocked", reason: "no eligible node" },
    "/hanix/v1/routes/current": { routes: [{ instanceId: "ready-app", nodeId: "slave-a", generation: 8, specDigest: "digest-a", expiresAt: Date.now() / 1000 + 60 }] },
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return Response.json({ kvs: Object.entries(records).map(([key, value]) => ({ key: btoa(key), value: btoa(JSON.stringify(value)) })) });
    },
  });
  const base = `http://127.0.0.1:${server.port}`;
  const admin = await registryApps({ role: "administrator" }, { apps: () => [], syncRegistryApps() {} }, [base]);
  expect(admin.map((app) => [app.name, app.health])).toEqual([
    ["ready-app", "healthy"],
    ["failed-app", "blocked"],
  ]);
  expect(admin[0].nodeId).toBe("slave-a");

  const permitted = await registryApps(
    { role: "viewer" },
    { apps: () => [{ name: "Ready", url: "https://ready.example.test/", source: "hanix-registry", registryId: "ready-app", id: 3 }], syncRegistryApps() {} },
    [base],
  );
  expect(permitted.map((app) => app.name)).toEqual(["Ready"]);
  expect(permitted[0].mode).toBe("external");

  const customOnly = await registryApps(
    { role: "viewer" },
    { apps: () => [{ name: "Custom", url: "https://failed.example.test/", source: "custom", registryId: null, id: 4 }], syncRegistryApps() {} },
    [base],
  );
  expect(customOnly).toEqual([]);
  server.stop();
});

test("accepts healthy non-web apps without an ingress route", async () => {
  const records = {
    "/hanix/v1/manifest/current": {
      applications: [{ instanceId: "postgresql", web: { enable: false, serveVip: false } }],
    },
    "/hanix/v1/assignments/postgresql": { node_id: "node2", session_id: "session-db", generation: 56, specDigest: "digest-db", desiredState: "running" },
    "/hanix/v1/nodes/node2/apps/postgresql": { status: "healthy", ready: true, sessionId: "session-db", generation: 56, specDigest: "digest-db" },
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return Response.json({ kvs: Object.entries(records).map(([key, value]) => ({ key: btoa(key), value: btoa(JSON.stringify(value)) })) });
    },
  });
  const apps = await registryApps({ role: "administrator" }, { apps: () => [], syncRegistryApps() {} }, [`http://127.0.0.1:${server.port}`]);
  expect(apps).toHaveLength(1);
  expect(apps[0]).toMatchObject({ name: "postgresql", health: "healthy", nodeId: "node2", generation: 56, ready: true, url: "" });
  server.stop();
});
