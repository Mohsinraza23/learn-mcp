import { ACCEPT_INVITATION_PAGE, CONSENT_PAGE, SELECT_COMPANY_PAGE, SIGN_IN_PAGE } from "./config";

// The three small pages a person sees when they add this server as a connector
// in Claude or ChatGPT: sign in (or create an account), pick a company if they
// have more than one, then allow or deny the app. A fourth,
// /accept-invitation, is where someone accepts an invitation from invite_member.
//
// Better Auth sends the browser to each page with a signed copy of the OAuth
// request in the query string. Each page sends that back as oauth_query, and
// Better Auth checks the signature, so a page can't change what was asked for.
// The pages build no HTML from data: anything shown (the app's name, company
// names) is set with textContent, so it can't inject markup.

// The part of this page's query string that Better Auth signed: sig plus the
// parameters it lists in ba_param. Mirrors buildSignedOAuthQuery in
// @better-auth/oauth-provider's browser client.
const SHARED_SCRIPT = `
const params = new URLSearchParams(location.search);
function signedQuery() {
  const names = new Set(params.getAll("ba_param"));
  const signed = new URLSearchParams();
  for (const [key, value] of params) {
    if (key === "sig" || key === "ba_param" || names.has(key)) signed.append(key, value);
  }
  return signed.toString();
}
const errorBox = document.getElementById("error");
function showError(text) { errorBox.textContent = text; errorBox.hidden = false; }
async function api(path, body) {
  const response = await fetch("/api/auth" + path, body === undefined
    ? { credentials: "same-origin" }
    : { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error((data && (data.message || data.error_description || data.error)) || "Something went wrong (" + response.status + ").");
  return data;
}
// Better Auth answers the last step of each page with { redirect: true, url }.
function follow(data) {
  if (data && data.url) location.assign(data.url);
  else showError("The sign-in flow could not continue. Go back to the app and connect again.");
}
`;

const SIGN_IN_SCRIPT = `
const form = document.getElementById("form");
const nameRow = document.getElementById("name-row");
const toggle = document.getElementById("toggle");
const submit = document.getElementById("submit");
let creating = false;
toggle.addEventListener("click", () => {
  creating = !creating;
  nameRow.hidden = !creating;
  document.getElementById("name").required = creating;
  submit.textContent = creating ? "Create account" : "Sign in";
  toggle.textContent = creating ? "I already have an account" : "Create an account";
});
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  submit.disabled = true;
  errorBox.hidden = true;
  const email = document.getElementById("email").value;
  const password = document.getElementById("password").value;
  try {
    const body = creating
      ? { name: document.getElementById("name").value, email, password, oauth_query: signedQuery() }
      : { email, password, oauth_query: signedQuery() };
    follow(await api(creating ? "/sign-up/email" : "/sign-in/email", body));
  } catch (error) {
    showError(error.message);
    submit.disabled = false;
  }
});
`;

const SELECT_COMPANY_SCRIPT = `
const list = document.getElementById("companies");
(async () => {
  try {
    const companies = await api("/organization/list");
    for (const company of companies) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = company.name;
      button.addEventListener("click", async () => {
        for (const b of list.querySelectorAll("button")) b.disabled = true;
        try {
          // Make this company active (Better Auth checks the user is a member),
          // then let the authorization continue to the consent page.
          await api("/organization/set-active", { organizationId: company.id });
          follow(await api("/oauth2/continue", { postLogin: true, oauth_query: signedQuery() }));
        } catch (error) {
          showError(error.message);
          for (const b of list.querySelectorAll("button")) b.disabled = false;
        }
      });
      list.appendChild(button);
    }
  } catch (error) {
    showError(error.message);
  }
})();
`;

const CONSENT_SCRIPT = `
// Only values covered by the signature. Anyone can send the user a link to
// this page with extra or changed parameters, but changing a signed one makes
// Allow fail, so what the page shows is what Allow approves.
function signedParam(name) {
  return params.getAll("ba_param").includes(name) ? params.get(name) : null;
}
function hostOf(url) {
  try { return new URL(url).host; } catch { return null; }
}
const requested = (signedParam("scope") || "").split(" ").filter(Boolean);
const SCOPE_TEXT = {
  "stockroom:read": "See this company's stock, products, suppliers and purchase orders",
  "stockroom:write": "Record stock movements, build and submit purchase orders, confirm deliveries",
  "stockroom:admin": "Manage the company: approve purchase orders, products, suppliers, members, settings and the audit log (works only if you are a manager)",
};
// Everything asked for, except the boxes that were unticked.
function acceptedScopes() {
  const refused = new Set([...document.querySelectorAll("#scopes input:not(:checked)")].map((box) => box.value));
  return requested.filter((scope) => !refused.has(scope)).join(" ");
}
(async () => {
  try {
    const clientId = signedParam("client_id") || "";
    const [client, session, companies] = await Promise.all([
      api("/oauth2/public-client?client_id=" + encodeURIComponent(clientId)),
      api("/get-session"),
      api("/organization/list"),
    ]);
    document.getElementById("app").textContent = client.client_name || clientId || "This app";
    // Any app can register itself with any name (that is what Dynamic Client
    // Registration allows), so the name alone proves nothing. An app whose ID
    // is an https URL (a Client ID Metadata Document) is vouched for by the
    // domain that serves it, and we only accept those from our allowlist.
    const idHost = clientId.startsWith("https://") ? hostOf(clientId) : null;
    document.getElementById("verified").textContent = idHost
      ? "Its identity is confirmed by " + idHost + "."
      : "Unverified app: it chose this name itself. Only allow it if you started connecting it just now.";
    // Where the code goes after Allow: the real test of who is asking.
    document.getElementById("redirect").textContent = hostOf(signedParam("redirect_uri") || "") || "unknown";
    // The company the server will use: the one chosen on the previous page, or
    // the user's only company.
    const active = companies.find((c) => c.id === session.session.activeOrganizationId)
      ?? (companies.length === 1 ? companies[0] : undefined);
    document.getElementById("company").textContent = active ? active.name : "your company";
    document.getElementById("user").textContent = session.user.email;
    // One tick box for each kind of access the app asked for. Unticking one
    // gives the app a token without it; the app can't ask for more than this.
    const list = document.getElementById("scopes");
    for (const scope of requested) {
      if (!SCOPE_TEXT[scope]) continue;
      const label = document.createElement("label");
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = true;
      box.value = scope;
      label.append(box, " " + SCOPE_TEXT[scope]);
      list.appendChild(label);
    }
    document.getElementById("no-scopes").hidden = list.children.length > 0;
    document.getElementById("details").hidden = false;
  } catch (error) {
    showError(error.message);
  }
})();
for (const [id, accept] of [["allow", true], ["deny", false]]) {
  document.getElementById(id).addEventListener("click", async () => {
    document.getElementById("allow").disabled = true;
    document.getElementById("deny").disabled = true;
    try {
      follow(await api("/oauth2/consent", { accept, ...(accept && requested.length ? { scope: acceptedScopes() } : {}), oauth_query: signedQuery() }));
    } catch (error) {
      showError(error.message);
    }
  });
}
`;

// The invitee's page (/accept-invitation?id=...), linked from invite_member's
// answer. Everything here goes through Better Auth's own organization
// endpoints with the invitee's signed-in session cookie, so the plugin makes
// the checks: the invitation is open, it is for this user's email, and that
// email is verified (requireEmailVerificationOnInvitation in config.ts).
const ACCEPT_INVITATION_SCRIPT = `
const id = params.get("id") || "";
const signInBox = document.getElementById("sign-in");
const inviteBox = document.getElementById("invite");
const doneBox = document.getElementById("done");
const hint = document.getElementById("verify-hint");
function fail(error) {
  showError(error.message);
  // The server sends no email, so nobody can verify their own address here.
  hint.hidden = !/verif/i.test(error.message);
}
async function showInvitation() {
  const invitation = await api("/organization/get-invitation?id=" + encodeURIComponent(id));
  document.getElementById("company").textContent = invitation.organizationName;
  document.getElementById("role").textContent = invitation.role || "member";
  document.getElementById("inviter").textContent = invitation.inviterEmail || "an admin";
  inviteBox.hidden = false;
}
(async () => {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) { showError("This invitation link is incomplete. Ask the person who invited you for the link again."); return; }
  try {
    const session = await api("/get-session");
    if (!session) { signInBox.hidden = false; return; }
    document.getElementById("me").textContent = session.user.email;
    await showInvitation();
  } catch (error) {
    fail(error);
  }
})();
document.getElementById("sign-in-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  errorBox.hidden = true;
  const creating = document.getElementById("creating").checked;
  const email = document.getElementById("email").value;
  const password = document.getElementById("password").value;
  try {
    await api(creating ? "/sign-up/email" : "/sign-in/email",
      creating ? { name: document.getElementById("name").value || email, email, password } : { email, password });
    location.reload();
  } catch (error) {
    fail(error);
  }
});
for (const [buttonId, path, message] of [
  ["accept", "/organization/accept-invitation", "You have joined the company. To use it from Claude or ChatGPT, reconnect the Stockroom connector and choose it when asked."],
  ["reject", "/organization/reject-invitation", "You declined the invitation. Nothing changed."],
]) {
  document.getElementById(buttonId).addEventListener("click", async () => {
    document.getElementById("accept").disabled = true;
    document.getElementById("reject").disabled = true;
    try {
      await api(path, { invitationId: id });
      inviteBox.hidden = true;
      doneBox.textContent = message;
      doneBox.hidden = false;
    } catch (error) {
      fail(error);
      document.getElementById("accept").disabled = false;
      document.getElementById("reject").disabled = false;
    }
  });
}
`;

const ACCEPT_INVITATION_BODY = `
<h1>Join a company on Stockroom</h1>
<div id="sign-in" hidden>
  <p>Sign in with the email address the invitation was sent to.</p>
  <form id="sign-in-form">
    <label><input id="creating" type="checkbox"> I don't have an account yet</label>
    <label>Your name <input id="name" autocomplete="name" maxlength="100"></label>
    <label>Email <input id="email" type="email" autocomplete="email" required></label>
    <label>Password <input id="password" type="password" autocomplete="current-password" minlength="8" required></label>
    <button type="submit">Continue</button>
  </form>
</div>
<div id="invite" hidden>
  <p><strong id="inviter"></strong> invited you to join <strong id="company"></strong> as <strong id="role"></strong>.</p>
  <p>Signed in as <strong id="me"></strong>.</p>
  <div class="row">
    <button id="accept" type="button">Accept</button>
    <button id="reject" type="button" class="secondary">Decline</button>
  </div>
</div>
<p id="done" hidden></p>
<p id="verify-hint" hidden>Your email address must be verified before you can accept. Stockroom sends no email, so ask the person who invited you to have the Stockroom operator verify it.</p>
`;

const SIGN_IN_BODY = `
<h1>Sign in to Stockroom</h1>
<p>Sign in to connect your Stockroom data to the app you came from.</p>
<form id="form">
  <label id="name-row" hidden>Your name <input id="name" autocomplete="name" maxlength="100"></label>
  <label>Email <input id="email" type="email" autocomplete="email" required></label>
  <label>Password <input id="password" type="password" autocomplete="current-password" minlength="8" required></label>
  <button id="submit" type="submit">Sign in</button>
</form>
<button id="toggle" type="button" class="link">Create an account</button>
`;

const SELECT_COMPANY_BODY = `
<h1>Choose a company</h1>
<p>You belong to more than one company. Pick the one this connection is for. You can connect again later to switch.</p>
<div id="companies" class="stack"></div>
`;

const CONSENT_BODY = `
<h1>Allow access?</h1>
<div id="details" hidden>
  <p><strong id="app"></strong> wants to use your Stockroom data.</p>
  <p id="verified"></p>
  <p>If you allow it, you will be sent back to <strong id="redirect"></strong>.</p>
  <p>Signed in as <strong id="user"></strong>, for <strong id="company"></strong>.</p>
  <p>It will be able to:</p>
  <div id="scopes"></div>
  <p id="no-scopes" hidden>Nothing yet: it did not ask for access to any Stockroom data.</p>
  <p>Untick anything you don't want to allow.</p>
</div>
<div class="row">
  <button id="allow" type="button">Allow</button>
  <button id="deny" type="button" class="secondary">Deny</button>
</div>
`;

const STYLE = `
[hidden] { display: none !important; }
body { font: 16px/1.5 system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; color: #1a1a1a; }
@media (prefers-color-scheme: dark) { body { background: #161616; color: #eee; } input { background: #222; color: #eee; } }
label { display: block; margin: 0.75rem 0; }
input { display: block; width: 100%; box-sizing: border-box; padding: 0.5rem; margin-top: 0.25rem; font: inherit; }
input[type="checkbox"] { display: inline-block; width: auto; margin: 0 0.25rem 0 0; }
button { font: inherit; padding: 0.5rem 1rem; margin-top: 0.75rem; cursor: pointer; }
button.link { background: none; border: none; padding: 0; text-decoration: underline; color: inherit; }
button.secondary { opacity: 0.8; }
.stack button { display: block; width: 100%; text-align: left; }
.row { display: flex; gap: 0.75rem; }
#error { color: #c0392b; }
`;

export function page(title: string, body: string, script: string): Response {
  // A fresh nonce per response: the Content-Security-Policy runs only our own
  // inline script, and frame-ancestors 'none' stops another site framing the
  // consent page to trick a click on "Allow".
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Stockroom</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
${body}
<p id="error" role="alert" hidden></p>
<script nonce="${nonce}">${SHARED_SCRIPT}${script}</script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  });
}

// Returns the page for a GET to one of our routes, or null for anything else.
export function authPage(request: Request): Response | null {
  if (request.method !== "GET") return null;
  switch (new URL(request.url).pathname) {
    case SIGN_IN_PAGE:
      return page("Sign in", SIGN_IN_BODY, SIGN_IN_SCRIPT);
    case SELECT_COMPANY_PAGE:
      return page("Choose a company", SELECT_COMPANY_BODY, SELECT_COMPANY_SCRIPT);
    case CONSENT_PAGE:
      return page("Allow access", CONSENT_BODY, CONSENT_SCRIPT);
    case ACCEPT_INVITATION_PAGE:
      return page("Join a company", ACCEPT_INVITATION_BODY, ACCEPT_INVITATION_SCRIPT);
    default:
      return null;
  }
}
