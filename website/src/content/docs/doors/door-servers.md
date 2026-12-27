---
title: Door Servers
description: "Connect to hosted door services: BBSLink and DoorParty."
sidebar:
    order: 6
---
## The bbs_link Module
Native support for [BBSLink](http://www.bbslink.net/) doors is provided via the `bbs_link` module.

Configuration for a BBSLink door is straight forward. Take a look at the following example for launching Tradewars 2002:

```hjson
doorTradeWars2002BBSLink: {
	desc: Playing TW 2002 (BBSLink)
	module: bbs_link
	config: {
		sysCode: XXXXXXXX
		authCode: XXXXXXXX
		schemeCode: XXXXXXXX
		door: tw
	}
}

```

Fill in your credentials in `sysCode`, `authCode`, and `schemeCode` and that's it!

:::tip
Avoid storing credentials in plain text. Use `@file:` or `@environment:` instead:
```hjson
authCode: "@file:/run/secrets/bbslink_auth"
```
See [Configuration Files — Secret Files](../configuration/config-files.md#secret-files) for details.
:::

## The door_party Module
The module `door_party` provides native support for [DoorParty!](http://www.throwbackbbs.com/) Configuration is quite easy:

```hjson
doorParty: {
    desc: Using DoorParty!
    module: door_party
    config: {
        username: XXXXXXXX
        password: XXXXXXXX
        bbsTag: XX
    }
}
```

Fill in `username`, `password`, and `bbsTag` with credentials provided to you and you should be in business!

:::tip
Avoid storing credentials in plain text. Use `@file:` or `@environment:` instead:
```hjson
password: "@file:/run/secrets/doorparty_pass"
```
See [Configuration Files — Secret Files](../configuration/config-files.md#secret-files) for details.
:::

### Each user's DoorParty password
DoorParty keeps an account for each of your users, named `[bbsTag]username`. The account's password is the rlogin "client-user-name" the board sends, and DoorParty creates the account with whatever it receives on the user's first visit. From then on it must be the same value every time, or the user gets "Invalid password".

By default `door_party` sends the user's own name as that password. Boards already using the module need to change nothing. To send something else, set `userPassword`:

```hjson
doorParty: {
    desc: Using DoorParty!
    module: door_party
    config: {
        username: XXXXXXXX
        password: XXXXXXXX
        bbsTag: XX
        userPassword: "@file:/run/secrets/doorparty_user_pass"
    }
}
```

The same value is sent for every user. Set it when:
* You are moving to ENiGMA½ from another BBS whose DoorParty accounts were created with a different password. Use the value your old setup sent, or existing users get "Invalid password".
* You are starting with DoorParty and would rather the password were not the user name.

:::caution
Changing `userPassword` (or setting it for the first time) on a board whose users already have DoorParty accounts locks those users out: their accounts keep the old password. Pick the value before your users first play. A lost or changed value can only be put right by the DoorParty administrator.

If `userPassword` is an `@file:` or `@environment:` spec that can't be read, `door_party` refuses to connect rather than sending the spec's text as the password.
:::
