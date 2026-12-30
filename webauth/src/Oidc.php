<?php
// SPDX-License-Identifier: MIT

namespace WebAuth;

/**
 * Login with OpenID Connect (a relying party / client of the authorization code flow with PKCE), for
 * apps which have their own session: the app sends the user to the provider (Keycloak, Authentik,
 * Authelia, Pocket ID, Google, Microsoft Entra ID, ...), the provider sends the user back with a code,
 * and the app exchanges the code for the ID token, which says who the user is.
 *
 *     $oidc = new WebAuth\Oidc(['issuer' => ..., 'client_id' => ..., 'client_secret' => ...,
 *         'redirect_uri' => 'https://app.example.org/callback.php']);
 *     // login page:
 *     $request = $oidc->authorizationRequest();
 *     $_SESSION['oidc'] = $request['pending'];
 *     header('Location: ' . $request['url']);
 *     // callback page:
 *     $result = $oidc->handleCallback($_GET, $_SESSION['oidc'] ?? null);
 *     unset($_SESSION['oidc']);
 *     // $result['claims']['sub'] (with 'iss') identifies the user, see README.md
 *
 * What is checked (OpenID Connect Core 1.0, 3.1.3.7, and RFC 9700): the issuer of the discovery
 * document, state (CSRF of the login), the "iss" parameter of the response if the provider sends it
 * (RFC 9207, mix-up), PKCE (S256), and the ID token: signature with the provider's published keys (see
 * Jwt), iss, aud, azp, exp, iat, nbf and nonce.
 *
 * Errors throw OidcException: its message is for the log, not for the user.
 */
final class Oidc
{
	public const DEFAULT_OPTIONS = [
		// the issuer identifier of the provider, exactly as in its discovery document (mind a trailing slash)
		'issuer' => '',
		'client_id' => '',
		// empty for a public client (then only PKCE protects the code)
		'client_secret' => '',
		// the address of the app's callback, registered at the provider
		'redirect_uri' => '',
		// "openid" is always requested
		'scopes' => ['openid', 'profile', 'email'],
		// folder for the discovery document and the key set (null: no cache, they are fetched at every
		// login); the folder must belong to the app (it is created with 0700)
		'cache_dir' => null,
		'cache_ttl' => 3600,
		// seconds of allowed clock difference to the provider
		'leeway' => 60,
		// seconds a login may take (from the redirect to the provider until the callback)
		'max_login_age' => 600,
		'timeout' => 10,
		// the algorithms of ID tokens which are accepted: all of Jwt::ALGORITHMS, or some of them (e.g. to rule
		// out a curve); the provider must sign the tokens of this client with one of them
		'algorithms' => Jwt::ALGORITHMS,
		// allow http:// addresses of the provider: only for tests with a local fake provider
		'allow_http' => false,
	];

	private array $options;
	/** @var callable(string, string, array, ?string, int): array{status: int, body: string} */
	private $http;
	private ?array $discovery = null;

	/**
	 * @param array $options see DEFAULT_OPTIONS
	 * @param callable|null $http function (method, url, headers (list of "Name: value"), body or null, timeout in
	 *                            seconds): ['status' => int, 'body' => string]; default: httpRequest()
	 */
	public function __construct(array $options, ?callable $http = null)
	{
		$this->options = array_merge(self::DEFAULT_OPTIONS, $options);
		foreach (['issuer', 'client_id', 'redirect_uri'] as $name) {
			if (!is_string($this->options[$name]) || $this->options[$name] === '') {
				throw new \InvalidArgumentException('Oidc: option ' . $name . ' is required');
			}
		}
		$this->requireSecureUrl($this->options['issuer'], 'issuer');
		$algorithms = $this->options['algorithms'];
		if (!is_array($algorithms) || !array_is_list($algorithms) || $algorithms === []) {
			throw new \InvalidArgumentException('Oidc: option algorithms must be a list of at least one of ' . implode(', ', Jwt::ALGORITHMS));
		}
		$unknown = array_diff(array_map(fn ($a) => is_string($a) ? $a : var_export($a, true), $algorithms), Jwt::ALGORITHMS);
		if ($unknown !== []) {
			// (a misspelled name would otherwise only show at the first login, as refused tokens)
			throw new \InvalidArgumentException('Oidc: unsupported algorithms ' . implode(', ', $unknown) .
				' (supported: ' . implode(', ', Jwt::ALGORITHMS) . ')');
		}
		$this->http = $http ?? [self::class, 'httpRequest'];
	}

	/** The issuer, as configured (and confirmed by the discovery document) */
	public function issuer(): string
	{
		return $this->options['issuer'];
	}

	/**
	 * The discovery document of the provider (cached, see cache_dir)
	 *
	 * @throws OidcException
	 */
	public function discovery(): array
	{
		if ($this->discovery !== null) {
			return $this->discovery;
		}
		$url = rtrim($this->options['issuer'], '/') . '/.well-known/openid-configuration';
		$document = $this->cached('discovery', fn () => $this->fetchJson('GET', $url));
		if (($document['issuer'] ?? null) !== $this->options['issuer']) {
			throw new OidcException('discovery: the issuer of the document is ' . var_export($document['issuer'] ?? null, true) .
				', not the configured ' . var_export($this->options['issuer'], true));
		}
		foreach (['authorization_endpoint', 'token_endpoint', 'jwks_uri'] as $name) {
			if (!isset($document[$name]) || !is_string($document[$name])) {
				throw new OidcException('discovery: ' . $name . ' is missing');
			}
		}
		foreach (['authorization_endpoint', 'token_endpoint', 'jwks_uri', 'userinfo_endpoint', 'end_session_endpoint'] as $name) {
			if (isset($document[$name])) {
				$this->requireSecureUrl($document[$name], $name);
			}
		}
		return $this->discovery = $document;
	}

	/**
	 * Where to send the user to log in, and what the app keeps in its session until the callback.
	 *
	 * @param array $parameters more parameters of the request, e.g. ['prompt' => 'login'] or ['login_hint' => ...]
	 * @return array{url: string, pending: array}
	 * @throws OidcException
	 */
	public function authorizationRequest(array $parameters = []): array
	{
		$discovery = $this->discovery();
		// a provider which names its algorithms and none of the accepted ones: the login could only fail after
		// the user logged in at the provider
		$offered = $discovery['id_token_signing_alg_values_supported'] ?? null;
		if (is_array($offered) && $offered !== [] && array_intersect($offered, $this->options['algorithms']) === []) {
			throw new OidcException('discovery: the provider signs ID tokens with ' . implode(', ', array_filter($offered, 'is_string')) .
				', none of the accepted algorithms ' . implode(', ', $this->options['algorithms']));
		}
		$pending = [
			'state' => self::randomToken(),
			'nonce' => self::randomToken(),
			'code_verifier' => self::randomToken(),
			'created' => time(),
		];
		$scopes = $this->options['scopes'];
		$scopes = array_values(array_unique(array_merge(['openid'], is_array($scopes) ? $scopes : preg_split('/\s+/', trim((string)$scopes)))));
		$query = array_merge($parameters, [
			'response_type' => 'code',
			'client_id' => $this->options['client_id'],
			'redirect_uri' => $this->options['redirect_uri'],
			'scope' => implode(' ', array_filter($scopes, fn ($s) => $s !== '')),
			'state' => $pending['state'],
			'nonce' => $pending['nonce'],
			'code_challenge' => Jwt::base64UrlEncode(hash('sha256', $pending['code_verifier'], true)),
			'code_challenge_method' => 'S256',
		]);
		$endpoint = $discovery['authorization_endpoint'];
		return [
			'url' => $endpoint . (str_contains($endpoint, '?') ? '&' : '?') . http_build_query($query, '', '&', PHP_QUERY_RFC3986),
			'pending' => $pending,
		];
	}

	/**
	 * Completes the login: checks the response of the provider ($query: the query parameters of the
	 * callback, $_GET) against what authorizationRequest() returned as "pending" (from the session),
	 * exchanges the code and validates the ID token. With $userinfo, the claims of the userinfo endpoint
	 * are added (those which the ID token does not have), e.g. for providers which only put "email" or
	 * "groups" there.
	 *
	 * The result also names the algorithm which signed the ID token ("algorithm", e.g. "RS256").
	 *
	 * @return array{claims: array, id_token: string, access_token: ?string, algorithm: string}
	 * @throws OidcException also if the provider reported an error (getProviderError() has its code,
	 *                       e.g. "access_denied" if the user cancelled the login)
	 */
	public function handleCallback(array $query, mixed $pending, bool $userinfo = false): array
	{
		if (!is_array($pending) || !isset($pending['state'], $pending['nonce'], $pending['code_verifier'], $pending['created'])
			|| !is_string($pending['state']) || !is_string($pending['nonce']) || !is_string($pending['code_verifier'])) {
			throw new OidcException('callback: no login in progress (the session expired, or the callback was opened twice)');
		}
		if (!is_string($query['state'] ?? null) || !hash_equals($pending['state'], $query['state'])) {
			throw new OidcException('callback: the state does not match');
		}
		if (time() - (int)$pending['created'] > (int)$this->options['max_login_age']) {
			throw new OidcException('callback: the login took too long');
		}
		$discovery = $this->discovery();
		// RFC 9207: a provider which says so must send its issuer, and it must be this one
		if (isset($query['iss']) || !empty($discovery['authorization_response_iss_parameter_supported'])) {
			if (($query['iss'] ?? null) !== $this->options['issuer']) {
				throw new OidcException('callback: the response comes from another issuer');
			}
		}
		if (isset($query['error'])) {
			$error = is_string($query['error']) ? $query['error'] : 'invalid';
			throw new OidcException('callback: the provider reported the error ' . $error .
				(is_string($query['error_description'] ?? null) ? ': ' . $query['error_description'] : ''), $error);
		}
		if (!is_string($query['code'] ?? null) || $query['code'] === '') {
			throw new OidcException('callback: no code');
		}
		$tokens = $this->tokenRequest($discovery, $query['code'], $pending['code_verifier']);
		$claims = $this->validateIdToken($tokens['id_token'], $pending['nonce']);
		$accessToken = isset($tokens['access_token']) && is_string($tokens['access_token']) ? $tokens['access_token'] : null;
		if ($userinfo && $accessToken !== null && isset($discovery['userinfo_endpoint'])) {
			$info = $this->userinfo($accessToken);
			if (($info['sub'] ?? null) !== $claims['sub']) {
				throw new OidcException('userinfo: the subject differs from the one of the ID token');
			}
			$claims += $info;
		}
		// (the algorithm which signed the ID token: for the log, or to see which ones a provider uses)
		$algorithm = Jwt::decode($tokens['id_token'])['header']['alg'];
		return ['claims' => $claims, 'id_token' => $tokens['id_token'], 'access_token' => $accessToken, 'algorithm' => $algorithm];
	}

	/**
	 * The claims of the userinfo endpoint (with the access token of handleCallback())
	 *
	 * @throws OidcException
	 */
	public function userinfo(string $accessToken): array
	{
		$discovery = $this->discovery();
		if (!isset($discovery['userinfo_endpoint'])) {
			throw new OidcException('userinfo: the provider has no userinfo endpoint');
		}
		return $this->fetchJson('GET', $discovery['userinfo_endpoint'], ['Authorization: Bearer ' . $accessToken]);
	}

	/**
	 * Where to send the user to log out at the provider too (RP-initiated logout), null if the provider
	 * does not offer that. $postLogoutRedirectUri must be registered at the provider.
	 *
	 * @throws OidcException
	 */
	public function logoutUrl(?string $idToken, ?string $postLogoutRedirectUri = null): ?string
	{
		$endpoint = $this->discovery()['end_session_endpoint'] ?? null;
		if (!is_string($endpoint)) {
			return null;
		}
		$query = ['client_id' => $this->options['client_id']];
		if ($idToken !== null) {
			$query['id_token_hint'] = $idToken;
		}
		if ($postLogoutRedirectUri !== null) {
			$query['post_logout_redirect_uri'] = $postLogoutRedirectUri;
		}
		return $endpoint . (str_contains($endpoint, '?') ? '&' : '?') . http_build_query($query, '', '&', PHP_QUERY_RFC3986);
	}

	/**
	 * Validates an ID token and returns its claims
	 *
	 * @throws OidcException
	 */
	public function validateIdToken(string $idToken, string $nonce): array
	{
		try {
			try {
				$claims = Jwt::verify($idToken, $this->keySet(false), $this->options['algorithms']);
			} catch (JwtKeyNotFound $e) {
				// the provider may have rotated its keys since the set was cached
				$claims = Jwt::verify($idToken, $this->keySet(true), $this->options['algorithms']);
			}
		} catch (\UnexpectedValueException $e) {
			throw new OidcException('ID token: ' . $e->getMessage(), null, $e);
		}
		$now = time();
		$leeway = (int)$this->options['leeway'];
		$clientId = $this->options['client_id'];
		if (($claims['iss'] ?? null) !== $this->options['issuer']) {
			throw new OidcException('ID token: wrong issuer');
		}
		$audiences = is_array($claims['aud'] ?? null) ? $claims['aud'] : [$claims['aud'] ?? null];
		if (!in_array($clientId, $audiences, true)) {
			throw new OidcException('ID token: not issued for this client');
		}
		if ((count($audiences) > 1 || isset($claims['azp'])) && ($claims['azp'] ?? null) !== $clientId) {
			throw new OidcException('ID token: authorized party is not this client');
		}
		if (!is_int($claims['exp'] ?? null) && !is_float($claims['exp'] ?? null) || $claims['exp'] + $leeway < $now) {
			throw new OidcException('ID token: expired');
		}
		if (!is_int($claims['iat'] ?? null) && !is_float($claims['iat'] ?? null) || $claims['iat'] - $leeway > $now) {
			throw new OidcException('ID token: issued in the future');
		}
		if (isset($claims['nbf']) && (!is_numeric($claims['nbf']) || $claims['nbf'] - $leeway > $now)) {
			throw new OidcException('ID token: not valid yet');
		}
		if (!is_string($claims['nonce'] ?? null) || !hash_equals($nonce, $claims['nonce'])) {
			throw new OidcException('ID token: the nonce does not match');
		}
		if (!is_string($claims['sub'] ?? null) || $claims['sub'] === '' || strlen($claims['sub']) > 255) {
			throw new OidcException('ID token: invalid subject');
		}
		return $claims;
	}

	/**
	 * The default HTTP client: curl if it is available, else PHP's HTTP streams. Certificates are verified.
	 *
	 * @return array{status: int, body: string}
	 * @throws OidcException if there is no answer
	 */
	public static function httpRequest(string $method, string $url, array $headers, ?string $body, int $timeout = 10): array
	{
		$headers[] = 'Accept: application/json';
		if (function_exists('curl_init')) {
			$curl = curl_init($url);
			curl_setopt_array($curl, [
				CURLOPT_CUSTOMREQUEST => $method,
				CURLOPT_HTTPHEADER => $headers,
				CURLOPT_RETURNTRANSFER => true,
				CURLOPT_FOLLOWLOCATION => false,
				CURLOPT_TIMEOUT => $timeout,
				CURLOPT_PROTOCOLS => CURLPROTO_HTTPS | CURLPROTO_HTTP,
			]);
			if ($body !== null) {
				curl_setopt($curl, CURLOPT_POSTFIELDS, $body);
			}
			$response = curl_exec($curl);
			$status = (int)curl_getinfo($curl, CURLINFO_RESPONSE_CODE);
			$error = curl_error($curl);
			if (!is_string($response)) {
				throw new OidcException('HTTP request to ' . $url . ' failed: ' . $error);
			}
			return ['status' => $status, 'body' => $response];
		}
		$context = stream_context_create([
			'http' => ['method' => $method, 'header' => $headers, 'content' => $body ?? '', 'timeout' => $timeout,
				'ignore_errors' => true, 'follow_location' => 0],
			'ssl' => ['verify_peer' => true, 'verify_peer_name' => true],
		]);
		$response = @file_get_contents($url, false, $context);
		$responseHeaders = function_exists('http_get_last_response_headers') ? http_get_last_response_headers() : null;
		if (!is_string($response) || !is_array($responseHeaders) || !preg_match('#^HTTP/\S+ (\d{3})#', $responseHeaders[0] ?? '', $m)) {
			throw new OidcException('HTTP request to ' . $url . ' failed');
		}
		return ['status' => (int)$m[1], 'body' => $response];
	}

	/** @throws OidcException */
	private function tokenRequest(array $discovery, string $code, string $codeVerifier): array
	{
		$form = [
			'grant_type' => 'authorization_code',
			'code' => $code,
			'redirect_uri' => $this->options['redirect_uri'],
			'code_verifier' => $codeVerifier,
		];
		$headers = ['Content-Type: application/x-www-form-urlencoded'];
		$secret = (string)$this->options['client_secret'];
		$methods = $discovery['token_endpoint_auth_methods_supported'] ?? ['client_secret_basic'];
		if ($secret === '') {
			$form['client_id'] = $this->options['client_id'];
		} elseif (is_array($methods) && !in_array('client_secret_basic', $methods, true) && in_array('client_secret_post', $methods, true)) {
			$form['client_id'] = $this->options['client_id'];
			$form['client_secret'] = $secret;
		} else {
			// RFC 6749, 2.3.1: both are form-encoded before they are put together
			$headers[] = 'Authorization: Basic ' . base64_encode(urlencode($this->options['client_id']) . ':' . urlencode($secret));
		}
		$tokens = $this->fetchJson('POST', $discovery['token_endpoint'], $headers, http_build_query($form, '', '&'));
		if (!is_string($tokens['id_token'] ?? null)) {
			throw new OidcException('token: no ID token in the answer');
		}
		if (isset($tokens['token_type']) && (!is_string($tokens['token_type']) || strcasecmp($tokens['token_type'], 'Bearer') !== 0)) {
			throw new OidcException('token: unexpected token type');
		}
		return $tokens;
	}

	/** @throws OidcException */
	private function keySet(bool $refresh): array
	{
		$url = $this->discovery()['jwks_uri'];
		$fetch = fn () => $this->fetchJson('GET', $url);
		return $refresh ? $this->store('jwks', $fetch()) : $this->cached('jwks', $fetch);
	}

	/**
	 * The JSON object of a request (as array)
	 *
	 * @throws OidcException
	 */
	private function fetchJson(string $method, string $url, array $headers = [], ?string $body = null): array
	{
		$response = ($this->http)($method, $url, $headers, $body, (int)$this->options['timeout']);
		$json = json_decode($response['body'], true);
		if ($response['status'] < 200 || $response['status'] >= 300) {
			$error = is_array($json) && is_string($json['error'] ?? null) ? ': ' . $json['error'] .
				(is_string($json['error_description'] ?? null) ? ' (' . $json['error_description'] . ')' : '') : '';
			throw new OidcException($method . ' ' . $url . ' answered ' . $response['status'] . $error);
		}
		if (!is_array($json) || (array_is_list($json) && $json !== [])) {
			throw new OidcException($method . ' ' . $url . ' answered no JSON object');
		}
		return $json;
	}

	/** the value from the cache folder, or the result of $fetch (which is then stored) */
	private function cached(string $kind, callable $fetch): array
	{
		$file = $this->cacheFile($kind);
		if ($file !== null) {
			$content = @file_get_contents($file);
			$entry = is_string($content) ? json_decode($content, true) : null;
			if (is_array($entry) && is_int($entry['time'] ?? null) && is_array($entry['data'] ?? null)
				&& time() - $entry['time'] < (int)$this->options['cache_ttl']) {
				return $entry['data'];
			}
		}
		return $this->store($kind, $fetch());
	}

	private function store(string $kind, array $data): array
	{
		$file = $this->cacheFile($kind);
		if ($file !== null) {
			// written to a new file which replaces the old one, so a parallel request never reads half of it
			$temporary = @tempnam(dirname($file), 'tmp');
			if ($temporary !== false) {
				if (@file_put_contents($temporary, json_encode(['time' => time(), 'data' => $data])) === false || !@rename($temporary, $file)) {
					@unlink($temporary);
				}
			}
		}
		return $data;
	}

	private function cacheFile(string $kind): ?string
	{
		$folder = $this->options['cache_dir'];
		if (!is_string($folder) || $folder === '') {
			return null;
		}
		if (!is_dir($folder) && !@mkdir($folder, 0700, true) && !is_dir($folder)) {
			return null;
		}
		// a folder another user could write to (e.g. a shared /tmp folder someone created first) could be
		// used to plant a key set: then nothing is cached
		$owner = @fileowner($folder);
		$permissions = @fileperms($folder);
		if (function_exists('posix_geteuid') && $owner !== posix_geteuid() || $permissions === false || ($permissions & 0022) !== 0) {
			return null;
		}
		return $folder . '/oidc-' . $kind . '-' . substr(hash('sha256', $this->options['issuer']), 0, 16) . '.json';
	}

	private function requireSecureUrl(mixed $url, string $name): void
	{
		$scheme = is_string($url) ? strtolower((string)parse_url($url, PHP_URL_SCHEME)) : '';
		if ($scheme !== 'https' && !($scheme === 'http' && $this->options['allow_http'])) {
			throw new OidcException('Oidc: ' . $name . ' must be an https:// address');
		}
	}

	private static function randomToken(): string
	{
		return Jwt::base64UrlEncode(random_bytes(32));
	}
}
