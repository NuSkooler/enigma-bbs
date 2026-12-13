/* jslint node: true */
'use strict';

//
//  Common user properties used throughout the system.
//
//  This IS NOT a full list. For example, custom modules
//  can utilize their own properties as well!
//
//  The "pref__" prefix (double underscore) is RESERVED for user preferences:
//  choices between alternatives the operator offers, written only by
//  @systemMethod:setUserPreference and the user_pref_select module (see
//  user_preference.js) and routed on with PV[pref__<name>,<value>]. Never
//  give a property below that prefix (a test enforces this). A mod storing
//  its own data uses a prefix of its own or its mod database
//  (getModDatabasePath()), not pref__.
//
module.exports = {
    PassPbkdf2Salt: 'pw_pbkdf2_salt',
    PassPbkdf2Dk: 'pw_pbkdf2_dk',
    PassHashParams: 'pw_hash_params', //  JSON object: { iterations, digest, keyLen, saltLen }; absent = legacy SHA-1/1000

    AccountStatus: 'account_status', //  See User.AccountStatus enum

    RealName: 'real_name',
    Sex: 'sex',
    Birthdate: 'birthdate',
    Location: 'location',
    Affiliations: 'affiliation',
    EmailAddress: 'email_address',
    WebAddress: 'web_address',
    TermHeight: 'term_height',
    TermWidth: 'term_width',
    ThemeId: 'theme_id',
    AccountCreated: 'account_created',
    LastLoginTs: 'last_login_timestamp',
    PrevLoginTs: 'previous_login_timestamp',
    LoginCount: 'login_count',
    UserComment: 'user_comment', //  NYI
    AutoSignature: 'auto_signature',

    DownloadQueue: 'dl_queue', // see download_queue.js

    FailedLoginAttempts: 'failed_login_attempts',
    AccountLockedTs: 'account_locked_timestamp',
    AccountLockedPrevStatus: 'account_locked_prev_status', //  previous account status before lock out

    EmailPwResetToken: 'email_password_reset_token',
    EmailPwResetTokenTs: 'email_password_reset_token_ts',

    FileAreaTag: 'file_area_tag',
    FileBaseFilters: 'file_base_filters',
    FileBaseFilterActiveUuid: 'file_base_filter_active_uuid',
    FileBaseLastViewedId: 'user_file_base_last_viewed',
    FileDlTotalCount: 'dl_total_count',
    FileUlTotalCount: 'ul_total_count',
    FileDlTotalBytes: 'dl_total_bytes',
    FileUlTotalBytes: 'ul_total_bytes',
    FileUlDlRatio: 'ul_dl_ratio', //  ~~((ulCount / dlCount) * 100); integer, e.g. 100 = 1:1, 200 = 2:1

    MessageConfTag: 'message_conf_tag',
    MessageAreaTag: 'message_area_tag',
    MessagePostCount: 'post_count',
    MessagePostAreaTags: 'post_area_tags', //  JSON array of areaTags the user has posted in
    MessagePostAreaCount: 'post_area_count', //  length of the above; achievements can only match a number
    MailSentCount: 'mail_sent_count',
    NodeMsgSentCount: 'node_msg_sent_count',

    DoorRunTotalCount: 'door_run_total_count',
    DoorRunTotalMinutes: 'door_run_total_minutes',

    //  ActivityPub activity counters (used for AP achievements)
    ApPostCount: 'ap_post_count',
    ApBoostCount: 'ap_boost_count',
    ApLikeCount: 'ap_like_count',
    ApDeleteCount: 'ap_delete_count',
    ApFollowCount: 'ap_follow_count',

    AchievementTotalCount: 'achievement_total_count',
    AchievementTotalPoints: 'achievement_total_points',

    AccountDaysOld: 'account_days_old',

    LoginStreakDays: 'login_streak_days',
    LoginStreakLastDate: 'login_streak_last_date', //  stored as "YYYY-MM-DD"; not numeric, won't trigger achievement checks

    MinutesOnlineTotalCount: 'minutes_online_total_count',

    //
    //  Daily time budget; see core/user_time.js. |TimeUsedTodayDate| is
    //  stored as "YYYY-MM-DD" -- non-numeric, in the same spirit as
    //  LoginStreakLastDate above, so it can never look like a stat.
    //
    TimeUsedTodayMinutes: 'time_used_today_minutes',
    TimeUsedTodayDate: 'time_used_today_date',
    TimeMinutesPerDay: 'time_minutes_per_day', //  per-user allowance override; absent = fall through to users.timeLimits

    NewPrivateMailCount: 'new_private_mail_count', //  non-persistent
    NewAddressedToMessageCount: 'new_addr_to_msg_count', //  non-persistent
    NewMessageCountCurrentArea: 'new_msg_count_cur_area', //  non-persistent
    NewMessageCountCurrentConf: 'new_msg_count_cur_conf', //  non-persistent
    NewMessageCountNewScan: 'new_msg_count_new_scan', //  non-persistent
    MessageCountCurrentArea: 'msg_count_cur_area', //  non-persistent
    SSHPubKey: 'ssh_public_key', //  OpenSSH format (ssh-keygen, etc.)
    AuthFactor1Types: 'auth_factor1_types', //  List of User.AuthFactor1Types value(s)
    AuthFactor2OTP: 'auth_factor2_otp', //  If present, OTP type for 2FA. See OTPTypes
    AuthFactor2OTPSecret: 'auth_factor2_otp_secret', //  Secret used in conjunction with OTP 2FA
    AuthFactor2OTPBackupCodes: 'auth_factor2_otp_backup', //  JSON array of backup codes
    AuthFactor2OTPLastStep: 'auth_factor2_otp_last_step', //  last TOTP time step accepted (RFC 6238 5.2)
    AuthFactor2OTPCounter: 'auth_factor2_otp_counter', //  next HOTP counter expected (RFC 4226 7.2)

    PublicActivityPubSigningKey: 'public_key_activitypub_sign_rsa_pem', // RSA public key for ActivityPub signing
    PrivateActivityPubSigningKey: 'private_key_activitypub_sign_rsa_pem', // RSA private key (corresponding to PublicActivityPubSigningKey)

    AvatarImageUrl: 'user_avatar_image',

    ActivityPubSettings: 'activitypub_settings', //   JSON object (above); see ActivityPubSettings in activitypub/settings.js
    ActivityPubActorId: 'activitypub_actor_id', //  Actor ID representing this users

    //  Newscan user configuration
    //  NOTE: Use newscan_area_tags / newscan_min_timestamp to avoid conflict with
    //  the community mod that uses NewScanMessageAreaTags (comma-separated string)
    NewScanAreaTags: 'newscan_area_tags', //  JSON array of areaTag strings; empty/absent = scan all
    NewScanMinTimestamp: 'newscan_min_timestamp', //  ISO timestamp floor; effective last-read = MAX(per-area pointer, id@floor)
};

//
//  Properties that hold account secrets: password-derived material, 2FA
//  secrets, one-time tokens and private keys. They must never reach a log or
//  any other serialized form of a user; User.toJSON() and the logger's
//  hideSensitive() both leave them out (see user.js and logger.js).
//
//  Not enumerable, so code walking the property names above (top_x.js, the
//  pref__ test) does not see it.
//
Object.defineProperty(module.exports, 'SecretProperties', {
    value: Object.freeze([
        module.exports.PassPbkdf2Salt,
        module.exports.PassPbkdf2Dk,
        module.exports.AuthFactor2OTPSecret,
        module.exports.AuthFactor2OTPBackupCodes,
        module.exports.EmailPwResetToken,
        module.exports.PrivateActivityPubSigningKey,
    ]),
    enumerable: false,
});
