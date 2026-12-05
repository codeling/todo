<?php
// SPDX-License-Identifier: MIT

namespace WebAuth\Tests;

use WebAuth\Jwt;

/**
 * An OpenID Connect provider for the tests of Oidc, without a network: http() answers the requests of
 * the client (pass it as its HTTP client), sign() makes tokens with real keys.
 */
final class FakeProvider
{
	public const ISSUER = 'https://idp.example.org/realms/test';
	public const CLIENT_ID = 'todo-app';
	public const CLIENT_SECRET = 'secret value/+';
	public const REDIRECT_URI = 'https://app.example.org/callback.php';

	/** @var array<string, array{private: \OpenSSLAsymmetricKey|string, jwk: array}> kid => keys */
	public array $keys = [];
	public array $discovery;
	/** the claims of the next ID token (merged into the defaults) */
	public array $idTokenClaims = [];
	/** the algorithm / kid of the next ID token */
	public string $alg = 'RS256';
	public string $kid = 'rsa1';
	public array $userinfo = [];
	/** @var list<array{method: string, url: string, headers: array, body: ?string}> */
	public array $requests = [];
	/** the code the token endpoint accepts, and the PKCE challenge and nonce it was issued for */
	public ?string $code = null;
	public ?string $codeChallenge = null;
	public ?string $nonce = null;
	/** a different answer of the token endpoint, or null */
	public ?array $tokenAnswer = null;

	public function __construct()
	{
		$this->discovery = [
			'issuer' => self::ISSUER,
			'authorization_endpoint' => self::ISSUER . '/auth',
			'token_endpoint' => self::ISSUER . '/token',
			'jwks_uri' => self::ISSUER . '/certs',
			'userinfo_endpoint' => self::ISSUER . '/userinfo',
			'end_session_endpoint' => self::ISSUER . '/logout',
			'token_endpoint_auth_methods_supported' => ['client_secret_basic', 'client_secret_post'],
		];
		$this->addKey('rsa1', 'RSA');
	}

	/** a new key pair: $type RSA, P-256, P-384, P-521 or Ed25519 */
	public function addKey(string $kid, string $type, array $jwkExtra = []): void
	{
		if ($type === 'Ed25519') {
			$pair = sodium_crypto_sign_keypair();
			$this->keys[$kid] = ['private' => sodium_crypto_sign_secretkey($pair),
				'jwk' => ['kty' => 'OKP', 'crv' => 'Ed25519', 'kid' => $kid, 'x' => Jwt::base64UrlEncode(sodium_crypto_sign_publickey($pair))] + $jwkExtra];
			return;
		}
		if ($type === 'RSA') {
			$key = openssl_pkey_new(['private_key_type' => OPENSSL_KEYTYPE_RSA, 'private_key_bits' => 2048]);
			$details = openssl_pkey_get_details($key);
			$jwk = ['kty' => 'RSA', 'kid' => $kid, 'n' => Jwt::base64UrlEncode($details['rsa']['n']), 'e' => Jwt::base64UrlEncode($details['rsa']['e'])];
		} else {
			$curve = ['P-256' => 'prime256v1', 'P-384' => 'secp384r1', 'P-521' => 'secp521r1'][$type];
			$key = openssl_pkey_new(['private_key_type' => OPENSSL_KEYTYPE_EC, 'curve_name' => $curve]);
			$details = openssl_pkey_get_details($key);
			$length = ['P-256' => 32, 'P-384' => 48, 'P-521' => 66][$type];
			$jwk = ['kty' => 'EC', 'crv' => $type, 'kid' => $kid,
				'x' => Jwt::base64UrlEncode(str_pad($details['ec']['x'], $length, "\0", STR_PAD_LEFT)),
				'y' => Jwt::base64UrlEncode(str_pad($details['ec']['y'], $length, "\0", STR_PAD_LEFT))];
		}
		$this->keys[$kid] = ['private' => $key, 'jwk' => $jwk + $jwkExtra];
	}

	public function jwks(): array
	{
		return ['keys' => array_values(array_map(fn ($k) => $k['jwk'], $this->keys))];
	}

	/** a signed token; $header replaces parts of the header */
	public function sign(array $claims, string $alg, ?string $kid, array $header = []): string
	{
		$header = array_merge(['alg' => $alg, 'typ' => 'JWT'], $kid === null ? [] : ['kid' => $kid], $header);
		$input = Jwt::base64UrlEncode(json_encode($header)) . '.' . Jwt::base64UrlEncode(json_encode($claims));
		$private = $this->keys[$kid ?? array_key_first($this->keys)]['private'];
		if ($alg === 'EdDSA') {
			$signature = sodium_crypto_sign_detached($input, $private);
		} else {
			$digest = ['256' => OPENSSL_ALGO_SHA256, '384' => OPENSSL_ALGO_SHA384, '512' => OPENSSL_ALGO_SHA512][substr($alg, 2)];
			openssl_sign($input, $signature, $private, $digest);
			if ($alg[0] === 'E') {
				$signature = self::derToRaw($signature, ['ES256' => 32, 'ES384' => 48, 'ES512' => 66][$alg]);
			}
		}
		return $input . '.' . Jwt::base64UrlEncode($signature);
	}

	/** the claims of a valid ID token for the given nonce */
	public function idTokenClaims(?string $nonce): array
	{
		return array_merge([
			'iss' => self::ISSUER,
			'sub' => 'user-1234',
			'aud' => self::CLIENT_ID,
			'exp' => time() + 300,
			'iat' => time(),
			'nonce' => $nonce,
			'email' => 'alice@example.org',
		], $this->idTokenClaims);
	}

	/** the HTTP client of the Oidc instance under test */
	public function http(string $method, string $url, array $headers, ?string $body): array
	{
		$this->requests[] = ['method' => $method, 'url' => $url, 'headers' => $headers, 'body' => $body];
		$json = fn (int $status, array $data) => ['status' => $status, 'body' => json_encode($data)];
		if ($url === self::ISSUER . '/.well-known/openid-configuration') {
			return $json(200, $this->discovery);
		}
		if ($url === $this->discovery['jwks_uri']) {
			return $json(200, $this->jwks());
		}
		if ($url === $this->discovery['token_endpoint'] && $method === 'POST') {
			if ($this->tokenAnswer !== null) {
				return $json(200, $this->tokenAnswer);
			}
			parse_str((string)$body, $form);
			$verifier = $form['code_verifier'] ?? '';
			if ($this->code === null || ($form['code'] ?? null) !== $this->code
				|| Jwt::base64UrlEncode(hash('sha256', $verifier, true)) !== $this->codeChallenge
				|| ($form['redirect_uri'] ?? null) !== self::REDIRECT_URI) {
				return $json(400, ['error' => 'invalid_grant']);
			}
			if (!in_array('Authorization: Basic ' . base64_encode(urlencode(self::CLIENT_ID) . ':' . urlencode(self::CLIENT_SECRET)), $headers, true)
				&& (($form['client_secret'] ?? null) !== self::CLIENT_SECRET || ($form['client_id'] ?? null) !== self::CLIENT_ID)) {
				return $json(401, ['error' => 'invalid_client']);
			}
			$this->code = null;   // a code can be used once
			return $json(200, ['access_token' => 'access-token', 'token_type' => 'Bearer',
				'id_token' => $this->sign($this->idTokenClaims($this->nonce), $this->alg, $this->kid)]);
		}
		if ($url === $this->discovery['userinfo_endpoint']) {
			return in_array('Authorization: Bearer access-token', $headers, true)
				? $json(200, $this->userinfo + ['sub' => 'user-1234'])
				: $json(401, ['error' => 'invalid_token']);
		}
		return $json(404, ['error' => 'not found']);
	}

	/** what the provider does when the user logged in: issue a code for the authorization request */
	public function authorize(string $url): array
	{
		parse_str((string)parse_url($url, PHP_URL_QUERY), $query);
		$this->code = 'code-' . bin2hex(random_bytes(4));
		$this->codeChallenge = $query['code_challenge'];
		$this->nonce = $query['nonce'];
		return ['code' => $this->code, 'state' => $query['state']];
	}

	/** DER ECDSA-Sig-Value to r || s */
	private static function derToRaw(string $der, int $length): string
	{
		$offset = 2 + (ord($der[1]) & 0x80 ? ord($der[1]) & 0x7f : 0);
		$raw = '';
		for ($i = 0; $i < 2; $i++) {
			$size = ord($der[$offset + 1]);
			$raw .= str_pad(ltrim(substr($der, $offset + 2, $size), "\0"), $length, "\0", STR_PAD_LEFT);
			$offset += 2 + $size;
		}
		return $raw;
	}
}
