/* 政策页：按浏览器语言显示中文或英文，可手动切换（记在本机） */
(function () {
  var q = new URLSearchParams(location.search).get("lang");
  var saved = null;
  try { saved = localStorage.getItem("gs-policy-lang"); } catch (e) { /* 隐私模式 */ }
  var lang = q === "en" || q === "zh" ? q : saved || (/^zh/i.test(navigator.language || "") ? "zh" : "en");
  var btn = document.getElementById("policy-lang");

  function apply(l) {
    document.querySelectorAll("[data-lang]").forEach(function (n) { n.hidden = n.getAttribute("data-lang") !== l; });
    document.documentElement.lang = l === "en" ? "en" : "zh-CN";
    // 锚点（#regions、#appeals）始终指向当前语言的那一节：每个标题用 data-anchor 记名字
    document.querySelectorAll("article[data-lang] h2[data-anchor]").forEach(function (h) {
      var a = h.getAttribute("data-anchor"), hl = h.closest("article").getAttribute("data-lang");
      h.id = hl === l ? a : a + "-" + hl;
    });
    btn.textContent = l === "en" ? "中文" : "English";
    btn.setAttribute("data-to", l === "en" ? "zh" : "en");
    document.title = l === "en" ? "Policies | GoutouStdio" : "政策 | GoutouStdio";
  }
  apply(lang);
  if (location.hash) { var t = document.getElementById(location.hash.slice(1)); if (t) t.scrollIntoView(); }
  btn.addEventListener("click", function () {
    var l = btn.getAttribute("data-to");
    try { localStorage.setItem("gs-policy-lang", l); } catch (e) { /* 忽略 */ }
    apply(l);
  });
})();
