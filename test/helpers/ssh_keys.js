'use strict';

const ssh2 = require('ssh2');

//
//  ssh2's generateKeyPairSync() now and then writes a key it cannot read back
//  (ssh2 keygen.js "Remove leading zero bytes" strips a real leading 0x00 from
//  an ed25519 public key, about 1 in 270): those are thrown away for another.
//
function generateKeys(type, opts) {
    for (let tries = 0; tries < 50; ++tries) {
        const keys = ssh2.utils.generateKeyPairSync(type, opts);
        const pub = ssh2.utils.parseKey(keys.public);
        const priv = ssh2.utils.parseKey(keys.private);
        if (
            !(pub instanceof Error) &&
            !(priv instanceof Error) &&
            pub.getPublicSSH().equals(priv.getPublicSSH())
        ) {
            return keys;
        }
    }
    throw new Error(`could not generate a usable ${type} key`);
}

module.exports = { generateKeys };
