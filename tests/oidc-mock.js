// An OpenID Connect provider for the tests (not for anything else): it logs in every user without asking.
// The user is the login_hint of the authorization request (login.php?login_hint=bob passes it on), "alice"
// if there is none: subject "sub-<name>", e-mail "<name>@example.org" (verified), groups from GROUPS below.
//
//   node tests/oidc-mock.js [port]        (default 8001; the issuer is http://127.0.0.1:<port>)
//
// config.php of the application under test: $oidc_issuer = "http://127.0.0.1:8001"; $oidc_client_id = "todo";
// $oidc_client_secret = "test-secret"; $oidc_allow_http = true; (see tests/README.md)
//
// POST /control (JSON) changes what the next login gets, for the tests of failures (tests/auth.test.js):
//   {"idToken": {...claims to replace...}}   e.g. {"nonce": "wrong"}, {"aud": "other"}, {"exp": 0}
//   {"badSignature": true}                    signed with a key which is not in the key set
//   {"error": "access_denied"}                the authorization answers with this error
//   {"claims": {"bob": {...}}}                more claims for a user (e.g. groups), until reset
//   {"reset": true}                           everything back to normal
// GET /control returns the last logout request (for the logout test).
const http = require('node:http');
const crypto = require('node:crypto');

const PORT = Number(process.argv[2] || process.env.TODO_OIDC_PORT || 8001);
const ISSUER = `http://127.0.0.1:${PORT}`;
const CLIENT_ID = 'todo';
const CLIENT_SECRET = 'test-secret';
const GROUPS = { alice: ['todo-users', 'admins'], bob: ['todo-users'], carol: ['todo-users'], dave: ['todo-users'] };

const key = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const otherKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
// (a new key ID at each start: an application which cached the keys of an earlier start fetches them again)
const KID = 'test-key-' + crypto.randomBytes(4).toString('hex');
const jwk = { ...key.publicKey.export({ format: 'jwk' }), kid: KID, use: 'sig', alg: 'RS256' };

const codes = new Map();
let control = {};
let extraClaims = {};
let lastLogout = null;

const b64url = (data) => Buffer.from(data).toString('base64url');

function sign(claims, privateKey) {
    const input = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: KID })) + '.' + b64url(JSON.stringify(claims));
    return input + '.' + crypto.sign('sha256', Buffer.from(input), privateKey).toString('base64url');
}

function userClaims(name) {
    return {
        sub: 'sub-' + name,
        email: name + '@example.org',
        email_verified: true,
        name: name.charAt(0).toUpperCase() + name.slice(1),
        preferred_username: name,
        groups: GROUPS[name] || [],
        ...(extraClaims[name] || {}),
    };
}

function send(res, status, body, headers = {}) {
    const json = typeof body !== 'string';
    res.writeHead(status, { 'Content-Type': json ? 'application/json' : 'text/plain', 'Cache-Control': 'no-store', ...headers });
    res.end(json ? JSON.stringify(body) : body);
}

function redirect(res, url) {
    res.writeHead(302, { Location: url });
    res.end();
}

async function readBody(req) {
    let body = '';
    for await (const chunk of req) {
        body += chunk;
    }
    return body;
}

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, ISSUER);
    const q = url.searchParams;
    try {
        if (url.pathname === '/.well-known/openid-configuration') {
            return send(res, 200, {
                issuer: ISSUER,
                authorization_endpoint: ISSUER + '/authorize',
                token_endpoint: ISSUER + '/token',
                jwks_uri: ISSUER + '/jwks',
                userinfo_endpoint: ISSUER + '/userinfo',
                end_session_endpoint: ISSUER + '/logout',
                response_types_supported: ['code'],
                subject_types_supported: ['public'],
                id_token_signing_alg_values_supported: ['RS256'],
                token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
                code_challenge_methods_supported: ['S256'],
                authorization_response_iss_parameter_supported: true,
            });
        }
        if (url.pathname === '/jwks') {
            return send(res, 200, { keys: [jwk] });
        }
        if (url.pathname === '/authorize') {
            const redirectUri = q.get('redirect_uri');
            if (q.get('client_id') !== CLIENT_ID || !redirectUri || q.get('response_type') !== 'code'
                || q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge') || !q.get('nonce')) {
                return send(res, 400, 'invalid authorization request');
            }
            const back = new URL(redirectUri);
            back.searchParams.set('state', q.get('state') || '');
            back.searchParams.set('iss', ISSUER);
            if (control.error) {
                back.searchParams.set('error', control.error);
                return redirect(res, back.href);
            }
            const code = crypto.randomBytes(16).toString('hex');
            codes.set(code, {
                user: q.get('login_hint') || 'alice', nonce: q.get('nonce'),
                challenge: q.get('code_challenge'), redirectUri, created: Date.now(),
            });
            back.searchParams.set('code', code);
            return redirect(res, back.href);
        }
        if (url.pathname === '/token' && req.method === 'POST') {
            const form = new URLSearchParams(await readBody(req));
            const basic = 'Basic ' + Buffer.from(encodeURIComponent(CLIENT_ID) + ':' + encodeURIComponent(CLIENT_SECRET)).toString('base64');
            if (req.headers.authorization !== basic
                && !(form.get('client_id') === CLIENT_ID && form.get('client_secret') === CLIENT_SECRET)) {
                return send(res, 401, { error: 'invalid_client' });
            }
            const grant = codes.get(form.get('code'));
            codes.delete(form.get('code'));
            const verifier = form.get('code_verifier') || '';
            if (!grant || Date.now() - grant.created > 60000 || form.get('redirect_uri') !== grant.redirectUri
                || crypto.createHash('sha256').update(verifier).digest('base64url') !== grant.challenge) {
                return send(res, 400, { error: 'invalid_grant' });
            }
            const now = Math.floor(Date.now() / 1000);
            const claims = {
                iss: ISSUER, aud: CLIENT_ID, iat: now, exp: now + 300, nonce: grant.nonce,
                ...userClaims(grant.user), ...(control.idToken || {}),
            };
            const idToken = sign(claims, control.badSignature ? otherKey.privateKey : key.privateKey);
            return send(res, 200, { access_token: 'access-' + grant.user, token_type: 'Bearer', expires_in: 300, id_token: idToken });
        }
        if (url.pathname === '/userinfo') {
            const auth = req.headers.authorization || '';
            if (!auth.startsWith('Bearer access-')) {
                return send(res, 401, { error: 'invalid_token' });
            }
            return send(res, 200, userClaims(auth.slice('Bearer access-'.length)));
        }
        if (url.pathname === '/logout') {
            lastLogout = Object.fromEntries(q);
            const back = q.get('post_logout_redirect_uri');
            return back ? redirect(res, back) : send(res, 200, 'logged out');
        }
        if (url.pathname === '/control') {
            if (req.method === 'GET') {
                return send(res, 200, { lastLogout });
            }
            const change = JSON.parse(await readBody(req) || '{}');
            if (change.reset) {
                control = {};
                extraClaims = {};
                lastLogout = null;
            }
            if (change.claims) {
                extraClaims = { ...extraClaims, ...change.claims };
            }
            for (const name of ['idToken', 'badSignature', 'error']) {
                if (name in change) {
                    control[name] = change[name];
                }
            }
            return send(res, 200, { ok: true });
        }
        return send(res, 404, 'not found');
    } catch (e) {
        return send(res, 500, String(e));
    }
});

server.listen(PORT, '127.0.0.1', () => {
    console.log(`OIDC mock provider: ${ISSUER}`);
});
