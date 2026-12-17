<?php
// SPDX-License-Identifier: MIT

namespace WebAuth;

/**
 * A login with OpenID Connect failed (see Oidc). The message says why, for the log: show the user a
 * general message instead.
 */
final class OidcException extends \RuntimeException
{
	private ?string $providerError;

	public function __construct(string $message, ?string $providerError = null, ?\Throwable $previous = null)
	{
		parent::__construct($message, 0, $previous);
		$this->providerError = $providerError;
	}

	/**
	 * The error code the provider sent to the callback (e.g. "access_denied": the user cancelled the
	 * login or may not use the app; "login_required"), null if the login failed for another reason
	 */
	public function getProviderError(): ?string
	{
		return $this->providerError;
	}
}
