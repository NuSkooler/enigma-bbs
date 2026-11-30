#!/usr/bin/env bash
set -euo pipefail

{ # this ensures the entire script is downloaded before execution
#  Settings, all optional, as environment variables:
#
#  ENIGMA_VERSION     What to install: "latest" (the default) for the latest
#                     release, a version such as 0.7.0 for that release (tag
#                     v0.7.0), or a branch name such as "master". Until there
#                     is a release, "latest" installs master, and says so.
#                     If GitHub cannot be asked (rate limited, no network),
#                     the header says so, and the installer stops when an
#                     option that installs ENiGMA½ itself runs: it never
#                     installs master because of a failed lookup. An existing
#                     install on a branch, or on a commit that is not a
#                     release, stays where it is when ENIGMA_VERSION is not
#                     set; set ENIGMA_VERSION=latest to move it to the latest
#                     release.
#  GITHUB_TOKEN       Optional. Sent to api.github.com only, for the release
#                     lookup, to avoid the unauthenticated rate limit.
#  ENIGMA_BRANCH      Older name for a branch to install, such as "master";
#                     used as given when ENIGMA_VERSION is not set.
#  ENIGMA_INSTALL_DIR Where to install (default ~/enigma-bbs).
#  ENIGMA_SOURCE      The git repository to clone. "latest" is looked up on
#                     GitHub only: for a source elsewhere it installs master.
#  ENIGMA_INSTALL_ENIG_TERM, ENIGMA_ENIG_TERM_VERSION: see below.
ENIGMA_VERSION=${ENIGMA_VERSION:-}
ENIGMA_BRANCH=${ENIGMA_BRANCH:-}
ENIGMA_INSTALL_DIR=${ENIGMA_INSTALL_DIR:=$HOME/enigma-bbs}
ENIGMA_SOURCE=${ENIGMA_SOURCE:=https://github.com/NuSkooler/enigma-bbs.git}
#  What is checked out, set by enigma_resolve_version: a tag or a branch
#  (one of them), how the header names it, and why, if "latest" fell back
ENIGMA_CHECKOUT_TAG=""
ENIGMA_CHECKOUT_BRANCH=""
ENIGMA_VERSION_LABEL=""
ENIGMA_VERSION_NOTE=""
#  Set by enigma_resolve_version when what to install could not be worked out.
#  It stops anything that needs the source (enigma_require_resolved), but not
#  the header or the menu, so Quit works while GitHub is out of reach.
ENIGMA_RESOLVE_ERROR=""
#  Set by github_find_latest_tag
GITHUB_LATEST_TAG=""
GITHUB_TOKEN_REJECTED=""
# enig-term, the optional browser terminal: yes/no answers the prompt ahead of
# time (unset asks, or means no when there is no terminal to ask on), and a
# version such as 0.1.0 installs that release instead of the latest
ENIGMA_INSTALL_ENIG_TERM=${ENIGMA_INSTALL_ENIG_TERM:=}
ENIGMA_ENIG_TERM_VERSION=${ENIGMA_ENIG_TERM_VERSION:=}
ENIG_TERM_INSTALLED=""
TIME_FORMAT=$(date "+%Y-%m-%d %H:%M:%S")

# ANSI Codes
readonly RESET="\e[0m"
readonly BOLD="\e[1m"
readonly UNDERLINE="\e[4m"
readonly INVERSE="\e[7m"
readonly FOREGROUND_BLACK="\e[30m"
readonly FOREGROUND_RED="\e[31m"
readonly FOREGROUND_GREEN="\e[32m"
readonly FOREGROUND_YELLOW="\e[33m"
readonly FOREGROUND_BLUE="\e[34m"
readonly FOREGROUND_MAGENTA="\e[35m"
readonly FOREGROUND_CYAN="\e[36m"
readonly FOREGROUND_WHITE="\e[37m"
readonly BACKGROUND_BLACK="\e[40m"
readonly BACKGROUND_RED="\e[41m"
readonly BACKGROUND_GREEN="\e[42m"
readonly BACKGROUND_YELLOW="\e[43m"
readonly BACKGROUND_BLUE="\e[44m"
readonly BACKGROUND_MAGENTA="\e[45m"
readonly BACKGROUND_CYAN="\e[46m"
readonly BACKGROUND_WHITE="\e[47m"
readonly FOREGROUND_STRONG_BLACK="\e[90m"
readonly FOREGROUND_STRONG_RED="\e[91m"
readonly FOREGROUND_STRONG_GREEN="\e[92m"
readonly FOREGROUND_STRONG_YELLOW="\e[93m"
readonly FOREGROUND_STRONG_BLUE="\e[94m"
readonly FOREGROUND_STRONG_MAGENTA="\e[95m"
readonly FOREGROUND_STRONG_CYAN="\e[96m"
readonly FOREGROUND_STRONG_WHITE="\e[97m"
readonly BACKGROUND_STRONG_BLACK="\e[100m"
readonly BACKGROUND_STRONG_RED="\e[101m"
readonly BACKGROUND_STRONG_GREEN="\e[102m"
readonly BACKGROUND_STRONG_YELLOW="\e[103m"
readonly BACKGROUND_STRONG_BLUE="\e[104m"
readonly BACKGROUND_STRONG_MAGENTA="\e[105m"
readonly BACKGROUND_STRONG_CYAN="\e[106m"
readonly BACKGROUND_STRONG_WHITE="\e[107m"

trap 'printf "\n${FOREGROUND_STRONG_RED}Installation failed at line ${LINENO}. Check the output above for details.${RESET}\n" >&2' ERR

enigma_header() {
    clear
    printf "$FOREGROUND_STRONG_WHITE"
    cat << EndOfMessage
                                                                 ______
_____________________   _____  ____________________    __________\\_   /
\\__   ____/\\_ ____   \\ /____/ /   _____ __         \\  /   ______/ // /___jp!
 //   __|___//   |    \\//   |//   |    \\//  |  |    \\//        \\ /___   /_____
/____       _____|      __________       ___|__|      ____|     \\   /  _____  \\
---- \\______\\ -- |______\\ ------ /______/ ---- |______\\ - |______\\ /__/ // ___/
                                                                       /__   _\\
       <*> ENiGMA½ // https://github.com/NuSkooler/enigma-bbs <*>        /__/


ENiGMA½:
  Source     : ${ENIGMA_SOURCE}
  Version    : ${ENIGMA_VERSION_LABEL}
  Destination: ${ENIGMA_INSTALL_DIR}

EndOfMessage
    if [[ -n "${ENIGMA_VERSION_NOTE}" ]]; then
        printf "%b%s%b\n\n" "${FOREGROUND_YELLOW}" "${ENIGMA_VERSION_NOTE}" "${FOREGROUND_STRONG_WHITE}"
    fi
    printf "$RESET"
}

fatal_error() {
    log "ERROR: $*" >&2
    exit 1
}

#  Text to put in a message that log prints through printf %b: backslashes
#  made literal, so git's own words, or a path, print as they are.
enigma_literal() {
    printf '%s' "${1//\\/\\\\}"
}

check_exists() {
    command -v "$1" >/dev/null 2>&1
}

enigma_install_needs_ex() {
    log "Checking for '$1'...${RESET}"
    if check_exists "$1" ; then
        log " Found!"
    else
        fatal_error "ENiGMA½ requires '$1' but it was not found. Please install it and/or make sure it is in your path then restart the installer.\n\n$2"
    fi
}

enigma_install_needs() {
    enigma_install_needs_ex "$1" "Examples:\n  sudo apt install $1 # Debian/Ubuntu\n  sudo yum install $1 # CentOS"
}

log() {
    local LOG_CONTENT=$1

    local COLOUR=""
    case $LOG_CONTENT in
        "ERROR"*)
            COLOUR="${FOREGROUND_STRONG_RED}"
            ;;
        *)
            COLOUR="${FOREGROUND_GREEN}"
            ;;
    esac

    printf "${TIME_FORMAT} %b\n" "${COLOUR}${LOG_CONTENT}${RESET}";
}

#  What fetching the source needs: all that installing ENiGMA½ itself does
enigma_install_check_basics() {
    enigma_install_needs git
    enigma_install_needs curl
}

enigma_install_init() {
    enigma_install_check_basics
    enigma_install_needs_ex make "Examples:\n  sudo apt install build-essential # Debian/Ubuntu\n  sudo yum groupinstall 'Development Tools' # CentOS"
    enigma_install_needs make
    enigma_install_needs gcc
}

#  The GitHub owner/repo of ENIGMA_SOURCE, such as NuSkooler/enigma-bbs.
#  Prints nothing for a source that is not on GitHub.
enigma_github_repo() {
    local SRC="${ENIGMA_SOURCE%/}"
    SRC="${SRC%.git}"
    if [[ "$SRC" =~ ^(https://|http://|ssh://git@|git@)github\.com[:/]([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)$ ]]; then
        printf '%s/%s\n' "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}"
    fi
}

#  Decides what download_enigma_source checks out, from ENIGMA_VERSION (or
#  ENIGMA_BRANCH), once, before the header shows it. "latest" asks GitHub for
#  the latest release (pre-releases and drafts never are). When GitHub answers
#  that there is none, it is master. When GitHub cannot be asked or refuses
#  (rate limited, timeout, no network) that is an error, not master: nothing
#  is known about whether a release exists. An existing install on a branch,
#  with ENIGMA_VERSION unset, stays on that branch without asking GitHub.
enigma_resolve_version() {
    local WANT="${ENIGMA_VERSION}"

    if [[ -z "$WANT" ]]; then
        if [[ -n "${ENIGMA_BRANCH}" ]]; then
            WANT="${ENIGMA_BRANCH}"
        else
            WANT=latest
        fi
    fi

    if [[ "$WANT" == -* ]]; then
        fatal_error "'${WANT}' is not a version or branch name."
    fi

    if [[ -z "${ENIGMA_VERSION}" && -n "${ENIGMA_BRANCH}" ]]; then
        #  the old setting is a branch, taken as given
        ENIGMA_CHECKOUT_BRANCH="$WANT"
        ENIGMA_VERSION_LABEL="${WANT} branch"
    elif [[ "$WANT" == latest ]]; then
        local REPO RC=0 CURRENT="" GIT_RC=0 DIR="${ENIGMA_INSTALL_DIR}"
        #  An existing install that is not on a release is not moved to one
        #  unless that was asked for by setting ENIGMA_VERSION
        if [[ -z "${ENIGMA_VERSION}" && -d "${DIR}/.git" ]]; then
            CURRENT=$(command git -C "$DIR" symbolic-ref -q --short HEAD 2>&1) || GIT_RC=$?
            if [[ "$GIT_RC" -eq 0 ]]; then
                ENIGMA_CHECKOUT_BRANCH="$CURRENT"
                ENIGMA_VERSION_LABEL="${CURRENT} branch (existing install)"
                ENIGMA_VERSION_NOTE="The existing install in ${DIR} is on the '${CURRENT}' branch and stays on it. To move it to the latest release, run again with ENIGMA_VERSION=latest, or give a version such as ENIGMA_VERSION=0.7.0."
                return 0
            elif [[ "$GIT_RC" -ne 1 ]]; then
                #  1 is "not on a branch"; anything else is git failing
                ENIGMA_VERSION_LABEL="unknown (cannot read the existing install)"
                ENIGMA_RESOLVE_ERROR="Could not read the existing install in $(enigma_literal "${DIR}") with git: $(enigma_literal "${CURRENT}")\nIf git says the repository has 'dubious ownership', run: git config --global --add safe.directory \"$(enigma_literal "${DIR}")\"\nThen run the installer again."
                ENIGMA_VERSION_NOTE="Could not read the existing install in ${DIR} with git; the installer stops before it changes anything."
                return 0
            fi
            #  detached: a release (exactly on a vX.Y.Z tag) goes on to the
            #  latest one; anything else is somebody's own commit
            local AT_TAG SHA
            #  any tag on the commit will do, lightweight or annotated
            local ON_RELEASE=""
            while IFS= read -r AT_TAG; do
                if [[ "$AT_TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.+-]*)?$ ]]; then
                    ON_RELEASE=yes
                    break
                fi
            done < <(command git -C "$DIR" tag --points-at HEAD 2>/dev/null || true)
            if [[ -z "$ON_RELEASE" ]]; then
                if ! SHA=$(command git -C "$DIR" rev-parse -q --verify HEAD 2>&1); then
                    ENIGMA_VERSION_LABEL="unknown (cannot read the existing install)"
                    ENIGMA_RESOLVE_ERROR="Could not read the existing install in $(enigma_literal "${DIR}") with git: $(enigma_literal "${SHA}")\nIf git says the repository has 'dubious ownership', run: git config --global --add safe.directory \"$(enigma_literal "${DIR}")\"\nThen run the installer again."
                    ENIGMA_VERSION_NOTE="Could not read the existing install in ${DIR} with git; the installer stops before it changes anything."
                    return 0
                fi
                #  checked out as it is: the commit, not a branch or a tag
                ENIGMA_CHECKOUT_BRANCH="$SHA"
                ENIGMA_VERSION_LABEL="commit ${SHA:0:9} (existing install)"
                ENIGMA_VERSION_NOTE="The existing install in ${DIR} is on commit ${SHA:0:9}, which is not a release, and stays on it. To move it to the latest release, run again with ENIGMA_VERSION=latest, or give a version such as ENIGMA_VERSION=0.7.0."
                return 0
            fi
        fi
        REPO=$(enigma_github_repo)
        if [[ -z "$REPO" ]]; then
            ENIGMA_VERSION_NOTE="The latest release is looked up on GitHub, and ${ENIGMA_SOURCE} is not on GitHub: installing master instead. Set ENIGMA_VERSION to install a version."
            ENIGMA_CHECKOUT_BRANCH=master
            ENIGMA_VERSION_LABEL="master branch"
            return 0
        fi
        github_find_latest_tag "$REPO" || RC=$?
        if [[ "$RC" -eq 0 ]]; then
            ENIGMA_CHECKOUT_TAG="$GITHUB_LATEST_TAG"
            ENIGMA_VERSION_LABEL="${GITHUB_LATEST_TAG#v} (the latest release)"
            if [[ -n "$GITHUB_TOKEN_REJECTED" ]]; then
                ENIGMA_VERSION_NOTE="GITHUB_TOKEN was rejected by GitHub (HTTP 401) and was ignored: the lookup was made without it. Check the token."
            fi
        elif [[ "$RC" -eq 2 ]]; then
            ENIGMA_VERSION_NOTE="No release of ${REPO} has been published yet: installing master instead. Set ENIGMA_VERSION to install a version."
            if [[ -n "$GITHUB_TOKEN_REJECTED" ]]; then
                ENIGMA_VERSION_NOTE="${ENIGMA_VERSION_NOTE} GITHUB_TOKEN was rejected by GitHub (HTTP 401) and was ignored."
            fi
            ENIGMA_CHECKOUT_BRANCH=master
            ENIGMA_VERSION_LABEL="master branch"
        else
            #  not an error yet: nothing here needs the answer until the
            #  source is downloaded
            local WHY="it could not be reached, or it is rate limited"
            if [[ "$RC" -eq 3 ]]; then
                WHY="it rejected GITHUB_TOKEN (HTTP 401), and the lookup without it failed too"
            elif [[ -n "$GITHUB_TOKEN_REJECTED" ]]; then
                WHY="it rejected GITHUB_TOKEN (HTTP 401), and the answer to the lookup without it was not a usable release"
            fi
            ENIGMA_VERSION_LABEL="unknown (the latest release could not be looked up)"
            ENIGMA_VERSION_NOTE="Could not look up the latest release of ${REPO} on GitHub: ${WHY}. Quit, or choose an option that does not install ENiGMA½ itself."
            ENIGMA_RESOLVE_ERROR="Could not look up the latest release of ${REPO} on GitHub (${WHY}), so nothing was installed.\nTry again later, set GITHUB_TOKEN to a valid GitHub token to avoid the rate limit, or choose what to install yourself:\n  ENIGMA_VERSION=X.Y.Z  for a release, or\n  ENIGMA_VERSION=master for the development branch."
        fi
    elif [[ "$WANT" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.+-]*)?$ ]]; then
        ENIGMA_CHECKOUT_TAG="v${WANT#v}"
        ENIGMA_VERSION_LABEL="${WANT#v}"
    elif [[ "$WANT" =~ ^v?[0-9]+(\.[0-9]+)*$ ]]; then
        #  looks like a version, but not X.Y.Z: not a branch name either
        fatal_error "'${WANT}' is not a version ENiGMA½ is released under: give all three parts, such as 0.7.0."
    else
        ENIGMA_CHECKOUT_BRANCH="$WANT"
        ENIGMA_VERSION_LABEL="${WANT} branch"
    fi
}

#  Stops, with the reason, if enigma_resolve_version could not work out what
#  to install. Called where something is about to need the source.
enigma_require_resolved() {
    if [[ -n "${ENIGMA_RESOLVE_ERROR}" ]]; then
        fatal_error "${ENIGMA_RESOLVE_ERROR}"
    fi
}

download_enigma_source() {
    enigma_require_resolved
    local INSTALL_DIR
    INSTALL_DIR=${ENIGMA_INSTALL_DIR}

    if [[ -d "$INSTALL_DIR/.git" ]]; then
        log "ENiGMA½ is already installed in $INSTALL_DIR, trying to update using git..."
        #  --force: a tag moved upstream would otherwise fail the whole fetch
        command git -C "$INSTALL_DIR" fetch --tags --force 2> /dev/null ||
            fatal_error "Failed to update ENiGMA½, run 'git fetch --tags --force' in $INSTALL_DIR yourself."
    else
        log "Downloading ENiGMA½ from git to '$INSTALL_DIR'"
        mkdir -p "$INSTALL_DIR"
        command git clone "${ENIGMA_SOURCE}" "$INSTALL_DIR" ||
            fatal_error "Failed to clone ENiGMA½ repo. Please report this!"
    fi

    if [[ -n "${ENIGMA_VERSION_NOTE}" ]]; then
        log "${ENIGMA_VERSION_NOTE}"
    fi

    #  Before anything reads the tree (the Node version comes from its
    #  package.json), so it is the version being installed that is read
    if [[ -n "${ENIGMA_CHECKOUT_TAG}" ]]; then
        local TAG="${ENIGMA_CHECKOUT_TAG}"
        if ! command git -C "$INSTALL_DIR" rev-parse -q --verify "refs/tags/${TAG}^{commit}" > /dev/null; then
            local REPO HINT="'git tag -l' there lists the versions."
            REPO=$(enigma_github_repo)
            if [[ -n "$REPO" ]]; then
                HINT="The versions are listed at https://github.com/${REPO}/releases"
            fi
            fatal_error "ENiGMA½ ${TAG#v} was not found: there is no tag '${TAG}' in $INSTALL_DIR after fetching from git. ${HINT}"
        fi

        log "Checking out ENiGMA½ ${TAG}"
        #  a tag leaves HEAD detached, which is expected: upgrading later is
        #  'git fetch --tags && git checkout <new tag>'
        command git -C "$INSTALL_DIR" -c advice.detachedHead=false checkout "refs/tags/${TAG}" ||
            fatal_error "Failed to check out '${TAG}' in $INSTALL_DIR."
    else
        local BRANCH="${ENIGMA_CHECKOUT_BRANCH}"
        log "Checking out ENiGMA½ '${BRANCH}'"
        command git -C "$INSTALL_DIR" checkout "${BRANCH}" ||
            fatal_error "Failed to check out '${BRANCH}' in $INSTALL_DIR."

        #  An existing install's branch is where it was left: bring it up to
        #  what was just fetched. Not for a commit, nor a branch with no
        #  upstream.
        if command git -C "$INSTALL_DIR" symbolic-ref -q HEAD > /dev/null &&
            command git -C "$INSTALL_DIR" rev-parse -q --verify '@{upstream}' > /dev/null 2>&1; then
            command git -C "$INSTALL_DIR" merge --ff-only -q '@{upstream}' ||
                fatal_error "Could not bring '${BRANCH}' in $INSTALL_DIR up to date: it has commits or changes of its own (see 'git status' there)."
        fi
    fi
}

is_arch_arm() {
    local ARCH
    ARCH=$(uname -m)
    if [[ $ARCH == "arm"* ]]; then
        true
    else
        false
    fi
}

install_mise_en_place() {
    if ! check_exists "mise"; then
        log "Installing mise..."
        curl -fsSL https://mise.jdx.dev/install.sh | sh
        if ! grep -q 'mise activate bash' "${HOME}/.bashrc"; then
            echo 'eval "$(~/.local/bin/mise activate bash)"' >> "${HOME}/.bashrc"
        fi
    fi

    eval "$("$HOME/.local/bin/mise" activate bash)"
    export PATH="$HOME/.local/share/mise/shims:$PATH"
}

#  The Node.js major version to install: the minimum in the checked out
#  tree's package.json ("engines": { "node": ">=22" } gives 22), so the
#  installer installs what the code being installed requires. Prints nothing
#  if it cannot be read.
enigma_node_major() {
    sed -n '/"engines"/,/}/s/.*"node"[[:space:]]*:[[:space:]]*"[^0-9]*\([0-9][0-9]*\).*/\1/p' \
        "${ENIGMA_INSTALL_DIR}/package.json" 2>/dev/null | head -n 1 || true
}

setup_runtime_versions() {
    local NODE_MAJOR
    NODE_MAJOR=$(enigma_node_major)
    if [[ -n "$NODE_MAJOR" ]]; then
        log "Node.js ${NODE_MAJOR} is the minimum in ${ENIGMA_INSTALL_DIR}/package.json"
    else
        NODE_MAJOR=22
        log "Could not read the Node.js version from ${ENIGMA_INSTALL_DIR}/package.json; using ${NODE_MAJOR}"
    fi

    log "Setting up Node ${NODE_MAJOR} and Python 3.11 via mise..."
    mise install "node@${NODE_MAJOR}"
    mise use -g "node@${NODE_MAJOR}"

    mise install python@3.11
    mise use -g python@3.11

    local PYBIN
    PYBIN="$(mise which python)"
    export npm_config_python="$PYBIN"
    export NODE_GYP_FORCE_PYTHON="$PYBIN"

    log "Runtime ready. Node: $(node -v), Python: $("$PYBIN" -V)"
}

install_tools() {
    local PYBIN
    PYBIN="$(mise which python 2>/dev/null || command -v python3)"
    "$PYBIN" -m pip install --user setuptools toml-cli || true
}

install_node_packages() {
    log "Installing required Node packages..."
    printf "Note that on some systems such as RPi, this can take a VERY long time. Be patient!\n"

    cd "${ENIGMA_INSTALL_DIR}"

    export HUSKY=0

    local -a extra_args=()
    if is_arch_arm; then
        extra_args+=(--build-from-source)
    fi

    rm -rf node_modules

    if [[ -f package-lock.json ]]; then
        npm ci "${extra_args[@]}"
    else
        npm install "${extra_args[@]}"
    fi

    log "npm package installation complete"
}

copy_template_files() {
    log "Copying Template Files to ${ENIGMA_INSTALL_DIR}/misc/gophermap"
    if [[ ! -f "$ENIGMA_INSTALL_DIR/gopher/gophermap" ]]; then
        cp "$ENIGMA_INSTALL_DIR/misc/gophermap" "$ENIGMA_INSTALL_DIR/gopher/gophermap"
    fi
}

download_v86_bios() {
    local BIOS_DIR="${ENIGMA_INSTALL_DIR}/misc/v86_bios"
    local V86_BIOS_BASE="https://github.com/copy/v86/raw/master/bios"

    log "Downloading v86 BIOS files to ${BIOS_DIR}..."
    mkdir -p "${BIOS_DIR}"

    for BIOS_FILE in seabios.bin vgabios.bin; do
        if [[ -f "${BIOS_DIR}/${BIOS_FILE}" ]]; then
            log "  ${BIOS_FILE} already present, skipping."
        else
            log "  Downloading ${BIOS_FILE}..."
            curl -fL "${V86_BIOS_BASE}/${BIOS_FILE}" -o "${BIOS_DIR}/${BIOS_FILE}" ||
                fatal_error "Failed to download ${BIOS_FILE} from ${V86_BIOS_BASE}"
        fi
    done

    log "v86 BIOS files ready."
}

# enig-term, the browser terminal ENiGMA½ serves at /_enig/ws-term/. Optional,
# and asked about before anything is installed, so a long npm build does not
# sit waiting on the answer.
ask_enig_term() {
    local ANSWER="${ENIGMA_INSTALL_ENIG_TERM}"

    if [[ -z "$ANSWER" ]]; then
        printf "Install the enig-term web terminal? [y/N] "
        # piped from curl, stdin is this script: ask the terminal, as the menu
        # does. With none (cron, CI), the answer is the default.
        if ! read -r ANSWER 2>/dev/null < /dev/tty; then
            ANSWER=""
            printf "\n"
            log "No terminal to ask on; not installing enig-term (set ENIGMA_INSTALL_ENIG_TERM=yes to)."
        fi
    fi

    case "$ANSWER" in
        [yY]|[yY][eE][sS]) ENIGMA_INSTALL_ENIG_TERM=yes ;;
        *) ENIGMA_INSTALL_ENIG_TERM=no ;;
    esac
}

fetch_url() {
    local URL=$1
    local OUT=$2

    if check_exists curl; then
        curl -fsSL --connect-timeout 15 "$URL" -o "$OUT"
    else
        wget -q --connect-timeout=15 --tries=3 "$URL" -O "$OUT"
    fi
}

#  GETs a GitHub API URL into OUT and prints the HTTP status: 000 when there
#  was no answer at all (no network, timeout). Bounded in time. GITHUB_TOKEN,
#  if set, goes to GitHub's API and nowhere else.
github_api_get() {
    local URL=$1
    local OUT=$2
    local STATUS=""
    local TOKEN="${GITHUB_TOKEN:-}"

    if check_exists curl; then
        local -a AUTH=()
        if [[ -n "$TOKEN" ]]; then
            AUTH=(-H "Authorization: Bearer ${TOKEN}")
        fi
        STATUS=$(curl -sSL --connect-timeout 15 --max-time 30 "${AUTH[@]+"${AUTH[@]}"}" \
            -o "$OUT" -w '%{http_code}' "$URL" 2>/dev/null) || true
    else
        local -a AUTH=()
        if [[ -n "$TOKEN" ]]; then
            AUTH=(--header "Authorization: Bearer ${TOKEN}")
        fi
        STATUS=$(wget -nv -S --timeout=15 --tries=2 "${AUTH[@]+"${AUTH[@]}"}" "$URL" -O "$OUT" 2>&1 |
            sed -n 's/^[[:space:]]*HTTP\/[0-9.]*[[:space:]]*\([0-9][0-9][0-9]\).*/\1/p' | tail -n 1) || true
    fi

    [[ "$STATUS" =~ ^[0-9]{3}$ ]] || STATUS=000
    printf '%s\n' "$STATUS"
}

#  Finds the tag of the latest release of a GitHub repo (owner/repo), as tagged
#  (v0.7.0), into GITHUB_LATEST_TAG. Returns 0 for a tag; 2 when GitHub
#  answered that the repo has no release; 1 when that could not be found out
#  (no answer, rate limited, any other error, or an answer that is not a
#  tag); 3 when GitHub rejected GITHUB_TOKEN (401) and the lookup without it
#  failed too. When the token was rejected but the lookup without it worked,
#  it returns that result and sets GITHUB_TOKEN_REJECTED. Sets globals, so it
#  is called directly, not in a command substitution.
github_find_latest_tag() {
    local REPO=$1
    local JSON TAG STATUS
    GITHUB_LATEST_TAG=""
    GITHUB_TOKEN_REJECTED=""

    JSON=$(mktemp "${TMPDIR:-/tmp}/enigma-release.XXXXXX") || return 1
    STATUS=$(github_api_get "https://api.github.com/repos/${REPO}/releases/latest" "$JSON")
    if [[ "$STATUS" == 401 && -n "${GITHUB_TOKEN:-}" ]]; then
        #  a bad token is worse than none: try again without it
        GITHUB_TOKEN_REJECTED=yes
        STATUS=$(GITHUB_TOKEN="" github_api_get "https://api.github.com/repos/${REPO}/releases/latest" "$JSON")
        case "$STATUS" in
            200|404) ;;
            *) rm -f "$JSON"; return 3 ;;
        esac
    fi
    case "$STATUS" in
        200) ;;
        404) rm -f "$JSON"; return 2 ;;
        *) rm -f "$JSON"; return 1 ;;
    esac
    TAG=$(sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$JSON" | head -n 1)
    rm -f "$JSON"

    # it is checked out and names paths: take nothing but a tag name
    [[ "$TAG" =~ ^[0-9A-Za-z][0-9A-Za-z._+-]*$ ]] || return 1
    GITHUB_LATEST_TAG="$TAG"
}

#  The tag, printed; same results as github_find_latest_tag
github_latest_tag() {
    github_find_latest_tag "$1" || return $?
    printf '%s\n' "$GITHUB_LATEST_TAG"
}

enig_term_sha256() {
    if check_exists sha256sum; then
        sha256sum "$1" | cut -d ' ' -f 1
    elif check_exists shasum; then
        shasum -a 256 "$1" | cut -d ' ' -f 1
    else
        return 1
    fi
}

# Downloads into WORK_DIR and installs into ${ENIGMA_INSTALL_DIR}/ws-term.
# Returns non-zero if any step fails; nothing is copied into place until the
# download has passed its checksum.
enig_term_download_and_install() {
    local WORK_DIR=$1
    local REPO="NuSkooler/enig-term"
    local VERSION="${ENIGMA_ENIG_TERM_VERSION#v}"
    local DEST="${ENIGMA_INSTALL_DIR}/ws-term"

    if ! check_exists curl && ! check_exists wget; then
        log "ERROR: enig-term needs curl or wget to download it."
        return 1
    fi
    if ! check_exists tar; then
        log "ERROR: enig-term needs tar to unpack it."
        return 1
    fi
    if ! check_exists sha256sum && ! check_exists shasum; then
        log "ERROR: enig-term needs sha256sum (or shasum) to check the download."
        return 1
    fi

    if [[ -z "$VERSION" ]]; then
        log "Finding the latest enig-term release..."
        VERSION=$(github_latest_tag "$REPO") || {
            log "ERROR: Could not read the latest enig-term version from GitHub."
            return 1
        }
        VERSION="${VERSION#v}"
    fi

    # it names a path below, so take nothing but a version number
    if [[ ! "$VERSION" =~ ^[0-9A-Za-z][0-9A-Za-z.+-]*$ ]]; then
        log "ERROR: '${VERSION}' is not an enig-term version."
        return 1
    fi

    local NAME="enig-term-${VERSION}"
    local BASE="https://github.com/${REPO}/releases/download/v${VERSION}"

    log "Downloading enig-term ${VERSION}..."
    fetch_url "${BASE}/${NAME}.tar.gz" "${WORK_DIR}/${NAME}.tar.gz" || return 1
    fetch_url "${BASE}/SHA256SUMS" "${WORK_DIR}/SHA256SUMS" || return 1

    local EXPECTED ACTUAL
    EXPECTED=$(awk -v f="${NAME}.tar.gz" '$2 == f || $2 == "*" f { print $1; exit }' "${WORK_DIR}/SHA256SUMS")
    ACTUAL=$(enig_term_sha256 "${WORK_DIR}/${NAME}.tar.gz") || return 1
    if [[ -z "$EXPECTED" ]]; then
        log "ERROR: SHA256SUMS has no entry for ${NAME}.tar.gz."
        return 1
    fi
    if [[ "$EXPECTED" != "$ACTUAL" ]]; then
        log "ERROR: ${NAME}.tar.gz failed its checksum (expected ${EXPECTED}, got ${ACTUAL})."
        return 1
    fi
    log "  Checksum OK."

    mkdir -p "${WORK_DIR}/unpack"
    tar -xzf "${WORK_DIR}/${NAME}.tar.gz" -C "${WORK_DIR}/unpack" || return 1
    if [[ ! -f "${WORK_DIR}/unpack/${NAME}/index.html" ]]; then
        log "ERROR: ${NAME}.tar.gz does not hold ${NAME}/index.html."
        return 1
    fi

    # a config.json in ws-term overrides the one ENiGMA½ generates: never
    # bring one in from a release, nor replace one the operator put there
    rm -f "${WORK_DIR}/unpack/${NAME}/config.json"

    mkdir -p "$DEST" || return 1
    cp -R "${WORK_DIR}/unpack/${NAME}/." "$DEST/" || return 1

    log "enig-term ${VERSION} installed in ${DEST}"
}

install_enig_term() {
    [[ "${ENIGMA_INSTALL_ENIG_TERM}" == "yes" ]] || return 0

    local WORK_DIR
    WORK_DIR=$(mktemp -d "${TMPDIR:-/tmp}/enig-term.XXXXXX") || {
        log "ERROR: Could not create a temporary directory; enig-term was not installed."
        return 0
    }

    if enig_term_download_and_install "$WORK_DIR"; then
        ENIG_TERM_INSTALLED=yes
    else
        printf "%benig-term was not installed. The rest of the installation is unaffected; see\n  %s\nto install it by hand.%b\n" \
            "${FOREGROUND_STRONG_RED}" "https://enigma-bbs.github.io/servers/loginservers/enig-term/" "${RESET}"
    fi

    rm -rf "$WORK_DIR"
}

enigma_footer() {
    log "ENiGMA½ installation complete!"
    printf "${FOREGROUND_YELLOW}"
    cat << EndOfMessage

ADDITIONAL ACTIONS ARE REQUIRED!
--------------------------------

1 - If you did not have Node.js and/or mise installed previous to this please open a new shell/terminal now!
  (!) Not doing so will prevent 'node' or 'python' commands from functioning.
  (!) To activate mise in your current shell without opening a new terminal:
      eval "\$(~/.local/bin/mise activate bash)"

2 - If this is the first time you've installed ENiGMA½, you now need to generate a minimal configuration:

  cd ${ENIGMA_INSTALL_DIR}
  ./oputil.js config new

3 - Additionally, a minimum of the following support binaires are recommended:
  7zip: Archive support
    Debian/Ubuntu : apt-get install p7zip
    CentOS        : yum install p7zip

  Lha: Archive support
    Debian/Ubuntu : apt-get install lhasa

  Arj: Archive support
    Debian/Ubuntu : apt-get install arj

  zip/unzip: ZIP support, the most common upload format
    Debian/Ubuntu : apt-get install zip unzip
    CentOS        : yum install zip unzip

  unrar: RAR support. It must be RARLAB's unrar: unrar-free lists RARs in a
  layout ENiGMA cannot read, so every RAR looks empty
    Debian        : enable non-free, then apt-get install unrar
    Ubuntu        : enable multiverse, then apt-get install unrar
    CentOS        : yum install unrar (RPM Fusion nonfree)

  unarc: Reads ARC/PAK, ZOO, ACE, SQZ, UC2, .Z, xz, Zstandard, CAB, C64 and
  Amiga DMS files, and can stand in for unlzx and atr (LZX and ATR)
    Any           : cargo install --locked unarc-cli
                    (needs Rust 1.95 or later: https://rustup.rs, or with mise:
                     mise use -g rust, then the cargo command above. It
                     installs to ~/.cargo/bin, which must be in ENiGMA's PATH)

  sz/rz: Various X/Y/Z modem support
    Debian/Ubuntu : apt-get install lrzsz
    CentOS        : yum install lrzsz

  See docs for more information including other useful binaries!

4 - Start ENiGMA½ BBS!

    ./autoexec.sh

5 - Enable Automated Startup on Boot (optional)

    Create a file in /etc/systemd/system/bbs.service with the following contents:
        [Unit]
        Description=Enigma½ BBS

        [Install]
        WantedBy=multi-user.target

        [Service]
        ExecStart=/home/<YOUR_USERNAME>/enigma-bbs/autoexec.sh
        Type=simple
        User=<YOUR_USERNAME>
        Group=<YOUR_USERNAME>
        WorkingDirectory=/home/<YOUR_USERNAME>/enigma-bbs/
        Restart=on-failure

    Run 'sudo systemctl enable bbs.service'

EndOfMessage

    if [[ -n "${ENIG_TERM_INSTALLED}" ]]; then
        cat << EndOfMessage
6 - enig-term web terminal

    enig-term is installed in:
        ${ENIGMA_INSTALL_DIR}/ws-term

    It needs the web server (contentServers.web) enabled, and a secure
    WebSocket (wss://) that browsers can reach. Behind a TLS proxy, set the
    public endpoint in config.hjson:

        contentServers: {
            web: {
                wsTerm: {
                    endpoint: "wss://your-hostname.here:44512"
                }
            }
        }

    Then browse to https://your-hostname.here/_enig/ws-term/

EndOfMessage
    fi
    printf "${RESET}"
}

post_install() {
    MISE_SHIM_PATH_COMMAND='export PATH="$HOME/.local/share/mise/shims:$PATH"'
    if grep -Fxq "$MISE_SHIM_PATH_COMMAND" ~/.bashrc
    then
        log "Mise Shims found in your ~/.bashrc"
    else
        printf '%s\n' "$MISE_SHIM_PATH_COMMAND" >> ~/.bashrc
        log "Installed Mise Shims into your ~/.bashrc"
    fi
}

install_dependencies() {
    enigma_require_resolved
    log "Installing Dependencies..."

    enigma_install_init
    download_enigma_source
    install_mise_en_place
    setup_runtime_versions
    install_tools
    install_node_packages
    post_install
}

install_bbs() {
    enigma_require_resolved
    enigma_install_check_basics
    ask_enig_term
    log "Installing ENiGMA½..."

    download_enigma_source
    copy_template_files
    download_v86_bios
    install_enig_term
}

install_everything() {
    enigma_require_resolved
    ask_enig_term
    log "Installing Everything..."
    #  install_dependencies downloads the source
    install_dependencies
    copy_template_files
    download_v86_bios
    install_enig_term
}

menu() {
    local title="Installation Options"
    local prompt="Select>"
    local options=(
        "Install Dependencies"
        "Install ENiGMA½"
        "Install Everything"
    )

    echo "$title"
    PS3="$prompt "
    select opt in "${options[@]}" "Quit"; do
        case "$REPLY" in
        1) enigma_install_init; install_dependencies; break;;
        2) install_bbs; break;;
        3) enigma_install_init; install_everything; break;;
        $((${#options[@]}+1))) printf "Goodbye!"; exit 0;;
        *) printf "${FOREGROUND_STRONG_RED}Invalid option.${RESET}\n";continue;;
        esac
    done < /dev/tty

    unset PS3
}

main() {
    enigma_resolve_version
    enigma_header
    menu
    enigma_footer
}

main "$@"

} # this ensures the entire script is downloaded before execution
