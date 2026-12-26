const app = document.querySelector("#app");
const request = async (url, options) => {
  const response = await fetch(url, options);
  let body = {};
  try {
    body = await response.json();
  } catch {}
  return { response, body };
};

function renderLogin(message = "") {
  app.innerHTML = `<main class="login"><div class="login-card"><div class="brand"><span>H</span><strong>HaNix</strong></div><p class="eyebrow">CONTROL PLANE</p><h1>Sign in</h1><p class="muted">Use your HaNix administrator account.</p>${message ? `<p class="error" role="alert">${message}</p>` : ""}<form id="login-form"><label>Username<input name="username" autocomplete="username" required></label><label>Password<input name="password" type="password" autocomplete="current-password" required></label><button>Continue</button></form></div></main>`;
  document
    .querySelector("#login-form")
    .addEventListener("submit", async (event) => {
      event.preventDefault();
      const result = await request("/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(Object.fromEntries(new FormData(event.target))),
      });
      if (!result.response.ok)
        return renderLogin("Invalid username or password.");
      const identity = await request("/api/me");
      if (identity.body.mustChange) return renderPasswordChange();
      startShell(identity.body);
    });
  request("/api/providers").then((result) => {
    if (!result.response.ok || !result.body.length) return;
    const form = document.querySelector("#login-form");
    const section = document.createElement("div");
    section.className = "provider-login";
    result.body.forEach((provider) => { const link = document.createElement("a"); link.href = `/api/oidc/${provider.id}/start`; link.textContent = `Continue with ${provider.name}`; section.append(link); });
    form.after(section);
  });
}

function renderPasswordChange() {
  app.innerHTML = `<main class="login"><div class="login-card"><div class="brand"><span>H</span><strong>HaNix</strong></div><p class="eyebrow">FIRST SIGN IN</p><h1>Set your password</h1><p class="muted">Choose at least 12 characters before continuing.</p><form id="password-form"><label>New password<input name="password" type="password" minlength="12" autocomplete="new-password" required autofocus></label><p id="password-feedback" class="error" role="alert" hidden></p><button type="submit">Save password</button></form></div></main>`;
  document
    .querySelector("#password-form")
    .addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = event.target;
      const button = form.querySelector("button[type=submit]");
      const feedback = form.querySelector("#password-feedback");
      button.disabled = true;
      button.textContent = "Saving…";
      const result = await request("/api/password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          password: new FormData(form).get("password"),
        }),
      });
      if (!result.response.ok) {
        feedback.textContent = result.body.error || "Unable to save the password.";
        feedback.hidden = false;
        button.disabled = false;
        button.textContent = "Save password";
        return;
      }
      startShell((await request("/api/me")).body);
    });
}

function formatBytes(value) {
  if (!Number.isFinite(value)) return "unknown";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let amount = value;
  let unit = 0;
  while (amount >= 1024 && unit < units.length - 1) { amount /= 1024; unit += 1; }
  return `${amount.toFixed(unit ? 1 : 0)} ${units[unit]}`;
}

function startShell(user) {
  app.innerHTML = `<aside class="sidebar"><div class="brand"><span>H</span><strong>HaNix</strong><button id="collapse" aria-label="Collapse sidebar" title="Collapse sidebar">‹</button></div><nav aria-label="Primary navigation"><div class="home-navigation"><button class="active" data-view="home" title="Home">⌂ <span>Home</span></button><button id="home-apps-toggle" aria-expanded="false" aria-controls="home-app-list" aria-label="Expand authorized apps" title="Expand authorized apps">▾</button></div><div id="home-app-list" hidden></div><button data-view="workspaces" title="Workspaces">▦ <span>Workspaces</span></button><div id="workspace-nav" class="workspace-nav"></div><button data-view="status" title="Cluster status">◫ <span>Cluster status</span></button>${user.role === "administrator" ? '<button data-view="admin" title="Administration">⚙ <span>Administration</span></button>' : ""}</nav><div class="account"><button id="theme" aria-label="Toggle theme" title="Toggle theme">◐ <span>Theme</span></button><button id="profile" aria-label="Open profile" title="Open profile">◯ <span>${user.username}</span></button><button id="logout" aria-label="Sign out" title="Sign out">↪ <span>Sign out</span></button></div></aside><main class="workspace"><section id="view"></section><section id="apps" hidden></section><div id="frame-parking" hidden aria-hidden="true"></div></main>`;
  const view = document.querySelector("#view");
  const apps = document.querySelector("#apps");
  const frameParking = document.querySelector("#frame-parking");
  const opened = new Map();
  const workspaceFrames = new Map();
  let workspaceState = { groups: [], workspaces: [] };
  let workspaceLoadSequence = 0;
  let selectedWorkspace = null;
  let preferences = {};
  let applicationDirectory = [];
  const collapsedFolders = new Set();
  const parkWorkspaceFrames = () => {
    document.querySelectorAll("#workspace-editor iframe[data-workspace-frame]").forEach((frame) => frameParking.append(frame));
  };
  const widgetTimer = setInterval(() => document.querySelectorAll("[data-widget-clock]").forEach((target) => { target.textContent = new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" }); }), 1000);
  window.addEventListener("pagehide", () => clearInterval(widgetTimer), { once: true });
  const render = (name) => {
    parkWorkspaceFrames();
    view.hidden = false;
    apps.hidden = true;
    view.innerHTML =
        name === "status"
        ? `<div class="page-heading"><p class="eyebrow">OPERATIONS</p><h1>Cluster status</h1><p id="status-live-state" class="muted">Connecting to live telemetry…</p></div><div class="card"><p class="eyebrow">NODES</p><div id="status-cards" class="status-grid" aria-live="polite">Loading…</div></div><div class="card"><p class="eyebrow">INFRASTRUCTURE</p><div id="infra-cards" class="status-grid" aria-live="polite">Loading…</div></div><div class="card"><p class="eyebrow">APPLICATIONS</p><div id="app-status-cards" class="status-grid" aria-live="polite">Loading…</div></div><div id="snapshot" hidden aria-live="polite"></div>`
        : name === "admin"
          ? `<div class="page-heading"><p class="eyebrow">CONTROL</p><h1>Administration</h1></div><div class="card admin-card"><p class="eyebrow">USER ADMINISTRATION</p><h2>Create user</h2><form id="user-form"><label>Username<input name="username" required></label><label>Temporary password<input name="password" type="password" minlength="12" required></label><label>Role<select name="role"><option>viewer</option><option>operator</option><option>administrator</option></select></label><button>Create user</button></form><p class="eyebrow">APPLICATION DIRECTORY</p><h2>Register application</h2><form id="app-form"><label>Name<input name="name" required></label><label>Description<input name="description"></label><label>URL<input name="url" type="url" required></label><label>Source<select name="source"><option value="custom">Custom URL</option><option value="hanix-registry">HaNix registry</option><option value="kubernetes">Kubernetes endpoint</option></select></label><label>Mode<select name="mode"><option value="embedded">Embedded</option><option value="external">External link</option></select></label><label>Icon<input name="icon" value="grid"></label><label><input name="monitor" type="checkbox"> Monitor availability</label><button>Save application</button></form><h2>Access group</h2><form id="group-form"><label>Name<input name="name" required></label><label>Role<select name="role"><option>viewer</option><option>operator</option><option>administrator</option></select></label><button>Save group</button></form><p id="admin-feedback" class="muted" role="status"></p><h2>Users</h2><pre id="users">Loading…</pre><h2>Groups</h2><pre id="groups">Loading…</pre><h2>Applications</h2><pre id="admin-apps">Loading…</pre><h2>Audit log</h2><pre id="audit">Loading…</pre></div>`
          : name === "profile"
            ? `<div class="page-heading"><p class="eyebrow">PERSONAL SETTINGS</p><h1>Profile</h1></div><div class="card"><h2>${user.username}</h2><label class="setting-row">Home cards<select id="home-layout"><option value="cards">Cards</option><option value="list">Compact list</option></select></label><button id="profile-logout">Sign out</button><p id="profile-feedback" class="muted" role="status"></p></div>`
            : name === "workspaces"
              ? `<div class="page-heading"><p class="eyebrow">PERSONAL DESKTOP</p><h1>Workspaces</h1><p class="muted">Arrange apps and tools into saved workspaces.</p></div><div id="workspace-controls" class="workspace-controls"></div><div id="workspace-editor"></div>`
              : `<div class="page-heading"><p class="eyebrow">OVERVIEW</p><h1>Home</h1><p class="muted">Your apps and personal workspaces</p></div><div class="home-actions"><button id="new-workspace" data-workspace-action="new">New workspace</button><button id="new-workspace-folder" data-workspace-action="folder">New folder</button></div><div class="card"><p class="eyebrow">YOUR WORKSPACES</p><div id="home-workspaces" class="workspace-cards"><p class="muted">Loading workspaces…</p></div></div><div class="card"><p class="eyebrow">APPLICATIONS</p><div id="home-apps" class="app-grid"><p class="muted">Loading applications…</p></div></div>`;
    if (name === "status") refresh();
    if (name === "admin") loadAdmin();
    if (name === "home") { loadApps(); loadWorkspaces(); }
    if (name === "workspaces") { loadApps(); loadWorkspaces(); }
    if (name === "profile") {
      document.querySelector("#profile-logout")?.addEventListener("click", () => document.querySelector("#logout").click());
      const layout = document.querySelector("#home-layout");
      if (layout) layout.value = preferences.homeLayout || "cards";
    }
  };
  const remember = (item) => {
    const key = "hanix-recent-apps";
    const entries = JSON.parse(localStorage.getItem(key) || "[]").filter(
      (entry) => entry.id !== item.id,
    );
    entries.unshift(item);
    localStorage.setItem(`${key}:${user.username}`, JSON.stringify(entries.slice(0, 5)));
  };
  const openApp = (item) => {
    if (item.mode === "external")
      return window.open(item.url, "_blank", "noopener");
    view.hidden = true;
    apps.hidden = false;
    let entry = opened.get(item.id);
    if (!entry) {
      const frame = document.createElement("iframe");
      frame.src = `/api/apps/${item.id}/frame`;
      frame.title = item.name;
      frame.className = "app-frame";
      frame.dataset.appId = item.id;
      entry = { frame, toolbar: document.createElement("div") };
      entry.toolbar.className = "frame-toolbar";
      entry.toolbar.innerHTML = `<strong></strong><span class="frame-status">Loading…</span><button class="frame-reload">Reload</button><button class="frame-close">Close</button>`;
      entry.toolbar.querySelector("strong").textContent = item.name;
      frame.addEventListener(
        "load",
        () =>
          (entry.toolbar.querySelector(".frame-status").textContent =
            "Connected"),
      );
      frame.addEventListener("error", () => { entry.toolbar.querySelector(".frame-status").textContent = "Unavailable"; });
      entry.toolbar
        .querySelector(".frame-reload")
        .addEventListener("click", () => {
          frame.src = frame.src;
          entry.toolbar.querySelector(".frame-status").textContent = "Loading…";
        });
      entry.toolbar
        .querySelector(".frame-close")
        .addEventListener("click", () => {
          frame.remove();
          entry.toolbar.remove();
          opened.delete(item.id);
          render("home");
        });
      opened.set(item.id, entry);
      apps.append(entry.toolbar, frame);
    }
    opened.forEach((active) => {
      active.frame.hidden = active !== entry;
      active.toolbar.hidden = active !== entry;
    });
    remember(item);
  };
  async function refresh() {
    const result = await request("/api/status");
    const liveState = document.querySelector("#status-live-state");
    if (!result.response.ok) { if (liveState) liveState.textContent = "Telemetry unavailable; retaining the last observation and retrying."; return; }
    window.hanixStatusAt = Date.now();
    if (liveState) liveState.textContent = `Live telemetry connected · observed ${new Date().toLocaleTimeString()}`;
    const target = document.querySelector("#snapshot");
    if (target) {
      target.textContent = JSON.stringify(result.body, null, 2);
      const cards = document.querySelector("#status-cards");
      if (cards) cards.replaceChildren(...(result.body.nodes || []).map((node) => {
        const card = document.createElement("button");
        card.type = "button";
        card.className = `status-card ${node.state}`;
        card.setAttribute("aria-expanded", "false");
        card.innerHTML = `<strong></strong><span></span><small hidden></small>`;
        card.querySelector("strong").textContent = node.hostname ? `${node.hostname} · ${node.endpoint}` : node.endpoint;
        card.querySelector("span").textContent = node.role ? `${node.state} · ${node.role}` : node.state;
        const metrics = node.cpuPercent == null ? "CPU unavailable" : `CPU ${node.cpuPercent.toFixed(1)}% · memory available ${formatBytes(node.memoryBytes)} · disk free ${formatBytes(node.diskBytes)}`;
        const applications = Object.entries(node.applications || {}).map(([name, app]) => `${name}: ${app.status}${app.ready ? " / ready" : ""}`).join("; ") || "no app observations";
        const units = Object.entries(node.units || {}).map(([name, unit]) => `${name}: ${unit.activeState || unit.status || "unknown"}${unit.subState ? `/${unit.subState}` : ""}`).join("; ") || "no unit observations";
        const uptime = node.uptimeSeconds == null ? "uptime unavailable" : `uptime ${Math.floor(node.uptimeSeconds / 3600)}h`;
        const platform = `${node.os || "OS unknown"} · revision ${node.systemRevision || "unknown"}`;
        const network = node.network ? `network RX ${formatBytes(node.network.bytesReceived)} / TX ${formatBytes(node.network.bytesSent)} · interfaces ${Object.keys(node.network.interfaces || {}).join(", ")}` : "network unavailable";
        card.querySelector("small").textContent = `Source: ${node.source || "unknown"}. ${metrics}; uptime ${uptime}; applications ${applications}; units ${units}. ${platform}. ${network}. Observed ${node.observedAtIso || "unknown"}.`;
        card.addEventListener("click", () => { const expanded = card.getAttribute("aria-expanded") === "true"; card.setAttribute("aria-expanded", String(!expanded)); card.querySelector("small").hidden = expanded; });
        return card;
      }));
      const infra = document.querySelector("#infra-cards");
      if (infra) {
        const members = result.body.etcd?.members || [];
        const owner = (result.body.nodes || []).find((node) => Object.values(node.applications || {}).some((app) => app.ready));
        const revisions = (result.body.nodes || []).filter((node) => node.systemRevision).map((node) => `${node.endpoint}: ${node.systemRevision}`).join("; ");
        infra.replaceChildren(...[
          ["etcd quorum", `${members.length} members`, `Cluster ${result.body.etcd?.header?.cluster_id || "unknown"}`],
          ["leader", result.body.etcd?.header?.member_id ? "observed" : "unknown", "Leader identity is supplied by the etcd observation"],
          ["agents", `${(result.body.nodes || []).filter((node) => node.source === "etcd").length} reporting`, "Resource and managed-unit observations are published by the node agents"],
          ["controller", (result.body.nodes || []).find((node) => node.role === "master" && members.some((member) => member.name === node.hostname))?.hostname || "unknown", `Available master role and etcd membership; applied Nix revisions: ${revisions || "unavailable"}`],
          ["shared storage", (result.body.nodes || []).some((node) => node.storage?.mounted) ? "mounted" : "unknown", (result.body.nodes || []).filter((node) => node.storage).map((node) => `${node.endpoint}: ${node.storage.mounted ? `${formatBytes(node.storage.freeBytes)} free of ${formatBytes(node.storage.totalBytes)}` : "not mounted"}`).join("; ") || "NFS/ZFS capacity is not exposed by the current safe API"],
          ["ZFS pools", (result.body.nodes || []).flatMap((node) => node.pools || []).length ? ((result.body.nodes || []).flatMap((node) => node.pools || []).every((pool) => pool.health === "ONLINE") ? "healthy" : "degraded") : "unknown", (result.body.nodes || []).flatMap((node) => (node.pools || []).map((pool) => `${node.endpoint}/${pool.name}: ${pool.health}, ${formatBytes(pool.freeBytes)} free of ${formatBytes(pool.sizeBytes)}`)).join("; ") || "ZFS pool data unavailable"],
          ["Caddy / VIP", owner ? `healthy · ${owner.endpoint}` : "unknown", "A fresh ready registry-managed app identifies an active VIP upstream"],
        ].map(([name, value, detail]) => { const card = document.createElement("button"); card.type = "button"; card.className = "status-card available"; card.setAttribute("aria-expanded", "false"); card.innerHTML = `<strong>${name}</strong><span>${value}</span><small hidden>${detail}</small>`; card.addEventListener("click", () => { const expanded = card.getAttribute("aria-expanded") === "true"; card.setAttribute("aria-expanded", String(!expanded)); card.querySelector("small").hidden = expanded; }); return card; }));
      }
      const appCards = document.querySelector("#app-status-cards");
      if (appCards) { const apps = await request("/api/apps"); appCards.replaceChildren(...(apps.body || []).map((item) => { const card = document.createElement("button"); card.type = "button"; const state = item.registryManaged ? item.health : item.monitor ? "monitored" : "configured"; card.className = `status-card ${state === "healthy" ? "available" : state === "configured" ? "available" : "degraded"}`; card.innerHTML = `<strong></strong><span></span><small hidden></small>`; card.querySelector("strong").textContent = item.name; card.querySelector("span").textContent = item.registryManaged ? `${state}${item.nodeId ? ` · ${item.nodeId}` : ""}` : state; card.querySelector("small").textContent = `${item.source} · ${item.mode}${item.registryManaged ? ` · generation ${item.generation ?? "none"}` : " · custom URL"}`; card.addEventListener("click", () => { const expanded = card.getAttribute("aria-expanded") === "true"; card.setAttribute("aria-expanded", String(!expanded)); card.querySelector("small").hidden = expanded; }); return card; })); }
      const graph = document.querySelector("#status-history") || Object.assign(document.createElement("div"), { id: "status-history", className: "history" });
      if (!graph.parentElement) target.parentElement.after(graph);
      const history = await request("/api/status/history?limit=30");
      if (!graph.querySelector(".history-bars")) graph.innerHTML = `<label>History window<select id="history-limit"><option value="20">1 hour (local observations)</option><option value="120">24 hours (unavailable)</option><option value="120">7 days (unavailable)</option></select><select id="history-metric" aria-label="History metric"><option value="cpuPercent">Average CPU</option><option value="memoryBytes">Average memory</option><option value="diskBytes">Average disk free</option><option value="networkReceived">Network received</option><option value="networkSent">Network sent</option></select></label><div class="history-bars" aria-label="Cluster observation history"></div><p class="muted history-note">Long-range history requires a configured Prometheus source; unavailable ranges are not synthesized.</p>`;
      const bars = graph.querySelector(".history-bars");
      const metric = graph.querySelector("#history-metric").value;
      const drawHistory = (samples) => { const values = (samples || []).map((sample) => Number(sample[metric])).filter(Number.isFinite); const maximum = Math.max(...values, 1); bars.replaceChildren(...(samples || []).map((sample) => { const bar = document.createElement("span"); const value = Number(sample[metric]); bar.className = Number.isFinite(value) ? sample.state : "unknown"; bar.style.height = Number.isFinite(value) ? `${Math.max(8, Math.min(100, value / maximum * 100))}%` : "30%"; bar.title = `${sample.observedAt}: ${sample.state}, ${sample.members} etcd members, ${Number.isFinite(value) ? value : "unavailable"}`; return bar; })); };
      drawHistory(history.body);
      graph.querySelector("#history-metric").onchange = () => request(`/api/status/history?limit=${graph.querySelector("#history-limit").value}`).then((latest) => drawHistory(latest.body));
      graph.querySelector("#history-limit").onchange = async (event) => drawHistory((await request(`/api/status/history?limit=${event.target.value}`)).body);
    }
  }
  window.hanixRefreshStatus = refresh;
  async function loadAdmin() {
    const records = await Promise.all(
      [
        "/api/admin/users",
        "/api/admin/groups",
        "/api/apps",
        "/api/admin/audit",
        "/api/admin/fleet",
      ].map((endpoint) => request(endpoint)),
    );
    ["users", "groups", "admin-apps", "audit"].forEach((id, index) => {
      const target = document.querySelector(`#${id}`);
      if (target)
        target.textContent = JSON.stringify(records[index].body, null, 2);
    });
    const fleet = document.querySelector("#fleet-status") || Object.assign(document.createElement("pre"), { id: "fleet-status" });
    fleet.textContent = JSON.stringify(records[4].body, null, 2);
    if (!fleet.parentElement) { const heading = document.createElement("h2"); heading.textContent = "Fleet groups and nodes"; document.querySelector(".admin-card").append(heading, fleet); }
    const actionList = (id, entries, label, endpoint, method = "PATCH") => {
      const target = document.querySelector(`#${id}`);
      if (!target || !Array.isArray(entries)) return;
      target.parentElement.querySelectorAll(".admin-actions").forEach((item) => item.remove());
      const actions = document.createElement("div");
      actions.className = "admin-actions";
      entries.forEach((entry) => {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = `${label}: ${entry.name || entry.username}`;
        button.addEventListener("click", async () => {
          if (method === "DELETE" && !window.confirm(`Delete ${entry.name || entry.username}?`)) return;
          const payload = method === "PATCH" ? { enabled: !Boolean(entry.enabled) } : undefined;
          const result = await request(`${endpoint}/${entry.id}`, { method, headers: payload ? { "content-type": "application/json" } : undefined, body: payload ? JSON.stringify(payload) : undefined });
          feedback.textContent = result.response.ok ? "Change saved." : result.body.error || "Unable to save.";
          if (result.response.ok) loadAdmin();
        });
        actions.append(button);
        if (id === "users") {
          const reset = document.createElement("button");
          reset.type = "button";
          reset.textContent = `Reset password: ${entry.username}`;
          reset.addEventListener("click", async () => {
            const password = window.prompt("Temporary password (12+ characters):");
            if (!password) return;
            const result = await request(`/api/admin/users/${entry.id}/password`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password }) });
            feedback.textContent = result.response.ok ? "Password reset; user must change it." : result.body.error || "Unable to reset password.";
          });
          actions.append(reset);
        }
      });
      target.after(actions);
    };
    actionList("users", records[0].body, "Toggle", "/api/admin/users");
    actionList("groups", records[1].body.filter((group) => group.name !== "administrators"), "Delete", "/api/admin/groups", "DELETE");
    actionList("admin-apps", records[2].body, "Delete", "/api/admin/apps", "DELETE");
    const feedback = document.querySelector("#admin-feedback");
    document.querySelector("#provider-form")?.remove();
    const providerForm = document.createElement("form");
    providerForm.id = "provider-form";
    providerForm.innerHTML = '<h2>Identity provider</h2><label>Name<input name="name" required></label><label>Issuer URL<input name="issuer" type="url" required></label><label>Client ID<input name="client_id" required></label><label>Redirect URI<input name="redirect_uri" type="url" required></label><label>SOPS secret reference<input name="secret_ref" required></label><label><input name="enabled" type="checkbox"> Enabled</label><button>Save provider</button><pre id="providers">Loading…</pre>';
    document.querySelector(".admin-card").append(providerForm);
    const providers = await request("/api/admin/providers");
    document.querySelector("#providers").textContent = JSON.stringify(providers.body, null, 2);
    const addGroupSelector = (formId) => {
      const form = document.querySelector(formId);
      if (!form || form.querySelector("[name=groupIds]")) return;
      const label = document.createElement("label");
      label.textContent = "Access groups";
      const select = document.createElement("select");
      select.name = "groupIds";
      select.multiple = true;
      records[1].body.forEach((group) => select.add(new Option(group.name, group.id)));
      label.append(select);
      form.insertBefore(label, form.lastElementChild);
    };
    addGroupSelector("#user-form");
    addGroupSelector("#app-form");
    const submit = async (event, endpoint) => {
      event.preventDefault();
      const formData = new FormData(event.target);
      const values = Object.fromEntries(formData);
      values.groupIds = formData.getAll("groupIds").map(Number);
      const result = await request(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(values),
      });
      feedback.textContent = result.response.ok
        ? "Saved."
        : result.body.error || "Unable to save.";
      if (result.response.ok) loadAdmin();
    };
    providerForm.addEventListener("submit", (event) => submit(event, "/api/admin/providers"));
    document
      .querySelector("#app-form")
      .addEventListener("submit", (event) => submit(event, "/api/admin/apps"));
    document
      .querySelector("#group-form")
      .addEventListener("submit", (event) =>
        submit(event, "/api/admin/groups"),
      );
    document
      .querySelector("#user-form")
      .addEventListener("submit", (event) => submit(event, "/api/admin/users"));
  }
  async function loadApps() {
    const result = await request("/api/apps");
    if (!result.response.ok) return;
    const directory = result.body;
    applicationDirectory = directory;
    const target = document.querySelector("#home-app-list");
    target.replaceChildren();
    if (directory.length) {
      const heading = document.createElement("p"); heading.className = "nav-label"; heading.textContent = "AUTHORIZED APPS"; target.append(heading);
    }
    directory.forEach((item) => {
      const button = document.createElement("button");
      button.type = "button"; button.innerHTML = '<span aria-hidden="true">▣</span><span></span>';
      button.lastElementChild.textContent = item.name;
      button.title = item.name;
      button.addEventListener("click", () => openApp(item));
      target.append(button);
    });
    const home = document.querySelector("#home-apps");
    if (home) {
      home.classList.toggle("compact-list", preferences.homeLayout === "list");
      home.replaceChildren();
      if (!directory.length) { const empty = document.createElement("p"); empty.className = "muted"; empty.textContent = "No authorized applications are registered yet."; home.append(empty); }
      directory.forEach((item) => {
        const tile = document.createElement("button"); tile.className = "app-tile"; tile.type = "button";
        const icon = document.createElement("span"); icon.className = "app-icon"; icon.setAttribute("aria-hidden", "true"); icon.textContent = item.icon === "grid" ? "▦" : item.icon;
        const name = document.createElement("strong"); name.textContent = item.name;
        const description = document.createElement("small"); description.textContent = item.description || (item.mode === "embedded" ? "Open in workspace" : "Open application");
        tile.append(icon, name, description); tile.addEventListener("click", () => openApp(item)); home.append(tile);
      });
      const recent = JSON.parse(localStorage.getItem(`hanix-recent-apps:${user.username}`) || "[]").filter((item) => directory.some((current) => current.id === item.id));
      if (recent.length) {
        const heading = document.createElement("p");
        heading.className = "eyebrow recent-heading";
        heading.textContent = "RECENTLY OPENED";
        const list = document.createElement("div");
        list.className = "app-grid recent-apps";
        recent.forEach((item) => { const tile = document.createElement("button"); tile.className = "app-tile"; tile.innerHTML = `<strong></strong><small></small>`; tile.querySelector("strong").textContent = item.name; tile.querySelector("small").textContent = "Resume session"; tile.addEventListener("click", () => openApp(directory.find((current) => current.id === item.id))); list.append(tile); });
        home.before(heading, list);
      }
    }
  }
  const setCollapsed = (value) => {
    document.body.classList.toggle("collapsed", value);
    localStorage.setItem("hanix-sidebar-collapsed", String(value));
    document.querySelector("#collapse").textContent = value ? "›" : "‹";
  };
  const setTheme = (light) => {
    document.body.classList.toggle("light", light);
    preferences.theme = light ? "light" : "dark";
    request("/api/preferences", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(preferences) });
    document.querySelector("#theme").firstChild.textContent = light
      ? "☼ "
      : "◐ ";
  };
  document.querySelectorAll("nav button[data-view]").forEach((button) =>
    button.addEventListener("click", () => {
      document
        .querySelectorAll("nav button[data-view]")
        .forEach((item) => item.classList.toggle("active", item === button));
      render(button.dataset.view);
    }),
  );
  document
    .querySelector("#collapse")
    .addEventListener("click", () =>
      setCollapsed(!document.body.classList.contains("collapsed")),
    );
  document
    .querySelector("#theme")
    .addEventListener("click", () =>
      setTheme(!document.body.classList.contains("light")),
    );
  document
    .querySelector("#profile")
    .addEventListener("click", () => render("profile"));
  document.querySelector("#logout").addEventListener("click", async () => {
    await fetch("/api/logout", { method: "POST" });
    renderLogin();
  });
  document.querySelector("#home-apps-toggle").addEventListener("click", (event) => {
    const list = document.querySelector("#home-app-list");
    const expanded = list.hidden;
    list.hidden = !expanded;
    event.currentTarget.setAttribute("aria-expanded", String(expanded));
    event.currentTarget.setAttribute(
      "aria-label",
      expanded ? "Collapse authorized apps" : "Expand authorized apps",
    );
    event.currentTarget.title = expanded
      ? "Collapse authorized apps"
      : "Expand authorized apps";
    event.currentTarget.textContent = expanded ? "▴" : "▾";
  });
  document.querySelector("#view").addEventListener("change", async (event) => {
    if (event.target.id !== "home-layout") return;
    preferences.homeLayout = event.target.value;
    await request("/api/preferences", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(preferences) });
    document.querySelector("#profile-feedback").textContent = "Preference saved to your account.";
  });
  document.querySelector("#view").addEventListener("click", async (event) => {
    const action = event.target.closest("[data-workspace-action]");
    if (!action) return;
    const kind = action.dataset.workspaceAction;
    if (kind === "new") await createWorkspace();
    if (kind === "folder") await createWorkspaceFolder();
    if (kind === "open") { selectedWorkspace = workspaceState.workspaces.find((item) => String(item.id) === action.dataset.id); render("workspaces"); }
  });
  setCollapsed(localStorage.getItem("hanix-sidebar-collapsed") === "true");
  request("/api/preferences").then((result) => {
    preferences = result.response.ok ? result.body : {};
    setTheme(preferences.theme === "light");
    const home = document.querySelector("#home-apps");
    if (home) home.classList.toggle("compact-list", preferences.homeLayout === "list");
    const layout = document.querySelector("#home-layout");
    if (layout) layout.value = preferences.homeLayout || "cards";
  });
  render("home");

  async function loadWorkspaces() {
    const sequence = ++workspaceLoadSequence;
    const result = await request("/api/workspaces");
    if (!result.response.ok || sequence !== workspaceLoadSequence) return;
    workspaceState = result.body;
    const liveFrameKeys = new Set(workspaceState.workspaces.flatMap((workspace) => workspace.layout
      .filter((element) => element.type === "app")
      .map((element) => `${workspace.id}:${element.id}`)));
    for (const [key, frame] of workspaceFrames) {
      if (liveFrameKeys.has(key)) continue;
      frame.remove();
      workspaceFrames.delete(key);
    }
    if (selectedWorkspace) selectedWorkspace = workspaceState.workspaces.find((item) => String(item.id) === String(selectedWorkspace.id)) ?? null;
    renderWorkspaceNavigation();
    const cards = document.querySelector("#home-workspaces");
    if (cards) {
      cards.replaceChildren(...workspaceState.workspaces.map((workspace) => {
        const card = document.createElement("button");
        card.className = "workspace-card";
        card.dataset.workspaceAction = "open";
        card.dataset.id = workspace.id;
        card.innerHTML = `<strong></strong><span></span><small></small>`;
        card.querySelector("strong").textContent = workspace.name;
        card.querySelector("span").textContent = workspaceState.groups.find((group) => group.id === workspace.groupId)?.name ?? "Unfiled";
        card.querySelector("small").textContent = `${workspace.layout.length} items`;
        return card;
      }));
      if (!workspaceState.workspaces.length) cards.innerHTML = '<p class="muted">Create a workspace to arrange apps and widgets.</p>';
    }
    const controls = document.querySelector("#workspace-controls");
    if (controls) renderWorkspaceEditor(controls, document.querySelector("#workspace-editor"));
  }

  function renderWorkspaceNavigation() {
    const target = document.querySelector("#workspace-nav");
    target.replaceChildren();
    if (workspaceState.workspaces.length) {
      const label = document.createElement("p"); label.className = "nav-label"; label.textContent = "WORKSPACES"; target.append(label);
    }
    const appendGroup = (group, depth = 0) => {
      const expanded = !collapsedFolders.has(group.id);
      const heading = document.createElement("button"); heading.type = "button"; heading.className = "workspace-folder-label"; heading.style.paddingLeft = `${12 + depth * 12}px`; heading.textContent = `${expanded ? "▾" : "▸"} ${group.name}`; heading.setAttribute("aria-expanded", String(expanded));
      heading.addEventListener("click", () => { if (expanded) collapsedFolders.add(group.id); else collapsedFolders.delete(group.id); renderWorkspaceNavigation(); }); target.append(heading);
      if (expanded) {
        for (const child of workspaceState.groups.filter((item) => item.parentId === group.id)) appendGroup(child, depth + 1);
        for (const workspace of workspaceState.workspaces.filter((item) => item.groupId === group.id)) appendWorkspaceLink(target, workspace);
      }
    };
    for (const group of workspaceState.groups.filter((item) => !item.parentId)) appendGroup(group);
    for (const workspace of workspaceState.workspaces.filter((item) => !item.groupId)) appendWorkspaceLink(target, workspace);
  }

  function appendWorkspaceLink(target, workspace) {
    const button = document.createElement("button");
    button.type = "button"; button.className = "workspace-link"; button.textContent = `▱ ${workspace.name}`; button.title = workspace.name; button.setAttribute("aria-label", `Open workspace ${workspace.name}`);
    button.setAttribute("aria-current", String(selectedWorkspace?.id === workspace.id));
    button.addEventListener("click", () => { selectedWorkspace = workspace; document.querySelectorAll("nav button[data-view]").forEach((item) => item.classList.toggle("active", item.dataset.view === "workspaces")); render("workspaces"); });
    target.append(button);
  }

  async function createWorkspace() {
    const name = window.prompt("Workspace name");
    if (!name?.trim()) return;
    const result = await request("/api/workspaces", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, layout: [] }) });
    if (!result.response.ok) return window.alert(result.body.error || "Could not create workspace.");
    const created = result.body;
    await loadWorkspaces();
    selectedWorkspace = workspaceState.workspaces.find((workspace) => String(workspace.id) === String(created.id)) ?? created;
    render("workspaces");
  }

  async function createWorkspaceFolder() {
    const name = window.prompt("Folder name");
    if (!name?.trim()) return;
    const result = await request("/api/workspaces/groups", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) });
    if (!result.response.ok) return window.alert(result.body.error || "Could not create folder.");
    await loadWorkspaces();
  }

  function renderWorkspaceEditor(controls, editor) {
    parkWorkspaceFrames();
    controls.replaceChildren(); editor.replaceChildren();
    if (!selectedWorkspace && workspaceState.workspaces.length) selectedWorkspace = workspaceState.workspaces[0];
    const selector = document.createElement("select"); selector.setAttribute("aria-label", "Selected workspace");
    workspaceState.workspaces.forEach((workspace) => selector.add(new Option(workspace.name, workspace.id, false, selectedWorkspace?.id === workspace.id)));
    selector.addEventListener("change", () => { selectedWorkspace = workspaceState.workspaces.find((workspace) => String(workspace.id) === selector.value); renderWorkspace("workspaces"); });
    controls.append(selector);
    if (selectedWorkspace) {
      const folderSelect = document.createElement("select"); folderSelect.setAttribute("aria-label", "Workspace folder"); folderSelect.add(new Option("Unfiled", ""));
      workspaceState.groups.forEach((group) => folderSelect.add(new Option(group.name, group.id, false, group.id === selectedWorkspace.groupId)));
      folderSelect.addEventListener("change", () => saveWorkspace({ groupId: folderSelect.value || null })); controls.append(folderSelect);
      for (const [label, delta] of [["Move workspace earlier", -1], ["Move workspace later", 1]]) {
        const button = document.createElement("button"); button.type = "button"; button.textContent = label;
        button.addEventListener("click", async () => { const peers = workspaceState.workspaces.filter((item) => item.groupId === selectedWorkspace.groupId).sort((a, b) => a.sortOrder - b.sortOrder); const index = peers.findIndex((item) => item.id === selectedWorkspace.id); const other = peers[index + delta]; if (!other) return; await request(`/api/workspaces/${selectedWorkspace.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ sortOrder: other.sortOrder }) }); await request(`/api/workspaces/${other.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ sortOrder: selectedWorkspace.sortOrder }) }); await loadWorkspaces(); });
        controls.append(button);
      }
    }
    const create = document.createElement("button"); create.type = "button"; create.textContent = "New workspace"; create.dataset.workspaceAction = "new"; controls.append(create);
    const folder = document.createElement("button"); folder.type = "button"; folder.textContent = "New folder"; folder.dataset.workspaceAction = "folder"; controls.append(folder);
    if (!selectedWorkspace) { editor.innerHTML = '<div class="card"><p class="muted">Create a workspace to get started.</p></div>'; return; }
    if (workspaceState.groups.length) {
      const folders = document.createElement("section"); folders.className = "folder-management";
      const heading = document.createElement("h2"); heading.textContent = "Folders"; folders.append(heading);
      workspaceState.groups.forEach((group) => {
        const row = document.createElement("div"); row.className = "folder-row";
        const label = document.createElement("strong"); label.textContent = group.name;
        const subfolder = document.createElement("button"); subfolder.type = "button"; subfolder.textContent = "Add subfolder"; subfolder.addEventListener("click", async () => { const name = window.prompt("Subfolder name"); if (!name?.trim()) return; const result = await request("/api/workspaces/groups", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, parentId: group.id }) }); if (!result.response.ok) window.alert(result.body.error || "Could not create subfolder."); await loadWorkspaces(); });
        const rename = document.createElement("button"); rename.type = "button"; rename.textContent = "Rename"; rename.addEventListener("click", async () => { const name = window.prompt("Folder name", group.name); if (!name?.trim()) return; await request(`/api/workspaces/groups/${group.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) }); await loadWorkspaces(); });
        const remove = document.createElement("button"); remove.type = "button"; remove.textContent = "Delete folder"; remove.addEventListener("click", async () => { if (!window.confirm(`Delete folder ${group.name}? Workspaces will be unfiled.`)) return; await request(`/api/workspaces/groups/${group.id}`, { method: "DELETE" }); await loadWorkspaces(); });
        const move = (delta) => async () => { const peers = workspaceState.groups.filter((item) => item.parentId === group.parentId).sort((a, b) => a.sortOrder - b.sortOrder); const index = peers.findIndex((item) => item.id === group.id); const other = peers[index + delta]; if (!other) return; await request(`/api/workspaces/groups/${group.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: group.name, parentId: group.parentId, sortOrder: other.sortOrder }) }); await request(`/api/workspaces/groups/${other.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: other.name, parentId: other.parentId, sortOrder: group.sortOrder }) }); await loadWorkspaces(); };
        const earlier = document.createElement("button"); earlier.type = "button"; earlier.textContent = "Move up"; earlier.setAttribute("aria-label", `Move ${group.name} earlier`); earlier.addEventListener("click", move(-1));
        const later = document.createElement("button"); later.type = "button"; later.textContent = "Move down"; later.setAttribute("aria-label", `Move ${group.name} later`); later.addEventListener("click", move(1));
        row.append(label, subfolder, rename, earlier, later, remove); folders.append(row);
      });
      renderWorkspace("workspaces").then(() => editor.append(folders));
    } else {
      renderWorkspace("workspaces");
    }
  }

  async function renderWorkspace(viewName) {
    const target = document.querySelector("#workspace-editor");
    if (!target || !selectedWorkspace) return;
    const directory = applicationDirectory.length ? applicationDirectory : (await request("/api/apps")).body;
    applicationDirectory = directory;
    target.innerHTML = `<div class="workspace-heading"><div><p class="eyebrow">WORKSPACE</p><h2 id="workspace-title"></h2></div><div class="workspace-actions"><button id="rename-workspace">Rename</button><button id="add-app-pane">Add app</button><button id="add-widget-pane">Add widget</button><button id="delete-workspace" class="danger">Delete</button></div></div><div id="workspace-elements" class="workspace-elements"></div><p id="workspace-feedback" class="muted" role="status"></p>`;
    const title = target.querySelector("#workspace-title"); title.textContent = selectedWorkspace.name;
    target.querySelector("#rename-workspace").addEventListener("click", async () => {
      const name = window.prompt("Workspace name", selectedWorkspace.name); if (!name?.trim()) return;
      await saveWorkspace({ name });
    });
    target.querySelector("#delete-workspace").addEventListener("click", async () => {
      if (!window.confirm(`Delete workspace ${selectedWorkspace.name}?`)) return;
      await request(`/api/workspaces/${selectedWorkspace.id}`, { method: "DELETE" }); selectedWorkspace = null; await loadWorkspaces();
    });
    target.querySelector("#add-widget-pane").addEventListener("click", async () => {
      const type = window.prompt("Widget type: clock, rss, notifications, calendar, grafana", "clock");
      if (!type) return;
      const widgetType = type.toLowerCase();
      let config = {};
      if (["rss", "calendar", "grafana"].includes(widgetType)) {
        const url = window.prompt(`${widgetType === "grafana" ? "Approved Grafana panel" : `${widgetType} feed`} HTTPS URL`);
        if (!url?.trim()) return;
        config = { url: url.trim() };
      }
      const layout = [...selectedWorkspace.layout, { id: `widget-${crypto.randomUUID().slice(0, 8)}`, type: "widget", widgetType, config, x: (selectedWorkspace.layout.length % 2) * 6, y: Math.floor(selectedWorkspace.layout.length / 2) * 4, w: 6, h: 4 }];
      await saveWorkspace({ layout });
    });
    target.querySelector("#add-app-pane").addEventListener("click", async () => {
      if (!directory.length) return;
      const selected = window.prompt(`Choose an app ID:\n${directory.map((item) => `${item.id}: ${item.name}`).join("\n")}`);
      const item = directory.find((app) => String(app.id) === selected);
      if (!item) return;
      const layout = [...selectedWorkspace.layout, { id: `app-${crypto.randomUUID().slice(0, 8)}`, type: "app", appId: Number(item.id), x: (selectedWorkspace.layout.length % 2) * 6, y: Math.floor(selectedWorkspace.layout.length / 2) * 4, w: 6, h: 4 }];
      await saveWorkspace({ layout });
    });
    const elements = target.querySelector("#workspace-elements");
    elements.replaceChildren(...selectedWorkspace.layout.map((element, index) => {
      const pane = document.createElement("article"); pane.className = `workspace-pane${element.minimized ? " minimized" : ""}${element.maximized ? " maximized" : ""}`;
      pane.style.gridColumn = element.maximized ? "1 / -1" : `${element.x + 1} / span ${element.w}`;
      pane.style.gridRow = element.maximized ? "1 / span 4" : `${element.y + 1} / span ${element.h}`;
      const label = element.type === "app" ? directory.find((item) => Number(item.id) === element.appId)?.name ?? "App unavailable" : element.widgetType;
      pane.innerHTML = `<header><strong></strong><div class="pane-tools"><button data-action="up" aria-label="Move earlier">↑</button><button data-action="down" aria-label="Move later">↓</button><button data-action="smaller" aria-label="Make smaller">−</button><button data-action="larger" aria-label="Make larger">+</button><button data-action="minimize" aria-label="Minimize pane">_</button><button data-action="maximize" aria-label="Maximize pane">□</button><button data-action="remove" aria-label="Remove pane">×</button></div></header><div class="pane-content"></div>`;
      pane.querySelector("header strong").textContent = label;
      const content = pane.querySelector(".pane-content");
      if (element.type === "widget" && element.widgetType === "clock") content.innerHTML = '<div class="clock-widget"><time data-widget-clock></time><span>Local time</span></div>';
      else if (element.type === "widget" && element.widgetType === "notifications") {
        const alerts = directory.filter((item) => item.registryManaged && item.health !== "healthy");
        const heading = document.createElement("strong"); heading.textContent = "Service notifications";
        const list = document.createElement("ul"); list.className = "notification-list";
        if (!alerts.length) { const item = document.createElement("li"); item.textContent = "No reported HaNix app warnings."; list.append(item); }
        for (const item of alerts) { const entry = document.createElement("li"); entry.textContent = `${item.name}: ${item.health || "unknown"}${item.nodeId ? ` on ${item.nodeId}` : ""}`; list.append(entry); }
        content.append(heading, list);
      }
      else if (element.type === "widget" && ["rss", "calendar"].includes(element.widgetType)) {
        const loading = document.createElement("p"); loading.className = "muted"; loading.textContent = `Loading ${element.widgetType}…`; content.append(loading);
        loadRemoteWidget(element, content);
      }
      else if (element.type === "widget" && element.widgetType === "grafana") {
        const frame = document.createElement("iframe"); frame.src = element.config.url; frame.title = "Approved Grafana panel"; frame.loading = "lazy"; frame.referrerPolicy = "no-referrer"; frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms allow-popups"); content.append(frame);
      }
      else if (element.type === "widget") content.innerHTML = `<div class="widget-empty"><strong></strong><p></p></div>`, content.querySelector("strong").textContent = label, content.querySelector("p").textContent = "This widget type is not supported.";
      else {
        const appItem = directory.find((item) => Number(item.id) === element.appId);
        if (appItem?.mode === "embedded") {
          const frameKey = `${selectedWorkspace.id}:${element.id}`;
          let frame = workspaceFrames.get(frameKey);
          if (frame && frame.dataset.appId !== String(appItem.id)) {
            frame.remove();
            workspaceFrames.delete(frameKey);
            frame = null;
          }
          if (!frame) {
            frame = document.createElement("iframe"); frame.src = `/api/apps/${appItem.id}/frame`; frame.title = appItem.name; frame.loading = "lazy"; frame.referrerPolicy = "no-referrer"; frame.dataset.workspaceFrame = frameKey; frame.dataset.appId = String(appItem.id);
            workspaceFrames.set(frameKey, frame);
          }
          content.append(frame);
        } else {
          const link = document.createElement("a"); link.href = appItem?.url ?? "#"; link.target = "_blank"; link.rel = "noopener noreferrer"; link.textContent = appItem ? `Open ${appItem.name} in a new tab` : "App access is unavailable"; content.append(link);
        }
      }
      pane.querySelectorAll("[data-action]").forEach((button) => button.addEventListener("click", async () => {
        const layout = [...selectedWorkspace.layout]; const current = layout[index]; const action = button.dataset.action;
        if (action === "remove") layout.splice(index, 1);
        if (action === "up" && index > 0) {
          const previous = layout[index - 1];
          [previous.x, current.x] = [current.x, previous.x];
          [previous.y, current.y] = [current.y, previous.y];
          [layout[index - 1], layout[index]] = [current, previous];
        }
        if (action === "down" && index < layout.length - 1) {
          const next = layout[index + 1];
          [next.x, current.x] = [current.x, next.x];
          [next.y, current.y] = [current.y, next.y];
          [layout[index + 1], layout[index]] = [current, next];
        }
        if (action === "smaller") { current.w = Math.max(1, current.w - 1); current.h = Math.max(1, current.h - 1); }
        if (action === "larger") { current.w = Math.min(12 - current.x, current.w + 1); current.h = Math.min(12, current.h + 1); }
        if (["up", "down"].includes(action)) layout.forEach((item) => { item.w = Math.min(item.w, 12 - item.x); item.h = Math.min(item.h, 12 - item.y); });
        if (action === "minimize") current.minimized = !current.minimized;
        if (action === "maximize") current.maximized = !current.maximized;
        await saveWorkspace({ layout });
      }));
      return pane;
    }));
  }

  async function loadRemoteWidget(element, target) {
    const endpoint = element.widgetType === "rss" ? "rss" : "calendar";
    const result = await request(`/api/widgets/${endpoint}?url=${encodeURIComponent(element.config.url)}`);
    target.replaceChildren();
    if (!result.response.ok) { const unavailable = document.createElement("p"); unavailable.className = "muted"; unavailable.textContent = result.body.error || "Source unavailable."; target.append(unavailable); return; }
    const entries = element.widgetType === "rss" ? result.body.entries : result.body.events;
    if (!entries?.length) { const empty = document.createElement("p"); empty.className = "muted"; empty.textContent = "No items were returned."; target.append(empty); return; }
    const list = document.createElement("ul"); list.className = "widget-items";
    for (const record of entries) {
      const item = document.createElement("li");
      if (element.widgetType === "rss" && record.url) {
        const link = document.createElement("a"); link.href = record.url; link.target = "_blank"; link.rel = "noopener noreferrer"; link.textContent = record.title; item.append(link);
        if (record.published) { const date = document.createElement("small"); date.textContent = record.published; item.append(date); }
      } else {
        const summary = document.createElement("strong"); summary.textContent = record.summary; item.append(summary);
        const date = document.createElement("small"); date.textContent = record.start; item.append(date);
      }
      list.append(item);
    }
    target.append(list);
  }

  async function saveWorkspace(changes) {
    const result = await request(`/api/workspaces/${selectedWorkspace.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(changes) });
    const feedback = document.querySelector("#workspace-feedback");
    if (!result.response.ok) { if (feedback) feedback.textContent = result.body.error || "Could not save workspace."; return; }
    selectedWorkspace = result.body; await loadWorkspaces();
  }
}

fetch("/api/me").then(async (response) => {
  if (!response.ok) return renderLogin();
  const user = await response.json();
  if (user.mustChange) return renderPasswordChange();
  startShell(user);
});
setInterval(async () => {
  const target = document.querySelector("#snapshot");
  if (!target) return;
  if (window.hanixStatusAt && Date.now() - window.hanixStatusAt > 6000) {
    const liveState = document.querySelector("#status-live-state");
    if (liveState) liveState.textContent = "Telemetry stale; retaining the last observation and retrying.";
  }
  await window.hanixRefreshStatus?.();
}, 3000);
