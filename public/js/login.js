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

  /* 封禁页：参照 Anthropic 受限账户页的流程——先是封禁说明和操作按钮，点“提交申诉”进入单独的申诉表单，
     提交后显示“已收到申诉”，之后再登录看到的是申诉进度 */
  var FACTORS = [
    ["travel", "最近出差或在国外使用"],
    ["vpn", "使用了 VPN、代理或加速器"],
    ["shared", "和别人共用电脑、网络或账号"],
    ["tools", "用了脚本、外挂检测误报的软件或第三方工具"],
    ["payment", "最近的付款或退款有异常"],
  ];
  var fmt = function (t) { return new Date(t).toLocaleString("zh-CN", { hour12: false }); };

  function showBan(d) {
    var paras = String(d.reason || "").trim().split(/\r?\n\r?\n/).filter(Boolean);
    if (!paras.length) paras = [d.final ? "经过仔细审核，我们决定不恢复您对 GoutouStdio Games 的访问权限。" : "您的账号已被暂停使用。"];
    var appeal = String(d.appealUrl || "").trim();
    var external = /^https?:\/\//.test(appeal);
    var state = { info: null };
    document.body.classList.add("ban-page");
    shell.classList.add("is-ban");
    var page = el("div", { class: "ban-notice" });
    shell.replaceChildren(page);

    function frame(nodes) {
      page.replaceChildren.apply(page, [el("a", { class: "ban-brand", href: "/", text: "GoutouStdio" })].concat(nodes.filter(Boolean), [
        el("p", { class: "ban-credit", text: "字体：Anthropic Serif / Sans / Mono，© 2025–2026 Anthropic PBC。仅本地预览使用。" })]));
      window.scrollTo(0, 0);
    }
    function leave() {
      if (d.appeal) GS.api("POST", "/api/appeal/logout").catch(function () {});
      location.href = "/";
    }
    function latest() { return state.info && state.info.appeals[0]; }
    function isOpen(a) { return a && (a.status === "open" || a.status === "in_progress"); }

    /* 第一屏：封禁说明 + 操作 */
    function notice() {
      var a = latest(), canAppeal = !d.final && d.appeal;
      var actions = el("div", { class: "ban-actions-row" });
      if (canAppeal && a) actions.append(el("button", { class: "btn", type: "button", text: "查看申诉进度", onclick: status }));
      if (canAppeal && (!a || (!isOpen(a) && state.info.canCreate))) actions.append(el("button", { class: "btn" + (a ? " btn-ghost" : ""), type: "button", text: a ? "重新提交申诉" : "提交申诉", onclick: form }));
      if (!d.final && (external || (!d.appeal && appeal))) actions.append(el("a", { class: "btn btn-ghost", href: appeal, text: d.appeal ? "其他申诉渠道" : "提交申诉" }));
      actions.append(el("button", { class: "btn btn-ghost", type: "button", text: "退出", onclick: leave }));
      frame([
        el("div", { class: "ban-lock", "aria-hidden": "true" }, icon("lock")),
        el("h1", { class: "auth-title", text: d.final ? "我们已作出最终决定" : "您的账户已被封禁" }),
        el("div", { class: "ban-body" }, paras.map(function (p) { return el("p", { text: p }); })),
        d.policyUrl ? el("p", { class: "ban-policy" }, el("a", { href: d.policyUrl, target: "_blank", rel: "noopener", text: "查看《" + (d.policyText || "相关政策") + "》" })) : null,
        canAppeal && a ? el("div", { class: "ban-status-card" },
          el("span", { class: "ban-pill is-" + a.status, text: a.statusText }),
          el("span", { text: "你在 " + fmt(a.createdAt) + " 提交了申诉" + (a.messages.some(function (m) { return m.staff; }) ? "，我们已回复" : "") })) : null,
        canAppeal && !a ? el("p", { class: "ban-note", text: "如果你认为这是误判，可以申请重新审核。我们的团队会人工复查，结果通过邮件通知你。" }) : null,
        actions,
        d.ref ? el("p", { class: "ban-ref", text: "参考编号：" + d.ref }) : null,
      ]);
    }

    /* 第二屏：申诉表单 */
    function form() {
      var why = el("textarea", { id: "ap-why", rows: "6", required: true, minlength: "10", maxlength: "4000",
        placeholder: "请具体说明。比如你当时在做什么、在哪里登录、有没有可能被误判的地方。" });
      var usage = el("textarea", { id: "ap-usage", rows: "3", maxlength: "2000", placeholder: "例如：玩 Gnoth 上的游戏、参加内部考试、下载 SpaceOS 镜像…" });
      var boxes = FACTORS.map(function (f) {
        return el("label", { class: "ban-check" }, el("input", { type: "checkbox", value: f[0] }), el("span", { text: f[1] }));
      });
      var msg = el("div", { class: "ban-appeal-msg", role: "alert" });
      var submit = el("button", { class: "btn", type: "submit", text: "提交申诉" });
      var f = el("form", { class: "ban-form", novalidate: true },
        el("div", { class: "ban-field" }, el("label", { text: "账号" }),
          el("div", { class: "ban-readonly", text: state.info.user.username + " · " + state.info.user.email })),
        el("div", { class: "ban-field" }, el("label", { for: "ap-why", text: "你为什么认为封禁有误？" }), why),
        el("div", { class: "ban-field" }, el("label", { for: "ap-usage" }, "你平时主要用 GoutouStdio 做什么？", el("span", { class: "ban-optional", text: "选填" })), usage),
        el("fieldset", { class: "ban-field" }, el("legend", null, "有没有以下情况？", el("span", { class: "ban-optional", text: "可多选" })),
          el("div", { class: "ban-checks" }, boxes)),
        el("p", { class: "ban-hint", text: "请不要填写密码、验证码或证件号码。同一次封禁只能提交一次申诉，请尽量一次写清楚。" }),
        msg,
        el("div", { class: "ban-actions-row" }, submit, el("button", { class: "btn btn-ghost", type: "button", text: "返回", onclick: notice })));
      f.addEventListener("submit", function (e) {
        e.preventDefault();
        if (why.value.trim().length < 10) { msg.textContent = "请至少用 10 个字说明理由。"; why.focus(); return; }
        var done = GS.busy(submit, "提交中…");
        GS.api("POST", "/api/appeal", {
          reason: why.value, usage: usage.value,
          factors: boxes.map(function (b) { return b.firstChild; }).filter(function (i) { return i.checked; }).map(function (i) { return i.value; }),
        }).then(function () { return load(); }).then(received).catch(function (err) {
          msg.textContent = err.message; done();
          if (err.data && err.data.restart) setTimeout(function () { location.reload(); }, 1500);
        });
      });
      frame([
        el("p", { class: "ban-eyebrow", text: "申诉" }),
        el("h1", { class: "auth-title", text: "申请重新审核" }),
        el("p", { class: "ban-note", text: "请告诉我们你认为封禁有误的原因。说明越具体，我们核实得越快。" }),
        f,
        d.ref ? el("p", { class: "ban-ref", text: "参考编号：" + d.ref }) : null,
      ]);
      why.focus();
    }

    /* 提交成功 */
    function received() {
      frame([
        el("div", { class: "ban-lock ban-ok", "aria-hidden": "true" }, icon("check")),
        el("h1", { class: "auth-title", text: "我们已收到你的申诉" }),
        el("div", { class: "ban-body" },
          el("p", { text: "我们的团队会人工复查这次封禁，结果会发到 " + state.info.user.email + "。" }),
          el("p", { text: "审核期间不需要重复提交。你可以随时用这个账号登录查看进度。" })),
        el("div", { class: "ban-actions-row" }, el("button", { class: "btn", type: "button", text: "查看申诉进度", onclick: status }),
          el("button", { class: "btn btn-ghost", type: "button", text: "退出", onclick: leave })),
        d.ref ? el("p", { class: "ban-ref", text: "参考编号：" + d.ref }) : null,
      ]);
    }

    /* 申诉进度：表单式的状态页（不是对话）。提交一次，之后只看进度和结果，结果同时发邮件 */
    function status() {
      var a = latest(), open = isOpen(a);
      var mine = a.messages.filter(function (m) { return !m.staff; });
      var decision = a.messages.filter(function (m) { return m.staff; }).pop();
      var step = function (stateCls, title, sub) {
        return el("li", { class: "ban-step " + stateCls }, el("span", { class: "ban-step-dot", "aria-hidden": "true" }),
          el("div", null, el("div", { class: "ban-step-title", text: title }), sub ? el("div", { class: "ban-step-sub", text: sub }) : null));
      };
      frame([
        el("p", { class: "ban-eyebrow", text: "申诉" }),
        el("h1", { class: "auth-title", text: open ? "我们正在审核你的申诉" : "你的申诉已有结果" }),
        el("ol", { class: "ban-steps" },
          step("is-done", "已提交申诉", fmt(a.createdAt)),
          step(open ? "is-current" : "is-done", "人工审核", open ? "通常需要几个工作日，期间不需要重复提交" : null),
          step(open ? "" : "is-done", "通知结果", open ? "结果会发到 " + state.info.user.email : "已发送到 " + state.info.user.email)),
        decision ? el("section", { class: "ban-result" }, el("h2", { text: open ? "我们的回复" : "审核结果" }), el("p", { text: decision.body })) : null,
        mine.length ? el("details", { class: "ban-submitted" }, el("summary", { text: "你提交的内容" }),
          mine.map(function (m) { return el("div", { class: "ban-submitted-body" }, el("div", { class: "ban-submitted-time", text: fmt(m.createdAt) }), el("p", { text: m.body })); })) : null,
        el("div", { class: "ban-actions-row" }, el("button", { class: "btn btn-ghost", type: "button", text: "返回", onclick: notice })),
        d.ref ? el("p", { class: "ban-ref", text: "参考编号：" + d.ref }) : null,
      ]);
    }

    function load() {
      return GS.api("GET", "/api/appeal").then(function (info) { state.info = info; });
    }

    if (!d.final && d.appeal) {
      frame([el("p", { class: "ban-note", text: "正在加载…" })]);
      load().then(notice).catch(function () { d.appeal = false; notice(); });
    } else notice();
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
