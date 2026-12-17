import type { BrowserViewportMetrics } from "../../contract/browser.ts";

export const SNAPSHOT_WORLD_ID = 99_911;

export const VIEWPORT_METRICS_SCRIPT = `(() => {
  const root = document.documentElement;
  const body = document.body;
  const clientWidth = Math.max(0, Number(root?.clientWidth ?? innerWidth) || 0);
  const clientHeight = Math.max(0, Number(root?.clientHeight ?? innerHeight) || 0);
  const scrollWidth = Math.max(clientWidth, Number(root?.scrollWidth ?? 0) || 0, Number(body?.scrollWidth ?? 0) || 0);
  const scrollHeight = Math.max(clientHeight, Number(root?.scrollHeight ?? 0) || 0, Number(body?.scrollHeight ?? 0) || 0);
  return {
    innerWidth: Number(innerWidth) || 0,
    innerHeight: Number(innerHeight) || 0,
    clientWidth,
    clientHeight,
    scrollWidth,
    scrollHeight,
    scrollX: Number(scrollX) || 0,
    scrollY: Number(scrollY) || 0,
    devicePixelRatio: Number(devicePixelRatio) || 1,
  };
})()`;

export function parseViewportMetrics(value: unknown): BrowserViewportMetrics | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const integer = (candidate: unknown): number | undefined => {
    const n = Number(candidate);
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : undefined;
  };
  const innerWidth = integer(raw.innerWidth);
  const innerHeight = integer(raw.innerHeight);
  const clientWidth = integer(raw.clientWidth);
  const clientHeight = integer(raw.clientHeight);
  const scrollWidth = integer(raw.scrollWidth);
  const scrollHeight = integer(raw.scrollHeight);
  const scrollX = integer(raw.scrollX) ?? 0;
  const scrollY = integer(raw.scrollY) ?? 0;
  const dprRaw = Number(raw.devicePixelRatio);
  if (
    innerWidth === undefined ||
    innerHeight === undefined ||
    innerWidth <= 0 ||
    innerHeight <= 0 ||
    clientWidth === undefined ||
    clientHeight === undefined ||
    scrollWidth === undefined ||
    scrollHeight === undefined ||
    !Number.isFinite(dprRaw) ||
    dprRaw <= 0
  ) {
    return undefined;
  }
  const devicePixelRatio = Math.round(dprRaw * 1000) / 1000;
  return {
    innerWidth,
    innerHeight,
    clientWidth,
    clientHeight,
    scrollWidth,
    scrollHeight,
    scrollX,
    scrollY,
    devicePixelRatio,
    horizontalOverflow: scrollWidth > clientWidth,
  };
}

const anchorUrlClassifierScript = `
  const classifyAnchorUrl = (anchor, baseUrl) => {
    try {
      const target = new URL(anchor.href, baseUrl);
      if (
        target.protocol === 'http:' ||
        target.protocol === 'https:' ||
        target.protocol === 'javascript:' ||
        target.href === 'about:blank'
      ) {
        return { kind: 'in-page' };
      }
      return { kind: 'external', url: target.href.slice(0, 8192) };
    } catch {
      return { kind: 'invalid' };
    }
  };
`;

export function externalProtocolGuardScript(token: string): string {
  const prefix = `pi-browser-external:${token}:`;
  return `(() => {
    ${anchorUrlClassifierScript}
    if (globalThis.__piExternalProtocolGuardInstalled) return;
    Object.defineProperty(globalThis, '__piExternalProtocolGuardInstalled', { value: true });
    document.addEventListener('click', (event) => {
      if (!event.isTrusted) return;
      const anchor = event.composedPath().find((node) => node && node.nodeType === 1 && node.tagName === 'A');
      if (!anchor) return;
      const classified = classifyAnchorUrl(anchor, location.href);
      if (classified.kind !== 'external') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      console.info(${JSON.stringify(prefix)} + classified.url);
    }, true);
  })()`;
}

const UI_OPTION_SELECTOR =
  ".el-select-dropdown__item,.el-autocomplete-suggestion li,.ant-select-item-option,.ivu-select-item,.van-picker-column__item";
const UI_MENU_SELECTOR = ".el-dropdown-menu__item,.el-cascader-node,.ant-dropdown-menu-item,.ant-cascader-menu-item";
const UI_TREE_SELECTOR = ".el-tree-node__content";
const UI_TAB_SELECTOR = ".el-tabs__item,.van-tab,.ant-tabs-tab,.ivu-tabs-tab";
const UI_RADIO_SELECTOR = ".el-radio,.el-radio-button,.van-radio,.ant-radio-wrapper";
const UI_CHECKBOX_SELECTOR = ".el-checkbox,.van-checkbox,.ant-checkbox-wrapper";
const UI_BUTTON_SELECTOR = ".el-button,.van-button,.ant-btn,.ivu-btn";
const UI_SWITCH_SELECTOR = ".el-switch,.van-switch,.ant-switch";
const UI_TAG_SELECTOR = ".el-tag,.el-pager li,.van-cell--clickable,.van-tag,.ant-tag,.ivu-tag";
const UI_CLICKABLE_SELECTOR = [
  UI_TAB_SELECTOR,
  UI_RADIO_SELECTOR,
  UI_CHECKBOX_SELECTOR,
  UI_BUTTON_SELECTOR,
  UI_SWITCH_SELECTOR,
  UI_TAG_SELECTOR,
].join(",");
const SEMANTIC_INTERACTIVE_SELECTOR = [
  'a,button,input,textarea,select,summary,[role],[tabindex],[contenteditable="true"]',
  UI_OPTION_SELECTOR,
  UI_MENU_SELECTOR,
  UI_TREE_SELECTOR,
].join(",");

export function createSnapshotScript(
  snapshotId: string,
  maxNodes: number,
  maxTextChars: number,
  startIndex = 0,
): string {
  return `(() => {
    const token = ${JSON.stringify(snapshotId)};
    for (const old of document.querySelectorAll('[data-pi-browser-ref]')) old.removeAttribute('data-pi-browser-ref');
    const store = { token, refs: new Map() };
    globalThis.__piBrowserRefStore = store;
    const optionSelector = ${JSON.stringify(UI_OPTION_SELECTOR)};
    const menuSelector = ${JSON.stringify(UI_MENU_SELECTOR)};
    const treeSelector = ${JSON.stringify(UI_TREE_SELECTOR)};
    const uiTabSelector = ${JSON.stringify(UI_TAB_SELECTOR)};
    const uiRadioSelector = ${JSON.stringify(UI_RADIO_SELECTOR)};
    const uiCheckboxSelector = ${JSON.stringify(UI_CHECKBOX_SELECTOR)};
    const uiButtonSelector = ${JSON.stringify(UI_BUTTON_SELECTOR)};
    const uiSwitchSelector = ${JSON.stringify(UI_SWITCH_SELECTOR)};
    const uiTagSelector = ${JSON.stringify(UI_TAG_SELECTOR)};
    const uiClickableSelector = ${JSON.stringify(UI_CLICKABLE_SELECTOR)};
    const selector = ${JSON.stringify(SEMANTIC_INTERACTIVE_SELECTOR)};
    const roots = [];
    const rootScannedElements = [];
    let shadowRootsTruncated = false;
    let scannedElements = 0;
    const collectRoots = (root) => {
      roots.push(root);
      let elements;
      try { elements = root.querySelectorAll('*'); } catch { return; }
      for (const element of elements) {
        if (++scannedElements > 20000) { shadowRootsTruncated = true; return; }
        rootScannedElements.push(element);
        if (!element.shadowRoot) continue;
        if (roots.length >= 200) { shadowRootsTruncated = true; return; }
        collectRoots(element.shadowRoot);
      }
    };
    collectRoots(document);
    const all = [];
    for (const root of roots) {
      try {
        for (const element of root.querySelectorAll(selector)) all.push(element);
      } catch {}
    }
    const semanticSet = new Set(all);
    const ignoredHeuristicTags = new Set(['html', 'body', 'head', 'script', 'style', 'meta', 'link', 'noscript', 'template', 'path', 'circle', 'rect', 'line', 'polygon', 'polyline', 'ellipse', 'g', 'defs', 'use']);
    const isElementVisible = (element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      if (rect.width <= 0 || rect.height <= 0 || style.visibility === 'hidden' || style.display === 'none') return null;
      return { rect, style };
    };
    const compactLabel = (element) =>
      String(
        element.getAttribute?.('aria-label') ||
          element.getAttribute?.('alt') ||
          element.getAttribute?.('placeholder') ||
          element.innerText ||
          element.getAttribute?.('title') ||
          '',
      )
        .trim()
        .replace(/\\s+/g, ' ');
    const explicitSet = new Set();
    for (const element of rootScannedElements) {
      if (semanticSet.has(element)) continue;
      const tag = String(element.tagName || '').toLowerCase();
      if (!tag || ignoredHeuristicTags.has(tag)) continue;
      if (Boolean(element.hasAttribute?.('onclick')) || Boolean(element.matches?.(uiClickableSelector))) {
        explicitSet.add(element);
      }
    }
    const hasDescendantIn = (container, set) => {
      if (!set.size || typeof container.contains !== 'function') return false;
      for (const candidate of set) {
        if (candidate !== container && container.contains(candidate)) return true;
      }
      return false;
    };
    const heuristicPicked = [];
    const heuristicSet = new Set();
    const hasPickedAncestor = (element) => {
      let parent = element.parentElement;
      while (parent) {
        if (heuristicSet.has(parent)) return true;
        parent = parent.parentElement;
      }
      return false;
    };
    for (const element of rootScannedElements) {
      if (semanticSet.has(element)) continue;
      const tag = String(element.tagName || '').toLowerCase();
      if (!tag || ignoredHeuristicTags.has(tag)) continue;
      const isExplicit = explicitSet.has(element);
      const metrics = isElementVisible(element);
      if (!metrics) continue;
      const { rect, style } = metrics;
      if (style.pointerEvents === 'none') continue;
      const isPointer = style.cursor === 'pointer';
      if (!isExplicit && !isPointer) continue;
      if (!isExplicit && rect.width > 600 && rect.height > 200) continue;
      if (hasDescendantIn(element, semanticSet)) continue;
      if (!isExplicit && hasDescendantIn(element, explicitSet)) continue;
      if (hasPickedAncestor(element)) continue;
      const label = compactLabel(element);
      if (!isExplicit) {
        if (label.length > 200) continue;
        if (!label && (rect.width > 64 || rect.height > 64)) continue;
        // Skip wrapper containers that group >= 2 distinct clickable text items (e.g. a chip bar)
        const children = Array.from(element.children || []);
        let pointerTextChildren = 0;
        for (const child of children) {
          const childStyle = getComputedStyle(child);
          const childRect = child.getBoundingClientRect?.();
          if (
            childStyle.visibility !== 'hidden' &&
            childStyle.display !== 'none' &&
            childStyle.cursor === 'pointer' &&
            childRect &&
            childRect.width > 0 &&
            childRect.height > 0 &&
            compactLabel(child)
          ) {
            pointerTextChildren++;
          }
        }
        if (pointerTextChildren >= 2) continue;
      }
      heuristicPicked.push(element);
      heuristicSet.add(element);
    }
    const nodes = [];
    let nodesTruncated = shadowRootsTruncated;
    let index = ${startIndex};
    const appendElementNode = (element, isHeuristic) => {
      if (!isHeuristic && element.matches?.(treeSelector) && element.closest?.('[role="treeitem"]')) return true;
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      if (rect.width <= 0 || rect.height <= 0 || style.visibility === 'hidden' || style.display === 'none') return true;
      if (nodes.length >= ${maxNodes}) {
        nodesTruncated = true;
        return false;
      }
      const ref = 'e' + (++index);
      store.refs.set(ref, element);
      element.setAttribute('data-pi-browser-ref', token + ':' + ref);
      const tag = element.tagName.toLowerCase();
      const autocomplete = (element.getAttribute('autocomplete') || '').toLowerCase();
      const secretInput = tag === 'input' && (element.type === 'password' || /(?:password|one-time-code|cc-number|cc-csc)/.test(autocomplete));
      const safeValue = secretInput || (tag === 'input' && element.type === 'file') ? '' : (typeof element.value === 'string' ? element.value : '');
      const inferredRole = element.matches?.(optionSelector)
        ? 'option'
        : element.matches?.(menuSelector)
          ? 'menuitem'
          : element.matches?.(treeSelector)
            ? 'treeitem'
            : element.matches?.(uiTabSelector)
              ? 'tab'
              : element.matches?.(uiRadioSelector)
                ? 'radio'
                : element.matches?.(uiCheckboxSelector)
                  ? 'checkbox'
                  : element.matches?.(uiSwitchSelector)
                    ? 'switch'
                    : element.matches?.(uiButtonSelector)
                      ? 'button'
                      : isHeuristic
                        ? 'clickable'
                        : 'generic';
      const role = element.getAttribute('role') || ({a:'link',button:'button',input:(element.type === 'checkbox' ? 'checkbox' : element.type === 'radio' ? 'radio' : element.type === 'file' ? 'file-upload' : element.type === 'password' ? 'password' : 'textbox'),textarea:'textbox',select:'combobox',summary:'button'}[tag] || inferredRole);
      const name = (element.getAttribute('aria-label') || element.getAttribute('alt') || element.getAttribute('placeholder') || element.innerText || safeValue || element.getAttribute('title') || '').trim().replace(/\\s+/g, ' ').slice(0, 500);
      const rootNode = element.getRootNode?.();
      const classDisabled = Boolean(
        element.classList?.contains('is-disabled') ||
        element.classList?.contains('van-button--disabled') ||
        element.classList?.contains('ant-select-item-option-disabled') ||
        element.classList?.contains('ivu-select-item-disabled'),
      );
      nodes.push({ ref, role, name, value: secretInput ? undefined : safeValue.slice(0, 2000), description: secretInput ? 'Sensitive value redacted' : undefined, disabled: Boolean(element.disabled) || element.getAttribute('aria-disabled') === 'true' || classDisabled, focused: document.activeElement === element || rootNode?.activeElement === element, checked: typeof element.checked === 'boolean' ? element.checked : undefined, level: Number(element.getAttribute('aria-level')) || undefined, bounds: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) } });
      return true;
    };
    for (const element of all) {
      if (!appendElementNode(element, false)) break;
    }
    if (!nodesTruncated) {
      for (const element of heuristicPicked) {
        if (!appendElementNode(element, true)) break;
      }
    }
    const rawText = (document.body?.innerText || '').replace(/\\r/g, '');
    const textTruncated = rawText.length > ${maxTextChars};
    const isVisible = (element) => {
      if (!element) return false;
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const blockers = [];
    const passwordInput = Array.from(document.querySelectorAll('input[type="password"]')).find(isVisible);
    if (passwordInput) {
      blockers.push({ kind: 'login', confidence: 'high', evidence: 'visible password input' });
    } else if (
      /(?:^|\\/)(?:login|signin|sign-in|auth|sso|oauth)(?:[/?#]|$)/.test(location.pathname + location.search) ||
      /(?:sign in|log in|登录|登入)/i.test(document.title || '')
    ) {
      blockers.push({ kind: 'login', confidence: 'medium', evidence: 'login route or page title' });
    }
    const captchaFrame = Array.from(document.querySelectorAll('iframe')).find((frame) =>
      /(?:recaptcha|hcaptcha|turnstile|geetest|captcha)/i.test(frame.src || ''),
    );
    if (captchaFrame) {
      blockers.push({ kind: 'captcha', confidence: 'high', evidence: 'captcha iframe' });
    } else {
      let captchaNode;
      try {
        captchaNode = document.querySelector(
          '[id*="captcha" i], [class*="captcha" i], [id*="geetest" i], [class*="geetest" i]',
        );
      } catch {}
      if (isVisible(captchaNode)) {
        blockers.push({ kind: 'captcha', confidence: 'medium', evidence: 'captcha element' });
      }
    }
    const oneTimeCode = Array.from(document.querySelectorAll('input')).find(
      (element) =>
        isVisible(element) &&
        (element.autocomplete === 'one-time-code' ||
          /(?:otp|one-time|2fa|verify|verification)/i.test(
            (element.name || '') + ' ' + (element.id || '') + ' ' + (element.getAttribute('placeholder') || ''),
          )),
    );
    if (oneTimeCode) {
      blockers.push({ kind: 'two-factor', confidence: 'high', evidence: 'one-time-code input' });
    }
    const viewport =
      typeof innerWidth === 'number' && typeof innerHeight === 'number' && innerWidth > 0 && innerHeight > 0
        ? { width: Math.round(innerWidth), height: Math.round(innerHeight) }
        : undefined;
    return {
      text: rawText.slice(0, ${maxTextChars}),
      nodes,
      blockers,
      textTruncated,
      nodesTruncated,
      ...(viewport ? { viewport } : {}),
    };
  })()`;
}

export function createReadScript(
  mode: "article" | "tables" | "links" | "forms",
  maxChars: number,
  maxRows: number,
): string {
  return `(() => {
    const roots = [];
    const collectRoots = (root) => {
      roots.push(root);
      let elements;
      try { elements = root.querySelectorAll('*'); } catch { return; }
      for (const element of elements) if (element.shadowRoot) collectRoots(element.shadowRoot);
    };
    collectRoots(document);
    const query = (selector) => {
      const found = [];
      for (const root of roots) {
        try { for (const element of root.querySelectorAll(selector)) found.push(element); } catch {}
      }
      return found;
    };
    const textOf = (element) => (element?.innerText || element?.textContent || '').replace(/\\s+/g, ' ').trim();
    const out = [];
    let used = 0;
    let truncated = false;
    const push = (value) => {
      const line = String(value ?? '').trim();
      if (!line) return true;
      if (used + line.length + 1 > ${maxChars}) { truncated = true; return false; }
      out.push(line);
      used += line.length + 1;
      return true;
    };
    const mode = ${JSON.stringify(mode)};
    if (mode === 'article') {
      const candidates = query('article, main, [role="main"]');
      let best = document.body;
      let bestScore = 0;
      for (const candidate of candidates.length ? candidates : [document.body]) {
        if (!candidate) continue;
        const text = textOf(candidate);
        const links = Array.from(candidate.querySelectorAll('a')).reduce((total, anchor) => total + textOf(anchor).length, 0);
        const density = text.length ? 1 - Math.min(0.9, links / text.length) : 0;
        const score = text.length * density;
        if (score > bestScore) { bestScore = score; best = candidate; }
      }
      const walk = (node) => {
        if (!node || truncated) return;
        if (node.nodeType !== 1) return;
        const tag = node.tagName.toLowerCase();
        if (['script', 'style', 'noscript', 'svg', 'canvas', 'iframe', 'form'].includes(tag)) return;
        if (/^h[1-6]$/.test(tag)) {
          if (!push('#'.repeat(Number(tag[1])) + ' ' + textOf(node))) return;
        } else if (tag === 'p') {
          if (!push(textOf(node))) return;
        } else if (tag === 'li') {
          if (!push('- ' + textOf(node))) return;
        } else if (tag === 'pre') {
          if (!push('\\n' + (node.textContent || '').trim().slice(0, 4000) + '\\n')) return;
        } else if (tag === 'blockquote') {
          if (!push('> ' + textOf(node))) return;
        } else if (tag === 'table') {
          walkTable(node);
          return;
        } else {
          for (const child of node.children) walk(child);
        }
      };
      const walkTable = (table) => {
        for (const row of Array.from(table.rows || []).slice(0, ${maxRows})) {
          const cells = Array.from(row.cells || []).map((cell) => textOf(cell).replace(/\\|/g, '\\\\|').slice(0, 200));
          if (!cells.length) continue;
          if (!push('| ' + cells.join(' | ') + ' |')) return;
          if (row.rowIndex === 0) push('| ' + cells.map(() => '---').join(' | ') + ' |');
        }
        push('');
      };
      walk(best);
    } else if (mode === 'tables') {
      for (const table of query('table')) {
        if (truncated) break;
        const rows = Array.from(table.rows || []).slice(0, ${maxRows});
        if (!rows.length) continue;
        const caption = textOf(table.caption);
        if (caption) push('## ' + caption.slice(0, 200));
        for (const row of rows) {
          const cells = Array.from(row.cells || []).map((cell) => textOf(cell).replace(/\\|/g, '\\\\|').slice(0, 200));
          if (!cells.length) continue;
          if (!push('| ' + cells.join(' | ') + ' |')) break;
          if (row.rowIndex === 0) push('| ' + cells.map(() => '---').join(' | ') + ' |');
        }
        push('');
      }
    } else if (mode === 'links') {
      const seen = new Set();
      for (const anchor of query('a[href]')) {
        if (truncated) break;
        const href = anchor.href || '';
        if (!/^(?:https?|mailto):/i.test(href)) continue;
        const label = textOf(anchor).slice(0, 200) || href;
        const key = href + '|' + label;
        if (seen.has(key)) continue;
        seen.add(key);
        if (!push('- ' + label + ' — ' + href.slice(0, 500))) break;
      }
    } else if (mode === 'forms') {
      for (const element of query('input, textarea, select, button')) {
        if (truncated) break;
        const tag = element.tagName.toLowerCase();
        const type = element.type || tag;
        if (type === 'hidden') continue;
        const label = (
          element.getAttribute('aria-label') ||
          element.getAttribute('placeholder') ||
          element.labels?.[0]?.innerText ||
          element.name ||
          element.id ||
          ''
        ).trim().replace(/\\s+/g, ' ').slice(0, 160);
        const rawValue = type === 'password' ? '[redacted]' : String(element.value ?? '');
        const options = tag === 'select'
          ? ' {' + Array.from(element.options || []).slice(0, 30).map((option) => (option.textContent || '').trim()).join(' / ') + '}'
          : '';
        const flags = [element.required ? ' (required)' : '', element.disabled ? ' (disabled)' : ''].join('');
        if (!push('- ' + tag + (type && type !== tag ? '[' + type + ']' : '') + ': ' + label + (rawValue ? ' = ' + rawValue.slice(0, 160) : '') + options + flags)) break;
      }
    }
    return { content: out.join('\\n').slice(0, ${maxChars}), truncated };
  })()`;
}

const measureElementHelperScript = `
  const measureElement = (element, focus, includeMeta) => {
    if (!element || !element.isConnected) return null;
    let rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= innerHeight || rect.left >= innerWidth) {
      element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      rect = element.getBoundingClientRect();
    }
    const left = Math.max(0, rect.left);
    const right = Math.min(innerWidth, rect.right);
    const top = Math.max(0, rect.top);
    const bottom = Math.min(innerHeight, rect.bottom);
    if (right <= left || bottom <= top) return null;
    const x = Math.round(left + (right - left) / 2);
    const y = Math.round(top + (bottom - top) / 2);
    if (focus) {
      element.focus?.();
      if (element.matches?.('input:not([type=file]),textarea') && typeof element.select === 'function') element.select();
    }
    const anchor = element.closest?.('a[href]');
    const classified = anchor ? classifyAnchorUrl(anchor, location.href) : { kind: 'none' };
    const externalUrl = classified.kind === 'external' ? classified.url : undefined;
    const style = getComputedStyle(element);
    const disabled =
      Boolean(element.disabled) ||
      element.getAttribute?.('aria-disabled') === 'true' ||
      Boolean(element.closest?.('[aria-disabled="true"]')) ||
      Boolean(element.classList?.contains('is-disabled')) ||
      Boolean(element.classList?.contains('van-button--disabled'));
    const pointerNone = style.pointerEvents === 'none';
    let coveredBy;
    try {
      const hit = element.ownerDocument?.elementFromPoint?.(x, y);
      const rootNode = element.getRootNode?.();
      const host = rootNode && rootNode.host;
      const hitIsShadowHost = Boolean(host && hit && (hit === host || host.contains(hit)));
      if (hit && hit !== element && !element.contains?.(hit) && !hit.contains?.(element) && !hitIsShadowHost) {
        coveredBy = String(hit.getAttribute?.('aria-label') || hit.innerText || hit.tagName || '')
          .trim()
          .replace(/\\s+/g, ' ')
          .slice(0, 120);
      }
    } catch {}
    const actionable = !disabled && !pointerNone && !coveredBy;
    const reason = disabled ? 'disabled' : pointerNone ? 'pointer-events-none' : coveredBy ? 'covered' : undefined;
    if (!includeMeta) {
      return { x, y, externalUrl, actionable, ...(reason ? { reason } : {}), ...(coveredBy ? { coveredBy } : {}) };
    }
    const label = String(
      element.getAttribute?.('aria-label') ||
        element.getAttribute?.('alt') ||
        element.getAttribute?.('placeholder') ||
        element.innerText ||
        element.textContent ||
        element.getAttribute?.('title') ||
        '',
    )
      .trim()
      .replace(/\\s+/g, ' ')
      .slice(0, 120);
    const box = [Math.round(rect.x), Math.round(rect.y), Math.round(rect.width), Math.round(rect.height)].join(',');
    return { x, y, externalUrl, actionable, ...(reason ? { reason } : {}), ...(coveredBy ? { coveredBy } : {}), label, box };
  };
`;

const waitForStablePointHelperScript = `
  const waitForStablePoint = async (resolveElement, focus, maxWaitMs, includeLabel) => {
    const initialEl = resolveElement();
    if (!initialEl) return null;
    const finalize = (point) => {
      if (!point) return null;
      const { box: _box, label, ...rest } = point;
      return includeLabel ? { ...rest, label } : rest;
    };
    if (typeof requestAnimationFrame !== 'function' || maxWaitMs <= 0) {
      return measureElement(initialEl, focus, Boolean(includeLabel));
    }
    const deadline = Date.now() + maxWaitMs;
    let lastBox = null;
    let lastPoint = null;
    while (true) {
      const el = resolveElement();
      const point = el ? measureElement(el, false, true) : null;
      if (!point) return finalize(lastPoint);
      lastPoint = point;
      if (point.actionable && lastBox !== null && point.box === lastBox) {
        if (focus) measureElement(el, true, false);
        return finalize(point);
      }
      lastBox = point.actionable ? point.box : null;
      if (Date.now() >= deadline) {
        if (focus && point.actionable) measureElement(el, true, false);
        return finalize(point);
      }
      await new Promise((resolve) => {
        let done = false;
        let timer;
        const finish = () => {
          if (done) return;
          done = true;
          if (timer !== undefined && typeof clearTimeout === 'function') clearTimeout(timer);
          resolve();
        };
        if (typeof setTimeout === 'function') {
          const remaining = Math.max(16, Math.min(100, deadline - Date.now() + 16));
          timer = setTimeout(finish, remaining);
        }
        requestAnimationFrame(finish);
      });
    }
  };
`;

export function elementPointScript(snapshotId: string, ref: string, focus: boolean): string {
  return `(() => {
    ${anchorUrlClassifierScript}
    ${measureElementHelperScript}
    const store = globalThis.__piBrowserRefStore;
    const element =
      (store && store.token === ${JSON.stringify(snapshotId)} && store.refs.get(${JSON.stringify(ref)})) ||
      document.querySelector('[data-pi-browser-ref=' + CSS.escape(${JSON.stringify(`${snapshotId}:${ref}`)}) + ']');
    return measureElement(element, ${focus}, false);
  })()`;
}

export function stableElementPointScript(snapshotId: string, ref: string, focus: boolean, maxWaitMs = 800): string {
  return `(async () => {
    ${anchorUrlClassifierScript}
    ${measureElementHelperScript}
    ${waitForStablePointHelperScript}
    const resolveElement = () => {
      const store = globalThis.__piBrowserRefStore;
      return (
        (store && store.token === ${JSON.stringify(snapshotId)} && store.refs.get(${JSON.stringify(ref)})) ||
        document.querySelector('[data-pi-browser-ref=' + CSS.escape(${JSON.stringify(`${snapshotId}:${ref}`)}) + ']')
      );
    };
    return await waitForStablePoint(resolveElement, ${focus}, ${Math.max(0, Math.round(maxWaitMs))}, false);
  })()`;
}

export function stableLocatorPointScript(
  locator: { text?: string; exact?: boolean; selector?: string; nearText?: string; index?: number },
  highlightToken?: { snapshotId: string; ref: string },
  maxWaitMs = 800,
): string {
  return `(async () => {
    ${anchorUrlClassifierScript}
    ${measureElementHelperScript}
    ${waitForStablePointHelperScript}
    const locator = ${JSON.stringify(locator)};
    const roots = [];
    const collectRoots = (root) => {
      roots.push(root);
      let elements;
      try { elements = root.querySelectorAll('*'); } catch { return; }
      for (const element of elements) {
        if (element.shadowRoot && roots.length < 200) collectRoots(element.shadowRoot);
      }
    };
    collectRoots(document);
    const norm = (value) => String(value || '').trim().replace(/\\s+/g, ' ');
    const textSources = (el) => {
      const sources = [];
      const visibleText = norm(el.innerText || el.textContent || '');
      if (visibleText) sources.push(visibleText);
      for (const attr of [
        el.getAttribute?.('aria-label'),
        el.getAttribute?.('alt'),
        el.getAttribute?.('placeholder'),
        typeof el.value === 'string' ? el.value : '',
        el.getAttribute?.('title'),
      ]) {
        const value = norm(attr);
        if (value) sources.push(value);
      }
      return sources;
    };
    const matchesQuery = (el, query, exact) =>
      textSources(el).some((t) => (exact ? t === query : t.includes(query)));
    const isVisible = (el) => {
      if (!el || !el.isConnected) return false;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      if (
        rect.width <= 0 ||
        rect.height <= 0 ||
        style.visibility === 'hidden' ||
        style.display === 'none' ||
        style.pointerEvents === 'none'
      ) {
        return false;
      }
      if (style.opacity !== undefined && style.opacity !== '' && Number(style.opacity) === 0) return false;
      return true;
    };
    const explicitInteractiveSelector = ${JSON.stringify(`${SEMANTIC_INTERACTIVE_SELECTOR},${UI_CLICKABLE_SELECTOR}`)};
    const snapshotRefs = globalThis.__piBrowserRefStore?.refs;
    const snapshotRefSet = snapshotRefs instanceof Map ? new Set(snapshotRefs.values()) : null;
    const interactiveTier = (el) => {
      if (
        el.hasAttribute?.('data-pi-browser-ref') ||
        (snapshotRefSet && snapshotRefSet.has(el)) ||
        el.hasAttribute?.('onclick') ||
        el.matches?.(explicitInteractiveSelector)
      ) {
        return 2;
      }
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (style.cursor === 'pointer' && !(rect.width > 600 && rect.height > 200)) {
        return 1;
      }
      return 0;
    };
    const keepInnermost = (items) =>
      items.filter((el, i) => !items.some((other, j) => i !== j && typeof el.contains === 'function' && el.contains(other)));
    const skipTags = new Set(['html', 'body', 'head', 'script', 'style', 'meta', 'link', 'noscript', 'template']);
    let candidates = [];
    if (locator.selector) {
      for (const root of roots) {
        try {
          for (const el of root.querySelectorAll(locator.selector)) candidates.push(el);
        } catch (err) {
          return { found: false, matchCount: 0, invalidSelector: String(err && err.message ? err.message : err) };
        }
      }
      candidates = candidates.filter(isVisible);
    } else {
      for (const root of roots) {
        let allEls;
        try { allEls = root.querySelectorAll('*'); } catch { continue; }
        for (const el of allEls) {
          const tag = String(el.tagName || '').toLowerCase();
          if (tag && !skipTags.has(tag) && isVisible(el)) candidates.push(el);
        }
      }
    }
    const queryText = typeof locator.text === 'string' ? norm(locator.text) : '';
    if (queryText) {
      let matched = candidates.filter((el) => matchesQuery(el, queryText, Boolean(locator.exact)));
      if (!locator.selector && matched.length > 1) {
        const tierMap = new Map(matched.map((el) => [el, interactiveTier(el)]));
        const tier2 = matched.filter((el) => tierMap.get(el) === 2);
        if (tier2.length > 0) {
          // Keep extracted clickable / semantic containers over plain inner text nodes (e.g. <div @click><span>text</span></div>)
          matched = matched.filter(
            (el) =>
              tierMap.get(el) === 2 ||
              !tier2.some((ancestor) => ancestor !== el && typeof ancestor.contains === 'function' && ancestor.contains(el)),
          );
        }
        candidates = keepInnermost(matched).sort((a, b) => (tierMap.get(b) ?? 0) - (tierMap.get(a) ?? 0));
      } else {
        candidates = keepInnermost(matched);
      }
    } else if (!locator.selector && candidates.length > 1) {
      candidates = candidates.sort((a, b) => interactiveTier(b) - interactiveTier(a));
    }
    if (locator.nearText) {
      const anchorQuery = norm(locator.nearText);
      let anchorPool = [];
      for (const root of roots) {
        let allEls;
        try { allEls = root.querySelectorAll('*'); } catch { continue; }
        for (const el of allEls) {
          const tag = String(el.tagName || '').toLowerCase();
          if (tag && !skipTags.has(tag) && isVisible(el) && matchesQuery(el, anchorQuery, false)) anchorPool.push(el);
        }
      }
      anchorPool = keepInnermost(anchorPool);
      const anchorCenters = anchorPool.map((el) => {
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });
      if (anchorCenters.length > 0) {
        const dist = (el) => {
          const r = el.getBoundingClientRect();
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          let best = Infinity;
          for (const a of anchorCenters) {
            const d = Math.hypot(cx - a.x, cy - a.y);
            if (d < best) best = d;
          }
          return best;
        };
        candidates.sort((a, b) => {
          const diff = dist(a) - dist(b);
          if (Math.abs(diff) >= 1) return diff;
          return !locator.selector ? interactiveTier(b) - interactiveTier(a) : 0;
        });
      }
    }
    const explicitIndex = Number.isInteger(locator.index) && locator.index >= 0;
    const index = explicitIndex ? locator.index : 0;
    const target = candidates[index];
    if (!target) {
      return { found: false, matchCount: candidates.length };
    }
    const hl = ${JSON.stringify(highlightToken ?? null)};
    const maxWaitMs = ${Math.max(0, Math.round(maxWaitMs))};
    const overallDeadline = Date.now() + maxWaitMs;
    const probeCandidate = async (candidate) => {
      if (hl) {
        globalThis.__piBrowserLocatorHighlightTarget = { token: hl.snapshotId, element: candidate };
      }
      const remaining = Math.max(0, overallDeadline - Date.now());
      return await waitForStablePoint(() => candidate, false, remaining, true);
    };
    let chosenPoint = await probeCandidate(target);
    if (!explicitIndex && (!chosenPoint || chosenPoint.actionable === false) && candidates.length > 1) {
      const limit = Math.min(candidates.length, 10);
      for (let i = 1; i < limit; i++) {
        const candidatePoint = await probeCandidate(candidates[i]);
        if (!candidatePoint) continue;
        if (candidatePoint.actionable !== false) {
          chosenPoint = candidatePoint;
          break;
        }
        if (!chosenPoint) chosenPoint = candidatePoint;
      }
    }
    if (!chosenPoint) {
      if (hl) globalThis.__piBrowserLocatorHighlightTarget = undefined;
      return { found: false, matchCount: candidates.length };
    }
    return { found: true, matchCount: candidates.length, ...chosenPoint };
  })()`;
}

export function selectOptionScript(
  snapshotId: string,
  ref: string,
  choice: { value?: string; label?: string; index?: number },
): string {
  return `(() => {
    const store = globalThis.__piBrowserRefStore;
    const element =
      (store && store.token === ${JSON.stringify(snapshotId)} && store.refs.get(${JSON.stringify(ref)})) ||
      document.querySelector('[data-pi-browser-ref=' + CSS.escape(${JSON.stringify(`${snapshotId}:${ref}`)}) + ']');
    if (!element || !element.isConnected) return { ok: false, reason: 'stale' };
    if (element.tagName !== 'SELECT') return { ok: false, reason: 'not-select' };
    const options = Array.from(element.options || []);
    const choice = ${JSON.stringify(choice)};
    let option;
    if (Number.isInteger(choice.index)) option = options[choice.index];
    else if (typeof choice.value === 'string') option = options.find((entry) => entry.value === choice.value);
    else if (typeof choice.label === 'string') {
      option = options.find((entry) => (entry.textContent || '').trim() === choice.label.trim());
    }
    if (!option) return { ok: false, reason: 'option-not-found' };
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
    if (setter) setter.call(element, option.value);
    else element.value = option.value;
    element.focus();
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, value: element.value, label: (option.textContent || '').trim() };
  })()`;
}

export function elementHighlightScript(snapshotId: string, ref: string, show: boolean): string {
  const token = `${snapshotId}:${ref}`;
  return `(() => {
    const markerId = 'pi-browser-action-highlight';
    document.getElementById(markerId)?.remove();
    if (!${show}) {
      if (${JSON.stringify(ref)} === '__locator__') globalThis.__piBrowserLocatorHighlightTarget = undefined;
      return;
    }
    const store = globalThis.__piBrowserRefStore;
    const locatorHighlight = globalThis.__piBrowserLocatorHighlightTarget;
    const element =
      (${JSON.stringify(ref)} === '__locator__' && locatorHighlight?.token === ${JSON.stringify(snapshotId)}
        ? locatorHighlight.element
        : null) ||
      (store && store.token === ${JSON.stringify(snapshotId)} && store.refs.get(${JSON.stringify(ref)})) ||
      document.querySelector('[data-pi-browser-ref=' + CSS.escape(${JSON.stringify(token)}) + ']');
    if (!element || !element.isConnected) return;
    const rect = element.getBoundingClientRect();
    const marker = document.createElement('div');
    marker.id = markerId;
    marker.setAttribute('aria-hidden', 'true');
    Object.assign(marker.style, {
      position: 'fixed', pointerEvents: 'none', zIndex: '2147483647',
      left: Math.max(0, rect.left - 3) + 'px', top: Math.max(0, rect.top - 3) + 'px',
      width: Math.max(1, rect.width + 6) + 'px', height: Math.max(1, rect.height + 6) + 'px',
      border: '2px solid #f59e0b', borderRadius: '5px', boxSizing: 'border-box',
      background: 'rgba(245, 158, 11, 0.12)'
    });
    document.documentElement.appendChild(marker);
  })()`;
}
