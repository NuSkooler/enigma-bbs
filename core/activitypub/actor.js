/* jslint node: true */
'use strict';

//  ENiGMA½
const { Errors } = require('../enig_error.js');
const UserProps = require('../user_property');
const Endpoints = require('./endpoint');
const {
    handleFromSubject,
    normalizeHandle,
    isValidLink,
    signedFetchOptions,
    fetchSignOptions,
} = require('./util');
const Log = require('../logger').log;
const Logger = require('../logger');

//  Logger.log is set at startup; read it when logging, not at require time
const warnLog = (obj, msg) => Logger.log && Logger.log.warn(obj, msg);
//  called through the module objects, so tests can stand in for the network
const WebFinger = require('../webfinger');
const EnigAssert = require('../enigma_assert');
const ActivityPubSettings = require('./settings');
const ActivityPubObject = require('./object');
const { ActivityStreamMediaType, Collections } = require('./const');
const Config = require('../config').get;
const { stripAllControlCodes } = require('../string_util');

//  deps
const _ = require('lodash');
const { encode } = require('html-entities');
const mimeTypes = require('mime-types');
const HttpUtil = require('../http_util.js');
const moment = require('moment');
const paths = require('path');
const { domainToASCII } = require('url');
const Collection = require('./collection.js');
const { actorIdFromKeyId, sameHost, verifyFetchedActorId } = require('./security.js');
const FetchBudget = require('./fetch_budget.js');
const { NegativeCache } = require('./negative_cache.js');

//  failed remote lookups, by (id, keyId, ...): see _fromIdOrKeyId
const ActorLookupFailures = new NegativeCache();

const ActorCacheExpiration = moment.duration(15, 'days');
const ActorCacheMaxAgeDays = 125; // hasn't been used in >= 125 days, nuke it.

// default context for Actor's
const DefaultContext = ActivityPubObject.makeContext(['https://w3id.org/security/v1'], {
    toot: 'http://joinmastodon.org/ns#',
    discoverable: 'toot:discoverable',
    manuallyApprovesFollowers: 'as:manuallyApprovesFollowers',
});

// https://www.w3.org/TR/activitypub/#actor-objects
module.exports = class Actor extends ActivityPubObject {
    constructor(obj, withContext = DefaultContext) {
        super(obj, withContext);
    }

    isValid() {
        if (!super.isValid()) {
            return false;
        }

        if (!Actor.WellKnownActorTypes.includes(this.type)) {
            return false;
        }

        const linksValid = Actor.WellKnownLinkTypes.every(l => {
            // must be valid if present & non-empty
            if (this[l] && !isValidLink(this[l])) {
                return false;
            }
            return true;
        });

        if (!linksValid) {
            return false;
        }

        return true;
    }

    static fromJsonString(s) {
        const obj = ActivityPubObject.fromJsonString(s);
        return new Actor(obj);
    }

    static get WellKnownActorTypes() {
        return ['Person', 'Group', 'Organization', 'Service', 'Application'];
    }

    static get WellKnownLinkTypes() {
        return [
            Collections.Inbox,
            Collections.Outbox,
            Collections.Following,
            Collections.Followers,
        ];
    }

    static fromLocalUser(user, cb) {
        const userActorId = user.getProperty(UserProps.ActivityPubActorId);
        if (!userActorId) {
            return cb(
                Errors.MissingProperty(
                    `User missing '${UserProps.ActivityPubActorId}' property`
                )
            );
        }

        const userSettings = ActivityPubSettings.fromUser(user);

        //  Local auto-generated avatar paths follow /_enig/users/{user}/avatar/{file}.
        //  When a stored URL matches this pattern, rebuild it from the current base URL
        //  using the deterministic filename (user-avatar-{userId}.png) so that domain
        //  changes (e.g. ngrok rotation) are reflected without re-conditioning, and any
        //  stored filename corruption is bypassed.
        //  External/custom URLs (anything else) are used verbatim.
        const localAvatarRe = new RegExp(
            `/users/${_.escapeRegExp(user.username)}/avatar/`
        );

        const addImage = (o, t) => {
            const storedUrl = userSettings[t];
            if (storedUrl) {
                let url = storedUrl;
                if (localAvatarRe.test(storedUrl)) {
                    //  Use the deterministic local filename rather than whatever
                    //  may be stored (avoids stale domains and filename corruption).
                    const localFn = `user-avatar-${user.userId}.png`;
                    url = Endpoints.avatar(user, localFn);
                }
                const fn = paths.basename(url);
                const mt =
                    mimeTypes.contentType(fn) || mimeTypes.contentType('dummy.png');
                if (mt) {
                    o[t] = {
                        mediaType: mt,
                        type: 'Image',
                        url,
                    };
                }
            }
        };

        //  The signature is user-supplied and ends up in a public, federated
        //  object, so it gets the same treatment as a message body: strip every
        //  control code, then HTML-encode. The encode() was previously missing
        //  here -- the options object was being passed as a second argument to
        //  stripMciColorCodes(), which takes only one and silently ignored it,
        //  so summaries shipped unencoded and still carrying escapes.
        const summary = encode(
            stripAllControlCodes(user.getProperty(UserProps.AutoSignature) || ''),
            { mode: 'nonAsciiPrintable' }
        );

        const obj = {
            id: userActorId,
            type: 'Person',
            preferredUsername: user.username,
            name: userSettings.showRealName
                ? user.getSanitizedName('real')
                : user.username,
            endpoints: {
                sharedInbox: Endpoints.sharedInbox(),
            },
            inbox: Endpoints.inbox(user),
            outbox: Endpoints.outbox(user),
            followers: Endpoints.followers(user),
            following: Endpoints.following(user),
            summary,
            url: Endpoints.profile(user),
            manuallyApprovesFollowers: userSettings.manuallyApprovesFollowers,
            discoverable: userSettings.discoverable,
            // :TODO: we can start to define BBS related stuff with the community perhaps
            // attachment: [
            //     {
            //         name: 'SomeNetwork Address',
            //         type: 'PropertyValue',
            //         value: 'Mateo@21:1/121',
            //     },
            // ],

            //  :TODO: re-enable once a spec is defined; board should prob be a object with connection info, etc.
            // bbsInfo: {
            //     boardName: Config().general.boardName,
            //     memberSince: user.getProperty(UserProps.AccountCreated),
            //     affiliations: user.getProperty(UserProps.Affiliations) || '',
            // },
        };

        addImage(obj, 'icon');
        addImage(obj, 'image');

        const publicKeyPem = user.getProperty(UserProps.PublicActivityPubSigningKey);
        if (!_.isEmpty(publicKeyPem)) {
            obj.publicKey = {
                id: userActorId + '#main-key',
                owner: userActorId,
                publicKeyPem,
            };

            EnigAssert(
                !_.isEmpty(user.getProperty(UserProps.PrivateActivityPubSigningKey)),
                'User has public key but no private key!'
            );
        } else {
            Log.warn(
                { username: user.username },
                `No public key (${UserProps.PublicActivityPubSigningKey}) for user "${user.username}"`
            );
        }

        return cb(null, new Actor(obj));
    }

    //  fromUser is optional; when supplied the remote actor fetch is HTTP-signed.
    //  Some strict servers (e.g. GoToSocial) require signatures on GET requests.
    //
    //  options.deferCache: a fresh fetch is not written to the actor cache;
    //  cb(err, actor, subject, fresh) gets fresh = true and the caller
    //  writes it (Collection.addActor) once it trusts it. The inbox does so
    //  only after the signature checks out (#966).
    //
    static fromId(id, fromUser, cb, options) {
        //  Support legacy two-arg call: fromId(id, cb)
        if (typeof fromUser === 'function') {
            options = cb;
            cb = fromUser;
            fromUser = null;
        }

        return Actor._fromIdOrKeyId(id, null, fromUser, cb, options);
    }

    //  For a search a user typed: a URL may be a profile page (say
    //  https://host/@alice) rather than the actor id, so the actor found for
    //  it need only be on the URL's host. Everything else uses fromId(),
    //  where an actor looked up by URL must be the actor at that URL.
    static fromSearch(query, fromUser, cb) {
        return Actor._fromIdOrKeyId(query, null, fromUser, cb, { alias: true });
    }

    //  The actor that owns an HTTP signature's |keyId|. Fetches the actor id
    //  derived from the keyId; a server that answers with an actor of another
    //  id only points at it (see _fromRemoteQuery).
    //  options as for fromId()
    static fromKeyId(keyId, cb, options) {
        const id = actorIdFromKeyId(keyId);
        if (!id) {
            return cb(Errors.Invalid(`Invalid keyId "${keyId}"`));
        }
        return Actor._fromIdOrKeyId(id, keyId, null, cb, options);
    }

    static _fromIdOrKeyId(id, keyId, fromUser, cb, options) {
        options = options || {};
        let delivered = false;
        const callback = (e, a, s, fresh) => {
            if (!delivered) {
                delivered = true;
                return cb(e, a, s, fresh);
            }
        };

        if (!_.isString(id) || !id) {
            return cb(Errors.Invalid('Invalid Actor ID'));
        }

        //  An actor looked up by URL is the actor at that URL: another one
        //  would be cached and shown in its place. For a keyId, the actor a
        //  key URL points at lists that keyId as its key (_fromRemoteQuery).
        const byUrl = /^https?:\/\//i.test(id);
        const isActorFor = actor =>
            !byUrl ||
            actor.id === id ||
            (keyId && _.get(actor, 'publicKey.id') === keyId) ||
            (options.alias && sameHost(actor.id, id));

        //  A failed remote lookup is not repeated for a while (#966). Keyed
        //  by everything that changes what is fetched or accepted: a
        //  failure for one keyId must not block a plain fromId(id) or
        //  another keyId, and an unsigned fetch a strict server refuses
        //  must not block a signed one (who signs: a user, the instance
        //  actor, or nobody while the instance key does not exist yet).
        const failureKey = JSON.stringify([
            id,
            keyId || null,
            Actor._signerKind(fromUser),
            !!options.alias,
        ]);
        //  taken before anything is looked up, so a refusal made under a
        //  config that was reloaded meanwhile is not remembered; a refresh
        //  of a cached actor is covered too
        const failureToken = ActorLookupFailures.token();
        const failed = err => {
            ActorLookupFailures.set(failureKey, err, failureToken);
            return callback(err);
        };

        Actor._fromCache(id, (err, actor, subject, needsRefresh) => {
            if (!err && !isActorFor(actor)) {
                err = Errors.DoesNotExist(`No cached Actor at ${id}`);
            }
            const cacheHit = !err;
            if (cacheHit) {
                // cache hit
                callback(null, actor, subject);

                if (!needsRefresh) {
                    return;
                }
            } else {
                const remembered = ActorLookupFailures.get(failureKey);
                if (remembered) {
                    return callback(remembered);
                }
            }

            //  Cache miss or needs refreshed; Try to do so now
            const onFetched = (err, actor, webFingerRes) => {
                if (err) {
                    return failed(err);
                }

                if (!isActorFor(actor)) {
                    warnLog(
                        { requested: id, actorId: actor.id },
                        'Refusing an actor found for another URL'
                    );
                    return failed(
                        Errors.ValidationFailed(
                            `The actor found for ${id} is ${actor.id}`
                        )
                    );
                }
                ActorLookupFailures.delete(failureKey);

                //  a handle only once confirmed; otherwise the actor's id,
                //  as when there is no subject at all
                Actor._confirmedHandle(actor, id, webFingerRes, handle => {
                    const subject = handle ? `@${handle}` : actor.id; // e.g. @Username@host.com

                    //  a fresh fetch the caller will cache itself, once it
                    //  trusts it; a refresh of a cached actor is written now
                    if (options.deferCache && !cacheHit) {
                        return callback(null, actor, subject, true);
                    }

                    // deliver result to caller
                    callback(null, actor, subject);

                    //  nothing fetched while handling an inbox POST that ran
                    //  over its fetch budget is cached: a refused lookup (a
                    //  WebFinger, say) may have left it incomplete
                    if (FetchBudget.exceeded()) {
                        return;
                    }

                    // cache our entry
                    Collection.addActor(actor, subject, err => {
                        if (err) {
                            //  :TODO: Log me
                        }
                    });
                });
            };

            //  A refresh is background work: the caller has its answer
            //  already, so an inbox POST is not failed by a refresh the
            //  fetch budget refuses (it is still budgeted)
            if (cacheHit) {
                return FetchBudget.background(() =>
                    Actor._fromWebFinger(id, fromUser, keyId, onFetched)
                );
            }
            return Actor._fromWebFinger(id, fromUser, keyId, onFetched);
        });
    }

    //
    //  The "user@host" handle |actor| may be shown and looked up as, or null.
    //  A WebFinger subject is taken on the word of both sides, as Mastodon
    //  does (ProcessAccountService#check_webfinger!): the actor's own host
    //  (for preferredUsername@actor-host, or the actor's FEP-2c59 webfinger
    //  property) must name the handle, and the handle's host must point it
    //  back at this actor id. Otherwise any server could claim
    //  alice@good.example for its own actor, or relabel someone else's.
    //
    //  query, queryRes — the WebFinger lookup that found the actor, reused
    //                    when it is one of the two above
    //
    static _confirmedHandle(actor, query, queryRes, cb) {
        //  Keep WebFinger requests as supplied, but compare IDNs in ASCII.
        //  The self link below must still match the actor id exactly.
        const key = handle => normalizeHandle(handle, domainToASCII)?.toLowerCase();
        let actorHost;
        try {
            actorHost = new URL(actor.id).host;
        } catch {
            return cb(null);
        }
        const start =
            handleFromSubject(actor.webfinger) ||
            (_.isString(actor.preferredUsername) &&
                handleFromSubject(`${actor.preferredUsername}@${actorHost}`));
        const startKey = key(start);
        if (!startKey) {
            return cb(null);
        }

        const queryKey = queryRes && key(query);
        const finger = (handle, handleKey, next) => {
            if (queryKey === handleKey) {
                return next(queryRes);
            }
            WebFinger.queryWebFinger(`@${handle}`, (err, res) => next(err ? null : res));
        };
        const pointsHere = res => Actor._activityLinkHref(res) === actor.id;

        finger(start, startKey, res => {
            const named = res && handleFromSubject(res.subject);
            const namedKey = key(named);
            if (!namedKey) {
                return cb(null);
            }
            if (namedKey === startKey) {
                return cb(pointsHere(res) ? normalizeHandle(named) : null);
            }
            //  the actor's host names a handle elsewhere (a split domain):
            //  that host must agree
            finger(named, namedKey, res => {
                const again = res && handleFromSubject(res.subject);
                if (key(again) === namedKey && pointsHere(res)) {
                    return cb(normalizeHandle(named));
                }
                warnLog(
                    { actorId: actor.id, subject: named },
                    'WebFinger subject not confirmed by its host; not using it'
                );
                return cb(null);
            });
        });
    }

    static _activityLinkHref(res) {
        const links = res && res.links;
        if (!Array.isArray(links)) {
            return null;
        }
        const link = links.find(
            l => l && l.type === ActivityStreamMediaType && l.href?.length > 0
        );
        return link ? link.href : null;
    }

    static actorCacheMaintenanceTask(args, cb) {
        const enabled = _.get(
            Config(),
            'contentServers.web.handlers.activityPub.enabled'
        );
        if (!enabled) {
            return;
        }

        Collection.removeExpiredActors(ActorCacheMaxAgeDays, err => {
            if (err) {
                Log.error('Failed removing expired Actor items');
            }

            return cb(null); // always non-fatal
        });
    }

    //  Who a remote lookup for |fromUser| is signed as (see fetchSignOptions)
    static _signerKind(fromUser) {
        if (signedFetchOptions(fromUser)) {
            return 'user';
        }
        return fetchSignOptions(null) ? 'instance' : 'none';
    }

    static _fromRemoteQuery(id, fromUser, keyId, cb) {
        const reqOpts = {
            headers: {
                Accept: ActivityStreamMediaType,
            },
        };

        //  Signed, as strict servers (GoToSocial, Mastodon with authorized
        //  fetch, and Mastodon 5.0 for actor documents by default) refuse an
        //  unsigned actor fetch: as the local user when one was given,
        //  otherwise as the instance actor (#966)
        const sign = fetchSignOptions(fromUser);
        if (sign) {
            reqOpts.sign = sign;
        }

        HttpUtil.getJson(
            id,
            {
                ...reqOpts,
                timeout: 15000,
                validContentTypes: [
                    ActivityStreamMediaType,
                    'application/json',
                    'application/ld+json',
                ],
            },
            (err, actor, res) => {
                if (err) {
                    return cb(err);
                }

                //  signed GETs do not follow redirects; follow-redirects sets
                //  responseUrl to where an unsigned one ended up
                const fetchedUrl = (res && res.responseUrl) || id;

                //  Some servers answer a key URL with the actor that owns the
                //  key. That is only a pointer, as in Mastodon's
                //  fetch_resource: the actor is fetched from its own URL, and
                //  its own document must list this keyId as its key.
                //  Otherwise any JSON on the host could name an actor and
                //  give it a key.
                if (
                    keyId &&
                    actor &&
                    _.isString(actor.id) &&
                    actor.id !== id &&
                    sameHost(fetchedUrl, id) &&
                    sameHost(actor.id, id)
                ) {
                    return Actor._fromRemoteQuery(
                        actor.id,
                        fromUser,
                        null,
                        (err, owner) => {
                            if (err) {
                                return cb(err);
                            }
                            if (_.get(owner, 'publicKey.id') !== keyId) {
                                warnLog(
                                    { keyId, actorId: owner.id },
                                    'Refusing keyId: the actor it points at does not list it'
                                );
                                return cb(
                                    Errors.ValidationFailed(
                                        `The actor ${owner.id} does not list the key ${keyId}`
                                    )
                                );
                            }
                            return cb(null, owner);
                        }
                    );
                }

                const reason = verifyFetchedActorId(actor, id, fetchedUrl);
                if (reason) {
                    warnLog(
                        { requestedUrl: id, fetchedUrl, actorId: actor && actor.id },
                        `Refusing fetched Actor: ${reason}`
                    );
                    return cb(Errors.ValidationFailed(reason));
                }

                actor = new Actor(actor);

                if (!actor.isValid()) {
                    return cb(Errors.Invalid('Invalid Actor'));
                }

                return cb(null, actor);
            }
        );
    }

    static _fromCache(actorIdOrSubject, cb) {
        Collection.actor(actorIdOrSubject, (err, actor, info) => {
            if (err) {
                return cb(err);
            }

            const needsRefresh = moment().isAfter(
                moment(info.timestamp).add(ActorCacheExpiration)
            );

            actor = new Actor(actor);
            if (!actor.isValid()) {
                return cb(Errors.Invalid('Failed to create Actor object'));
            }

            return cb(null, actor, info.subject, needsRefresh);
        });
    }

    static _fromWebFinger(actorQuery, fromUser, keyId, cb) {
        WebFinger.queryWebFinger(actorQuery, (err, res, answeredBy) => {
            if (err) {
                return cb(err);
            }

            // we need a link with 'application/activity+json'
            if (!Array.isArray(res.links)) {
                return cb(Errors.DoesNotExist('No "links" object in WebFinger response'));
            }

            const href = Actor._activityLinkHref(res);
            if (!href) {
                return cb(
                    Errors.DoesNotExist('No Activity link found in WebFinger response')
                );
            }

            //  A handle's domain owns its namespace, so it may point at an
            //  actor on another host (a split domain with a static WebFinger
            //  document); the actor fetched must still be the one at that
            //  URL. A lookup by actor URL is answered by that URL's own host,
            //  for its own actors only: a redirect to another host would let
            //  the queried host pick who answers.
            const byUrl = /^https?:\/\//i.test(actorQuery);
            if (
                byUrl &&
                (!answeredBy ||
                    !sameHost(answeredBy, actorQuery) ||
                    !sameHost(href, actorQuery))
            ) {
                warnLog(
                    { actorQuery, href, answeredBy },
                    'Refusing WebFinger link to an actor on another host'
                );
                return cb(
                    Errors.ValidationFailed(
                        `WebFinger for "${actorQuery}" links to an actor on another host`
                    )
                );
            }

            // we can now query the href value for an Actor
            return Actor._fromRemoteQuery(href, fromUser, keyId, (err, actor) => {
                return cb(err, actor, res);
            });
        });
    }
};
