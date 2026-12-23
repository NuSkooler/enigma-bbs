---
title: REST API
description: "The JSON REST API for message bases, file areas, users and system information."
sidebar:
    order: 3
---
ENiGMA½ includes a built-in REST API served under `/_enig/api/v1/`. It exposes message bases, file areas, user profiles, and system information over JSON, enabling third-party clients, bots, and integrations to interact with your BBS programmatically.

The API requires the [Web Server](./web-server.md) to be enabled.

## Enabling the API

The API is a [web handler](./web-handlers.md), switched on in `contentServers.web.handlers` in `config.hjson`:

```hjson
contentServers: {
    web: {
        handlers: {
            restApi: {
                enabled: true
            }
        }
    }
}
```

Its settings, everything below, go in a separate `restApi` block directly inside `contentServers.web`, beside `handlers` rather than inside it:

```hjson
contentServers: {
    web: {
        handlers: {
            restApi: {
                enabled: true
            }
        }

        restApi: {
            corsAllowedOrigins: [ "https://my-bbs-frontend.example.com" ]
        }
    }
}
```

:::caution
Settings placed inside `handlers.restApi` are ignored: only `enabled` is read from there.
:::

## Authentication

The API supports two authentication schemes. Both are accepted on the same `Authorization` header or dedicated header.

### JWT Bearer Tokens (interactive sessions)

Obtain a short-lived access token by posting credentials to `/auth/login`. The response includes a `Bearer` token valid for 15 minutes and an HttpOnly `refresh` cookie valid for 30 days.

```
POST /_enig/api/v1/auth/login
Content-Type: application/json

{ "username": "sysop", "password": "hunter2" }
```

#### Accounts with two-factor authentication (2FA/OTP)

For an account with 2FA enabled, a right password is not a login yet. `/auth/login` answers `401` with a challenge in place of the token, and no refresh cookie:

```json
{
    "type": "/_enig/api/v1/errors/otp-required",
    "title": "Second Factor Required",
    "status": 401,
    "detail": "A one-time password (2FA/OTP) is required",
    "otpRequired": true,
    "challenge": "<challenge>",
    "expiresIn": 300
}
```

Send the challenge back with a code from the user's authenticator app, or one of their backup codes, to get the same answer a login without 2FA gets:

```
POST /_enig/api/v1/auth/login/otp
Content-Type: application/json

{ "challenge": "<challenge>", "otp": "123456" }
```

A wrong password gets the usual `401` without `otpRequired`, so the challenge only comes after a right one. A wrong code counts as a failed login, as on the terminal (`users.failedLogin.lockAccount`), and gets `401` with `otpRequired` and the same challenge back while it has tries left: `users.failedLogin.disconnect` wrong codes in all (3 if that is `0`). A challenge is used once and lasts 5 minutes. Once it is used up, has expired, or the account has been locked or disabled meanwhile, the answer is `401` without `otpRequired`: log in again from the password. Whatever `lockAccount` is set to, an account that gets 10 wrong codes within 15 minutes has its codes refused, the right one too, with that same `401`, until those 15 minutes are up; a successful login clears the count. An account has at most 3 challenges under way: a fourth drops its oldest. Challenges are kept in memory, so a restart drops the logins under way. `/auth/login/otp` has its own per-IP rate limit, with the login's budget (10 requests per 15 minutes), so a 2FA login does not spend two of the login's.

Pass the access token on subsequent requests:

```
Authorization: Bearer <accessToken>
```

Refresh silently before the access token expires:

```
POST /_enig/api/v1/auth/refresh
```

Log out (revokes the refresh cookie):

```
POST /_enig/api/v1/auth/logout
```

The refresh cookie is scoped to `/_enig/api/v1/auth`, so browsers send it to
both refresh and logout. Login and refresh also expire the legacy cookie that
was restricted to `/auth/refresh`. After upgrading, refresh an existing session
once or log in again before logging out. Logout clears both cookie paths, but
can only revoke a refresh token included in its request. Already-issued access
tokens remain valid until their normal expiration. Clients must process all
`Set-Cookie` headers returned by login, refresh and logout.

Refresh, and every call made with an API key, requires an account that can
still log in: a disabled, inactive or locked account is refused. `oputil user
disable`, `lock` and `deactivate` also revoke the account's refresh tokens and
API keys.

### API Keys (automated / programmatic access)

API keys are long-lived tokens suitable for bots, scripts, and integrations. Generate them with `oputil`:

```bash
# Generate a read-only key for user "sysop"
./oputil.js rest api-key generate sysop --label "Discord bot" --scope read

# Generate a read+write key
./oputil.js rest api-key generate sysop --label "Upload bot" --scope read,write

# List all keys (optionally filter by user)
./oputil.js rest api-key list
./oputil.js rest api-key list sysop

# Revoke a key by its numeric ID
./oputil.js rest api-key revoke 3
```

Pass the key on requests via:

```
X-Enigma-API-Key: <rawKey>
```

Valid scope values are `read`, `write`, and `read,write`.

## Endpoints

### Auth

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/auth/login` | None | Exchange credentials for JWT access token + refresh cookie |
| `POST` | `/auth/login/otp` | Challenge | Second step of a 2FA login: challenge + code for the access token + refresh cookie |
| `POST` | `/auth/refresh` | Refresh cookie | Rotate access token |
| `POST` | `/auth/logout` | Refresh cookie | Revoke refresh token |

### System

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/system/info` | Public¹ | Board name, version (X.Y.Z), node count |
| `GET` | `/system/nodes` | Required¹ | Active node list |
| `GET` | `/system/last-callers` | Public¹ | Recent login history |
| `GET` | `/system/stats` | Public¹ | Total user count |

### Messages

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/messages/conferences` | ACS | List accessible conferences |
| `GET` | `/messages/conferences/:confTag` | ACS | Conference detail + area list |
| `GET` | `/messages/areas/:areaTag` | ACS | Area detail |
| `GET` | `/messages/areas/:areaTag/messages` | ACS | Cursor-paginated message list |
| `POST` | `/messages/areas/:areaTag/messages` | ACS write | Post a message |
| `GET` | `/messages/:uuid` | ACS | Full message body + FTN metadata |
| `DELETE` | `/messages/:uuid` | Auth | Delete own message (or any, if sysop) |

ActivityPub internal areas and private mail are always blocked regardless of auth or ACS.

### Files

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/files/areas` | ACS | List accessible file areas |
| `GET` | `/files/areas/:areaTag` | ACS | Area detail |
| `GET` | `/files/areas/:areaTag/files` | ACS | Cursor-paginated file list |
| `POST` | `/files/areas/:areaTag` | ACS write | Upload a file (multipart/form-data) |
| `GET` | `/files/:fileId` | ACS | File metadata |
| `GET` | `/files/:fileId/download` | ACS | Stream file download |

#### Uploading a file

The body of `POST /files/areas/:areaTag` has one file part and an optional `desc` text field. When `desc` is given it replaces the description taken from the archive or the file name. Terminal control sequences are removed from it (pipe codes, color codes and line breaks are kept), and it is limited to 4096 characters.

A file that is already on the board is refused with `409 Conflict`. The `detail` of the response names the existing entries the uploader is allowed to read.

### Users

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/users/me` | Required | Own profile |
| `PUT` | `/users/me` | Required | Update own profile |
| `GET` | `/users/:username` | Required | Public profile (extended view for sysops) |

## Public Access

By default all endpoints (except the explicitly public system endpoints) require authentication. You can expose message conferences and file areas to unauthenticated callers via the `publicAccess` configuration. **ACS still applies for authenticated users** — `publicAccess` only grants anonymous read access to specific areas.

```hjson
restApi: {
    messages: {
        publicAccess: {
            // Expose all areas in the "local" conference except "private*" tags
            local: {
                include: ["*"]
                exclude: ["private*"]
            }
        }
    }

    files: {
        publicAccess: {
            // Expose the "local_flat" file area publicly
            local_flat: {
                include: ["*"]
            }
        }
    }
}
```

## CORS

Cross-Origin Resource Sharing headers are off by default. To allow browser-based clients:

```hjson
restApi: {
    corsAllowedOrigins: ["https://my-bbs-frontend.example.com"]
}
```

Set to `["*"]` to allow any origin (suitable only for fully public read endpoints).

## stripAnsi Query Parameter

Text fields such as message bodies, file descriptions, and area descriptions may contain ANSI escape sequences and [pipe codes](../../art/colour-codes.md). By default the API strips both before returning them, leaving what a caller would see as text: a colour code or a known MCI code such as `|UN` is removed, an unknown `|ZZ` stays, and `|CF05` becomes five spaces (never more than the code is long). Pass `?stripAnsi=false` to receive the raw content:

```
GET /_enig/api/v1/messages/areas/local_general/messages?stripAnsi=false
GET /_enig/api/v1/files/areas/local_flat/files?stripAnsi=false
```

Fields affected: `body`, `subject`, `desc`, `descLong`, and conference/area `desc`.

## Pagination

List endpoints return a standard pagination envelope:

```json
{
  "data": [ ... ],
  "pagination": {
    "next": "<opaque cursor string or null>"
  }
}
```

Pass the cursor as `?cursor=<value>` on the next request. Control page size with `?limit=N` (max 100, default 25).

## Error Responses

Errors follow [RFC 7807 Problem Details](https://www.rfc-editor.org/rfc/rfc7807):

```json
{
  "type": "/_enig/api/v1/errors/404",
  "title": "Not Found",
  "status": 404,
  "detail": "Area 'unknown_tag' not found"
}
```

## OpenAPI Specification

A full **[API reference](/api/)** is generated from the OpenAPI 3.1 specification, covering every endpoint, its parameters, schemas and example responses.

The specification itself lives at [`website/src/api/openapi.yaml`](https://github.com/NuSkooler/enigma-bbs/blob/master/website/src/api/openapi.yaml) if you would rather generate a client from it. It is checked against the routes the server actually registers on every build, so it cannot silently fall behind the implementation.

## Configuration Reference

`enabled` lives under `contentServers.web.handlers.restApi`; every other key lives under `contentServers.web.restApi` in `config.hjson`:

| Key | Required | Description |
|-----|----------|-------------|
| `handlers.restApi.enabled` | Yes | Set to `true` to enable the REST API. |
| `corsAllowedOrigins` | No | Array of allowed CORS origins. Default `[]` (no CORS headers). Use `["*"]` for open access. |
| `jwtSecret` | No | Override the auto-generated JWT signing secret. Useful for multi-node setups sharing a secret. |
| `system.public.info` | No | Make `GET /system/info` public. Default `true`. |
| `system.public.nodes` | No | Make `GET /system/nodes` public. Default `false`. |
| `system.public.last-callers` | No | Make `GET /system/last-callers` public. Default `true`. |
| `system.public.stats` | No | Make `GET /system/stats` public. Default `true`. |
| `messages.publicAccess` | No | Map of conference tags to `{ include, exclude }` glob arrays for anonymous read access. |
| `files.publicAccess` | No | Map of area tags to `{ include, exclude }` glob arrays for anonymous read access. |

---

¹ Default visibility; override via `system.public.*` config keys.
