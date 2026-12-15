---
title: Windows
description: "Install ENiGMA½ on Windows: Node.js, Git and 7-Zip; no compiler needed on 64-bit Windows."
sidebar:
    order: 6
---
ENiGMA½ will run on both 32bit and 64bit Windows. If you want to run 16bit doors natively then you should use a 32bit Windows.

## Prerequisites

### Node.js

Download and install Node.js from [nodejs.org](https://nodejs.org/). Use the current **LTS release** — non-LTS/bleeding-edge versions are not tested and may cause issues.

### Native modules: no build tools needed

ENiGMA½'s native modules, `better-sqlite3` and `node-pty`, have prebuilt binaries for 64-bit Windows,
x64 and ARM64, on every Node.js version ENiGMA½ supports (22 and up, Node.js 26 included). `node-pty`
carries them in its package; `better-sqlite3` downloads the one for your Node.js version from GitHub
during `npm ci`. There is nothing to compile, so you do **not** need Python or the Visual Studio Build
Tools.

`npm ci` may still try to compile two optional extras, ssh2's crypto binding and `cpu-features`, and print
errors when it cannot. Both are optional: as long as `npm ci` finishes, those errors can be ignored.

The build tools are only needed where there is no prebuilt binary to use: on 32-bit Windows (where Node.js
22 is the last release with 32-bit Windows builds), and when `better-sqlite3` cannot download its binary
(no access to github.com) or is installed on a Node.js major newer than it has binaries for. There, install
[Python 3](https://www.python.org/downloads/) and the
[Visual Studio Build Tools](https://visualstudio.microsoft.com/downloads/) (under *Tools for Visual Studio*) with the
**"Desktop development with C++"** workload before running `npm ci`. See
[Troubleshooting](#troubleshooting-node-gyp--visual-studio-not-found) below if node-gyp does not find them.

### Git

Install [Git](https://git-scm.com/downloads) and optionally [TortoiseGit](https://tortoisegit.org/download/).

### 7-Zip

Install [7-Zip](https://www.7-zip.org/download.html) and add it to your `PATH`:

1. Right click `This PC` and select `Properties`
2. Go to the `Advanced` tab and click `Environment Variables`
3. Select `Path` under `System Variables` and click `Edit`
4. Click `New` and paste the path to 7-Zip (e.g. `C:\Program Files\7-Zip`)
5. Close and reopen your console — type `7z` to verify it works

(See [Archivers](../configuration/archivers.md) for additional archive utilities.)

---

## Installation

1. Clone ENiGMA½ — browse to the directory you want and run:
    ```powershell
    git clone "https://github.com/NuSkooler/enigma-bbs.git"
    ```
    Optionally use TortoiseGit by right clicking the directory and selecting `Git Clone`.

    Then check out the latest [release](https://github.com/NuSkooler/enigma-bbs/releases), or stay on `master` for the edge (see [Manual Installation](manual.md#enigma-bbs)):
    ```powershell
    cd enigma-bbs
    git checkout v0.7.0
    ```

2. Install ENiGMA½:
    ```powershell
    npm ci
    ```

3. Generate your initial configuration:
    ```powershell
    node .\oputil.js config new
    ```

4. Edit your configuration files in `enigma-bbs\config` with [Notepad++](https://notepad-plus-plus.org/downloads/) or [Visual Studio Code](https://code.visualstudio.com/Download).

5. Run ENiGMA½:
    ```powershell
    node .\main.js
    ```

Then [test your installation](testing.md).

See [Production Installation](production.md) when you are ready to go live.

---

## Troubleshooting: "Could not locate the bindings file"

If `node .\main.js` stops with *"Could not locate the bindings file"* or *"Cannot find module
...better_sqlite3.node"*, `npm ci` did not finish. Run it again and read its output to the end: the last
error it prints is the one to fix. See [Installation Issues](../troubleshooting/installation-issues.md#could-not-locate-the-bindings-file).

## Troubleshooting: node-gyp / Visual Studio Not Found

This only applies where something has to be compiled (see
[Native modules](#native-modules-no-build-tools-needed)). If `npm ci` fails with an error like *"could not
find a version of Visual Studio"* or *"unknown version found"*, node-gyp is not detecting your VS Build
Tools installation. Try:

```powershell
npm config set msvs_version 2022
npm ci
```

If problems persist, see the [node-gyp Windows installation guide](https://github.com/nodejs/node-gyp#on-windows) for further troubleshooting steps.
