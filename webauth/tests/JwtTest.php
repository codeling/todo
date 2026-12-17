<?php
// SPDX-License-Identifier: MIT

namespace WebAuth\Tests;

use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;
use WebAuth\Jwt;
use WebAuth\JwtKeyNotFound;

final class JwtTest extends TestCase
{
	public static function algorithms(): array
	{
		return [
			'RS256' => ['RS256', 'RSA'], 'RS384' => ['RS384', 'RSA'], 'RS512' => ['RS512', 'RSA'],
			'ES256' => ['ES256', 'P-256'], 'ES384' => ['ES384', 'P-384'], 'ES512' => ['ES512', 'P-521'],
			'EdDSA' => ['EdDSA', 'Ed25519'],
		];
	}

	#[DataProvider('algorithms')]
	public function testVerifiesTheSignature(string $alg, string $type): void
	{
		$provider = new FakeProvider();
		$provider->addKey('k', $type);
		$token = $provider->sign(['sub' => 'x', 'n' => 1], $alg, 'k');
		$this->assertSame(['sub' => 'x', 'n' => 1], Jwt::verify($token, $provider->jwks()));

		// a changed payload with the old signature
		[$header, , $signature] = explode('.', $token);
		$forged = $header . '.' . Jwt::base64UrlEncode('{"sub":"y","n":1}') . '.' . $signature;
		$this->assertRejected($forged, $provider->jwks(), 'invalid signature');
		// a signature of another key with the same kid
		$other = new FakeProvider();
		$other->addKey('k', $type);
		$this->assertRejected($other->sign(['sub' => 'x'], $alg, 'k'), $provider->jwks(), 'invalid signature');
	}

	public function testRefusesAlgorithmsWhichAreNotAccepted(): void
	{
		$provider = new FakeProvider();
		$token = $provider->sign(['sub' => 'x'], 'RS256', 'rsa1');
		$this->assertRejected($token, $provider->jwks(), 'algorithm not accepted', ['ES256']);
		[, $payload] = explode('.', $token);
		foreach (['none', 'HS256', 'RS1', 'none '] as $alg) {
			$header = Jwt::base64UrlEncode(json_encode(['alg' => $alg, 'kid' => 'rsa1']));
			$this->assertRejected($header . '.' . $payload . '.', $provider->jwks(), 'algorithm not accepted');
			// (a HMAC "signed" with the public key, the classic confusion attack)
			$this->assertRejected($header . '.' . $payload . '.' . Jwt::base64UrlEncode(hash_hmac('sha256', $header . '.' . $payload,
				Jwt::jwkToPem($provider->jwks()['keys'][0]), true)), $provider->jwks(), 'algorithm not accepted');
		}
	}

	public function testTheAlgorithmMustFitTheKey(): void
	{
		$provider = new FakeProvider();
		$provider->addKey('ec', 'P-256');
		$provider->addKey('pinned', 'RSA', ['alg' => 'RS512']);
		$provider->addKey('enc', 'RSA', ['use' => 'enc']);
		// a token which claims ES256 for the RSA key
		$this->assertRejected($provider->sign(['sub' => 'x'], 'ES256', 'ec', ['kid' => 'rsa1']), $provider->jwks(), 'no key fits');
		// a key with "alg" only for that algorithm, and an encryption key
		$this->assertRejected($provider->sign(['sub' => 'x'], 'RS256', 'pinned'), $provider->jwks(), 'no key fits');
		$this->assertSame(['sub' => 'x'], Jwt::verify($provider->sign(['sub' => 'x'], 'RS512', 'pinned'), $provider->jwks()));
		$this->assertRejected($provider->sign(['sub' => 'x'], 'RS256', 'enc'), $provider->jwks(), 'no key fits');
	}

	public function testKeySelection(): void
	{
		$provider = new FakeProvider();
		// without kid: only if one key fits
		$this->assertSame(['sub' => 'x'], Jwt::verify($provider->sign(['sub' => 'x'], 'RS256', null), $provider->jwks()));
		$provider->addKey('rsa2', 'RSA');
		$this->assertRejected($provider->sign(['sub' => 'x'], 'RS256', null), $provider->jwks(), 'more than one key fits');
		// an unknown kid: the set may be outdated
		$this->expectException(JwtKeyNotFound::class);
		Jwt::verify($provider->sign(['sub' => 'x'], 'RS256', 'rsa1', ['kid' => 'unknown']), $provider->jwks());
	}

	public function testMalformedTokens(): void
	{
		$jwks = (new FakeProvider())->jwks();
		foreach (['', 'a.b', 'a.b.c.d', '!!.e30.', Jwt::base64UrlEncode('[1]') . '.e30.', 'e30.' . Jwt::base64UrlEncode('nope') . '.'] as $token) {
			try {
				Jwt::verify($token, $jwks);
				$this->fail('accepted ' . $token);
			} catch (\UnexpectedValueException $e) {
				$this->assertStringStartsWith('token:', $e->getMessage());
			}
		}
		$provider = new FakeProvider();
		$this->assertRejected($provider->sign(['sub' => 'x'], 'RS256', 'rsa1', ['crit' => ['exp']]), $provider->jwks(), 'critical');
	}

	public function testShortRsaKeysAreRefused(): void
	{
		$key = openssl_pkey_new(['private_key_type' => OPENSSL_KEYTYPE_RSA, 'private_key_bits' => 1024]);
		$details = openssl_pkey_get_details($key);
		$this->expectExceptionMessage('shorter than 2048 bits');
		Jwt::jwkToPem(['kty' => 'RSA', 'n' => Jwt::base64UrlEncode($details['rsa']['n']), 'e' => Jwt::base64UrlEncode($details['rsa']['e'])]);
	}

	public function testPemOfTheKeysIsTheOneOfOpenssl(): void
	{
		foreach (['RSA' => [OPENSSL_KEYTYPE_RSA, null], 'P-256' => [OPENSSL_KEYTYPE_EC, 'prime256v1'], 'P-521' => [OPENSSL_KEYTYPE_EC, 'secp521r1']] as $type => [$keyType, $curve]) {
			$key = openssl_pkey_new(array_filter(['private_key_type' => $keyType, 'curve_name' => $curve, 'private_key_bits' => 2048]));
			$details = openssl_pkey_get_details($key);
			if ($keyType === OPENSSL_KEYTYPE_RSA) {
				$jwk = ['kty' => 'RSA', 'n' => Jwt::base64UrlEncode($details['rsa']['n']), 'e' => Jwt::base64UrlEncode($details['rsa']['e'])];
			} else {
				$length = $type === 'P-256' ? 32 : 66;
				$jwk = ['kty' => 'EC', 'crv' => $type, 'x' => Jwt::base64UrlEncode(str_pad($details['ec']['x'], $length, "\0", STR_PAD_LEFT)),
					'y' => Jwt::base64UrlEncode(str_pad($details['ec']['y'], $length, "\0", STR_PAD_LEFT))];
			}
			$this->assertSame($details['key'], Jwt::jwkToPem($jwk), $type);
		}
	}

	private function assertRejected(string $token, array $jwks, string $message, array $algorithms = Jwt::ALGORITHMS): void
	{
		try {
			Jwt::verify($token, $jwks, $algorithms);
			$this->fail('accepted');
		} catch (\UnexpectedValueException $e) {
			$this->assertStringContainsString($message, $e->getMessage());
		}
	}
}
