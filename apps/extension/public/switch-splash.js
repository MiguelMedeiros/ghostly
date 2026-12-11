/*
 * The profile switch's "Opening <name>…" from the page's first frame. A switch reloads the page (WISP 04): the old page
 * shows the overlay (ProfileSwitchSplash) until it goes, and the new one showed nothing until its bundle had run and
 * React had drawn, half a second to two on a laptop. This plain script, run as the page is read, draws the same badge
 * and words into #root from what the old page kept (`ghostly_switching`, apps/ui/src/lib/profiles.ts); React's first
 * render replaces it with its own overlay, which goes on from the same state.
 *
 * A file of its own, not inline: the extension's pages run no inline script (MV3). Its look follows ProfileSwitchView,
 * in inline styles so it needs no class the bundle's stylesheet may drop.
 */
(function () {
  "use strict";

  /** As `pendingSwitch`: a switch from the last few seconds, or nothing. */
  var KEPT_FOR_MS = 15000;
  var pending = null;
  try { pending = JSON.parse(sessionStorage.getItem("ghostly_switching") || "null"); } catch (e) { return; }
  if (!pending || typeof pending.name !== "string") return;
  var left = KEPT_FOR_MS - (Date.now() - pending.at);
  if (!(left > 0)) return;
  var root = document.getElementById("root");
  if (!root) return;

  var color = typeof pending.color === "string" && /^#[0-9a-fA-F]{3,8}$/.test(pending.color) ? pending.color : "#22d3ee";
  var background = "var(--theme-app-bg, #222e35)";

  /** The first character of the name as a person sees it, as apps/ui/src/lib/initial.ts. */
  function initial(name) {
    var first = "";
    try {
      var segments = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(name)[Symbol.iterator]().next();
      first = segments.done ? "" : segments.value.segment;
    } catch (e) { first = Array.from(name)[0] || ""; }
    return first.toUpperCase();
  }

  function element(tag, style) {
    var node = document.createElement(tag);
    node.setAttribute("style", style);
    return node;
  }

  var splash = element("div", "position:fixed;inset:0;z-index:70;display:grid;place-items:center;background:" + background);
  splash.setAttribute("role", "status");
  splash.setAttribute("aria-live", "polite");
  splash.setAttribute("data-testid", "profile-switch-splash");
  splash.setAttribute("data-first-frame", "");
  var box = element("div", "display:flex;flex-direction:column;align-items:center;gap:16px;padding:0 24px;text-align:center");
  var badge = element("span", "display:grid;place-items:center;width:76px;height:76px;border-radius:9999px;overflow:hidden;box-shadow:0 0 0 3px " + background + ", 0 0 0 6px " + color);
  if (typeof pending.avatar === "string" && pending.avatar) {
    var picture = element("img", "width:100%;height:100%;object-fit:cover");
    picture.alt = "";
    picture.src = pending.avatar;
    badge.appendChild(picture);
  } else {
    var letter = element("span", "display:grid;place-items:center;width:100%;height:100%;font-size:32px;font-weight:600;color:#111b21;background:" + color);
    letter.setAttribute("aria-hidden", "true");
    letter.textContent = initial(pending.name);
    badge.appendChild(letter);
  }
  // The old page's words, in its language; the name alone where it kept none.
  var words = element("p", "margin:0;font-size:18px;line-height:28px;font-weight:600;color:var(--theme-text-primary, #e9edef)");
  var said = typeof pending.words === "string" && pending.words;
  words.textContent = said ? pending.words : pending.name;
  if (said && typeof pending.lang === "string") words.setAttribute("lang", pending.lang);
  words.setAttribute("dir", said && pending.dir === "rtl" ? "rtl" : "auto");
  box.appendChild(badge);
  box.appendChild(words);
  splash.appendChild(box);
  root.appendChild(splash);
  // The app never drew: the page is not left saying it opens a profile.
  setTimeout(function () { if (splash.parentNode) splash.parentNode.removeChild(splash); }, left);
})();
