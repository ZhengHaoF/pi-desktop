# Official Account & Auto-Link Protocol Contract

Single source of truth for the official email+password account system across:
- `server/` (Relay + Auth HTTP API + SQLite store + SMTP mailer)
- `src/contract/`, `src/preload/`, `src/main/`, `src/agent-host/` (Desktop core)
- `src/renderer/` (Desktop UI & i18n)
- `mobile/` (Android Flutter client)

## Decisions (Frozen)

1. **Deployment boundary**: Official multi-user account service (`mode: "official"`), while preserving `mode: "lan"` and `mode: "custom"` (pairing code / QR code fallback).
2. **Sync depth**: Account handles identity, device registration, online discovery, and same-account auto-linking (Plan A, online sync via existing E2EE peer plane). No cloud storage of sessions/projects.
3. **Login method**: Email + password. **Email verification is MANDATORY before login succeeds** (`403 email_not_verified`).
4. **Trust default**: Newly logged-in devices on the same account automatically join and mutually trust each other (`linked: true`).
5. **Settings sync (including API keys)**: In `official` mode, authenticated same-account peers may pull settings (including `includeSecrets: true`) **without requiring a manual 5-minute grant on the source machine**. Manual grant stays intact for `lan` / `custom`.
6. **Secrets hygiene**: Never hardcode SMTP credentials in source code or docs. Configure purely via environment variables.

## Environment Variables (`server/`)

```env
# Enable official account mode (defaults to false for backwards compatibility)
RELAY_AUTH_ENABLED=true
# SQLite database path (node:sqlite DatabaseSync; defaults to <dirname(RELAY_STATE_PATH)>/accounts.sqlite)
RELAY_AUTH_DB_PATH=/path/to/accounts.sqlite
# Public base URL used in verification/reset email links (e.g. https://relay.example.com)
RELAY_PUBLIC_URL=https://relay.example.com
# Max non-revoked devices per account (matches PEER_PLANE_MAX_PEERS = 16)
RELAY_MAX_DEVICES_PER_USER=16
# Token lifetimes (ms)
RELAY_ACCESS_TOKEN_TTL_MS=3600000
RELAY_REFRESH_TOKEN_TTL_MS=2592000000
RELAY_EMAIL_TOKEN_TTL_MS=86400000

# SMTP (QQ Mail example: smtp.qq.com, port 465, secure=true; NEVER commit real SMTP_PASS)
SMTP_HOST=smtp.qq.com
SMTP_PORT=465
SMTP_SECURE=true
SMTP_USER=
SMTP_PASS=
SMTP_FROM=
```

Desktop default official server URL:
- Read from `process.env.PI_OFFICIAL_ACCOUNT_URL` or user override `remoteControl.accountApiUrl`, falling back to `"https://relay.infocloud.top"` (constant `DEFAULT_OFFICIAL_ACCOUNT_URL`).
- Derived WebSocket URL: convert `http://` -> `ws://`, `https://` -> `wss://`, strip trailing `/`, append `/ws`.

## HTTP API (`server/`)

All requests/responses use `application/json; charset=utf-8` (except convenience `GET /verify-email?token=...` which returns HTML).
Authenticated endpoints accept `Authorization: Bearer <accessToken>`.

Error body format:
```json
{ "error": { "code": "string_code", "message": "Human readable message" } }
```

### Shared Device Object
```ts
export interface AccountDeviceDTO {
  deviceId: string;
  role: "host" | "device";
  label?: string;
  e2eePublicKey?: string;
  online: boolean;
  lastSeenAt?: number;
  createdAt: number;
}
```

### Shared User Object
```ts
export interface AccountUserDTO {
  id: string;
  email: string;
  emailVerified: boolean;
  createdAt: number;
}
```

### Endpoints

1. `POST /v1/auth/register`
   - Body: `{ email: string, password: string }` (password >= 8 chars, <= 128 chars)
   - Behavior: normalize email lowercase; create unverified user; hash password with `scryptSync` + 16-byte random salt; create `verify` email token; send verification email.
   - Response `201`: `{ ok: true, user: AccountUserDTO, verificationRequired: true }`
   - Errors: `400 invalid_input`, `409 email_exists`, `429 rate_limited`, `503 mailer_unavailable`

2. `POST /v1/auth/verify-email`
   - Body: `{ token: string }`
   - Behavior: verify token hash, unexpired, unconsumed; mark `email_verified_at`.
   - Response `200`: `{ ok: true, verified: true }`
   - Errors: `400 invalid_token`

3. `GET /verify-email?token=...`
   - Behavior: same verification logic, returns friendly HTML page telling user they can return to Pi Desktop / Android app and sign in.

4. `POST /v1/auth/resend-verification`
   - Body: `{ email: string }`
   - Behavior: if user exists and is unverified, issue fresh `verify` token and send email (always return `200` to avoid user enumeration unless rate-limited).
   - Response `200`: `{ ok: true }`

5. `POST /v1/auth/login`
   - Body:
     ```json
     {
       "email": "user@example.com",
       "password": "secretpassword",
       "deviceId": "host-xxxx",
       "role": "host",
       "label": "My PC",
       "e2eePub": "<base64url raw 32-byte X25519 key (optional for device, required for host)>"
     }
     ```
   - Behavior:
     - Verify email + password (timing-safe). If wrong -> `401 invalid_credentials`.
     - If `email_verified_at` is null -> `403 email_not_verified`.
     - Enforce `RELAY_MAX_DEVICES_PER_USER` for non-revoked distinct devices (`409 device_limit_reached`).
     - Upsert device record (`id`, `user_id`, `role`, `label`, `e2ee_public_key`, clear `revoked_at`, rotate `device_token_hash`). Note: if `deviceId` belongs to another user, reject with `409 device_id_conflict`!
     - If this is a brand-new device for the account, fire-and-forget `sendNewDeviceAlertEmail`.
     - Issue `accessToken` (short-lived), `refreshToken` (long-lived, rotatable), `deviceToken` (long-lived for WS `hello`).
     - Broadcast `account.devices.changed` to online peers of this user.
   - Response `200`:
     ```json
     {
       "user": { "id": "...", "email": "...", "emailVerified": true, "createdAt": 0 },
       "accessToken": "...",
       "accessTokenExpiresAt": 0,
       "refreshToken": "...",
       "deviceToken": "...",
       "devices": [ /* AccountDeviceDTO[] */ ]
     }
     ```

6. `POST /v1/auth/refresh`
   - Body: `{ refreshToken: string }`
   - Behavior: verify unexpired & unrevoked refresh session & device not revoked; rotate refresh token; return new `{ accessToken, accessTokenExpiresAt, refreshToken, user }`.
   - Errors: `401 invalid_refresh_token`

7. `POST /v1/auth/logout`
   - Auth: `Authorization: Bearer <accessToken>` (or body `{ refreshToken }` fallback)
   - Behavior: revoke current device's refresh session and `device_token_hash`, close active WS for that device with `4003`, broadcast `account.devices.changed`.
   - Response `200`: `{ ok: true }`

8. `POST /v1/auth/password/forgot`
   - Body: `{ email: string }`
   - Behavior: if user exists, issue `reset` token and send reset email. Always return `200` (anti-enumeration).
   - Response `200`: `{ ok: true }`

9. `POST /v1/auth/password/reset`
   - Body: `{ token: string, newPassword: string }`
   - Behavior: verify token, update `password_hash`, **revoke ALL devices and ALL refresh sessions**, close all active WS connections for that user with `4003` (`password reset`).
   - Response `200`: `{ ok: true }`

10. `GET /v1/devices`
    - Auth: Bearer `accessToken`
    - Response `200`: `{ devices: AccountDeviceDTO[] }` (non-revoked devices of user with live `online` flag)

11. `DELETE /v1/devices/:deviceId`
    - Auth: Bearer `accessToken`
    - Behavior: mark device `revoked_at`, revoke its refresh sessions, close its live WS with `4003` (`device revoked`), broadcast `account.devices.changed`.
    - Response `200`: `{ ok: true, revoked: true }` (or `404 device_not_found`)

12. `DELETE /v1/account`
    - Auth: Bearer `accessToken`
    - Body: `{ password: string }`
    - Behavior: verify password; close all active WS with `4003` (`account deleted`); delete user, email tokens, devices, refresh sessions.
    - Response `200`: `{ ok: true }`

## WebSocket Protocol Extensions (`server/src/hub.ts`, `registry.ts`)

1. **`hello` payload auth**:
   - Both `host` and `device` may present `payload.auth = { deviceToken: "..." }`.
   - When `authEnabled` and `deviceToken` is present:
     - Look up `deviceToken` hash in `AccountStore`.
     - If missing, revoked, or user not email-verified -> close `4003` (`device revoked` or `account auth failed`).
     - Bind `peer.id = record.deviceId`, `peer.role = record.role`, `peer.userId = record.userId`.
     - If `payload.e2eePub` is valid, update `devices.e2ee_public_key`; update `label` and `last_seen_at`.
     - Broadcast `account.devices.changed` to same-account online peers.
   - When `authEnabled` and NO `deviceToken` is present:
     - Keep legacy pairing flow working when `pairingToken` / `deviceSecret` is presented (so a single server can still support legacy clients if desired), OR for `role: "host"` without `deviceToken` allow legacy host only when `authRequired` is false (default: when `authEnabled=true`, unauthenticated hosts are still allowed only for pairing-mode unless `RELAY_AUTH_REQUIRED=true`). Wait: keep `RELAY_AUTH_REQUIRED=false` default so legacy custom/pairing clients keep working on the same server, while authenticated `userId` peers only auto-route with peers sharing the EXACT same `userId`!

2. **Routing (`registry.ts`)**:
   - Add optional `userId?: string` to `PeerMeta`.
   - In `route(from, targetId)`:
     - If `from.userId` is set: `target.userId` MUST equal `from.userId` (cross-account routing is ALWAYS denied with `4002`).
     - Same-role (`host <-> host`) allowed if `(from.userId && target.userId && from.userId === target.userId)` OR `sameRoleAllowed(from.id, targetId)`.
     - Cross-role (`device <-> host`): if `from.userId` is set, only allow when `target.userId === from.userId`.

3. **`hello_ack` additions**:
   - For authenticated account peers:
     - `userId`: string
     - `hosts`: for `device` role, all non-revoked same-account `host` devices (`{ id, label?, online, lastSeenAt?, e2eePub? }`)
     - `peers`: for `host` role, all non-revoked same-account other `host` devices (`{ hostId, label?, online, pairedAt, e2eePub? }`)
     - `accountDevices`: full `AccountDeviceDTO[]` list for convenience.

4. **Server-push event `account.devices.changed`**:
   ```json
   {
     "v": 1,
     "traceId": "account.devices.changed",
     "ts": 1700000000000,
     "nonce": "...",
     "role": "relay",
     "payload": {
       "kind": "account.devices.changed",
       "devices": [ /* AccountDeviceDTO[] */ ]
     }
   }
   ```
   - Sent to every online peer belonging to `userId` on login/register, device online/offline, device revoke, logout.

5. **Existing control frames for account peers**:
   - `hosts.list` -> returns same-account `hosts` (never leaks other accounts' hosts!).
   - `peer.pair.list` -> returns same-account other `host` peers (with `e2eePub` and `online`).

6. **Close code `4003`**:
   - Reasons `"device revoked"`, `"password reset"`, `"account deleted"`, `"account auth failed"` are terminal: clients must stop auto-reconnect and transition to logged-out / re-login state.

## Desktop Contract (`src/contract/desktop.ts` & `src/preload/preload.ts`)

1. `RemoteControlConfig`:
   - `mode: "official" | "lan" | "custom"`
   - `accountApiUrl?: string`
   - `accountUserId?: string`
   - `accountEmail?: string`
   - `accountDeviceToken?: string` (trusted-process-only: NEVER persisted to `uiState`, NEVER sent to renderer!)

2. New types in `src/contract/desktop.ts`:
   ```ts
   export interface AccountUser {
     id: string;
     email: string;
     emailVerified: boolean;
     createdAt: number;
   }

   export interface AccountDevice {
     deviceId: string;
     role: "host" | "device";
     label?: string;
     e2eePublicKey?: string;
     online: boolean;
     lastSeenAt?: number;
     createdAt: number;
     isCurrentDevice?: boolean;
   }

   export interface AccountState {
     status: "logged_out" | "logged_in" | "needs_verification" | "error";
     apiUrl: string;
     user?: AccountUser;
     pendingEmail?: string;
     devices: AccountDevice[];
     lastError?: string;
   }

   export interface AccountActionResult {
     ok: boolean;
     code?: string;
     message?: string;
     state: AccountState;
   }
   ```

3. `window.piBridge` methods (preload + IPC channels `desktop:account-*`):
   - `getAccountState(): Promise<AccountState>` -> `desktop:account-state`
   - `accountRegister(input: { email: string; password: string; apiUrl?: string }): Promise<AccountActionResult>` -> `desktop:account-register`
   - `accountVerifyEmail(input: { token: string; apiUrl?: string }): Promise<AccountActionResult>` -> `desktop:account-verify-email`
   - `accountResendVerification(input: { email: string; apiUrl?: string }): Promise<AccountActionResult>` -> `desktop:account-resend-verification`
   - `accountLogin(input: { email: string; password: string; apiUrl?: string }): Promise<AccountActionResult>` -> `desktop:account-login`
   - `accountLogout(): Promise<AccountActionResult>` -> `desktop:account-logout`
   - `accountForgotPassword(input: { email: string; apiUrl?: string }): Promise<AccountActionResult>` -> `desktop:account-forgot-password`
   - `accountResetPassword(input: { token: string; newPassword: string; apiUrl?: string }): Promise<AccountActionResult>` -> `desktop:account-reset-password`
   - `accountRefreshDevices(): Promise<AccountActionResult>` -> `desktop:account-refresh-devices`
   - `accountRemoveDevice(deviceId: string): Promise<AccountActionResult>` -> `desktop:account-remove-device`
   - `accountDelete(password: string): Promise<AccountActionResult>` -> `desktop:account-delete`
   - `onAccountStateChanged(cb: (state: AccountState) => void): () => void` -> `desktop:account-state-changed`
