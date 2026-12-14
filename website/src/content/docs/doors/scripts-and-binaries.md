---
title: Scripts & Native Binaries
description: "Launch any local process as a door — native binaries, shell scripts and Python."
sidebar:
    order: 4
---
## Scripts & Native Binaries (abracadabra)

The `abracadabra` module provides a generic solution for launching any local process as a door: native terminal applications, shell scripts, Python scripts, and more. Any process that communicates over stdio works. I/O is bridged through standard I/O (stdio) or a temporary TCP socket server.

:::note
For DOS-specific setups using DOSEMU or QEMU, see [External DOS Emulators](dos-emulation.md). For zero-dependency DOS emulation, see [Native v86 Emulation](v86.md).
:::

---

### Configuration

The `abracadabra` `config` block supports the following fields:

| Item | Required | Description |
|------|----------|-------------|
| `name` | Yes | Used as a key for tracking the number of clients using this door. |
| `dropFileType` | No | Type of drop file to generate. See [Drop File Types](index.md#drop-file-types). Can be omitted or `none`. |
| `cmd` | Yes | Path to the executable to launch. |
| `args` | No | Array of arguments to pass to `cmd`. See [Argument Variables](#argument-variables) below. Arguments are logged only at `trace`; see [Log Levels](../troubleshooting/monitoring-logs.md#log-levels). |
| `preCmd` | No | Path to a pre-command executable or script. Executes before `cmd`. |
| `preCmdArgs` | No | Arguments to pass to `preCmd`. See [Argument Variables](#argument-variables) below. |
| `cwd` | No | Working directory for `cmd`. Defaults to the directory containing `cmd`. |
| `env` | No | Environment variables as a map: `{ SOME_VAR: "value" }` |
| `nodeMax` | No | Max concurrent sessions for this door. Uses `name` as the tracking key. |
| `tooManyArt` | No | Art spec to display when `nodeMax` is exceeded. |
| `minTimeLeftMinutes` | No | Refuse to start the door unless the user has at least this many minutes left in today's [time budget](../configuration/time-limits.md). Unset means no check; a user with no limit always passes. |
| `notEnoughTimeArt` | No | Art spec to display when `minTimeLeftMinutes` is not met. |
| `io` | No | I/O mode: `stdio` (default) or `socket`. When `socket`, ENiGMA½ spawns a temporary TCP server on `127.0.0.1:{srvPort}` that the door process connects back to. See [Socket I/O and the Connect-Back Server](#socket-io-and-the-connect-back-server). |
| `socketBindAddress` | No | Interface the `io: socket` server listens on. Defaults to `127.0.0.1` (loopback). Only set this if the door or emulator genuinely runs on another machine — see [Socket I/O and the Connect-Back Server](#socket-io-and-the-connect-back-server). |
| `commType` | No | What the drop file tells the door it is talking to: `local`, `serial`, or `socket`, defaulting to `socket` when `io: socket` and `local` otherwise. `dropFileType: BBSDEV` takes a wider set with a different default — see [BBSDEV.DRP](#bbsdevdrp). |
| `commParams` | No | The descriptor, handle, UART base and IRQ, or FOSSIL port belonging to `commType`. Read only for `dropFileType: BBSDEV`. See [BBSDEV.DRP](#bbsdevdrp) below. |
| `encoding` | No | The door process's text encoding. Defaults to `cp437`. Linux-native binaries often use `utf8`. |

#### Socket I/O and the Connect-Back Server

With `io: socket`, ENiGMA½ listens on an ephemeral port for the duration of the session and gives it to you as `{srvPort}`. The door — or the emulator bridging the port onto a guest COM port — dials that port, and ENiGMA½ pipes the caller's session to it.

**The server listens on `127.0.0.1` only.** Whatever connects first is handed the caller's session, so point your launch script, emulator or bridge at `127.0.0.1` and nothing else:

- Spell it `127.0.0.1`, not `localhost`. `localhost` can resolve to `::1` first, and the listener is not there. Clients that try every resolved address do get through, but there is no reason to depend on it.
- A LAN address of the machine, or a container's address, will **not** connect. Earlier versions of ENiGMA½ listened on every interface, so a setup that used one of those happened to work; it was also a way for anyone who could reach the box to pick up the caller's session, and it no longer binds that way.

:::caution
Loopback still means *any local process*: the first connection in gets the session, whether or not it is the door. Keep the door's scripts and binaries owned by the account ENiGMA½ runs as, and treat shell access on a door server as access to callers' sessions.
:::

`socketBindAddress` exists for the one setup loopback cannot serve — an emulator or bridge on a different machine:

```hjson
io: socket
socketBindAddress: 10.0.0.5   //  only this host's own address, never 0.0.0.0
```

Anything other than loopback is logged as a warning each time the door starts, and leaves the window above open to that network. Restrict the port with a host firewall if you must use it.

#### Comm Type

`io` says how ENiGMA½ talks to the process it spawns; `commType` says how the *door* talks to the caller. They are the same thing only when the process ENiGMA½ spawns **is** the door, which is why the default is derived from `io`:

| `commType` | Reported as | Use when |
|------------|-------------|----------|
| `local` (default for the legacy formats) | `DOOR32.SYS` comm type `0`, `DOOR.SYS` `COM0:`, `DORINFO` `0` | The door reads stdin and writes stdout. This covers `io: stdio`, which is nearly every native or scripted door. |
| `serial` | `DOOR32.SYS` comm type `1`, `DOOR.SYS` `COM1:`, `DORINFO` `COM1` | An emulator sits between ENiGMA½ and the door and presents it a COM port — QEMU bridging `{srvPort}` onto `isa-serial`, for example. |
| `socket` | `DOOR32.SYS` comm type `2`, `DOOR.SYS` `COM1:`, `DORINFO` `COM1` | Descriptor sharing by way of [bivrost!](#door32sys-socket-descriptor-sharing). |

:::caution
Setting `commType: socket` does **not** give the door a socket. ENiGMA½ shares a socket *server*, not a descriptor, so `DOOR32.SYS` line 2 is written as `-1` and bivrost! replaces both lines with the real handle. A door handed `2` and `-1` with nothing in between is entitled to refuse to start, and some do.
:::

Doors that ignore these fields entirely — most DOS-era games under an emulator — are unaffected by any of this.

#### BBSDEV.DRP

`dropFileType: BBSDEV` writes a [BBSDEV.DRP](https://github.com/RealDeuce/bbsdev.drp) instead of one of the legacy formats.

The door is told where the file is through the `BBSDEV_DRP` environment variable, which ENiGMA½ sets to the full path before it spawns the process. The value is neither quoted nor shell-escaped, and a door reads it from its own environment. An `env` of your own still replaces ENiGMA½'s environment as it always has; `BBSDEV_DRP` is added to whichever environment the door gets.

`commType` names a wider set of mechanisms, and most of them take a parameter in `commParams`:

| `commType` | `commParams` | The door is handed |
|------------|--------------|--------------------|
| `local` | none | its own local console |
| `stdio` | none | terminal input on stdin, terminal output on stdout. This is the default under `io: stdio` |
| `serial` | file descriptor | an inherited, configured POSIX serial descriptor |
| `winserial` | Win32 `HANDLE` | an inherited, configured Win32 COM handle |
| `uart` | `HHHH,I` — I/O base in four uppercase hex digits, then the IRQ | direct DOS UART access |
| `fossil` | port, 0 through 254 | an initialized FOSSIL interface |

The format also has a `socket` mode, for a socket the door *inherits*. ENiGMA½ never has one to pass on -- `io: socket` stands up a listener the door dials -- so `commType: socket` is refused here rather than written, whatever `commParams` you give it. A value for `serial` or `winserial` has to come from the emulator or bridge you put between ENiGMA½ and the door — QEMU, DOSEMU, [bivrost!](#door32sys-socket-descriptor-sharing).

**A channel ENiGMA½ cannot name stops the door from starting.** Where the legacy formats fall back to `local`, `local` in this format is a positive claim — the door uses its current local console — so writing it for a door reading a socket would describe a screen nobody sees. Instead the drop file is refused, the door does not run, and the reason is logged. That is what happens under `io: socket`: the socket ENiGMA½ shares is a server the door dials rather than a descriptor it inherits, and the format has no token for that. A QEMU or DOSEMU setup says what the door really gets — `commType: uart` with `commParams: 03F8,4`, or `fossil` with `0` — and writes a valid file.

Line 9 is `Y` when the caller's terminal draws RIPscrip (see [RIP (RIPscrip) Callers](../servers/loginservers/rip.md#doors-and-drop-files)) and `N` otherwise.

Line 12 names the character set of the door's terminal data, and it is taken from the door's own `encoding` rather than the caller's terminal encoding -- that is the value ENiGMA½ decodes the door's output with, so the two cannot disagree. An encoding it cannot name in the registry's spelling refuses the file rather than guessing; aliases iconv accepts, such as `437` or `win1252`, are folded onto the same name.

Line 13 must be a well-formed BCP 47 tag. A `general.language` that is not one -- `English (US)`, say -- refuses the file rather than writing something a conforming door must reject.

Line 11, the forced logoff time, states when the caller's [daily time budget](../configuration/time-limits.md) runs out, as an absolute UTC instant so a door that pauses cannot arrive at the wrong answer by counting down. It is written empty where nothing will end the session -- no limit configured, or an exempt user -- which is the format's way of saying there is no deadline.

#### Argument Variables

The following variables can be used in `args` and `preCmdArgs`:

| Variable | Description | Example |
|----------|-------------|---------|
| `{node}` | Current node number | `1` |
| `{dropFile}` | Drop file filename only | `DOOR.SYS` |
| `{dropFilePath}` | Full path to the generated drop file | `/home/enigma/drop/node1/DOOR.SYS` |
| `{dropFileDir}` | Full path to the drop file directory | `/home/enigma/drop/node1/` |
| `{userAreaDir}` | User-specific save directory | `/home/enigma/drop/node1/NuSkooler/lord/` |
| `{userId}` | Current user ID | `42` |
| `{userName}` | Sanitized username (safe for filenames) | `nuskooler` |
| `{userNameRaw}` | Raw username (may not be filename-safe) | `\/\/izard` |
| `{srvPort}` | Temporary TCP server port (when `io: socket`) | `1234` |
| `{cwd}` | Working directory | `/home/enigma/doors/foo/` |
| `{termHeight}` | Terminal height | `25` |
| `{termWidth}` | Terminal width | `80` |

`{userNameRaw}` is the name exactly as the user chose it, so it can hold spaces and characters such as `*`, `&` or `(`, and any others your `users.usernamePattern` allows. Doors are launched without a shell, so the name always arrives as one argument, but a door may still mishandle it: use `{userName}` for anything that becomes a file or directory name.

If the door program reads command line options, put `--` before `{userName}` or `{userNameRaw}` when it supports that, since a `users.usernamePattern` of your own may allow a name that starts with `-`.

```hjson
args: [
    "-D", "{dropFilePath}",
    "-N", "{node}",
    "-U", "{userId}"
]
```

#### Output Backpressure

A door can produce output faster than its caller takes it in -- a sixel game on a slow link, or a terminal that is slow to render. Rather than queue everything in memory while the caller falls further behind, ENiGMA½ stops reading the door's output once too much is waiting to be sent, and starts again when the caller has caught up. The door's own writes block in the meantime, so it runs at the caller's pace. Input to the door is never held back.

This applies to every `abracadabra` door, under both `io: stdio` and `io: socket`, and is set once for the system in `config.hjson`:

```hjson
doors: {
    outputBackpressure: {
        enabled: true
        highWaterBytes: 262144   //  pause at 256 KiB waiting to be sent
        lowWaterBytes: 65536     //  resume under 64 KiB
    }
}
```

`enabled: false` turns it off. `lowWaterBytes` must be less than `highWaterBytes`; a pair that is not is logged and the door runs unthrottled. When a door exits, a `Door output backpressure summary` line in the log gives how many times it was paused, for how long in total, and the largest backlog seen.

---

### Examples

#### Shell Script Door (stdio)

A simple wrapper script that launches a native binary:

```hjson
doorMyGame: {
    desc: My Door Game
    module: abracadabra
    config: {
        name: MyGame
        dropFileType: DOOR
        cmd: /home/enigma/doors/mygame/launch.sh
        args: [ "{node}", "{dropFilePath}" ]
        nodeMax: 4
        tooManyArt: DOORMANY
        io: stdio
    }
}
```

#### Python Script Door (stdio)

```hjson
doorPythonGame: {
    desc: Python Door
    module: abracadabra
    config: {
        name: PythonGame
        dropFileType: DORINFO
        cmd: /usr/bin/python3
        args: [ "/home/enigma/doors/pydoor/main.py", "{node}", "{dropFilePath}" ]
        encoding: utf8
        nodeMax: 8
        io: stdio
    }
}
```

#### Socket-Based Door

Some doors require a socket connection rather than stdio. ENiGMA½ starts a temporary TCP server on `127.0.0.1` and passes the port to your script, which must connect back to `127.0.0.1:{srvPort}`:

```hjson
doorSocketGame: {
    desc: Socket Door
    module: abracadabra
    config: {
        name: SocketGame
        dropFileType: DOOR
        cmd: /home/enigma/doors/socketgame/launch.sh
        args: [ "{node}", "{dropFile}", "{srvPort}" ]
        nodeMax: 1
        io: socket
    }
}
```

---

### DOOR32.SYS Socket Descriptor Sharing

Due to Node.js limitations, ENiGMA½ does not directly support `DOOR32.SYS`-style socket descriptor sharing. However, [bivrost!](https://github.com/NuSkooler/bivrost) bridges this gap. bivrost! is available for Windows and Linux x86/x86_64 (and buildable from Rust on other platforms).

```hjson
doorWithBivrost: {
    desc: Bivrost Example
    module: abracadabra
    config: {
        name: BivrostExample
        dropFileType: DOOR32
        cmd: /home/enigma/utils/bivrost
        args: [
            "--port", "{srvPort}",
            "--dropfile", "{dropFilePath}",
            "--out", "/home/enigma/doors/jezebel",
            "/home/enigma/doors/jezebel/door.exe /home/enigma/doors/jezebel/door32.sys"
        ]
        nodeMax: 1
        tooManyArt: DOORMANY
        io: socket
    }
}
```

bivrost! connects to the port on the local machine, so it needs no host argument and the loopback default suits it. It has no way to reach a `socketBindAddress` elsewhere.

See the [bivrost!](https://github.com/NuSkooler/bivrost) documentation for details. Pre-built binaries are also available via [Phenom Productions](https://www.phenomprod.com/) on various boards.

Alternative workarounds: [Telnet Bridge](telnet-bridge.md), or [NET2BBS](https://web.archive.org/web/20260308035453/http://pcmicro.com/netfoss/guide/net2bbs.html).

---

## See Also
* [Local Doors](index.md)
* [External DOS Emulators](dos-emulation.md)
* [Native v86 Emulation](v86.md)
* [Telnet Bridge](telnet-bridge.md)
