export type BrowserCursorCommand =
  | {
      type: "move";
      x: number;
      y: number;
      fromX?: number;
      fromY?: number;
      durationMs?: number;
      touch?: boolean;
    }
  | {
      type: "click";
      x: number;
      y: number;
      button?: "left" | "middle" | "right";
      clickCount?: 1 | 2;
      touch?: boolean;
    }
  | {
      type: "drag";
      fromX: number;
      fromY: number;
      toX: number;
      toY: number;
      durationMs?: number;
      touch?: boolean;
    }
  | {
      type: "scroll";
      x: number;
      y: number;
      deltaX: number;
      deltaY: number;
    }
  | {
      type: "type";
      x: number;
      y: number;
    }
  | {
      type: "visibility";
      hidden: boolean;
    }
  | {
      type: "remove";
    };

export const CURSOR_OVERLAY_HOST_ID = "pi-browser-cursor-overlay";

const CURSOR_IDLE_HIDE_MS = 4_000;

/**
 * Generates an isolated-world script that renders and animates the Agent's
 * virtual mouse/touch indicator on top of the main frame without affecting
 * page layout, pointer hit-testing, or CSP style rules.
 */
export function cursorOverlayScript(command: BrowserCursorCommand): string {
  return `(() => {
    const HOST_ID = ${JSON.stringify(CURSOR_OVERLAY_HOST_ID)};
    const IDLE_MS = ${CURSOR_IDLE_HIDE_MS};
    const cmd = ${JSON.stringify(command)};
    const rootEl = document.documentElement;
    if (!rootEl) return false;

    const cleanupState = () => {
      const prev = globalThis.__piBrowserCursorState;
      if (prev) {
        if (prev.idleTimer) clearTimeout(prev.idleTimer);
        if (prev.removeTimer) clearTimeout(prev.removeTimer);
        if (prev.moveAnim && typeof prev.moveAnim.cancel === 'function') {
          try { prev.moveAnim.cancel(); } catch {}
        }
        if (prev.host && typeof prev.host.remove === 'function') prev.host.remove();
        globalThis.__piBrowserCursorState = undefined;
      }
      const orphan = document.getElementById(HOST_ID);
      if (orphan && orphan.getAttribute('data-pi-browser-cursor') === '1') orphan.remove();
    };

    if (cmd.type === 'remove') {
      cleanupState();
      return true;
    }

    const setVisibilityStyle = (host, value) => {
      if (host.style && typeof host.style.setProperty === 'function') {
        host.style.setProperty('visibility', value, 'important');
      } else if (host.style) {
        host.style.visibility = value;
      }
    };

    const prefersReducedMotion = () => {
      try {
        return Boolean(typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches);
      } catch {
        return false;
      }
    };

    const makeArrowSvg = () => {
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('width', '22');
      svg.setAttribute('height', '22');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', 'none');
      svg.style.display = 'block';
      svg.style.filter = 'drop-shadow(0 1px 2px rgba(0,0,0,0.35))';
      const path = document.createElementNS(ns, 'path');
      path.setAttribute('d', 'M4.5 3.5L19.5 11.2L12.6 13.3L10.3 20.5L4.5 3.5Z');
      path.setAttribute('fill', '#f59e0b');
      path.setAttribute('stroke', '#ffffff');
      path.setAttribute('stroke-width', '1.8');
      path.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(path);
      return svg;
    };

    const makeTouchDot = () => {
      const dot = document.createElement('div');
      Object.assign(dot.style, {
        width: '24px',
        height: '24px',
        marginLeft: '-12px',
        marginTop: '-12px',
        borderRadius: '9999px',
        background: 'rgba(245, 158, 11, 0.32)',
        border: '2px solid rgba(255, 255, 255, 0.95)',
        boxShadow: '0 0 0 1px rgba(245, 158, 11, 0.65), 0 2px 6px rgba(0, 0, 0, 0.25)',
        boxSizing: 'border-box',
      });
      return dot;
    };

    const applyHostStyles = (host) => {
      const props = [
        ['position', 'fixed', 'position'],
        ['top', '0', 'top'],
        ['left', '0', 'left'],
        ['width', '0', 'width'],
        ['height', '0', 'height'],
        ['margin', '0', 'margin'],
        ['padding', '0', 'padding'],
        ['border', '0', 'border'],
        ['overflow', 'visible', 'overflow'],
        ['pointer-events', 'none', 'pointerEvents'],
        ['z-index', '2147483647', 'zIndex'],
        ['contain', 'layout style', 'contain'],
      ];
      for (const item of props) {
        if (host.style && typeof host.style.setProperty === 'function') {
          host.style.setProperty(item[0], item[1], 'important');
        } else if (host.style) {
          host.style[item[2]] = item[1];
        }
      }
    };

    const ensureState = () => {
      let state = globalThis.__piBrowserCursorState;
      if (state && state.host && state.host.isConnected) return state;
      cleanupState();
      const host = document.createElement('div');
      host.id = HOST_ID;
      host.setAttribute('aria-hidden', 'true');
      host.setAttribute('data-pi-browser-cursor', '1');
      applyHostStyles(host);
      const container = typeof host.attachShadow === 'function' ? host.attachShadow({ mode: 'closed' }) : host;
      const fxLayer = document.createElement('div');
      Object.assign(fxLayer.style, {
        position: 'fixed',
        top: '0',
        left: '0',
        width: '0',
        height: '0',
        overflow: 'visible',
        pointerEvents: 'none',
      });
      const cursor = document.createElement('div');
      Object.assign(cursor.style, {
        position: 'fixed',
        top: '0',
        left: '0',
        width: '0',
        height: '0',
        pointerEvents: 'none',
        opacity: '1',
        willChange: 'transform, opacity',
        transition: 'opacity 220ms ease',
        transform: 'translate3d(0px, 0px, 0px)',
      });
      const visual = document.createElement('div');
      Object.assign(visual.style, {
        transformOrigin: '0 0',
        pointerEvents: 'none',
      });
      visual.appendChild(makeArrowSvg());
      cursor.appendChild(visual);
      container.appendChild(fxLayer);
      container.appendChild(cursor);
      rootEl.appendChild(host);
      state = {
        host,
        fxLayer,
        cursor,
        visual,
        touch: false,
        x: undefined,
        y: undefined,
        moveAnim: undefined,
        idleTimer: undefined,
        removeTimer: undefined,
        captureHolds: 0,
      };
      globalThis.__piBrowserCursorState = state;
      return state;
    };

    const setTouchMode = (state, touch) => {
      const next = Boolean(touch);
      if (state.touch === next) return;
      state.touch = next;
      state.visual.textContent = '';
      state.visual.style.transformOrigin = next ? '0 0' : '4px 3px';
      state.visual.appendChild(next ? makeTouchDot() : makeArrowSvg());
    };

    const wake = (state) => {
      setVisibilityStyle(state.host, state.captureHolds > 0 ? 'hidden' : '');
      state.cursor.style.opacity = '1';
      if (state.idleTimer) clearTimeout(state.idleTimer);
      if (state.removeTimer) {
        clearTimeout(state.removeTimer);
        state.removeTimer = undefined;
      }
      state.idleTimer = setTimeout(() => {
        if (globalThis.__piBrowserCursorState !== state || state.captureHolds > 0) return;
        state.cursor.style.opacity = '0';
        // Unmount after the fade so the page DOM does not keep a permanent agent marker.
        state.removeTimer = setTimeout(() => {
          if (globalThis.__piBrowserCursorState === state && (state.captureHolds || 0) === 0) cleanupState();
        }, 300);
      }, IDLE_MS);
    };

    const existing = globalThis.__piBrowserCursorState;
    if (cmd.type === 'visibility') {
      if (!existing || !existing.host || existing.host.isConnected === false) {
        if (existing) cleanupState();
        return false;
      }
      if (cmd.hidden) {
        existing.captureHolds = (existing.captureHolds || 0) + 1;
        setVisibilityStyle(existing.host, 'hidden');
        if (existing.fxLayer) existing.fxLayer.textContent = '';
        // Let style/layout/paint reach the compositor before capturePage runs;
        // fall back to a short timer so occluded pages cannot hang screenshots.
        return new Promise((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(true);
          };
          const timer = setTimeout(finish, 50);
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => { requestAnimationFrame(finish); });
          }
        });
      }
      existing.captureHolds = Math.max(0, (existing.captureHolds || 0) - 1);
      if (existing.captureHolds === 0) wake(existing);
      else setVisibilityStyle(existing.host, 'hidden');
      return true;
    }

    const setPosition = (state, x, y) => {
      const nx = Math.round(x * 10) / 10;
      const ny = Math.round(y * 10) / 10;
      state.x = nx;
      state.y = ny;
      state.cursor.style.transform = 'translate3d(' + nx + 'px, ' + ny + 'px, 0px)';
    };

    const cancelMoveAnim = (state) => {
      if (state.moveAnim && typeof state.moveAnim.cancel === 'function') {
        try { state.moveAnim.cancel(); } catch {}
      }
      state.moveAnim = undefined;
    };

    // Read the in-flight WAAPI transform before cancelling so an interrupted glide
    // continues from where the cursor visually is instead of jumping to last target.
    const currentVisualStart = (state, fallbackX, fallbackY) => {
      if (!state.moveAnim || typeof getComputedStyle !== 'function') return { x: fallbackX, y: fallbackY };
      try {
        const value = getComputedStyle(state.cursor).transform;
        if (value && value !== 'none' && typeof DOMMatrixReadOnly === 'function') {
          const m = new DOMMatrixReadOnly(value);
          if (Number.isFinite(m.e) && Number.isFinite(m.f)) return { x: m.e, y: m.f };
        }
      } catch {}
      return { x: fallbackX, y: fallbackY };
    };

    const animateMove = (state, fromX, fromY, toX, toY, durationMs, easing) => {
      cancelMoveAnim(state);
      const reduced = prefersReducedMotion();
      const dur = reduced ? 0 : Math.max(0, Math.round(Number(durationMs) || 0));
      setPosition(state, toX, toY);
      if (
        dur <= 0 ||
        typeof state.cursor.animate !== 'function' ||
        (Math.abs(toX - fromX) < 1 && Math.abs(toY - fromY) < 1)
      ) {
        return;
      }
      const anim = state.cursor.animate(
        [
          { transform: 'translate3d(' + fromX + 'px, ' + fromY + 'px, 0px)' },
          { transform: 'translate3d(' + toX + 'px, ' + toY + 'px, 0px)' },
        ],
        { duration: dur, easing: easing || 'cubic-bezier(0.22, 1, 0.36, 1)' },
      );
      state.moveAnim = anim;
      if (anim && typeof anim.addEventListener === 'function') {
        anim.addEventListener('finish', () => {
          if (state.moveAnim === anim) state.moveAnim = undefined;
        }, { once: true });
      }
    };

    // Remove fx nodes reliably on finish, cancel, or an unconditional timer
    // (never rely solely on 'finish', which is skipped when animations cancel).
    const trackFxNode = (node, anim, fallbackMs) => {
      let done = false;
      const cleanup = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (anim && typeof anim.removeEventListener === 'function') {
          anim.removeEventListener('finish', cleanup);
          anim.removeEventListener('cancel', cleanup);
        }
        try { node.remove(); } catch {}
      };
      const timer = setTimeout(cleanup, fallbackMs);
      if (anim && typeof anim.addEventListener === 'function') {
        anim.addEventListener('finish', cleanup, { once: true });
        anim.addEventListener('cancel', cleanup, { once: true });
      }
    };

    const spawnRipple = (state, x, y, color, delayMs) => {
      if (prefersReducedMotion()) return;
      const ripple = document.createElement('div');
      Object.assign(ripple.style, {
        position: 'fixed',
        top: Math.round(y) + 'px',
        left: Math.round(x) + 'px',
        width: '28px',
        height: '28px',
        marginLeft: '-14px',
        marginTop: '-14px',
        borderRadius: '9999px',
        border: '2px solid ' + color,
        background: color === '#3b82f6' ? 'rgba(59, 130, 246, 0.14)' : 'rgba(245, 158, 11, 0.14)',
        boxSizing: 'border-box',
        pointerEvents: 'none',
        opacity: '0',
      });
      state.fxLayer.appendChild(ripple);
      let anim;
      if (typeof ripple.animate === 'function') {
        anim = ripple.animate(
          [
            { transform: 'scale(0.32)', opacity: 0.9 },
            { transform: 'scale(1.85)', opacity: 0 },
          ],
          { duration: 380, delay: delayMs || 0, easing: 'cubic-bezier(0.16, 1, 0.3, 1)', fill: 'forwards' },
        );
      }
      trackFxNode(ripple, anim, 380 + (delayMs || 0) + 100);
    };

    const state = ensureState();
    wake(state);

    if (cmd.type === 'move') {
      if (cmd.touch !== undefined) setTouchMode(state, cmd.touch);
      const fallbackX = typeof state.x === 'number'
        ? state.x
        : (typeof cmd.fromX === 'number' ? cmd.fromX : cmd.x);
      const fallbackY = typeof state.y === 'number'
        ? state.y
        : (typeof cmd.fromY === 'number' ? cmd.fromY : cmd.y);
      const start = currentVisualStart(state, fallbackX, fallbackY);
      animateMove(state, start.x, start.y, cmd.x, cmd.y, cmd.durationMs ?? 160);
      return true;
    }

    if (cmd.type === 'click') {
      if (cmd.touch !== undefined) setTouchMode(state, cmd.touch);
      cancelMoveAnim(state);
      setPosition(state, cmd.x, cmd.y);
      const color = cmd.button === 'right' ? '#3b82f6' : cmd.button === 'middle' ? '#64748b' : '#f59e0b';
      if (!prefersReducedMotion() && typeof state.visual.animate === 'function') {
        state.visual.animate(
          [
            { transform: 'scale(1)' },
            { transform: 'scale(0.84)' },
            { transform: 'scale(1)' },
          ],
          { duration: 180, easing: 'ease-out' },
        );
      }
      spawnRipple(state, cmd.x, cmd.y, color, 0);
      if (cmd.clickCount === 2) spawnRipple(state, cmd.x, cmd.y, color, 95);
      return true;
    }

    if (cmd.type === 'drag') {
      if (cmd.touch !== undefined) setTouchMode(state, cmd.touch);
      const dur = prefersReducedMotion() ? 0 : Math.max(120, Math.round(cmd.durationMs ?? 280));
      const dx = cmd.toX - cmd.fromX;
      const dy = cmd.toY - cmd.fromY;
      const dist = Math.hypot(dx, dy);
      if (dist > 2 && !prefersReducedMotion()) {
        const line = document.createElement('div');
        const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
        Object.assign(line.style, {
          position: 'fixed',
          left: Math.round(cmd.fromX) + 'px',
          top: Math.round(cmd.fromY - 1) + 'px',
          width: Math.max(2, Math.round(dist)) + 'px',
          height: '2px',
          transformOrigin: '0 50%',
          transform: 'rotate(' + angle + 'deg)',
          background: 'rgba(245, 158, 11, 0.72)',
          borderRadius: '9999px',
          pointerEvents: 'none',
          boxShadow: '0 0 0 1px rgba(255,255,255,0.45)',
        });
        state.fxLayer.appendChild(line);
        let anim;
        if (typeof line.animate === 'function') {
          anim = line.animate(
            [
              { opacity: 0.9 },
              { opacity: 0.9, offset: 0.75 },
              { opacity: 0 },
            ],
            { duration: dur + 220, easing: 'ease-out', fill: 'forwards' },
          );
        }
        trackFxNode(line, anim, dur + 300);
      }
      animateMove(state, cmd.fromX, cmd.fromY, cmd.toX, cmd.toY, dur, 'linear');
      return true;
    }

    if (cmd.type === 'scroll') {
      cancelMoveAnim(state);
      setPosition(state, cmd.x, cmd.y);
      if (!prefersReducedMotion() && (cmd.deltaX !== 0 || cmd.deltaY !== 0)) {
        const badge = document.createElement('div');
        const angle = (Math.atan2(cmd.deltaY, cmd.deltaX) * 180) / Math.PI - 90;
        const moveX = cmd.deltaX === 0 ? 0 : cmd.deltaX > 0 ? 12 : -12;
        const moveY = cmd.deltaY === 0 ? 0 : cmd.deltaY > 0 ? 12 : -12;
        Object.assign(badge.style, {
          position: 'fixed',
          left: Math.round(cmd.x + 14) + 'px',
          top: Math.round(cmd.y + 14) + 'px',
          width: '20px',
          height: '20px',
          borderRadius: '9999px',
          background: 'rgba(15, 23, 42, 0.78)',
          border: '1px solid rgba(255, 255, 255, 0.85)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          pointerEvents: 'none',
          color: '#f59e0b',
          fontSize: '12px',
          lineHeight: '1',
          boxSizing: 'border-box',
        });
        badge.textContent = '↓';
        badge.style.transform = 'rotate(' + angle + 'deg)';
        state.fxLayer.appendChild(badge);
        let anim;
        if (typeof badge.animate === 'function') {
          anim = badge.animate(
            [
              { opacity: 0.95, transform: 'translate3d(0px, 0px, 0px) rotate(' + angle + 'deg)' },
              { opacity: 0, transform: 'translate3d(' + moveX + 'px, ' + moveY + 'px, 0px) rotate(' + angle + 'deg)' },
            ],
            { duration: 360, easing: 'ease-out', fill: 'forwards' },
          );
        }
        trackFxNode(badge, anim, 460);
      }
      return true;
    }

    if (cmd.type === 'type') {
      cancelMoveAnim(state);
      setPosition(state, cmd.x, cmd.y);
      if (!prefersReducedMotion()) {
        const pill = document.createElement('div');
        Object.assign(pill.style, {
          position: 'fixed',
          left: Math.round(cmd.x + 14) + 'px',
          top: Math.round(cmd.y + 12) + 'px',
          width: '2px',
          height: '13px',
          borderRadius: '1px',
          background: '#f59e0b',
          boxShadow: '0 0 0 1px rgba(255,255,255,0.85)',
          pointerEvents: 'none',
        });
        state.fxLayer.appendChild(pill);
        let anim;
        if (typeof pill.animate === 'function') {
          anim = pill.animate(
            [
              { opacity: 1 },
              { opacity: 0.15, offset: 0.35 },
              { opacity: 1, offset: 0.65 },
              { opacity: 0 },
            ],
            { duration: 680, easing: 'ease-in-out', fill: 'forwards' },
          );
        }
        trackFxNode(pill, anim, 780);
      }
      return true;
    }

    return false;
  })()`;
}
