// The dashboard. Event contents come from whoever sent them, so they only ever reach the
// page as text: this file never sets innerHTML.

const $ = (id) => document.getElementById(id);

/** Builds an element: el("td", { class: "x" }, "text", child). */
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) node.append(c instanceof Node ? c : String(c));
  return node;
}

async function api(path, { method = "GET", body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = res.status === 204 ? null : await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data?.error ?? "Something went wrong."), { status: res.status });
  return data;
}

const time = (t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
/** A destination's name without the part in brackets, to fit in a chip. */
const short = (name = "") => name.replace(/\s*\(.*\)$/, "");
const STATUS = { pending: "waiting", in_flight: "sending", succeeded: "delivered", failed: "refused", dead: "gave up" };

function copyButton(text) {
  return el("button", { class: "quiet small", onclick: (e) => navigator.clipboard.writeText(text).then(() => (e.target.textContent = "Copied")) }, "Copy");
}

/* ---------------- Landing ---------------- */

$("start").addEventListener("click", async () => {
  $("start").disabled = true;
  try {
    const { token } = await api("/api/workspaces", { method: "POST", body: {} });
    sessionStorage.setItem("hookyard-token", token);
    await showApp();
  } catch (err) {
    $("start-error").textContent = err.message;
    $("start-error").hidden = false;
    $("start").disabled = false;
  }
});

/* ---------------- Workspace ---------------- */

let state = null;
let selected = null;

function renderSources() {
  $("sources").replaceChildren(
    ...state.sources.map((s) =>
      el(
        "div",
        { class: "card" },
        el("div", { class: "row" }, el("b", {}, s.name), el("span", { class: "badge" }, s.provider)),
        el("label", { class: "small muted" }, "Address"),
        el("div", { class: "copy" }, el("code", {}, s.ingestUrl), copyButton(s.ingestUrl)),
        s.secret && el("label", { class: "small muted" }, "Signing secret"),
        s.secret && el("div", { class: "copy" }, el("code", { class: "secret" }, s.secret), copyButton(s.secret)),
        el(
          "button",
          {
            class: "primary",
            onclick: async (e) => {
              e.target.disabled = true;
              await api(`/api/sources/${s.id}/test`, { method: "POST", body: {} }).catch((err) => alert(err.message));
              e.target.disabled = false;
              refresh();
            },
          },
          "Send a test event",
        ),
      ),
    ),
  );
}

function renderDestinations() {
  $("destinations").replaceChildren(
    ...state.destinations.map((d) =>
      el(
        "div",
        { class: `card ${d.active ? "" : "off"}` },
        el("div", { class: "row" }, el("b", {}, d.name), el("span", { class: "badge" }, d.kind === "cli" ? "CLI" : "HTTP")),
        d.url && el("code", { class: "small" }, d.url),
        el("label", { class: "small muted" }, "Hookyard signs what it sends with"),
        el("div", { class: "copy" }, el("code", { class: "secret" }, d.signingSecret), copyButton(d.signingSecret)),
        el(
          "div",
          { class: "row" },
          el("span", { class: "small muted" }, `Up to ${d.maxAttempts} attempts`),
          el(
            "button",
            {
              class: "quiet small",
              onclick: async () => {
                await api(`/api/destinations/${d.id}`, { method: "PATCH", body: { active: !d.active } });
                refresh();
              },
            },
            d.active ? "Pause" : "Resume",
          ),
        ),
      ),
    ),
  );
}

function renderCli() {
  const token = sessionStorage.getItem("hookyard-token");
  $("cli").textContent = token
    ? `npm run cli -- listen --server ${location.origin} --token ${token} --forward http://localhost:3000/webhooks`
    : "Your token was shown when the workspace was created. Create a new one to see the command.";
}

function renderEvents() {
  const sourceName = Object.fromEntries(state.sources.map((s) => [s.id, s.name]));
  const destName = Object.fromEntries(state.destinations.map((d) => [d.id, d.name]));
  $("no-events").hidden = state.events.length > 0;
  $("events").replaceChildren(
    ...state.events.map((e) =>
      el(
        "tr",
        { class: e.id === selected ? "selected" : "", tabindex: "0", onclick: () => select(e.id), onkeydown: (k) => k.key === "Enter" && select(e.id) },
        el("td", {}, time(e.receivedAt)),
        el("td", {}, sourceName[e.sourceId] ?? ""),
        el("td", {}, e.verified ? el("span", { class: "chip ok" }, "valid") : el("span", { class: "chip bad", title: e.verifyError ?? "" }, "rejected")),
        el(
          "td",
          {},
          e.deliveries.map((d) =>
            el("span", { class: `chip ${d.status}` }, `${short(destName[d.destinationId])}: ${STATUS[d.status]}${d.attempts > 1 ? ` (${d.attempts} tries)` : ""}`),
          ),
        ),
      ),
    ),
  );
}

async function select(id) {
  selected = id;
  renderEvents();
  const e = await api(`/api/events/${id}`);
  $("detail").hidden = false;
  $("detail-title").textContent = `Event ${e.id.slice(0, 8)}`;
  $("detail-meta").textContent = `${e.method} at ${new Date(e.receivedAt).toLocaleString()} · ${e.verified ? "signature valid" : `rejected: ${e.verifyError}`}`;
  $("detail-headers").textContent = Object.entries(e.headers).map(([k, v]) => `${k}: ${v}`).join("\n");
  let body = e.bodyIsText ? e.body : "(binary body)";
  try {
    body = JSON.stringify(JSON.parse(e.body), null, 2);
  } catch {}
  $("detail-body").textContent = body;
  $("replay").hidden = !e.verified;
  $("replay").onclick = async () => {
    await api(`/api/events/${id}/replay`, { method: "POST", body: {} }).catch((err) => alert(err.message));
    refresh();
  };
  $("detail-deliveries").replaceChildren(
    ...e.deliveries.map((d) =>
      el(
        "div",
        { class: "card" },
        el("div", { class: "row" }, el("b", {}, d.destination), el("span", { class: `chip ${d.status}` }, STATUS[d.status])),
        d.status === "pending" && d.attempts > 0 && el("p", { class: "small muted" }, `Next try at ${time(d.nextAttemptAt)}`),
        el(
          "ol",
          { class: "attempts" },
          d.attempts_log.map((a) =>
            el("li", {}, `${time(a.at)} · `, a.status ? el("b", {}, a.status) : el("b", { class: "bad-text" }, a.error ?? "no answer"), ` · ${a.ms} ms`, a.response && el("code", { class: "small" }, ` ${a.response.slice(0, 120)}`)),
          ),
        ),
      ),
    ),
  );
}

async function refresh() {
  try {
    state = await api("/api/workspace");
  } catch (err) {
    if (err.status === 401) return showLanding();
    $("live").textContent = "Couldn't refresh. Retrying...";
    return;
  }
  $("live").textContent = "Updates every 2 seconds";
  $("expiry").textContent = state.expiresAt ? `Demo workspace, deleted at ${new Date(state.expiresAt).toLocaleString()}.` : "";
  renderSources();
  renderDestinations();
  renderEvents();
  if (selected) select(selected).catch(() => {});
}

$("add-destination").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  $("destination-error").hidden = true;
  try {
    await api("/api/destinations", { method: "POST", body: { sourceId: state.sources[0].id, name: f.get("name"), kind: "http", url: f.get("url") } });
    e.target.reset();
    refresh();
  } catch (err) {
    $("destination-error").textContent = err.message;
    $("destination-error").hidden = false;
  }
});

$("rotate").addEventListener("click", async () => {
  const { token } = await api("/api/token", { method: "POST", body: {} });
  sessionStorage.setItem("hookyard-token", token);
  renderCli();
});

function showLanding() {
  $("app").hidden = true;
  $("landing").hidden = false;
}

let timer = null;
async function showApp() {
  $("landing").hidden = true;
  $("app").hidden = false;
  renderCli();
  await refresh();
  clearInterval(timer);
  timer = setInterval(() => document.visibilityState === "visible" && refresh(), 2000);
}

api("/api/session").then((s) => (s.signedIn ? showApp() : showLanding()), showLanding);
