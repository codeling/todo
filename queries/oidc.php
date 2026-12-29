<?php
// The OpenID Connect client of the application (WebAuth\Oidc), from the settings $oidc_* of config.php;
// used by login.php, oidc-callback.php and logout.php.

// a setting which is a list of names: an array, or a string with the names separated by commas or spaces
function todoConfigList($name) {
    $value = todoConfig($name, array());
    if (is_string($value)) {
        $value = preg_split('/[\s,]+/', $value, -1, PREG_SPLIT_NO_EMPTY);
    }
    return is_array($value) ? array_values(array_filter($value, 'is_string')) : array();
}

// the secret of the client: $oidc_client_secret, or the content of the file $oidc_client_secret_file
function todoOidcClientSecret() {
    $file = todoConfig('oidc_client_secret_file');
    if (is_string($file) && $file !== '') {
        $secret = @file_get_contents($file);
        if ($secret === false) {
            throw new RuntimeException("cannot read oidc_client_secret_file ".$file);
        }
        return trim($secret);
    }
    return (string)todoConfig('oidc_client_secret', '');
}

function todoOidc() {
    static $oidc = null;
    if ($oidc === null) {
        $issuer = todoConfig('oidc_issuer');
        if (!is_string($issuer) || $issuer === '' || !is_string(todoConfig('oidc_client_id'))) {
            throw new RuntimeException("OpenID Connect is not configured: set \$oidc_issuer and \$oidc_client_id in config.php");
        }
        $redirectUri = todoConfig('oidc_redirect_uri');
        $oidc = new WebAuth\Oidc(array(
            'issuer' => $issuer,
            'client_id' => todoConfig('oidc_client_id'),
            'client_secret' => todoOidcClientSecret(),
            'redirect_uri' => is_string($redirectUri) && $redirectUri !== '' ? $redirectUri : todoAppUrl('oidc-callback.php'),
            'scopes' => todoConfigList('oidc_scopes') ?: array('openid', 'profile', 'email'),
            // the discovery document and the keys of the provider, for an hour (a folder of this installation)
            'cache_dir' => rtrim(sys_get_temp_dir(), '/\\').'/todo-oidc-'.substr(hash('sha256', __DIR__), 0, 16),
            // the algorithms of ID tokens which are accepted (all which WebAuth\Jwt supports, by default); a name
            // it does not support is an error of the constructor, which login.php logs
            'algorithms' => todoConfigList('oidc_algorithms') ?: WebAuth\Jwt::ALGORITHMS,
            'allow_http' => todoConfig('oidc_allow_http') === true,
        ));
    }
    return $oidc;
}

// where the provider sends the browser after the logout there (registered at the provider)
function todoPostLogoutRedirectUri() {
    $uri = todoConfig('oidc_post_logout_redirect_uri');
    return is_string($uri) && $uri !== '' ? $uri : todoAppUrl('logged-out.php');
}
