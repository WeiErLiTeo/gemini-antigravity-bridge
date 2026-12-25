(function () {
  "use strict";

  // Allow hot-reload via "Refresh Scan" without leaving stale listeners/DOM
  if (typeof window.__agyGeminiMirrorCleanup === "function") {
    try { window.__agyGeminiMirrorCleanup(); } catch (_) {}
  }

  var ID = "gemini-mirror";
  var VERSION = "5.5.0";
  var BASE = "http://127.0.0.1:7676/local-mirror";
  var HEALTH_URL = "http://127.0.0.1:7676/healthz";
  var STATUS_URL = BASE + "/status";
  var LOGS_URL = BASE + "/logs";
  var STREAM_URL = BASE + "/stream";

  var sse = null;
  var reconnectTimer = null;
  var pollTimer = null;
  var delayTimer = null;
  var actionInFlight = false;
  var reconnectDelay = 3000;
  var mounted = false;
  var agentBusy = false;
  var forceArmUntil = 0;
  var pendingReload = null;
  var unsubs = [];

  function showToast(msg, isErr) {
    try {
      var old = document.getElementById("agy-gm-toast");
      if (old && old.parentNode) old.parentNode.removeChild(old);
      var el = document.createElement("div");
      el.id = "agy-gm-toast";
      el.setAttribute("data-agy-no-translate", "");
      el.style.cssText =
        "position:fixed;left:50%;bottom:164px;transform:translateX(-50%);z-index:2147483505;" +
        "max-width:88vw;padding:8px 14px;border-radius:999px;font-size:12.5px;line-height:1.4;" +
        "background:var(--card,#1e242a);color:" + (isErr ? "#f87171" : "var(--foreground,#e2e8f0)") + ";" +
        "border:1px solid var(--border,rgba(148,163,184,0.32));box-shadow:0 4px 16px rgba(0,0,0,0.35);";
      el.textContent = msg;
      document.body.appendChild(el);
      setTimeout(function () {
        if (el.parentNode) el.parentNode.removeChild(el);
      }, 3200);
    } catch (_) {}
  }

  function copyText(text) {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        navigator.clipboard.writeText(text).catch(function () {});
        return true;
      }
    } catch (_) {}
    return false;
  }

  function removeElById(id) {
    var el = document.getElementById(id);
    if (el && el.parentNode) el.parentNode.removeChild(el);
  }

  function removeReloadPill() {
    pendingReload = null;
    forceArmUntil = 0;
    removeElById("agy-gm-reload-pill");
  }

  function closeStatusCard() {
    removeElById("agy-gm-status-backdrop");
  }

  function closeLogModal() {
    removeElById("agy-gm-log-backdrop");
  }

  function triggerCoreHotRestart(force) {
    var hasSoftNative = Boolean(window.AgyProviders && typeof window.AgyProviders.softRestartCore === "function");
    var hasFullNative = Boolean(window.AgyProviders && typeof window.AgyProviders.restartCore === "function");
    if (!hasSoftNative && !hasFullNative) {
      showToast("当前环境未暴露热重启内核接口，请手动重开应用", true);
      return false;
    }
    var now = Date.now();
    if (agentBusy && !force && now > forceArmUntil) {
      forceArmUntil = now + 4500;
      showToast("当前有原生任务正在运行，建议等回复完再点（4 秒内再点可强制热重载）");
      return false;
    }
    removeReloadPill();
    if (hasSoftNative) {
      showToast("正在无黑屏静默重载内核...");
      try {
        window.AgyProviders.softRestartCore();
        return true;
      } catch (e) {
        if (!hasFullNative) {
          showToast("静默重载内核调用失败：" + String(e), true);
          return false;
        }
      }
    }
    showToast("正在热重载内核（服务与隧道保持在线）...");
    try {
      window.AgyProviders.restartCore();
      return true;
    } catch (e) {
      showToast("热重启内核调用失败：" + String(e), true);
      return false;
    }
  }

  function renderReloadPill(notice) {
    if (!mounted) return;
    var delta = Math.max(1, Number(notice.appendedSteps || 1));
    if (pendingReload && pendingReload.cascadeId === notice.cascadeId) {
      pendingReload.added = delta;
      pendingReload.title = notice.title || pendingReload.title;
    } else {
      pendingReload = {
        cascadeId: notice.cascadeId || "",
        title: (notice.title || "当前对话").trim(),
        added: delta
      };
    }

    var shortTitle = pendingReload.title.length > 14
      ? pendingReload.title.slice(0, 14) + "…"
      : pendingReload.title;

    var el = document.getElementById("agy-gm-reload-pill");
    if (!el) {
      el = document.createElement("div");
      el.id = "agy-gm-reload-pill";
      el.setAttribute("data-agy-no-translate", "");
      el.innerHTML =
        '<span class="agy-gm-rp-dot"></span>' +
        '<span class="agy-gm-rp-text"></span>' +
        '<button type="button" class="agy-gm-rp-btn">热重载</button>' +
        '<button type="button" class="agy-gm-rp-close" aria-label="关闭">×</button>';
      el.querySelector(".agy-gm-rp-btn").onclick = function (ev) {
        ev.stopPropagation();
        triggerCoreHotRestart(false);
      };
      el.querySelector(".agy-gm-rp-close").onclick = function (ev) {
        ev.stopPropagation();
        removeReloadPill();
      };
      document.body.appendChild(el);
    }

    var txt = el.querySelector(".agy-gm-rp-text");
    if (txt) {
      txt.textContent = "「" + shortTitle + "」代理已完成 (+" + pendingReload.added + ")";
    }
  }

  function formatModeLabel(d) {
    if (d.tunnelMode === "named") return "固定隧道 (Named)";
    if (d.tunnelMode === "quick") return d.namedTunnelPending ? "临时隧道（固定域名待切回）" : "临时隧道 (Quick)";
    if (d.tunnelMode === "pinggy") return "Pinggy 备用隧道";
    return d.tunnelAlive ? (d.tunnelKind || "运行中") : "未运行";
  }

  function openStatusCard() {
    closeStatusCard();
    var backdrop = document.createElement("div");
    backdrop.id = "agy-gm-status-backdrop";
    backdrop.setAttribute("data-agy-no-translate", "");
    backdrop.className = "agy-gm-backdrop";
    backdrop.innerHTML =
      '<div class="agy-gm-sheet" role="dialog" aria-label="MCP 链路状态">' +
        '<div class="agy-gm-sheet-hd">' +
          '<div class="agy-gm-sheet-title"><span class="agy-gm-dot" id="agy-gm-st-dot"></span>MCP 链路状态 <span class="agy-gm-ver">v' + VERSION + '</span></div>' +
          '<button type="button" class="agy-gm-x" aria-label="关闭">×</button>' +
        '</div>' +
        '<div class="agy-gm-sheet-body" id="agy-gm-st-body"><div class="agy-gm-muted">正在探测本地服务与公网隧道...</div></div>' +
        '<div class="agy-gm-sheet-ft">' +
          '<button type="button" class="agy-gm-btn" data-act="refresh">刷新</button>' +
          '<button type="button" class="agy-gm-btn" data-act="logs">查看日志</button>' +
          '<button type="button" class="agy-gm-btn" data-act="copy">复制入口</button>' +
          '<button type="button" class="agy-gm-btn agy-gm-btn-primary" data-act="reconnect">重连隧道</button>' +
        '</div>' +
      '</div>';

    var currentMcpUrl = "";
    backdrop.onclick = function (ev) {
      if (ev.target === backdrop) closeStatusCard();
    };
    backdrop.querySelector(".agy-gm-x").onclick = closeStatusCard;

    function row(k, v, tone) {
      var cls = tone ? " agy-gm-tone-" + tone : "";
      return '<div class="agy-gm-row"><span class="agy-gm-k">' + k + '</span><span class="agy-gm-v' + cls + '">' + v + '</span></div>';
    }

    function esc(s) {
      return String(s == null ? "" : s)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
    }

    function loadStatus() {
      var body = backdrop.querySelector("#agy-gm-st-body");
      var dot = backdrop.querySelector("#agy-gm-st-dot");
      if (body) body.innerHTML = '<div class="agy-gm-muted">正在探测本地服务与公网隧道...</div>';
      if (dot) dot.className = "agy-gm-dot";
      fetchWithTimeout(STATUS_URL, { cache: "no-store" }, 9000)
        .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status)); })
        .then(function (d) {
          currentMcpUrl = d.pagesUrl ? (d.pagesUrl + "/mcp") : "";
          if (dot) dot.className = "agy-gm-dot " + (d.publicOk ? "is-ok" : "is-err");
          var pubText = d.publicOk
            ? ("在线 · HTTP 200" + (typeof d.publicLatencyMs === "number" ? " (" + d.publicLatencyMs + "ms)" : ""))
            : ("异常 · HTTP " + (d.publicStatus || 0));
          var disc = Number(d.disconnectCount || 0);
          var discText = disc > 0
            ? (disc + " 次" + (d.lastTunnelError ? " · " + d.lastTunnelError : ""))
            : "0 次（稳定）";
          var html =
            row("公网链路", esc(pubText), d.publicOk ? "ok" : "err") +
            row("本地服务", d.localOk ? "在线 (127.0.0.1:7676)" : "离线", d.localOk ? "ok" : "err") +
            row("隧道模式", esc(formatModeLabel(d)), d.tunnelMode === "named" ? "ok" : "") +
            row("传输协议", esc(d.protocol ? d.protocol.toUpperCase() : "未知"), d.protocol === "http2" ? "ok" : "") +
            row("近期抖动", esc(discText), disc === 0 ? "ok" : (disc >= 3 ? "err" : "warn")) +
            row("守护巡检", d.sidecarAlive ? "已启用 (daemon/sidecar)" : "未启动", d.sidecarAlive ? "ok" : "warn");
          if (d.tunnelUrl) {
            html += row("隧道地址", esc(d.tunnelUrl.replace(/^https?:\/\//, "")));
          }
          if (d.pagesUrl) {
            html += row("MCP 入口", esc(d.pagesUrl.replace(/^https?:\/\//, "") + "/mcp"));
          }
          if (body) body.innerHTML = html;
        })
        .catch(function () {
          fetchWithTimeout(HEALTH_URL, { cache: "no-store" }, 5000)
            .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status)); })
            .then(function (d) {
              if (dot) dot.className = "agy-gm-dot is-warn";
              if (body) {
                body.innerHTML =
                  row("本地服务", "在线（旧版后端）", "warn") +
                  row("活跃会话", esc(d.activeSessions || 0)) +
                  '<div class="agy-gm-muted" style="margin-top:8px">点「重连隧道」或「重启服务」后生效新版状态面板。</div>';
              }
            })
            .catch(function () {
              if (dot) dot.className = "agy-gm-dot is-err";
              if (body) {
                body.innerHTML =
                  row("本地服务", "未运行", "err") +
                  '<div class="agy-gm-muted" style="margin-top:8px">原生 DB 历史完全离线可用；需恢复 MCP 时请在终端运行 ~/start-mcp。</div>';
              }
            });
        });
    }

    var btns = backdrop.querySelectorAll(".agy-gm-btn");
    for (var i = 0; i < btns.length; i++) {
      btns[i].onclick = function (ev) {
        var act = ev.currentTarget.getAttribute("data-act");
        if (act === "refresh") {
          loadStatus();
        } else if (act === "logs") {
          closeStatusCard();
          openLogModal();
        } else if (act === "copy") {
          if (currentMcpUrl) {
            copyText(currentMcpUrl);
            showToast("已复制 MCP 入口地址");
          } else {
            showToast("暂未读取到 MCP 入口地址", true);
          }
        } else if (act === "reconnect") {
          closeStatusCard();
          runPhoneScript("start-mcp", "start-mcp", "重连隧道与服务");
        }
      };
    }

    document.body.appendChild(backdrop);
    loadStatus();
  }

  function openLogModal() {
    closeLogModal();
    var backdrop = document.createElement("div");
    backdrop.id = "agy-gm-log-backdrop";
    backdrop.setAttribute("data-agy-no-translate", "");
    backdrop.className = "agy-gm-backdrop";
    backdrop.innerHTML =
      '<div class="agy-gm-sheet agy-gm-sheet-wide" role="dialog" aria-label="隧道最近日志">' +
        '<div class="agy-gm-sheet-hd">' +
          '<div class="agy-gm-sheet-title">隧道与控制日志（自动脱敏）</div>' +
          '<button type="button" class="agy-gm-x" aria-label="关闭">×</button>' +
        '</div>' +
        '<pre class="agy-gm-log-pre" id="agy-gm-log-pre">正在读取日志...</pre>' +
        '<div class="agy-gm-sheet-ft">' +
          '<button type="button" class="agy-gm-btn" data-act="refresh">刷新日志</button>' +
          '<button type="button" class="agy-gm-btn" data-act="copy">复制日志</button>' +
          '<button type="button" class="agy-gm-btn agy-gm-btn-primary" data-act="status">返回状态</button>' +
        '</div>' +
      '</div>';

    var lastText = "";
    backdrop.onclick = function (ev) {
      if (ev.target === backdrop) closeLogModal();
    };
    backdrop.querySelector(".agy-gm-x").onclick = closeLogModal;

    function loadLogs() {
      var pre = backdrop.querySelector("#agy-gm-log-pre");
      if (pre) pre.textContent = "正在读取日志...";
      fetchWithTimeout(LOGS_URL, { cache: "no-store" }, 7000)
        .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status)); })
        .then(function (d) {
          var parts = [];
          var tLines = Array.isArray(d.tunnelLog) ? d.tunnelLog : [];
          var uLines = Array.isArray(d.uiCtlLog) ? d.uiCtlLog : [];
          parts.push("=== tunnel.log (最近 " + tLines.length + " 行) ===");
          parts.push(tLines.length ? tLines.join("\n") : "(空)");
          if (uLines.length) {
            parts.push("\n=== ui-ctl.log (最近 " + uLines.length + " 行) ===");
            parts.push(uLines.join("\n"));
          }
          lastText = parts.join("\n");
          if (pre) {
            pre.textContent = lastText;
            pre.scrollTop = pre.scrollHeight;
          }
        })
        .catch(function (e) {
          lastText = "";
          if (pre) {
            pre.textContent = "读取日志失败：" + String(e) + "\n（如果刚更新后端，请先点一次「重启服务」或「重连隧道」生效）";
          }
        });
    }

    var btns = backdrop.querySelectorAll(".agy-gm-btn");
    for (var i = 0; i < btns.length; i++) {
      btns[i].onclick = function (ev) {
        var act = ev.currentTarget.getAttribute("data-act");
        if (act === "refresh") {
          loadLogs();
        } else if (act === "copy") {
          if (lastText) {
            copyText(lastText);
            showToast("已复制脱敏日志");
          } else {
            showToast("当前没有可复制的日志", true);
          }
        } else if (act === "status") {
          closeLogModal();
          openStatusCard();
        }
      };
    }

    document.body.appendChild(backdrop);
    loadLogs();
  }

  function stopSse() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (sse) {
      try { sse.close(); } catch (_) {}
      sse = null;
    }
  }

  function fetchWithTimeout(url, opts, timeoutMs) {
    var ms = timeoutMs || 8000;
    if (typeof AbortController === "function") {
      var ctrl = new AbortController();
      var tid = setTimeout(function () { try { ctrl.abort(); } catch (_) {} }, ms);
      var merged = Object.assign({}, opts || {}, { signal: ctrl.signal });
      return fetch(url, merged).then(
        function (r) { clearTimeout(tid); return r; },
        function (e) { clearTimeout(tid); throw e; }
      );
    }
    return new Promise(function (resolve, reject) {
      var done = false;
      var tid = setTimeout(function () {
        if (!done) { done = true; reject(new Error("timeout")); }
      }, ms);
      fetch(url, opts || {}).then(
        function (r) { if (!done) { done = true; clearTimeout(tid); resolve(r); } },
        function (e) { if (!done) { done = true; clearTimeout(tid); reject(e); } }
      );
    });
  }

  function clearPollTimers() {
    if (delayTimer) {
      clearTimeout(delayTimer);
      delayTimer = null;
    }
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function onVisibilityChange() {
    if (!mounted) return;
    if (document.hidden) {
      stopSse();
    } else if (!sse || sse.readyState !== 1) {
      reconnectDelay = 3000;
      connectSse();
    }
  }

  function onHostPause() {
    if (!mounted) return;
    stopSse();
  }

  function onHostResume() {
    if (!mounted || document.hidden) return;
    if (!sse || sse.readyState !== 1) {
      reconnectDelay = 3000;
      connectSse();
    }
  }

  function scheduleSseReconnect() {
    if (!mounted || reconnectTimer || document.hidden) return;
    var delay = reconnectDelay;
    reconnectDelay = Math.min(reconnectDelay * 2, 30000);
    reconnectTimer = setTimeout(function () {
      reconnectTimer = null;
      connectSse();
    }, delay);
  }

  function connectSse() {
    if (!mounted || document.hidden || typeof EventSource !== "function") return;
    stopSse();
    try {
      var es = new EventSource(STREAM_URL);
      sse = es;
      es.onopen = function () {
        reconnectDelay = 3000;
      };
      es.onmessage = function (ev) {
        if (!ev || !ev.data) return;
        try {
          var msg = JSON.parse(ev.data);
          if (msg && msg.type === "native_reload_needed") {
            renderReloadPill(msg);
          }
        } catch (_) {}
      };
      es.onerror = function () {
        if (sse === es) {
          try { es.close(); } catch (_) {}
          sse = null;
        }
        scheduleSseReconnect();
      };
    } catch (_) {
      scheduleSseReconnect();
    }
  }

  function pollHealthUntilReady(label, maxTries, intervalMs, requirePublic) {
    clearPollTimers();
    var left = maxTries;
    function step() {
      if (!mounted) {
        actionInFlight = false;
        return;
      }
      left -= 1;
      var probeUrl = requirePublic ? STATUS_URL : HEALTH_URL;
      fetchWithTimeout(probeUrl, { cache: "no-store" }, 6000)
        .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status)); })
        .then(function (d) {
          if (requirePublic && !d.publicOk) {
            if (left <= 0) {
              clearPollTimers();
              actionInFlight = false;
              showToast("本地已在线，但公网隧道仍在生效中（HTTP " + (d.publicStatus || 0) + "），稍后点「检查状态」", true);
            } else {
              pollTimer = setTimeout(step, intervalMs);
            }
            return;
          }
          clearPollTimers();
          actionInFlight = false;
          if (requirePublic) {
            var mode = d.tunnelMode === "named" ? " · 固定隧道" : "";
            var proto = d.protocol ? " · " + d.protocol : "";
            var ms = typeof d.publicLatencyMs === "number" ? " (" + d.publicLatencyMs + "ms)" : "";
            showToast(label + "成功，公网已上线" + mode + proto + ms);
          } else {
            showToast(label + "成功，本地服务已重新上线");
          }
          if (mounted && !document.hidden) connectSse();
        })
        .catch(function () {
          if (left <= 0) {
            clearPollTimers();
            actionInFlight = false;
            showToast(label + "仍在拉起中，请稍后点「检查状态」确认");
          } else {
            pollTimer = setTimeout(step, intervalMs);
          }
        });
    }
    pollTimer = setTimeout(step, intervalMs);
  }

  function runPhoneScript(actionName, scriptName, label) {
    if (actionInFlight) {
      showToast("已有重启/重连任务正在执行，请稍候...");
      return;
    }
    actionInFlight = true;
    clearPollTimers();
    showToast("正在" + label + "，请稍候...");
    fetchWithTimeout(BASE + "/control/" + encodeURIComponent(actionName), {
      method: "POST",
      cache: "no-store"
    }, 8000)
      .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status)); })
      .then(function () {
        var isTunnel = actionName === "start-mcp";
        delayTimer = setTimeout(function () {
          delayTimer = null;
          pollHealthUntilReady(label, isTunnel ? 24 : 10, isTunnel ? 2000 : 800, isTunnel);
        }, isTunnel ? 5000 : 1800);
      })
      .catch(function () {
        actionInFlight = false;
        var cmdHint = "~/" + scriptName;
        var copied = copyText(cmdHint);
        showToast(
          "本地服务当前未在线，无法通过网页拉起；请在终端运行 " + cmdHint + (copied ? "（已复制）" : ""),
          true
        );
      });
  }

  function cleanupLegacyDom() {
    var staleIds = [
      "agy-gm-live-tail",
      "agy-gm-standalone-viewer",
      "agy-gm-reload-pill",
      "agy-gm-status-backdrop",
      "agy-gm-log-backdrop"
    ];
    for (var i = 0; i < staleIds.length; i++) {
      removeElById(staleIds[i]);
    }
    var staleCls = document.querySelectorAll(".agy-gm-standalone-row,.agy-gm-proxy-badge");
    for (var j = 0; j < staleCls.length; j++) {
      if (staleCls[j].parentNode) staleCls[j].parentNode.removeChild(staleCls[j]);
    }
    if (window.__agyMirrorStateHook) {
      var h = window.__agyMirrorStateHook;
      if (h.ext) Array.from(h.ext.keys()).forEach(function (id) { h.setMerger(id, null); });
      if (h.pageMappers && typeof h.setPageMapper === "function") {
        Array.from(h.pageMappers.keys()).forEach(function (id) { h.setPageMapper(id, null); });
      }
    }
    try { localStorage.removeItem("agyGmMirrorCacheV1"); } catch (_) {}
  }

  var PILL_CSS =
    "#agy-gm-reload-pill{" +
      "position:fixed;left:50%;bottom:112px;transform:translateX(-50%);z-index:2147483501;" +
      "display:flex;align-items:center;gap:8px;max-width:92vw;padding:6px 8px 6px 12px;" +
      "border-radius:999px;background:var(--card,#252c32);color:var(--foreground,#e2e8f0);" +
      "border:1px solid var(--border,rgba(148,163,184,0.34));box-shadow:0 6px 20px rgba(0,0,0,0.38);" +
      "font-size:12.5px;line-height:1.3;touch-action:manipulation;" +
    "}" +
    "#agy-gm-reload-pill .agy-gm-rp-dot{" +
      "width:7px;height:7px;border-radius:999px;flex-shrink:0;background:var(--primary,#a7c080);" +
    "}" +
    "#agy-gm-reload-pill .agy-gm-rp-text{" +
      "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:46vw;" +
    "}" +
    "#agy-gm-reload-pill .agy-gm-rp-btn{" +
      "flex-shrink:0;padding:4px 10px;border:none;border-radius:999px;cursor:pointer;" +
      "font-size:12px;font-weight:600;background:var(--primary,#a7c080);" +
      "color:var(--primary-foreground,#1e2326);touch-action:manipulation;" +
    "}" +
    "#agy-gm-reload-pill .agy-gm-rp-close{" +
      "flex-shrink:0;width:22px;height:22px;border:none;border-radius:999px;cursor:pointer;" +
      "background:transparent;color:var(--muted-foreground,#94a3b8);font-size:16px;line-height:1;" +
      "display:flex;align-items:center;justify-content:center;touch-action:manipulation;" +
    "}" +
    ".agy-gm-backdrop{" +
      "position:fixed;inset:0;z-index:2147483503;background:rgba(0,0,0,0.52);" +
      "display:flex;align-items:center;justify-content:center;padding:16px;" +
    "}" +
    ".agy-gm-sheet{" +
      "width:100%;max-width:360px;border-radius:16px;overflow:hidden;" +
      "background:var(--card,#1e242a);color:var(--foreground,#e2e8f0);" +
      "border:1px solid var(--border,rgba(148,163,184,0.28));box-shadow:0 12px 36px rgba(0,0,0,0.48);" +
      "font-size:13px;line-height:1.45;" +
    "}" +
    ".agy-gm-sheet-wide{max-width:460px;}" +
    ".agy-gm-sheet-hd{" +
      "display:flex;align-items:center;justify-content:space-between;padding:12px 14px;" +
      "border-bottom:1px solid var(--border,rgba(148,163,184,0.18));" +
    "}" +
    ".agy-gm-sheet-title{display:flex;align-items:center;gap:8px;font-weight:600;font-size:14px;}" +
    ".agy-gm-ver{font-size:11px;font-weight:500;color:var(--muted-foreground,#94a3b8);}" +
    ".agy-gm-dot{width:8px;height:8px;border-radius:999px;background:#94a3b8;flex-shrink:0;}" +
    ".agy-gm-dot.is-ok{background:#4ade80;}" +
    ".agy-gm-dot.is-warn{background:#fbbf24;}" +
    ".agy-gm-dot.is-err{background:#f87171;}" +
    ".agy-gm-x{" +
      "width:28px;height:28px;border:none;border-radius:8px;background:transparent;" +
      "color:var(--muted-foreground,#94a3b8);font-size:18px;cursor:pointer;" +
    "}" +
    ".agy-gm-sheet-body{padding:12px 14px;display:flex;flex-direction:column;gap:8px;}" +
    ".agy-gm-row{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;}" +
    ".agy-gm-k{color:var(--muted-foreground,#94a3b8);flex-shrink:0;}" +
    ".agy-gm-v{text-align:right;word-break:break-all;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;}" +
    ".agy-gm-tone-ok{color:#4ade80;}" +
    ".agy-gm-tone-warn{color:#fbbf24;}" +
    ".agy-gm-tone-err{color:#f87171;}" +
    ".agy-gm-muted{color:var(--muted-foreground,#94a3b8);font-size:12px;}" +
    ".agy-gm-log-pre{" +
      "margin:0;padding:10px 12px;max-height:52vh;overflow:auto;white-space:pre-wrap;word-break:break-all;" +
      "font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;line-height:1.45;" +
      "background:rgba(0,0,0,0.22);color:var(--foreground,#e2e8f0);" +
    "}" +
    ".agy-gm-sheet-ft{" +
      "display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end;padding:10px 14px;" +
      "border-top:1px solid var(--border,rgba(148,163,184,0.18));" +
    "}" +
    ".agy-gm-btn{" +
      "padding:6px 10px;border-radius:8px;border:1px solid var(--border,rgba(148,163,184,0.28));" +
      "background:transparent;color:var(--foreground,#e2e8f0);font-size:12px;cursor:pointer;" +
      "touch-action:manipulation;" +
    "}" +
    ".agy-gm-btn-primary{" +
      "border-color:transparent;background:var(--primary,#a7c080);color:var(--primary-foreground,#1e2326);font-weight:600;" +
    "}";

  var pluginDef = {
    id: ID,
    name: "Gemini 网页端镜像",
    version: VERSION,
    author: "Local",
    description: "100% 纯原生 .db 版：支持侧边栏实时推送、全链路状态面板（固定/临时隧道 + 延迟 + 日志）、一键热重载内核。",
    defaultEnabled: true,
    capabilities: ["overlay", "events"],
    actions: [
      {
        label: "检查状态",
        labelEn: "Check Health",
        run: function () { openStatusCard(); }
      },
      {
        label: "查看隧道日志",
        labelEn: "Tunnel Logs",
        run: function () { openLogModal(); }
      },
      {
        label: "热重启内核（不断隧道）",
        labelEn: "Hot Reload Core",
        run: function () { triggerCoreHotRestart(false); }
      },
      {
        label: "同步到原生 DB",
        labelEn: "Sync Native DB",
        run: function () {
          showToast("正在同步镜像记录到原生对话数据库...");
          fetchWithTimeout(BASE + "/sync-native", { method: "POST", cache: "no-store" }, 12000)
            .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status)); })
            .then(function (d) {
              var arr = Array.isArray(d.results) ? d.results : [];
              var added = 0;
              for (var i = 0; i < arr.length; i++) added += Number(arr[i].appendedSteps || 0);
              showToast("同步完成（共检查 " + arr.length + " 个对话，新增 " + added + " 步）");
            })
            .catch(function () {
              showToast("本地服务未运行，历史记录已安全存在原生 DB 中", true);
            });
        }
      },
      {
        label: "重启服务",
        labelEn: "Restart Server",
        run: function () { runPhoneScript("restart", "restart-space", "重启本地服务"); }
      },
      {
        label: "重连隧道",
        labelEn: "Reconnect Tunnel",
        run: function () { runPhoneScript("start-mcp", "start-mcp", "重连隧道与服务"); }
      }
    ],

    mount: function (ctx) {
      mounted = true;
      cleanupLegacyDom();
      if (ctx && typeof ctx.addStyle === "function") {
        ctx.addStyle(PILL_CSS);
      }
      if (ctx && typeof ctx.on === "function") {
        unsubs.push(ctx.on("agent:busy", function () { agentBusy = true; }));
        unsubs.push(ctx.on("agent:idle", function () { agentBusy = false; }));
        unsubs.push(ctx.on("agent:turn-end", function () { agentBusy = false; }));
      }
      document.addEventListener("visibilitychange", onVisibilityChange);
      window.addEventListener("agy:host-pause", onHostPause);
      window.addEventListener("agy:host-stop", onHostPause);
      window.addEventListener("agy:host-resume", onHostResume);
      connectSse();
    },

    unmount: function (ctx) {
      mounted = false;
      actionInFlight = false;
      clearPollTimers();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("agy:host-pause", onHostPause);
      window.removeEventListener("agy:host-stop", onHostPause);
      window.removeEventListener("agy:host-resume", onHostResume);
      stopSse();
      for (var i = 0; i < unsubs.length; i++) {
        try { if (typeof unsubs[i] === "function") unsubs[i](); } catch (_) {}
      }
      unsubs = [];
      cleanupLegacyDom();
      if (ctx && typeof ctx.removeStyle === "function") {
        ctx.removeStyle();
      }
    }
  };

  window.__agyGeminiMirrorCleanup = function () {
    try { pluginDef.unmount(null); } catch (_) {}
  };

  function registerNow() {
    if (window.AgyExtensions && typeof window.AgyExtensions.register === "function") {
      window.AgyExtensions.register(pluginDef);
      return true;
    }
    return false;
  }

  if (!registerNow()) {
    var tries = 0;
    var wait = setInterval(function () {
      tries += 1;
      if (registerNow() || tries > 80) clearInterval(wait);
    }, 150);
  }
})();
