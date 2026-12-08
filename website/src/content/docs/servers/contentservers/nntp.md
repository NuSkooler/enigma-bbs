---
title: NNTP Server
description: "Expose message conferences and areas to newsreaders over NNTP and NNTPS."
sidebar:
    order: 5
---
## The NNTP Content Server
The NNTP *content server* provides access to publicly exposed message conferences and areas over either **secure** NNTPS (NNTP over TLS or nttps://) and/or non-secure NNTP (nntp://).

## Configuration
The following keys are available within the `contentServers.nntp` configuration block:


| Item | Required | Description |
|------|----------|-------------|
| `nntp` | No | Configuration block for non-secure NNTP. See [Non-Secure NNTP Configuration](#non-secure-configuration). |
| `nntps` | No | Configuration block for secure NNTP. See [Secure Configuration (NNTPS)](#secure-configuration-nntps) |
| `publicMessageConferences` | Yes | A map of *conference tags* to *area tags* that are publicly exposed over NNTP. <u>Anonymous users will gain read-only access to these areas</u>. |
| `allowPosts` | No | Allow posting from <u>authenticated users</u>. See [Write Access](#write-access). Default is `false`.
| `maxArticleLength` | No | With `allowPosts`, the longest article, in bytes with its headers, a client may post. A longer article is read to its end but not posted, and the client gets a `441` answer. Default is 1048576 (1 MiB). Set to `0` for no limit. A value below 16384 (16 KiB) is taken as a mistake (`64` meant as KB, say): a warning is logged and the default is used. |
| `idleTimeoutSeconds` | No | Seconds after which a connection that has sent nothing and taken nothing is closed, as is one that has taken nothing of a waiting reply for that long, whatever it sends. A client must keep taking data: progress is counted each time the connection accepts more to send, which can be megabytes at once, so a command with no output for that long can be closed too, and a client may still be reading the end of a reply when its connection is closed. Default is `600` (10 minutes); `180` to `2147483`, a value outside that is raised or lowered to it; `0` never closes an idle connection. |
| `maxLineLength` | No | Longest line accepted from a client, in bytes; a longer line closes the connection. Default is `16384` (16 KiB); a value below `1024` is raised to `1024`. |

### Non-Secure Configuration
Under `contentServers.nntp.nntp` the following configuration is allowed:

| Item | Required | Description |
|------|----------|-------------|
| `enabled` | Yes | Set to `true` to enable non-secure NNTP access. |
| `port` | No | Override the default port of `8119`. |

### Secure Configuration (NNTPS)
Under `contentServers.nntp.nntps` the following configuration is allowed:

| Item | Required | Description |
|------|----------|-------------|
| `enabled` | Yes | Set to `true` to enable secure NNTPS access. |
| `port` | No | Override the default port of `8565`. |
| `certPem` | No | Override the default certificate file path of `./config/nntps_cert.pem` |
| `keyPem` | No | Override the default certificate key file path of `./config/nntps_key.pem` |

#### Certificates and Keys
In order to use secure NNTPS, a TLS certificate and key pair must be provided. You may generate your own but most clients **will not trust** them. A certificate and key from a trusted Certificate Authority is recommended. [Let's Encrypt](https://letsencrypt.org/) provides free TLS certificates. Certificates and private keys must be in [PEM format](https://en.wikipedia.org/wiki/Privacy-Enhanced_Mail).

##### Generating a Certificate & Key Pair
An example of generating your own cert/key pair:
```bash
openssl req -newkey rsa:2048 -nodes -keyout ./config/nntps_key.pem -x509 -days 3050 -out ./config/nntps_cert.pem
```

## Write Access
:::note
An account with two-factor authentication enabled cannot log in over NNTP: NNTP has no way to ask for the second factor.
:::

Authenticated users may write messages to a group given the following are true:

1. `allowPosts` is set to `true`
2. They are connected securely (NNTPS). This is a strict requirement due to how NNTP authenticates in plain-text otherwise.
3. The authenticated user has write [ACS](../../configuration/acs.md) to the target message conference and area.

:::caution
**Not all [ACS](../../configuration/acs.md) codes can be evaluated over NNTP.** NNTP sessions do not have a traditional BBS client connection — there is no terminal, no node number, and no theme. The ACS subject is constructed with `client: null` and only the authenticated user object. Any ACS code that depends on client properties will **fail closed** (return false, denying access). Affected codes include:

| Code | Reason |
|------|--------|
| `LC` | No client to check for local connection |
| `SC` | No client session to check for TLS (use NNTPS server-level config instead) |
| `TH`, `TW` | No terminal dimensions |
| `TT` | No terminal type |
| `TM` | No theme |
| `NN` | No node number |
| `EC` | No terminal encoding |

ACS codes that only depend on **user properties** work normally over NNTP: `GM`, `ID`, `NC`, `NP`, `AA`, `AF`, `AR`, `AC`, `AP`, `UP`, `DL`, `BU`, `BD`, `NR`, `KR`, `PC`, `PV`, `AG`, `AS`.

This means if your message area ACS uses any client-dependent code, NNTP users will be denied access even if they are otherwise authorized. Design NNTP-exposed area ACS strings using only user-based codes.
:::

## Example Configuration
```hjson
contentServers: {
    nntp: {
        allowPosts: true

        publicMessageConferences: {
            fsxnet: [
                // Expose these areas of fsxNet
                "fsx_gen", "fsx_bbs"
            ]
        }

        nntp: {
            enabled: true
        }

        nntps: {
            enabled: true

            // These could point to Let's Encrypt provided pairs for example:
            certPem: /path/to/some/tls_cert.pem
            keyPem: /path/to/some/tls_private_key.pem
        }
    }
}
```
