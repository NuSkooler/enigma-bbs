/* jslint node: true */
/* eslint-disable no-console */
'use strict';

/**
 * oputil_bso.js — BSO outbound spool inspection
 *
 * Answers the question an operator otherwise has to answer by reading the
 * spool by hand: who is not collecting their mail, how long has it been
 * sitting there, and is any of it queued against a file that no longer
 * exists?
 *
 * A flow file stores an absolute path (FTS-5005.003 §3.1). When the file it
 * names is deleted or moved -- a file base tidied, an area reorganised, a
 * forwarded TIC payload removed -- the entry can never be sent. The spool
 * skips it and says so periodically, but nothing removes it, and nothing but
 * this told the operator which node was affected.
 *
 * Commands:
 *   bso status                 Every node with outbound, and what is wrong
 *                              (--stale DAYS marks those waiting longer)
 *   bso list <address>         Every queued entry for one node
 *   bso prune <address>        Drop entries whose file is gone (--yes to write)
 *
 * A forwarded file is queued as its payload followed immediately by the TIC
 * announcing it, so pruning one takes the other -- otherwise the downlink
 * collects an announcement for a file we never send (#862).
 */

const {
    printUsageAndSetExitCode,
    argv,
    ExitCodes,
    initConfigAndDatabases,
} = require('./oputil_common.js');
const { getHelpFor } = require('./oputil_help.js');
const { formatByteSize, pad } = require('../string_util.js');
const paths = require('path');

exports.handleBsoCommand = handleBsoCommand;

// ─── helpers ─────────────────────────────────────────────────────────────────

function makeSpool() {
    const Config = require('../config.js').get;
    const { BsoSpool } = require('../binkp/bso_spool.js');
    const config = Config();
    const bsoConfig = config.scannerTossers?.ftn_bso || {};

    if (!bsoConfig.paths?.outbound) {
        //  Without this every command dies in the directory walk with a bare
        //  TypeError, which says nothing about what is actually missing.
        throw new Error(
            'scannerTossers.ftn_bso.paths.outbound is not configured; there is no outbound spool to inspect'
        );
    }

    const { flowPathSettings } = require('../bso_flow_paths.js');
    return new BsoSpool({
        paths: bsoConfig.paths || {},
        networks: config.messageNetworks?.ftn?.networks || {},
        defaultNetwork: bsoConfig.defaultNetwork,
        //  The BBS takes the lock's stale age from here too (see buildSpool());
        //  without it oputil would reap, or wait out, a .bsy on the 30 minute
        //  default whatever the sysop configured.
        staleLockMaxAgeMs: bsoConfig.binkp?.staleLockMaxAgeMs,
        //  So the listing shows what the BBS would actually do with each entry.
        flowPaths: flowPathSettings(config),
    });
}

function parseAddress(s) {
    const Address = require('../ftn_address.js');
    const addr = Address.fromString(s);
    //  fromString hands back an Address either way; a string it could not
    //  parse leaves the required parts undefined.
    if (!addr || undefined === addr.net || undefined === addr.node) {
        return null;
    }
    return addr;
}

//  A missing or unreadable entry has no size to show; anything else goes
//  through the shared formatter, which knows the units this does not.
function friendlySize(bytes) {
    if (null === bytes || undefined === bytes) {
        return '-';
    }
    return formatByteSize(bytes, true, 1);
}

//  Compact enough to keep a column: "3d", "4h", "12m". moment's fromNow()
//  says "a few seconds", which is friendlier prose and useless in a table.
function friendlyAge(timestamp) {
    if (!timestamp) {
        return '-';
    }

    const secs = Math.max(0, Math.floor(Date.now() / 1000) - timestamp);
    if (secs < 60) {
        return `${secs}s`;
    }
    if (secs < 3600) {
        return `${Math.floor(secs / 60)}m`;
    }
    if (secs < 86400) {
        return `${Math.floor(secs / 3600)}h`;
    }
    return `${Math.floor(secs / 86400)}d`;
}

function oldestTimestamp(entries) {
    const stamps = entries.filter(e => e.timestamp).map(e => e.timestamp);
    return stamps.length ? Math.min(...stamps) : null;
}

function padLeft(s, width) {
    return pad(String(s), width, ' ', 'right');
}

function padRight(s, width) {
    return pad(String(s), width, ' ', 'left');
}

//  Entries an operator is waiting on: not the ones already sent ('~'), nor
//  '!' lines, which say "leave this alone", nor poll requests, which queue
//  nothing (see pollEntries()).
function liveEntries(node) {
    return node.entries.filter(
        e => 'sent' !== e.status && 'skip' !== e.status && 'poll' !== e.status
    );
}

//  Poll requests: zero-length flow files asking for the node to be called
//  (FTS-5005.003 §3.4). The mailer removes each after a successful session.
function pollEntries(node) {
    return node.entries.filter(e => 'poll' === e.status);
}

//  A path from a flow file, safe to print: whatever another program wrote
//  there, control characters are shown as escapes.
function shownPath(p) {
    const { printablePath } = require('../bso_flow.js');
    return printablePath(p);
}

function withSpool(handler) {
    initConfigAndDatabases(err => {
        if (err) {
            console.error(err.message);
            process.exitCode = ExitCodes.ERROR;
            return;
        }

        let spool;
        try {
            spool = makeSpool();
        } catch (e) {
            console.error(`Could not read the outbound spool: ${e.message}`);
            process.exitCode = ExitCodes.ERROR;
            return;
        }

        handler(spool).catch(e => {
            console.error(e.message);
            process.exitCode = ExitCodes.ERROR;
        });
    });
}

// ─── status ──────────────────────────────────────────────────────────────────

function cmdStatus() {
    const staleDays = argv.stale;
    if (undefined !== staleDays && !(Number.isFinite(staleDays) && staleDays > 0)) {
        console.error('--stale needs a number of days, more than 0');
        process.exitCode = ExitCodes.BAD_ARGS;
        return;
    }
    const staleBefore = staleDays && Date.now() / 1000 - staleDays * 86400;

    withSpool(async spool => {
        const nodes = await spool.inspectOutbound();
        const interesting = nodes.filter(
            n => liveEntries(n).length > 0 || pollEntries(n).length > 0
        );

        if (0 === interesting.length) {
            console.info('Nothing queued in the outbound.');
            return;
        }

        console.info(
            `${padRight('Node', 22)}${padLeft('Queued', 8)}${padLeft(
                'Missing',
                9
            )}${padLeft('Oldest', 8)}${padLeft('Poll', 6)}${
                staleDays ? padLeft('Stale', 7) : ''
            }`
        );
        console.info('-'.repeat(staleDays ? 60 : 53));

        let missingTotal = 0;
        let unreadableTotal = 0;
        let refusedTotal = 0;
        let refusedLinkTotal = 0;
        let misfiledTotal = 0;
        let unparsedTotal = 0;
        let pollTotal = 0;
        let staleTotal = 0;
        for (const node of interesting) {
            const live = liveEntries(node);
            const polls = pollEntries(node);
            if (polls.length > 0) {
                pollTotal++;
            }
            const missing = live.filter(e => 'missing' === e.status);
            missingTotal += missing.length;
            unreadableTotal += live.filter(e => 'unreadable' === e.status).length;
            refusedTotal += live.filter(
                e => 'refused' === e.status && !e.linkTarget
            ).length;
            refusedLinkTotal += live.filter(
                e => 'refused' === e.status && e.linkTarget
            ).length;
            misfiledTotal += live.filter(e => 'misfiled' === e.status).length;
            unparsedTotal += live.filter(
                e => 'unknown' === e.status || 'invalid' === e.status
            ).length;

            const oldest = oldestTimestamp(live.concat(polls));
            const stale = staleDays && oldest && oldest < staleBefore;
            if (stale) {
                staleTotal++;
            }

            console.info(
                `${padRight(node.address.toString(), 22)}${padLeft(
                    live.length,
                    8
                )}${padLeft(missing.length || '', 9)}${padLeft(
                    friendlyAge(oldest),
                    8
                )}${padLeft(polls.length > 0 ? 'yes' : '', 6)}${
                    stale ? padLeft('yes', 7) : ''
                }`
            );
        }

        if (staleTotal > 0) {
            console.info('');
            console.info(
                `${staleTotal} ${
                    1 === staleTotal ? 'node has' : 'nodes have'
                } an entry more than ${staleDays} ${
                    1 === staleDays ? 'day' : 'days'
                } old.`
            );
        }

        if (pollTotal > 0) {
            console.info('');
            console.info(
                `${pollTotal} ${
                    1 === pollTotal
                        ? 'node has a poll request'
                        : 'nodes have poll requests'
                } (a zero-length flow file): called on the next`
            );
            console.info(
                'poll even with nothing queued. The file is removed after a successful session.'
            );
        }

        if (missingTotal > 0) {
            console.info('');
            console.info(
                `${missingTotal} queued ${
                    1 === missingTotal ? 'entry names a file' : 'entries name files'
                } that no longer exist. Those will never be sent.`
            );
            console.info(
                'Use "oputil bso list <address>" to see them, and — once you are'
            );
            console.info('satisfied the files are really gone and not merely offline —');
            console.info('"oputil bso prune <address> --yes" to drop them.');
        }

        if (unreadableTotal > 0) {
            console.info('');
            console.info(
                `${unreadableTotal} queued ${
                    1 === unreadableTotal ? 'entry could' : 'entries could'
                } not be read — a permissions problem, or a`
            );
            console.info(
                'volume that is not mounted. Those are never pruned; see "bso list".'
            );
        }

        if (misfiledTotal > 0) {
            console.info('');
            console.info(
                `${misfiledTotal} queued ${
                    1 === misfiledTotal ? 'entry names a file' : 'entries name files'
                } that ${
                    1 === misfiledTotal ? 'is' : 'are'
                } not at the stored path but beside the flow file.`
            );
            console.info(
                'Those are not sent from there and never pruned; see "bso list".'
            );
        }

        if (unparsedTotal > 0) {
            console.info('');
            console.info(
                `${unparsedTotal} flow file ${
                    1 === unparsedTotal ? 'line is' : 'lines are'
                } not a directive and path ENiGMA can read. Those are`
            );
            console.info(
                'never sent and never pruned, and keep their flow file; see "bso list".'
            );
        }

        if (refusedTotal > 0) {
            console.info('');
            console.info(
                `${refusedTotal} queued ${
                    1 === refusedTotal ? 'entry names a file' : 'entries name files'
                } in ENiGMA's configuration, database or log`
            );
            console.info(
                'directories. Those are never sent; remove them from the flow file.'
            );
        }

        if (refusedLinkTotal > 0) {
            console.info('');
            console.info(
                `${refusedLinkTotal} flow ${
                    1 === refusedLinkTotal ? 'file is a link' : 'files are links'
                } into ENiGMA's configuration, database or log directories,`
            );
            console.info('and not read; see "bso list".');
        }
    });
}

// ─── list ────────────────────────────────────────────────────────────────────

function cmdList(addressArg) {
    const addr = parseAddress(addressArg);
    if (!addr) {
        return printUsageAndSetExitCode(getHelpFor('Bso'), ExitCodes.BAD_ARGS);
    }

    withSpool(async spool => {
        const { sameAddress } = require('../binkp/bso_spool.js');
        const node = (await spool.inspectOutbound()).find(n =>
            sameAddress(n.address, addr)
        );
        const live = node ? liveEntries(node) : [];
        const polls = node ? pollEntries(node) : [];

        if (0 === live.length && 0 === polls.length) {
            console.info(`Nothing queued for ${addr.toString()}.`);
            return;
        }

        console.info(`${addr.toString()}`);
        for (const entry of polls) {
            console.info(
                `  ${padRight('POLL', 9)}${padLeft('-', 10)}${padLeft(
                    friendlyAge(entry.timestamp),
                    8
                )}  ${shownPath(entry.path)}`
            );
        }
        for (const entry of live) {
            const flag =
                {
                    missing: 'MISSING',
                    unreadable: 'UNREADABLE',
                    refused: 'REFUSED',
                    misfiled: 'MISFILED',
                    unknown: 'UNKNOWN',
                    invalid: 'INVALID',
                }[entry.status] ||
                ('pending' === entry.status && false === entry.dispositionAllowed
                    ? 'KEPT'
                    : 'ok');
            console.info(
                `  ${padRight(flag, 9)}${padLeft(friendlySize(entry.size), 10)}${padLeft(
                    friendlyAge(entry.timestamp),
                    8
                )}  ${shownPath(
                    'unknown' === entry.status || 'invalid' === entry.status
                        ? entry.line
                        : entry.path
                )}${entry.linkTarget ? `  ->  ${shownPath(entry.linkTarget)}` : ''}`
            );
        }

        if (polls.length > 0) {
            console.info('');
            console.info(
                'POLL: a zero-length flow file asking for this node to be called. It queues'
            );
            console.info('nothing, and is removed after the next successful session.');
        }

        const unreadable = live.filter(e => 'unreadable' === e.status);
        if (unreadable.length > 0) {
            console.info('');
            console.info(
                `${unreadable.length} could not be read at all — a permissions problem, or`
            );
            console.info(
                'a volume that is not mounted. Those are not pruned: the file may well'
            );
            console.info('still be there. Fix the access and they will send.');
        }

        const misfiled = live.filter(e => 'misfiled' === e.status);
        if (misfiled.length > 0) {
            console.info('');
            console.info(
                `${misfiled.length} MISFILED: the stored path is gone, but a file of that name is`
            );
            console.info(
                'beside the flow file. It is not sent from there and is never pruned. Fix the'
            );
            console.info('path in the flow file, or move the file back to it:');
            for (const entry of misfiled) {
                console.info(
                    `    ${shownPath(entry.besideFlowFile)}  ->  ${shownPath(entry.path)}`
                );
            }
        }

        const refused = live.filter(e => 'refused' === e.status && !e.linkTarget);
        const refusedLinks = live.filter(e => 'refused' === e.status && e.linkTarget);
        if (refusedLinks.length > 0) {
            console.info('');
            console.info(
                `${refusedLinks.length} flow ${
                    1 === refusedLinks.length ? 'file is a link' : 'files are links'
                } into ENiGMA's configuration, database or log directories.`
            );
            console.info(
                `${
                    1 === refusedLinks.length ? 'It is' : 'They are'
                } not read, sent from or changed. Remove the link, or replace it with the flow file.`
            );
        }
        if (refused.length > 0) {
            console.info('');
            console.info(
                `${refused.length} ${
                    1 === refused.length ? 'is' : 'are'
                } in ENiGMA's configuration, database or log directories and`
            );
            console.info(
                `will never be sent. Remove ${
                    1 === refused.length ? 'it' : 'them'
                } from the flow file.`
            );
        }

        const unparsed = live.filter(
            e => 'unknown' === e.status || 'invalid' === e.status
        );
        if (unparsed.length > 0) {
            console.info('');
            console.info(
                `${unparsed.length} UNKNOWN or INVALID ${
                    1 === unparsed.length ? 'line is' : 'lines are'
                } not a directive and path ENiGMA can read`
            );
            console.info(
                '(shown above as written). They are never sent and never pruned, and keep'
            );
            console.info('the flow file in place. Fix or remove them by hand:');
            for (const entry of unparsed) {
                console.info(
                    `    ${paths.basename(entry.flowFile)} line ${entry.lineIdx + 1}: ${
                        entry.reason
                    }`
                );
            }
        }

        const kept = live.filter(
            e => 'pending' === e.status && false === e.dispositionAllowed
        );
        if (kept.length > 0) {
            console.info('');
            console.info(
                `${kept.length} KEPT ${
                    1 === kept.length ? 'entry is' : 'entries are'
                } outside the mail directories: sent, but not deleted or`
            );
            console.info(
                'truncated afterwards. See scannerTossers.ftn_bso.binkp.flowDispositionRoots.'
            );
        }

        const missing = live.filter(e => 'missing' === e.status);
        if (missing.length > 0) {
            console.info('');
            console.info(
                `${missing.length} of these ${
                    1 === missing.length ? 'names a file' : 'name files'
                } that is not on disk. ${addr.toString()} will never receive`
            );
            console.info(
                `${1 === missing.length ? 'it' : 'them'} while the reference stands.`
            );
        }
    });
}

// ─── prune ───────────────────────────────────────────────────────────────────

function cmdPrune(addressArg) {
    const addr = parseAddress(addressArg);
    if (!addr) {
        return printUsageAndSetExitCode(getHelpFor('Bso'), ExitCodes.BAD_ARGS);
    }

    //  Default to a dry run. Removing a queue entry is the one thing in here
    //  that discards something, and an unreachable file store looks exactly
    //  like a deleted one from here.
    const write = true === argv.yes;

    withSpool(async spool => {
        const Config = require('../config.js').get;
        const { removed, busy } = await spool.pruneMissingRefs(addr, {
            dryRun: !write,
            //  Same knob ftn_bso waits on, so an operator and the tosser
            //  agree about how long a busy node is worth waiting for.
            lockTimeoutMs: Config().scannerTossers?.ftn_bso?.flowLockTimeoutMs,
        });

        if (busy.length > 0) {
            //  Not the same as "nothing to do": the entries are still there,
            //  we simply were not allowed to touch the file.
            console.info(
                `${addr.toString()} is busy — a mail session or the tosser holds its`
            );
            console.info('lock. Nothing was changed; try again in a moment.');
            if (0 === removed.length) {
                return;
            }
        }

        if (0 === removed.length) {
            console.info(`Nothing to prune for ${addr.toString()}.`);
            return;
        }

        console.info(
            `${write ? 'Removed' : 'Would remove'} ${removed.length} ${
                1 === removed.length ? 'entry' : 'entries'
            } for ${addr.toString()}:`
        );
        for (const entry of removed) {
            //  A generated TIC that goes with the payload above it. Say so:
            //  an operator who asked to drop one missing file and sees two
            //  paths needs to know the second was not a second missing file.
            const note = 'companion' === entry.status ? '   (TIC announcing it)' : '';
            console.info(`  ${shownPath(entry.path)}${note}`);
        }

        if (!write) {
            console.info('');
            console.info(
                'Nothing has been changed. Re-run with --yes to remove. A forwarded'
            );
            console.info(
                'payload is dequeued with the TIC announcing it, so more lines may go'
            );
            console.info('than are listed here.');
        }
    });
}

// ─── entry point ─────────────────────────────────────────────────────────────

function handleBsoCommand() {
    if (argv.help) {
        return printUsageAndSetExitCode(getHelpFor('Bso'), ExitCodes.SUCCESS);
    }

    const action = argv._[1];

    switch (action) {
        case 'status':
            return cmdStatus();

        case 'list':
            return cmdList(argv._[2]);

        case 'prune':
            return cmdPrune(argv._[2]);

        default:
            return printUsageAndSetExitCode(getHelpFor('Bso'), ExitCodes.BAD_COMMAND);
    }
}
