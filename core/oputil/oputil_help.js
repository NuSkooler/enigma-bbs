/* jslint node: true */

'use strict';

const getDefaultConfigPath = require('./oputil_common.js').getDefaultConfigPath;

exports.getHelpFor = getHelpFor;

const usageHelp = (exports.USAGE_HELP = {
    General: `usage: oputil.js [--version] [--help]
                  <command> [<arguments>]

Global arguments:
  -c, --config PATH         Specify config path (default is ${getDefaultConfigPath()})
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
`,
    User: `usage: oputil.js user <action> [<arguments>]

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

  fix-achievement-stats        Recalculate every user's achievement totals from
                               the achievements they actually earned. Totals
                               awarded before the duplicate-award fix can sit
                               above the real figure, inflating "Top
                               Achievements" rankings.

                               Run this with the BBS stopped: an online user
                               holds their totals in memory and the next
                               achievement they earn writes that stale figure
                               back.

  backfill-post-areas          Reconstruct which message areas each user has
                               posted in, from the message base, for boards that
                               predate post_area_tags. Gives a floor: areas prune
                               old messages. Achievements are earned on the
                               user's next post, not awarded here.

  list [FILTER]                List users with optional FILTER.

  Valid filters:
    all      : All users (default).
    disabled : Disabled users.
    inactive : Inactive users.
    active   : Active (regular) users.
    locked   : Locked users.

info arguments:
  --security                   Include security information in output

rm arguments:
  --no-prompt                  Skip the confirmation prompt

fix-achievement-stats arguments:
  --dry-run                    Report what would change without writing

backfill-post-areas arguments:
  --dry-run                    Report what would change without writing

  --no-prompt                  Skip the confirmation prompt

list arguments:
  --sort SORT_BY               Specify field to sort by

  Valid SORT_BY values:
    id        : User ID
    username  : Username
    realname  : Real name
    status    : Account status
    created   : Account creation date
    lastlogin : Last login timestamp
    logins    : Login count

2fa-otp arguments:
  --qr-type TYPE               Specify QR code type

  Valid QR types:
    ascii : Plain ASCII (default)
    data  : HTML data URL
    img   : HTML image tag
    svg   : SVG image

  --out PATH                   Path to write QR code to. defaults to stdout
`,

    Config: `usage: oputil.js config <action> [<arguments>]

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
`,
    FileBase: `usage: oputil.js fb <action> [<arguments>]

Actions:
  scan AREA_TAG[@STORAGE_TAG]  Scan specified area

  Tips:
    - May contain optional GLOB as last parameter.
      Example: ./oputil.js fb scan d0pew4r3z *.zip

    - AREA_TAG may contain simple wildcards.
      Example: ./oputil.js fb scan *warez*

    - Storage tags ending in /* are wildcard/recursive: all subdirectories
      are scanned and each file's relative path is preserved in the database.
      Place a .enigmaignore file (gitignore syntax) anywhere in the tree to
      exclude files or directories from scanning.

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

  hatch AREA_TAG FILE          Originate FILE into a file echo we carry

  AREA_TAG is the FTN area tag -- a ticAreas key, i.e. what the echo is called
  on the network. The file is stored in that echo's local file base area and
  announced to every downlink of it, configured or subscribed, with us as the
  Origin.

  subs list                    List the file area subscriptions held in the
                               database: nodes that subscribed by FileFix,
                               added to each area's configured downlinks.
  subs rm NETWORK AREA_TAG ADDRESS
                               Remove a subscription.
  subs prune                   Remove subscriptions for areas that are no
                               longer configured.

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
  --allow                      It is a false positive: put its SHA-256 on the
                               allowlist (taken off again if the release fails)
  --note TEXT                  Note for the allowlist entry (needs --allow)
  --no-scan                    Release it without scanning it first, on your
                               own responsibility

  NAME is the quarantined file's name, as "quarantine list" shows it. Its
  SHA-256 must still be the one its sidecar recorded. The original name and
  area came from the uploader or TIC: unless they are a plain, safe file name
  and a configured, normal area, it is refused and --name or --area must be
  given. It is scanned first, where it is (source "oputil"), and stays in
  quarantine if that scan rejects it or cannot run: a flagged file needs
  --allow, a held one is released once the scanner works again. Then it is
  moved into the area's storage directory (never replacing a file; a taken
  name becomes NAME(1).EXT) and imported, keeping the uploader, description
  and TIC details the sidecar recorded, and the sidecar is removed. A file
  the file base already has is refused. A file with no sidecar is refused:
  move it and "fb scan --virus-scan" it by hand.

quarantine delete arguments:
  --yes, --no-prompt           Delete without asking

mark-safe arguments:
  --note TEXT                  Why it is safe; kept with the entry
  --force                      Allowlist a FILE_ID whose file is missing, by
                               the SHA-256 recorded for its entry

  The allowlist is global and matches exact bytes (SHA-256) only. A file on
  it is clean for every scan, from every source (uploads, REST, TIC, oputil,
  rescans), without any scanner running. A FILE_ID's file is hashed as it is
  on disk now and must still match its entry; a missing file is refused
  without --force. Entries with that SHA-256 that are marked infected become
  scan_result=clean, scanner=allowlist.

info arguments:
  --show-desc                  Display short description, if any

subs list arguments:
  --network NETWORK            Only this network
  --area AREA_TAG              Only this area (the ticAreas key)
  --address ADDRESS            Only this node

subs rm / subs prune arguments:
  --yes                        Remove. Without it, only says what would go.

hatch arguments:
  --desc TEXT                  Short description (the TIC's Desc)
  --ldesc TEXT                 Long description; repeat for more than one line
  --replaces PATTERN           8.3 pattern this file supersedes, e.g. NODELIST.*
  --tags TAG1,TAG2,...         Hashtag(s) for the file base entry
  --storage-tag TAG            Storage location; default is the area's first
  --dry-run                    Report what would be hatched and write nothing

  The file is stored and sent under its DOS 8.3 name, which is what the TIC's
  "File" announces; the long name travels as "Lfile". The two must agree, or a
  downlink is left with a payload it cannot pair to its announcement.

  --replaces is how a weekly nodelist works: it supersedes the previous file in
  the same area from the same origin, and dequeues it from any downlink that
  has not collected it yet. Only 0 or 1 match is accepted -- more is refused
  rather than guessed at, since picking wrong pulls a real file out of every
  downlink's queue.

remove arguments:
  --phys-file                  Also remove underlying physical file

import-areas arguments:
  --type TYPE                  Sets import areas type

  Valid types are are "zxx" or "na". This selects which file extensions are
  accepted; the format itself is determined from the file's content.

  --create-dirs                Also create backing storage directories
`,
    FileOpsInfo: `
General Information:
  Generally an area tag can also include an optional storage tag. For example, the
  area of 'bbswarez' stored using 'bbswarez_main': bbswarez@bbswarez_main

  When performing an initial import of a large area or storage backing, --full
  is the best option. If re-scanning an area for updates a standard / quick scan is
  generally good enough.

  File ID's are those found in file.sqlite3.
`,
    MessageBase: `usage: oputil.js mb <action> [<arguments>]

Actions:
  list-confs                  List conferences and areas

  post PATH                   Posts a message file specified in PATH.
                              PATH must point to a UTF-8 encoded JSON file
                              containing 'to', 'from', 'subject', 'areaTag', and
                              'body'. If 'timestamp' is present, the system will
                              attempt to use it.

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

list-confs arguments:
  --areas                     Include areas within each message conference.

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
`,
    ActivityPub: `usage: oputil.js ap <action> [<arguments>]
Actions:
  condition USERNAME          Condition user with system ActivityPub defaults

  Instead of an actual USERNAME, the '*' character may be substituted.

condition arguments:
  --force                     Force condition; overrides any existing settings`,
    Bso: `usage: oputil.js bso <action> [<arguments>]

Inspect the FTN/BSO outbound spool: who is waiting on mail, how long it has
been waiting, and whether any of it is queued against a file that no longer
exists.

A flow file stores an absolute path. If the file it names is deleted or moved,
that entry can never be sent -- the node simply never receives it. Those show
as "MISSING" below.

Actions:
  status                      Every node with outbound, and what is wrong
  list ADDRESS                Every queued entry for one node
  prune ADDRESS               Drop entries whose file is gone

status arguments:
  --stale DAYS                Mark nodes whose oldest entry is more than DAYS
                              days old, going by the date of the queued file

prune arguments:
  --yes                       Actually remove them; without this, prune only
                              reports what it would do

Pruning is never automatic and never happens without --yes: a file that is
merely offline -- an unmounted store, a half-finished copy -- is
indistinguishable from a deleted one here, and dropping the entry would
discard mail that would otherwise have gone out once the file returned.
Check that the file is really gone before pruning its reference.

A forwarded file echo entry is queued as its payload followed by the TIC
announcing it, and the two are pruned together. Dropping the payload alone
would leave the node an announcement for a file it never receives.

Examples:
  oputil.js bso status
  oputil.js bso status --stale 30
  oputil.js bso list 1:218/701
  oputil.js bso prune 1:218/701
  oputil.js bso prune 1:218/701 --yes
`,
    SSH: `usage: oputil.js ssh <action> [<arguments>]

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
`,
    Fat: `usage: oputil.js fat <action> <image.img> [arguments]

Inspect and modify raw FAT disk images without a running ENiGMA instance.
Works on any partitioned FAT12/16/32 raw disk image (.img).

Actions:
  ls IMAGE [PATH]             List files and directories in image
  (dir)                       PATH defaults to the root of the partition

  cp IMAGE SRC DST [SRC DST] Copy one or more local files/directories into image
  (copy)                      SRC is a local path; DST is a DOS path within the image
                              Directories are copied recursively

  read IMAGE DOS-PATH         Read a file from the image and write it to stdout
  (cat, type)

Examples:
  oputil.js fat ls   freedos.img
  oputil.js fat ls   freedos.img DOORS/LORD
  oputil.js fat cp   freedos.img ./pimpwars/ DOORS/PW/PIMPWARS
  oputil.js fat cp   freedos.img fdconfig.sys FDCONFIG.SYS
  oputil.js fat read freedos.img FDAUTO.BAT
  oputil.js fat read freedos.img FDCONFIG.SYS | less
`,
    AmigaDoor: `usage: oputil.js amiga-door <action> IMAGE [arguments]

Build and inspect Amiga door images: bare FFS hard-disk images (no RDB) for the
amiga_door module. Does not need a running ENiGMA, Python or amitools.

Actions:
  create IMAGE [DOORDIR...]   Build a door image: C/axshim, Libs/AEDoor.library and
                              S/Startup-Sequence from misc/amiga_door/, then each
                              DOORDIR copied, layout and empty files kept, to
                              Doors/<directory name>/ (BBS:Doors/<name>/...)

  add IMAGE SRC [DST]         Copy a local file or directory into the image.
                              DST is the path in the image (default: SRC's name in
                              the root). A DST ending in "/", or an existing directory
                              when SRC is a file, puts SRC inside it. A file with the
                              same name is replaced; missing directories are made.

  ls IMAGE [DIR]              List the image, or DIR in it, recursively
  (list)

  extract IMAGE SRC DST       Copy a file or directory out of the image to DST on
                              this machine; DST "-" writes a file to stdout

  info IMAGE                  Volume name, file system, size, free space; checks the
                              image's structure

  console IMAGE --door PATH   Test-drive a door: boot IMAGE in this terminal, start
                              the door as a caller would and play it. Keystrokes go
                              to the door; its output is shown as UTF-8 with the
                              Amiga console's control codes translated. The shim's
                              summary is printed when the door ends. IMAGE is the
                              emulator's disk: the door's writes go into it as the
                              door makes them, however the session ends, and it is
                              synced at the end. Ctrl+] hangs up and quits. Needs
                              no running ENiGMA. Do not use it on an image a
                              running board is using; try a door on a copy.

create arguments:
  --size SIZE                 Image size (default 2000K): bytes, or with K, M or G.
                              Rounded up to a multiple of 8K. At most 2032K unless
                              --allow-large: an AROS ROM built before AROS#1720 was merged (2026-10-19)
                              corrupts an FFS volume of more than 4066 blocks
                              (2033K) when a door writes, and 2032K is the largest
                              8K multiple below.
                              Never more than 2097144K (8K short of 2G).
  --allow-large               Allow a --size over 2032K, for an image used only
                              with the bundled ROM (enigma-vamiga 0.1.2 and
                              later), Kickstart 3.1 or another ROM with the FFS fix
  --name NAME                 Volume name (default BBS)
  --doors DIR [DIR...]        Door directories (the same as listing them after IMAGE)
  --workbench ADF             Add ARexx, which ARexx (AIM) doors need and AROS lacks,
                              from your own Workbench 3.1 disk image: RexxMast,
                              rexxsyslib and rexxsupport.library, the IEEE math
                              libraries, SYS:Rexxc and the C: commands ARexx scripts
                              use. These files are licensed: the image is for your
                              board only.
  --force                     Replace IMAGE if it exists
  A door directory or file name the amiga_door module would refuse in a "door"
  path (a quote, an asterisk, a backtick or one of $ ; < > |, a control
  character or text outside Latin-1) is copied but reported as a warning.

console arguments:
  --door PATH                 The door's path in the image, e.g.
                              BBS:Doors/XIMTest/XIMTest (required)
  --type TYPE                 Door type (default xim): xim, cli, aim, or another
                              type the shim on IMAGE supports (tim for Paragon,
                              cnetrexx for C-Net doors, once that door support is
                              installed); a shim without it ends the session with
                              error "unknown door type"
  --user NAME                 Caller's name (default "Test Caller")
  --location TEXT --level N --timeleft MINUTES
                              More about the caller (Nowhere, 10, 60)
  --args TEXT                 CLI doors: the command line after the door's path;
                              {name} is the caller's name, e.g. '"{name}" DOORS:x/'
  --console-mode cooked|raw   CLI doors: how the shim's console reads (default cooked)
  --mainline TEXT --door-dir PATH
                              The session's mainline command and working directory
  --rom FILE [--ext FILE]     Kickstart ROM instead of the bundled AROS
  --encoding NAME             Door output encoding (default latin1; cp437 for
                              doors drawn for a PC terminal)
  --rows N --cols N           Screen size (default: this terminal's)
  --warp SECONDS              Boot flat out for this long (default 30)
  --no-persist                Keep the door's writes in the emulator: IMAGE is
                              left exactly as it was

Paths in the image use "/" and may start with a volume name ("BBS:Doors/x").
File names are at most 30 characters, without ":"; AmigaDOS ignores case.
Do not change an image while a caller is in one of its doors.

Examples:
  oputil.js amiga-door create ~/amiga/dreamsweeper.hdf ~/doors/DreamSweeper
  oputil.js amiga-door create ~/amiga/arexx.hdf --workbench ~/amiga/Workbench3.1.adf \\
      --doors ~/doors/Kickboxing ~/doors/hacker
  oputil.js amiga-door add ~/amiga/doors.hdf mathieeedoubbas.library Libs/
  oputil.js amiga-door ls ~/amiga/doors.hdf Doors
  oputil.js amiga-door extract ~/amiga/doors.hdf Doors/Wallhall ./wallhall-backup
  oputil.js amiga-door extract ~/amiga/doors.hdf S/Startup-Sequence -
  oputil.js amiga-door info ~/amiga/doors.hdf
  oputil.js amiga-door console ~/amiga/doors.hdf --door BBS:Doors/XIMTest/XIMTest
  oputil.js amiga-door console ~/amiga/cli.hdf --door BBS:Doors/spac/space --type cli \\
      --args '"{name}" DOORS:spac/' --user Hero --no-persist
`,
    Rest: `usage: oputil.js rest <action> [<arguments>]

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

Examples:
  oputil.js rest api-key generate sysop --label "Discord bot" --scope read
  oputil.js rest api-key list
  oputil.js rest api-key list --user sysop
  oputil.js rest api-key revoke 3
`,
    V86: `usage: oputil.js v86 <action> <image.img> [arguments]

Boot a raw FreeDOS disk image using the v86 x86 emulator.
Does not require a running ENiGMA instance.

BIOS files default to misc/v86_bios/seabios.bin and misc/v86_bios/vgabios.bin.
Run misc/install.sh to download them, or see https://enigma-bbs.github.io/doors/v86/.

Actions:
  console IMAGE               Boot image, wire COM1 to this terminal (interactive).
                              Ctrl+] to exit and save changes to IMAGE.
                              Note: full-screen programs that write directly to
                              VGA RAM won't appear here. Use 'desktop' for those.

  desktop IMAGE               Boot image in a full VGA DOS desktop served in the
                              system browser. Use to install and configure doors.
                              Click "Save Image" to write changes back to IMAGE on
                              the server — no browser download dialog appears.

Options:
  --bios PATH                 Override SeaBIOS path
  --vga-bios PATH             Override VGA BIOS path
  --port PORT                 HTTP port for desktop mode (default: 18086)
  --host HOST                 Bind host for desktop mode (default: 127.0.0.1)
                              Use 0.0.0.0 to allow remote access, or set up an
                              SSH tunnel: ssh -L PORT:localhost:PORT user@host
  --memory MB                 Guest RAM in MB (default: 64)

Examples:
  oputil.js v86 console freedos.img
  oputil.js v86 console freedos.img --bios /path/to/seabios.bin
  oputil.js v86 desktop freedos.img
  oputil.js v86 desktop freedos.img --port 9000
`,
});

function getHelpFor(command) {
    return usageHelp[command];
}
