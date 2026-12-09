---
title: Manual Installation
description: "Install prerequisites, Node.js and ENiGMA½ by hand when you would rather not use the script."
sidebar:
    order: 5
---
For Linux environments it's recommended you run the [install script](install-script.md). If you like to
do things manually, read on...

## Prerequisites
* [Node.js](https://nodejs.org/): the version in `package.json`'s `engines` field, currently **22 or higher**.
  * **Tip:** on Linux/UNIX, use a version manager such as [mise](https://mise.jdx.dev/), which the [install script](install-script.md) uses.

* On Linux and other UNIX-like systems: [Python 3](https://www.python.org/downloads/), `make` and a C++
  compiler such as GCC or Clang (`sudo apt install build-essential python3` on Debian, Ubuntu and
  Raspberry Pi OS). `npm ci` compiles `node-pty` there. `better-sqlite3` downloads a prebuilt binary
  on x64, ARM64 and 32-bit ARM, and is compiled only where none is published.

* On Windows (64-bit) and macOS: nothing extra. `npm ci` installs prebuilt binaries for both native
  modules, `better-sqlite3` and `node-pty`. See [Windows](windows.md#native-modules-no-build-tools-needed).

* [Git](https://git-scm.com/downloads) to check out the ENiGMA source code.

## Node.js
### With mise
[mise](https://mise.jdx.dev/) installs and manages Node.js versions on most UNIX-like systems, and is what the [install script](install-script.md) uses. Install it following [its instructions](https://mise.jdx.dev/getting-started.html), then install Node.js. Use the major version from the `engines` field in ENiGMA½'s `package.json` (22 at the time of writing):

```bash
mise use -g node@22
node -v
```

Other version managers, such as [nvm](https://github.com/nvm-sh/nvm), work too.

On Windows, [download the installer](https://nodejs.org/en/download/) or use a version manager such as [nvm-windows](https://github.com/coreybutler/nvm-windows).

## ENiGMA BBS
Clone the repository, then check out the release you want to run:

```bash
git clone https://github.com/NuSkooler/enigma-bbs.git
cd enigma-bbs
git checkout v0.7.0    # the latest release, from https://github.com/NuSkooler/enigma-bbs/releases
```

Git reports a "detached HEAD" after checking out a tag: that is expected. To run the edge instead, with every change merged since the last release, stay on `master` and skip the `git checkout`. See [Upgrading](../admin/upgrading.md) for moving between versions later.

## Install Node Packages
```bash
npm ci
```
:::note
At the moment you might see a few warnings about packages being deprecated or replaced. This is a known issue that will be resolved in the future.
:::

## Other Recommended Packages
ENiGMA BBS makes use of a few packages for archive and legacy protocol support. They're not pre-requisites for running ENiGMA, but without them you'll miss certain functionality. Once installed, they should be made available on your systems `PATH`.

:::note
Please see [External Binaries](../configuration/external-binaries.md) for information on setting these up.
:::

:::note
Additional information in [Archivers](../configuration/archivers.md) and [File Transfer Protocols](../configuration/file-transfer-protocols.md)
:::

## Config Files
You'll need a basic configuration to get started. The main system configuration is handled via `config/config.hjson`. This is an [HJSON](https://hjson.github.io/) file (compliant JSON is also OK). See [Configuration](../configuration/hjson.md) for more information.

Use `oputil.js` to generate your **initial** configuration:

```bash
./oputil.js config new
```

Follow the prompts! Then [test your installation](testing.md).
