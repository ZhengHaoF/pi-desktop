#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AiFeedbackStore } from "../src/agent-host/ai-feedback/store.ts";
import { desktopDataRoot } from "../src/agent-host/desktop-data-root.ts";
import {
  AI_FEEDBACK_CATEGORIES,
  AI_FEEDBACK_STATUSES,
  getAiFeedbackStatus,
  isAiFeedbackCategory,
  isAiFeedbackStatus,
} from "../src/shared/ai-feedback.ts";

const APP_USER_DATA_NAME = "Pi Agent Desktop";
const RECORDS_FILENAME = "ai-feedback-records.json";

const USAGE = `Usage:
  pnpm feedback list [--status open|fixed|wontfix|invalid|all] [--project <name>] [--category <cat>] [--limit <n>] [--json] [--file <path>]
  pnpm feedback show <index|shortId|id> [--json] [--file <path>]
  pnpm feedback reply <index|shortId|id> [--status open|fixed|wontfix|invalid] [--commit <sha>] [--author <name>] (--message <text|-> | --message-file <path>) [--json] [--file <path>]

Notes:
  - Indexes (1, 2, ...) count newest-first across all records. Prefer the 8-char short ID to avoid drift when new feedback arrives.
  - On Windows PowerShell, pass --message - (stdin) or --message-file <path> for multiline replies.
  - Default records path: PI_DESKTOP_USER_DATA / PI_CODING_AGENT_DIR, else Electron userData ("${APP_USER_DATA_NAME}"), falling back to ~/.pi/desktop if present.
`;

export function electronUserDataDir(platform = process.platform, env = process.env, home = homedir()) {
  if (platform === "win32") {
    return path.join(env.APPDATA?.trim() || path.join(home, "AppData", "Roaming"), APP_USER_DATA_NAME);
  }
  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support", APP_USER_DATA_NAME);
  }
  return path.join(env.XDG_CONFIG_HOME?.trim() || path.join(home, ".config"), APP_USER_DATA_NAME);
}

export function resolveDefaultRecordsFile({
  env = process.env,
  platform = process.platform,
  home = homedir(),
  fileExists = existsSync,
} = {}) {
  const explicitUserData = env.PI_DESKTOP_USER_DATA?.trim();
  if (explicitUserData) return path.join(explicitUserData, RECORDS_FILENAME);
  const explicitAgentDir = env.PI_CODING_AGENT_DIR?.trim();
  if (explicitAgentDir) return path.join(explicitAgentDir, "desktop", RECORDS_FILENAME);

  const userDataFile = path.join(electronUserDataDir(platform, env, home), RECORDS_FILENAME);
  if (fileExists(userDataFile)) return userDataFile;
  const fallbackFile = path.join(desktopDataRoot(), RECORDS_FILENAME);
  if (fileExists(fallbackFile)) return fallbackFile;
  return userDataFile;
}

const shortId = (id) => (id.length > 8 ? id.slice(0, 8) : id);

function firstLine(text, maxLength = 120) {
  const line = text.replace(/\r?\n/g, " ").trim().replace(/\s+/g, " ");
  return line.length > maxLength ? `${line.slice(0, maxLength - 1)}…` : line;
}

function formatDate(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toISOString().slice(0, 16).replace("T", " ");
}

function parseArgs(argv) {
  const positionals = [];
  const options = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json" || arg === "--help" || arg === "-h") {
      options.set(arg, true);
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 0) {
        options.set(arg.slice(0, eq), arg.slice(eq + 1));
        continue;
      }
      const next = argv[i + 1];
      if (next === undefined) throw new Error(`Missing value for ${arg}`);
      options.set(arg, next);
      i += 1;
      continue;
    }
    positionals.push(arg);
  }
  return { positionals, options };
}

export function resolveFeedbackSelector(records, selector) {
  const raw = selector.trim();
  if (!raw) throw new Error("Feedback selector is required.");

  if (/^\d{1,5}$/.test(raw)) {
    const index = Number(raw);
    if (!Number.isSafeInteger(index) || index < 1 || index > records.length) {
      throw new Error(`Feedback index ${raw} is out of range (1..${records.length}).`);
    }
    return { record: records[index - 1], index };
  }

  const exactIndex = records.findIndex((record) => record.id === raw);
  if (exactIndex >= 0) return { record: records[exactIndex], index: exactIndex + 1 };

  const matches = records
    .map((record, i) => ({ record, index: i + 1 }))
    .filter(({ record }) => record.id.startsWith(raw));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(`Ambiguous feedback ID prefix "${raw}" (${matches.map((m) => shortId(m.record.id)).join(", ")}).`);
  }
  throw new Error(`Feedback "${raw}" not found.`);
}

function readMessageOption(options, readStdin) {
  const hasMessage = options.has("--message");
  const hasFile = options.has("--message-file");
  if (hasMessage && hasFile) throw new Error("Use either --message or --message-file, not both.");
  if (hasFile) {
    const filePath = String(options.get("--message-file"));
    return readFileSync(filePath, "utf8");
  }
  if (hasMessage) {
    const value = String(options.get("--message"));
    return value === "-" ? readStdin() : value;
  }
  throw new Error("A reply message is required (--message <text|-> or --message-file <path>).");
}

function formatRecordDetail(record, index) {
  const status = getAiFeedbackStatus(record);
  const lines = [
    `#${index} ${record.id} (${shortId(record.id)})`,
    `Status: ${status}`,
    `Category: ${record.category}`,
    `Created: ${formatDate(record.createdAt)} UTC`,
    ...(record.updatedAt ? [`Updated: ${formatDate(record.updatedAt)} UTC`] : []),
    ...(record.projectName ? [`Project: ${record.projectName}`] : []),
    ...(record.sessionId ? [`Session ID: ${record.sessionId}`] : []),
    ...(record.appVersion ? [`App Version: ${record.appVersion}`] : []),
    "",
    record.content,
  ];
  if (record.context) lines.push("", "Context:", record.context);
  const replies = record.replies ?? [];
  if (replies.length > 0) {
    lines.push("", `Replies (${replies.length}):`);
    for (const reply of replies) {
      const meta = [
        formatDate(reply.createdAt) + " UTC",
        reply.author ?? "reply",
        ...(reply.status ? [`status -> ${reply.status}`] : []),
        ...(reply.commit ? [`commit ${reply.commit}`] : []),
      ].join(" · ");
      lines.push(`- ${meta}`);
      lines.push(...reply.message.split(/\r?\n/).map((line) => `  ${line}`));
    }
  }
  return lines.join("\n");
}

export async function runFeedbackCli(
  argv,
  {
    stdout = (text) => process.stdout.write(`${text}\n`),
    stderr = (text) => process.stderr.write(`${text}\n`),
    readStdin = () => readFileSync(0, "utf8"),
    defaultRecordsFile = resolveDefaultRecordsFile(),
  } = {},
) {
  try {
    const { positionals, options } = parseArgs(argv);
    const command = positionals[0];
    if (!command || command === "help" || options.has("--help") || options.has("-h")) {
      stdout(USAGE.trimEnd());
      return 0;
    }

    const recordsFile = options.has("--file") ? path.resolve(String(options.get("--file"))) : defaultRecordsFile;
    const settingsFile = path.join(path.dirname(recordsFile), "ai-feedback-settings.json");
    const store = new AiFeedbackStore(settingsFile, recordsFile);
    const asJson = options.get("--json") === true;

    if (command === "list") {
      const statusFilter = options.has("--status") ? String(options.get("--status")) : "open";
      if (statusFilter !== "all" && !isAiFeedbackStatus(statusFilter)) {
        throw new Error(`Invalid --status "${statusFilter}". Expected all|${AI_FEEDBACK_STATUSES.join("|")}.`);
      }
      const categoryFilter = options.has("--category") ? String(options.get("--category")) : "";
      if (categoryFilter && !isAiFeedbackCategory(categoryFilter)) {
        throw new Error(`Invalid --category "${categoryFilter}". Expected ${AI_FEEDBACK_CATEGORIES.join("|")}.`);
      }
      const projectFilter = options.has("--project") ? String(options.get("--project")).trim() : "";
      const limitRaw = options.has("--limit") ? Number(options.get("--limit")) : undefined;
      if (limitRaw !== undefined && (!Number.isInteger(limitRaw) || limitRaw < 1)) {
        throw new Error(`Invalid --limit "${options.get("--limit")}". Expected a positive integer.`);
      }

      const allRecords = store.list();
      const matched = allRecords
        .map((record, i) => ({ index: i + 1, record, status: getAiFeedbackStatus(record) }))
        .filter(({ status }) => statusFilter === "all" || status === statusFilter)
        .filter(({ record }) => !categoryFilter || record.category === categoryFilter)
        .filter(({ record }) => !projectFilter || record.projectName === projectFilter);
      const shown = limitRaw !== undefined ? matched.slice(0, limitRaw) : matched;

      if (asJson) {
        stdout(
          JSON.stringify(
            {
              file: recordsFile,
              total: allRecords.length,
              matched: matched.length,
              items: shown.map(({ index, record, status }) => ({
                index,
                shortId: shortId(record.id),
                status,
                ...record,
              })),
            },
            null,
            2,
          ),
        );
        return 0;
      }

      if (shown.length === 0) {
        stdout(`No feedback records matched (status=${statusFilter}, total=${allRecords.length}).`);
        return 0;
      }
      stdout(
        `Showing ${shown.length} of ${matched.length} matched feedback record(s) (total=${allRecords.length}, status=${statusFilter}):`,
      );
      for (const { index, record, status } of shown) {
        const replyCount = record.replies?.length ?? 0;
        const header = [
          `#${index}`,
          shortId(record.id),
          `[${status}]`,
          `[${record.category}]`,
          formatDate(record.createdAt),
          ...(record.projectName ? [record.projectName] : []),
          ...(replyCount > 0 ? [`(${replyCount} ${replyCount === 1 ? "reply" : "replies"})`] : []),
        ].join(" ");
        stdout(`${header}\n  ${firstLine(record.content)}`);
      }
      stdout("Tip: pass the 8-char short ID to show/reply to avoid index drift when new feedback arrives.");
      return 0;
    }

    if (command === "show") {
      const selector = positionals[1];
      if (!selector) throw new Error("Usage: pnpm feedback show <index|shortId|id> [--json]");
      const { record, index } = resolveFeedbackSelector(store.list(), selector);
      if (asJson) {
        stdout(
          JSON.stringify(
            { index, shortId: shortId(record.id), status: getAiFeedbackStatus(record), ...record },
            null,
            2,
          ),
        );
        return 0;
      }
      stdout(formatRecordDetail(record, index));
      return 0;
    }

    if (command === "reply") {
      const selector = positionals[1];
      if (!selector) {
        throw new Error(
          "Usage: pnpm feedback reply <index|shortId|id> [--status ...] [--commit <sha>] [--author <name>] (--message <text|-> | --message-file <path>)",
        );
      }
      const status = options.has("--status") ? String(options.get("--status")) : undefined;
      if (status !== undefined && !isAiFeedbackStatus(status)) {
        throw new Error(`Invalid --status "${status}". Expected ${AI_FEEDBACK_STATUSES.join("|")}.`);
      }
      const commit = options.has("--commit") ? String(options.get("--commit")) : undefined;
      const author = options.has("--author") ? String(options.get("--author")) : undefined;
      const message = readMessageOption(options, readStdin);

      const { record, index } = resolveFeedbackSelector(store.list(), selector);
      const updated = await store.reply(record.id, {
        message,
        ...(status !== undefined ? { status } : {}),
        ...(commit !== undefined ? { commit } : {}),
        ...(author !== undefined ? { author } : {}),
      });
      if (!updated) throw new Error(`Feedback "${record.id}" disappeared before reply could be saved.`);
      if (asJson) {
        stdout(
          JSON.stringify(
            { index, shortId: shortId(updated.id), status: getAiFeedbackStatus(updated), ...updated },
            null,
            2,
          ),
        );
        return 0;
      }
      stdout(
        `Replied to #${index} ${shortId(updated.id)} (status=${getAiFeedbackStatus(updated)}, replies=${updated.replies?.length ?? 0}).`,
      );
      return 0;
    }

    throw new Error(`Unknown command "${command}". Run "pnpm feedback help" for usage.`);
  } catch (error) {
    stderr(`Error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const exitCode = await runFeedbackCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
