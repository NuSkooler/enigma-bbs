/* jslint node: true */
'use strict';

//
//  The ANSI base emulation: ENiGMA's behaviour from before emulations existed,
//  gathered behind the component interface (see ../emulation.js).
//
const { probes, DEFAULT_COLS, DEFAULT_ROWS } = require('./probes.js');
const { createAnsiInputDecoder } = require('./input_decoder.js');
const { createIdentityTranslator } = require('../translators/identity.js');
const { createIconvCodec } = require('../codecs/iconv_codec.js');
const { CP437_TERM_ENCODING } = require('../../cp437.js');

//
//  What we actually hand iconv, keyed by the encoding name the rest of the
//  system sees. CP437 output goes through the BBS-aware variant so the glyphs
//  living under 0x20 survive instead of becoming '?' -- see core/cp437.js.
//
//  The name stays 'cp437' everywhere else on purpose: ACS "EC0" compares
//  against it literally, and setClientEncoding() assigns it straight from menu
//  form data.
//
const codec = createIconvCodec({ cp437: CP437_TERM_ENCODING });

//
//  Art types by output encoding: a UTF-8 terminal prefers '.utf8ans'. Any
//  other terminal cannot draw UTF-8, so '.utf8ans' is a last resort, used only
//  when it is the sole match. Every ANSI terminal accepts every type.
//
function artTypes(term) {
    if (term && 'utf8' === term.outputEncoding) {
        return { preferred: [['.utf8ans']] };
    }
    return { preferred: [], last: ['.utf8ans'] };
}

function supports(query, term) {
    const termClient = term.termClient;

    switch (query) {
        case 'vtx_audio':
            //  https://github.com/codewar65/VTX_ClientServer/blob/master/vtx.txt
            return 'vtx' === termClient;

        case 'osc8_hyperlink':
            //  OSC 8 clickable hyperlink support
            //  cterm/SyncTERM, enig-term: confirmed via active capability
            //  query (CSI = 6 n); never assumed from the client name
            //  IcyTerm: confirmed via DA response + feature documentation
            //  VTX: uses xterm.js which supports OSC 8
            //  *nix xterm-class: broad support
            if (term.termCapabilities.osc8) return true;
            if ('icy_term' === termClient) return true;
            if ('vtx' === termClient) return true;
            return term.isNixTerm();

        case 'pablodraw_24bit':
            //  PabloDraw's 24-bit colour, CSI 0|1 ; r ; g ; b t. Anywhere
            //  else that is a window operation (xterm: CSI 8 ; h ; w t
            //  resizes), so only for the clients known to draw it:
            //  cterm/SyncTERM: CT24BC in cterm.txt (rev 1.79)
            //  IcyTerm, enig-term (icy_engine): icy_parser_core's CSI t
            //    with four parameters, 0 background, 1 foreground
            //  Not VTX (24-bit colour is SGR 38;2 / 48;2 there) or an
            //  xterm-class or unknown terminal
            return (
                'cterm' === termClient ||
                'icy_term' === termClient ||
                'enig_term' === termClient
            );

        default:
            return false;
    }
}

module.exports = {
    name: 'ansi',
    acceptsLayers: true,
    probes,
    createInputDecoder: createAnsiInputDecoder,
    createOutputTranslator: createIdentityTranslator,
    codec,
    supports,
    defaults: {
        cols: DEFAULT_COLS,
        rows: DEFAULT_ROWS,
        artTypes,
    },
};
