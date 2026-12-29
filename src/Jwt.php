<?php
// SPDX-License-Identifier: MIT

namespace WebAuth;

/**
 * Verification of signed JSON Web Tokens (JWS, compact serialization) with the public keys of a JSON
 * Web Key Set, as an OpenID Connect provider publishes them (its jwks_uri). Only what an OIDC client
 * needs to check an ID token, with the openssl extension (and sodium for EdDSA):
 *
 * - RS256, RS384, RS512 (RSA keys, PKCS #1 v1.5),
 * - ES256, ES384, ES512 (EC keys on P-256, P-384, P-521),
 * - EdDSA (Ed25519 keys, needs the sodium extension).
 *
 * "none" and the HMAC algorithms (HS256, ...) are never accepted, and the algorithm in the header of a
 * token must fit the type of the key (and the key's "alg", if it has one), so a token can't choose
 * how it is checked. Claims (issuer, audience, expiry, ...) are not checked here: see Oidc.
 */
final class Jwt
{
	public const ALGORITHMS = ['RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'ES512', 'EdDSA'];

	private const RSA_DIGESTS = ['RS256' => OPENSSL_ALGO_SHA256, 'RS384' => OPENSSL_ALGO_SHA384, 'RS512' => OPENSSL_ALGO_SHA512];
	// algorithm => [curve of the key, digest, length of r and of s in bytes]
	private const EC = [
		'ES256' => ['P-256', OPENSSL_ALGO_SHA256, 32],
		'ES384' => ['P-384', OPENSSL_ALGO_SHA384, 48],
		'ES512' => ['P-521', OPENSSL_ALGO_SHA512, 66],
	];
	// object identifiers (DER, without tag and length) of the curves
	private const CURVE_OIDS = [
		'P-256' => "\x2a\x86\x48\xce\x3d\x03\x01\x07",   // 1.2.840.10045.3.1.7
		'P-384' => "\x2b\x81\x04\x00\x22",               // 1.3.132.0.34
		'P-521' => "\x2b\x81\x04\x00\x23",               // 1.3.132.0.35
	];
	private const OID_RSA = "\x2a\x86\x48\x86\xf7\x0d\x01\x01\x01";   // 1.2.840.113549.1.1.1 rsaEncryption
	private const OID_EC = "\x2a\x86\x48\xce\x3d\x02\x01";            // 1.2.840.10045.2.1 ecPublicKey

	/**
	 * The parts of a token: header and payload (decoded JSON objects as arrays), the signed input
	 * and the signature (bytes). Nothing is verified.
	 *
	 * @return array{header: array, payload: array, input: string, signature: string}
	 * @throws \UnexpectedValueException if it is not a well-formed token
	 */
	public static function decode(string $jwt): array
	{
		$parts = explode('.', $jwt);
		if (count($parts) !== 3) {
			throw new \UnexpectedValueException('token: not three parts');
		}
		$header = json_decode(self::base64UrlDecode($parts[0]), true);
		$payload = json_decode(self::base64UrlDecode($parts[1]), true);
		if (!is_array($header) || !is_array($payload) || array_is_list($header) && $header !== []) {
			throw new \UnexpectedValueException('token: header or payload is no JSON object');
		}
		return [
			'header' => $header,
			'payload' => $payload,
			'input' => $parts[0] . '.' . $parts[1],
			'signature' => self::base64UrlDecode($parts[2]),
		];
	}

	/**
	 * Verifies the signature of the token with a key of the set and returns its payload (the claims).
	 * The key is the one with the "kid" of the header; a token without "kid" is only accepted if exactly
	 * one key of the set fits its algorithm.
	 *
	 * @param array $jwks the key set (decoded JSON: ['keys' => [...]])
	 * @param string[] $algorithms the accepted algorithms (a subset of ALGORITHMS)
	 * @throws \UnexpectedValueException if the token is malformed, no key fits, or the signature is wrong;
	 *                                   JwtKeyNotFound (a subclass) if the set has no key with the token's kid
	 */
	public static function verify(string $jwt, array $jwks, array $algorithms = self::ALGORITHMS): array
	{
		$token = self::decode($jwt);
		$alg = $token['header']['alg'] ?? null;
		if (!is_string($alg) || !in_array($alg, $algorithms, true) || !in_array($alg, self::ALGORITHMS, true)) {
			throw new \UnexpectedValueException('token: algorithm not accepted: ' . var_export($alg, true) .
				' (accepted: ' . implode(', ', array_intersect($algorithms, self::ALGORITHMS)) . ')');
		}
		if (isset($token['header']['crit'])) {
			// no extensions are understood, so a token which requires one must be refused (RFC 7515, 4.1.11)
			throw new \UnexpectedValueException('token: unsupported critical header parameters');
		}
		$key = self::selectKey($jwks, $alg, $token['header']['kid'] ?? null);
		if (!self::verifySignature($alg, $key, $token['input'], $token['signature'])) {
			throw new \UnexpectedValueException('token: invalid signature');
		}
		return $token['payload'];
	}

	/** base64url without padding (RFC 7515, section 2) */
	public static function base64UrlEncode(string $data): string
	{
		return rtrim(strtr(base64_encode($data), '+/', '-_'), '=');
	}

	/** @throws \UnexpectedValueException if it is not base64url */
	public static function base64UrlDecode(string $data): string
	{
		if (preg_match('/^[A-Za-z0-9_-]*$/', $data) !== 1) {
			throw new \UnexpectedValueException('token: invalid base64url');
		}
		$decoded = base64_decode(strtr($data, '-_', '+/'), true);
		if ($decoded === false) {
			throw new \UnexpectedValueException('token: invalid base64url');
		}
		return $decoded;
	}

	/**
	 * The public key of a JWK (RSA or EC) as PEM, for openssl_verify()
	 *
	 * @throws \UnexpectedValueException if it is no usable RSA or EC public key
	 */
	public static function jwkToPem(array $jwk): string
	{
		$kty = $jwk['kty'] ?? null;
		if ($kty === 'RSA') {
			$n = self::keyBytes($jwk, 'n');
			$e = self::keyBytes($jwk, 'e');
			if (strlen(ltrim($n, "\0")) < 256) {
				throw new \UnexpectedValueException('key: RSA keys shorter than 2048 bits are not accepted');
			}
			$publicKey = self::der(0x30, self::derInteger($n) . self::derInteger($e));
			$algorithm = self::der(0x30, self::der(0x06, self::OID_RSA) . self::der(0x05, ''));
		} elseif ($kty === 'EC') {
			$crv = $jwk['crv'] ?? null;
			if (!is_string($crv) || !isset(self::CURVE_OIDS[$crv])) {
				throw new \UnexpectedValueException('key: unsupported curve');
			}
			$length = intdiv(self::curveBits($crv) + 7, 8);
			$x = self::keyBytes($jwk, 'x');
			$y = self::keyBytes($jwk, 'y');
			if (strlen($x) !== $length || strlen($y) !== $length) {
				throw new \UnexpectedValueException('key: wrong length of the coordinates');
			}
			$publicKey = "\x04" . $x . $y;   // uncompressed point
			$algorithm = self::der(0x30, self::der(0x06, self::OID_EC) . self::der(0x06, self::CURVE_OIDS[$crv]));
		} else {
			throw new \UnexpectedValueException('key: unsupported key type');
		}
		// SubjectPublicKeyInfo: algorithm and the key as BIT STRING (no unused bits)
		$der = self::der(0x30, $algorithm . self::der(0x03, "\0" . $publicKey));
		return "-----BEGIN PUBLIC KEY-----\n" . chunk_split(base64_encode($der), 64, "\n") . "-----END PUBLIC KEY-----\n";
	}

	private static function selectKey(array $jwks, string $alg, mixed $kid): array
	{
		$keys = $jwks['keys'] ?? null;
		if (!is_array($keys)) {
			throw new \UnexpectedValueException('key set: no keys');
		}
		if ($kid !== null && !is_string($kid)) {
			throw new \UnexpectedValueException('token: invalid kid');
		}
		$candidates = [];
		$kidFound = false;
		foreach ($keys as $key) {
			if (!is_array($key) || ($kid !== null && ($key['kid'] ?? null) !== $kid)) {
				continue;
			}
			$kidFound = true;
			if (self::keyFits($key, $alg)) {
				$candidates[] = $key;
			}
		}
		if ($kid !== null && !$kidFound) {
			throw new JwtKeyNotFound('key set: no key with the kid of the token');
		}
		if (count($candidates) !== 1) {
			throw new \UnexpectedValueException('key set: ' . (count($candidates) === 0 ? 'no' : 'more than one') .
				' key fits the token');
		}
		return $candidates[0];
	}

	private static function keyFits(array $key, string $alg): bool
	{
		if (isset($key['use']) && $key['use'] !== 'sig') {
			return false;
		}
		if (isset($key['alg']) && $key['alg'] !== $alg) {
			return false;
		}
		if (isset($key['key_ops']) && (!is_array($key['key_ops']) || !in_array('verify', $key['key_ops'], true))) {
			return false;
		}
		$kty = $key['kty'] ?? null;
		if (isset(self::RSA_DIGESTS[$alg])) {
			return $kty === 'RSA';
		}
		if (isset(self::EC[$alg])) {
			return $kty === 'EC' && ($key['crv'] ?? null) === self::EC[$alg][0];
		}
		return $alg === 'EdDSA' && $kty === 'OKP' && ($key['crv'] ?? null) === 'Ed25519';
	}

	private static function verifySignature(string $alg, array $key, string $input, string $signature): bool
	{
		if ($alg === 'EdDSA') {
			if (!function_exists('sodium_crypto_sign_verify_detached')) {
				throw new \UnexpectedValueException('EdDSA needs the sodium extension');
			}
			$publicKey = self::keyBytes($key, 'x');
			if (strlen($publicKey) !== SODIUM_CRYPTO_SIGN_PUBLICKEYBYTES || strlen($signature) !== SODIUM_CRYPTO_SIGN_BYTES) {
				return false;
			}
			return sodium_crypto_sign_verify_detached($signature, $input, $publicKey);
		}
		$pem = self::jwkToPem($key);
		if (isset(self::EC[$alg])) {
			// JWS has r and s side by side (RFC 7518, 3.4), openssl expects the DER of ECDSA-Sig-Value
			$length = self::EC[$alg][2];
			if (strlen($signature) !== 2 * $length) {
				return false;
			}
			$signature = self::der(0x30, self::derInteger(substr($signature, 0, $length)) . self::derInteger(substr($signature, $length)));
			$digest = self::EC[$alg][1];
		} else {
			$digest = self::RSA_DIGESTS[$alg];
		}
		$publicKey = openssl_pkey_get_public($pem);
		if ($publicKey === false) {
			throw new \UnexpectedValueException('key: not accepted by openssl');
		}
		return openssl_verify($input, $signature, $publicKey, $digest) === 1;
	}

	private static function curveBits(string $crv): int
	{
		return ['P-256' => 256, 'P-384' => 384, 'P-521' => 521][$crv];
	}

	private static function keyBytes(array $jwk, string $name): string
	{
		if (!isset($jwk[$name]) || !is_string($jwk[$name]) || $jwk[$name] === '') {
			throw new \UnexpectedValueException('key: missing ' . $name);
		}
		return self::base64UrlDecode($jwk[$name]);
	}

	/** DER: tag, length, content */
	private static function der(int $tag, string $content): string
	{
		$length = strlen($content);
		if ($length < 0x80) {
			return chr($tag) . chr($length) . $content;
		}
		$bytes = ltrim(pack('N', $length), "\0");
		return chr($tag) . chr(0x80 | strlen($bytes)) . $bytes . $content;
	}

	/** DER INTEGER of an unsigned big-endian number */
	private static function derInteger(string $bytes): string
	{
		$bytes = ltrim($bytes, "\0");
		if ($bytes === '' || ord($bytes[0]) >= 0x80) {
			$bytes = "\0" . $bytes;
		}
		return self::der(0x02, $bytes);
	}
}
