//! Windows that show a web app a contact shares.
//!
//! The app gets a window and an origin of its own (`ghostly-svc://…`), never
//! the Ghostly window's: it is remote code. The origin names the service, the
//! contact and a tag of this profile's chat with them (`viewerTag`): every
//! profile shares the webview's storage, so without the tag a profile, or the
//! same one after "Clear all data", would find what the app kept for another. Every request it makes lands here,
//! is handed to the peer in the main window, travels over WebRTC to the contact
//! and comes back the same way. The window cannot call Tauri commands: the app
//! declares them in `build.rs`, so each call is checked against the
//! capabilities, which only grant them to `main`, and `lib.rs` refuses every
//! invoke from another window on top of that.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use tauri::http::{Request, Response, StatusCode};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use tokio::sync::oneshot;

pub const SCHEME: &str = "ghostly-svc";
pub(crate) const REQUEST_EVENT: &str = "ghostly-svc-request";
/// The person tapped or typed in a viewer window (`heard_input`): the Ghostly window's lock screen counts it.
pub(crate) const INPUT_EVENT: &str = "ghostly-svc-input";
/// At most one `INPUT_EVENT` per window this often: the lock's time is a minute or more.
const INPUT_EVERY: Duration = Duration::from_secs(5);
#[cfg(not(test))]
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
/// Short here so a test that expects a request to be refused fails at once when
/// the refusal is missing, instead of waiting out the real timeout.
#[cfg(test)]
const REQUEST_TIMEOUT: Duration = Duration::from_secs(1);
/// The largest request body the data link carries (`LIMITS.maxRequestBodyBytes` in core, `MAX_REQUEST_BYTES` on the
/// web): a larger one is refused here, before it is copied into the main window.
const MAX_REQUEST_BODY_BYTES: usize = 8 * 1024 * 1024;
/// What one window may have waiting for an answer at once: requests, and the bytes of their bodies. Past either a
/// request is refused at once, so the app cannot make the main window hold unbounded memory. The count is the web
/// runner's sent and waiting ones together (`MAX_PENDING_REQUESTS` + `MAX_WAITING_REQUESTS`), the bytes its own.
const MAX_PENDING_REQUESTS: usize = 288;
const MAX_PENDING_BODY_BYTES: usize = 32 * 1024 * 1024;

/// Added to every answer a contact's app gets served, after the contact's own
/// policies: a WebView enforces every policy it is sent, so the contact's own
/// cannot widen it. Its requests and forms reach only its own origin, the
/// contact's server; its scripts, pictures, frames and the rest its own origin
/// and https sites (and inline, data: and blob: content), never plain http. A
/// policy cannot tell a public https site from a service on this machine or the
/// local network with a trusted certificate, which WebKitGTK has no guard of its
/// own against. The same value as `OPENED_SERVICE_CSP` in
/// `packages/cli/src/services.ts` (`service open`).
const SERVICE_CSP: &str = "default-src 'self' https: data: blob: 'unsafe-inline' 'unsafe-eval'; connect-src 'self'; form-action 'self'";

/// The policy while Hide my IP from contacts is on (`relayOnly`, WISP 100 § Relay only) when the window opens:
/// `SERVICE_CSP` without `https:`, so the app loads nothing but its own origin. A picture, script or frame from a
/// server the contact names would show that server this device's address. The same value as
/// `OPENED_SERVICE_CSP_RELAY_ONLY` in `packages/cli/src/services.ts`.
const SERVICE_CSP_RELAY_ONLY: &str = "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'; connect-src 'self'; form-action 'self'";

/// With Hide my IP from contacts on, no policy keeps the app off WebRTC (CSP does not cover ICE): a
/// `new RTCPeerConnection` with a STUN server the contact names shows that server this device's address
/// (WebView2 and WKWebView have WebRTC; WebKitGTK only when built with it). This runs first in every frame
/// of the window (`initialization_script_for_all_frames`): it deletes the WebRTC constructors, opens new
/// windows with `noopener`, and guards a frame's window before the page holds it (what a frame element
/// hands out, the frames of a document as one loads or the page changes, each `srcdoc`), for a frame the
/// WebView did not run it in; run again in a window that kept it for a new document, it only watches that one;
/// and it starts a worker made from a `blob:` URL of the page's from a script that makes a
/// pass-through Trusted Types `default` policy in it first. It takes out each `<script type="speculationrules">`
/// as it is put in the page: Chromium (WebView2) would prefetch or prerender the pages it lists on a server the
/// contact names, outside the policy, and `'unsafe-inline'` lets it in. Its Trusted Types default policy refuses
/// `javascript:` URLs; an app that makes its own `default` policy gets the guard's back, with the app's rules in it.
/// The same text as `VIEWER_GUARD_SCRIPT` in `packages/core/src/viewerGuard.ts`, which says what a script in the
/// page cannot do.
const SERVICE_GUARD: &str = r#"(function noWebRtc(w) {
  "use strict";
  try {
    const apply = Reflect.apply;
    const own = "<script>(" + noWebRtc + ")(window)<" + "/script>";
    for (const name of Object.getOwnPropertyNames(w)) {
      if (/^(webkit)?RTC/.test(name)) { try { delete w[name]; } catch (e) {} }
    }
    const again = Object.getOwnPropertyDescriptor(w, "ghostlyWebRtcGuard");
    if (again) { if (typeof again.value === "function") again.value(); return; }
    const types = w.trustedTypes;
    let passing = false;
    if (types && !types.defaultPolicy) {
      try {
        let rules = null;
        const rule = (kind) => (input, type, sink) => {
          if (kind === "createScript" && sink === "Location href") return null;
          if (passing || rules === null) return input;
          return rules[kind] ? apply(rules[kind], undefined, [input, type, sink]) : null;
        };
        const members = ["createHTML", "createScript", "createScriptURL"];
        const create = types.createPolicy;
        const policy = apply(create, types, ["default", { createHTML: rule(members[0]), createScript: rule(members[1]), createScriptURL: rule(members[2]) }]);
        const named = String;
        const Mistyped = w.TypeError;
        Object.getPrototypeOf(types).createPolicy = function createPolicy(name, options) {
          if (this !== types || rules !== null || named(name) !== "default") return apply(create, this, arguments);
          const given = { createHTML: null, createScript: null, createScriptURL: null };
          for (let i = 0; i < members.length; i++) {
            const found = options ? options[members[i]] : undefined;
            if (found === undefined || found === null) continue;
            if (typeof found !== "function") throw new Mistyped("The policy's " + members[i] + " is not a function");
            given[members[i]] = found;
          }
          rules = given;
          return policy;
        };
      } catch (e) {}
    }
    const open = w.open;
    const opener = function (url, target) {
      apply(open, this, [url === undefined ? "" : url, target === undefined ? "_blank" : target, "noopener"]);
      return null;
    };
    w.open = opener;
    const describe = Object.getOwnPropertyDescriptor;
    const define = Object.defineProperty;
    const above = Object.getPrototypeOf;
    const shut = (inner) => {
      try {
        if (!inner || inner === w || apply(above, null, [inner]) === null) return;
        if ("RTCPeerConnection" in inner || "webkitRTCPeerConnection" in inner) return noWebRtc(inner);
        const again = describe(inner, "ghostlyWebRtcGuard");
        if (again && typeof again.value === "function") apply(again.value, undefined, []);
      } catch (e) {}
    };
    const count = describe(w, "length").get;
    const view = describe(w.Document.prototype, "defaultView").get;
    const slice = String.prototype.slice;
    const sweep = () => {
      try { for (let i = apply(count, w, []); i-- > 0;) shut(w[i]); } catch (e) {}
    };
    const listen = w.EventTarget.prototype.addEventListener;
    let home = w.document;
    const away = (doc) => {
      const there = apply(view, doc, []);
      return there !== null && there !== w ? there : null;
    };
    const reopen = w.Document.prototype.open;
    w.Document.prototype.open = function () {
      if (arguments.length > 2) return apply(opener, w, [arguments[0], arguments[1]]);
      const there = away(this);
      if (there !== null) return apply(there.Document.prototype.open, this, arguments);
      const got = apply(reopen, this, arguments);
      if (this === home) { try { apply(listen, home, ["load", sweep, true]); } catch (e) {} }
      return got;
    };
    const text = String;
    const lower = String.prototype.toLowerCase;
    const index = String.prototype.indexOf;
    const Refused = w.TypeError;
    const shadowed = (html) => apply(index, apply(lower, html, []), ["shadowrootmode"]) >= 0;
    const refuse = () => { throw new Refused("A declarative shadow root is not allowed here"); };
    for (const [owner, name] of [[w.Element.prototype, "setHTMLUnsafe"], [w.ShadowRoot && w.ShadowRoot.prototype, "setHTMLUnsafe"], [w.Document, "parseHTMLUnsafe"]]) {
      const real = owner && owner[name];
      if (typeof real !== "function") continue;
      owner[name] = function (html) {
        const checked = text(html);
        if (shadowed(checked)) refuse();
        return apply(real, this, arguments.length > 1 ? [checked, arguments[1]] : [checked]);
      };
    }
    let tail = "";
    const blank = w.Document.prototype.write;
    for (const name of ["write", "writeln"]) {
      const real = w.Document.prototype[name];
      if (typeof real !== "function") continue;
      w.Document.prototype[name] = function () {
        let checked = "";
        for (let i = 0; i < arguments.length; i++) checked += text(arguments[i]);
        if (shadowed(tail + checked)) refuse();
        tail = apply(slice, tail + checked, [-16]);
        const there = away(this);
        if (there !== null) return apply(there.Document.prototype[name], this, [checked]);
        if (this === home) {
          apply(blank, home, [""]);
          try { apply(listen, home, ["load", sweep, true]); } catch (e) {}
        }
        return apply(real, this, [checked]);
      };
    }
    for (const kind of ["HTMLIFrameElement", "HTMLFrameElement", "HTMLObjectElement", "HTMLEmbedElement"]) {
      const proto = w[kind] && w[kind].prototype;
      for (const name of ["contentWindow", "contentDocument", "getSVGDocument"]) {
        const found = proto && describe(proto, name);
        const key = found && found.get ? "get" : "value";
        if (!found || typeof found[key] !== "function") continue;
        const read = found[key];
        found[key] = function () {
          const got = apply(read, this, arguments);
          try { shut(name === "contentWindow" ? got : apply(view, got, [])); } catch (e) {}
          return got;
        };
        try { define(proto, name, found); } catch (e) {}
      }
    }
    const { getAttribute, setAttribute, removeAttribute, attachShadow } = w.Element.prototype;
    const size = describe(w.NodeList.prototype, "length").get;
    const first = (frame) => {
      const doc = apply(getAttribute, frame, ["srcdoc"]);
      if (doc === null || apply(slice, doc, [0, own.length]) === own) return;
      passing = true;
      try { apply(setAttribute, frame, ["srcdoc", own + doc]); } catch (e) { apply(removeAttribute, frame, ["srcdoc"]); }
      passing = false;
    };
    const trim = String.prototype.trim;
    const drop = w.Element.prototype.remove;
    const unruled = (script) => {
      const type = apply(getAttribute, script, ["type"]);
      if (type !== null && apply(lower, apply(trim, type, []), []) === "speculationrules") apply(drop, script, []);
    };
    const Observer = w.MutationObserver;
    const observe = Observer.prototype.observe;
    const getter = (kind, name) => {
      try {
        const found = describe(kind.prototype, name);
        return found && typeof found.get === "function" ? found.get : null;
      } catch (e) { return null; }
    };
    const kindOf = getter(w.MutationRecord, "type");
    const targetOf = getter(w.MutationRecord, "target");
    const addedOf = getter(w.MutationRecord, "addedNodes");
    const nodeType = getter(w.Node, "nodeType");
    const { matches, querySelectorAll: within } = w.Element.prototype;
    const piecemeal = kindOf !== null && targetOf !== null && addedOf !== null && nodeType !== null && typeof matches === "function" && typeof within === "function";
    const framed = "iframe[srcdoc]";
    const check = (node) => {
      if (apply(nodeType, node, []) !== 1) return false;
      if (apply(matches, node, [framed])) first(node);
      else if (apply(matches, node, ["script"])) unruled(node);
      return true;
    };
    const each = (node) => {
      if (!check(node)) return;
      const frames = apply(within, node, [framed]);
      for (let i = apply(size, frames, []); i-- > 0;) first(frames[i]);
      const scripts = apply(within, node, ["script"]);
      for (let i = apply(size, scripts, []); i-- > 0;) unruled(scripts[i]);
    };
    const watch = (root, all) => {
      const look = () => {
        try {
          const frames = apply(all, root, [framed]);
          for (let i = apply(size, frames, []); i-- > 0;) first(frames[i]);
        } catch (e) {}
        try {
          const scripts = apply(all, root, ["script"]);
          for (let i = apply(size, scripts, []); i-- > 0;) unruled(scripts[i]);
        } catch (e) {}
      };
      const changed = (records) => {
        let whole = !piecemeal;
        try {
          for (let r = 0; !whole && r < records.length; r++) {
            const record = records[r];
            check(apply(targetOf, record, []));
            if (apply(kindOf, record, []) !== "childList") continue;
            const added = apply(addedOf, record, []);
            for (let i = apply(size, added, []); i-- > 0;) each(added[i]);
          }
        } catch (e) { whole = true; }
        if (whole) look();
        sweep();
      };
      apply(observe, new Observer(changed), [root, { subtree: true, childList: true, attributes: true, attributeFilter: ["srcdoc", "type"] }]);
      look();
      sweep();
      return root;
    };
    const inShadow = w.DocumentFragment.prototype.querySelectorAll;
    if (attachShadow) {
      w.Element.prototype.attachShadow = function () {
        const root = apply(attachShadow, this, arguments);
        try { watch(root, inShadow); } catch (e) {}
        return root;
      };
    }
    if (w.trustedTypes && w.URL && w.Blob && !describe(w, "ghostlyWorkerGuard")) {
      try {
        define(w, "ghostlyWorkerGuard", { value: true });
        const construct = Reflect.construct;
        const json = JSON.stringify;
        const later = w.setTimeout;
        const Blob = w.Blob;
        const sized = describe(Blob.prototype, "size").get;
        const make = w.URL.createObjectURL;
        const revoke = w.URL.revokeObjectURL;
        const policy = "if (self.trustedTypes && !self.trustedTypes.defaultPolicy) { try { self.trustedTypes.createPolicy('default', { createHTML: (s) => s, createScript: (s) => s, createScriptURL: (s) => s }); } catch (e) {} }";
        const script = (code) => apply(make, null, [new Blob([code], { type: "text/javascript" })]);
        const known = { __proto__: null };
        let first = null;
        w.URL.createObjectURL = function createObjectURL(object) {
          const made = apply(make, this, arguments);
          try { apply(sized, object, []); known[made] = { blob: object, inner: null, classic: null, module: null }; } catch (e) {}
          return made;
        };
        w.URL.revokeObjectURL = function revokeObjectURL(url) {
          try {
            const key = text(url);
            const entry = known[key];
            if (entry) {
              delete known[key];
              const ours = [entry.inner, entry.classic, entry.module];
              apply(later, w, [() => { for (let i = 0; i < 3; i++) { if (ours[i] !== null) apply(revoke, null, [ours[i]]); } }, 60000]);
            }
          } catch (e) {}
          return apply(revoke, this, arguments);
        };
        const start = (url, options) => {
          const entry = known[text(url)];
          if (!entry) return url;
          const kind = options && typeof options === "object" && options.type === "module" ? "module" : "classic";
          if (entry[kind] === null) {
            if (entry.inner === null) entry.inner = apply(make, null, [entry.blob]);
            if (kind === "module" && first === null) first = script(policy);
            entry[kind] = script(kind === "module" ? "import " + json(first) + "; import " + json(entry.inner) + ";" : policy + " importScripts(" + json(entry.inner) + ");");
          }
          return entry[kind];
        };
        for (const name of ["Worker", "SharedWorker"]) {
          const Real = w[name];
          if (typeof Real !== "function") continue;
          const started = function (url) {
            if (new.target === undefined) return apply(Real, this, arguments);
            const args = [];
            for (let i = 0; i < arguments.length; i++) args[i] = arguments[i];
            if (args.length > 0) { try { args[0] = start(url, args[1]); } catch (e) {} }
            return construct(Real, args, new.target);
          };
          define(started, "name", { value: name });
          started.prototype = Real.prototype;
          define(Real.prototype, "constructor", { value: started, writable: true, enumerable: false, configurable: true });
          w[name] = started;
        }
      } catch (e) {}
    }
    const all = w.Document.prototype.querySelectorAll;
    const enter = () => {
      apply(listen, home, ["load", sweep, true]);
      watch(home, all);
    };
    try {
      define(w, "ghostlyWebRtcGuard", { value: () => {
        const doc = w.document;
        if (doc !== home) { home = doc; enter(); }
      } });
    } catch (e) {}
    enter();
  } catch (e) {}
})(window)"#;

/// No policy keeps the app off `document.execCommand("copy")`, which WebView2 lets write the system clipboard for
/// seconds after a tap in the page (from a timer too), and WebKit for a while after one: the app could swap what the
/// person copies in Ghostly for text of its own. This runs first in every frame of the window, whatever the setting:
/// a copy or cut only while the person's own input in it is being dispatched, never a paste. The same text as
/// `CLIPBOARD_GUARD_SCRIPT` in `packages/core/src/clipboardGuard.ts`, which says what it allows.
const CLIPBOARD_GUARD: &str = r#"(function noClipboardWrites(w) {
  "use strict";
  try {
    const apply = w.Reflect.apply;
    const describe = w.Object.getOwnPropertyDescriptor;
    const define = w.Object.defineProperty;
    const proto = w.Document.prototype;
    const home = w.document;
    const exec = describe(proto, "execCommand");
    const fresh = !!exec && exec.configurable === true && typeof exec.value === "function";
    const mark = describe(home, "ghostlyClipboardGuard");
    const watched = !!mark;
    if (!fresh && watched) return !!exec && exec.configurable === false && mark.configurable === false;
    if (!watched) define(home, "ghostlyClipboardGuard", { value: true });
    const own = "<script>(" + noClipboardWrites + ")(window)<" + "/script>";
    const close = "<" + "/script>";
    const webRtc = "<script>(function noWebRtc(";
    const text = w.String;
    const lower = text.prototype.toLowerCase;
    const slice = text.prototype.slice;
    const index = text.prototype.indexOf;
    const listen = w.EventTarget.prototype.addEventListener;
    const above = w.Object.getPrototypeOf;
    const Known = w.WeakSet;
    const known = typeof Known === "function" ? new Known() : null;
    const has = known && Known.prototype.has;
    const add = known && Known.prototype.add;
    const shut = (inner) => {
      try {
        if (!inner || inner === w || apply(above, null, [inner]) === null) return;
        const doc = inner.document;
        if (known !== null && apply(has, known, [doc])) return;
        if (noClipboardWrites(inner) === true && known !== null) apply(add, known, [doc]);
      } catch (e) {}
    };
    const count = describe(w, "length").get;
    const view = describe(proto, "defaultView").get;
    const sweep = () => {
      try { for (let i = apply(count, w, []); i-- > 0;) shut(w[i]); } catch (e) {}
    };
    const elements = w.Element.prototype;
    const getAttribute = elements.getAttribute;
    const setAttribute = elements.setAttribute;
    const removeAttribute = elements.removeAttribute;
    const attachShadow = elements.attachShadow;
    const size = describe(w.NodeList.prototype, "length").get;
    let passing = false;
    const first = (frame) => {
      const doc = apply(getAttribute, frame, ["srcdoc"]);
      if (doc === null) return;
      let at = 0;
      if (apply(slice, doc, [0, webRtc.length]) === webRtc) {
        const end = apply(index, doc, [close]);
        if (end >= 0) at = end + close.length;
      }
      if (apply(slice, doc, [at, at + own.length]) === own) return;
      passing = true;
      try { apply(setAttribute, frame, ["srcdoc", own + doc]); } catch (e) { apply(removeAttribute, frame, ["srcdoc"]); }
      passing = false;
    };
    const Observer = w.MutationObserver;
    const observe = Observer.prototype.observe;
    const getter = (kind, name) => {
      try {
        const found = describe(kind.prototype, name);
        return found && typeof found.get === "function" ? found.get : null;
      } catch (e) { return null; }
    };
    const kindOf = getter(w.MutationRecord, "type");
    const targetOf = getter(w.MutationRecord, "target");
    const addedOf = getter(w.MutationRecord, "addedNodes");
    const nodeType = getter(w.Node, "nodeType");
    const ownerOf = getter(w.Node, "ownerDocument");
    let startOf = null;
    try {
      for (let p = w.Range.prototype; p && startOf === null; p = apply(above, null, [p])) {
        const found = describe(p, "startContainer");
        if (found && typeof found.get === "function") startOf = found.get;
      }
    } catch (e) {}
    const sweepAt = (target) => {
      sweep();
      try {
        let node = target;
        try { apply(nodeType, node, []); } catch (e) { node = apply(startOf, target, []); }
        const there = apply(view, apply(nodeType, node, []) === 9 ? node : apply(ownerOf, node, []), []);
        if (there === null || there === w) return;
        shut(there);
        for (let i = apply(count, there, []); i-- > 0;) shut(there[i]);
      } catch (e) {}
    };
    const matches = elements.matches;
    const within = elements.querySelectorAll;
    const piecemeal = kindOf !== null && targetOf !== null && addedOf !== null && nodeType !== null && typeof matches === "function" && typeof within === "function";
    const framed = "iframe[srcdoc]";
    const each = (node) => {
      if (apply(nodeType, node, []) !== 1) return;
      if (apply(matches, node, [framed])) first(node);
      const frames = apply(within, node, [framed]);
      for (let i = apply(size, frames, []); i-- > 0;) first(frames[i]);
    };
    const watch = (root, all) => {
      const look = () => {
        try {
          const frames = apply(all, root, [framed]);
          for (let i = apply(size, frames, []); i-- > 0;) first(frames[i]);
        } catch (e) {}
      };
      const changed = (records) => {
        let whole = !piecemeal;
        try {
          for (let r = 0; !whole && r < records.length; r++) {
            const record = records[r];
            const target = apply(targetOf, record, []);
            if (apply(kindOf, record, []) !== "childList") {
              if (apply(nodeType, target, []) === 1 && apply(matches, target, [framed])) first(target);
              continue;
            }
            const added = apply(addedOf, record, []);
            for (let i = apply(size, added, []); i-- > 0;) each(added[i]);
          }
        } catch (e) { whole = true; }
        if (whole) look();
        sweep();
      };
      apply(observe, new Observer(changed), [root, { subtree: true, childList: true, attributes: true, attributeFilter: ["srcdoc"] }]);
      apply(listen, root, ["load", sweep, true]);
      look();
      sweep();
      return root;
    };
    if (fresh) {
      const run = exec.value;
      const phase = describe(w.Event.prototype, "eventPhase").get;
      const trust = (event) => {
        try {
          const found = describe(event, "isTrusted");
          if (found && found.get && apply(found.get, event, []) === true) return found.get;
        } catch (e) {}
        return null;
      };
      const dispatching = (event, trusted) => {
        try { return apply(trusted, event, []) === true && apply(phase, event, []) !== 0; } catch (e) { return false; }
      };
      const stamp = describe(w.Event.prototype, "timeStamp");
      const clock = w.performance;
      const tick = clock && clock.now;
      const time = () => { try { return apply(tick, clock, []); } catch (e) { return NaN; } };
      const recent = (at) => time() - at <= 1000;
      const shutters = [];
      try {
        const channel = new w.MessageChannel();
        const post = w.MessagePort.prototype.postMessage;
        const out = channel.port2;
        channel.port1.onmessage = () => settle();
        shutters[0] = () => apply(post, out, [0]);
      } catch (e) {}
      try {
        const tasks = w.scheduler;
        const postTask = tasks && tasks.postTask;
        const urgent = { __proto__: null, priority: "user-blocking" };
        if (typeof postTask === "function") shutters[shutters.length] = () => { apply(postTask, tasks, [settle, urgent]); };
      } catch (e) {}
      try {
        const frame = w.requestAnimationFrame;
        if (typeof frame === "function") shutters[shutters.length] = () => { apply(frame, w, [settle]); };
      } catch (e) {}
      let tap = null;
      let trusted = null;
      let tapped = NaN;
      let open = 0;
      let follows = null;
      const settle = () => { open = 0; follows = null; };
      const seen = (event) => {
        const found = trust(event);
        if (found === null) return;
        let at = time();
        try {
          const given = apply(stamp.get, event, []);
          if (given >= 0 && given < at) at = given;
        } catch (e) {}
        tap = event;
        trusted = found;
        tapped = at;
        if (shutters.length === 0) return;
        open = 1;
        for (let i = 0; i < shutters.length; i++) { try { shutters[i](); } catch (e) {} }
      };
      const taps = ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "auxclick", "dblclick", "contextmenu", "touchstart", "touchend", "keydown", "keypress", "keyup"];
      const followed = (event) => {
        if (open === 0) return;
        const found = trust(event);
        if (found !== null) follows = { event: event, trusted: found, at: tapped, next: follows };
      };
      const hear = () => {
        for (let i = 0; i < taps.length; i++) apply(listen, w, [taps[i], seen, true]);
        apply(listen, w, ["submit", followed, true]);
        apply(listen, w, ["change", followed, true]);
      };
      hear();
      const tapping = () => {
        if (tap !== null && dispatching(tap, trusted) && recent(tapped)) return true;
        for (let f = follows; f !== null; f = f.next) if (dispatching(f.event, f.trusted) && recent(f.at)) return true;
        return false;
      };
      const guarded = function execCommand(command) {
        const name = apply(lower, text(command), []);
        if (name === "paste" || ((name === "copy" || name === "cut") && !tapping())) return false;
        const args = [name];
        for (let i = 1; i < arguments.length; i++) args[i] = arguments[i];
        try { return apply(run, this, args); } finally { sweepAt(this); }
      };
      define(proto, "execCommand", { value: guarded, writable: false, enumerable: exec.enumerable, configurable: false });
      const trim = text.prototype.trim;
      const jar = describe(proto, "cookie");
      if (jar && jar.configurable === true && typeof jar.set === "function") {
        const put = jar.set;
        const hostOnly = function cookie(value) {
          const line = text(value);
          let at = apply(index, line, [";"]);
          let kept = at < 0 ? line : apply(slice, line, [0, at]);
          while (at >= 0) {
            const next = apply(index, line, [";", at + 1]);
            const part = next < 0 ? apply(slice, line, [at + 1]) : apply(slice, line, [at + 1, next]);
            const named = apply(index, part, ["="]);
            if (apply(lower, apply(trim, named < 0 ? part : apply(slice, part, [0, named]), []), []) !== "domain") kept += ";" + part;
            at = next;
          }
          return apply(put, this, [kept]);
        };
        define(proto, "cookie", { get: jar.get, set: hostOnly, enumerable: jar.enumerable, configurable: false });
      }
      const store = w.CookieStore && w.CookieStore.prototype;
      const fields = ["name", "value", "expires", "path", "sameSite", "partitioned", "maxAge"];
      const changes = ["set", "delete"];
      for (let i = 0; store && i < changes.length; i++) {
        const real = store[changes[i]];
        if (typeof real !== "function") continue;
        const ownHost = function (options) {
          const args = [];
          for (let j = 0; j < arguments.length; j++) args[j] = arguments[j];
          if (options !== null && (typeof options === "object" || typeof options === "function")) {
            const given = { __proto__: null };
            for (let f = 0; f < fields.length; f++) {
              const found = options[fields[f]];
              if (found !== undefined) given[fields[f]] = found;
            }
            args[0] = given;
          }
          return apply(real, this, args);
        };
        define(ownHost, "name", { value: changes[i] });
        define(store, changes[i], { value: ownHost, writable: false, enumerable: true, configurable: false });
      }
      const types = w.trustedTypes;
      if (types && !types.defaultPolicy) {
        try {
          let rules = null;
          const rule = (kind) => (input, type, sink) => {
            if (kind === "createScript" && sink === "Location href") return null;
            if (passing || rules === null || !rules[kind]) return input;
            return apply(rules[kind], undefined, [input, type, sink]);
          };
          const members = ["createHTML", "createScript", "createScriptURL"];
          const create = types.createPolicy;
          const policy = apply(create, types, ["default", { createHTML: rule(members[0]), createScript: rule(members[1]), createScriptURL: rule(members[2]) }]);
          const Mistyped = w.TypeError;
          w.Object.getPrototypeOf(types).createPolicy = function createPolicy(name, options) {
            if (this !== types || rules !== null || text(name) !== "default") return apply(create, this, arguments);
            const given = { createHTML: null, createScript: null, createScriptURL: null };
            for (let i = 0; i < members.length; i++) {
              const found = options ? options[members[i]] : undefined;
              if (found === undefined || found === null) continue;
              if (typeof found !== "function") throw new Mistyped("The policy's " + members[i] + " is not a function");
              given[members[i]] = found;
            }
            rules = given;
            return policy;
          };
        } catch (e) {}
      }
      if (types && w.URL && w.Blob && !describe(w, "ghostlyWorkerGuard")) {
        try {
          define(w, "ghostlyWorkerGuard", { value: true });
          const construct = w.Reflect.construct;
          const json = w.JSON.stringify;
          const later = w.setTimeout;
          const Blob = w.Blob;
          const sized = describe(Blob.prototype, "size").get;
          const make = w.URL.createObjectURL;
          const revoke = w.URL.revokeObjectURL;
          const policy = "if (self.trustedTypes && !self.trustedTypes.defaultPolicy) { try { self.trustedTypes.createPolicy('default', { createHTML: (s) => s, createScript: (s) => s, createScriptURL: (s) => s }); } catch (e) {} }";
          const script = (code) => apply(make, null, [new Blob([code], { type: "text/javascript" })]);
          const known = { __proto__: null };
          let first = null;
          w.URL.createObjectURL = function createObjectURL(object) {
            const made = apply(make, this, arguments);
            try { apply(sized, object, []); known[made] = { blob: object, inner: null, classic: null, module: null }; } catch (e) {}
            return made;
          };
          w.URL.revokeObjectURL = function revokeObjectURL(url) {
            try {
              const key = text(url);
              const entry = known[key];
              if (entry) {
                delete known[key];
                const ours = [entry.inner, entry.classic, entry.module];
                apply(later, w, [() => { for (let i = 0; i < 3; i++) { if (ours[i] !== null) apply(revoke, null, [ours[i]]); } }, 60000]);
              }
            } catch (e) {}
            return apply(revoke, this, arguments);
          };
          const start = (url, options) => {
            const entry = known[text(url)];
            if (!entry) return url;
            const kind = options && typeof options === "object" && options.type === "module" ? "module" : "classic";
            if (entry[kind] === null) {
              if (entry.inner === null) entry.inner = apply(make, null, [entry.blob]);
              if (kind === "module" && first === null) first = script(policy);
              entry[kind] = script(kind === "module" ? "import " + json(first) + "; import " + json(entry.inner) + ";" : policy + " importScripts(" + json(entry.inner) + ");");
            }
            return entry[kind];
          };
          const makers = ["Worker", "SharedWorker"];
          for (let i = 0; i < makers.length; i++) {
            const Real = w[makers[i]];
            if (typeof Real !== "function") continue;
            const started = function (url) {
              if (new.target === undefined) return apply(Real, this, arguments);
              const args = [];
              for (let j = 0; j < arguments.length; j++) args[j] = arguments[j];
              if (args.length > 0) { try { args[0] = start(url, args[1]); } catch (e) {} }
              return construct(Real, args, new.target);
            };
            define(started, "name", { value: makers[i] });
            started.prototype = Real.prototype;
            define(Real.prototype, "constructor", { value: started, writable: true, enumerable: false, configurable: true });
            w[makers[i]] = started;
          }
        } catch (e) {}
      }
      const reheard = (doc, opening) => {
        try {
          if (apply(view, doc, []) === w) {
            if (opening) apply(opening, doc, [""]);
            apply(listen, doc, ["load", sweep, true]);
            hear();
          }
        } catch (e) {}
      };
      const away = (doc) => {
        const there = apply(view, doc, []);
        return there !== null && there !== w ? there : null;
      };
      const reopen = proto.open;
      proto.open = function () {
        const there = away(this);
        if (there !== null) return apply(there.Document.prototype.open, this, arguments);
        const got = apply(reopen, this, arguments);
        reheard(this, null);
        return got;
      };
      const shadowed = (html) => apply(index, apply(lower, html, []), ["shadowrootmode"]) >= 0;
      const Refused = w.TypeError;
      const refuse = () => { throw new Refused("A declarative shadow root is not allowed here"); };
      const parsers = [[elements, "setHTMLUnsafe"], [w.ShadowRoot && w.ShadowRoot.prototype, "setHTMLUnsafe"], [w.Document, "parseHTMLUnsafe"]];
      for (let i = 0; i < parsers.length; i++) {
        const owner = parsers[i][0];
        const name = parsers[i][1];
        const real = owner && owner[name];
        if (typeof real !== "function") continue;
        owner[name] = function (html) {
          const checked = text(html);
          if (shadowed(checked)) refuse();
          return apply(real, this, arguments.length > 1 ? [checked, arguments[1]] : [checked]);
        };
      }
      let tail = "";
      const blank = proto.write;
      const writes = ["write", "writeln"];
      for (let i = 0; i < writes.length; i++) {
        const real = proto[writes[i]];
        if (typeof real !== "function") continue;
        proto[writes[i]] = function () {
          let checked = "";
          for (let j = 0; j < arguments.length; j++) checked += text(arguments[j]);
          if (shadowed(tail + checked)) refuse();
          tail = apply(slice, tail + checked, [-16]);
          const there = away(this);
          if (there !== null) return apply(there.Document.prototype[writes[i]], this, [checked]);
          reheard(this, blank);
          return apply(real, this, [checked]);
        };
      }
      const kinds = ["HTMLIFrameElement", "HTMLFrameElement", "HTMLObjectElement", "HTMLEmbedElement"];
      const reads = ["contentWindow", "contentDocument", "getSVGDocument"];
      for (let k = 0; k < kinds.length; k++) {
        const owner = w[kinds[k]] && w[kinds[k]].prototype;
        for (let r = 0; r < reads.length; r++) {
          const name = reads[r];
          const found = owner && describe(owner, name);
          const key = found && found.get ? "get" : "value";
          if (!found || typeof found[key] !== "function") continue;
          const read = found[key];
          found[key] = function () {
            const got = apply(read, this, arguments);
            try { shut(name === "contentWindow" ? got : apply(view, got, [])); } catch (e) {}
            return got;
          };
          try { define(owner, name, found); } catch (e) {}
        }
      }
      const inserts = [
        [w.Node, ["appendChild", "insertBefore", "replaceChild"]],
        [w.Element, ["append", "prepend", "before", "after", "replaceWith", "replaceChildren", "insertAdjacentElement", "insertAdjacentHTML", "setHTMLUnsafe", "setHTML", "innerHTML", "outerHTML"]],
        [w.CharacterData, ["before", "after", "replaceWith"]],
        [w.DocumentType, ["before", "after", "replaceWith"]],
        [w.Document, ["append", "prepend", "replaceChildren", "write", "writeln", "body"]],
        [w.DocumentFragment, ["append", "prepend", "replaceChildren"]],
        [w.ShadowRoot, ["innerHTML", "setHTMLUnsafe", "setHTML"]],
        [w.Range, ["insertNode", "surroundContents"]],
        [w.HTMLTableElement, ["caption", "tHead", "tFoot"]],
        [w.HTMLSelectElement, ["add"]],
        [w.HTMLOptionsCollection, ["add"]],
      ];
      for (let k = 0; k < inserts.length; k++) {
        const owner = inserts[k][0] && inserts[k][0].prototype;
        const names = inserts[k][1];
        for (let n = 0; n < names.length; n++) {
          const found = owner && describe(owner, names[n]);
          const key = found && found.set ? "set" : "value";
          if (!found || typeof found[key] !== "function") continue;
          const real = found[key];
          found[key] = function () {
            try { return apply(real, this, arguments); } finally { sweepAt(this); }
          };
          try { define(owner, names[n], found); } catch (e) {}
        }
      }
      const inShadow = w.DocumentFragment.prototype.querySelectorAll;
      if (attachShadow) {
        elements.attachShadow = function () {
          const root = apply(attachShadow, this, arguments);
          try { watch(root, inShadow); } catch (e) {}
          return root;
        };
      }
    }
    if (!watched) watch(home, proto.querySelectorAll);
  } catch (e) {}
})(window)"#;

/// Nor does any keep it off the async Clipboard API: WebKit lets `navigator.clipboard.writeText` and `write` write the
/// system clipboard from a timer seconds after a tap in the page, and `readText` and `read` read it, whatever the
/// `clipboard-write=()` and `clipboard-read=()` the window is sent (`PERMISSIONS_POLICY`). This runs in every frame of
/// the window after the guards, whatever the setting, and in each frame of the page's it reaches: a write only while
/// the person's own input in that frame is being dispatched (`CLIPBOARD_GUARD`'s test for a copy), never a read. A page
/// that rewrites itself (`document.open()`, or a write once it has loaded) takes the window's listeners away: it
/// listens for those inputs again, before what the page wrote runs, as `CLIPBOARD_GUARD` does. The web needs none:
/// there the browser keeps the app's frames off the API.
const ASYNC_CLIPBOARD_GUARD: &str = r#"(function noAsyncClipboard(w) {
  "use strict";
  try {
    const apply = w.Reflect.apply;
    const describe = w.Object.getOwnPropertyDescriptor;
    const define = w.Object.defineProperty;
    const board = w.Clipboard && w.Clipboard.prototype;
    if (!board || describe(board, "ghostlyAsyncClipboard")) return;
    define(board, "ghostlyAsyncClipboard", { value: true });
    const listen = w.EventTarget.prototype.addEventListener;
    const phase = describe(w.Event.prototype, "eventPhase").get;
    const stamp = describe(w.Event.prototype, "timeStamp").get;
    const clock = w.performance;
    const tick = clock && clock.now;
    const time = () => { try { return apply(tick, clock, []); } catch (e) { return NaN; } };
    let tap = null;
    let trusted = null;
    let tapped = NaN;
    const seen = (event) => {
      try {
        const found = describe(event, "isTrusted");
        if (!found || !found.get || apply(found.get, event, []) !== true) return;
        let at = time();
        try {
          const given = apply(stamp, event, []);
          if (given >= 0 && given < at) at = given;
        } catch (e) {}
        tap = event;
        trusted = found.get;
        tapped = at;
      } catch (e) {}
    };
    const taps = ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "auxclick", "dblclick", "contextmenu", "touchstart", "touchend", "keydown", "keypress", "keyup"];
    const hear = () => {
      for (let i = 0; i < taps.length; i++) apply(listen, w, [taps[i], seen, true]);
    };
    hear();
    const tapping = () => {
      try { return tap !== null && apply(trusted, tap, []) === true && apply(phase, tap, []) !== 0 && time() - tapped <= 1000; } catch (e) { return false; }
    };
    const Refused = w.DOMException;
    const Promised = w.Promise;
    const reject = Promised.reject;
    const refuse = () => apply(reject, Promised, [new Refused("The app may not use the clipboard here", "NotAllowedError")]);
    const calls = [["write", true], ["writeText", true], ["read", false], ["readText", false]];
    for (let i = 0; i < calls.length; i++) {
      const name = calls[i][0];
      const writes = calls[i][1];
      const found = describe(board, name);
      if (!found || typeof found.value !== "function") continue;
      const real = found.value;
      const guarded = function () {
        if (!writes || !tapping()) return refuse();
        return apply(real, this, arguments);
      };
      define(guarded, "name", { value: name });
      define(board, name, { value: guarded, writable: false, enumerable: found.enumerable, configurable: false });
    }
    const shut = (inner) => {
      try { if (inner && inner !== w) noAsyncClipboard(inner); } catch (e) {}
    };
    const count = describe(w, "length").get;
    const view = describe(w.Document.prototype, "defaultView").get;
    const sweep = () => {
      try { for (let i = apply(count, w, []); i-- > 0;) shut(w[i]); } catch (e) {}
    };
    const kinds = ["HTMLIFrameElement", "HTMLFrameElement", "HTMLObjectElement", "HTMLEmbedElement"];
    const reads = ["contentWindow", "contentDocument", "getSVGDocument"];
    for (let k = 0; k < kinds.length; k++) {
      const owner = w[kinds[k]] && w[kinds[k]].prototype;
      for (let r = 0; r < reads.length; r++) {
        const name = reads[r];
        const found = owner && describe(owner, name);
        const key = found && found.get ? "get" : "value";
        if (!found || typeof found[key] !== "function") continue;
        const read = found[key];
        found[key] = function () {
          const got = apply(read, this, arguments);
          try { shut(name === "contentWindow" ? got : apply(view, got, [])); } catch (e) {}
          return got;
        };
        try { define(owner, name, found); } catch (e) {}
      }
    }
    const Observer = w.MutationObserver;
    const observe = Observer.prototype.observe;
    const watch = (root) => {
      apply(observe, new Observer(sweep), [root, { subtree: true, childList: true }]);
      apply(listen, root, ["load", sweep, true]);
    };
    const attachShadow = w.Element.prototype.attachShadow;
    if (attachShadow) {
      w.Element.prototype.attachShadow = function () {
        const root = apply(attachShadow, this, arguments);
        try { watch(root); } catch (e) {}
        return root;
      };
    }
    const proto = w.Document.prototype;
    const reheard = (doc) => {
      try {
        if (apply(view, doc, []) !== w) return;
        apply(listen, doc, ["load", sweep, true]);
        hear();
      } catch (e) {}
    };
    const reopen = proto.open;
    if (typeof reopen === "function") {
      proto.open = function () {
        const got = apply(reopen, this, arguments);
        reheard(this);
        return got;
      };
    }
    const blank = proto.write;
    const writes = ["write", "writeln"];
    for (let i = 0; i < writes.length; i++) {
      const real = proto[writes[i]];
      if (typeof real !== "function") continue;
      proto[writes[i]] = function () {
        try { if (apply(view, this, []) === w) apply(blank, this, [""]); } catch (e) {}
        reheard(this);
        return apply(real, this, arguments);
      };
    }
    watch(w.document);
    sweep();
  } catch (e) {}
})(window)"#;

/// Sent with the guards, with every answer: frames only from the app's own origin (a `data:` or `blob:` frame
/// would run before the guards where the WebView does not run them there), and Trusted Types, which hands each
/// `javascript:` URL to the guards' policy before it runs. `VIEWER_GUARD_CSP` in `packages/core/src/viewerGuard.ts`.
const SERVICE_GUARD_CSP: &str =
    "frame-src 'self'; object-src 'self'; require-trusted-types-for 'script'";

/// `SERVICE_GUARD_CSP` for a worker's own script (its request's `Sec-Fetch-Dest`): no Trusted Types. No guard runs in
/// a worker to make the `default` policy, so Trusted Types there would refuse its every `importScripts`, `eval` and
/// `new Function`, and a worker has no `javascript:` URL or WebRTC to keep. `VIEWER_WORKER_GUARD_CSP` in
/// `packages/core/src/viewerGuard.ts`.
const SERVICE_WORKER_GUARD_CSP: &str = "frame-src 'self'; object-src 'self'";

/// The `Sec-Fetch-Dest` of a worker's own script: its answer's policy is the worker's.
const WORKER_DESTINATIONS: [&str; 3] = ["worker", "sharedworker", "serviceworker"];

/// The `Accept` of a request with no `Sec-Fetch-Dest` whose answer's policy is the worker's. WebKitGTK and WKWebView
/// send no `Sec-Fetch-Dest` to the scheme; they ask for a worker's script (and `importScripts`, a script, a fetch)
/// with exactly this, and for a page, a frame, an `<object>` or `<embed>` (a form's, `window.open`'s, a reload's too)
/// with the HTML `Accept`, which a page's script cannot change. A script or a fetch takes no policy from its answer.
const WORKER_ACCEPT: &str = "*/*";

/// The contact's headers that are not passed on: each makes the WebView send
/// something to a place it names, outside `connect-src` (violation and
/// network-error reports, and the endpoints they go to; `Link` preloads,
/// prefetches and early connections; `Speculation-Rules` prefetches and
/// prerenders). The same list as `OPENED_SERVICE_DROPPED_HEADERS` in
/// `packages/cli/src/services.ts`.
const DROPPED_HEADERS: [&str; 6] = [
    "content-security-policy-report-only",
    "reporting-endpoints",
    "report-to",
    "nel",
    "link",
    "speculation-rules",
];

/// The page's features, Ghostly's alone: the contact's `Permissions-Policy` (or the older `Feature-Policy`) could
/// allow them, so it takes their place. `VIEWER_PERMISSIONS_POLICY` in `packages/core/src/http.ts`.
const PERMISSIONS_POLICY: &str = "camera=(), microphone=(), display-capture=(), geolocation=(), midi=(), usb=(), serial=(), hid=(), clipboard-read=(), clipboard-write=(), idle-detection=(), local-fonts=(), window-management=(), storage-access=(), publickey-credentials-create=()";

/// A contact's headers that would set the page's features (`PERMISSIONS_POLICY`).
const FEATURE_HEADERS: [&str; 2] = ["permissions-policy", "feature-policy"];

/// The directives of a contact's policy that send reports to a URL it names,
/// dropped from it. The same list as `OPENED_SERVICE_DROPPED_DIRECTIVES`.
const DROPPED_DIRECTIVES: [&str; 2] = ["report-uri", "report-to"];

/// A contact's `Content-Security-Policy` value (one policy or several joined by
/// commas) without its report directives: `withoutReports` in the CLI.
fn without_reports(value: &str) -> String {
    value
        .split(',')
        .map(|policy| {
            policy
                .split(';')
                .filter(|directive| {
                    let name = directive.split_whitespace().next().unwrap_or("");
                    !DROPPED_DIRECTIVES
                        .iter()
                        .any(|dropped| dropped.eq_ignore_ascii_case(name))
                })
                .collect::<Vec<_>>()
                .join(";")
                .trim()
                .to_string()
        })
        .filter(|policy| !policy.replace(';', "").trim().is_empty())
        .collect::<Vec<_>>()
        .join(", ")
}

#[derive(Default)]
pub struct ViewerState {
    /// Window label → what it shows. The window decides where a request goes, not its URL.
    windows: Mutex<HashMap<String, Bound>>,
    pending: Mutex<HashMap<u64, oneshot::Sender<ServiceResponse>>>,
    /// Window label → its requests waiting for an answer and the bytes of their bodies (`Room`).
    held: Mutex<HashMap<String, (usize, usize)>>,
    next_id: AtomicU64,
}

/// What a viewer window was opened for.
#[derive(Clone, Debug, PartialEq)]
struct Bound {
    /// The contact's public key: where its requests go.
    peer: String,
    service: String,
    /// `<peer>.<tag>`, the part of the origin after the service.
    site: String,
    /// What a request with no answer says.
    unreachable: String,
    /// Hide my IP from contacts was on when it opened: `SERVICE_CSP_RELAY_ONLY` goes with every answer.
    relay_only: bool,
    /// Its content rule list is in, or it needs none: what it asks for is served (`wait_for_rules`). False from
    /// `open` until `rules_added` for a window opened with Hide my IP on, on macOS and Linux.
    rules_in: bool,
    /// When the Ghostly window was last told of the person's input here (`heard_input`).
    said: Option<Instant>,
}

#[derive(Clone, Serialize)]
struct ServiceRequest {
    id: u64,
    peer: String,
    service: String,
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body_b64: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ServiceResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body_b64: String,
}

/// Whether a window opened with Hide my IP on gets a content rule list here (`app_sandbox::Rules::RelayOnly`): its
/// CSP does not govern everything WebKit loads (WebKitGTK opens the connection a `<link rel=preconnect>` names).
const RULES_HERE: bool = cfg!(any(target_os = "macos", target_os = "linux"));

/// How long a request waits for its window's rule list (`wait_for_rules`): as long as an app window's runner
/// waits for its filter.
#[cfg(not(test))]
const RULES_TIMEOUT: Duration = Duration::from_secs(10);
#[cfg(test)]
const RULES_TIMEOUT: Duration = Duration::from_millis(300);
const RULES_POLL: Duration = Duration::from_millis(10);

/// What a request the main window never answered says, when the page gave no sentence of its own.
const UNREACHABLE: &str =
    "This service is not reachable. Services exist while their ghost is online.";
/// The longest sentence taken from the page for it: a line or two in any of the app's languages.
const UNREACHABLE_MAX_CHARS: usize = 400;

/// The page's sentence for a request with no answer, in the profile's language, or the English one when it gave
/// none, an empty one, or something that is not a short line of text.
fn unreachable_text(said: Option<String>) -> String {
    said.map(|text| text.trim().to_string())
        .filter(|text| {
            !text.is_empty()
                && text.chars().count() <= UNREACHABLE_MAX_CHARS
                && !text.chars().any(char::is_control)
        })
        .unwrap_or_else(|| UNREACHABLE.to_string())
}

pub(crate) fn is_label_safe(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// A chat's tag as `viewerTag` makes it: 16 characters of z-base-32.
pub(crate) fn is_tag(value: &str) -> bool {
    value.len() == 16
        && value
            .chars()
            .all(|c| "ybndrfg8ejkmcpqxot1uwisza345h769".contains(c))
}

/// Whether a request is for the one origin its window was opened for.
///
/// Windows and Android cannot register a non-standard scheme, so wry navigates
/// to `http://<scheme>.<host>` there and turns it back before the handler sees
/// it; both spellings name the same origin, so both are accepted.
fn is_own_origin(host: Option<&str>, site: &str, service: &str) -> bool {
    let own = format!("{}.{}", service, site);
    match host {
        Some(host) => {
            host.eq_ignore_ascii_case(&own)
                || host.eq_ignore_ascii_case(&format!("{}.{}", SCHEME, own))
        }
        None => false,
    }
}

/// Whether the window, or a frame in it, may go to `url`: its own origin (in either spelling, see
/// `is_own_origin`, each under its own scheme), an empty frame, or a blob the app made there. Never
/// the Ghostly window's pages or another website, which would show under the app's
/// "<title> — Ghostly" window title.
fn may_navigate(url: &url::Url, site: &str, service: &str) -> bool {
    let host = url.host_str().unwrap_or_default();
    match url.scheme() {
        SCHEME => host.eq_ignore_ascii_case(&format!("{}.{}", service, site)),
        "http" | "https" => host.eq_ignore_ascii_case(&format!("{}.{}.{}", SCHEME, service, site)),
        "about" => matches!(url.path(), "blank" | "srcdoc"),
        "blob" => url::Url::parse(url.path()).is_ok_and(|inner| {
            !matches!(inner.scheme(), "blob" | "about") && may_navigate(&inner, site, service)
        }),
        _ => false,
    }
}

/// The address a link the app opens in a new window (`target="_blank"`) goes to in the system browser, the way
/// the Ghostly window opens links since #415: a plain http(s) link to another site (`commands::is_web_link`).
/// None for the app's own origin, which has no second window, for anything that is not a web link, and for a
/// site on this machine or the local network (`is_local_host`).
fn external_target(url: &url::Url, site: &str, service: &str) -> Option<String> {
    if !matches!(url.scheme(), "http" | "https")
        || may_navigate(url, site, service)
        || is_local_host(url)
    {
        return None;
    }
    crate::commands::is_web_link(url.as_str()).then(|| url.as_str().to_string())
}

/// Whether a link names this machine or the local network: an address that is not public (loopback, private,
/// link-local, …), a name under a local suffix (`localhost`, mDNS `.local`, a router's `.lan` or `.home`, a company's
/// `.corp`: `local_names::LOCAL_SUFFIXES`), or a name of one label (`router`, `nas`)
/// that only a local resolver answers. The contact's page runs on the contact's side; opening such a link in the
/// person's browser sends it with the browser's cookies, past the browser's own guard for local addresses
/// (WebView2 opens one from script, with no click). A public name that resolves to a local address is not caught here.
fn is_local_host(url: &url::Url) -> bool {
    match url.host() {
        Some(url::Host::Ipv4(ip)) => !crate::link_preview::is_public(ip.into()),
        Some(url::Host::Ipv6(ip)) => !crate::link_preview::is_public(ip.into()),
        Some(url::Host::Domain(name)) => {
            let name = name.trim_end_matches('.').to_ascii_lowercase();
            !name.contains('.') || crate::local_names::under_local_suffix(&name)
        }
        None => true,
    }
}

/// Least time between two links a viewer window opens outside, even ones the person tapped: this keeps an app from
/// filling the browser with tabs.
const EXTERNAL_LINK_SPACING: Duration = Duration::from_secs(2);

/// Most links one viewer window opens outside in its life: past them, a page that keeps opening tabs opens no more.
const EXTERNAL_LINKS_PER_WINDOW: u32 = 20;

fn may_open_now(last: Option<std::time::Instant>, now: std::time::Instant) -> bool {
    last.is_none_or(|last| now.saturating_duration_since(last) >= EXTERNAL_LINK_SPACING)
}

/// The links a viewer window opened outside: when the last one went, and how many did.
#[derive(Default)]
struct OpenedOutside {
    last: Option<std::time::Instant>,
    count: u32,
}

impl OpenedOutside {
    /// Whether one more may open now: only one the person asked for with a tap or a key in the window
    /// (`by_the_person`), never one the page opened by itself, as it loads or from a timer. Counted when it may.
    fn take(&mut self, now: std::time::Instant, by_the_person: bool) -> bool {
        if !by_the_person
            || self.count >= EXTERNAL_LINKS_PER_WINDOW
            || !may_open_now(self.last, now)
        {
            return false;
        }
        self.last = Some(now);
        self.count += 1;
        true
    }
}

/// Most new-window requests `Asked` keeps that no `on_new_window` took yet.
#[cfg(any(windows, test))]
const ASKED_KEPT: usize = 32;

/// The new-window requests WebView2 made in a viewer window (`NewWindowRequested`), oldest first, each with whether
/// a tap or a key in the window made it (`IsUserInitiated`). WebView2 has no popup blocker: it asks for a window a
/// script opened as it loads just as for a click, and wry does not pass on which it was. The window's own handler
/// (`windows::tell`) is added after wry's, which hands the request to `on_new_window` only once the event is over,
/// so the answer is here by then. A request not found here (one made before the handler was in) opens nothing.
#[cfg(any(windows, test))]
#[derive(Default)]
struct Asked(std::collections::VecDeque<(String, bool)>);

#[cfg(any(windows, test))]
impl Asked {
    fn tell(&mut self, uri: String, by_the_person: bool) {
        if self.0.len() >= ASKED_KEPT {
            self.0.pop_front();
        }
        self.0.push_back((uri, by_the_person));
    }

    /// Whether the person made the oldest request for `to` still here; it is taken.
    fn by_the_person(&mut self, to: &url::Url) -> bool {
        let found = self
            .0
            .iter()
            .position(|(uri, _)| url::Url::parse(uri).is_ok_and(|uri| &uri == to));
        found
            .and_then(|at| self.0.remove(at))
            .is_some_and(|(_, by_the_person)| by_the_person)
    }
}

/// WebView2's word on every new-window request of a viewer window, kept in `asked`.
#[cfg(windows)]
mod windows {
    use std::sync::{Arc, Mutex};
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller;
    use webview2_com::NewWindowRequestedEventHandler;

    pub(super) fn tell(controller: ICoreWebView2Controller, asked: Arc<Mutex<super::Asked>>) {
        unsafe {
            let Ok(core) = controller.CoreWebView2() else {
                return;
            };
            let handler = NewWindowRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else {
                    return Ok(());
                };
                let mut uri = windows_core::PWSTR::null();
                args.Uri(&mut uri)?;
                let uri = webview2_com::take_pwstr(uri);
                let mut by_the_person = windows_core::BOOL::default();
                args.IsUserInitiated(&mut by_the_person)?;
                if let Ok(mut asked) = asked.lock() {
                    asked.tell(uri, by_the_person.as_bool());
                }
                Ok(())
            }));
            let mut token = 0i64;
            let _ = core.add_NewWindowRequested(&handler, &mut token);
        }
    }
}

/// On macOS a page's script may open windows with no click (`javaScriptCanOpenWindowsAutomatically` is YES there):
/// off, WebKit asks for a new window only on a tap or a key in the page, as WebKitGTK does (`viewer_settings`).
/// False when the window has no preferences to turn it off in.
#[cfg(target_os = "macos")]
fn no_script_windows(webview: *mut std::ffi::c_void) -> bool {
    use objc2::msg_send;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, Bool};
    let Some(webview) = (unsafe { (webview as *mut AnyObject).as_ref() }) else {
        return false;
    };
    let configuration: Option<Retained<AnyObject>> = unsafe { msg_send![webview, configuration] };
    let preferences: Option<Retained<AnyObject>> =
        configuration.and_then(|c| unsafe { msg_send![&*c, preferences] });
    match preferences {
        Some(preferences) => {
            let _: () = unsafe {
                msg_send![&*preferences, setJavaScriptCanOpenWindowsAutomatically: Bool::NO]
            };
            true
        }
        None => {
            crate::diagnostics::log("viewer: no preferences, no link opens outside");
            false
        }
    }
}

/// Whether the person asked for a new window the page wants: on Windows, WebView2's word on that request
/// (`Asked`); on macOS and Linux, whether script windows are off yet (`settle`): from then on the engine asks
/// only on a tap or a key in the page. Nothing opens before.
#[derive(Clone, Default)]
struct ByThePerson {
    #[cfg(windows)]
    asked: std::sync::Arc<Mutex<Asked>>,
    #[cfg(not(windows))]
    script_windows_off: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl ByThePerson {
    fn asked_for(&self, to: &url::Url) -> bool {
        #[cfg(windows)]
        {
            self.asked
                .lock()
                .is_ok_and(|mut asked| asked.by_the_person(to))
        }
        #[cfg(not(windows))]
        {
            let _ = to;
            self.script_windows_off.load(Ordering::SeqCst)
        }
    }
}

/// Whether a download a page asks for may start: never, in a window that shows a contact's page or an
/// installed app (`app_sandbox`). With no answer at all WebKitGTK and WebView2 save the file themselves, in
/// the person's Downloads folder under the name the page gives, with no click and no question. Answering no
/// to the request cancels it before a byte is written.
pub fn may_download(event: &tauri::webview::DownloadEvent<'_>) -> bool {
    !matches!(event, tauri::webview::DownloadEvent::Requested { .. })
}

/// The window's `WebKitSettings` on Linux. Never element full screen: it would take the title bar, and with it the
/// "— Ghostly" that says whose page this is, and WebKitGTK 2.50 aborts the whole app on it (`fullscreen.rs`).
/// Never a window a script opens by itself (`ByThePerson`): off by default, and kept so.
#[cfg(target_os = "linux")]
fn viewer_settings(settings: &webkit2gtk::Settings) {
    use webkit2gtk::SettingsExt;
    settings.set_enable_fullscreen(false);
    settings.set_javascript_can_open_windows_automatically(false);
}

/// The window's web view on Linux, as it is made, before the page runs: its settings, and no print dialog. Whether
/// the settings are in (`ByThePerson` opens nothing outside until they are).
#[cfg(target_os = "linux")]
fn viewer_webview(webview: &webkit2gtk::WebView) -> bool {
    use webkit2gtk::WebViewExt;
    let settled = match WebViewExt::settings(webview) {
        Some(settings) => {
            viewer_settings(&settings);
            true
        }
        None => false,
    };
    crate::app_sandbox::no_print(webview);
    settled
}

pub fn open<R: tauri::Runtime>(
    app: &AppHandle<R>,
    peer: String,
    service: String,
    tag: String,
    title: String,
    unreachable: Option<String>,
    relay_only: Option<bool>,
) -> Result<(), String> {
    if !is_label_safe(&peer) || !is_label_safe(&service) || !is_tag(&tag) {
        return Err("Invalid service".into());
    }
    let site = format!("{}.{}", peer, tag);
    let relay_only = relay_only.unwrap_or(false);
    let state = app.state::<ViewerState>();
    let label = format!("svc-{}", state.next_id.fetch_add(1, Ordering::Relaxed));
    state
        .windows
        .lock()
        .map_err(|_| "viewer state poisoned")?
        .insert(
            label.clone(),
            Bound {
                peer,
                service: service.clone(),
                site: site.clone(),
                unreachable: unreachable_text(unreachable),
                relay_only,
                rules_in: !(relay_only && RULES_HERE),
                said: None,
            },
        );

    // One origin per contact, service and chat of this profile keeps their storage apart.
    let url = format!("{}://{}.{}/", SCHEME, service, site)
        .parse()
        .map_err(|e| format!("URL: {}", e))?;
    let (link_site, link_service) = (site.clone(), service.clone());
    let opened_outside = Mutex::new(OpenedOutside::default());
    let by_the_person = ByThePerson::default();
    let asked = by_the_person.clone();
    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::CustomProtocol(url));
    // On Windows the app keeps its storage in a WebView2 profile of its own, gone whole once it is forgotten.
    #[cfg(windows)]
    if let Some(folder) = crate::forget_origins::app_folder(app, &format!("{service}.{site}")) {
        builder = builder.data_directory(folder);
    }
    for guard in frame_guards(relay_only) {
        builder = builder.initialization_script_for_all_frames(guard);
    }
    let window = builder
        .title(format!("{} — Ghostly", title))
        // The window itself never leaves its origin: a plain link to another site, a script or a frame that
        // goes there is refused, with no click to tell them apart.
        .on_navigation(move |to| may_navigate(to, &site, &service))
        // A link the person opens in a new window (`target="_blank"`, a tap or a key) opens in the system
        // browser; one the page opens by itself opens nothing. No window is ever made here.
        .on_new_window(move |to, _| {
            if let Some(target) = external_target(&to, &link_site, &link_service) {
                let by_the_person = asked.asked_for(&to);
                if let Ok(mut opened) = opened_outside.lock() {
                    if opened.take(std::time::Instant::now(), by_the_person) {
                        let _ = crate::commands::launch(&target);
                    }
                }
            }
            tauri::webview::NewWindowResponse::Deny
        })
        // The app never saves a file by itself.
        .on_download(|_, event| may_download(&event))
        // Never the microphone, the camera, the screen or the location, as in an app window: without an answer of
        // ours macOS grants the first two with no question.
        .on_permission_request(|_, kind| crate::app_sandbox::capture_answer(kind))
        .inner_size(1100.0, 760.0)
        .build()
        .map_err(|e| format!("Window: {}", e))?;
    if let Err(e) = settle(&window, by_the_person) {
        let _ = window.close();
        return Err(format!("Window: {}", e));
    }
    crate::downloads::trim(&window, crate::downloads::Window::Contact);
    // The person's taps and keys here go to the contact's page, never to the Ghostly window: its lock screen hears
    // them from the system (`heard_input`), or it would lock them out mid-use and close this window.
    watch_input(app, &window, &label);
    // With Hide my IP on, a rule list that blocks every HTTP(S) and WS(S) load goes in just after the window is
    // made, as an app window's filter on Linux (`app_sandbox::add_rules`); nothing is served to it before
    // (`handle`), so no page of the contact's runs there without it.
    #[cfg(all(any(target_os = "macos", target_os = "linux"), not(test)))]
    if relay_only {
        let (handle, added) = (app.clone(), label.clone());
        let done = move |result| rules_added(&handle, &added, result);
        if let Err(e) =
            crate::app_sandbox::add_rules(&window, crate::app_sandbox::Rules::RelayOnly, done)
        {
            rules_added(app, &label, Err(e.clone()));
            return Err(e);
        }
    }
    Ok(())
}

/// The scripts the app's every frame runs before its own code, in this order: the clipboard guard always, then the
/// WebRTC guard with Hide my IP from contacts on (the web runner's order), then the Desktop's async clipboard guard.
fn frame_guards(relay_only: bool) -> Vec<&'static str> {
    if relay_only {
        vec![CLIPBOARD_GUARD, SERVICE_GUARD, ASYNC_CLIPBOARD_GUARD]
    } else {
        vec![CLIPBOARD_GUARD, ASYNC_CLIPBOARD_GUARD]
    }
}

/// No element full screen, before the page has a click to ask for it. On macOS wry turns it on as it builds the
/// webview, so it goes off again here, as in an app window. WebView2's only fills the webview: the title stays.
/// And what tells a link the person opened from one the page opened by itself (`ByThePerson`): script windows off
/// on macOS and Linux, WebView2's word on each request on Windows.
fn settle<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
    by_the_person: ByThePerson,
) -> tauri::Result<()> {
    #[cfg(target_os = "linux")]
    let done = window.with_webview(move |platform| {
        if viewer_webview(&platform.inner()) {
            by_the_person
                .script_windows_off
                .store(true, Ordering::SeqCst);
        }
    });
    #[cfg(target_os = "macos")]
    let done = window.with_webview(move |platform| {
        crate::app_sandbox::webkit::no_element_fullscreen(platform.inner());
        if no_script_windows(platform.inner()) {
            by_the_person
                .script_windows_off
                .store(true, Ordering::SeqCst);
        }
    });
    #[cfg(windows)]
    let done = window
        .with_webview(move |platform| windows::tell(platform.controller(), by_the_person.asked));
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    let done = {
        let _ = (window, by_the_person);
        Ok(())
    };
    done
}

/// A window's rule list is in: what it asks for is served from now on. One that could not be added closes the
/// window, its binding dropped first, so nothing is served to it.
#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn rules_added<R: tauri::Runtime>(app: &AppHandle<R>, label: &str, result: Result<(), String>) {
    let state = app.state::<ViewerState>();
    match result {
        Ok(()) => {
            if let Ok(mut windows) = state.windows.lock() {
                if let Some(bound) = windows.get_mut(label) {
                    bound.rules_in = true;
                }
            }
        }
        Err(e) => {
            crate::diagnostics::log(&format!("service window: no rule list ({e}), closed"));
            forget_window(app, label);
            if let Some(window) = app.get_webview_window(label) {
                let _ = window.close();
            }
        }
    }
}

/// Waits until the window's rule list is in (`Bound::rules_in`), or it is no longer bound (the caller refuses it
/// then). False when the list is not in after `RULES_TIMEOUT`.
async fn wait_for_rules(state: &ViewerState, label: &str) -> bool {
    let deadline = tokio::time::Instant::now() + RULES_TIMEOUT;
    loop {
        let rules_in = state
            .windows
            .lock()
            .ok()
            .and_then(|windows| windows.get(label).map(|bound| bound.rules_in));
        if rules_in != Some(false) {
            return true;
        }
        if tokio::time::Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(RULES_POLL).await;
    }
}

pub fn respond<R: tauri::Runtime>(app: &AppHandle<R>, id: u64, response: ServiceResponse) {
    if let Ok(mut pending) = app.state::<ViewerState>().pending.lock() {
        if let Some(sender) = pending.remove(&id) {
            let _ = sender.send(response);
        }
    }
}

/// The policy of Ghostly's own answers on the app's origin (`plain`): nothing loads from them. The app could frame
/// one and fetch or load through it, under this policy instead of `SERVICE_CSP`. The web runner's `ownPolicy` in
/// `apps/web/src/svc/worker.ts`.
const OWN_ANSWER_CSP: &str =
    "frame-ancestors 'self'; default-src 'none'; form-action 'none'; base-uri 'none'";

fn plain(status: StatusCode, message: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header("content-type", "text/plain; charset=utf-8")
        .header("content-security-policy", OWN_ANSWER_CSP)
        .header("x-content-type-options", "nosniff")
        .body(message.as_bytes().to_vec())
        .expect("static response")
}

/// One request's place in its window's room (`MAX_PENDING_REQUESTS`, `MAX_PENDING_BODY_BYTES`), given back when it
/// is dropped: answered, timed out, or let go of by the page.
struct Room<'a> {
    held: &'a Mutex<HashMap<String, (usize, usize)>>,
    label: &'a str,
    bytes: usize,
}

impl<'a> Room<'a> {
    fn take(state: &'a ViewerState, label: &'a str, bytes: usize) -> Option<Self> {
        let mut held = state.held.lock().ok()?;
        let (count, total) = held.entry(label.to_string()).or_default();
        if *count >= MAX_PENDING_REQUESTS || *total + bytes > MAX_PENDING_BODY_BYTES {
            return None;
        }
        *count += 1;
        *total += bytes;
        Some(Room {
            held: &state.held,
            label,
            bytes,
        })
    }
}

impl Drop for Room<'_> {
    fn drop(&mut self) {
        let Ok(mut held) = self.held.lock() else {
            return;
        };
        if let Some((count, total)) = held.get_mut(self.label) {
            *count -= 1;
            *total -= self.bytes;
            if *count == 0 {
                held.remove(self.label);
            }
        }
    }
}

pub async fn handle<R: tauri::Runtime>(
    app: AppHandle<R>,
    label: String,
    request: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    // A hidden window clearing an origin (`forget_origins`): served the app's cleaning page, never the contact's.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    if let Some(response) = crate::forget_origins::serve(&app, &label, &request) {
        return response;
    }
    let state = app.state::<ViewerState>();
    // With Hide my IP on, nothing is served before the window's rule list is in (`open`): the page could name a
    // server the rule list blocks and the CSP does not.
    if !wait_for_rules(&state, &label).await {
        return plain(
            StatusCode::SERVICE_UNAVAILABLE,
            "This window is not ready yet.",
        );
    }
    let Some(Bound {
        peer,
        service,
        site,
        unreachable,
        relay_only,
        ..
    }) = state
        .windows
        .lock()
        .ok()
        .and_then(|w| w.get(&label).cloned())
    else {
        return plain(
            StatusCode::FORBIDDEN,
            "This window does not show a Ghostly service.",
        );
    };

    // The window is bound to one contact and service, and requests are routed by
    // that binding rather than by the URL. So an app that navigates or frames
    // another contact's host would still be served by its own contact, while the
    // document it gets runs in that other contact's origin, with that app's
    // storage and cookies. Refuse before anything of theirs is served there.
    if !is_own_origin(request.uri().host(), &site, &service) {
        return plain(
            StatusCode::FORBIDDEN,
            "This window only shows the service it was opened for.",
        );
    }

    // Refused before the body is copied and base64'd into the main window, which would only refuse it there.
    let bytes = request.body().len();
    if bytes > MAX_REQUEST_BODY_BYTES {
        return plain(
            StatusCode::PAYLOAD_TOO_LARGE,
            "The request body is too large.",
        );
    }
    let Some(_room) = Room::take(&state, &label, bytes) else {
        return plain(
            StatusCode::SERVICE_UNAVAILABLE,
            "Too many requests are waiting for an answer.",
        );
    };

    let id = state.next_id.fetch_add(1, Ordering::Relaxed);
    let (sender, receiver) = oneshot::channel();
    if let Ok(mut pending) = state.pending.lock() {
        pending.insert(id, sender);
    }

    let uri = request.uri();
    let path = match uri.query() {
        Some(query) => format!("{}?{}", uri.path(), query),
        None => uri.path().to_string(),
    };
    let payload = ServiceRequest {
        id,
        peer,
        service,
        method: request.method().to_string(),
        path,
        headers: request
            .headers()
            .iter()
            .filter_map(|(name, value)| Some((name.to_string(), value.to_str().ok()?.to_string())))
            .collect(),
        body_b64: (!request.body().is_empty()).then(|| STANDARD.encode(request.body())),
    };
    if app.emit_to("main", REQUEST_EVENT, payload).is_err() {
        return plain(StatusCode::BAD_GATEWAY, "Ghostly is not running.");
    }

    let answer = tokio::time::timeout(REQUEST_TIMEOUT, receiver).await;
    if let Ok(mut pending) = state.pending.lock() {
        pending.remove(&id);
    }
    let Ok(Ok(answer)) = answer else {
        return plain(StatusCode::GATEWAY_TIMEOUT, &unreachable);
    };

    let mut response = Response::builder().status(answer.status);
    // One header, its policies joined by commas: on macOS wry keeps only the
    // last of two headers with the same name.
    let mut policies = Vec::new();
    for (name, value) in &answer.headers {
        if DROPPED_HEADERS
            .iter()
            .any(|dropped| dropped.eq_ignore_ascii_case(name))
        {
            continue;
        }
        if FEATURE_HEADERS
            .iter()
            .any(|feature| feature.eq_ignore_ascii_case(name))
        {
            continue;
        }
        if name.eq_ignore_ascii_case("content-security-policy") {
            let policy = without_reports(value);
            if !policy.is_empty() {
                policies.push(policy);
            }
        } else {
            response = response.header(name.as_str(), value.as_str());
        }
    }
    // The guards' own, whatever the setting: the clipboard guard runs in every frame, and a worker takes the
    // worker's variant of its policy.
    let header = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
    };
    let worker = match header("sec-fetch-dest") {
        Some(destination) => WORKER_DESTINATIONS
            .iter()
            .any(|worker| worker.eq_ignore_ascii_case(destination)),
        None => header("accept").is_some_and(|accept| accept.trim() == WORKER_ACCEPT),
    };
    policies.push(
        if worker {
            SERVICE_WORKER_GUARD_CSP
        } else {
            SERVICE_GUARD_CSP
        }
        .to_string(),
    );
    policies.push(
        if relay_only {
            SERVICE_CSP_RELAY_ONLY
        } else {
            SERVICE_CSP
        }
        .to_string(),
    );
    response = response.header("content-security-policy", policies.join(", "));
    response = response.header("permissions-policy", PERMISSIONS_POLICY);
    response
        .body(STANDARD.decode(answer.body_b64).unwrap_or_default())
        .unwrap_or_else(|_| {
            plain(
                StatusCode::BAD_GATEWAY,
                "The service sent an invalid response.",
            )
        })
}

pub fn forget_window<R: tauri::Runtime>(app: &AppHandle<R>, label: &str) {
    if let Ok(mut windows) = app.state::<ViewerState>().windows.lock() {
        windows.remove(label);
    }
}

/// The system gave the viewer window `label` a tap, click or key (GTK's or AppKit's own event, or Windows' own input
/// with the window in front), which no script in the contact's page can make: the Ghostly window is told
/// (`INPUT_EVENT`), at most every `INPUT_EVERY`, and its lock screen counts it as the person's activity. A window no
/// longer bound (closed, or closed for the lock) tells nothing.
#[cfg_attr(
    not(any(test, target_os = "linux", target_os = "macos", windows)),
    allow(dead_code)
)]
fn heard_input<R: tauri::Runtime>(app: &AppHandle<R>, label: &str, now: Instant) {
    let Some(state) = app.try_state::<ViewerState>() else {
        return;
    };
    let say = state.windows.lock().is_ok_and(|mut windows| {
        windows.get_mut(label).is_some_and(|bound| {
            let say = bound
                .said
                .is_none_or(|at| now.saturating_duration_since(at) >= INPUT_EVERY);
            if say {
                bound.said = Some(now);
            }
            say
        })
    });
    if say {
        let _ = app.emit_to("main", INPUT_EVENT, ());
    }
}

/// Hears the system's own input in a viewer window: GTK's on Linux and AppKit's on macOS, as an app window's
/// (`app_sandbox`), before the page gets it. WebView2 hands the window none, so on Windows the window is asked once a
/// second while it is open: in front, with the system's last input just now.
fn watch_input<R: tauri::Runtime>(
    app: &AppHandle<R>,
    window: &tauri::WebviewWindow<R>,
    label: &str,
) {
    let (app, label) = (app.clone(), label.to_string());
    #[cfg(all(target_os = "linux", not(test)))]
    let _ = window.with_webview(move |platform| {
        crate::app_sandbox::webkitgtk::watch_input(&platform.inner(), move || {
            heard_input(&app, &label, Instant::now())
        })
    });
    #[cfg(all(target_os = "macos", not(test)))]
    let _ = window.with_webview(move |platform| {
        crate::app_sandbox::webkit::watch_input(platform.inner(), move || {
            heard_input(&app, &label, Instant::now())
        })
    });
    #[cfg(all(windows, not(test)))]
    if let Ok(hwnd) = window.hwnd() {
        let hwnd = hwnd.0 as usize;
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(1));
            let bound = app
                .try_state::<ViewerState>()
                .and_then(|state| state.windows.lock().ok().map(|w| w.contains_key(&label)));
            if bound != Some(true) {
                return;
            }
            if win_input::just_now_in_front(hwnd, Duration::from_millis(1500)) {
                heard_input(&app, &label, Instant::now());
            }
        });
    }
    #[cfg(any(test, not(any(target_os = "linux", target_os = "macos", windows))))]
    let _ = (app, window, label);
}

/// Windows' own record of input: the window in front, and when the system last had a key, click or move.
#[cfg(all(windows, not(test)))]
mod win_input {
    use std::time::Duration;

    #[repr(C)]
    struct LastInputInfo {
        size: u32,
        time: u32,
    }

    #[link(name = "user32")]
    extern "system" {
        fn GetForegroundWindow() -> *mut std::ffi::c_void;
        fn GetLastInputInfo(info: *mut LastInputInfo) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetTickCount() -> u32;
    }

    /// Whether `hwnd` is the window in front and the system had input within `within`: the person's, as no page can
    /// make the system's input.
    pub fn just_now_in_front(hwnd: usize, within: Duration) -> bool {
        if unsafe { GetForegroundWindow() } as usize != hwnd {
            return false;
        }
        let mut info = LastInputInfo {
            size: std::mem::size_of::<LastInputInfo>() as u32,
            time: 0,
        };
        if unsafe { GetLastInputInfo(&mut info) } == 0 {
            return false;
        }
        let since = unsafe { GetTickCount() }.wrapping_sub(info.time);
        u128::from(since) < within.as_millis()
    }
}

/// The page that opened the viewer windows is gone (a profile switch, a reload, the WebView back after its process
/// died) or its profile locked: every one of them closes. The page there now would answer their requests over its own
/// chat with that contact, with the other profile's cookies in the window, and a locked one would go on answering
/// them behind the lock screen. Their bindings go first, so a request still to come is refused, and every request
/// still waiting fails at once.
pub fn close_all<R: tauri::Runtime>(app: &AppHandle<R>) {
    let Some(state) = app.try_state::<ViewerState>() else {
        return;
    };
    for label in forget_all(&state) {
        if let Some(window) = app.get_webview_window(&label) {
            let _ = window.close();
        }
    }
}

/// The windows showing one of `hosts` (`<service>.<peer>.<tag>`) close, their bindings dropped first as in
/// `close_all`: what their app kept there is being forgotten (`forget_origins`).
pub fn close_showing<R: tauri::Runtime>(app: &AppHandle<R>, hosts: &[String]) {
    let Some(state) = app.try_state::<ViewerState>() else {
        return;
    };
    for label in forget_showing(&state, hosts) {
        if let Some(window) = app.get_webview_window(&label) {
            let _ = window.close();
        }
    }
}

/// Drops the bindings of the windows showing one of `hosts`, and names those windows.
fn forget_showing(state: &ViewerState, hosts: &[String]) -> Vec<String> {
    let Ok(mut windows) = state.windows.lock() else {
        return Vec::new();
    };
    let labels: Vec<String> = windows
        .iter()
        .filter(|(_, bound)| {
            let own = format!("{}.{}", bound.service, bound.site);
            hosts.iter().any(|host| host.eq_ignore_ascii_case(&own))
        })
        .map(|(label, _)| label.clone())
        .collect();
    for label in &labels {
        windows.remove(label);
    }
    labels
}

/// Drops every binding and every request still waiting, and names the windows.
fn forget_all(state: &ViewerState) -> Vec<String> {
    let labels = state
        .windows
        .lock()
        .map(|mut windows| windows.drain().map(|(label, _)| label).collect())
        .unwrap_or_default();
    if let Ok(mut pending) = state.pending.lock() {
        pending.clear();
    }
    labels
}

/// A viewer window is one contact's app in one origin. What it asks for has to
/// be that origin, or its contact would be serving code into another one.
#[cfg(test)]
mod tests {
    // covers: services.desktop-viewer
    use super::*;
    use tauri::test::{mock_builder, MockRuntime};

    const PEER: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const OTHER: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    /// PEER's chat with this profile (`<peer>.<tag>`), and the same contact's chat with another profile.
    const SITE: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.ybndrfg8ejkmcpqx";
    const OTHER_PROFILE: &str =
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.ot1uwisza345h769";

    fn app() -> tauri::App<MockRuntime> {
        mock_builder()
            .manage(ViewerState::default())
            .build(tauri::generate_context!(test = true))
            .expect("app")
    }

    /// The window shows `atlas` from PEER; every other host is another origin.
    fn status_for(url: &str) -> StatusCode {
        let app = app();
        app.state::<ViewerState>().windows.lock().unwrap().insert(
            "svc-1".into(),
            Bound {
                peer: PEER.into(),
                service: "atlas".into(),
                site: SITE.into(),
                unreachable: UNREACHABLE.into(),
                relay_only: false,
                rules_in: true,
                said: None,
            },
        );
        let request = Request::builder()
            .uri(url)
            .body(Vec::new())
            .expect("request");
        tauri::async_runtime::block_on(handle(app.handle().clone(), "svc-1".into(), request))
            .status()
    }

    #[test]
    fn another_contacts_origin_is_refused() {
        // Navigated or framed by the app this window shows: served by PEER, but
        // running as OTHER's app, which is where that app keeps its data.
        assert_eq!(
            status_for(&format!("{}://atlas.{}.ybndrfg8ejkmcpqx/", SCHEME, OTHER)),
            StatusCode::FORBIDDEN
        );
        // The same contact, a service the window was not opened for.
        assert_eq!(
            status_for(&format!("{}://notes.{}/", SCHEME, SITE)),
            StatusCode::FORBIDDEN
        );
        // The same contact and service as another profile's chat sees them, or with no chat at all: that
        // origin's storage is another profile's, or what a profile cleared or deleted left behind.
        for elsewhere in [OTHER_PROFILE, PEER] {
            assert_eq!(
                status_for(&format!("{}://atlas.{}/", SCHEME, elsewhere)),
                StatusCode::FORBIDDEN,
                "{elsewhere}"
            );
        }
    }

    #[test]
    fn its_own_origin_is_recognised() {
        let own = format!("atlas.{}", SITE);
        assert!(is_own_origin(Some(&own), SITE, "atlas"));
        // How Windows and Android spell the same origin.
        assert!(is_own_origin(
            Some(&format!("{}.{}", SCHEME, own)),
            SITE,
            "atlas"
        ));
        assert!(!is_own_origin(
            Some(&format!("atlas.{}.ybndrfg8ejkmcpqx", OTHER)),
            SITE,
            "atlas"
        ));
        assert!(!is_own_origin(Some(&format!("evil{}", own)), SITE, "atlas"));
        assert!(!is_own_origin(
            Some(&format!("{}.evil.test", own)),
            SITE,
            "atlas"
        ));
        assert!(!is_own_origin(None, SITE, "atlas"));
    }

    fn may(url: &str) -> bool {
        may_navigate(&url::Url::parse(url).unwrap(), SITE, "atlas")
    }

    #[test]
    fn the_window_stays_on_its_own_origin() {
        for own in [
            format!("{SCHEME}://atlas.{SITE}/"),
            format!("{SCHEME}://atlas.{SITE}/maps/2?x=1#top"),
            format!("{SCHEME}://ATLAS.{SITE}/"),
            // How Windows and Android spell it.
            format!("http://{SCHEME}.atlas.{SITE}/page"),
            format!("https://{SCHEME}.atlas.{SITE}/page"),
            // Frames the app makes of its own.
            "about:blank".into(),
            "about:srcdoc".into(),
            format!("blob:{SCHEME}://atlas.{SITE}/1b4e28ba-2fa1-11d2-883f-0016d3cca427"),
        ] {
            assert!(may(&own), "{own}");
        }
        for elsewhere in [
            // The Ghostly window's own origin, under a "<title> — Ghostly" title.
            "tauri://localhost/".to_string(),
            "http://tauri.localhost/".into(),
            "https://example.com/login".into(),
            "http://127.0.0.1:3400/".into(),
            "file:///etc/passwd".into(),
            "data:text/html,<h1>Ghostly</h1>".into(),
            "javascript:alert(1)".into(),
            "about:config".into(),
            // Another contact's, or another app of the same contact.
            format!("{SCHEME}://atlas.{OTHER}.ybndrfg8ejkmcpqx/"),
            format!("{SCHEME}://notes.{SITE}/"),
            format!("{SCHEME}://atlas.{SITE}.evil.test/"),
            // The Windows spelling is wry's alone: under the custom scheme it is another host.
            format!("{SCHEME}://{SCHEME}.atlas.{SITE}/"),
            // A real website whose name happens to spell the origin.
            format!("https://atlas.{SITE}/"),
            "blob:https://example.com/1b4e28ba-2fa1-11d2-883f-0016d3cca427".into(),
            format!("blob:{SCHEME}://atlas.{OTHER}.ybndrfg8ejkmcpqx/1b4e28ba-2fa1-11d2-883f-0016d3cca427"),
        ] {
            assert!(!may(&elsewhere), "{elsewhere}");
        }
    }

    fn outside(url: &str) -> Option<String> {
        external_target(&url::Url::parse(url).unwrap(), SITE, "atlas")
    }

    #[test]
    fn a_new_window_link_to_another_site_opens_in_the_system_browser() {
        // covers: app.external-links
        for web in [
            "https://example.com/docs?page=2#intro",
            "http://news.example/story",
            "https://pt.wikipedia.org/wiki/São_Paulo",
            "https://münchen.de/",
        ] {
            let target = outside(web).unwrap_or_else(|| panic!("{web}"));
            // As `url` writes it: percent-encoded, the host in punycode, what the system opener takes.
            assert!(crate::commands::is_web_link(&target), "{target}");
        }
        assert_eq!(
            outside("https://münchen.de/straße").as_deref(),
            Some("https://xn--mnchen-3ya.de/stra%C3%9Fe")
        );
        for kept in [
            // The app's own origin has no second window; Ghostly's own pages never open from here.
            format!("{SCHEME}://atlas.{SITE}/other"),
            format!("http://{SCHEME}.atlas.{SITE}/page"),
            format!("https://{SCHEME}.atlas.{SITE}/page"),
            "tauri://localhost/".into(),
            "file:///etc/passwd".into(),
            "javascript:alert(1)".into(),
            "data:text/html,<h1>Ghostly</h1>".into(),
            "about:blank".into(),
            "blob:https://example.com/1b4e28ba-2fa1-11d2-883f-0016d3cca427".into(),
            "mailto:a@example.com".into(),
        ] {
            assert_eq!(outside(&kept), None, "{kept}");
        }
    }

    #[test]
    fn a_new_window_link_to_this_machine_or_the_local_network_opens_nowhere() {
        for local in [
            "http://127.0.0.1:8080/admin",
            "http://127.1/",
            "http://2130706433/",
            "http://0.0.0.0:3000/",
            "http://[::1]:9000/",
            "http://[::ffff:127.0.0.1]/",
            "http://[fe80::1]/",
            "http://[fd00::1]/",
            "http://192.168.1.1/cgi-bin/reboot",
            "https://10.0.0.5/",
            "http://172.16.0.1/",
            "http://169.254.169.254/latest/meta-data/",
            "http://100.81.12.32/",
            "http://localhost:5173/",
            "http://LOCALHOST./",
            "http://0123456789abcdef0123456789abcdef.localhost:4000/",
            "http://printer.local/",
            "http://router/",
            "http://metadata.google.internal/",
            "http://nas.home.arpa/",
            "http://router.lan/",
            "http://NAS.Lan./",
            "http://router.home/",
            "http://nas.localdomain/",
            "http://hr.intranet/",
            "http://files.corp/",
        ] {
            assert_eq!(outside(local), None, "{local}");
        }
        assert!(outside("https://8.8.8.8/").is_some());
        assert!(outside("https://example.com/").is_some());
    }

    #[test]
    fn a_window_opens_at_most_twenty_links_outside_in_its_life() {
        let mut opened = OpenedOutside::default();
        let start = std::time::Instant::now();
        for n in 0..EXTERNAL_LINKS_PER_WINDOW {
            assert!(opened.take(start + EXTERNAL_LINK_SPACING * n, true), "{n}");
        }
        assert!(!opened.take(start + EXTERNAL_LINK_SPACING * 100, true));
        // And the spacing still holds before the cap.
        let mut fresh = OpenedOutside::default();
        assert!(fresh.take(start, true));
        assert!(!fresh.take(start + Duration::from_millis(1999), true));
    }

    #[test]
    fn a_link_the_page_opens_by_itself_opens_nothing_outside() {
        let mut opened = OpenedOutside::default();
        let start = std::time::Instant::now();
        // As it loads, from a timer, many times over: never, and none of it counts.
        for n in 0..EXTERNAL_LINKS_PER_WINDOW * 2 {
            assert!(
                !opened.take(start + EXTERNAL_LINK_SPACING * n, false),
                "{n}"
            );
        }
        assert_eq!(opened.count, 0);
        assert!(opened.take(start, true));
        assert!(!opened.take(start + EXTERNAL_LINK_SPACING, false));
        // Before the window knows how to tell the two apart, nothing is the person's.
        let link = url::Url::parse("https://example.org/").unwrap();
        assert!(!ByThePerson::default().asked_for(&link));
    }

    #[test]
    fn webview2s_word_on_each_new_window_request_says_whether_the_person_made_it() {
        let url = |s: &str| url::Url::parse(s).unwrap();
        let mut asked = Asked::default();
        // A request WebView2 never told of (made before the window's handler was in) is no one's.
        assert!(!asked.by_the_person(&url("https://example.org/")));
        asked.tell("https://example.org/".into(), false);
        asked.tell("https://example.com/docs".into(), true);
        asked.tell("https://example.org/".into(), true);
        assert!(asked.by_the_person(&url("https://example.com/docs")));
        // Each word is taken once.
        assert!(!asked.by_the_person(&url("https://example.com/docs")));
        // Oldest first: the script's request, then the tapped one.
        assert!(!asked.by_the_person(&url("https://example.org/")));
        assert!(asked.by_the_person(&url("https://example.org/")));
        assert!(!asked.by_the_person(&url("https://example.org/")));
        // As `url` writes it, which is what `on_new_window` gets.
        asked.tell("https://München.de/straße".into(), true);
        assert!(asked.by_the_person(&url("https://xn--mnchen-3ya.de/stra%C3%9Fe")));
        // What is never taken does not pile up.
        for n in 0..ASKED_KEPT * 2 {
            asked.tell(format!("https://example.org/{n}"), true);
        }
        assert_eq!(asked.0.len(), ASKED_KEPT);
        assert!(!asked.by_the_person(&url("https://example.org/0")));
    }

    #[test]
    fn every_download_a_page_asks_for_is_refused() {
        let url: url::Url = format!("{SCHEME}://atlas.{SITE}/report.pdf")
            .parse()
            .unwrap();
        let mut destination = std::path::PathBuf::from("/home/someone/Downloads/report.pdf");
        assert!(!may_download(&tauri::webview::DownloadEvent::Requested {
            url: url.clone(),
            destination: &mut destination,
        }));
        // The end of one is only told, nothing is asked: wry does not read the answer.
        assert!(may_download(&tauri::webview::DownloadEvent::Finished {
            url,
            path: None,
            success: false,
        }));
    }

    #[test]
    fn links_open_outside_at_most_once_every_two_seconds() {
        let start = std::time::Instant::now();
        assert!(may_open_now(None, start));
        assert!(!may_open_now(
            Some(start),
            start + Duration::from_millis(1999)
        ));
        assert!(may_open_now(Some(start), start + EXTERNAL_LINK_SPACING));
    }
}

/// Opening a viewer, and a request's round trip through the main window.
#[cfg(test)]
mod routing_tests {
    use super::*;
    use std::sync::mpsc;
    use tauri::test::{mock_builder, MockRuntime};
    use tauri::Listener;

    const PEER: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const TAG: &str = "ybndrfg8ejkmcpqx";

    fn app() -> tauri::App<MockRuntime> {
        mock_builder()
            .manage(ViewerState::default())
            .build(tauri::generate_context!(test = true))
            .expect("app")
    }

    fn bind(app: &tauri::App<MockRuntime>, label: &str) {
        app.state::<ViewerState>().windows.lock().unwrap().insert(
            label.into(),
            Bound {
                peer: PEER.into(),
                service: "atlas".into(),
                site: format!("{PEER}.{TAG}"),
                unreachable: UNREACHABLE.into(),
                relay_only: false,
                rules_in: true,
                said: None,
            },
        );
    }

    /// Every request the main window is asked to carry.
    fn requests(app: &tauri::App<MockRuntime>) -> mpsc::Receiver<serde_json::Value> {
        let (tx, rx) = mpsc::channel();
        app.listen_any(REQUEST_EVENT, move |event| {
            let _ = tx.send(serde_json::from_str(event.payload()).unwrap());
        });
        rx
    }

    fn request(method: &str, url: &str, body: &[u8]) -> Request<Vec<u8>> {
        Request::builder()
            .method(method)
            .uri(url)
            .header("content-type", "text/plain")
            .body(body.to_vec())
            .unwrap()
    }

    /// The person's taps and keys in a viewer window go to the contact's page, never to the Ghostly window: the
    /// system's own input there tells it, so its lock screen counts it, at most once every five seconds. A window no
    /// longer bound (closed, or closed for the lock) and a window that is no viewer tell nothing.
    #[test]
    fn the_systems_input_in_a_window_tells_the_ghostly_window_at_most_every_five_seconds() {
        let app = app();
        bind(&app, "svc-1");
        let (tx, rx) = mpsc::channel();
        app.listen_any(INPUT_EVENT, move |_| {
            let _ = tx.send(());
        });
        let start = Instant::now();
        let heard = |label: &str, ms: u64| {
            heard_input(app.handle(), label, start + Duration::from_millis(ms))
        };
        let told =
            || std::iter::from_fn(|| rx.recv_timeout(Duration::from_millis(100)).ok()).count();
        heard("svc-1", 0);
        assert_eq!(told(), 1);
        heard("svc-1", 1_000);
        heard("svc-1", 4_999);
        assert_eq!(told(), 0);
        heard("svc-1", 5_000);
        assert_eq!(told(), 1);
        heard("app-1", 20_000);
        heard("main", 20_000);
        forget_window(app.handle(), "svc-1");
        heard("svc-1", 20_000);
        assert_eq!(told(), 0);
    }

    #[test]
    fn opens_a_window_of_its_own_only_for_a_valid_contact_and_service() {
        let app = app();
        let long = "a".repeat(65);
        for (peer, service, tag) in [
            ("", "atlas", TAG),
            (PEER, "", TAG),
            ("peer.evil", "atlas", TAG),
            (PEER, "atlas/x", TAG),
            (PEER, "at las", TAG),
            (PEER, "ätlas", TAG),
            (PEER, "atlas_1", TAG),
            (long.as_str(), "atlas", TAG),
            // A chat's tag is 16 characters of z-base-32, nothing else.
            (PEER, "atlas", ""),
            (PEER, "atlas", "ybndrfg8ejkmcpq"),
            (PEER, "atlas", "ybndrfg8ejkmcpqxo"),
            (PEER, "atlas", "ybndrfg8ejkmcpq2"),
            (PEER, "atlas", "ybndrfg8.jkmcpqx"),
        ] {
            assert_eq!(
                open(
                    app.handle(),
                    peer.into(),
                    service.into(),
                    tag.into(),
                    "t".into(),
                    None,
                    None
                )
                .unwrap_err(),
                "Invalid service",
                "{peer} {service} {tag}"
            );
        }
        assert!(app.webview_windows().is_empty());

        open(
            app.handle(),
            PEER.into(),
            "atlas".into(),
            TAG.into(),
            "Atlas".into(),
            None,
            None,
        )
        .unwrap();
        open(
            app.handle(),
            PEER.into(),
            "notes".into(),
            TAG.into(),
            "Notes".into(),
            Some("Este serviço não está acessível.".into()),
            None,
        )
        .unwrap();
        let windows = app.webview_windows();
        let mut labels: Vec<_> = windows.keys().cloned().collect();
        labels.sort();
        assert_eq!(labels, ["svc-0", "svc-1"]);
        assert_eq!(
            windows["svc-0"].url().unwrap().as_str(),
            format!("{SCHEME}://atlas.{PEER}.{TAG}/")
        );
        let bound = app.state::<ViewerState>().windows.lock().unwrap().clone();
        assert_eq!(
            bound["svc-0"],
            Bound {
                peer: PEER.into(),
                service: "atlas".into(),
                site: format!("{PEER}.{TAG}"),
                unreachable: UNREACHABLE.into(),
                relay_only: false,
                rules_in: true,
                said: None,
            }
        );
        assert_eq!(
            bound["svc-1"],
            Bound {
                peer: PEER.into(),
                service: "notes".into(),
                site: format!("{PEER}.{TAG}"),
                unreachable: "Este serviço não está acessível.".into(),
                relay_only: false,
                rules_in: true,
                said: None,
            }
        );
    }

    #[test]
    fn a_request_nobody_answered_says_so_in_the_sentence_the_page_gave_for_the_window() {
        let app = app();
        app.state::<ViewerState>().windows.lock().unwrap().insert(
            "svc-1".into(),
            Bound {
                peer: PEER.into(),
                service: "atlas".into(),
                site: format!("{PEER}.{TAG}"),
                unreachable: unreachable_text(Some("Este serviço não está acessível.".into())),
                relay_only: false,
                rules_in: true,
                said: None,
            },
        );
        let response = tauri::async_runtime::block_on(handle(
            app.handle().clone(),
            "svc-1".into(),
            request("GET", &format!("{SCHEME}://atlas.{PEER}.{TAG}/"), b""),
        ));
        assert_eq!(response.status(), StatusCode::GATEWAY_TIMEOUT);
        assert_eq!(
            String::from_utf8_lossy(response.body()),
            "Este serviço não está acessível."
        );
    }

    #[test]
    fn a_sentence_that_is_no_short_line_of_text_leaves_the_english_one() {
        assert_eq!(unreachable_text(None), UNREACHABLE);
        assert_eq!(unreachable_text(Some("  ".into())), UNREACHABLE);
        assert_eq!(unreachable_text(Some("a\nb".into())), UNREACHABLE);
        assert_eq!(
            unreachable_text(Some("x".repeat(UNREACHABLE_MAX_CHARS + 1))),
            UNREACHABLE
        );
        assert_eq!(
            unreachable_text(Some(" このサービスには届きません。 ".into())),
            "このサービスには届きません。"
        );
    }

    #[test]
    fn a_request_is_carried_by_the_main_window_and_its_answer_served() {
        let app = app();
        bind(&app, "svc-1");
        let asked = requests(&app);
        let pending = tauri::async_runtime::spawn(handle(
            app.handle().clone(),
            "svc-1".into(),
            request(
                "POST",
                &format!("{SCHEME}://atlas.{PEER}.{TAG}/api/items?x=1"),
                b"hi",
            ),
        ));
        let carried = asked.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(carried["peer"], PEER);
        assert_eq!(carried["service"], "atlas");
        assert_eq!(carried["method"], "POST");
        assert_eq!(carried["path"], "/api/items?x=1");
        assert_eq!(carried["body_b64"], STANDARD.encode(b"hi"));
        assert!(carried["headers"]
            .as_array()
            .unwrap()
            .contains(&serde_json::json!(["content-type", "text/plain"])));

        respond(
            app.handle(),
            carried["id"].as_u64().unwrap(),
            ServiceResponse {
                status: 201,
                headers: vec![
                    ("x-served-by".into(), "atlas".into()),
                    ("Content-Security-Policy".into(), "default-src *".into()),
                    ("content-security-policy".into(), "img-src *".into()),
                ],
                body_b64: STANDARD.encode(b"created"),
            },
        );
        let response = tauri::async_runtime::block_on(pending).unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        assert_eq!(response.headers()["x-served-by"], "atlas");
        // The contact's policies stay, and Ghostly's comes after them: all are enforced.
        let policies: Vec<_> = response
            .headers()
            .get_all("content-security-policy")
            .iter()
            .map(|value| value.to_str().unwrap())
            .collect();
        assert_eq!(
            policies,
            [format!(
                "default-src *, img-src *, {SERVICE_GUARD_CSP}, {SERVICE_CSP}"
            )]
        );
        assert_eq!(response.body(), b"created");
        assert!(app
            .state::<ViewerState>()
            .pending
            .lock()
            .unwrap()
            .is_empty());
    }

    #[test]
    fn a_window_holds_only_so_many_requests_and_body_bytes_at_once() {
        let app = app();
        bind(&app, "svc-1");
        bind(&app, "svc-2");
        let asked = requests(&app);
        let url = format!("{SCHEME}://atlas.{PEER}.{TAG}/up");
        let send = |label: &str, body: &[u8]| {
            tauri::async_runtime::spawn(handle(
                app.handle().clone(),
                label.into(),
                request("POST", &url, body),
            ))
        };
        let carried = || {
            asked.recv_timeout(Duration::from_secs(5)).unwrap()["id"]
                .as_u64()
                .unwrap()
        };
        let served = |pending: tauri::async_runtime::JoinHandle<Response<Vec<u8>>>| {
            tauri::async_runtime::block_on(pending).unwrap().status()
        };
        let answer = |id: u64| {
            respond(
                app.handle(),
                id,
                ServiceResponse {
                    status: 200,
                    headers: Vec::new(),
                    body_b64: String::new(),
                },
            )
        };

        // A body past the data link's limit is refused here, never handed to the main window.
        let too_large = vec![0u8; MAX_REQUEST_BODY_BYTES + 1];
        assert_eq!(
            served(send("svc-1", &too_large)),
            StatusCode::PAYLOAD_TOO_LARGE
        );
        assert!(asked.try_recv().is_err());

        // A request waiting for its answer holds room in its window, and gives it back once answered.
        let state = app.state::<ViewerState>();
        let full = vec![0u8; MAX_REQUEST_BODY_BYTES];
        let pending = send("svc-1", &full);
        let id = carried();
        assert_eq!(
            state.held.lock().unwrap().get("svc-1"),
            Some(&(1, MAX_REQUEST_BODY_BYTES))
        );
        answer(id);
        assert_eq!(served(pending), StatusCode::OK);
        assert!(state.held.lock().unwrap().is_empty());

        // Room held by others, taken here rather than by requests that would time out while the test runs: past the
        // bytes or the count, a request is refused at once and never handed to the main window.
        let bytes = Room::take(&state, "svc-1", MAX_PENDING_BODY_BYTES).unwrap();
        assert_eq!(served(send("svc-1", b"x")), StatusCode::SERVICE_UNAVAILABLE);
        assert!(asked.try_recv().is_err());
        // Another window has its own room.
        let other = send("svc-2", b"x");
        answer(carried());
        assert_eq!(served(other), StatusCode::OK);
        drop(bytes);
        let count: Vec<_> = (0..MAX_PENDING_REQUESTS)
            .map(|_| Room::take(&state, "svc-1", 0).unwrap())
            .collect();
        assert_eq!(served(send("svc-1", b"")), StatusCode::SERVICE_UNAVAILABLE);
        assert!(asked.try_recv().is_err());
        drop(count);
        let again = send("svc-1", b"x");
        answer(carried());
        assert_eq!(served(again), StatusCode::OK);
        assert!(state.pending.lock().unwrap().is_empty());
        assert!(state.held.lock().unwrap().is_empty());
    }

    #[test]
    fn no_header_sends_reports_or_early_requests_elsewhere_and_requests_stay_on_the_contact() {
        let app = app();
        bind(&app, "svc-1");
        let asked = requests(&app);
        let pending = tauri::async_runtime::spawn(handle(
            app.handle().clone(),
            "svc-1".into(),
            request("GET", &format!("{SCHEME}://atlas.{PEER}.{TAG}/"), b""),
        ));
        let carried = asked.recv_timeout(Duration::from_secs(5)).unwrap();
        let headers = [
            (
                "Content-Security-Policy",
                "default-src 'self'; report-uri http://127.0.0.1:9/r; img-src *; Report-To main",
            ),
            (
                "content-security-policy",
                "report-uri https://localhost/r, script-src 'self';report-to main",
            ),
            (
                "content-security-policy-report-only",
                "default-src 'none'; report-uri http://127.0.0.1:9/r",
            ),
            ("Reporting-Endpoints", "main=\"http://127.0.0.1:9/r\""),
            (
                "report-to",
                "{\"group\":\"main\",\"endpoints\":[{\"url\":\"http://127.0.0.1:9/r\"}]}",
            ),
            ("NEL", "{\"report_to\":\"main\",\"max_age\":86400}"),
            (
                "link",
                "<https://127.0.0.1:8443/admin>; rel=preload; as=fetch; crossorigin",
            ),
            (
                "Link",
                "<https://nas.local/>; rel=preconnect, </s.css>; rel=\"dns-prefetch prefetch\"",
            ),
            ("Speculation-Rules", "\"http://127.0.0.1:9/rules.json\""),
            ("x-served-by", "atlas"),
        ];
        respond(
            app.handle(),
            carried["id"].as_u64().unwrap(),
            ServiceResponse {
                status: 200,
                headers: headers
                    .iter()
                    .map(|(name, value)| (name.to_string(), value.to_string()))
                    .collect(),
                body_b64: STANDARD.encode(b"hi"),
            },
        );
        let response = tauri::async_runtime::block_on(pending).unwrap();
        assert_eq!(response.headers()["x-served-by"], "atlas");
        for name in [
            "content-security-policy-report-only",
            "reporting-endpoints",
            "report-to",
            "nel",
            "link",
            "speculation-rules",
        ] {
            assert!(response.headers().get(name).is_none(), "{name}");
        }
        assert_eq!(
            response.headers()["content-security-policy"],
            format!("default-src 'self'; img-src *, script-src 'self', {SERVICE_GUARD_CSP}, {SERVICE_CSP}")
                .as_str()
        );
        // What can read an answer or post goes to the contact's own origin only: https: also names
        // this machine and the local network.
        assert!(SERVICE_CSP.ends_with("; connect-src 'self'; form-action 'self'"));
    }

    /// No microphone, camera, screen or location for a contact's app, as for an installed one: without a handler wry
    /// grants a capture on macOS with no question, so the window carries the one that refuses, and its pages are
    /// served Ghostly's permissions policy in place of the contact's.
    #[test]
    fn a_contacts_app_never_captures() {
        let source = include_str!("viewer.rs");
        let start = source.find("pub fn open<").unwrap();
        let body = &source[start..start + source[start..].find("\n}\n").unwrap()];
        assert!(
            body.contains(
                ".on_permission_request(|_, kind| crate::app_sandbox::capture_answer(kind))"
            ),
            "open"
        );
        let app = app();
        bind(&app, "svc-1");
        let asked = requests(&app);
        let pending = tauri::async_runtime::spawn(handle(
            app.handle().clone(),
            "svc-1".into(),
            request("GET", &format!("{SCHEME}://atlas.{PEER}.{TAG}/"), b""),
        ));
        let carried = asked.recv_timeout(Duration::from_secs(5)).unwrap();
        respond(
            app.handle(),
            carried["id"].as_u64().unwrap(),
            ServiceResponse {
                status: 200,
                headers: vec![
                    ("Permissions-Policy".into(), "camera=*, microphone=*".into()),
                    ("Feature-Policy".into(), "camera *; microphone *".into()),
                    ("x-served-by".into(), "atlas".into()),
                ],
                body_b64: STANDARD.encode(b"hi"),
            },
        );
        let response = tauri::async_runtime::block_on(pending).unwrap();
        assert_eq!(response.headers()["x-served-by"], "atlas");
        assert!(response.headers().get("feature-policy").is_none());
        let policies: Vec<_> = response
            .headers()
            .get_all("permissions-policy")
            .iter()
            .collect();
        assert_eq!(policies.len(), 1);
        for feature in ["camera", "microphone", "display-capture", "geolocation"] {
            assert!(
                policies[0]
                    .to_str()
                    .unwrap()
                    .contains(&format!("{feature}=()")),
                "{feature}"
            );
        }
    }

    #[test]
    fn the_permissions_policy_is_the_one_the_other_viewers_serve() {
        let core = include_str!("../../../packages/core/src/http.ts");
        let start = core
            .find("export const VIEWER_PERMISSIONS_POLICY = [")
            .unwrap();
        let list = &core[start..start + core[start..].find("]").unwrap()];
        let features: Vec<_> = list
            .split('"')
            .skip(1)
            .step_by(2)
            .map(|feature| format!("{feature}=()"))
            .collect();
        assert!(features.len() > 4);
        assert_eq!(PERMISSIONS_POLICY, features.join(", "));
    }

    /// With Hide my IP from contacts on when the window opened, its pages load nothing but their own origin: a
    /// picture, script or frame from a server the contact names would show it this device's address.
    #[test]
    fn with_hide_my_ip_on_the_app_keeps_to_its_own_origin() {
        // covers: settings.network.relay-only
        for relay_only in [true, false] {
            let app = app();
            app.state::<ViewerState>().windows.lock().unwrap().insert(
                "svc-1".into(),
                Bound {
                    peer: PEER.into(),
                    service: "atlas".into(),
                    site: format!("{PEER}.{TAG}"),
                    unreachable: UNREACHABLE.into(),
                    relay_only,
                    rules_in: true,
                    said: None,
                },
            );
            let asked = requests(&app);
            let pending = tauri::async_runtime::spawn(handle(
                app.handle().clone(),
                "svc-1".into(),
                request("GET", &format!("{SCHEME}://atlas.{PEER}.{TAG}/"), b""),
            ));
            let carried = asked.recv_timeout(Duration::from_secs(5)).unwrap();
            respond(
                app.handle(),
                carried["id"].as_u64().unwrap(),
                ServiceResponse {
                    status: 200,
                    headers: vec![("content-security-policy".into(), "img-src *".into())],
                    body_b64: STANDARD.encode(b"<img src=\"https://contact.example/p.png\">"),
                },
            );
            let response = tauri::async_runtime::block_on(pending).unwrap();
            let ours = if relay_only {
                format!("{SERVICE_GUARD_CSP}, {SERVICE_CSP_RELAY_ONLY}")
            } else {
                format!("{SERVICE_GUARD_CSP}, {SERVICE_CSP}")
            };
            assert_eq!(
                response.headers()["content-security-policy"],
                format!("img-src *, {ours}").as_str(),
                "{relay_only}"
            );
        }
        assert_eq!(
            SERVICE_CSP_RELAY_ONLY,
            "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'; connect-src 'self'; form-action 'self'"
        );
    }

    /// With Hide my IP on, a worker's own script is sent without Trusted Types: no guard runs in a worker to make
    /// the `default` policy, so every `importScripts` and `eval` there would be refused. A page keeps them.
    /// WebKitGTK and WKWebView send no `Sec-Fetch-Dest` to the scheme: there a worker's script asks with
    /// `Accept: */*`, and a page, a frame, an `<object>` or `<embed>` with the HTML one.
    #[test]
    fn with_hide_my_ip_on_a_workers_script_gets_no_trusted_types() {
        // covers: settings.network.relay-only
        let app = app();
        bind_relay_only(&app);
        let asked = requests(&app);
        let page = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
        for (destination, accept, guard) in [
            (Some("worker"), None, SERVICE_WORKER_GUARD_CSP),
            (Some("SharedWorker"), None, SERVICE_WORKER_GUARD_CSP),
            (Some("serviceworker"), None, SERVICE_WORKER_GUARD_CSP),
            (Some("document"), None, SERVICE_GUARD_CSP),
            (Some("iframe"), None, SERVICE_GUARD_CSP),
            (Some("script"), None, SERVICE_GUARD_CSP),
            (None, None, SERVICE_GUARD_CSP),
            (None, Some("*/*"), SERVICE_WORKER_GUARD_CSP),
            (None, Some(page), SERVICE_GUARD_CSP),
            (None, Some("text/html"), SERVICE_GUARD_CSP),
            (None, Some("*/*;q=0.8"), SERVICE_GUARD_CSP),
            (Some("iframe"), Some("*/*"), SERVICE_GUARD_CSP),
            (Some("document"), Some("*/*"), SERVICE_GUARD_CSP),
        ] {
            let mut sent = request("GET", &format!("{SCHEME}://atlas.{PEER}.{TAG}/w.js"), b"");
            if let Some(destination) = destination {
                sent.headers_mut()
                    .insert("sec-fetch-dest", destination.parse().unwrap());
            }
            if let Some(accept) = accept {
                sent.headers_mut().insert("accept", accept.parse().unwrap());
            }
            let pending =
                tauri::async_runtime::spawn(handle(app.handle().clone(), "svc-1".into(), sent));
            let carried = asked.recv_timeout(Duration::from_secs(5)).unwrap();
            respond(
                app.handle(),
                carried["id"].as_u64().unwrap(),
                ServiceResponse {
                    status: 200,
                    headers: vec![("content-type".into(), "text/javascript".into())],
                    body_b64: STANDARD.encode(b"importScripts('lib.js')"),
                },
            );
            let response = tauri::async_runtime::block_on(pending).unwrap();
            assert_eq!(
                response.headers()["content-security-policy"],
                format!("{guard}, {SERVICE_CSP_RELAY_ONLY}").as_str(),
                "{destination:?} {accept:?}"
            );
        }
        assert!(!SERVICE_WORKER_GUARD_CSP.contains("trusted-types"));
    }

    fn bind_relay_only(app: &tauri::App<MockRuntime>) {
        app.state::<ViewerState>().windows.lock().unwrap().insert(
            "svc-1".into(),
            Bound {
                peer: PEER.into(),
                service: "atlas".into(),
                site: format!("{PEER}.{TAG}"),
                unreachable: UNREACHABLE.into(),
                relay_only: true,
                rules_in: true,
                said: None,
            },
        );
    }

    /// The WebRTC guard every frame of a window opened with Hide my IP on runs, and the policy sent with it,
    /// are the extension's and the web runner's, word for word.
    #[test]
    fn the_webrtc_guard_is_the_one_the_other_viewers_run() {
        // covers: settings.network.relay-only
        let core = include_str!("../../../packages/core/src/viewerGuard.ts");
        assert!(core.contains(&format!(
            "export const VIEWER_GUARD_SCRIPT = `{SERVICE_GUARD}`;"
        )));
        assert!(core.contains(&format!(
            "export const VIEWER_GUARD_CSP = \"{SERVICE_GUARD_CSP}\";"
        )));
        assert!(core.contains(&format!(
            "export const VIEWER_WORKER_GUARD_CSP = \"{SERVICE_WORKER_GUARD_CSP}\";"
        )));
        assert!(core.contains(&format!(
            "const WORKER_DESTINATIONS = new Set([{}]);",
            WORKER_DESTINATIONS.map(|d| format!("\"{d}\"")).join(", ")
        )));
        assert!(SERVICE_GUARD.starts_with("(function noWebRtc(w) {"));
    }

    /// Every frame of the window runs the clipboard guard first, whatever the setting, and the WebRTC guard
    /// after it with Hide my IP on: the order the web runner puts them in a page.
    #[test]
    fn every_frame_runs_the_clipboard_guard_first() {
        assert_eq!(
            frame_guards(false),
            vec![CLIPBOARD_GUARD, ASYNC_CLIPBOARD_GUARD]
        );
        assert_eq!(
            frame_guards(true),
            vec![CLIPBOARD_GUARD, SERVICE_GUARD, ASYNC_CLIPBOARD_GUARD]
        );
    }

    /// Every frame of the window, whatever the setting, also runs the Desktop's own guard of the async Clipboard API
    /// after the others: its two writes go through only in the person's tap, its two reads never.
    #[test]
    fn every_frame_keeps_the_async_clipboard_to_a_tap() {
        for relay_only in [false, true] {
            assert_eq!(
                frame_guards(relay_only).last(),
                Some(&ASYNC_CLIPBOARD_GUARD)
            );
        }
        assert!(ASYNC_CLIPBOARD_GUARD.starts_with("(function noAsyncClipboard(w) {"));
        assert!(ASYNC_CLIPBOARD_GUARD.contains(
            r#"const calls = [["write", true], ["writeText", true], ["read", false], ["readText", false]];"#
        ));
        assert!(ASYNC_CLIPBOARD_GUARD.contains("if (!writes || !tapping()) return refuse();"));
        assert!(ASYNC_CLIPBOARD_GUARD.contains("configurable: false"));
        // It listens again once the page rewrites itself (apps/ui/src/test/desktop/asyncClipboardGuard.test.ts).
        assert!(ASYNC_CLIPBOARD_GUARD.contains("proto.open = function () {"));
        assert!(ASYNC_CLIPBOARD_GUARD.contains(r#"const writes = ["write", "writeln"];"#));
    }

    /// The clipboard guard is the web runner's, word for word.
    #[test]
    fn the_clipboard_guard_is_the_one_the_web_runs() {
        let core = include_str!("../../../packages/core/src/clipboardGuard.ts");
        assert!(core.contains(&format!(
            "export const CLIPBOARD_GUARD_SCRIPT = `{CLIPBOARD_GUARD}`;"
        )));
        assert!(CLIPBOARD_GUARD.starts_with("(function noClipboardWrites(w) {"));
    }

    #[test]
    fn the_window_keeps_the_setting_it_was_opened_with() {
        let app = app();
        for (service, relay_only) in [
            ("atlas", Some(true)),
            ("notes", Some(false)),
            ("maps", None),
        ] {
            open(
                app.handle(),
                PEER.into(),
                service.into(),
                TAG.into(),
                "t".into(),
                None,
                relay_only,
            )
            .unwrap();
        }
        let bound = app.state::<ViewerState>().windows.lock().unwrap().clone();
        let relay_only = |service: &str| {
            bound
                .values()
                .find(|b| b.service == service)
                .unwrap()
                .relay_only
        };
        assert!(relay_only("atlas"));
        assert!(!relay_only("notes"));
        // An older page that sends no setting: as before.
        assert!(!relay_only("maps"));
        // Only the window opened with Hide my IP on waits for a rule list; the others are served at once.
        let rules_in = |service: &str| {
            bound
                .values()
                .find(|b| b.service == service)
                .unwrap()
                .rules_in
        };
        assert_eq!(rules_in("atlas"), !RULES_HERE);
        assert!(rules_in("notes"));
        assert!(rules_in("maps"));
    }

    /// With Hide my IP on, a WebKit window's requests wait for its rule list, which `open` adds just after the
    /// window is made: no page of the contact's is asked for or served before it is in, so none can name a server
    /// the CSP lets WebKit connect to (`<link rel=preconnect>` on WebKitGTK).
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn with_hide_my_ip_on_nothing_is_served_before_the_windows_rule_list_is_in() {
        // covers: settings.network.relay-only
        let app = app();
        let asked = requests(&app);
        open(
            app.handle(),
            PEER.into(),
            "atlas".into(),
            TAG.into(),
            "Atlas".into(),
            None,
            Some(true),
        )
        .unwrap();
        let url = format!("{SCHEME}://atlas.{PEER}.{TAG}/");
        let serve = || {
            handle(
                app.handle().clone(),
                "svc-0".into(),
                request("GET", &url, b""),
            )
        };
        // No rule list yet: refused once the wait is over, and the main window was asked for nothing.
        let response = tauri::async_runtime::block_on(serve());
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(asked.try_recv().is_err());
        // A request already waiting goes on as soon as the list is in.
        let pending = tauri::async_runtime::spawn(serve());
        std::thread::sleep(Duration::from_millis(100));
        assert!(asked.try_recv().is_err());
        rules_added(app.handle(), "svc-0", Ok(()));
        let carried = asked.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(carried["path"], "/");
        respond(
            app.handle(),
            carried["id"].as_u64().unwrap(),
            ServiceResponse {
                status: 200,
                headers: Vec::new(),
                body_b64: STANDARD.encode(b"<p>atlas</p>"),
            },
        );
        let response = tauri::async_runtime::block_on(pending).unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()["content-security-policy"],
            format!("{SERVICE_GUARD_CSP}, {SERVICE_CSP_RELAY_ONLY}").as_str()
        );
        // And every request after it, at once.
        let next = tauri::async_runtime::spawn(serve());
        assert!(asked.recv_timeout(Duration::from_secs(5)).is_ok());
        drop(next);
    }

    /// A rule list that cannot be added closes the window: nothing is ever served to it.
    #[test]
    fn a_window_whose_rule_list_could_not_be_added_is_served_nothing() {
        let app = app();
        let asked = requests(&app);
        open(
            app.handle(),
            PEER.into(),
            "atlas".into(),
            TAG.into(),
            "Atlas".into(),
            None,
            Some(true),
        )
        .unwrap();
        rules_added(app.handle(), "svc-0", Err("filter not made".into()));
        assert!(!app
            .state::<ViewerState>()
            .windows
            .lock()
            .unwrap()
            .contains_key("svc-0"));
        let response = tauri::async_runtime::block_on(handle(
            app.handle().clone(),
            "svc-0".into(),
            request("GET", &format!("{SCHEME}://atlas.{PEER}.{TAG}/"), b""),
        ));
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert!(asked.try_recv().is_err());
    }

    #[test]
    fn the_policy_is_the_one_service_open_adds() {
        let cli = include_str!("../../../packages/cli/src/services.ts");
        assert!(cli.contains(&format!(
            "export const OPENED_SERVICE_CSP = \"{SERVICE_CSP}\";"
        )));
        assert!(cli.contains(&format!(
            "export const OPENED_SERVICE_CSP_RELAY_ONLY = \"{SERVICE_CSP_RELAY_ONLY}\";"
        )));
        let list = |names: &[&str]| {
            names
                .iter()
                .map(|name| format!("\"{name}\""))
                .collect::<Vec<_>>()
                .join(", ")
        };
        assert!(cli.contains(&format!(
            "export const OPENED_SERVICE_DROPPED_HEADERS = [{}];",
            list(&DROPPED_HEADERS)
        )));
        assert!(cli.contains(&format!(
            "export const OPENED_SERVICE_DROPPED_DIRECTIVES = [{}];",
            list(&DROPPED_DIRECTIVES)
        )));
    }

    #[test]
    fn nobody_answering_is_a_timeout_and_a_late_answer_goes_nowhere() {
        let app = app();
        bind(&app, "svc-1");
        let asked = requests(&app);
        // Windows and Android spell the same origin this way.
        let response = tauri::async_runtime::block_on(handle(
            app.handle().clone(),
            "svc-1".into(),
            request("GET", &format!("http://{SCHEME}.atlas.{PEER}.{TAG}/"), b""),
        ));
        assert_eq!(response.status(), StatusCode::GATEWAY_TIMEOUT);
        let carried = asked.try_recv().unwrap();
        assert!(carried["body_b64"].is_null());
        respond(
            app.handle(),
            carried["id"].as_u64().unwrap(),
            ServiceResponse {
                status: 200,
                headers: vec![],
                body_b64: String::new(),
            },
        );
        assert!(app
            .state::<ViewerState>()
            .pending
            .lock()
            .unwrap()
            .is_empty());
    }

    #[test]
    fn a_malformed_answer_is_a_bad_gateway_or_an_empty_body() {
        let app = app();
        bind(&app, "svc-1");
        let asked = requests(&app);
        let serve = |answer: ServiceResponse| {
            let pending = tauri::async_runtime::spawn(handle(
                app.handle().clone(),
                "svc-1".into(),
                request("GET", &format!("{SCHEME}://atlas.{PEER}.{TAG}/"), b""),
            ));
            let id = asked.recv_timeout(Duration::from_secs(5)).unwrap()["id"]
                .as_u64()
                .unwrap();
            respond(app.handle(), id, answer);
            tauri::async_runtime::block_on(pending).unwrap()
        };
        let bad_header = serve(ServiceResponse {
            status: 200,
            headers: vec![("bad header".into(), "x".into())],
            body_b64: String::new(),
        });
        assert_eq!(bad_header.status(), StatusCode::BAD_GATEWAY);
        // A value with CR or LF never adds a header of its own: the page drops such headers first
        // (`viewerResponseHeaders`), and here the whole answer is refused.
        for value in ["a\r\nset-cookie: sid=evil", "a\nb", "a\rb"] {
            let smuggled = serve(ServiceResponse {
                status: 200,
                headers: vec![("x-note".into(), value.into())],
                body_b64: String::new(),
            });
            assert_eq!(smuggled.status(), StatusCode::BAD_GATEWAY, "{value:?}");
            assert!(smuggled.headers().get("set-cookie").is_none());
        }
        let bad_status = serve(ServiceResponse {
            status: 1000,
            headers: vec![],
            body_b64: String::new(),
        });
        assert_eq!(bad_status.status(), StatusCode::BAD_GATEWAY);
        let bad_body = serve(ServiceResponse {
            status: 200,
            headers: vec![],
            body_b64: "not base64!".into(),
        });
        assert_eq!(
            (bad_body.status(), bad_body.body().len()),
            (StatusCode::OK, 0)
        );
    }

    /// Ghostly's own answers on the app's origin (not ready, too much waiting, too large, no answer, an answer it
    /// could not make) let nothing load from them: the app could frame one and load through it, under its policy.
    #[test]
    fn ghostlys_own_answers_on_the_apps_origin_let_nothing_load_from_them() {
        let own = |response: &Response<Vec<u8>>, what: &str| {
            assert_eq!(
                response.headers()["content-security-policy"],
                "frame-ancestors 'self'; default-src 'none'; form-action 'none'; base-uri 'none'",
                "{what}"
            );
            assert_eq!(
                response.headers()["x-content-type-options"],
                "nosniff",
                "{what}"
            );
        };
        let app = app();
        let asked = requests(&app);
        let url = format!("{SCHEME}://atlas.{PEER}.{TAG}/");
        let served = |label: &str, body: &[u8]| {
            tauri::async_runtime::block_on(handle(
                app.handle().clone(),
                label.into(),
                request("POST", &url, body),
            ))
        };

        // Not ready: a window with Hide my IP on whose rule list is not in.
        open(
            app.handle(),
            PEER.into(),
            "atlas".into(),
            TAG.into(),
            "Atlas".into(),
            None,
            Some(true),
        )
        .unwrap();
        let not_ready = served("svc-0", b"");
        assert_eq!(not_ready.status(), StatusCode::SERVICE_UNAVAILABLE);
        own(&not_ready, "not ready");

        bind(&app, "svc-1");
        let too_large = served("svc-1", &vec![0u8; MAX_REQUEST_BODY_BYTES + 1]);
        assert_eq!(too_large.status(), StatusCode::PAYLOAD_TOO_LARGE);
        own(&too_large, "too large");

        let state = app.state::<ViewerState>();
        let held = Room::take(&state, "svc-1", MAX_PENDING_BODY_BYTES).unwrap();
        let waiting = served("svc-1", b"x");
        assert_eq!(waiting.status(), StatusCode::SERVICE_UNAVAILABLE);
        own(&waiting, "too many waiting");
        drop(held);
        assert!(asked.try_recv().is_err());

        let timeout = served("svc-1", b"");
        assert_eq!(timeout.status(), StatusCode::GATEWAY_TIMEOUT);
        own(&timeout, "no answer");
        asked.try_recv().unwrap();

        // An answer the contact made so that it cannot be passed on.
        let pending = tauri::async_runtime::spawn(handle(
            app.handle().clone(),
            "svc-1".into(),
            request("GET", &url, b""),
        ));
        let id = asked.recv_timeout(Duration::from_secs(5)).unwrap()["id"]
            .as_u64()
            .unwrap();
        respond(
            app.handle(),
            id,
            ServiceResponse {
                status: 200,
                headers: vec![("bad header".into(), "x".into())],
                body_b64: String::new(),
            },
        );
        let invalid = tauri::async_runtime::block_on(pending).unwrap();
        assert_eq!(invalid.status(), StatusCode::BAD_GATEWAY);
        own(&invalid, "invalid answer");

        // Another origin in the window, or a window that shows no service.
        let other = handle(
            app.handle().clone(),
            "svc-1".into(),
            request("GET", &format!("{SCHEME}://notes.{PEER}.{TAG}/"), b""),
        );
        own(&tauri::async_runtime::block_on(other), "another origin");
        own(&served("svc-9", b""), "no service");
        // And the one no test here can reach (`Ghostly is not running`), made the same way.
        own(
            &plain(StatusCode::BAD_GATEWAY, "Ghostly is not running."),
            "not running",
        );
    }

    #[test]
    fn a_closed_or_unknown_window_is_served_nothing() {
        let app = app();
        bind(&app, "svc-1");
        let asked = requests(&app);
        forget_window(app.handle(), "svc-1");
        for label in ["svc-1", "svc-2", "main"] {
            let response = tauri::async_runtime::block_on(handle(
                app.handle().clone(),
                label.into(),
                request("GET", &format!("{SCHEME}://atlas.{PEER}.{TAG}/"), b""),
            ));
            assert_eq!(response.status(), StatusCode::FORBIDDEN, "{label}");
        }
        assert!(asked.try_recv().is_err(), "nothing reached the main window");
    }

    #[test]
    fn forgetting_an_origin_closes_the_windows_showing_it_and_no_other() {
        let app = app();
        for service in ["atlas", "notes", "atlas"] {
            open(
                app.handle(),
                PEER.into(),
                service.into(),
                TAG.into(),
                "t".into(),
                None,
                None,
            )
            .unwrap();
        }
        close_showing(app.handle(), &[format!("ATLAS.{PEER}.{TAG}")]);
        let bound = app.state::<ViewerState>().windows.lock().unwrap().clone();
        assert_eq!(bound.keys().collect::<Vec<_>>(), ["svc-1"]);
        assert_eq!(bound["svc-1"].service, "notes");
        // Its next request is refused: it never reaches the page.
        let asked = requests(&app);
        let response = tauri::async_runtime::block_on(handle(
            app.handle().clone(),
            "svc-0".into(),
            request("GET", &format!("{SCHEME}://atlas.{PEER}.{TAG}/"), b""),
        ));
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert!(asked.try_recv().is_err());
    }

    #[test]
    fn a_new_page_or_the_lock_closes_every_window_and_its_waiting_requests_fail() {
        let app = app();
        open(
            app.handle(),
            PEER.into(),
            "atlas".into(),
            TAG.into(),
            "Atlas".into(),
            None,
            None,
        )
        .unwrap();
        bind(&app, "svc-9");
        let asked = requests(&app);
        let waiting = tauri::async_runtime::spawn(handle(
            app.handle().clone(),
            "svc-9".into(),
            request("GET", &format!("{SCHEME}://atlas.{PEER}.{TAG}/"), b""),
        ));
        let carried = asked.recv_timeout(Duration::from_secs(5)).unwrap();

        close_all(app.handle());

        // Told at once, not after the timeout, and the answer of the page there now goes nowhere.
        let started = std::time::Instant::now();
        let response = tauri::async_runtime::block_on(waiting).unwrap();
        assert_eq!(response.status(), StatusCode::GATEWAY_TIMEOUT);
        assert!(started.elapsed() < REQUEST_TIMEOUT / 2);
        respond(
            app.handle(),
            carried["id"].as_u64().unwrap(),
            ServiceResponse {
                status: 200,
                headers: vec![],
                body_b64: String::new(),
            },
        );
        let state = app.state::<ViewerState>();
        assert!(state.windows.lock().unwrap().is_empty());
        assert!(state.pending.lock().unwrap().is_empty());
        // Its next request (a click, a poll) is refused and never reaches the page.
        for label in ["svc-0", "svc-9"] {
            let response = tauri::async_runtime::block_on(handle(
                app.handle().clone(),
                label.into(),
                request("GET", &format!("{SCHEME}://atlas.{PEER}.{TAG}/"), b""),
            ));
            assert_eq!(response.status(), StatusCode::FORBIDDEN, "{label}");
        }
        assert!(asked.try_recv().is_err(), "nothing reached the main window");
    }
}

/// The real window on WebKitGTK: what a contact's page can leave on disk, or take of the screen.
#[cfg(all(test, target_os = "linux"))]
mod download_tests {
    use super::*;

    const PEER: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    #[test]
    #[ignore = "needs a display and a process of its own (test_support::saved_by_a_window)"]
    fn a_download_the_page_starts_saves_no_file() {
        // covers: services.desktop-viewer
        let saved = crate::test_support::saved_by_a_window(
            SCHEME,
            |app| app.manage(ViewerState::default()),
            |app| {
                open(
                    app,
                    PEER.into(),
                    "atlas".into(),
                    "ybndrfg8ejkmcpqx".into(),
                    "Atlas".into(),
                    None,
                    None,
                )
                .unwrap()
            },
        );
        assert_eq!(saved, Vec::<String>::new());
    }

    /// The window never goes full screen on its own (WebKitGTK has `enable-fullscreen` on by default): its title
    /// bar, with "— Ghostly", stays.
    #[test]
    fn a_contacts_page_has_no_element_full_screen_and_opens_no_window_by_itself() {
        use webkit2gtk::glib::translate::from_glib_full;
        use webkit2gtk::SettingsExt;
        // A WebKitSettings reads GTK's own settings, and GTK stops the process without a display (CI's runners).
        if std::env::var_os("DISPLAY").is_none() && std::env::var_os("WAYLAND_DISPLAY").is_none() {
            eprintln!("a_contacts_page_has_no_element_full_screen_and_opens_no_window_by_itself: no display, not run");
            return;
        }
        // A plain GObject: no display, so not `Settings::new`, which wants GTK started.
        let settings: webkit2gtk::Settings =
            unsafe { from_glib_full(webkit2gtk::ffi::webkit_settings_new()) };
        assert!(settings.enables_fullscreen(), "WebKitGTK's default");
        // Nor does a script open a window by itself, with no tap or key in the page (`ByThePerson`), whatever
        // turned it on before. In this test: two WebKitSettings on two test threads at once crash WebKit.
        settings.set_javascript_can_open_windows_automatically(true);
        viewer_settings(&settings);
        assert!(!settings.enables_fullscreen());
        assert!(!settings.is_javascript_can_open_windows_automatically());
    }

    /// A contact's page that calls `print()` gets it back at once, and no print dialog is up: WebKitGTK's own is
    /// modal to every window of the app.
    #[test]
    #[ignore = "needs a display and a process of its own (app_sandbox::print_in)"]
    fn a_contacts_page_shows_no_print_dialog() {
        let (returned, dialog) = crate::app_sandbox::print_in(|webview| {
            viewer_webview(webview);
        });
        assert!(!dialog, "a print dialog was up");
        assert!(returned, "print() did not return");
    }
}
