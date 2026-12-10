# Releasing ENiGMA½

The maintainer's runbook for cutting a release. What a version number promises, and which changes need a minor rather than a patch release, is in [Versioning & Releases](https://enigma-bbs.github.io/contributing/versioning/).

A pushed tag `vX.Y.Z` (or `vX.Y.Z-rc.N`) runs [`.github/workflows/release.yml`](.github/workflows/release.yml), which checks the tag against `package.json`, runs lint and the tests, and creates a **draft** GitHub release with the source archives, `SHA256SUMS`, build provenance and notes taken from `WHATSNEW.md`. The archives are not public until the draft is published by hand. Docker is separate: the same tag also runs [`.github/workflows/docker.yml`](.github/workflows/docker.yml), which publishes the image **immediately**, with no draft.

## 1. Release pull request

On a branch from `master`:

1. Set the version (updates `package.json` and `package-lock.json`, makes no commit or tag):
   ```sh
   npm version X.Y.Z --no-git-tag-version
   ```
2. In `WHATSNEW.md`, rename `## Unreleased` to `## X.Y.Z (YYYY-MM-DD)` and delete its italic blurb. In `UPGRADE.md`, rename `## Unreleased` to `## A.B.C to X.Y.Z (YYYY-MM-DD)`, A.B.C being the previous release, and delete its blurb. Leave new, empty `## Unreleased` sections above them, with their blurbs, for the next release. When `WHATSNEW.md` gets long, move the oldest release sections, unchanged, to the top of `WHATSNEW-ARCHIVE.md` (below its intro) and update the version range in both files' intro lines and in the archive page's description and blurb in `website/scripts/build-release-notes.mjs`.
3. If any change upgrades a database, the `UPGRADE.md` section has to say so ("the `message` table is rebuilt", "an index is added to `db/activitypub.sqlite3`"): the release notes then open with a warning to back up.
4. Before merging, try it: **Actions > Release > Run workflow** on the branch is a dry run. It runs the build job, and you can download the archives and `notes.md` from the run's artifact, but it never creates a release. It fails, as a tag would, if `WHATSNEW.md` has no section for the version.

Merge it.

## 2. Tag

On the merge commit:

```sh
git fetch origin
git checkout <sha>                # the release PR's merge commit (origin/master, if nothing merged since)
git tag -s vX.Y.Z -m "ENiGMA½ X.Y.Z"
git push origin vX.Y.Z
```

**Pushing the tag publishes the Docker images at once**: `:X.Y.Z` and `:X.Y`, and `:latest` too for a plain release that is the highest version so far (a release candidate gets only `:X.Y.Z-rc.N`). Only the GitHub release is held as a draft. Everything that must be checked first, such as `master` CI being green, happens before the push.

**Before pushing the tag, let the Docker run for the merge on `master` finish** (Actions > Docker). Both runs build for about 11 minutes, and whichever finishes last owns `:latest`. Before the first release tag exists, the `master` run sets `:latest` too, so a `master` run that finishes after the release run would leave `:latest` on a `master` build. The same goes for pushing two release tags at once.

The tag must equal `v` + the `package.json` version, or the workflow fails. A release candidate is `vX.Y.Z-rc.N` with `X.Y.Z-rc.N` in `package.json`; its notes come from a `## X.Y.Z-rc.N` section if there is one, else `## X.Y.Z`, and it is marked as a pre-release.

## 3. Watch the workflows

**Actions > Docker** for the tag builds and publishes the images. It runs alongside Release and is not held by it.

**Actions > Release** for the tag: `build`, then `attest`, then `publish`. If `build` fails, fix it on `master` with a pull request, delete the tag (`git push --delete origin vX.Y.Z`, `git tag -d vX.Y.Z`) and tag the new merge commit. If a draft was already created for the tag, delete it first: `publish` will not replace it.

## 4. Verify the draft

From the draft release (`gh release download vX.Y.Z`; if your `gh` can't see drafts, download the assets from the release page):

- `sha256sum -c SHA256SUMS`
- `gh attestation verify enigma-bbs-X.Y.Z.tar.gz --repo NuSkooler/enigma-bbs --signer-workflow NuSkooler/enigma-bbs/.github/workflows/release.yml --source-ref refs/tags/vX.Y.Z`, and the same for the `.zip`. The last two options make sure the attestation came from the release workflow run for this tag, not a dry run.
- The archive holds what a board needs and nothing it does not (`tar -tzf`). What is left out is `export-ignore` in `.gitattributes`.
- A fresh install of the release: `ENIGMA_VERSION=X.Y.Z` with `misc/install.sh`.
- An upgrade from the previous release: check out the previous tag, start it with a copy of a real board's `config/` and `db/`, then check out `vX.Y.Z`, `npm ci`, and start again. Watch the log for database upgrades.
- Docker: `docker pull enigmabbs/enigma-bbs:X.Y.Z` and start it. The image is already public by now, so a problem found here means a follow-up patch release, not a pulled draft.
- Read the notes as rendered: links, the upgrade notes link, and the database warning if there should be one.

## 5. Publish

Edit the draft and publish it. For a patch to an older line (a backport, below), untick **Set as the latest release** if a higher version is out.

## Retro scene pack

Each release also carries a ZIP for BBS file areas, in the tradition of the scene: an 8.3 name, a `FILE_ID.DIZ`, an NFO, a ZIP comment, a DOS manual and the source in an inner ZIP with scripts to unpack it. The build job makes it with [`.github/scripts/retro-pack.js`](.github/scripts/retro-pack.js) from the tagged commit and the files in `retro-release/`, and it is listed in `SHA256SUMS`, attested and attached to the draft like the other archives (`gh attestation verify ENIG0700.ZIP ...` as above).

**Name:** `ENIG` + two-digit minor + two-digit patch, major 0 implied: `ENIG0700.ZIP` for 0.7.0, `ENIG0712.ZIP` for 0.7.12. A release candidate is `E0700RC1.ZIP` (0.7.0-rc.1). The build fails for 1.0 and later, a minor or patch over 99, or an rc over 9: the scheme needs revisiting then. A dry run of a version the scheme has no name for skips the pack with a warning; a tag push fails.

**Contents**, in this order (many BBSes take an upload's description from the first entry that matches, so `FILE_ID.ANS` goes before `FILE_ID.DIZ`; ENiGMA½ prefers `FILE_ID.ANS` whatever the order):

| Entry | From `retro-release/` | |
| --- | --- | --- |
| `FILE_ID.ANS` | `FILE_ID.ANS` | optional (none today); ANSI description with SAUCE, copied as it is |
| `FILE_ID.DIZ` | `FILE_ID.DIZ` | required template; at most 45 columns (no line limit), plain CP437 (no escape codes) |
| `ENIGMA.NFO` | `ENIGMA.NFO` | required template; at most 80 columns |
| `ENIGMA.DOC` | `ENIGMA.DOC` | required; the Quick Start Manual, copied byte for byte |
| `XIBALBA.ANS` | `XIBALBA.ANS` | optional; the board ad, with SAUCE, copied as it is |
| `EXTRACT.SH` | `EXTRACT.SH` | required template; ASCII, LF line ends, mode 755 in the pack |
| `EXTRACT.BAT` | `EXTRACT.BAT` | required template; ASCII, CR LF line ends |
| `ENIGMA.ZIP` | | stored (not compressed again); the source tree, what `git archive` makes of the commit (export-ignore respected) without `retro-release/`, under `enigma-bbs-X.Y.Z/` as in the standard archives, executable bits kept |
| ZIP comment | `ZIPCMT.TXT` | required template; at most 22 lines of 79 columns |

Nothing else in `retro-release/` goes in (`ENIGMA.WPD`, the manual's WordPerfect source, stays out). Every entry, in the pack and in `ENIGMA.ZIP`, has a DOS timestamp of the release: the commit's committer date in UTC, or `SOURCE_DATE_EPOCH` if set. The same commit always builds the same bytes on the same Node.js; another Node.js (zlib) build may compress some entries differently, with the same contents and dates.

**Placeholders:** a stand-in in `retro-release/` says PLACEHOLDER (today only `FILE_ID.DIZ`). A tag push will not build a pack while any file in it still says PLACEHOLDER (the builder's `--release`); a dry run and a local build only warn. Save the real ones as CP437, the way ANSI and ASCII art editors do. In the templates (`FILE_ID.DIZ`, `ENIGMA.NFO`, `ZIPCMT.TXT` and the EXTRACT scripts):

- `@VERSION@` or `@VER@` (`0.7.0`), `@DATE@` or `@RD@` (`2026-12-01`, the release date in UTC as YYYY-MM-DD), `@NODE@` (`22+`, from `engines` in `package.json`) and `@PACK@` (`ENIG0700.ZIP`) are filled in. Any other `@NAME@` (capitals between two `@`) is an error. The limits are checked after they are filled in, so leave room: a release candidate's version is `0.7.0-rc.1`. A token followed by two or more spaces is a column: the text after the spaces keeps its place (a longer value takes spaces, always leaving one; a shorter one adds them), so a DIZ's right border stays put. With one space or none it is plain text.
- Line ends become CR LF (LF in `EXTRACT.SH`), spaces at the ends of lines and blank lines at the end are dropped, and a SAUCE record an editor added is dropped. Tabs and other control characters are errors.
- An error names the file and line.

The `.ANS` files are never changed: no tokens, SAUCE kept.

**The EXTRACT scripts** are real files, not placeholders. `sh EXTRACT.SH [DIR]` (POSIX sh) and `EXTRACT.BAT [DIR]` (cmd) unpack `ENIGMA.ZIP`, found next to the script, into `DIR` (default: the current directory), refuse if `DIR/enigma-bbs-X.Y.Z` already exists, run nothing else (no `npm`), and print the next steps. `EXTRACT.SH` uses `unzip`, else `bsdtar`; `EXTRACT.BAT` uses Windows' `tar.exe` (Windows 10 1803 and later), else PowerShell's `Expand-Archive`. They take the same tokens and are checked like the other templates, with these differences: ASCII only, lines up to 100 columns, and the builder sets the line ends whatever git stored (LF for `EXTRACT.SH`, which would not run with CR LF; CR LF for `EXTRACT.BAT`). Tabs are errors here too: indent with spaces.

**Building one locally**, to check new art:

```sh
node .github/scripts/retro-pack.js --out /tmp/pack                    # HEAD and retro-release/
node .github/scripts/retro-pack.js --out /tmp/pack --version 0.7.0    # preview from a non-release package.json
unzip -l /tmp/pack/ENIG0700.ZIP && unzip -z /tmp/pack/ENIG0700.ZIP
unzip -p /tmp/pack/ENIG0700.ZIP ENIGMA.NFO | iconv -f CP437 -t UTF-8
mkdir /tmp/try && cd /tmp/try && unzip -q /tmp/pack/ENIG0700.ZIP && sh EXTRACT.SH
```

`--ref` picks the commit (default `HEAD`; the source tree comes from it, the templates from `--src`, default `retro-release/` in `--repo`). `--version` is only for previews; the workflow never passes it.

## Patch releases and backports

A patch release is normally cut from `master` like any other. When `master` already holds changes meant for the next minor release, release the fix from a `release/X.Y` branch instead:

```sh
git checkout -b release/X.Y vX.Y.Z            # the last tag of that line, if the branch does not exist yet
git cherry-pick -x <commit>                   # the fix, already merged on master
npm version X.Y.W --no-git-tag-version        # the next patch; WHATSNEW / UPGRADE as in step 1
```

Push `release/X.Y`, open the release pull request against it, merge, and tag the merge commit on `release/X.Y` as in step 2. The fix stays recorded on `master` too: its `WHATSNEW.md` entry moves under the patch version there as well.
