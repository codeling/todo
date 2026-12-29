<?php
// SPDX-License-Identifier: MIT

namespace WebAuth\Tests;

use PHPUnit\Framework\TestCase;
use WebAuth\Oidc;
use WebAuth\OidcException;

final class OidcTest extends TestCase
{
	private FakeProvider $provider;

	protected function setUp(): void
	{
		$this->provider = new FakeProvider();
	}

	private function client(array $options = []): Oidc
	{
		return new Oidc(array_merge([
			'issuer' => FakeProvider::ISSUER,
			'client_id' => FakeProvider::CLIENT_ID,
			'client_secret' => FakeProvider::CLIENT_SECRET,
			'redirect_uri' => FakeProvider::REDIRECT_URI,
		], $options), [$this->provider, 'http']);
	}

	/** a login up to the callback: [client, pending, query of the callback] */
	private function startLogin(array $options = []): array
	{
		$client = $this->client($options);
		$request = $client->authorizationRequest();
		return [$client, $request['pending'], $this->provider->authorize($request['url'])];
	}

	private function assertLoginFails(string $message, ?callable $change = null, array $options = []): void
	{
		[$client, $pending, $query] = $this->startLogin($options);
		if ($change !== null) {
			$change($pending, $query);
		}
		try {
			$client->handleCallback($query, $pending);
			$this->fail('login succeeded, expected: ' . $message);
		} catch (OidcException $e) {
			$this->assertStringContainsString($message, $e->getMessage());
		}
	}

	public function testAuthorizationRequest(): void
	{
		$request = $this->client(['scopes' => 'profile groups'])->authorizationRequest(['prompt' => 'login']);
		$this->assertStringStartsWith(FakeProvider::ISSUER . '/auth?', $request['url']);
		parse_str((string)parse_url($request['url'], PHP_URL_QUERY), $query);
		$this->assertSame('code', $query['response_type']);
		$this->assertSame(FakeProvider::CLIENT_ID, $query['client_id']);
		$this->assertSame(FakeProvider::REDIRECT_URI, $query['redirect_uri']);
		$this->assertSame('openid profile groups', $query['scope']);
		$this->assertSame('login', $query['prompt']);
		$this->assertSame('S256', $query['code_challenge_method']);
		$pending = $request['pending'];
		$this->assertSame($pending['state'], $query['state']);
		$this->assertSame($pending['nonce'], $query['nonce']);
		$this->assertNotSame($pending['code_verifier'], $query['code_challenge']);
		$this->assertGreaterThanOrEqual(43, strlen($pending['code_verifier']));
		// the parameters of the flow can't be replaced
		$request = $this->client()->authorizationRequest(['state' => 'mine', 'response_type' => 'token']);
		$this->assertStringNotContainsString('state=mine', $request['url']);
		$this->assertStringContainsString('response_type=code', $request['url']);
	}

	public function testLogin(): void
	{
		$this->provider->idTokenClaims = ['name' => 'Alice', 'groups' => ['a', 'b']];
		[$client, $pending, $query] = $this->startLogin();
		$result = $client->handleCallback($query, $pending);
		$this->assertSame('user-1234', $result['claims']['sub']);
		$this->assertSame(FakeProvider::ISSUER, $result['claims']['iss']);
		$this->assertSame(['a', 'b'], $result['claims']['groups']);
		$this->assertSame('access-token', $result['access_token']);
		$this->assertCount(3, explode('.', $result['id_token']));
		// the client authenticates with HTTP Basic, both parts form-encoded
		$token = $this->provider->requests[array_key_last(array_filter($this->provider->requests, fn ($r) => $r['method'] === 'POST'))];
		$this->assertContains('Authorization: Basic ' . base64_encode('todo-app:secret+value%2F%2B'), $token['headers']);
		$this->assertStringNotContainsString('client_secret', (string)$token['body']);
	}

	public function testClientSecretPostIfTheProviderOnlyOffersThat(): void
	{
		$this->provider->discovery['token_endpoint_auth_methods_supported'] = ['client_secret_post'];
		[$client, $pending, $query] = $this->startLogin();
		$this->assertSame('user-1234', $client->handleCallback($query, $pending)['claims']['sub']);
	}

	public function testUserinfoAddsClaims(): void
	{
		$this->provider->userinfo = ['email' => 'other@example.org', 'groups' => ['g']];
		[$client, $pending, $query] = $this->startLogin();
		$claims = $client->handleCallback($query, $pending, true)['claims'];
		$this->assertSame('alice@example.org', $claims['email'], 'the ID token wins');
		$this->assertSame(['g'], $claims['groups']);

		$this->provider->userinfo = ['sub' => 'someone-else'];
		[$client, $pending, $query] = $this->startLogin();
		$this->expectExceptionMessage('subject differs');
		$client->handleCallback($query, $pending, true);
	}

	public function testStateAndSession(): void
	{
		$this->assertLoginFails('state does not match', function (&$pending, &$query) { $query['state'] = 'x' . $query['state']; });
		$this->assertLoginFails('state does not match', function (&$pending, &$query) { unset($query['state']); });
		$this->assertLoginFails('no login in progress', function (&$pending, &$query) { $pending = null; });
		$this->assertLoginFails('took too long', function (&$pending, &$query) { $pending['created'] -= 601; });
		// a code can only be used once (the session forgets the login after the callback anyway)
		[$client, $pending, $query] = $this->startLogin();
		$client->handleCallback($query, $pending);
		$this->expectExceptionMessage('invalid_grant');
		$client->handleCallback($query, $pending);
	}

	public function testErrorOfTheProvider(): void
	{
		[$client, $pending, $query] = $this->startLogin();
		try {
			$client->handleCallback(['state' => $query['state'], 'error' => 'access_denied'], $pending);
			$this->fail();
		} catch (OidcException $e) {
			$this->assertSame('access_denied', $e->getProviderError());
		}
	}

	public function testIssuerParameterOfTheResponse(): void
	{
		$this->assertLoginFails('another issuer', function (&$pending, &$query) { $query['iss'] = 'https://evil.example.org'; });
		$this->provider->discovery['authorization_response_iss_parameter_supported'] = true;
		$this->assertLoginFails('another issuer');
		[$client, $pending, $query] = $this->startLogin();
		$this->assertSame('user-1234', $client->handleCallback($query + ['iss' => FakeProvider::ISSUER], $pending)['claims']['sub']);
	}

	public function testPkceVerifierIsSent(): void
	{
		$this->assertLoginFails('invalid_grant', function (&$pending, &$query) { $pending['code_verifier'] .= 'x'; });
	}

	public function testIdTokenClaims(): void
	{
		$cases = [
			'wrong issuer' => ['iss' => 'https://idp.example.org/realms/other'],
			'not issued for this client' => ['aud' => 'other-app'],
			'authorized party' => ['aud' => [FakeProvider::CLIENT_ID, 'other-app']],
			'authorized party is not' => ['azp' => 'other-app'],
			'expired' => ['exp' => time() - 61],
			'in the future' => ['iat' => time() + 120],
			'not valid yet' => ['nbf' => time() + 120],
			'invalid subject' => ['sub' => ''],
		];
		foreach ($cases as $message => $claims) {
			$this->provider->idTokenClaims = $claims;
			$this->assertLoginFails($message);
		}
		$this->provider->idTokenClaims = ['aud' => [FakeProvider::CLIENT_ID, 'other-app'], 'azp' => FakeProvider::CLIENT_ID, 'exp' => time() - 30];
		[$client, $pending, $query] = $this->startLogin();
		$this->assertSame('user-1234', $client->handleCallback($query, $pending)['claims']['sub'], 'azp, and exp within the leeway');
		$this->assertLoginFails('nonce does not match', function (&$pending, &$query) { $pending['nonce'] = 'other'; });
	}

	public function testSignatureOfTheIdToken(): void
	{
		$this->provider->tokenAnswer = ['token_type' => 'Bearer', 'id_token' => 'not.a.token'];
		$this->assertLoginFails('ID token');
		// signed by a key which is not the provider's
		$other = new FakeProvider();
		$this->provider->tokenAnswer = ['token_type' => 'Bearer', 'id_token' => $other->sign($other->idTokenClaims(null), 'RS256', 'rsa1')];
		$this->assertLoginFails('invalid signature');
		$this->provider->tokenAnswer = ['token_type' => 'mac', 'id_token' => 'x.y.z'];
		$this->assertLoginFails('unexpected token type');
		$this->provider->tokenAnswer = ['access_token' => 'x'];
		$this->assertLoginFails('no ID token');
	}

	public function testAcceptedAlgorithms(): void
	{
		$this->provider->addKey('ec384', 'P-384');
		$this->provider->addKey('ed', 'Ed25519');
		[$client, $pending, $query] = $this->startLogin();
		$this->assertSame('RS256', $client->handleCallback($query, $pending)['algorithm'], 'the algorithm of the ID token');
		$this->provider->alg = 'ES384';
		$this->provider->kid = 'ec384';
		[$client, $pending, $query] = $this->startLogin(['algorithms' => ['ES384', 'RS256']]);
		$this->assertSame('ES384', $client->handleCallback($query, $pending)['algorithm']);
		// an algorithm which the client does not accept, even with a valid signature and a key of the provider
		$this->provider->alg = 'EdDSA';
		$this->provider->kid = 'ed';
		$this->assertLoginFails("algorithm not accepted: 'EdDSA' (accepted: ES384, RS256)", null, ['algorithms' => ['ES384', 'RS256']]);
	}

	public function testUnsupportedAlgorithmsAreAnError(): void
	{
		foreach ([[], ['RS256', 'PS256'], ['rs256'], 'RS256', ['HS256'], ['none']] as $algorithms) {
			try {
				$this->client(['algorithms' => $algorithms]);
				$this->fail('accepted: ' . var_export($algorithms, true));
			} catch (\InvalidArgumentException $e) {
				$this->assertStringContainsString('algorithms', $e->getMessage());
			}
		}
		$this->expectExceptionMessage('unsupported algorithms PS256 (supported: RS256, RS384, RS512, ES256, ES384, ES512, EdDSA)');
		$this->client(['algorithms' => ['RS256', 'PS256']]);
	}

	public function testProviderWithoutAnAcceptedAlgorithm(): void
	{
		$this->provider->discovery['id_token_signing_alg_values_supported'] = ['RS256', 'PS256'];
		$this->client(['algorithms' => ['RS256']])->authorizationRequest();
		try {
			$this->client(['algorithms' => ['ES384']])->authorizationRequest();
			$this->fail('login started');
		} catch (OidcException $e) {
			// before the user is sent to the provider
			$this->assertSame('discovery: the provider signs ID tokens with RS256, PS256, none of the accepted algorithms ES384', $e->getMessage());
		}
	}

	public function testRotatedKeysAreFetchedAgain(): void
	{
		$dir = sys_get_temp_dir() . '/webauth-oidc-test-' . bin2hex(random_bytes(4));
		try {
			[$client, $pending, $query] = $this->startLogin(['cache_dir' => $dir]);
			$client->handleCallback($query, $pending);
			$this->assertFileExists($dir);
			$this->assertSame(0700, fileperms($dir) & 0777);
			// the provider rotates its key; the cached set does not have it
			$this->provider->addKey('rsa2', 'RSA');
			$this->provider->kid = 'rsa2';
			[$client, $pending, $query] = $this->startLogin(['cache_dir' => $dir]);
			$count = count($this->provider->requests);
			$this->assertSame('user-1234', $client->handleCallback($query, $pending)['claims']['sub']);
			$urls = array_column(array_slice($this->provider->requests, $count), 'url');
			$this->assertSame([FakeProvider::ISSUER . '/token', FakeProvider::ISSUER . '/certs'], $urls,
				'discovery from the cache, the key set fetched again after the unknown kid');
		} finally {
			array_map('unlink', glob($dir . '/*') ?: []);
			@rmdir($dir);
		}
	}

	public function testDiscoveryMustBeOfTheIssuer(): void
	{
		$this->provider->discovery['issuer'] = FakeProvider::ISSUER . '/';
		$this->expectExceptionMessage('not the configured');
		$this->client()->authorizationRequest();
	}

	public function testHttpAddressesAreRefused(): void
	{
		$this->provider->discovery['token_endpoint'] = 'http://idp.example.org/token';
		try {
			$this->client()->discovery();
			$this->fail();
		} catch (OidcException $e) {
			$this->assertStringContainsString('token_endpoint must be an https://', $e->getMessage());
		}
		$this->assertSame('http://idp.example.org/token', $this->client(['allow_http' => true])->discovery()['token_endpoint']);
		$this->expectException(OidcException::class);
		new Oidc(['issuer' => 'http://idp.example.org', 'client_id' => 'x', 'redirect_uri' => 'https://a.example.org/']);
	}

	public function testLogoutUrl(): void
	{
		$url = $this->client()->logoutUrl('the.id.token', 'https://app.example.org/logged-out.php');
		parse_str((string)parse_url($url, PHP_URL_QUERY), $query);
		$this->assertStringStartsWith(FakeProvider::ISSUER . '/logout?', $url);
		$this->assertSame(['client_id' => FakeProvider::CLIENT_ID, 'id_token_hint' => 'the.id.token',
			'post_logout_redirect_uri' => 'https://app.example.org/logged-out.php'], $query);
		unset($this->provider->discovery['end_session_endpoint']);
		$this->assertNull($this->client()->logoutUrl('the.id.token'));
	}
}
