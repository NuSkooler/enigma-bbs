---
title: FidoNet-Style Networks (FTN)
description: "Configure FidoNet-style networks: your addresses, network definitions, and area mappings."
sidebar:
    order: 3
---

[FidoNet](https://en.wikipedia.org/wiki/FidoNet) proper and other FidoNet-Style networks are supported by ENiGMA½. A bit of configuration and you'll be up and running in no time!

:::note
Before proceeding you may wish to check [Setting up FTN-style message networks with ENiGMA½ BBS](https://medium.com/@alpha_11845/setting-up-ftn-style-message-networks-with-enigma%C2%BD-bbs-709b22a1ae0d) by Alpha. An excellent guide detailing some of the setup described here!
:::

## Configuration
Getting a fully running FTN enabled system requires a few configuration points:

1. `messageNetworks.ftn.networks`: Declares available networks. That is, networks you wish to sync up with.
2. `messageNetworks.ftn.areas`: Establishes local area mappings (ENiGMA½ to/from FTN area tags) and per-area specific configurations.
3. `scannerTossers.ftn_bso`: General configuration for the scanner/tosser (import/export) process. This is also where we configure per-node (uplink) settings.

:::note
ENiGMA½'s `ftn_bso` module is **not a mailer** and makes **no attempts** to perform packet transport! An external utility such as Binkd is required for this task.
:::

### Networks
The `networks` block is a per-network configuration where each entry's ID (or "key") may be referenced elsewhere in `config.hjson`. Network keys are matched case-insensitively, so `fsxNet`, `fsxnet`, and `FSXNET` are all equivalent — just be consistent within your config. For example, consider two networks: ArakNet and fsxNet:

```hjson
{
  messageNetworks: {
    ftn: {
      networks: {
        fsxnet: {
          defaultZone: 21
          localAddress: "21:1/121"
        }

        araknet: {
          defaultZone: 10
          localAddress: "10:101/9"
        }
      }
    }
  }
}
```

### Areas
The `areas` section describes a mapping of local **area tags** configured in your `messageConferences` (see [Configuring a Message Area](configuring-a-message-area.md)) to a message network (described above), a FTN specific area tag, and remote uplink address(s). This section can be thought of similar to the *AREAS.BBS* file used by other BBS packages.

When ENiGMA½ imports messages, they will be placed in the local area that matches key under `areas` while exported messages will be sent to the relevant `network`.

| Config Item | Required | Description                                              |
|-------------|----------|----------------------------------------------------------|
| `network`   | Yes     | Associated network from the `networks` section above |
| `tag`       | Yes     | FTN area tag (ie: `FSX_GEN`) |
| `uplinks`   | Yes     | An array of FTN address uplink(s) for this network |
| `relay`     | No      | Set `true` to pass imported EchoMail on to the area's other uplinks. See [Relaying EchoMail](#relaying-echomail-points-and-sub-hubs). |

### Relaying EchoMail (points and sub-hubs)

By default ENiGMA½ exports only the messages written by users on *this* system.
Mail that arrives from an area's upstream source is imported and stops there.

That is the right behaviour for an ordinary node, and the wrong one as soon as
something downstream of you is configured as a second uplink — a point, or a
sub-hub. Such a link would receive only local chatter and none of the echo it
actually subscribed to.

Set `relay: true` on an area to pass imported mail on:

```hjson
fsx_general: {
    network: fsxnet
    tag: FSX_GEN
    uplinks: [ "21:1/100", "21:1/121.1" ]    //  hub, and our own point
    relay: true
}
```

It is opt-in per area on purpose: relaying is visible to the rest of the
network, and a board that configured a second uplink for some other reason
should not silently start feeding it.

#### What gets relayed where

For each imported message, every uplink of the area is considered in turn:

- **Never back to the system that sent it.** The packet header origin recorded
  at import decides this, so it holds even when a sender omits itself from
  SEEN-BY.
- **Always to your own points.** SEEN-BY has no point component (FTS-1027): a
  point's net/node are its boss's, and an upstream sender routinely lists the
  boss before the message ever reaches you. A plain SEEN-BY test would therefore
  read "already seen" for every point, every time, and nothing would ever be
  relayed to one.
- **Otherwise, only if the uplink is not already in SEEN-BY**, which is the
  ordinary loop guard for a genuine peer relationship.

SEEN-BY and `^aPATH` are updated on the way out exactly as they are for locally
written mail, and the original `MSGID` is preserved rather than regenerated.

:::note[Where relaying starts]
The first time a relay-enabled area is scanned for a given uplink, ENiGMA½
records where the area currently is and exports nothing. Mail imported from that
point on is relayed; anything already in the message base is treated as history.

This matters on an established board, where the whole message base is imported
mail: without it, the first scan would offer years of traffic to a link that
never asked for it. It is also what makes adding an uplink to a busy area safe —
the new link starts from the present, not the beginning.
:::

:::note[Each uplink tracks its own progress]
Delivery is recorded per uplink, not per area. An uplink that cannot be reached
is retried with its own backlog and does not hold up — or re-send to — the ones
that are working.
:::

:::caution
Relaying to a genuine second *peer* — another hub rather than a point — is
supported by the SEEN-BY rule above, but it is far less exercised than the point
case. Watch your uplink's tosser log the first time round.
:::

Example:
```hjson
{
  messageNetworks: {
    ftn: {
      areas: {
        // it is recommended to use lowercase area tags
        fsx_general:        //  *local* tag found within messageConferences
          network: fsxnet   //  that we are mapping to this network
          tag: FSX_GEN      //  ...and this remote FTN-specific tag
          uplinks: [ "21:1/100" ] // a single string also allowed here
        }
      }
    }
  }
}
```

:::tip
You can import `AREAS.BBS` or FTN style `.NA` files using [oputil](../admin/oputil.md)!
:::

### Links held in the database

An area's `uplinks` are the links the operator configured. ENiGMA½ can also hold links for an area in its system database: a node that subscribed to the area itself is recorded there, since `config.hjson` is the operator's and is never rewritten. An area is then linked to its configured `uplinks` **and** to the nodes subscribed to it, and both are treated alike: mail is exported and [relayed](#relaying-echomail-points-and-sub-hubs) to them, and they are named in `SEEN-BY`. The `uplinks` in the configuration are never changed.

What a subscriber gets is what any link of the area gets: the messages users write on the board always, and the mail that comes in from the rest of the network only when the area has `relay: true`. An area with no `uplinks` at all, such as one [created automatically](#automatic-area-creation), is exported to its subscribers too.

A subscription is recorded by network and by the area's FTN `tag`, not by the local area tag, so renaming an area locally keeps its subscribers.

A node subscribes itself with a request to the [AreaFix robot](#the-areafix-robot), below.

Because these links are in no configuration file, they are shown in two places:

* At startup the log says how many subscriptions the database adds to the configured links.
* [`oputil mb subs list`](../admin/oputil.md#message-base-management) lists them: network, area, address, when each was added and by what.

`oputil mb subs rm NETWORK AREA_TAG ADDRESS --yes` removes one. What was kept for the link goes with it: its relay watermark, so that a node that subscribes again starts from current mail and is not sent everything since it left, and the record of mail it was still owed. The same is cleared again when a node subscribes, so a subscription always starts from current mail, whatever a running board wrote in between. An area with no `uplinks` is not scanned for export while nobody is subscribed to it, so its first subscriber starts from current mail as well, not from everything users posted there before. A link that is in the area's `uplinks` is not a subscription and is removed by editing the configuration.

When an area is taken out of the configuration its subscriptions are kept, so that putting the area back brings its subscribers back. Meanwhile they are not used, the startup log names them, and `oputil mb subs prune --yes` removes them.

### The AreaFix Robot

A linked node, a downlink or a point, can subscribe to the board's message areas and leave them again by itself, with a NetMail to `AreaFix`. What it changes is its own subscription, [held in the database](#links-held-in-the-database). Nothing in the configuration is ever rewritten, and the links you wrote in `uplinks` are not the robot's to change.

**The robot is closed until you open it**, in two places.

A node may send requests when it has a password for them, in an entry of `scannerTossers.ftn_bso.nodes` written for exactly its address:

```hjson
{
  scannerTossers: {
    ftn_bso: {
      nodes: {
        "21:1/200": {
          areaFixPassword: "a-password-for-requests"
        }
      }
    }
  }
}
```

An area is offered when it says so, or when its network says so for all its areas, and it has `relay: true`:

```hjson
{
  messageNetworks: {
    ftn: {
      networks: {
        fsxnet: {
          localAddress: "21:1/121"
          areaFix: true          //  the default for this network's areas
        }
      }
      areas: {
        fsx_general: {
          network: fsxnet
          tag: FSX_GEN
          uplinks: "21:1/100"
          relay: true            //  needed: see below
        }
        fsx_sysop: {
          network: fsxnet
          tag: FSX_SYSOP
          uplinks: "21:1/100"
          relay: true
          areaFix: false         //  not this one
        }
      }
    }
  }
}
```

| Item | Where | Description |
|------|-------|-------------|
| `areaFixPassword` | a `nodes` entry | The password this node puts in the subject of a request. Separate from `packetPassword` and from the TIC password. One word, without spaces: only the first word of the subject is read. Compared without regard to case. Quote a password that looks like a number: HJSON reads an unquoted `12.50` as `12.5` and `1e5` as `100000`, and a long run of digits loses some of them. Only an entry for the node's exact address counts: a pattern such as `21:1/*` with a password lets nobody in. |
| `areaFix` | an area | `true` offers the area, `false` does not, whatever its network says. |
| `areaFix` | a network | The default for that network's areas. Off when unset. |
| `areaFix.secureInOnly` | `scannerTossers.ftn_bso` | Take requests from the secure inbound only: a password-protected session. Defaults to `true`. |
| `areaFix.maxRequestLines` | `scannerTossers.ftn_bso` | How many commands are read from one request. Defaults to `100`. |
| `areaFix.names` | `scannerTossers.ftn_bso` | The names a request is addressed to. Defaults to `AreaFix` and `AreaMgr`; a list written here replaces them. |
| `areaFix.rescanMaxMessages` | `scannerTossers.ftn_bso` | The most messages of one area a [rescan](#rescans) sends. Defaults to `0`, which answers every rescan as not supported: rescans are off until you set a number. |
| `areaFix.rescanMaxMessagesPerRequest` | `scannerTossers.ftn_bso` | The most messages the rescans of one request send, all its areas together. Defaults to `1000`; `0` is no such limit. |
| `areaFix.rescanMinIntervalMinutes` | `scannerTossers.ftn_bso` | One request with rescans in it is honoured per node in this many minutes. Defaults to `120`; `0` is no wait. |

An area without `relay: true` is never offered, because its subscriber would get what users write on the board and nothing from the rest of the network. A node is only offered the areas of its own network: the one whose address of yours it wrote to, which must also be the node's network (the `network` of its `nodes` entry, else the network of its zone).

A request is a NetMail to `AreaFix` at the board's address, with the password as its subject and one command a line:

| Command | What it does |
|---------|--------------|
| `+AREA`, `%+AREA` or `AREA` | Subscribe to an area |
| `-AREA` or `%-AREA` | Unsubscribe from an area |
| `%LIST` | The areas the node can subscribe to, with the ones it is linked to marked |
| `%QUERY` | The areas the node is linked to |
| `%HELP` | The commands |
| `%RESCAN AREA [n]`, `=AREA,R[=n]` | Send the latest `n` messages of an area the node is linked to again: see [Rescans](#rescans) |
| `+AREA,R[=n]` | Subscribe, and send the area's latest `n` messages |
| `%RESCAN` | Send the latest messages of the areas this request subscribed to |

A line of `---` ends the commands. `%LIST`, `%QUERY` and `%HELP` are answered once, however often a request repeats them. Wildcards are not supported, and neither are `%FROM`, `%PWD`, `%PKTPWD`, `%COMPRESS`, `%PAUSE`, `%RESUME`, `%UNLINKED`, `%AVAIL`, `%INFO` and `%NOTE`: each is answered as not supported. A request for an area the board does not carry is never passed on to an uplink.

A request is listened to only when all of this holds:

* it is not from a robot itself (a sender called `AreaFix`, `FileFix` and the like, or one of `areaFix.names`): two boards answering each other's answers would never stop;
* it arrived in the secure inbound (unless `secureInOnly` is off);
* the packet it came in is from the node the request says it is from: a request handed on by another node is not that node's word;
* that node has an `areaFixPassword` in an entry of its own;
* the node is of the network it wrote to;
* the subject carries that password.

A request that fails any but the last is dropped with a warning in the log and gets no answer. A wrong password is answered, without the password, and the sysop is told.

The answer is a NetMail from `AreaFix` sent straight to the node, not through [`netMail.routes`](netmail.md): a catch-all route there would hand the list of areas to your hub. A long `%LIST` is split over several messages. When a request subscribed or unsubscribed something, the sysop gets a short NetMail saying what; [`oputil mb subs list`](../admin/oputil.md#message-base-management) shows the result.

The request itself is never put in the message base: its subject is a password. It is taken off the packet before any user is looked up for the name `AreaFix`, and the password is in no log line and no answer.

:::caution
The packet a request arrived in is another matter. If you keep imported packets (`paths.retain`), the copy kept there holds the request as it came, subject included, and so does the copy of a packet that failed to import in `paths.reject`. Treat those directories as you treat your configuration: they can hold passwords.
:::

:::note
The robot is in use once any node has an `areaFixPassword`. Until then NetMail for `AreaFix` is treated as any other NetMail. If you map `areafix` to a user in `netMail.aliases`, that mail keeps going to that user and the robot does not see it.
:::

#### Rescans

Rescans are off until you set `areaFix.rescanMaxMessages`: until then `%RESCAN` and `,R` are answered as not supported, and the rest of the request is carried out.

A node that joins an area gets the mail that arrives from then on. With a rescan it asks for the latest messages the board already has: `%RESCAN AREA` for an area it is linked to, by its own subscription or by the `uplinks` you wrote, or `,R` after the tag when it subscribes. A number says how many (`%RESCAN FSX_GEN 50`, `+FSX_GEN,R=50`); without one, and for a larger one, it is `rescanMaxMessages`.

* The messages go **to the node that asked and nobody else**, in one export of their own (one bundle, for a node that gets bundles), each area oldest first.
* Each carries a `RESCANNED` kludge with the board's address ([FSC-0057](http://ftsc.org/docs/fsc-0057.003)), so that the node can tell them from new mail and not pass them on.
* They are the messages that are in the echo: mail the board imported, sent as the relay sends it, and what users posted here once it has been exported, with the `MSGID` it went out with. Left out are the messages the node sent the board itself, and mail the node is about to get anyway: imported mail the relay has not passed on to it yet, and posts it is still owed. Mail the board itself got marked `RESCANNED` is never relayed, so a rescan sends it however recent it is.
* A rescan moves no watermark and adds nothing to what a link is owed, and one that could not be written is a warning in the log and is not tried again: the node asks again. It does leave the marks any export leaves: a message sent again is marked as exported, and an imported message that had no `MSGID` is given one, which is kept, as when the relay passes it on.

A rescan is written while the packet the request came in is imported, so one request is also limited as a whole: its rescans send `rescanMaxMessagesPerRequest` messages at most, all areas together. The area that reaches the limit gets what is left of it, and the ones after it are answered as refused for now; the node asks for those again later.

A rescan is a bundle, and a node has 36 bundle names a day, new mail included. So one request with rescans in it is honoured per node every `rescanMinIntervalMinutes`, however many areas it names; a request that comes sooner is answered with how long to wait, and the rest of it is carried out. Only a request that had something sent counts: a rescan of an area with nothing to send again does not start the wait. The count of who was sent one is kept until the board restarts.

Mail that arrives with a `RESCANNED` kludge, because the board asked its own uplink for a rescan, is imported as any other and is not relayed to the area's other links.

The robot covers message areas. File areas (FileFix) are to follow on the same table.

### A More Complete Example
Below is a more complete *example* illustrating some of the concepts above:

```hjson
{
  messageNetworks: {
    ftn: {
      networks: {
        fsxnet: {
          defaultZone: 21
          localAddress: "21:1/121"
        }
      }

      areas: {
        fsx_general: {
          network: fsxnet

          //  ie as found in your info packs .NA file
          tag: FSX_GEN

          uplinks: [ "21:1/100" ]
        }
      }
    }
  }
}
```

:::note
Remember for a complete FTN experience, you'll probably also want to configure [FTN/BSO scanner/tosser](bso-import-export.md) settings.
:::

### Nodelists

ENiGMA½ routes NetMail by the patterns in [`netMail.routes`](netmail.md), and does not need a nodelist to do it. A nodelist is still what tells a caller whether a node exists, who runs it and how it is reached. ENiGMA½ can read each network's nodelist **out of the file areas**: the ones the [TIC processor](../filebase/tic-support.md) already fills as the network distributes its lists, so there is no import step of its own.

Say where a network's list is found with `nodelist` in that network's entry:

```hjson
{
  messageNetworks: {
    ftn: {
      networks: {
        fsxnet: {
          defaultZone: 21
          localAddress: "21:1/121"

          nodelist: {
            areas: [ "fsx_node" ]        //  file area tags
            fileNames: [ "FSXNET.*" ]    //  DOS wildcards
          }
        }

        fidonet: {
          //  ...

          //  a weekly list and a daily one: the newest of them is used
          nodelist: {
            areas: [ "nodelist", "z2daily" ]
            fileNames: [ "NODELIST.*", "Z2DAILY.*" ]
          }
        }
      }
    }
  }
}
```

| Item | Required | Description |
|------|----------|-------------|
| `nodelist` | No | Where the network's nodelist is found. A network without it has no list compiled. |
| `areas` | Yes | An array of file area tags: the areas the list arrives in. Name areas that only the file echo, or you, write to: see the caution below. |
| `fileNames` | Yes | An array of names, with wildcards (`*`, `?`), matched without regard to case. Only files with these names, and members of archives with these names, are opened. |

How a list is picked:

* **The newest by its own date.** The first line of a nodelist says which day it is for (`;A fsxNet Nodelist for Friday, December 4, 2026 -- Day number 338`). That date decides, not the upload time: an archive that was imported or hatched again can carry a list from months ago.
* **Plain files and archives.** A list can sit in the area as itself (`Z2DAILY.338`) or inside an archive (`NODELIST.Z38`, or an infopack ZIP with the list among other files). `fileNames` is matched against the name inside the archive. Archives are opened with the configured [archivers](../configuration/archivers.md), so anything ENiGMA½ can extract works. Only the members named by `fileNames` are taken out of an archive.
* **Nothing to read, nothing lost.** A network whose areas no longer hold a list keeps the entries of the last one compiled. Taking `nodelist` out of a network's entry removes its entries.
* **Only what is a list, and whole.** A file is taken for a list when its first line is a nodelist's, with a day of the year that exists. When that line states a CRC, the list must have it: one damaged or cut short on the way is passed over, said once in the log, and the next newest is used. A list or an archive member over 16 MB is not read.
* **Not ahead of its day.** A list dated more than two days ahead of the board's clock waits: it is used once its day has come.
* **Diffs are not used.** A `NODEDIFF` is recognised and passed over, not applied: configure the areas and names of the full lists.
* **Files marked infected** by a [file scan](../filebase/file-scanning.md) are not opened.

The lists are compiled by the `compileFtnNodelists` [scheduled event](../configuration/event-scheduler.md), every hour by default. What each file holds is remembered until the file changes, a file that could not be read included, so a run with nothing new opens no file and takes a fraction of a second. `args: [ "--force" ]` forgets what is remembered: every file is opened again, one that could not be read before included, and the newest list is compiled again. If a newer list cannot be read on that run, the list compiled is kept.

:::caution
A first line that states no CRC is accepted, because some networks' lists have none. So in an area that takes uploads, a made-up file with one of the `fileNames` and a date within the two days is taken for the newest list until a later one arrives. Keep `areas` to file areas that only your TIC file echoes, or you, can write to.
:::

The entries are kept in a database of their own, `db/nodelist.sqlite3`. It is a cache: it can be deleted, and the next compile builds it again.

Users look through the lists with the [Nodelist Browser](../modules/nodelist-browser.md). A nodelist is information only: nothing in it changes how mail is routed.

:::note[For mod authors]
`core/ftn_nodelist.js` answers lookups: `findNode('21:1/100')` gives the entry of an address or `null`; `searchNodes(text, { network, nodesOnly, limit, offset })` and `listNodes({ network, nodesOnly, limit, offset })` give lists of entries; `getInternetInfo(entry)` reads the host and ports from an entry's flags; `getNodelistSources()` says what was compiled, and from which file. Before the database is open they answer with nothing, not with an error. What a nodelist says is a stranger's text: escape it (`PipeCodes.escape()`) before it goes through a format that draws pipe codes.
:::

### Automatic Area Creation
EchoMail that arrives for an FTN area tag you have not configured is skipped and, because the packet is then removed, lost. ENiGMA½ can instead create those areas for you. **The feature is off unless you configure it**, and a system with no `autoAreas` block behaves exactly as it always has.

#### Getting started
Run this once:

```bash
./oputil.js mb auto-areas init
```

That creates `config/auto-areas.hjson` and adds it to `includes` in your `config.hjson`, **in that order** — a file listed in `includes` that does not exist stops the board from starting, so it must be created first. The command is safe to re-run.

Automatically created areas are written to `auto-areas.hjson`, never to your `config.hjson`. Includes are merged such that **`config.hjson` always wins**, so that file can be rewritten on every pass without ever touching something you set by hand.

#### Configuration
Configured per network under `messageNetworks.ftn.networks.<network>.autoAreas`:

```hjson
{
  messageNetworks: {
    ftn: {
      networks: {
        fsxnet: {
          defaultZone: 21
          localAddress: "21:1/121"

          autoAreas: {
            //  conference new areas are placed in; must already exist
            confTag: fsxnet

            //  never create these, and remove them if already created
            ignore: [ "FSX_BOT", "SOME.AREA" ]

            //  cap on the TOTAL number ever created for this network
            maxAutoCreate: 500

            onDemand: {
              //  create areas when EchoMail arrives for an unknown tag
              enabled: true
            }

            infoPack: {
              //  take real names and descriptions from the network info pack
              enabled: true

              //  file area the pack is TIC'd into, and how to spot it there
              areaTag: fsxnet_info
              match: "fsxnet*.zip"

              //  the area list INSIDE the pack. Name it exactly: fsxNet also
              //  ships fsx_file.na, which is a FILEBONE file echo list
              areaFile: fsxnet.na
            }
          }
        }
      }
    }
  }
}
```

There is no parent `enabled` flag: the feature is on for a network if either `onDemand.enabled` or `infoPack.enabled` is set. Two flags that have to agree is a configuration bug waiting to happen.

| Config Item     | Required | Description |
|-----------------|----------|-------------|
| `confTag`       | Yes     | Message conference created areas are placed in. Must already exist; creation is refused otherwise |
| `ignore`        |          | FTN tags never to create. Also **removes** ones already created, so this is how you un-create something |
| `maxAutoCreate` |          | Cap on the total number of areas ever created for this network. Defaults to `500`. This is a total, not a per-run limit |
| `onDemand.secureInOnly` |  | Create areas only from mail in the secure inbound (`paths.secInbound`). Defaults to `true`. Set `false` for a network whose uplink delivers without a session password |

#### Created areas are read-only
An area created this way carries no `uplinks`, so nothing is ever exported from it. That alone is not read-only — a local user could still post into an area that looks live and goes nowhere — so it also gets `acs: { write: ID0 }`, which no user satisfies.

To adopt an area, define it in your `config.hjson` under the same conference and area tag with your own `uplinks` and `acs`. Your `config.hjson` wins over the generated file, so the two coexist.

Some tags are refused outright rather than merged, and the operator is told why:

* A tag that would lower case onto a built-in area, such as `PRIVATE_MAIL` → `private_mail`
* A tag already used by an area in **any** conference, or already carried by another network

#### The info pack
Networks distribute an "info pack" — an archive with the area list, nodelist and documentation — through a file echo, so it arrives by TIC like any other file. ENiGMA½ does not wait to be told about it; it looks in the file area you name. A pack that landed before you turned the feature on is picked up just the same, as is one you dropped in by hand and scanned with `oputil fb scan`.

Its job is narrow: replace the placeholder name and description on areas you **already carry**. A pack lists what the *network* carries, not what *you are linked to*, so creating from it wholesale would leave you with hundreds of permanently empty areas. Set `createUnlinked: true` if you want that anyway.

:::note
`areaFile` is an exact name for a reason. Most networks ship *two* `.na` files — one message echo list and one **file** echo list — and the extension does not tell them apart. Pointing at the wrong one gets you nothing; ENiGMA½ recognises a FILEBONE list and declines to take descriptions from it rather than importing nonsense.
:::

Some networks ship no machine-readable list at all. If the file cannot be recognised, you get a warning saying what it looked like instead, and your areas keep their tag-based names.

#### AreaFix rescan
Optionally, an AreaFix request can be sent to your uplink after an area is created, asking it to send the backlog. This is **off by default and has no default command**, because there is no portable syntax:

| Uplink software | Working per-area rescan |
|---|---|
| Mystic, CrashMail II | `=TAG R=n` |
| husky, SBBSecho | `%RESCAN TAG R=n` |

FSC-0057 specifies `=TAG R=n`, but husky and SBBSecho do not implement `=`: they read it as a request to *add* an area with a garbage tag, and a husky hub with `forwardRequests` may pass that upstream. So you state the form your uplink speaks, or nothing is sent:

```hjson
onDemand: {
  enabled: true
  rescan: true
  rescanUplink: "21:1/100"
  rescanPassword: "YOURPASS"
  rescanDays: 30

  //  %TAG% and %DAYS% are substituted
  rescanCommand: "=%TAG% R=%DAYS%"
}
```

Replies from the uplink's AreaFix robot are matched against requests actually sent — by address, robot name, and a 14 day window — and only lines naming an area asked about are read. You get a NetMail summarising what the uplink said. Reply wording differs between tossers; anything not recognised is reported with the raw line rather than acted on, and you can teach it more:

```hjson
messageNetworks: {
  ftn: {
    areaFixStatusPhrases: {
      "linked ok": added
    }
  }
}
```

#### Removing an area
Add its FTN tag to `ignore`. It is dropped from `auto-areas.hjson` on the next pass.

Its messages are **not** deleted — they stay in the database keyed by area tag, invisible, and reappear if the tag is ever created again. A later re-link and rescan will dupe-drop rather than re-import that history, since the MSGID duplicate check is system wide.

### FTN/BSO Scanner Tosser
Please see the [FTN/BSO Scanner/Tosser](bso-import-export.md) documentation for information on this area.