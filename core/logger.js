/* jslint node: true */
'use strict';

//  deps
const bunyan = require('bunyan');
const paths = require('path');
const fs = require('graceful-fs');
const _ = require('lodash');
const os = require('os');
const UserProps = require('./user_property.js');

//
//  Field names whose values are masked in every log record, wherever they
//  are nested: what a user types as a secret (a 2FA login form's code is
//  |token|), door and service credentials (BBSLink's |key|, a mail
//  transport's auth |pass|, an API key), and the account secrets a user's
//  properties hold. Matched without regard to case.
//
const SensitiveKeyNames = new Set(
    [
        'password',
        'passwordConfirm',
        'pass',
        'passphrase',
        'key',
        'apiKey',
        'authCode',
        'sysCode',
        'schemeCode',
        'token',
        'otp',
        'secret',
        'privateKey',
        'api_key',
        'private_key',
        'passwd',
        'authorization',
        'cookie',
        'jwt',
        'backupCodes',
        ...UserProps.SecretProperties,
    ].map(name => name.toLowerCase())
);

//
//  ...and any name with one of these in it: newPassword, jwtSecret,
//  otpSecret, sshPrivateKey, privateKeyPass, resetToken, accessToken and the
//  like. Short words such as |key| or |pass| would match far too much
//  (keyName, passThrough), so they only count as the whole name.
//
const SensitiveKeyNameParts = ['password', 'secret', 'privatekey', 'token'];

//
//  A plain object under one of these names is walked into rather than
//  masked whole: formData.key and a keyboard trace's |key| are key presses.
//  Under any other sensitive name, a plain object is masked like any value.
//
const WalkableSensitiveKeyNames = new Set(['key']);

function isSensitiveKeyName(keyName) {
    if ('string' !== typeof keyName || '' === keyName) {
        return false;
    }
    const lower = keyName.toLowerCase();
    return (
        SensitiveKeyNames.has(lower) ||
        SensitiveKeyNameParts.some(part => lower.includes(part))
    );
}

const MaskedValue = '********';

//
//  A JSON.stringify() replacer that masks the value under a sensitive name,
//  unless it is empty, or a plain object under a walkable name (see
//  WalkableSensitiveKeyNames): that is walked into instead. The holder's
//  own value is checked, not
//  what toJSON() made of it, so a Buffer or Map is masked rather than
//  written out piecemeal. Given a Set, it also writes "[Circular]" for an
//  object it has already been through, as bunyan.safeCycles() does.
//
function sensitiveValueReplacer(seen) {
    return function (keyName, value) {
        if (isSensitiveKeyName(keyName)) {
            const raw = this[keyName];
            const walkable =
                _.isPlainObject(raw) &&
                WalkableSensitiveKeyNames.has(keyName.toLowerCase());
            if (!(_.isNil(raw) || '' === raw || walkable)) {
                return MaskedValue;
            }
        }
        if (seen && value && 'object' === typeof value) {
            if (seen.has(value)) {
                return '[Circular]';
            }
            seen.add(value);
        }
        return value;
    };
}

//
//  JSON for |value| with sensitive values masked. Like bunyan, a plain pass
//  first -- an object referenced twice is written out twice -- and only if
//  that throws (a cycle) a second one that cuts cycles. Throws if neither
//  can serialize |value| (a BigInt, a getter that throws).
//
function maskedJson(value) {
    try {
        return JSON.stringify(value, sensitiveValueReplacer());
    } catch (e) {
        return JSON.stringify(value, sensitiveValueReplacer(new Set()));
    }
}

//
//  Every stream of every logger made by Log.createLogger() -- the system
//  log, the web log, their children -- gets its records with sensitive
//  values masked, whatever the field is called and however deep it is. This
//  wraps each stream as it is added: one written to as text gets the masked
//  JSON, a 'raw' one (the WFC quick log's RingBuffer) a masked copy of the
//  record. A record goes through the replacer once, however many streams
//  take it.
//
const RecordJson = new WeakMap();

function recordJson(rec) {
    const cacheable = _.isObject(rec);
    let json = cacheable ? RecordJson.get(rec) : undefined;
    if (undefined === json) {
        try {
            json = maskedJson(rec);
        } catch (e) {
            //  bunyan writes a placeholder line here too: never throw from a
            //  log call, and never fall back to the record as it was
            const r = rec || {};
            json = JSON.stringify({
                name: r.name,
                hostname: r.hostname,
                pid: r.pid,
                level: r.level,
                msg: 'string' === typeof r.msg ? r.msg : '',
                time: r.time,
                v: r.v,
                //  the error's name only: its message could quote the value
                logError: `Log record could not be serialized (${
                    (e && e.name) || 'Error'
                })`,
            });
        }
        if (cacheable) {
            RecordJson.set(rec, json);
        }
    }
    return json;
}

function maskedRecord(rec) {
    const copy = JSON.parse(recordJson(rec));
    if (rec.time instanceof Date) {
        copy.time = rec.time; //  as bunyan hands it to a raw stream
    }
    return copy;
}

//  a stream written to as text: one masked JSON line per record
class MaskedTextStream {
    constructor(target) {
        this.stream = target; //  Log.flush() looks through |stream|
    }

    write(rec) {
        return this.stream.write(recordJson(rec) + os.EOL);
    }

    end() {
        return this.stream.end && this.stream.end();
    }

    destroy() {
        return this.stream.destroy && this.stream.destroy();
    }

    destroySoon() {
        return this.stream.destroySoon && this.stream.destroySoon();
    }
}

//  a 'raw' stream: a masked copy of each record
class MaskedRecordStream extends MaskedTextStream {
    write(rec) {
        return this.stream.write(maskedRecord(rec));
    }
}

function isMaskedStream(s) {
    return (
        _.isObject(s) &&
        (s.stream instanceof MaskedTextStream || s.stream instanceof MaskedRecordStream)
    );
}

//
//  |s|, a bunyan stream descriptor, as a 'raw' one whose stream masks. The
//  stream behind it is made here as bunyan would: a RotatingFileStream for
//  'rotating-file', an appending WriteStream for a 'file' path. Anything
//  else is left for bunyan to accept or refuse.
//
function streamType(s) {
    return s.type || (s.stream ? 'stream' : s.path ? 'file' : undefined);
}

function maskingStream(s) {
    if (!_.isObject(s) || isMaskedStream(s)) {
        return s;
    }

    let target;
    switch (streamType(s)) {
        case 'rotating-file':
            if (s.stream) {
                return s; //  bunyan refuses this one
            }
            if (!bunyan.RotatingFileStream) {
                throw new Error(
                    '"rotating-file" log streams need the "mv" module, which is missing'
                );
            }
            target = new MaskedTextStream(new bunyan.RotatingFileStream(s));
            break;

        case 'file':
            target = new MaskedTextStream(
                s.stream || fs.createWriteStream(s.path, { flags: 'a', encoding: 'utf8' })
            );
            break;

        case 'stream':
        case 'raw':
            //  bunyan checks this when the stream is added; keep failing there
            //  rather than at the first log call
            if (!s.stream || 'function' !== typeof s.stream.write) {
                throw new TypeError(`"${streamType(s)}" log stream is not writable`);
            }
            target =
                'raw' === streamType(s)
                    ? new MaskedRecordStream(s.stream)
                    : new MaskedTextStream(s.stream);
            break;

        default:
            return s;
    }

    //  error events: see MaskingLogger.addStream()
    return Object.assign({}, s, {
        type: 'raw',
        stream: target,
        reemitErrorEvents: false,
    });
}

//
//  A bunyan Logger whose every stream masks (see maskingStream()). Streams
//  given at creation, added later with addStream(), and those of a child
//  logger (bunyan makes a child with its parent's constructor) all go
//  through here. Every wrapped stream is 'raw' to bunyan, so its
//  reopenFileStreams() (unused here) finds no file streams to reopen.
//
class MaskingLogger extends bunyan {
    addStream(s, defaultLevel) {
        const masking = maskingStream(s);
        //  bunyan re-emits a file stream's errors (by default) or any whose
        //  descriptor asks for it, listening on the stream it is given: here
        //  that is ours, so listen on the one behind it instead
        if (masking !== s) {
            const reemit =
                undefined === s.reemitErrorEvents
                    ? 'file' === streamType(s)
                    : true === s.reemitErrorEvents;
            const inner = masking.stream.stream;
            if (reemit && inner && 'function' === typeof inner.on) {
                inner.on('error', err => this.emit('error', err, masking));
            }
        }
        return super.addStream(masking, defaultLevel);
    }
}

module.exports = class Log {
    static init() {
        const Config = require('./config.js').get();
        const logPath = Config.paths.logs;

        const err = this.checkLogPath(logPath);
        if (err) {
            console.error(err.message); //  eslint-disable-line no-console
            return process.exit();
        }

        const logStreams = [];
        if (_.isObject(Config.logging.rotatingFile)) {
            Config.logging.rotatingFile.path = paths.join(
                logPath,
                Config.logging.rotatingFile.fileName
            );

            //  Remember the path we resolved: the value assigned above lives on
            //  the *current* config object, which a config.hjson hot-reload
            //  replaces wholesale -- taking the injected 'path' with it. Bunyan
            //  keeps writing to the stream created here either way, so this is
            //  the authoritative location of the active log file.
            this.rotatingFilePath = Config.logging.rotatingFile.path;

            logStreams.push(Config.logging.rotatingFile);
        }

        this.log = Log.createLogger({
            name: 'ENiGMA½',
            streams: logStreams,
            serializers: Log.standardSerializers(),
        });
    }

    //
    //  bunyan.createLogger(), with every stream masking sensitive values in
    //  each record it gets, at any depth and under any field name. Use this
    //  for any logger that writes somewhere.
    //
    static createLogger(options) {
        return new MaskingLogger(Object.assign({ streams: [] }, options));
    }

    //
    //  Add a stream to the system log (the WFC quick log's RingBuffer, say);
    //  it gets masked records like the others. Undo with removeStream(),
    //  given the same stream object.
    //
    static addStream(stream, defaultLevel) {
        if (this.log instanceof MaskingLogger) {
            this.log.addStream(stream, defaultLevel);
        } else if (this.log && 'function' === typeof this.log.addStream) {
            this.log.addStream(maskingStream(stream), defaultLevel); //  not ours
        }
    }

    static removeStream(stream) {
        if (this.log && Array.isArray(this.log.streams)) {
            _.remove(
                this.log.streams,
                s =>
                    s.stream === stream ||
                    (isMaskedStream(s) && s.stream.stream === stream)
            );
        }
    }

    //
    //  Call back once what has been logged so far has reached the log file,
    //  or after |timeoutMs|, whichever is first. process.exit() drops what a
    //  file stream still has queued, which used to cost the last lines before
    //  an exit -- the shutdown's own, among them. (A record logged while the
    //  rotating file is being rotated waits in bunyan's own queue and is not
    //  covered; that is a moment a day.)
    //
    static flush(cb, timeoutMs = 1000) {
        const pending = [];
        ((this.log && this.log.streams) || []).forEach(s => {
            //  the masking stream wraps the rotating-file stream, which wraps
            //  the fs.WriteStream doing the writes
            let w = s.stream;
            while (w && 'number' !== typeof w.writableLength && w.stream) {
                w = w.stream;
            }
            if (w && typeof w.write === 'function' && w.writableLength > 0) {
                pending.push(w);
            }
        });

        if (0 === pending.length) {
            return cb();
        }

        let left = pending.length;
        let called = false;
        const done = () => {
            if (!called) {
                called = true;
                clearTimeout(timer);
                return cb();
            }
        };
        const timer = setTimeout(done, timeoutMs);
        //  write callbacks run in order, so this one runs after the rest
        pending.forEach(w =>
            w.write('', () => {
                if (0 === --left) {
                    return done();
                }
            })
        );
    }

    //  Path of the active rotating log file, or undefined if not enabled.
    //  Prefer this over Config().logging.rotatingFile.path; see init().
    static getRotatingFilePath() {
        return this.rotatingFilePath;
    }

    //
    //  Sensitive values are masked in the whole record by every stream of a
    //  logger from createLogger(), so no field needs a serializer of its own
    //  for that any more.
    //
    static standardSerializers() {
        return {
            err: bunyan.stdSerializers.err, //  handle 'err' fields with stack/etc.
        };
    }

    static checkLogPath(logPath) {
        try {
            if (!fs.statSync(logPath).isDirectory()) {
                return new Error(`${logPath} is not a directory`);
            }

            return null;
        } catch (e) {
            if ('ENOENT' === e.code) {
                return new Error(`${logPath} does not exist`);
            }
            return e;
        }
    }

    //  |obj| as plain data, with what a log record would have masked masked
    static hideSensitive(obj) {
        try {
            return JSON.parse(maskedJson(obj));
        } catch (e) {
            //  be safe and return empty obj!
            return {};
        }
    }
};
