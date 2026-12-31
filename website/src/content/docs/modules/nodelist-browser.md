---
title: Nodelist Browser
description: "Browsing and searching the FTN nodelists compiled from the file areas."
sidebar:
    order: 38
---
## The Nodelist Browser Module
The built in `nodelist_browser` module lets users look through the FTN [nodelists](../messageareas/ftn.md#nodelists) the board has compiled: a list of nodes with the selected one's entry beside it, and a search by address or by name.

It reads what was compiled and nothing else. It sends no mail, and until a network has a nodelist configured and compiled, the list is empty.

The default menus reach it from the private mail menu with `N`.

## Screens
The module has two screens that take turns, each with its own art and form:

| Screen | Art | Form | What it holds |
|--------|-----|------|---------------|
| The list | `config.art.list` | `0` | The nodes, and the entry of the selected one |
| The search | `config.art.search` | `1` | The text to search for |

The list is shown a page at a time, `maxResults` nodes to a page, in the order of the lists: network, then address. With several networks, one key goes from all of them to each one in turn, so the nodes of a small network are not pages away behind a large one's.

A search replaces the list with what it found. A search that finds nothing leaves the list as it was and says so on the search screen.

The text of a search is taken as:

* an address or the start of one when it holds only digits and `:`, `/`, `.` — `21:1/100`, `21:1/` (every node of that net), `1/100` (that net and node in any zone);
* otherwise words, each of which must be found in the sysop's name, the system's name or its location.

## Configuration
### Config Block
Available `config` block entries:
* `art`: The art of the two screens: `list` and `search`.
* `maxResults`: How many nodes a page of the list holds. Defaults to `200`, and cannot be more than `500`. When there is a page after the one shown, `{more}` below is `+`.
* `nodesOnly`: Leave the `Zone`, `Region` and `Host` lines of a nodelist out. Defaults to `true`.
* `network`: Show the nodes of this network only (its key in `messageNetworks.ftn.networks`), with no way to another. Every network when unset.
* `allNetworksText`: What `{network}` below says when every network is shown. Defaults to `all networks`.
* `emptySearchText`: What the search screen says to a search with no text. Defaults to `Type an address or a name`.
* `noMatchText`: What it says when nothing was found. Defaults to `No node matches that`.

### Menu Methods
| Method | What it does |
|--------|--------------|
| `@method:newSearch` | Shows the search screen |
| `@method:search` | Searches for the form's `searchText` |
| `@method:cancelSearch` | Goes back to the list as it was |
| `@method:showAll` | Lists every node again, from the first page |
| `@method:nextPage` | The page after this one, of the list or of a search |
| `@method:prevPage` | The page before |
| `@method:nextNetwork` | From all networks to the first with a list, the next, and back to all |

### Theming
The list screen (form `0`):

| MCI | What it shows |
|-----|---------------|
| `VM1` | The nodes |
| `TL2` | System name of the selected node |
| `TL3` | Sysop |
| `TL4` | Address |
| `TL5` | Network |
| `TL6` | Location |
| `TL7` | How to reach it over the Internet, from its `INA`, `IBN` and `ITN` flags: the host name, with the BinkP port when it is not 24554 |
| `TL8` | The flags, as the nodelist has them |
| `TL9` | Kind of entry: `Node`, `Hub`, `Pvt`, `Hold`, `Down`, `Point`, or `Zone`, `Region`, `Host` |
| `TL10`+ | Custom views; see below |

The following `itemFormat` object is provided to MCI 1 (ie: `%VM1`):
* `address`: The node's address, e.g. `21:1/100` or `21:1/100.2`. `{text}` also contains this value.
* `name`: System name
* `sysop`: Sysop
* `location`: Location
* `network`: The network's key in `messageNetworks.ftn.networks`
* `list`: `nodelist`
* `kind`: Kind of entry, as for `TL9`
* `flags`: The flags
* `internet`: As for `TL7`
* `zone`, `net`, `node`, `point`: The parts of the address
* `phone`, `speed`: The phone number and speed fields of the entry

Custom views from MCI 10 up take their format from `listInfoFormat10`, `listInfoFormat11`... in the `config` block, with these fields:
* `count`: How many nodes this page of the list holds
* `more`: `+` when there is a page after this one, otherwise empty
* `page`: The page shown, from 1
* `network`: The network shown, or `allNetworksText` for all of them
* `selected`: The position of the selected node in the list
* `searchText`: What was searched for; empty when every node is listed
* `list`: `nodelist`, for the selected node

Without a `listInfoFormat10`, MCI 10 shows `{count}{more} nodes, page {page}, {network}`.

The texts given to `itemFormat` have their pipe characters doubled, so a system name such as `|20|14LOUD` is shown as written and sets no colours.

The search screen (form `1`):

| MCI | What it shows |
|-----|---------------|
| `ET1` | The text to search for (`argName: searchText`) |
| `TL2` | Why a search could not be done |

:::note
What a nodelist says about a node is somebody else's text. It is shown as text: pipe codes and control sequences in it are not interpreted.
:::
