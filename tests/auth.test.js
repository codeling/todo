const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { OIDC } = require('./lib');

// The guard of the application: HTTPS only, and nothing without a login (pages are sent to login.php, endpoints
// answer 401). The PHP test servers only speak HTTP, so the configuration trusts the header of a TLS proxy and
// most requests carry it.
// These tests start their own PHP servers on a copy of the application: the guard rejects requests before the
// database is used, so no database is needed here (the login itself is tested by tests/login.test.js). login.php
// asks the provider of the tests (tests/oidc-mock.js), which has to run.
const ROOT = path.join(__dirname, '..');

function freePort() {
    return new Promise((resolve) => {
        const srv = net.createServer().listen(0, '127.0.0.1', () => {
            const { port } = srv.address();
            srv.close(() => resolve(port));
        });
    });
}

async function startServer(dir, args = []) {
    const port = await freePort();
    // (its output, with what the application logs: error_log() goes there)
    const proc = spawn('php', ['-S', '127.0.0.1:' + port, '-t', dir, ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let output = '';
    proc.stderr.on('data', (chunk) => { output += chunk; });
    const base = 'http://127.0.0.1:' + port;
    const log = () => output;
    for (let i = 0; i < 50; i++) {
        try { await fetch(base + '/logged-out.php'); return { base, proc, log }; } catch (e) { /* not up yet */ }
        await new Promise((r) => setTimeout(r, 100));
    }
    proc.kill();
    throw new Error('PHP server did not start');
}

let dir;
const servers = [];
test.before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-auth-'));
    fs.cpSync(ROOT, dir, { recursive: true, filter: (src) => !/[\\/](node_modules|\.git)([\\/]|$)/.test(src) });
    fs.writeFileSync(path.join(dir, 'config.php'),
        '<?php\n$db_host = "127.0.0.1"; $db_user = "x"; $db_password = "x"; $db_database = "x";\n$language = "en-US";\n' +
        '$trust_forwarded_proto = true;\n' +
        `$oidc_issuer = "${OIDC}"; $oidc_client_id = "todo"; $oidc_client_secret = "test-secret"; $oidc_allow_http = true;\n`);
});
test.after(() => {
    servers.forEach((s) => s.proc.kill());
    fs.rmSync(dir, { recursive: true, force: true });
});

// a copy of the application with more settings in config.php; removed after the test
function copyWith(t, settings) {
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-auth-copy-'));
    fs.cpSync(dir, copy, { recursive: true });
    fs.appendFileSync(path.join(copy, 'config.php'), settings);
    t.after(() => fs.rmSync(copy, { recursive: true, force: true }));
    return copy;
}

async function server(serverDir = dir) {
    const srv = await startServer(serverDir);
    servers.push(srv);
    return srv;
}

const HTTPS = { 'X-Forwarded-Proto': 'https' };
const pages = ['index.php', 'statistics.php', 'lang-js.php'];
const endpoints = ['queries/query-lists.php', 'queries/query-todos.php?list_id=1'];

test('pages without a login are sent to the login, with the way back', async () => {
    const srv = await server();
    for (const page of pages) {
        const res = await fetch(srv.base + '/' + page, { headers: HTTPS, redirect: 'manual' });
        assert.equal(res.status, 302, page);
        assert.equal(res.headers.get('location'), '/login.php?return=' + encodeURIComponent('/' + page), page);
    }
    const res = await fetch(srv.base + '/index.php?list=2', { headers: HTTPS, redirect: 'manual' });
    assert.equal(res.headers.get('location'), '/login.php?return=' + encodeURIComponent('/index.php?list=2'));
});

test('endpoints without a login answer 401 with the address of the login', async () => {
    const srv = await server();
    for (const endpoint of endpoints) {
        const res = await fetch(srv.base + '/' + endpoint, { headers: HTTPS });
        assert.equal(res.status, 401, endpoint);
        assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8', endpoint);
        assert.deepEqual(await res.json(), { error: 'Your login has expired: please log in again.', login: '/login.php' }, endpoint);
    }
    // a modifying request is refused for the missing login, before its CSRF token is looked at
    const post = await fetch(srv.base + '/queries/trash.php', { method: 'POST', headers: HTTPS });
    assert.equal(post.status, 401);
});

test('a session cookie the server did not create is no login', async () => {
    const srv = await server();
    const res = await fetch(srv.base + '/queries/query-lists.php', { headers: { ...HTTPS, Cookie: 'todo_session=forged0123456789abcdef' } });
    assert.equal(res.status, 401);
});

test('requests over plain HTTP are rejected', async () => {
    const srv = await server();
    for (const page of [...pages, ...endpoints, 'login.php', 'oidc-callback.php', 'logout.php', 'logged-out.php']) {
        const res = await fetch(srv.base + '/' + page, { redirect: 'manual' });
        assert.equal(res.status, 403, page);
        assert.match(await res.text(), /only available over HTTPS/, page);
    }
});

test('a client claiming TLS is not believed unless configured', async (t) => {
    const srv = await server(copyWith(t, '$trust_forwarded_proto = false;\n'));
    const res = await fetch(srv.base + '/login.php', { headers: HTTPS, redirect: 'manual' });
    assert.equal(res.status, 403);
    assert.match(await res.text(), /only available over HTTPS/);
});

test('algorithms of $oidc_algorithms which are not supported, or not offered by the provider, stop the login', async (t) => {
    // (the mock offers RS256 and ES384; nothing reaches the database before the provider's answer)
    for (const [algorithms, log] of [['"PS256"', /unsupported algorithms PS256/], ['"rs256"', /unsupported algorithms rs256/],
        ['"ES512, EdDSA"', /signs ID tokens with RS256, ES384, none of the accepted algorithms ES512, EdDSA/]]) {
        const srv = await server(copyWith(t, `$oidc_algorithms = ${algorithms};\n`));
        const res = await fetch(srv.base + '/login.php', { redirect: 'manual', headers: HTTPS });
        assert.equal(res.status, 503, algorithms);
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.match(srv.log(), log);
    }
    const srv = await server(copyWith(t, '$oidc_algorithms = array("ES384");\n'));
    const res = await fetch(srv.base + '/login.php', { redirect: 'manual', headers: HTTPS });
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /^http:\/\/127\.0\.0\.1:8001\/authorize\?/);
});

test('the HTTPS check can be switched off explicitly in config.php', async (t) => {
    const srv = await server(copyWith(t, '$require_https = false;\n'));
    const res = await fetch(srv.base + '/index.php', { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /^\/login\.php\?return=/);
});

test('requests without a login get neither a session nor the PHP version', async () => {
    const srv = await server();
    for (const [page, method] of [['index.php', 'GET'], ['queries/trash.php', 'POST'], ['lang-js.php', 'GET'],
        ['logged-out.php', 'GET'], ['oidc-callback.php?code=x&state=y', 'GET']]) {
        const res = await fetch(srv.base + '/' + page, { method, headers: HTTPS, redirect: 'manual' });
        assert.equal(res.headers.get('set-cookie'), null, page);
        assert.equal(res.headers.get('x-powered-by'), null, page);
    }
});

test('a callback without a login started here is refused', async () => {
    const srv = await server();
    const res = await fetch(srv.base + '/oidc-callback.php?code=x&state=y', { headers: HTTPS });
    assert.equal(res.status, 400);
    const html = await res.text();
    assert.match(html, /The login could not be completed/);
    assert.match(html, /href="\/login\.php\?return=%2F"/);
});

test('login.php sends the browser to the provider (PKCE, nonce, state)', async () => {
    const srv = await server();
    const res = await fetch(srv.base + '/login.php?login_hint=bob', { headers: HTTPS, redirect: 'manual' });
    assert.equal(res.status, 302);
    const url = new URL(res.headers.get('location'));
    assert.equal(url.origin + url.pathname, OIDC + '/authorize');
    const q = url.searchParams;
    assert.equal(q.get('client_id'), 'todo');
    assert.equal(q.get('response_type'), 'code');
    assert.equal(q.get('redirect_uri'), srv.base.replace('http:', 'https:') + '/oidc-callback.php');
    assert.equal(q.get('code_challenge_method'), 'S256');
    assert.match(q.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
    assert.ok(q.get('state').length >= 22 && q.get('nonce').length >= 22);
    assert.deepEqual(q.get('scope').split(' ').sort(), ['email', 'openid', 'profile']);
    assert.equal(q.get('login_hint'), 'bob');
    // the pending login is kept in the session, whose cookie is sent back from the provider (Lax)
    const cookie = res.headers.get('set-cookie');
    assert.match(cookie, /^todo_session=/);
    assert.match(cookie, /; secure/i);
    assert.match(cookie, /; HttpOnly/i);
    assert.match(cookie, /; SameSite=Lax/i);
});

test('a provider which cannot be reached gives a message, not an error', async (t) => {
    const port = await freePort();
    const srv = await server(copyWith(t, `$oidc_issuer = "http://127.0.0.1:${port}";\n`));
    const res = await fetch(srv.base + '/login.php?return=%2Fstatistics.php', { headers: HTTPS, redirect: 'manual' });
    assert.equal(res.status, 503);
    const html = await res.text();
    assert.match(html, /The login service cannot be reached/);
    assert.match(html, /href="\/login\.php\?return=%2Fstatistics\.php"/);
});

test('X-Forwarded-Proto is only believed if configured', async (t) => {
    // concerns the cookie, so the HTTPS requirement is switched off here
    const plain = await server(copyWith(t, '$trust_forwarded_proto = false;\n$require_https = false;\n'));
    const cookie = async (srv, headers) => (await fetch(srv.base + '/login.php', { headers, redirect: 'manual' })).headers.get('set-cookie');
    assert.doesNotMatch(await cookie(plain, HTTPS), /secure/i);
    const trusting = await server(copyWith(t, '$require_https = false;\n'));
    assert.match(await cookie(trusting, HTTPS), /; secure/i);
    assert.doesNotMatch(await cookie(trusting, {}), /secure/i);
});

test('config.php can be kept elsewhere (TODO_CONFIG)', async (t) => {
    const moved = copyWith(t, '');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-cfg-'));
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    fs.renameSync(path.join(moved, 'config.php'), path.join(outside, 'config.php'));
    process.env.TODO_CONFIG = path.join(outside, 'config.php');
    try {
        const srv = await server(moved);
        // (the provider's address comes from config.php)
        const res = await fetch(srv.base + '/login.php', { headers: HTTPS, redirect: 'manual' });
        assert.equal(res.status, 302);
        assert.ok(res.headers.get('location').startsWith(OIDC + '/authorize?'));
    } finally {
        delete process.env.TODO_CONFIG;
    }
});
