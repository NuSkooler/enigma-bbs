/* jslint node: true */
'use strict';

//  ENiGMA½
const MessageScanTossModule = require('../msg_scan_toss_module.js').MessageScanTossModule;
const { parseScanTossSchedule, watchScheduleFile } = require('../scan_toss_schedule.js');
const configModule = require('../config.js');
//  Look up configModule.get on each call rather than capturing it at load
//  time. It is rebound when the Config bootstrapper runs, and swapped by
//  tests; a load-time capture freezes whichever getter happened to be
//  installed when this module was first required. Same reasoning as
//  message_area.js.
const Config = (...args) => configModule.get(...args);
const Events = require('../events.js');
const ftnMailPacket = require('../ftn_mail_packet.js');
const ftnUtil = require('../ftn_util.js');
const Address = require('../ftn_address.js');
const Log = require('../logger.js').log;
const ArchiveUtil = require('../archive_util.js');
const msgDb = require('../database.js').dbs.message;
const { isDuplicateKeyError } = require('../database.js');
const Message = require('../message.js');
const TicFileInfo = require('../tic_file_info.js');
const Errors = require('../enig_error.js').Errors;
const ErrorCodes = require('../enig_error.js').ErrorCodes;
const FileEntry = require('../file_entry.js');
const scanFile = require('../file_base_area.js').scanFile;
const FileScanner = require('../file_scanner.js');
const getFileAreaByTag = require('../file_base_area.js').getFileAreaByTag;
const getDescFromFileName = require('../file_base_area.js').getDescFromFileName;
const { safeCopyFile } = require('../file_util.js');
const { sizeLimitFromConfig, SizeLimitMinimum } = require('../config_util.js');
const getAreaStorageDirectoryByTag =
    require('../file_base_area.js').getAreaStorageDirectoryByTag;
const isValidStorageTag = require('../file_base_area.js').isValidStorageTag;
const User = require('../user.js');
const StatLog = require('../stat_log.js');
const SysProps = require('../system_property.js');
const {
    canonicalNetworkName,
    resolveDefaultNetworkName,
    resolveNetworkDefaultZone,
    resolveNetworkNameForZone,
    outboundDirName,
    legacyOutboundDirName,
    validateOutboundConfig,
    selectLocalNetworkForAddress,
    canonicalNetworkNameForAddress,
    withCompanionTicRefs,
    companionTicPath,
    isHoldFlavourExt,
} = require('../bso_util.js');
const { withFlowFileLock, isBusyError } = require('../bso_lock.js');
const { flowRefLineProblem } = require('../bso_flow_paths.js');
const { rewriteFlowFile } = require('../bso_flow.js');

//
//  An error when |outboundPath| -- where a packet or bundle is about to be
//  moved -- could not then be referenced from a flow file with |directive|,
//  else null. Asked *before* the move: once the file is in the outbound, a
//  refused reference leaves it there with nothing pointing at it, and a
//  retry makes another one each pass. Before the move it is still in the
//  export temp area and the export simply fails, to be retried.
//
function unqueueableOutboundPath(outboundPath, directive) {
    const problem = flowRefLineProblem(directive, absoluteFlowRef(outboundPath));
    if (!problem) {
        return null;
    }
    Log.error(
        { path: outboundPath, reason: problem },
        'Outbound path cannot be written to a flow file; not moving the packet into the outbound'
    );
    return Errors.Invalid(
        `Outbound path ${JSON.stringify(outboundPath)} cannot be queued: ${problem}`
    );
}

//  A flow file reference as an absolute path. A flow file is read by other
//  processes with other working directories, so a relative paths.outbound
//  must not leak into one. Anything that is not a path is passed through for
//  flowFileAppendRefs() to refuse.
function absoluteFlowRef(p) {
    return 'string' === typeof p && p.length > 0 ? paths.resolve(p) : p;
}
const TicFileWriter = require('../tic_file_writer.js');
const FtnPacketWriter = require('../ftn_packet_writer.js');
const ticForward = require('../tic_forward.js');
const ftnAreaLinks = require('../ftn_area_links.js');
const ticPassthrough = require('../tic_passthrough.js');
const ticStore = require('../tic_store.js');
const autoAreaCreate = require('../auto_area_create.js');
const areaInfoPack = require('../area_info_pack.js');
const { AreaFixStatus, parseAreaFixReply } = require('../areafix_reply.js');
const areaFix = require('../ftn_areafix.js');
const ftnPing = require('../ftn_ping.js');
const carbonCopy = require('../ftn_carbon_copy.js');

//  deps
const moment = require('moment');
const _ = require('lodash');
const paths = require('path');
const async = require('async');
const fs = require('graceful-fs');
const later = require('@breejs/later');
const temptmp = require('temptmp').createTrackedSession('ftn_bso');
const fse = require('fs-extra');
const iconv = require('iconv-lite');
const { randomUUID, randomInt } = require('crypto');

exports.moduleInfo = {
    name: 'FTN BSO',
    desc: 'BSO style message scanner/tosser for FTN networks',
    author: 'NuSkooler',
};

/*
    :TODO:
    * Support (approx) max bundle size
    * Secure vs unsecure inbound: packet headers are checked in one place,
      validatePacketHeader(), and a configured packetPassword is enforced
      from either inbound. TICs (tic.secureInOnly) and automatic area
      creation (autoAreas.onDemand.secureInOnly) default to the secure
      inbound only. A packet in the unsecure inbound from a node with no
      packetPassword is still imported on its header alone.
*/

exports.getModule = FTNMessageScanTossModule;

//  scannerTossers.ftn_bso.maxMessageLength when it is not set
const DEFAULT_MAX_MESSAGE_LENGTH = 1024 * 1024;

//  First letter of each flow file flavour the mailer reads: .ilo, .clo, .dlo,
//  .flo and .hlo (FLOW_EXTS in core/binkp/bso_spool.js)
const FLOW_FILE_FLAVOURS = ['i', 'c', 'd', 'f', 'h'];

//  a value from a packet, kept to a sensible length for a log record
const truncateForLog = v => (_.isString(v) ? _.truncate(v, { length: 100 }) : v);

function FTNMessageScanTossModule() {
    MessageScanTossModule.call(this);

    const self = this;

    this.archUtil = ArchiveUtil.getInstance();

    //  outgoing packet names claimed by an export in progress; see
    //  allocateEchoMailPacketPath()
    this.claimedPacketStems = new Set();
    //  outgoing bundle names (lowercased basenames) claimed by an export in
    //  progress; see getOutgoingBundleFileName()
    this.claimedBundleNames = new Set();

    //  how often a running export is reported as still running; see
    //  performExport() (tests shorten it)
    this.exportWatchdogMs = EXPORT_WATCHDOG_MS;
    //  the same for a running import; see performImport()
    this.importWatchdogMs = IMPORT_WATCHDOG_MS;

    const config = Config();
    if (_.has(config, 'scannerTossers.ftn_bso')) {
        this.moduleConfig = config.scannerTossers.ftn_bso;
    }

    this.getNetworkConfig = function (networkName) {
        const networks = Config().messageNetworks.ftn.networks;
        const key = Object.keys(networks).find(
            k => k.toLowerCase() === networkName.toLowerCase()
        );
        return key ? networks[key] : undefined;
    };

    //
    //  Outbound spool path resolution is shared with the native BinkP mailer
    //  (core/binkp/bso_spool.js) via core/bso_util.js. Both sides must agree on
    //  which network owns the bare "outbound" directory; see that module.
    //
    this.getNetworks = function () {
        return _.get(Config(), 'messageNetworks.ftn.networks', {});
    };

    this.getConfiguredDefaultNetwork = function () {
        return _.get(this.moduleConfig, 'defaultNetwork');
    };

    this.getDefaultNetworkName = function () {
        return resolveDefaultNetworkName(
            this.getNetworks(),
            this.getConfiguredDefaultNetwork()
        );
    };

    this.getDefaultZone = function (networkName) {
        return resolveNetworkDefaultZone(this.getNetworks(), networkName);
    };

    /*
    this.isDefaultDomainZone = function(networkName, address) {
        const defaultNetworkName    = this.getDefaultNetworkName();
        return(networkName === defaultNetworkName && address.zone === this.moduleConfig.defaultZone);
    };
    */

    this.getNetworkNameByAddress = function (remoteAddress) {
        return _.findKey(Config().messageNetworks.ftn.networks, network => {
            const localAddress = Address.fromString(network.localAddress);
            return localAddress !== undefined && localAddress.isEqual(remoteAddress);
        });
    };

    this.getNetworkNameByAddressPattern = function (remoteAddressPattern) {
        return _.findKey(Config().messageNetworks.ftn.networks, network => {
            const localAddress = Address.fromString(network.localAddress);
            return (
                localAddress !== undefined &&
                localAddress.isPatternMatch(remoteAddressPattern)
            );
        });
    };

    this.getLocalAreaTagByFtnAreaTag = function (ftnAreaTag) {
        ftnAreaTag = ftnAreaTag.toUpperCase(); //  always compare upper
        return _.findKey(Config().messageNetworks.ftn.areas, areaConf => {
            return _.isString(areaConf.tag) && areaConf.tag.toUpperCase() === ftnAreaTag;
        });
    };

    this.getExportType = function (nodeConfig) {
        return _.isString(nodeConfig.exportType)
            ? nodeConfig.exportType.toLowerCase()
            : 'crash';
    };

    /*
    this.getSeenByAddresses = function(messageSeenBy) {
        if(!Array.isArray(messageSeenBy)) {
            messageSeenBy = [ messageSeenBy ];
        }

        let seenByAddrs = [];
        messageSeenBy.forEach(sb => {
            seenByAddrs = seenByAddrs.concat(ftnUtil.parseAbbreviatedNetNodeList(sb));
        });
        return seenByAddrs;
    };
    */

    this.messageHasValidMSGID = function (msg) {
        return (
            _.isString(msg.meta.FtnKludge.MSGID) && msg.meta.FtnKludge.MSGID.length > 0
        );
    };

    /*
    this.getOutgoingEchoMailPacketDir = function(networkName, destAddress) {
        let dir = this.moduleConfig.paths.outbound;
        if(!this.isDefaultDomainZone(networkName, destAddress)) {
            const hexZone = `000${destAddress.zone.toString(16)}`.substr(-3);
            dir = paths.join(dir, `${networkName.toLowerCase()}.${hexZone}`);
        }
        return dir;
    };
    */

    this.getOutgoingEchoMailPacketDir = function (networkName, destAddress) {
        return paths.join(
            this.moduleConfig.paths.outbound,
            outboundDirName(
                this.getNetworks(),
                this.getConfiguredDefaultNetwork(),
                networkName,
                destAddress.zone
            )
        );
    };

    this.getOutgoingPacketFileName = function (basePath, messageId, isTemp, fileCase) {
        //
        //  Generating an outgoing packet file name comes with a few issues:
        //  *   We must use DOS 8.3 filenames due to legacy systems that receive
        //      the packet not understanding LFNs
        //  *   We need uniqueness; This is especially important with packets that
        //      end up in bundles and on the receiving/remote system where conflicts
        //      with other systems could also occur
        //
        //  There are a lot of systems in use here for the name:
        //  *   HEX CRC16/32 of data
        //  *   HEX UNIX timestamp
        //  *   Mystic at least at one point, used Hex8(day of month + seconds past midnight + hundredths of second)
        //      See https://groups.google.com/forum/#!searchin/alt.bbs.mystic/netmail$20filename/alt.bbs.mystic/m1xLnY8i1pU/YnG2excdl6MJ
        //  *   SBBSEcho uses DDHHMMSS - see https://gitlab.synchro.net/main/sbbs/-/blob/master/docs/fidonet.txt
        //  *   We already have a system for 8-character serial number gernation that is
        //      used for e.g. in FTS-0009.001 MSGIDs... let's use that!
        //
        const name = ftnUtil.getMessageSerialNumber(messageId);
        const ext = true === isTemp ? 'pk_' : 'pkt';

        let fileName = `${name}.${ext}`;
        if ('upper' === fileCase) {
            fileName = fileName.toUpperCase();
        }

        return paths.join(basePath, fileName);
    };

    this.getOutgoingFlowFileExtension = function (
        destAddress,
        flowType,
        exportType,
        fileCase
    ) {
        let ext;

        switch (flowType) {
            case 'mail':
                ext = `${exportType.toLowerCase()[0]}ut`;
                break;
            case 'ref':
                ext = `${exportType.toLowerCase()[0]}lo`;
                break;
            case 'busy':
                ext = 'bsy';
                break;
            case 'request':
                ext = 'req';
                break;
            case 'requests':
                ext = 'hrq';
                break;
        }

        if ('upper' === fileCase) {
            ext = ext.toUpperCase();
        }

        return ext;
    };

    this.getOutgoingFlowFileName = function (
        basePath,
        destAddress,
        flowType,
        exportType,
        fileCase
    ) {
        //
        //  Refs
        //  * http://ftsc.org/docs/fts-5005.003
        //  * http://wiki.synchro.net/ref:fidonet_files#flow_files
        //
        let controlFileBaseName;
        let pointDir;

        const ext = self.getOutgoingFlowFileExtension(
            destAddress,
            flowType,
            exportType,
            fileCase
        );

        const netComponent = `0000${destAddress.net.toString(16)}`.substr(-4);
        const nodeComponent = `0000${destAddress.node.toString(16)}`.substr(-4);

        if (destAddress.point) {
            //  point's go in an extra subdir, e.g. outbound/NNNNnnnn.pnt/00000001.pnt (for a point of 1)
            pointDir = `${netComponent}${nodeComponent}.pnt`;
            controlFileBaseName = `00000000${destAddress.point.toString(16)}`.substr(-8);
        } else {
            pointDir = '';

            //
            //  Use |destAddress| nnnnNNNN.??? where nnnn is dest net and NNNN is dest
            //  node. This seems to match what Mystic does
            //
            controlFileBaseName = `${netComponent}${nodeComponent}`;
        }

        //
        //  From FTS-5005.003: "Lower case filenames are prefered if supported by the file system."
        //  ...but we let the user override.
        //
        if ('upper' === fileCase) {
            controlFileBaseName = controlFileBaseName.toUpperCase();
            pointDir = pointDir.toUpperCase();
        }

        return paths.join(basePath, pointDir, `${controlFileBaseName}.${ext}`);
    };

    //
    //  Append reference records to a BSO flow file.
    //
    //  |fileRefs| entries may be a plain path -- taking |directive| as their
    //  disposition prefix, the long-standing behaviour -- or an object
    //  { directive, path } carrying its own. A single call may therefore mix
    //  dispositions, which matters because some pairings must be written
    //  *together*: forwarding a file echo queues the payload with no prefix
    //  ("send and keep", it lives in the file base) immediately followed by
    //  its generated TIC with '^' ("delete after send"). FSC-0087 requires the
    //  payload to precede its TIC, and adjacency only holds within one write,
    //  since the exporter appends to these same files on its own schedule.
    //
    //  The whole append is done under the flow file's FTS-5005 .bsy lock. See
    //  core/bso_lock.js for why that is mandatory rather than defensive, and
    //  why it is the same lock BinkP sessions and external mailers take.
    //
    //  Every reference must be an absolute path that every reader takes the
    //  same way: no control characters, no leading whitespace or directive
    //  character, at most 2047 bytes (see flowRefLineProblem()). If any one is
    //  not, nothing is written and |cb| gets an error -- writing the rest
    //  would split a payload from its TIC.
    //
    //  Every path queued today is one ENiGMA chose: a packet or bundle it
    //  wrote, a TIC it generated, or a file base entry. Keep it that way.
    //  ENiGMA has no NetMail file attach; if one is ever added, the paths it
    //  queues must come from ENiGMA's own storage, never from a message's
    //  subject line (where some tossers take them from). A subject is written
    //  by whoever sent the message.
    //
    this.flowFileAppendRefs = function (filePath, fileRefs, directive, destAddress, cb) {
        let appendLines = '';
        for (const ref of fileRefs) {
            const refDirective = (_.isObject(ref) ? ref.directive : directive) || '';
            const refPath = _.isObject(ref) ? ref.path : ref;
            const problem = flowRefLineProblem(refDirective, refPath);
            if (problem) {
                Log.warn(
                    {
                        path: filePath,
                        ref: refPath,
                        directive: refDirective,
                        reason: problem,
                    },
                    'Refusing to write flow file reference'
                );
                return cb(
                    Errors.Invalid(
                        `Flow file reference ${JSON.stringify(
                            `${refDirective}${refPath}`
                        )} not written: ${problem}`
                    )
                );
            }
            appendLines += `${refDirective}${refPath}\n`;
        }

        //
        //  We have to ensure the *directory* of |filePath| exists here esp.
        //  for cases such as point destinations where a subdir may be
        //  present in the path that doesn't yet exist.
        //
        const flowFileDir = paths.dirname(filePath);
        fse.mkdirs(flowFileDir, () => {
            //  note not checking err; let's try to take the lock anyway
            withFlowFileLock(
                filePath,
                {
                    staleMaxAgeMs: _.get(
                        Config(),
                        'scannerTossers.ftn_bso.binkp.staleLockMaxAgeMs'
                    ),
                    timeoutMs: _.get(
                        Config(),
                        'scannerTossers.ftn_bso.flowLockTimeoutMs'
                    ),
                    log: Log,
                },
                done => {
                    //  A last line some other writer left without a line feed
                    //  would otherwise run into our first one.
                    fs.open(filePath, 'a+', (err, fd) => {
                        if (err) {
                            return done(err);
                        }
                        const finish = writeErr =>
                            fs.close(fd, closeErr => done(writeErr || closeErr || null));
                        fs.fstat(fd, (err, st) => {
                            if (err) {
                                return finish(err);
                            }
                            const append = text =>
                                fs.write(fd, text, null, 'utf8', err => finish(err));
                            if (0 === st.size) {
                                return append(appendLines);
                            }
                            const last = Buffer.alloc(1);
                            fs.read(fd, last, 0, 1, st.size - 1, err => {
                                if (err) {
                                    return finish(err);
                                }
                                append(
                                    0x0a === last[0] ? appendLines : `\n${appendLines}`
                                );
                            });
                        });
                    });
                },
                err => {
                    if (err) {
                        //
                        //  A busy node is a deferral, not a failure: FTS-5005
                        //  §5.1 prohibits touching a flow file while its .bsy
                        //  exists, so *not* writing was the correct outcome.
                        //  Say so distinctly -- the refs did not get queued and
                        //  the caller may want to retry.
                        //
                        if (isBusyError(err)) {
                            Log.warn(
                                {
                                    path: filePath,
                                    refs: fileRefs.length,
                                    address: destAddress
                                        ? destAddress.toString()
                                        : undefined,
                                },
                                'Flow file busy; outbound not queued this pass'
                            );
                        }
                        return cb(err);
                    }

                    //  Successful append == new outbound is queued and ready to
                    //  ship. Emit so the native BinkP module can dial |destAddress|
                    //  immediately (crashmail) instead of waiting for the next
                    //  pull cycle. External mailers (binkd) are unaffected — they
                    //  poll the spool directly. |hold| says the flow file is
                    //  hold flavour (.hlo): queued for the node to collect, so
                    //  the listener does not dial for it (#1106).
                    if (destAddress) {
                        Events.emit(Events.getSystemEvents().NewOutboundBSO, {
                            address: destAddress,
                            hold: isHoldFlavourExt(paths.extname(filePath).slice(1)),
                        });
                    }
                    return cb(null);
                }
            );
        });
    };

    this.getOutgoingBundleFileName = function (basePath, sourceAddress, destAddress, cb) {
        //
        //  Base filename is constructed as such:
        //  *   If this |destAddress| is *not* a point address, we use NNNNnnnn where
        //      NNNN is 0 padded hex of dest net - source net and and nnnn is 0 padded
        //      hex of dest node - source node.
        //  *   If |destAddress| is a point, NNNN becomes 0000 and nnnn becomes 'p' +
        //      3 digit 0 padded hex point
        //
        //  Extension is dd? where dd is Su...Mo and ? is 0...Z as collisions arise
        //
        let basename;
        if (destAddress.point) {
            const pointHex = `000${destAddress.point}`.substr(-3);
            basename = `0000p${pointHex}`;
        } else {
            basename =
                `0000${Math.abs(sourceAddress.net - destAddress.net).toString(
                    16
                )}`.substr(-4) +
                `0000${Math.abs(sourceAddress.node - destAddress.node).toString(
                    16
                )}`.substr(-4);
        }

        //
        //  We need to now find the first entry that is free, starting with
        //  dd0 to ddz. Free means: not claimed by another export in this
        //  process, not in |basePath| in either case, and not left in the
        //  export temp area, where the bundle is built under this same name.
        //
        //  Exports can overlap (an immediate one and the export scan), so two
        //  can look for a name for the same destination before either bundle
        //  exists. The claim is what keeps them apart: it is checked and taken
        //  in one synchronous step, before the stats, so no other export here
        //  can take the name while we look. Claims are by basename alone
        //  because the temp area is shared by every destination, and two
        //  destinations can have the same basename. The caller releases the
        //  claim with releaseBundleName() once the bundle is in outbound or
        //  has failed to get there.
        //
        const EXT_SUFFIXES = '0123456789abcdefghijklmnopqrstuvwxyz'.split('');
        let fileName = `${basename}.${moment().format('dd').toLowerCase()}`;
        const absent = (p, next) =>
            fs.stat(p, err => next(Boolean(err && 'ENOENT' === err.code)));
        async.detectSeries(
            EXT_SUFFIXES,
            (suffix, callback) => {
                const checkFileName = fileName + suffix;
                const key = checkFileName.toLowerCase();
                if (self.claimedBundleNames.has(key)) {
                    return callback(null, false);
                }
                //  Claimed before looking, and given back if the name turns
                //  out to be taken: while we hold it, no other export here
                //  can take it and put a bundle in outbound under it.
                self.claimedBundleNames.add(key);
                const candidates = [
                    paths.join(basePath, checkFileName),
                    paths.join(basePath, checkFileName.toUpperCase()),
                ];
                if (self.exportTempDir) {
                    candidates.push(paths.join(self.exportTempDir, checkFileName));
                }
                async.everySeries(
                    candidates,
                    (p, nextCandidate) => absent(p, free => nextCandidate(null, free)),
                    (err, allAbsent) => {
                        if (!allAbsent) {
                            self.claimedBundleNames.delete(key);
                        }
                        return callback(null, allAbsent);
                    }
                );
            },
            (err, finalSuffix) => {
                if (finalSuffix) {
                    return cb(null, paths.join(basePath, fileName + finalSuffix));
                }

                return cb(new Error('Could not acquire a bundle filename!'));
            }
        );
    };

    //  Gives back a name getOutgoingBundleFileName() claimed.
    this.releaseBundleName = function (bundlePath) {
        self.claimedBundleNames.delete(paths.basename(bundlePath).toLowerCase());
    };

    this.prepareMessage = function (message, options) {
        //
        //  Set various FTN kludges/etc.
        //
        const localAddress = new Address(options.network.localAddress); //  ensure we have an Address obj not a string version

        //  :TODO: create Address.toMeta() / similar
        message.meta.FtnProperty = message.meta.FtnProperty || {};
        //  A message loaded back from the database has a repeated meta value
        //  as an array and a single one as a string, whatever the kludge.
        //  Give it the shape a freshly parsed message has.
        message.meta.FtnKludge = ftnUtil.normalizeKludges(message.meta.FtnKludge || {});

        message.meta.FtnProperty.ftn_orig_node = localAddress.node;
        message.meta.FtnProperty.ftn_orig_network = localAddress.net;
        message.meta.FtnProperty.ftn_cost = 0;
        message.meta.FtnProperty.ftn_msg_orig_node = localAddress.node;
        message.meta.FtnProperty.ftn_msg_orig_net = localAddress.net;

        const destAddress = options.routeAddress || options.destAddress;
        message.meta.FtnProperty.ftn_dest_node = destAddress.node;
        message.meta.FtnProperty.ftn_dest_network = destAddress.net;

        if (destAddress.zone) {
            message.meta.FtnProperty.ftn_dest_zone = destAddress.zone;
        }
        if (destAddress.point) {
            message.meta.FtnProperty.ftn_dest_point = destAddress.point;
        }

        if (options.relay) {
            //
            //  A relayed message is someone else's: its own tear line and
            //  origin are already in the stored body (appendTearAndOrigin() put
            //  them back on import) and stay its only trailer. Drop the
            //  ftn_tear_line / ftn_origin properties the import also stored, or
            //  the packet writer would append them a second time, and add none
            //  of ours. Only this export's copy of the message is changed.
            //
            delete message.meta.FtnProperty.ftn_tear_line;
            delete message.meta.FtnProperty.ftn_origin;
        } else {
            //  tear line and origin can both go in EchoMail & NetMail
            message.meta.FtnProperty.ftn_tear_line = ftnUtil.getTearLine();
            message.meta.FtnProperty.ftn_origin = ftnUtil.getOrigin(localAddress);
        }

        let ftnAttribute = ftnMailPacket.Packet.Attribute.Local; //  message from our system

        const config = Config();
        if (self.isNetMailMessage(message)) {
            //
            //  Set route and message destination properties -- they may differ
            //
            message.meta.FtnProperty.ftn_msg_dest_node = options.destAddress.node;
            message.meta.FtnProperty.ftn_msg_dest_net = options.destAddress.net;

            ftnAttribute |= ftnMailPacket.Packet.Attribute.Private;

            //
            //  NetMail messages need a FRL-1005.001 "Via" line
            //  http://ftsc.org/docs/frl-1005.001
            //
            //  :TODO:  We need to do this when FORWARDING NetMail
            /*
            if(_.isString(message.meta.FtnKludge.Via)) {
                message.meta.FtnKludge.Via = [ message.meta.FtnKludge.Via ];
            }
            message.meta.FtnKludge.Via = message.meta.FtnKludge.Via || [];
            message.meta.FtnKludge.Via.push(ftnUtil.getVia(options.network.localAddress));
            */

            //
            //  We need to set INTL, and possibly FMPT and/or TOPT
            //  See http://ftsc.org/docs/fts-4001.001
            //
            message.meta.FtnKludge.INTL = ftnUtil.getIntl(
                options.destAddress,
                localAddress
            );

            if (_.isNumber(localAddress.point) && localAddress.point > 0) {
                message.meta.FtnKludge.FMPT = localAddress.point;
            }

            if (_.isNumber(options.destAddress.point) && options.destAddress.point > 0) {
                message.meta.FtnKludge.TOPT = options.destAddress.point;
            }
        } else {
            //
            //  Set appropriate attribute flag for export type
            //
            switch (this.getExportType(options.nodeConfig)) {
                case 'crash':
                    ftnAttribute |= ftnMailPacket.Packet.Attribute.Crash;
                    break;
                case 'hold':
                    ftnAttribute |= ftnMailPacket.Packet.Attribute.Hold;
                    break;
                //  :TODO: Others?
            }

            //
            //  EchoMail requires some additional properties & kludges
            //
            message.meta.FtnProperty.ftn_area =
                config.messageNetworks.ftn.areas[message.areaTag].tag;

            //
            //  When exporting messages, we should create/update SEEN-BY
            //  with remote address(s) we are exporting to.
            //
            //
            //  The scans read the area's links before they get here, and
            //  leave the area when the subscriptions cannot be read; should
            //  that happen between there and here, SEEN-BY names the
            //  configured links.
            //
            const areaConfig = config.messageNetworks.ftn.areas[message.areaTag];
            let areaLinks;
            try {
                areaLinks = ftnAreaLinks.echoLinksOf(areaConfig);
            } catch (err) {
                areaLinks = ftnAreaLinks.configuredEchoLinks(areaConfig);
            }
            const seenByAdditions = [`${localAddress.net}/${localAddress.node}`].concat(
                areaLinks
            );
            message.meta.FtnProperty.ftn_seen_by = ftnUtil.getUpdatedSeenByEntries(
                message.meta.FtnProperty.ftn_seen_by,
                seenByAdditions
            );

            //
            //  And create/update PATH for ourself
            //
            message.meta.FtnKludge.PATH = ftnUtil.getUpdatedPathEntries(
                message.meta.FtnKludge.PATH,
                localAddress
            );

            //
            //  A message sent again because its link asked (%RESCAN) says
            //  so, with the address it is sent again from, so that the link
            //  can tell it from new mail and not pass it on (FSC-0057). Only
            //  this export's copy of the message is changed.
            //
            if (options.rescan) {
                message.meta.FtnKludge.RESCANNED = localAddress.toString('5D');
            }
        }

        message.meta.FtnProperty.ftn_attr_flags = ftnAttribute;

        //
        //  Additional kludges
        //
        //  Check for existence of MSGID as we may already have stored it from a previous
        //  export that failed to finish
        //
        if (!message.meta.FtnKludge.MSGID) {
            message.meta.FtnKludge.MSGID = ftnUtil.getMessageIdentifier(
                message,
                localAddress,
                message.isPrivate() // true = isNetMail
            );
        }

        message.meta.FtnKludge.TZUTC = ftnUtil.getUTCTimeZoneOffset();

        //
        //  According to FSC-0046:
        //
        //  "When a Conference Mail processor adds a TID to a message, it may not
        //  add a PID. An existing TID should, however, be replaced. TIDs follow
        //  the same format used for PIDs, as explained above."
        //
        message.meta.FtnKludge.TID = ftnUtil.getProductIdentifier();

        //
        //  Determine CHRS and actual internal encoding name. If the message has an
        //  explicit encoding set, use it. Otherwise, try to preserve any CHRS/encoding already set.
        //
        let encoding =
            options.nodeConfig.encoding ||
            config.scannerTossers.ftn_bso.packetMsgEncoding ||
            'utf8';
        const explicitEncoding = _.get(message.meta, 'System.explicit_encoding');
        if (explicitEncoding) {
            encoding = explicitEncoding;
        } else if (message.meta.FtnKludge.CHRS) {
            const encFromChars = ftnUtil.getExportEncodingFromCharacterSet(
                message.meta.FtnKludge.CHRS,
                message
            );
            if (encFromChars) {
                encoding = encFromChars;
            }
        }

        //
        //  Ensure we ended up with something useable. If not, back to utf8!
        //
        if (!iconv.encodingExists(encoding)) {
            Log.debug({ encoding: encoding }, 'Unknown encoding. Falling back to utf8');
            encoding = 'utf8';
        }

        options.encoding = encoding; //  save for later
        message.meta.FtnKludge.CHRS =
            ftnUtil.getCharacterSetIdentifierByEncoding(encoding);
    };

    this.setReplyKludgeFromReplyToMsgId = function (message, cb) {
        self.getReplyKludgeValue(message, (err, msgIdVal) => {
            if (undefined !== msgIdVal) {
                //  got a MSGID - create a REPLY
                message.meta.FtnKludge.REPLY = msgIdVal;
            }
            return cb(null); //  this method always passes
        });
    };

    //
    //  The REPLY kludge |message| should carry: the MSGID of the message it
    //  answers (|message.replyToMsgId|), or undefined when there is none.
    //  Reads only the database, so one lookup serves every destination the
    //  message is exported to. Always calls back without an error.
    //
    this.getReplyKludgeValue = function (message, cb) {
        if (0 === message.replyToMsgId) {
            return cb(null); //  nothing to do
        }

        Message.getMetaValuesByMessageId(
            message.replyToMsgId,
            'FtnKludge',
            'MSGID',
            (err, msgIdVal) => {
                if (err) {
                    return cb(null);
                }

                //  one MSGID per message; an older import may have stored two
                if (Array.isArray(msgIdVal)) {
                    msgIdVal = msgIdVal[0];
                }
                //  This was an assert. Thrown inside the lookup's callback, it
                //  was caught there and the callback called again with the
                //  error, so its only effect was no REPLY. Say so instead of
                //  throwing.
                if (!_.isString(msgIdVal)) {
                    Log.warn(
                        { replyToMsgId: message.replyToMsgId, type: typeof msgIdVal },
                        'MSGID of the replied-to message is not a string; no REPLY kludge'
                    );
                    return cb(null);
                }
                return cb(null, msgIdVal);
            }
        );
    };

    //  check paths, Addresses, etc.
    this.isAreaConfigValid = function (areaConfig) {
        if (
            !areaConfig ||
            !_.isString(areaConfig.tag) ||
            !_.isString(areaConfig.network)
        ) {
            return false;
        }

        if (_.isString(areaConfig.uplinks)) {
            areaConfig.uplinks = areaConfig.uplinks.split(' ');
        }

        if (Array.isArray(areaConfig.uplinks)) {
            return true;
        }

        //
        //  No |uplinks| at all is no configured link, which is how
        //  auto_area_create writes an area: it is still an area to export
        //  when a node has subscribed to it (#752). With nobody subscribed
        //  it stays what it was, an area that is not exported.
        //
        if (undefined !== areaConfig.uplinks) {
            return false;
        }
        try {
            return ftnAreaLinks.hasEchoSubscribers(areaConfig);
        } catch (err) {
            //  no caller reaches echoLinksForScan() for an area that is
            //  not valid, so this is where it is said
            Log.warn(
                { areaTag: areaConfig.tag, error: err.message },
                'FTN area subscriptions could not be read; area left for the next scan'
            );
            return false;
        }
    };

    //
    //  The links of an area for a scan that is about to export to them, or
    //  null when the subscriptions cannot be read. The caller then leaves
    //  the area for its next pass: going on with the configured links alone
    //  would move the area's watermark past mail its subscribers never got.
    //
    this.echoLinksForScan = function (areaTag, areaConfig) {
        try {
            return ftnAreaLinks.echoLinksOf(areaConfig);
        } catch (err) {
            Log.warn(
                { areaTag, error: err.message },
                'FTN area subscriptions could not be read; area left for the next scan'
            );
            return null;
        }
    };

    this.hasValidConfiguration = function ({ shouldLog = false } = {}) {
        const hasNodes = _.has(this, 'moduleConfig.nodes');
        const hasAreas = _.has(Config(), 'messageNetworks.ftn.areas');

        if (!hasNodes && !hasAreas) {
            if (shouldLog) {
                Log.warn(
                    {
                        'scannerTossers.ftn_bso.nodes': hasNodes,
                        'messageNetworks.ftn.areas': hasAreas,
                    },
                    'Missing one or more required configuration blocks'
                );
            }
            return false;
        }

        //  Half-configured installs (only one of the two blocks present) used
        //  to silently no-op for export and could crash record() on the next
        //  posted message; surface the gap explicitly so operators can fix it.
        if (hasNodes && !hasAreas) {
            if (shouldLog) {
                Log.warn(
                    'scannerTossers.ftn_bso.nodes is configured but messageNetworks.ftn.areas is missing — EchoMail export disabled'
                );
            }
            return false;
        }
        if (!hasNodes && hasAreas) {
            if (shouldLog) {
                Log.warn(
                    'messageNetworks.ftn.areas is configured but scannerTossers.ftn_bso.nodes is missing — no uplinks available'
                );
            }
            return false;
        }

        return true;
    };

    //
    //  Is this system configured to receive file echoes, regardless of whether
    //  it carries any *message* areas?
    //
    //  TIC processing needs nodes{} and ticAreas{} and nothing else. It has no
    //  relationship to messageNetworks.ftn.areas, which describes EchoMail.
    //
    this.hasTicConfiguration = function () {
        return (
            _.has(this, 'moduleConfig.nodes') &&
            !_.isEmpty(_.get(Config(), 'scannerTossers.ftn_bso.ticAreas'))
        );
    };

    this.parseScheduleString = function (schedStr) {
        return parseScanTossSchedule(schedStr);
    };

    //
    //  Watermarks are keyed by (scan_toss, area_tag). The export scan uses
    //  ScanToss.Export; the relay scan (performEchoMailRelayExport) keeps its
    //  own under ScanToss.Relay so the two never move each other.
    //
    this.getAreaLastScanId = function (areaTag, scanToss, cb) {
        const sql = `SELECT message_id
            FROM message_area_last_scan
            WHERE scan_toss = ? AND area_tag = ?
            LIMIT 1;`;

        try {
            const row = msgDb.prepare(sql).get(scanToss, areaTag);
            return cb(null, row ? row.message_id : 0);
        } catch (err) {
            return cb(err);
        }
    };

    this.setAreaLastScanId = function (areaTag, scanToss, lastScanId, cb) {
        const sql = `REPLACE INTO message_area_last_scan (scan_toss, area_tag, message_id)
            VALUES (?, ?, ?);`;

        try {
            msgDb.prepare(sql).run(scanToss, areaTag, lastScanId);
            return cb(null);
        } catch (err) {
            return cb(err);
        }
    };

    //
    //  True when |areaTag| has never been scanned under |scanToss|.
    //
    //  getAreaLastScanId() cannot answer this: it reports 0 both for "never
    //  scanned" and for "scanned, nothing seen yet", and the relay scan has to
    //  tell them apart. A relay watermark that starts at 0 selects every
    //  message ever imported into the area -- see seedRelayScanId().
    //
    this.isAreaScanUnset = function (areaTag, scanToss) {
        const sql = `SELECT 1 AS present
            FROM message_area_last_scan
            WHERE scan_toss = ? AND area_tag = ?
            LIMIT 1;`;
        return !msgDb.prepare(sql).get(scanToss, areaTag);
    };

    //
    //  Start relaying from *now* rather than from the beginning of time.
    //
    //  The relay scan selects imported messages above its watermark. On an
    //  established board the entire message base is imported messages, so a
    //  watermark starting at 0 would offer years of history to a link that has
    //  never asked for it -- and, since a destination has only 36 bundle names
    //  per day (getOutgoingBundleFileName), would likely stall part way through
    //  and retry the same pile every scan.
    //
    //  So on first sight of an area, record where it is and export nothing.
    //  Mail imported from here on is relayed; anything already in the base is
    //  treated as history.
    //
    this.seedRelayScanId = function (areaTag, scanToss, cb) {
        let maxId = 0;
        try {
            const row = msgDb
                .prepare(
                    `SELECT MAX(message_id) AS max_id FROM message WHERE area_tag = ?;`
                )
                .get(areaTag);
            maxId = (row && row.max_id) || 0;
        } catch (err) {
            return cb(err);
        }

        Log.info(
            { areaTag, scanToss, lastScanId: maxId },
            'EchoMail relay: first scan of this area for this uplink; starting from current mail'
        );
        return this.setAreaLastScanId(areaTag, scanToss, maxId, err => cb(err, maxId));
    };

    //
    //  Node configuration for |addr|, or undefined when none matches.
    //
    //  nodes{} keys are FTN patterns and more than one can match a given
    //  address. The *most specific* match wins -- see
    //  Address.findBestPatternMatch(). First-match-wins would let a catch-all
    //  such as "21:*" shadow a specific "21:1/100" block purely by virtue of
    //  appearing first in config.hjson, which among other things would drop
    //  that node's packetPassword.
    //
    this.getNodeConfigByAddress = function (addr) {
        addr = _.isString(addr) ? Address.fromString(addr) : addr;
        if (!addr) {
            return undefined;
        }

        const best = Address.findBestPatternMatch(this.moduleConfig.nodes, addr);
        return best ? best.value : undefined;
    };

    //
    //  The checks an inbound packet header must pass before anything in the
    //  packet is acted on -- by the import, or by the read-only scan that
    //  creates areas ahead of it. One place, so the two cannot drift apart:
    //  a packet whose messages the import would refuse must not be able to
    //  create areas on its way past.
    //
    //  * addressed to one of our networks
    //  * when the sending node has a packetPassword configured, the packet
    //    carries it (case-insensitive, as FTS-0001 passwords are)
    //
    //  Returns { networkName } or { error }.
    //
    this.validatePacketHeader = function (packetHeader) {
        const networkName = self.getNetworkNameByAddress(packetHeader.destAddress);
        if (!_.isString(networkName)) {
            const addrString = new Address(packetHeader.destAddress).toString();
            return {
                error: Errors.Invalid(
                    `No local configuration for packet addressed to ${addrString}`
                ),
            };
        }

        const originAddr = new Address(packetHeader.origAddress);
        const nodeConfig = self.getNodeConfigByAddress(originAddr);
        if (nodeConfig && nodeConfig.packetPassword) {
            const expected = nodeConfig.packetPassword.toUpperCase();
            const actual = (packetHeader.password || '').toUpperCase();
            if (expected !== actual) {
                return {
                    error: Errors.AccessDenied(
                        `Packet password mismatch from ${originAddr.toString()}`
                    ),
                };
            }
        }

        return { networkName };
    };

    this.exportNetMailMessagePacket = function (message, exportOpts, cb) {
        //
        //  For NetMail, we always create a *single* packet per message.
        //
        async.series(
            [
                function generalPrep(callback) {
                    self.prepareMessage(message, exportOpts);

                    return self.setReplyKludgeFromReplyToMsgId(message, callback);
                },
                function createPacket(callback) {
                    return self.writeNetMailPacket(message, exportOpts, callback);
                },
            ],
            err => {
                return cb(err);
            }
        );
    };

    //
    //  Write |message|, already prepared, as the only message of a packet for
    //  |exportOpts.routeAddress| in the export temp area. The packet's name is
    //  left in |exportOpts.pktFileName|.
    //
    this.writeNetMailPacket = function (message, exportOpts, cb) {
        async.series(
            [
                function createPacket(callback) {
                    const packet = new ftnMailPacket.Packet();

                    const packetHeader = new ftnMailPacket.PacketHeader(
                        exportOpts.network.localAddress,
                        exportOpts.routeAddress,
                        exportOpts.nodeConfig.packetType
                    );

                    packetHeader.password = exportOpts.nodeConfig.packetPassword || '';

                    //  use current message ID for filename seed
                    exportOpts.pktFileName = self.getOutgoingPacketFileName(
                        self.exportTempDir,
                        message.messageId,
                        false, //  createTempPacket=false
                        exportOpts.fileCase
                    );

                    const ws = fs.createWriteStream(exportOpts.pktFileName);
                    ws.once('error', callback);

                    packet.writeHeader(ws, packetHeader);

                    packet.getMessageEntryBuffer(message, exportOpts, (err, msgBuf) => {
                        if (err) {
                            return callback(err);
                        }

                        ws.write(msgBuf);

                        packet.writeTerminator(ws);

                        ws.end();
                        ws.once('finish', () => {
                            return callback(null);
                        });
                    });
                },
            ],
            err => {
                return cb(err);
            }
        );
    };

    //
    //  An EchoMail destination for one export call: the uplink, what to write
    //  for it, and where. |logInfo| ({ areaTag, network }) goes on its log
    //  lines.
    //
    //  An uplink that no nodes{} entry matches gets the defaults of an empty
    //  one: bare packets, no packet password, the default export type. Being
    //  named in the area's uplinks is what says mail goes there. It used to
    //  get no destination at all, and nothing said so: the scan logged a
    //  complete export and moved its pointer past mail that was never written
    //  (#1444).
    //
    this.createEchoMailDestination = function (
        uplink,
        networkName,
        logInfo,
        { relay = false } = {}
    ) {
        const nodeConfig = self.getNodeConfigByAddress(uplink) || {};

        const exportOpts = {
            nodeConfig,
            network: self.getNetworkConfig(networkName),
            destAddress: Address.fromString(uplink),
            networkName,
            fileCase: nodeConfig.fileCase || 'lower',
            relay,
        };

        if (_.isString(exportOpts.network.localAddress)) {
            exportOpts.network.localAddress = Address.fromString(
                exportOpts.network.localAddress
            );
        }

        return {
            uplink: uplink.toString(),
            nodeConfig,
            exportOpts,
            outgoingDir: self.getOutgoingEchoMailPacketDir(
                networkName,
                exportOpts.destAddress
            ),
            exportType: self.getExportType(nodeConfig),
            //  bundled packets keep their .pkt name; bare ones are written
            //  as .pk_ and renamed on the way into outbound
            createTempPacket:
                !_.isString(nodeConfig.archiveType) ||
                0 === nodeConfig.archiveType.length,
            logInfo: logInfo || {},
            writer: null,
            exportedFiles: null,
            error: null,
        };
    };

    //
    //  Path for a new packet for |dest| in the export temp area.
    //
    //  The name comes from getOutgoingPacketFileName(): a serial number hashed
    //  from the current millisecond and |messageId|, with nothing in it about
    //  the destination. Destinations are fed a message at a time, so two of
    //  them routinely open a packet for the same message in the same
    //  millisecond; they share this temp directory, and later possibly an
    //  outbound directory too (every node in a zone does). So a name already
    //  claimed in this process, present in the temp area, or present as a
    //  packet in |dest|'s outbound directory is passed over for the next
    //  serial up. Claims are released when the export call that made them
    //  completes.
    //
    //  A per-destination temp subdirectory would also keep the temp names
    //  apart, but not the outbound ones; and bundles are built from the temp
    //  area itself, with bare packet names (see deliverEchoMailPackets()).
    //
    this.allocateEchoMailPacketPath = function (dest, messageId, claimed) {
        const proposed = self.getOutgoingPacketFileName(
            self.exportTempDir,
            messageId,
            dest.createTempPacket,
            dest.exportOpts.fileCase
        );
        const ext = paths.extname(proposed);
        let serial = parseInt(paths.basename(proposed, ext), 16);

        const nameFor = n => {
            const stem = `0000000${(n >>> 0).toString(16)}`.substr(-8);
            return 'upper' === dest.exportOpts.fileCase ? stem.toUpperCase() : stem;
        };
        const taken = stem => {
            const key = stem.toLowerCase();
            if (self.claimedPacketStems.has(key)) {
                return true;
            }
            const candidates = [
                paths.join(self.exportTempDir, `${key}.pk_`),
                paths.join(self.exportTempDir, `${key}.pkt`),
                paths.join(self.exportTempDir, `${key.toUpperCase()}.PK_`),
                paths.join(self.exportTempDir, `${key.toUpperCase()}.PKT`),
                paths.join(dest.outgoingDir, `${key}.pkt`),
                paths.join(dest.outgoingDir, `${key.toUpperCase()}.PKT`),
            ];
            return candidates.some(p => fs.existsSync(p));
        };

        let stem = nameFor(serial);
        //  bounded only to be safe: each step is one more existing file
        for (let i = 0; i < 0x10000 && taken(stem); ++i) {
            stem = nameFor(++serial);
        }

        self.claimedPacketStems.add(stem.toLowerCase());
        claimed.push(stem.toLowerCase());
        return paths.join(self.exportTempDir, `${stem}${ext}`);
    };

    //
    //  Export EchoMail to several destinations, loading and flagging each
    //  message once however many of them it goes to.
    //
    //  |destinations| come from createEchoMailDestination(), all of one
    //  network (it supplies our local address, and so the MSGID). |items| are
    //  [ { uuid, destinations } ], in the order messages are to be written;
    //  each item names the destinations that message goes to, so every
    //  destination's messages keep their relative order.
    //
    //  Each destination ends up with |error| set or not. One failing does not
    //  stop the others: it is skipped for the rest of the call and gets
    //  nothing delivered. Calls back with no error of its own; the caller
    //  decides what a failed destination means for it.
    //
    //  |options.trackPending|: record, with each message's Exported bit, every
    //  destination it is for as pending (System/ftn_export_pending, one row per
    //  uplink), and clear a destination's rows once its packets are delivered.
    //  What is left names exactly the uplinks still owed the message, for the
    //  export scan to retry; see performEchoMailExport(). Relay does not use
    //  it: it retries from a watermark per uplink.
    //
    this.exportEchoMailToDestinations = function (destinations, items, cb, options) {
        const claimed = [];
        async.series(
            [
                callback =>
                    self.writeEchoMailPackets(
                        destinations,
                        items,
                        claimed,
                        callback,
                        options
                    ),
                callback =>
                    self.deliverEchoMailDestinations(destinations, callback, options),
            ],
            () => {
                claimed.forEach(stem => self.claimedPacketStems.delete(stem));
                return cb(null, destinations);
            }
        );
    };

    this.writeEchoMailPackets = function (destinations, items, claimed, cb, options) {
        async.eachSeries(
            destinations,
            (dest, nextDest) => {
                fse.mkdirs(dest.outgoingDir, err => {
                    dest.error = err || null;
                    return nextDest();
                });
            },
            () => self.packetiseEchoMail(destinations, items, claimed, cb, options)
        );
    };

    //
    //  Deliver what writeEchoMailPackets() wrote. Destinations that are the
    //  same bundled uplink (one per area in the export scan) share one bundle,
    //  as there are only 36 bundle names per uplink per day.
    //
    this.deliverEchoMailDestinations = function (destinations, cb, options) {
        const onDestinationDone =
            (options && options.onDestinationDone) || ((dest, next) => next());
        const trackPending = true === (options && options.trackPending);

        //  A destination that got nothing: say so, with enough to act on -- a
        //  bare err.message here read as an unattributed SQL or fs complaint
        //  with no hint that mail had gone missing -- and remove the packets
        //  written for it, which will never be delivered.
        const finishFailed = (dest, next) => {
            Log.error(
                {
                    uplink: dest.uplink,
                    areaTag: dest.logInfo.areaTag,
                    network: dest.logInfo.network,
                    error: dest.error.message,
                },
                'Failed exporting EchoMail to uplink!'
            );
            if (!dest.writer) {
                return next();
            }
            try {
                return dest.writer.discard(next);
            } catch (e) {
                Log.warn(
                    { uplink: dest.uplink, error: e.message },
                    'Could not remove undelivered FTN packets'
                );
                return next();
            }
        };

        const finishDestination = (dest, next) => {
            if (!dest.error) {
                if (trackPending) {
                    //  normally all cleared packet by packet
                    self.clearEchoMailExportPending(dest, dest.pendingMessageIds || []);
                }
                return onDestinationDone(dest, () => next());
            }
            finishFailed(dest, () => onDestinationDone(dest, () => next()));
        };

        //  One that has already failed has nothing to put in a bundle.
        const groups = Object.values(
            _.groupBy(destinations, dest =>
                !dest.error && self.archUtil.haveArchiver(dest.nodeConfig.archiveType)
                    ? `${dest.exportOpts.networkName} ${dest.uplink}`
                    : `#${destinations.indexOf(dest)}`
            )
        );

        //  One group at a time, so that one export call runs one archiver at a
        //  time. Bundle names do not depend on it: getOutgoingBundleFileName()
        //  claims each one, which also keeps apart export calls that run at
        //  the same time.
        //
        //  |onDestinationDone| runs as each one is finished with, delivered or
        //  failed, before the next group starts: relay records a destination's
        //  progress there, as soon as its packets are out.
        async.eachSeries(
            groups,
            (group, nextGroup) => {
                const [first] = group;
                const done = onceDeferred(() =>
                    async.eachSeries(group, finishDestination, () => nextGroup())
                );

                if (first.error) {
                    return done();
                }
                if (trackPending) {
                    //  A packet in outbound is delivered whatever happens to
                    //  the next one: a partial failure leaves owed only what
                    //  did not go out.
                    first.onPacketsDelivered = files =>
                        group.forEach(dest =>
                            self.clearEchoMailExportPending(
                                dest,
                                dest.writer ? dest.writer.messageIdsIn(files) : []
                            )
                        );
                }
                const finish = err => {
                    group.forEach(dest => {
                        dest.error = err || null;
                    });
                    return done();
                };
                try {
                    self.deliverEchoMailPackets(
                        first,
                        group.flatMap(dest => dest.exportedFiles || []),
                        finish
                    );
                } catch (e) {
                    return finish(e);
                }
            },
            () => cb(null)
        );
    };

    //
    //  Write |items| into packets in the temp area, one message at a time: a
    //  message is loaded once, prepared separately for each destination it goes
    //  to (from its own copy, so nothing one destination's prepareMessage()
    //  does is seen by another), and then its Exported bit and MSGID are
    //  stored together in one transaction -- before any packet carrying it can
    //  reach outbound, which only happens once this has finished.
    //
    //  Leaves each healthy destination's packet paths in |dest.exportedFiles|.
    //
    this.packetiseEchoMail = function (destinations, items, claimed, cb, options) {
        const trackPending = true === (options && options.trackPending);
        destinations.forEach(dest => {
            dest.writer = new FtnPacketWriter({
                targetSize: self.moduleConfig.packetTargetByteSize,
                createHeader: () => {
                    const packetHeader = new ftnMailPacket.PacketHeader(
                        dest.exportOpts.network.localAddress,
                        dest.exportOpts.destAddress,
                        dest.exportOpts.nodeConfig.packetType
                    );
                    packetHeader.password =
                        dest.exportOpts.nodeConfig.packetPassword || '';
                    return packetHeader;
                },
                allocatePacketPath: messageId =>
                    self.allocateEchoMailPacketPath(dest, messageId, claimed),
            });
        });

        async.eachSeries(
            items,
            (item, nextItem) => {
                return self.exportEchoMailItem(item, () => nextItem(), { trackPending });
            },
            () => {
                async.eachSeries(
                    destinations,
                    (dest, nextDest) => {
                        if (dest.error) {
                            return nextDest(); //  discarded in deliver
                        }
                        const next = onceDeferred(nextDest);
                        try {
                            dest.writer.finish((err, files) => {
                                dest.error = err || null;
                                dest.exportedFiles = files;
                                return next();
                            });
                        } catch (e) {
                            dest.error = e;
                            return next();
                        }
                    },
                    () => cb(null)
                );
            }
        );
    };

    this.exportEchoMailItem = function (item, cb, options) {
        const trackPending = true === (options && options.trackPending);
        const targets = item.destinations.filter(dest => !dest.error);
        if (0 === targets.length) {
            return cb(); //  everyone it was for has failed; do not even load it
        }

        const failAll = (dests, err) => {
            dests.forEach(dest => {
                dest.error = err;
            });
        };

        //  Called back once, and on a fresh stack, so nothing the next message
        //  does can unwind into this one's handlers.
        const done = onceDeferred(cb);

        //  Anything that throws while this message is being handled fails it
        //  for every destination it was for, as a load error does, and the
        //  export carries on. Every callback below runs through this: a throw
        //  must not escape into the database or async code that called it.
        const guarded =
            fn =>
            (...args) => {
                try {
                    return fn(...args);
                } catch (e) {
                    failAll(targets, e);
                    return done();
                }
            };

        const base = new Message();
        base.load(
            { uuid: item.uuid },
            guarded(err => {
                if (err) {
                    failAll(targets, err);
                    return done();
                }

                //  A message exported for the first time has no MSGID yet, and
                //  each destination's prepareMessage() would mint its own (the
                //  serial number is time-derived). Mint it once, here, so they
                //  all carry the same one; it is stored below with the
                //  Exported bit. A stored one -- from an earlier export that
                //  failed part way -- is kept, as prepareMessage() would keep
                //  it.
                const minted = self.mintEchoMailMsgId(
                    base,
                    targets[0].exportOpts.network.localAddress
                );

                self.getReplyKludgeValue(
                    base,
                    guarded((err, replyMsgId) => {
                        const handed = [];
                        let storeMsgId;

                        async.eachSeries(
                            targets,
                            guarded((dest, nextDest) => {
                                const message = cloneLoadedMessage(base);

                                //  Before load-once, the first destination to
                                //  take a message minted its MSGID and stored
                                //  it, and every later one re-loaded the
                                //  message, so the MSGID kludge came back where
                                //  the database returns it rather than
                                //  appended. No tosser or dupe checker depends
                                //  on kludge order (FTS-0004 and FTS-0009 treat
                                //  kludges as a set); this is here only so each
                                //  uplink's bytes match what it got before.
                                if (minted && handed.length > 0) {
                                    placeMsgIdAsLoaded(message.meta.FtnKludge);
                                }

                                try {
                                    self.prepareMessage(message, dest.exportOpts);
                                } catch (e) {
                                    dest.error = e;
                                    return nextDest();
                                }

                                if (undefined !== replyMsgId) {
                                    message.meta.FtnKludge.REPLY = replyMsgId;
                                }

                                dest.writer.append(
                                    message,
                                    dest.exportOpts,
                                    guarded(err => {
                                        if (err) {
                                            dest.error = err;
                                            return nextDest();
                                        }
                                        handed.push(dest);
                                        if (undefined === storeMsgId) {
                                            storeMsgId = message.meta.FtnKludge.MSGID;
                                        }
                                        return nextDest();
                                    })
                                );
                            }),
                            guarded(() => {
                                if (0 === handed.length) {
                                    return done();
                                }

                                //  OR the bit in rather than writing the value:
                                //  a relayed message already carries Imported,
                                //  and message_meta's UNIQUE key includes
                                //  meta_value, so a plain write leaves two rows
                                //  instead of a combined one. The MSGID is
                                //  stored as if we had imported the message,
                                //  for later reference (REPLY, dupe checks).
                                const metaValues = storeMsgId
                                    ? [
                                          {
                                              category: 'FtnKludge',
                                              name: 'MSGID',
                                              value: storeMsgId,
                                          },
                                      ]
                                    : [];

                                //  Every destination the message is for, not
                                //  only those it was handed to: one that has
                                //  already failed in this call is owed it too.
                                //  Written with the Exported bit, so that a
                                //  message the scan can no longer select
                                //  always says who is still owed it.
                                if (trackPending) {
                                    metaValues.push({
                                        category: 'System',
                                        name: Message.SystemMetaNames.FtnExportPending,
                                        value: item.destinations.map(d => d.uplink),
                                    });
                                }

                                base.setStateFlags0BitAndMeta(
                                    Message.StateFlags0.Exported,
                                    metaValues,
                                    guarded(err => {
                                        if (err) {
                                            //  Not recorded, so it must not go
                                            //  out: a retry would mint a second
                                            //  MSGID for it.
                                            failAll(handed, err);
                                        } else if (trackPending) {
                                            item.destinations.forEach(d => {
                                                d.pendingMessageIds =
                                                    d.pendingMessageIds || [];
                                                d.pendingMessageIds.push(base.messageId);
                                            });
                                        }
                                        return done();
                                    })
                                );
                            })
                        );
                    })
                );
            })
        );
    };

    //
    //  |dest| has delivered |messageIds|: it is no longer owed them.
    //
    //  Not in a transaction, deliberately: each statement is atomic on its
    //  own, and a row left behind costs one resend to this uplink, which is
    //  all a transaction could save. A failure is logged and does not fail the
    //  destination -- its packets are already in outbound.
    //
    this.clearEchoMailExportPending = function (dest, messageIds) {
        dest.clearedMessageIds = dest.clearedMessageIds || new Set();
        const ids = messageIds.filter(id => !dest.clearedMessageIds.has(id));
        ids.forEach(id => dest.clearedMessageIds.add(id));
        if (0 === ids.length) {
            return;
        }
        const CHUNK = 500; //  SQLite's host parameter limit
        try {
            for (let i = 0; i < ids.length; i += CHUNK) {
                const chunk = ids.slice(i, i + CHUNK);
                msgDb
                    .prepare(
                        `DELETE FROM message_meta
                        WHERE meta_category = 'System' AND meta_name = ?
                          AND meta_value = ?
                          AND message_id IN (${chunk.map(() => '?').join(',')});`
                    )
                    .run(Message.SystemMetaNames.FtnExportPending, dest.uplink, ...chunk);
            }
        } catch (err) {
            Log.error(
                {
                    uplink: dest.uplink,
                    areaTag: dest.logInfo.areaTag,
                    messages: ids.length,
                    error: err.message,
                },
                'EchoMail delivered, but could not record it; the next export scan will send it to this uplink again'
            );
        }
    };

    //
    //  Give |message| the MSGID prepareMessage() would give it, unless it has
    //  one. Returns true when one was minted.
    //
    this.mintEchoMailMsgId = function (message, localAddress) {
        //  prepareMessage() tests the kludges after normalizing them, so test
        //  the same way (on a copy: normalizing is done in place).
        const current = ftnUtil.normalizeKludges(
            Object.assign({}, message.meta.FtnKludge)
        ).MSGID;
        if (current) {
            return false;
        }

        message.meta.FtnKludge = message.meta.FtnKludge || {};
        message.meta.FtnKludge.MSGID = ftnUtil.getMessageIdentifier(
            message,
            new Address(localAddress),
            message.isPrivate() // true = isNetMail
        );
        return true;
    };

    //
    //  Bundle |exportedFileNames| for |dest| if it takes bundles, move them into
    //  its outbound directory, and reference them from its flow file.
    //
    //  |dest.onPacketsDelivered(packets)|, if set, is told as each of
    //  |exportedFileNames| is in outbound and referenced: a bare packet on its
    //  own, every packet at once when they went out in one bundle.
    //
    this.deliverEchoMailPackets = function (dest, exportedFileNames, cb) {
        const packetFiles = exportedFileNames;
        const exportOpts = dest.exportOpts;
        const outgoingDir = dest.outgoingDir;
        const exportType = dest.exportType;

        if (0 === exportedFileNames.length) {
            return cb(null);
        }

        //  Set once a bundle name is claimed: the claim is released, and the
        //  temp bundle removed if it did not reach outbound, however this ends.
        let claimedBundlePath = null;
        let tempBundlePath = null;

        async.waterfall(
            [
                function createArcMailBundle(callback) {
                    if (self.archUtil.haveArchiver(exportOpts.nodeConfig.archiveType)) {
                        //  :TODO: support bundleTargetByteSize:
                        //
                        //  Compress to a temp location then we'll move it in the next step
                        //
                        //  Note that we must use the *final* output dir for getOutgoingBundleFileName()
                        //  as it checks for collisions in bundle names!
                        //
                        self.getOutgoingBundleFileName(
                            outgoingDir,
                            exportOpts.network.localAddress,
                            exportOpts.destAddress,
                            (err, bundlePath) => {
                                if (err) {
                                    return callback(err);
                                }

                                claimedBundlePath = bundlePath;

                                //  adjust back to temp path (absolute: the
                                //  archiver runs from the temp area)
                                tempBundlePath = paths.resolve(
                                    self.exportTempDir,
                                    paths.basename(bundlePath)
                                );

                                //  Archivers add to an archive that is already
                                //  there, so start from nothing: a file at this
                                //  path can only be left over from this process.
                                fs.rm(tempBundlePath, { force: true }, err => {
                                    if (err) {
                                        return callback(err);
                                    }
                                    //  A throw here (an archiver entry that
                                    //  cannot be used, say) would otherwise
                                    //  leave this export, and its claim on
                                    //  the name, unfinished for good.
                                    //
                                    //  Packets are named relative to the
                                    //  temp area they are in, and the
                                    //  archiver run from there: most store
                                    //  the path of each file they are
                                    //  given, and a bundle must hold bare
                                    //  packet names. (Blue Wave and QWK
                                    //  packets are built the same way.)
                                    //
                                    try {
                                        self.archUtil.compressTo(
                                            exportOpts.nodeConfig.archiveType,
                                            tempBundlePath,
                                            exportedFileNames.map(f => paths.basename(f)),
                                            self.exportTempDir,
                                            err => {
                                                callback(err, [tempBundlePath]);
                                            }
                                        );
                                    } catch (e) {
                                        return callback(e);
                                    }
                                });
                            }
                        );
                    } else {
                        callback(null, exportedFileNames);
                    }
                },
                function moveFilesToOutgoing(exportedFileNames, callback) {
                    //  Every file is seen through before calling back, even
                    //  after one has failed: on an error the caller removes
                    //  this destination's packets from the temp area, and
                    //  must not do that under a move still under way (a
                    //  packet that would have gone out was deleted instead,
                    //  #1116), nor while a reference is still being written.
                    let firstErr = null;
                    async.each(
                        exportedFileNames,
                        (oldPath, fileDone) => {
                            const nextFile = err => {
                                firstErr = firstErr || err || null;
                                return fileDone();
                            };
                            //
                            //  Un-bundled packets are written to the temp area as
                            //  .pk_ (see |createTempPacket| in createEchoMailDestination);
                            //  give them their real .pkt extension on the way out.
                            //  Bundles already carry their final name.
                            //
                            //  Note that we deliberately do *not* write a BSO netmail
                            //  flow file (NNNNnnnn.?ut) for the un-bundled case:
                            //  FTS-5005.003 §3.1 gives those a one-to-one
                            //  correspondence with the destination address, so a node
                            //  can hold exactly one at a time, while a single export
                            //  may produce several packets (see packetTargetByteSize).
                            //  Reference files have no such limit, so everything --
                            //  bundle or bare packet -- ships as a reference.
                            //
                            const ext = paths.extname(oldPath);
                            let newPath;
                            if ('.pk_' === ext.toLowerCase()) {
                                //  |ext| is not lower cased above: paths.basename()
                                //  matches it case-sensitively, and a fileCase of
                                //  'upper' produces a .PK_ we must still strip.
                                const pktExt =
                                    'upper' === exportOpts.fileCase ? '.PKT' : '.pkt';
                                newPath = paths.join(
                                    outgoingDir,
                                    `${paths.basename(oldPath, ext)}${pktExt}`
                                );
                            } else {
                                newPath = paths.join(
                                    outgoingDir,
                                    paths.basename(oldPath)
                                );
                            }

                            const unqueueable = unqueueableOutboundPath(newPath, '^');
                            if (unqueueable) {
                                return nextFile(unqueueable);
                            }

                            fse.move(oldPath, newPath, err => {
                                if (err) {
                                    //  The packet is still in the temp
                                    //  area, so this export did not
                                    //  happen. Report it: the caller
                                    //  advances the area's last scan ID
                                    //  on a clean return, and doing that
                                    //  here is how a disk-full or
                                    //  permission error turns into mail
                                    //  nobody ever sees again. See #818.
                                    Log.error(
                                        {
                                            oldPath: oldPath,
                                            newPath: newPath,
                                            error: err.toString(),
                                        },
                                        'Failed moving temporary outbound file!'
                                    );

                                    return nextFile(err);
                                }

                                const flowFilePath = self.getOutgoingFlowFileName(
                                    outgoingDir,
                                    exportOpts.destAddress,
                                    'ref',
                                    exportType,
                                    exportOpts.fileCase
                                );

                                //  directive of '^' = delete file after transfer
                                self.flowFileAppendRefs(
                                    flowFilePath,
                                    [absoluteFlowRef(newPath)],
                                    '^',
                                    exportOpts.destAddress,
                                    err => {
                                        if (err) {
                                            //  Also fatal to this export, and
                                            //  less obvious than the move: the
                                            //  packet sits in outbound with no
                                            //  flow file referencing it, so the
                                            //  mailer never offers it and
                                            //  nothing cleans it up.
                                            //
                                            //  This includes a busy flow file,
                                            //  which is an ordinary outcome
                                            //  under concurrent sessions -- and
                                            //  swallowing it meant a node that
                                            //  was merely busy lost the mail
                                            //  permanently, because the scan ID
                                            //  moved on anyway.
                                            //
                                            //  Retrying re-packetises under a
                                            //  fresh name rather than
                                            //  re-referencing this one, so the
                                            //  cost of the failed attempt is an
                                            //  orphaned packet, not a duplicate
                                            //  send.
                                            Log.error(
                                                {
                                                    path: flowFilePath,
                                                    error: err.toString(),
                                                },
                                                'Failed appending flow reference record!'
                                            );
                                            return nextFile(err);
                                        }
                                        if (dest.onPacketsDelivered) {
                                            dest.onPacketsDelivered(
                                                packetFiles.includes(oldPath)
                                                    ? [oldPath]
                                                    : packetFiles
                                            );
                                        }
                                        nextFile();
                                    }
                                );
                            });
                        },
                        () => callback(firstErr)
                    );
                },
            ],
            err => {
                if (!claimedBundlePath) {
                    return cb(err || null);
                }

                //  Removed before the claim is released, so that no other
                //  export can be building a bundle at this path yet. After a
                //  successful move there is nothing left to remove.
                const release = () => {
                    self.releaseBundleName(claimedBundlePath);
                    return cb(err || null);
                };
                if (!err) {
                    //  The bundle is in outbound and referenced, so the
                    //  packets in it are not needed here any more. (After a
                    //  failure the caller discards them.)
                    return async.each(
                        packetFiles,
                        (file, nextFile) =>
                            fs.rm(file, { force: true }, rmErr => {
                                if (rmErr) {
                                    Log.warn(
                                        { path: file, error: rmErr.message },
                                        'Could not remove a bundled FTN packet'
                                    );
                                }
                                return nextFile();
                            }),
                        () => release()
                    );
                }
                fs.rm(tempBundlePath, { force: true }, rmErr => {
                    if (rmErr) {
                        Log.warn(
                            { path: tempBundlePath, error: rmErr.message },
                            'Could not remove an undelivered FTN bundle'
                        );
                    }
                    return release();
                });
            }
        );
    };

    //
    //  NetMail route for |dstAddr|, or undefined when none is configured.
    //
    //  routes{} keys are FTN patterns; the *most specific* match wins so that
    //  a catch-all "*" alongside a specific "21:*" behaves the same no matter
    //  which order they appear in config.hjson.
    //
    this.getNetMailRoute = function (dstAddr) {
        //
        //  Route full|wildcard -> full adddress/network lookup
        //
        const routes = _.get(Config(), 'scannerTossers.ftn_bso.netMail.routes');
        const best = Address.findBestPatternMatch(routes, dstAddr);
        return best ? best.value : undefined;
    };

    //
    //  Where to send NetMail for |destAddress|, and as whom.
    //
    //  1) A netMail.routes{} entry hands the message to another node for
    //     onward delivery: where we send is not where it is addressed.
    //  2) Otherwise, if |destAddress| is itself a node we are configured for,
    //     we deliver direct.
    //  3) Otherwise there is nowhere to send it. The export fails, and the
    //     sender is told rather than the message sitting unexplained.
    //
    //  Either way the *network* has to be settled, since it decides both the
    //  address we send from and the outbound directory we file under. A route
    //  may name one outright. Failing that it comes from the zone of the node
    //  being dialed, which is what picks the outbound directory anyway -- so
    //  the two cannot disagree. A nodes{} entry may also carry its own
    //  |network|, which is only needed when two networks share a zone.
    //
    this.getNetMailRouteInfoFromAddress = function (destAddress, options, cb) {
        if (_.isFunction(options)) {
            cb = options;
            options = {};
        }

        //  |options.direct|: straight to |destAddress|, whatever the routes say
        const route = options.direct ? undefined : this.getNetMailRoute(destAddress);

        let routeAddress;
        let networkName;
        let nodeConfig;
        let isRouted;

        if (route) {
            routeAddress = Address.fromString(route.address);
            if (!routeAddress) {
                return cb(
                    Errors.Invalid(
                        `NetMail route for ${destAddress.toString()} has an unusable address: "${
                            route.address
                        }"`
                    )
                );
            }
            networkName = route.network;
            nodeConfig = this.getNodeConfigByAddress(routeAddress);
            isRouted = true;
        } else {
            //
            //  Direct delivery, but only to a node we actually carry
            //  configuration for. Anything else has nowhere to go: filing a
            //  packet for a node we know nothing about would leave it in the
            //  spool indefinitely instead of telling the sender.
            //
            nodeConfig = this.getNodeConfigByAddress(destAddress);
            if (!nodeConfig) {
                return cb(
                    Errors.DoesNotExist(
                        `No NetMail route for ${destAddress.toString()}, and it is not a configured node`
                    )
                );
            }
            routeAddress = destAddress;
            isRouted = false;
        }

        networkName = networkName || _.get(nodeConfig, 'network');

        if (networkName) {
            const canonical = canonicalNetworkName(this.getNetworks(), networkName);
            if (!canonical) {
                return cb(
                    Errors.DoesNotExist(
                        `NetMail for ${destAddress.toString()} names network "${networkName}", which is not configured`
                    )
                );
            }
            networkName = canonical;
        } else {
            const { name, candidates } = resolveNetworkNameForZone(
                this.getNetworks(),
                this.getConfiguredDefaultNetwork(),
                routeAddress.zone
            );

            if (!name) {
                return cb(
                    Errors.DoesNotExist(
                        `No network configured for zone ${routeAddress.zone}, needed to reach ${routeAddress.toString()}`
                    )
                );
            }

            if (candidates.length > 1) {
                //  Resolvable, but only by falling back on defaultNetwork --
                //  say so, since the cost of guessing wrong is mail sent from
                //  the wrong address.
                Log.debug(
                    { zone: routeAddress.zone, candidates, using: name },
                    'More than one network claims this zone; set a "network" on the node to be explicit'
                );
            }

            networkName = name;
        }

        const config = nodeConfig || {
            packetType: '2+',
            encoding: Config().scannerTossers.ftn_bso.packetMsgEncoding,
        };

        return cb(null, { destAddress, routeAddress, networkName, config, isRouted });
    };

    //
    //  Everything a NetMail packet for |destAddress| needs to know about
    //  where it goes: the node we hand it to, as whom, and the directory it
    //  is filed in. cb(err, exportOpts, routeInfo)
    //
    this.getNetMailExportOptions = function (destAddress, options, cb) {
        if (_.isFunction(options)) {
            cb = options;
            options = {};
        }

        self.getNetMailRouteInfoFromAddress(destAddress, options, (err, routeInfo) => {
            if (err) {
                return cb(err);
            }

            const exportOpts = {
                nodeConfig: routeInfo.config,
                destAddress,
                routeAddress: routeInfo.routeAddress,
                fileCase: routeInfo.config.fileCase || 'lower',
                network: self.getNetworkConfig(routeInfo.networkName),
                networkName: routeInfo.networkName,
                exportType: self.getExportType(routeInfo.config),
            };

            if (!exportOpts.network) {
                return cb(
                    Errors.DoesNotExist(
                        `No configuration found for network ${routeInfo.networkName}`
                    )
                );
            }

            //
            //  The packet is filed for the node we will *dial*, not the
            //  message's final recipient. For routed NetMail those differ, and
            //  when they differ by zone they resolve to different outbound
            //  directories -- so using destAddress here filed cross-zone
            //  routed mail in a directory the mailer never looks in when
            //  calling the uplink (issue #734). |routeAddress| is
            //  |destAddress| when the message is unrouted.
            //
            exportOpts.outgoingDir = self.getOutgoingEchoMailPacketDir(
                exportOpts.networkName,
                exportOpts.routeAddress
            );

            return cb(null, exportOpts, routeInfo);
        });
    };

    //
    //  Move the packet written by writeNetMailPacket() into the outbound of
    //  the node it is routed to and reference it from that node's flow file.
    //  The packet's final path is left in |exportOpts.exportedToPath|.
    //
    //  A packet that was moved but could not be referenced (a busy node, a
    //  flow file that could not be written) is removed again: in the outbound
    //  with nothing pointing at it, it would never be sent, and whatever
    //  tries again writes a packet of its own.
    //
    this.queueNetMailPacket = function (exportOpts, cb) {
        let moved = false;
        async.series(
            [
                function moveToOutgoing(callback) {
                    const newExt = exportOpts.fileCase === 'lower' ? '.pkt' : '.PKT';
                    exportOpts.exportedToPath = paths.join(
                        exportOpts.outgoingDir,
                        `${paths.basename(
                            exportOpts.pktFileName,
                            paths.extname(exportOpts.pktFileName)
                        )}${newExt}`
                    );

                    const unqueueable = unqueueableOutboundPath(
                        exportOpts.exportedToPath,
                        '^'
                    );
                    if (unqueueable) {
                        return callback(unqueueable);
                    }

                    return fse.move(
                        exportOpts.pktFileName,
                        exportOpts.exportedToPath,
                        err => {
                            moved = !err;
                            return callback(err);
                        }
                    );
                },
                function prepareFloFile(callback) {
                    const flowFilePath = self.getOutgoingFlowFileName(
                        exportOpts.outgoingDir,
                        exportOpts.routeAddress,
                        'ref',
                        exportOpts.exportType,
                        exportOpts.fileCase
                    );

                    return self.flowFileAppendRefs(
                        flowFilePath,
                        [absoluteFlowRef(exportOpts.exportedToPath)],
                        '^',
                        exportOpts.routeAddress,
                        callback
                    );
                },
            ],
            err => {
                if (!err || !moved) {
                    return cb(err);
                }
                fs.unlink(exportOpts.exportedToPath, unlinkErr => {
                    if (unlinkErr && 'ENOENT' !== unlinkErr.code) {
                        Log.warn(
                            {
                                path: exportOpts.exportedToPath,
                                error: unlinkErr.message,
                            },
                            'Could not remove a NetMail packet that was not queued'
                        );
                    }
                    return cb(err);
                });
            }
        );
    };

    //
    //  NetMail in transit (#1463): a NetMail that arrives here for another
    //  system and is passed on instead of being stored.
    //
    //  Off unless a nodes{} entry has `routeNetMail`:
    //
    //  * true      pass on, whichever inbound the packet came through, as
    //              other tossers do for NetMail
    //  * "secure"  pass on only what an authenticated node sent: the packet
    //              came over a password-protected session (the secure
    //              inbound), or the sending node has a packetPassword, which
    //              validatePacketHeader() has checked by now
    //
    //  Like every nodes{} option the entry is found by pattern, most specific
    //  first, so a wildcard entry speaks for every node it matches.
    //
    this.getRouteNetMailMode = function (nodeConfig) {
        const value = _.get(nodeConfig, 'routeNetMail');
        if (true === value) {
            return 'any';
        }
        return _.isString(value) && 'secure' === value.trim().toLowerCase()
            ? 'secure'
            : undefined;
    };

    //
    //  What to do with a NetMail found in a packet from |packetHeader|'s
    //  origin, tossed from |inboundType| ('inbound' or 'secInbound').
    //
    //  * For this system: handled as it always was.
    //  * For a node whose own entry has routeNetMail, a point of ours or a
    //    downlink: the entry of *that node* decides, and the message goes to
    //    it directly, whoever handed it to us. A point that is not ours is
    //    reached through its boss node: the message goes there, TOPT and all.
    //  * For one of our own points (our net/node, another point number)
    //    without routeNetMail: imported for a local user, as it always was.
    //  * For any other system: the entry of the node that *sent the packet*
    //    decides, a point or downlink using us as its route. Without
    //    routeNetMail the message is refused: it is not ours to hand to a
    //    local user who happens to have the addressee's name.
    //
    //  Returns one of
    //      { action: 'local' }
    //      { action: 'transit', dest, direct, deliverTo }
    //          direct: to the node's own entry, not where netMail.routes says
    //          deliverTo: the node to hand it to when that is not |dest|
    //      { action: 'refuse', dest, reason }
    //
    this.classifyInboundNetMail = function (packetHeader, message, inboundType) {
        let { to: dest } = self.getAddressesFromNetMailMessage(message);
        if (!dest || !dest.isValid()) {
            //  No INTL: the message header only has net/node, taken to be in
            //  the packet's zone
            dest = new Address({
                zone: _.get(packetHeader, 'destAddress.zone'),
                net: message.meta.FtnProperty.ftn_msg_dest_net,
                node: message.meta.FtnProperty.ftn_msg_dest_node,
            });
            const toPoint = parseInt(_.get(message, 'meta.FtnKludge.TOPT'), 10);
            if (toPoint > 0) {
                dest.point = toPoint;
            }
            if (!dest.isValid()) {
                return { action: 'local' };
            }
        }

        const point = addr => Number(addr.point) || 0;
        const sameNode = (a, b) =>
            a.net === b.net &&
            a.node === b.node &&
            (!_.isNumber(a.zone) || !_.isNumber(b.zone) || a.zone === b.zone);

        const localAddresses = self.getLocalAddresses();

        if (localAddresses.some(la => sameNode(la, dest) && point(la) === point(dest))) {
            return { action: 'local' };
        }

        const sender = new Address(_.get(packetHeader, 'origAddress') || {});
        const senderConfig = self.getNodeConfigByAddress(sender);
        const authenticated =
            'secInbound' === inboundType || !!_.get(senderConfig, 'packetPassword');
        const NOT_SECURE =
            '"routeNetMail: secure" needs a password-protected session or a packetPassword for the sending node';

        const ourNode = localAddresses.some(la => sameNode(la, dest));

        //  a point of ours or a downlink that has us pass its NetMail on
        const destMode = self.getRouteNetMailMode(self.getNodeConfigByAddress(dest));
        if (destMode) {
            if ('secure' === destMode && !authenticated) {
                return { action: 'refuse', dest, reason: NOT_SECURE };
            }
            const verdict = { action: 'transit', dest, direct: true };
            if (point(dest) > 0 && !ourNode) {
                //
                //  A downlink's point: nobody polls us for a point's flow
                //  file but our own points. Its boss node collects the
                //  message and delivers it on.
                //
                verdict.deliverTo = new Address({
                    zone: dest.zone,
                    net: dest.net,
                    node: dest.node,
                    domain: dest.domain,
                });
            }
            return verdict;
        }

        if (ourNode) {
            //  our node, another point number, no routeNetMail
            return { action: 'local' };
        }

        const mode = self.getRouteNetMailMode(senderConfig);
        if (!mode) {
            return {
                action: 'refuse',
                dest,
                reason: 'it is for another system and neither its node nor the sending node has routeNetMail',
            };
        }
        if ('secure' === mode && !authenticated) {
            return { action: 'refuse', dest, reason: NOT_SECURE };
        }
        return { action: 'transit', dest, direct: false };
    };

    this.getLocalAddresses = function () {
        return Object.values(self.getNetworks())
            .map(network => Address.fromString(String(network.localAddress)))
            .filter(Boolean);
    };

    //
    //  The packed message of a NetMail in transit, ready to be written to
    //  the next packet: the bytes it arrived as (FTS-0001 packed message,
    //  without the NUL that ends it), a copy with only this changed:
    //
    //  * the attribute word: InTransit set, and the flags that were about
    //    the last hop or about a file that does not travel with it cleared
    //  * our Via line (FTS-4009) added after the last line
    //
    //  Nothing is decoded and written again, so the text, its character set,
    //  the kludges, the date field and the blank lines are the author's
    //  (Policy 4.07 2.1.5). Returns { buffer, droppedFileFlags }.
    //
    this.buildTransitPackedMessage = function (packedMessage, localAddress) {
        const Attribute = ftnMailPacket.Packet.Attribute;
        const ATTR_OFFSET = 10; //  FTS-0001: type, orig/dest node, orig/dest net, attribute

        const hopFlags =
            Attribute.Local |
            Attribute.Crash |
            Attribute.Hold |
            Attribute.Sent |
            Attribute.Received |
            Attribute.Orphan |
            Attribute.KillSent;
        const fileFlags =
            Attribute.FileAttached | Attribute.FileRequest | Attribute.FileUpdateRequest;

        const attr = packedMessage.readUInt16LE(ATTR_OFFSET);
        const lastByte = packedMessage[packedMessage.length - 1];
        const endsLine = 0x0d === lastByte || 0x0a === lastByte;

        const via = Buffer.from(
            `${endsLine ? '' : '\r'}\x01Via ${ftnUtil.getVia(localAddress)}\r\x00`,
            'ascii'
        );

        const buffer = Buffer.concat([packedMessage, via]);
        buffer.writeUInt16LE(
            ((attr & ~(hopFlags | fileFlags)) | Attribute.Private | Attribute.InTransit) &
                0xffff,
            ATTR_OFFSET
        );

        return { buffer, droppedFileFlags: 0 !== (attr & fileFlags) };
    };

    //
    //  Write |packedMessage| as the only message of a packet for
    //  |exportOpts.routeAddress| in the export temp area. The packet's name
    //  is left in |exportOpts.pktFileName|.
    //
    this.writeTransitNetMailPacket = function (packedMessage, exportOpts, cb) {
        const packet = new ftnMailPacket.Packet();

        const packetHeader = new ftnMailPacket.PacketHeader(
            exportOpts.network.localAddress,
            exportOpts.routeAddress,
            exportOpts.nodeConfig.packetType
        );
        packetHeader.password = exportOpts.nodeConfig.packetPassword || '';

        //
        //  A message in transit has no message ID to seed the name with, and
        //  the clock alone is not enough: a packet can hold many of them.
        //  'wx' so that a name already taken is tried again, not overwritten.
        //
        const attempt = triesLeft => {
            exportOpts.pktFileName = self.getOutgoingPacketFileName(
                self.exportTempDir,
                randomInt(1, 0x7fffffff),
                false, //  createTempPacket=false
                exportOpts.fileCase
            );

            fs.writeFile(
                exportOpts.pktFileName,
                Buffer.concat([
                    packet.getPacketHeaderBuffer(packetHeader),
                    packedMessage,
                    Buffer.from([0x00, 0x00]),
                ]),
                { flag: 'wx' },
                err => {
                    if (err && 'EEXIST' === err.code && triesLeft > 0) {
                        return attempt(triesLeft - 1);
                    }
                    return cb(err);
                }
            );
        };

        return attempt(5);
    };

    //
    //  Pass a NetMail in transit on towards |transit.dest|: the packed
    //  message as it arrived, into a packet in the outbound, without a row in
    //  the message base.
    //
    //  cb(err): an error with |notPassedOn| set is about this message alone
    //  (no route, a loop, back to the sender), not about the packet.
    //
    this.routeTransitNetMail = function (packetHeader, message, transit, cb) {
        const destAddress = transit.dest;
        const sender = new Address(_.get(packetHeader, 'origAddress') || {});
        const sameAddress = (a, b) =>
            a.zone === b.zone &&
            a.net === b.net &&
            a.node === b.node &&
            (Number(a.point) || 0) === (Number(b.point) || 0);

        const notPassedOn = reason =>
            Object.assign(new Error(reason), { notPassedOn: true });

        if (!Buffer.isBuffer(message.ftnPackedMessage)) {
            return cb(notPassedOn('the packed message is not at hand'));
        }

        //  Our own Via on a message that comes back to us: a routing loop.
        const localAddresses = self.getLocalAddresses();
        const via = _.get(message, 'meta.FtnKludge.Via');
        const viaLines = Array.isArray(via) ? via : via ? [via] : [];
        const looped = viaLines.some(line => {
            const addr = Address.fromString(String(line).trim().split(/\s+/)[0]);
            return addr && localAddresses.some(la => sameAddress(la, addr));
        });
        if (looped) {
            return cb(notPassedOn('it has already been through this system'));
        }

        //
        //  A point of ours, or a downlink with routeNetMail, is reached at its
        //  own nodes{} entry, whatever netMail.routes says: a catch-all route
        //  there is for the rest of the network, and would send its mail to
        //  the uplink. A downlink's point is reached at its boss node
        //  (|transit.deliverTo|).
        //
        self.getNetMailExportOptions(
            transit.deliverTo || destAddress,
            { direct: true === transit.direct },
            (err, exportOpts) => {
                if (err) {
                    return cb(notPassedOn(err.message));
                }

                if (sameAddress(exportOpts.routeAddress, sender)) {
                    return cb(
                        notPassedOn(
                            `it would go back to ${sender.toString()}, the node it came from`
                        )
                    );
                }

                const { buffer, droppedFileFlags } = self.buildTransitPackedMessage(
                    message.ftnPackedMessage,
                    new Address(exportOpts.network.localAddress)
                );

                async.series(
                    [
                        callback => fse.mkdirs(exportOpts.outgoingDir, callback),
                        callback => fse.mkdirs(self.exportTempDir, callback),
                        callback =>
                            self.writeTransitNetMailPacket(buffer, exportOpts, callback),
                        callback => self.queueNetMailPacket(exportOpts, callback),
                    ],
                    err => {
                        if (err) {
                            return cb(err);
                        }

                        const logInfo = {
                            from: sender.toString(),
                            dest: destAddress.toString(),
                            route: exportOpts.routeAddress.toString(),
                            network: exportOpts.networkName,
                            MSGID: truncateForLog(_.get(message, 'meta.FtnKludge.MSGID')),
                        };
                        if (droppedFileFlags) {
                            Log.warn(
                                logInfo,
                                'File attach/request of in-transit NetMail not forwarded; flags cleared'
                            );
                        }
                        Log.info(logInfo, 'NetMail in transit passed on');
                        return cb(null, {
                            routeAddress: exportOpts.routeAddress,
                            networkName: exportOpts.networkName,
                        });
                    }
                );
            }
        );
    };

    this.exportNetMailMessagesToUplinks = function (messagesOrMessageUuids, cb) {
        //  for each message/UUID, find where to send the thing
        //  eachSeries avoids concurrent appends to the same .flo file for the same node
        async.eachSeries(
            messagesOrMessageUuids,
            (msgOrUuid, nextMessageOrUuid) => {
                const exportOpts = {};
                let message = new Message();
                let messageLoaded = false;

                async.series(
                    [
                        function loadMessage(callback) {
                            if (_.isString(msgOrUuid)) {
                                message.load({ uuid: msgOrUuid }, err => {
                                    if (!err) {
                                        messageLoaded = true;
                                    }
                                    return callback(err, message);
                                });
                            } else {
                                //  Already-loaded Message. Adopt it -- every
                                //  step below reads |message|, so leaving the
                                //  empty placeholder in place would export a
                                //  blank message to nowhere.
                                message = msgOrUuid;
                                messageLoaded = true;
                                return callback(null, message);
                            }
                        },
                        function discoverUplink(callback) {
                            const dstAddr = new Address(
                                message.meta.System[Message.SystemMetaNames.RemoteToUser]
                            );

                            //  an answer of ours to a node we are linked
                            //  with goes to that node, not where a
                            //  catch-all route would take it
                            const direct =
                                '1' ===
                                String(
                                    message.meta.System[
                                        Message.SystemMetaNames.FtnNetMailDirect
                                    ]
                                );

                            self.getNetMailExportOptions(
                                dstAddr,
                                { direct },
                                (err, opts, routeInfo) => {
                                    if (err) {
                                        return callback(err);
                                    }

                                    Object.assign(exportOpts, opts);

                                    if (routeInfo.isRouted) {
                                        //  Which routes{} pattern applied is
                                        //  not obvious from the outside -- a
                                        //  catch-all captures NetMail for
                                        //  every network, AreaFix to your
                                        //  uplinks included. Say where the
                                        //  message actually went.
                                        Log.debug(
                                            {
                                                dest: exportOpts.destAddress.toString(),
                                                route: exportOpts.routeAddress.toString(),
                                                network: exportOpts.networkName,
                                            },
                                            'Routing NetMail via uplink'
                                        );
                                    }

                                    return callback(null);
                                }
                            );
                        },
                        function createOutgoingDir(callback) {
                            //  ensure outgoing NetMail directory exists
                            return fse.mkdirs(exportOpts.outgoingDir, callback);
                        },
                        function exportPacket(callback) {
                            return self.exportNetMailMessagePacket(
                                message,
                                exportOpts,
                                callback
                            );
                        },
                        function queuePacket(callback) {
                            return self.queueNetMailPacket(exportOpts, callback);
                        },
                        function storeStateFlags0Meta(callback) {
                            //  See the EchoMail export path: OR the bit in so a
                            //  message that already carries another flag ends up
                            //  with one combined value rather than two rows.
                            return message.setStateFlags0Bit(
                                Message.StateFlags0.Exported,
                                callback
                            );
                        },
                        function storeMsgIdMeta(callback) {
                            //  Store meta as if we had imported this message -- for later reference
                            if (message.meta.FtnKludge.MSGID) {
                                return message.updateMetaValue(
                                    'FtnKludge',
                                    'MSGID',
                                    message.meta.FtnKludge.MSGID,
                                    callback
                                );
                            }

                            return callback(null);
                        },
                    ],
                    err => {
                        if (err) {
                            const msgUuid = _.isString(msgOrUuid)
                                ? msgOrUuid
                                : msgOrUuid.messageUuid;
                            const dest = _.get(message, [
                                'meta',
                                'System',
                                Message.SystemMetaNames.RemoteToUser,
                            ]);
                            Log.warn(
                                {
                                    error: err.message,
                                    msgUuid,
                                    //  no subject: a NetMail to a robot carries its
                                    //  password there, whatever the robot is called
                                    dest,
                                },
                                'Failed to export NetMail'
                            );

                            //  Permanent routing failure — mark as failed and notify sender
                            if (
                                messageLoaded &&
                                message.messageId &&
                                ErrorCodes.DoesNotExist === err.code
                            ) {
                                const localFromUserId = parseInt(
                                    _.get(message, [
                                        'meta',
                                        'System',
                                        Message.SystemMetaNames.LocalFromUserID,
                                    ])
                                );

                                async.series(
                                    [
                                        function markExportFailed(callback) {
                                            return message.updateMetaValue(
                                                'System',
                                                Message.SystemMetaNames.StateFlags0,
                                                Message.StateFlags0.ExportFailed.toString(),
                                                callback
                                            );
                                        },
                                        function notifySender(callback) {
                                            if (
                                                !localFromUserId ||
                                                isNaN(localFromUserId)
                                            ) {
                                                return callback(null);
                                            }

                                            const failNotice = new Message({
                                                areaTag:
                                                    Message.WellKnownAreaTags.Private,
                                                toUserName: message.fromUserName,
                                                fromUserName: 'ENiGMA½ BBS',
                                                subject: `Failed: ${message.subject}`,
                                                message:
                                                    `Your message to ${message.toUserName} could not be delivered.\r\n\r\n` +
                                                    `Reason: ${
                                                        err.reason || err.message
                                                    }\r\n\r\n` +
                                                    `The original message has been retained for your reference.` +
                                                    ` Please contact your sysop if you believe this is in error.`,
                                            });
                                            failNotice.setLocalToUserId(localFromUserId);

                                            return failNotice.persist(callback);
                                        },
                                    ],
                                    notifErr => {
                                        if (notifErr) {
                                            Log.warn(
                                                { error: notifErr.message, msgUuid },
                                                'Failed to record NetMail delivery failure'
                                            );
                                        }
                                    }
                                );
                            }
                        }
                        return nextMessageOrUuid(null);
                    }
                );
            },
            err => {
                if (err) {
                    Log.warn({ error: err.message }, 'Error(s) during NetMail export');
                }
                return cb(err);
            }
        );
    };

    //
    //  |uplinks| is passed rather than read from |areaConfig| so that a caller
    //  can send to a *subset* of the area's uplinks. Note that the SEEN-BY line
    //  still names every configured uplink: prepareMessage() builds it from
    //  config, not from this list, which is correct FTN practice (you declare
    //  the whole distribution) and helps a downlink we skipped avoid sending it
    //  back.
    //
    this.exportEchoMailMessagesToUplinks = function (
        messageUuids,
        areaConfig,
        uplinks,
        cb
    ) {
        const batch = self.createEchoMailBatch(
            messageUuids.map(uuid => ({ uuid, uplinks })),
            areaConfig,
            uplinks
        );
        self.exportEchoMailToDestinations(
            batch.destinations,
            batch.items,
            () => cb(self.echoMailBatchError(batch)),
            { trackPending: true }
        );
    };

    //
    //  |entries| are [ { uuid, uplinks } ], in message order, each naming the
    //  uplinks that message goes to. Destinations are created in |uplinkOrder|,
    //  for those of its uplinks some entry names.
    //
    //  Every uplink a message is handed to is recorded as owed it until its
    //  packets are delivered (see |trackPending| in
    //  exportEchoMailToDestinations), so an uplink that fails here is retried
    //  by the next export scan -- and only that uplink.
    //
    this.createEchoMailBatch = function (entries, areaConfig, uplinkOrder) {
        const logInfo = { areaTag: areaConfig.tag, network: areaConfig.network };
        const wanted = new Set(entries.flatMap(e => e.uplinks));
        const destinations = uplinkOrder
            .filter(uplink => wanted.has(uplink))
            .map(uplink =>
                self.createEchoMailDestination(uplink, areaConfig.network, logInfo)
            );

        const items = entries
            .map(entry => ({
                uuid: entry.uuid,
                destinations: destinations.filter(d => entry.uplinks.includes(d.uplink)),
            }))
            .filter(item => item.destinations.length > 0);

        return { destinations, items };
    };

    //
    //  One uplink failing must not abandon the rest, but it must not pass for
    //  success either: the export scan advances the area's last scan ID on a
    //  clean result, and doing that after a failed uplink is what turns a
    //  recoverable error into mail nobody ever sees again.
    //
    this.echoMailBatchError = function (batch) {
        const failedUplinks = batch.destinations
            .filter(dest => dest.error)
            .map(dest => dest.uplink);
        return failedUplinks.length > 0
            ? Errors.General(
                  `Failed exporting to ${failedUplinks.join(
                      ', '
                  )}; messages will be retried`
              )
            : null;
    };

    this.setReplyToMsgIdFtnReplyKludge = function (message, cb) {
        //
        //  Given a FTN REPLY kludge, set |message.replyToMsgId|, if possible,
        //  by looking up an associated MSGID kludge meta.
        //
        //  See also: http://ftsc.org/docs/fts-0009.001
        //
        if (!_.isString(message.meta.FtnKludge.REPLY)) {
            //  nothing to do
            return cb();
        }

        Message.getMessageIdsByMetaValue(
            'FtnKludge',
            'MSGID',
            message.meta.FtnKludge.REPLY,
            (err, msgIds) => {
                if (msgIds && msgIds.length > 0) {
                    //  expect a single match, but dupe checking is not perfect - warn otherwise
                    if (1 === msgIds.length) {
                        message.replyToMsgId = msgIds[0];
                    } else {
                        Log.warn(
                            { msgIds: msgIds, replyKludge: message.meta.FtnKludge.REPLY },
                            'Found 2:n MSGIDs matching REPLY kludge!'
                        );
                    }
                }
                cb();
            }
        );
    };

    this.getLocalUserNameFromAlias = function (lookup) {
        lookup = lookup.toLowerCase();

        const aliases = _.get(Config(), 'messageNetworks.ftn.netMail.aliases');
        if (!aliases) {
            return lookup; //  keep orig
        }

        const alias = _.find(aliases, (localName, alias) => {
            return alias.toLowerCase() === lookup;
        });

        return alias || lookup;
    };

    //
    //  Is there a netMail.aliases entry for |name|, whatever it maps to? An
    //  alias of a name to itself ({ ping: "ping" }) maps to what
    //  getLocalUserNameFromAlias() gives back for no alias at all.
    //
    this.hasNetMailAlias = function (name) {
        const lookup = String(name).toLowerCase();
        const aliases = _.get(Config(), 'messageNetworks.ftn.netMail.aliases');
        return _.some(_.keys(aliases), alias => alias.toLowerCase() === lookup);
    };

    this.getAddressesFromNetMailMessage = function (message) {
        const intlKludge = _.get(message, 'meta.FtnKludge.INTL');

        //  The parser keeps the first of a repeated INTL; anything else that
        //  is not a string is not an INTL we can read.
        if (!_.isString(intlKludge)) {
            return {};
        }

        let [to, from] = intlKludge.split(' ');
        if (!to || !from) {
            return {};
        }

        const fromPoint = _.get(message, 'meta.FtnKludge.FMPT');
        const toPoint = _.get(message, 'meta.FtnKludge.TOPT');

        if (fromPoint) {
            from += `.${fromPoint}`;
        }

        if (toPoint) {
            to += `.${toPoint}`;
        }

        return { to: Address.fromString(to), from: Address.fromString(from) };
    };

    this.importMailToArea = function (config, header, message, cb) {
        async.series(
            [
                function validateDestinationAddress(callback) {
                    const localNetworkPattern = `${message.meta.FtnProperty.ftn_dest_network}/${message.meta.FtnProperty.ftn_dest_node}`;
                    const localNetworkName =
                        self.getNetworkNameByAddressPattern(localNetworkPattern);

                    return callback(
                        _.isString(localNetworkName)
                            ? null
                            : new Error('Packet destination is not us')
                    );
                },
                function checkForDupeMSGID(callback) {
                    //
                    //  If we have a MSGID, don't allow a dupe
                    //
                    if (!_.has(message.meta, 'FtnKludge.MSGID')) {
                        return callback(null);
                    }

                    Message.getMessageIdsByMetaValue(
                        'FtnKludge',
                        'MSGID',
                        message.meta.FtnKludge.MSGID,
                        (err, msgIds) => {
                            //
                            //  A lookup that failed has not shown the message
                            //  is new. Importing it anyway would let a
                            //  duplicate through, so refuse the message like
                            //  any other import failure: the packet goes to
                            //  the reject directory instead of into the base.
                            //
                            if (err) {
                                Log.warn(
                                    {
                                        MSGID: message.meta.FtnKludge.MSGID,
                                        error: err.message,
                                    },
                                    'Could not check MSGID for a duplicate; not importing'
                                );
                                return callback(err);
                            }

                            if (msgIds && msgIds.length > 0) {
                                const err = new Error('Duplicate MSGID');
                                err.code = 'DUPE_MSGID';
                                return callback(err);
                            }

                            return callback(null);
                        }
                    );
                },
                function basicSetup(callback) {
                    message.areaTag = config.localAreaTag;

                    //  indicate this was imported from FTN
                    message.meta.System[Message.SystemMetaNames.ExternalFlavor] =
                        Message.AddressFlavor.FTN;

                    //
                    //  If we *allow* dupes (disabled by default), then just generate
                    //  a random UUID. Otherwise, don't assign the UUID just yet. It will be
                    //  generated at persist() time and should be consistent across import/exports
                    //
                    if (
                        true ===
                        _.get(
                            Config(),
                            [
                                'messageNetworks',
                                'ftn',
                                'areas',
                                config.localAreaTag,
                                'allowDupes',
                            ],
                            false
                        )
                    ) {
                        //  just generate a UUID & therefor always allow for dupes
                        message.messageUuid = randomUUID();
                    }

                    return callback(null);
                },
                function setReplyToMessageId(callback) {
                    self.setReplyToMsgIdFtnReplyKludge(message, () => {
                        return callback(null);
                    });
                },
                function setupPrivateMessage(callback) {
                    //
                    //  If this is a private message (e.g. NetMail) we set the local user ID
                    //
                    if (Message.WellKnownAreaTags.Private !== config.localAreaTag) {
                        return callback(null);
                    }

                    //
                    //  Create a meta value for the *remote* from user. In the case here with FTN,
                    //  their fully qualified FTN from address
                    //
                    const { from } = self.getAddressesFromNetMailMessage(message);

                    if (!from) {
                        return callback(
                            Errors.Invalid(
                                'Cannot import FTN NetMail without valid INTL line'
                            )
                        );
                    }

                    message.meta.System[Message.SystemMetaNames.RemoteFromUser] =
                        from.toString();

                    const lookupName = self.getLocalUserNameFromAlias(message.toUserName);

                    User.getUserIdAndNameByLookup(
                        lookupName,
                        (err, localToUserId, localUserName) => {
                            if (err) {
                                //
                                //  Couldn't find a local username. If the toUserName itself is a FTN address
                                //  we can only assume the message is to the +op, else we'll have to fail.
                                //
                                const toUserNameAsAddress = Address.fromString(
                                    message.toUserName
                                );
                                if (
                                    toUserNameAsAddress &&
                                    toUserNameAsAddress.isValid()
                                ) {
                                    Log.info(
                                        {
                                            toUserName: message.toUserName,
                                            fromUserName: message.fromUserName,
                                        },
                                        'No local "to" username for FTN message. Appears to be a FTN address only; assuming addressed to SysOp'
                                    );

                                    //  return: without it the lookup's own
                                    //  success path below ran as well, and
                                    //  called back a second time.
                                    return User.getUserName(
                                        User.RootUserID,
                                        (err, sysOpUserName) => {
                                            if (err) {
                                                return callback(
                                                    Errors.UnexpectedState(
                                                        'Failed to get SysOp user information'
                                                    )
                                                );
                                            }

                                            message.meta.System[
                                                Message.SystemMetaNames.LocalToUserID
                                            ] = User.RootUserID;
                                            message.toUserName = sysOpUserName;
                                            return callback(null);
                                        }
                                    );
                                } else if (ErrorCodes.DoesNotExist !== err.code) {
                                    //
                                    //  The lookup itself failed (a locked or
                                    //  damaged user database): the user may
                                    //  well exist, so the packet fails and is
                                    //  kept, as it always did.
                                    //
                                    return callback(err);
                                } else {
                                    //
                                    //  Nobody here has that name. It is
                                    //  about this message alone, so it is
                                    //  marked for the caller, which goes on
                                    //  with the rest of the packet (#1468).
                                    //
                                    return callback(
                                        Object.assign(
                                            Errors.DoesNotExist(
                                                `Could not get local user ID for "${message.toUserName}": ${err.message}`
                                            ),
                                            { noAddressee: true }
                                        )
                                    );
                                }
                            }

                            //  we do this after such that error cases can be preserved above
                            if (lookupName !== message.toUserName) {
                                message.toUserName = localUserName;
                            }

                            //  set the meta information - used elsewhere for retrieval
                            message.meta.System[Message.SystemMetaNames.LocalToUserID] =
                                localToUserId;
                            return callback(null);
                        }
                    );
                },
                function persistImport(callback) {
                    //  mark as imported
                    message.meta.System.state_flags0 =
                        Message.StateFlags0.Imported.toString();

                    //  save to disc
                    message.persist(err => {
                        //  counted only once stored: not for a duplicate
                        if (!err && !message.isPrivate()) {
                            StatLog.incrementNonPersistentSystemStat(
                                SysProps.MessageTotalCount,
                                1
                            );
                            StatLog.incrementNonPersistentSystemStat(
                                SysProps.MessagesToday,
                                1
                            );
                        }
                        return callback(err);
                    });
                },
                function maybeAreaFixReply(callback) {
                    //
                    //  A NetMail from an uplink's AreaFix robot answering a
                    //  request we sent.  Never fatal to the import: this is
                    //  reporting, and a failure here must not reject mail
                    //  that has already been stored.
                    //
                    if (Message.WellKnownAreaTags.Private !== config.localAreaTag) {
                        return callback(null);
                    }

                    try {
                        return self.handleAreaFixReply(message, () => callback(null));
                    } catch (e) {
                        Log.warn(
                            { error: e.message },
                            'Failed handling possible AreaFix reply'
                        );
                        return callback(null);
                    }
                },
            ],
            err => {
                cb(err);
            }
        );
    };

    this.appendTearAndOrigin = function (message) {
        if (message.meta.FtnProperty.ftn_tear_line) {
            message.message += `\r\n${message.meta.FtnProperty.ftn_tear_line}\r\n`;
        }

        if (message.meta.FtnProperty.ftn_origin) {
            //  on a line of its own when there is no tear line before it
            if (message.message && !/[\r\n]$/.test(message.message)) {
                message.message += '\r\n';
            }
            message.message += `${message.meta.FtnProperty.ftn_origin}\r\n`;
        }
    };

    //
    //  The longest message body, in bytes, an inbound packet message may have;
    //  a longer one is passed over and logged. 0 turns the limit off. See
    //  maxMessageLength in config_default.js, and sizeLimitFromConfig() for
    //  how the value is read.
    //
    this.getMaxMessageLength = function () {
        return sizeLimitFromConfig(_.get(self.moduleConfig, 'maxMessageLength'), {
            name: 'scannerTossers.ftn_bso.maxMessageLength',
            defaultValue: DEFAULT_MAX_MESSAGE_LENGTH,
            minimum: SizeLimitMinimum,
            log: Log,
        });
    };

    //
    //  Ref. implementations on import:
    //  *   https://github.com/larsks/crashmail/blob/26e5374710c7868dab3d834be14bf4041041aae5/crashmail/pkt.c
    //      https://github.com/larsks/crashmail/blob/26e5374710c7868dab3d834be14bf4041041aae5/crashmail/handle.c
    //
    //  |options.inboundType|: 'inbound' or 'secInbound', the inbound the packet
    //  was tossed from. Handed down with the packet rather than kept on the
    //  module, so that it cannot be another packet's.
    this.importMessagesFromPacketFile = function (packetPath, password, options, cb) {
        if (_.isFunction(options)) {
            cb = options;
            options = {};
        }

        //
        //  Parse the whole packet before importing any of it. A packet that
        //  fails part way through is rejected, and without this the messages
        //  ahead of the failure would already be in the database -- including,
        //  when the header layout is garbage, the garbage itself.
        //
        const packetOpts = {
            keepTearAndOrigin: false, //  needed so we can calc message UUID without these; we'll add later
            maxMessageLength: self.getMaxMessageLength(),
        };
        const entries = [];

        new ftnMailPacket.Packet(packetOpts).read(
            packetPath,
            (entryType, entryData, next) => {
                entries.push({ entryType, entryData });
                return next(null);
            },
            err => {
                if (err) {
                    Log.warn(
                        { packetPath, error: err.message },
                        `Packet ${paths.basename(packetPath)} is malformed; nothing imported`
                    );
                    return cb(err);
                }

                return self.importPacketEntries(packetPath, entries, options, cb);
            }
        );
    };

    this.importPacketEntries = function (packetPath, entries, options, cb) {
        if (_.isFunction(options)) {
            cb = options;
            options = {};
        }

        let packetHeader;

        let importStats = {
            packetPath,
            areaSuccess: {}, //  areaTag->count
            areaDuplicates: {}, //  areaTag->count
            areaFail: {}, //  areaTag->count
            skipCount: 0, //  messages skipped (unknown area, non-private sans area tag)
            tooLongCount: 0, //  messages passed over for their length (maxMessageLength)
            transitCount: 0, //  NetMail for another system, passed on (routeNetMail)
            notPassedOnCount: 0, //  NetMail for another system, neither passed on nor stored
            noAddresseeCount: 0, //  NetMail for this system, for a name nobody here has
            areaFixCount: 0, //  requests to the AreaFix robot, answered or refused, never stored
            pingCount: 0, //  NetMail for PING taken by the robot, answered or not, never stored
            traceCount: 0, //  PING in transit whose author was told it passed
            carbonCopyCount: 0, //  copies of delivered NetMail sent on (netMail.carbonCopy)
        };

        async.eachSeries(
            entries,
            ({ entryType, entryData }, next) => {
                if ('header' === entryType) {
                    packetHeader = entryData;

                    //  hard abort — error propagates to final callback, no skipCount needed
                    const { error } = self.validatePacketHeader(packetHeader);
                    if (error) {
                        if (ErrorCodes.AccessDenied === error.code) {
                            Log.warn(
                                {
                                    origin: new Address(
                                        packetHeader.origAddress
                                    ).toString(),
                                },
                                'Packet rejected: password mismatch'
                            );
                        }
                        return next(error);
                    }
                    return next(null);
                } else if ('skippedMessage' === entryType) {
                    //
                    //  Passed over by the parser, body unread: for now that
                    //  only happens to a body longer than maxMessageLength.
                    //  The rest of the packet imports as usual.
                    //
                    const skipped = entryData;
                    importStats.tooLongCount += 1;
                    Log.warn(
                        {
                            packetPath,
                            origin: packetHeader
                                ? new Address(packetHeader.origAddress).toString()
                                : undefined,
                            areaTag: truncateForLog(skipped.area),
                            msgId: truncateForLog(skipped.msgId),
                            from: skipped.fromUserName,
                            to: skipped.toUserName,
                            //  no NetMail subject: a request to a robot
                            //  carries its password there, whatever the
                            //  robot is called (areaFix.names, rescanTo)
                            subject: skipped.area
                                ? ftnUtil.subjectForLog(
                                      skipped.toUserName,
                                      skipped.subject
                                  )
                                : undefined,
                            bodyLength: skipped.bodyLength,
                            maxMessageLength: skipped.maxMessageLength,
                        },
                        `Message in packet ${paths.basename(
                            packetPath
                        )} is longer than maxMessageLength (${skipped.bodyLength} > ${
                            skipped.maxMessageLength
                        } bytes); not imported`
                    );
                    return next(null);
                } else if ('message' === entryType) {
                    const message = entryData;
                    const areaTag = message.meta.FtnProperty.ftn_area;

                    let localAreaTag;
                    if (areaTag) {
                        localAreaTag = self.getLocalAreaTagByFtnAreaTag(areaTag);

                        if (!localAreaTag) {
                            //
                            //  No local area configured for this import
                            //
                            //  :TODO: Handle the "catch all" area bucket case if configured -> email with area info/etc.? catchAll: enabled, areaTag, prefixMsg
                            Log.warn(
                                { areaTag: areaTag },
                                `No local message area for "${areaTag}"`
                            );

                            importStats.skipCount += 1;
                            return next(null);
                        }
                    } else {
                        //
                        //  No area tag: If marked private in attributes, this is a NetMail
                        //
                        if (
                            message.meta.FtnProperty.ftn_attr_flags &
                            ftnMailPacket.Packet.Attribute.Private
                        ) {
                            localAreaTag = Message.WellKnownAreaTags.Private;
                        } else {
                            Log.warn('Non-private message without area tag');
                            importStats.skipCount += 1;
                            return next(null);
                        }
                    }

                    //
                    //  A NetMail for somebody else leaves again here when we
                    //  are set up to pass it on, and is refused when we are
                    //  not. Either way it is never stored (#1463), and what
                    //  goes wrong with it is about that message alone: the
                    //  rest of the packet imports as usual.
                    //
                    if (Message.WellKnownAreaTags.Private === localAreaTag) {
                        const verdict = self.classifyInboundNetMail(
                            packetHeader,
                            message,
                            options.inboundType
                        );

                        const notPassedOn = reason => {
                            importStats.notPassedOnCount += 1;
                            const { from } = self.getAddressesFromNetMailMessage(message);
                            Log.warn(
                                {
                                    packetPath,
                                    sender: new Address(
                                        packetHeader.origAddress
                                    ).toString(),
                                    from: from ? from.toString() : undefined,
                                    dest: verdict.dest.toString(),
                                    MSGID: truncateForLog(
                                        _.get(message, 'meta.FtnKludge.MSGID')
                                    ),
                                    reason,
                                },
                                `NetMail for ${verdict.dest.toString()} not passed on: ${reason}`
                            );
                            return next(null);
                        };

                        if ('refuse' === verdict.action) {
                            return notPassedOn(verdict.reason);
                        }

                        if ('transit' === verdict.action) {
                            return self.routeTransitNetMail(
                                packetHeader,
                                message,
                                verdict,
                                (err, passedOn) => {
                                    if (err) {
                                        return notPassedOn(err.message);
                                    }
                                    importStats.transitCount += 1;

                                    //
                                    //  A PING that is only passing through
                                    //  has gone on like any other NetMail;
                                    //  its author is told it passed (TRACE)
                                    //
                                    if (!self.isPingInTransit(message, passedOn)) {
                                        return next(null);
                                    }
                                    return self.sendTraceNotice(
                                        message,
                                        verdict.dest,
                                        passedOn,
                                        told => {
                                            if (told) {
                                                importStats.traceCount += 1;
                                            }
                                            return next(null);
                                        }
                                    );
                                }
                            );
                        }

                        //
                        //  A request to our AreaFix robot is carried out and
                        //  answered here, before any user is looked up for
                        //  its name, and is never stored: its subject is a
                        //  password (#752).
                        //
                        if (self.isAreaFixRequest(message)) {
                            return self.handleAreaFixRequest(
                                packetHeader,
                                message,
                                options.inboundType,
                                () => {
                                    importStats.areaFixCount += 1;
                                    return next(null);
                                }
                            );
                        }

                        //
                        //  So is a PING for this system, where the robot is
                        //  on for the network it was written to (#1469).
                        //  Where it is off the message goes the way of any
                        //  NetMail for a name nobody here has.
                        //
                        if (self.isPingRequest(packetHeader, message)) {
                            return self.handlePingRequest(packetHeader, message, () => {
                                importStats.pingCount += 1;
                                return next(null);
                            });
                        }
                    }

                    //
                    //  A date field that could not be read goes into the UUID
                    //  as it arrived: the stored date is the time of import,
                    //  and a UUID built from that would let every later toss
                    //  of the same message store it again.
                    //
                    message.messageUuid = Message.createMessageUUID(
                        localAreaTag,
                        _.isString(message.ftnUnparsedDateTime)
                            ? message.ftnUnparsedDateTime
                            : message.modTimestamp,
                        message.subject,
                        message.message
                    );

                    self.appendTearAndOrigin(message);

                    const importConfig = { localAreaTag };

                    self.importMailToArea(importConfig, packetHeader, message, err => {
                        //
                        //  A NetMail for a name that is neither a user nor a
                        //  netMail.aliases entry fails on its own: said once,
                        //  with what identifies it, and the packet goes on
                        //  (#1468). It used to take the rest of the packet
                        //  with it.
                        //
                        if (err && true === err.noAddressee) {
                            importStats.noAddresseeCount += 1;
                            const { from, to } =
                                self.getAddressesFromNetMailMessage(message);
                            const toName = truncateForLog(message.toUserName);
                            Log.warn(
                                {
                                    packetPath,
                                    sender: new Address(
                                        packetHeader.origAddress
                                    ).toString(),
                                    from: from ? from.toString() : undefined,
                                    dest: to ? to.toString() : undefined,
                                    to: toName,
                                    MSGID: truncateForLog(
                                        _.get(message, 'meta.FtnKludge.MSGID')
                                    ),
                                },
                                `NetMail for "${toName}" not delivered: no user or netMail alias with that name`
                            );
                            return next(null);
                        }

                        if (err) {
                            //  the message UUID already stored, or the MSGID
                            if (isDuplicateKeyError(err) || 'DUPE_MSGID' === err.code) {
                                importStats.areaDuplicates[localAreaTag] =
                                    (importStats.areaDuplicates[localAreaTag] || 0) + 1;

                                const msgId = _.has(message.meta, 'FtnKludge.MSGID')
                                    ? message.meta.FtnKludge.MSGID
                                    : 'N/A';
                                Log.info(
                                    {
                                        area: localAreaTag,
                                        //  no NetMail subject: it may be
                                        //  a request's password. Not
                                        //  isNetMailMessage(): that one
                                        //  knows outgoing NetMail only
                                        subject:
                                            Message.WellKnownAreaTags.Private ===
                                            localAreaTag
                                                ? undefined
                                                : ftnUtil.subjectForLog(
                                                      message.toUserName,
                                                      message.subject
                                                  ),
                                        uuid: message.messageUuid,
                                        MSGID: msgId,
                                    },
                                    `Skipping duplicate message in ${localAreaTag}`
                                );

                                return next(null);
                            }

                            //  bump area fail stats for genuine errors
                            importStats.areaFail[localAreaTag] =
                                (importStats.areaFail[localAreaTag] || 0) + 1;
                        } else {
                            //  bump area success
                            importStats.areaSuccess[localAreaTag] =
                                (importStats.areaSuccess[localAreaTag] || 0) + 1;

                            //
                            //  A NetMail that has just been delivered is
                            //  copied on where a netMail.carbonCopy rule
                            //  says so (#1483). Only here: what was already
                            //  in the message base, a duplicate included,
                            //  gets no copy. Whatever becomes of the copy,
                            //  the message is delivered and the packet
                            //  goes on.
                            //
                            if (Message.WellKnownAreaTags.Private === localAreaTag) {
                                return self.sendNetMailCarbonCopies(
                                    packetHeader,
                                    message,
                                    sent => {
                                        importStats.carbonCopyCount += sent;
                                        return next(null);
                                    }
                                );
                            }
                        }

                        return next(err);
                    });
                } else {
                    return next(null); //  nothing to import
                }
            },
            err => {
                //
                //  try to produce something helpful in the log
                //
                const makeCount = obj => {
                    return obj
                        ? _.reduce(
                              obj,
                              (sum, c) => {
                                  return sum + c;
                              },
                              0
                          )
                        : 0;
                };

                const totalFail = makeCount(importStats.areaFail);
                const packetFileName = paths.basename(packetPath);
                if (err || totalFail > 0) {
                    if (err) {
                        Object.assign(importStats, { error: err.message });
                    }
                    Log.warn(
                        importStats,
                        `Packet ${packetFileName} import reported ${totalFail} error(s)`
                    );
                } else {
                    const totalSuccess = makeCount(importStats.areaSuccess);
                    const totalDupes = makeCount(importStats.areaDuplicates);
                    Log.info(
                        importStats,
                        `Packet ${packetFileName} imported with ${totalSuccess} new message(s)` +
                            (totalDupes > 0
                                ? `, ${totalDupes} duplicate(s) skipped`
                                : '') +
                            (importStats.skipCount > 0
                                ? `, ${importStats.skipCount} message(s) skipped (unknown area)`
                                : '') +
                            (importStats.tooLongCount > 0
                                ? `, ${importStats.tooLongCount} message(s) skipped (too long)`
                                : '') +
                            (importStats.transitCount > 0
                                ? `, ${importStats.transitCount} NetMail in transit passed on`
                                : '') +
                            (importStats.notPassedOnCount > 0
                                ? `, ${importStats.notPassedOnCount} NetMail for another system not passed on`
                                : '') +
                            (importStats.noAddresseeCount > 0
                                ? `, ${importStats.noAddresseeCount} NetMail for an unknown user not delivered`
                                : '') +
                            (importStats.areaFixCount > 0
                                ? `, ${importStats.areaFixCount} AreaFix request(s) handled`
                                : '') +
                            (importStats.pingCount > 0
                                ? `, ${importStats.pingCount} PING(s) handled`
                                : '') +
                            (importStats.traceCount > 0
                                ? `, ${importStats.traceCount} PING(s) in transit reported`
                                : '') +
                            (importStats.carbonCopyCount > 0
                                ? `, ${importStats.carbonCopyCount} NetMail carbon copy(ies) sent`
                                : '')
                    );
                }

                //  |importStats| lets the caller keep a packet whose messages
                //  were not all imported (see importPacketFilesFromDirectory)
                cb(err, importStats);
            }
        );
    };

    this.maybeArchiveImportFile = function (origPath, type, status, cb) {
        //
        //  type    : pkt|tic|bundle
        //  status  : good|reject|toolong|notpassedon|noaddressee
        //
        //  "toolong" is a pkt that imported, but with one or more messages
        //  left out for being longer than maxMessageLength; the copy is there
        //  to toss again once the limit is raised.
        //
        //  cb(null, archivePath) when a copy was made, cb(null, undefined, err)
        //  when making it failed: never fatal.
        //
        //  Status of "good" is only applied to pkt files & placed
        //  in |retain| if set. This is generally used for debugging only.
        //
        let archivePath;
        const ts = moment().format('YYYY-MM-DDTHH.mm.ss.SSS');
        const fn = paths.basename(origPath);

        if ('good' === status && type === 'pkt') {
            if (!_.isString(self.moduleConfig.paths.retain)) {
                return cb(null);
            }

            archivePath = paths.join(
                self.moduleConfig.paths.retain,
                `good-pkt-${ts}--${fn}`
            );
        } else if ('good' !== status) {
            archivePath = paths.join(
                self.moduleConfig.paths.reject,
                `${status}-${type}--${ts}-${fn}`
            );
        } else {
            return cb(null); //  don't archive non-good/pkt files
        }

        Log.debug(
            { origPath: origPath, archivePath: archivePath, type: type, status: status },
            'Archiving import file'
        );

        safeCopyFile(origPath, archivePath, err => {
            //  ENOENT is ordinary here: rejecting a TIC archives both the
            //  control file and the file it announced, and the whole reason for
            //  the rejection may be that the latter never arrived
            if (err && 'ENOENT' !== err.code) {
                Log.warn(
                    {
                        error: err.message,
                        origPath: origPath,
                        archivePath: archivePath,
                        type: type,
                        status: status,
                    },
                    'Failed to archive packet file'
                );
            }

            return err ? cb(null, undefined, err) : cb(null, archivePath); //  never fatal
        });
    };

    //
    //  ── Automatic area creation: pass 1 ──────────────────────────────────
    //
    //  Pass 1 finds FTN area tags in inbound mail that we have no local area
    //  for, so pass 2 can import messages that would otherwise be skipped and
    //  lost (see the unknown-area branch of importMessagesFromPacketFile).
    //
    //  It has to be new, genuinely read-only code.  The import path disposes
    //  of its input as it goes: every tossed .pkt is archived and then
    //  unlinked, and bundles are extracted, tossed and unlinked one at a time
    //  so that a large backlog drains monotonically.  Running the real import
    //  as pass 1 would destroy the mail before pass 2 could see it.  The cost
    //  for bundles is a second archive extraction, paid only when the feature
    //  is switched on.
    //
    this.collectUnknownAreaTagsFromPacket = function (packetPath, cb) {
        let networkName;
        const unknown = new Set();

        new ftnMailPacket.Packet({
            keepTearAndOrigin: false,
            //  a message the import would pass over creates no area
            maxMessageLength: self.getMaxMessageLength(),
        }).read(
            packetPath,
            (entryType, entryData, next) => {
                if ('header' === entryType) {
                    //  The import's own header checks, so a packet it would
                    //  refuse cannot create areas on its way past.
                    const result = self.validatePacketHeader(entryData);
                    if (result.error) {
                        return next(result.error);
                    }

                    networkName = result.networkName;
                    return next(null);
                }

                if ('message' === entryType) {
                    const ftnAreaTag = _.get(entryData, 'meta.FtnProperty.ftn_area');
                    if (ftnAreaTag && !self.getLocalAreaTagByFtnAreaTag(ftnAreaTag)) {
                        unknown.add(ftnAreaTag.toUpperCase());
                    }
                }

                return next(null);
            },
            err => {
                if (err) {
                    Log.debug(
                        { path: packetPath, error: err.message },
                        'Unknown area scan skipped packet'
                    );
                    return cb(null, null);
                }
                return cb(null, { networkName, ftnTags: Array.from(unknown) });
            }
        );
    };

    this.collectUnknownAreaTagsFromPacketDir = function (dir, collected, cb) {
        fs.readdir(dir, (err, files) => {
            if (err) {
                return cb(null);
            }

            const packetFiles = files.filter(
                f => '.pkt' === paths.extname(f).toLowerCase()
            );

            async.eachSeries(
                packetFiles,
                (packetFile, nextFile) => {
                    self.collectUnknownAreaTagsFromPacket(
                        paths.join(dir, packetFile),
                        (scanErr, info) => {
                            if (info && info.ftnTags.length > 0) {
                                const set =
                                    collected[info.networkName] ||
                                    (collected[info.networkName] = new Set());
                                info.ftnTags.forEach(t => set.add(t));
                            }
                            return nextFile(null);
                        }
                    );
                },
                () => cb(null)
            );
        });
    };

    //  Remove everything the scan extracted; the source bundles are untouched
    this.emptyScanTempDir = function (cb) {
        if (!_.isString(self.scanTempDir)) {
            return cb(null);
        }

        fs.readdir(self.scanTempDir, (err, files) => {
            if (err) {
                return cb(null);
            }
            async.each(
                files,
                (f, next) =>
                    fse.remove(paths.join(self.scanTempDir, f), () => next(null)),
                () => cb(null)
            );
        });
    };

    this.collectUnknownAreaTagsFromDirectory = function (importDir, collected, cb) {
        async.series(
            [
                callback =>
                    self.collectUnknownAreaTagsFromPacketDir(
                        importDir,
                        collected,
                        callback
                    ),
                callback => {
                    if (!_.isString(self.scanTempDir)) {
                        return callback(null);
                    }

                    fs.readdir(importDir, (err, files) => {
                        if (err) {
                            return callback(null);
                        }

                        const bundleRegExp = /\.(su|mo|tu|we|th|fr|sa)[0-9a-z]$/i;
                        const bundles = files.filter(f =>
                            bundleRegExp.test(paths.extname(f))
                        );

                        async.eachSeries(
                            bundles,
                            (file, nextFile) => {
                                const fullPath = paths.join(importDir, file);
                                self.archUtil.detectType(fullPath, (err, archName) => {
                                    if (undefined === archName) {
                                        return nextFile(null);
                                    }

                                    self.archUtil.extractTo(
                                        fullPath,
                                        self.scanTempDir,
                                        archName,
                                        extractErr => {
                                            if (extractErr) {
                                                Log.debug(
                                                    {
                                                        path: fullPath,
                                                        error: extractErr.message,
                                                    },
                                                    'Unknown area scan could not extract bundle'
                                                );
                                                return self.emptyScanTempDir(() =>
                                                    nextFile(null)
                                                );
                                            }

                                            self.collectUnknownAreaTagsFromPacketDir(
                                                self.scanTempDir,
                                                collected,
                                                () =>
                                                    self.emptyScanTempDir(() =>
                                                        nextFile(null)
                                                    )
                                            );
                                        }
                                    );
                                });
                            },
                            () => callback(null)
                        );
                    });
                },
            ],
            () => cb(null)
        );
    };

    //  |claimedNames| (optional): lowercased names announced by a TIC in this
    //  same directory, which must not be treated as mail. See getTicClaimedNames.
    this.importPacketFilesFromDirectory = function (
        importDir,
        password,
        claimedNames,
        options,
        cb
    ) {
        if (_.isFunction(options)) {
            cb = options;
            options = {};
        }

        async.waterfall(
            [
                function getPacketFiles(callback) {
                    fs.readdir(importDir, (err, files) => {
                        if (err) {
                            return callback(err);
                        }
                        callback(
                            null,
                            files.filter(
                                f =>
                                    '.pkt' === paths.extname(f).toLowerCase() &&
                                    !(claimedNames && claimedNames.has(f.toLowerCase()))
                            )
                        );
                    });
                },
                function importPacketFiles(packetFiles, callback) {
                    let rejects = [];
                    //  packetFile -> count of messages left out for their length
                    const tooLong = new Map();
                    //  packetFile -> count of NetMail for another system not passed on
                    const notPassedOn = new Map();
                    //  packetFile -> count of NetMail for a name nobody here has
                    const noAddressee = new Map();
                    async.eachSeries(
                        packetFiles,
                        (packetFile, nextFile) => {
                            self.importMessagesFromPacketFile(
                                paths.join(importDir, packetFile),
                                '',
                                options,
                                (err, importStats) => {
                                    if (!err && _.get(importStats, 'tooLongCount') > 0) {
                                        tooLong.set(packetFile, importStats.tooLongCount);
                                    }
                                    if (
                                        !err &&
                                        _.get(importStats, 'notPassedOnCount') > 0
                                    ) {
                                        notPassedOn.set(
                                            packetFile,
                                            importStats.notPassedOnCount
                                        );
                                    }
                                    if (
                                        !err &&
                                        _.get(importStats, 'noAddresseeCount') > 0
                                    ) {
                                        noAddressee.set(
                                            packetFile,
                                            importStats.noAddresseeCount
                                        );
                                    }
                                    if (err) {
                                        Log.debug(
                                            {
                                                path: paths.join(importDir, packetFile),
                                                error: err.toString(),
                                            },
                                            `Failed to import packet file "${paths.basename(
                                                packetFile
                                            )}"`
                                        );

                                        rejects.push(packetFile);
                                    }
                                    nextFile();
                                }
                            );
                        },
                        err => {
                            //  :TODO: Handle err! we should try to keep going though...
                            callback(
                                err,
                                packetFiles,
                                rejects,
                                tooLong,
                                notPassedOn,
                                noAddressee
                            );
                        }
                    );
                },
                function handleProcessedFiles(
                    packetFiles,
                    rejects,
                    tooLong,
                    notPassedOn,
                    noAddressee,
                    callback
                ) {
                    //
                    //  A packet that imported with messages left out for their
                    //  length is kept in the reject directory as well, so the
                    //  sysop can raise maxMessageLength and toss it again. The
                    //  messages imported this time are skipped as duplicates,
                    //  by MSGID or message UUID -- except one with no MSGID in
                    //  an area with allowDupes, which imports again.
                    //
                    const keepTooLongCopy = (packetFile, fullPath, next) => {
                        if (rejects.includes(packetFile) || !tooLong.has(packetFile)) {
                            return next();
                        }

                        self.maybeArchiveImportFile(
                            fullPath,
                            'pkt',
                            'toolong',
                            (err, archivePath, copyErr) => {
                                const count = tooLong.get(packetFile);
                                if (archivePath) {
                                    Log.warn(
                                        { packetPath: fullPath, archivePath, count },
                                        `Packet ${packetFile} had ${count} message(s) too long to import; kept a copy at ${archivePath}`
                                    );
                                } else {
                                    const reason = copyErr ? copyErr.message : 'unknown';
                                    Log.warn(
                                        { packetPath: fullPath, count, error: reason },
                                        `Packet ${packetFile} had ${count} message(s) too long to import; could not keep a copy: ${reason}`
                                    );
                                }
                                return next();
                            }
                        );
                    };

                    //
                    //  The same for a packet with NetMail for another system
                    //  that was neither passed on nor stored: the copy is all
                    //  that is left of those messages. Tossing it again passes
                    //  on once more whatever in it was passed on this time.
                    //
                    const keepNotPassedOnCopy = (packetFile, fullPath, next) => {
                        if (
                            rejects.includes(packetFile) ||
                            !notPassedOn.has(packetFile)
                        ) {
                            return next();
                        }

                        self.maybeArchiveImportFile(
                            fullPath,
                            'pkt',
                            'notpassedon',
                            (err, archivePath, copyErr) => {
                                const count = notPassedOn.get(packetFile);
                                if (archivePath) {
                                    Log.warn(
                                        { packetPath: fullPath, archivePath, count },
                                        `Packet ${packetFile} had ${count} NetMail for another system not passed on; kept a copy at ${archivePath}`
                                    );
                                } else {
                                    const reason = copyErr ? copyErr.message : 'unknown';
                                    Log.warn(
                                        { packetPath: fullPath, count, error: reason },
                                        `Packet ${packetFile} had ${count} NetMail for another system not passed on; could not keep a copy: ${reason}`
                                    );
                                }
                                return next();
                            }
                        );
                    };

                    //
                    //  And for a packet with NetMail for a name nobody here
                    //  has: the copy is there to toss again once the user or
                    //  the netMail.aliases entry exists. What was imported
                    //  this time is then skipped as a duplicate.
                    //
                    const keepNoAddresseeCopy = (packetFile, fullPath, next) => {
                        if (
                            rejects.includes(packetFile) ||
                            !noAddressee.has(packetFile)
                        ) {
                            return next();
                        }

                        self.maybeArchiveImportFile(
                            fullPath,
                            'pkt',
                            'noaddressee',
                            (err, archivePath, copyErr) => {
                                const count = noAddressee.get(packetFile);
                                if (archivePath) {
                                    Log.warn(
                                        { packetPath: fullPath, archivePath, count },
                                        `Packet ${packetFile} had ${count} NetMail for an unknown user; kept a copy at ${archivePath}`
                                    );
                                } else {
                                    const reason = copyErr ? copyErr.message : 'unknown';
                                    Log.warn(
                                        { packetPath: fullPath, count, error: reason },
                                        `Packet ${packetFile} had ${count} NetMail for an unknown user; could not keep a copy: ${reason}`
                                    );
                                }
                                return next();
                            }
                        );
                    };

                    async.each(
                        packetFiles,
                        (packetFile, nextFile) => {
                            //  possibly archive, then remove original
                            const fullPath = paths.join(importDir, packetFile);
                            const keepCopies = done =>
                                keepTooLongCopy(packetFile, fullPath, () =>
                                    keepNotPassedOnCopy(packetFile, fullPath, () =>
                                        keepNoAddresseeCopy(packetFile, fullPath, done)
                                    )
                                );
                            keepCopies(() => {
                                self.maybeArchiveImportFile(
                                    fullPath,
                                    'pkt',
                                    rejects.includes(packetFile) ? 'reject' : 'good',
                                    () => {
                                        fs.unlink(fullPath, () => {
                                            return nextFile(null);
                                        });
                                    }
                                );
                            });
                        },
                        err => {
                            callback(err);
                        }
                    );
                },
            ],
            err => {
                cb(err);
            }
        );
    };

    this.importFromDirectory = function (inboundType, importDir, cb) {
        //  which inbound the packets being tossed came from: it decides
        //  whether a `routeNetMail: secure` node is taken at its word
        const importOptions = { inboundType };

        async.waterfall(
            [
                //
                //  Work out which files a TIC in this directory has already
                //  spoken for, before any stage that consumes files runs.
                //
                function findTicClaimedNames(callback) {
                    //
                    //  Only a TIC we would actually process may reserve a name.
                    //  A .tic in the *unsecure* inbound is left unprocessed by
                    //  secureInOnly and therefore never removed, so honouring its
                    //  claim would let an unauthenticated peer permanently shield
                    //  any file it names from the packet and bundle stages.
                    //
                    if (!self.ticProcessingAllowed(inboundType)) {
                        return callback(null, new Set());
                    }

                    fs.readdir(importDir, (err, files) => {
                        if (err) {
                            //  the packet stage reports the real error
                            return callback(null, new Set());
                        }

                        self.getTicClaimedNames(importDir, files, claimed => {
                            return callback(null, claimed);
                        });
                    });
                },
                //  ...then .pkt files
                function importPacketFiles(claimedNames, callback) {
                    self.importPacketFilesFromDirectory(
                        importDir,
                        '',
                        claimedNames,
                        importOptions,
                        err => {
                            callback(err, claimedNames);
                        }
                    );
                },
                function discoverBundles(claimedNames, callback) {
                    fs.readdir(importDir, (err, files) => {
                        if (err) {
                            return callback(null, []);
                        }

                        //  :TODO: if we do much more of this, probably just use the glob module
                        //  anchored: only a *trailing* day-of-week pair plus one
                        //  character is a bundle, so ".sa1x" is not one
                        const bundleRegExp = /\.(su|mo|tu|we|th|fr|sa)[0-9a-z]$/i;
                        files = files.filter(f => {
                            const fext = paths.extname(f);
                            return (
                                bundleRegExp.test(fext) &&
                                !claimedNames.has(f.toLowerCase())
                            );
                        });

                        async.map(
                            files,
                            (file, transform) => {
                                const fullPath = paths.join(importDir, file);
                                self.archUtil.detectType(fullPath, (err, archName) => {
                                    transform(null, {
                                        path: fullPath,
                                        archName: archName,
                                    });
                                });
                            },
                            (err, bundleFiles) => {
                                callback(err, bundleFiles);
                            }
                        );
                    });
                },
                function importBundles(bundleFiles, callback) {
                    //
                    //  Process each bundle to *completion* individually:
                    //  extract -> toss its .pkt(s) -> archive + unlink the source
                    //  bundle.  Doing cleanup per-bundle (rather than once at the
                    //  very end) means partial progress is durable: if this pass is
                    //  interrupted -- e.g. the import watchdog fires on a large
                    //  backlog -- every bundle already handled stays removed and is
                    //  not re-processed next cycle.  The backlog therefore drains
                    //  monotonically instead of being re-tossed forever.
                    //
                    const finishBundle = (bundleFile, status, nextFile) => {
                        //  Archive (rejects only, per maybeArchiveImportFile) then
                        //  remove the source so it is not re-processed next cycle.
                        self.maybeArchiveImportFile(
                            bundleFile.path,
                            'bundle',
                            status,
                            () => {
                                fs.unlink(bundleFile.path, err => {
                                    //  ENOENT: an overlapping import cycle already
                                    //  removed it -- harmless, not an error.
                                    if (err && 'ENOENT' !== err.code) {
                                        Log.error(
                                            {
                                                path: bundleFile.path,
                                                error: err.message,
                                            },
                                            'Failed unlinking bundle'
                                        );
                                    }
                                    return nextFile(null);
                                });
                            }
                        );
                    };

                    async.eachSeries(
                        bundleFiles,
                        (bundleFile, nextFile) => {
                            if (bundleFile.archName === undefined) {
                                Log.warn(
                                    { fileName: bundleFile.path },
                                    'Unknown bundle archive type'
                                );

                                //  can't extract it; archive as reject + remove
                                return finishBundle(bundleFile, 'reject', nextFile);
                            }

                            Log.debug({ bundleFile: bundleFile }, 'Processing bundle');

                            //
                            //  Each bundle is extracted to a directory of its
                            //  own, removed when the bundle is done with
                            //  whatever the outcome.  Nothing a bundle leaves
                            //  behind (a failed extraction can stop half way)
                            //  is then tossed with the next one, which may
                            //  have come through the other inbound.
                            //
                            fs.mkdtemp(
                                paths.join(self.importTempDir, 'bundle-'),
                                (mkErr, bundleDir) => {
                                    if (mkErr) {
                                        //  nothing was extracted: leave the
                                        //  bundle for the next import
                                        Log.warn(
                                            {
                                                path: bundleFile.path,
                                                error: mkErr.message,
                                            },
                                            'Failed to create a directory to extract bundle to'
                                        );
                                        return nextFile(null);
                                    }

                                    const done = status =>
                                        fse.remove(bundleDir, rmErr => {
                                            if (rmErr) {
                                                Log.warn(
                                                    {
                                                        path: bundleDir,
                                                        error: rmErr.message,
                                                    },
                                                    'Failed to remove bundle extraction directory'
                                                );
                                            }
                                            return finishBundle(
                                                bundleFile,
                                                status,
                                                nextFile
                                            );
                                        });

                                    self.archUtil.extractTo(
                                        bundleFile.path,
                                        bundleDir,
                                        bundleFile.archName,
                                        extractErr => {
                                            if (extractErr) {
                                                Log.warn(
                                                    {
                                                        path: bundleFile.path,
                                                        error: extractErr.message,
                                                    },
                                                    'Failed to extract bundle'
                                                );
                                                return done('reject');
                                            }

                                            //  Toss the .pkt(s) this bundle produced
                                            self.importPacketFilesFromDirectory(
                                                bundleDir,
                                                '',
                                                null, //  bundle contents are never TIC payloads
                                                importOptions,
                                                importErr => {
                                                    if (importErr) {
                                                        //  a directory or archive
                                                        //  step failed, with packets
                                                        //  perhaps not tossed yet:
                                                        //  keep the bundle
                                                        Log.warn(
                                                            {
                                                                importDir: bundleDir,
                                                                error: importErr.message,
                                                            },
                                                            'Error importing packets from extracted bundle'
                                                        );
                                                        return done('reject');
                                                    }
                                                    return done('good');
                                                }
                                            );
                                        }
                                    );
                                }
                            );
                        },
                        err => {
                            return callback(err);
                        }
                    );
                },
                function importTicFiles(callback) {
                    self.processTicFilesInDirectory(inboundType, importDir, err => {
                        return callback(err);
                    });
                },
            ],
            err => {
                cb(err);
            }
        );
    };

    this.createTempDirectories = function (cb) {
        temptmp.mkdir({ prefix: 'enigftnexport-' }, (err, tempDir) => {
            if (err) {
                return cb(err);
            }

            self.exportTempDir = tempDir;

            temptmp.mkdir({ prefix: 'enigftnimport-' }, (err, tempDir) => {
                self.importTempDir = tempDir;
                if (err) {
                    return cb(err);
                }

                //  Kept separate from importTempDir: the read-only area scan
                //  extracts bundles here and deletes what it extracted, while
                //  the import path unlinks packets out of its own directory as
                //  it tosses them.  Sharing one would have each removing the
                //  other's work.
                temptmp.mkdir({ prefix: 'enigftnareascan-' }, (err, tempDir) => {
                    self.scanTempDir = tempDir;
                    cb(err);
                });
            });
        });
    };

    //  Starts an export block - returns true if we can proceed
    this.exportingStart = function () {
        if (!this.exportRunning) {
            this.exportRunning = true;
            return true;
        }

        return false;
    };

    //  ends an export block
    this.exportingEnd = function (cb) {
        this.exportRunning = false;

        if (cb) {
            return cb(null);
        }
    };

    //
    //  Run a full scan/export now unless one is already running, logging
    //  |reasonDesc| as it starts. Returns false, without calling |cb|, if one
    //  is; otherwise |cb(err)| is called once the export is done. Used by the
    //  export schedule and by an ExportBSORequested request.
    //
    this.tryExportNow = function (reasonDesc, cb) {
        if (!this.exportingStart()) {
            return false;
        }

        Log.info({ module: exports.moduleInfo.name }, reasonDesc);

        this.performExport(err => {
            this.exportingEnd();
            if (err) {
                Log.warn(
                    { module: exports.moduleInfo.name, error: err.message },
                    'Message scan/export failed'
                );
            } else {
                Log.debug(
                    { module: exports.moduleInfo.name },
                    'Message scan/export finished'
                );
            }
            if (cb) {
                return cb(err || null);
            }
        });

        return true;
    };

    //
    //  |supersedes| is the stored file a "Replaces" matched, if any. It is
    //  overwritten only when the payload lands on exactly that path; anything
    //  else already at |dst| belongs to some other entry and is renamed
    //  around. See tic_store.js.
    //
    this.copyTicAttachment = function (src, dst, supersedes, cb) {
        return ticStore.storePayload(src, dst, { supersedes }, cb);
    };

    //
    //  Put a transit payload where forwarding can find it.
    //
    //  The file base half of store() reduced to what a passthrough echo
    //  actually needs: a path to queue. No FileEntry, no storage tag, no
    //  description resolution -- there is nowhere for any of it to go.
    //
    //  |wasRenamedOnCollision| stays false by construction. A transit file is
    //  stored under exactly the name it was announced as or not at all, since
    //  BinkP offers a file by its basename and a downlink that cannot match the
    //  announcement is left with an orphan. storeTransitFile() refuses rather
    //  than renaming, which is the same conclusion forwardTicToDownlinks()
    //  reaches for a collision-renamed import.
    //
    this.storeTicPassthrough = function (ticFileInfo, localInfo, cb) {
        const fileName = ticFileInfo.longFileName;
        if (!fileName) {
            return cb(Errors.Invalid('TIC names no usable file'));
        }

        //
        //  Whether a name already in transit is still owed to somebody. Only
        //  the spool can say, and it is the same question "oputil bso list"
        //  answers -- which is why #753 did not need an expiry policy to decide
        //  when a transit file may go.
        //
        const isReferenced = (path, done) => {
            self.transitReferencedPaths((err, referenced) => {
                if (err) {
                    return done(err);
                }
                return done(null, referenced.has(paths.resolve(path)));
            });
        };

        ticPassthrough.storeTransitFile(
            ticFileInfo.filePath,
            fileName,
            localInfo.externalAreaTag,
            isReferenced,
            //  What a "Replaces" matched, if anything. findExistingItem() has
            //  already resolved it; a same-name supersede is not a duplicate.
            localInfo.oldPath,
            (err, finalPath) => {
                if (err) {
                    return cb(err);
                }

                localInfo.newPath = finalPath;
                localInfo.wasRenamedOnCollision = false;

                Log.debug(
                    {
                        path: finalPath,
                        area: localInfo.externalAreaTag,
                    },
                    'Stored TIC payload in transit'
                );

                return cb(null, localInfo);
            }
        );
    };

    //
    //  Every path any flow file still names, sent or not, as a Set of resolved
    //  absolute paths.
    //
    //  One spool walk answers both transit questions -- "is this name still
    //  owed to somebody?" and "what may the sweep delete?" -- so they cannot
    //  disagree with each other.
    //
    //  A BsoSpool over our outbound, as the mailer sees it.
    this.outboundSpool = function () {
        const { BsoSpool } = require('../binkp/bso_spool.js');
        const { flowPathSettings } = require('../bso_flow_paths.js');
        const config = Config();

        return new BsoSpool({
            paths: _.get(config, 'scannerTossers.ftn_bso.paths', {}),
            networks: _.get(config, 'messageNetworks.ftn.networks', {}),
            defaultNetwork: _.get(config, 'scannerTossers.ftn_bso.defaultNetwork'),
            flowPaths: flowPathSettings(config),
        });
    };

    this.transitReferencedPaths = function (cb) {
        const spool = self.outboundSpool();

        //
        //  A flow file we could not read contributes no references, which is
        //  indistinguishable from a node that owes nothing -- and both callers
        //  of this treat "unreferenced" as permission to destroy something. So
        //  an incomplete answer is no answer.
        //
        //  inspectOutbound() reads without the .bsy lock, and performImport
        //  runs on NewInboundBSO, i.e. while sessions are marking lines.
        //  ENiGMA's own rewrites replace a flow file atomically, but one owned
        //  by another user is changed in place (see rewriteFlowFile() in
        //  core/bso_flow.js), and other mailers rewrite theirs in place too.
        //  A read that lands mid-rewrite and comes back empty is reported as
        //  unreadable by readFlowFile(), and ends up here. So does a flow file
        //  that is a link into a protected directory: it is not read, so what
        //  it names is unknown, and a transit payload it names must not look
        //  unwanted. The mailer warns about such a link hourly by name.
        //
        const unreadable = [];

        spool
            .inspectOutbound({ onUnreadable: p => unreadable.push(p) })
            .then(nodes => {
                if (unreadable.length > 0) {
                    return cb(
                        Errors.General(
                            `${unreadable.length} flow file(s) could not be read, or are links ` +
                                `into a protected directory and not read (${unreadable.join(
                                    ', '
                                )}); the outbound picture is incomplete`
                        )
                    );
                }

                const referenced = new Set();
                nodes.forEach(node =>
                    node.entries.forEach(entry => {
                        if (entry.path) {
                            referenced.add(paths.resolve(entry.path));
                        }
                    })
                );
                return cb(null, referenced);
            })
            .catch(err => cb(err));
    };

    //
    //  Delete transit payloads no downlink still owes (#753).
    //
    //  Never fatal, and never the thing that fails an import. The worst case of
    //  a failed sweep is a transit directory holding a file slightly longer
    //  than it needed to.
    //
    this.sweepTransitFiles = function (cb) {
        const ticAreas = _.get(Config(), 'scannerTossers.ftn_bso.ticAreas', {});
        const anyPassthrough = Object.values(ticAreas).some(area =>
            ticPassthrough.isPassthroughArea(area)
        );

        if (!anyPassthrough) {
            return cb(null);
        }

        self.transitReferencedPaths((err, referenced) => {
            if (err) {
                Log.debug(
                    { error: err.message },
                    'Could not read the outbound; skipping the transit sweep this pass'
                );
                return cb(null);
            }

            ticPassthrough.sweepTransit(referenced, () => cb(null));
        });
    };

    this.getLocalAreaTagsForTic = function () {
        const config = Config();
        return [
            ...new Set([
                ...Object.keys(config.scannerTossers.ftn_bso.ticAreas || {}),
                //  A configuration without a fileBase block at all is valid --
                //  and reaches here from the startup diagnostics, which must
                //  never be the thing that stops a system booting.
                ...Object.keys(_.get(config, 'fileBase.areas') || {}),
            ]),
        ];
    };

    //
    //  What file scanning (#291) is told about a TIC payload: the name it will
    //  be stored or relayed under, and where it came from, for the quarantine
    //  sidecar and the operator notice.
    //
    this.ticFileScanContext = function (ticFileInfo, localInfo) {
        return {
            fileName:
                ticFileInfo.longFileName ||
                (ticFileInfo.filePath && paths.basename(ticFileInfo.filePath)),
            //  a passthrough echo has no local area
            areaTag: localInfo.passthrough ? undefined : localInfo.areaTag,
            ticInfo: {
                area: localInfo.externalAreaTag,
                origin: ticFileInfo.getAsString('Origin'),
                from: ticFileInfo.getAsString('From'),
                ticFileName: paths.basename(ticFileInfo.path),
                passthrough: !!localInfo.passthrough,
                //  for the sidecar, so that a release loses nothing
                shortFileName: ticFileInfo.getAsString('File'),
                desc: ticFileInfo.getAsString('Desc'),
                ldesc: ticFileInfo.getAsString('Ldesc', '\n'),
            },
        };
    };

    //
    //  Quarantine or delete a payload file scanning rejected, and hang what
    //  happened on |rejectedErr| for the pass's operator notice; see
    //  processTicFilesInDirectory(). Never fails; calls back (null, disposed).
    //
    //  An infected payload that cannot be quarantined is deleted instead (see
    //  applyFailAction()). One that could not be moved at all is unlinked
    //  with its .tic by the reject path -- and, if it was only held and so
    //  may be clean, archived to |reject| first.
    //
    this.disposeRejectedTicPayload = function (ticFileInfo, rejectedErr, cb) {
        FileScanner.applyFailAction(
            ticFileInfo.filePath,
            rejectedErr.verdict,
            rejectedErr.scanContext,
            (err, disposition) => {
                if (err) {
                    Log.error(
                        {
                            error: err.message,
                            file: ticFileInfo.filePath,
                            verdict: rejectedErr.verdict.result,
                        },
                        'Failed to quarantine or delete rejected TIC payload'
                    );
                    disposition = { error: err.message, path: ticFileInfo.filePath };
                }

                rejectedErr.scanRejection = {
                    ctx: rejectedErr.scanContext,
                    verdict: rejectedErr.verdict,
                    disposition,
                };
                return cb(null, !err);
            }
        );
    };

    this.processSingleTicFile = function (ticFileInfo, inboundType, cb) {
        Log.debug(
            { tic: ticFileInfo.path, file: ticFileInfo.getAsString('File') },
            'Processing TIC file'
        );

        async.waterfall(
            [
                function authorizeSenderForArea(callback) {
                    const auth = self.authorizeTicSenderForArea(ticFileInfo);
                    if (!auth.ok) {
                        return callback(Errors.AccessDenied(auth.reason));
                    }
                    return callback(null);
                },
                function generalValidation(callback) {
                    const sysConfig = Config();
                    const config = {
                        nodes: sysConfig.scannerTossers.ftn_bso.nodes,
                        defaultPassword: sysConfig.scannerTossers.ftn_bso.tic.password,
                        localAreaTags: self.getLocalAreaTagsForTic(),
                    };

                    ticFileInfo.validate(config, (err, localInfo) => {
                        if (err) {
                            Log.trace({ reason: err.message }, 'Validation failure');
                            return callback(err);
                        }

                        //  remembered for the forwarding gate, which is stricter
                        //  than the import gate -- see forwardTicToDownlinks()
                        localInfo.inboundType = inboundType;
                        localInfo.externalAreaTag = ticFileInfo
                            .getAsString('Area')
                            .toUpperCase();

                        //
                        //  We may need to map |localAreaTag| back to real
                        //  areaTag if it's a mapping/alias. Matched case
                        //  insensitively, as forwarding and the publish check
                        //  both do -- see ticForward.areaConfigFor() for what
                        //  the three of them disagreeing used to cost.
                        //
                        const mappedLocalAreaTag = ticForward.areaConfigFor(
                            _.get(Config(), 'scannerTossers.ftn_bso.ticAreas'),
                            localInfo.areaTag
                        );

                        if (mappedLocalAreaTag) {
                            if (_.isString(mappedLocalAreaTag.areaTag)) {
                                localInfo.areaTag = mappedLocalAreaTag.areaTag;
                                localInfo.hashTags = mappedLocalAreaTag.hashTags; //  override default for node
                                localInfo.storageTag = mappedLocalAreaTag.storageTag; //  override default
                            } else if (_.isString(mappedLocalAreaTag)) {
                                localInfo.areaTag = mappedLocalAreaTag;
                            }
                        }

                        //
                        //  A passthrough echo is carried for our downlinks and
                        //  never stored locally (#753). Decided once, here,
                        //  because four later steps branch on it and working it
                        //  out separately in each invites them to disagree
                        //  about whether there is a file base entry.
                        //
                        localInfo.passthrough =
                            ticPassthrough.isPassthroughArea(mappedLocalAreaTag);

                        return callback(null, localInfo);
                    });
                },
                function findExistingItem(localInfo, callback) {
                    //
                    //  We will need to look for an existing item to replace/update if:
                    //  a) The TIC file has a "Replaces" field
                    //  b) The general or node specific |allowReplace| is true
                    //
                    //  Replace specifies a DOS 8.3 *pattern* which is allowed to have
                    //  ? and * characters. For example, RETRONET.*
                    //
                    //  Lastly, we will only replace if the item is in the same/specified area
                    //  and that come from the same origin as a previous entry.
                    //
                    const allowReplace = _.get(
                        Config().scannerTossers.ftn_bso.nodes,
                        [localInfo.node, 'tic', 'allowReplace'],
                        Config().scannerTossers.ftn_bso.tic.allowReplace
                    );
                    const replaces = ticFileInfo.getAsString('Replaces');

                    if (!allowReplace || !replaces) {
                        return callback(null, localInfo);
                    }

                    //
                    //  A transit file has no database row to find it by, so the
                    //  lookup is by name inside the echo's own transit
                    //  directory. |oldPath| is all the downstream steps want:
                    //  dequeueReplacedForDownlinks() scrubs it from every
                    //  downlink that has not collected it, and cleanupOldFile()
                    //  unlinks it. |existingFileId| is the flag that says
                    //  "something is being replaced" -- there is no file base
                    //  entry to update, so a sentinel rather than a row id.
                    //
                    if (localInfo.passthrough) {
                        return ticPassthrough.findReplacedTransitFile(
                            replaces,
                            localInfo.externalAreaTag,
                            (err, oldPath) => {
                                if (err) {
                                    return callback(err);
                                }
                                if (oldPath) {
                                    localInfo.existingFileId = 'transit';
                                    localInfo.oldPath = oldPath;
                                    localInfo.oldFileName = paths.basename(oldPath);
                                }
                                return callback(null, localInfo);
                            }
                        );
                    }

                    const metaPairs = [
                        {
                            name: 'short_file_name',
                            value: replaces.toUpperCase(), //  we store upper as well
                            wildcards: true, //  value may contain wildcards
                        },
                        {
                            name: 'tic_origin',
                            value: ticFileInfo.getAsString('Origin'),
                        },
                    ];

                    FileEntry.findFiles(
                        { metaPairs: metaPairs, areaTag: localInfo.areaTag },
                        (err, fileIds) => {
                            if (err) {
                                return callback(err);
                            }

                            //  0:1 allowed
                            if (1 === fileIds.length) {
                                localInfo.existingFileId = fileIds[0];

                                //  fetch old filename - we may need to remove it if replacing with a new name
                                FileEntry.loadBasicEntry(
                                    localInfo.existingFileId,
                                    {},
                                    (err, info) => {
                                        if (info) {
                                            Log.trace(
                                                {
                                                    fileId: localInfo.existingFileId,
                                                    oldFileName: info.fileName,
                                                    oldStorageTag: info.storageTag,
                                                },
                                                'Existing TIC file target to be replaced'
                                            );

                                            localInfo.oldFileName = info.fileName;
                                            localInfo.oldStorageTag = info.storageTag;

                                            //
                                            //  Resolved once, here, where the
                                            //  storage tag is learned: both the
                                            //  downlink dequeue and the physical
                                            //  cleanup need it, and computing it
                                            //  twice invites the two to disagree
                                            //  about which file is being replaced.
                                            //
                                            const oldStorageDir =
                                                getAreaStorageDirectoryByTag(
                                                    info.storageTag
                                                );
                                            if (oldStorageDir) {
                                                localInfo.oldPath = paths.join(
                                                    oldStorageDir,
                                                    info.fileName
                                                );
                                            }
                                        }
                                        return callback(null, localInfo); //  continue even if we couldn't find an old match
                                    }
                                );
                            } else if (fileIds.length > 1) {
                                return callback(
                                    Errors.General(
                                        `More than one existing entry for TIC in ${
                                            localInfo.areaTag
                                        } ([${fileIds.join(', ')}])`
                                    )
                                );
                            } else {
                                return callback(null, localInfo);
                            }
                        }
                    );
                },
                function scan(localInfo, callback) {
                    //
                    //  File scanning (#291) sees every TIC payload, stored or
                    //  passed through. A rejection stops the import here,
                    //  before anything is stored or forwarded; what happens
                    //  to the payload is up to processTicFilesInDirectory():
                    //  an infected one is quarantined or deleted at once, a
                    //  held one (the scanner failed) is held and tried again.
                    //
                    const fileScanCtx = self.ticFileScanContext(ticFileInfo, localInfo);
                    const scanned = (err, fileEntry) => {
                        localInfo.fileEntry = fileEntry;
                        return callback(err, localInfo);
                    };

                    //
                    //  Nothing to scan into. The scanner's whole output is a
                    //  FileEntry -- hashes, archive type, FILE_ID.DIZ, release
                    //  year -- and a transit file gets no database row, so all
                    //  of that work would be discarded. validate() has already
                    //  computed the CRC-32 (or SHA-256) we need for the
                    //  outgoing TIC, from the bytes we actually received.
                    //
                    //  File scanning cannot ride along inside scanFile() for
                    //  the same reason, so it is called directly: without it
                    //  an infected file would be relayed to every downlink.
                    //
                    if (localInfo.passthrough) {
                        return FileScanner.scanFile(
                            ticFileInfo.filePath,
                            Object.assign(
                                {
                                    source: FileScanner.ScanSources.Tic,
                                    sha256: localInfo.sha256, //  *may* be known
                                },
                                fileScanCtx
                            ),
                            err => scanned(err)
                        );
                    }

                    const scanOpts = {
                        sha256: localInfo.sha256, //  *may* have already been calculated
                        scanSource: FileScanner.ScanSources.Tic,
                        scanContext: fileScanCtx,
                        meta: {
                            //  some TIC-related metadata we always want
                            short_file_name: ticFileInfo
                                .getAsString('File')
                                .toUpperCase(), //  upper to ensure no case issues later; this should be a DOS 8.3 name
                            tic_origin: ticFileInfo.getAsString('Origin'),
                            tic_desc: ticFileInfo.getAsString('Desc'),
                            upload_by_username: _.get(
                                Config().scannerTossers.ftn_bso.nodes,
                                [localInfo.node, 'tic', 'uploadBy'],
                                Config().scannerTossers.ftn_bso.tic.uploadBy
                            ),
                        },
                    };

                    const ldesc = ticFileInfo.getAsString('Ldesc', '\n');
                    if (ldesc) {
                        scanOpts.meta.tic_ldesc = ldesc;
                    }

                    //
                    //  We may have TIC auto-tagging for this node and/or specific (remote) area
                    //
                    const hashTags =
                        localInfo.hashTags ||
                        _.get(Config().scannerTossers.ftn_bso.nodes, [
                            localInfo.node,
                            'tic',
                            'hashTags',
                        ]); //  catch-all*/

                    if (hashTags) {
                        scanOpts.hashTags = new Set(hashTags.split(/[\s,]+/));
                    }

                    if (localInfo.crc32) {
                        scanOpts.meta.file_crc32 = localInfo.crc32.toString(16); //  again, *may* have already been calculated
                    }

                    scanFile(ticFileInfo.filePath, scanOpts, (err, fileEntry) => {
                        if (err) {
                            Log.trace({ reason: err.message }, 'Scanning failed');
                        }

                        return scanned(err, fileEntry);
                    });
                },
                function store(localInfo, callback) {
                    //
                    //  A passthrough echo has no local area to store into: the
                    //  payload goes to the echo's transit directory and lives
                    //  only as long as some downlink still owes it (#753).
                    //
                    //  This step was the blocker. getFileAreaByTag() below
                    //  hard-fails without a local area, so a hub carrying forty
                    //  echoes had to keep forty file areas -- with the disk and
                    //  file base clutter that implies -- to relay files its own
                    //  users would never browse.
                    //
                    if (localInfo.passthrough) {
                        return self.storeTicPassthrough(ticFileInfo, localInfo, callback);
                    }

                    //
                    //  Move file to final area storage and persist to DB
                    //
                    const areaInfo = getFileAreaByTag(localInfo.areaTag);
                    if (!areaInfo) {
                        return callback(
                            Errors.UnexpectedState(
                                `Could not get area for tag ${localInfo.areaTag}`
                            )
                        );
                    }

                    const storageTag = localInfo.storageTag || areaInfo.storageTags[0];
                    if (!isValidStorageTag(storageTag)) {
                        return callback(
                            Errors.Invalid(`Invalid storage tag: ${storageTag}`)
                        );
                    }

                    localInfo.fileEntry.storageTag = storageTag;
                    localInfo.fileEntry.areaTag = localInfo.areaTag;
                    localInfo.fileEntry.fileName = ticFileInfo.longFileName;

                    //
                    //  We may now have two descriptions: from .DIZ/etc. or the TIC itself.
                    //  Determine which one to use using |descPriority| and availability.
                    //
                    //  We will still fallback as needed from <priority1> -> <priority2> -> <fromFileName>
                    //
                    const descPriority = _.get(
                        Config().scannerTossers.ftn_bso.nodes,
                        [localInfo.node, 'tic', 'descPriority'],
                        Config().scannerTossers.ftn_bso.tic.descPriority
                    );

                    if ('tic' === descPriority) {
                        const origDesc = localInfo.fileEntry.desc;
                        localInfo.fileEntry.desc =
                            ticFileInfo.getAsString('Ldesc') ||
                            origDesc ||
                            getDescFromFileName(ticFileInfo.filePath);
                    } else {
                        //  see if we got desc from .DIZ/etc.
                        const fromDescFile = 'descFile' === localInfo.fileEntry.descSrc;
                        localInfo.fileEntry.desc = fromDescFile
                            ? localInfo.fileEntry.desc
                            : ticFileInfo.getAsString('Ldesc');
                        localInfo.fileEntry.desc =
                            localInfo.fileEntry.desc ||
                            getDescFromFileName(ticFileInfo.filePath);
                    }

                    const areaStorageDir = getAreaStorageDirectoryByTag(storageTag);
                    if (!areaStorageDir) {
                        return callback(
                            Errors.UnexpectedState(
                                `Could not get storage directory for tag ${localInfo.areaTag}`
                            )
                        );
                    }

                    const isUpdate = localInfo.existingFileId ? true : false;

                    if (isUpdate) {
                        //  we need to *update* an existing record/file
                        localInfo.fileEntry.fileId = localInfo.existingFileId;
                    }

                    const dst = paths.join(areaStorageDir, localInfo.fileEntry.fileName);

                    self.copyTicAttachment(
                        ticFileInfo.filePath,
                        dst,
                        isUpdate ? localInfo.oldPath : undefined,
                        (err, finalPath) => {
                            if (err) {
                                Log.info(
                                    { reason: err.message },
                                    'Failed to copy TIC attachment'
                                );
                                return callback(err);
                            }

                            if (dst !== finalPath) {
                                localInfo.fileEntry.fileName = paths.basename(finalPath);
                            }

                            //
                            //  |finalPath|, not |dst|: copyFileWithCollisionHandling()
                            //  renames around an existing file, and |dst| then names
                            //  something else entirely. Only fileEntry.fileName was
                            //  being corrected. Dormant while cleanupOldFile() was the
                            //  sole reader -- it returns early on the path where a
                            //  collision can happen -- but forwarding reads this to
                            //  decide what to ship.
                            //
                            localInfo.newPath = finalPath;
                            localInfo.wasRenamedOnCollision = dst !== finalPath;

                            localInfo.fileEntry.persist(isUpdate, err => {
                                return callback(err, localInfo);
                            });
                        }
                    );
                },
                function forwardToDownlinks(localInfo, callback) {
                    //
                    //  Pass the file on to any downlinks for this echo, before
                    //  the inbound copies are removed. We forward the *file
                    //  base* copy, not the inbound one -- which is what htick
                    //  (sendToLinks -> PutFileOnLink) and Synchronet's tickit
                    //  (do_move, then forward_tic) both do -- so the only real
                    //  ordering requirement is that |store| has run.
                    //
                    //  Never fails the import. A spool hiccup on one downlink
                    //  must not turn a successful import into a rejection, which
                    //  would archive the TIC and its payload.
                    //
                    self.forwardTicToDownlinks(ticFileInfo, localInfo, (_e, result) => {
                        //
                        //  A stored area is done here either way: the payload
                        //  is in the file base, and a downlink we could not
                        //  queue for simply missed this file.
                        //
                        if (!localInfo.passthrough) {
                            return callback(null, localInfo);
                        }

                        //
                        //  A passthrough area keeps no local copy, so a file
                        //  queued for nobody is a file about to be swept. If we
                        //  tried every downlink and got none of them -- all
                        //  busy, which is the ordinary state of a node that is
                        //  mid-session, and performImport runs on exactly that
                        //  event -- then finishing "successfully" here unlinks
                        //  the inbound TIC and payload and the sweep destroys
                        //  the last copy. Silently, with no retry.
                        //
                        //  So: take the transit copy back out (nothing
                        //  references it, by definition of queued === 0) and
                        //  hold the TIC for the next pass, the same way a
                        //  payload that has not arrived yet is held. Bounded by
                        //  tic.holdMaxAgeMs like any other hold.
                        //
                        const stalled =
                            result && result.attempted > 0 && 0 === result.queued;

                        if (!stalled) {
                            return callback(null, localInfo);
                        }

                        Log.info(
                            {
                                tic: ticFileInfo.path,
                                area: localInfo.externalAreaTag,
                                downlinks: result.attempted,
                            },
                            'No downlink could be queued for this passthrough file; holding it for the next pass'
                        );

                        return fs.unlink(localInfo.newPath, () =>
                            callback(
                                Errors.General(
                                    `Could not queue "${paths.basename(
                                        localInfo.newPath
                                    )}" for any downlink of ${localInfo.externalAreaTag}`,
                                    TicFileInfo.ReasonCodes.ForwardDeferred
                                )
                            )
                        );
                    });
                },
                function cleanupOldFile(localInfo, callback) {
                    if (!localInfo.existingFileId) {
                        return callback(null, localInfo);
                    }

                    const oldPath = localInfo.oldPath;
                    if (!oldPath) {
                        return callback(null, localInfo);
                    }

                    //  if we updated a file in place, don't delete it! Compared
                    //  the way tic_store.js decided to overwrite it.
                    if (
                        localInfo.newPath &&
                        paths.resolve(localInfo.newPath) === paths.resolve(oldPath)
                    ) {
                        Log.trace(
                            { path: oldPath },
                            'TIC file replaced in place. Nothing to remove.'
                        );
                        return callback(null, localInfo);
                    }

                    fs.unlink(oldPath, err => {
                        if (err) {
                            Log.warn(
                                { error: err.message, oldPath: oldPath },
                                'Failed removing old physical file during TIC replacement'
                            );
                        } else {
                            Log.trace(
                                { oldPath: oldPath },
                                'Removed old physical file during TIC replacement'
                            );
                        }
                        return callback(null, localInfo); //  continue even if err
                    });
                },
            ],
            (err, localInfo) => {
                if (err) {
                    //  a TIC missing "File" has no payload path at all; name it
                    //  by the announcement, or failing that by the TIC itself
                    const fileName =
                        ticFileInfo.getAsString('File') ||
                        paths.basename(ticFileInfo.path);

                    //
                    //  A payload that simply has not landed yet is the expected
                    //  state of a TIC announced ahead of its file, and it repeats
                    //  every pass until the file shows up. The caller decides
                    //  whether to hold or reject and says so at a useful level;
                    //  logging it as a failure here would only be noise.
                    //
                    const level = TicFileInfo.isRetryableError(err) ? 'debug' : 'error';

                    Log[level](
                        {
                            error: err.message,
                            reason: err.reason,
                            reasonCode: err.reasonCode,
                            tic: ticFileInfo.path,
                            file: ticFileInfo.filePath,
                        },
                        `Failed to import/update TIC for "${fileName}"`
                    );
                } else {
                    Log.info(
                        {
                            tic: ticFileInfo.path,
                            file: ticFileInfo.filePath,
                            area: localInfo.areaTag,
                        },
                        `TIC imported "${paths.basename(ticFileInfo.filePath)}" -> ${
                            localInfo.areaTag
                        }`
                    );
                }
                return cb(err);
            }
        );
    };

    //
    //  A unique 8.3 name for a generated TIC in |dir|.
    //
    //  FTS-5006 2.2: "The name of the TIC file should be unique enough to
    //  ensure that systems receiving TIC files never have two TIC files with
    //  the same name in their inbound."
    //
    //  A hash of the clock is not enough on its own. A hub forwarding one file
    //  to forty downlinks generates forty names inside the same millisecond,
    //  all landing in one zone outbound directory; a collision overwrites, the
    //  '^' disposition then unlinks the survivor after the first send, and
    //  every remaining downlink's flow reference resolves to nothing -- which
    //  the spool warns about once and skips. Silent non-delivery, at exactly
    //  the scale a hub operates. So: exclusive create, retry on collision, the
    //  same shape htick's makeUniqueDosFileName() uses.
    //
    this.createUniqueTicFile = function (dir, content, cb) {
        const fileCase = _.get(Config(), 'scannerTossers.ftn_bso.tic.fileCase', 'lower');
        const MAX_ATTEMPTS = 64;

        fse.mkdirs(dir, () => {
            let attempt = 0;

            const tryOnce = () => {
                if (++attempt > MAX_ATTEMPTS) {
                    return cb(
                        Errors.General(
                            `Could not find a free TIC file name in ${dir} after ${MAX_ATTEMPTS} attempts`
                        )
                    );
                }

                //  8 hex chars, as our packet names are built
                let name = `${ftnUtil.getMessageSerialNumber(
                    `${Date.now()}-${attempt}-${Math.floor(Math.random() * 0xffffffff)}`
                )}.tic`;
                if ('upper' === fileCase) {
                    name = name.toUpperCase();
                }

                const fullPath = paths.join(dir, name);

                //  'wx' -- fail rather than overwrite; see above
                fs.writeFile(fullPath, content, { flag: 'wx' }, err => {
                    if (err) {
                        if ('EEXIST' === err.code) {
                            return tryOnce();
                        }
                        return cb(err);
                    }
                    return cb(null, fullPath);
                });
            };

            tryOnce();
        });
    };

    //
    //  Remove any *unsent* references to |targetPath| from |flowFilePath|,
    //  along with the generated TIC that accompanies each.
    //
    //  FSC-0087: "File Forwarders should always delete and dequeue unsent TIC
    //  files when re-hatching the same or updated version of an associated
    //  file." Without this a downlink that has not polled in a week receives
    //  NODELIST.246 and then NODELIST.253 -- and worse, cleanupOldFile()
    //  unlinks the old payload, so those references dangle and the downlink
    //  silently receives neither.
    //
    //  A reference already marked '~' is left alone: it has been sent, and
    //  rewriting history helps nobody. The companion rule -- a payload and its
    //  TIC are queued in one append, adjacent and in that order, so a '^...tic'
    //  line immediately following a matched payload goes too -- lives in
    //  bso_util's withCompanionTicRefs(), shared with the prune path in
    //  bso_spool. It was written here only, and the other path leaked TICs
    //  announcing files it had just dequeued; see #862.
    //
    //  The rewrite is rewriteFlowFile() (core/bso_flow.js): atomic, other
    //  lines kept byte for byte, and the flow file removed when nothing is
    //  left waiting -- including when only '~' lines remain, as a session
    //  does after sending the last entry.
    //
    //  Never fails: |cb| gets (null, { busy }), |busy| being true when the node
    //  was locked and nothing was done.
    //
    this.scrubFlowFileRefs = function (flowFilePath, targetPath, cb) {
        withFlowFileLock(
            flowFilePath,
            {
                staleMaxAgeMs: _.get(
                    Config(),
                    'scannerTossers.ftn_bso.binkp.staleLockMaxAgeMs'
                ),
                timeoutMs: _.get(Config(), 'scannerTossers.ftn_bso.flowLockTimeoutMs'),
                log: Log,
            },
            (done, lock) => {
                let removed = 0;
                let ticPaths = [];

                self.outboundSpool()
                    .flowPathPolicy()
                    .then(policy =>
                        rewriteFlowFile(
                            flowFilePath,
                            lines => {
                                //  Only lines still waiting to be sent; '~' and '!' lines
                                //  are not, and nor is anything not understood.
                                const matched = [];
                                lines.forEach((line, i) => {
                                    if (
                                        'send' === line.kind &&
                                        line.path === targetPath
                                    ) {
                                        matched.push(i);
                                    }
                                });

                                if (0 === matched.length) {
                                    return null;
                                }

                                const companion = withCompanionTicRefs(lines, matched);
                                removed = matched.length;
                                ticPaths = companion.ticPaths;
                                return { remove: Array.from(companion.indices) };
                            },
                            { policy, lock }
                        )
                    )
                    .then(result => {
                        //  No flow file for this node is the ordinary case.
                        if (!result.changed) {
                            return done(null);
                        }

                        //
                        //  Rewrite first, then unlink. The other order leaves
                        //  the flow file naming files that no longer exist if
                        //  the write fails, which is the dangling reference
                        //  #735 is about.
                        //
                        //  companionTicPath() rather than the raw reference
                        //  text: resolveFlowRef() falls back to the basename
                        //  beside the flow file when the stored path no longer
                        //  resolves, so unlinking the literal text missed the
                        //  file in exactly that case -- and it is also the
                        //  containment rule, since a generated TIC is always a
                        //  sibling of its flow file.
                        //
                        async.each(
                            ticPaths,
                            (ref, nextTic) => {
                                //  A throw here would skip done() and keep
                                //  the lock; the TIC is best effort.
                                let ticPath = null;
                                try {
                                    ticPath = companionTicPath(flowFilePath, ref);
                                } catch (err) {
                                    Log.warn(
                                        {
                                            flowFile: flowFilePath,
                                            ref,
                                            error: err.message,
                                        },
                                        'Could not resolve the TIC queued with a dequeued file'
                                    );
                                }
                                if (!ticPath) {
                                    return nextTic(null);
                                }
                                fs.unlink(ticPath, () => nextTic(null));
                            },
                            () => {
                                Log.debug(
                                    {
                                        flowFile: flowFilePath,
                                        file: paths.basename(targetPath),
                                        removed,
                                    },
                                    'Dequeued superseded file from downlink outbound'
                                );
                                return done(null);
                            }
                        );
                    })
                    //  Anything thrown above, as well as a failed rewrite, ends
                    //  the work: done() releases the lock (a second call is
                    //  ignored).
                    .catch(err => done(err));
            },
            err => {
                const busy = isBusyError(err);
                if (busy) {
                    //  The superseded file stays queued for this downlink.
                    Log.warn(
                        { path: flowFilePath, file: paths.basename(targetPath) },
                        'Flow file busy; superseded file not dequeued for this downlink'
                    );
                } else if (err) {
                    Log.warn(
                        { path: flowFilePath, error: err.message },
                        'Failed dequeuing superseded file'
                    );
                }
                return cb(null, { busy }); //  never fatal
            }
        );
    };

    //
    //  Dequeue a file this TIC replaces from every downlink that has not yet
    //  received it. See scrubFlowFileRefs().
    //
    //  Every flavour the mailer sends from is checked, not only the one
    //  configured now: the old file may have been queued before exportType was
    //  changed.
    //
    //  The name we scrub is |oldFileName| from our own database, found by
    //  findExistingItem() under the allowReplace flag and constrained to the
    //  same area and the same tic_origin. The remote "Replaces" pattern never
    //  reaches the filesystem: it is matched against stored metadata, and more
    //  than one hit is already refused. So a hostile "Replaces *" cannot
    //  dequeue an area's worth of pending traffic.
    //
    this.dequeueReplacedForDownlinks = function (localInfo, downlinks, networkName, cb) {
        if (!localInfo.existingFileId || !localInfo.oldPath) {
            return cb(null);
        }

        const oldPath = localInfo.oldPath;
        if (!oldPath) {
            return cb(null);
        }

        //
        //  A file replaced *in place* keeps its path, so the queued reference
        //  still resolves -- but the TIC queued alongside it announces the old
        //  file's Crc, Size and Desc for bytes that are now the new file's. A
        //  downlink that has not collected yet would be offered both
        //  announcements for one payload and reject the stale one outright.
        //
        //  So the pair still has to be dequeued; the new one is appended
        //  immediately afterwards by queueTicForDownlinks(). This used to
        //  return early here, which was right about the reference and wrong
        //  about what it references. Anything already sent is marked '~' and is
        //  left alone by scrubFlowFileRefs() either way.
        //

        async.eachSeries(
            downlinks,
            (downlink, nextDownlink) => {
                const addr = _.isString(downlink)
                    ? Address.fromString(downlink)
                    : downlink;
                if (!addr || !addr.isValid()) {
                    return nextDownlink(null);
                }

                const nodeConfig = self.getNodeConfigByAddress(addr) || {};
                const exportType = (
                    _.get(nodeConfig, 'tic.exportType') || self.getExportType(nodeConfig)
                ).toLowerCase();

                const flavours = [
                    exportType,
                    ...FLOW_FILE_FLAVOURS.filter(f => f !== exportType[0]),
                ];

                async.eachSeries(
                    flavours,
                    (flavour, nextFlavour) => {
                        const flowFilePath = self.getOutgoingFlowFileName(
                            self.ticOutboundDirForDownlink(addr),
                            addr,
                            'ref',
                            flavour,
                            nodeConfig.fileCase || 'lower'
                        );

                        //  Scrubbing takes the node's lock, and waits for it when
                        //  the node is busy: not for a file that is not there.
                        fs.access(flowFilePath, err => {
                            if (err && 'ENOENT' === err.code) {
                                return nextFlavour(null);
                            }
                            //  The lock is the node's, not the flow file's: once
                            //  busy, the other flavours would only wait again.
                            //  null and not false, which would end the series
                            //  without calling back.
                            self.scrubFlowFileRefs(
                                flowFilePath,
                                oldPath,
                                (err, { busy }) => nextFlavour(busy || null)
                            );
                        });
                    },
                    () => nextDownlink(null)
                );
            },
            () => cb(null)
        );
    };

    //
    //  Whether |localInfo| may be forwarded at all, independent of who to.
    //
    //  Importing a TIC affects our own file base; forwarding it makes third
    //  parties receive traffic our Path and Seenby lines vouch for. The bar is
    //  correspondingly higher, and deliberately not tied to |secureInOnly|:
    //
    //    * The TIC must have arrived in the *secure* inbound. Operators may set
    //      tic.secureInOnly false to import from the open one; that must not
    //      also let an unauthenticated file be re-announced under our name.
    //    * The sending node must have actually authenticated. A TIC's "From"
    //      is not bound to the session that delivered it, and a node with no
    //      tic.password configured is never checked at all -- validate()
    //      returns success without asking. |passwordVerified| distinguishes
    //      "this peer authenticated" from "we never asked".
    //    * A TIC addressed elsewhere is in transit, not for us.
    //
    this.canForwardTic = function (ticFileInfo, localInfo, ticAreaConfig) {
        const config = Config();

        if ('secInbound' !== localInfo.inboundType) {
            return {
                ok: false,
                reason: 'TIC did not arrive in the secure inbound',
            };
        }

        const allowUnverified = _.get(
            config.scannerTossers.ftn_bso.nodes,
            [localInfo.node, 'tic', 'allowUnverifiedForward'],
            _.get(config, 'scannerTossers.ftn_bso.tic.allowUnverifiedForward', false)
        );

        if (!localInfo.passwordVerified && !allowUnverified) {
            return {
                ok: false,
                reason: `no TIC password configured for ${localInfo.node}, so the sender was never authenticated`,
            };
        }

        //
        //  "To" names where the file is going. FSP-1039: some processors insert
        //  it only when the file is being routed *through* a third system.
        //  htick refuses such a TIC outright (TIC_NotForUs) unless it is
        //  configured to route it onward, which we cannot yet do.
        //
        //  We still import it -- refusing would be a regression for anyone
        //  whose uplink writes an unexpected "To" -- but we must not re-announce
        //  it to our downlinks under our own name.
        //
        const to = ticForward.addressOf(ticFileInfo, 'to');
        if (to && !to.isAnyOf(self.getLocalAddresses())) {
            return {
                ok: false,
                reason: `TIC is addressed to ${to.toString(
                    '5D'
                )}, not to us; transit routing is not implemented`,
            };
        }

        //
        //  Is this sender allowed to publish into *this area*?
        //
        //  Everything above authenticates the sender; nothing above authorizes
        //  it for the echo it is announcing into. Without this, any node in
        //  nodes{} -- a downlink of an unrelated echo, an EchoMail-only link --
        //  could announce a file into any area we carry and have us relay it to
        //  that area's subscribers under our own From, our own Path, and a
        //  Seenby containing us. A read-only consumer of one echo would gain
        //  publish rights to every echo we carry, and we would be the laundering
        //  hop. With tic.allowReplace on, it also lets them *supersede* a
        //  genuine file: "Replaces" matches on tic_origin, which is
        //  attacker-supplied and visible in every legitimate TIC, and
        //  dequeueReplacedForDownlinks() would then pull the real file out of
        //  our downlinks' queues before substituting theirs.
        //
        //  htick performs the equivalent check (e_writeCheck) immediately
        //  before sendToLinks().
        //
        //  Fail closed. An area with downlinks and no uplinks forwards nothing,
        //  and logTicForwardingDiagnostics() says so at startup: silently
        //  relaying for an unspecified sender set is the outcome this exists to
        //  prevent. Costs no existing installation anything, because forwarding
        //  only happens for a ticAreas entry naming downlinks, and that is new.
        //
        const uplinks = ticForward.uplinksOf(ticAreaConfig);
        if (0 === uplinks.length) {
            return {
                ok: false,
                reason: `TIC area has downlinks but no "uplinks"; nobody is authorized to publish into it`,
            };
        }

        const from = ticForward.addressOf(ticFileInfo, 'from');
        const defaultZone =
            self.getDefaultZone((ticAreaConfig && ticAreaConfig.network) || undefined) ||
            undefined;

        if (!ticForward.isAuthorizedSender(from, uplinks, { defaultZone })) {
            return {
                ok: false,
                reason: `${
                    from ? from.toString('5D') : 'sender'
                } is not an "uplinks" entry for this area, so may not publish into it`,
            };
        }

        return { ok: true };
    };

    //  Every FTN address this system answers to, across all networks.
    this.getLocalAddresses = function () {
        return Object.values(self.getNetworks())
            .map(n => Address.fromString(n.localAddress))
            .filter(a => a && a.isValid());
    };

    //
    //  Pass a just-imported file on to the downlinks configured for its echo.
    //
    //  Never calls back an error: forwarding is best effort per downlink and
    //  must not turn a successful import into a rejection.
    //
    this.forwardTicToDownlinks = function (ticFileInfo, localInfo, cb) {
        const config = Config();
        const ticAreaConfig = ticForward.areaConfigFor(
            _.get(config, 'scannerTossers.ftn_bso.ticAreas'),
            localInfo.externalAreaTag
        );

        //  Nothing was attempted on any of the early returns below, which is
        //  what distinguishes "not owed to anybody" from "owed and not queued".
        const nothingAttempted = () => cb(null, { attempted: 0, queued: 0 });

        const downlinks = ticForward.downlinksOf(ticAreaConfig);
        if (0 === downlinks.length) {
            //  The ordinary case for a leaf system. Not worth a log line per file.
            return nothingAttempted();
        }

        const gate = self.canForwardTic(ticFileInfo, localInfo, ticAreaConfig);
        if (!gate.ok) {
            Log.warn(
                {
                    tic: ticFileInfo.path,
                    area: localInfo.externalAreaTag,
                    downlinks: downlinks.length,
                    reason: gate.reason,
                },
                'Not forwarding TIC to downlinks'
            );
            return nothingAttempted();
        }

        //
        //  A collision-renamed import is by definition a file we already hold
        //  under that name. Forwarding it would announce the name we were given
        //  while shipping the file under the name we stored it as -- BinkP
        //  offers a file by its actual basename -- and htick resolves a payload
        //  strictly by name, with no size/CRC fallback. The downlink would be
        //  left with an orphan it can never pair up.
        //
        if (localInfo.wasRenamedOnCollision) {
            Log.warn(
                {
                    tic: ticFileInfo.path,
                    area: localInfo.externalAreaTag,
                    storedAs: paths.basename(localInfo.newPath),
                    announced: ticFileInfo.getAsString('File'),
                },
                'Not forwarding TIC; the file collided and was stored under another name'
            );
            return nothingAttempted();
        }

        return self.announceTicToDownlinks(
            ticFileInfo,
            localInfo,
            ticAreaConfig,
            downlinks,
            cb
        );
    };

    //
    //  Queue |ticFileInfo| and its payload for every downlink of this area that
    //  should have it.
    //
    //  Shared by the two things that put a file into an echo: forwarding one an
    //  uplink sent us, and hatching one of our own (#751). Everything from here
    //  down is identical for both -- the network and our address for it, the
    //  loop guard, the Replaces dequeue, the per-downlink TIC and flow file
    //  append. What differs is entirely upstream: a forward must pass
    //  canForwardTic() because a third party is asking us to re-announce their
    //  file under our name, while a hatch is the operator at the console and
    //  has no sender to authenticate.
    //
    //  Never calls back an error. Announcing is best effort per downlink and
    //  must not turn a successful import -- or a successful hatch -- into a
    //  failure.
    //
    this.announceTicToDownlinks = function (
        ticFileInfo,
        localInfo,
        ticAreaConfig,
        downlinks,
        cb
    ) {
        //  The same result contract the forward path has: "attempted 0" is
        //  owed to nobody, which is what lets a passthrough sweep tell that
        //  from "owed and not queued" (#753). A hatch ignores it.
        const nothingAttempted = () => cb(null, { attempted: 0, queued: 0 });

        //
        //  The area's own network, which is what an inbound 2D address is read
        //  against and which supplies the fallback when a downlink resolves to
        //  nothing. Per-downlink AKA selection happens below; this is the one
        //  answer that really is per area.
        //
        const areaNetworkName =
            (ticAreaConfig && ticAreaConfig.network) ||
            self.getNetworkNameForTicArea(localInfo, downlinks);

        const areaNetwork = areaNetworkName
            ? self.getNetworkConfig(areaNetworkName)
            : undefined;
        const areaAddress = areaNetwork && Address.fromString(areaNetwork.localAddress);

        if (!areaAddress || !areaAddress.isValid()) {
            Log.warn(
                {
                    area: localInfo.externalAreaTag,
                    network: areaNetworkName,
                },
                'Cannot announce TIC: no usable local address for this area\'s network; set "network" on the ticAreas entry'
            );
            return nothingAttempted();
        }

        const defaultZone = self.getDefaultZone(areaNetworkName) || areaAddress.zone;
        const ourAddresses = self.getLocalAddresses();

        const { candidates, skipped } = ticForward.selectDownlinks({
            ticFileInfo,
            downlinks,
            ourAddresses,
            defaultZone,
        });

        skipped.forEach(s => {
            Log.debug(
                {
                    area: localInfo.externalAreaTag,
                    downlink: s.address.toString ? s.address.toString('5D') : s.address,
                    reason: s.reason,
                },
                'Downlink skipped for this TIC'
            );
        });

        if (0 === candidates.length) {
            //  Every downlink already has it, or is the sender. Genuinely owed
            //  to nobody, so a passthrough copy is correctly swept.
            return nothingAttempted();
        }

        //
        //  One AKA per downlink (#757). A file echo carried on two networks --
        //  or a hub with several AKAs -- must present the right identity to
        //  each link, and previously could not: the network came from the
        //  *first* downlink's zone and then signed every downlink with it.
        //
        //
        //  Identity only. The outbound *directory* stays the area's, which is
        //  what it has always been and deliberately so: BsoSpool derives the
        //  canonical per-node .bsy lock path from the address alone
        //  (_networkNameForAddr, by zone) and is constructed with networks and
        //  paths and nothing else -- it cannot see a node's tic.network or a
        //  ticAreas entry, so it could not agree with a per-downlink choice
        //  even in principle. Filing a flow file where the lock resolver does
        //  not expect it means the tosser and a live BinkP session take
        //  *different* .bsy files, which is the FTS-5005 exclusion #749 exists
        //  to provide. A per-node lock cannot be derived from a per-area choice
        //  in any case: one node may be a downlink of several areas.
        //
        //  Nothing is lost by the split. An outbound BinkP session presents
        //  every one of our addresses in the handshake (localAddresses, in
        //  core/binkp/util.js), so the directory a file sits in has never had
        //  anything to do with the identity we announce it under.
        //
        const routes = candidates.map(downlink => ({
            downlink,
            ourAddress: self.localAddressForDownlink(
                downlink,
                ticAreaConfig,
                localInfo.externalAreaTag,
                areaAddress
            ),
        }));

        //
        //  A replacement supersedes whatever is still queued for the old file.
        //  Do this before queueing the new one so a downlink cannot end up
        //  holding both, and so the reference cleanupOldFile() is about to
        //  invalidate does not dangle.
        //
        //  Every configured downlink, not only the candidates: one skipped as
        //  already having the file still has the *old* one queued.
        //
        self.dequeueReplacedForDownlinks(localInfo, downlinks, areaNetworkName, () => {
            self.queueTicForDownlinks(
                ticFileInfo,
                localInfo,
                {
                    routes,
                    downlinks,
                    defaultZone,
                    areaAddress,
                },
                cb
            );
        });
    };

    //
    //  Which of our addresses signs traffic to |downlink|?
    //
    //  Identity only -- the From line, our Path line, and our entry in Seenby.
    //  The outbound directory is the area's and is not decided here; see the
    //  note in forwardTicToDownlinks() for why the two must not be tied
    //  together.
    //
    //  Precedence, most specific first:
    //
    //    1. nodes.<downlink>.tic.network  -- htick's per-link |ourAka|, scoped
    //       to TIC so it cannot disturb anything else
    //    2. ticAreas.<tag>.network        -- the per-area override, unchanged
    //    3. closest AKA by zone/net       -- tickit's distance matching
    //
    //  nodes.<downlink>.network is deliberately *not* a layer. It exists today
    //  and is read for NetMail routing, so treating it as a TIC setting would
    //  change the identity announced to a link under a configuration nobody
    //  edited. A sysop who wants that for file echoes says so with tic.network.
    //
    //  |areaAddress| is the fallback, and falling back is the point: an address
    //  with no zone -- a 2D "103/999", which is legal and which selectDownlinks
    //  handles deliberately -- matches no network here, and dropping it would
    //  quietly stop forwarding to a configured downlink.
    //
    //
    //  The outbound directory a TIC and its payload are queued in for
    //  |downlink|, and therefore where its .bsy lock is taken.
    //
    //  Canonical, by the downlink's zone, which is the same rule BsoSpool uses
    //  to find the lock. Deliberately *not* the area's network and not the AKA
    //  we sign with: those may differ per area and per link, and a per-node
    //  lock that is derived differently by the writer and the mailer excludes
    //  nothing. See canonicalNetworkNameForAddress().
    //
    this.ticOutboundDirForDownlink = function (downlink) {
        return self.getOutgoingEchoMailPacketDir(
            canonicalNetworkNameForAddress(
                self.getNetworks(),
                self.getConfiguredDefaultNetwork(),
                downlink
            ),
            downlink
        );
    };

    this.localAddressForDownlink = function (
        downlink,
        ticAreaConfig,
        areaTag,
        areaAddress
    ) {
        const networks = self.getNetworks();
        const nodeConfig = self.getNodeConfigByAddress(downlink) || {};

        const explicit =
            _.get(nodeConfig, 'tic.network') || (ticAreaConfig && ticAreaConfig.network);

        if (explicit) {
            const canonical = canonicalNetworkName(networks, explicit);
            const address =
                canonical && Address.fromString(networks[canonical].localAddress);

            if (address && address.isValid()) {
                return address;
            }

            Log.warn(
                { area: areaTag, downlink: downlink.toString('5D'), network: explicit },
                'Configured network for this downlink is not usable; falling back to the closest AKA'
            );
        }

        const best = selectLocalNetworkForAddress(
            networks,
            self.getConfiguredDefaultNetwork(),
            downlink
        );

        if (!best.name) {
            //  No zone to match on, or no usable network at all.
            return areaAddress;
        }

        //
        //  Distance 2 means no AKA shares the downlink's zone, so we are about
        //  to introduce ourselves with an address from a different network
        //  entirely. That works only if the link already knows us by it, which
        //  is exactly the case an operator should be naming explicitly.
        //
        if (best.distance > 1) {
            Log.warn(
                {
                    area: areaTag,
                    downlink: downlink.toString('5D'),
                    using: best.address.toString('5D'),
                },
                'No local address shares this downlink\'s zone; set "network" on the node or the ticAreas entry'
            );
        } else if (best.candidates.length > 1) {
            Log.debug(
                {
                    area: areaTag,
                    downlink: downlink.toString('5D'),
                    using: best.name,
                    candidates: best.candidates,
                },
                'More than one local address is equally close to this downlink'
            );
        }

        return best.address;
    };

    this.queueTicForDownlinks = function (ticFileInfo, localInfo, opts, cb) {
        const { routes, downlinks, defaultZone, areaAddress } = opts;

        //
        //  Every AKA we are about to present in this echo, deduped -- not just
        //  the one address the area resolved to.
        //
        //  Seenby is the loop guard and a peer matches it against the address
        //  *it* knows us by, by literal string equality in tickit's case. An
        //  echo carried on two networks reaches a system that may know us under
        //  either AKA, and a Seenby naming only one of them lets it forward the
        //  file straight back at the other. All of them have genuinely seen it,
        //  so listing all of them is both true and the safe direction to err.
        //
        //  Scoped to the AKAs actually in play rather than every address we
        //  own: an address belonging to a network this echo is not carried on
        //  has nothing to do with this file, and naming it would be noise in
        //  every downstream TIC. A single-network system is unaffected --
        //  there is one AKA and it is this one.
        //
        const ourAddresses = [];
        const seenKeys = new Set();
        routes.forEach(route => {
            const addr = route.ourAddress || areaAddress;
            const key = addr.toString('4D');
            if (!seenKeys.has(key)) {
                seenKeys.add(key);
                ourAddresses.push(addr);
            }
        });

        const seenby = ticForward.buildSeenby({
            ticFileInfo,
            downlinks,
            ourAddresses,
            defaultZone,
        });

        //
        //  A Path line per AKA, because Path records *which* system handled the
        //  file and a downlink should see the address it knows us by. The
        //  timestamp is shared: this is one pass over one file, and a Path
        //  whose seconds drifted between downlinks would be a lie about that.
        //
        //  4D is deliberate and not the link's |addressDimensions| -- see
        //  TicFileWriter.pathEntry(). Both reference implementations keep the
        //  domain off their own Path line on purpose.
        //
        const now = new Date();
        const pathEntryFor = addr =>
            TicFileWriter.pathEntry(addr, now, ftnUtil.getProductIdentifier(), '4D');

        //
        //  eachSeries, not each: two downlinks in the same zone share an
        //  outbound directory, and serialising keeps their flow file appends
        //  from contending for the same .bsy.
        //
        let queued = 0;

        async.eachSeries(
            routes,
            (route, nextDownlink) => {
                const { downlink } = route;

                //  localAddressForDownlink() always answers -- it falls back
                //  to the area's address, which forwardTicToDownlinks() has
                //  already validated. Deliberately not defaulted a second time
                //  here: two fallbacks mean neither can be tested.
                const ourAddress = route.ourAddress;

                self.forwardTicToOneDownlink(
                    ticFileInfo,
                    localInfo,
                    {
                        downlink,
                        ourAddress,
                        seenby,
                        pathEntry: pathEntryFor(ourAddress),
                    },
                    err => {
                        if (err) {
                            //  log and carry on: disk full at downlink 20 of 40
                            //  must not cost us the first 19 or the import
                            Log.warn(
                                {
                                    error: err.message,
                                    reasonCode: err.reasonCode,
                                    downlink: downlink.toString('5D'),
                                    area: localInfo.externalAreaTag,
                                },
                                'Failed forwarding TIC to downlink'
                            );
                        } else {
                            queued++;
                        }
                        return nextDownlink(null);
                    }
                );
            },
            () => {
                //
                //  What actually got queued. A stored area does not care --
                //  the payload is in the file base either way and a missed
                //  downlink is a missed downlink. A passthrough area very much
                //  does: it keeps no local copy, so "attempted some, queued
                //  none" means nothing references the transit file and the
                //  sweep is about to delete it. See forwardToDownlinks().
                //
                return cb(null, { attempted: routes.length, queued });
            }
        );
    };

    //
    //  Which network owns this TIC area, when the ticAreas entry does not say.
    //
    //  Inferred from the zone of the downlinks, which is the same question
    //  bso_util answers for the outbound spool -- so the from-address and the
    //  directory cannot disagree. Advisory only: say so, because an area
    //  carried on two networks cannot be resolved this way and the operator
    //  should name it.
    //
    this.getNetworkNameForTicArea = function (localInfo, downlinks) {
        const first = downlinks
            .map(d => (_.isString(d) ? Address.fromString(d) : d))
            .find(a => a && a.isValid());

        if (!first) {
            return undefined;
        }

        const { name, candidates } = resolveNetworkNameForZone(
            self.getNetworks(),
            self.getConfiguredDefaultNetwork(),
            first.zone
        );

        if (name) {
            const level = candidates.length > 1 ? 'warn' : 'debug';
            Log[level](
                {
                    area: localInfo.externalAreaTag,
                    zone: first.zone,
                    using: name,
                    candidates,
                },
                candidates.length > 1
                    ? 'More than one network claims this TIC area\'s zone; set "network" on the ticAreas entry to be explicit'
                    : 'Inferred network for TIC area from downlink zone'
            );
        }

        return name;
    };

    //  Generate a TIC for |downlink| and queue it, with its payload, for send.
    this.forwardTicToOneDownlink = function (ticFileInfo, localInfo, opts, cb) {
        //  No networkName: the outbound directory is canonical, by the
        //  downlink's zone, so that the mailer's .bsy resolves to the same
        //  place. See ticOutboundDirForDownlink().
        const { downlink, ourAddress, seenby, pathEntry } = opts;
        const config = Config();

        const nodeConfig = self.getNodeConfigByAddress(downlink) || {};
        const ticConfig = nodeConfig.tic || {};
        const generalTic = _.get(config, 'scannerTossers.ftn_bso.tic', {});

        const pick = (key, fallback) =>
            undefined !== ticConfig[key]
                ? ticConfig[key]
                : undefined !== generalTic[key]
                  ? generalTic[key]
                  : fallback;

        const outgoingDir = self.ticOutboundDirForDownlink(downlink);
        const exportType = (
            ticConfig.exportType || self.getExportType(nodeConfig)
        ).toLowerCase();
        const fileCase = nodeConfig.fileCase || 'lower';

        const flowFilePath = self.getOutgoingFlowFileName(
            outgoingDir,
            downlink,
            'ref',
            exportType,
            fileCase
        );

        //
        //  FSC-0087: "The associated file [...] should always be sent FIRST. In
        //  the case of a failed session, sending the FILE first prevents the
        //  orphaning of the file." The payload carries no directive -- it lives
        //  in our file base and is not ours to delete once sent -- while the
        //  generated TIC is disposable and gets '^'. Both go out in one append
        //  so the pair stays ordered and adjacent.
        //
        const queue = ticPath => {
            const refs = [{ directive: '', path: absoluteFlowRef(localInfo.newPath) }];
            if (ticPath) {
                refs.push({ directive: '^', path: absoluteFlowRef(ticPath) });
            }

            self.flowFileAppendRefs(flowFilePath, refs, undefined, downlink, err => {
                if (err) {
                    //  The TIC we just wrote would otherwise sit in the
                    //  outbound with nothing referencing it.
                    if (ticPath) {
                        return fs.unlink(ticPath, () => cb(err));
                    }
                    return cb(err);
                }

                Log.info(
                    {
                        file: paths.basename(localInfo.newPath),
                        area: localInfo.externalAreaTag,
                        downlink: downlink.toString('5D'),
                    },
                    'Forwarded TIC file to downlink'
                );
                return cb(null);
            });
        };

        //  htick's noTIC: ship the file bare, for a link that wants no control file
        if (true === pick('noTic', false)) {
            return queue(null);
        }

        const content = TicFileWriter.build(ticFileInfo, {
            from: ourAddress,
            to: downlink,
            password: ticConfig.password,
            crc: _.get(localInfo, 'fileEntry.meta.file_crc32') || localInfo.crc32,
            seenby,
            pathEntry,
            createdBy: ftnUtil.getProductIdentifier(),
            addressDimensions: pick('addressDimensions', '4D'),
            passUnknownKeywords: pick('passUnknownKeywords', true),
            longNames: pick('longNames', true),
            sha256: pick('sha256', false),
        });

        self.createUniqueTicFile(outgoingDir, content, (err, ticPath) => {
            if (err) {
                return cb(err);
            }
            return queue(ticPath);
        });
    };

    this.removeAssocTicFiles = function (ticFileInfo, cb) {
        //  |filePath| is undefined when the TIC has no usable "File" field --
        //  filter before unlinking rather than handing undefined to fs
        async.each(
            [ticFileInfo.path, ticFileInfo.filePath].filter(p => _.isString(p)),
            (path, nextPath) => {
                fs.unlink(path, err => {
                    if (err && 'ENOENT' !== err.code) {
                        //  don't log when the file doesn't exist
                        Log.warn(
                            { error: err.message, path: path },
                            'Failed unlinking TIC file'
                        );
                    }
                    return nextPath(null);
                });
            },
            err => {
                return cb(err);
            }
        );
    };

    this.performEchoMailExport = function (cb) {
        //
        //  Select all messages with a |message_id| > |lastScanId|.
        //  Additionally exclude messages with the System state_flags0 which will be present for
        //  imported or already exported messages. A new StateFlags0 bit needs a
        //  decision here: does it, on its own, keep a message from the echo?
        //
        //  The one flag that does not exclude a message is ActivityPubExported
        //  on its own: a local post in an area that is both federated and an
        //  FTN echo, which the ActivityPub tosser delivered before this scan
        //  came round. It still has to reach the echo (#1032). Exported, which
        //  this exporter writes with the MSGID, keeps it from going twice.
        //
        //  Other tossers' flags still exclude a message (email's failure, a
        //  message ActivityPub flagged Exported before it had a bit of its
        //  own). That is long-standing behaviour and is kept as is; see
        //  test/ftn_export_retry.test.js.
        //
        const getNewUuidsSql = `SELECT message_id, message_uuid
            FROM message m
            WHERE area_tag = ? AND message_id > ? AND
                NOT EXISTS (
                    SELECT 1 FROM message_meta
                    WHERE message_id = m.message_id AND meta_category = 'System'
                      AND meta_name = 'state_flags0'
                      AND CAST(meta_value AS INTEGER) <> ${Message.StateFlags0.ActivityPubExported}
                )
            ORDER BY message_id;`;

        //  we shouldn't, but be sure we don't try to pick up private mail here
        const config = Config();
        const areaTags = Object.keys(config.messageNetworks.ftn.areas).filter(
            areaTag => Message.WellKnownAreaTags.Private !== areaTag
        );

        const getNewMailRows = (areaTag, cb) =>
            self.getAreaLastScanId(areaTag, ScanToss.Export, (err, lastScanId) => {
                if (err) {
                    return cb(err);
                }
                let msgRows;
                try {
                    msgRows = msgDb.prepare(getNewUuidsSql).all(areaTag, lastScanId);
                } catch (e) {
                    return cb(e);
                }
                return cb(null, msgRows);
            });

        const createNewMailBatch = (areaTag, areaConfig, msgRows, links) => {
            return {
                ...self.createEchoMailBatch(
                    msgRows.map(r => ({
                        uuid: r.message_uuid,
                        uplinks: links,
                    })),
                    areaConfig,
                    links
                ),
                finish: (err, next) => {
                    if (err) {
                        //  The scan ID is deliberately not advanced, so these
                        //  messages come round again next scan.
                        //
                        //  Those that went out to some uplink are now flagged
                        //  and come round as retries, to the uplinks that
                        //  missed them; those that went out to none are still
                        //  unflagged and come round here, to every uplink.
                        Log.warn(
                            { areaTag, messages: msgRows.length, error: err.message },
                            'Export incomplete; will retry'
                        );
                        return next();
                    }

                    const newLastScanId = msgRows[msgRows.length - 1].message_id;
                    Log.info(
                        { areaTag, messagesExported: msgRows.length, newLastScanId },
                        'Export complete'
                    );
                    return self.setAreaLastScanId(
                        areaTag,
                        ScanToss.Export,
                        newLastScanId,
                        next
                    );
                },
            };
        };

        //
        //  Each area's mail is packetised on its own, so that a message that
        //  cannot be exported holds back only its own area. Delivery is for
        //  the whole scan, so that an uplink gets one bundle and not one per
        //  area.
        //
        const batches = [];
        const claimed = [];
        const options = { trackPending: true };

        async.series(
            [
                function writePackets(callback) {
                    async.each(
                        areaTags,
                        (areaTag, nextArea) => {
                            const areaConfig = config.messageNetworks.ftn.areas[areaTag];
                            if (!self.isAreaConfigValid(areaConfig)) {
                                return nextArea();
                            }
                            const links = self.echoLinksForScan(areaTag, areaConfig);
                            if (!links) {
                                return nextArea();
                            }

                            getNewMailRows(areaTag, (err, msgRows) => {
                                if (err) {
                                    Log.warn(
                                        { areaTag, error: err.message },
                                        'Could not read new EchoMail'
                                    );
                                }

                                const areaBatches = [
                                    self.getPendingEchoMailBatch(
                                        areaTag,
                                        areaConfig,
                                        links
                                    ),
                                    msgRows &&
                                        msgRows.length > 0 &&
                                        createNewMailBatch(
                                            areaTag,
                                            areaConfig,
                                            msgRows,
                                            links
                                        ),
                                ].filter(Boolean);
                                batches.push(...areaBatches);

                                async.eachSeries(
                                    areaBatches,
                                    (batch, nextBatch) =>
                                        self.writeEchoMailPackets(
                                            batch.destinations,
                                            batch.items,
                                            claimed,
                                            () => nextBatch(),
                                            options
                                        ),
                                    () => nextArea()
                                );
                            });
                        },
                        callback
                    );
                },
                function deliver(callback) {
                    self.deliverEchoMailDestinations(
                        batches.flatMap(batch => batch.destinations),
                        callback,
                        options
                    );
                },
                function finish(callback) {
                    async.eachSeries(
                        batches,
                        (batch, nextBatch) =>
                            batch.finish(self.echoMailBatchError(batch), () =>
                                nextBatch()
                            ),
                        callback
                    );
                },
            ],
            err => {
                claimed.forEach(stem => self.claimedPacketStems.delete(stem));
                return cb(err);
            }
        );
    };

    //
    //  Each message of |areaTag| that is still owed to some uplink, for the
    //  uplinks owed it. Written before the scan's new mail, so that every uplink
    //  gets an area's messages in order, and in a batch of its own, so that a
    //  message that fails every time for an uplink holds back only that
    //  uplink's retries, not its new mail.
    //
    //  The export scan's query cannot select these: the Exported bit is
    //  written as soon as a message goes to its first destination. Each
    //  carries one ftn_export_pending row per uplink still owed it (see
    //  createEchoMailBatch), so the retry goes to those uplinks only, and
    //  reuses the MSGID stored with the bit. No watermark: the rows are the
    //  whole of the retry state.
    //
    //  An owed uplink that cannot be sent to -- no longer in the area's
    //  uplinks, spelled differently there now, or without a node entry -- is
    //  left alone, row and all: dropping its rows on a config edit would
    //  silently lose the mail if the edit were a mistake. It is warned about
    //  on every scan instead, since the rows wait for the config to change.
    //
    this.getPendingEchoMailBatch = function (areaTag, areaConfig, links) {
        let rows;
        try {
            rows = msgDb
                .prepare(
                    `SELECT m.message_uuid, mm.meta_value AS uplink
                    FROM message_meta mm
                    JOIN message m ON m.message_id = mm.message_id
                    WHERE mm.meta_category = 'System' AND mm.meta_name = ?
                      AND m.area_tag = ?
                    ORDER BY m.message_id;`
                )
                .all(Message.SystemMetaNames.FtnExportPending, areaTag);
        } catch (err) {
            Log.warn(
                { areaTag, error: err.message },
                'Could not read EchoMail owed to uplinks'
            );
            return undefined;
        }
        if (0 === rows.length) {
            return undefined;
        }

        const configured = links;
        const entries = [];
        const stranded = { uplinks: new Set(), messages: new Set() };
        rows.forEach(row => {
            if (!configured.includes(row.uplink)) {
                stranded.uplinks.add(row.uplink);
                stranded.messages.add(row.message_uuid);
                return;
            }
            let entry = entries[entries.length - 1];
            if (!entry || entry.uuid !== row.message_uuid) {
                entry = { uuid: row.message_uuid, uplinks: [] };
                entries.push(entry);
            }
            entry.uplinks.push(row.uplink);
        });

        if (stranded.uplinks.size > 0) {
            Log.warn(
                {
                    areaTag,
                    uplinks: Array.from(stranded.uplinks),
                    messages: stranded.messages.size,
                },
                "EchoMail owed to uplinks this area cannot send to is not being sent: list each uplink in the area's uplinks exactly as logged here, or it is never sent"
            );
        }
        if (0 === entries.length) {
            return undefined;
        }

        const uplinks = _.uniq(entries.flatMap(e => e.uplinks));
        return {
            ...self.createEchoMailBatch(entries, areaConfig, configured),
            finish: (err, next) => {
                if (err) {
                    Log.warn(
                        {
                            areaTag,
                            uplinks,
                            messages: entries.length,
                            error: err.message,
                        },
                        'Export retry incomplete; will retry'
                    );
                } else {
                    Log.info(
                        { areaTag, uplinks, messagesExported: entries.length },
                        'Export retry complete'
                    );
                }
                return next();
            },
        };
    };

    //
    //  Does |addr| name the same system as |other|? Point defaults to 0 on both
    //  sides, and a missing zone is treated as "unknown, do not let it decide",
    //  because a type-2 packet header carries no zone at all.
    //
    this.isSameFtnSystem = function (addr, other) {
        if (!addr || !other) {
            return false;
        }
        if (addr.net !== other.net || addr.node !== other.node) {
            return false;
        }
        if ((addr.point || 0) !== (other.point || 0)) {
            return false;
        }
        if (_.isNumber(addr.zone) && _.isNumber(other.zone)) {
            return addr.zone === other.zone;
        }
        return true;
    };

    //
    //  Which of |uplinks| should be offered a message we imported?
    //
    //  Three rules, in order:
    //
    //  1. Never back to the system that handed it to us. The packet header
    //     origin is recorded at import (ftn_orig_*) and export does not
    //     overwrite it in the database, so this is exact and does not depend on
    //     SEEN-BY being well formed.
    //
    //  2. Always to our own points. SEEN-BY has no point component (FTS-1027):
    //     a point's net/node are its boss's, and an upstream sender routinely
    //     adds the boss to SEEN-BY before the message ever arrives. A plain
    //     SEEN-BY test therefore reads "I have seen this", which is true by
    //     definition once imported, so a point would never be relayed to.
    //
    //  3. Otherwise, only to uplinks not already in SEEN-BY -- the ordinary
    //     loop guard for a genuine peer relationship.
    //
    this.relayTargetsForMessage = function (
        uplinks,
        seenByAddrs,
        originAddress,
        localAddress
    ) {
        return uplinks.filter(uplink => {
            const addr = _.isString(uplink) ? Address.fromString(uplink) : uplink;
            if (!addr || !addr.isValid()) {
                Log.warn({ uplink }, 'EchoMail relay: unparsable uplink address');
                return false;
            }

            if (self.isSameFtnSystem(addr, originAddress)) {
                return false;
            }

            const isOurPoint =
                (addr.point || 0) > 0 &&
                localAddress &&
                addr.net === localAddress.net &&
                addr.node === localAddress.node &&
                (!_.isNumber(addr.zone) ||
                    !_.isNumber(localAddress.zone) ||
                    addr.zone === localAddress.zone);
            if (isOurPoint) {
                return true;
            }

            return !seenByAddrs.some(
                seen => seen.net === addr.net && seen.node === addr.node
            );
        });
    };

    //
    //  EchoMail we imported, offered on to the area's other uplinks.
    //
    //  performEchoMailExport() cannot do this: it excludes any message carrying
    //  a System/state_flags0 row other than ActivityPubExported alone (#1032),
    //  and import always writes one, with Imported. So a second uplink on an
    //  area -- a downstream point, or a sub-hub -- has until now only ever
    //  received messages composed by a user at a terminal on this system,
    //  never the echomail that flowed in from the area's own source.
    //
    //  Opt-in per area via `relay: true`, because relaying is outwardly visible
    //  on the network: a board that configured a second uplink for some other
    //  reason should not silently start feeding it.
    //
    this.performEchoMailRelayExport = function (cb) {
        const config = Config();
        const areaTags = Object.keys(
            _.get(config, 'messageNetworks.ftn.areas', {})
        ).filter(areaTag => Message.WellKnownAreaTags.Private !== areaTag);

        //
        //  Candidates are messages above the relay watermark that were
        //  imported. Messages this system composed locally are the export
        //  scan's business, not ours.
        //
        //  Test the *bit*, not the value. Once a message has been through an
        //  export its flags read 3 (Imported|Exported), not 1, and an equality
        //  test stops matching it -- which matters on the retry after a failed
        //  pass, where the flag was written before the failure and the message
        //  still has to come round again.
        //
        //
        //  Not a message that arrived with a RESCANNED kludge: it is old
        //  mail an uplink sent again because it was asked to, and FSC-0057
        //  has the kludge so that it is not passed on as new.
        //
        const getCandidatesSql = `SELECT message_id, message_uuid
            FROM message m
            WHERE area_tag = ? AND message_id > ?
              AND EXISTS (
                SELECT 1 FROM message_meta
                WHERE message_id = m.message_id
                  AND meta_category = 'System'
                  AND meta_name = 'state_flags0'
                  AND (CAST(meta_value AS INTEGER) & ?) = ?
              )
              AND NOT EXISTS (
                SELECT 1 FROM message_meta
                WHERE message_id = m.message_id
                  AND meta_category = 'FtnKludge'
                  AND meta_name = 'RESCANNED'
              )
            ORDER BY message_id;`;

        const importedFlag = Message.StateFlags0.Imported;

        //
        //  Grouped by (network, uplink) rather than per area or per message.
        //  A destination has only 36 bundle names per day
        //  (getOutgoingBundleFileName), and once they are gone exports to that
        //  node fail until the day rolls over. One export per destination per
        //  run keeps a hub with many areas well clear of that. Batching across
        //  areas is safe because the exporter loads each message individually
        //  and prepareMessage takes the AREA kludge from the message's own
        //  area_tag; only the network has to match, since that is what supplies
        //  our local address.
        //
        //  Every group of a network then goes through ONE export call, which
        //  loads and flags each message once however many groups it is in.
        //  |relayItems| is that call's message list per network: each message
        //  once, in the order the groups were filled (area, then message_id),
        //  naming the groups it goes to -- so every group's own list keeps its
        //  order.
        //
        const groups = new Map();
        const relayItems = new Map(); //  network -> [ { uuid, groups } ]

        async.eachSeries(
            areaTags,
            (areaTag, nextArea) => {
                const areaConfig = config.messageNetworks.ftn.areas[areaTag];
                if (!self.isAreaConfigValid(areaConfig) || true !== areaConfig.relay) {
                    return nextArea();
                }

                const networkConfig = self.getNetworkConfig(areaConfig.network);
                if (!networkConfig || !networkConfig.localAddress) {
                    Log.warn(
                        { areaTag, network: areaConfig.network },
                        'EchoMail relay: no local address for network; skipping area'
                    );
                    return nextArea();
                }
                const localAddress = new Address(networkConfig.localAddress);

                //
                //  Watermark per destination. An uplink seen for the first time
                //  is seeded to where the area is now and considered no further
                //  this pass, exactly as a new area is -- which is also what
                //  makes adding an uplink to a live area safe.
                //
                const links = self.echoLinksForScan(areaTag, areaConfig);
                if (!links) {
                    return nextArea();
                }
                const marks = new Map();
                return async.eachSeries(
                    links,
                    (uplink, nextUplink) => {
                        const scanToss = relayScanToss(uplink);
                        try {
                            if (self.isAreaScanUnset(areaTag, scanToss)) {
                                return self.seedRelayScanId(areaTag, scanToss, err =>
                                    nextUplink(err)
                                );
                            }
                        } catch (err) {
                            return nextUplink(err);
                        }
                        return self.getAreaLastScanId(
                            areaTag,
                            scanToss,
                            (err, lastScanId) => {
                                if (err) {
                                    return nextUplink(err);
                                }
                                marks.set(uplink, lastScanId);
                                return nextUplink(null);
                            }
                        );
                    },
                    err => {
                        if (err) {
                            return nextArea(err);
                        }
                        if (0 === marks.size) {
                            return nextArea(); //  every uplink was just seeded
                        }

                        //  One query for the area, from the furthest-behind
                        //  destination; each uplink then takes the slice above
                        //  its own watermark.
                        const lowWater = Math.min(...marks.values());

                        let rows;
                        let metaByMessageId;
                        try {
                            rows = msgDb
                                .prepare(getCandidatesSql)
                                .all(areaTag, lowWater, importedFlag, importedFlag);
                            if (0 === rows.length) {
                                return nextArea();
                            }
                            metaByMessageId = self.getRelayDecisionMeta(
                                rows.map(r => r.message_id)
                            );
                        } catch (err) {
                            return nextArea(err);
                        }

                        rows.forEach(row => {
                            const meta = metaByMessageId.get(row.message_id) || {};
                            const targets = self.relayTargetsForMessage(
                                links,
                                meta.seenBy || [],
                                meta.origin,
                                localAddress
                            );
                            const takenBy = [];

                            marks.forEach((watermark, uplink) => {
                                if (row.message_id <= watermark) {
                                    return; //  this destination has passed it
                                }

                                const key = `${areaConfig.network} ${uplink}`;
                                let group = groups.get(key);
                                if (!group) {
                                    group = {
                                        network: areaConfig.network,
                                        uplink,
                                        uuids: [],
                                        //  areaTag -> { maxId, contributed }
                                        areas: new Map(),
                                        order: groups.size,
                                    };
                                    groups.set(key, group);
                                }

                                let areaMark = group.areas.get(areaTag);
                                if (!areaMark) {
                                    areaMark = { maxId: 0, contributed: false };
                                    group.areas.set(areaTag, areaMark);
                                }
                                //  Considered, so the watermark moves past it
                                //  whether or not it is sent -- otherwise a
                                //  message every uplink has already seen is
                                //  re-judged on every pass, forever.
                                areaMark.maxId = Math.max(areaMark.maxId, row.message_id);

                                if (targets.includes(uplink)) {
                                    group.uuids.push(row.message_uuid);
                                    areaMark.contributed = true;
                                    takenBy.push(group);
                                }
                            });

                            if (takenBy.length > 0) {
                                if (!relayItems.has(areaConfig.network)) {
                                    relayItems.set(areaConfig.network, []);
                                }
                                relayItems.get(areaConfig.network).push({
                                    uuid: row.message_uuid,
                                    //  in group order: the order destinations
                                    //  were exported to before load-once
                                    groups: takenBy.sort((a, b) => a.order - b.order),
                                });
                            }
                        });

                        return nextArea();
                    }
                );
            },
            err => {
                if (err) {
                    return cb(err);
                }

                const groupList = Array.from(groups.values());
                const relayDestinationName = group =>
                    `(relay: ${Array.from(group.areas.keys()).join(', ')})`;

                //  One export call per network, for every group of it that
                //  has something to send.
                const destinationByGroup = new Map();
                const groupByDestination = new Map();
                groupList
                    .filter(g => g.uuids.length > 0)
                    .forEach(group => {
                        const dest = self.createEchoMailDestination(
                            group.uplink,
                            group.network,
                            {
                                areaTag: relayDestinationName(group),
                                network: group.network,
                            },
                            { relay: true }
                        );
                        destinationByGroup.set(group, dest);
                        groupByDestination.set(dest, group);
                    });

                //  Log the outcome of a group that had mail and move its
                //  watermarks. They follow its own destination's outcome only.
                const finishGroup = (group, next) => {
                    const dest = destinationByGroup.get(group);
                    const err =
                        dest && dest.error
                            ? Errors.General(
                                  `Failed exporting to ${dest.uplink}; messages will be retried`
                              )
                            : null;

                    if (err) {
                        Log.warn(
                            {
                                uplink: group.uplink,
                                messages: group.uuids.length,
                                error: err.message,
                            },
                            'EchoMail relay incomplete; will retry'
                        );
                    } else {
                        Log.info(
                            {
                                uplink: group.uplink,
                                network: group.network,
                                messagesRelayed: group.uuids.length,
                                areas: Array.from(group.areas.keys()),
                            },
                            'EchoMail relay complete'
                        );
                    }
                    //  On failure only the areas that actually had mail in this
                    //  batch are held back. An area that contributed nothing to
                    //  it learned nothing from the failure and would otherwise
                    //  re-judge the same messages every pass.
                    return self.advanceRelayScanIds(group, !err, () => next(null));
                };

                async.series(
                    [
                        function groupsWithNothingToExport(callback) {
                            async.eachSeries(
                                groupList.filter(g => !destinationByGroup.has(g)),
                                (group, nextGroup) => {
                                    //  Nothing qualified for this destination,
                                    //  so there is nothing to send and nothing
                                    //  that can fail. Record the progress and
                                    //  move on.
                                    if (0 === group.uuids.length) {
                                        return self.advanceRelayScanIds(
                                            group,
                                            true,
                                            nextGroup
                                        );
                                    }
                                    return finishGroup(group, nextGroup);
                                },
                                callback
                            );
                        },
                        function exportByNetwork(callback) {
                            const networks = _.uniq(
                                groupList
                                    .filter(g => destinationByGroup.has(g))
                                    .map(g => g.network)
                            );
                            async.eachSeries(
                                networks,
                                (network, nextNetwork) => {
                                    const destinations = groupList
                                        .filter(g => g.network === network)
                                        .map(g => destinationByGroup.get(g))
                                        .filter(Boolean);

                                    const items = (relayItems.get(network) || [])
                                        .map(item => ({
                                            uuid: item.uuid,
                                            destinations: item.groups
                                                .map(g => destinationByGroup.get(g))
                                                .filter(Boolean),
                                        }))
                                        .filter(item => item.destinations.length > 0);

                                    //  Each group's watermarks move as soon as its
                                    //  own destination is done with, not after the
                                    //  whole call: the longer delivered packets go
                                    //  unrecorded, the more a crash sends again.
                                    self.exportEchoMailToDestinations(
                                        destinations,
                                        items,
                                        () => nextNetwork(),
                                        {
                                            onDestinationDone: (dest, next) =>
                                                finishGroup(
                                                    groupByDestination.get(dest),
                                                    next
                                                ),
                                        }
                                    );
                                },
                                callback
                            );
                        },
                    ],
                    err => cb(err || null)
                );
            }
        );
    };

    //
    //  Meta needed to decide where a candidate may be relayed, for a batch of
    //  message IDs: the SEEN-BY entries and the packet header origin.
    //
    this.getRelayDecisionMeta = function (messageIds) {
        const byId = new Map();
        if (0 === messageIds.length) {
            return byId;
        }

        //  SQLite has a hard limit on host parameters, so read in chunks rather
        //  than building one enormous IN list.
        //
        //  The unary + on meta_name keeps this on the message_id key. Without
        //  it the planner prefers the lookup-by-value index on (meta_category,
        //  meta_name) and walks every SEEN-BY and origin row in the base to
        //  find this chunk's: ~170 ms per chunk instead of ~2 ms on a
        //  36k-message base.
        const CHUNK = 500;
        for (let i = 0; i < messageIds.length; i += CHUNK) {
            const chunk = messageIds.slice(i, i + CHUNK);
            const placeholders = chunk.map(() => '?').join(',');
            const rows = msgDb
                .prepare(
                    `SELECT message_id, meta_name, meta_value
                    FROM message_meta
                    WHERE message_id IN (${placeholders})
                      AND meta_category = 'FtnProperty'
                      AND +meta_name IN (
                        'ftn_seen_by', 'ftn_orig_node', 'ftn_orig_network',
                        'ftn_orig_zone', 'ftn_orig_point'
                      );`
                )
                .all(...chunk);

            rows.forEach(row => {
                let entry = byId.get(row.message_id);
                if (!entry) {
                    entry = { seenByRaw: [], orig: {} };
                    byId.set(row.message_id, entry);
                }
                if ('ftn_seen_by' === row.meta_name) {
                    //  One row per line when it arrived as an array.
                    entry.seenByRaw.push(row.meta_value);
                } else {
                    entry.orig[row.meta_name] = parseInt(row.meta_value, 10);
                }
            });
        }

        byId.forEach(entry => {
            entry.seenBy = entry.seenByRaw.flatMap(raw =>
                ftnUtil.parseAbbreviatedNetNodeList(raw)
            );
            const o = entry.orig;
            if (_.isFinite(o.ftn_orig_node) && _.isFinite(o.ftn_orig_network)) {
                entry.origin = new Address({
                    node: o.ftn_orig_node,
                    net: o.ftn_orig_network,
                    zone: _.isFinite(o.ftn_orig_zone) ? o.ftn_orig_zone : undefined,
                    point: _.isFinite(o.ftn_orig_point) ? o.ftn_orig_point : 0,
                });
            }
        });

        return byId;
    };

    //
    //  Move this destination's watermark up for each area that fed it.
    //
    //  |delivered| says whether the batch got out. When it did not, only the
    //  areas that contributed to the batch are held back -- an area that had
    //  nothing for this uplink learned nothing from the failure, and holding it
    //  back would have it re-judge the same messages on every pass.
    //
    this.advanceRelayScanIds = function (group, delivered, cb) {
        const scanToss = relayScanToss(group.uplink);
        async.eachSeries(
            Array.from(group.areas.entries()),
            (entry, nextArea) => {
                const [areaTag, mark] = entry;
                if (!delivered && mark.contributed) {
                    return nextArea();
                }
                self.setAreaLastScanId(areaTag, scanToss, mark.maxId, nextArea);
            },
            cb
        );
    };

    this.performNetMailExport = function (cb) {
        //
        //  Select all messages with a |message_id| > |lastScanId| in the private area
        //  that are schedule for export to FTN-style networks.
        //
        //  Just like EchoMail, we additionally exclude messages with the System state_flags0
        //  which will be present for imported or already exported messages
        //
        //
        //  Select outbound FTN NetMail that hasn't been exported, failed, or delivered locally.
        const getNewUuidsSql = `
            SELECT m.message_id, m.message_uuid
            FROM message m
            WHERE m.area_tag = '${Message.WellKnownAreaTags.Private}'
              AND m.message_id > ?
              AND NOT EXISTS (
                SELECT 1 FROM message_meta
                WHERE message_id = m.message_id
                  AND meta_category = 'System'
                  AND meta_name IN ('state_flags0', 'local_to_user_id')
              )
              AND EXISTS (
                SELECT 1 FROM message_meta
                WHERE message_id = m.message_id
                  AND meta_category = 'System'
                  AND meta_name = '${Message.SystemMetaNames.ExternalFlavor}'
                  AND meta_value = '${Message.AddressFlavor.FTN}'
              )
            ORDER BY m.message_id;`;

        async.waterfall(
            [
                function getLastScanId(callback) {
                    return self.getAreaLastScanId(
                        Message.WellKnownAreaTags.Private,
                        ScanToss.Export,
                        callback
                    );
                },
                function getNewUuids(lastScanId, callback) {
                    let rows;
                    try {
                        rows = msgDb.prepare(getNewUuidsSql).all(lastScanId);
                    } catch (err) {
                        return callback(err);
                    }
                    if (0 === rows.length) {
                        return cb(null); //  note |cb| -- early bail out!
                    }
                    return callback(null, rows);
                },
                function exportMessages(rows, callback) {
                    const messageUuids = rows.map(r => r.message_uuid);
                    return self.exportNetMailMessagesToUplinks(messageUuids, callback);
                },
            ],
            err => {
                return cb(err);
            }
        );
    };

    this.isNetMailMessage = function (message) {
        return (
            message.isPrivate() &&
            null === _.get(message, 'meta.System.LocalToUserID', null) &&
            Message.AddressFlavor.FTN ===
                _.get(message, 'meta.System.external_flavor', null)
        );
    };
}

require('util').inherits(FTNMessageScanTossModule, MessageScanTossModule);

//  :TODO: *scheduled* portion of this stuff should probably use event_scheduler - @immediate would still use record().

//
//  How long a TIC whose payload has not arrived is kept before being given up on.
//  Announcement and file routinely land in *different* mailer sessions, minutes
//  or hours apart, so the window has to be generous. Set |tic.holdMaxAgeMs| to 0
//  to hold indefinitely, which is htick's behaviour with delNotReceivedTIC off.
//
const TIC_HOLD_MAX_AGE_MS = 48 * 60 * 60 * 1000;

//  Backoff between attempts to scan a held TIC payload; see noteTicScanHeld()
const TIC_SCAN_RETRY_MIN_MS = 5 * 60 * 1000;
const TIC_SCAN_RETRY_MAX_MS = 60 * 60 * 1000;

//
//  Whether TIC files arriving in |inboundType| are processed at all.
//
//  Single source of truth for tic.secureInOnly: the name-reservation pass and
//  the import pass must agree, or a TIC we refuse to process could still reserve
//  a filename against the stages that would have consumed it.
//
FTNMessageScanTossModule.prototype.ticProcessingAllowed = function (inboundType) {
    const secureInOnly = _.get(Config(), 'scannerTossers.ftn_bso.tic.secureInOnly', true);

    return !secureInOnly || 'secInbound' === inboundType;
};

//
//  Lowercased names announced by a TIC sitting in |importDir|.
//
//  Those files are payloads waiting on their announcement, not mail. The packet
//  and bundle stages run first and would otherwise consume one whose name happens
//  to match their patterns -- a bundle extension is any day-of-week pair plus a
//  character, so an announced FOO.SA1 collides -- archiving it as a reject and
//  unlinking it while the TIC that needs it is still being held.
//
//  Names are compared lowercased, matching how TicFileInfo resolves a payload.
//
FTNMessageScanTossModule.prototype.getTicClaimedNames = function (importDir, files, cb) {
    const ticFiles = files.filter(f => '.tic' === paths.extname(f).toLowerCase());
    const claimed = new Set();

    if (0 === ticFiles.length) {
        return cb(claimed);
    }

    async.each(
        ticFiles,
        (fileName, nextFile) => {
            TicFileInfo.createFromFile(
                paths.join(importDir, fileName),
                (err, ticInfo) => {
                    //
                    //  Every announced name, refused ones included: this only
                    //  compares names against what is in |importDir|, and
                    //  never builds a path. A TIC whose "File" is refused
                    //  (#1112: "nul.pkt", "what?.pkt") is rejected with its
                    //  file left where it is, and the packet and bundle
                    //  stages must not consume that file meanwhile.
                    //
                    const announced = err ? [] : [].concat(ticInfo.get('File') || []);
                    announced.forEach(name => {
                        if (_.isString(name) && name) {
                            claimed.add(name.toLowerCase());
                        }
                    });
                    return nextFile(null);
                }
            );
        },
        () => {
            return cb(claimed);
        }
    );
};

//
//  Decide whether a TIC whose payload is not (yet) usable should be kept around
//  for another pass. Calls back with true to hold, false to reject it.
//
//  The TIC's own mtime is the "held since" stamp: it is the moment the mailer
//  finished writing it into the inbound, it costs no state of our own, and it
//  survives a restart. A TIC hand-copied in with its timestamp preserved expires
//  immediately -- which is precisely what every TIC did before this existed, so
//  nothing regresses.
//
FTNMessageScanTossModule.prototype.maybeHoldTicFile = function (ticFileInfo, err, cb) {
    const self = this;

    //  file scanning could not check the payload (#291): a broken scanner the
    //  sysop needs to hear about, unlike a payload that is merely late
    const scanHeld = TicFileInfo.isScanHeldError(err);
    const why = scanHeld
        ? 'file scanning could not check the payload'
        : 'payload not yet available';

    const hold = ageMs => {
        //
        //  Announce the hold once, then drop to debug: a weekly nodelist can sit
        //  here across many poll cycles and should not fill the log with it.
        //  A scanner failure is a warning every pass until it is fixed; the
        //  operator notice waits for the hold to run out.
        //
        self._ticHolds = self._ticHolds || new Set();
        let level = self._ticHolds.has(ticFileInfo.path) ? 'debug' : 'info';
        if (scanHeld) {
            level = 'warn';
        }
        self._ticHolds.add(ticFileInfo.path);

        Log[level](
            {
                tic: ticFileInfo.path,
                file: ticFileInfo.getAsString('File'),
                reason: err.message,
                reasonCode: err.reasonCode,
                heldForMs: ageMs,
            },
            `Holding TIC for "${ticFileInfo.getAsString('File')}"; ${why}`
        );

        if (!scanHeld) {
            return cb(true);
        }
        return self.noteTicScanHeld(ticFileInfo, () => cb(true));
    };

    let maxAgeMs = _.get(
        Config(),
        'scannerTossers.ftn_bso.tic.holdMaxAgeMs',
        TIC_HOLD_MAX_AGE_MS
    );

    if (!_.isFinite(maxAgeMs)) {
        maxAgeMs = TIC_HOLD_MAX_AGE_MS;
    }

    if (maxAgeMs <= 0) {
        return hold(null); //  hold indefinitely
    }

    fs.stat(ticFileInfo.path, (statErr, stats) => {
        if (statErr) {
            //  no way to tell how long we have had it; expire rather than let a
            //  TIC we cannot stat wedge the directory forever
            return cb(false);
        }

        //  clamp: a timestamp in the future must not expire the hold instantly
        const ageMs = Math.max(0, Date.now() - stats.mtimeMs);
        if (ageMs <= maxAgeMs) {
            return hold(ageMs);
        }

        Log.warn(
            {
                tic: ticFileInfo.path,
                file: ticFileInfo.getAsString('File'),
                reason: err.message,
                reasonCode: err.reasonCode,
                heldForMs: ageMs,
                holdMaxAgeMs: maxAgeMs,
            },
            `Giving up on TIC for "${ticFileInfo.getAsString('File')}"; ${
                scanHeld
                    ? 'file scanning never managed to check the payload'
                    : 'payload never arrived'
            }`
        );

        return cb(false);
    });
};

//  Drop the "already announced this hold" marker once a TIC is finally resolved.
FTNMessageScanTossModule.prototype.forgetTicHold = function (ticFileInfo) {
    if (this._ticHolds) {
        this._ticHolds.delete(ticFileInfo.path);
    }
    if (this._ticScanRetries) {
        this._ticScanRetries.delete(ticFileInfo.path);
    }
};

//
//  A payload file scanning held (#291) -- the scanner failed or timed out --
//  is not scanned again on every pass, for up to the whole hold window: a
//  payload that makes the scanner time out would otherwise cost a full
//  timeout every few minutes for two days. Each failed attempt doubles the
//  wait before the next, from TIC_SCAN_RETRY_MIN_MS up to
//  TIC_SCAN_RETRY_MAX_MS; a payload that changes on disk is tried at once.
//  The hold window itself is unchanged: the first attempt after it has run
//  out still rejects (quarantines) the payload, at most one wait late.
//
//  Kept in memory, by .tic path: a restart simply tries everything again,
//  and so does a config change (see startup()).
//
FTNMessageScanTossModule.prototype.noteTicScanHeld = function (ticFileInfo, cb) {
    const self = this;
    self._ticScanRetries = self._ticScanRetries || new Map();

    const prev = self._ticScanRetries.get(ticFileInfo.path);
    const attempts = prev ? prev.attempts + 1 : 1;
    const delayMs = Math.min(
        TIC_SCAN_RETRY_MIN_MS * Math.pow(2, attempts - 1),
        TIC_SCAN_RETRY_MAX_MS
    );
    const payloadPath = ticFileInfo.filePath;

    const record = payloadStamp => {
        self._ticScanRetries.set(ticFileInfo.path, {
            attempts,
            retryAt: Date.now() + delayMs,
            payloadPath,
            payloadStamp,
        });
        Log.debug(
            { tic: ticFileInfo.path, attempts, retryInMs: delayMs },
            'File scanning will try the held TIC payload again later'
        );
        return cb(null);
    };

    if (!payloadPath) {
        return record(null);
    }
    fs.stat(payloadPath, (err, stats) => {
        return record(err ? null : `${stats.size}:${stats.mtimeMs}`);
    });
};

//  Calls back (true) unless |ticFileInfo| is a held payload whose next
//  attempt is not due yet; see noteTicScanHeld().
FTNMessageScanTossModule.prototype.isTicScanRetryDue = function (ticFileInfo, cb) {
    const retry = this._ticScanRetries && this._ticScanRetries.get(ticFileInfo.path);
    if (!retry || Date.now() >= retry.retryAt || !retry.payloadStamp) {
        return cb(true);
    }
    fs.stat(retry.payloadPath, (err, stats) => {
        return cb(!!err || `${stats.size}:${stats.mtimeMs}` !== retry.payloadStamp);
    });
};

FTNMessageScanTossModule.prototype.processTicFilesInDirectory = function (
    inboundType,
    importDir,
    cb
) {
    const self = this;
    async.waterfall(
        [
            function findTicFiles(callback) {
                fs.readdir(importDir, (err, files) => {
                    if (err) {
                        return callback(err);
                    }

                    const ticFiles = files.filter(
                        f => '.tic' === paths.extname(f).toLowerCase()
                    );

                    //
                    //  |secureInOnly| has been documented and defaulted to true
                    //  since TIC support landed, but was never enforced: TICs in
                    //  the *unsecure* inbound were imported on the strength of an
                    //  unauthenticated "From" line alone. Honour it now.
                    //
                    if (!self.ticProcessingAllowed(inboundType)) {
                        if (ticFiles.length > 0) {
                            //  say it once, then stay quiet: this repeats on
                            //  every import pass until the sysop acts on it
                            const level = self._ticUnsecureWarned ? 'debug' : 'warn';
                            self._ticUnsecureWarned = true;

                            Log[level](
                                {
                                    importDir,
                                    inboundType,
                                    count: ticFiles.length,
                                },
                                'Ignoring TIC file(s) in the unsecure inbound; set scannerTossers.ftn_bso.tic.secureInOnly to false to process them'
                            );
                        }
                        return callback(null, []);
                    }

                    return callback(null, ticFiles);
                });
            },
            function gatherInfo(ticFiles, callback) {
                const ticFilesInfo = [];

                async.each(
                    ticFiles,
                    (fileName, nextFile) => {
                        const fullPath = paths.join(importDir, fileName);

                        TicFileInfo.createFromFile(fullPath, (err, ticInfo) => {
                            if (err) {
                                Log.warn(
                                    { error: err.message, path: fullPath },
                                    'Failed reading TIC file'
                                );
                            } else {
                                //
                                //  Values the parser could not make sense of and
                                //  dropped -- a malformed "Seenby", say. Not a
                                //  reason to reject the TIC (htick likewise logs
                                //  and carries on), but worth saying once with
                                //  the file in hand, since a peer emitting these
                                //  is a real interop problem for its downlinks.
                                //
                                ticInfo.parseWarnings.forEach(w => {
                                    Log.warn(
                                        {
                                            tic: fullPath,
                                            keyword: w.key, //  |key| is masked
                                            value: w.value,
                                            reason: w.reason,
                                        },
                                        'Ignoring unusable value in TIC file'
                                    );
                                });

                                ticFilesInfo.push(ticInfo);
                            }

                            return nextFile(null);
                        });
                    },
                    err => {
                        return callback(err, ticFilesInfo);
                    }
                );
            },
            function process(ticFilesInfo, callback) {
                //  payloads file scanning refused this pass: one notice for all
                const scanRejections = [];

                async.eachSeries(
                    ticFilesInfo,
                    (ticFileInfo, nextTicInfo) => {
                        //
                        //  Archive rejected TIC stuff (.TIC + attach), then
                        //  remove. A payload file scanning rejected is first
                        //  quarantined or deleted, and is not archived -- an
                        //  infected file must not land in |reject| -- unless
                        //  it was only held and could not be quarantined.
                        //
                        const reject = err => {
                            self.forgetTicHold(ticFileInfo);

                            //
                            //  A "File" that is refused (a directory part, a
                            //  name Windows would not store as given, repeated)
                            //  never becomes a path, so its payload, if it
                            //  came, is neither archived nor removed: it stays
                            //  where the mailer put it. Say so, by the name the
                            //  TIC gave it relative to the inbound, without
                            //  looking it up -- on Windows even a stat of such
                            //  a name can open a device or reach a UNC share.
                            //
                            //  one string, even for a repeated File
                            const announced = ticFileInfo.getAsString('File', ', ');
                            if (announced && !ticFileInfo.filePath) {
                                Log.warn(
                                    {
                                        tic: ticFileInfo.path,
                                        inbound: paths.dirname(ticFileInfo.path),
                                        leftInInbound: announced,
                                    },
                                    'Rejected TIC names its file unsafely; if that file arrived, it is left in the inbound for the sysop to remove'
                                );
                            }

                            if (!FileScanner.isFileRejected(err)) {
                                return archiveAndRemove([
                                    ticFileInfo.path,
                                    ticFileInfo.filePath,
                                ]);
                            }

                            self.disposeRejectedTicPayload(
                                ticFileInfo,
                                err,
                                (_e, disposed) => {
                                    scanRejections.push(err.scanRejection);

                                    const keepPayload =
                                        !disposed &&
                                        FileScanner.Verdicts.Held === err.verdict.result;

                                    return archiveAndRemove(
                                        keepPayload
                                            ? [ticFileInfo.path, ticFileInfo.filePath]
                                            : [ticFileInfo.path]
                                    );
                                }
                            );
                        };

                        const archiveAndRemove = archivePaths => {
                            async.each(
                                archivePaths,
                                (path, nextPath) => {
                                    if (!path) {
                                        //  no "File" field, so no payload path
                                        return nextPath(null);
                                    }

                                    self.maybeArchiveImportFile(
                                        path,
                                        'tic',
                                        'reject',
                                        () => {
                                            return nextPath(null);
                                        }
                                    );
                                },
                                () => {
                                    self.removeAssocTicFiles(ticFileInfo, () => {
                                        return nextTicInfo(null);
                                    });
                                }
                            );
                        };

                        const processTic = () =>
                            self.processSingleTicFile(ticFileInfo, inboundType, err => {
                                if (!err) {
                                    self.forgetTicHold(ticFileInfo);
                                    return self.removeAssocTicFiles(ticFileInfo, () => {
                                        return nextTicInfo(null);
                                    });
                                }

                                //
                                //  The announced file may simply not be here yet: a
                                //  TIC and its payload routinely arrive in separate
                                //  mailer sessions. Leave both in place and try again
                                //  next pass rather than rejecting the announcement
                                //  and orphaning the file that follows it.
                                //
                                //  A payload file scanning could not check -- the
                                //  scanner is down, timed out, or not registered --
                                //  is held the same way, nothing imported or
                                //  forwarded, and only rejected (quarantined) once
                                //  the hold runs out: senders do not resend. An
                                //  infected payload is rejected at once.
                                //
                                if (!TicFileInfo.isRetryableError(err)) {
                                    return reject(err);
                                }

                                self.maybeHoldTicFile(ticFileInfo, err, held => {
                                    return held ? nextTicInfo(null) : reject(err);
                                });
                            });

                        //  a payload file scanning held is not scanned again on
                        //  every pass; see noteTicScanHeld()
                        self.isTicScanRetryDue(ticFileInfo, due => {
                            if (!due) {
                                return nextTicInfo(null);
                            }
                            return processTic();
                        });
                    },
                    err => {
                        return FileScanner.notifyOperators(
                            scanRejections,
                            { source: FileScanner.ScanSources.Tic },
                            () => callback(err)
                        );
                    }
                );
            },
        ],
        err => {
            return cb(err);
        }
    );
};

//
//  Report configuration that makes outbound spool directories ambiguous or
//  unresolvable, plus any leftovers from the pre-0.5.1-beta layout. Advisory
//  only -- nothing here fails startup.
//
//
//  Report TIC forwarding configuration that will not do what it looks like it
//  does. Advisory only -- nothing here fails startup.
//
//  Worth saying out loud because every problem below is *silent* at runtime:
//  an area that imports perfectly but never forwards produces no error, and
//  the sysop's first hint is a downlink asking where the files went.
//
//
//  Opt-in: may this sender publish into the area this TIC announces?
//
//  Shaped like canForwardTic() and sitting beside it deliberately: the two
//  answer the same question for the two directions, and both are decisions
//  over a TIC and configuration alone, so both can be tested without a
//  database.
//
//  Needs only the announced Area and the From line, which is why the
//  waterfall runs it first: authorization does not depend on the payload,
//  and refusing before hashing matters when the size of that hash is
//  chosen by the sender.
//
//  Authentication is not area-scoped. validate() checks the "From" against
//  *any* entry in nodes{}, and separately that the Area is one we carry;
//  nothing correlates them. So any configured node -- a downlink of an
//  unrelated echo, an EchoMail-only link -- can announce a file into any
//  area we carry. #743 closed that for *forwarding*, where the config is
//  new and could be strict from day one. Import is older and permissive,
//  and tightening it unconditionally would break every existing TIC user:
//  no current configuration contains per-area sender information to derive
//  authorization from.
//
//  Hence a flag, off by default. htick has no equivalent switch -- it
//  simply refuses (e_writeCheck -> "Link %s not subscribed to File Area
//  %s") -- and that is where this should end up, but only after operators
//  have had a release's notice. logTicForwardingDiagnostics() reports at
//  startup what enabling it would cost.
//
FTNMessageScanTossModule.prototype.authorizeTicSenderForArea = function (ticFileInfo) {
    if (
        true !==
        _.get(Config(), 'scannerTossers.ftn_bso.tic.requireAreaAuthorization', false)
    ) {
        return { ok: true };
    }

    const externalAreaTag = (ticFileInfo.getAsString('Area') || '').toUpperCase();

    const ticAreaConfig = ticForward.areaConfigFor(
        _.get(Config(), 'scannerTossers.ftn_bso.ticAreas'),
        externalAreaTag
    );

    const uplinks = ticForward.uplinksOf(ticAreaConfig);

    //  Fail closed. "Enforcement on, but this area names nobody" must not
    //  quietly mean "anyone", which is the outcome the flag exists to
    //  prevent.
    if (0 === uplinks.length) {
        return {
            ok: false,
            reason: `requireAreaAuthorization is set and "${externalAreaTag}" names no uplinks`,
        };
    }

    const from = ticForward.addressOf(ticFileInfo, 'from');
    const defaultZone =
        this.getDefaultZone((ticAreaConfig && ticAreaConfig.network) || undefined) ||
        undefined;

    if (!ticForward.isAuthorizedSender(from, uplinks, { defaultZone })) {
        return {
            ok: false,
            reason: `${
                from ? from.toString('5D') : 'sender'
            } is not an uplink of "${externalAreaTag}"`,
        };
    }

    return { ok: true };
};

FTNMessageScanTossModule.prototype.logTicForwardingDiagnostics = function () {
    const config = Config();
    const ticAreas = _.get(config, 'scannerTossers.ftn_bso.ticAreas', {});
    const nodes = _.get(config, 'scannerTossers.ftn_bso.nodes', {});
    const networks = this.getNetworks();

    Object.entries(ticAreas).forEach(([externalTag, areaConfig]) => {
        const downlinks = ticForward.downlinksOf(areaConfig);

        //
        //  A passthrough echo exists only to be relayed (#753), so one with no
        //  downlinks is not a leaf -- it is an area that will accept files and
        //  then throw them away. Worth saying out loud; the checks below treat
        //  "no downlinks" as "nothing to do", which is right for a stored area
        //  and wrong for this one.
        //
        //
        //  No local area and no "passthrough": every TIC for this echo will
        //  fail in store(), which is the behaviour that predates passthrough
        //  and is not obviously wrong -- but it is silent, and the operator
        //  almost certainly meant one thing or the other.
        //
        if (
            !ticPassthrough.isPassthroughArea(areaConfig) &&
            _.isObject(areaConfig) &&
            !_.isString(areaConfig.areaTag) &&
            !getFileAreaByTag(externalTag)
        ) {
            Log.warn(
                { ticArea: externalTag },
                'TIC area names no "areaTag" and is not marked "passthrough: true", so it has nowhere to put a file; every TIC for it will be rejected'
            );
        }

        if (ticPassthrough.isPassthroughArea(areaConfig) && 0 === downlinks.length) {
            Log.warn(
                { ticArea: externalTag },
                'TIC area is passthrough but names no "downlinks"; files will be accepted and then swept, since nothing is carrying them anywhere'
            );
            return;
        }

        if (0 === downlinks.length) {
            return; //  a leaf for this area; nothing to check
        }

        //
        //  Downlinks but no uplinks: the area forwards nothing, because nobody
        //  is authorized to publish into it. Loud, because the symptom is a
        //  downlink quietly never receiving an echo.
        //
        if (0 === ticForward.uplinksOf(areaConfig).length) {
            //
            //  Worse for a passthrough echo, and worth saying differently: a
            //  stored area at least keeps the files for local users, while this
            //  one accepts them, refuses to forward them, and then sweeps them.
            //
            Log.warn(
                { ticArea: externalTag, downlinks: downlinks.length },
                ticPassthrough.isPassthroughArea(areaConfig)
                    ? 'Passthrough TIC area has downlinks but no "uplinks"; every file it receives is refused and then swept, so it relays nothing'
                    : 'TIC area has downlinks but no "uplinks"; nothing will be forwarded until you name who may publish into it'
            );
        } else {
            ticForward.uplinksOf(areaConfig).forEach(uplink => {
                if (!_.isString(uplink) || !uplink.includes('*')) {
                    const addr = Address.fromString(uplink);
                    if (!addr || !addr.isValid()) {
                        Log.warn(
                            { ticArea: externalTag, uplink },
                            'TIC area uplink is not a usable FTN address'
                        );
                    }
                }
            });
        }

        //  A network we cannot resolve means no address to sign Path/Seenby
        //  with, so nothing is forwarded at all.
        if (!areaConfig.network) {
            const first = downlinks
                .map(d => Address.fromString(d))
                .find(a => a && a.isValid());
            const claim = first
                ? resolveNetworkNameForZone(
                      networks,
                      this.getConfiguredDefaultNetwork(),
                      first.zone
                  )
                : { name: undefined, candidates: [] };

            if (!claim.name) {
                Log.warn(
                    { ticArea: externalTag },
                    'TIC area has downlinks but no "network", and none can be inferred from their zone; nothing will be forwarded'
                );
            } else if (claim.candidates.length > 1) {
                Log.warn(
                    { ticArea: externalTag, candidates: claim.candidates },
                    'More than one network claims this TIC area\'s zone; set "network" to say which address signs its Path and Seenby'
                );
            }
        } else if (!canonicalNetworkName(networks, areaConfig.network)) {
            Log.warn(
                { ticArea: externalTag, network: areaConfig.network },
                'TIC area names a network that is not configured; nothing will be forwarded'
            );
        }

        downlinks.forEach(downlink => {
            const addr = Address.fromString(downlink);
            if (!addr || !addr.isValid()) {
                return Log.warn(
                    { ticArea: externalTag, downlink },
                    'TIC area downlink is not a usable FTN address'
                );
            }

            const best = Address.findBestPatternMatch(nodes, addr);
            if (!best) {
                return Log.warn(
                    { ticArea: externalTag, downlink },
                    'TIC area downlink has no entry in scannerTossers.ftn_bso.nodes; it cannot be reached'
                );
            }

            //  A downlink with no TIC password gets a TIC with no "Pw" line,
            //  which most processors on the far end will refuse.
            if (!_.get(best.value, 'tic.password')) {
                Log.info(
                    { ticArea: externalTag, downlink, nodePattern: best.pattern },
                    'TIC area downlink has no tic.password; its outgoing TICs will carry no "Pw" line'
                );
            }

            //
            //  Which AKA this downlink will be addressed from (#757). Said at
            //  startup as well as at forward time, because the answer is a
            //  property of the configuration and an operator should be able to
            //  see it before a file arrives rather than after one went out
            //  under the wrong name.
            //
            const areaNetwork = areaConfig.network
                ? this.getNetworkConfig(areaConfig.network)
                : undefined;
            const areaAddress =
                areaNetwork && Address.fromString(areaNetwork.localAddress);

            const ourAddress = this.localAddressForDownlink(
                addr,
                areaConfig,
                externalTag,
                areaAddress
            );

            if (!ourAddress) {
                Log.warn(
                    { ticArea: externalTag, downlink },
                    'No local address can be resolved for this downlink; it will receive nothing'
                );
            } else if (
                _.isNumber(addr.zone) &&
                ourAddress.zone !== addr.zone &&
                !areaConfig.network &&
                !_.get(best.value, 'tic.network')
            ) {
                //  Nothing shares its zone and nothing said which to use, so
                //  we will introduce ourselves with an address from another
                //  network entirely. That works only if the link already knows
                //  us by it.
                Log.warn(
                    {
                        ticArea: externalTag,
                        downlink,
                        using: ourAddress.toString('5D'),
                    },
                    'No local address shares this downlink\'s zone; set "tic.network" on the node or "network" on the ticAreas entry to choose deliberately'
                );
            } else {
                Log.debug(
                    {
                        ticArea: externalTag,
                        downlink,
                        from: ourAddress.toString('5D'),
                    },
                    'TIC area downlink will be addressed from this AKA'
                );
            }
        });
    });

    //
    //  Import-side authorization: say what enabling it would cost, or what it
    //  is currently costing.
    //
    //  A flag that fails closed is only safe if an operator can see the
    //  consequence before flipping it. While it is off we list the areas that
    //  would stop importing; while it is on we report any that name no uplinks,
    //  because those are refusing everything right now.
    //
    const requireAuth = _.get(
        config,
        'scannerTossers.ftn_bso.tic.requireAreaAuthorization',
        false
    );

    const unauthorized = this.getLocalAreaTagsForTic().filter(areaTag => {
        const entry = _.get(ticAreas, areaTag.toLowerCase()) || ticAreas[areaTag];
        return 0 === ticForward.uplinksOf(entry).length;
    });

    if (unauthorized.length > 0) {
        if (true === requireAuth) {
            Log.warn(
                { areas: unauthorized },
                'scannerTossers.ftn_bso.tic.requireAreaAuthorization is set, but these areas name no "uplinks" and are refusing every TIC'
            );
        } else {
            Log.info(
                { areas: unauthorized, count: unauthorized.length },
                'If scannerTossers.ftn_bso.tic.requireAreaAuthorization were enabled, these areas would stop importing until given an "uplinks" list'
            );
        }
    }

    //
    //  ticAreas is keyed by the *external* area tag, but a TIC also validates
    //  against a bare local file base area tag (see getLocalAreaTagsForTic).
    //  Such an area imports fine and forwards to nobody, with no error
    //  anywhere -- so name the ones that could surprise someone.
    //
    const configured = new Set(Object.keys(ticAreas).map(t => t.toUpperCase()));
    const anyDownlinks = Object.values(ticAreas).some(
        a => ticForward.downlinksOf(a).length > 0
    );

    if (anyDownlinks) {
        Object.keys(_.get(config, 'fileBase.areas', {}))
            .filter(areaTag => !configured.has(areaTag.toUpperCase()))
            .forEach(areaTag => {
                Log.debug(
                    { areaTag },
                    'File base area is reachable by TIC but has no ticAreas entry, so it can never forward'
                );
            });
    }
};

//
//  Links that are not in the configuration (#752) are a second source of
//  truth, so say at startup that it is there: how many subscriptions the
//  database adds to the configured links, and which of them are for an area
//  that is no longer configured. Those are kept, and read by nothing.
//
FTNMessageScanTossModule.prototype.logAreaSubscriptionDiagnostics = function () {
    let subscriptions;
    let orphans;
    try {
        //  message areas only: it is what "oputil mb subs" shows
        subscriptions = ftnAreaLinks.listSubscriptions({ kind: ftnAreaLinks.Kinds.Echo });
        if (0 === subscriptions.length) {
            return;
        }
        const config = Config();
        orphans = subscriptions.filter(s => !ftnAreaLinks.isAreaConfigured(s, config));
    } catch (err) {
        Log.warn(
            { error: err.message },
            'FTN area subscriptions could not be read; the scans leave an area alone until its links can be read'
        );
        return;
    }

    const areas = new Set(
        subscriptions.map(s => `${s.network} ${s.areaTag}`.toLowerCase())
    );
    Log.info(
        {
            subscriptions: subscriptions.length,
            areas: areas.size,
            nodes: new Set(subscriptions.map(s => s.address)).size,
        },
        'Message area subscriptions in the database are added to the configured links; see "oputil mb subs list"'
    );

    if (orphans.length > 0) {
        const SHOWN = 20;
        Log.warn(
            {
                subscriptions: orphans.length,
                areas: _.uniq(orphans.map(s => `${s.network}:${s.areaTag}`)).slice(
                    0,
                    SHOWN
                ),
            },
            'Message area subscriptions for areas that are not configured are kept but not used; "oputil mb subs prune" removes them'
        );
    }
};

FTNMessageScanTossModule.prototype.logOutboundSpoolDiagnostics = function () {
    const networks = this.getNetworks();
    const defaultNetwork = this.getConfiguredDefaultNetwork();

    validateOutboundConfig(networks, defaultNetwork).forEach(issue => {
        switch (issue.code) {
            case 'unknownDefaultNetwork':
                Log.warn(
                    { defaultNetwork: issue.defaultNetwork, using: issue.using },
                    'scannerTossers.ftn_bso.defaultNetwork does not name a configured FTN network; falling back to the first configured network'
                );
                break;

            case 'unresolvableZone':
                Log.warn(
                    { network: issue.network },
                    'FTN network has neither a defaultZone nor a parsable localAddress; its outbound zone directories cannot be resolved'
                );
                break;

            case 'reservedNetworkName':
                Log.warn(
                    { network: issue.network },
                    'FTN network name collides with the default outbound directory name; please rename the network'
                );
                break;
        }
    });

    //
    //  Before the writer and the native BinkP reader were unified (issue #719)
    //  a multi-network system with no explicit |defaultNetwork| had no default
    //  network at all on the writing side, so what is now "outbound/" was
    //  written as "<network>/". BsoSpool still scans the old directory so
    //  anything queued there ships, but let the sysop know it exists.
    //
    const outboundPath = _.get(this.moduleConfig, 'paths.outbound');
    const defaultNetworkName = resolveDefaultNetworkName(networks, defaultNetwork);
    if (!_.isString(outboundPath) || !defaultNetworkName) {
        return;
    }

    const legacyBase = legacyOutboundDirName(
        networks,
        defaultNetwork,
        defaultNetworkName
    );
    const currentBase = outboundDirName(networks, defaultNetwork, defaultNetworkName);
    if (!legacyBase || legacyBase === currentBase) {
        return;
    }

    const zoneSuffixed = `${legacyBase}.`;
    fs.readdir(outboundPath, (err, entries) => {
        if (err) {
            return;
        }

        entries
            .filter(entry => {
                const lower = entry.toLowerCase();
                return (
                    lower === legacyBase ||
                    (lower.startsWith(zoneSuffixed) &&
                        /^[0-9a-f]{3}$/.test(lower.slice(zoneSuffixed.length)))
                );
            })
            .forEach(entry => {
                const legacyDir = paths.join(outboundPath, entry);
                fs.readdir(legacyDir, (readErr, files) => {
                    if (readErr || 0 === files.length) {
                        return;
                    }

                    Log.warn(
                        {
                            network: defaultNetworkName,
                            legacyDir,
                            currentDir: paths.join(outboundPath, currentBase),
                            fileCount: files.length,
                        },
                        'Outbound mail found in the pre-0.5.1-beta directory for the default network; it will still be sent, and the directory may be removed once empty. See UPGRADE.md'
                    );
                });
            });
    });
};

FTNMessageScanTossModule.prototype.startup = function (cb) {
    Log.info(`${exports.moduleInfo.name} Scanner/Tosser starting up`);

    this.hasValidConfiguration({ shouldLog: true }); //  just check and log
    this.logOutboundSpoolDiagnostics();
    this.logTicForwardingDiagnostics();
    this.logAreaSubscriptionDiagnostics();
    this.logCarbonCopyDiagnostics();

    //  Refresh cached top-level module config when config.hjson is hot-reloaded
    this._onConfigChanged = () => {
        const config = Config();
        if (_.has(config, 'scannerTossers.ftn_bso')) {
            this.moduleConfig = config.scannerTossers.ftn_bso;
        }

        //  so a fixed auto-areas include is noticed rather than staying quiet
        this._autoAreaIncludeWarned = false;

        //  ...likewise for a secureInOnly that has just been changed
        this._ticUnsecureWarned = false;
        this._autoAreaUnsecureWarned = false;

        //  ...and scan held TIC payloads again on the next pass, not after
        //  their backoff: the change may be the scanner the sysop has just
        //  fixed or registered. Cleared, not replaced: noteTicScanHeld() may
        //  be part way through adding to it.
        if (this._ticScanRetries) {
            this._ticScanRetries.clear();
        }

        //  ...and re-check what the new config says about the outbound spool:
        //  a reload can introduce a bad defaultNetwork, or move the default
        //  network and leave mail behind in the previous directory.
        this.logOutboundSpoolDiagnostics();
        this.logTicForwardingDiagnostics();
        this.logAreaSubscriptionDiagnostics();

        //  ...and say again what is wrong with a carbon copy rule
        this._carbonCopyWarned = undefined;
        this.logCarbonCopyDiagnostics();
    };
    Events.on(Events.getSystemEvents().ConfigChanged, this._onConfigChanged);

    let importing = false;
    //  A trigger that arrives while a toss is running is not dropped: one more
    //  pass runs when it ends, however many arrived, so what was delivered
    //  meanwhile does not wait for the next trigger or scheduled run (#1102).
    let importAgain = false;

    let self = this;

    function tryImportNow(reasonDesc, extraInfo) {
        if (self.shuttingDown) {
            return;
        }

        if (importing) {
            importAgain = true;
            return;
        }

        importing = true;

        Log.info(
            Object.assign({ module: exports.moduleInfo.name }, extraInfo),
            reasonDesc
        );

        self.performImport(() => {
            importing = false;
            if (importAgain) {
                importAgain = false;
                setImmediate(() =>
                    tryImportNow('Import/toss again: more arrived while the last one ran')
                );
            }
        });
    }

    //  Immediate import when native BinkP session delivers files, or when
    //  asked to (the tossInboundNow task), which says so in |info.reason|
    this._onNewInboundBSO = info => {
        tryImportNow(
            (info && info.reason) || 'Import/toss triggered by BinkP inbound transfer'
        );
    };
    Events.on(Events.getSystemEvents().NewInboundBSO, this._onNewInboundBSO);

    //  Scan/export when asked to (the exportOutboundNow task). Reports back
    //  through |callback| once the export has finished, or at once if there
    //  is nothing to do.
    this._onExportBSORequested = ({ reason, callback } = {}) => {
        const done = _.isFunction(callback) ? callback : () => {};

        if (!this.hasValidConfiguration()) {
            const message = 'FTN BSO is not configured; nothing to export';
            Log.info({ module: exports.moduleInfo.name }, message);
            return done(null, { ran: false, message });
        }

        const started = this.tryExportNow(
            reason || 'Performing requested message scan/export...',
            err => done(err, { ran: true, message: 'Export complete' })
        );
        if (!started) {
            const message = 'An export is already running; not starting another';
            Log.info({ module: exports.moduleInfo.name }, message);
            return done(null, { ran: false, message });
        }
    };
    Events.on(Events.getSystemEvents().ExportBSORequested, this._onExportBSORequested);

    this.createTempDirectories(err => {
        if (err) {
            Log.warn({ error: err.message }, 'Failed creating temporary directories!');
            return cb(err);
        }

        //  Remove stale .bsy flag files (and legacy .bsy.lock dirs left by
        //  the previous proper-lockfile implementation) so external mailers
        //  and our own startup begin from a known-clean state.
        sweepOrphanBsyFiles([
            this.moduleConfig.paths.inbound,
            this.moduleConfig.paths.outbound,
        ]);
        [this.moduleConfig.paths.inbound, this.moduleConfig.paths.outbound].forEach(
            dir => {
                if (!_.isString(dir)) return;
                fse.remove(paths.join(dir, 'enigma.bsy.lock'), () => {});
            }
        );

        if (_.isObject(this.moduleConfig.schedule)) {
            const exportSchedule = this.parseScheduleString(
                this.moduleConfig.schedule.export
            );
            if (exportSchedule) {
                Log.debug(
                    {
                        schedule: this.moduleConfig.schedule.export,
                        schedOK: -1 === _.get(exportSchedule, 'sched.error'),
                        next: exportSchedule.sched
                            ? moment(later.schedule(exportSchedule.sched).next(1)).format(
                                  'ddd, MMM Do, YYYY @ h:m:ss a'
                              )
                            : 'N/A',
                        immediate: exportSchedule.immediate ? true : false,
                    },
                    'Export schedule loaded'
                );

                if (exportSchedule.sched) {
                    this.exportTimer = later.setInterval(() => {
                        //  unconfigured: said once at startup, not every run
                        if (this.hasValidConfiguration()) {
                            this.tryExportNow(
                                'Performing scheduled message scan/export...'
                            );
                        }
                    }, exportSchedule.sched);
                }

                if (_.isBoolean(exportSchedule.immediate)) {
                    this.exportImmediate = exportSchedule.immediate;
                }
            }

            const importSchedule = this.parseScheduleString(
                this.moduleConfig.schedule.import
            );

            if (importSchedule) {
                Log.debug(
                    {
                        schedule: this.moduleConfig.schedule.import,
                        schedOK: -1 === _.get(importSchedule, 'sched.error'),
                        next: importSchedule.sched
                            ? moment(later.schedule(importSchedule.sched).next(1)).format(
                                  'ddd, MMM Do, YYYY @ h:m:ss a'
                              )
                            : 'N/A',
                        watchFile: _.isString(importSchedule.watchFile)
                            ? importSchedule.watchFile
                            : 'None',
                    },
                    'Import schedule loaded'
                );

                if (importSchedule.sched) {
                    this.importTimer = later.setInterval(() => {
                        tryImportNow('Performing scheduled message import/toss...');
                    }, importSchedule.sched);
                }

                if (_.isString(importSchedule.watchFile)) {
                    const makeImportMsg = (e, path) => {
                        return `Import/toss due to @watch[${e}] "${paths.basename(
                            path
                        )}"`;
                    };

                    watchScheduleFile(importSchedule.watchFile, (event, eventPath) =>
                        tryImportNow(makeImportMsg(event, eventPath), {
                            eventPath,
                            event,
                        })
                    );

                    //
                    //  If the watch file already exists, kick off now
                    //  https://github.com/NuSkooler/enigma-bbs/issues/122
                    //
                    fse.access(importSchedule.watchFile, fse.constants.R_OK, err => {
                        if (!err) {
                            // exists and we can read
                            tryImportNow(
                                makeImportMsg('exists', importSchedule.watchFile),
                                {
                                    eventPath: importSchedule.watchFile,
                                    event: 'exists',
                                }
                            );
                        }
                    });
                }
            }
        }

        FTNMessageScanTossModule.super_.prototype.startup.call(this, cb);
    });
};

FTNMessageScanTossModule.prototype.shutdown = function (cb) {
    Log.info('FidoNet Scanner/Tosser shutting down');

    //  no import starts after this, including one asked for during the last
    this.shuttingDown = true;

    if (this._onConfigChanged) {
        Events.removeListener(
            Events.getSystemEvents().ConfigChanged,
            this._onConfigChanged
        );
    }

    if (this._onNewInboundBSO) {
        Events.removeListener(
            Events.getSystemEvents().NewInboundBSO,
            this._onNewInboundBSO
        );
    }

    if (this._onExportBSORequested) {
        Events.removeListener(
            Events.getSystemEvents().ExportBSORequested,
            this._onExportBSORequested
        );
    }

    if (this.exportTimer) {
        this.exportTimer.clear();
    }

    if (this.importTimer) {
        this.importTimer.clear();
    }

    //
    //  Clean up temp dir/files we created
    //
    temptmp.cleanup(paths => {
        const fullStats = {
            exportDir: this.exportTempDir,
            importTemp: this.importTempDir,
            paths: paths,
            sessionId: temptmp.sessionId,
        };

        Log.trace(fullStats, 'Temporary directories cleaned up');

        FTNMessageScanTossModule.super_.prototype.shutdown.call(this, cb);
    });
};

//
//  FTN .bsy flag (FTS-5005).  A zero-content file whose *presence* in an
//  outbound directory signals external mailers (binkd, et al) that we are
//  currently writing packets and they should not grab them until it is gone.
//  It is NOT a lock; we are the only writer by design (one BBS instance per
//  mail tree).  Crash-leaked files are unlinked on startup.
//
//
//  |cb|, callable any number of times, called once, on the next turn of the
//  event loop.
//
function onceDeferred(cb) {
    let called = false;
    return (...args) => {
        if (called) {
            return;
        }
        called = true;
        setImmediate(() => cb(...args));
    };
}

//
//  A copy of a message as Message#load() returned it, for one destination to
//  prepare and write: its meta (SEEN-BY, PATH and every other array and
//  object in it) is its own, so what prepareMessage() does to one copy is not
//  seen by the message it came from or by any other copy.
//
function cloneLoadedMessage(message) {
    const clone = Object.create(Object.getPrototypeOf(message));
    Object.assign(clone, message);
    clone.meta = _.cloneDeep(message.meta);
    clone.modTimestamp = message.modTimestamp.clone();
    clone.hashTags = Array.isArray(message.hashTags)
        ? message.hashTags.slice()
        : message.hashTags;
    return clone;
}

//
//  Move the MSGID kludge to where Message#loadMeta() puts it once it is
//  stored. loadMeta() reads a message's meta by its message_id key, so rows
//  -- and so kludge names -- come back sorted (SQLite BINARY collation, which
//  for these ASCII names is plain string order).
//
function placeMsgIdAsLoaded(kludges) {
    if (!kludges || !_.has(kludges, 'MSGID')) {
        return;
    }
    const entries = Object.entries(kludges);
    const msgId = entries.find(([name]) => 'MSGID' === name);
    const rest = entries.filter(([name]) => 'MSGID' !== name);
    let at = rest.findIndex(([name]) => name > 'MSGID');
    if (-1 === at) {
        at = rest.length;
    }
    rest.splice(at, 0, msgId);

    Object.keys(kludges).forEach(name => delete kludges[name]);
    rest.forEach(([name, value]) => {
        kludges[name] = value;
    });
}

exports._cloneLoadedMessage = cloneLoadedMessage;
exports._placeMsgIdAsLoaded = placeMsgIdAsLoaded;

function withFtnBsyFlag(dir, fn, cb) {
    const bsyPath = paths.join(dir, 'enigma.bsy');

    fs.writeFile(bsyPath, String(process.pid), writeErr => {
        if (writeErr) {
            Log.warn(
                { path: bsyPath, error: writeErr.message },
                'Could not create FTN .bsy flag; proceeding without it'
            );
        }

        fn(fnErr => {
            fs.unlink(bsyPath, unlinkErr => {
                if (unlinkErr && 'ENOENT' !== unlinkErr.code) {
                    Log.warn(
                        { path: bsyPath, error: unlinkErr.message },
                        'Failed to remove FTN .bsy flag'
                    );
                }
                return cb(fnErr);
            });
        });
    });
}

//
//  Watchdog that only watches: runs |fn(done)| and calls |cb| exactly once,
//  when |done| is invoked (or |fn| throws) -- never before. Every |watchdogMs|
//  until then it logs that |label| is still running.
//
//  For work that cannot be interrupted. Giving up on such work would let the
//  caller carry on as if it had ended, while it is in fact still running;
//  anything the caller then starts would run alongside it (#1079, #1102).
//
function watchedCall(watchdogMs, label, fn, cb) {
    const startedAt = Date.now();
    const minutesRunning = () => Math.round((Date.now() - startedAt) / 60000);
    let finished = false;
    let warned = false;

    const timer = setInterval(() => {
        warned = true;
        Log.error(
            { label, watchdogMs, minutesRunning: minutesRunning() },
            'FTN watchdog: still running; another will not start until it finishes'
        );
    }, watchdogMs);
    //  this timer alone must not keep the process up
    timer.unref();

    const finish = err => {
        if (finished) return;
        finished = true;
        clearInterval(timer);
        if (warned) {
            Log.info(
                { label, minutesRunning: minutesRunning() },
                'FTN watchdog: finished after running long'
            );
        }
        return cb(err);
    };

    try {
        fn(finish);
    } catch (e) {
        //  A throw from |cb| itself (finish ran synchronously) is not the
        //  work failing: let it propagate rather than swallow it.
        if (finished) {
            throw e;
        }
        finish(e);
    }
}

//  Unlink any orphan enigma.bsy files left by a crashed prior run.  Safe because
//  only one BBS instance writes to these directories; anything we find is stale.
function sweepOrphanBsyFiles(dirs) {
    for (const dir of dirs) {
        if (!_.isString(dir)) continue;
        const bsyPath = paths.join(dir, 'enigma.bsy');
        fs.unlink(bsyPath, err => {
            if (!err) {
                Log.info({ path: bsyPath }, 'Removed orphan FTN .bsy flag');
            }
            //  ENOENT is the common case (no stale file); ignore.
        });
    }
}

const IMPORT_WATCHDOG_MS = 5 * 60 * 1000;
//
//  scan_toss keys in message_area_last_scan. Export tracks what this system
//  has written and offered upstream; Relay tracks what it has imported and
//  passed on. Two scans over the same areas with different criteria, so they
//  need separate watermarks.
//
const ScanToss = {
    Export: ftnAreaLinks.EXPORT_SCAN_TOSS,
    Relay: ftnAreaLinks.RELAY_SCAN_TOSS,
};

//  The relay watermark is per (area, destination): see ftn_area_links.js,
//  which also clears it when a subscribed link goes.
const relayScanToss = ftnAreaLinks.relayScanToss;

const EXPORT_WATCHDOG_MS = 10 * 60 * 1000;

//
//  ── Automatic area creation ──────────────────────────────────────────────
//
//  Two-pass toss.  At the unknown-area branch of the import a message is
//  skipped and the packet then disposed of, so "skipped" means lost.  Rather
//  than create inline -- which would mean writing config, reloading and
//  re-resolving inside the packet loop, with everything already iterated past
//  still lost -- the inbound directories are scanned read-only first, the
//  areas created, and the import then run normally.
//
FTNMessageScanTossModule.prototype.maybeAutoCreateAreas = function (cb) {
    const self = this;

    const networkNames = autoAreaCreate.onDemandNetworkNames();
    if (0 === networkNames.length) {
        return cb(null); //  feature off: no scan, no cost
    }

    const includeState = autoAreaCreate.getGeneratedIncludeState();
    if (!includeState.included) {
        //
        //  Warn once rather than every cycle.  The flag is cleared on
        //  ConfigChanged so fixing it is noticed.
        //
        if (!self._autoAreaIncludeWarned) {
            self._autoAreaIncludeWarned = true;
            Log.warn(
                {
                    networks: networkNames,
                    expected: includeState.path,
                },
                `Automatic area creation is enabled but "${autoAreaCreate.GeneratedIncludeFileName}" is not included from config.hjson; run "oputil.js mb auto-areas init"`
            );
        }
        return cb(null);
    }

    const collected = {};

    //
    //  Which inbounds may create areas. Only the secure one by default: a
    //  packet there came over a password-protected session. A network can
    //  opt the unsecure inbound back in with "onDemand.secureInOnly: false"
    //  -- the same switch, and the same default, as tic.secureInOnly -- for
    //  an uplink that delivers without a session password.
    //
    //  Collected per inbound, then filtered per network, since the setting
    //  is per network and a packet's network is only known once it is read.
    //
    const secureOnly = networkName =>
        false !==
        _.get(autoAreaCreate.getAutoAreasConfig(networkName), [
            'onDemand',
            'secureInOnly',
        ]);

    const collectedInsecure = {};

    async.eachSeries(
        ['inbound', 'secInbound'],
        (inboundType, nextDir) => {
            const importDir = self.moduleConfig.paths[inboundType];
            if (!_.isString(importDir)) {
                return nextDir(null);
            }

            //  The same directory configured as both is the secure inbound.
            if (
                'inbound' === inboundType &&
                _.isString(self.moduleConfig.paths.secInbound) &&
                paths.resolve(importDir) ===
                    paths.resolve(self.moduleConfig.paths.secInbound)
            ) {
                return nextDir(null);
            }

            //  Read even when no network will use it, so the operator can be
            //  told what was not created and why.
            self.collectUnknownAreaTagsFromDirectory(
                importDir,
                'secInbound' === inboundType ? collected : collectedInsecure,
                () => nextDir(null)
            );
        },
        () => {
            Object.keys(collectedInsecure).forEach(networkName => {
                if (!networkNames.includes(networkName)) {
                    return; //  this network does not create areas at all
                }
                if (secureOnly(networkName)) {
                    //  say it once, then stay quiet until the config changes
                    const level = self._autoAreaUnsecureWarned ? 'debug' : 'warn';
                    self._autoAreaUnsecureWarned = true;
                    Log[level](
                        {
                            networkName,
                            ftnTags: Array.from(collectedInsecure[networkName]),
                        },
                        'Not creating areas from mail in the unsecure inbound; set onDemand.secureInOnly to false to allow it'
                    );
                    return;
                }
                const set =
                    collected[networkName] || (collected[networkName] = new Set());
                collectedInsecure[networkName].forEach(t => set.add(t));
            });

            const wanted = networkNames.filter(
                n => collected[n] && collected[n].size > 0
            );
            if (0 === wanted.length) {
                return cb(null);
            }

            async.eachSeries(
                wanted,
                (networkName, nextNetwork) => {
                    const ftnTags = Array.from(collected[networkName]);

                    autoAreaCreate.createAreas(networkName, ftnTags, (err, result) => {
                        if (err) {
                            Log.error(
                                { networkName, error: err.message },
                                'Automatic message area creation failed'
                            );
                            return nextNetwork(null);
                        }

                        self.reportAutoCreatedAreas(networkName, result, () =>
                            nextNetwork(null)
                        );
                    });
                },
                () => cb(null)
            );
        }
    );
};

//  Log what happened, tell the operator once per batch, and optionally ask
//  the uplink to rescan.
FTNMessageScanTossModule.prototype.reportAutoCreatedAreas = function (
    networkName,
    result,
    cb
) {
    const self = this;

    if (result.pruned.length > 0) {
        Log.info(
            { networkName, areaTags: result.pruned },
            `Removed ${result.pruned.length} automatically created area(s) now in the ignore list`
        );
    }

    result.rejected.forEach(r => {
        Log.warn(
            { networkName, ftnTag: r.ftnTag, areaTag: r.areaTag, reason: r.reason },
            `Refused to automatically create "${r.ftnTag}": ${r.reason}`
        );
    });

    if (0 === result.created.length) {
        return cb(null);
    }

    Log.info(
        { networkName, areas: result.created.map(c => c.areaTag) },
        `Automatically created ${result.created.length} message area(s) for "${networkName}"`
    );

    async.series(
        [
            callback => self.notifyOpOfAutoCreatedAreas(networkName, result, callback),
            callback => self.maybeRequestAreaFixRescan(networkName, result, callback),
        ],
        () => cb(null)
    );
};

//  One netmail to the operator per batch, not per area: a first pull that
//  creates 300 areas should be one message.
FTNMessageScanTossModule.prototype.notifyOpOfAutoCreatedAreas = function (
    networkName,
    result,
    cb
) {
    const lines = [
        `${result.created.length} message area(s) were automatically created for the`,
        `"${networkName}" network after EchoMail arrived for area tags that were not`,
        'configured:',
        '',
    ];

    result.created.forEach(c => {
        lines.push(`  ${c.ftnTag}  ->  ${c.areaTag}`);
    });

    lines.push('');
    lines.push(
        'These areas are read-only: they have no uplinks, so nothing is exported,'
    );
    lines.push(
        'and they carry a write-deny ACS so nothing can be posted into them either.'
    );
    lines.push('');
    lines.push(
        `They are defined in ${autoAreaCreate.GeneratedIncludeFileName}. To adopt one,`
    );
    lines.push(
        'define it in config.hjson with your own uplinks and acs -- config.hjson wins'
    );
    lines.push('over the generated file. To make one go away, add its FTN tag to the');
    lines.push(`"autoAreas.ignore" list for "${networkName}".`);

    if (result.rejected.length > 0) {
        lines.push('');
        lines.push('The following were NOT created:');
        result.rejected.forEach(r => {
            lines.push(`  ${r.ftnTag}: ${r.reason}`);
        });
    }

    const message = new Message({
        toUserName: StatLog.getSystemStat(SysProps.SysOpUsername) || 'SysOp',
        fromUserName: 'ENiGMA½',
        subject: `${result.created.length} message area(s) automatically created`,
        message: lines.join('\r\n'),
        areaTag: Message.WellKnownAreaTags.Private,
    });
    message.setLocalToUserId(User.RootUserID);

    message.persist(err => {
        if (err) {
            Log.warn(
                { error: err.message },
                'Failed to notify the operator of automatically created areas'
            );
        }
        return cb(null);
    });
};

//
//  ── AreaFix rescan ───────────────────────────────────────────────────────
//
//  Off by default, and the command has no default form.
//
//  FSC-0057's own "=TAG R=n" is spec correct but not portable: Mystic (what
//  the fsxNet hubs run) and CrashMail II implement '=', while husky and
//  SBBSecho do not.  Against husky, "=TAG, R=n" falls through to a subscribe
//  of a garbage tag and, on a hub with forwardRequests, may be sent upstream
//  as a *new area* request.  There is no safe universal syntax, so the
//  operator states the one their uplink speaks or no request is sent.
//
FTNMessageScanTossModule.prototype.maybeRequestAreaFixRescan = function (
    networkName,
    result,
    cb
) {
    const self = this;

    const autoConfig = autoAreaCreate.getAutoAreasConfig(networkName);
    const onDemand = _.get(autoConfig, 'onDemand', {});

    if (true !== onDemand.rescan) {
        return cb(null);
    }

    const uplink = Address.fromString(onDemand.rescanUplink || '');
    if (!uplink) {
        Log.warn(
            { networkName, rescanUplink: onDemand.rescanUplink },
            'autoAreas rescan is enabled but "rescanUplink" is missing or not a valid FTN address'
        );
        return cb(null);
    }

    const commandTemplate = onDemand.rescanCommand;
    if (!_.isString(commandTemplate) || 0 === commandTemplate.length) {
        Log.warn(
            { networkName },
            'autoAreas rescan is enabled but "rescanCommand" is not set; AreaFix rescan syntax differs per uplink and has no safe default'
        );
        return cb(null);
    }

    const days = _.isNumber(onDemand.rescanDays) ? onDemand.rescanDays : 0;

    const body =
        result.created
            .map(c =>
                commandTemplate
                    .replace(/%TAG%/g, c.ftnTag)
                    .replace(/%DAYS%/g, String(days))
            )
            .join('\r\n') + '\r\n';

    const toUserName = onDemand.rescanTo || 'AreaFix';

    User.getUserName(User.RootUserID, (err, fromName) => {
        const message = new Message({
            toUserName,
            fromUserName: fromName || 'SysOp',
            subject: onDemand.rescanPassword || '',
            message: body,
            areaTag: Message.WellKnownAreaTags.Private,
            meta: {
                System: {
                    [Message.SystemMetaNames.RemoteToUser]: uplink.toString(),
                    [Message.SystemMetaNames.ExternalFlavor]: Message.AddressFlavor.FTN,
                },
            },
        });

        if (!err) {
            message.setLocalFromUserId(User.RootUserID);
        }

        //
        //  persistMessage() rather than message.persist(): the latter does not
        //  record the message with the message network modules, which is what
        //  drives "@immediate" export. A system scheduling export as
        //  "@immediate" alone would otherwise queue this request and never
        //  send it.
        //
        const { persistMessage } = require('../message_area.js');
        persistMessage(message, persistErr => {
            if (persistErr) {
                Log.warn(
                    { networkName, error: persistErr.message },
                    'Failed to queue AreaFix rescan request'
                );
                return cb(null);
            }

            Log.info(
                {
                    networkName,
                    uplink: uplink.toString(),
                    areas: result.created.map(c => c.ftnTag),
                },
                `Queued AreaFix rescan request for ${result.created.length} area(s)`
            );

            //
            //  Queued is not sent. NetMail needs a route to reach an uplink,
            //  and without one the export fails with the request still sitting
            //  in the message base -- which reads as "we asked and got no
            //  answer" rather than "we never asked". Check the same way the
            //  export will, and say so now.
            //
            self.getNetMailRouteInfoFromAddress(uplink, routeErr => {
                if (routeErr) {
                    Log.warn(
                        {
                            networkName,
                            uplink: uplink.toString(),
                            error: routeErr.message,
                        },
                        'AreaFix rescan request is queued but cannot be routed; it will not be sent until "scannerTossers.ftn_bso.netMail.routes" covers this uplink'
                    );
                }
            });

            self.recordPendingAreaFixRequests(
                uplink.toString(),
                networkName,
                toUserName,
                result.created.map(c => c.ftnTag)
            );

            return cb(null);
        });
    });
};

//
//  ── AreaFix replies ──────────────────────────────────────────────────────
//
//  Only replies correlated to a request we actually sent are read, and only
//  lines naming a tag we asked about are considered.  Nothing parsed here can
//  reach config.hjson: the parser's return type is a status, so the worst a
//  mis-parse produces is a wrong log line.
//
const AreaFixPendingMaxAgeDays = 14;

FTNMessageScanTossModule.prototype.getPendingAreaFixRequests = function () {
    const raw = StatLog.getSystemStat(SysProps.FtnAreaFixPending);
    if (!raw) {
        return {};
    }

    let pending;
    try {
        pending = _.isString(raw) ? JSON.parse(raw) : raw;
    } catch (e) {
        Log.warn({ error: e.message }, 'Could not parse pending AreaFix requests');
        return {};
    }

    if (!_.isObject(pending)) {
        return {};
    }

    //  drop anything too old to still be an answer to us
    const cutoff = moment().subtract(AreaFixPendingMaxAgeDays, 'days');
    _.forEach(pending, (entry, address) => {
        _.forEach(_.get(entry, 'tags', {}), (info, tag) => {
            if (!info.timestamp || moment(info.timestamp).isBefore(cutoff)) {
                delete entry.tags[tag];
            }
        });
        if (0 === Object.keys(_.get(entry, 'tags', {})).length) {
            delete pending[address];
        }
    });

    return pending;
};

FTNMessageScanTossModule.prototype.setPendingAreaFixRequests = function (pending) {
    StatLog.setSystemStat(SysProps.FtnAreaFixPending, JSON.stringify(pending));
};

FTNMessageScanTossModule.prototype.recordPendingAreaFixRequests = function (
    address,
    networkName,
    toUserName,
    ftnTags
) {
    const pending = this.getPendingAreaFixRequests();
    const entry = pending[address] || (pending[address] = { tags: {} });

    entry.network = networkName;
    entry.toUserName = toUserName;
    entry.tags = entry.tags || {};

    const timestamp = moment().toISOString();
    ftnTags.forEach(tag => {
        entry.tags[tag.toUpperCase()] = { action: 'rescan', timestamp };
    });

    this.setPendingAreaFixRequests(pending);
};

//  Robot usernames these replies arrive from; also reserved in config_default
const AreaFixRobotNames = ftnUtil.AreaFixRobotNames;

FTNMessageScanTossModule.prototype.handleAreaFixReply = function (message, cb) {
    const self = this;

    const remoteFrom = _.get(message, [
        'meta',
        'System',
        Message.SystemMetaNames.RemoteFromUser,
    ]);
    if (!remoteFrom) {
        return cb(null);
    }

    const pending = self.getPendingAreaFixRequests();
    const entry = pending[remoteFrom];
    const tags = Object.keys(_.get(entry, 'tags', {}));
    if (0 === tags.length) {
        return cb(null);
    }

    //  ...and from the robot we addressed, not just from that system
    const expectedNames = new Set(
        AreaFixRobotNames.concat([String(entry.toUserName || '').toLowerCase()])
    );
    const fromName = String(message.fromUserName || '').toLowerCase();
    if (!expectedNames.has(fromName)) {
        return cb(null);
    }

    const { results, unknownCount } = parseAreaFixReply(message.message, {
        tags,
        extraPhrases: _.get(Config(), 'messageNetworks.ftn.areaFixStatusPhrases'),
    });

    if (0 === results.length) {
        Log.info(
            { uplink: remoteFrom, pending: tags },
            'AreaFix reply received but nothing in it matched the areas we asked about; read the NetMail'
        );
        return cb(null);
    }

    results.forEach(r => {
        const logInfo = {
            uplink: remoteFrom,
            network: entry.network,
            areaTag: r.tag,
            status: r.status,
            raw: r.raw,
        };
        if (AreaFixStatus.Unknown === r.status) {
            Log.warn(logInfo, `AreaFix reply for "${r.tag}" was not understood`);
        } else {
            Log.info(logInfo, `AreaFix reply for "${r.tag}": ${r.status}`);
        }
    });

    //  answered tags stop being pending regardless of the answer
    results.forEach(r => delete entry.tags[r.tag]);
    if (0 === Object.keys(entry.tags).length) {
        delete pending[remoteFrom];
    }
    self.setPendingAreaFixRequests(pending);

    return self.notifyOpOfAreaFixReply(remoteFrom, entry, results, unknownCount, cb);
};

FTNMessageScanTossModule.prototype.notifyOpOfAreaFixReply = function (
    address,
    entry,
    results,
    unknownCount,
    cb
) {
    const lines = [`The AreaFix robot at ${address} answered a request we sent:`, ''];

    results.forEach(r => {
        lines.push(`  ${r.tag}: ${r.status}`);
        if (AreaFixStatus.Unknown === r.status) {
            lines.push(`    (not understood) ${r.raw}`);
        }
    });

    if (unknownCount > 0) {
        lines.push('');
        lines.push(
            `${unknownCount} line(s) were not understood. AreaFix reply wording differs`
        );
        lines.push(
            'between tossers; the raw NetMail from the robot has the full answer.'
        );
    }

    const message = new Message({
        toUserName: StatLog.getSystemStat(SysProps.SysOpUsername) || 'SysOp',
        fromUserName: 'ENiGMA½',
        subject: `AreaFix reply from ${address}`,
        message: lines.join('\r\n'),
        areaTag: Message.WellKnownAreaTags.Private,
    });
    message.setLocalToUserId(User.RootUserID);

    message.persist(err => {
        if (err) {
            Log.warn(
                { error: err.message },
                'Failed to notify the operator of an AreaFix reply'
            );
        }
        return cb(null);
    });
};

//  ── The AreaFix robot (requests from linked nodes, #752) ────────────────────
//
//  core/ftn_areafix.js reads a request and carries it out; what is here is
//  what needs the tosser: finding the request in a packet, deciding whether
//  its sender is listened to, and sending the answer.
//

FTNMessageScanTossModule.prototype.getAreaFixConfig = function () {
    const config = _.get(this, 'moduleConfig.areaFix', {});
    const maxLines = parseInt(config.maxRequestLines, 10);
    return {
        secureInOnly: false !== config.secureInOnly,
        maxRequestLines: maxLines > 0 ? maxLines : areaFix.DefaultMaxRequestLines,
        names:
            Array.isArray(config.names) && config.names.length > 0
                ? config.names
                : areaFix.RobotNames,
        //  %RESCAN: the most messages of one area; 0 is no rescans at all
        rescanMaxMessages: nonNegativeInt(
            config.rescanMaxMessages,
            areaFix.DefaultRescanMaxMessages
        ),
        //  the most messages of all the areas of one request; 0 is no limit
        rescanMaxMessagesPerRequest: nonNegativeInt(
            config.rescanMaxMessagesPerRequest,
            areaFix.DefaultRescanMaxMessagesPerRequest
        ),
        //  and how long a node waits for its next one; 0 is no wait
        rescanMinIntervalMinutes: nonNegativeInt(
            config.rescanMinIntervalMinutes,
            areaFix.DefaultRescanMinIntervalMinutes
        ),
    };
};

//  |value| as a whole number of 0 or more, else |fallback|
function nonNegativeInt(value, fallback) {
    const n = Number(value);
    return Number.isInteger(n) && n >= 0 ? n : fallback;
}

//
//  Why the node at |address| may not have a rescan now, or null when it may.
//
//  A rescan is a bundle of its own, and a node has 36 bundle names a day
//  (getOutgoingBundleFileName()): a node that asked over and over would use
//  them up and get nothing more until the day turned, new mail included. So
//  one request with rescans in it is honoured per node in
//  areaFix.rescanMinIntervalMinutes, however many areas it names. Kept for
//  as long as the process runs: a restart forgets who was sent one.
//
FTNMessageScanTossModule.prototype.areaFixRescanRefusal = function (
    address,
    now = Date.now()
) {
    const minutes = this.getAreaFixConfig().rescanMinIntervalMinutes;
    const last = (this._areaFixRescanAt || new Map()).get(address);
    if (0 === minutes || undefined === last) {
        return null;
    }
    const waitMs = last + minutes * 60 * 1000 - now;
    return waitMs > 0
        ? `one request with rescans is taken every ${minutes} minute(s); ask again in ${Math.ceil(
              waitMs / 60000
          )}`
        : null;
};

FTNMessageScanTossModule.prototype.noteAreaFixRescan = function (
    address,
    now = Date.now()
) {
    this._areaFixRescanAt = this._areaFixRescanAt || new Map();
    //  the ones whose wait is long over go, so the map stays small
    const keepMs = this.getAreaFixConfig().rescanMinIntervalMinutes * 60 * 1000;
    this._areaFixRescanAt.forEach((at, key) => {
        if (now - at > keepMs) {
            this._areaFixRescanAt.delete(key);
        }
    });
    this._areaFixRescanAt.set(address, now);
};

//
//  Is |message|, a NetMail for this system, a request to the robot?
//
//  Only when the robot is in use: some node has an areaFixPassword. And not
//  when netMail.aliases gives the name to a user: a board that reads its
//  AreaFix mail by hand, or with something else, keeps doing so.
//
FTNMessageScanTossModule.prototype.isAreaFixRequest = function (message) {
    if (!areaFix.isInUse(_.get(this, 'moduleConfig.nodes'))) {
        return false;
    }
    if (!areaFix.isRobotName(message.toUserName, this.getAreaFixConfig().names)) {
        return false;
    }
    return !this.hasNetMailAlias(message.toUserName);
};

//
//  The network the node at |address| belongs to, as its answer will be sent
//  (getNetMailRouteInfoFromAddress()): the |network| of its nodes{} entry,
//  else the network of its zone. undefined when neither names one.
//
FTNMessageScanTossModule.prototype.getNetworkNameOfNode = function (address, nodeEntry) {
    const networks = this.getNetworks();
    const named = _.get(nodeEntry, 'network');
    if (named) {
        return canonicalNetworkName(networks, named) || undefined;
    }
    return (
        resolveNetworkNameForZone(
            networks,
            this.getConfiguredDefaultNetwork(),
            address.zone
        ).name || undefined
    );
};

//
//  Carries out a request and answers it. cb() takes no error: whatever goes
//  wrong is about this message alone, is logged here, and the message is
//  dropped either way. It is never put in the message base. (The packet it
//  came in is archived like any other when paths.retain is set, request and
//  password included: that is the operator's copy of what arrived.)
//
//  A request is listened to when
//  - it is not from a robot itself: two boards answering each other's
//    answers would never stop,
//  - it came in the secure inbound (unless areaFix.secureInOnly is off),
//  - the packet it came in is from the node the request says it is from:
//    a request passed on by somebody else is not that node's word,
//  - that node has an entry of its own in nodes{} with an areaFixPassword,
//  - the node is of the network whose address of ours it wrote to,
//  - and the subject carries that password.
//
//  A node that fails any but the last gets no answer: there is nobody known
//  to answer. A wrong password is answered, without the password.
//
//  A request that arrives twice (the same MSGID) is carried out twice.
//  Sending it again takes the node's own session and password, so a node can
//  only repeat what it asked itself, and asking twice changes nothing more.
//
FTNMessageScanTossModule.prototype.handleAreaFixRequest = function (
    packetHeader,
    message,
    inboundType,
    cb
) {
    const self = this;
    const config = self.getAreaFixConfig();
    const { from, to } = self.getAddressesFromNetMailMessage(message);
    const sender = new Address(_.get(packetHeader, 'origAddress') || {});

    const logInfo = {
        from: from ? from.toString() : undefined,
        sender: sender.toString(),
        fromName: truncateForLog(message.fromUserName),
        MSGID: truncateForLog(_.get(message, 'meta.FtnKludge.MSGID')),
    };
    const ignore = reason => {
        Log.warn(
            Object.assign({ reason }, logInfo),
            `AreaFix request ignored: ${reason}`
        );
        return cb();
    };

    if (!from || !from.isValid()) {
        return ignore('it does not say where it is from');
    }
    if (
        ftnUtil.isAreaFixRobotName(message.fromUserName) ||
        areaFix.isRobotName(message.fromUserName, config.names)
    ) {
        return ignore('it is from a robot');
    }
    if (config.secureInOnly && 'secInbound' !== inboundType) {
        return ignore('it did not arrive in a password-protected session');
    }
    if (!areaFix.sameAddress(sender, from)) {
        return ignore('it was not sent by the node it says it is from');
    }
    const nodeEntry = areaFix.exactNodeEntry(self.moduleConfig.nodes, from);
    if (!nodeEntry || !areaFix.isInUse({ [from.toString()]: nodeEntry })) {
        return ignore('that node has no areaFixPassword in an entry of its own');
    }

    //
    //  The network is the one of the address of ours the request was sent
    //  to, and the node must be of that network: a node is offered the areas
    //  of its own network and no other.
    //
    const networkName = self.getNetworkNameByAddress(
        to && to.isValid() ? to : new Address(_.get(packetHeader, 'destAddress') || {})
    );
    if (!networkName) {
        return ignore('it is not addressed to one of our networks');
    }
    if (self.getNetworkNameOfNode(from, nodeEntry) !== networkName) {
        return ignore('that node is not of the network it wrote to');
    }

    //  |then| is what is left to do once the node and the sysop were told
    const finish = (lines, summary, then = cb) => {
        self.queueAreaFixReply(from, message.fromUserName, lines, () => {
            if (!summary) {
                return then();
            }
            return self.notifyOpOfAreaFixRequest(from, summary, then);
        });
    };

    if (!areaFix.passwordMatches(nodeEntry, message.subject)) {
        Log.warn(logInfo, 'AreaFix request refused: wrong password');
        return finish(
            ['Your request was refused: wrong password.'],
            ['A request was refused: wrong password.']
        );
    }

    let result;
    try {
        const { commands, tooMany } = areaFix.parseRequest(message.message, {
            maxLines: config.maxRequestLines,
        });
        result = areaFix.processRequest({
            config: Config(),
            networkName,
            address: from.toString(),
            commands,
            tooMany,
            addedBy: `areafix ${from.toString()}`,
            rescan: {
                max: config.rescanMaxMessages,
                maxPerRequest: config.rescanMaxMessagesPerRequest,
                refusal: self.areaFixRescanRefusal(ftnAreaLinks.canonicalAddress(from)),
            },
        });
    } catch (err) {
        Log.warn(
            Object.assign({ error: err.message }, logInfo),
            'AreaFix request failed'
        );
        return finish(
            ['Your request could not be carried out. The sysop has been told.'],
            [`A request could not be carried out: ${err.message}`]
        );
    }

    Log.info(
        Object.assign(
            {
                network: networkName,
                added: result.added,
                removed: result.removed,
                rescans: result.rescans.map(r => r.tag),
                refused: result.refused,
            },
            logInfo
        ),
        'AreaFix request handled'
    );

    //  the sysop hears of what changed and of what is sent again, not of
    //  every %LIST
    const changed =
        result.added.length + result.removed.length + result.rescans.length > 0;
    return finish(
        result.lines,
        changed
            ? []
                  .concat(result.added.map(tag => `  subscribed to ${tag}`))
                  .concat(result.removed.map(tag => `  unsubscribed from ${tag}`))
                  .concat(
                      result.rescans.map(
                          r => `  asked for the last ${r.count} message(s) of ${r.tag}`
                      )
                  )
            : null,
        //  the answer first: it says what is about to arrive
        () =>
            result.rescans.length > 0
                ? self.sendAreaFixRescan(networkName, from, result.rescans, cb)
                : cb()
    );
};

//
//  Sends the node at |address| the latest messages of the areas in
//  |rescans|, [{ tag, count }], again: what %RESCAN asks for. cb() takes no
//  error: what goes wrong is logged here, and the node can ask again.
//
//  The messages go to that node alone, each with a RESCANNED kludge, in one
//  export of their own: one bundle, whatever the number of areas. They are
//  the ones already in the echo, imported or posted here and exported, and
//  leave as they would have then: an imported one as the relay passes it
//  on, one of ours with its stored MSGID. Left out are
//
//  - a message that came from the node itself,
//  - imported mail above the node's relay watermark, which the relay pass
//    is about to send it anyway -- but not mail that itself arrived with a
//    RESCANNED kludge, which the relay pass never sends,
//  - and a message of ours the node is still owed (ftn_export_pending),
//    which the export scan sends again by itself.
//
//  No watermark moves and nothing is added to what a link is owed
//  (ftn_export_pending), and a rescan that fails is not tried again. What
//  any export writes is written here too: a message sent again is marked
//  exported, and an imported one that had no MSGID is given one, which is
//  stored, as the relay pass does.
//
//  The request counts against the node (areaFixRescanRefusal()) once there
//  is something to send, not before.
//
FTNMessageScanTossModule.prototype.sendAreaFixRescan = function (
    networkName,
    address,
    rescans,
    cb
) {
    const self = this;
    const done = _.once(() => cb());
    const logInfo = { to: address.toString(), network: networkName };

    let destinations;
    let items;
    let areasSent;
    try {
        ({ destinations, items, areasSent } = self.collectAreaFixRescan(
            networkName,
            address,
            rescans
        ));
    } catch (err) {
        Log.warn(
            Object.assign({ error: err.message }, logInfo),
            'AreaFix rescan could not be prepared'
        );
        return done();
    }

    if (0 === items.length) {
        Log.info(logInfo, 'AreaFix rescan: nothing to send again');
        return done();
    }

    //  Only now does the request count against the node: one that asked for
    //  an empty area, or unlinked the area again in the same request, was
    //  sent nothing and may ask again at once.
    self.noteAreaFixRescan(ftnAreaLinks.canonicalAddress(address));

    try {
        return self.exportEchoMailToDestinations(destinations, items, () => {
            const failed = destinations.filter(d => d.error);
            if (failed.length > 0) {
                Log.warn(
                    Object.assign(
                        { error: failed[0].error.message, areas: areasSent },
                        logInfo
                    ),
                    'AreaFix rescan incomplete; it is not tried again'
                );
            } else {
                Log.info(
                    Object.assign({ areas: areasSent, messages: items.length }, logInfo),
                    'AreaFix rescan sent'
                );
            }
            return done();
        });
    } catch (err) {
        Log.warn(Object.assign({ error: err.message }, logInfo), 'AreaFix rescan failed');
        return done();
    }
};

//
//  What a rescan sends: { destinations, items, areasSent } for
//  exportEchoMailToDestinations(). Two destinations at most, both the node:
//  one that sends a message as relayed, for imported mail, and one that
//  sends it as ours. Throws when the database cannot be read.
//
FTNMessageScanTossModule.prototype.collectAreaFixRescan = function (
    networkName,
    address,
    rescans
) {
    const self = this;
    const config = Config();
    const { Imported, Exported } = Message.StateFlags0;
    const defaultZone = self.getDefaultZone(networkName);

    const byRelay = new Map(); //  relay? -> destination
    const destinationFor = (uplink, relay) => {
        if (!byRelay.has(relay)) {
            const dest = self.createEchoMailDestination(
                uplink,
                networkName,
                { areaTag: '(rescan)', network: networkName },
                { relay }
            );
            dest.exportOpts.rescan = true;
            byRelay.set(relay, dest);
        }
        return byRelay.get(relay);
    };

    const items = [];
    const areasSent = [];

    rescans.forEach(({ tag, count }) => {
        ftnAreaLinks
            .localEchoAreasFor(networkName, tag, config)
            .forEach(([localAreaTag, areaConfig]) => {
                //  the node as the area's links spell it: it is the string
                //  its watermark and what it is owed are recorded under
                const uplink = ftnAreaLinks.echoLinksOf(areaConfig).find(link => {
                    const linkAddress = Address.fromString(link);
                    return (
                        linkAddress && linkAddress.isEquivalent(address, { defaultZone })
                    );
                });
                if (!uplink || !(count > 0)) {
                    return;
                }

                const rows = msgDb
                    .prepare(
                        `SELECT m.message_id, m.message_uuid,
                            EXISTS (
                                SELECT 1 FROM message_meta
                                WHERE message_id = m.message_id
                                  AND meta_category = 'System'
                                  AND meta_name = 'state_flags0'
                                  AND (CAST(meta_value AS INTEGER) & ${Imported}) = ${Imported}
                            ) AS imported,
                            EXISTS (
                                SELECT 1 FROM message_meta
                                WHERE message_id = m.message_id
                                  AND meta_category = 'FtnKludge'
                                  AND meta_name = 'RESCANNED'
                            ) AS rescanned
                        FROM message m
                        WHERE m.area_tag = ?
                          AND EXISTS (
                            SELECT 1 FROM message_meta
                            WHERE message_id = m.message_id
                              AND meta_category = 'System'
                              AND meta_name = 'state_flags0'
                              AND (CAST(meta_value AS INTEGER) & ${Imported | Exported}) <> 0
                          )
                          AND NOT EXISTS (
                            SELECT 1 FROM message_meta
                            WHERE message_id = m.message_id
                              AND meta_category = 'System'
                              AND meta_name = ?
                              AND meta_value = ?
                          )
                        ORDER BY m.message_id DESC
                        LIMIT ?;`
                    )
                    .all(
                        localAreaTag,
                        Message.SystemMetaNames.FtnExportPending,
                        uplink,
                        count
                    )
                    .reverse();
                if (0 === rows.length) {
                    return;
                }

                const watermark = msgDb
                    .prepare(
                        `SELECT message_id FROM message_area_last_scan
                        WHERE scan_toss = ? AND area_tag = ?;`
                    )
                    .get(relayScanToss(uplink), localAreaTag);
                const metaById = self.getRelayDecisionMeta(
                    rows.filter(r => r.imported).map(r => r.message_id)
                );

                let sent = 0;
                rows.forEach(row => {
                    if (row.imported) {
                        //
                        //  Above the watermark the relay pass has it to
                        //  send -- unless it arrived with a RESCANNED
                        //  kludge: the relay pass leaves those out and does
                        //  not move the watermark past them either, so
                        //  skipping them here would keep them from the node
                        //  until ordinary mail arrives.
                        //
                        if (
                            watermark &&
                            row.message_id > watermark.message_id &&
                            !row.rescanned
                        ) {
                            return;
                        }
                        const origin = (metaById.get(row.message_id) || {}).origin;
                        if (origin && self.isSameFtnSystem(address, origin)) {
                            return; //  the node's own
                        }
                    }
                    items.push({
                        uuid: row.message_uuid,
                        destinations: [destinationFor(uplink, !!row.imported)],
                    });
                    sent += 1;
                });
                if (sent > 0) {
                    areasSent.push(areaConfig.tag);
                }
            });
    });

    return { destinations: Array.from(byRelay.values()), items, areasSent };
};

//
//  The answer to a request: a NetMail from the robot to the requester, sent
//  straight to its node and not through netMail.routes, where a catch-all
//  route would hand the area list to the hub. It leaves with the normal
//  NetMail export, from the address of ours in the requester's network.
//
FTNMessageScanTossModule.prototype.queueAreaFixReply = function (
    address,
    toUserName,
    lines,
    cb
) {
    const { persistMessage } = require('../message_area.js');
    const parts = areaFix.splitReply(lines);

    async.eachSeries(
        parts,
        (text, nextPart) => {
            const message = new Message({
                toUserName: String(toUserName || 'SysOp').slice(0, 35),
                fromUserName: 'AreaFix',
                subject: 'Your AreaFix request',
                message: `${text}\r\n`,
                areaTag: Message.WellKnownAreaTags.Private,
                meta: {
                    System: {
                        [Message.SystemMetaNames.RemoteToUser]: address.toString(),
                        [Message.SystemMetaNames.ExternalFlavor]:
                            Message.AddressFlavor.FTN,
                        [Message.SystemMetaNames.FtnNetMailDirect]: '1',
                    },
                },
            });
            message.setLocalFromUserId(User.RootUserID);
            //  not the UUID made from area, time, subject and text: two
            //  nodes given the same answer in the same second would be one
            message.messageUuid = randomUUID();

            //  persistMessage(), which tells the message networks: an
            //  "@immediate" export sends it now
            persistMessage(message, err => {
                if (err) {
                    Log.warn(
                        { to: address.toString(), error: err.message },
                        'Failed to queue an AreaFix reply'
                    );
                }
                return nextPart(null);
            });
        },
        () => cb()
    );
};

//  What a request changed, or that one was refused, for the sysop to read
FTNMessageScanTossModule.prototype.notifyOpOfAreaFixRequest = function (
    address,
    summary,
    cb
) {
    const message = new Message({
        toUserName: StatLog.getSystemStat(SysProps.SysOpUsername) || 'SysOp',
        fromUserName: 'ENiGMA½',
        subject: `AreaFix request from ${address.toString()}`,
        message: [`The node at ${address.toString()} sent an AreaFix request:`, '']
            .concat(summary)
            .concat(['', 'See "oputil mb subs list" for the subscriptions.'])
            .join('\r\n'),
        areaTag: Message.WellKnownAreaTags.Private,
    });
    message.setLocalToUserId(User.RootUserID);
    message.messageUuid = randomUUID(); //  as for the answer

    message.persist(err => {
        if (err) {
            Log.warn(
                { error: err.message },
                'Failed to notify the operator of an AreaFix request'
            );
        }
        return cb();
    });
};

//  ── The PING robot (FTS-5001 5.10, #1469) ──────────────────────────────────
//
//  core/ftn_ping.js has what a PING is and what the answers say; what is
//  here is what needs the tosser: finding one in a packet, deciding whether
//  its author is answered, and sending the answer.
//
//  Off unless scannerTossers.ftn_bso.ping.networks names the network.
//
//  Nothing is stored: not the PING, and not the answer, which is written to
//  the outbound as a packet of its own and has no row in the message base.
//

FTNMessageScanTossModule.prototype.getPingConfig = function () {
    return ftnPing.readConfig(_.get(this, 'moduleConfig.ping'));
};

//  One limiter for PING and TRACE answers together, for as long as the
//  process runs: a restart forgets who was answered
FTNMessageScanTossModule.prototype.getPingLimiter = function () {
    if (!this._pingLimiter) {
        this._pingLimiter = new ftnPing.AnswerLimiter();
    }
    return this._pingLimiter;
};

//
//  Is |message|, a NetMail for this system, one for the robot?
//
//  Where the robot is on for the network of the address of ours it was
//  written to. And, as for AreaFix, not when netMail.aliases gives the name
//  to a user.
//
FTNMessageScanTossModule.prototype.isPingRequest = function (packetHeader, message) {
    if (!ftnPing.isPingName(message.toUserName)) {
        return false;
    }
    const { to } = this.getAddressesFromNetMailMessage(message);
    const networkName = this.getNetworkNameByAddress(
        to && to.isValid() ? to : new Address(_.get(packetHeader, 'destAddress') || {})
    );
    if (!ftnPing.isEnabledFor(_.get(this, 'moduleConfig.ping'), networkName)) {
        return false;
    }
    return !this.hasNetMailAlias(String(message.toUserName).trim());
};

//
//  Is |message|, a NetMail just passed on (|passedOn| is what
//  routeTransitNetMail() gave), a PING whose author is to be told? Where the
//  robot is on for the network it left in.
//
FTNMessageScanTossModule.prototype.isPingInTransit = function (message, passedOn) {
    return (
        ftnPing.isPingName(message.toUserName) &&
        ftnPing.isEnabledFor(
            _.get(this, 'moduleConfig.ping'),
            _.get(passedOn, 'networkName')
        )
    );
};

//
//  Why the author of |message| gets no answer, or undefined when they do.
//  These keep two robots from answering each other, and the board from
//  writing to itself:
//
//  - the message does not say where it is from, says it is from us, or
//    names an address no node can have;
//  - its author's name is PING, or the name of an AreaFix robot;
//  - it has been through this system before (our Via line is on it).
//
//  The limits are asked last, by the caller, and only an answer that has
//  been sent counts against them.
//
FTNMessageScanTossModule.prototype.pingNotAnsweredReason = function (message, from) {
    if (!from || !from.isValid()) {
        return 'it does not say where it is from';
    }
    if (!ftnPing.isAnswerableAddress(from)) {
        return 'where it says it is from is not an address';
    }
    const same = (a, b) =>
        a.zone === b.zone &&
        a.net === b.net &&
        a.node === b.node &&
        (Number(a.point) || 0) === (Number(b.point) || 0);
    const localAddresses = this.getLocalAddresses();
    if (localAddresses.some(la => same(la, from))) {
        return 'it says it is from this system';
    }
    if (ftnPing.isPingName(message.fromUserName)) {
        return 'its author is called PING';
    }
    if (
        ftnUtil.isAreaFixRobotName(message.fromUserName) ||
        areaFix.isRobotName(message.fromUserName, this.getAreaFixConfig().names)
    ) {
        return 'it is from a robot';
    }
    const via = _.get(message, 'meta.FtnKludge.Via');
    const viaLines = Array.isArray(via) ? via : via ? [via] : [];
    const beenHere = viaLines.some(line => {
        const addr = Address.fromString(String(line).trim().split(/\s+/)[0]);
        return addr && localAddresses.some(la => same(la, addr));
    });
    if (beenHere) {
        return 'it has already been through this system';
    }
    return undefined;
};

//
//  A PING for this system: answered to its author, or dropped. cb() takes no
//  error: whatever goes wrong is about this message alone and is logged here.
//
FTNMessageScanTossModule.prototype.handlePingRequest = function (
    packetHeader,
    message,
    cb
) {
    const self = this;
    const { from, to } = self.getAddressesFromNetMailMessage(message);
    //  as isPingRequest() found it: the robot is on for this one
    const networkName = self.getNetworkNameByAddress(
        to && to.isValid() ? to : new Address(_.get(packetHeader, 'destAddress') || {})
    );
    const logInfo = {
        from: from ? from.toString() : undefined,
        sender: new Address(_.get(packetHeader, 'origAddress') || {}).toString(),
        fromName: truncateForLog(message.fromUserName),
        MSGID: truncateForLog(_.get(message, 'meta.FtnKludge.MSGID')),
    };

    return self.sendPingAnswer(
        {
            message,
            from,
            logInfo,
            networkName,
            what: 'PING',
            subjectPrefix: 'Pong',
            lines: localAddress =>
                ftnPing.pingReplyLines(
                    Object.assign(self.pingAnswerInfo(message), {
                        localAddress: (to && to.isValid() ? to : localAddress).toString(),
                    })
                ),
        },
        () => cb()
    );
};

//
//  The author of a PING that was just passed on towards |dest| is told it
//  passed. cb(told), no error: the message itself has gone on already.
//
FTNMessageScanTossModule.prototype.sendTraceNotice = function (
    message,
    dest,
    passedOn,
    cb
) {
    const self = this;
    const { from } = self.getAddressesFromNetMailMessage(message);
    const logInfo = {
        from: from ? from.toString() : undefined,
        dest: dest.toString(),
        route: passedOn.routeAddress.toString(),
        fromName: truncateForLog(message.fromUserName),
        MSGID: truncateForLog(_.get(message, 'meta.FtnKludge.MSGID')),
    };

    return self.sendPingAnswer(
        {
            message,
            from,
            logInfo,
            networkName: passedOn.networkName,
            what: 'PING in transit',
            subjectPrefix: 'Trace',
            lines: localAddress =>
                ftnPing.traceReplyLines(
                    Object.assign(self.pingAnswerInfo(message), {
                        localAddress: localAddress.toString(),
                        destAddress: dest.toString(),
                        routeAddress: passedOn.routeAddress.toString(),
                    })
                ),
        },
        cb
    );
};

//  What both answers say about the message they are for
FTNMessageScanTossModule.prototype.pingAnswerInfo = function (message) {
    return {
        boardName: _.get(Config(), 'general.boardName'),
        received: moment().format('YYYY-MM-DD HH:mm:ss ZZ'),
        dateField: _.isString(message.ftnUnparsedDateTime)
            ? message.ftnUnparsedDateTime
            : moment.isMoment(message.modTimestamp)
              ? message.modTimestamp.format('YYYY-MM-DD HH:mm:ss')
              : '',
        msgId: _.get(message, 'meta.FtnKludge.MSGID'),
        subject: ftnPing.subjectAsWritten(
            message.subject,
            _.get(message, 'meta.FtnKludge.CHRS')
        ),
        via: _.get(message, 'meta.FtnKludge.Via'),
    };
};

//
//  Send the author of a PING (|what.from|) a NetMail of |what.lines|, from
//  the address of ours in the network it leaves in. It goes where a NetMail
//  in transit for that address would: to the node's own entry when it is a
//  point of ours or a downlink (routeNetMail), its boss node for a downlink's
//  point, and through netMail.routes otherwise. Straight to the outbound:
//  the answer is a packet of its own, with no row in the message base.
//
//  The answer leaves in the network the PING came in on (|what.networkName|),
//  or not at all: where a message says it is from is not a way to have the
//  board write in a network the robot is off for.
//
//  cb(sent): true when the answer is in the outbound. Never an error, and
//  nothing thrown: whatever goes wrong with an answer is logged, and the
//  packet goes on.
//
FTNMessageScanTossModule.prototype.sendPingAnswer = function (what, cb) {
    //  cb() is called once, and outside the try: what the caller does next
    //  is not this function's to catch
    let inTry = true;
    let called = false;
    let result;
    const finish = sent => {
        if (called) {
            return;
        }
        called = true;
        if (inTry) {
            result = sent;
            return;
        }
        return cb(sent);
    };

    try {
        this.writePingAnswer(what, finish);
    } catch (err) {
        Log.warn(
            Object.assign({ error: err.message }, what.logInfo),
            `Failed to send the answer to a ${what.what}`
        );
        finish(false);
    }

    inTry = false;
    if (called) {
        return cb(result);
    }
};

FTNMessageScanTossModule.prototype.writePingAnswer = function (what, cb) {
    const self = this;
    const { message: request, from, logInfo } = what;
    const config = self.getPingConfig();

    //
    //  sendPingAnswer()'s try sees only what runs before the first async
    //  step. What runs after one is guarded here: a throw is an answer that
    //  failed, logged, and the import goes on. A throw from what cb() set
    //  going (the import's next step) is not the answer's, and is left alone.
    //
    let answered = false;
    const answer = sent => {
        answered = true;
        return cb(sent);
    };
    const failed = err => {
        if (answered) {
            throw err;
        }
        Log.warn(
            Object.assign({ error: err.message }, logInfo),
            `Failed to send the answer to a ${what.what}`
        );
        return answer(false);
    };
    //  |step| for async: a throw before it calls back is its error
    const guarded =
        step =>
        (...args) => {
            const callback = args.pop();
            let calledBack = false;
            try {
                return step(...args, (...results) => {
                    calledBack = true;
                    return callback(...results);
                });
            } catch (err) {
                if (calledBack) {
                    throw err;
                }
                return callback(err);
            }
        };

    const notAnswered = (reason, level = 'info') => {
        Log[level](
            Object.assign({ reason }, logInfo),
            `${what.what} not answered: ${reason}`
        );
        return answer(false);
    };

    const reason = self.pingNotAnsweredReason(request, from);
    if (reason) {
        return notAnswered(reason);
    }

    const direct = !!self.getRouteNetMailMode(self.getNodeConfigByAddress(from));
    const ourNode = self
        .getLocalAddresses()
        .some(
            la => la.zone === from.zone && la.net === from.net && la.node === from.node
        );
    const handTo =
        direct && (Number(from.point) || 0) > 0 && !ourNode
            ? new Address({
                  zone: from.zone,
                  net: from.net,
                  node: from.node,
                  domain: from.domain,
              })
            : from;

    const answerWith = (err, exportOpts) => {
        if (err) {
            return notAnswered(err.message, 'warn');
        }
        //  the message is for the author, whichever node it is handed to
        exportOpts.destAddress = from;

        //  the network the answer would leave in comes from the address the
        //  message claims: it has to be the one the PING came in on (or,
        //  in transit, left in), for which the robot is on
        if (
            exportOpts.networkName !== what.networkName ||
            !ftnPing.isEnabledFor(
                _.get(self, 'moduleConfig.ping'),
                exportOpts.networkName
            )
        ) {
            return notAnswered(
                `the answer would leave in network "${exportOpts.networkName}", not in "${what.networkName}"`,
                'warn'
            );
        }

        //
        //  Asked here, charged once the answer is queued: nothing may answer
        //  in between. That holds because imports run one at a time (the
        //  eachSeries of importPacketEntries(), and tryImportNow() starting
        //  none while one runs); answers written alongside an import would
        //  each be let through, and go over the limits.
        //
        const limiter = self.getPingLimiter();
        const limiterKey = ftnPing.limiterKeyOf(from);
        const refusal = limiter.refusal(
            limiterKey,
            config.minIntervalSeconds,
            config.maxAnswers
        );
        if (refusal) {
            return notAnswered(refusal, 'warn');
        }

        const localAddress = new Address(exportOpts.network.localAddress);
        const msgId = ftnPing.oneLine(_.get(request, 'meta.FtnKludge.MSGID'), 80);

        const pong = new Message({
            toUserName: ftnPing.oneLine(request.fromUserName, 35) || 'SysOp',
            fromUserName: ftnPing.answerFromName(
                _.get(self, 'moduleConfig.ping'),
                StatLog.getSystemStat(SysProps.SysOpUsername)
            ),
            subject: ftnPing.replySubject(
                what.subjectPrefix,
                ftnPing.subjectAsWritten(
                    request.subject,
                    _.get(request, 'meta.FtnKludge.CHRS')
                )
            ),
            message: `${what.lines(localAddress).join('\r\n')}\r\n`,
            areaTag: Message.WellKnownAreaTags.Private,
            meta: {
                System: {
                    [Message.SystemMetaNames.RemoteToUser]: from.toString(),
                    [Message.SystemMetaNames.ExternalFlavor]: Message.AddressFlavor.FTN,
                },
                //  no row in the message base, so no message ID to make a
                //  MSGID from
                FtnKludge: Object.assign(
                    {
                        MSGID: `${localAddress.toString('5D')} ${randomInt(0x100000000)
                            .toString(16)
                            .padStart(8, '0')}`,
                    },
                    msgId ? { REPLY: msgId } : {}
                ),
            },
        });

        self.prepareMessage(pong, exportOpts);

        const answerSent = err => {
            if (err) {
                Log.warn(
                    Object.assign({ error: err.message }, logInfo),
                    `Failed to send the answer to a ${what.what}`
                );
                //  not counted against anybody, and nothing of it left
                //  behind: the packet it was written to, when it got
                //  that far, is still in the temp area (queueNetMailPacket()
                //  removes one it moved but could not queue)
                if (!exportOpts.pktFileName) {
                    return answer(false);
                }
                return fs.unlink(exportOpts.pktFileName, () => answer(false));
            }
            limiter.charge(limiterKey, config.minIntervalSeconds);
            Log.info(
                Object.assign(
                    {
                        route: exportOpts.routeAddress.toString(),
                        network: exportOpts.networkName,
                    },
                    logInfo
                ),
                `${what.what} answered`
            );
            return answer(true);
        };

        async.waterfall(
            [
                callback => fse.mkdirs(exportOpts.outgoingDir, err => callback(err)),
                callback => fse.mkdirs(self.exportTempDir, err => callback(err)),
                callback =>
                    new ftnMailPacket.Packet().getMessageEntryBuffer(
                        pong,
                        exportOpts,
                        callback
                    ),
                (packed, callback) =>
                    self.writeTransitNetMailPacket(packed, exportOpts, callback),
                callback => self.queueNetMailPacket(exportOpts, callback),
            ].map(guarded),
            err => {
                try {
                    return answerSent(err);
                } catch (thrown) {
                    return failed(thrown);
                }
            }
        );
    };

    self.getNetMailExportOptions(handTo, { direct }, (err, exportOpts) => {
        try {
            return answerWith(err, exportOpts);
        } catch (thrown) {
            return failed(thrown);
        }
    });
};

FTNMessageScanTossModule.prototype.performImport = function (cb) {
    //
    //  An import pass tosses packets and bundles -- which need message areas --
    //  *and* processes TIC file announcements, which do not: those need only
    //  nodes{} and ticAreas{}.
    //
    //  Gating the whole pass on hasValidConfiguration() meant a system carrying
    //  file echoes and no EchoMail could never import a TIC at all. It logged
    //  "EchoMail export disabled" at startup, which is true and sounds harmless,
    //  and then silently did nothing with every file its uplink sent. Found by
    //  running two live instances; every unit test drives the TIC path directly
    //  and so never went through this gate.
    //
    if (!this.hasValidConfiguration() && !this.hasTicConfiguration()) {
        return cb(Errors.MissingConfig('Invalid or missing configuration'));
    }

    const self = this;

    //  Watched, not guarded, as the export is: a toss given up on early would
    //  still be running when the next one started (#1102).
    watchedCall(
        self.importWatchdogMs,
        'FTN import',
        done => {
            //
            //  Pass 1: create areas for unknown FTN tags so pass 2 can import
            //  their mail instead of skipping it.  A failure here is never
            //  allowed to stop the import; the worst case is the messages are
            //  skipped exactly as they were before.
            //
            self.maybeAutoCreateAreas(() => {
                //
                //  ...and pick up any new info pack, so areas created above
                //  get their real names in the same cycle.  This queries the
                //  file area rather than reacting to a TIC arrival, so a pack
                //  that landed before the feature was enabled still counts and
                //  a missed trigger is picked up next pass.  An unchanged pack
                //  costs one file-area query.
                //
                areaInfoPack.ingestInfoPacks(() => {
                    //
                    //  One inbound after the other: a packet is judged by
                    //  the inbound it came through, and one out of the
                    //  unsecured inbound must not be tossed as if it had
                    //  come through the secure one.
                    //
                    async.eachSeries(
                        ['inbound', 'secInbound'],
                        (inboundType, nextDir) => {
                            const importDir = self.moduleConfig.paths[inboundType];
                            self.importFromDirectory(inboundType, importDir, err => {
                                if (err) {
                                    Log.trace(
                                        { importDir, error: err.message },
                                        'Cannot perform FTN import for directory'
                                    );
                                }

                                return nextDir(null);
                            });
                        },
                        //
                        //  Transit payloads no downlink still owes (#753).
                        //  At the end of the pass rather than after each
                        //  forward: the answer only changes when a downlink
                        //  *collects* something, and a file just queued is by
                        //  definition still referenced.
                        //
                        () => self.sweepTransitFiles(done)
                    );
                });
            });
        },
        cb
    );
};

FTNMessageScanTossModule.prototype.performExport = function (cb) {
    //
    //  We're only concerned with areas related to FTN. For each area, loop though
    //  and let's find out what messages need exported.
    //
    if (!this.hasValidConfiguration()) {
        return cb(Errors.MissingConfig('Invalid or missing configuration'));
    }

    const self = this;
    const outboundDir = self.moduleConfig.paths.outbound;

    //
    //  Watched, not guarded: nothing in an export can be interrupted, so it
    //  is not abandoned when it runs long. Its callback, and so the export
    //  block and the .bsy flag, wait for the work to end (#1079).
    //
    withFtnBsyFlag(
        outboundDir,
        done => {
            watchedCall(
                self.exportWatchdogMs,
                'FTN export',
                innerDone => {
                    async.eachSeries(
                        //  EchoMailRelay runs after EchoMail: both can target
                        //  the same node, and the export scan's packets should
                        //  get the earlier bundle names.
                        ['EchoMail', 'EchoMailRelay', 'NetMail'],
                        (type, nextType) => {
                            self[`perform${type}Export`](err => {
                                if (err) {
                                    Log.warn(
                                        { type, error: err.message },
                                        'Error(s) during export'
                                    );
                                }
                                return nextType(null); //  try next, always
                            });
                        },
                        () => {
                            return innerDone(null);
                        }
                    );
                },
                done
            );
        },
        cb
    );
};

FTNMessageScanTossModule.prototype.record = function (message) {
    //
    //  This module works off schedules, but we do support @immediate for export
    //
    if (true !== this.exportImmediate || !this.hasValidConfiguration()) {
        return;
    }

    //  no NetMail subject: a request to a robot (AreaFix, a configured
    //  rescanTo, ...) carries its password there, whatever the robot is called
    const info = {
        uuid: message.messageUuid,
        subject: this.isNetMailMessage(message) ? undefined : message.subject,
    };

    function exportLog(err) {
        if (err) {
            Log.warn(info, 'Failed exporting message');
        } else {
            Log.info(info, 'Message exported');
        }
    }

    if (this.isNetMailMessage(message)) {
        Object.assign(info, { type: 'NetMail' });

        if (this.exportingStart()) {
            this.exportNetMailMessagesToUplinks([message.messageUuid], err => {
                this.exportingEnd(() => exportLog(err));
            });
        }
    } else if (message.areaTag) {
        Object.assign(info, { type: 'EchoMail' });

        //  hasValidConfiguration() passes when EITHER nodes or areas is
        //  configured, so we can land here with messageNetworks.ftn[.areas]
        //  missing entirely. Use a safe lookup; isAreaConfigValid(undefined)
        //  already short-circuits to false below.
        const areaConfig = _.get(Config(), [
            'messageNetworks',
            'ftn',
            'areas',
            message.areaTag,
        ]);
        if (!this.isAreaConfigValid(areaConfig)) {
            return;
        }
        //  left to the export scan, which finds the message unexported
        const links = this.echoLinksForScan(message.areaTag, areaConfig);
        if (!links) {
            return;
        }

        if (this.exportingStart()) {
            this.exportEchoMailMessagesToUplinks(
                [message.messageUuid],
                areaConfig,
                links,
                err => {
                    this.exportingEnd(() => exportLog(err));
                }
            );
        }
    }
};

//  ── Carbon copy of NetMail (#1483) ─────────────────────────────────────────
//
//  core/ftn_carbon_copy.js has the rules and the re-addressing; what is here
//  is what needs the tosser: where a copy goes, and writing it out.
//
//  Off unless messageNetworks.ftn.netMail.carbonCopy has a rule.
//
//  The copy is the message as it arrived, re-addressed, with our Via line:
//  it leaves the way NetMail in transit does (#1464), as a packet of its own
//  in the outbound, and has no row in the message base.
//

//
//  Where a copy for |address| is handed over, so that somebody collects it:
//
//  * a point of ours at the nodes{} entry that names it, which it must
//    have: a wildcard entry does not say the point exists, and a route that
//    covers its address would take the copy to the uplink, and back
//  * the point of another node at its boss node: nobody polls us for a
//    point's flow file but our own points. The boss is reached at its own
//    entry when that has routeNetMail, as for NetMail in transit, and where
//    netMail.routes says otherwise
//  * any other node at its own entry when that has routeNetMail, and where
//    netMail.routes says otherwise
//
//  Returns { handTo, direct } or { error }.
//
FTNMessageScanTossModule.prototype.getCarbonCopyDelivery = function (address) {
    const isPoint = (Number(address.point) || 0) > 0;
    const ourNode = this.getLocalAddresses().some(
        la =>
            la.zone === address.zone && la.net === address.net && la.node === address.node
    );

    if (ourNode && isPoint) {
        //  the entry the copy is exported with is the one that matches
        //  |address| best, as getNodeConfigByAddress() finds it, and that
        //  must be the one naming the point: a wildcard found instead (an
        //  entry written with a domain |address| does not have is not found)
        //  would lend the point its packetPassword
        const nodes = _.get(this, 'moduleConfig.nodes') || {};
        const names = key => {
            const entry = /[*?]/.test(key) ? undefined : Address.fromString(key);
            return !!entry && carbonCopy.sameAddress(entry, address);
        };
        const best = Address.findBestPatternMatch(nodes, address);
        if (best && names(best.pattern)) {
            return { handTo: address, direct: true };
        }
        const namingKey = Object.keys(nodes).find(names);
        return {
            error: namingKey
                ? `the "nodes" entry that names the point is not the one that matches "${address.toString()}" best: write "copyTo" as "${namingKey}", as that entry is written`
                : 'a point of this system needs a "nodes" entry that names it',
        };
    }

    const handTo = isPoint
        ? new Address({
              zone: address.zone,
              net: address.net,
              node: address.node,
              domain: address.domain,
          })
        : address;
    return {
        handTo,
        direct: !!this.getRouteNetMailMode(this.getNodeConfigByAddress(handTo)),
    };
};

//
//  The carbon copy rules that can be used, each with where its copies go:
//  cb([ { to, network, copyTo, skipFrom, exportOpts } ]), |network| being
//  the one the copy leaves in.
//
//  A rule is refused, with a warning said once, when it cannot be read, when
//  |copyTo| is an address of this system or one NetMail cannot be sent to
//  so that somebody collects it (getCarbonCopyDelivery()), or when the copy
//  would leave in another network than the rule names.
//
FTNMessageScanTossModule.prototype.getCarbonCopyRules = function (cb) {
    const self = this;
    const config = _.get(Config(), 'messageNetworks.ftn.netMail.carbonCopy');
    const { rules, problems } = carbonCopy.readRules(config);

    const refused = (index, reason, copyTo) => {
        self._carbonCopyWarned = self._carbonCopyWarned || new Set();
        const key = `${index}|${reason}`;
        if (self._carbonCopyWarned.has(key)) {
            return;
        }
        self._carbonCopyWarned.add(key);
        Log.warn(
            { rule: index + 1, copyTo: copyTo ? copyTo.toString() : undefined, reason },
            index < 0
                ? `netMail.carbonCopy is not used: ${reason}`
                : `netMail.carbonCopy rule ${index + 1} is not used: ${reason}`
        );
    };

    problems.forEach(problem => refused(problem.index, problem.reason));

    const localAddresses = self.getLocalAddresses();
    const usable = [];

    async.eachSeries(
        rules,
        (rule, nextRule) => {
            if (localAddresses.some(la => carbonCopy.sameAddress(la, rule.copyTo))) {
                refused(rule.index, '"copyTo" is an address of this system', rule.copyTo);
                return nextRule(null);
            }

            let named;
            if (rule.network) {
                named = canonicalNetworkName(self.getNetworks(), rule.network);
                if (!named) {
                    refused(
                        rule.index,
                        `network "${rule.network}" is not configured`,
                        rule.copyTo
                    );
                    return nextRule(null);
                }
            }

            const { handTo, direct, error } = self.getCarbonCopyDelivery(rule.copyTo);
            if (error) {
                refused(
                    rule.index,
                    `NetMail cannot be sent to "copyTo": ${error}`,
                    rule.copyTo
                );
                return nextRule(null);
            }
            self.getNetMailExportOptions(handTo, { direct }, (err, exportOpts) => {
                if (err) {
                    refused(
                        rule.index,
                        `NetMail cannot be sent to "copyTo": ${err.message}`,
                        rule.copyTo
                    );
                    return nextRule(null);
                }

                if (named && named !== exportOpts.networkName) {
                    refused(
                        rule.index,
                        `NetMail for "copyTo" leaves in network "${exportOpts.networkName}", not "${named}"`,
                        rule.copyTo
                    );
                    return nextRule(null);
                }

                //  the message is for |copyTo|, whichever node it is handed to
                exportOpts.destAddress = rule.copyTo;

                usable.push(
                    Object.assign({}, rule, {
                        network: exportOpts.networkName,
                        exportOpts,
                    })
                );
                return nextRule(null);
            });
        },
        () => cb(usable)
    );
};

//
//  Said at startup and when the configuration changes: the rules in use,
//  what is wrong with the others (from getCarbonCopyRules()), and the rules
//  whose |to| is not the user name of anybody: such a rule is kept, and
//  copies nothing until there is a user of that name.
//
FTNMessageScanTossModule.prototype.logCarbonCopyDiagnostics = function () {
    if (_.isNil(_.get(Config(), 'messageNetworks.ftn.netMail.carbonCopy'))) {
        return;
    }

    try {
        this.getCarbonCopyRules(rules => {
            if (0 === rules.length) {
                return;
            }

            Log.info(
                {
                    rules: rules.map(
                        rule =>
                            `${rule.to} (${rule.network}) -> ${rule.copyTo.toString()}`
                    ),
                },
                `NetMail carbon copy: ${rules.length} rule(s) in use`
            );

            //  by |to| as written: the user database folds the case of
            //  ASCII letters only, so "émile" would not find "Émile"
            _.uniqBy(rules, rule => rule.toName).forEach(rule => {
                User.getUserIdAndName(rule.toName, err => {
                    //  only when told nobody has the name: a lookup that
                    //  failed says nothing about the rule
                    if (err && ErrorCodes.DoesNotExist === err.code) {
                        Log.warn(
                            { rule: rule.index + 1, to: rule.toName },
                            `netMail.carbonCopy rule ${rule.index + 1}: "to" is not the user name of anybody, so nothing is copied for it`
                        );
                    }
                });
            });
        });
    } catch (err) {
        Log.warn({ error: err.message }, 'NetMail carbon copy rules could not be read');
    }
};

//
//  The network of the address of ours |message|, a NetMail delivered here,
//  was written to. One of our points without routeNetMail is delivered here
//  too, so the point is compared first and then left aside.
//
FTNMessageScanTossModule.prototype.getNetworkNameOfDeliveredNetMail = function (
    packetHeader,
    message
) {
    const { to } = this.getAddressesFromNetMailMessage(message);
    const dest =
        to && to.isValid() ? to : new Address(_.get(packetHeader, 'destAddress') || {});

    const networks = this.getNetworks();
    const sameNode = la =>
        la && la.zone === dest.zone && la.net === dest.net && la.node === dest.node;
    const localOf = name => Address.fromString(String(networks[name].localAddress));
    const names = Object.keys(networks);

    return (
        names.find(name => carbonCopy.sameAddress(localOf(name), dest)) ||
        names.find(name => sameNode(localOf(name)))
    );
};

//
//  Send the copies the rules ask for of |message|, a NetMail that has just
//  been delivered to a local user. cb(sent): how many were written.
//
//  Never an error: the message is delivered already, and a copy that cannot
//  be made is a warning in the log and nothing more.
//
FTNMessageScanTossModule.prototype.sendNetMailCarbonCopies = function (
    packetHeader,
    message,
    cb
) {
    const self = this;
    const config = _.get(Config(), 'messageNetworks.ftn.netMail.carbonCopy');
    if (_.isNil(config) || (Array.isArray(config) && 0 === config.length)) {
        return cb(0);
    }

    let sent = 0;

    //
    //  cb() is called once, and never from inside a try: what the import
    //  does next is not ours to catch. A step that ends before its try does
    //  leaves the call to the code after it.
    //
    let called = false;
    let tries = 0;
    let wanted = false;
    const done = () => {
        if (called) {
            return;
        }
        if (tries > 0) {
            wanted = true;
            return;
        }
        called = true;
        return cb(sent);
    };
    const guarded = fn => {
        tries += 1;
        try {
            fn();
        } catch (err) {
            Log.warn(
                {
                    error: err.message,
                    MSGID: truncateForLog(_.get(message, 'meta.FtnKludge.MSGID')),
                },
                'NetMail carbon copy not sent'
            );
            wanted = true;
        }
        tries -= 1;
        if (0 === tries && wanted) {
            wanted = false;
            return done();
        }
    };

    guarded(() => {
        self.getCarbonCopyRules(rules => {
            if (0 === rules.length) {
                return done();
            }

            const localToUserId = _.get(message, [
                'meta',
                'System',
                Message.SystemMetaNames.LocalToUserID,
            ]);

            User.getUserName(localToUserId, (err, toUserName) =>
                guarded(() => {
                    if (err) {
                        throw err;
                    }

                    const networkName = self.getNetworkNameOfDeliveredNetMail(
                        packetHeader,
                        message
                    );

                    //  each rule has the network its copy leaves in by now,
                    //  and is for the mail that came in on it. One copy for
                    //  each address, however it is written and whatever
                    //  number of rules lead to it
                    const matching = _.uniqBy(
                        rules.filter(rule =>
                            carbonCopy.ruleMatches(rule, { toUserName, networkName })
                        ),
                        rule => carbonCopy.addressKey(rule.copyTo)
                    );

                    const { from } = self.getAddressesFromNetMailMessage(message);
                    const info = {
                        fromUserName: message.fromUserName,
                        from,
                        sender: new Address(_.get(packetHeader, 'origAddress') || {}),
                        localAddresses: self.getLocalAddresses(),
                        viaAddresses: carbonCopy.viaAddressesOf(
                            _.get(message, 'meta.FtnKludge.Via')
                        ),
                    };

                    async.eachSeries(
                        matching,
                        (rule, nextRule) => {
                            self.sendNetMailCarbonCopy(message, rule, info, wasSent => {
                                if (wasSent) {
                                    sent += 1;
                                }
                                return nextRule(null);
                            });
                        },
                        () => done()
                    );
                })
            );
        });
    });
};

//  One copy of |message| for |rule|. cb(wasSent)
FTNMessageScanTossModule.prototype.sendNetMailCarbonCopy = function (
    message,
    rule,
    info,
    cb
) {
    const self = this;
    const exportOpts = Object.assign({}, rule.exportOpts);
    const logInfo = {
        to: rule.to,
        from: info.from ? info.from.toString() : undefined,
        copyTo: rule.copyTo.toString(),
        route: exportOpts.routeAddress.toString(),
        network: exportOpts.networkName,
        MSGID: truncateForLog(_.get(message, 'meta.FtnKludge.MSGID')),
    };

    const notSent = (reason, level) => {
        Log[level](
            Object.assign({ reason }, logInfo),
            `NetMail not copied to ${logInfo.copyTo}: ${reason}`
        );
        return cb(false);
    };

    //  decided inside the try, said outside it: cb() is not ours to catch
    let buffer;
    let refusal;
    try {
        const skip = carbonCopy.skipReason(rule, info);
        if (skip) {
            refusal = { reason: skip, level: 'debug' };
        } else {
            const readdressed = carbonCopy.readdressPackedMessage(
                message.ftnPackedMessage,
                rule.copyTo
            );
            if (readdressed.error) {
                refusal = { reason: readdressed.error, level: 'warn' };
            } else {
                buffer = self.buildTransitPackedMessage(
                    readdressed.buffer,
                    new Address(exportOpts.network.localAddress)
                ).buffer;
            }
        }
    } catch (err) {
        refusal = { reason: err.message, level: 'warn' };
    }
    if (refusal) {
        return notSent(refusal.reason, refusal.level);
    }

    async.series(
        [
            callback => fse.mkdirs(exportOpts.outgoingDir, err => callback(err)),
            callback => fse.mkdirs(self.exportTempDir, err => callback(err)),
            callback => self.writeTransitNetMailPacket(buffer, exportOpts, callback),
            callback => self.queueNetMailPacket(exportOpts, callback),
        ],
        err => {
            if (err) {
                return notSent(err.message, 'warn');
            }
            Log.info(logInfo, 'NetMail carbon copy sent');
            return cb(true);
        }
    );
};
