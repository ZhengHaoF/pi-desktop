const ALLOWED_EXTERNAL_PROTOCOLS = new Set([
  "mailto:",
  "tel:",
  "weixin:",
  "dingtalk:",
  "msteams:",
  "slack:",
  "zoommtg:",
]);

/**
 * Only these schemes may leave the managed Browser, and every launch still
 * goes through a local confirmation. `file:`, `javascript:`, `data:` and
 * arbitrary custom schemes stay blocked.
 */
export function externalProtocolOf(value: string): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > 8_192 || /[\0\r\n]/.test(value)) {
    return undefined;
  }
  try {
    return new URL(value).protocol.toLowerCase();
  } catch {
    return undefined;
  }
}

export function isAllowedExternalProtocolUrl(value: string): boolean {
  const protocol = externalProtocolOf(value);
  return protocol !== undefined && ALLOWED_EXTERNAL_PROTOCOLS.has(protocol);
}

export const BROWSER_EXTERNAL_PROTOCOLS = [...ALLOWED_EXTERNAL_PROTOCOLS];
