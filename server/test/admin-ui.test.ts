import assert from "node:assert/strict";
import test from "node:test";
import { renderAdminHtml } from "../src/admin-ui.ts";

const html = renderAdminHtml();

/** Every `<script>` block; the page must ship exactly one inline script. */
function scriptBlocks(source: string): string[] {
  const blocks: string[] = [];
  for (const match of source.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    blocks.push(match[1] ?? "");
  }
  return blocks;
}

const script = scriptBlocks(html)[0] ?? "";

/** Pull one `function name(...) { ... }` out of the inline script by indentation. */
function extractFunction(source: string, name: string): string {
  const start = source.indexOf("function " + name + "(");
  assert.ok(start >= 0, "missing function " + name);
  const end = source.indexOf("\n  }", start);
  assert.ok(end > start, "unterminated function " + name);
  return source.slice(start, end + 4);
}

test("renderAdminHtml returns a complete single-file HTML document", () => {
  assert.equal(typeof html, "string");
  assert.ok(html.startsWith("<!doctype html>"), "must start with a doctype");
  assert.ok(html.trimEnd().endsWith("</html>"), "must be a complete document");
  assert.ok(html.includes('<html lang="zh-CN">'));
  assert.ok(html.includes("<head>") && html.includes("</head>"));
  assert.ok(html.includes("<body>") && html.includes("</body>"));
  assert.ok(html.includes('<meta charset="utf-8"'));
  assert.ok(html.includes('name="viewport"'));
  assert.ok(html.includes('name="color-scheme" content="light dark"'));
  assert.ok(html.includes("<title>Pi Relay 管理后台</title>"));
  assert.ok(html.length > 10_000, "expected a real stylesheet + script, got " + html.length + " chars");
  assert.equal(renderAdminHtml(), html, "rendering must be deterministic");
});

test("ships no external scripts, styles, images, fonts or URLs", () => {
  assert.equal(html.includes("http://"), false, "no absolute http URL may appear");
  assert.equal(html.includes("https://"), false, "no absolute https URL may appear");
  assert.equal(html.includes("//cdn"), false);
  assert.equal(/<script[^>]*\ssrc=/i.test(html), false);
  assert.equal(/<link\b/i.test(html), false);
  assert.equal(/<img\b/i.test(html), false);
  assert.equal(/<iframe\b/i.test(html), false);
  assert.equal(/@import/i.test(html), false);
  assert.equal(/url\(\s*['"]?(?!data:)/i.test(html), false, "no CSS url() references");
  assert.equal(/xmlns=/i.test(html), false, "inline SVG must not reference the SVG namespace URL");

  const blocks = scriptBlocks(html);
  assert.equal(blocks.length, 1, "expected exactly one inline script block");
  assert.ok((blocks[0] ?? "").includes("fetch("), "data must come from the documented JSON API");
});

test("inline script is syntactically valid JavaScript", () => {
  assert.ok(script.length > 4_000);
  assert.equal(script.includes("${"), false, "template placeholders must be resolved at render time");
  assert.doesNotThrow(() => new Function(script));
});

test("calls every /v1/admin endpoint the console needs", () => {
  const required = [
    "/v1/admin/overview",
    "/v1/admin/users?search=",
    "/v1/admin/users/",
    "/verify",
    "/disable",
    "/enable",
    "/kick",
    "/devices/",
    "/revoke",
    "/v1/admin/prune",
    "/v1/admin/audit?limit=100",
  ];
  for (const endpoint of required) {
    assert.ok(script.includes(endpoint), "missing endpoint " + endpoint);
  }
  for (const param of ["&filter=", "&limit=", "&offset="]) {
    assert.ok(script.includes(param), "missing query parameter " + param);
  }
  assert.ok(script.includes('Authorization: "Bearer "'), "every call needs the bearer token");
});

test("only talks to the documented admin paths", () => {
  const found = new Set(script.match(/\/v1\/admin[^"'\s]*/g) ?? []);
  const allowed = new Set([
    "/v1/admin/overview",
    "/v1/admin/users?search=",
    "/v1/admin/users/",
    "/v1/admin/prune",
    "/v1/admin/audit?limit=100",
  ]);
  for (const path of found) assert.ok(allowed.has(path), "unexpected admin path " + path);
});

test("never embeds a secret, token or bearer credential in the markup", () => {
  assert.equal(/eyJ[A-Za-z0-9._-]{8,}/.test(html), false, "no JWT-looking literal");
  assert.equal(/[A-Fa-f0-9]{32,}/.test(html), false, "no long hex literal");
  assert.equal(/sk-[A-Za-z0-9]{8,}/.test(html), false, "no api-key-looking literal");
  assert.equal(/RELAY_ADMIN_TOKEN\s*=\s*\S/.test(html), false, "no assigned admin token");
  assert.equal(/[?&](token|access_token|admin_token|auth)=/i.test(html), false, "no token in URLs");
  assert.equal(html.includes("localStorage"), false, "the token must never reach localStorage");
  assert.ok(html.includes("sessionStorage"));
  assert.ok(script.includes('"Bearer " + state.token'), "token comes from in-memory state");
});

test("token gate: password field, eye toggle, remember checkbox, inline error box", () => {
  assert.ok(html.includes('id="gate"'));
  assert.ok(html.includes('id="gate-form"'));
  assert.ok(/id="token"[^>]*type="password"/.test(html), "password input required");
  assert.ok(html.includes('id="toggle-token"'));
  assert.ok(html.includes('aria-label="显示口令"'));
  assert.ok(html.includes('id="eye-on"') && html.includes('id="eye-off"'));
  assert.ok(html.includes("在当前标签页记住口令"));
  assert.ok(html.includes('id="remember"'));
  assert.ok(html.includes("max-width: 400px"), "gate card must be a compact 400px card");
  assert.ok(html.includes("输入 RELAY_ADMIN_TOKEN 解锁用户与设备管理"));
  assert.ok(html.includes("Pi Relay 管理后台"));
  assert.ok(html.includes('id="gate-error"'));
  assert.ok(html.includes('role="alert"'));

  // 401 / 429 handling + sign-out.
  assert.ok(script.includes("response.status === 401"));
  assert.ok(script.includes("response.status === 429"));
  assert.ok(script.includes("口令无效或已过期"));
  assert.ok(script.includes("登录已失效"));
  assert.ok(script.includes("rate_limited"));
  assert.ok(script.includes("function handleUnauthorized("));
  assert.ok(script.includes("function logout("));
  assert.ok(html.includes('id="btn-logout"'));
});

test("overview KPI strip covers users, relay devices and SMTP quota", () => {
  for (const label of ["总用户", "已验证", "未验证", "已封禁", "在线设备", "SMTP 发信"]) {
    assert.ok(script.includes(label), "missing KPI label " + label);
  }
  for (const field of ["totalUsers", "verifiedUsers", "unverifiedUsers", "disabledUsers", "onlineDevices"]) {
    assert.ok(script.includes(field), "missing stat " + field);
  }
  assert.ok(script.includes("onlineHosts"));
  for (const field of ["sentLastDay", "maxPerDay", "sentLastHour", "maxPerHour", "failedTotal"]) {
    assert.ok(script.includes(field), "missing smtp stat " + field);
  }
  assert.ok(script.includes("累计失败"), "failed counter caption");
  assert.ok(script.includes("今日") && script.includes("本小时"), "dual quota bars");
  assert.ok(script.includes(">= 75") && script.includes(">= 90"), "75% amber / 90% rose thresholds");
  assert.ok(script.includes("is-warn") && script.includes("is-danger"));
  assert.ok(html.includes("font-variant-numeric: tabular-nums"), "tabular numbers for KPIs");
  assert.ok(html.includes('id="kpis"'));
});

test("users tab: debounced search, status filters, pagination and row actions", () => {
  assert.ok(html.includes("用户管理"));
  assert.ok(html.includes('id="search"'));
  assert.ok(html.includes("搜索邮箱或用户 ID…"));
  assert.ok(html.includes('data-filter="all"'));
  assert.ok(html.includes('data-filter="verified"'));
  assert.ok(html.includes('data-filter="unverified"'));
  assert.ok(html.includes('data-filter="disabled"'));
  assert.ok(script.includes("SEARCH_DEBOUNCE_MS"), "search must be debounced");
  assert.ok(script.includes("clearTimeout(state.searchTimer)"));
  assert.ok(html.includes("设备数") && html.includes("注册时间") && html.includes("操作"));
  for (const action of ["detail", "verify", "disable", "enable", "kick", "delete", "revoke"]) {
    assert.ok(script.includes('"' + action + '"'), "missing action " + action);
  }
  for (const label of ["详情", "过验", "封禁", "解封", "踢线", "删除"]) {
    assert.ok(script.includes(label), "missing row action label " + label);
  }
  assert.ok(html.includes('id="page-prev"') && html.includes('id="page-next"'));
  assert.ok(script.includes("上一页") || html.includes("上一页"));
  assert.ok(html.includes("下一页"));
  assert.ok(script.includes('" 条，共 "'), "pagination range text");
  assert.ok(script.includes("deviceCountHtml"));
  assert.ok(script.includes("在线 / 活跃 / 总计"));
});

test("user detail drawer: meta, copy button, device list and per-device revoke", () => {
  assert.ok(html.includes('id="drawer"'));
  assert.ok(html.includes('id="drawer-backdrop"'));
  assert.ok(html.includes('id="drawer-inner"'));
  assert.ok(script.includes("function openDrawer(") && script.includes("function closeDrawer("));
  assert.ok(script.includes('event.key === "Escape"'), "Escape must close the drawer");
  assert.ok(script.includes("drawer-backdrop"));
  assert.ok(script.includes("用户 ID") && script.includes("注册时间") && script.includes("封禁时间"));
  assert.ok(script.includes("data-copy"));
  assert.ok(script.includes("navigator.clipboard"));
  for (const field of ["deviceId", "e2eePublicKey", "lastSeenAt", "createdAt", "revokedAt", "label", "role"]) {
    assert.ok(script.includes(field), "missing device field " + field);
  }
  assert.ok(script.includes("撤销"), "per-device revoke button");
});

test("audit tab renders admin action history", () => {
  assert.ok(html.includes("操作审计"));
  assert.ok(html.includes('id="audit-body"'));
  for (const column of ["时间", "动作", "目标", "详情", "操作 IP"]) {
    assert.ok(html.includes(column), "missing audit column " + column);
  }
  for (const field of ["event.action", "event.target", "event.detail", "actorIp", "createdAt"]) {
    assert.ok(script.includes(field), "missing audit field " + field);
  }
  assert.ok(html.includes('id="btn-audit-refresh"'));
});

test("uses an in-page confirm modal and toasts instead of window.confirm/alert", () => {
  assert.ok(html.includes('id="modal"'));
  assert.ok(html.includes('role="dialog"'));
  assert.ok(html.includes('aria-modal="true"'));
  assert.ok(html.includes('id="modal-reason"'), "ban flow needs an optional reason field");
  assert.ok(html.includes("原因（可选，写入审计日志）"));
  assert.ok(script.includes("function openConfirm("));
  assert.ok(script.includes("reason: true"), "封禁 must ask for a reason");
  assert.ok(html.includes('id="toasts"'));
  assert.ok(script.includes("function toast("));
  assert.ok(script.includes("textContent"), "toast text must be set as text, not HTML");
  assert.equal(/\bwindow\.confirm\b/.test(script), false);
  assert.equal(/\bwindow\.alert\b/.test(script), false);
  assert.equal(/\balert\s*\(/.test(script), false);
  assert.equal(/\bconfirm\s*\(/.test(script), false);
});

test("escapes every dynamic value (XSS hygiene)", () => {
  assert.ok(script.includes("function escapeHtml("));
  for (const replacement of [
    '.replace(/&/g, "&amp;")',
    '.replace(/</g, "&lt;")',
    '.replace(/>/g, "&gt;")',
    '.replace(/"/g, "&quot;")',
    '.replace(/\'/g, "&#39;")',
  ]) {
    assert.ok(script.includes(replacement), "missing escape rule " + replacement);
  }
  const uses = script.match(/escapeHtml\(/g) ?? [];
  assert.ok(uses.length >= 25, "expected escapeHtml at most call sites, found " + uses.length);
  assert.ok(script.includes("encodeURIComponent("));
  const encoded = script.match(/encodeURIComponent\(/g) ?? [];
  assert.ok(encoded.length >= 8, "user and device ids must be URL-encoded");

  // Run the real escaping function to prove the semantics.
  const escapeHtml = new Function("return " + extractFunction(script, "escapeHtml"))() as (value: unknown) => string;
  assert.equal(escapeHtml('<img src=x onerror="alert(1)">'), "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  assert.equal(escapeHtml("a & b'c"), "a &amp; b&#39;c");
  assert.equal(escapeHtml(null), "");
  assert.equal(escapeHtml(undefined), "");
  assert.equal(escapeHtml(42), "42");
});

test("light/dark warm theme with reduced-motion support", () => {
  assert.ok(html.includes("@media (prefers-color-scheme: dark)"));
  assert.ok(html.includes("color-scheme: dark"));
  assert.ok(html.includes("--accent: #b85630"), "Pi Desktop terracotta accent");
  assert.ok(html.includes("--accent-hover: #a34a27"));
  assert.ok(html.includes("@media (prefers-reduced-motion: reduce)"));
  assert.ok(html.includes("@media (max-width: 700px)"), "mobile layout");
  assert.ok(html.includes("overflow-x: auto"), "tables must scroll horizontally on narrow screens");
});
