/**
 * Direct-config prompt for external-agent (MCP) clients.
 *
 * `buildBootstrapPrompt` embeds the finished `mcpServers["pi-desktop"]`
 * entry (loopback URL + real bearer token) and the target client's config
 * file path in a concise Chinese prompt; the target agent writes that entry
 * into its own config file itself. No script is involved. The token is
 * loopback-only and low-risk — the user chooses to embed it by copying the
 * prompt. Pure strings only — safe to import from both host and renderer.
 */
export const BOOTSTRAP_CLIENTS = ["antigravity", "gemini-cli", "generic"] as const;

export type BootstrapClient = (typeof BOOTSTRAP_CLIENTS)[number];

export const DEFAULT_BOOTSTRAP_CLIENT: BootstrapClient = "antigravity";

const DEFAULT_PORT = 8789;

function normalizePort(port: number): number {
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : DEFAULT_PORT;
}

/**
 * The `mcpServers["pi-desktop"]` entry for a client, pointing at the
 * loopback MCP endpoint on the given port with the bearer token header.
 */
export function bootstrapConfigEntry(client: BootstrapClient, port: number, token: string): Record<string, unknown> {
  const url = `http://127.0.0.1:${normalizePort(port)}/mcp`;
  const headers = { Authorization: `Bearer ${token}` };
  if (client === "antigravity") return { serverUrl: url, headers, timeoutSeconds: -1 };
  if (client === "gemini-cli") return { httpUrl: url, headers, timeout: 600000 };
  return { url, headers };
}

/** The MCP config file the target agent should write the entry into. */
export function bootstrapConfigPath(client: BootstrapClient): string {
  if (client === "antigravity") return "%USERPROFILE%\\.gemini\\config\\mcp_config.json";
  if (client === "gemini-cli") return "~/.gemini/settings.json";
  return "该客户端的 MCP 配置文件（例如 ~/.claude.json 或 ~/.cursor/mcp.json）";
}

export interface BootstrapPromptInput {
  port: number;
  token: string;
  client: BootstrapClient;
}

/**
 * Chinese direct-config prompt (technical terms stay in English) for the
 * user to paste into an external agent: target endpoint → write the embedded
 * JSON entry into the client's config file → restart and verify with
 * `pi_capabilities` → usage rules.
 */
export function buildBootstrapPrompt(input: BootstrapPromptInput): string {
  const port = normalizePort(input.port);
  const url = `http://127.0.0.1:${port}/mcp`;
  const entryJson = JSON.stringify(
    { mcpServers: { "pi-desktop": bootstrapConfigEntry(input.client, port, input.token) } },
    null,
    2,
  );
  return [
    "目标：把本机 Pi Agent Desktop 接成你的 MCP server（endpoint：`" + url + "`），并按下面的规则使用它。",
    "",
    "步骤一 配置：",
    `打开/创建该客户端的配置文件 \`${bootstrapConfigPath(input.client)}\`，在 \`mcpServers\` 下加入下面这个条目，保留其他条目，写完保存：`,
    "",
    "```json",
    entryJson,
    "```",
    "",
    "步骤二 验证：重启/重载客户端让配置生效，然后调用 `pi_capabilities`，确认能看到 Pi Desktop 的工具列表。",
    "",
    "步骤三 使用规则：",
    "- 开始任何操作前先 `pi_capabilities` 了解可用工具与边界。",
    "- 委派任务：`pi_delegate_start` → `pi_delegate_wait`；遇到 `needs_input` 时用 `pi_delegate_resume({taskId, answer})` 回答；`rework`（返工）最多 2 轮。",
    "- 直接控制会话：`pi_session_create` → `pi_agent_prompt` → `pi_wait`。",
    "- 返回结果是 ≤10 KiB 的摘要 + 指针，需要细节时用 `pi_tools`/`pi_call` 分页读取。",
    "- 并发委派最多 4 个，不要超过。",
    "- 凭据/配对/设置写入/安装/跨主机的请求会被拒绝，这是设计如此，不要重试、不要绕过。",
    "- Pi Desktop 侧栏里 `[agent]` 前缀的会话就是你的任务，用户随时可能接管或中止，你应配合。",
    "- 仍可能在 Pi Desktop 桌面弹窗等你确认的三件事：浏览器首次授权、受管进程 LAN 绑定、项目信任——这些不会自动放行，需要用户在桌面点击，你无法代为确认。",
  ].join("\n");
}
