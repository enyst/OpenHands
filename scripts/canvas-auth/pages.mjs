/**
 * The host's own sign-in page. It is plain HTML served by the auth module, so
 * signing in works before (and without) the Canvas app loading, and the
 * module stays in one directory. Its script is a separate file so the page
 * can carry a strict Content-Security-Policy with no inline script.
 */

export const PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; " +
  "img-src 'self' https: data:; connect-src 'self'; form-action 'none'; " +
  "frame-ancestors 'none'; base-uri 'none'";

const STYLE = `
  body { font-family: ui-sans-serif, system-ui, sans-serif; background: #0b0e14;
         color: #e6e6e6; display: grid; place-items: center; min-height: 100vh; margin: 0; }
  .card { text-align: center; max-width: 26rem; padding: 2rem; }
  h1 { font-size: 1.1rem; font-weight: 600; }
  p { color: #9aa0aa; font-size: .9rem; line-height: 1.5; }
  button, a.button { display: block; width: 100%; box-sizing: border-box; margin: .6rem 0;
    padding: .7rem 1rem; border-radius: .5rem; border: 1px solid #2c313c; background: #161a22;
    color: #e6e6e6; font: inherit; cursor: pointer; text-decoration: none; }
  button:hover, a.button:hover { background: #1f2430; }
  button[disabled] { opacity: .5; cursor: default; }
  .error { color: #f08c8c; }
  .note { font-size: .8rem; }
  [hidden] { display: none !important; }`;

export const escapeHtml = (text) =>
  String(text).replace(
    /[&<>"']/g,
    (character) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[character],
  );

/**
 * @param {{ providers: { id: string, label: string }[], guest: boolean, message?: string | null }} options
 */
export function renderSignInPage({ providers, guest, message = null }) {
  const buttons = providers
    .map(
      (p) =>
        `<button type="button" data-provider="${escapeHtml(p.id)}">Sign in with ${escapeHtml(p.label)}</button>`,
    )
    .join("\n");
  const guestBlock = guest
    ? `<div data-guest>
<button type="button" data-guest-button>Look around as guest</button>
<p class="note">A guest can read everything here, including every conversation and anything an agent printed, but cannot change anything.</p>
</div>`
    : "";
  const none =
    providers.length === 0 && !guest
      ? "<p>No sign-in method is configured on this host.</p>"
      : "";
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Sign in to OpenHands</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<style>${STYLE}</style>
</head>
<body><main class="card">
<h1>Sign in to OpenHands</h1>
<p id="invite" hidden></p>
<p id="error" class="error"${message ? "" : " hidden"}>${message ? escapeHtml(message) : ""}</p>
${buttons}
${guestBlock}
${none}
</main>
<script src="/auth/sign-in.js"></script>
</body>
</html>`;
}

/** The sign-in page's script. The invite secret travels in the fragment. */
export const SIGN_IN_SCRIPT = String.raw`(function () {
  "use strict";
  var fragment = new URLSearchParams(location.hash.slice(1));
  var invite = fragment.get("invite");
  // Take the secret out of the address bar and history at once.
  if (location.hash) history.replaceState(null, "", location.pathname + location.search);
  var returnTo = new URLSearchParams(location.search).get("return_to") || "/";
  // Only a path on this host; the server applies the same rule to what it returns.
  if (!/^\/(?![\/\\])/.test(returnTo) || /[\u0000-\u001f\\]/.test(returnTo)) returnTo = "/";
  var errorBox = document.getElementById("error");
  var buttons = Array.prototype.slice.call(document.querySelectorAll("button"));

  function post(path, body) {
    return fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-OH-Auth": "1" },
      body: JSON.stringify(body || {}),
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (data) {
        if (!response.ok) {
          throw new Error((data && data.error && data.error.message) || "Sign-in failed. Try again.");
        }
        return data;
      });
    });
  }
  function fail(error) {
    errorBox.textContent = error.message;
    errorBox.hidden = false;
    buttons.forEach(function (b) { b.disabled = false; });
  }

  // Already signed in and no invite to redeem: nothing to do here.
  if (!invite) {
    fetch("/auth/me", { credentials: "same-origin" }).then(function (response) {
      if (response.ok) location.replace(returnTo);
    });
  }

  if (invite) {
    post("/auth/invites/peek", { invite: invite }).then(function (data) {
      var who = data.display && (data.display.login || data.display.name) || data.for_subject;
      var box = document.getElementById("invite");
      box.textContent = "You are invited as a " + data.role + " member (" +
        (data.for_provider === "github" ? "GitHub " : "Google ") + who + ").";
      box.hidden = false;
      buttons.forEach(function (b) {
        if (b.dataset.provider && b.dataset.provider !== data.for_provider) b.hidden = true;
      });
      var guestBlock = document.querySelector("[data-guest]");
      if (guestBlock) guestBlock.hidden = true;
    }, fail);
  }

  buttons.forEach(function (button) {
    button.addEventListener("click", function () {
      buttons.forEach(function (b) { b.disabled = true; });
      if (button.hasAttribute("data-guest-button")) {
        post("/auth/guest", { return_to: returnTo }).then(function (data) {
          location.assign(data.return_to);
        }, fail);
        return;
      }
      post("/auth/" + button.dataset.provider + "/begin", { invite: invite, return_to: returnTo })
        .then(function (data) { location.assign(data.authorize_url); }, fail);
    });
  });
}());
`;

/** What a browser sees when a provider's return cannot finish a sign-in. */
export function renderCallbackError({ message, signInPath }) {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Sign-in could not be completed</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<style>${STYLE}</style>
</head>
<body><main class="card">
<h1>Sign-in could not be completed</h1>
<p>${escapeHtml(message)}</p>
<a class="button" href="${escapeHtml(signInPath)}">Back to sign-in</a>
</main></body>
</html>`;
}
