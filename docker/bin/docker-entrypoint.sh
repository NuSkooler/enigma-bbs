#!/usr/bin/env bash
set -e

# Set some vars
PRE_POPULATED_VOLUMES=("config" "mods" "art") # These are folders which contain runtime needed files, and need to be represented in the host
BBS_ROOT_DIR=/enigma-bbs # Install location
BBS_STAGING_PATH=/enigma-bbs-pre # Staging location for pre populated volumes (PRE_POPULATED_VOLUMES)
CONFIG_NAME=config.hjson # This is the default name, this script is intended for easy get-go - make changes as needed
STOCK_DIRS=("art" "config" "mods" "www") # Mounted folders the image has stock files for, in $BBS_STAGING_PATH (#1221)

# A directory that exists but is empty: a mount made for the first time.
is_empty_dir() {
    [[ -d $1 && -z "$(ls -A "$1" 2>/dev/null)" ]]
}

# Stock files the image has that a mounted folder lacks (#1221). A mount hides
# the image's own copy, so after a pull the new release's art, theme files,
# mods and templates are not seen. Nothing here ever replaces or deletes a
# file: an existing file may be the sysop's own edit.
#
#   ENIGMA_STOCK_FILES=report        (default) log how many are missing
#   ENIGMA_STOCK_FILES=copy-missing  copy in the missing ones, and log each
#   ENIGMA_STOCK_FILES=off           do neither
#
# A failure here is reported and startup goes on.
check_stock_files() {
    local mode="${ENIGMA_STOCK_FILES:-report}"
    case "$mode" in
        off) return 0 ;;
        report|copy-missing) ;;
        *)
            printf "WARN: ENIGMA_STOCK_FILES=%s is not report, copy-missing or off; using report\n" "$mode"
            mode=report
            ;;
    esac

    local dir rel src dst count example
    for dir in "${STOCK_DIRS[@]}"; do
        if [[ ! -d $BBS_STAGING_PATH/$dir || ! -d $BBS_ROOT_DIR/$dir ]]; then
            continue
        fi
        count=0
        example=
        while IFS= read -r -d '' rel; do
            rel=${rel#./}
            src=$BBS_STAGING_PATH/$dir/$rel
            dst=$BBS_ROOT_DIR/$dir/$rel
            if [[ -e $dst || -L $dst ]]; then
                continue
            fi
            if [[ $mode == copy-missing ]]; then
                if mkdir -p "$(dirname "$dst")" && cp --preserve=mode,timestamps "$src" "$dst"; then
                    printf "INFO: copied in stock file %s/%s\n" "$dir" "$rel"
                else
                    printf "WARN: could not copy stock file %s/%s\n" "$dir" "$rel"
                fi
            else
                count=$((count + 1))
                if [[ -z $example ]]; then
                    example=$dir/$rel
                fi
            fi
        done < <(cd "$BBS_STAGING_PATH/$dir" && find . \( -type f -o -type l \) -print0)
        if [[ $count -gt 0 ]]; then
            printf "INFO: %s lacks %d stock file(s) that this image has, e.g. %s. Nothing was changed.\n" "$BBS_ROOT_DIR/$dir" "$count" "$example"
            printf "INFO: compare with %s, or set ENIGMA_STOCK_FILES=copy-missing to copy in only the missing ones (existing files are never touched); ENIGMA_STOCK_FILES=off silences this.\n" "$BBS_STAGING_PATH/$dir"
        fi
    done
    return 0
}

# www may be mounted for custom web content (#1221). It also holds templates
# the web server reads (password reset, 2FA registration, the WebFinger
# profile page), so a new, empty mount is given the stock files; one with
# anything in it is left alone.
#
# Copies here keep mode and timestamps but not ownership (no cp -p): a mount
# that refuses chown, such as root_squash NFS or CIFS, would fail the copy
# after it had worked.
if is_empty_dir "$BBS_ROOT_DIR/www"; then
    if cp -r --preserve=mode,timestamps "$BBS_STAGING_PATH/www/." "$BBS_ROOT_DIR/www/"; then
        printf "INFO: %s was empty; copied the stock web files into it\n" "$BBS_ROOT_DIR/www"
    else
        printf "WARN: could not copy the stock web files into %s\n" "$BBS_ROOT_DIR/www"
    fi
fi

# The file base stores files under fileBase.areaStoragePrefix, by default
# $BBS_ROOT_DIR/file_base/ (and that is what `config new` writes), but the
# volume is $BBS_ROOT_DIR/filebase (#1217). Without this, uploads went to the
# container's own layer and were lost when it was recreated. Only when nothing
# is there: a board that mounted file_base itself keeps its mount.
if [[ ! -e $BBS_ROOT_DIR/file_base && ! -L $BBS_ROOT_DIR/file_base ]]; then
    ln -s filebase "$BBS_ROOT_DIR/file_base" \
        || printf "WARN: could not link %s to the filebase volume: mount the volume there too, or set fileBase.areaStoragePrefix to %s/filebase/\n" "$BBS_ROOT_DIR/file_base" "$BBS_ROOT_DIR"
fi

# The same for mail (#1227): every default FTN/BSO path (ftn_out, ftn_in,
# ftn_secin, reject, ftn_tic_transit) and inbound email's is under
# $BBS_ROOT_DIR/mail/, but the volume is /mail, so queued and untossed mail
# was lost when the container was recreated. Only when nothing is there: a
# board that mounted $BBS_ROOT_DIR/mail itself keeps its mount, and paths
# that already point at /mail/... are not affected.
if [[ -d /mail && ! -e $BBS_ROOT_DIR/mail && ! -L $BBS_ROOT_DIR/mail ]]; then
    ln -s /mail "$BBS_ROOT_DIR/mail" \
        || printf "WARN: could not link %s to the /mail volume: mount the volume there too, or point the mail paths in your config at /mail/\n" "$BBS_ROOT_DIR/mail"
fi

# Setup happens when there is no existing config file
if [[ ! -f $BBS_ROOT_DIR/config/$CONFIG_NAME ]]; then
    for VOLUME in "${PRE_POPULATED_VOLUMES[@]}"
    do
        if [ -n "$(find "$BBS_ROOT_DIR/$VOLUME" -maxdepth 0 -type d -empty 2>/dev/null)" ]; then
            cp -r --preserve=mode,timestamps "$BBS_STAGING_PATH/$VOLUME"/* "$BBS_ROOT_DIR/$VOLUME/"
        else
            printf "WARN: skipped $BBS_ROOT_DIR/$VOLUME: Volume not empty or not a new setup; Files required to run ENiGMA 1/2 may be missing.\n Possible bad state\n"
            printf "INFO: You have mounted folders with existing data - but no existing config json.\n\nPossible solutions:\n1. Make sure all volumes are set correctly specifically config volume... \n2. Check your configuration name if non-default\n\n\n" 
        fi
    done
    ./oputil.js config new
fi
if [[ ! -f $BBS_ROOT_DIR/config/$CONFIG_NAME ]]; then # Make sure once more, otherwise pm2-runtime will loop if missing the config
  printf "ERROR: Missing configuration - ENiGMA 1/2 will not work. please run config\n"
  
  exit 1
else
   # pm2-runtime stops ENiGMA 1/2 with SIGINT, then SIGKILLs it after
   # PM2_KILL_TIMEOUT ms. PM2's default, 1600, can cut an orderly shutdown
   # short (Amiga doors syncing their images, the 15 s safety timer); 20000
   # covers it. pm2-runtime has no --kill-timeout option (it ignores the flag),
   # so the variable is the way in. Set your own with -e PM2_KILL_TIMEOUT=...,
   # and keep `docker stop -t` / compose stop_grace_period longer than it.
   export PM2_KILL_TIMEOUT="${PM2_KILL_TIMEOUT:-20000}"
   check_stock_files || true
   exec pm2-runtime main.js
fi
