/*
 * The profile's scheme and colour theme on <html> before the page is painted. Chromium draws the page as soon as its
 * stylesheets are in, and the module bundle (src/ui/main.tsx, whose ThemeProvider sets them from then on) runs 0.4-1.9 s
 * later: until then index.css's bare :root (Classic dark) drew every tab opened and every page a profile switch reloaded. A
 * plain script, as the web app's boot guard (apps/web/public/boot-guard.js) does it: one file of the extension's own,
 * which its pages' policy allows. A new profile, or settings it cannot read, gets the app's defaults
 * (apps/ui/src/lib/settings.ts).
 */
(function () {
  var THEMES = ["classic", "monochrome", "cyan", "purple"];

  /** Whether the registry lists profile `id` (the default profile, `""`, always is). */
  function listed(profiles, id) {
    if (id === "") return true;
    if (!/^[a-z0-9]{10}$/.test(id)) return false;
    for (var i = 0; i < profiles.length; i++) if (profiles[i] && profiles[i].id === id) return true;
    return false;
  }

  /**
   * Where the profile in use keeps its settings, as apps/ui/src/lib/profiles.ts finds it: the registry's choice (every
   * page of the extension runs the profile its one peer runs), in the space a handoff moved it to, or the default
   * profile's when the registry lists no such profile.
   */
  function settingsKey() {
    var space = "";
    try {
      var registry = JSON.parse(localStorage.getItem("ghostly_profiles") || "null");
      var profiles = registry && registry.profiles instanceof Array ? registry.profiles : [];
      var active = registry && typeof registry.active === "string" && listed(profiles, registry.active) ? registry.active : "";
      space = active;
      for (var i = 0; i < profiles.length; i++) {
        var entry = profiles[i];
        if (entry && entry.id === active && typeof entry.space === "string" && /^[A-Za-z0-9_.-]{1,100}$/.test(entry.space)) space = entry.space;
      }
    } catch (e) { /* the default profile */ }
    return space ? "ghostly_" + space + "_app_settings" : "ghostly_app_settings";
  }

  var scheme = "dark";
  var theme = "cyan";
  try {
    var saved = JSON.parse(localStorage.getItem(settingsKey()) || "null");
    var chosen = saved && (saved.colorScheme || saved.theme);
    if (chosen === "light" || chosen === "dark") scheme = chosen;
    else if (chosen === "system") scheme = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    if (saved && THEMES.indexOf(saved.colorTheme) >= 0) theme = saved.colorTheme;
  } catch (e) { /* the defaults */ }
  try {
    var root = document.documentElement;
    root.setAttribute("data-theme", scheme);
    root.setAttribute("data-color-theme", theme);
    root.style.colorScheme = scheme;
  } catch (e) { /* the page sets them */ }
})();
