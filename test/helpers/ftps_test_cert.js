'use strict';

//
//  A self-signed certificate and its key, for the FTPS tests only: they
//  secure nothing. For ftps.test, localhost and 127.0.0.1, valid until
//  2126, made once with
//
//      openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
//          -nodes -days 36500 -subj "/CN=ftps.test" \
//          -addext "subjectAltName=DNS:ftps.test,DNS:localhost,IP:127.0.0.1"
//
//  so that the tests need no openssl. Kept here, not as .pem files, which
//  .gitignore keeps out of the repository.
//

const cert = `-----BEGIN CERTIFICATE-----
MIIBpTCCAUygAwIBAgIURvxfHLlZVo8G208hRxadiYmOILswCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJZnRwcy50ZXN0MCAXDTI2MTIxMjA4NDM1NloYDzIxMjYxMTE4
MDg0MzU2WjAUMRIwEAYDVQQDDAlmdHBzLnRlc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAATbo+dRovRqDwko7oI33eOeZZUmDiBUa/gkIoMCK7YlVNGpGUNYI5L9
1rFGJraVY7OvGD9L0uv8WDu3vR7fetMdo3oweDAdBgNVHQ4EFgQU/ekW7/xP/Qv4
lAmMFeIIELXU6HowHwYDVR0jBBgwFoAU/ekW7/xP/Qv4lAmMFeIIELXU6HowDwYD
VR0TAQH/BAUwAwEB/zAlBgNVHREEHjAcgglmdHBzLnRlc3SCCWxvY2FsaG9zdIcE
fwAAATAKBggqhkjOPQQDAgNHADBEAiB6iit60Nw6AkUvq5NIR//jdZWi5wQVL+Cz
mHb6/khCrAIgQ0qHVR+e3sClv9PjhkTBVV90LAiupRVZahxq/wNruEg=
-----END CERTIFICATE-----
`;

const key = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgu/a4s4iui4xQHqDz
IaDDso1hBzN0esyke1f8njzDIaahRANCAATbo+dRovRqDwko7oI33eOeZZUmDiBU
a/gkIoMCK7YlVNGpGUNYI5L91rFGJraVY7OvGD9L0uv8WDu3vR7fetMd
-----END PRIVATE KEY-----
`;

module.exports = { cert, key };
