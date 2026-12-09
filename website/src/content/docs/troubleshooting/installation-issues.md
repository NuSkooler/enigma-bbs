---
title: Installation & Upgrade Issues
description: "Startup errors from a native module that did not install, compile failures, and the menu and theme entries an upgrade can leave behind."
sidebar:
    order: 0
---
## Could Not Locate the Bindings File

If ENiGMA½ stops at startup with

```
Error initializing: Error: Could not locate the bindings file. Tried:
 → ...\node_modules\better-sqlite3\build\better_sqlite3.node
```

or with *"Cannot find module ...better_sqlite3.node"*, the native module for
SQLite is not installed: `npm ci` did not finish. Run `npm ci` again in the
ENiGMA½ directory and read its output to the end; the last error it prints is
the one to fix, usually one of the compile errors below. Start ENiGMA½ only once
`npm ci` completes without an error.

With ENiGMA½ 0.7.0 on Node.js 26, `better-sqlite3` had no prebuilt binary and
had to be compiled, so on Windows without the build tools `npm ci` stopped and
startup gave this error. Newer releases have a prebuilt binary for Node.js 26;
alternatively, run 0.7.0 on Node.js 24 or 22 (delete `node_modules` and run
`npm ci` again). See [Native Module Compile Errors](#native-module-compile-errors).

## Native Module Compile Errors

Two of ENiGMA½'s dependencies include C++ bindings, `better-sqlite3` and
`node-pty`. `node-pty` ships prebuilt binaries for Windows (x64 and ARM64) and
macOS in its package. `better-sqlite3` downloads a prebuilt binary for your
Node.js version from GitHub during `npm ci`, for Windows and macOS (x64 and
ARM64) and Linux (x64, ARM64 and 32-bit ARM). `npm ci` compiles:

* `node-pty` on Linux and other UNIX-like systems, always;
* `better-sqlite3` where it has no prebuilt binary to download: 32-bit Windows,
  FreeBSD and other less common systems, a Node.js major newer than the
  `better-sqlite3` version in use, or when the download fails (no access to
  github.com).

Compiling needs Python 3, `make` and a C++ compiler (`sudo apt install
build-essential python3` on Debian, Ubuntu and Raspberry Pi OS). Errors from
ssh2's optional crypto binding or `cpu-features` can be ignored as long as
`npm ci` finishes: both are optional.

Once the toolchain is fixed, run `npm ci` again. To compile `better-sqlite3`
even where a prebuilt binary exists:

```bash
npm rebuild --build-from-source better-sqlite3
```

Where the failure is the compiler itself rather than the package, override which
one is used:

```bash
env CC=gcc CXX=g++ npm rebuild --build-from-source node-pty
```

:::tip
On a Raspberry Pi this step is slow enough to look like a hang. It is not — let
it finish. See [Raspberry Pi](../installation/raspberry-pi.md).
:::

On Windows, a compile failure is more often a missing or undetected toolchain.
See [Windows](../installation/windows.md#troubleshooting-node-gyp--visual-studio-not-found).

## Missing Menu & Theme Entries After an Upgrade

New features usually arrive with new `menu.hjson` and `theme.hjson` entries. The
templates ENiGMA½ ships are updated alongside them, but **your** copies are
yours — nothing rewrites them — so a feature can land without the menus to reach
it.

After upgrading, compare your files against the templates in
`misc/menu_templates/` and against the default
`art/themes/luciano_blocktronics/theme.hjson`, and merge in what is missing.
[Upgrading](../admin/upgrading.md#configuration-file-updates) covers this in more
detail, including using a clean checkout as a reference.

:::tip
`./oputil.js config validate` reports unknown keys and type mismatches in
`config.hjson`, which catches a different class of upgrade damage. See
[oputil](../admin/oputil.md).
:::
