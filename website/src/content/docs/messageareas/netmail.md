---
title: Netmail
description: "Send and receive NetMail from the private mail area, and route it through your uplinks."
sidebar:
    order: 6
---
ENiGMA supports import and export of Netmail from the Private Mail area. `RiPuk @ 21:1/136` and `RiPuk <21:1/136>` 'To' address formats are supported.

## Where NetMail Goes

A NetMail message reaches its destination one of two ways:

* **Direct** — the recipient is a node you have configured in `scannerTossers::ftn_bso::nodes`, and ENiGMA½ files the packet for that node. Nothing beyond the `nodes` entry is required.
* **Routed** — the recipient is handed to a *different* node for onward delivery, per a `netMail::routes` entry. This is how you reach anything outside the nodes you talk to directly.

Routes are consulted first, so a route always wins over a direct `nodes` match for the same address.

A destination that is neither routed nor a configured node is refused: the export is marked failed and the sender is sent a notice, rather than the message sitting in the spool unexplained.

## Netmail Routing

A configuration block must be added to the `scannerTossers::ftn_bso` section in `config.hjson` to tell the ENiGMA½ tosser where to route NetMail.

The following configuration would tell ENiGMA½ to route all netmail addressed to 21:* through 21:1/100, and all 46:* netmail through 46:1/100:

````hjson 

scannerTossers: {
    
    /* other scannerTosser config removed for clarity */
    
    ftn_bso: {
        netMail: {
            routes: {
                "21:*" : {
                    address: "21:1/100"
                    network: fsxnet
                }
                "46:*" : {
                    address: "46:1/100"
                    network: agoranet
                }
            }
        }
    }
}
````
The `network` tag must match the networks defined in `messageNetworks::ftn::networks` within `config.hjson`.

### Routing Out Of Zone

The route address does not have to be in the same zone as the recipient — routing zone 2 mail out through a zone 1 uplink is the standard FidoNet zone gate:

````hjson
scannerTossers: {
    ftn_bso: {
        netMail: {
            routes: {
                "2:*" : {
                    address: "1:154/10"
                    network: fidonet
                }
            }
        }
    }
}
````

The packet is filed in the outbound directory belonging to the **route** address, since that is the node the mailer will call.

### Which Route Applies

Route keys are address patterns, and more than one can match a given recipient. The **most specific match wins**, regardless of the order entries appear in `config.hjson` — `"21:1/100"` beats `"21:*"`, which in turn beats `"*"`.

Note that `routes` is consulted *before* `nodes`, so a catch-all `"*"` route claims **all** NetMail — including AreaFix messages addressed to your uplinks on other networks, which would otherwise go direct. Prefer a pattern per zone. Where you do want a catch-all, you can send specific addresses direct by pointing a more specific route at them:

````hjson
routes: {
    "21:1/100" : { address: "21:1/100", network: fsxnet }   //  direct
    "*"        : { address: "1:154/10", network: fidonet }  //  everything else
}
````

Each routed NetMail logs the address it was routed to at `debug` level, so the effective route can be confirmed from `logs/enigma-bbs.log`.

### Which Network It Is Sent As

The network decides two things: the address the message is sent **from**, and the outbound directory the packet is filed in. It is settled in this order:

1. The `network` named on the matching `routes` entry.
2. The `network` named on the matching `nodes` entry.
3. Otherwise, the network whose zone matches the node being dialed — mail to `1:154/10` goes out as your zone 1 identity, mail to `21:1/100` as your zone 21 one.

`network` is therefore optional in both places; the zone answers it for any ordinary setup. Name one only when two of your networks share a zone, which is the single case the zone cannot distinguish:

````hjson
nodes: {
    "1:154/10" : {
        network: fidonet   //  and not the other zone 1 network
    }
}
````

If no configured network claims the destination's zone, the message is refused rather than sent from an unrelated address.

## NetMail For A User That Does Not Exist

NetMail for the board is delivered to the local user it names. A name that is not a user's can be given to one with `aliases`:

```hjson
{
  messageNetworks: {
    ftn: {
      netMail: {
        aliases: {
          //  NetMail for "Postmaster" goes to the user "SysOp"
          postmaster: SysOp
        }
      }
    }
  }
}
```

A NetMail whose addressee is an FTN address and nothing else is given to the SysOp. Any other NetMail for a name that is neither a user nor an alias is not delivered: nothing is stored, and no message is sent back to the author. Only that message is left out, and the rest of the packet is imported as usual. A warning names the sending node, the origin and destination addresses, the addressee and the `MSGID`, and a copy of the packet is kept in the reject directory (`noaddressee-pkt--…`). To deliver it after all, create the user or add the alias and put the copy back in the inbound: the messages already imported are skipped as duplicates.

## NetMail In Transit: Points and Downlinks

By default ENiGMA½ only takes NetMail that is for the board itself. With `routeNetMail` on a `nodes` entry it also passes NetMail on for that node, so the board can be the boss of a point, or the route of a downlink:

````hjson
{
    scannerTossers: {
        ftn_bso: {
            nodes: {
                "21:1/121.1": {
                    routeNetMail: true
                }
            }
            netMail: {
                routes: {
                    //  everything in the zone that is not ours goes to the hub
                    "21:*": { address: "21:1/100" }
                }
            }
        }
    }
}
````

The option does two things for the node it is set on:

* **NetMail from that node to anybody else is passed on**, using the same `netMail::routes` as the board's own NetMail. The node can reach every address those routes reach, a catch-all included.
* **NetMail for that node is passed on to it**, whoever sent it, be it a point of the board or a downlink. The node is reached at its own `nodes` entry and needs no route: a catch-all route is not followed for it, so a reply coming back from the hub does not return to the hub. Without the option, NetMail for the point `21:1/121.1` arriving at `21:1/121` is delivered to a local user as before, and NetMail for another node is left to the entry of whoever sent it.

Which entry decides, for a NetMail that is not for the board itself:

| The NetMail is for | Decided by | It goes |
|--------------------|------------|---------|
| a node whose entry has `routeNetMail` (a point of the board, a downlink) | that node's entry | straight to that node |
| a point of a node whose entry has `routeNetMail` (a downlink's point) | that entry | to the point's boss node, which delivers it on |
| a point of the board without `routeNetMail` | | to a local user, as before |
| any other system | the entry of the node that sent the packet | where `netMail::routes` says |

It takes one of two values:

| Value | Meaning |
|-------|---------|
| `true` | Pass NetMail on whichever inbound the packet came through, as other tossers do. This trusts the origin address a packet claims: anyone who can deliver a packet to the board and names that node as its origin can have NetMail passed on. A packet with a wrong `packetPassword` is still rejected. |
| `"secure"` | Pass NetMail on only from an authenticated node: the packet came in over a password-protected BinkP session (the secure inbound), or the sending node has a `packetPassword` and the packet carries it. This also applies to NetMail *for* the node the entry is about: the node that hands it to the board must be authenticated. |

Like every `nodes` option, `routeNetMail` is read from the entry that matches the node best, so on a wildcard entry such as `"21:1/*"` it applies to every node that entry matches, points included. Since NetMail for a node with `routeNetMail` is put in that node's own outbound, set it on entries for nodes that exchange mail with the board, not on a pattern for a whole network.

A message in transit is passed on as it arrived, byte for byte: text and character set, kludges, date, tear line and origin are the author's. The board only adds its `Via` line after the last line and changes the attribute word: *in transit* is set, and the flags that belonged to the last hop (local, crash, hold, sent, received, orphan, kill/sent) are cleared. So are *file attached*, *file request* and *update request*, with a warning in the log: the file itself is not passed on. The message is not stored in the message base, so it does not appear in anyone's mailbox.

### NetMail That Is Not Passed On

NetMail for another system is never delivered to a local user, even when one has the addressee's name. It is refused when:

* neither the node it is for nor the node that sent it has `routeNetMail`;
* the entry that decides says `"secure"` and the node that sent it is not authenticated;
* there is no route for the destination;
* the route leads back to the node it came from;
* a `Via` line shows it has already been through the board.

Only that message is refused: the rest of the packet is imported as usual. A warning names the sending node, the destination, the `MSGID` and the reason, and a copy of the packet is kept in the reject directory (`notpassedon-pkt--…`). No message is sent back to the author.

:::caution
Tossing such a copy again passes on once more every message in it that was passed on the first time: a message in transit leaves no record to recognise a duplicate by.
:::

## The PING Robot

A NetMail addressed to `PING` is the usual way to check a route in an FTN network. [FTS-5001](http://ftsc.org/docs/fts-5001.006) says what a node that lists the `PING` flag in the nodelist does with one, and ENiGMA½ does both halves in the networks you name:

```hjson
{
  scannerTossers: {
    ftn_bso: {
      ping: {
        networks: [ "fsxnet" ]
      }
    }
  }
}
```

**It is off until a network is named.** Where it is off, a `PING` for the board is [NetMail for a user that does not exist](#netmail-for-a-user-that-does-not-exist), and one passing through is passed on like any other.

| Item | Required | Description |
|------|----------|-------------|
| `networks` | Yes | The networks the robot is on for, by their names in `messageNetworks.ftn.networks`. Defaults to none. |
| `fromName` | No | The name the answers are from. Defaults to the SysOp's. Never `PING`: such a value is passed over. |
| `minIntervalSeconds` | No | One origin node is answered at most once in this many seconds, PING and TRACE answers counted together. Defaults to `60`. **`0` turns off every limit**, `maxAnswers` included. |
| `maxAnswers` | No | At most this many answers are sent to everybody together in `minIntervalSeconds`, in every network the robot is on for together. Defaults to `10`; `0` is no limit on the total. |

* **PING.** A message for `PING` that is for the board is answered by NetMail to its author: when it arrived, the date and `MSGID` it carries, and the `Via` lines it arrived with, in order.
* **TRACE.** A message for `PING` that is for another system and is [passed on](#netmail-in-transit-points-and-downlinks) goes on exactly as any NetMail in transit does, and its author gets a NetMail saying that it passed through the board, when, and the node it was handed to. A `PING` that is not passed on is not reported: `routeNetMail` decides first.

The network is the one of the address of the board the `PING` was written to, or, for one in transit, the network it leaves in. The answer leaves in that same network, from the board's address there, or it is not sent: a `PING` that says it is from an address of another network gets no answer, whether or not the robot is on for that one. It goes where NetMail in transit for its author would: straight to a point of the board or a downlink with `routeNetMail`, and through [`netMail.routes`](#netmail-routing) for everybody else.

Neither the `PING` nor the answer is put in the message base. Nobody's mailbox shows them; the log has a line for each.

Some messages are never answered, so that two robots cannot keep answering each other:

* one whose author is called `PING`;
* one whose author has the name of an AreaFix robot (`AreaFix`, `FileFix` and the like, or one of `areaFix.names`);
* one that already carries a `Via` line of the board;
* one that does not say where it is from, says it is from the board itself, or names an address no node can have.

A `PING` for the board that is not answered is dropped all the same. One in transit is still passed on.

:::caution
The answer goes to the address a message says it is from, and nothing proves that address. Two limits keep somebody who can get mail to the board from having it write to third parties again and again, and the log says what they drop:

* `minIntervalSeconds`: an answer that would come too soon after the last one to the same node is not sent. A node is its zone, net and node number: its points, and the same address written with another domain, count as that node.
* `maxAnswers`: no more than that many answers leave in that time, whoever they are for. This budget is shared by every network: a burst of forged `PING`s can use it up for everyone for one window, and the answers that would have left in that window are dropped, not sent later.

Only an answer that was sent counts. What was answered is remembered until the board restarts. With `minIntervalSeconds: 0` there is no limit of either kind.
:::

:::note
If you map `ping` to a user in `messageNetworks.ftn.netMail.aliases`, that mail keeps going to that user and the robot does not see it. Without such an entry the robot takes every NetMail for `PING` in the networks it is on for, **even when the board has a user called `Ping`**: that user no longer gets NetMail there, and it is not stored. An alias of the name to itself, `ping: "Ping"`, gives it back to the user. Once the robot is on you can ask your network coordinator for the `PING` flag in your nodelist entry.
:::

## Carbon Copy

NetMail for the board is delivered to a local user and stays in the board. A user who also reads mail on a point sees there the NetMail written to the point, but not what is written to them at the board's own address. A `carbonCopy` rule sends a copy of that on:

```hjson
{
  messageNetworks: {
    ftn: {
      netMail: {
        carbonCopy: [
          //  NetMail for the user "SysOp" that came in on fsxnet
          { to: "SysOp", network: "fsxnet", copyTo: "21:1/121.1" }
        ]
      }
    }
  }
}
```

| Key | Required | |
|-----|----------|---|
| `to` | yes | The user the NetMail was delivered to, by user name: not a real name, and not an alias. NetMail that reached that user through `aliases` or by real name counts too. |
| `copyTo` | yes | The full address the copy is sent to. |
| `network` | no | The network the NetMail came in on, by its name in `messageNetworks.ftn.networks`. The copy leaves in the same network, so it must be the one `copyTo` is reached in, which is also what is used when the key is left out. |
| `skipFrom` | no | Names of authors whose NetMail is not copied. Left out, it is `AreaFix`, `AreaMgr`, `FileFix` and `AllFix`: what those robots answer is mostly noise on a point, and some of it carries a password. `skipFrom: []` copies everything. |

There are no rules by default, and nothing is copied.

:::caution
A rule follows the user name, not the person. When the user is renamed the rule stops, and if somebody else later takes the old name, their NetMail is copied to the address in the rule. Change or remove the rule when you rename or remove the user. A rule whose `to` is not the user name of anybody is kept, with a warning at startup, and copies nothing until there is such a user.
:::

The message is delivered to the user exactly as without the rule, and the copy is made once it has been. The copy is the message as it arrived, the way NetMail in transit is passed on: the author's name and address, date, `MSGID`, text and character set are untouched, so a reply written on the point goes to the author, not to the board. Only the destination is changed (the header, every `INTL` line and `TOPT`), the board's `Via` line is added, and the attribute word is changed as for NetMail in transit. A request for a receipt is taken out of the copy (the *return receipt* and *audit* attributes, and `RRQ`, `CFM` and `ARQ` in a `FLAGS` kludge): the author asked the addressee, and would otherwise get a second receipt from the point. The copy is not stored in the message base. It is made when the NetMail is imported: NetMail that was in the board before the rule was written is not sent, and neither is a message imported a second time.

Where the copy is handed over:

* a point of the board at its own `nodes` entry, which it must have: an entry that names the point, not a wildcard that covers it. Write `copyTo` as that entry is written: with a domain in the entry's key (`"21:1/121.1@fsxnet"`), `copyTo` needs the same domain, in the same case, or the rule is not used;
* the point of another node at its boss node, since only the board's own points collect their mail from the board;
* a node, a boss node included, at its own entry when that has `routeNetMail`, and otherwise where `netMail::routes` says, or at its `nodes` entry when no route covers it.

The network a copy leaves in is the one of the node it is handed to. With a catch-all route (`"*"`) a `copyTo` in a zone the board has no network for is handed to that route's node, in that node's network: the route is yours, and so is what it reaches.

A rule is not used, with a warning in the log at startup and when the configuration is loaded again, when it has no `to` or no full `copyTo`, when `copyTo` is an address of the board or a point of the board without a `nodes` entry that names it, when there is nowhere to send NetMail for `copyTo`, or when `network` is not the network the copy would leave in.

A NetMail gets no copy when:

* its author is in `skipFrom`;
* it is from `copyTo`, or the packet it came in was sent by `copyTo`;
* it is from one of the board's own addresses;
* a `Via` line shows it has already been through the board, as a copy that comes back would;
* it has no `INTL` line.

A copy that cannot be written is a warning in the log. The message is delivered all the same, and the rest of the packet is imported as usual.
