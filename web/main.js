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
  app.innerHTML = `<aside class="sidebar"><div class="brand"><span>H</span><strong>HaNix</strong><button id="collapse" aria-label="Collapse sidebar" title="Collapse sidebar">‹</button></div><nav aria-label="Primary navigation"><button class="active" data-view="home" title="Home">⌂ <span>Home</span></button><button data-view="status" title="Cluster status">▦ <span>Cluster status</span></button>${user.role === "administrator" ? '<button data-view="admin" title="Administration">⚙ <span>Administration</span></button>' : ""}<div id="apps-nav"></div></nav><div class="account"><button id="theme" aria-label="Toggle theme" title="Toggle theme">◐ <span>Theme</span></button><button id="profile" aria-label="Open profile" title="Open profile">◯ <span>${user.username}</span></button><button id="logout" aria-label="Sign out" title="Sign out">↪ <span>Sign out</span></button></div></aside><main class="workspace"><section id="view"></section><section id="apps" hidden></section></main>`;
  const view = document.querySelector("#view");
  const apps = document.querySelector("#apps");
  const opened = new Map();
  const render = (name) => {
    view.hidden = false;
    apps.hidden = true;
    view.innerHTML =
      name === "status"
        ? `<div class="page-heading"><p class="eyebrow">OPERATIONS</p><h1>Cluster status</h1><p id="status-live-state" class="muted">Connecting to live telemetry…</p></div><div class="card"><p class="eyebrow">NODES</p><div id="status-cards" class="status-grid" aria-live="polite">Loading…</div></div><div class="card"><p class="eyebrow">INFRASTRUCTURE</p><div id="infra-cards" class="status-grid" aria-live="polite">Loading…</div></div><div class="card"><p class="eyebrow">APPLICATIONS</p><div id="app-status-cards" class="status-grid" aria-live="polite">Loading…</div></div><div class="card"><p class="eyebrow">OBSERVATION SNAPSHOT</p><pre id="snapshot" aria-live="polite">Loading…</pre></div>`
        : name === "admin"
          ? `<div class="page-heading"><p class="eyebrow">CONTROL</p><h1>Administration</h1></div><div class="card admin-card"><p class="eyebrow">USER ADMINISTRATION</p><h2>Create user</h2><form id="user-form"><label>Username<input name="username" required></label><label>Temporary password<input name="password" type="password" minlength="12" required></label><label>Role<select name="role"><option>viewer</option><option>operator</option><option>administrator</option></select></label><button>Create user</button></form><p class="eyebrow">APPLICATION DIRECTORY</p><h2>Register application</h2><form id="app-form"><label>Name<input name="name" required></label><label>Description<input name="description"></label><label>URL<input name="url" type="url" required></label><label>Source<select name="source"><option value="custom">Custom URL</option><option value="hanix-registry">HaNix registry</option><option value="kubernetes">Kubernetes endpoint</option></select></label><label>Mode<select name="mode"><option value="embedded">Embedded</option><option value="external">External link</option></select></label><label>Icon<input name="icon" value="grid"></label><label><input name="monitor" type="checkbox"> Monitor availability</label><button>Save application</button></form><h2>Access group</h2><form id="group-form"><label>Name<input name="name" required></label><label>Role<select name="role"><option>viewer</option><option>operator</option><option>administrator</option></select></label><button>Save group</button></form><p id="admin-feedback" class="muted" role="status"></p><h2>Users</h2><pre id="users">Loading…</pre><h2>Groups</h2><pre id="groups">Loading…</pre><h2>Applications</h2><pre id="admin-apps">Loading…</pre><h2>Audit log</h2><pre id="audit">Loading…</pre></div>`
          : name === "profile"
            ? `<div class="page-heading"><p class="eyebrow">PERSONAL SETTINGS</p><h1>Profile</h1></div><div class="card"><h2>${user.username}</h2><p class="muted">Theme and navigation preferences are saved on this browser.</p><button id="profile-logout">Sign out</button></div>`
            : `<div class="page-heading"><p class="eyebrow">OVERVIEW</p><h1>Home</h1><p class="muted">Your authorized HaNix applications</p></div><div class="card"><p class="eyebrow">APPLICATIONS</p><div id="home-apps" class="app-grid"><p class="muted">Loading applications…</p></div></div>`;
    if (name === "status") refresh();
    if (name === "admin") loadAdmin();
    if (name === "home") loadApps();
    if (name === "profile") document.querySelector("#profile-logout")?.addEventListener("click", () => document.querySelector("#logout").click());
  };
  const remember = (item) => {
    const key = "hanix-recent-apps";
    const entries = JSON.parse(localStorage.getItem(key) || "[]").filter(
      (entry) => entry.id !== item.id,
    );
    entries.unshift(item);
    localStorage.setItem(key, JSON.stringify(entries.slice(0, 5)));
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
    const target = document.querySelector("#apps-nav");
    target.innerHTML = directory.length
      ? `<p class="nav-label">APPLICATIONS</p>`
      : "";
    directory.forEach((item) => {
      const button = document.createElement("button");
      button.innerHTML = `▣ <span>${item.name}</span>`;
      button.title = item.name;
      button.addEventListener("click", () => openApp(item));
      target.append(button);
    });
    const home = document.querySelector("#home-apps");
    if (home) {
      home.innerHTML = directory.length
        ? directory
            .map(
              (item) =>
                `<button class="app-tile" data-app="${item.id}"><strong>${item.name}</strong><small>${item.description || item.mode}</small></button>`,
            )
            .join("")
        : `<p class="muted">No authorized applications are registered yet.</p>`;
      directory.forEach((item) =>
        home
          .querySelector(`[data-app="${item.id}"]`)
          ?.addEventListener("click", () => openApp(item)),
      );
      const recent = JSON.parse(localStorage.getItem("hanix-recent-apps") || "[]").filter((item) => directory.some((current) => current.id === item.id));
      if (recent.length) {
        const heading = document.createElement("p");
        heading.className = "eyebrow recent-heading";
        heading.textContent = "RECENTLY OPENED";
        const list = document.createElement("div");
        list.className = "app-grid recent-apps";
        recent.forEach((item) => { const tile = document.createElement("button"); tile.className = "app-tile"; tile.innerHTML = `<strong></strong><small></small>`; tile.querySelector("strong").textContent = item.name; tile.querySelector("small").textContent = "Resume session"; tile.addEventListener("click", () => openApp(item)); list.append(tile); });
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
    localStorage.setItem("hanix-theme", light ? "light" : "dark");
    document.querySelector("#theme").firstChild.textContent = light
      ? "☼ "
      : "◐ ";
  };
  document.querySelectorAll("nav > button[data-view]").forEach((button) =>
    button.addEventListener("click", () => {
      document
        .querySelectorAll("nav > button[data-view]")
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
  setCollapsed(localStorage.getItem("hanix-sidebar-collapsed") === "true");
  const savedTheme = localStorage.getItem("hanix-theme");
  const systemTheme = window.matchMedia("(prefers-color-scheme: light)");
  setTheme(savedTheme ? savedTheme === "light" : systemTheme.matches);
  if (!savedTheme) systemTheme.addEventListener("change", (event) => setTheme(event.matches));
  render("home");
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
