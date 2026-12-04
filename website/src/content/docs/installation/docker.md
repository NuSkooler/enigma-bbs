---
title: Docker
description: "Run ENiGMA½ from the official container image, including the volumes you need to persist."
sidebar:
    order: 3
---

:::caution
You'll need Docker installed before going any further. Installing it is out of scope of these docs, but you can find full instructions for every operating system on the [Docker website](https://docs.docker.com/engine/install/).
:::

## Quick Start
Prepare a folder where you are going to save your bbs files.

1. Generate some config for your BBS: \
You can perform this step from anywhere - but make sure to consistently run it from the same place to retain your config inside the docker guest.

```bash
docker run -it -p 8888:8888 \
--name "ENiGMABBS" \
-v "$(pwd)/config:/enigma-bbs/config" \
-v "$(pwd)/db:/enigma-bbs/db" \
-v "$(pwd)/logs:/enigma-bbs/logs" \
-v "$(pwd)/filebase:/enigma-bbs/filebase" \
-v "$(pwd)/art:/enigma-bbs/art" \
-v "$(pwd)/mods:/enigma-bbs/mods" \
-v "$(pwd)/userdata:/enigma-bbs/userdata" \
-v "$(pwd)/mail:/mail" \
enigmabbs/enigma-bbs:latest
```
2. Run it: \
You can use the same command as above, just daemonize and drop interactiveness (we needed it for config but most of the time docker will run in the background)

```bash
docker run -d -p 8888:8888 \
--name "ENiGMABBS" \
-v "$(pwd)/config:/enigma-bbs/config" \
-v "$(pwd)/db:/enigma-bbs/db" \
-v "$(pwd)/logs:/enigma-bbs/logs" \
-v "$(pwd)/filebase:/enigma-bbs/filebase" \
-v "$(pwd)/art:/enigma-bbs/art" \
-v "$(pwd)/mods:/enigma-bbs/mods" \
-v "$(pwd)/userdata:/enigma-bbs/userdata" \
-v "$(pwd)/mail:/mail" \
enigmabbs/enigma-bbs:latest
```
### Restarting and Making changes
If you make any changes to your host config folder they will persist, and you can just restart ENiGMABBS container to load any changes you've made.

```bash
docker restart ENiGMABBS
```

`docker stop` and `docker restart` kill the container 10 seconds after asking it to stop, which
can cut ENiGMA½'s shutdown short; `-t 30` gives it longer. See
[Stopping](production.md#stopping).

:::tip
Configuration will be stored in `$(pwd)/enigma-bbs/config`.
:::

:::tip
Windows users — you'll need to switch out `$(pwd)/enigma-bbs/config` for a Windows-style path.
:::

Once the container is up, [test your installation](testing.md).

## Image tags

Images are published to Docker Hub as `enigmabbs/enigma-bbs`, under these tags:

| Tag | What it is | Changes |
|:----|:-----------|:--------|
| `:latest` | The latest release | At each release (not for a patch to an older line) |
| `:X.Y` (e.g. `:0.7`) | The latest patch release of `X.Y` | At each `X.Y.Z` release |
| `:X.Y.Z` (e.g. `:0.7.0`) | Exactly that release | Never |
| `:X.Y.Z-rc.N` (e.g. `:0.7.0-rc.1`) | A release candidate | Never |
| `:edge` | The `master` branch | At every push to `master` |

To choose:

* **`:latest`** if you want each release as it comes, and no more. Read
  [UPGRADE](https://github.com/NuSkooler/enigma-bbs/blob/master/UPGRADE.md) before pulling a
  new one.
* **`:0.7`** (or whichever line you run) to get that line's bug fix releases but no new minor
  version.
* **`:0.7.0`** to pin one release and upgrade only when you change the tag.
* **`:edge`** to track `master`, as `:latest` did before 0.7.0. It is what is on `master` now:
  newer, and less tested.

:::caution[Before 0.7.0]
Until 0.7.0 is released, `:latest` still follows `master`, as it always has, and is the same
image as `:edge`. From 0.7.0 on, `:latest` is releases only. If you want to keep getting
everything on `master`, switch to `:edge` now.
:::

`docker exec ENiGMABBS ./oputil.js --version` and the image's `org.opencontainers.image.version`
label show which version an image is. An `:edge` image says how far past the last release it
is, e.g. `0.7.0-14-gabc1234`.

## Architecture and file transfers

Images are published for `linux/amd64`, `linux/arm64` and `linux/arm/v7`, each built natively,
and every one of them ships a matching `sexyz`. All four default X/Y/ZModem handlers work out
of the box on all three, as does **ZModem 8k** (`zmodem8kSz`), which uses `sz`/`rz` from
`lrzsz`.

The `sexyz` binaries are cross compiled from Synchronet's own source rather than downloaded —
upstream publishes ready-made builds for Win32 only. `docker/sexyz/build.sh` does the build and
`docker/sexyz/manifest.json` records which upstream commit each one came from. The image build
runs `sexyz v` after selecting the binary, so an architecture mismatch fails the build instead
of reaching users (which is what [#797](https://github.com/NuSkooler/enigma-bbs/issues/797)
was).

See [File Transfer Protocols](../configuration/file-transfer-protocols.md) for the full picture.

## Archivers and file descriptions

The image ships every program ENiGMA½'s default [archivers](../configuration/archivers.md) and
description tools call, on all three platforms, so uploads are listed and described with no
setup:

| Program | Used for |
|:--------|:---------|
| `zip`, `unzip` | ZIP (`InfoZip`) |
| `7za` | 7-Zip (`7Zip`) |
| `lha` | LHA/LZH (`Lha`) |
| `arj` | ARJ (`Arj`) |
| `unrar` | RAR (`Rar`): RARLAB's, from Debian non-free |
| `tar` | tar, `.tar.gz` (`TarGz`) |
| `unarc` | ARC/PAK, ZOO, ACE, SQZ, UC2, `.Z`, xz, Zstandard, CAB, C64 Lynx/T64/D64, Amiga DMS, and Amiga LZX and Atari ATR (`Unarc`) |
| `exiftool` | descriptions of PDFs, audio, video and images |
| `xdms` | descriptions of Amiga DMS disks |
| `pdftotext` | PDF text, if you configure it (from `poppler-utils`) |

Debian packages neither `unlzx` nor `atr`, so the image reads LZX and ATR with
[unarc](../configuration/archivers.md#unarc) instead. It sets `ENIGMA_UNARC_ARCHIVERS=Atr,Lzx`,
which points those two archivers at the `Unarc` archiver, as the Archivers page shows for
`config.hjson`. `-e ENIGMA_UNARC_ARCHIVERS=` turns the redirection off. Names must match an
archiver key exactly; others are ignored.

An `Atr` or `Lzx` entry in your own `config.hjson` replaces the redirection outright, so it must
be a *complete* archiver entry, with every operation it needs. A partial one, such as
`Lzx: { list: { cmd: "my-unlzx" } }`, is not merged with anything: it becomes the whole `Lzx`
archiver, and listing an LZX then fails.

`unarc` is built from its crates.io release ([lib.rs page](https://lib.rs/crates/unarc-cli)) for each
platform during the image build, pinned by `UNARC_VERSION` in `docker/Dockerfile`. The build then
runs `docker/check_tools.js`, which reads the default archivers and description tools and fails
if any program they call is missing, if `unrar` is not RARLAB's, or if `unarc` is not the pinned
version.

:::note
Files uploaded or imported while an image lacked one of these tools were stored as plain files,
with only a description made from their file name. A rescan re-describes them, taking a
`FILE_ID.DIZ` or similar from inside the archive, for example
`docker exec ENiGMABBS ./oputil.js fb scan --full --update AREA_TAG` (see [oputil](../admin/oputil.md)).
It does not change their recorded file type: they stay plain files in the database.
:::

## enig-term web terminal

The image carries [enig-term](../servers/loginservers/enig-term.md), the browser terminal, at
`/opt/enig-term`. It is off by default, as in any other install: ENiGMA½ serves enig-term from
`ws-term` under its install directory, and the image leaves that empty. To turn it on, point
`wsTerm.root` at the image's copy in your `config.hjson`:

```hjson
contentServers: {
    web: {
        wsTerm: {
            root: /opt/enig-term
        }
    }
}
```

The page needs the [web server](../servers/contentservers/web-server.md) enabled, and a secure
WebSocket (`wss://`) that browsers can reach, so publish the web server's port and the
WebSocket's with `-p`, as well as `8888`. In a container that usually means a TLS proxy in
front of ENiGMA½'s plain `ws` listener (port 8810 by default). The port browsers connect to is
then the proxy's, so set it as the public endpoint, next to `root`:

```hjson
wsTerm: {
    root: /opt/enig-term
    endpoint: "wss://bbs.example.com:44512"
}
```

Then browse to `https://bbs.example.com/_enig/ws-term/`. `root` is read on each request and
`config.hjson` is [hot-reloaded](../configuration/config-files.md#hot-reload), so changing it
needs no container restart. See [The endpoint](../servers/loginservers/enig-term.md#the-endpoint)
for when ENiGMA½ can work the endpoint out itself.

A proxy in another container connects from a private Docker network address, which the default
[`trustedProxies`](../servers/loginservers/websocket.md#trusted-proxies) already covers; set
`proxied: true` in `loginServers.webSocket` so the caller's address and `X-Forwarded-Proto` are
read from it.

The enig-term version is pinned to the image: `ENIG_TERM_VERSION` in `docker/Dockerfile` names
the release, and `ENIG_TERM_SHA256` its checksum, which the build checks. It changes when the
image does. To run a different release, mount your own copy and point `root` at it instead,
for example `-v "$(pwd)/ws-term:/enigma-bbs/ws-term"` with `root` left at its default. The
image has no Amiga fonts, which enig-term does not ship either; a mounted copy can have them
(see enig-term's `tools/fetch-amiga-fonts.mjs`).

## Volumes

Containers by their nature are ephermeral. Meaning, stuff you want to keep (config, database, mail) needs
to be stored outside of the running container. As such, the following volumes are mountable:

| Volume                  | Usage                                                                |
|:------------------------|:---------------------------------------------------------------------|
| /enigma-bbs/art         | Art, themes, etc                                                     |
| /enigma-bbs/config      | Config such as config.hjson, menu.hjson, prompt.hjson, SSL certs etc |
| /enigma-bbs/db          | ENiGMA databases                                                     |
| /enigma-bbs/filebase    | Filebase                                                             |
| /enigma-bbs/logs        | Logs                                                                 |
| /enigma-bbs/mods        | ENiGMA mods                                                          |
| /enigma-bbs/userdata    | Per-user files, such as avatars                                      |
| /enigma-bbs/www         | Optional: custom web server content (see below)                      |
| /mail                   | FTN mail (for use with an external mailer)                           |

`userdata` is a volume from 0.7.0 on ([#1221](https://github.com/NuSkooler/enigma-bbs/issues/1221)).

Mount `www` only if you have custom web content, for example
`-v "$(pwd)/www:/enigma-bbs/www"`. It also holds the stock templates the web server uses
(password reset, 2FA registration, the profile page). An empty `www` mount is given the image's
copies when the container starts, but after that a mounted `www` no longer gets the stock
templates from new images: compare yours with the image's after an upgrade, as in
[Stock files after an upgrade](#stock-files-after-an-upgrade). Left unmounted, `www` comes from
each new image.

The file base stores uploads under `fileBase.areaStoragePrefix`, which defaults to
`/enigma-bbs/file_base/`, and `config new` writes that. When nothing is mounted at
`/enigma-bbs/file_base`, the container links it to the `filebase` volume, so files stored there
are in `filebase` on the host ([#1217](https://github.com/NuSkooler/enigma-bbs/issues/1217)). If
you mounted `file_base` yourself, your mount is used, as before. A prefix that already points at
`/enigma-bbs/filebase/` needs no change.

Mail is handled the same way ([#1227](https://github.com/NuSkooler/enigma-bbs/issues/1227)). The
default FTN/BSO paths (outbound, inbound, secure inbound, reject, TIC transit) and inbound
email's are under `/enigma-bbs/mail/`. When nothing is mounted at `/enigma-bbs/mail`, the
container links it to the `/mail` volume, so queued and untossed mail is kept on the host. Paths
in your config that already point at `/mail/...`, or a mount of your own at `/enigma-bbs/mail`,
are used as they are.

### Stock files after an upgrade

The `art`, `config` and `mods` volumes, and `www` if you mount it, are filled from the image the
first time, when they are empty. After that, a new image's stock files never replace yours: a file you keep may be
your own edit. The image keeps its own copy of them in `/enigma-bbs-pre`, which no volume hides.

Each time the container starts, it logs how many of those stock files your volumes lack, such as
the art for a new feature. `ENIGMA_STOCK_FILES` chooses what it does about them:

| Value | Does |
|:------|:-----|
| `report` | Logs how many are missing, and one example (the default) |
| `copy-missing` | Copies in each missing file, and logs it. Files you have are never changed, but a stock file you deleted comes back |
| `off` | Nothing |

For example, `-e ENIGMA_STOCK_FILES=copy-missing` on `docker run`. Stock files that changed,
such as `art/themes/luciano_blocktronics/theme.hjson`, are not reported, since yours may be an
edited copy. To see how yours differ from the image's:

```bash
docker exec ENiGMABBS diff -ru /enigma-bbs-pre/art /enigma-bbs/art
docker exec ENiGMABBS diff -ru /enigma-bbs-pre/www /enigma-bbs/www
```

`docker cp ENiGMABBS:/enigma-bbs-pre ./enigma-stock` copies them all out, and
`docker cp ENiGMABBS:/enigma-bbs/misc ./enigma-stock/misc` the config and menu templates.

To upgrade, see [Upgrading Docker](../admin/upgrading.md#upgrading-docker).


## Building your own image

Customising the Docker image is easy!

1. Clone the ENiGMA-BBS source.
2. Build the image
```bash
docker build -t enigmabbs -f ./docker/Dockerfile .
```

The Dockerfile has four stages. A `build` stage installs a compiler toolchain and runs
`npm ci`, which is where the native modules (node-pty, better-sqlite3 and friends) are
compiled. An `unarc` stage builds `unarc` with Rust; it runs on the machine doing the build
and cross compiles for each target platform, which takes a minute or two where building
under emulation would take far longer. An `enig-term` stage downloads the pinned enig-term
release and checks it; its files are the same on every platform, so it too runs once, on the
machine doing the build. The stage that ships installs only the runtime packages -- the
archivers, the description tools and `lrzsz` -- and copies `node_modules`, the `unarc` binary
and enig-term's files out of the other three, so no compiler reaches the published image
([#814](https://github.com/NuSkooler/enigma-bbs/issues/814)). Because the compiled modules
are copied rather than rebuilt, the `build` stage and the one that ships must start from the
same base image; keep them in step if you change one.

`ENIGMA_DOCKER_LIVE=1 npm run test:live` builds the image and checks it from the inside:
that the toolchain is absent, the archivers, description tools and `sexyz` are present, and
the copied native modules load. Point `ENIGMA_DOCKER_IMAGE` at a tag to check an image you
already have.

3. Run the image
```bash
docker run -it -p 8888:8888 --name "ENiGMABBS" -v "$(pwd)/config:/enigma-bbs/config" -v "$(pwd)/db:/enigma-bbs/db" -v "$(pwd)/logs:/enigma-bbs/logs" -v "$(pwd)/filebase:/enigma-bbs/filebase" -v "$(pwd)/art:/enigma-bbs/art" -v "$(pwd)/mods:/enigma-bbs/mods" -v "$(pwd)/userdata:/enigma-bbs/userdata" -v "$(pwd)/mail:/mail" enigmabbs
```
