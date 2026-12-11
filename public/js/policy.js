/* 政策页：/policy 是总览，/policy/<slug> 是单份政策（服务端在 <html data-policy> 标出是哪份，CSS 只显示那一份）。
   按浏览器语言显示中文或英文，可手动切换（记在本机） */
(function () {
  var root = document.documentElement;
  var m = location.pathname.match(/^\/policy\/([a-z]+)/);
  var slug = root.getAttribute("data-policy") || (m ? m[1] : "index");

  // 旧链接：/policy#regions、/policy#appeals（早先的邮件里有）跳到新地址
  if (slug === "index" && location.hash) {
    var h = location.hash.slice(1).replace(/-(en|zh)$/, "");
    var to = { regions: "/policy/regions", appeals: "/policy/enforcement#appeals" }[h];
    if (to) { location.replace(to.replace("#", location.search + "#") + (to.indexOf("#") < 0 ? location.search : "")); return; }
  }

  var q = new URLSearchParams(location.search).get("lang");
  var saved = null;
  try { saved = localStorage.getItem("gs-policy-lang"); } catch (e) { /* 隐私模式 */ }
  var lang = q === "en" || q === "zh" ? q : saved || (/^zh/i.test(navigator.language || "") ? "zh" : "en");
  var btn = document.getElementById("policy-lang");
  var doc = document.querySelector('.policy-docs .policy-doc[data-policy="' + slug + '"]');

  var cur = document.querySelector('.doc-toc a[data-slug="' + slug + '"]');
  if (cur) cur.setAttribute("aria-current", "page");

  function apply(l) {
    document.querySelectorAll("[data-lang]").forEach(function (n) { n.hidden = n.getAttribute("data-lang") !== l; });
    root.lang = l === "en" ? "en" : "zh-CN";
    // 锚点（如 #appeals）始终指向当前语言的那一节：标题用 data-anchor 记名字
    if (doc) doc.querySelectorAll("[data-anchor]").forEach(function (h) {
      var a = h.getAttribute("data-anchor"), hl = h.closest("article").getAttribute("data-lang");
      h.id = hl === l ? a : a + "-" + hl;
    });
    btn.textContent = l === "en" ? "中文" : "English";
    btn.setAttribute("data-to", l === "en" ? "zh" : "en");
    var title = document.querySelector('.hero .policy-doc[data-policy="' + slug + '"] h1[data-lang="' + l + '"]');
    document.title = (title ? title.textContent : l === "en" ? "Policies" : "政策") + " | GoutouStdio";
  }
  apply(lang);
  if (location.hash) { var t = document.getElementById(location.hash.slice(1)); if (t) t.scrollIntoView(); }
  btn.addEventListener("click", function () {
    var l = btn.getAttribute("data-to");
    try { localStorage.setItem("gs-policy-lang", l); } catch (e) { /* 忽略 */ }
    apply(l);
  });
})();
