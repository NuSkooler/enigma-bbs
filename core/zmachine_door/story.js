/* jslint node: true */
'use strict';

const { openSync, fstatSync, readSync, closeSync } = require('fs');
const { Errors } = require('../enig_error');

const FORM_HEADER = 12;
const CHUNK_HEADER = 8;
const INDEX_ENTRY = 12;
//  Bound synchronous work even for a sparse file full of empty chunks.
const MAX_BLORB_ENTRIES = 65536;
const STORY_HEADER = 64;
//  The story length at 0x1a is a 16-bit count in version-dependent units.
const LENGTH_UNITS = { 3: 2, 4: 4, 5: 4, 8: 8 };
const MAX_STORY_SIZE = 512 * 1024;

function readAt(fd, position, buffer, length = buffer.length) {
    let offset = 0;
    while (offset < length) {
        const n = readSync(fd, buffer, offset, length - offset, position + offset);
        if (!n) {
            throw Errors.Invalid('Truncated game file');
        }
        offset += n;
    }
}

//  Blorb 2.0, sections 1 and 5: Exec 0 points to a chunk header, not its data.
function readIndex(fd, size, entry) {
    readAt(fd, FORM_HEADER, entry);
    const length = entry.readUInt32BE(4);
    const count = entry.readUInt32BE(8);
    const start = FORM_HEADER + CHUNK_HEADER;
    if (
        'RIdx' !== entry.toString('latin1', 0, 4) ||
        count > MAX_BLORB_ENTRIES ||
        length !== 4 + count * INDEX_ENTRY ||
        start + length > size
    ) {
        throw Errors.Invalid('Invalid Blorb resource index');
    }

    let exec;
    for (let pos = start + 4; pos < start + length; pos += INDEX_ENTRY) {
        readAt(fd, pos, entry);
        if ('Exec' === entry.toString('latin1', 0, 4)) {
            if (undefined !== exec || 0 !== entry.readUInt32BE(4)) {
                throw Errors.Invalid('Invalid Blorb executable index');
            }
            exec = entry.readUInt32BE(8);
        }
    }
    if (undefined === exec) {
        throw Errors.Invalid('Blorb has no executable');
    }
    return { exec, end: start + length };
}

function blorbStory(fd, size, header) {
    if ('IFRS' !== header.toString('latin1', 8) || header.readUInt32BE(4) + 8 !== size) {
        throw Errors.Invalid('Invalid Blorb FORM header or length');
    }
    const { exec, end } = readIndex(fd, size, header);
    let pos = end;
    let chunks = 0;
    let story;
    //  Walk the top-level chunks so an index into a picture or other resource
    //  cannot masquerade as a ZCOD chunk. Skip their bodies, including IFF padding.
    while (pos < size) {
        if (++chunks > MAX_BLORB_ENTRIES) {
            throw Errors.Invalid('Too many Blorb chunks');
        }
        const offset = pos + CHUNK_HEADER;
        if (offset > size) {
            throw Errors.Invalid('Truncated Blorb chunk header');
        }
        readAt(fd, pos, header, CHUNK_HEADER);
        const type = header.toString('latin1', 0, 4);
        if ('RIdx' === type) {
            throw Errors.Invalid('Duplicate Blorb resource index');
        }
        const length = header.readUInt32BE(4);
        const next = offset + length + (length % 2);
        if (next > size) {
            throw Errors.Invalid('Truncated Blorb chunk');
        }
        if (length % 2) {
            readAt(fd, next - 1, header, 1);
            if (0 !== header[0]) {
                throw Errors.Invalid('Invalid Blorb chunk padding');
            }
        }
        if (pos === exec) {
            if ('ZCOD' !== type) {
                throw Errors.Invalid('Blorb executable is not Z-code (ZCOD)');
            }
            story = { offset, length };
        }
        pos = next;
    }
    if (!story) {
        throw Errors.Invalid('Invalid Blorb executable offset');
    }
    return story;
}

//  Read just the story, not the (potentially much larger) Blorb resources.
//  The worker takes ownership of these exact bytes, without reopening the file.
exports.readStory = function readStory(gamePath, log) {
    const fd = openSync(gamePath, 'r');
    try {
        const { size } = fstatSync(fd);
        const header = Buffer.alloc(FORM_HEADER);
        readAt(fd, 0, header);
        const isBlorb = 'FORM' === header.toString('latin1', 0, 4);
        const { offset, length } = isBlorb
            ? blorbStory(fd, size, header)
            : { offset: 0, length: size };
        if (length < STORY_HEADER) {
            throw Errors.Invalid('Truncated Z-Machine story header');
        }
        if (length > MAX_STORY_SIZE) {
            throw Errors.Invalid('Z-Machine story too large');
        }
        const story = Buffer.alloc(length);
        readAt(fd, offset, story);
        const version = story[0];
        const unit = LENGTH_UNITS[version];
        if (!unit) {
            throw Errors.Invalid(
                `unsupported Z-Machine version ${version} (need 3, 4, 5, or 8)`
            );
        }
        //  Some plain downloads still run despite missing or extra padding.
        //  For Blorb, require the indexed executable to pass both length checks.
        const declaredLength = story.readUInt16BE(0x1a) * unit;
        let problem;
        if (length > 65536 * unit) {
            problem = `Z-Machine version ${version} story too large`;
        } else if (declaredLength > length) {
            problem = 'Truncated Z-Machine story';
        }
        if (problem) {
            if (isBlorb) {
                throw Errors.Invalid(problem);
            }
            log.warn(
                { gamePath, version, length, declaredLength },
                `${problem}; trying plain story anyway`
            );
        }
        return story;
    } finally {
        closeSync(fd);
    }
};
