const Config = require('./config').get;

// deps
const { get, isString } = require('lodash');

exports.getWebDomain = getWebDomain;
exports.getBaseUrl = getBaseUrl;
exports.getFullUrl = getFullUrl;
exports.buildUrl = buildUrl;
exports.getUrlPath = getUrlPath;
exports.getRequestQuery = getRequestQuery;

function getWebDomain(config = Config()) {
    const overridePrefix = get(config, 'contentServers.web.overrideUrlPrefix');
    if (isString(overridePrefix)) {
        const url = new URL(overridePrefix);
        return url.hostname;
    }

    return config.contentServers.web.domain;
}

function getBaseUrl(config = Config()) {
    const overridePrefix = get(config, 'contentServers.web.overrideUrlPrefix');
    if (overridePrefix) {
        return overridePrefix;
    }

    let schema;
    let port;
    if (config.contentServers.web.https.enabled) {
        schema = 'https://';
        port =
            443 === config.contentServers.web.https.port
                ? ''
                : `:${config.contentServers.web.https.port}`;
    } else {
        schema = 'http://';
        port =
            80 === config.contentServers.web.http.port
                ? ''
                : `:${config.contentServers.web.http.port}`;
    }

    return `${schema}${config.contentServers.web.domain}${port}`;
}

function getFullUrl(req) {
    const base = getBaseUrl();
    return new URL(`${base}${req.url}`);
}

//  The path part of a request URL, without its query string or fragment. Links
//  shared on social media come back with tracking parameters appended (e.g.
//  Facebook's ?fbclid=...), and those must not end up in a file name or an id.
function getUrlPath(url) {
    return url.split(/[?#]/, 1)[0];
}

//  The query string of a request URL as an object, in the shape the legacy
//  url.parse(url, true).query gave: no prototype, values decoded, and a
//  parameter given more than once is an array of its values. Uses the WHATWG
//  URL parser (url.parse() is deprecated). A URL that cannot be parsed has
//  no parameters.
function getRequestQuery(url) {
    const query = Object.create(null);

    let searchParams;
    try {
        ({ searchParams } = new URL(url, 'http://localhost'));
    } catch (e) {
        return query;
    }

    for (const [name, value] of searchParams) {
        if (name in query) {
            query[name] = [].concat(query[name], value);
        } else {
            query[name] = value;
        }
    }
    return query;
}

function buildUrl(pathAndQuery) {
    //
    //  Create a URL such as
    //  https://xibalba.vip:44512/ + |pathAndQuery|
    //
    //  Prefer HTTPS over HTTP. Be explicit about the port
    //  only if non-standard. Allow users to override full prefix in config.
    //
    const base = getBaseUrl();
    return `${base}${pathAndQuery}`;
}
