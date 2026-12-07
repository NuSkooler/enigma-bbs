'use strict';

//
//  The ANSI escape parser no longer throws on any sequence. To test what
//  happens around a parse that fails, make it throw when it reports the
//  control sequence with |opCode|. Returns a function that undoes it.
//
function parserThrowsOn(ANSIEscapeParser, opCode) {
    const proto = ANSIEscapeParser.prototype;
    const hadOwn = Object.prototype.hasOwnProperty.call(proto, 'emit');
    const orig = proto.emit;

    proto.emit = function (name, seq, op, ...rest) {
        if ('control' === name && opCode === op) {
            throw new Error(`parse failed at ${JSON.stringify(seq)}`);
        }
        return orig.call(this, name, seq, op, ...rest);
    };

    return () => {
        if (hadOwn) {
            proto.emit = orig;
        } else {
            delete proto.emit;
        }
    };
}

module.exports = { parserThrowsOn };
