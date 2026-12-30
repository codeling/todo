# php-webauth

Authentication building blocks for small PHP web apps without a framework, shared by
[W2](https://github.com/codeling/w2wiki) and [todo](https://github.com/codeling/todo).
No dependencies, PHP 8.1+, one `require_once`.

| class | what it does |
|-------|--------------|
| `WebAuth\ServerAuth` | guard for apps which leave the login to the web server (HTTP Basic authentication, or a reverse proxy with single sign-on): rejects requests not made over HTTPS or without `REMOTE_USER` |
| `WebAuth\Https` | whether a request came in over HTTPS (`X-Forwarded-Proto` only when explicitly trusted) |
| `WebAuth\Session` | parameters of the session cookie (`Secure` over HTTPS, `HttpOnly`, `SameSite`) |
| `WebAuth\Csrf` | tokens against cross-site request forgery |
| `WebAuth\Ip` | IP allowlists: single addresses, CIDR ranges (IPv4 and IPv6), prefixes like `10.0.` |
| `WebAuth\ClientAddress` | the address of the client, behind trusted reverse proxies (`X-Forwarded-For`) |
| `WebAuth\Password` | check a single password against a `password_hash()` hash (or a plain or legacy SHA-1 value) |
| `WebAuth\LoginThrottle` | throttling of failed logins per client and overall, with records in a folder |
| `WebAuth\Oidc` | login with OpenID Connect (authorization code flow with PKCE): Keycloak, Authentik, Authelia, Pocket ID, ... |
| `WebAuth\Jwt` | verification of signed JSON Web Tokens with a JSON Web Key Set (RS256/384/512, ES256/384/512, EdDSA) |

## Including it in an app

As a [git subtree](https://git-scm.com/book/en/v2/Git-Tools-Advanced-Merging#_subtree_merge) in the
folder `webauth/`. The files then are a normal part of the app's repository, so clones, downloaded
archives and container builds contain them without further steps:

```sh
git subtree add  --prefix=webauth https://github.com/codeling/php-webauth.git main --squash
# later, to update:
git subtree pull --prefix=webauth https://github.com/codeling/php-webauth.git main --squash
```

Change the library in this repository, not in the copies: a change made in an app's copy is
overwritten by the next `subtree pull` (unless it is sent back with `git subtree push`).

Then, in the app:

```php
require_once __DIR__ . '/webauth/webauth.php';
```

With Composer, require `codeling/php-webauth` (as a `vcs` repository); the classes are autoloaded.

**Don't make the folder reachable from the web.** Its `.htaccess` denies everything for Apache;
for nginx add `location ^~ /webauth/ { deny all; }` (with the path of the app).

## Authentication by the web server

The app has no login of its own (or an optional one) and relies on the web server.

1. **The web server** asks for the password and serves only over HTTPS: see
   `samples/htaccess.sample` (Apache) or `samples/nginx.conf.sample` (nginx). Instead of Basic
   authentication, a reverse proxy with single sign-on (e.g. Authelia, authentik, oauth2-proxy) can
   authenticate the user, as long as the web server in front of PHP turns that into `REMOTE_USER`.
2. **`ServerAuth::guard()`** is the safety net behind it. Call it at the top of **every** PHP file
   that can be requested directly. It stops every request which did not arrive over HTTPS or which
   the web server did not authenticate. So a missing or ignored web server setting (a disabled
   `AllowOverride`, a copied config without the auth lines, ...) does not leave the app open.

```php
$user = WebAuth\ServerAuth::guard();   // stops with 403 unless HTTPS and authenticated
```

`$user` is the name of the authenticated user, in case the app wants to use it.
`ServerAuth::user($_SERVER)` returns it without any checks.

| option                  | default        | meaning |
|-------------------------|----------------|---------|
| `require_https`         | `true`         | reject requests which did not arrive over HTTPS |
| `require_auth`          | `true`         | reject requests without an authenticated user |
| `trust_forwarded_proto` | `false`        | accept `X-Forwarded-Proto: https` as HTTPS, see below |
| `hsts`                  | `true`         | send `Strict-Transport-Security` on HTTPS requests |
| `log_prefix`            | `'webauth'`    | prefix of the error log messages |
| `messages`              | English texts  | `['https' => ..., 'auth' => ...]`, shown to the client as plain text |

Turn `require_https` / `require_auth` off only for local development or tests (e.g. with PHP's
built-in server, which does no authentication and no TLS), for instance from a setting in the app's
config file.

Notes:

- Only `REMOTE_USER` (or `REDIRECT_REMOTE_USER`, set after an internal redirect) counts as
  authenticated. The web server sets it after checking the credentials; a client cannot forge it with
  an `Authorization` header or a header such as `Remote-User`. The guard itself does not check
  passwords.
- Behind a proxy which terminates TLS, the app sees plain HTTP. Preferably let the web server set
  `HTTPS` for the requests of that proxy only (`SetEnvIfExpr` in Apache, see `samples/htaccess.sample`;
  `fastcgi_param HTTPS on;` in nginx). Alternatively set `trust_forwarded_proto` to `true`, but only if
  the app can be reached solely through a proxy which always overwrites `X-Forwarded-Proto`: any client
  can send that header itself. It only affects the HTTPS check, never the authentication.
- Rejected requests are written to the error log at most once per minute, so scanners cannot fill it.
- Basic authentication has no limit for wrong passwords: use fail2ban, `mod_evasive` or `limit_req`
  in nginx (see the samples).

## A login of the app's own

For apps which ask for a password themselves (one password, no user accounts), as W2 does:

```php
session_set_cookie_params(WebAuth\Session::cookieParams($_SERVER, 30 * 86400));
ini_set('session.use_strict_mode', '1');
session_start();
$_SESSION['csrf_token'] ??= WebAuth\Csrf::newToken();

if (isset($_POST['password'])) {
    $folder = WebAuth\LoginThrottle::defaultFolder('myapp-login', __DIR__);
    $client = WebAuth\ClientAddress::get($_SERVER, $trustedProxies);
    $limits = WebAuth\LoginThrottle::DEFAULT_LIMITS;
    if (!WebAuth\Csrf::isValid($_SESSION['csrf_token'], $_POST['csrf_token'] ?? null)) {
        // session expired: show the form again
    } elseif (($wait = WebAuth\LoginThrottle::start($folder, $client, time(), $limits)) !== 0) {
        // -1: the folder can't be used (log it, answer 503); otherwise 429 with Retry-After: $wait
    } elseif (WebAuth\Password::verify($_POST['password'], PASSWORD_HASH)) {
        WebAuth\LoginThrottle::succeeded($folder, $client, $limits);
        session_regenerate_id(true);   // prevent session fixation
        $_SESSION['logged_in'] = true;
        $_SESSION['csrf_token'] = WebAuth\Csrf::newToken();
    }
}
```

- `Password::verify($password, $hash, $plain = '')` checks against a `password_hash()` hash, or, if
  the hash is empty, against a plain text password. Unsalted SHA-1 hashes are still accepted but
  deprecated (`Password::isLegacyHash()`): offer the user a `password_hash()` hash after a successful
  login.
- `LoginThrottle::start()` counts every attempt right away, so parallel requests cannot make more
  guesses than allowed. A client is locked out after `maxFailures` failures, for `lockoutSeconds`,
  doubling up to `lockoutMaxSeconds`. Across all clients, `globalMaxFailures` failures are allowed per
  `globalWindowSeconds`. See the comments in `src/LoginThrottle.php`.
- `ClientAddress::get()` only believes `X-Forwarded-For` for requests from `$trustedProxies` (entries
  like for `Ip::matches()`), and shortens IPv6 addresses to their /64.
- `Ip::isInList($_SERVER['REMOTE_ADDR'], $allowedIPs)` for an allowlist of addresses.

## Login with OpenID Connect

For apps with user accounts and a session of their own, which leave the password (and second factors)
to an OpenID Connect provider. `WebAuth\Oidc` is the client side of the authorization code flow with
PKCE: no dependencies (openssl, and curl or PHP's HTTP streams; sodium for EdDSA keys).

```php
$oidc = new WebAuth\Oidc([
    'issuer' => 'https://sso.example.org/realms/main',   // exactly as in the discovery document
    'client_id' => 'myapp',
    'client_secret' => $secret,                          // '' for a public client
    'redirect_uri' => 'https://app.example.org/callback.php',
    'scopes' => ['openid', 'profile', 'email'],
    'cache_dir' => '/var/cache/myapp/oidc',              // discovery and keys; null: fetched at every login
]);

// login.php: remember the pending login in the session, send the user to the provider
$request = $oidc->authorizationRequest();
$_SESSION['oidc'] = $request['pending'];
header('Location: ' . $request['url']);

// callback.php
try {
    $result = $oidc->handleCallback($_GET, $_SESSION['oidc'] ?? null);
} catch (WebAuth\OidcException $e) {
    error_log($e->getMessage());   // for the log only; $e->getProviderError() is e.g. "access_denied"
    // show a general message and a link to log in again
    exit;
}
unset($_SESSION['oidc']);
session_regenerate_id(true);
$_SESSION['user'] = [$result['claims']['iss'], $result['claims']['sub']];
```

- The user is identified by **`iss` and `sub`** together. Don't use `email` or `preferred_username` as the
  key of an account: they can change, and at some providers users can choose them.
- `handleCallback()` checks the state, the `iss` parameter of the response (RFC 9207), the PKCE verifier
  (by the provider), and the ID token: signature with the keys of the provider's `jwks_uri`, `iss`, `aud`,
  `azp`, `exp`, `iat`, `nbf` (60 seconds of leeway) and `nonce`. "none", HMAC algorithms and keys which don't
  fit the algorithm are refused. The key set is fetched again once if a token names an unknown key (rotation).
- The option `algorithms` limits the accepted algorithms of the ID token to some of `Jwt::ALGORITHMS` (RS256,
  RS384, RS512, ES256, ES384, ES512, EdDSA; default: all), e.g. `['RS256', 'ES384']` to rule out a curve. An
  unsupported name is an error of the constructor. If the provider's discovery document names the algorithms
  it signs with (`id_token_signing_alg_values_supported`) and none of them is accepted, `authorizationRequest()`
  fails before the user is sent there. The provider must sign the tokens *of this client* with an accepted
  algorithm: many let you choose it per client. `handleCallback()` returns the one it used (`algorithm`).
- With `handleCallback($_GET, $pending, true)`, the claims of the userinfo endpoint are added (those the
  ID token does not have), for providers which put `email` or `groups` only there.
- **The session cookie must be `SameSite=Lax`**, not `Strict`: the provider sends the browser back from another
  site, and with `Strict` the browser leaves the cookie out of that request, and of the redirect after it.
- `logoutUrl($idToken, $postLogoutRedirectUri)`: where to send the user to end the session at the provider
  too (null if it offers no `end_session_endpoint`).
- `cache_dir` must be a folder of the app: it is created with 0700, and not used if other users can write to it.
- Only `https://` addresses are accepted; `allow_http` is for tests with a local fake provider.

## Tests

```sh
composer install
vendor/bin/phpunit
```

`ServerAuthTest` runs a small app on PHP's built-in web server, with a router that sets `REMOTE_USER`
and `HTTPS` like a web server would.

## Alternatives considered

The library is small on purpose. These were looked at, and not used as dependencies:

- **symfony/http-foundation** (`IpUtils`, trusted proxies), **symfony/rate-limiter**,
  **symfony/security-csrf**: correct and well maintained, but they bring a framework stack
  (security-csrf needs security-core, rate-limiter needs lock and a cache). That is out of proportion
  for apps which consist of a few PHP files, and it forces Composer on apps which don't use it.
- **mlocati/ip-lib**, **s1lentium/iptools**: good IP range libraries. But W2's allowlists also accept
  prefixes like `10.0.`, and the range check here takes 30 lines.
- **laminas/laminas-authentication** (HTTP adapter), **delight-im/auth**, **jasny/auth**: built for
  user databases or frameworks. Too much for "one password" or "the web server did it".
- **paragonie/csp-builder**, **bepsvpt/secure-headers**: security headers are not part of this library,
  since every app has its own Content-Security-Policy.

## License

MIT, see `LICENSE`. Parts come from W2 (`auth_functions.php`) and todo (`basic-auth/`).
