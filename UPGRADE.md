# Introduction
This document covers keeping your system updated, and the version-to-version upgrade notes. **Be sure to read these notes for _any_ upgrade!**

# Before Upgrading
1. Always back up your system! (See [Administration - Backing Up Your System](https://enigma-bbs.github.io/admin/administration/#backing-up-your-system).) Databases upgrade forward only: going back to an older version means restoring your backup.
2. Read **every** section below between your version and the one you are moving to, not just the last one, and do what each **Action:** entry says.
3. [Upgrade](https://enigma-bbs.github.io/admin/upgrading/)

# The Upgrade Process
ENiGMA½ is released as tagged versions (`v0.7.0`, `v0.7.1`, ...). A patch release (`0.7.0` to `0.7.1`) only fixes things; a minor release (`0.7.0` to `0.8.0`) adds features and is where anything that needs action appears. `master` is the edge, with every change as soon as it is merged; its notes are under **Unreleased** until the next release.

Refer to [Upgrading](https://enigma-bbs.github.io/admin/upgrading/) for the steps for each kind of install, and for finding out which version you are running.

# Problems
1. Check [TROUBLESHOOTING](TROUBLESHOOTING.md) first.
2. Report your issue on [Xibalba BBS](https://xibalba.vip), or [file a issue on GitHub](https://github.com/NuSkooler/enigma-bbs/issues)!


# Version to Version Notes
> :warning: Be sure to inspect these notes during any upgrades!

## Unreleased

_Notes for changes merged since the last release. They apply when you upgrade to the next release, or now if you track `master`._

* **The default `users.usernamePattern` rejects a leading dash.** It is now (as a quoted string in `config.hjson`) `^(?!-)[A-Za-z0-9~!@#$%^&*()\\-\\_+ .]+$`, so a new user name cannot start with `-`. Existing accounts are unaffected and keep working, including any that already start with a dash. A board that sets its own `users.usernamePattern` keeps it; add `(?!-)` after the `^` if you want the same rule.

* **Codes inside a value filled into a theme or info format now show as text** ([#1268](https://github.com/NuSkooler/enigma-bbs/issues/1268)). This keeps a user name, subject or file name that contains codes from being read as part of your theme.

  **What changes by itself:** a `{XX}` token or a pipe MCI code such as `|UN` is no longer replaced when it is inside the value: your indicator settings, values shown via `%BN`, `%MD`, `%MA` and `%MC`, and values from a module's `config`. A value also no longer completes a code begun in the format, so `|{color}` does not give a colour. Codes written in the format itself, and colour codes such as `|07` inside a value, work as before.

  **Action:** if a value of yours now shows its code as text, move the code out of the value and into the theme or info format.

## 0.6.3-beta to 0.7.0 (2026-12-04)

* **Sysops with their own archivers: end option parsing with `--` in `extract` args.** ENiGMA½ now refuses to pass an archiver a member name that starts with `-` or `@`, and the default `7Zip`, `Arj`, `Rar` and `TarGz` extract arguments put `--` before the archive path or file list.

  **What changes by itself:** the defaults, and the name check, which applies to every archiver. An archive member whose name starts with `-` or `@` is no longer extracted by name; its description, if it was the FILE_ID.DIZ or NFO, is not read.

  **Action:** if `archives.archivers` in your `config.hjson` defines an `extract` entry of your own (or replaces a default one), add `'--'` to its `args` before `{archivePath}` or `{fileList}`, if the tool supports it: for example `args: [ 'e', '-y', '-o{extractPath}', '--', '{archivePath}', '{fileList}' ]` for `7za`, or `args: [ '-xvf', '{archivePath}', '-C', '{extractPath}', '--', '{fileList}' ]` for GNU tar. `lha` (lhasa) and `unzip` do not take `--`; leave theirs as they are. See [Archivers](https://enigma-bbs.github.io/configuration/archivers/#archiver-configuration).

* **Sysops: `sysopChat.pageAlertCommand` no longer runs through a shell.** Only boards with `sysopChat.pageAlert: command` are affected.

  **What changes by itself:** the command is split into a program and its arguments (blanks separate them; `'...'` and `"..."` quote) and the program is run directly, so pipes, redirects, `&&` and `;`, `$VAR` and `$(...)`, backticks, globs and a leading `VAR=value` no longer work. A command that uses any of them is not run; an error naming `sysopChat.pageAlertCommand` is logged instead. Tokens (`{userName}`, `{nodeId}`, `{message}`) still work in arguments, but not as the program, and not in a command that names a shell, interpreter or wrapper such as `sh -c '...'`, `bash`, `env`, `sudo`, `script`, `tmux`, `python` or `powershell`, as the program or as another argument: such a command is refused too. A plain word in an argument that matches one of these names (e.g. `node`, `screen`, `watch`, `env`, `timeout`, `nice`) also causes a refusal when the command has tokens; quote it together with other text (`"node {nodeId}"`), or use a script with the `ENIG_PAGE_*` variables. On Windows, `.bat` and `.cmd` files are refused. The old documented example, `notify-send "Page from {userName}" "{message}"`, keeps working.

  **Action:** if your command uses any of the above, put it in a script and set `pageAlertCommand` to the script's path. The script gets the page in the environment variables `ENIG_PAGE_USERNAME`, `ENIG_PAGE_MESSAGE`, `ENIG_PAGE_NODE` and `ENIG_PAGE_SESSION`; keep them in double quotes (`"$ENIG_PAGE_MESSAGE"`) and never `eval` them. On Windows, use an `.exe` or a PowerShell script (`$env:ENIG_PAGE_MESSAGE`). See [Page Alert Command](https://enigma-bbs.github.io/modules/sysop-chat/#page-alert-command).

* **The SSH identification string changed** ([#1193](https://github.com/NuSkooler/enigma-bbs/issues/1193)), from `SSH-2.0-enigma-bbs-<version>-srv` to `SSH-2.0-ENiGMA_BBS_<version>`, so that strict clients such as SyncTERM can connect. Nothing to do unless something of yours matches the old string, such as a fail2ban filter, a monitoring check or a firewall rule: update it to the new one. A pre-release reads `SSH-2.0-ENiGMA_BBS_0.7.0_rc.1`.

* **Docker: `:latest` becomes the latest release, and `master` moves to `:edge`** ([#1197](https://github.com/NuSkooler/enigma-bbs/issues/1197)). Until now every push to `master` was published as `enigmabbs/enigma-bbs:latest`, the only tag.

  **What changes by itself:** once 0.7.0 is released, `:latest` is the highest release and changes only when there is a new one; `master` is published as `:edge`. Each release is also published as `:X.Y.Z` (e.g. `:0.7.0`), which never changes, and `:X.Y` (e.g. `:0.7`), which follows that line's patch releases. A release candidate is published only as `:X.Y.Z-rc.N`. Until 0.7.0 is released, `:latest` still follows `master`, and `:edge` already does.

  **Action:** Docker users who want to keep getting every change on `master` switch their image to `enigmabbs/enigma-bbs:edge`. To stay on a release line, use `:0.7`; to pin one release, `:0.7.0`. If you stay on `:latest`, you get releases only, starting with 0.7.0. See [Docker](https://enigma-bbs.github.io/installation/docker/#image-tags).

* **Docker: copy uploads, mail, avatars and web content out of the old container before you recreate it** ([#1217](https://github.com/NuSkooler/enigma-bbs/issues/1217), [#1221](https://github.com/NuSkooler/enigma-bbs/issues/1221), [#1227](https://github.com/NuSkooler/enigma-bbs/issues/1227)). Until now, unless you mounted them yourself or pointed your config at the volumes, four directories were kept inside the container and were lost whenever it was recreated: `file_base/`, where the file base stores uploads by default (the image's volume is `filebase/`), `mail/`, where the default FTN/BSO paths and inbound email keep queued and untossed mail (the volume is `/mail`), `userdata/` (avatars) and `www/`.

  **What changes by itself:** when nothing is mounted at `/enigma-bbs/file_base`, the container links it to the `filebase` volume, and when nothing is mounted at `/enigma-bbs/mail`, it links that to the `/mail` volume, so the default paths store into the volumes. No config change is needed. A `fileBase.areaStoragePrefix` you already pointed at `/enigma-bbs/filebase/`, mail paths that already point at `/mail/...`, and a mount of your own at either path keep working as they are. `userdata` is now a volume. At each start the container logs how many of the image's stock art, config, mods and web files your mounted directories lack; see [Docker](https://enigma-bbs.github.io/installation/docker/#stock-files-after-an-upgrade).

  **Action:** before you recreate the container with the new image, and while the old one is still **running** (`docker exec` needs a running container; `docker start ENiGMABBS` first if it's stopped), copy what it holds onto the host. From the directory with your other volumes:

  ```bash
  docker exec ENiGMABBS sh -c 'cp -a /enigma-bbs/file_base/. /enigma-bbs/filebase/'
  docker exec ENiGMABBS sh -c 'cp -a /enigma-bbs/mail/. /mail/'
  docker cp ENiGMABBS:/enigma-bbs/userdata/. ./userdata/
  ```

  The first two copy uploads and mail into your `filebase` and `/mail` volumes from inside the container, where they can write to them. A copy of a directory that is not there just fails: nothing was stored in it. Skip the first if you mounted `file_base` yourself, and the second if you mounted `/enigma-bbs/mail` yourself; those are already on the host. Stop your mailer (or the BBS's own BinkP polling) first if you can, so nothing is half written while you copy. Then add `-v "$(pwd)/userdata:/enigma-bbs/userdata"` to your `docker run` (or the same volume to your compose file). Without it the container still starts, but `userdata` is not kept when it is recreated.

  If you changed or added files in `www/`, also `docker cp ENiGMABBS:/enigma-bbs/www/. ./www/` and mount it with `-v "$(pwd)/www:/enigma-bbs/www"`. A mounted `www` no longer gets the stock templates from new images, so after each upgrade compare it with the image's: `docker exec ENiGMABBS diff -ru /enigma-bbs-pre/www /enigma-bbs/www`. If you never changed `www`, leave it unmounted and it comes from each new image.

## 0.6.2-beta to 0.6.3-beta

* **Sysops: a disabled or inactive account is answered before the password is checked.** Nothing in your configuration, menus, art or themes needs to change.

  **What changes by itself:** a login for an account that is disabled, or inactive (waiting for activation), is refused before its password or SSH key is looked at, with the same answer whether it is right or wrong. On the menus a wrong password now goes to the menu's `config.disabled` / `config.inactive` (ACCOUNTDISABLED / ACCOUNTINACTIVE art in the stock templates), or logs off, as the right one always did; before, it went back to the login prompt. Over SSH a wrong password or key now gets the status message and a disconnect instead of a plain failure. Anyone who knows a user name can therefore tell that the account is disabled or awaiting activation, as they already could for a locked one; in exchange, trying passwords on such an account tells nothing about them. These logins are no longer counted in `failed_login_attempts`, and the log shows "Account disabled" / "Account inactive" for them instead of "Invalid password". A lock that has run out over an account that was disabled or inactive before it is answered by that status. The REST API and NNTP answer as before.

  **Action:** none.

* **Sysops: wrong one-time password (2FA/OTP) codes can lock an account.** Nothing in your configuration needs to change.

  **What changes by itself:** a wrong code or backup code at the 2FA prompt counts toward `users.failedLogin.lockAccount` (default 9) together with wrong passwords, so a user who mistypes their code that many times in a row is locked, as with passwords; before, codes counted only toward `disconnect`. While an account is locked the prompt refuses every code, right or wrong, without checking it. For accounts with 2FA, the right password alone no longer clears the failed login count or a lock that has run out (this applies to every login path, the REST API and NNTP included, though those refuse 2FA accounts anyway); the right code does. A 2FA user who mistypes their password and then disconnects at the code prompt keeps the count. An email password reset no longer clears the count or the lock of a 2FA account (`unlockAtEmailPwReset` applies only to accounts without 2FA); non-2FA accounts are reset as before.

  **Action:** if you have customised the 2FA menu (`loginTwoFactorAuthOTP`, or the `petscii`, `rip` or `atascii` versions), add `locked`, `disabled` and `inactive` to its `config`, with the same targets as your login menu's, as the stock templates now do; without them, a locked, disabled or inactive account at the code prompt is logged off instead of shown the ACCOUNTLOCKED, ACCOUNTDISABLED or ACCOUNTINACTIVE screen. To unlock an account by hand: `./oputil.js user activate USERNAME`.

## 0.6.1-beta to 0.6.2-beta

* **Sysops: SSH public key logins are checked more strictly.** Nothing in your configuration, menus, art or themes needs to change.

  **Action:** none required. Concerned sysops should review accounts with SSH keys registered: their recent logins, and that the stored key, password and email are still the owner's.

* **Sysops: failed logins now lock accounts.** Nothing in your configuration, menus, art or themes needs to change.

  **What changes by itself:** `users.failedLogin.lockAccount` (default 9) now takes effect; before, no account was ever locked automatically. Wrong passwords count on every login path (telnet, SSH, WebSocket, the web/REST API, NNTP); a wrong second-factor (OTP) code counts only toward `disconnect`. An active account is locked after that many failed logins since its last successful one. A locked account refuses every login, even with the right password or key, until `users.failedLogin.autoUnlockMinutes` (default 360) have passed; then the right password or key lets the user in again, and a wrong one locks the account again from that moment. While it is locked, its REST API keys and refresh tokens are refused too; once the lock has run out they work again only after the user logs in, or the sysop activates the account. Counts already stored carry over: a user with 9 or more failures since their last successful login is locked at their next failure. Anyone who knows a user name, the sysop's included, can lock that account by failing to log in as it. A lock set with `oputil.js user lock` does not run out.

  **Action:** review `users.failedLogin`; set `lockAccount: 0` to keep today's behaviour (no locking). To unlock an account by hand (this also clears its failed login count): `./oputil.js user activate USERNAME`.

* **Sysops: user names are looked up exactly.** Nothing in your configuration, menus, art or themes needs to change.

  **What changes by itself:** a user name or real name is matched exactly, ignoring case as before. Mail, netmail and anything else addressed with `_` or `%` standing in for other characters no longer finds a user, except internet mail sent to the address ENiGMA½ derives from a user name (`John_Doe@` for "John Doe"), which is mapped back. A new user name whose derived mail address would be an existing user's (`John_Doe` when "John Doe" exists) is refused at signup.

  **Action:** none.

* **Mod authors: covers pause background drawing** ([#1136](https://github.com/NuSkooler/enigma-bbs/issues/1136), [#1137](https://github.com/NuSkooler/enigma-bbs/issues/1137)). Nothing in your configuration, menus, art or themes needs to change, and `client.waitForKeyPress()` works as before.

  **What changes by itself:** interrupts, help pages and pauses that clear the screen pause the background drawing (`drawInBackground()`) of the views under them while they wait, and redraw them once afterwards. Interrupts and the stock help pages also keep every key, including the one that dismisses them, from the forms underneath.

  **Action:** none for most mods. A `drawInBackground()` draw function should only draw: while the screen is covered it still runs, but its output is thrown away, and the view gets a full `redraw()` afterwards. If a view of yours changes state inside its draw function, move that change before the call. See [When something covers the screen](https://enigma-bbs.github.io/art/views/views/#when-something-covers-the-screen).

* **Mod authors: a menu that has been left stops** (new `hasLeftMenu()`). Nothing in your configuration, menus, art or themes needs to change.

  **What changes by itself:** once `leave()` has run, the default `initSequence()` stops at its next step. `prepViewController()`, `prepViewControllerWithArt()` and `displayArtAndPrepViewController()` still call back, with the same arguments, but a form they build for the left menu is torn down first (and one that already existed is not refocused). `nextTimeout` and `prevMenuOnTimeout()` do nothing after `leave()`. A module that overrides `initSequence()` is unaffected, and can check `this.hasLeftMenu()` after its own async steps.

  **Action:** if your module overrides `leave()`, make sure it calls `super.leave()` (it already had to, to tear down its forms).

* **Mod authors: a left menu's forms are destroyed for good.** Nothing in your configuration, menus, art or themes needs to change.

  **What changes by itself:** `leave()` now destroys every form still in the menu's `viewControllers`. A destroyed form cannot be attached again: `setFocus(true)`, `activate()`, `attachClientEvents()` and `switchFocus()` on it do nothing (a debug log line says so). Before, a callback that finished after the caller had left the menu could re-attach one of its forms, and keys typed on the next menu reached it too. A reload, or coming back to the menu, creates a new instance with new forms, which is unaffected. `removeViewController()`, `setFocus(false)` and `detachClientEvents()` keep their meaning: they detach the form (and tear it down), and `setFocus(true)` attaches it again, as before.

  **Action:** none for most mods. Only a module that attaches one of its forms after its menu was left notices, and that was already a bug. See [Form states](https://enigma-bbs.github.io/art/views/views/#form-states).

* **Mod authors: the full screen editor keeps its forms' view listeners.** Nothing in your configuration, menus, art or themes needs to change, and nothing changes for a mod that does not extend the full screen editor (`core/fse.js`).

  **What changes by itself:** when one of the editor's forms loses the keys (the header while the body is typed into, the body under the Escape menu, a footer under another footer), it is deactivated or covered instead of torn down with `setFocus(false)`. Its tickers and status bars keep running, and listeners added to its views are still there when it gets the keys back.

  **Action:** a module that extends the full screen editor and adds listeners to its views each time a form gets the keys back should remove them first (`removeListener()`, then `on()`), or add them once; otherwise they fire once more after every focus change. `promptForInput({ prevFormName })` still removes the previous form's view listeners, as before.

* **Mod authors: screens that switch pages keep the hidden page's view listeners.** Nothing in your configuration, menus, art or themes needs to change, and nothing changes for a mod that does not extend one of these stock modules: `onelinerz`, `rumorz`, `bbs_list`, `file_area_list`, `activitypub/ap_search`, `activitypub/actor_search`, `activitypub/user_config`.

  **What changes by itself:** the page not shown is covered (`cover()`) instead of torn down with `setFocus(false)` (`detachClientEvents()` for the file list's details), and activated when it is shown again. Its tickers and status bars pause instead of stopping, and listeners added to its views are still there when it is shown again.

  **Action:** a module that extends one of them and adds listeners to a page's views each time the page is shown should remove them first (`removeListener()`, then `on()`), or add them once; otherwise they fire once more after every visit.

* **Sysops and theme authors: new warnings about `mci` keys.** Nothing needs to change: every key applies exactly as it did before.

  **What you may see in the log:** warnings naming the menu (`menuName`), form (`formId`, or `promptName` for a prompt) and key (`mci`):
  * `MCI key "ET8" configures view 8, which is a %ME; applying it anyway`: the key's code is not the code in the art. Views are matched by ID, so it still applies. Rename the key to the art's code (`ME8`).
  * `MCI key "MET3" is not a code and view ID alone; read as "ET3"`: rename the key to what the art has (`ME3`). Copies of the stock `new_user` menus made from earlier templates have `MET3`.
  * `MCI "position" ignored: the art already has this view ID for another code`: a placed view's ID is taken in the art. Pick a free, high ID.

  These warnings are logged each time the form is loaded (each visit to the screen), not once at startup.

  The stock templates and the luciano_blocktronics theme have been fixed (`MET3` to `ME3`, and a few theme keys such as `ET8`/`ET9` to `ME8`/`SM9` on the user config screen). Your own copies of menus made from older templates are not changed; fix them when convenient.

  **New, opt-in:** `position` in an `mci` block places a view (see [Placing Views from Configuration](https://enigma-bbs.github.io/art/mci/#placing-views-from-configuration)). It does nothing unless you add it.

## 0.6.0-beta to 0.6.1-beta

* **MRC over TLS needs a valid certificate.** This applies only if you have MRC enabled with `chatServers.mrc.useSsl` on (the config template's setting).

  **What changes by itself:** the board refuses an MRC server whose certificate is not trusted or not valid for `serverHostname`, logs why, and keeps retrying.

  **Action:** none for the default server, `mrc.bottomlessabyss.net`. For a private server with a self-signed certificate, or one you reach by an IP address its certificate does not name, set `chatServers.mrc.verifyCertificate` to `false`.

* **The MRC multiplexer port is local only.**

  **What changes by itself:** `chatServers.mrc.multiplexerPort` now listens on `127.0.0.1` rather than every interface. MRC chat on the board and its connection to the MRC network are unaffected.

  **Action:** none, unless something on another machine or in another container connects to that port. That was never supported, and it no longer works.

## 0.5.1-beta to 0.6.0-beta

* **An area that is both an ActivityPub area and an FTN echo** ([#1032](https://github.com/NuSkooler/enigma-bbs/issues/1032)). This applies only if you map an ActivityPub area (for example `activitypub_shared`) as an FTN echo as well.

  **What changes by itself:** a local post that ActivityPub delivers before the FTN export scan reaches it is now sent to the echo too. Before, with scheduled export, such a post never reached the echo.

  **Action:** none. Posts ActivityPub delivered before you upgrade are left as they were and are not sent to the echo now.

* **Pipe codes are measured the way they are drawn** ([#1022](https://github.com/NuSkooler/enigma-bbs/issues/1022)). Nothing in your configuration, menus or themes needs to change, and colours look the same.

  **What changes by itself:** padded and truncated text that carries `||`, `|CF##`, an unknown `|XY` or a pipe-coded MCI value now takes the columns it shows, so it can sit up to one column per `||` (or a few per `|CF##`) differently than before. In message bodies, `|1A`-style text shows as typed and `|CF##` moves the cursor in ANSI messages. The REST API's `stripAnsi` (on by default) now strips pipe codes as well as ANSI, so API clients get message and file text without `|07`-style codes; pass `?stripAnsi=false` for the raw text, as before.

  **Theme authors:** if you added or removed spaces in a padded format to make up for `||` or `|CF##` being miscounted, take them out. See [Colour Codes](https://enigma-bbs.github.io/art/colour-codes/) for the codes, and for how they differ from Mystic's and Renegade's.

  **A button's `itemFormat` value is no longer rendered twice.** In a button view (`%BT`) with an `itemFormat` or `focusItemFormat`, `{text}` is now the button's text as it is drawn without the format: the format's own codes render, but a pipe left in the text (from `||` in the text, or an MCI value holding one) stays a pipe. Before, it was read as a code a second time. If a theme relied on that, for example a button text of `||07` to get colour 07 inside the format, put the colour code in the text as `|07` or in the `itemFormat` itself. Text and edit fields take no `itemFormat` from a theme, and menu views format their items their own way, so neither is affected.

* **Flow file paths are handled more strictly.** A flow file's `^`, `-` and `#` lines (delete or truncate a file once it is sent) are now carried out only inside the mail directories: the outbound directories, `paths.inbound`, `paths.secInbound` and `paths.ticTransit`. Everything ENiGMA½ queues itself is in the outbound, so most boards need do nothing.

  **What changes by itself:** if other software shares your outbound and queues `^` or `#` attachments from somewhere else (a separate tosser routing files through its own inbound, for example), those files are still sent, but no longer deleted or truncated afterwards. The log says `outside the mail directories` and `oputil bso list` shows them as `KEPT`. A flow file entry naming a file in ENiGMA½'s configuration, security, database or log directories is no longer sent at all (`REFUSED`). A `#` line whose file is a symlink is still sent and marked sent, but no longer truncated (the log says so); a `^` symlink in a mail directory removes the link, never what it points to. Recovering a moved packet by its name beside the flow file now needs a `^`, `-` or `#` line whose stored path points into a directory named like an outbound (`outbound`, a network's outbound directory, either with a zone suffix, or a point directory). Other entries whose file sits beside the flow file are not sent; `oputil bso list` shows them as `MISFILED` and `prune` leaves them alone, so fix the path or move the file back.

  **Action:** if you see `KEPT` entries that should be removed after sending, add their directory to the new `scannerTossers.ftn_bso.binkp.flowDispositionRoots` list. See [`flowDispositionRoots`](https://enigma-bbs.github.io/messageareas/binkp/#binkpflowdispositionroots).

* **Flow file lines are read the way other mailers read them.** This changes nothing for lines ENiGMA½ writes itself.

  **What changes by itself:** if other software shares your outbound, a `!` line is now skipped as already processed, like `~`, rather than taken as a path, a `@` line is sent and kept, a relative path is looked for beside its flow file rather than in ENiGMA½'s working directory, and a line starting with other punctuation or holding a control character is left alone and not sent (`oputil bso list` shows it as `UNKNOWN` or `INVALID`, and the flow file stays while it is there). Flow files are now rewritten by writing a copy (`.enigma-flow-*.tmp`) in the same directory and renaming it into place, so ENiGMA½ needs write access to the outbound directories themselves, as it already does to create flow files; where it cannot create the copy, or the flow file belongs to another user, it changes the flow file in place as before.

  **Action:** none. Run `oputil bso status` once after upgrading if other software shares your outbound, to see whether it reports any `UNKNOWN` or `INVALID` lines.

* **Every address a calling node presents is locked.** Before, only the first was, and flow files for the others could be read and changed while another session or mailer held their `.bsy`.

  **What changes by itself:** a node that calls in while one of its addresses is in another session (a crossing call, or a second mailer sharing the outbound) is now answered `M_BSY` if that address has a session password, as binkd does, and otherwise served for its other addresses only; the busy address's mail waits for its next session. ENiGMA½ also creates `.bsy` files beside a node's flow files in a legacy or second outbound directory while a session with it runs. A caller presenting more than 128 addresses is served for the first 128.

  **Action:** none.

* **ATASCII (Atari) callers (new, optional).** ENiGMA½ can now talk to Atari 8-bit style terminals: SyncTERM and IcyTerm in their Atari modes, and, through a dedicated Telnet port, terminal programs that announce nothing (real Atari hardware has not been tested). See [ATASCII (Atari) Callers](https://enigma-bbs.github.io/servers/loginservers/atascii/).

  **What changes by itself:** a caller whose terminal announces the Telnet terminal type `ATASCII` is now sent ATASCII. Before, such a caller was sent ANSI, which an ATASCII terminal prints as a screen of escape codes. They see your existing menus and art translated, in one colour and wrapped at 40 columns: readable, not pretty, and in most stock menus the item in focus looks the same as the others, because the stock theme marks focus with brightness, which one colour cannot show. Nothing changes for ANSI or PETSCII callers, and nothing in your configuration, menus or themes is touched.

  **Action:** none, unless you want to offer ATASCII callers a proper board. Then either build your own menus, art and theme for them (showing focus with reverse video or a background colour), or start from the ATASCII starter (the PETSCII starter's menu tree laid out for a 40x24 Atari screen, with login, messages, who's online and last callers, plus a theme of placeholder art). A new board is offered it by `oputil.js config new`, after the PETSCII question. On an existing board it is four manual steps, in [An existing board](https://enigma-bbs.github.io/servers/loginservers/atascii/#an-existing-board): include the ATASCII menu file, add a `TE[atascii]` branch to `telnetConnected` (beside the `TE[petscii]` one if you have the PETSCII starter), copy the starter theme into your themes directory, and set `theme.emulations.atascii`. Do not copy an ATASCII theme into your themes directory without also routing ATASCII callers to menus made for it: such a theme is given to every ATASCII caller, and almost none of your stock menus have art in it.

  **Keys:** for every ATASCII session, CTRL W is Page Up, CTRL Z is Page Down and CTRL X is End, because an Atari keyboard has none of those keys. If you already run your own menus for ATASCII callers, those three Ctrl combinations no longer arrive as themselves. ESC, and CTRL combinations other than those three and CTRL H, I, J and M, arrive as themselves.

  **Limits to know:** an Atari-mode terminal cannot type `` ` ``, `{`, `}` or `~`; native `.ata` art goes out as it is, and SyncTERM draws five ESC-prefixed glyphs (the escape symbol and the arrows) as other characters; doors receive ATASCII key codes untranslated, so keep them away from ATASCII callers with `TE[ansi]`; SSH callers are not routed to the starter menus.

* **PETSCII (Commodore) callers (new, optional).** ENiGMA½ can now talk to Commodore-style terminals: SyncTERM and IcyTerm in their C64 or C128 modes, and terminal programs on real hardware through a dedicated Telnet port. See [PETSCII (Commodore) Callers](https://enigma-bbs.github.io/servers/loginservers/petscii/).

  **What changes by itself:** a caller whose terminal announces the Telnet terminal type `PETSCII` is now sent PETSCII. Before, such a caller was sent ANSI, which a PETSCII terminal prints as a screen of escape codes. They see your existing menus and art translated and wrapped at 40 columns: readable, not pretty. Nothing changes for ANSI callers, and nothing in your configuration, menus or themes is touched.

  **Action:** none, unless you want to offer PETSCII callers a proper board. Then either build your own menus, art and theme for them, or start from the PETSCII starter (a small 40 column menu tree with login, messages, who's online and last callers, plus a theme of placeholder art). A new board is offered it by `oputil.js config new`. On an existing board it is four manual steps, in [An existing board](https://enigma-bbs.github.io/servers/loginservers/petscii/#an-existing-board): include the PETSCII menu file, add one `TE[petscii]` branch to `telnetConnected`, copy the starter theme into your themes directory, and set `theme.emulations.petscii`. Do not copy a PETSCII theme into your themes directory without also routing PETSCII callers to menus made for it: such a theme is given to every PETSCII caller, and almost none of your stock menus have art in it.

  **Keys:** for every PETSCII session, F1 is Escape, F3 is Page Up and F5 is Page Down, because a Commodore keyboard has none of those keys. If you already run your own menus for PETSCII callers, those three function keys no longer arrive as themselves.

  **Also new and optional:** additional Telnet listeners (`loginServers.telnet.listeners`), each with its own port, `firstMenu` and `emulation`; the `TE[...]` [ACS](https://enigma-bbs.github.io/configuration/acs/) code for a session's terminal emulation; `info.emulation` in a [theme](https://enigma-bbs.github.io/art/themes/#terminal-emulation); and `skipFileBase` for the [new scan](https://enigma-bbs.github.io/modules/new-scan/) module.

* **Amiga doors (new, optional).** The `amiga_door` menu module runs AmiExpress (/X) XIM doors inside an embedded vAmiga emulator. It depends on the new `enigma-vamiga` npm package, which bundles the emulator core (WebAssembly) and the AROS replacement Kickstart, so no external emulator, Kickstart ROM or Workbench is needed.

  **Action:** run `npm install` after upgrading so the new dependency is present. Nothing else changes unless you add Amiga doors: see [Amiga Doors](https://enigma-bbs.github.io/doors/amiga/) for building a door image with `misc/amiga_door/image/make_image.sh` and the `doorMyGameAmiga` example in `misc/menu_templates/doors.in.hjson`. The one new system setting, `doors.amiga.snapshotCacheEntries` (default 4), caps how many booted-machine snapshots are kept in memory; each is about 1.5 MB.

  **From a development build with Amiga doors (enigma-vamiga 0.1.x).** The module now needs enigma-vamiga 0.2.0 or later and refuses to start doors on 0.1.x, saying so in the log; `npm install` brings it in; restart ENiGMA afterwards, because the package is checked once, when the module loads. The emulator's disk is now the door's image file: what a door writes goes into the image as it writes it, after a hangup or a crash as much as after a clean exit, and the image is synced when the session ends. There is no copy-and-rename any more, so keep your own copy of an image whose data you would not want to lose. `persistOn` no longer does anything; a menu that has it still loads, with one warning per door in the log, and you can delete it. `persist: false` still keeps the image unchanged, but such a door no longer runs while a persisting door is using the same image (nor the other way round): callers get the usual busy message. Images must be named `.hdf`. Cached snapshots from 0.1.x are refused and rebuilt on their own. Expect much less memory per session with large images (about 60 MB whatever the image size; a 100 MB image cost about 340 MB) and about 40% more CPU per idle door (about 7% of a core instead of 5%).

  **Door images keep the shim they were built with.** An image made with an earlier shim than the one in `misc/amiga_door/bin/axshim` (axshim 1.5 in this release: input held instead of dropped, RTS, the `baud` setting) keeps the old behaviour until it is refreshed: rebuild it with `make_image.sh`, or replace just the shim with `./oputil.js amiga-door add IMAGE misc/amiga_door/bin/axshim C/axshim`.

* **PM2: raise `kill_timeout` to 20000.** ENiGMA½ now shuts down in order on `SIGTERM` as well as `SIGINT`, and takes up to about 3 seconds when Amiga doors are running (15 seconds at the very most, if a step hangs). PM2 sends `SIGKILL` 1600 ms after asking a process to stop, unless told otherwise, which can land in the middle of that.

  **Action:** if you run ENiGMA½ under `pm2`, set `kill_timeout: 20000` in your ecosystem file, or start it with `pm2 start main.js --kill-timeout 20000`. The Docker image now sets `PM2_KILL_TIMEOUT=20000` for `pm2-runtime` itself; give the container longer than that to stop (`docker stop -t 30`, or `stop_grace_period: 30s` in Compose), since Docker's default is 10 seconds. Under systemd the default `TimeoutStopSec` of 90 seconds is enough. See [Stopping](https://enigma-bbs.github.io/installation/production/#stopping).

* **Docker image: new archivers, and RARLAB `unrar` in place of `unrar-free`** ([#905](https://github.com/NuSkooler/enigma-bbs/issues/905), [#906](https://github.com/NuSkooler/enigma-bbs/issues/906)). The image now has everything the default archivers and description tools call, including `zip`/`unzip`, `exiftool`, `xdms` and [unarc](https://enigma-bbs.github.io/configuration/archivers/#unarc), and reads Amiga LZX and Atari ATR with unarc through the new `ENIGMA_UNARC_ARCHIVERS` variable. `unrar-free` is gone.

  **Action:** none, unless your `config.hjson` changes the `Rar` archiver to work with `unrar-free` (a `cmd` of `unrar-free`, or your own `entryMatch`): remove that, and the default, written for RARLAB's `unrar`, applies. An `Atr` or `Lzx` entry of your own replaces the image's unarc redirection outright, so it must be a complete archiver entry; a partial one such as `Lzx: { list: { cmd: "my-unlzx" } }` leaves LZX listing broken. To re-describe files stored while the image lacked a tool, rescan their areas: `docker exec ENiGMABBS ./oputil.js fb scan --full --update AREA_TAG`. The rescan updates descriptions only; such files stay recorded as plain files. See [Docker](https://enigma-bbs.github.io/installation/docker/#archivers-and-file-descriptions).

* **`enabled: false` on a server is now obeyed.** It was ignored for Telnet: a board with `loginServers.telnet.enabled: false` in its `config.hjson` still accepted Telnet callers.

  **Action:** look for `enabled: false` directly inside `loginServers.telnet` in your `config.hjson`. If it is there and you want Telnet, remove it or set it to `true`, or Telnet stops after the upgrade. The same goes for an `enabled: false` placed directly inside `contentServers.web`, `contentServers.nntp` or `scannerTossers.ftn_bso`: these were ignored too and now turn that module off (the configuration check reports them as unknown keys). The `enabled` flags one level down, such as `contentServers.web.http.enabled` or `loginServers.webSocket.ws.enabled`, work as they always did.

* **The message table is rebuilt once, at the first start** ([#958](https://github.com/NuSkooler/enigma-bbs/issues/958)). Message IDs are no longer reused after the newest message is deleted, which SQLite can only do by recreating the `message` table. ENiGMA½ does this by itself the first time it starts after the upgrade: every message ID, all message meta and the full-text index are kept, and the whole rebuild is one transaction, so if it fails the old table is left as it was and the log says so at `error`; it is tried again at the next start. The log shows `Upgrading the message table` with the message count before it begins and `Upgraded the message table` with the time it took. A board with 36,000 messages took about a third of a second; a much larger one may take a little while to come up.

  **Action:** none. As always, back up `db/message.sqlite3` first, and make sure there is free disk space for a second copy of the message table while this rebuild runs.

* **The message search index is rebuilt once, at the first start** ([#964](https://github.com/NuSkooler/enigma-bbs/issues/964)). Editing an ActivityPub post used to leave its old text in the full-text index, and `PRAGMA integrity_check` on `message.sqlite3` reports such an index as malformed. Right after the message table rebuild above, ENiGMA½ rebuilds the index from the messages themselves, once, in one transaction; if it fails the index is left as it was and the log says so at `error`, and it is tried again at the next start. The log shows `Rebuilding the message search index` before it begins and `Rebuilt the message search index` with the time it took. A board with 36,000 messages took about one and a half seconds.

  **Action:** none. The old index is kept until the new one is committed, so make sure there is free disk space for a new search index while it runs. The free space for a second copy of the message table, above, is for the #958 table rebuild only.

* **A new index on message meta is built once, at the first start.** It makes looking up a message by a meta value, which the FTN tosser does for every imported message, a direct lookup. ENiGMA½ builds it by itself the first time it starts after the upgrade. A board with 36,000 messages (818,000 meta rows) took about a second, and the index added about 47 MB to `db/message.sqlite3`.

  **Action:** none. Make sure there is free disk space for it.

* **EchoMail export now retries an uplink that failed** ([#1026](https://github.com/NuSkooler/enigma-bbs/issues/1026)). A message that could not be delivered to one of an area's uplinks is sent to that uplink, and only that uplink, by the next export scan. There is nothing to migrate, and the area's last scan IDs are kept as they are. The log shows `Export retry complete` (`info`) or `Export retry incomplete; will retry` (`warn`), with the area and the uplinks, when a scan retries something.

  Mail owed to an uplink waits for that uplink exactly as it was spelled in the area's `uplinks` when the mail was written. If you remove an uplink from an area, respell it (adding a point `.0` or an `@network`, say) or remove its `nodes` entry while mail is still owed to it, every export scan logs at `warn`: `EchoMail owed to uplinks this area cannot send to is not being sent`, with the area, the uplinks and the number of messages. The mail is kept, not dropped. Put the uplink back as logged, with a `nodes` entry, and the next scan sends it.

  **Action:** none. Mail an uplink missed *before* the upgrade is not resent, because nothing recorded which uplink missed it.

* **The ActivityPub actor cache is emptied once, at the first start.** Cached remote actors could have been planted by another server, and such an entry cannot be told from a genuine one, so the `actors` collection in `db/activitypub.sqlite3` is cleared once and actors are fetched again as they are needed. Follower and following lists, posts and reactions are not touched. The log shows `Purging the ActivityPub actor cache` and `Purged the ActivityPub actor cache`; 50,000 cached actors took under a second.

  **Action:** none. Delivery to followers is not interrupted: when a post, boost or like goes out, followers in the cache get it at once, and a follower that is not in the cache is fetched again in the background (four at a time across the board, once however many posts are waiting on it) and gets it once found, if it still follows. On a board with many followers, the first posts after the upgrade reach most followers a little later than usual, and expect more outbound fetching for a while. A follower that cannot be fetched is not tried again for six hours (this is kept in memory, so a restart tries it again).

* **ActivityPub data stored before this release is kept** ([#966](https://github.com/NuSkooler/enigma-bbs/issues/966)). The actor cache is emptied (above), but inbox and shared inbox entries, follower and following lists, and posts already imported from ActivityPub are kept as they are. They were accepted under the older, looser checks. ENiGMA½ now checks who owns an object before acting on it, and refuses an update or delete when stored copies disagree, so such an entry is not acted on when it conflicts with the stored owner.

  **Action:** none required. If you want a clean start for ActivityPub, stop the board, move `db/activitypub.sqlite3` aside, and start again: everything ActivityPub is fetched or rebuilt as needed, but your users' remote followers are lost and must follow again. Imported posts in your message areas are not affected.

* **ActivityPub: the board has an instance actor** ([#966](https://github.com/NuSkooler/enigma-bbs/issues/966)). Fetches the board makes for itself are now signed as an `Application` actor at `/_enig/ap/actor`, so servers that answer only signed fetches answer them. Its key is made at the first start, about a second after it, and stored in `db/activitypub.sqlite3`; keep it, since remote servers that cached the key do not all pick up a new one at once. WebFinger finds it as `acct:<domain>@<domain>`, so a local user named exactly like your web domain is no longer found through WebFinger; the log warns at startup if you have one.

  **Action:** none, unless that warning appears. Behind a reverse proxy, nothing new needs forwarding: it is under `/_enig/` like every other ActivityPub URL. See [Instance Actor](https://enigma-bbs.github.io/servers/contentservers/activitypub-handler/#instance-actor).

* **ActivityPub: a fediverse server on your own network needs `allowedPrivateAddresses`** ([#966](https://github.com/NuSkooler/enigma-bbs/issues/966)). Outbound requests now refuse a name that resolves to a private address, so a server on your LAN whose name resolves privately can no longer federate until it is listed. Your board's own URLs are exempt and need nothing.

  **Action:** if you federate with such a server, add its address or range to `contentServers.web.handlers.activityPub.allowedPrivateAddresses`; see [ActivityPub Web Handler](https://enigma-bbs.github.io/servers/contentservers/activitypub-handler/#servers-on-your-own-network).

* **Event scheduler: new built-in tasks, more logging, and checked entries** ([#440](https://github.com/NuSkooler/enigma-bbs/issues/440)). Four built-in events appear (`optimizeDatabases`, `checkpointDatabases`, `backupDatabases`, `tossInboundNow`); none has a schedule, so none runs unless asked, and a startup line lists them. `schedule` is now optional, so an entry with only an `action` is accepted as a manual-only task instead of being rejected as invalid. Each event run now logs its start and end at `info`, a failing `@method` logs at `warn` instead of `debug`, and a scheduled run skipped because the previous run is still going is logged at `info`. An `@execute` action whose process is ended by a signal now counts as failed; before, only a non-zero exit code did.

  **Action:** none required. `oputil.js config validate` now knows the members an event entry may have (`schedule`, `action`, `args`, `desc`, `confirm`, `manual`, `enabled`, `timeout`) and warns about any other, so run it once: a warning on an entry of yours is most likely a misspelling. To switch off a built-in event, set `enabled: false` on it. See [Event Scheduler](https://enigma-bbs.github.io/configuration/event-scheduler/).

* **The WFC task screen reaches new installations only** ([#440](https://github.com/NuSkooler/enigma-bbs/issues/440)). Your `menu.hjson` is yours and is never rewritten, so <kbd>T</kbd> does nothing on an upgraded board until you add it.

  **Action:** to get the task screen, copy from `misc/menu_templates/main.in.hjson` into `mainMenuWaitingForCaller` in your `menu.hjson`: the `t` / `shift + t` key on form `0` (`action: @method:displayTasks`), the new forms `5` (the task screen) and `6` (its confirm prompt), and the `tasks: wfctasks` and `taskPrompt: wfctaskprompt` art keys. The art is optional: without `wfctasks` a plain text list is shown, and without `wfctaskprompt` a plain `[y/N]` question. A theme of your own can add the formats listed under [WFC: Tasks](https://enigma-bbs.github.io/modules/wfc/#tasks); `luciano_blocktronics` ships them. The activity ticker now shows failed and overdue tasks by default; set `taskFailed: ""` and `taskOverdue: ""` under `ticker.events` to turn that off.

* **`!BINKP` is replaced by the `binkpPullNow` WFC task** ([#440](https://github.com/NuSkooler/enigma-bbs/issues/440)). Two built-in manual-only events are added, `exportOutboundNow` and `binkpPullNow`, and appear on the WFC task screen and in the startup line naming manual-only events. The `!BINKP` command and the `sysopBinkpPollNow` menu are removed from `misc/menu_templates/main.in.hjson`. They never worked: the command's `acs: SU` is not an ACS code, so it was refused for everyone (with `Invalid ACS string!` in the log). The `binkp/binkp_poll_module` module is kept, but it now runs the full pull cycle (every node `binkp.pullSchedule` would dial, plus any with mail waiting) instead of dialing only nodes with mail waiting.

  **Action:** none required. If your `menu.hjson` has the `!BINKP` entry, delete it and the `sysopBinkpPollNow` menu, and use `binkpPullNow` on the WFC task screen instead; or, to keep a menu command, change its `acs: SU` to a real sysop check such as `GM[sysops]` (members of the `sysops` group) or `ID1` (the root user only). (`SC` is not one: it means a secure connection, so any caller on SSH or TLS would pass.)

* **Reverse proxies on a public address must be listed in `trustedProxies`** ([#981](https://github.com/NuSkooler/enigma-bbs/issues/981)). The new top-level `trustedProxies` setting names the proxies whose `X-Forwarded-For`, `X-Real-IP` and `X-Forwarded-Proto` headers are believed. Its default covers loopback and the private ranges (`127.0.0.0/8`, `::1/128`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`). The WebSocket login server with `proxied: true` used to accept those headers from any peer; it now ignores them from a peer not in the list, so such a connection gets the proxy's address and is not treated as secure. The web server is unchanged unless you set the new `contentServers.web.proxied: true`, which makes its rate limits per visitor by using the forwarded address from a trusted proxy.

  **Action:** none if your proxy runs on the same host, in another container or on the LAN. If it connects from any other address, add that address to `trustedProxies` in `config.hjson`; the log names it at `warn` (`Ignoring forwarded headers from a WebSocket peer not in trustedProxies`). Setting `trustedProxies` replaces the default, so list the defaults you still need alongside it. Make sure the proxy sets `X-Forwarded-For` itself (nginx: `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`; Caddy and Traefik do by default), since a header passed through unchanged was written by the client; without it every caller appears to come from the proxy, and the log says so once per proxy. A WebSocket caller that comes through a trusted proxy (with `proxied: true`) is no longer treated as local. See [Trusted Proxies](https://enigma-bbs.github.io/servers/loginservers/websocket/#trusted-proxies).

* **With `--config`, relative paths resolve beside your `config.hjson`** ([#927](https://github.com/NuSkooler/enigma-bbs/issues/927)). `paths.config`, which relative names such as `general.menuFile`, `general.achievementFile` and the offline mail bulletins (`messageNetworks.offlineMail`) are taken from, now defaults to the directory the loaded `config.hjson` is in, the same directory `includes` were always read from. It used to default to the install's `config/` directory whatever `--config` said. A board using the install's own `config/config.hjson` sees no change, and neither does one that sets `paths.config`.

  **Action:** only if you start ENiGMA½ or `oputil.js` with `--config` pointing somewhere other than the install's `config/`, and rely on relative paths in that `config.hjson` finding files in the install's `config/` directory: set `paths.config` to that directory, for example `paths: { config: "/enigma-bbs/config/" }` (quoted: an unquoted HJSON value runs to the end of the line), or move the files beside your `config.hjson`. The defaults count too: `general.menuFile` and `general.achievementFile` default to the relative names `menu.hjson` and `achievements.hjson`, so a board that never set them was reading the install's copies. That includes boards made by `oputil.js config new` before this release, which wrote an absolute `menuFile` but no `achievementFile` (it now writes both). Without an `achievements.hjson` to find, achievements are switched off and the log says `Achievements file not found` at `warn`, with the path it tried; set `general.achievementFile` to the install's copy, for example `"/enigma-bbs/config/achievements.hjson"`, or copy it beside your `config.hjson`. Set it in `config.hjson` itself: like any setting that has a default, `paths.config` in a file listed in `includes` does not replace it. See [Relative Paths](https://enigma-bbs.github.io/configuration/config-hjson/#relative-paths).

* **BinkP: a caller giving the wrong password for a node is refused.** A caller that presents the address of a node you have a `sessionPassword` for, and sends a different or no password, now gets `M_ERR "Bad password"` and the session ends, as binkd does. Before, such a session went on as a non-secure session. Outbound mail is now only offered once the caller has authenticated. A caller presenting several addresses with different configured passwords is refused the same way. Nodes without a `sessionPassword` are unaffected.

  **Action:** if a node calls you with a `sessionPassword` set on your side, check that the two passwords agree, or its calls will be refused after the upgrade. The log names the addresses on every refused session.

* **Automatic area creation acts only on mail in the secure inbound.** `autoAreas.onDemand` now creates areas only from packets in `paths.secInbound`, as `tic.secureInOnly` already does for TIC files.

  **Action:** none if your uplink delivers with a session password. If it delivers without one, so its mail lands in the regular inbound, set `onDemand.secureInOnly: false` for that network. Until then the log says, once, that mail in the regular inbound was left alone.

* **NNTP: accounts with two-factor authentication cannot log in over NNTP.** NNTP has no way to ask for a second factor, so a password alone no longer logs such an account in. The log says why when it happens.

  **Action:** none. Users with 2FA enabled read and post through the BBS or the web instead.

* **REST API: refresh tokens and API keys stop working when an account can no longer log in.** Refreshing an access token and calling with an API key now both require an active account; a disabled, inactive or locked account is refused. `oputil user disable`, `lock` and `deactivate` also revoke the account's refresh tokens and API keys, and `oputil user remove` deletes them. Access tokens already issued expire on their own within 15 minutes.

  **Action:** none.

* **ActivityPub: inbound signed requests must sign a minimum set of headers.** A request to an inbox must sign `(request-target)`, `host` and `date`, and a POST must also sign a `Digest` (SHA-256 or SHA-512) that matches its body. Mastodon, GoToSocial, Pleroma/Akkoma, Misskey/Sharkey, Pixelfed and Lemmy already do. A request that does not is refused, and the log names the headers it left unsigned.

  **Action:** none, unless you federate with software that signs less; the log tells you if so. At the first start two indexes are added to `db/activitypub.sqlite3`, which can take a moment on a large database.

* **Web and REST request bodies have size limits.** Password reset and 2FA registration form posts are limited to 32 KiB, REST JSON bodies to 256 KiB and REST file uploads to 512 MiB. A larger body is answered with HTTP 413.

  **Action:** none.

## 0.5.0-beta to 0.5.1-beta

* **More archive formats, through unarc (optional).** The file base can list and describe ARC, PAK, ZOO, ACE, SQZ, UC2, `.Z`, xz, Zstandard and CAB archives, C64 Lynx, T64 and D64 files, and the files on Amiga DMS disks, using [unarc](https://github.com/mkrueger/unarc-rs). unarc is not shipped with ENiGMA½. Until it is installed these formats are handled as plain files, as before, and DMS keeps its `xdms` description.

  **Action:** none required. To use the new formats, install unarc as [Archivers](https://enigma-bbs.github.io/configuration/archivers/#unarc) describes. It needs version 0.8.0 or later, now on crates.io: `cargo install --locked unarc-cli`. The Docker image ships it from 0.6.0-beta on.

  * **Amiga LZX and Atari ATR** still use `unlzx` and `atr` by default, so a board with those keeps working unchanged. unarc reads both as well, including SpartaDOS ATR disks, which `atr` cannot. Once it is installed you can drop the two tools by pointing their archivers at it in `config.hjson`:

    ```hjson
    archives: {
        archivers: {
            Atr: "@reference:archives.archivers.Unarc"
            Lzx: "@reference:archives.archivers.Unarc"
        }
    }
    ```

  * **An upload whose archiver cannot list it** is now handled as a plain file, where it used to keep an archive type with a listing that always failed. If an archiver you rely on is missing, those uploads now get a description from their file name until it is installed and the area is rescanned.

  * **Long descriptions of Amiga uploads may change on rescan.** Description-file patterns now match a literal dot, so an Amiga `.info` icon is no longer taken for an `.NFO`. DMS disks listed through unarc take their long description from a README or NFO on the disk, where they had `xdms`'s table of track checksums.

* **REST API refresh cookie path changed to `/auth`.** Login and successful refresh expire the old cookie scoped to `/auth/refresh` and issue one that reaches both refresh and logout. Existing browser sessions must refresh once or log in again before logout can revoke their refresh token. Logout also clears the old cookie if it is still stored, but cannot revoke a token that the browser does not send. Client cookie jars must accept all `Set-Cookie` headers in the response. Access tokens already issued remain valid for their normal 15-minute lifetime.

  **Action:** browser clients with existing sessions must refresh once or log in again before logging out. Non-browser clients must process every `Set-Cookie` header from login, refresh and logout.

* **A door's `io: socket` server now listens on loopback only** ([#885](https://github.com/NuSkooler/enigma-bbs/issues/885)). The temporary TCP server an `abracadabra` door connects back to used to be bound to every interface, and the first connection to arrive -- from anywhere -- was handed the caller's session. It now binds `127.0.0.1`.

  **Action:** none if the door, launch script or emulator already connects to `localhost` or `127.0.0.1` on the same machine, which covers the shipped examples, bivrost! and the documented QEMU and DOSEMU setups. Two cases need a change:

  * **A connect-back host that is not loopback.** A script or emulator argument naming the machine's LAN address, hostname, or a Docker/container address will no longer connect, and the door will hang waiting. Change it to `127.0.0.1` -- preferably spelled numerically, since `localhost` can resolve to `::1` first and a client that does not try every resolved address will miss the listener.

  * **An emulator or bridge on a different machine.** Set `socketBindAddress` in that door's `config` block to the address on this machine it should reach:

    ```hjson
    io: socket
    socketBindAddress: 10.0.0.5
    ```

    This reopens the exposure above to that network -- any host that can reach the port can take over the caller's session during the door's start-up -- so restrict the port with a host firewall. Every start of such a door logs a warning naming the address.

  `io: stdio` doors, `v86_door`, the telnet bridge and the door networks (BBSLink, DoorParty!, etc.) are unaffected.

* **The Exodus door module has been removed** ([#857](https://github.com/NuSkooler/enigma-bbs/issues/857)). The service is gone: `oddnetwork.org/exodus/` and its sysop signup return 404, and both ports `exodus.js` needs -- 1984 for a ticket and 22 for the session -- refuse connections. There is no replacement host to point the module at, so it follows CombatNet out of the tree rather than staying as a module that cannot connect.

  The shipped templates no longer offer it, so a new installation is unaffected. **Your `menu.hjson` is yours and is never rewritten**, so a board that configured Exodus still names a module that no longer exists.

  **Action:** remove the Exodus menu and whatever points at it. If you used the shipped example, that is the `doorExodusCataclysm` menu and the `EXODUS` entry in your doors menu's `submit` list.

  You do not have to hunt for it. `oputil.js config validate` names it exactly, and startup reports the same thing:

  ```
  error    menus.doorExodusCataclysm.module
           menu module "exodus" is not defined in the core modules -- no "exodus.js" there, nor "exodus/exodus.js"
  ```

* **Nodemailer moved from 8.x to 10.x** to clear a high severity advisory (see [#860](https://github.com/NuSkooler/enigma-bbs/issues/860)). Nothing in ENiGMA½'s own use of it changed — composing and sending produce byte-identical headers — but **one upstream change can affect a sysop's configuration**.

  Since nodemailer 9.0.0, HTTPS requests made *while fetching remote content* validate the server's TLS certificate by default. That covers three things ENiGMA½ can be configured into:

  * an **OAuth2 token endpoint**, if your `email.transport` authenticates that way,
  * an **HTTP/HTTPS proxy** reached with `CONNECT`,
  * an attachment supplied by `href` or a URL `path`.

  A host with a self-signed, expired, or hostname-mismatched certificate that worked before will now fail. This does **not** change how the SMTP connection itself is secured — only those content fetches.

  **Action:** none for most boards. If you authenticate to your mail provider with OAuth2 through an internal endpoint, or send mail through a proxy with a private CA, and outbound mail stops working, set `tls: { rejectUnauthorized: false }` in the relevant transport options — or, better, trust the CA properly.

* **Four editors were never migrated to the `%SB1` footer** — `privateMailMenuCreateMessage`, `newUserFeedbackToSysOp`, `messageAreaReplyPost` and `preAuthFeedback` draw `MSGEFTR`, whose art has carried a single `%SB1` since 0.1.0, but never configured it. Three still had the retired `TLTL` block on form `2`, naming `%TL1` and `%TL2` views the art no longer has; the reply editor had no form `2` at all.

  `core/fse.js` drives that bar with `setPanel('pos')` and `setPanel('mode')`, and `StatusBarView.setPanel()` returns early unless the view was built with a `panels` array — which only a form `2` `SB1` block supplies. So those four editors have shown an **empty footer**: no cursor position, no INS/OVR indicator, nothing logged. `oputil.js config validate` cannot report it either, since MCI blocks belong to the modules that read them and are deliberately left unchecked.

  The shipped templates are fixed, so a new installation is correct. **Your `menu.hjson` is yours and is never rewritten**, so an existing board keeps the broken block until you replace it.

  **Action:** in each of those menus, replace form `2` — or add one, if like `messageAreaReplyPost` it has none — with:

  ```hjson
  2: {
      mci: {
          SB1: {
              width:     9
              anchor:    left
              justify:   left
              separator: " "
              panels: [
                  { name: mode, width: 3, justify: right }
                  { name: pos,  width: 5, justify: left  }
              ]
          }
      }
  }
  ```

  The other editors — `mainMenuFeedbackToSysOp`, `messageBaseNewPost` and `activityPubCompose` — were already correct and need nothing. If your theme still carries a form `2` `TL1`/`TL2` customization for any of the four above, it has been matching nothing and can go.

* **Achievement totals earned before 0.5.1-beta may be too high** ([#843](https://github.com/NuSkooler/enigma-bbs/pull/843)). Until the duplicate-award fix, crossing a new tier of a retroactive achievement re-counted every lower tier the user already held: the running `achievement_total_count` / `achievement_total_points` properties were incremented before `INSERT OR IGNORE` dropped the duplicate row. The `user_achievement` records were never wrong, only the running totals, and only upward. Boards that have been up for a while will see this in "Top Achievements" rankings and in the header of the Achievements screen, which can claim more achievements than the list below it shows.

  No new drift accrues once you are on this version.

  **Action:** optional, and cosmetic — nothing is broken if you skip it. To correct the historical totals:

  ```bash
  # stop the BBS first: an online user holds their totals in memory, and the
  # next achievement they earn writes that stale figure back
  ./oputil.js user fix-achievement-stats --dry-run   # report only
  ./oputil.js user fix-achievement-stats             # write
  ```

  Back up your user database first, and expect the headline numbers on your Top Achievements art to drop. The command is idempotent.

* **Daily time limits are off, and stay off** ([#795](https://github.com/NuSkooler/enigma-bbs/issues/795)). No `users.timeLimits` ships configured, so every user remains unlimited and nothing about your board changes. The `ML` ACS code, a stub that always returned `false` until now, is `true` whenever no limit applies — so an `acs` containing `ML` that had been silently failing will start passing. Nothing in the shipped menus or themes uses it.

  **Action:** none, unless you want limits. To opt in, see [Time Limits](https://enigma-bbs.github.io/configuration/time-limits/).

  **If you do opt in**, the `timeUpLogoff` menu is seeded from `misc/menu_templates/`, which `oputil config new` deploys once; your `menu.hjson` is yours and is never rewritten. Add it beside `idleLogoff`:

  ```hjson
  timeUpLogoff: {
      art:    TIMEUP
      next:   @systemMethod:logoff
  }
  ```

  Without it — and without a `TIMEUP` art file, which no theme ships — a user whose time runs out gets a plain message and is disconnected. That is deliberate, not a fallback you need to avoid.

* **<kbd>U</kbd> to upload a reply packet reaches new installations only** ([#810](https://github.com/NuSkooler/enigma-bbs/issues/810)). Like every menu key, it is seeded from `misc/menu_templates/`, which `oputil config new` deploys once; your `menu.hjson` is yours and is never rewritten.

  **Action:** add the entry to the `submit` list of `messageBaseMainMenu` in your `menu.hjson`, and the menu it points at alongside your other message base menus:

  ```hjson
  {
      value: { command: "U" }
      action: @menu:offlineMailImport
  }
  ```

  ```hjson
  offlineMailImport: {
      desc: Offline Mail Import
      module: message_base_offline_import
  }
  ```

  The shipped `MSGMNU.ANS` names the key in its legend; a theme of your own needs the line adding to its own art.

  Nothing breaks if you leave the key out. A packet says it takes replies -- `INF_HEADER.uses_upl_file` -- only when one of your menus carries `message_base_offline_import`, so a board without the upload does not have callers write replies they cannot send.

* **<kbd>P</kbd> on the message *list* reaches new installations only** ([#213](https://github.com/NuSkooler/enigma-bbs/issues/213)). This is the list of messages you reach with <kbd>L</kbd>, not the message menu, which has offered <kbd>P</kbd> to post for as long as it has existed. The new key is seeded from `misc/menu_templates/`, which `oputil config new` deploys once; your existing `menu.hjson` is yours and is never rewritten, so the key does not appear on an upgraded board until you add it.

  **Action:** add the binding to `messageBaseMessageList` and `messageBaseMyMessagesList` in your `menu.hjson`. Each already has an `actionKeys` entry; `@reference:common.quitToPrev` substitutes the whole value, so the quit binding is written out alongside the new one rather than extended:

  ```hjson
  actionKeys: [
      {
          keys: [ "escape", "q", "shift + q" ]
          action: @systemMethod:prevMenu
      }
      {
          keys: [ "p", "shift + p" ]
          action: @method:postNewMessage
      }
  ]
  ```

  New installations now seed a second form of the shared binding for exactly this
  case -- `common.quitToPrevEntry`, the entry without the array around it -- which
  a menu can list beside its own keys instead of copying it:

  ```hjson
  actionKeys: [
      @reference:common.quitToPrevEntry
      {
          keys: [ "p", "shift + p" ]
          action: @method:postNewMessage
      }
  ]
  ```

  Your `menu.hjson` predates it, so the copy above is what to write unless you add
  `quitToPrevEntry` to your own `common` section first. Either is fine; the copy
  costs you a board that no longer tracks changes to the shared binding, which for
  a binding that has not changed in years is a small thing.

  The shipped `MSGLIST.ANS` and `MYMSGLST.ANS` name the key in their legend; a theme of your own needs the line adding to its own art.

* **`opVisibility: false` on the WFC now does what it says** — this one affects you whether or not you change anything. `wfc.md` has documented the option as a boolean since it existed, while the code matched only the strings `'hidden'` and `'visible'` — so `opVisibility: false` fell through the switch and did nothing, and that is the form people wrote. Booleans are now accepted, which means an +op who has always stayed *visible* despite the setting will start being hidden on the next `git pull`.

  That is more than cosmetic: an invisible +op is excluded from `getActiveConnections({visibleOnly: true})`, so they receive **no broadcast notifications at all** — no global achievements, no `-ALL-` node messages.

  **Action:** none required if you meant it. If you did not, either remove the setting or write the string form, which stays canonical:

  ```hjson
  mainMenuWaitingForCaller: {
      config: {
          //  or: visible | hidden
          opVisibility: current
      }
  }
  ```

* **The WFC's message keys and its `wfcNodeMessage` menu reach new installations only** ([#438](https://github.com/NuSkooler/enigma-bbs/issues/438), [#217](https://github.com/NuSkooler/enigma-bbs/issues/217)). The routing itself works on an upgraded board — node messages stop painting over the dashboard the moment you pull — but there is no way to *read* them until you add the keys, because your `menu.hjson` is yours and is never rewritten. Without this the messages accumulate in the inbox unread, and the status bar count is the only sign they exist.

  **Action:** three additions to `mainMenuWaitingForCaller` in your `menu.hjson`. First, the two keys on form `0`, alongside the ones already there:

  ```hjson
  {
      keys: [ "m", "shift + m" ]
      action: @method:displayMessages
  }
  {
      keys: [ "s", "shift + s" ]
      action: @method:sendNodeMessage
  }
  ```

  Second, a new form `4` for the viewer itself:

  ```hjson
  4: {
      mci: {
          VM1: { focus: true }
          MT2: {
              acceptsFocus: false
              acceptsInput: false
          }
      }

      actionKeys: [
          {
              keys: [ "r", "shift + r" ]
              action: @method:replySelectedMessage
          }
          {
              keys: [ "d", "shift + d", "del" ]
              action: @method:dismissSelectedMessage
          }
          {
              keys: [ "escape", "q", "shift + q" ]
              action: @method:exitMessages
          }
      ]
  }
  ```

  Third, the menu <kbd>S</kbd> and <kbd>R</kbd> go to. It is the same module and art as `nodeMessage`, as its own entry so the sysop path can be rethemed without changing what callers see:

  ```hjson
  wfcNodeMessage: {
      desc: Node Messaging
      module: node_msg
      art: NODEMSG
      config: {
          cls: true
          art: {
              header: NODEMSGHDR
              footer: NODEMSGFTR
          }
      }
      form: {
          0: {
              mci: {
                  SM1: {
                      argName: node
                  }
                  ET2: {
                      argName: message
                      submit: true
                  }
              }
              actionKeys: @reference:common.escToPrev
              submit: {
                  *: [
                      {
                          value: {
                              message: null
                          }
                          action: @method:sendMessage
                      }
                  ]
              }
          }
      }
  }
  ```

  Set `nodeMessageMenuName` on the WFC if you would rather point <kbd>S</kbd> and <kbd>R</kbd> at your existing `nodeMessage` and skip the separate entry.

* **A theme of your own needs a `wfcNodeMessage` block, or its node list will look wrong.** Theme customization is keyed by menu name, and `wfcNodeMessage` is a new name that inherits none of `nodeMessage`'s formatting. Without a block the node selector renders as a bare `2` instead of `node 2 (Umbra)`. Nothing errors and nothing is logged — it just looks wrong, and only if you happen to look at it.

  `luciano_blocktronics` has been given a matching block, and two tests now guard the pattern so the next one is caught by CI: menu names that a module falls back to in code are checked against the shipped templates, and a sysop-side variant is checked against its original for the same module and the same MCI codes.

  **Action:** copy your theme's `nodeMessage` block to `wfcNodeMessage`. If you customize neither, there is nothing to do.

* **New WFC art is optional, and the features degrade rather than break without it.** Three additions, none required:

  * `wfcmessages` art with `%VM1` (message list) and `%MT2` (detail). Without it <kbd>M</kbd> shows a plain text list instead, which works — but the fallback has no selection, so <kbd>R</kbd> and <kbd>D</kbd> do nothing until the art exists.
  * `%TK6` in your WFC art turns on the activity ticker. Without it the feed accumulates, bounded by `ticker.maxItems`, and nothing renders.
  * `%SB5` gives you a status bar. It must be in panel mode: every named panel is filled from `statusBar<Name>Format`, with `statusBar<Name>ActiveFormat` lighting up the `messages` and `pages` counts while they are non-zero. The menu template now ships a minimal `SB5` with just those two panels, so a `menu.hjson` that predates it needs one added to form 0 of `mainMenuWaitingForCaller` — or let your theme supply it.

  `luciano_blocktronics` now ships the `SB5` and `TK6` config, the status bar formats, a `ticker` block and message viewer item formats, replacing the old `mainInfoFormat10` header line. A theme's MCI definitions reach your board without touching `menu.hjson`, and the matching art ships with them: `wfc.ans` puts `%SB5` and `%TK6` on its top two rows, `wfcmessages.ans` gives <kbd>M</kbd> a proper viewer, and `wfchelp.ans` lists the new keys. If you keep your own copy of the luciano WFC art, add `%SB5` and `%TK6` to it, or put a `mainInfoFormat10` back in your theme for your `%TL10`.

  **A theme of your own without its own `wfc.ans` now gets the new layout.** Art a theme lacks comes from the default theme, `luciano_blocktronics` unless you changed it, but the MCI config still comes from your theme. So your dashboard picks up the new `%SB5` and `%TK6` without luciano's settings for them. The status bar still shows the old header line plus the message and page counts, through `statusBarFormat`. The ticker, though, is 15 columns wide with default colours until you configure it, and a `mainInfoFormat10` you had for `%TL10` no longer has a view to fill. **Action:** add `SB5` and `TK6` blocks to your theme's `mainMenuWaitingForCaller` (copy luciano's as a start), or copy the previous `wfc.ans` into your theme to keep the old layout. If you added `art.messages` for the message viewer, also give form 4's `VM1` and `MT2` a height and width, because luciano's `wfcmessages.ans` comes without luciano's sizes.

  Those view IDs are not interchangeable: the WFC looks the ticker up as ID **6** and the status bar as ID **5**. ID 1 is already `%VM1`, the node status list, and `ViewController` keys views by ID with a plain assignment — so `%TK1` or `%SB1` in WFC art would replace the node list rather than quietly do nothing.

* **Eight customizations in the `luciano_blocktronics` theme were named wrongly and have been corrected.** `ThemeManager` starts from your `menu.hjson` and looks each menu up in the theme, so a customization naming a menu that does not exist is never consulted — it silently does nothing. Seven menu blocks and one prompt block in the theme we ship named nothing at all. Three were renamed to the menus they were meant for and four were removed.

  **This only affects you if you use `luciano_blocktronics` unmodified *and* your `menu.hjson` predates the menu renames.** If so, these blocks stop applying to your board:

  | Was | Now | If your menu.hjson still has the old name |
  |---|---|---|
  | `messageSearch` | `messageBaseSearch` | rename the menu, or copy the block into your own theme |
  | `messageBaseReplyPost` | `messageAreaReplyPost` | same |
  | `messageMenuCommand` (prompt) | `messageBaseMenuPrompt` | same |
  | `qwkExportPacketCurrentConfig`, `fileBase`, `irc`, `activityPubPostPublicMessage` | *removed* | copy the block into your own theme if you have such a menu |

  The safest check is to compare the theme's menu names against your own: anything in `customization.menus` that is not a key under `menus` in your `menu.hjson` was already doing nothing, before or after this change.

  One correction is a **fix rather than a removal**: `MSGPMPT.ANS` contains a `%TL1` placeholder and the theme supplies its text, but under the wrong name — so the message area command prompt has been missing its hint line. It now renders. If you have themed `messageBaseMenuPrompt` yourself, check it still looks right.

  **If you maintain your own theme, nothing here affects you.**

* **Configuration problems are now reported at startup** ([#281](https://github.com/NuSkooler/enigma-bbs/issues/281)). A mistyped key in `config.hjson` has never been reported — because your file is merged *into* the defaults, a typo lands quietly beside the correct key and the setting you wrote is simply never read. Those are now listed on the console at startup and to the log on a hot reload.

  **Expect to see output you have not seen before**, possibly naming real mistakes that have been silently inert for years. This now covers `menu.hjson` and every theme as well as `config.hjson`, so a board with a long-customised menu file or a hand-edited theme should expect the most to say. **Nothing blocks**: a configuration with problems is applied exactly as before, and the board starts. Run `./oputil.js config validate` for the full report, and set `general.configValidation` to `off` to silence the startup output — the command keeps working either way. There is deliberately no strict mode.

* **A TIC whose file has not arrived yet is now held instead of rejected** ([#735](https://github.com/NuSkooler/enigma-bbs/issues/735)). A `.tic` and the file it announces routinely arrive in *separate* mailer sessions, minutes or hours apart. Until now the announcement was processed the instant it landed, failed because the file was not there, and was archived to `paths.reject` — so when the file did arrive there was nothing left to pair it with, and it sat in the inbound forever. For a large file from a given peer this could fail every single time. Such a TIC is now kept and retried on later import passes, bounded by the new `scannerTossers.ftn_bso.tic.holdMaxAgeMs` (default 48 hours; `0` holds indefinitely). **No action is required.**

  **Check your inbound for files this already stranded.** Anything in `mail/ftn_secin/` (or `mail/ftn_in/`) that is not a `.pkt`, a bundle or a `.tic` is very likely an orphaned TIC payload. The matching announcement is in `mail/reject/` as `reject-tic--<timestamp>-<name>.tic`; the simplest recovery is to move *both* back into the secure inbound and let the next import pass pick them up, now that the pairing works. Re-announcement by the peer is not needed.

  Three related changes ride along, none of which need configuration:

  * **The announced filename is now matched case-insensitively.** A TIC naming `NODELIST.Z34` finds a delivered `nodelist.z34`, which on a case-sensitive filesystem it previously never did. This alone could account for a file that "never once imported".
  * **A file still being written is no longer destroyed.** A payload shorter than the TIC's `Size`, or one failing its CRC, used to be archived as a reject and unlinked — which, with a mailer that writes straight into the inbound, could delete a transfer in progress. It is now held and re-checked, and only given up on once the hold expires.
  * **The TIC password is compared without regard to case**, matching what other FTN software does and what ENiGMA½ already did for packet passwords. A TIC previously refused purely over case will now be accepted.

* **A TIC could write its announced file outside the file base** ([#735](https://github.com/NuSkooler/enigma-bbs/issues/735)). The `File` field was checked for path traversal; the `Lfile` and `Fullname` fields, which are what a file is actually *stored* under, were not. A peer whose TIC otherwise validated — a configured node, a mapped `ticAreas` entry, a matching password if one is set, and a correct CRC — could send `Lfile ../../../some/path` and have ENiGMA½ write peer-supplied content to any path the BBS user could write. All three fields are now validated and such a TIC is rejected.

  **No action is required** beyond upgrading, and no configuration changes. If you carry TIC areas and want to be sure, check `paths.reject` for entries you do not recognise and look for unexpected files near your `fileBase.areaStoragePrefix`. Note that the `secureInOnly` change below independently narrows who could reach this at all.

* **`scannerTossers.ftn_bso.tic.secureInOnly` is now enforced** ([#735](https://github.com/NuSkooler/enigma-bbs/issues/735)). It has been documented and defaulted to `true` since TIC support landed, but was never actually read: TIC files in the **unsecure** inbound were imported into the file base on the strength of an unauthenticated `From` line alone. They are now ignored — left in place, neither imported nor deleted — and the fact is logged once.

  **Action:** only if you deliberately accept TICs from the unsecure inbound. Set `tic.secureInOnly` to `false` to keep that behaviour. Note that doing so accepts files from any node matching your `nodes` configuration without the peer having authenticated, so prefer a `tic.password` if you go this route.

* **NetMail no longer needs a `netMail.routes` entry to reach a node you have already configured** ([#739](https://github.com/NuSkooler/enigma-bbs/issues/739)). A destination listed in `scannerTossers.ftn_bso.nodes` is now delivered direct; routes are still consulted first and behave exactly as before, so **no action is required** and every existing configuration resolves identically.

  **Two cases do get stricter**, both of which previously "succeeded" into a dead end:

  * NetMail addressed to **your own** FTN address used to be accepted and filed into your own outbound, where nothing would ever send it. It is now refused unless you list your own address in `nodes`, and the sender is told.
  * A route whose `network` names something not in `messageNetworks.ftn.networks` is refused when the route is chosen, rather than a step later with an error about the network. The message is the same failure either way; only the wording and timing change.

  Worth a look if you have more than one network in the **same zone**: with no `network` named on the route or the node, the zone alone cannot tell them apart and the tie goes to `defaultNetwork`. Add `network` to the `nodes` entry to be explicit — the wrong choice means mail sent from the wrong address.

* **Cross-zone routed NetMail queued before this release will not have been delivered, and needs moving by hand** ([#734](https://github.com/NuSkooler/enigma-bbs/issues/734)). NetMail routed through an uplink in a zone other than the recipient's was filed in the outbound directory for the *recipient's* zone rather than the uplink's, where no mailer would ever find it. The fix applies to newly exported mail only -- it does not relocate what is already queued.

  **Action:** only if you route NetMail across zones. Look for a zone-suffixed outbound directory that should not hold mail for that uplink -- for a `1:154/10` uplink carrying zone 2 mail, that is `outbound.002/009a000a.*` (`009a` = net 154, `000a` = node 10) plus the `.pkt` files its flow file names. Move both the flow file and the packets into the uplink's own outbound directory (`outbound/` when the uplink is in your network's default zone). **The stored paths inside the flow file do not need editing** -- a reference that no longer resolves is now also looked for by name in the flow file's own directory. If you would rather not sort it out, deleting the stray directory's contents loses the affected messages and nothing else.

  Two related changes are worth knowing about even if none of this applies to you: a flow file entry whose file is missing is now logged rather than silently skipped, and a node whose entries all point at missing files is no longer reported as having pending mail -- so it stops being dialled every poll cycle with nothing to send.

* **Two TIC parsing defects with real consequences are fixed** ([#743](https://github.com/NuSkooler/enigma-bbs/issues/743)). **No action is required** beyond upgrading, and no configuration changes.

  A NUL byte in a TIC's `File` field stalled the whole import pass until the watchdog fired, skipping every other TIC in that run; and the path of an announced file was built without a safety check, so a TIC naming `../../../some/file` caused that file to be archived to `paths.reject` and then deleted when the TIC was rejected. Neither needed the TIC to come from a node you have configured.

  **Worth a look** if you carry TIC areas: check `paths.reject` for archived entries whose names you do not recognise, which is where anything affected would have landed.

* **Who may import into a TIC area can now be restricted** ([#743](https://github.com/NuSkooler/enigma-bbs/issues/743)). **No action is required** — `scannerTossers.ftn_bso.tic.requireAreaAuthorization` defaults to `false`, which is exactly today's behaviour.

  Worth knowing what today's behaviour is, though: authentication is **not** per-area. Any node in `nodes` may announce a file into any area you carry, because the sender is checked against your node list and the area against the areas you carry, with nothing correlating them. With the setting enabled, the sender must be listed in that area's `uplinks`.

  It is off by default because no existing configuration contains the information the check needs. While it is off, **startup tells you which areas would stop importing if you enabled it**, so the change can be planned rather than discovered. A forwarding hub already has the `uplinks` lists and can usually turn it on for free.

* **TIC file echoes can now be forwarded to downlinks** ([#743](https://github.com/NuSkooler/enigma-bbs/issues/743)). Previously ENiGMA½ was always a leaf node for file echoes. **No action is required**: forwarding happens only for a `ticAreas` entry that names `downlinks`, and an area without them behaves exactly as before.

  **If you want to carry an echo for others**, add `uplinks`, `downlinks` and `network` to the area and give each downlink a `nodes` entry with its own `tic.password`. `uplinks` names who is allowed to publish into the echo and is **required for forwarding** — an area with downlinks and no uplinks forwards nothing, and says so at startup. It exists because authentication is not per-area: without it, any node you have configured for any reason could announce into that echo and have you relay it under your own address. See [TIC Support](https://enigma-bbs.github.io/filebase/tic-support/#forwarding-to-downlinks). Two things to know before you point a downlink at it:

  * **A node with no `tic.password` is never authenticated** — the password check is skipped entirely when none is configured — so files received from such a node are **not** forwarded. This is deliberate: importing affects only your own file base, while forwarding makes other systems receive traffic your `Path` and `Seenby` lines vouch for. Set a password per node, or set `tic.allowUnverifiedForward` if you accept the risk.
  * **TICs from the unsecure inbound are never forwarded**, even where you have set `tic.secureInOnly` to `false` in order to import from there.

  One behaviour changes whether or not you forward anything: a **TIC addressed to a system that is not you** — one being routed *through* you — is still imported as before, but is now logged as not forwarded. Routing such files onward is not implemented; if you see this, that echo is not reaching whoever is downstream of you and never was.

* **A hub with more than one AKA now signs each downlink from the nearest one** ([#757](https://github.com/NuSkooler/enigma-bbs/issues/757)). This changes behaviour without any configuration change on your part. TIC forwarding previously took the network from the *first* downlink's zone and signed **every** downlink with it, so a system carrying an echo to links on two networks announced the wrong identity to some of them.

  Each downlink is now addressed from your closest AKA by zone and net, and `Seenby` lists every AKA in play rather than only one. If you have a single address, nothing changes.

  **Action:** none, unless you were relying on the old behaviour — in which case pin it explicitly, either per area or per link:

  ```hjson
  ticAreas: {
      fsx_gen: {
          //  every downlink of this area
          network: fsxnet
      }
  }

  nodes: {
      "21:1/100": {
          //  just this link
          tic: {
              network: fsxnet
          }
      }
  }
  ```

  The outbound *directory* is deliberately unaffected and stays the area's: the per-node `.bsy` lock is derived from the address by zone, and filing a flow file anywhere else would mean the tosser and a live BinkP session take different locks.

* **Hatching and passthrough areas are both new and both off** ([#751](https://github.com/NuSkooler/enigma-bbs/issues/751), [#753](https://github.com/NuSkooler/enigma-bbs/issues/753)). Nothing changes on an existing board. `oputil.js fb hatch` is there when you want it, and a `ticAreas` entry carries files in transit only once you set `passthrough: true`.

  `passthrough` is **required explicitly and is never inferred** from a missing `areaTag`. That is deliberate and worth knowing: a `ticAreas` key is matched against `fileBase.areas` too, so an entry without an `areaTag` may well be a working stored area — inferring passthrough would have turned it into one that deletes its files after the last downlink collects them.

* **Queueing outbound now respects the FTS-5005 `.bsy` lock, as it always should have.** ENiGMA½ appended to BSO flow files without taking the per-node lock, so an append landing while the BinkP side was rewriting the same file was silently lost and that file never shipped. **No action is required** and no configuration changes; the new `scannerTossers.ftn_bso.flowLockTimeoutMs` defaults to 5 seconds.

  **Worth knowing if you run an external mailer** such as Binkd against the same spool. This is the same `NNNNnnnn.bsy` lock your mailer already takes, which is precisely why honouring it makes the two interlock correctly — but it also means ENiGMA½ now *waits* on a lock your mailer holds. Two consequences:

  * A long session with a node briefly defers queueing for **that node only**, logged as `Flow file busy; outbound not queued this pass`. The next export cycle queues it. Seeing this occasionally is normal; seeing it constantly means raising `flowLockTimeoutMs`.
  * A **stale** `.bsy` left behind by a mailer that crashed mid-session will now hold up queueing for that node until it is reaped by age (`binkp.staleLockMaxAgeMs`, 30 minutes by default). If you find one node's outbound sitting still, check its outbound directory for an orphaned `.bsy` and remove it.


* **The most specific `nodes{}` and NetMail `routes{}` pattern now wins, rather than the first one written.** Where only one pattern matched an address nothing changes. Where several matched, the entry that applied used to depend on the order of your `config.hjson`.

  **Action:** review your configuration if it mixes a wildcard with more specific entries that also match. Two cases change behaviour, both towards what the specific entry says: a `"21:*"` node block written above `"21:1/100"` no longer shadows that node's own settings -- including `packetPassword`, which means a packet password you configured and believed to be in force may only now start being enforced -- and a `"*"` NetMail route written above `"21:*"` no longer claims mail the narrower route was meant to take.

  **The same rule can also relax a packet password, so check this direction too.** A matching entry is used whole; its fields are not merged with those of the wildcard it beat. So where the wildcard carries the password and the specific entry does not:

  ````hjson
  nodes: {
      "21:*"     : { packetPassword: MUHPA55 }
      "21:1/100" : { archiveType: ZIP }        //  no packetPassword
  }
  ````

  packets from `21:1/100` used to be password checked by way of the wildcard and now are not, because the specific entry wins and sets no password. If any of your specific node blocks omit a `packetPassword` that a broader entry supplies, add it to them.

* **The `download` file area ACS is now actually enforced.** It previously applied only to the REST API; over telnet and SSH any user who could browse an area could also download from it. If you set a `download` ACS on any file area expecting it to restrict downloads, **it was not doing so until now**.

  **Action:** review your `fileBase.areas` ACS blocks. Areas with no `download` ACS are unaffected -- the default (`GM[users]`) matches the `read` default, so nothing changes for them. Areas where you *did* set `download` will now restrict downloads to what you configured, which may be tighter than what users have actually been getting. Note that an entry whose area is no longer in `config.hjson` fails closed and can no longer be downloaded.

* **Automatic message area creation is available, and off** ([#241](https://github.com/NuSkooler/enigma-bbs/issues/241)). EchoMail for an FTN area tag you have not configured can now create that area instead of being skipped and lost. **No action is required**: with no `autoAreas` block in your configuration nothing changes, and with no network enabled the feature does no work at all.

  **If you want it**, run `./oputil.js mb auto-areas init` once and then add an `autoAreas` block per network — see [FTN](https://enigma-bbs.github.io/messageareas/ftn/#automatic-area-creation). Two things are worth knowing before you turn it on:

  * The `init` command adds `auto-areas.hjson` to `includes` in your `config.hjson`. **Do not remove that file while it is still listed** — a file listed in `includes` that does not exist stops the board from starting. To back the feature out, remove the `includes` entry first, then the file.
  * Created areas are **read-only by design**: no `uplinks`, so nothing exports, plus a write-deny `acs` so nothing can be posted into them. If you want to actually link one, define it in your own `config.hjson` with `uplinks` and your own `acs` — `config.hjson` wins over the generated file, so you do not need to edit or remove anything there.

  Turning it on adds a read-only scan of your inbound directories at the start of each import cycle. For loose `.pkt` files that is a second parse; for bundles it is a second extraction, since the import removes each bundle as it finishes with it. Neither happens while the feature is off.

* **`oputil mb import-areas` is stricter about what it will import** ([#733](https://github.com/NuSkooler/enigma-bbs/issues/733)). It previously imported `;` and `%` comment lines as message areas, and imported a FILEBONE *file* echo list — which most networks ship named `*.na`, alongside their message list — as a set of areas all tagged `Area`. It now works the format out from the file's content.

  **Action:** if you have imported a `.na` file in the past, check `config.hjson` for areas tagged `;`, `%` or `Area` and remove them. Going forward, three things that used to "succeed" now stop with an explanation instead:

  * A FILEBONE list is refused and points you at `oputil.js fb import-areas`.
  * A list with the columns reversed (description first, tag last) is refused — SpookNet ships one, and the old parser accepted 35 nonsense areas from it.
  * A file in no recognised format is refused rather than half-imported.

  Lines that are skipped for their own reasons are now listed before the confirmation prompt. `AREAS.BBS` handling is unchanged.

  `oputil fb import-areas` shares the same parser. FileGate `.ZXX` and FILEBONE `.NA` files import exactly as before — verified byte for byte against real network packs — and a file echo list shipped as a plain `TAG  Description` list now imports rather than reporting "Nothing to import". **Be aware** that a plain list looks identical to a *message* echo list; `import-areas` warns before the confirmation prompt, so read the area listing before answering yes, especially with `--create-dirs`.

* **A port conflict now stops startup instead of being ignored** ([#547](https://github.com/NuSkooler/enigma-bbs/issues/547)). Previously a server that could not bind its port left the startup sequence hanging with no message and no exit; NNTP specifically logged a warning and carried on, so the board ran with NNTP silently absent. Bind failures are now reported on the console and are **fatal for every server**, and ENiGMA½ exits with a non-zero status.

  **Action:** if you run NNTP, Gopher, or the web server on a port something else on the host also uses, a start that previously "worked" (minus that service) will now stop with an explicit error. Fix the conflicting port in `config.hjson`, or disable the service with `enabled: false`.

* **BinkP sessions were left to time out rather than closing cleanly.** ENiGMA½ ended after the first binkp/1.1 batch, so the peer waited for an `M_EOB` that never arrived. Mail transferred correctly, but the remote logged the session as failed, and while ours sat waiting it held that node's lock — so crashmail queued for the node during the window was skipped until the next scheduled poll. **No action is required**; if a peer has been reporting failed sessions with your system despite the mail arriving, this is why.

* **BinkP files compressed with GZ were rejected by every other mailer** ([#723](https://github.com/NuSkooler/enigma-bbs/issues/723)). ENiGMA½ wrapped compressed data in the gzip container where [FTS-1029](http://ftsc.org/docs/fts-1029.001) — and binkd, Mystic and the rest — use the zlib one. The receiving mailer rejected the stream immediately; our side logged nothing and re-sent the file on every poll. **Nothing was lost** and **no configuration change is required**: the affected files stayed in the outbound spool and go out on the next poll.

  Only nodes with no `archiveType` were affected, since ArcMail bundles are already compressed and never carried GZ.

  **If you peer with a system still running a pre-fix ENiGMA½**, be aware the incompatibility is now reversed in that one direction: they cannot decode what we send, though we can decode what they send. Either coordinate the update, or disable compression for that node until they do:

  ```hjson
  nodes: {
      "21:1/100": {
          host: "bbs.example.com"
          gz: false
      }
  }
  ```

  Only an explicit `false` disables it. A failed decompression is also no longer fatal: ENiGMA½ asks for the file again uncompressed (an `NZ` request, per FTS-1029) and skips it rather than stalling if that does not work either.

* **BinkP sessions hung to the five minute timeout against peers using NR mode** ([#724](https://github.com/NuSkooler/enigma-bbs/issues/724)). If a peer asked for non-reliable mode, ENiGMA½ offered each file correctly but then sent its data without the `M_FILE` that [FTS-1026](http://ftsc.org/docs/fts-1026.001) requires after an `M_GET`. A conforming receiver had already closed the file and discarded the bytes without complaint, so both sides waited until the session timed out. **Nothing was lost** — the affected files stayed in the outbound spool and will go out on the next poll. **No configuration change is required.**

  binkd asks for NR mode whenever a sysop has set `-nr` **or** `-nd` on your node, which is why this could appear against one peer and not another regardless of version.

  One behaviour change worth knowing about: ENiGMA½ no longer asks peers to send *to it* in NR mode by default. That request costs a round trip per file, and FTS-1028 is explicit that it "should be used only if absolutely necessary" — binkd likewise only asks when configured to. If you peer over a link that drops often enough that restarting transfers from zero is a real cost, opt back in for that node:

  ```hjson
  nodes: {
      "21:1/100": {
          host: "bbs.example.com"
          requestNR: true
      }
  }
  ```

  Honouring a peer that asks *us* for NR mode is unconditional and needs no configuration, as the spec requires.

* **EchoMail exported to a node with no `archiveType` was silently never delivered** ([#722](https://github.com/NuSkooler/enigma-bbs/issues/722)). A node with no `archiveType` configured exports bare packets instead of ArcMail bundles, and those were written to the outbound spool with a malformed name — the dot before the extension was missing (`43792ae5cut` rather than `43792ae5.cut`). No mailer could match such a file, so the message stayed in the spool indefinitely with no error at any log level. This is fixed; un-archived packets now ship as flow file references like everything else, and **no configuration change is required**. Setting `archiveType` is no longer a workaround for anything, though it is still recommended for bandwidth.

  **Action required if you run a node without `archiveType`:** stranded files are not migrated automatically, because their names carry no destination address. Find them:

  ```bash
  #  the malformed direct-attach names
  find mail/ftn_out -type f -regextype posix-extended \
      -regex '.*/[0-9a-fA-F]{8}(out|cut|iut|hut|dut)' -print

  #  and, if you use fileCase: 'upper', names where the temp extension was never stripped
  find mail/ftn_out -type f -iname '*.pk_*' -print
  ```

  Each one is a complete FTS-0001 packet. The directory it sits in identifies the network and zone, and the destination net/node is in the packet header — normally just the uplink that area exports to, but you can read it directly:

  ```bash
  node -e 'const b = require("fs").readFileSync(process.argv[1]);
           console.log(`dest = ${b.readUInt16LE(22)}/${b.readUInt16LE(2)}`)' \
      mail/ftn_out/outbound/43792ae5cut
  ```

  To deliver one, give it a `.pkt` extension and reference it from that node's flow file, whose name is 4 hex digits of the destination net followed by 4 of its node:

  ```bash
  mv mail/ftn_out/outbound/43792ae5cut mail/ftn_out/outbound/43792ae5.pkt
  echo "^$(pwd)/mail/ftn_out/outbound/43792ae5.pkt" >> mail/ftn_out/outbound/00640000.clo
  ```

  If the messages are old enough not to be worth recovering, deleting the files is safe — they are copies; the originals remain in your message base.

* **Outbound files are now matched case-insensitively.** If you set `fileCase: 'upper'` on a node, the native BinkP mailer previously reported that node as having mail and then queued none of it — dialing every poll cycle and shipping nothing. The mailer now handles both cases, as [FTS-5005.003](http://ftsc.org/docs/fts-5005.003) §2 asks. No action required; anything queued in upper case starts shipping on the next poll. This also applies to an outbound directory inherited from a DOS-era mailer, where upper case names are the norm.

* **Mail to point addresses is now shipped by the native BinkP mailer.** `ftn_bso` has always written point mail to the `NNNNnnnn.pnt` subdirectory the spec requires, but the mailer did not look there, so it was never sent. If you carry points and have been running the built-in mailer, expect a backlog to go out on the next poll — check that the accumulated volume is something you are happy to send before starting up, and delete anything stale from `mail/ftn_out/**/*.pnt/` first if not.

* **Direct-attach netmail packets are renamed when sent.** A `NNNNnnnn.?ut` file in the outbound is now transmitted as a unique `NNNNNNNN.pkt`, per [FTS-5005.003](http://ftsc.org/docs/fts-5005.003) §3.1. Previously it went out under its `.?ut` name and the receiving system's tosser ignored it. This only affects `.?ut` files placed in your outbound by something other than ENiGMA½ — a netmail tracker, another mailer, or by hand. No action required.

* **Multi-network BSO outbound directories are now consistent between `ftn_bso` and the native BinkP mailer** ([#719](https://github.com/NuSkooler/enigma-bbs/issues/719)). The scanner/tosser and the mailer each used their own rule for deciding which FTN network owns the bare `outbound/` directory, and the two disagreed whenever more than one network was configured. Both now use the documented rule: `scannerTossers.ftn_bso.defaultNetwork` when set, otherwise the first network listed in `messageNetworks.ftn.networks`.

  **If you have two or more FTN networks configured and have _not_ set `defaultNetwork`**, the first-listed network's outbound now lands in `mail/ftn_out/outbound/` rather than `mail/ftn_out/<networkName>/`.

  * **Built-in BinkP mailer — no action required.** Mail already queued under the previous layout is still found and sent; once that directory drains you may delete it. A startup log entry appears while this applies.
  * **External mailer (Binkd, Mystic, etc.) — action required.** Either update the mailer's outbound path for that network to `outbound/`, or keep the previous layout by explicitly declaring that there is no default network:

    ```hjson
    scannerTossers: {
      ftn_bso: {
        //  no default network; every network uses its own subdirectory
        defaultNetwork: null
      }
    }
    ```

  Either way, explicitly setting `defaultNetwork` to a network name is recommended for multi-network systems: it pins the layout so that adding or reordering entries in `messageNetworks.ftn.networks` can never relocate a spool directory. See [BSO Import / Export](https://enigma-bbs.github.io/messageareas/bso-import-export/).

* **Network names are now matched case-insensitively when resolving outbound directories.** Systems using a mixed-case key in `messageNetworks.ftn.networks` (e.g. `fsxNet`) on a case-sensitive filesystem could have outbound mail written to a directory the mailer never scanned. No action required.

## 0.4.0-beta to 0.5.0-beta

* No breaking changes or required migrations.

* **DORINFO graphics field changed from `1` to `2`** — ENiGMA½ now writes `2` (ANSI color) in the DORINFO graphics field instead of `1` (IBM high-bit chars). RBBS-mode doors such as TradeWars 2002 require `2` to enable ANSI color; other doors treat any non-zero value as graphics-capable and are unaffected. No configuration change required.

* **Optional: enable OSC 8 hyperlinks in message viewers** — clickable URL support is now available for `%MT` views in `preview` or `read-only` mode. The default menu templates already include `hyperlinks: true` on the appropriate views. If you maintain a custom menu config, add `hyperlinks: true` to any message-body or NFO viewer `%MT` view where you want URL detection:

  ```hjson
  MT1: {
      mode: preview
      hyperlinks: true
  }
  ```

  No effect on terminals that do not support OSC 8 — it degrades silently to plain text.

* **Optional: expose the new `user_status_config` module** — a new module lets users toggle their own availability and visibility. To add it to your menus, wire up a command or menu entry pointing to `@menu:userStatusConfig`. A minimal menu block is required in your menu config:

  ```hjson
  userStatusConfig: {
      desc: User Status
      module: user_status_config
      config: {
          art: {
              menu: user_status_config
          }
          enabledIndicator: "√"
          disabledIndicator: X
          menuInfoFormat10: "{availableIndicator}"
          menuInfoFormat11: "{visibleIndicator}"
      }
      form: {
          0: {
              mci: {
                  TL10: {}
                  TL11: {}
              }
              actionKeys: [
                  { keys: [ "a", "shift + a" ]           action: @method:toggleAvailable }
                  { keys: [ "v", "shift + v" ]           action: @method:toggleVisible }
                  { keys: [ "escape", "q", "shift + q" ] action: @systemMethod:prevMenu }
              ]
          }
      }
  }
  ```

  You will also need to create an art file named `user_status_config` (`.ans`, `.asc`, etc.) containing `TL10` and `TL11` MCI codes for the availability and visibility indicators respectively. The `menuInfoFormat10`/`menuInfoFormat11` format strings support `{availableIndicator}`, `{visibleIndicator}`, `{isAvailable}`, and `{isVisible}` tokens and can be styled with pipe codes in your theme.

* **Recommended:** review any secrets currently stored as plain text in `config.hjson` (`privateKeyPass`, SMTP/IMAP passwords, BinkP `sessionPassword`, FTN `packetPassword`, TIC `password`, `jwtSecret`, door service credentials) and consider moving them to `@file:` or `@environment:` references. This is optional but strongly encouraged — existing plain-text values continue to work unchanged. See [Security](https://enigma-bbs.github.io/configuration/security/#keeping-secrets-out-of-confighjson) for examples.

## 0.3.0-beta to 0.4.0-beta
N/A

## 0.2.0-beta to 0.3.0-beta
ActivityPub data may need purged if you have utlized it. Easiest to just delete your activitypub.db file and start anew.

## 0.1.1-beta to 0.2.0-beta
N/A

## 0.1.0-beta to 0.1.1-beta
N/A

## 0.0.14-beta to 0.1.0-beta
* We are nearing 1.0! Version numbers have changed.

* ⚠️ **FSE editor footer art and menu config have changed.** The full-screen editor's `footerEditor` form (form `2`) previously used two separate `%TL` (Text Label) views — `%TL1` for cursor position and `%TL2` for INS/OVR mode — driven by a `TLTL` form config block. These have been replaced by a single `%SB1` (StatusBarView) with named panels.

  **If you have a custom `MSGEFTR` art file or a customized `createMessageEditor` / `readMessageEditor` menu config:**

  1. **Art file** (`MSGEFTR.ANS`) — Replace any `%TL1` + `%TL2` pair with a single `%SB1`. Position it where you want the combined status indicator to appear (the default theme places it near the right side of the footer line). Remove any `%TL2` entirely.

  2. **Menu config** — In the `createMessageEditor` and `readMessageEditor` (or equivalent) menu entries, replace the old form `2` block:

     ```hjson
     // OLD — remove this:
     2: {
         TLTL: {
             mci: {
                 TL1: { width: 5 }
                 TL2: { width: 4 }
             }
         }
     }
     ```

     with the new panel-mode `%SB1` config:

     ```hjson
     // NEW — use this:
     2: {
         mci: {
             SB1: {
                 width:     9
                 anchor:    left
                 justify:   left
                 separator: " "
                 panels: [
                     {
                         name:    mode
                         width:   3
                         justify: right
                     }
                     {
                         name:    pos
                         width:   5
                         justify: left
                     }
                 ]
             }
         }
     }
     ```

  In all cases, **diff the template against your existing config** before applying changes — your config likely contains other customizations you don't want to lose:

  ```bash
  diff ./misc/menu_templates/message_base.in.hjson ./config/menus/your_board-message_base.hjson
  ```

  Apply only the form `2` changes shown above. See [Configuration Files](https://enigma-bbs.github.io/configuration/config-files/) for details.

* ⚠️ **New FSE keyboard shortcuts and find overlay require menu config updates.** The following changes apply to all FSE menu entries (`messageBaseNewPost`, `messageAreaViewPost`, `messageAreaReplyPost`, and their private-mail equivalents).

  **New art file — `MSGFND`:** A find-prompt footer art file is now required. Reference it in each FSE menu's `config.art` block:
  ```hjson
  config: {
      art: {
          // ... existing art keys ...
          footerFind: MSGFND
      }
  }
  ```
  The art file must contain a single `%ET1` (EditTextView) input field. Create and theme it like your other footer art files.

  **Header form (form `0`) — Escape key handler change:** Replace `@systemMethod:prevMenu` with `@method:headerEscapePressed` in the header form's `actionKeys`. This is required so that `Ctrl-A` ("change subject") can return focus to the body without exiting the FSE:
  ```hjson
  // OLD — remove:
  { keys: [ "escape" ], action: @systemMethod:prevMenu }
  // NEW — replace with:
  { keys: [ "escape" ], action: @method:headerEscapePressed }
  ```

  **Body editor (form `1`) — new action keys:** Add to the `actionKeys` array in the body (`MT1`) form:
  ```hjson
  { keys: [ "ctrl + f" ], action: @method:editModeFind }       // open find prompt
  { keys: [ "ctrl + n" ], action: @method:editModeFindNext }   // find next match
  { keys: [ "ctrl + p" ], action: @method:editModeFindPrev }   // find previous match
  { keys: [ "ctrl + a" ], action: @method:editModeChangeSubject } // edit subject inline
  ```

  **View mode (form `4`) — new action keys:** Add to the view footer `actionKeys` array:
  ```hjson
  { keys: [ "ctrl + f" ], action: @method:viewModeFind }
  { keys: [ "ctrl + n" ], action: @method:viewModeFindNext }
  { keys: [ "ctrl + p" ], action: @method:viewModeFindPrev }
  ```

  **New form `6` — find footer form:** All FSE menu entries need a form `6` definition. The simplest approach is to use the shared reference added to the template:
  ```hjson
  6: @reference:common.fseFindFooterForm
  ```
  You must also add the `fseFindFooterForm` fragment to your menu file's `common:` section. Copy it verbatim from `misc/menu_templates/message_base.in.hjson` (it is an `ET1` input with Enter to submit and Escape to cancel).

  **Editor command menu (form `3`) — upload item:** The ESC command menu (`HM1`) now includes an `"upload"` item allowing users to upload a file as the message body (ANSI art or plain text). Add `"upload"` to the `items` array and the corresponding submit action:
  ```hjson
  HM1: { items: [ "save", "discard", "help", "upload" ] }   // post
  HM1: { items: [ "save", "discard", "quote", "help", "upload" ] }  // reply
  ```
  With matching submit entries:
  ```hjson
  { value: { 1: N }, action: @method:editModeMenuUpload }
  ```
  Where `N` is the zero-based index of `"upload"` in your items list. Upload access defaults to `GM[users]`; override per-menu via `config.uploadAcs`.

  As always, **diff the template against your config** before applying changes:
  ```bash
  diff ./misc/menu_templates/message_base.in.hjson ./config/menus/your_board-message_base.hjson
  ```

* **nodemailer upgraded to v8.** If you have `email.transport` configured with AWS SES, you will need to update your transport config to use the SESv2 SDK — see the [nodemailer SES docs](https://nodemailer.com/transports/ses). All other transports (SMTP, etc.) require no changes.

* **Pause prompt and TickerView enhancements** — new `pause: pageBreak` pagination mode, `pausePrompt`, `pausePosition`, `continuousKey`/`quitKey`, and TickerView (`%TK`) support in pause prompts. Existing `pause: true` configs continue to work unchanged. See [What's New](WHATSNEW-ARCHIVE.md) and [Pause Prompts](https://enigma-bbs.github.io/art/pause-prompts/) for details.

## 0.0.13-beta to 0.0.14-beta
* A new ActivityPub menu template has been created. Upgrades will **not** have this file present so you will need to copy the template to your `config/menus` directory and rename it appropriately (it must match the `include` statement in your main `menu.hjson` file). Example:

```bash
cp ./misc/menu_templates/activitypub.in.hjson ./config/menus/my_board_name-activitypub.hjson`
```

This will expose the default ActivityPub setup. Enabling ActivityPub functionality requires the web server enabled and ActivityPub itself enabled in your `config.hjson`. See [Configuration Files Include Statements](https://enigma-bbs.github.io/configuration/config-files/#includes) for more information on using `include`.

* ⚠ The menu flag `noHistory` has been revamped to work as expected. Some menu entires now need this flag. Look for any "NoResults" entries and remove `menuFlags`. For example, here is the (updated) default `fileBaseListEntriesNoResults` menu:

```hjson
fileBaseListEntriesNoResults: {
    desc: Browsing Files
    art: FBNORES
    config: {
        pause: true
        // no menuFlags here
    }
}
```

See also: [Menu Modules](https://enigma-bbs.github.io/modding/menu-modules/).


* Due to changes to supported algorithms in newer versions of openssl, the default list of supported algorithms for the ssh login server has changed. There are both removed ciphers as well as optional new kex algorithms available now. ***NOTE:*** Changes to supported algorithms are only needed to support keys generated with new versions of openssl, if you already have a ssl key in use you should not have to make any changes to your config.
  * Removed ciphers: 'blowfish-cbc', 'arcfour256', 'arcfour128', and 'cast128-cbc'
  * Added kex: 'curve25519-sha256', 'curve25519-sha256@libssh.org', 'curve25519-sha256', 'curve25519-sha256@libssh.org', 'ecdh-sha2-nistp256', 'ecdh-sha2-nistp384', 'ecdh-sha2-nistp521'

## 0.0.12-beta to 0.0.13-beta
* To enable the new Waiting for Caller (WFC) support, please see [WFC](https://enigma-bbs.github.io/modules/wfc/).
* :exclamation: The SSH server's `ssh2` module has gone through a major upgrade. Existing users will need to comment out two SSH KEX algorithms from their `config.hjson` if present else clients such as NetRunner will not be able to connect over SSH. Comment out `diffie-hellman-group-exchange-sha256` and `diffie-hellman-group-exchange-sha1`
* Gopher configuration change. See [WHATSNEW](WHATSNEW-ARCHIVE.md)
* All features and changes are backwards compatible. There are a few new configuration options in a new `term` section in the configuration. These are all optional, but include the following options in case you use them:

```hjson
{
  term: {
    // checkUtf8Encoding requires the use of cursor
    // position reports, which are not supported on all terminals.
    // Using this with a terminal that does not support cursor
    // position reports results in a 2 second delay during the
    // connect process, but provides better auto configuration of utf-8
    checkUtf8Encoding: true


    // Checking the ANSI home position also requires the use of
    // cursor position reports, which are not supported on all
    /// terminals. Using this with a terminal that does not support
    // cursor position reports results in a 3 second delay during
    // the connect process, but works around positioning problems with
    // non-standard terminals.
    checkAnsiHomePosition: true
  }
}
```

In addition to these, there are also new options for `term.cp437TermList` and `term.utf8TermList`. Under most circumstances these should not need to be changed. If you want to customize these lists, more information is available in `config_default.js`

## 0.0.11-beta to 0.0.12-beta
* Be aware that `master` is now mainline! This means all `git pull`'s will yield the latest version. See [WHATSNEW](WHATSNEW-ARCHIVE.md) for more information.
* **BREAKING CHANGE** There is no longer a `prompt.hjson` file. Prompts are now simply part of the menu set in the `prompts` section. If you have an existing system you will need to add your `prompt.hjson` to your `menu.hjson`'s `includes` section at a minimum. Example:
```hjson
// menu.hjson
{
    includes: [
        my-prompts.hjson // ref your old prompts here
    ]
}
```
* A set of database fixes were made that cause some records to be properly cleaned up when e.g. deleting a file. Existing `file.db` databases will need to be updated **manually**. Note that this applies to users upgrading within 0.0.12-beta as well:
1. **Make a backup of your file.db!**
2. Shut down ENiGMA.
3. From the enigma-bbs directory:
```
sqlite3 db/file.sqlite3 < ./misc/update/tables_update_2020-11-29.sql
```

## 0.0.10-alpha to 0.0.11-beta
* Node.js 12.x LTS is now in use. Follow standard Node.js upgrade procedures (e.g.: `nvm install 12 && nvm use 12`).

## 0.0.9-alpha to 0.0.10-alpha
* Security related files such as private keys and certs are now looked for in `config/security` by default.
* Default archive handler for zip files has switched to InfoZip due to a bug in the latest p7Zip packages causing "volume not found" errors. Ensure you have the InfoZip `zip` and `unzip` commands in ENiGMA's path. You can switch back to 7Zip by overriding `archiveHandler` for `application/zip` in your `config.hjson` under `fileTypes` to `7Zip`.

## 0.0.8-alpha to 0.0.9-alpha
* Development is now against Node.js 10.x LTS. Follow your standard upgrade path to update to Node 10.x before using 0.0.9-alpha!
* The property `justify` found on various views previously had `left` and `right` values swapped (oops!); you will need to adjust any custom `theme.hjson` that use one or the other and swap them as well.
* Possible breaking changes in FSE: The MCI code `%TL13` for error indicator is now `%TL4`. This is part of a cleanup and standardization on "custom ranges". You may need to update your `theme.hjson` and related artwork.
* Removed view width auto-size: Some views still can auto-size their height, but in general you should be explicit in your themes
* More standardization using "custom ranges" and `itemFormat` / `focusItemFormat` semantics. Update your themes!
* In addition to using `itemFormat`, the `onelinerz` module uses `userName` vs `username` (note the case) to match other modules
* `loginServers.webSocket` configuration block has changed to be more consistent with other servers. Example:
```
webSocket: {
    ws: {
        enabled: true
    }
    wss: {
        enabled: true
        port: 1234
    }
    proxied: true	//	X-Forwarded-Proto: https support
}
```
* The module export `registerEvents` has been deprecated. If you have a module that depends on this, use the new more generic `moduleInitialize` export instead.
* The `system.db` `user_event_log` table has been updated to include a unique session ID. Previously this table was not used, but you will need to perform a slight maintenance task before it can be properly used. After updating to `0.0.9-alpha`, please run the following: `sqlite3 db/system.db DROP TABLE user_event_log;`. The new table format will be created and used at startup.
* If you have art configured for message conference or area selection via the `art` configuration value, you will need to include a `show_art` menu reference. Defaulted to `changeMessageConfPreArt` for conferences and `changeMessageAreaPreArt` for areas & included in the example `menu.hjson`.
* Config `defaults` section was theme related and as such, has been renamed to `theme`. `defaults.theme` is now `theme.default`, and `preLoginTheme` is now `theme.preLogin`. See `config.js` if this isn't clear as mud.
* Similar to the last item, `defaults.general.passwordChar` in `theme.hjson` is now just `defaults.passwordChar`.


## 0.0.7-alpha to 0.0.8-alpha
ENiGMA 0.0.8-alpha comes with some structure changes:
* Configuration files are defaulted to `./config`. Related, the `--config` option now points to a configuration **directory**
* `./mods/art` has been moved to `./art/general`
* `./mods` is now reserved for actual user addon modules
* Themes have been moved from `./mods/themes` to `./art/themes`

With the change to the `./mods` directory, `@systemModule` is now implied for `module` declarations in `menu.hjson`. To use a user module in `./mods` you must specify `@userModule`!

With the above changes, you'll need to to at least:
* Move your `~/.config/enigma-bbs/config.hjson` to `./config/config.hjson` or utlize the `--config` option.
* Move your `prompt.hjson` and `menu.hjson` (e.g. `myboardname.hjson`) to `./config`
* Move any non-theme art files, and theme directories to their appropriate locations mentioned above
* Move any module directories such as `message_post_evt` to `./mods/`
* Move any certificates, pub/private keys, etc. from `./misc` to `./config`
* Specify user modules as `@userModule:my_module_name`

## 0.0.6-alpha to 0.0.7-alpha
No issues

## 0.0.5-alpha to 0.0.6-alpha
No issues

## 0.0.4-alpha to 0.0.5-alpha
No issues

## 0.0.1-alpha to 0.0.4-alpha
### Node.js 6.x+ LTS is now **required**
You will need to upgrade Node.js to [6.x+](https://github.com/nodejs/node/blob/master/doc/changelogs/CHANGELOG_V6.md). If using [nvm](https://github.com/creationix/nvm) (you should be!) the process will go something like this:
```bash
nvm install 6
nvm alias default 6
```

### ES6
Newly written code will use ES6 and a lot of code has started the migration process. Of note is the `MenuModule` class. If you have created a mod that inherits from `MenuModule`, you will need to upgrade your class to ES6.

### Manual Database Upgrade
A few upgrades need to be made to your SQLite databases:

```bash
rm db/file.sqltie3 # safe to delete this time as it was not used previously
sqlite3 db/message.sqlite
sqlite> INSERT INTO message_fts(message_fts) VALUES('rebuild');
```

### Archiver Changes
If you have overridden or made additions to archivers in your `config.hjson` you will need to update them. See [Archive Configuration](https://enigma-bbs.github.io/configuration/archivers/) and `core/config.js`

### File Base Configuration
As 0.0.4-alpha contains file bases, you'll want to create a suitable configuration if you wish to use the feature. See [File Base Configuration](https://enigma-bbs.github.io/filebase/).
