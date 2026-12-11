// Puts the site's own name and tab icon on the page before the app loads, from what this browser saw last, so a
// refresh doesn't flash Regolith's defaults. The app then checks them against the portal (regolith-ui brand.tsx owns
// the "regolith:site-brand" key and the data-rgl-* attributes kept here).
(function () {
  try {
    var brand = JSON.parse(localStorage.getItem("regolith:site-brand") || "null");
    if (!brand || typeof brand !== "object") return;
    if (typeof brand.name === "string" && brand.name.trim()) {
      document.documentElement.setAttribute("data-rgl-title", document.title);
      document.title = brand.name.trim();
    }
    var icon = brand.favicon;
    // The same addresses the app accepts: https, a path on this site, or a small inline image.
    if (typeof icon === "string" && icon.length <= 40000 && /^(https:\/\/|\.{0,2}\/(?!\/)|data:image\/(png|jpeg|gif|webp|svg\+xml)[;,])/i.test(icon.trim())) {
      var links = document.querySelectorAll('link[rel~="icon"]');
      for (var i = 0; i < links.length; i++) {
        var link = links[i];
        if (link.getAttribute("data-rgl-href") === null) {
          link.setAttribute("data-rgl-href", link.getAttribute("href") || "");
          link.setAttribute("data-rgl-type", link.type || "");
        }
        link.removeAttribute("type");
        link.href = icon.trim();
      }
    }
  } catch (e) {
    // Storage blocked or unreadable: the app sets the brand when it loads.
  }
})();
