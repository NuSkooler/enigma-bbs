---
title: SSH Public Key Config
description: "The screen where users add, replace or remove the SSH public key for their account."
sidebar:
    order: 45
---
## The SSH Public Key Config Module
The `user_ssh_key_config` module lets a user store, replace or remove the single OpenSSH public key that the [SSH login server](../servers/loginservers/ssh.md#ssh-public-key-authentication) accepts for their account. The screen shows the key on file, if any, with its algorithm, SHA-256 fingerprint and comment.

:::note
By default the screen may only be reached by users connected securely (ACS `SC`). Callers on a plain-text connection see the `userSSHKeyConfigSecConnRequired` menu (art `SSHKEYSEC`) instead, since a key sent in the clear could be replaced on the way. Leave this default in place.
:::

A sysop can also set or clear a user's key from the command line with `oputil.js user import-ssh-key USERNAME KEYFILE` and `oputil.js user remove-ssh-key USERNAME`. See [oputil](../admin/oputil.md#user).

## Configuration
The stock menus wire the screen to the `SSH` command in `mainMenu`:

```hjson
{
    value: { command: "SSH" }
    action: [
        {
            //  Allow SSH key management only from secure transports
            acs: SC
            action: @menu:userSSHKeyConfig
        }
        {
            action: @menu:userSSHKeyConfigSecConnRequired
        }
    ]
}
```

The menu entry itself:

```hjson
userSSHKeyConfig: {
    desc: SSH Public Keys
    module: user_ssh_key_config
    art: SSHKEYCFG
    config: {
        acs: SC
    }
    form: {
        0: {
            mci: {
                MT1: {
                    argName: infoText
                    focus: false
                }
                ET2: {
                    argName: publicKey
                    focus: true
                }
                HM3: {
                    argName: submit
                    items: [
                        "save/update key"
                        "remove key"
                        "cancel"
                    ]
                    submit: true
                }
                TL4: {
                    argName: statusText
                    focus: false
                }
            }
            submit: {
                *: [
                    {
                        value: { submit: 0 }
                        action: @method:saveKey
                    }
                    {
                        value: { submit: 1 }
                        action: @method:removeKey
                    }
                    {
                        value: { submit: 2 }
                        action: @systemMethod:prevMenu
                    }
                ]
            }
            actionKeys: @reference:common.escToPrev
        }
    }
}
```

The `acs: SC` gate goes in the `config` block: `config.acs` is what the module checks when the menu is entered. An `acs` set on the menu entry itself is not consulted.

### Menu Methods
* `@method:saveKey`: Saves the key typed into MCI 2 (`publicKey`). It takes an OpenSSH public key (the stock art asks for it on one line), such as `ssh-ed25519 AAAA... comment`. A key that cannot be parsed is not saved, and the status line says so.
* `@method:removeKey`: Removes the key on file. The user can then log in with their password only.

In the stock menu, `submit` value `0` (**save/update key**) maps to `saveKey`, `1` (**remove key**) to `removeKey`, and `2` (**cancel**) to `@systemMethod:prevMenu`.

## Theming
The following MCI codes are available:
* MCI 1 (ie: `MT1`): Key status box. Shows the instructions and the current key's algorithm, SHA-256 fingerprint and comment, or that no key is on file. It is read-only: use `mode: preview` and `acceptsFocus: false`.
* MCI 2 (ie: `ET2`): Key entry (`argName: publicKey`). Give it a `maxLength` long enough for a full key line.
* MCI 3 (ie: `HM3`): Actions menu (`argName: submit`): save/update key, remove key and cancel. Use a horizontal menu: a toggle menu (`TM3`) keeps only two items, so the third action would be lost.
* MCI 4 (ie: `TL4`): Status line for the result of the last action.

MCI 2 and MCI 3 are required.

The `luciano_blocktronics` theme sets them up as follows:

```hjson
userSSHKeyConfig: {
    config: {
        cls: true
    }
    mci: {
        MT1: {
            width: 70
            height: 4
            mode: preview
            acceptsFocus: false
        }
        ET2: {
            width: 70
            maxLength: 600
        }
        HM3: {
            focusTextStyle: upper
            styleSGR1: |08
        }
        TL4: {
            width: 70
        }
    }
}
```

### Theming Notes
* The status box needs about 4 rows: two lines of instructions, the current key line and the comment line. Leave that many lines free in the `SSHKEYCFG` art.
* The current key line, with its `SHA256:` fingerprint, is wider than 70 columns for most keys and wraps. In a 4 row box that can push the comment line off the bottom. Give the box more rows or columns if your art allows.
