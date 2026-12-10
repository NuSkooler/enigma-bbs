const Logger = require('./logger');
const Config = require('./config').get;

//  deps
const paths = require('path');
const bunyan = require('bunyan');
const { get, omit } = require('lodash');

//  Request headers that carry a login: never written to the log.
const CredentialHeaders = ['authorization', 'proxy-authorization', 'cookie'];

//
//  bunyan's |req| serializer, without what would let someone reading the log
//  act as the user: credential headers, and the one-time token a password
//  reset or 2FA enrollment link carries in its query string.
//
function serializeRequest(req) {
    let out = bunyan.stdSerializers.req(req);
    if (out && 'object' === typeof out) {
        if (out === req) {
            out = Object.assign({}, req); //  not a request: copy, don't edit the caller's
        }
        if (out.headers) {
            out.headers = omit(out.headers, CredentialHeaders);
        }
        if ('string' === typeof out.url) {
            out.url = out.url.replace(/([?&]token=)[^&#]*/gi, '$1********');
        }
    }
    return out;
}

module.exports = class WebLog {
    static createWebLog() {
        const config = Config();
        const logPath = config.paths.logs;
        const rotatingFile = get(config, 'contentServers.web.logging.rotatingFile');

        rotatingFile.path = paths.join(logPath, rotatingFile.fileName);

        const serializers = Logger.standardSerializers();
        serializers.req = serializeRequest;
        serializers.res = bunyan.stdSerializers.res;

        const webLog = bunyan.createLogger({
            name: 'ENiGMA½',
            streams: [rotatingFile],
            serializers,
        });

        return webLog;
    }

    static serializeRequest(req) {
        return serializeRequest(req);
    }
};
