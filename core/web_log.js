const Logger = require('./logger');
const Config = require('./config').get;

//  deps
const paths = require('path');
const bunyan = require('bunyan');
const { get, omit, mapValues } = require('lodash');

//  Request headers that carry a login: never written to the log.
const CredentialHeaders = Object.freeze([
    'authorization',
    'proxy-authorization',
    'cookie',
]);

//
//  A one-time token (password reset, 2FA enrollment) in a query string, as
//  ?token=... or &token=...: in the request URL itself, and in any header
//  that repeats it -- Referer, or a proxy's x-original-uri and the like.
//
const LinkTokenRegExp = /((?:^|[?&;\s])token=)[^&#;\s]*/gi;

function maskLinkToken(value) {
    return 'string' === typeof value
        ? value.replace(LinkTokenRegExp, '$1********')
        : value;
}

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
        if (out.headers && 'object' === typeof out.headers) {
            out.headers = mapValues(omit(out.headers, CredentialHeaders), value =>
                Array.isArray(value) ? value.map(maskLinkToken) : maskLinkToken(value)
            );
        }
        if ('string' === typeof out.url) {
            out.url = maskLinkToken(out.url);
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

        //  masks sensitive values in every record, as the system log does
        const webLog = Logger.createLogger({
            name: 'ENiGMA½',
            streams: [rotatingFile],
            serializers,
        });

        return webLog;
    }

    static serializeRequest(req) {
        return serializeRequest(req);
    }

    //  request headers that carry a login, lower case as Node gives them
    static get CredentialHeaders() {
        return CredentialHeaders;
    }
};
