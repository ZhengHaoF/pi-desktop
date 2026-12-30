import { importTestBundle } from "#test-bundle";
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

const {
  askPanelOcclusionHeight,
  didUserScrollDown,
  didUserScrollUp,
  isNearChatBottom,
  isUpwardScrollKey,
  isUpwardTouchGesture,
  shouldDisengageScrollMagnet,
  shouldReattachChatAutoFollow,
  shouldStopChatAutoFollow,
} = await importTestBundle("src/renderer/hooks/chat-scroll-policy", {
  packages: "external",
  entryPoints: [path.join(import.meta.dirname, "chat-scroll-policy.ts")],
});

test("external-turn follow starts near the bottom and stops only for a meaningful upward scroll", () => {
  assert.equal(isNearChatBottom({ scrollTop: 1_000, scrollHeight: 1_500, clientHeight: 500 }), true);
  assert.equal(isNearChatBottom({ scrollTop: 804, scrollHeight: 1_400, clientHeight: 500 }), true);
  assert.equal(isNearChatBottom({ scrollTop: 803, scrollHeight: 1_400, clientHeight: 500 }), false);
  assert.equal(isNearChatBottom({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 }), true);

  assert.equal(didUserScrollUp(900, 898), true);
  assert.equal(didUserScrollUp(900, 899), false);
  assert.equal(didUserScrollUp(900, 940), false);

  const decision = {
    previousScrollTop: 900,
    currentScrollTop: 850,
    now: 1_000,
    userIntentUntil: 2_000,
    programmaticScrollUntil: 1_500,
    externalAutoFollow: true,
  };
  assert.equal(shouldStopChatAutoFollow(decision), true, "upward input must beat an external follow frame");
  assert.equal(
    shouldStopChatAutoFollow({ ...decision, externalAutoFollow: false }),
    false,
    "local programmatic positioning must remain ignored",
  );
  assert.equal(shouldStopChatAutoFollow({ ...decision, userIntentUntil: 999 }), false);
  assert.equal(shouldStopChatAutoFollow({ ...decision, currentScrollTop: 950 }), false);
});

test("re-attaching follow needs explicit downward input within the intent window and a bottom landing", () => {
  assert.equal(didUserScrollDown(900, 902), true);
  assert.equal(didUserScrollDown(900, 901), false, "sub-threshold movement is not an explicit scroll");
  assert.equal(didUserScrollDown(900, 850), false, "upward movement never re-attaches");

  const decision = {
    previousScrollTop: 1_300,
    currentScrollTop: 1_400,
    now: 1_000,
    userIntentUntil: 2_000,
    nearBottom: true,
  };
  assert.equal(shouldReattachChatAutoFollow(decision), true);
  assert.equal(shouldReattachChatAutoFollow({ ...decision, userIntentUntil: 999 }), false);
  assert.equal(shouldReattachChatAutoFollow({ ...decision, nearBottom: false }), false);
  assert.equal(shouldReattachChatAutoFollow({ ...decision, currentScrollTop: 1_250 }), false);
});

test("run spacer must not count as content: bottom stays near even with a full-viewport spacer", () => {
  // Without the spacer correction, a live run at content end looks "away from
  // bottom" (scrollHeight is inflated by one viewport) and the badge lingers.
  const metrics = { scrollTop: 1_000, scrollHeight: 2_000, clientHeight: 500 };
  assert.equal(isNearChatBottom(metrics), false, "raw metrics say away");
  assert.equal(isNearChatBottom({ ...metrics, spacerHeight: 500 }), true, "spacer excluded: content end reached");
  assert.equal(isNearChatBottom({ ...metrics, spacerHeight: 0 }), false, "zero spacer keeps raw behavior");
  // Scrolled past content into the spacer itself still counts as bottom.
  assert.equal(isNearChatBottom({ scrollTop: 1_500, scrollHeight: 2_000, clientHeight: 500, spacerHeight: 500 }), true);
});

test("ask panel spacer reserves only the panel overflow over the composer dock", () => {
  // Panel 330px over a 150px dock: 180px reaches over the transcript, plus
  // the default 12px gap so the last line rests clear of the panel edge.
  assert.equal(askPanelOcclusionHeight(330, 150), 192);
  // Even a one-pixel overflow reserves the gap.
  assert.equal(askPanelOcclusionHeight(151, 150), 13);
  // A panel no taller than the dock sits entirely over the composer.
  assert.equal(askPanelOcclusionHeight(150, 150), 0);
  assert.equal(askPanelOcclusionHeight(100, 150), 0);
  // Unmeasured / degenerate inputs reserve nothing.
  assert.equal(askPanelOcclusionHeight(0, 150), 0);
  assert.equal(askPanelOcclusionHeight(-10, -5), 0);
  // Custom gap, and a negative gap clamps to zero.
  assert.equal(askPanelOcclusionHeight(200, 150, 0), 50);
  assert.equal(askPanelOcclusionHeight(200, 150, -5), 50);
  assert.equal(askPanelOcclusionHeight(200, 150, 24), 74);
});

test("run and ask spacers together must not count as content for the near-bottom check", () => {
  // Agent blocked on an ask mid-run: scrollHeight carries the full-viewport
  // run spacer (500) plus the ask spacer (180). At the real content end the
  // view is at the bottom only when both are excluded.
  const atContentEnd = { scrollTop: 1_000, scrollHeight: 2_180, clientHeight: 500 };
  assert.equal(isNearChatBottom(atContentEnd), false, "raw metrics say away");
  assert.equal(
    isNearChatBottom({ ...atContentEnd, spacerHeight: 500 }),
    false,
    "excluding only the run spacer still says away",
  );
  assert.equal(
    isNearChatBottom({ ...atContentEnd, spacerHeight: 680 }),
    true,
    "both spacers excluded: content end reached",
  );
  // Scrolled up past the proximity threshold stays away even with both excluded.
  assert.equal(isNearChatBottom({ ...atContentEnd, scrollTop: 900, spacerHeight: 680 }), false);
});

test("explicit upward input disengages the scroll magnet during a session transition", () => {
  const decision = {
    previousScrollTop: 900,
    currentScrollTop: 800,
    now: 1_000,
    userIntentUntil: 1_500,
    sessionChangeIgnoreUntil: 2_000,
  };

  assert.equal(shouldDisengageScrollMagnet(decision), true, "explicit input must beat the transition guard");
  assert.equal(
    shouldDisengageScrollMagnet({ ...decision, userIntentUntil: 999 }),
    false,
    "synthetic scrolls remain ignored during the transition",
  );
  assert.equal(
    shouldDisengageScrollMagnet({ ...decision, now: 2_000, userIntentUntil: 999 }),
    true,
    "upward movement is trusted again after the transition",
  );
  assert.equal(shouldDisengageScrollMagnet({ ...decision, currentScrollTop: 950 }), false);
});

test("upward key and touch intent are classified without intercepting editor keys", () => {
  assert.equal(isUpwardScrollKey("ArrowUp"), true);
  assert.equal(isUpwardScrollKey("PageUp"), true);
  assert.equal(isUpwardScrollKey("Home"), true);
  assert.equal(isUpwardScrollKey("ArrowDown"), false);
  assert.equal(isUpwardTouchGesture(100, 107), false);
  assert.equal(isUpwardTouchGesture(100, 108), true);
  assert.equal(isUpwardTouchGesture(100, 80), false);
  assert.equal(isUpwardTouchGesture(null, 120), false);
});
