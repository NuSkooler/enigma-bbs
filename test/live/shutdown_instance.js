'use strict';

require('../../main');
const { shutdownSteps } = require('../../core/bbs');

//  Hold shutdown after stopListeningServers until the parent has tried
//  to connect. Otherwise process exit alone could turn the caller away.
shutdownSteps.splice(1, 0, {
    name: 'probeListener',
    run: cb => {
        process.once('message', () => cb(null));
        process.send('probe');
    },
});
