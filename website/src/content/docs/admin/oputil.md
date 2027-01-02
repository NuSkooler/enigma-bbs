---
title: oputil
description: "The oputil command line tool — users, config, message bases, file bases and FTN maintenance."
sidebar:
    order: 2
---
## The oputil CLI
ENiGMA½ comes with `oputil.js` henceforth known as `oputil`, a command line interface (CLI) tool for sysops to perform general system and user administration. You likely used oputil to do the initial ENiGMA configuration.

Let's look the main help output as per this writing:

```
usage: oputil.js [--version] [--help]
                  <command> [<arguments>]

Global arguments:
  -c, --config PATH         Specify config path (default is ./config/)
  -n, --no-prompt           Assume defaults (don't prompt for input where possible)
  --verbose                 Verbose output, where applicable

Commands:
  user                      User management
  config                    Configuration management
  fb                        File base management
  mb                        Message base management
  bso                       FTN/BSO outbound spool inspection
  ap                        ActivityPub management
  ssh                       SSH key management
  fat                       FAT disk image management
  v86                       v86 x86 emulation tools
  amiga-door                Amiga door image (FFS) building and inspection
  rest                      REST API management
```

Commands break up operations by groups:

| Command   | Description   |
|-----------|---------------|
| `user`    | User management   |
| `config`  | System configuration and maintenance |
| `fb`      | File base configuration and management    |
| `mb`      | Message base configuration and management |
| `bso`     | FTN/BSO outbound spool inspection and queue hygiene |
| `fat`     | FAT disk image inspection and modification |
| `v86`     | Boot disk images in the v86 x86 emulator |
| `amiga-door` | Build and inspect Amiga door images (FFS) |
| `ap`      | ActivityPub management |
| `ssh`     | SSH host key management |
| `rest`    | REST API key management |

Global arguments apply to most commands and actions:
* `--config`: Specify configuration directory if it is not the default of `./config/`. Relative paths in that `config.hjson` resolve as they do for `main.js`; see [Relative Paths](../configuration/config-hjson.md#relative-paths).
* `--no-prompt`: Assume defaults and do not prompt when possible.

Type `./oputil.js <command> --help` for additional help on a particular command. The following sections will describe them.

## User
The `user` command covers various user operations.

```
usage: oputil.js user <action> [<arguments>]

Actions:
  info USERNAME                Display information about a user

  pw USERNAME PASSWORD         Set a user's password
  (passwd|password)

  rm USERNAME                  Permanently removes user from system
  (del|delete|remove)

  rename USERNAME NEWNAME      Rename a user
  (mv)

  2fa-otp USERNAME SPEC        Enable 2FA/OTP for the user
  (otp)

  The system supports various implementations of Two Factor Authentication (2FA)
  One Time Password (OTP) authentication.

  Valid specs:
    disable : Removes 2FA/OTP from the user
    google  : Google Authenticator
    hotp    : HMAC-Based One-Time Password Algorithm (RFC-4266)
    totp    : Time-Based One-Time Password Algorithm (RFC-6238)

  activate USERNAME            Set a user's status to "active"

  deactivate USERNAME          Set a user's status to "inactive"

  disable USERNAME             Set a user's status to "disabled"

  lock USERNAME                Set a user's status to "locked"

  group USERNAME [+|~]GROUP    Adds (+) or removes (~) user from a group

  time USERNAME MINUTES        Set the user's daily time allowance, in minutes,
  time USERNAME clear          overriding any users.timeLimits band. 0 means
                               unlimited; "clear" removes the override so the
                               bands apply again.

  import-ssh-key USERNAME KEYFILE
                               Import a SSH public key for a user from KEYFILE

  remove-ssh-key USERNAME      Remove a user's SSH public key

  list [FILTER]                List users with optional FILTER.

  Valid filters:
    all      : All users (default).
    disabled : Disabled users.
    inactive : Inactive users.
    active   : Active (regular) users.
    locked   : Locked users.

info arguments:
  --security                   Include security information in output

2fa-otp arguments:
  --qr-type TYPE               Specify QR code type

  Valid QR types:
    ascii : Plain ASCII (default)
    data  : HTML data URL
    img   : HTML image tag
    svg   : SVG image

  --out PATH                   Path to write QR code to. defaults to stdout
```

| Action    | Description       | Examples                              | Aliases   |
|-----------|-------------------|---------------------------------------|-----------|
| `info` | Display user information| `./oputil.js user info joeuser` | N/A |
| `pw`        | Set password      | `./oputil.js user pw joeuser s3cr37`  | `passwd`, `password` |
| `rm`        | Removes user      | `./oputil.js user del joeuser`        | `remove`, `del`, `delete` |
| `rename` | Renames a user | `./oputil.js user rename joeuser joe` | `mv` |
| `2fa-otp` | Manage 2FA/OTP for a user | `./oputil.js user 2fa-otp joeuser googleAuth` | `otp`
| `activate` | Activates user, clearing any lock and the failed login count | `./oputil.js user activate joeuser`   | N/A   |
| `deactivate`    | Deactivates user  | `./oputil.js user deactivate joeuser` | N/A   |
| `disable`   | Disables user (user will not be able to login)    | `./oputil.js user disable joeuser`    | N/A   |
| `lock` | Locks the user account: no logins, with any password or key, until `activate`. Unlike a lock from failed logins, it does not run out (`users.failedLogin.autoUnlockMinutes`) and an email password reset does not clear it | `./oputil.js user lock joeuser` | N/A |
| `group`   | Modifies users group membership   | Add to group: `./oputil.js user group joeuser +derp`<br/>Remove from group: `./oputil.js user group joeuser ~derp`   | N/A    |
| `time`   | Sets a user's daily time allowance, overriding any [`users.timeLimits`](../configuration/time-limits.md) band. `0` means unlimited; `clear` removes the override so the bands apply again.   | `./oputil.js user time joeuser 120`<br/>`./oputil.js user time joeuser clear`   | N/A    |
| `import-ssh-key` | Sets a user's [SSH public key](../modules/user-ssh-key-config.md) from a file holding an OpenSSH public key, replacing any key on file | `./oputil.js user import-ssh-key joeuser ~/.ssh/id_ed25519.pub` | N/A |
| `remove-ssh-key` | Removes a user's SSH public key | `./oputil.js user remove-ssh-key joeuser` | N/A |

#### Manage 2FA/OTP
While `oputil.js` can be used to manage a user's 2FA/OTP, it is highly recommended to require users to opt-in themselves. See [Security](../configuration/security.md) for details.

## Configuration
The `config` command allows sysops to perform various system configuration and maintenance tasks.

```
usage: oputil.js config <action> [<arguments>]

Actions:
  new                      Generate a new / default configuration

  cat                      Write current configuration to stdout

  validate                 Check config.hjson, menu.hjson, achievements.hjson
                           and each theme for problems

cat arguments:
  --no-colors              Disable color
  --no-comments            Strip any comments

validate arguments:
  --check-env              Also report @environment:, @file: and @reference:
                           specs that do not resolve in this environment
  --no-colors              Disable color
```

| Action    | Description       | Examples                              |
|-----------|-------------------|---------------------------------------|
| `new`     | Generates a new/initial configuration. The last three questions offer the [PETSCII starter menus and theme](../servers/loginservers/petscii.md#starter-menus-and-theme) for Commodore 64/128 callers, the [ATASCII starter menus and theme](../servers/loginservers/atascii.md#starter-menus-and-theme) for Atari 8-bit callers and the [RIP starter menus](../servers/loginservers/rip.md#starter-menus) for RIPscrip callers (each defaults to no; no to all three leaves the output exactly as before; each yes gives the connect menu a branch of its own). | `./oputil.js config new` (follow the prompts) |
| `cat` | Pretty prints current `config.hjson` configuration to stdout. | `./oputil.js config cat` |
| `validate` | Checks `config.hjson`, `menu.hjson`, `achievements.hjson` and each theme for problems, without starting the system. Exits non-zero when errors are found, so it can be used from a script. See [Validating](#validating). | `./oputil.js config validate` |

### Validating
`config validate` reports problems with your configuration (such as misspelled keys, values of the wrong type and unknown references) before you restart, rather than in a log afterwards. It does not need the databases, so it works even when the system cannot start.

```shell
./oputil.js config validate
./oputil.js config validate --check-env
```

With `--check-env` it also reports any `@environment:`, `@file:` and `@reference:` specs that do not resolve in the environment the command runs in. Run it as the same user and with the same environment variables as the BBS itself. See [Configuration Files](../configuration/config-files.md).

Colour is used when output is a terminal. Use `--no-colors` to turn it off (`--no-color` and the `NO_COLOR` environment variable are also honoured); `config cat` accepts `--no-colors`.

## SSH
The `ssh` command manages the SSH host key used by the [SSH login server](../servers/loginservers/ssh.md).

```
usage: oputil.js ssh <action> [<arguments>]

Actions:
  create                      Generate a new SSH host key and write it, with
                              mode 0600, to the file the SSH server reads:
                              loginServers.ssh.privateKeyPem. Asks to confirm,
                              and asks again before replacing an existing key.
                              Set loginServers.ssh.privateKeyPass to the
                              passphrase you enter. Run it as the account the
                              BBS runs under, or the server cannot read the key.

create arguments:
  --force                     Replace an existing key without the second
                              question (the first confirmation is still asked)
```

| Action    | Description       | Examples                              |
|-----------|-------------------|---------------------------------------|
| `create`  | Generates a 2048 bit RSA host key and writes it, with mode `0600`, to `loginServers.ssh.privateKeyPem` (by default `config/security/ssh_private_key.pem` under the install directory). You are asked to confirm, and asked again before an existing key is replaced (`--force` skips the second question). The passphrase is asked for twice, masked, must be at least 8 characters and cannot start or end with a space; set it as `privateKeyPass`. Run it as the account the BBS runs under, since the key file it writes is owned by whoever runs it. Does not need `openssl`. See [Generate a SSH Private Key](../servers/loginservers/ssh.md#generate-a-ssh-private-key). | `./oputil.js ssh create`<br/>`./oputil.js ssh create --force` |

## ActivityPub
The `ap` command manages ActivityPub for local users. The web server and the ActivityPub handler must be enabled; see [ActivityPub Handler](../servers/contentservers/activitypub-handler.md).

```
usage: oputil.js ap <action> [<arguments>]
Actions:
  condition USERNAME          Condition user with system ActivityPub defaults

  Instead of an actual USERNAME, the '*' character may be substituted.

condition arguments:
  --force                     Force condition; overrides any existing settings
```

| Action    | Description       | Examples                              |
|-----------|-------------------|---------------------------------------|
| `condition` | Applies the system ActivityPub defaults to a user, or to every user with `*`. `--force` overrides any existing settings. | `./oputil.js ap condition joeuser`<br/>`./oputil.js ap condition '*' --force` |

## REST API
The `rest` command manages API keys for the [REST API](../servers/contentservers/rest-api.md#api-keys-automated--programmatic-access), where the details of using a key are found.

```
usage: oputil.js rest <action> [<arguments>]

Actions:
  api-key generate USERNAME    Generate a new API key for USERNAME
  api-key list [USERNAME]      List API keys (all users, or filtered by USERNAME)
  api-key revoke ID            Revoke an API key by its numeric ID

api-key generate arguments:
  --user USERNAME              Username (alternative to positional argument)
  --label LABEL                Human-readable label for this key (optional)
  --scope SCOPE                Permissions scope: read, write, or read,write (default: read)

api-key list arguments:
  --user USERNAME              Filter to a specific user (optional)

api-key revoke arguments:
  --id ID                      Key ID to revoke (alternative to positional argument)
```

| Action    | Description       | Examples                              |
|-----------|-------------------|---------------------------------------|
| `api-key generate` | Generates a key for a user | `./oputil.js rest api-key generate sysop --label "Discord bot" --scope read` |
| `api-key list` | Lists keys, for all users or one | `./oputil.js rest api-key list --user sysop` |
| `api-key revoke` | Revokes a key by its numeric ID | `./oputil.js rest api-key revoke 3` |

## File Base Management
The `fb` command provides a powerful file base management interface.

```
usage: oputil.js fb <action> [<arguments>]

Actions:
  scan AREA_TAG[@STORAGE_TAG]  Scan specified area

  May contain optional GLOB as last parameter.
  Example: ./oputil.js fb scan d0pew4r3z *.zip

  virus-scan CRITERIA [...]    Rescan existing entries with the file scanners
                               (report only)

  CRITERIA may be any of the following:
    - Area tag, with simple wildcards ("*" is every area)
    - Area tag with @storageTag suffix
    - File ID, SHA-256 (or the start of one), or filename including
      '*' wildcards
  An area match wins over a filename wildcard.

  quarantine list              List what is in the file scanning quarantine
  quarantine release NAME      Import a quarantined file into a file base area
  quarantine delete NAME       Delete a quarantined file and its sidecar

  mark-safe FILE_ID|SHA256     Put a file's SHA-256 on the file scanning
                               allowlist and clear "infected" from its entries
  mark-safe --list             List the allowlist
  mark-safe --remove SHA256    Take a SHA-256 off the allowlist

  info CRITERIA                Display information about areas and/or files

  mv SRC [SRC...] DST          Move matching entry(s)
  (move)

  Source may be any of the following:
    - Filename including '*' wildcards
    - SHA-1
    - File ID
    - Area tag with optional @storageTag suffix
  Destination is area tag with optional @storageTag suffix

  rm SRC [SRC...]              Remove entry(s) from the system
  (del|delete|remove)

  Source may be any of the following:
    - Filename including '*' wildcards
    - SHA-1
    - File ID
    - Area tag with optional @storageTag suffix

  desc CRITERIA                Updates an file base entry's description

  Launches an external editor using $VISUAL, $EDITOR, or vim/notepad.

  import-areas FILEGATE.ZXX    Import file base areas using FileGate RAID type format

scan arguments:
  --tags TAG1,TAG2,...         Specify hashtag(s) to assign to discovered entries

  --desc-file [PATH]           Prefer file descriptions from supplied input file

  If a file description can be found in the supplied input file, prefer that description
  over other sources such related FILE_ID.DIZ. Path must point to a valid FILES.BBS or
  DESCRIPT.ION file.

  --update                     Attempt to update information for existing entries
  --full                       Perform a full scan (default is quick)
  --virus-scan                 Run file (virus) scanning on each new file first

  --virus-scan needs fileBase.scanning enabled and uses the scanners whose
  "sources" include "oputil", or that list no sources. Scanners from mods
  are loaded through their registerFileScanners() export (only that; mods
  are not otherwise initialized). A file that fails is reported, not
  imported, and quarantined or deleted per fileBase.scanning.failAction; the
  operators get one inbox notice for the run. Without the flag nothing is
  virus scanned.

virus-scan arguments:
  --older-than DAYS            Only entries never scanned, or last scanned more
                               than DAYS days ago
  --max N                      Check at most N entries (never tried by a rescan
                               first, then the oldest try); the rest are left
                               for a later run
  --dry-run                    Scan and report only; record nothing

  REPORT ONLY: nothing is moved, quarantined, deleted or removed. Needs
  fileBase.scanning enabled and uses the entries whose "sources" include
  "rescan", or that list no sources; files no entry's fileTypes covers are
  left out. One file at a time. Each entry's scan result is recorded
  (scan_result, scanned_at, scanner, scan_signature). An infected file is
  listed with the command that removes it and its entry:
    ./oputil.js fb rm FILE_ID --phys-file
  and is reported again on every run until removed. The operators get one
  inbox notice for the run if anything needs them. Exits non-zero if an
  infected file was found, a file could not be checked, or on any error.

quarantine release arguments:
  --area TAG                   Area to release into; default: the area the file
                               was headed for
  --name NAME                  Name to give it; default: its original name
  --allow                      Also put its SHA-256 on the allowlist
  --note TEXT                  Note for the allowlist entry (needs --allow)

  NAME is the quarantined file's name, as "quarantine list" shows it. Its
  SHA-256 must still be the one its sidecar recorded. The original name and
  area came from the uploader or TIC: unless they are a plain, safe file name
  and a configured, normal area, it is refused and --name or --area must be
  given. It is moved into the area's storage directory (never replacing a
  file; a taken name becomes NAME(1).EXT) and imported WITHOUT a virus scan,
  keeping the uploader, description and TIC details the sidecar recorded,
  and the sidecar is removed. A file the file base already has is refused.
  Without --allow a later scan or rescan may flag it again. A file with no
  sidecar is refused: move it and "fb scan" it by hand.

quarantine delete arguments:
  --yes, --no-prompt           Delete without asking

mark-safe arguments:
  --note TEXT                  Why it is safe; kept with the entry

  The allowlist is global and matches exact bytes (SHA-256) only. A file on
  it is clean for every scan, from every source (uploads, REST, TIC, oputil,
  rescans), without any scanner running. A FILE_ID's file is hashed as it is
  on disk now and must still match its entry. Entries with that SHA-256 that
  are marked infected become scan_result=clean, scanner=allowlist.

info arguments:
  --show-desc                  Display short description, if any

remove arguments:
  --phys-file                  Also remove underlying physical file

import-areas arguments:
  --type TYPE                  Sets import areas type

  Valid types are are "zxx" or "na". This selects which file extensions are
  accepted; the format itself is determined from the file's content.

  --create-dirs                Also create backing storage directories

General Information:
  Generally an area tag can also include an optional storage tag. For example, the
  area of 'bbswarez' stored using 'bbswarez_main': bbswarez@bbswarez_main

  When performing an initial import of a large area or storage backing, --full
  is the best option. If re-scanning an area for updates a standard / quick scan is
  generally good enough.

  File ID's are those found in file.sqlite3.
```

#### Scan File Area
The `scan` action can (re)scan a file area for new entries as well as update (`--update`) existing entry records (description, etc.). When scanning, a valid area tag must be specified. Optionally, storage tag may also be supplied in order to scan a specific filesystem location using the `@the_storage_tag` syntax. If a [GLOB](https://man7.org/linux/man-pages/man7/glob.7.html) is supplied as the last argument, only file entries with filenames matching will be processed.

##### Examples
Performing a quick scan of a specific area's storage location ("retro_warez", "retro_warez_games) matching only *.zip extensions:
```bash
# note that we must quote the wildcard to prevent shell expansion
$ ./oputil.js fb scan --quick retro_warez@retro_warez_games "*.zip"`
```

Update all entries in the "artscene" area supplying the file tags "artscene", and "textmode".
```bash
$ ./oputil.js fb scan --update --quick --tags artscene,textmode artscene`
```

Scan "oldschoolbbs" area using the description file at "/path/to/DESCRIPT.ION":
```
$ ./oputil.js fb scan --desc-file /path/to/DESCRIPT.ION oldschoolbbs
```

Scan the "uploads" area for viruses before importing anything new; see [File Scanning](../filebase/file-scanning.md#oputil):
```
$ ./oputil.js fb scan --virus-scan uploads
```

#### Rescan for Viruses
The `virus-scan` action runs files already in the file base through the configured [file scanners](../filebase/file-scanning.md) again and reports what it finds. It never moves or removes anything: each infected file is listed with the command that removes it (`./oputil.js fb rm FILE_ID --phys-file`). See [Rescanning the file base](../filebase/file-scanning.md#rescanning-the-file-base).

##### Examples
Report what a rescan of every area would find, recording nothing:
```bash
$ ./oputil.js fb virus-scan "*" --dry-run
```

Rescan the "retro_dos" area's files that were never scanned or were last scanned more than 30 days ago, at most 500 of them:
```bash
$ ./oputil.js fb virus-scan --older-than 30 --max 500 retro_dos
```

#### Quarantine and False Positives
`quarantine list`, `quarantine release` and `quarantine delete` manage what [file scanning](../filebase/file-scanning.md) put in quarantine, and `mark-safe` manages the allowlist of SHA-256 hashes that are clean whatever a scanner says. See [Releasing files and false positives](../filebase/file-scanning.md#releasing-files-and-false-positives).

##### Examples
See what is in quarantine:
```bash
$ ./oputil.js fb quarantine list
```

Release a false positive into the area it was uploaded to, and allowlist those bytes so it is never flagged again:
```bash
$ ./oputil.js fb quarantine release DEMO.EX_ --allow --note "PKLITE'd demo, checked by hand"
```

Release a TIC file from a passthrough echo (it has no local area) under another name:
```bash
$ ./oputil.js fb quarantine release COOLAPP.ZIP --area retro_dos --name coolapp.zip
```

Clear an "infected" result a rescan recorded for file ID 123 (and every other entry with the same bytes), list the allowlist, and take an entry off it again:
```bash
$ ./oputil.js fb mark-safe 123 --note "false positive"
$ ./oputil.js fb mark-safe --list
$ ./oputil.js fb mark-safe --remove 0f343b0931126a20f133d67c2b018a3b5d6c4c5e9bd76dc3c4b1a1a5e9a1b7c0
```

#### Retrieve Information
The `info` action can retrieve information about an area or file entry(s).

##### Examples
Information about a particular area:
```bash
./oputil.js fb info retro_pc
areaTag: retro_pc
name: Retro PC
desc: Oldschool / retro PC
storageTag: retro_pc_tdc_1990 => /file_base/dos/tdc/1990
storageTag: retro_pc_tdc_1991 => /file_base/dos/tdc/1991
storageTag: retro_pc_tdc_1992 => /file_base/dos/tdc/1992
storageTag: retro_pc_tdc_1993 => /file_base/dos/tdc/1993
```

Perhaps we want to fetch some information about a file in which we know piece of the filename:
```bash
./oputil.js fb info "impulse*"
file_id: 143
sha_256: 547299301254ccd73eba4c0ec9cd6ab8c5929fbb655e72c4cc842f11332792d4
area_tag: impulse_project
storage_tag: impulse_project
path: /file_base/impulse_project/impulseproject01.tar.gz
hashTags: impulse.project,8bit.music,cid
uploaded: 2018-03-10T11:36:41-07:00
dl_count: 23
archive_type: application/gzip
byte_size: 114313
est_release_year: 2015
file_crc32: fc6655d
file_md5: 3455f74bbbf9539e69bd38f45e039a4e
file_sha1: 558fab3b49a8ac302486e023a3c2a86bd4e4b948
```

### Importing FileGate RAID Style Areas
Given a FileGate "RAID" style `FILEGATE.ZXX` file, one can import areas. This format also often comes in FTN-style info packs in the form of a `.NA` file i.e.: `FILEBONE.NA`.

The format is determined from the file's **content**, so a `.na` file holding a FILEBONE list works regardless of what it is called. A handful of networks — ArakNet among them — instead ship their *file* echo list as a plain `TAG  Description` list, and those are now imported too rather than producing "Nothing to import".

:::caution
A plain `TAG  Description` list is exactly the shape a **message** echo list uses, and nothing in the content distinguishes them. `import-areas` says so before the confirmation prompt; check the listed areas before answering yes, particularly with `--create-dirs`.
:::

A list in a format that cannot be recognised — including the reversed-column `Description … TAG` style one network ships — is refused with an explanation rather than partly imported.

#### Example
```bash
./oputil.js fb import-areas FILEGATE.ZXX --create-dirs
```

-or-

```bash
# fsxNet info packs contain a FSX_FILE.NA file
./oputil.js fb import-areas FSX_FILE.NA --create-dirs --type NA
```

The above command will process FILEGATE.ZXX creating areas and backing directories. Directories created are relative to the `fileBase.areaStoragePrefix` `config.hjson` setting.

### Hatching Into a File Echo
`fb hatch` originates one of your own files into a file echo you carry — a nodelist, an infopack — storing it in the echo's local area and announcing it to every downlink with you as the `Origin`.

```bash
./oputil.js fb hatch FSX_NODELIST /srv/staging/nodelist.246 \
    --desc "fsxNet nodelist for day 246" \
    --replaces "NODELIST.*"
```

`--replaces` supersedes the previous file from the same origin in the same area: the file base entry is updated rather than duplicated, and the old file and its TIC are dequeued from any downlink that has not collected them. `--dry-run` prints the TIC that would be written and changes nothing.

The area tag is the **FTN** area tag — a `ticAreas` key — not the local file base area tag. See [TIC support](../filebase/tic-support.md) for the full argument list and the rules.

### File Area Subscriptions
`fb subs` shows and removes the nodes that subscribed to a file area through the [FileFix robot](../messageareas/ftn.md#file-areas-filefix). They are kept in the database and added to the `downlinks` configured for each area.

| Action | Description | Examples |
|--------|-------------|----------|
| `subs list` | Lists the file area subscriptions. `--network`, `--area` (the `ticAreas` key) and `--address` narrow the list | `./oputil.js fb subs list --network fsxnet` |
| `subs rm` | Removes one subscription. Only says what it would remove unless `--yes` is given | `./oputil.js fb subs rm fsxnet FSX_FILE 21:5/10 --yes` |
| `subs prune` | Removes the subscriptions for areas that are no longer in `ticAreas`. Only says what it would remove unless `--yes` is given | `./oputil.js fb subs prune --yes` |

## Message Base Management
The `mb` command provides various Message Base related tools:

```
usage: oputil.js mb <action> [<arguments>]

Actions:
  areafix CMD1 CMD2 ... ADDR  Sends an AreaFix NetMail

  NetMail is sent to supplied address  with the supplied command(s). Multi-part commands
  such as "%COMPRESS ZIP" should be quoted.

  subs list                   List the message area subscriptions held in the
                              database: links that are not in config.hjson,
                              added to each area's configured uplinks.
  subs rm NETWORK AREA_TAG ADDRESS
                              Remove a subscription, with what was kept for
                              the link (relay watermark, mail still owed).
  subs prune                  Remove subscriptions for areas that are no
                              longer configured.

  import-areas PATH           Import areas using FidoNet *.NA or AREAS.BBS file

  auto-areas init             Prepare automatic message area creation: creates
                              auto-areas.hjson and adds it to "includes" in
                              config.hjson. Safe to re-run. The feature itself
                              stays off until configured per network.

  qwk-dump PATH               Dumps a QWK packet to stdout.
  qwk-export [AREA_TAGS] PATH Exports one or more configured message area to a QWK
                              packet in the directory specified by PATH. The QWK
                              BBS ID will be obtained by the final component of PATH.

subs list arguments:
  --network NETWORK           Only this network
  --area AREA_TAG             Only this area (the FTN tag, not the local one)
  --address ADDRESS           Only this node

subs rm / subs prune arguments:
  --yes                       Remove. Without it, only says what would go.

import-areas arguments:
  --conf CONF_TAG             Conference tag in which to import areas
  --network NETWORK           Network name/key to associate FTN areas
  --uplinks UL1,UL2,...       One or more uplinks (comma separated)
  --type TYPE                 Area import type

  Valid types are "bbs" and "na".

qwk-export arguments:
  --user USER                 User in which to export for. Defaults to the SysOp.
  --after TIMESTAMP           Export only messages with a timestamp later than
                              TIMESTAMP.
  --no-qwke                   Disable QWKE extensions.
  --no-synchronet             Disable Synchronet style extensions.
```

| Action    | Description       | Examples                              |
|-----------|-------------------|---------------------------------------|
| `import-areas`    | Imports areas using a FidoNet style *.NA or AREAS.BBS formatted file. Optionally maps areas to FTN networks.  | `./oputil.js mb import-areas /some/path/l33tnet.na`   |
| `auto-areas init` | One-time setup for [automatic area creation](../messageareas/ftn.md#automatic-area-creation) | `./oputil.js mb auto-areas init` |
| `areafix` | Utility for sending AreaFix mails without logging into the system | |
| `subs list` | Lists the [subscriptions held in the database](../messageareas/ftn.md#links-held-in-the-database) | `./oputil.js mb subs list --network fsxnet` |
| `subs rm` | Removes one subscription. Only says what it would remove unless `--yes` is given | `./oputil.js mb subs rm fsxnet FSX_GEN 21:5/10 --yes` |
| `subs prune` | Removes the subscriptions for areas that are no longer configured. Only says what it would remove unless `--yes` is given | `./oputil.js mb subs prune --yes` |
| `qwk-dump` | Dump a QWK packet to stdout | `./oputil.js mb qwk-dump /path/to/XIBALBA.QWK` |
| `qwk-export` | Export messages to a QWK packet | `./oputil.js mb qwk-export /path/to/XIBALBA.QWK` |

When using the `import-areas` action, you will be prompted for any missing additional arguments described in "import-areas args".

The format of the supplied file is determined by its **content**, not its extension: several networks ship a FILEBONE *file* echo list named `*.na`, and at least one ships its list with the columns reversed. `import-areas` skips `;`, `%` and `#` comment lines, tells you which lines it could not use, and declines a file it does not recognise rather than importing nonsense. A FILEBONE list is recognised as such and pointed at [`fb import-areas`](#importing-filegate-raid-style-areas). `AREAS.BBS` cannot be told from a plain area list by shape, so it is only assumed when the file is named `.bbs` or `--type bbs` is given.

## BSO Outbound Inspection
The `bso` command reports on the FidoNet-style (BSO) outbound spool: who is waiting on
mail, how long it has been waiting, and whether any of it is queued against a file that
no longer exists.

```
usage: oputil.js bso <action> [<arguments>]

Actions:
  status                      Every node with outbound, and what is wrong
  list ADDRESS                Every queued entry for one node
  prune ADDRESS               Drop entries whose file is gone

prune arguments:
  --yes                       Actually remove them; without this, prune only
                              reports what it would do
```

### Missing files
A flow file stores an **absolute path** to each file queued for a node
([FTS-5005.003](http://ftsc.org/docs/fts-5005.003) §3.1). If that file is later deleted or
moved — a file base tidied up, an area reorganised, a forwarded TIC payload removed — the
entry can never be sent. The node simply never receives it.

ENiGMA½ logs this periodically, naming the node and the file, but it cannot fix it for
you: nothing else on the system knows whether the file is gone for good or merely
offline. `bso status` is how you find them:

```bash
oputil.js bso status
```
```
Node                    Queued  Missing  Oldest  Poll
-----------------------------------------------------
1:218/701                    2        1     36s
1:218/702                    1        1       -
1:218/703                    0               2h   yes
```

`Poll` marks a node with a poll request: a zero-length flow file asking for it to be called even
though nothing is queued. It is not counted as queued, and the mailer removes it after the next
successful session with that node (see [BinkP: Poll requests](../messageareas/binkp.md#poll-requests)).
`bso list` shows the file as `POLL`.

`bso status --stale 30` adds a `Stale` column, marking the nodes whose oldest entry is more than 30
days old. Like `Oldest`, it goes by the date of the queued file, so an old file queued today counts
as old.

Note that a node whose queued entries have *all* gone missing still appears here, even
though the mailer correctly stops polling it — that node is exactly the one you need to
know about.

`bso list` shows the individual entries:

```bash
oputil.js bso list 1:218/701
```
```
1:218/701
  ok              4 B     36s  /enigma-bbs/mail/out/real.pkt
  MISSING           -       -  /enigma-bbs/file_base/misc/vanished.zip
```

### Pruning
Once you have established that a file really is gone — and is not simply on a volume that
is not mounted, or mid-copy — `prune` removes its reference so the queue stops carrying
it:

```bash
oputil.js bso prune 1:218/701          # reports what it would do; changes nothing
oputil.js bso prune 1:218/701 --yes    # actually removes them
```

Pruning is never automatic and never happens without `--yes`. A temporarily unreachable
file is indistinguishable from a deleted one at this level, and dropping the reference
would discard mail that would otherwise have gone out once the file came back. If the
file can be restored to the path the flow file names, do that instead — nothing needs
pruning and the next poll ships it.

Entries already sent are left alone, and a flow file with nothing left to send is removed
entirely, exactly as it would be after a normal successful transfer.

A forwarded file echo entry is queued as its payload immediately followed by the `.tic`
announcing it, so pruning one removes the other and deletes the generated `.tic` from the
outbound. Dropping the payload on its own would leave the downlink an announcement for a
file it never receives — see [TIC support](../filebase/tic-support.md). Prune may
therefore remove more lines than the dry run listed; the write pass names each one, and
marks the ones that went as a companion.

Pruning takes the node's FTS-5005 `.bsy` lock first, so it is safe to run against a live
system: if a mail session or the tosser is working on that node, prune says so and changes
nothing rather than writing over what they are doing.

A file that exists but cannot be read — a permissions problem, or a volume that is not
mounted — is reported as `UNREADABLE` rather than `MISSING`, and is never pruned. That
file is still there and still owed to the node; fix the access and it will send.

Two more flags come from the rules for which files a flow file may act on (see
[`flowDispositionRoots`](../messageareas/binkp.md#binkpflowdispositionroots)):

- `REFUSED`: the entry names a file in ENiGMA½'s configuration, security, database or log
  directories. It is never sent and never pruned; remove the line from the flow file.
  A flow file that is itself a link into one of those directories is shown as one
  `REFUSED` entry, `link  ->  target`; it is not read. Remove the link.
- `KEPT`: the entry asks for the file to be deleted or truncated after sending, but the
  file is outside the mail directories. It is sent and left in place.
- `MISFILED`: the stored path is gone, but a file of that name is beside the flow file,
  and this entry may not be sent from there. It is not sent, and `prune` never removes
  it, since that would leave the file on disk with nothing pointing at it. Fix the path
  in the flow file, or move the file back; `bso list` shows both paths.

Lines that are not a directive and a path ENiGMA½ can read (see
[Flow file lines](../messageareas/binkp.md#flow-file-lines)) are listed as written, with
any control characters shown as `\xNN`:

- `UNKNOWN`: the line starts with a character that is neither a directive nor the start of
  a path, such as `$`.
- `INVALID`: the line contains a control character, is longer than 4096 bytes, has a
  directive and no path, or names a path whose bytes are not UTF-8.

Neither is ever sent or pruned, and the flow file is kept while one is there. `bso list`
names the flow file and line number of each; fix or remove them by hand. Lines starting
with `!` (leave alone) are not listed, like lines already sent.

## FAT Disk Image Management
The `fat` command lets you inspect and modify raw FAT disk images directly — no running ENiGMA instance or database required. Useful for preparing and maintaining FreeDOS images used by the `v86_door` module.

Works with any partitioned FAT12/16/32 raw disk image (`.img`).

```
usage: oputil.js fat <action> <image.img> [arguments]

Actions:
  ls IMAGE [PATH]             List files and directories in image
  (dir)                       PATH defaults to the root of the partition

  cp IMAGE SRC DST [SRC DST] Copy one or more local files/directories into image
  (copy)                      SRC is a local path; DST is a DOS path within the image
                              Directories are copied recursively

  read IMAGE DOS-PATH         Read a file from the image and write it to stdout
  (cat, type)
```

| Action  | Description | Aliases |
|---------|-------------|---------|
| `ls`    | List files and directories at an optional DOS path | `dir` |
| `cp`    | Copy local files or directories into the image | `copy` |
| `read`  | Read a file from the image and write to stdout | `cat`, `type` |

#### Examples

List files at the root of the image:
```bash
./oputil.js fat ls freedos.img
```

List a subdirectory:
```bash
./oputil.js fat ls freedos.img DOORS/LORD
```

Copy a local directory recursively into the image:
```bash
./oputil.js fat cp freedos.img ./pimpwars/ DOORS/PW/PIMPWARS
```

Copy a single file:
```bash
./oputil.js fat cp freedos.img fdconfig.sys FDCONFIG.SYS
```

Read a file from the image (can be piped):
```bash
./oputil.js fat read freedos.img FDAUTO.BAT
./oputil.js fat read freedos.img FDCONFIG.SYS | less
```

## v86 Emulation Tools
The `v86` command boots raw FreeDOS disk images using the [v86](https://github.com/copy/v86) x86 emulator. Does not require a running ENiGMA instance.

BIOS files default to `misc/v86_bios/seabios.bin` and `misc/v86_bios/vgabios.bin`. Run `misc/install.sh` to download them, or see [Local Doors — v86](../doors/v86.md) for details.

```
usage: oputil.js v86 <action> <image.img> [arguments]

Actions:
  console IMAGE               Boot image and wire COM1 to this terminal
                              Useful for verifying door I/O. Ctrl+] to exit.
                              Note: full-screen DOS programs write to VGA RAM
                              and will not appear over serial. Use 'desktop' instead.

  desktop IMAGE               Boot image and open a full VGA DOS desktop in
                              the system browser. Use to install and configure
                              doors. A "Save Image" button downloads the modified
                              image when done.

Options:
  --bios PATH                 Override SeaBIOS path
  --vga-bios PATH             Override VGA BIOS path
  --port PORT                 HTTP port for desktop mode (default: 18086)
  --memory MB                 Guest RAM in MB (default: 64)
```

| Action    | Description |
|-----------|-------------|
| `console` | Boot the image and bridge COM1 to your terminal. Press `Ctrl+]` to exit. |
| `desktop` | Boot the image in a browser with full VGA output. A **Save Image** button lets you download the modified image when done. |

#### console
`console` mode boots the image and bridges COM1 to your terminal. It is useful for monitoring door serial output — for example, verifying that a door's COM1 I/O is working correctly before going live.

```bash
./oputil.js v86 console freedos.img
```

Override BIOS paths:
```bash
./oputil.js v86 console freedos.img --bios /path/to/seabios.bin --vga-bios /path/to/vgabios.bin
```

**Limitations:**

- **Input is not supported.** A `C:\>` prompt will appear (confirming the boot chain and serial output are working), but keystrokes are not forwarded to the shell. This is a limitation of how v86's serial receive interacts with FreeDOS's BIOS INT 14h input — it works for door games that use a FOSSIL driver, but not for interactive shell use. Use `desktop` for an interactive DOS session.
- **Full-screen programs are not visible.** Programs that draw directly to VGA memory (most door games) will not appear over serial. Again, use `desktop` for those.

#### desktop
`desktop` mode starts a local HTTP server, serves the v86 emulator and the disk image, and opens your default browser automatically. The page includes a full VGA canvas and a **Save Image** button to write changes back to disk.

```bash
./oputil.js v86 desktop freedos.img
```

Use a custom HTTP port:
```bash
./oputil.js v86 desktop freedos.img --port 9000
```

Close the browser tab or press `Ctrl+C` to stop the server.

#### A note on image size

`desktop` mode downloads the entire disk image into the browser before booting. Smaller images load faster:

- A minimal FreeDOS installation with a handful of doors fits comfortably in **100–200 MB** and loads in a few seconds on a typical connection.
- A 500 MB image will take noticeably longer, especially when accessed over an SSH tunnel or slow link.
- Prefer lean images: install only what a door needs, and avoid bundling large data files that aren't required at runtime.
- The same advice applies to the live BBS door sessions — smaller images mean less RAM and faster startup for users.

## Amiga Door Image Management
The `amiga-door` command builds and changes the disk images the `amiga_door` module boots: bare FFS hard-disk partitions holding the host shim, its library, a startup sequence and the doors. It reads and writes AmigaDOS OFS/FFS itself, so it needs no running ENiGMA instance, Python or amitools.

```
usage: oputil.js amiga-door <action> IMAGE [arguments]

Actions:
  create IMAGE [DOORDIR...]   Build a door image
  add IMAGE SRC [DST]         Copy a local file or directory into the image
  ls IMAGE [DIR]              List the image, or DIR in it, recursively
  extract IMAGE SRC DST       Copy a file or directory out of the image
  info IMAGE                  Volume name, file system, size, free space
  console IMAGE --door PATH   Test-drive a door in this terminal

create arguments:
  --size SIZE                 Image size (default 2000K): bytes, or with K, M or G;
                              at most 2032K unless --allow-large
  --allow-large               Allow a --size over 2032K (up to 2097144K)
  --name NAME                 Volume name (default BBS)
  --doors DIR [DIR...]        Door directories (the same as listing them after IMAGE)
  --workbench ADF             Add ARexx from your own Workbench 3.1 disk image
  --force                     Replace IMAGE if it exists

console arguments:
  --door PATH                 The door's path in the image (required)
  --type TYPE                 Door type (default xim)
  --user NAME --location TEXT --level N --timeleft MINUTES
  --args TEXT --console-mode cooked|raw --mainline TEXT --door-dir PATH
  --rom FILE [--ext FILE] --encoding NAME --rows N --cols N --warp SECONDS
  --no-persist                Keep the door's writes in the emulator: IMAGE is
                              left exactly as it was
```

| Action | Description |
|--------|-------------|
| `create` | A new image with `C/axshim`, `Libs/AEDoor.library` and `S/Startup-Sequence` from `misc/amiga_door/`, and each door directory copied, layout, empty files and file times kept, to `Doors/<directory name>/` |
| `add` | Copy a file or directory tree in. `DST` defaults to the root; a `DST` ending in `/`, or an existing directory when `SRC` is a file, puts `SRC` inside it. A file of the same name is replaced |
| `ls` | Protection bits, size, date and path of everything under `DIR` (alias `list`) |
| `extract` | Copy out; `DST` of `-` writes a file to standard output |
| `info` | Volume details and a check of the image's structure |
| `console` | Boot the image in this terminal, start the door at `--door` as a caller would and play it; the shim's summary is printed when it ends, then what became of the image. The image is the emulator's disk: the door's writes go into it as the door makes them, however the session ends (`Ctrl+]`, which hangs up and quits, included), unless `--no-persist`. Needs no running ENiGMA; try doors on a copy of an image, never on one a running board is using |

`create` refuses a `--size` over 2032K unless `--allow-large` is given: an AROS ROM built before AROS#1720 was merged (2026-10-19) (given to the `amiga_door` module through `rom`) corrupts an FFS volume of more than 4066 blocks (2033 KB) when a door writes to it, and 2032 KB is the largest multiple of 8 KB within that. Pass `--allow-large` only for an image used with the ROM bundled with ENiGMA½ (enigma-vamiga 0.1.2 and later), Kickstart 3.1 or another ROM that carries the FFS fix. No image can be larger than 2097144K, 8 KB short of 2 GB.

`console --type` is `xim`, `cli` or `aim`, or another door type the shim on the image supports (`tim` for Paragon doors and `cnetrexx` for C-Net ARexx doors, once that door support is installed); a shim without it ends the session with `error=unknown door type`. The other `console` options describe the test caller (`--user`, `--location`, `--level`, `--timeleft`, `--rows`, `--cols`) and the door (`--args` and `--console-mode` for CLI doors, `--encoding` for its output); `./oputil.js amiga-door --help` lists them all.

#### Examples

```bash
./oputil.js amiga-door create ~/amiga/dreamsweeper.hdf ~/doors/DreamSweeper
./oputil.js amiga-door create ~/amiga/arexx.hdf --size 2032K \
    --workbench ~/amiga/Workbench3.1.adf --doors ~/doors/Kickboxing ~/doors/hacker
./oputil.js amiga-door add ~/amiga/cli-doors.hdf mathieeedoubbas.library Libs/
./oputil.js amiga-door ls ~/amiga/doors.hdf Doors
./oputil.js amiga-door extract ~/amiga/doors.hdf Doors/wallhall ./wallhall-backup
./oputil.js amiga-door info ~/amiga/doors.hdf
./oputil.js amiga-door console ~/amiga/doors.hdf --door BBS:Doors/XIMTest/XIMTest
```

See [Amiga Doors](../doors/amiga.md#building-a-door-image) for what goes on an image.

## See Also

* [Administration](administration.md) — backups, database maintenance and scheduled tasks
* [Upgrading](upgrading.md) — keeping your system current
