/* jslint node: true */
'use strict';

//  enigma-bbs
const { MenuModule } = require('./menu_module.js');
const { resetScreen } = require('./ansi_term.js');
const { Errors } = require('./enig_error.js');
const { trackDoorRunBegin, trackDoorRunEnd } = require('./door_util.js');
const { UNRESOLVED_SPEC } = require('./config/validate.js');

//  deps
const async = require('async');
const _ = require('lodash');
const SSHClient = require('ssh2').Client;

exports.moduleInfo = {
    name: 'DoorParty',
    desc: 'DoorParty Access Module',
    author: 'NuSkooler',
};

//
//  Build the rlogin handshake sent through the tunnel:
//      NUL client-user-name NUL server-user-name NUL terminal-type NUL
//
//  DoorParty wants the server-user-name in the format of [BBS_TAG]USERNAME,
//  e.g. [XA]nuskooler. The client-user-name is the user's DoorParty
//  *password*: DoorParty creates the account with the value sent on the first
//  visit and expects the same value on every visit after that. It is the
//  configured |userPassword| when there is one, and the user name otherwise,
//  which is what this module has always sent.
//
function rloginHandshake({ userName, userPassword, bbsTag, termType }) {
    const clientUserName = userPassword || userName;
    return `\x00${clientUserName}\x00[${bbsTag}]${userName}\x00${termType}\x00`;
}

exports.rloginHandshake = rloginHandshake;

exports.getModule = class DoorPartyModule extends MenuModule {
    constructor(options) {
        super(options);

        //  establish defaults
        this.config = options.menuConfig.config;
        this.config.host = this.config.host || 'dp.throwbackbbs.com';
        this.config.sshPort = this.config.sshPort || 2022;
        this.config.rloginPort = this.config.rloginPort || 513;
    }

    initSequence() {
        let clientTerminated;
        const self = this;

        async.series(
            [
                function validateConfig(callback) {
                    return self.validateConfigFields(
                        {
                            host: 'string',
                            username: 'string',
                            password: 'string',
                            bbsTag: 'string',
                            sshPort: 'number',
                            rloginPort: 'number',
                            //  an @file: or @environment: spec that could not
                            //  be read is left as its own text: refuse it, or
                            //  that text becomes the user's DoorParty password
                            userPassword: (key, config) =>
                                undefined === config[key] ||
                                (_.isString(config[key]) &&
                                    config[key].length > 0 &&
                                    !config[key].includes('\x00') &&
                                    !UNRESOLVED_SPEC.test(config[key])),
                        },
                        callback
                    );
                },
                function establishSecureConnection(callback) {
                    self.client.term.write(resetScreen());
                    self.client.term.write('Connecting to DoorParty, please wait...\n');

                    const sshClient = new SSHClient();

                    let pipeRestored = false;
                    let pipedStream;
                    let doorTracking;

                    const restorePipe = function () {
                        if (pipedStream && !pipeRestored && !clientTerminated) {
                            self.client.term.output.unpipe(pipedStream);
                            self.client.term.output.resume();

                            if (doorTracking) {
                                trackDoorRunEnd(doorTracking);
                                doorTracking = null;
                            }
                        }
                    };

                    sshClient.on('ready', () => {
                        //  track client termination so we can clean up early
                        self.client.once('end', () => {
                            self.client.log.info(
                                'Connection ended. Terminating DoorParty connection'
                            );
                            clientTerminated = true;
                            sshClient.end();
                        });

                        //  establish tunnel for rlogin
                        sshClient.forwardOut(
                            '127.0.0.1',
                            self.config.sshPort,
                            self.config.host,
                            self.config.rloginPort,
                            (err, stream) => {
                                if (err) {
                                    return callback(
                                        Errors.General('Failed to establish tunnel')
                                    );
                                }

                                doorTracking = trackDoorRunBegin(self.client);

                                stream.write(
                                    rloginHandshake({
                                        userName: self.client.user.username,
                                        userPassword: self.config.userPassword,
                                        bbsTag: self.config.bbsTag,
                                        termType: self.client.term.termType,
                                    })
                                );

                                pipedStream = stream; //  :TODO: this is hacky...
                                self.client.term.output.pipe(stream);

                                stream.on('data', d => {
                                    //  :TODO: we should just pipe this...
                                    self.client.term.passThroughWrite(d);
                                });

                                stream.on('end', () => {
                                    sshClient.end();
                                });

                                stream.on('close', () => {
                                    restorePipe();
                                    sshClient.end();
                                });
                            }
                        );
                    });

                    sshClient.on('error', err => {
                        self.client.log.info(
                            `DoorParty SSH client error: ${err.message}`
                        );
                        trackDoorRunEnd(doorTracking);
                    });

                    sshClient.on('close', () => {
                        restorePipe();
                        callback(null);
                    });

                    sshClient.connect({
                        host: self.config.host,
                        port: self.config.sshPort,
                        username: self.config.username,
                        password: self.config.password,
                    });

                    //  note: no explicit callback() until we're finished!
                },
            ],
            err => {
                if (err) {
                    self.client.log.warn({ error: err.message }, 'DoorParty error');
                }

                //  if the client is still here, go to previous
                if (!clientTerminated) {
                    self.prevMenu();
                }
            }
        );
    }
};
