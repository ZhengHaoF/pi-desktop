import assert from "node:assert/strict";
import test from "node:test";

import {
  BOOTSTRAP_CLIENTS,
  DEFAULT_BOOTSTRAP_CLIENT,
  bootstrapConfigEntry,
  bootstrapConfigPath,
  buildBootstrapPrompt,
} from "./external-agent-bootstrap.ts";

const TOKEN = "test-token-xyz-123";
const URL_8789 = "http://127.0.0.1:8789/mcp";

test("BOOTSTRAP_CLIENTS and the default client", () => {
  assert.deepEqual(BOOTSTRAP_CLIENTS, ["antigravity", "gemini-cli", "generic"]);
  assert.equal(DEFAULT_BOOTSTRAP_CLIENT, "antigravity");
});

test("bootstrapConfigEntry yields each client's entry shape", () => {
  assert.deepEqual(bootstrapConfigEntry("antigravity", 9001, TOKEN), {
    serverUrl: "http://127.0.0.1:9001/mcp",
    headers: { Authorization: `Bearer ${TOKEN}` },
    timeoutSeconds: -1,
  });
  assert.deepEqual(bootstrapConfigEntry("gemini-cli", 9001, TOKEN), {
    httpUrl: "http://127.0.0.1:9001/mcp",
    headers: { Authorization: `Bearer ${TOKEN}` },
    timeout: 600000,
  });
  assert.deepEqual(bootstrapConfigEntry("generic", 9001, TOKEN), {
    url: "http://127.0.0.1:9001/mcp",
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
});

test("bootstrapConfigEntry falls back to port 8789 for invalid ports", () => {
  for (const bad of [0, -1, Number.NaN, 1.5, 70000]) {
    assert.equal(bootstrapConfigEntry("generic", bad, TOKEN).url, URL_8789, `port ${bad}`);
  }
});

test("bootstrapConfigPath yields each client's config path", () => {
  assert.equal(bootstrapConfigPath("antigravity"), "%USERPROFILE%\\.gemini\\config\\mcp_config.json");
  assert.equal(bootstrapConfigPath("gemini-cli"), "~/.gemini/settings.json");
  assert.equal(bootstrapConfigPath("generic"), "该客户端的 MCP 配置文件（例如 ~/.claude.json 或 ~/.cursor/mcp.json）");
});

const RULE_BULLETS = [
  "- 开始任何操作前先 `pi_capabilities` 了解可用工具与边界。",
  "- 委派任务：`pi_delegate_start` → `pi_delegate_wait`；遇到 `needs_input` 时用 `pi_delegate_resume({taskId, answer})` 回答；`rework`（返工）最多 2 轮。",
  "- 直接控制会话：`pi_session_create` → `pi_agent_prompt` → `pi_wait`。",
  "- 返回结果是 ≤10 KiB 的摘要 + 指针，需要细节时用 `pi_tools`/`pi_call` 分页读取。",
  "- 并发委派最多 4 个，不要超过。",
  "- 凭据/配对/设置写入/安装/跨主机的请求会被拒绝，这是设计如此，不要重试、不要绕过。",
  "- Pi Desktop 侧栏里 `[agent]` 前缀的会话就是你的任务，用户随时可能接管或中止，你应配合。",
  "- 仍可能在 Pi Desktop 桌面弹窗等你确认的三件事：浏览器首次授权、受管进程 LAN 绑定、项目信任——这些不会自动放行，需要用户在桌面点击，你无法代为确认。",
];

function extractJsonEntry(prompt) {
  const match = prompt.match(/```json\n([\s\S]*?)\n```/);
  assert.ok(match, "prompt carries a ```json fence");
  return JSON.parse(match[1]);
}

test("buildBootstrapPrompt embeds path, real token, JSON entry and rule bullets per client", () => {
  for (const client of BOOTSTRAP_CLIENTS) {
    const prompt = buildBootstrapPrompt({ port: 9002, token: TOKEN, client });
    assert.ok(prompt.includes(bootstrapConfigPath(client)), `${client}: prompt carries its config path`);
    assert.ok(prompt.includes("http://127.0.0.1:9002/mcp"), `${client}: prompt carries the URL with the given port`);
    assert.ok(prompt.includes(TOKEN), `${client}: prompt embeds the real token`);
    assert.deepEqual(
      extractJsonEntry(prompt),
      { mcpServers: { "pi-desktop": bootstrapConfigEntry(client, 9002, TOKEN) } },
      `${client}: fenced JSON is the mcpServers entry`,
    );
    for (const bullet of RULE_BULLETS) {
      assert.ok(prompt.includes(bullet), `${client}: prompt keeps rule bullet verbatim: ${bullet.slice(0, 24)}…`);
    }
    assert.ok(!prompt.includes("```js\n"), `${client}: no script fence`);
    assert.ok(!prompt.includes("pi-desktop-mcp-bootstrap"), `${client}: no script reference`);
    assert.ok(prompt.split("\n").length <= 35, `${client}: prompt is at most 35 lines`);
  }
});

test("buildBootstrapPrompt structure: target → config → verify → rules", () => {
  const prompt = buildBootstrapPrompt({ port: 9002, token: TOKEN, client: "antigravity" });
  const lines = prompt.split("\n");
  assert.ok(lines[0].startsWith("目标："), "first line is the target/endpoint");
  const configIdx = lines.findIndex((line) => line.startsWith("步骤一 配置："));
  const fenceIdx = lines.findIndex((line) => line === "```json");
  const verifyIdx = lines.findIndex((line) => line.startsWith("步骤二 验证："));
  const rulesIdx = lines.findIndex((line) => line.startsWith("步骤三 使用规则："));
  assert.ok(configIdx > 0 && fenceIdx > configIdx && verifyIdx > fenceIdx && rulesIdx > verifyIdx);
  assert.ok(lines[verifyIdx].includes("pi_capabilities"), "verify step calls pi_capabilities");
});

test("buildBootstrapPrompt falls back to port 8789 for an invalid port", () => {
  for (const bad of [0, -5, Number.NaN]) {
    const prompt = buildBootstrapPrompt({ port: bad, token: TOKEN, client: "generic" });
    assert.ok(prompt.includes(URL_8789), `port ${bad} falls back to 8789`);
  }
});
