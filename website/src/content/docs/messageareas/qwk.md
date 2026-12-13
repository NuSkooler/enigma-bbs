---
title: QWK Support
description: "QWK and QWK-Net packet import and export, conference mapping, and tested offline readers."
sidebar:
    order: 7
---

## QWK and QWK-Net Style Networks
As like all other networks such as FidoNet-Style (FTN) networks, ENiGMA½ considers QWK external to the system but can import and export the format.

### Supported Standards
QWK must be considered a semi-standard as there are many implementations. What follows is a short & incomplete list of such standards ENiGMA½ supports:
* The basic [QWK packet format](https://web.archive.org/web/20241218182857/http://fileformats.archiveteam.org/wiki/QWK).
* [QWKE extensions](https://github.com/wwivbbs/wwiv/blob/master/specs/qwk/qwke.txt).
* [Synchronet BBS style extensions](http://wiki.synchro.net/ref:qwk) such as `HEADERS.DAT`, `@` kludges, and UTF-8 handling.


### Configuration
QWK configuration occurs in the `messageNetworks.qwk` config block of `config.hjson`. As QWK wants to deal with conference numbers and ENiGMA½ uses area tags (conferences and conference tags are only used for logical grouping), a mapping can be made.

:::note
During a regular, non QWK-Net exports, conference numbers can be auto-generated. Note that for QWK-Net style networks, you will need to create mappings however.
:::

Example:
```hjson
{
    messageNetworks: {
        qwk: {
            bbsID: MYBBS            // this board's QWK-ID; default ENIGMA
            areas: {
                general: {          // local ENiGMA½ area tag
                    conference: 1   // conference number to map to
                }
            }
        }
    }
}
```

`bbsID` is the board's QWK-ID. It names the packets callers download (`MYBBS.QWK`) and the messages file in them, so it has to be one offline readers and hubs accept: 1 to 8 letters and digits, starting with a letter. It is written in upper case whatever case it is given in. A QWK-ID that does not fit is reported when the configuration loads and by `./oputil.js config validate`.

### QWK Networking (node)
ENiGMA½ can be a node of a QWK network such as DOVE-Net: it tosses the packets its hub sends (`VERT.QWK`) into local areas, and writes the new local posts of those areas into reply packets (`VERT.REP`) for the hub. This is the `qwk_net` scanner/tosser.

It works through two directories, and can move the packets to and from the hub itself over FTP (see [Polling a Hub over FTP](#polling-a-hub-over-ftp)), or leave that to something else, such as a script run on a schedule:

* `scannerTossers.qwk_net.paths.inbound`: a hub packet placed here (`VERT.QWK`, or `VERT.QW1` ... `VERT.Q99` when several wait) is tossed on the import schedule, then removed. One that cannot be read is moved to `paths.reject`, and so is one with messages that could not be stored (a database error, say): move it back to `paths.inbound` to toss it again, and what is already in is skipped as a duplicate. Another program should put a packet there in one step (copy it to another name, then rename it), so that half of one is never read.
* `scannerTossers.qwk_net.paths.outbound`: new local posts are written here as `VERT.REP` on the export schedule. While the last `VERT.REP` is still there, nothing is added to it; the next one is written once the transport has taken it. A packet is built in the system's temporary directory, then copied here under a hidden name (`.VERT.REP.<id>.part`) and renamed `VERT.REP`, so the transport never sees half of one. A copy left there by a board stopped in between is removed by a later export.

Defaults are `mail/qwk_in/`, `mail/qwk_out/` and `mail/qwk_reject/`.

```hjson
{
    scannerTossers: {
        qwk_net: {
            schedule: {
                import: "every 1 hours"     // or "@watch:/path/to/mail/qwk_in/VERT.QWK"
                export: "every 1 hours"     // optionally "... or @immediate"
            }
            hubs: {
                VERT: {                     // the hub's QWK-ID: names its packets
                    qwkId: MYBBS            // this board's QWK-ID on that hub
                    domain: mybbs.example.com   // optional: for Message-IDs; default the QWK-ID
                }
            }
        }
    }
    messageNetworks: {
        qwk: {
            areas: {
                dove_gen: { conference: 2001 }     // the hub's conference numbers
                dove_ads: { conference: 2002 }     // (add hub: VERT with more than one hub)
            }
        }
    }
}
```

A hub's key is its QWK-ID and names its packets, here and at the hub, so it has to be one: 1 to 8 letters and digits, starting with a letter. A hub whose key is not is left out, with a warning at startup, and so is one whose key differs from another's only in case (`vert` and `VERT` would share `VERT.REP`): the first is taken. A hub's `qwkId`, this board's QWK-ID there, follows the same form and is checked like `bbsID`: one that does not fit is reported when the configuration loads and by `./oputil.js config validate`. Only areas with a `conference` are exchanged, and only with their hub. When importing:

* A message whose Message-ID (`@MSGID`, or `Message-ID` in `HEADERS.DAT`) is already in the message base, from any area or packet, is skipped. One with none is still caught by the message UUID.
* A message with this board's QWK-ID in its `@VIA` path has gone round the network and is skipped.
* Private mail (conference 0, or a private status) goes to the local user it is addressed to, or else to the sysop: a hub writes to the node's QWK-ID, for instance about a reply packet it could not take. The name it was addressed to is kept, and the sender is shown as `name@HUB`, so that mail from a name a local user also has never looks local.
* Conferences mapped to no area are skipped and logged.
* What is imported is flagged as such, and is never sent back.
* A reply is linked to the message it answers, in its area: by Message-ID (`@REPLY`, or `In-Reply-To` in `HEADERS.DAT`), else by the hub's number for that message in the header. One that comes before what it answers is linked once that arrives. A reply to a post written here names it by the Message-ID it was sent with, and is linked to it too.

When exporting, only messages written on this board go out: nothing imported, from this network or any other. A local post that another network has sent too (an FTN echo, or ActivityPub) still goes. Private mail is never exported, so a reply to private mail from the hub stays here. An area that has never been exported starts from its current last message, so its history is not sent. A reply carries the Message-ID of the message it answers (`@REPLY`, `In-Reply-To`) and that message's number in the hub's packet. A message written here carries no `@VIA`: it goes to the hub directly. One that cannot be added to the packet holds back its area's later messages until the next export, so that they go in order; after three tries it is logged and given up on. An export that fails, or has not finished after ten minutes, is logged and the next one runs as usual; the one given up on stops, writing no packet, and its messages go with the next export.

#### Polling a Hub over FTP
Give a hub an `ftp` block and a `poll` schedule, and each poll does what Mystic's QWKPOLL or Synchronet's QNET-FTP do: write the reply packet, log in, send `VERT.REP` (removed here once the hub confirms it), fetch `VERT.QWK` if the hub has one, and toss it. A `550` to the fetch means the hub has nothing new. The packet is fetched to a temporary name and renamed once complete, so the import never sees half of one; if the hub cannot be reached, `VERT.REP` stays for the next poll. While all of `VERT.QWK` ... `VERT.Q99` are still waiting to be tossed, a poll fetches nothing, and the hub keeps its packet for the next one. Shutting the board down ends a poll under way.

```hjson
scannerTossers: {
    qwk_net: {
        schedule: {
            poll: "every 3 hours"
        }
        hubs: {
            VERT: {
                qwkId: MYBBS
                ftp: {
                    host: dove.synchro.net
                    password: "@file:secrets/vert-qwk-password"   // or "@environment:VERT_QWK_PASSWORD"
                    // username: defaults to qwkId; port: 21; timeoutSeconds: 60
                    // pollTimeoutSeconds: 1800; maxPacketMegabytes: 50
                    tls: true                 // FTPS: see below
                    tlsServerName: vert.synchro.net   // the name on the hub's certificate
                }
            }
        }
    }
}
```

:::caution
Plain FTP is not encrypted: the password and every packet travel in clear text, and anyone on the path can read them, or swap in a packet of their own. Use `tls: true` wherever the hub offers it, as Synchronet's FTP server does.
:::

With `tls: true` the client speaks explicit FTPS (RFC 4217): `AUTH TLS` before logging in, then `PBSZ 0` and `PROT P`, so the password, the commands and every packet are encrypted. It never falls back to plain FTP: a hub without `AUTH TLS` fails the poll. Nor does a typo: `tls` (and `tlsAllowInvalidCertificate`) must be `true` or `false`, and anything else, `"true"` in quotes for one, stops the poll before it connects. The hub's certificate must be valid and carry the host name, or `tlsServerName` when the host is an alias the certificate does not list; Vertrauen's, for instance, names `vert.synchro.net` but not `dove.synchro.net`. `tlsAllowInvalidCertificate: true` accepts any certificate (self-signed, say): still encrypted, but no longer proof that it is the hub on the other end.

The client works in passive mode, binary. It always opens the data connection to the address its control connection reached, whatever address the server's `PASV` reply names. A server that misbehaves cannot hold the board up: replies are capped in size, a reply no command asked for is dropped, each command and each transfer has a deadline, a transfer ends if the control connection drops, a whole poll has `pollTimeoutSeconds`, and a packet larger than `maxPacketMegabytes` is aborted and removed. Keep the password out of `config.hjson` with an `@file:` spec, whose path is relative to the config directory, or an `@environment:` spec.

### Areas and Scan Pointers
A QWK packet carries the same areas as a Blue Wave packet, from one list per caller, and each area starts from the caller's ordinary new scan pointer. A message read online, or downloaded in a packet of either format, is not packed again, and the pointers move only once the packet has actually been downloaded. Setting a new scan date moves where the next packet starts too. A caller's earlier per-format area lists are moved over once, the first time they export after upgrading. If the packet cannot take a message, that area stops there and the rest of its new mail comes in the next packet. See [Areas and Scan Pointers](./bluewave.md#areas-and-scan-pointers).

### Bulletins
A welcome screen, news, a logoff screen and further bulletins can be packed into every packet a caller downloads, as `HELLO`, `BBSNEWS`, `GOODBYE` and `BLT-0.1`, `BLT-0.2`, .... They are configured in `messageNetworks.offlineMail`, shared with Blue Wave; see [Bulletins](./bluewave.md#bulletins).

### Uploading Replies
A caller who reads a QWK packet offline uploads the `*.REP` their reader wrote, with <kbd>U</kbd> from the message base menu (`message_base_offline_import`). Nothing asks them what format it is: a reply packet names itself from the inside, so a QWK one -- a lone `*.MSG` file and no `CONTROL.DAT` -- is read as QWK, and a Blue Wave one as Blue Wave.

Each reply names a conference number, which is matched against the same numbering the export used. An area with no `conference` configured is numbered automatically from 1000, so a conference you care about is worth pinning: an automatic number moves when you add or remove an area, and a reply written against the old numbering would then name a different one.

The guards are the same for any format -- write access on the target area, a real user for personal mail, and the `From` name replaced with the caller's own. See [Blue Wave Support](./bluewave.md) for the full list.

### oputil
The `oputil.js` utility can export packet files, dump the messages of a packet to stdout, etc. See [the oputil documentation](../admin/oputil.md) for more information.

### Offline Readers
A few of the offline readers that have been tested with QWK packet files produced by ENiGMA½:

| Software | Status | Notes |
|----------|--------|-------|
| MultiMail/Win v0.52 | Supported | Private mail seems to break even with bundles from other systems |
| SkyReader/W32 v1.00 | Supported | Works well. No QWKE or HEADERS.DAT support. Gets confused with low conference numbers. |

There are also [many other readers](https://www.synchro.net/files/BBS.Archives/Off-Line-Mail-Readers/) for various systems.
