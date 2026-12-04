/* jslint node: true */
'use strict';

const { sauceTrailerOffset } = require('./sauce.js');

//  deps
const iconv = require('iconv-lite');

const EOF_MARKER = 0x1a;

//
//  A description file's raw bytes without the SAUCE trailer some of them end
//  with (common in ANSI art packs): the record, its COMNT block, and the 0x1A
//  EOF marker in front of them (#1109).
//
//  - No SAUCE record ('SAUCE00' 128 bytes from the end): nothing is cut. In
//    CP437 a 0x1A is the right arrow glyph, which a DIZ may draw, so one
//    without a record behind it is text.
//  - A record: the cut is where the record says its trailer starts (see
//    sauceTrailerOffset()), never at a 0x1A found by searching backwards. The
//    record's binary fields can hold a 0x1A too, and a search would cut inside
//    the record and keep the start of it.
//  - The 0x1A just before the trailer is dropped with it. Some writers leave
//    it out; then the cut is at the trailer anyway, as the record and its
//    comments are not text either way.
//
//  This works on the Buffer, before the CP437 decode.
//
function sliceBeforeSauce(data) {
    const trailerStart = sauceTrailerOffset(data);
    if (null === trailerStart) {
        return data;
    }
    const end =
        trailerStart > 0 && EOF_MARKER === data[trailerStart - 1]
            ? trailerStart - 1
            : trailerStart;
    return data.slice(0, end);
}

//  Assume FILE_ID.DIZ, NFO files, etc. are CP437; decode them to a native format
//  for storage, without the SAUCE trailer some of them end with.
//
//  :TODO: This isn't really always the case - how to handle this? We could do a quick detection...
function decodeDescFile(data) {
    return iconv.decode(sliceBeforeSauce(data), 'cp437');
}

exports.sliceBeforeSauce = sliceBeforeSauce;
exports.decodeDescFile = decodeDescFile;
