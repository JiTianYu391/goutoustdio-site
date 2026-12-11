/* 登录 / 注册 / 找回 / 重置 / 验证 */
(function () {
  "use strict";
  var $ = function (s) { return document.querySelector(s); };
  var el = GS.el, icon = GS.icon;
  var shell = $(".auth-shell"), page = shell.dataset.page, flashBox = $("#flash");
  var qs = new URLSearchParams(location.search);
  var next = (function () { var n = qs.get("next") || ""; return /^\/(?!\/)/.test(n) ? n : "/account"; })(); // 只允许站内跳转

  function fail(msg) {
    GS.flash(flashBox, msg, "error");
    shell.classList.remove("shake"); void shell.offsetWidth; shell.classList.add("shake");
  }
  function ok(msg) { GS.flash(flashBox, msg, "success"); }
  function data(form) { var d = {}; new FormData(form).forEach(function (v, k) { d[k] = v; }); return d; }

  /* 封禁页：参照 Anthropic 的最终决定页面 */
  function showBan(d) {
    var paras = String(d.reason || "").trim().split(/\r?\n\r?\n/).filter(Boolean);
    if (!paras.length) paras = [d.final ? "经过仔细审核，我们决定不恢复您对 GoutouStdio Games 的访问权限。" : "您的账号已被暂停使用。"];
    var appeal = String(d.appealUrl || "").trim();
    var external = /^https?:\/\//.test(appeal);
    document.body.classList.add("ban-page");
    shell.classList.add("is-ban");
    shell.replaceChildren(el("div", { class: "ban-notice" },
      el("a", { class: "ban-brand", href: "/", text: "GoutouStdio" }),
      el("div", { class: "ban-lock", "aria-hidden": "true" }, icon("lock")),
      el("h1", { class: "auth-title", text: d.final ? "我们已作出最终决定" : "您的账户已被封禁" }),
      el("div", { class: "ban-body" }, paras.map(function (p) { return el("p", { text: p }); })),
      d.ref ? el("p", { class: "ban-ref", text: "参考编号：" + d.ref }) : null,
      !d.final && d.appeal ? appealPanel() : null,
      // 管理员另外指定了站外申诉渠道；没有申诉会话时（旧版服务器）退回到链接
      !d.final && (external || (!d.appeal && appeal)) ? el("p", { class: "ban-actions" }, el("a", { class: "btn" + (d.appeal ? " btn-ghost" : ""), href: appeal, text: d.appeal ? "其他申诉渠道" : "提交申诉" })) : null,
      el("p", { class: "ban-back" }, el("a", { href: "/", text: "返回首页" })),
      el("p", { class: "ban-credit", text: "字体：Anthropic Serif / Sans / Mono，© 2025–2026 Anthropic PBC。仅本地预览使用。" })
    ));
  }

  /* 申诉：被封禁的账号没有登录会话，靠登录时拿到的申诉会话直接在封禁页提交和跟进 */
  function appealPanel() {
    var box = el("section", { class: "ban-appeal", "aria-labelledby": "appeal-title" },
      el("h2", { id: "appeal-title", text: "提交申诉" }), el("p", { class: "ban-note", text: "正在加载…" }));
    function render(a) {
      var latest = a.appeals[0];
      var open = latest && (latest.status === "open" || latest.status === "in_progress");
      var nodes = [el("h2", { id: "appeal-title", text: latest ? "你的申诉" : "提交申诉" })];
      if (!latest) nodes.push(el("p", { class: "ban-note", text: "如果你认为这是误判，请在下面说明情况。我们审核后会发邮件到 " + a.user.email + "。" }));
      if (latest) {
        nodes.push(el("p", { class: "ban-appeal-status" }, el("span", { class: "ban-pill is-" + latest.status, text: latest.statusText }),
          el("span", { text: " 于 " + new Date(latest.createdAt).toLocaleString("zh-CN", { hour12: false }) + " 提交" })));
        nodes.push(el("ol", { class: "ban-thread" }, latest.messages.map(function (m) {
          return el("li", { class: m.staff ? "is-staff" : "" },
            el("div", { class: "ban-thread-head", text: (m.staff ? "GoutouStdio 团队" : "你") + " · " + new Date(m.createdAt).toLocaleString("zh-CN", { hour12: false }) }),
            el("div", { class: "ban-thread-body", text: m.body }));
        })));
      }
      if (!latest || open || a.canCreate) {
        var reply = latest && open;
        var ta = el("textarea", { name: "body", rows: reply ? "4" : "7", required: true, minlength: reply ? "1" : "10", maxlength: "8000",
          placeholder: reply ? "补充说明…" : "说明你认为封禁有误的原因，以及任何能帮助我们核实的信息。请不要填写密码。", "aria-label": reply ? "补充说明" : "申诉说明" });
        var msg = el("div", { class: "ban-appeal-msg", role: "status" });
        var form = el("form", { class: "ban-appeal-form" }, ta, msg,
          el("p", { class: "ban-actions" }, el("button", { class: "btn", type: "submit", text: reply ? "发送补充说明" : (latest ? "重新提交申诉" : "提交申诉") })));
        form.addEventListener("submit", function (e) {
          e.preventDefault();
          if (!form.checkValidity()) { ta.focus(); msg.textContent = reply ? "请填写内容" : "申诉说明至少 10 个字"; return; }
          var done = GS.busy(form.querySelector("[type=submit]"), "提交中…");
          GS.api("POST", reply ? "/api/appeal/" + latest.id + "/messages" : "/api/appeal", { body: ta.value })
            .then(load).catch(function (err) {
              msg.textContent = err.message; done();
              if (err.data && err.data.restart) setTimeout(function () { location.reload(); }, 1500);
            });
        });
        nodes.push(form);
      }
      box.replaceChildren.apply(box, nodes);
    }
    function load() {
      return GS.api("GET", "/api/appeal").then(render).catch(function (err) {
        box.replaceChildren(el("h2", { id: "appeal-title", text: "提交申诉" }), el("p", { class: "ban-note", text: err.message }),
          err.data && err.data.restart ? el("p", { class: "ban-actions" }, el("a", { class: "btn", href: location.pathname + location.search, text: "重新登录" })) : null);
      });
    }
    load();
    return box;
  }

  function submit(form, fn) {
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      if (!form.checkValidity()) { var bad = form.querySelector(":invalid"); bad.focus(); fail(bad.validationMessage); return; }
      var btn = form.querySelector("[type=submit]"), done = GS.busy(btn, "请稍候…");
      GS.flash(flashBox, "");
      Promise.resolve(fn(data(form))).catch(function (err) {
        if (err.cancelled) return;
        if (err.data && err.data.banned) return showBan(err.data);
        fail(err.message);
      }).finally(done);
    });
  }

  if (page === "login") {
    if (qs.get("reset") === "1") ok("密码已更新，请用新密码登录。");
    var title = $("#title");
    submit($("#f-login"), function (d) {
      return GS.api("POST", "/api/login", d).then(function (r) {
        if (r.mfa) {
          $("#step-password").hidden = true; $("#callout").hidden = true; $("#step-2fa").hidden = false;
          title.textContent = "两步验证"; $("#code").focus();
          return;
        }
        location.href = next;
      });
    });
    var recovery = false;
    $("#use-recovery").addEventListener("click", function () {
      recovery = !recovery;
      var c = $("#code");
      c.value = ""; c.maxLength = recovery ? 11 : 6; c.inputMode = recovery ? "text" : "numeric";
      c.placeholder = recovery ? "xxxxx-xxxxx" : "XXXXXX"; c.autocomplete = recovery ? "off" : "one-time-code";
      $("#code-label").textContent = recovery ? "恢复码" : "验证码";
      $("#code-note").textContent = recovery ? "输入开启两步验证时保存的任意一个恢复码，每个只能用一次。" : "打开身份验证器应用，输入其中显示的 6 位验证码。";
      this.textContent = recovery ? "改用身份验证器应用" : "无法使用手机？改用恢复码";
      c.focus();
    });
    $("#code").addEventListener("input", function () { if (!recovery && /^\d{6}$/.test(this.value)) $("#f-2fa").requestSubmit(); });
    submit($("#f-2fa"), function (d) {
      return GS.api("POST", "/api/login/2fa", d).then(function () { location.href = next; }).catch(function (err) {
        if (err.data && err.data.banned) { showBan(err.data); return; }
        if (err.data && err.data.restart) setTimeout(function () { location.reload(); }, 1500);
        $("#code").select(); throw err;
      });
    });

    // 通行密钥
    var W = window.SimpleWebAuthnBrowser, pk = $("#passkey-login");
    if (!W || !W.browserSupportsWebAuthn()) { pk.hidden = true; document.querySelector(".auth-divider").hidden = true; }
    else pk.addEventListener("click", function () {
      var done = GS.busy(pk, "等待验证…");
      GS.api("POST", "/api/passkey/login/options")
        .then(function (opts) { return W.startAuthentication({ optionsJSON: opts }); })
        .then(function (resp) { return GS.api("POST", "/api/passkey/login", { response: resp }); })
        .then(function () { location.href = next; })
        .catch(function (err) {
          if (err.data && err.data.banned) return showBan(err.data);
          if (err.name !== "NotAllowedError" && err.name !== "AbortError") fail(err.message); else fail("已取消通行密钥验证");
        })
        .finally(done);
    });
  }

  if (page === "register") submit($("#f-register"), function (d) {
    return GS.api("POST", "/api/register", d).then(function () { location.href = "/account?welcome=1#account"; });
  });

  if (page === "forgot") submit($("#f-forgot"), function (d) {
    return GS.api("POST", "/api/forgot", d).then(function () {
      ok("如果这个邮箱已注册，重置邮件马上就到，请检查收件箱（包括垃圾邮件）。"); $("#f-forgot").reset();
    });
  });

  if (page === "reset") {
    if (!qs.get("token")) fail("重置链接不完整，请从邮件中重新打开。");
    submit($("#f-reset"), function (d) {
      if (d.password !== d.password2) throw new Error("两次输入的密码不一致");
      return GS.api("POST", "/api/reset", { token: qs.get("token"), password: d.password }).then(function () { location.href = "/login?reset=1"; });
    });
  }

  if (page === "verify") {
    var s = $("#verify-status");
    GS.api("POST", "/api/verify", { token: qs.get("token") })
      .then(function () { s.textContent = "邮箱已验证，现在可以发表评论和提交工单了。"; })
      .catch(function (err) { s.textContent = err.message + "。可以在账号设置里重新发送验证邮件。"; });
  }
})();
