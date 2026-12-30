import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { installDomTestEnvironment, inlinePortalPlugin } from "./ui/dom-test-env.mjs";

const stateKey = "__staticHostingPanelTestState";
globalThis[stateKey] = {
  sites: [],
  calls: [],
  openedTabs: [],
  copied: [],
};

const { StaticHostingPanel } = await importTestBundle("static-hosting-panel-test", {
  packages: "external",
  stdin: {
    contents: 'export { StaticHostingPanel } from "./StaticHostingPanel.tsx";',
    resolveDir: import.meta.dirname,
    loader: "tsx",
  },
  tsconfig: path.join(import.meta.dirname, "../../../tsconfig.renderer.json"),
  external: ["react", "react-dom", "react-dom/*", "lucide-react"],
  plugins: [
    inlinePortalPlugin,
    {
      name: "static-hosting-panel-stubs",
      setup(build) {
        build.onResolve({ filter: /^@\/(lib\/api-client|lib\/clipboard|i18n)$/ }, ({ path: id }) => ({
          path: id,
          namespace: "static-hosting-stubs",
        }));
        build.onLoad({ filter: /.*/, namespace: "static-hosting-stubs" }, ({ path: id }) => {
          if (id === "@/lib/api-client") {
            return {
              loader: "js",
              contents: `
                export const subscribe = async () => () => {};
                export const call = async (method, params) => {
                  const s = globalThis.${stateKey};
                  s.calls.push({ method, params });
                  if (method === "staticHosting.list" || method === "staticHosting.refresh") {
                    return { revision: s.calls.length, sites: s.sites };
                  }
                  if (method === "staticHosting.stop") {
                    s.sites = s.sites.filter((site) => site.siteId !== params.siteId);
                    return { ok: true };
                  }
                  if (method === "staticHosting.stopAll") {
                    const count = s.sites.length;
                    s.sites = [];
                    return { ok: true, stopped: count };
                  }
                  if (method === "staticHosting.restart") {
                    const target = s.sites.find((site) => site.siteId === params.siteId);
                    return target;
                  }
                  return {};
                };
              `,
            };
          }
          if (id === "@/lib/clipboard") {
            return {
              loader: "js",
              contents: `
                export const copyText = async (value) => {
                  globalThis.${stateKey}.copied.push(value);
                  return true;
                };
              `,
            };
          }
          return {
            loader: "js",
            contents: `export const useI18n = () => ({ language: "en-US", t: (_key, fallback) => fallback });`,
          };
        });
      },
    },
  ],
});

function fixtureSites() {
  return [
    {
      siteId: "site-other",
      label: "dist/",
      projectName: "admin-console",
      ownerSessionId: "session-other",
      ownerLabel: "Admin Check",
      rootDir: "D:\\work\\admin-console\\dist",
      url: "http://127.0.0.1:50112/",
      port: 50112,
      mode: "directory",
      liveReload: true,
      entries: [{ name: "index.html", relativePath: "index.html", url: "http://127.0.0.1:50112/index.html" }],
      createdAt: 200,
    },
    {
      siteId: "site-current",
      label: "ui-demos/",
      projectName: "pi-desktop",
      ownerSessionId: "session-current",
      ownerLabel: "UI Review",
      rootDir: "D:\\work\\pi-desktop\\ui-demos",
      url: "http://127.0.0.1:49213/",
      port: 49213,
      mode: "directory",
      liveReload: true,
      entries: [
        { name: "dashboard.html", relativePath: "dashboard.html", url: "http://127.0.0.1:49213/dashboard.html" },
        { name: "login.html", relativePath: "login.html", url: "http://127.0.0.1:49213/login.html" },
      ],
      createdAt: 100,
    },
  ];
}

test("StaticHostingPanel pins current session sites first, opens URLs directly, and supports refresh/restart/close", async () => {
  const dom = installDomTestEnvironment();
  globalThis[stateKey] = {
    sites: fixtureSites(),
    calls: [],
    openedTabs: [],
    copied: [],
  };
  globalThis.window.dispatchEvent = () => true;
  globalThis.window.piBridge = {
    browserCreateUserTab: async (input) => {
      globalThis[stateKey].openedTabs.push(input);
      return { id: `tab-${globalThis[stateKey].openedTabs.length}` };
    },
  };

  let browserOpenedCount = 0;
  let activeCount = -1;
  let renderer;

  try {
    await act(async () => {
      renderer = create(
        createElement(StaticHostingPanel, {
          currentSessionId: "session-current",
          onActiveCountChange: (count) => {
            activeCount = count;
          },
          onOpenBrowser: () => {
            browserOpenedCount += 1;
          },
        }),
      );
    });

    assert.equal(activeCount, 2);

    // Current conversation sits above Other conversations
    const headers = renderer.root.findAll(
      (node) => node.type === "div" && node.props.className === "static-hosting-group-header",
    );
    assert.equal(headers.length, 2);
    const headerText = (el) =>
      el
        .findAll((child) => child.type === "span")
        .flatMap((s) => s.children)
        .join(" ");
    assert.match(headerText(headers[0]), /Current conversation/);
    assert.match(headerText(headers[1]), /Other conversations/);

    // Main site rows each have a single Open in Browser globe button (sub-entries do NOT)
    const globeButtons = renderer.root.findAll(
      (node) => node.type === "button" && node.props["aria-label"] === "Open in Browser",
    );
    assert.equal(globeButtons.length, 2);

    // Clicking a sub-entry URL opens it in the built-in browser for currentSessionId
    const entryUrlButton = renderer.root
      .findAll((node) => node.type === "button" && node.props.className?.includes("static-hosting-url-btn"))
      .find((node) => node.children.includes("http://127.0.0.1:49213/dashboard.html"));
    assert.ok(entryUrlButton);
    await act(async () => {
      entryUrlButton.props.onClick();
    });
    assert.equal(globalThis[stateKey].openedTabs.length, 1);
    assert.deepEqual(globalThis[stateKey].openedTabs[0], {
      url: "http://127.0.0.1:49213/dashboard.html",
      ownerSessionId: "session-current",
      activate: true,
    });
    assert.equal(browserOpenedCount, 1);

    // Manual refresh calls staticHosting.refresh
    const refreshBtn = renderer.root.find(
      (node) => node.type === "button" && node.props["aria-label"] === "Refresh entries and reload previews",
    );
    await act(async () => {
      refreshBtn.props.onClick();
    });
    assert.ok(globalThis[stateKey].calls.some((c) => c.method === "staticHosting.refresh"));

    // Restart calls staticHosting.restart
    const restartBtn = renderer.root.findAll(
      (node) => node.type === "button" && node.props["aria-label"] === "Restart",
    )[0];
    await act(async () => {
      restartBtn.props.onClick();
    });
    assert.ok(
      globalThis[stateKey].calls.some(
        (c) => c.method === "staticHosting.restart" && c.params?.siteId === "site-current",
      ),
    );

    // Close & remove stops and removes the entry from the list
    const closeBtn = renderer.root.findAll(
      (node) => node.type === "button" && node.props["aria-label"] === "Close and remove",
    )[0];
    await act(async () => {
      closeBtn.props.onClick();
    });
    assert.equal(activeCount, 1);
    const remainingRows = renderer.root.findAll(
      (node) => node.type === "div" && node.props.className === "static-hosting-site-row",
    );
    assert.equal(remainingRows.length, 1);
    assert.equal(remainingRows[0].props["data-site-id"], "site-other");

    // Search filter hides non-matching site
    const searchInput = renderer.root.find((node) => node.type === "input");
    await act(async () => {
      searchInput.props.onChange({ target: { value: "does-not-exist" } });
    });
    assert.equal(
      renderer.root.findAll((node) => node.type === "div" && node.props.className === "static-hosting-site-row").length,
      0,
    );
  } finally {
    await act(async () => {
      renderer?.unmount();
    });
    delete globalThis.window.piBridge;
    dom.restore();
  }
});
