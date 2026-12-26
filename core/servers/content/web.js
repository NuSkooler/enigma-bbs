//  ENiGMA½
const SysLogger = require('../../logger.js').log;
const { closeAfterResponse } = require('../../http_body');
const ServerModule = require('../../server_module.js').ServerModule;
const Config = require('../../config.js').get;
const { Errors } = require('../../enig_error.js');
const { listenServer } = require('../../server_listen.js');
const { loadModulesForCategory, moduleCategories } = require('../../module_util');
const WebHandlerModule = require('../../web_handler_module');

//  deps
const http = require('http');
const https = require('https');
const _ = require('lodash');
const fs = require('graceful-fs');
const paths = require('path');
const mimeTypes = require('mime-types');
const forEachSeries = require('async/forEachSeries');
const findSeries = require('async/findSeries');
const WebLog = require('../../web_log.js');
const { getUrlPath } = require('../../web_util.js');
const { getRequestClientAddress } = require('../../client_address.js');

//  How often, at most, RateLimiter drops keys that have gone quiet
const RateLimiterSweepIntervalMs = 60 * 1000;
//  Most client+limit keys kept at once; least recently seen are evicted first
const RateLimiterMaxKeys = 10 * 1000;

class RateLimiter {
    constructor({
        sweepIntervalMs = RateLimiterSweepIntervalMs,
        maxKeys = RateLimiterMaxKeys,
    } = {}) {
        //  ip+key -> { windowMs, timestamps: [ ms, ... ], refusalLogged }
        this._windows = new Map();
        this._sweepIntervalMs = sweepIntervalMs;
        this._maxKeys = maxKeys;
        this._lastSweep = Date.now();
    }

    get size() {
        return this._windows.size;
    }

    //  Returns true if the request is allowed, false if it exceeds the limit.
    //  opts: { windowMs, maxRequests }
    check(ip, key, opts) {
        const now = Date.now();
        this._sweep(now);

        const mapKey = `${ip}:${key}`;
        const entry = this._windows.get(mapKey) || {
            timestamps: [],
            refusalLogged: false,
        };
        entry.windowMs = opts.windowMs;

        //  Prune entries outside the current window
        entry.timestamps = entry.timestamps.filter(t => now - t < opts.windowMs);

        if (entry.timestamps.length >= opts.maxRequests) {
            this._set(mapKey, entry);
            return false;
        }

        entry.timestamps.push(now);
        entry.refusalLogged = false;
        this._set(mapKey, entry);
        return true;
    }

    //  True once per key per window, when a refusal should be logged
    shouldLogRefusal(ip, key) {
        const entry = this._windows.get(`${ip}:${key}`);
        if (!entry || entry.refusalLogged) {
            return false;
        }
        entry.refusalLogged = true;
        return true;
    }

    //  Keep Map order least-recently-seen first and enforce the key cap
    _set(mapKey, entry) {
        this._windows.delete(mapKey);
        if (this._windows.size >= this._maxKeys) {
            const oldestKey = this._windows.keys().next().value;
            this._windows.delete(oldestKey);
        }
        this._windows.set(mapKey, entry);
    }

    //  Drop keys whose window has passed; otherwise every address ever seen
    //  stays in the map for the life of the process.
    _sweep(now) {
        if (now - this._lastSweep < this._sweepIntervalMs) {
            return;
        }
        this._lastSweep = now;

        for (const [mapKey, entry] of this._windows) {
            const newest = entry.timestamps[entry.timestamps.length - 1];
            if (undefined === newest || now - newest >= entry.windowMs) {
                this._windows.delete(mapKey);
            }
        }
    }
}

exports.RateLimiter = RateLimiter;

const ModuleInfo = (exports.moduleInfo = {
    name: 'Web',
    desc: 'Web Server',
    author: 'NuSkooler',
    packageName: 'codes.l33t.enigma.web.server',
});

exports.WellKnownLocations = {
    Rfc5785: '/.well-known', //  https://www.rfc-editor.org/rfc/rfc5785
    Internal: '/_enig', //  location of most enigma provided routes
};

class Route {
    constructor(route) {
        Object.assign(this, route);

        if (this.method) {
            this.method = this.method.toUpperCase();
        }

        try {
            this.pathRegExp = new RegExp(this.path);
        } catch (e) {
            //  leave pathRegExp unset: isValid() then rejects the route
            SysLogger.error(
                { route: route, error: e.message },
                'Invalid regular expression for route path'
            );
        }
    }

    isValid() {
        return (
            this.pathRegExp instanceof RegExp &&
            -1 !==
                [
                    'GET',
                    'HEAD',
                    'POST',
                    'PUT',
                    'DELETE',
                    'CONNECT',
                    'OPTIONS',
                    'TRACE',
                ].indexOf(this.method) &&
            _.isFunction(this.handler)
        );
    }

    matchesRequest(req) {
        return req.method === this.method && this.pathRegExp.test(req.url);
    }

    getRouteKey() {
        return `${this.method}:${this.path}`;
    }
}

exports.Route = Route;

exports.getModule = class WebServerModule extends ServerModule {
    constructor() {
        super();

        this.log = WebLog.createWebLog();

        const config = Config();
        this.enableHttp = config.contentServers.web.http.enabled || false;
        this.enableHttps = config.contentServers.web.https.enabled || false;

        this.routes = {};
        this._rateLimiter = new RateLimiter();
    }

    logger() {
        return this.log;
    }

    isEnabled() {
        return this.enableHttp || this.enableHttps;
    }

    createServer(cb) {
        if (this.enableHttp) {
            this.httpServer = http.createServer((req, resp) => {
                resp.on('error', err => {
                    this.log.error({ error: err.message }, 'Response error');
                });
                this.routeRequest(req, resp);
            });
        }

        const config = Config();
        if (this.enableHttps) {
            const options = {
                cert: fs.readFileSync(config.contentServers.web.https.certPem),
                key: fs.readFileSync(config.contentServers.web.https.keyPem),
            };

            //  additional options
            Object.assign(options, config.contentServers.web.https.options || {});

            this.httpsServer = https.createServer(options, (req, resp) =>
                this.routeRequest(req, resp)
            );
        }

        return cb(null);
    }

    beforeListen(cb) {
        if (!this.isEnabled()) {
            return cb(null);
        }

        loadModulesForCategory(
            moduleCategories.WebHandlers,
            (module, nextModule) => {
                const moduleInst = new module.getModule();
                try {
                    const normalizedName = _.camelCase(module.moduleInfo.name);
                    if (!WebHandlerModule.isEnabled(normalizedName)) {
                        SysLogger.info(
                            { moduleName: normalizedName },
                            'Web handler module not enabled'
                        );
                        return nextModule(null);
                    }

                    SysLogger.info(
                        { moduleName: normalizedName },
                        'Initializing web handler module'
                    );

                    moduleInst.init(this, err => {
                        return nextModule(err);
                    });
                } catch (e) {
                    SysLogger.error(
                        { error: e.message },
                        'Exception caught loading web handler'
                    );
                    return nextModule(e);
                }
            },
            err => {
                return cb(err);
            }
        );
    }

    listen(cb) {
        const config = Config();
        forEachSeries(
            ['http', 'https'],
            (service, nextService) => {
                const name = `${service}Server`;
                if (this[name]) {
                    const port = parseInt(config.contentServers.web[service].port);
                    if (isNaN(port)) {
                        SysLogger.error(
                            {
                                port: config.contentServers.web[service].port,
                                server: ModuleInfo.name,
                            },
                            `Invalid web port (${service})`
                        );
                        return nextService(
                            Errors.Invalid(
                                `Invalid port: ${config.contentServers.web[service].port}`
                            )
                        );
                    }

                    return listenServer(
                        this[name],
                        {
                            name: service,
                            port,
                            address: config.contentServers.web[service].address,
                            log: SysLogger,
                        },
                        err => {
                            return nextService(err);
                        }
                    );
                } else {
                    return nextService(null);
                }
            },
            err => {
                return cb(err);
            }
        );
    }

    addRoute(route) {
        route = new Route(route);

        if (!route.isValid()) {
            SysLogger.error({ route: route }, 'Cannot add invalid route');
            return false;
        }

        const routeKey = route.getRouteKey();
        if (routeKey in this.routes) {
            SysLogger.warn(
                { route: route, routeKey: routeKey },
                'Cannot add route: duplicate method/path combination exists'
            );
            return false;
        }

        this.routes[routeKey] = route;
        return true;
    }

    routeRequest(req, resp) {
        if (this.log.trace()) {
            //  behind a proxy, req's own remoteAddress is the proxy's
            this.log.trace({ req, clientAddress: this.getClientAddress(req) }, 'Request');
        }

        let route = _.find(this.routes, r => r.matchesRequest(req));

        if (route) {
            return route.handler(req, resp);
        } else {
            this.tryStaticRoute(req, resp, wasHandled => {
                if (!wasHandled) {
                    this.tryRouteIndex(req, resp, wasHandled => {
                        if (!wasHandled) {
                            return this.fileNotFound(resp);
                        }
                    });
                }
            });
        }
    }

    //  The visitor's address. With contentServers.web.proxied set, a request
    //  from a trusted proxy gives the address the proxy forwarded; otherwise,
    //  and always when not proxied, it is the connecting address.
    getClientAddress(req) {
        //  read at call time: a reload, or a test config, is seen
        const config = require('../../config.js').get();
        if (true !== _.get(config, 'contentServers.web.proxied')) {
            return req.socket.remoteAddress;
        }
        return getRequestClientAddress(req);
    }

    //  Returns true if the request is within limits; false (and sends 429) if not.
    //  Limits are per client: see getClientAddress().
    checkRateLimit(req, resp, key, opts) {
        const ip = this.getClientAddress(req) || 'unknown';
        if (this._rateLimiter.check(ip, key, opts)) {
            return true;
        }
        if (this._rateLimiter.shouldLogRefusal(ip, key)) {
            this.log.warn({ ip, limitKey: key }, 'Rate limit exceeded'); //  |key| is masked
        }
        return (this.rateLimitExceeded(resp), false);
    }

    rateLimitExceeded(resp) {
        return this.respondWithError(
            resp,
            429,
            'Too many requests.',
            'Too Many Requests'
        );
    }

    //  extraHeaders: sent along with the Content-Type
    respondWithError(resp, code, bodyText, title, extraHeaders = {}) {
        const customErrorPage = paths.join(
            Config().contentServers.web.staticRoot,
            `${code}.html`
        );

        fs.readFile(customErrorPage, 'utf8', (err, data) => {
            resp.writeHead(
                code,
                Object.assign({ 'Content-Type': 'text/html' }, extraHeaders)
            );

            if (err) {
                return resp.end(`<!doctype html>
                    <html lang="en">
                        <head>
                        <meta charset="utf-8">
                        <title>${title}</title>
                        <meta name="viewport" content="width=device-width, initial-scale=1">
                        </head>
                        <body>
                            <article>
                                <h2>${bodyText}</h2>
                            </article>
                        </body>
                    </html>`);
            }

            return resp.end(data);
        });
    }

    ok(resp, body = '', headers = { 'Content-Type': 'text/html' }) {
        if (body && !headers['Content-Length']) {
            headers['Content-Length'] = Buffer.from(body).length;
        }
        resp.writeHead(200, 'OK', body ? headers : null);
        return resp.end(body);
    }

    created(resp, body = '', headers = { 'Content-Type': 'text/html' }) {
        resp.writeHead(201, 'Created', body ? headers : null);
        return resp.end(body);
    }

    accepted(resp, body = '', headers = { 'Content-Type': 'text/html' }) {
        resp.writeHead(202, 'Accepted', body ? headers : null);
        return resp.end(body);
    }

    badRequest(resp) {
        return this.respondWithError(resp, 400, 'Bad request.', 'Bad Request');
    }

    accessDenied(resp) {
        return this.respondWithError(resp, 401, 'Access denied.', 'Access Denied');
    }

    fileNotFound(resp) {
        return this.respondWithError(resp, 404, 'File not found.', 'File Not Found');
    }

    resourceNotFound(resp) {
        return this.respondWithError(
            resp,
            404,
            'Resource not found.',
            'Resource Not Found'
        );
    }

    internalServerError(resp, err) {
        if (err) {
            this.log.error({ error: err.message }, 'Internal server error');
        }
        return this.respondWithError(
            resp,
            500,
            'Internal server error.',
            'Internal Server Error'
        );
    }

    notImplemented(resp) {
        return this.respondWithError(resp, 501, 'Not implemented.', 'Not Implemented');
    }

    //  try again in |retryAfterSecs|: senders such as Mastodon and
    //  GoToSocial retry a 5xx
    serviceUnavailable(resp, retryAfterSecs) {
        return this.respondWithError(
            resp,
            503,
            'Service unavailable.',
            'Service Unavailable',
            retryAfterSecs ? { 'Retry-After': String(retryAfterSecs) } : {}
        );
    }

    //  The request's body was not read through, so its connection is closed
    //  once this has been sent.
    requestEntityTooLarge(resp) {
        closeAfterResponse(resp);
        return this.respondWithError(
            resp,
            413,
            'Request entity too large.',
            'Request Entity Too Large'
        );
    }

    tryRouteIndex(req, resp, cb) {
        const tryFiles = _.get(Config(), 'contentServers.web.tryFiles') || [
            'index.html',
            'index.htm',
        ];

        findSeries(
            tryFiles,
            (tryFile, nextTryFile) => {
                const fileName = paths.join(this.staticRequestPath(req), tryFile);

                this.resolveStaticPath(fileName, (err, filePath) => {
                    if (err || !filePath) {
                        return nextTryFile(null, false);
                    }

                    fs.stat(filePath, (err, stats) => {
                        if (err || !stats.isFile()) {
                            return nextTryFile(null, false);
                        }

                        const headers = {
                            'Content-Type':
                                mimeTypes.contentType(paths.basename(filePath)) ||
                                mimeTypes.contentType('.bin'),
                            'Content-Length': stats.size,
                        };

                        const readStream = fs.createReadStream(filePath);
                        resp.writeHead(200, headers);
                        readStream.pipe(resp);

                        return nextTryFile(null, true);
                    });
                });
            },
            (_, wasHandled) => {
                return cb(wasHandled);
            }
        );
    }

    tryStaticRoute(req, resp, cb) {
        const fileName = this.staticRequestPath(req);

        this.resolveStaticPath(fileName, (err, filePath) => {
            if (err || !filePath) {
                return cb(false);
            }

            fs.stat(filePath, (err, stats) => {
                if (err || !stats.isFile()) {
                    return cb(false);
                }

                const headers = {
                    'Content-Type':
                        mimeTypes.contentType(paths.basename(filePath)) ||
                        mimeTypes.contentType('.bin'),
                    'Content-Length': stats.size,
                };

                const readStream = fs.createReadStream(filePath);
                resp.writeHead(200, headers);
                readStream.pipe(resp);

                return cb(true);
            });
        });
    }

    //  The request path a static file is looked up by: never the query string
    //  or fragment, which must not become part of the file name.
    staticRequestPath(req) {
        const urlPath = getUrlPath(req.url);
        return urlPath.substr(urlPath.lastIndexOf('/', 1));
    }

    resolveStaticPath(requestPath, cb) {
        const staticRoot = _.get(Config(), 'contentServers.web.staticRoot');
        //  Ensure the root ends with a separator so '/srv/wwwevil' can't pass
        //  a startsWith('/srv/www') check.
        const rootWithSep = staticRoot.endsWith(paths.sep)
            ? staticRoot
            : staticRoot + paths.sep;
        const candidate = paths.resolve(staticRoot, `.${requestPath}`);

        //  Lexical check first — rejects obvious traversal without touching the FS.
        if (!candidate.startsWith(rootWithSep)) {
            return cb(null, null);
        }

        //  Dereference symlinks so a link inside staticRoot pointing outside
        //  it cannot escape the guard.
        fs.realpath(candidate, (err, real) => {
            if (err) {
                return cb(null, null); //  path doesn't exist — not found
            }
            return cb(null, real.startsWith(rootWithSep) ? real : null);
        });
    }

    resolveTemplatePath(templatePath, cb) {
        if (paths.isAbsolute(templatePath)) {
            //  Absolute paths are operator-supplied from config; use as-is.
            return cb(null, templatePath);
        }

        const staticRoot = _.get(Config(), 'contentServers.web.staticRoot');
        const rootWithSep = staticRoot.endsWith(paths.sep)
            ? staticRoot
            : staticRoot + paths.sep;
        const candidate = paths.resolve(staticRoot, templatePath);

        if (!candidate.startsWith(rootWithSep)) {
            return cb(null, null);
        }

        fs.realpath(candidate, (err, real) => {
            if (err) {
                return cb(null, null);
            }
            return cb(null, real.startsWith(rootWithSep) ? real : null);
        });
    }

    routeTemplateFilePage(templatePath, preprocessCallback, resp) {
        const self = this;

        fs.readFile(templatePath, 'utf8', (err, templateData) => {
            if (err) {
                return self.fileNotFound(resp);
            }

            preprocessCallback(templateData, (err, finalPage, contentType) => {
                if (err || !finalPage) {
                    return self.respondWithError(
                        resp,
                        500,
                        'Internal Server Error.',
                        'Internal Server Error'
                    );
                }

                const headers = {
                    'Content-Type': contentType || mimeTypes.contentType('.html'),
                    'Content-Length': Buffer.byteLength(finalPage),
                };

                resp.writeHead(200, headers);
                return resp.end(finalPage);
            });
        });
    }
};
