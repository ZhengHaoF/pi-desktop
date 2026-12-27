import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";
import { readFileSync, existsSync } from "fs";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(path.resolve(__dirname, "package.json"), "utf8")) as {
  version: string;
  dependencies?: Record<string, string>;
};

function readPiVersion(): string {
  const packagePath = path.resolve(__dirname, "node_modules/@earendil-works/pi-coding-agent/package.json");
  const expected = pkg.dependencies?.["@earendil-works/pi-coding-agent"];
  if (!expected || !/^\d+\.\d+\.\d+$/.test(expected)) {
    throw new Error("@earendil-works/pi-coding-agent must be an exact dependency");
  }
  if (!existsSync(packagePath)) {
    throw new Error(`Missing installed Pi package: ${packagePath}`);
  }
  const piPkg = JSON.parse(readFileSync(packagePath, "utf8")) as { version?: string };
  if (piPkg.version !== expected) {
    throw new Error(`Installed Pi version ${piPkg.version ?? "unknown"} does not match package.json ${expected}`);
  }
  return piPkg.version;
}

const piVersion = readPiVersion();

export default defineConfig({
  root: path.resolve(__dirname, "src/renderer"),
  plugins: [react()],
  base: "./",
  envPrefix: ["VITE_"],
  define: {
    // Renderer version constants. Keep these aligned with app-version.ts.
    "import.meta.env.VITE_APP_VERSION": JSON.stringify(pkg.version),
    "import.meta.env.VITE_PI_VERSION": JSON.stringify(piVersion),
    // Guard any accidental process.env.* left in migrated Next.js code
    "process.env.NEXT_PUBLIC_APP_VERSION": JSON.stringify(pkg.version),
    "process.env.NEXT_PUBLIC_PI_VERSION": JSON.stringify(piVersion),
    "process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV ?? "development"),
  },
  resolve: {
    alias: [
      // esbuild drops a variable declaration when it both minifies xterm 6.0's ESM entry and lowers it to
      // Vite's default es2020 target; the next DECRQM query (Vim sends one) then stops all terminal output.
      // Only redirect the package itself, leaving the CSS and add-ons untouched.
      { find: /^@xterm\/xterm$/, replacement: path.resolve(__dirname, "node_modules/@xterm/xterm/lib/xterm.js") },
      { find: "@", replacement: path.resolve(__dirname, "src/renderer") },
      { find: "@contract", replacement: path.resolve(__dirname, "src/contract") },
      { find: "@shared", replacement: path.resolve(__dirname, "src/shared") },
    ],
  },
  server: {
    // Bind IPv4 loopback explicitly: on Windows "localhost" may resolve to ::1 first,
    // and Vite binds a single address (so IPv4-only loopback fails when ::1 is unusable).
    // Both http://localhost:5714 and http://127.0.0.1:5714 remain reachable.
    host: "127.0.0.1",
    port: 5714,
    strictPort: true,
    watch: {
      // The renderer only needs src/** (root + contract/shared imports).
      // On Windows, watching the repo-root config files (package.json,
      // tsconfig.json, vite.config.ts) makes chokidar watch the whole repo,
      // so edits under mobile/ (Flutter app) or other top-level dirs fired
      // a full page reload in the dev window. Ignore everything outside src/.
      ignored: [
        "**/mobile/**",
        "**/packages/**",
        "**/server/**",
        "**/scripts/**",
        "**/native/**",
        "**/website/**",
        "**/prototypes/**",
        "**/docs/**",
        "**/scratch/**",
        "**/build/**",
        "**/dist/**",
        "**/dist-mobile/**",
      ],
    },
  },
  build: {
    outDir: path.resolve(__dirname, "out/renderer"),
    emptyOutDir: true,
    sourcemap: true,
  },
});
