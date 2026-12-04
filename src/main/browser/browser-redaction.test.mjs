import assert from "node:assert/strict";
import test from "node:test";

import { redactBrowserText, redactBrowserUrl } from "./browser-redaction.ts";

test("preserves client-side hash routes in Browser URLs", () => {
  assert.equal(
    redactBrowserUrl("http://192.168.8.185:8090/#/clearAllocateOtherAverage"),
    "http://192.168.8.185:8090/#/clearAllocateOtherAverage",
  );
  assert.equal(
    redactBrowserUrl("https://example.com/#/rooms?floor=2&status=clean"),
    "https://example.com/#/rooms?floor=2&status=clean",
  );
});

test("redacts sensitive hash query parameters without dropping the route", () => {
  assert.equal(
    redactBrowserUrl("https://example.com/#/callback?access_token=secret&view=rooms"),
    "https://example.com/#/callback?access_token=%3Credacted%3E&view=rooms",
  );
  assert.equal(
    redactBrowserUrl("https://example.com/callback#access_token=secret&expires_in=3600"),
    "https://example.com/callback#access_token=%3Credacted%3E&expires_in=3600",
  );
});

test("keeps credential and query redaction while preserving the hash route", () => {
  assert.equal(
    redactBrowserUrl("https://user:pass@example.com/path?token=secret&view=1#/route"),
    "https://example.com/path?token=%3Credacted%3E&view=1#/route",
  );
});

test("redacts URLs embedded in Browser text without removing safe hash routes", () => {
  assert.equal(
    redactBrowserText(
      "Open https://example.com/#/rooms?floor=2 then https://example.com/#/callback?token=secret",
      8_192,
    ),
    "Open https://example.com/#/rooms?floor=2 then https://example.com/#/callback?token=<redacted>",
  );
});

test("keeps malformed Browser URL fallback behavior", () => {
  assert.equal(redactBrowserUrl("about:blank"), "about:blank");
  assert.equal(redactBrowserUrl("not a url"), "about:blank");
});
