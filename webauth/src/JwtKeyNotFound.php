<?php
// SPDX-License-Identifier: MIT

namespace WebAuth;

/** The key set has no key with the "kid" of the token: it may have been rotated, fetch the set again (see Jwt::verify()). */
final class JwtKeyNotFound extends \UnexpectedValueException
{
}
