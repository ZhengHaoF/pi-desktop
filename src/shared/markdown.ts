import type { Options as ReactMarkdownOptions } from "react-markdown";
import type rehypeKatex from "rehype-katex";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { remarkTex } from "./remark-tex.ts";
import { fileUrlToLocalPath, localFilePathToUrl } from "./file-url.ts";

export const markdownSanitizeSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    code: [["className", /^language-./, "math-inline", "math-display"]],
  },
  protocols: {
    ...defaultSchema.protocols,
    href: [...(defaultSchema.protocols?.href ?? []), "file"],
    // Markdown images point at local files too; sanitize runs before the URL
    // transform, so a missing protocol here silently deletes the img src.
    src: [...(defaultSchema.protocols?.src ?? []), "file"],
  },
  strip: [...(defaultSchema.strip || []), "iframe", "object", "style", "form"],
};

type MarkdownNode = {
  type: string;
  value?: string;
  url?: string;
  lang?: string;
  children?: MarkdownNode[];
};

export type MarkdownFeatures = { math: boolean };

// Inspect the parsed tree so code examples and escaped dollars do not load
// optional renderers. This runs as part of the existing remark pass.
export function collectMarkdownFeatures(node: MarkdownNode, features: MarkdownFeatures): void {
  if (node.type === "math" || node.type === "inlineMath" || (node.type === "code" && node.lang === "math")) {
    features.math = true;
  }
  for (const child of node.children ?? []) collectMarkdownFeatures(child, features);
}

const ABSOLUTE_PATH_PREFIX = String.raw`(?:file:\/\/|[A-Za-z]:[\\/]|\\\\|\/)`;
const PATH_LIST_SEPARATOR = String.raw`(?:\s+(?:and|or)\s+|\s*[和与及或]\s*)(?=${ABSOLUTE_PATH_PREFIX})`;
const PATH_SEGMENT_CHAR = String.raw`[^\t\n\\/:*?"<>|,;]`;
const PATH_SEGMENT = String.raw`(?:(?!${PATH_LIST_SEPARATOR})${PATH_SEGMENT_CHAR})+`;
const FILE_NAME_SEGMENT = String.raw`(?:(?!${PATH_LIST_SEPARATOR})${PATH_SEGMENT_CHAR})+?\.[A-Za-z0-9]+`;
const NO_SPACE_PATH_SEGMENT = String.raw`[^\s\t\n\\/:*?"<>|,;]+`;
const BARE_LOCAL_PATH_RE = new RegExp(
  "(?<![\\w:/])(" +
    "file:\\/\\/[^\\s<>\"']+" +
    `|[A-Za-z]:[\\\\/](?:${PATH_SEGMENT}[\\\\/])*${FILE_NAME_SEGMENT}(?::\\d+(?::\\d+)?)?(?![A-Za-z0-9./\\\\])` +
    `|\\\\\\\\(?:${PATH_SEGMENT}[\\\\/])+${FILE_NAME_SEGMENT}(?::\\d+(?::\\d+)?)?(?![A-Za-z0-9./\\\\])` +
    `|\\/(?:${PATH_SEGMENT}\\/)*${FILE_NAME_SEGMENT}(?::\\d+(?::\\d+)?)?(?![A-Za-z0-9./\\\\])` +
    `|\\/(?:${NO_SPACE_PATH_SEGMENT}\\/)+${NO_SPACE_PATH_SEGMENT}(?![\\/])` +
    ")",
  "gu",
);

const SKIPPED_MARKDOWN_NODE_TYPES = new Set(["link", "image", "code", "inlineCode", "html", "math", "inlineMath"]);

function splitLineSuffix(value: string): { path: string; suffix: string } {
  const match = /(:\d+(?::\d+)?)$/.exec(value);
  return match ? { path: value.slice(0, -match[1].length), suffix: match[1] } : { path: value, suffix: "" };
}

function trimSentencePunctuation(value: string): { value: string; trailing: string } {
  const cleaned = value.replace(/[.,;:!?)\]}]+$/, "");
  return { value: cleaned, trailing: value.slice(cleaned.length) };
}

const PREVIOUS_WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const LEADING_BOUNDARY_CHARS = new Set(["(", "[", "{", "<", '"', "'", "`", "“", "‘", "«", "‹"]);
const CLOSING_PUNCTUATION = ")]}\uff09\u3011\u300d\u300f\u300b\u3009";

function hasFinalFileExtension(segment: string): boolean {
  const dot = segment.lastIndexOf(".");
  return dot > 0 && dot < segment.length - 1;
}

function isLeadingBoundary(previous: string | undefined): boolean {
  return previous === undefined || /\s/.test(previous) || LEADING_BOUNDARY_CHARS.has(previous);
}

function isCapitalizedLabelSegment(segment: string): boolean {
  return /^\p{Lu}[\p{L}]*$/u.test(segment);
}

/**
 * Reject slash-separated prose fragments that the bare-path regex matched
 * but that are not plausible file paths. The extension-less absolute-path
 * alternative is the main source of false positives: enumerations glued to
 * preceding prose (e.g. `…）/JS/渠道会话/…` or `规则/Snippets/Diagnostics/Reset`)
 * match it even though no path was meant. Such fragments are rejected when
 * they contain Chinese enumeration/sentence punctuation, when glued to a
 * preceding word/CJK/closing-punctuation character without whitespace, or
 * when every segment is a capitalized label with no file extension. Drive,
 * UNC, and `file://` candidates carry their own path prefix and keep the
 * previous behaviour.
 */
function isPlausibleBareLocalPath(label: string, previous: string | undefined): boolean {
  const { path } = splitLineSuffix(label);
  if (!path.startsWith("/") || path.startsWith("//")) return true;
  if (/[、，。；：？！]/.test(path)) return false;
  const segments = path.split("/").filter(Boolean);
  const lastSegment = segments[segments.length - 1] ?? "";
  if (!hasFinalFileExtension(lastSegment)) {
    if (!isLeadingBoundary(previous)) return false;
    if (segments.length >= 2 && segments.every(isCapitalizedLabelSegment)) return false;
    return true;
  }
  return !(previous !== undefined && (PREVIOUS_WORD_CHAR_RE.test(previous) || CLOSING_PUNCTUATION.includes(previous)));
}

function localPathLinkTarget(value: string): string | null {
  const { path, suffix } = splitLineSuffix(value);
  if (/^file:\/\//i.test(path)) {
    const decoded = fileUrlToLocalPath(path);
    const canonical = decoded ? localFilePathToUrl(decoded) : null;
    return canonical ? `${canonical}${suffix}` : null;
  }
  return localFilePathToUrl(path.replace(/\\/g, "/"))?.concat(suffix) ?? null;
}

export function linkifyLocalFileText(value: string): MarkdownNode[] {
  const nodes: MarkdownNode[] = [];
  let cursor = 0;
  for (const match of value.matchAll(BARE_LOCAL_PATH_RE)) {
    const index = match.index ?? 0;
    if (index > cursor) nodes.push({ type: "text", value: value.slice(cursor, index) });
    const raw = match[0];
    const { value: label, trailing } = trimSentencePunctuation(raw);
    const previous = index > 0 ? value[index - 1] : undefined;
    const target = isPlausibleBareLocalPath(label, previous) ? localPathLinkTarget(label) : null;
    if (target) {
      nodes.push({ type: "link", url: target, children: [{ type: "text", value: label }] });
      if (trailing) nodes.push({ type: "text", value: trailing });
    } else {
      nodes.push({ type: "text", value: raw });
    }
    cursor = index + raw.length;
  }
  if (cursor < value.length) nodes.push({ type: "text", value: value.slice(cursor) });
  return nodes.length > 0 ? nodes : [{ type: "text", value }];
}

function transformLocalFileTextNodes(node: MarkdownNode, skipped = false): void {
  const skipChildren = skipped || SKIPPED_MARKDOWN_NODE_TYPES.has(node.type);
  if (skipChildren || !node.children) return;
  const nextChildren: MarkdownNode[] = [];
  for (const child of node.children) {
    if (child.type === "text" && typeof child.value === "string") {
      nextChildren.push(...linkifyLocalFileText(child.value));
    } else {
      transformLocalFileTextNodes(child, false);
      nextChildren.push(child);
    }
  }
  node.children = nextChildren;
}

export function remarkLocalFileLinks() {
  return (tree: MarkdownNode) => transformLocalFileTextNodes(tree);
}

export const markdownRemarkPlugins: ReactMarkdownOptions["remarkPlugins"] = [
  remarkGfm,
  remarkMath,
  remarkTex,
  remarkLocalFileLinks,
];

export type OptionalMarkdownPlugins = {
  katex?: typeof rehypeKatex;
};

type HastNode = {
  type: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

// Render raw HTML as literal text instead of interpreting it. rehype-sanitize
// would otherwise drop the raw nodes (tags and content) entirely.
function rawToText(node: HastNode): void {
  if (!node.children) return;
  node.children = node.children.flatMap((child) => {
    if (child.type === "raw") return [{ type: "text", value: child.value ?? "" }];
    rawToText(child);
    return [child];
  });
}

export function rehypeRawToText() {
  return (tree: HastNode) => rawToText(tree);
}

const BARE_LOCAL_PATH_ATTR_RE = /^(?:[A-Za-z]:[\\/]|\\\\)/;

/**
 * rehype-sanitize deletes any href/src whose leading token is not an allowed
 * protocol, and a Windows drive path reads as the protocol "d:". Rewrite bare
 * local paths to file: URLs first so only one protocol needs allowlisting.
 */
function localPathsToFileUrls(node: HastNode): void {
  const properties = node.properties;
  if (properties) {
    for (const key of ["href", "src"]) {
      const value = properties[key];
      if (typeof value === "string" && BARE_LOCAL_PATH_ATTR_RE.test(value)) {
        const url = localFilePathToUrl(value.replace(/\\/g, "/"));
        if (url) properties[key] = url;
      }
    }
  }
  for (const child of node.children ?? []) localPathsToFileUrls(child);
}

export function rehypeLocalFileUrls() {
  return (tree: HastNode) => localPathsToFileUrls(tree);
}

export function createMarkdownRehypePlugins({ katex }: OptionalMarkdownPlugins = {}): NonNullable<
  ReactMarkdownOptions["rehypePlugins"]
> {
  const plugins: NonNullable<ReactMarkdownOptions["rehypePlugins"]> = [rehypeRawToText, rehypeLocalFileUrls];
  plugins.push([rehypeSanitize, markdownSanitizeSchema]);
  if (katex) plugins.push([katex, { throwOnError: false, strict: false }]);
  return plugins;
}

export const markdownRehypePlugins = createMarkdownRehypePlugins();
