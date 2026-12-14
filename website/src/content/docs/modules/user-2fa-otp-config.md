---
title: 2FA/OTP Config
description: "The screen where users opt in to and configure two-factor authentication."
sidebar:
    order: 43
---
## The 2FA/OTP Config Module
The `user_2fa_otp_config` module provides opt-in, configuration, and viewing of Two-Factor Authentication via One-Time-Password (2FA/OTP) settings. In order to allow users access to 2FA/OTP, the system must be properly configured. See [Security](../configuration/security.md) for more information.

:::note
By default, the 2FA/OTP configuration menu may only be accessed by users connected securely (ACS `SC`). It is highly recommended to leave this default as accessing these settings over a plain-text connection could expose private secrets!
:::

### Choosing an OTP type
* `googleAuth`: works with every authenticator app. Use it unless you have a reason not to.
* `rfc6238_TOTP` (time-based) and `rfc4266_HOTP` (counter-based) use SHA-256. Some apps, Google Authenticator among them, ignore the algorithm in the QR code and always use SHA-1, so their codes will never be accepted. Use an app that supports SHA-256 (for example Aegis, 2FAS or FreeOTP), or the `googleAuth` type.

For these two types the QR code and the secret shown to type into an app are the board's secret written in base32, which is what apps expect. The secret stored for the account is not changed by this.

The in-BBS screen draws the QR code with text characters. If it would be taller than the caller's terminal, the screen shows the secret to type in instead (for HOTP with the counter to start from), since a code with its top scrolled away cannot be scanned. A long board name makes the code taller.

## Configuration

### Config Block
Available `config` block entries:
* `infoText`: Overrides default informational text string(s). See **Info Text** below.
* `statusText:` Overrides default status text string(s). See **Status Text** below.

Example:
```hjson
config: {
    infoText: {
        googleAuth: Google Authenticator available on mobile phones, etc.
    }
    statusText: {
        saveError: Doh! Failed to save :(
    }
}
```

#### Info Text (infoText)
Overrides default informational text relative to current selections. Available keys:
* `disabled`: Displayed when OTP switched to enabled.
* `enabled`: Displayed when OTP switched to disabled.
* `rfc6238_TOTP`: Describes TOTP.
* `rfc4266_HOTP`: Describes HOTP.
* `googleAuth`: Describes Google Authenticator OTP.

#### Status Text (statusText)
Overrides default status text for various conditions. Available keys:
* `otpNotEnabled`
* `noBackupCodes`
* `saveDisabled`
* `saveEmailSent`
* `saveError`
* `qrNotAvail`
* `qrTooTall`: Shown above the secret when the QR code would not fit on the caller's terminal.
* `emailRequired`

## Theming
The following MCI codes are available:
* MCI 1: (ie: `TM1`): Toggle 2FA/OTP enabled/disabled.
* MCI 2: (ie: `SM2`): 2FA/OTP type selection.
* MCI 3: (ie: `TM3`): Submit/cancel toggle.
* MCI 10...99: Custom entries with the following format members available:
    * `{infoText}`: **Info Text** for current selection.

### Web and Email Templates
A template system is also available to customize registration emails and the landing page.

#### Emails
Multipart MIME emails are send built using template files pointed to by `users.twoFactorAuth.otp.registerEmailText` and `users.toFactorAuth.otp.registerEmailHtml` supporting the following variables:
* `%BOARDNAME%`: BBS name.
* `%USERNAME%`: Username receiving email.
* `%TOKEN%`: Temporary registration token generally used in URL.
* `%REGISTER_URL%`: Full registration URL.

#### Landing Page
The landing page template is pointed to by `users.twoFactorAuth.otp.registerPageTemplate` and supports the following variables:
* `%BOARDNAME%`: BBS name.
* `%USERNAME%`: Username receiving email.
* `%TOKEN%`: Temporary registration token generally used in URL.
* `%OTP_TYPE%`: OTP type such as `googleAuth`.
* `%POST_URL%`: URL to POST form to.
* `%QR_IMG_DATA%`: QR code in URL image data format. Not always available depending on OTP type and will be set to blank in these cases.
* `%SECRET_BASE32%`: Secret for manual entry into an authenticator app, in base32. Show this one to the user. For `googleAuth` it is the same as `%SECRET%`.
* `%SECRET%`: The secret as the board stores and checks it. Keep it in the form's hidden `secret` field, which is posted back to confirm the registration. For `rfc6238_TOTP` and `rfc4266_HOTP` it is not what an app takes: show `%SECRET_BASE32%` instead.
