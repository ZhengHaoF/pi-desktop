/**
 * Zero-dependency SMTP mailer for the official account service.
 *
 * Only Node built-ins (`node:net`, `node:tls`, `node:crypto`) are used:
 * - implicit TLS from the first byte (QQ Mail: smtp.qq.com:465);
 * - STARTTLS upgrade on port 587 (and any server advertising STARTTLS);
 * - EHLO / AUTH LOGIN / MAIL FROM / RCPT TO / DATA / QUIT;
 * - dot-stuffing, RFC 2047 UTF-8 headers, base64 transfer encoding;
 * - an injectable `MailTransport` so unit tests never open a socket.
 *
 * Credentials come from the environment (`SMTP_USER` / `SMTP_PASS`) only.
 */
import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls, type TLSSocket } from "node:tls";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { DEFAULT_SMTP_MAX_PER_DAY, DEFAULT_SMTP_MAX_PER_HOUR, type SmtpConfig } from "./config.ts";

export interface MailMessage {
  to: string;
  subject: string;
  /** Plain-text body (always present). */
  text: string;
  /** Optional HTML alternative. */
  html?: string;
}

export interface MailEnvelope {
  from: string;
  fromName?: string;
}

/** The single seam tests replace: given a message, deliver it somehow. */
export type MailTransport = (message: MailMessage, envelope: MailEnvelope) => Promise<void>;

export interface MailerOptions {
  /** SMTP settings; ignored when a `transport` is injected. */
  smtp?: SmtpConfig;
  /** Override the delivery mechanism (unit tests, previews, logging). */
  transport?: MailTransport;
  /** Socket command timeout. */
  timeoutMs?: number;
  /** EHLO argument. */
  heloName?: string;
  /** Public base URL for links inside templates. */
  publicBaseUrl?: string;
  /**
   * Global outbound quota (SMTP_MAX_PER_HOUR / SMTP_MAX_PER_DAY): counts every
   * successful send across all accounts in a rolling window.
   */
  maxPerHour?: number;
  maxPerDay?: number;
  /** Injectable clock (tests). */
  now?: () => number;
  /** Best-effort diagnostics hook (never receives bodies or credentials). */
  onEvent?: (event: string, detail: Record<string, unknown>) => void;
}

export class MailerUnavailableError extends Error {
  readonly code = "mailer_unavailable";
  constructor(message = "mailer is not configured") {
    super(message);
    this.name = "MailerUnavailableError";
  }
}

/**
 * The relay-wide rolling SMTP quota was hit. Callers surface this as a
 * transient failure (register is rolled back, resends are skipped).
 */
export class SmtpQuotaExceededError extends Error {
  readonly code = "smtp_quota_exceeded";
  constructor(message: string) {
    super(message);
    this.name = "SmtpQuotaExceededError";
  }
}

export interface MailerStats {
  sentLastHour: number;
  sentLastDay: number;
  failedTotal: number;
  maxPerHour: number;
  maxPerDay: number;
}

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

export interface MailContent {
  subject: string;
  text: string;
  html: string;
}

// --------------------------------------------------------------- templates --

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function htmlDocument(title: string, bodyHtml: string): string {
  return [
    '<!doctype html><html><head><meta charset="utf-8">',
    `<title>${escapeHtml(title)}</title></head>`,
    "<body style=\"margin:0;padding:24px;background:#f5f5f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;\">",
    '<div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:12px;padding:28px;color:#1d1d1f;line-height:1.6;">',
    bodyHtml,
    '<hr style="border:none;border-top:1px solid #e5e5ea;margin:24px 0">',
    '<p style="font-size:12px;color:#86868b;margin:0">Pi Desktop 官方账号服务 · 此邮件由系统自动发送，请勿直接回复。</p>',
    "</div></body></html>",
  ].join("");
}

function buttonHtml(label: string, href: string): string {
  return `<p style="margin:24px 0"><a href="${escapeHtml(href)}" style="display:inline-block;background:#0a84ff;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:600;">${escapeHtml(label)}</a></p>`;
}

export function buildVerificationEmail(input: { publicBaseUrl: string; token: string; email?: string }): MailContent {
  const link = `${input.publicBaseUrl.replace(/\/+$/, "")}/verify-email?token=${encodeURIComponent(input.token)}`;
  const subject = "验证你的 Pi Desktop 账号 / Verify your Pi Desktop account";
  const text = [
    input.email ? `验证邮箱：${input.email}` : "验证邮箱",
    "",
    "感谢注册 Pi Desktop 官方账号。请点击下面的链接完成邮箱验证（24 小时内有效）：",
    link,
    "",
    "也可以把下面的验证码粘贴到 Pi Desktop / Android 客户端：",
    input.token,
    "",
    "如果这不是你本人的操作，请忽略这封邮件。",
    "",
    "Thanks for signing up. Open the link above (valid for 24 hours) to verify your email address.",
  ].join("\n");
  const html = htmlDocument(
    subject,
    [
      '<h2 style="margin:0 0 12px;font-size:20px">验证你的邮箱</h2>',
      "<p>感谢注册 Pi Desktop 官方账号。点击下面的按钮完成邮箱验证（24 小时内有效）。</p>",
      buttonHtml("验证邮箱", link),
      "<p>或把下面的验证码粘贴到客户端：</p>",
      `<p style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;background:#f5f5f7;border-radius:8px;padding:12px;word-break:break-all">${escapeHtml(input.token)}</p>`,
      '<p style="font-size:13px;color:#86868b">如果这不是你本人的操作，请忽略这封邮件。</p>',
    ].join(""),
  );
  return { subject, text, html };
}

export function buildPasswordResetEmail(input: { publicBaseUrl: string; token: string; email?: string }): MailContent {
  const link = `${input.publicBaseUrl.replace(/\/+$/, "")}/reset-password?token=${encodeURIComponent(input.token)}`;
  const subject = "重置你的 Pi Desktop 账号密码 / Reset your password";
  const text = [
    input.email ? `账号邮箱：${input.email}` : "账号邮箱",
    "",
    "我们收到了重置密码的请求。请在 24 小时内使用下面的验证码完成重置：",
    input.token,
    "",
    "或在客户端打开：",
    link,
    "",
    "重置成功后，该账号下所有设备与登录会话都会下线，需要用新密码重新登录。",
    "如果这不是你本人的操作，请忽略这封邮件，你的密码不会被修改。",
  ].join("\n");
  const html = htmlDocument(
    subject,
    [
      '<h2 style="margin:0 0 12px;font-size:20px">重置密码</h2>',
      "<p>我们收到了重置密码的请求。请在 24 小时内使用下面的验证码完成重置。</p>",
      `<p style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;background:#f5f5f7;border-radius:8px;padding:12px;word-break:break-all">${escapeHtml(input.token)}</p>`,
      buttonHtml("打开重置页面", link),
      '<p style="font-size:13px;color:#86868b">重置成功后所有设备与会话都会下线。如果这不是你本人的操作，请忽略这封邮件。</p>',
    ].join(""),
  );
  return { subject, text, html };
}

export function buildNewDeviceAlertEmail(input: {
  publicBaseUrl: string;
  deviceId: string;
  role: "host" | "device";
  label?: string;
  at?: number;
}): MailContent {
  const roleLabel = input.role === "host" ? "电脑（host）" : "设备（device）";
  const when = new Date(input.at ?? Date.now()).toISOString();
  const subject = "Pi Desktop 新设备登录提醒 / New device sign-in";
  const text = [
    "你的 Pi Desktop 官方账号刚刚在一台新设备上登录：",
    `设备 ID：${input.deviceId}`,
    `类型：${roleLabel}`,
    ...(input.label ? [`名称：${input.label}`] : []),
    `时间（UTC）：${when}`,
    "",
    "如果这是你本人的操作，可以忽略这封邮件。",
    "如果不是，请立即重置密码（会强制所有设备下线）：",
    `${input.publicBaseUrl.replace(/\/+$/, "")}/reset-password`,
  ].join("\n");
  const html = htmlDocument(
    subject,
    [
      '<h2 style="margin:0 0 12px;font-size:20px">新设备登录提醒</h2>',
      "<p>你的 Pi Desktop 官方账号刚刚在一台新设备上登录：</p>",
      '<table style="border-collapse:collapse;font-size:14px">',
      `<tr><td style="padding:4px 12px 4px 0;color:#86868b">设备 ID</td><td style="font-family:ui-monospace,Menlo,monospace">${escapeHtml(input.deviceId)}</td></tr>`,
      `<tr><td style="padding:4px 12px 4px 0;color:#86868b">类型</td><td>${escapeHtml(roleLabel)}</td></tr>`,
      ...(input.label
        ? [`<tr><td style="padding:4px 12px 4px 0;color:#86868b">名称</td><td>${escapeHtml(input.label)}</td></tr>`]
        : []),
      `<tr><td style="padding:4px 12px 4px 0;color:#86868b">时间</td><td>${escapeHtml(when)}</td></tr>`,
      "</table>",
      buttonHtml("重置密码", `${input.publicBaseUrl.replace(/\/+$/, "")}/reset-password`),
      '<p style="font-size:13px;color:#86868b">如果这不是你本人的操作，请立即重置密码，所有设备会被强制下线。</p>',
    ].join(""),
  );
  return { subject, text, html };
}

// ------------------------------------------------------------ SMTP client --

interface SmtpReply {
  code: number;
  lines: string[];
}

class SmtpError extends Error {
  readonly code: string;
  readonly replyCode?: number;
  constructor(code: string, message: string, replyCode?: number) {
    super(message);
    this.name = "SmtpError";
    this.code = code;
    if (replyCode !== undefined) this.replyCode = replyCode;
  }
}

/** One SMTP conversation: line-based replies, optional TLS upgrade. */
class SmtpSession {
  private socket: Socket | TLSSocket;
  private buffer = "";
  private lines: string[] = [];
  /** Replies that landed before a reader asked for them (greeting race). */
  private readonly replies: SmtpReply[] = [];
  private pending?: { resolve: (reply: SmtpReply) => void; reject: (error: Error) => void };
  private finished = false;
  private readonly timeoutMs: number;

  constructor(socket: Socket | TLSSocket, timeoutMs: number) {
    this.socket = socket;
    this.timeoutMs = timeoutMs;
    this.bind();
  }

  private bind(): void {
    this.socket.on("data", this.onData);
    this.socket.on("error", this.onError);
    this.socket.on("close", this.onClose);
    this.socket.setTimeout(this.timeoutMs);
    this.socket.on("timeout", this.onTimeout);
  }

  private onData = (chunk: Buffer): void => {
    this.buffer += chunk.toString("utf8");
    let index = this.buffer.indexOf("\r\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 2);
      this.lines.push(line);
      // A reply ends on a line whose 4th character is a space (or that is
      // exactly 3 digits). "250-" keeps the reply open.
      const code = Number(line.slice(0, 3));
      const separator = line.length > 3 ? line[3] : " ";
      if (Number.isInteger(code) && (separator === " " || line.length === 3)) {
        const reply: SmtpReply = { code, lines: this.lines };
        this.lines = [];
        const waiter = this.pending;
        this.pending = undefined;
        // A server may greet us before read() is called: queue, never drop.
        if (waiter) waiter.resolve(reply);
        else this.replies.push(reply);
        return;
      }
      index = this.buffer.indexOf("\r\n");
    }
  };

  private onError = (error: Error): void => this.fail(error);
  private onClose = (): void => this.fail(new SmtpError("smtp_closed", "smtp connection closed"));
  private onTimeout = (): void => this.fail(new SmtpError("smtp_timeout", "smtp command timed out"));

  private fail(error: Error): void {
    const waiter = this.pending;
    this.pending = undefined;
    if (waiter) waiter.reject(error);
  }

  /** Wait for the server greeting. */
  read(): Promise<SmtpReply> {
    const ready = this.replies.shift();
    if (ready) return Promise.resolve(ready);
    if (this.finished) return Promise.reject(new SmtpError("smtp_closed", "smtp session finished"));
    return new Promise<SmtpReply>((resolve, reject) => {
      this.pending = { resolve, reject };
    });
  }

  async command(line: string, expected: number[]): Promise<SmtpReply> {
    this.socket.write(`${line}\r\n`);
    const reply = await this.read();
    if (!expected.includes(reply.code)) {
      throw new SmtpError(
        "smtp_rejected",
        `${line.split(" ")[0]} rejected: ${reply.code} ${reply.lines.join(" | ")}`,
        reply.code,
      );
    }
    return reply;
  }

  /** Capability words from the last EHLO reply. */
  static capabilities(reply: SmtpReply): string {
    return reply.lines.map((line) => line.slice(4).trim().toUpperCase()).join(" ");
  }

  async sendData(payload: string): Promise<SmtpReply> {
    this.socket.write(`${dotStuff(payload)}\r\n.\r\n`);
    const reply = await this.read();
    if (reply.code !== 250) {
      throw new SmtpError("smtp_rejected", `DATA rejected: ${reply.code} ${reply.lines.join(" | ")}`, reply.code);
    }
    return reply;
  }

  async startTls(servername: string): Promise<void> {
    const raw = this.socket;
    raw.removeListener("data", this.onData);
    raw.removeListener("error", this.onError);
    raw.removeListener("close", this.onClose);
    raw.removeListener("timeout", this.onTimeout);
    this.buffer = "";
    this.lines = [];
    this.replies.length = 0;
    await new Promise<void>((resolve, reject) => {
      const secure = connectTls({ socket: raw, servername });
      const onError = (error: Error): void => reject(error);
      secure.once("error", onError);
      secure.once("secureConnect", () => {
        secure.removeListener("error", onError);
        this.socket = secure;
        this.bind();
        resolve();
      });
    });
  }

  close(): void {
    if (this.finished) return;
    this.finished = true;
    this.socket.destroy();
  }
}

// -------------------------------------------------------------- MIME build --

/** RFC 5321 §4.5.2 dot-stuffing: a body line starting with `.` gets one more. */
export function dotStuff(payload: string): string {
  return payload
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => (line.startsWith(".") ? `.${line}` : line))
    .join("\r\n");
}

function wrapBase64(value: Buffer): string {
  const encoded = value.toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < encoded.length; i += 76) lines.push(encoded.slice(i, i + 76));
  return lines.join("\r\n");
}

/** RFC 2047 encoded word(s) for non-ASCII header values. */
function encodeHeaderValue(value: string): string {
  const cleaned = value.replace(/[\r\n]+/g, " ").trim();
  if (/^[\x20-\x7E]*$/.test(cleaned)) return cleaned;
  const words: string[] = [];
  // Keep every encoded word short enough to fold safely.
  for (let i = 0; i < cleaned.length; i += 30) {
    words.push(`=?UTF-8?B?${Buffer.from(cleaned.slice(i, i + 30), "utf8").toString("base64")}?=`);
  }
  return words.join("\r\n ");
}

export function buildMimeMessage(message: MailMessage, envelope: MailEnvelope): string {
  const boundary = `pi-${randomUUID()}`;
  const headers = [
    `Date: ${new Date().toUTCString()}`,
    `From: ${envelope.fromName ? `${encodeHeaderValue(envelope.fromName)} ` : ""}<${envelope.from}>`,
    `To: <${message.to}>`,
    `Subject: ${encodeHeaderValue(message.subject)}`,
    `Message-ID: <${randomUUID()}@pi-desktop>`,
    "MIME-Version: 1.0",
  ];
  if (message.html) {
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    const body = [
      "",
      `--${boundary}`,
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: base64",
      "",
      wrapBase64(Buffer.from(message.text, "utf8")),
      `--${boundary}`,
      "Content-Type: text/html; charset=utf-8",
      "Content-Transfer-Encoding: base64",
      "",
      wrapBase64(Buffer.from(message.html, "utf8")),
      `--${boundary}--`,
      "",
    ].join("\r\n");
    return `${headers.join("\r\n")}\r\n${body}`;
  }
  headers.push("Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64");
  return `${headers.join("\r\n")}\r\n\r\n${wrapBase64(Buffer.from(message.text, "utf8"))}`;
}

// ------------------------------------------------------------------- mailer --

export class Mailer {
  private readonly options: MailerOptions;
  private readonly transport?: MailTransport;
  private readonly now: () => number;
  /** Timestamps of successful sends in the last 24h (oldest first). */
  private readonly sentAt: number[] = [];
  private failedTotal = 0;

  constructor(options: MailerOptions = {}) {
    this.options = options;
    this.transport = options.transport ?? (options.smtp ? createSmtpTransport(options) : undefined);
    this.now = options.now ?? (() => Date.now());
  }

  /** True when emails can actually be delivered. */
  get enabled(): boolean {
    return this.transport !== undefined;
  }

  get publicBaseUrl(): string {
    return this.options.publicBaseUrl ?? "http://localhost:8788";
  }

  get maxPerHour(): number {
    return this.options.maxPerHour ?? DEFAULT_SMTP_MAX_PER_HOUR;
  }

  get maxPerDay(): number {
    return this.options.maxPerDay ?? DEFAULT_SMTP_MAX_PER_DAY;
  }

  /** Rolling-window counters for `/v1/admin/overview`. */
  stats(): MailerStats {
    this.pruneSends();
    const hourCutoff = this.now() - HOUR_MS;
    return {
      sentLastHour: this.sentAt.filter((ts) => ts > hourCutoff).length,
      sentLastDay: this.sentAt.length,
      failedTotal: this.failedTotal,
      maxPerHour: this.maxPerHour,
      maxPerDay: this.maxPerDay,
    };
  }

  /** Drop successes that fell out of the 24h window. */
  private pruneSends(): void {
    const cutoff = this.now() - DAY_MS;
    let drop = 0;
    while (drop < this.sentAt.length && (this.sentAt[drop] ?? 0) <= cutoff) drop += 1;
    if (drop > 0) this.sentAt.splice(0, drop);
  }

  /** Throws before any socket work when the global quota is exhausted. */
  private assertQuota(): void {
    const stats = this.stats();
    if (stats.sentLastHour >= stats.maxPerHour) {
      throw new SmtpQuotaExceededError(
        `SMTP quota exceeded: ${stats.sentLastHour}/${stats.maxPerHour} emails sent in the last hour`,
      );
    }
    if (stats.sentLastDay >= stats.maxPerDay) {
      throw new SmtpQuotaExceededError(
        `SMTP quota exceeded: ${stats.sentLastDay}/${stats.maxPerDay} emails sent in the last 24h`,
      );
    }
  }

  async sendMail(message: MailMessage): Promise<void> {
    if (!this.transport) throw new MailerUnavailableError();
    this.assertQuota();
    const smtp = this.options.smtp;
    const parsed = parseFromAddress(smtp?.from ?? "no-reply@localhost");
    try {
      await this.transport(message, { from: parsed.from, fromName: parsed.fromName ?? "Pi Desktop" });
    } catch (error) {
      this.failedTotal += 1;
      this.options.onEvent?.("mail.failed", {
        kind: message.subject,
        to: maskEmail(message.to),
        message: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    this.sentAt.push(this.now());
    this.options.onEvent?.("mail.sent", { kind: message.subject, to: maskEmail(message.to) });
  }

  async sendVerificationEmail(to: string, input: { token: string }): Promise<void> {
    const content = buildVerificationEmail({ publicBaseUrl: this.publicBaseUrl, token: input.token, email: to });
    await this.sendMail({ to, ...content });
  }

  async sendPasswordResetEmail(to: string, input: { token: string }): Promise<void> {
    const content = buildPasswordResetEmail({ publicBaseUrl: this.publicBaseUrl, token: input.token, email: to });
    await this.sendMail({ to, ...content });
  }

  async sendNewDeviceAlertEmail(
    to: string,
    input: { deviceId: string; role: "host" | "device"; label?: string; at?: number },
  ): Promise<void> {
    const content = buildNewDeviceAlertEmail({ publicBaseUrl: this.publicBaseUrl, ...input });
    await this.sendMail({ to, ...content });
  }
}

/**
 * Split `"Display Name <user@example.com>"` into a bare RFC 5321 envelope
 * address and optional display name so `MAIL FROM:<addr>` never emits nested
 * angle brackets (strict SMTP servers like QQ Mail reject them).
 */
export function parseFromAddress(raw: string): { from: string; fromName?: string } {
  const cleaned = raw.replace(/[\r\n]+/g, " ").trim();
  const match = cleaned.match(/^(.*?)<([^<>]+)>$/);
  if (match && match[2]) {
    const name = (match[1] ?? "")
      .trim()
      .replace(/^"(.*)"$/, "$1")
      .trim();
    const address = match[2].trim();
    return name ? { from: address, fromName: name } : { from: address };
  }
  return { from: cleaned };
}

/** `u***@example.com` — diagnostics never carry a full address. */
function maskEmail(email: string): string {
  const at = email.indexOf("@");
  if (at <= 0) return "***";
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

export function createSmtpTransport(options: MailerOptions): MailTransport {
  const smtp = options.smtp;
  if (!smtp) throw new MailerUnavailableError("SMTP is not configured");
  const timeoutMs = options.timeoutMs ?? 20_000;
  const heloName = options.heloName ?? hostname() ?? "localhost";
  const event = options.onEvent ?? (() => {});
  return async (message, envelope) => {
    const socket = smtp.secure
      ? connectTls({ host: smtp.host, port: smtp.port, servername: smtp.host })
      : connectTcp({ host: smtp.host, port: smtp.port });
    const session = new SmtpSession(socket, timeoutMs);
    try {
      const greeting = await session.read();
      if (greeting.code !== 220) {
        throw new SmtpError(
          "smtp_greeting",
          `SMTP greeting ${greeting.code}: ${greeting.lines.join(" | ")}`,
          greeting.code,
        );
      }
      let ehlo = await session.command(`EHLO ${heloName}`, [250]);
      if (!smtp.secure) {
        if (!/STARTTLS/i.test(SmtpSession.capabilities(ehlo))) {
          throw new SmtpError("smtp_no_starttls", "SMTP server does not advertise STARTTLS");
        }
        await session.command("STARTTLS", [220]);
        await session.startTls(smtp.host);
        ehlo = await session.command(`EHLO ${heloName}`, [250]);
      }
      if (smtp.user && smtp.pass) {
        const mechanisms = SmtpSession.capabilities(ehlo);
        if (!mechanisms.includes("AUTH")) {
          throw new SmtpError("smtp_no_auth", "SMTP server does not advertise AUTH");
        }
        await session.command("AUTH LOGIN", [334]);
        await session.command(Buffer.from(smtp.user, "utf8").toString("base64"), [334]);
        await session.command(Buffer.from(smtp.pass, "utf8").toString("base64"), [235]);
      }
      const envelopeFrom = parseFromAddress(envelope.from).from;
      await session.command(`MAIL FROM:<${envelopeFrom}>`, [250]);
      await session.command(`RCPT TO:<${message.to.replace(/[\r\n]/g, "")}>`, [250, 251]);
      await session.command("DATA", [354]);
      await session.sendData(buildMimeMessage(message, envelope));
      await session.command("QUIT", [221, 250]).catch(() => undefined);
      event("mail.transport.ok", { host: smtp.host, port: smtp.port, secure: smtp.secure });
    } finally {
      session.close();
    }
  };
}
