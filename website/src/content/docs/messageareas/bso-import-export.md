---
title: BSO Import / Export
description: "The ftn_bso scanner/tosser — BinkleyTerm Style Outbound import, export and scheduling."
sidebar:
    order: 4
---
The scanner/tosser module `ftn_bso` provides **B**inkley **S**tyle **O**utbound (BSO) import/toss and scan/export of messages EchoMail and NetMail messages. Configuration is supplied in `config.hjson` under `scannerTossers.ftn_bso`.

:::note
ENiGMA½'s `ftn_bso` module handles message scanning and tossing only — **packet transport is handled separately**. You can use the built-in [native BinkP mailer](binkp.md) (no external software required) or an external [mailer](http://wiki.synchro.net/resource:fidonet_mailer) such as [Binkd](https://github.com/pgul/binkd).
:::

### Configuration
Let's look at some of the basic configuration:

| Config Item | Required | Description                                              |
|-------------|----------|----------------------------------------------------------|
| `schedule`  | Yes | Sets `import` and `export` schedules. [Later style text parsing](https://bunkat.github.io/later/parsers.html#text) supported. `import` also can utilize a `@watch:<path/to/file>` syntax while `export` additionally supports `@immediate`. |
| `packetMsgEncoding` | No | Override default `utf8` encoding.
| `defaultNetwork` | No | Explicitly set default network (by tag found within `messageNetworks.ftn.networks`, matched case-insensitively). If not set, the first found is used. Set to `null` for *no* default network. See **Outbound Directory Layout** below. |
| `nodes` | Yes | Per-node settings. Entries (keys) here support wildcards for a portion of the FTN-style address (e.g.: `21:1/*`). See **Nodes** below.
| `paths` | No | An optional configuration block that can set a additional paths or override defaults. See **Paths** below. |
| `packetTargetByteSize`  | No | Overrides the system *target* packet (.pkt) size of 512000 bytes (512k) |
| `bundleTargetByteSize`  | No | Overrides the system *target* ArcMail bundle size of 2048000 bytes (2M) |
| `maxMessageLength`  | No | The longest message body, in bytes, imported from an inbound packet. A longer message is not imported: it is logged at `warn` level with the packet, area, from, to, subject and size, and the rest of the packet imports as usual. A copy of the packet is kept in the `reject` path (named `toolong-pkt--<time>-<packet>`) so it can be tossed again once the limit is raised; the messages already imported are skipped as duplicates, by MSGID or message UUID (except one with no MSGID in an area with `allowDupes`). Defaults to 1048576 (1 MiB), far above real mail. Set to `0` for no limit. A value below 16384 (16 KiB) is taken as a mistake (`64` meant as KB, say): a warning is logged and the default is used. |

#### Nodes
The `nodes` section defines how to export messages for one or more uplinks.

An uplink of an area needs no entry here to be sent EchoMail: one that no entry matches gets the defaults below (bare `2+` packets, no packet password, crash). Add an entry to change any of them.

A node entry starts with a [FTN address](http://ftsc.org/docs/old/fsp-1028.001) (up to 5D) **as a key** in `config.hjson`. This key may contain wildcard(s) for net/zone/node/point/domain.

| Config Item      | Required | Description                                                                     |
|------------------|----------|---------------------------------------------------------------------------------|
| `packetType`     | No     | `2`, `2.2`, or `2+`. Defaults to `2+` for modern mailer compatibility. |
| `packetPassword` | No     | Optional password for the packet |
| `encoding`       | No     | Encoding to use for message bodies; Defaults to `utf-8`. |
| `routeNetMail`   | No     | Pass NetMail on for this node: what it sends to others, and what others send to it (a point of the board or a downlink). `true` takes it from any inbound; `"secure"` only from a password-protected session or with the node's `packetPassword`. See [NetMail In Transit](netmail.md#netmail-in-transit-points-and-downlinks). Defaults to `false`. |
| `archiveType`    | No     | Specifies the archive type (by extension or MIME type) for ArcMail bundles. This should be `zip` (or `application/zip`) for most setups. Other valid examples include `arc`, `arj`, `lhz`, `pak`, `sqz`, or `zoo`. See [Archivers](../configuration/archivers.md) for more information. When omitted, or when no archiver is available for the type given, mail is sent as bare uncompressed packets referenced from the node's flow file — correct, but larger on the wire. |

**Example**:
```hjson
{
  scannerTossers: {
    ftn_bso: {
      nodes: {
        "21:*": { // wildcard address
          packetType: 2+
          packetPassword: D@TP4SS  // see tip below for keeping this out of plain text
          encoding: cp437
          archiveType: zip
        }
      }
    }
  }
}
```

:::tip
Avoid storing `packetPassword` in plain text. Use `@file:` or `@environment:` instead:
```hjson
packetPassword: "@file:/run/secrets/ftn_packet_pass"
```
See [Configuration Files — Secret Files](../configuration/config-files.md#secret-files) for details.
:::

#### Paths
Paths for packet files work out of the box and are relative to your install directory. If you want to configure `reject` or `retain` to keep rejected/imported packet files respectively, set those values. You may override defaults as well.

| Key | Description | Default |
|-----|-------------|---------|
| `outbound` | *Base* path to write outbound (exported) packet files and bundles. | `enigma-bbs/mail/ftn_out/` |
| `inbound` | *Base* path to write inbound (ie: those written by an external mailer) packet files an bundles. | `enigma-bbs/mail/ftn_in/` |
| `secInbound` | *Base* path to write **secure** inbound packet files and bundles. | `enigma-bbs/mail/ftn_secin/` |
| `reject` | Path in which to write rejected packet files. | No default |
| `retain` | Path in which to write imported packet files. Useful for debugging or if you wish to archive the raw .pkt files. | No default |

#### Outbound Directory Layout
Within `paths.outbound`, mail is placed in a subdirectory determined by the network it belongs to and the destination zone:

| Directory | Contents |
|-----------|----------|
| `outbound/` | The **default network**, at that network's default zone |
| `outbound.<zzz>/` | The default network, at some other zone `<zzz>` (three lowercase hex digits, e.g. `outbound.00f` for zone 15) |
| `<networkName>/` | A non-default network, at that network's default zone |
| `<networkName>.<zzz>/` | A non-default network, at some other zone |

A network's default zone is its `defaultZone` if set, else the zone of its `localAddress`. Directory names are always lowercase.

The **default network** is `defaultNetwork` when set, otherwise the first network listed in `messageNetworks.ftn.networks`. Explicitly setting `defaultNetwork` is recommended whenever you have more than one network configured: it pins the layout so that adding or reordering entries in `messageNetworks.ftn.networks` cannot relocate a spool directory out from under your mailer.

To have *no* default network — every network in its own subdirectory, nothing in `outbound/` — set `defaultNetwork` to `null`:

```hjson
scannerTossers: {
  ftn_bso: {
    defaultNetwork: null
  }
}
```

:::note
The [native BinkP mailer](binkp.md) resolves these directories through the same logic, so the two always agree. If you use an external mailer such as Binkd, its per-domain outbound paths must match the table above — see the Binkd example at the end of this document.
:::

### Scheduling
Schedules can be defined for importing and exporting via `import` and `export` under `schedule`. Each entry is allowed a "free form" text and/or special indicators for immediate export or watch file triggers.

* `@immediate`: A message will be immediately exported if this trigger is defined in a schedule. Only used for `export`.
* `@watch:/path/to/file`: This trigger watches the path specified for changes and will trigger an import or export when such events occur. Only used for `import`.
* Free form [Later style](https://bunkat.github.io/later/parsers.html#text) text — can be things like `at 5:00 pm` or `every 2 hours`.

See [Later text parsing documentation](http://bunkat.github.io/later/parsers.html#text) for more information.

#### Example Schedule Configuration

```hjson
{
  scannerTossers: {
    ftn_bso: {
      schedule: {
        import: every 1 hours or @watch:/path/to/watchfile.ext
        export: every 1 hours or @immediate
      }
    }
  }
}
```

### A More Complete Example
Below is a more complete example showing the sections described above.

```hjson
scannerTossers: {
  ftn_bso: {
    schedule: {
      //  Check every 30m, or whenever the "toss!.now" file is touched (ie: by Binkd)
      import: every 30 minutes or @watch:/enigma-bbs/mail/ftn_in/toss!.now

      //  Export immediately, but also check every 15m to be sure
      export: every 15 minutes or @immediate
    }

    // optional
    paths: {
      reject: /path/to/store/bad/packets/
      retain: /path/to/store/good/packets/
    }

    //  Override default FTN/BSO packet encoding. Defaults to 'utf8'
    packetMsgEncoding: utf8

    defaultNetwork: fsxnet

    //  Node keys are address patterns; where several match an address, the
    //  most specific one wins regardless of the order written here.
    nodes: {
      "21:1/100" : {            //  May also contain wildcards, ie: "21:1/*"
        archiveType: ZIP        //  By-ext archive type: ZIP, ARJ, ..., optional.
        encoding: utf8          //  Encoding for exported messages
        packetPassword: MUHPA55 //  FTN .PKT password, optional
        //  network: fsxnet     //  Only needed if two networks share this zone

        tic: {
          //  See TIC docs
        }
      }
    }

    netMail: {
      //  See NetMail docs
    }

    ticAreas: {
      //  See TIC docs
    }
  }
}
```

## Binkd
Since Binkd is a very common mailer, a few tips on integrating it with ENiGMA½.

### Example Binkd Configuration
Below is an **example** Binkd configuration file that may help serve as a reference.

```bash
# Number @ end is the root zone
# Note that fsxNet is our *default* FTN so we use "outbound" here!
domain fsxnet /home/enigma/enigma-bbs/mail/ftn_out/outbound 21
domain araknet /home/enigma/enigma-bbs/mail/ftn_out/araknet 10

# Our assigned addresses
address 21:1/1234@fsxnet
address 10:101/1234@araknet

# Info about our board/op
sysname "My BBS"
location "Somewhere Out There"
sysop "SysOp"

nodeinfo 115200,TCP,BINKP
try 10
hold 600
send-if-pwd

log /var/log/binkd/binkd.log
loglevel 4
conlog 4

percents
printq
backresolv

inbound /home/enigma/enigma-bbs/mail/ftn_in
temp-inbound /home/enigma/enigma-bbs/mail/ftn_in_temp

minfree 2048
minfree-nonsecure 2048

kill-dup-partial-files
kill-old-partial-files 86400

prescan

# fsxNet - Agency HUB
node 21:1/100@fsxnet -md fsxnet.nz:24556 SOMEPASS c

# ArakNet
node 10:101/0@araknet -md whq.araknet.xyz:24556 SOMEPASS c

# our listening port (default=24554)
iport 54554

pid-file /var/run/binkd/binkd.pid

# touch a watch file when files are received to kick of toss
# ENiGMA can monitor this (see @watch information above)
flag /home/enigma/enigma-bbs/mail/ftn_in/toss!.now *.su? *.mo? *.tu? *.we? *.th? *.fr? *.sa? *.pkt *.tic

# nuke old .bsy/.csy files after 24 hours
kill-old-bsy 43200
```

### Scheduling Polls
Binkd does not have it's own scheduler. Instead, you'll need to set up an Event Scheduler entry or perhaps a cron job:

First, create a script that runs through all of your uplinks. For example:
```bash
#!/bin/bash
UPLINKS=("21:1/100@fsxnet" "80:774/1@retronet" "10:101/0@araknet")
for uplink in "${UPLINKS[@]}"
do
	/usr/local/sbin/binkd -p -P $uplink /home/enigma/xibalba/misc/binkd_xibalba.conf
done
```

Now, create an Event Scheduler entry in your `config.hjson`. As an example:
```hjson
eventScheduler: {
  events: {
    pollWithBink: {
      //  execute the script above very 1 hours
      schedule: every 1 hours
      action: @execute:/path/to/poll_bink.sh
    }
  }
}
```

## Additional Resources
* [Blog entry on setting up ENiGMA + Binkd on CentOS7](https://l33t.codes/2016/03/31/Enigma-12-Binkd-On-Centos-7/). Note that this references an **older version**, so be wary of the `config.hjson` references!
* [Setting up FTN-style message networks with ENiGMA½ BBS](https://medium.com/@alpha_11845/setting-up-ftn-style-message-networks-with-enigma%C2%BD-bbs-709b22a1ae0d) by Alpha.