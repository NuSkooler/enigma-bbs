/* jslint node: true */
'use strict';

class EnigError extends Error {
    constructor(message, code, reason, reasonCode) {
        super(message);

        this.name = this.constructor.name;
        this.message = message;
        this.code = code;
        this.reason = reason;
        this.reasonCode = reasonCode;

        if (this.reason) {
            this.message += `: ${this.reason}`;
        }

        if (typeof Error.captureStackTrace === 'function') {
            Error.captureStackTrace(this, this.constructor);
        } else {
            this.stack = new Error(message).stack;
        }
    }
}

exports.EnigError = EnigError;

exports.Errors = {
    General: (reason, reasonCode) =>
        new EnigError('An error occurred', -33000, reason, reasonCode),
    MenuStack: (reason, reasonCode) =>
        new EnigError('Menu stack error', -33001, reason, reasonCode),
    DoesNotExist: (reason, reasonCode) =>
        new EnigError('Object does not exist', -33002, reason, reasonCode),
    AccessDenied: (reason, reasonCode) =>
        new EnigError('Access denied', -32003, reason, reasonCode),
    Invalid: (reason, reasonCode) => new EnigError('Invalid', -32004, reason, reasonCode),
    ExternalProcess: (reason, reasonCode) =>
        new EnigError('External process error', -32005, reason, reasonCode),
    MissingConfig: (reason, reasonCode) =>
        new EnigError('Missing configuration', -32006, reason, reasonCode),
    UnexpectedState: (reason, reasonCode) =>
        new EnigError('Unexpected state', -32007, reason, reasonCode),
    MissingParam: (reason, reasonCode) =>
        new EnigError('Missing parameter(s)', -32008, reason, reasonCode),
    MissingMci: (reason, reasonCode) =>
        new EnigError('Missing required MCI code(s)', -32009, reason, reasonCode),
    BadLogin: (reason, reasonCode) =>
        new EnigError('Bad login attempt', -32010, reason, reasonCode),
    UserInterrupt: (reason, reasonCode) =>
        new EnigError('User interrupted', -32011, reason, reasonCode),
    NothingToDo: (reason, reasonCode) =>
        new EnigError('Nothing to do', -32012, reason, reasonCode),
    HttpError: (reason, reasonCode) =>
        new EnigError('HTTP error', -32013, reason, reasonCode),
    Timeout: (reason, reasonCode) => new EnigError('Timeout', -32014, reason, reasonCode),
    MissingProperty: (reason, reasonCode) =>
        new EnigError('Missing property', -32014, reason, reasonCode),
    Expired: (reason, reasonCode) => new EnigError('Expired', -32015, reason, reasonCode),
    BadFormData: (reason, reasonCode) =>
        new EnigError('Bad or missing form data', -32016, reason, reasonCode),
    Duplicate: (reason, reasonCode) =>
        new EnigError('Duplicate', -32017, reason, reasonCode),
    ValidationFailed: (reason, reasonCode) =>
        new EnigError('Validation failed', -32018, reason, reasonCode),
    //  a file scanner rejected the file; see core/file_scanner.js. The error
    //  also carries |verdict|.
    FileRejected: (reason, reasonCode) =>
        new EnigError('File rejected', -32019, reason, reasonCode),
    //  too much already waiting (password checks, see core/login_limiter.js);
    //  says nothing about who asked: try again later
    Busy: (reason, reasonCode) => new EnigError('Busy', -32020, reason, reasonCode),
};

exports.ErrorCodes = {
    General: -33000,
    MenuStack: -33001,
    DoesNotExist: -33002,
    AccessDenied: -32003,
    Invalid: -32004,
    ExternalProcess: -32005,
    MissingConfig: -32006,
    UnexpectedState: -32007,
    MissingParam: -32008,
    MissingMci: -32009,
    BadLogin: -32010,
    UserInterrupt: -32011,
    NothingToDo: -32012,
    HttpError: -32013,
    Timeout: -32014,
    MissingProperty: -32014,
    Expired: -32015,
    BadFormData: -32016,
    Duplicate: -32017,
    ValidationFailed: -32018,
    FileRejected: -32019,
    Busy: -32020,
};

exports.ErrorReasons = {
    AlreadyThere: 'ALREADYTHERE',
    InvalidNextMenu: 'BADNEXT',
    NoPreviousMenu: 'NOPREV',
    NoConditionMatch: 'NOCONDMATCH',
    ClientEnded: 'CLIENTENDED', //  the session is over; see MenuStack.goto()
    NotEnabled: 'NOTENABLED',
    AlreadyLoggedIn: 'ALREADYLOGGEDIN',
    TooMany: 'TOOMANY',
    Disabled: 'DISABLED',
    Inactive: 'INACTIVE',
    Locked: 'LOCKED',
    NotAllowed: 'NOTALLOWED',
    Invalid2FA: 'INVALID2FA',

    ValueTooShort: 'VALUE_TOO_SHORT',
    ValueTooLong: 'VALUE_TOO_LONG',
    ValueInvalid: 'VALUE_INVALID',

    NotAvailable: 'NOT_AVAILABLE',
    DoesNotExist: 'EEXIST',

    //  an outbound connection refused because the host resolves to a
    //  blocked (loopback, private, ...) address
    BlockedAddress: 'EBLOCKEDADDR',
    //  an inbox-triggered outbound fetch refused by the fetch budget
    FetchBudget: 'EFETCHBUDGET',

    //  file scanning (FileRejected): a scanner found something, or a scanner
    //  failed and its entry holds the file rather than accepting it
    Infected: 'INFECTED',
    Held: 'HELD',

    //  archive member name(s) an archiver would not see as plain names; see
    //  isSafeMemberArg() in core/archive_util.js
    RefusedMemberName: 'EREFUSEDMEMBER',
};
