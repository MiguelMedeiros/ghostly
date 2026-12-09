/*
 * The profile's saved scheme and colour theme on <html> before the first frame (Desktop's page; the web's boot guard
 * does the same in apps/web/public/boot-guard.js). A plain script ahead of the stylesheet: without it index.css's
 * bare :root (Classic dark) filled the window while the bundle loaded, on every start and every profile switch (a
 * reload), until main.tsx's openProfile() painted it. It reads what openProfile() reads (apps/ui/src/lib/profiles.ts,
 * settings.ts), for the unprefixed space: a GHOSTLY_PROFILE test space is painted by openProfile() once it runs.
 */
(function () {
  var scheme = "dark";
  var theme = "cyan";

  /** Whether the registry has this profile, as profiles.ts reads it: the default always, others with a valid id and name. */
  function listed(profiles, id) {
    if (id === "") return true;
    if (!/^[a-z0-9]{10}$/.test(id)) return false;
    for (var i = 0; i < profiles.length; i++) if (profiles[i] && profiles[i].id === id && typeof profiles[i].name === "string") return true;
    return false;
  }

  /** The settings key of the profile this page starts as: the tab's own after a reload, else the one last chosen. */
  function settingsKey() {
    var space = "";
    try {
      var registry = JSON.parse(localStorage.getItem("ghostly_profiles") || "null");
      var profiles = registry && registry.profiles instanceof Array ? registry.profiles : [];
      var tab = null;
      try { tab = sessionStorage.getItem("ghostly_profiles_tab"); } catch (e) { /* the registry's choice */ }
      var active = typeof tab === "string" && listed(profiles, tab) ? tab
        : registry && typeof registry.active === "string" && listed(profiles, registry.active) ? registry.active : "";
      space = active;
      for (var j = 0; j < profiles.length; j++) {
        var entry = profiles[j];
        if (entry && entry.id === active && typeof entry.space === "string" && /^[A-Za-z0-9_.-]{1,100}$/.test(entry.space)) space = entry.space;
      }
    } catch (e) { /* the default profile */ }
    return space ? "ghostly_" + space + "_app_settings" : "ghostly_app_settings";
  }

  try {
    var saved = JSON.parse(localStorage.getItem(settingsKey()) || "null");
    var chosen = saved && (saved.colorScheme || saved.theme);
    if (chosen === "light" || chosen === "dark") scheme = chosen;
    else if (chosen === "system") scheme = typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    if (saved && typeof saved.colorTheme === "string" && saved.colorTheme) theme = saved.colorTheme;
  } catch (e) { /* the app's defaults */ }
  var root = document.documentElement;
  root.setAttribute("data-theme", scheme);
  root.setAttribute("data-color-theme", theme);
  root.style.colorScheme = scheme;
})();
