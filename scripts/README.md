# Scripts index

Hand-maintained navigation index for `scripts/*.mjs`. When you add a
`test:e2e:*` alias or register a smoke scenario, update this file in the same
change — `npm run check:e2e-index` fails on drift between the registry
(`src/smoke/scenario-registry.ts`), the aliases in `package.json`, and this
index.

## E2E scenarios (Electron smoke)

Default run (all registered scenarios except execution recovery, in registry
order):

```bash
npm run smoke
```

Run a single scenario by stable domain name. Repeatable and comma-separated
forms are both accepted; names are validated before building or launching
Electron, and an unknown name fails immediately listing the valid names:

```bash
node scripts/smoke-electron.mjs --only panel
node scripts/smoke-electron.mjs --only panel,mcp
npm run test:e2e:panel
```

Later scenarios depend on earlier ones (renderer checks need the host
fixtures; panel/MCP checks need the loaded renderer), so `--only <name>` runs
that scenario plus every earlier scenario as setup. Execution recovery is
also available through its legacy flag, which runs the full default set plus
the recovery scenario:

```bash
npm run test:execution-recovery   # legacy: --execution-recovery
```

| Scenario                    | Alias                         | Purpose                                                                                                                         |
| --------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `--only host`               | `test:e2e:host`               | Host RPC/toolchain ack, git, files, skills, watch, worktree checks (`src/smoke/host-checks.ts`)                                 |
| `--only renderer`           | `test:e2e:renderer`           | Renderer load, settings/chat appearance, channels, HTML preview, session stats (host-checks.ts)                                 |
| `--only panel`              | `test:e2e:panel`              | Right-panel tab pointer checks (`src/smoke/panel-tab-checks.ts`)                                                                |
| `--only mcp`                | `test:e2e:mcp`                | MCP UI checks including session-tools, shell-settings, and presentation sub-checks (`src/smoke/mcp-ui-checks.ts`)               |
| `--only execution-recovery` | `test:e2e:execution-recovery` | Host crash/restart recovery (`src/smoke/execution-recovery-checks.ts`); same scenario as the legacy `--execution-recovery` flag |

The `mcp` scenario bundles its sub-checks internally; session-tools,
shell-settings, settings-reference capture, and MCP presentation are not
standalone scenarios and have no separate aliases.

## Independent E2E scripts

These build and launch their own Electron/process harnesses instead of using
the smoke launcher. Legacy command names remain unchanged.

| Script                                    | Alias                                                       | Purpose                               |
| ----------------------------------------- | ----------------------------------------------------------- | ------------------------------------- |
| `test-browser-agent-e2e.mjs`              | `test:e2e:browser-agent` (legacy: `test:browser-agent-e2e`) | Real Agent browser E2E harness        |
| `test-herdr-e2e.mjs`                      | `test:e2e:herdr` (legacy: `test:herdr-e2e`)                 | Herdr E2E                             |
| `test-herdr-windows-e2e.mjs`              | `test:e2e:herdr-windows` (legacy: `test:herdr-windows-e2e`) | Windows Herdr integration             |
| `test-herdr-desktop-e2e.mjs`              | `test:e2e:herdr-desktop` (legacy: `test:herdr-desktop-e2e`) | Desktop Herdr E2E (builds first)      |
| `test-browser-electron.mjs`               | `test:browser-electron`                                     | Browser Electron integration harness  |
| `test-managed-process-workflows.mjs`      | `test:managed-process-workflows`                            | Managed-process development workflows |
| `test-managed-process-flood.mjs`          | `test:managed-process-flood`                                | Managed-process flood/stress          |
| `test-managed-process-frameworks.mjs`     | `test:managed-process-frameworks`                           | Managed-process framework matrix      |
| `test-windows-managed-process-helper.mjs` | `test:windows-managed-helper`                               | Windows managed-process helper suite  |
| `test-windows-powershell.mjs`             | `test:windows-powershell`                                   | Windows PowerShell tests              |
| `test-windows-nsis-upgrade.mjs`           | `test:windows-nsis-upgrade`                                 | Windows NSIS upgrade test             |

## Release / check gates

| Script                                      | Alias                                  | Purpose                                                                                      |
| ------------------------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------- |
| `verify.mjs`                                | `verify`                               | Full release gate: format, lint, typecheck, tests, checks, build, smoke, browser E2E         |
| `check-e2e-index.mjs`                       | `check:e2e-index`                      | Drift check: scenario registry vs `test:e2e:*` aliases vs this index (fast, no Electron)     |
| `check-architecture.mjs`                    | `check:architecture`                   | Module boundaries and structure (`architecture-checker.mjs`, `architecture-policy.mjs`)      |
| `check-contract-coverage.mjs`               | `check:contract`                       | Contract coverage                                                                            |
| `check-dependency-contract.mjs`             | `check:dependencies`                   | Dependency contract                                                                          |
| `check-desktop-security.mjs`                | —                                      | Desktop security invariants                                                                  |
| `check-i18n` via `check-renderer-i18n.mjs`  | `check:i18n`, `check:browser-i18n`     | Renderer i18n invariants (`renderer-i18n-checker.mjs`)                                       |
| `check-renderer-theme.mjs`                  | `check:renderer-theme`                 | Renderer visual contract                                                                     |
| `check-pi-compatibility.mjs`                | `check:pi-compat`                      | Pi runtime compatibility                                                                     |
| `check-models-config.mjs`                   | `check:models-config`                  | Models config check                                                                          |
| `check-toolchain-contract.mjs`              | `check:toolchain-contract`             | Toolchain contract safety                                                                    |
| `verify-toolchain-catalog.mjs`              | `check:toolchain-catalog`              | Toolchain catalog (offline)                                                                  |
| `verify-toolchain-catalog-upstream.mjs`     | `check:toolchain-catalog:upstream`     | Toolchain catalog vs upstream                                                                |
| `check-production-artifacts.mjs`            | `check:production-artifacts`           | Production artifact isolation                                                                |
| `verify-packaged-toolchains.mjs`            | `check:packaged-toolchains`            | Packaged toolchain verification                                                              |
| `verify-windows-helper-reproducibility.mjs` | `check:windows-helper-reproducibility` | Windows helper reproducibility                                                               |
| `verify-windows-sbom.mjs`                   | `check:windows-sbom`                   | Windows SBOM verification                                                                    |
| `verify-update-metadata.mjs`                | —                                      | Update metadata verification                                                                 |
| `test.mjs`                                  | `test`, `test:changed`                 | Unit test runner (`test-runner.mjs`); `--changed` maps changed files via `changed-tests.mjs` |

## Build / dev

| Script                                                   | Alias                                   | Purpose                                                                         |
| -------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------- |
| `dev.mjs`                                                | `dev`                                   | Development launch                                                              |
| `build.mjs`                                              | `build`                                 | Full build                                                                      |
| `build-main.mjs`                                         | `build:main`                            | Main-process build                                                              |
| `build-relay.mjs`                                        | —                                       | Relay build                                                                     |
| `build-windows-managed-helper.mjs`                       | `build:windows-helper`                  | Windows managed-process helper build                                            |
| `build-windows-sbom.mjs` via `generate-windows-sbom.mjs` | `build:windows-sbom`                    | Generate Windows SBOM                                                           |
| `build-mac-release.mjs`                                  | `dist:mac:signed`, `dist:mac:notarized` | macOS release builds                                                            |
| `package-desktop.mjs`                                    | `pack`, `dist`                          | Desktop packaging                                                               |
| `prepare-bundled-tools.mjs`                              | `prepare:bundled-tools`                 | Prepare bundled search tools                                                    |
| `bench-sessions.mjs`                                     | `bench:sessions`                        | Session benchmarks                                                              |
| `ci-downloads.mjs`                                       | —                                       | Download Electron/toolchains for CI                                             |
| `ci-github-fetch.mjs`                                    | —                                       | GitHub fetch helper for CI                                                      |
| `test-tsup-watch.mjs`                                    | `test:build-watch`                      | tsup watch-mode test                                                            |
| `smoke-electron.mjs`                                     | `smoke`                                 | Smoke launcher: builds and launches the Electron smoke bundle (see E2E section) |

Internal helpers shared by the scripts above (not entry points): `process-utils.mjs`,
`test-bundle.mjs`, `test-timing.mjs`, `smoke-scenarios.mjs` (reads the smoke
scenario registry for the launcher and index checker), `bundled-tools-targets.mjs`,
`pi-builder-config.mjs`, `pi-packaging.mjs`, `pi-runtime-contract.mjs`,
`herdr-e2e-safety.mjs`, `windows-helper-pe.mjs`.
