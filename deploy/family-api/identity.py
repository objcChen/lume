"""Validate the access token against the configured self-hosted Notesnook authority."""

import base64
import json
import re
import ssl
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import (
    HTTPSHandler,
    HTTPRedirectHandler,
    ProxyHandler,
    Request,
    build_opener,
)

import jwt
from werkzeug.exceptions import ServiceUnavailable, Unauthorized


def valid_subject(value):
    return (
        isinstance(value, str)
        and re.fullmatch(r"[A-Za-z0-9_.:@-]{1,255}", value) is not None
    )


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


class Identity:
    def __init__(self, config):
        self.mode = config.get("SHARED_AUTH_MODE", "reference")
        self.issuer = config["SHARED_ISSUER"]
        self.audience = config.get("SHARED_AUDIENCE", "notesnook")
        self.scope = config.get("SHARED_SCOPE", "notesnook.sync")
        tls = ssl.create_default_context(cafile=config.get("SHARED_CA_FILE"))
        if self.mode not in {"reference", "jwt"}:
            raise ValueError("Unsupported SHARED_AUTH_MODE")
        endpoint = config[
            "SHARED_INTROSPECTION_URL"
            if self.mode == "reference"
            else "SHARED_JWKS_URL"
        ]
        parsed = urlsplit(endpoint)
        if (
            parsed.scheme != "https"
            or not parsed.hostname
            or parsed.username
            or parsed.fragment
        ):
            raise ValueError("The configured identity endpoint must use HTTPS")
        if self.mode == "reference":
            self.endpoint = endpoint
            secret = config["SHARED_RESOURCE_SECRET"]
            if not secret:
                raise ValueError("A resource secret is required")
            client = config.get("SHARED_RESOURCE_ID", "notesnook")
            self.basic = (
                "Basic " + base64.b64encode(f"{client}:{secret}".encode()).decode()
            )
            self.http = build_opener(
                ProxyHandler({}), NoRedirect(), HTTPSHandler(context=tls)
            )
        else:
            self.keys = jwt.PyJWKClient(endpoint, ssl_context=tls, timeout=4)

    def reference_claims(self, token):
        body = urlencode({"token": token, "token_type_hint": "access_token"}).encode()
        req = Request(
            self.endpoint,
            body,
            headers={
                "Authorization": self.basic,
                "Content-Type": "application/x-www-form-urlencoded",
            },
        )
        try:
            with self.http.open(req, timeout=4) as response:
                raw = response.read(65537)
                if len(raw) > 65536:
                    raise ServiceUnavailable()
                claims = json.loads(raw)
        except (HTTPError, URLError, OSError, ValueError) as exc:
            raise ServiceUnavailable("Identity service unavailable") from exc
        if not isinstance(claims, dict) or claims.get("active") is not True:
            raise Unauthorized()
        return claims

    def subject(self, authorization):
        scheme, _, token = authorization.partition(" ")
        if (
            scheme.lower() != "bearer"
            or not token
            or len(token) > 16384
            or any(c.isspace() for c in token)
        ):
            raise Unauthorized()
        if self.mode == "reference":
            claims = self.reference_claims(token)
        else:
            try:
                key = self.keys.get_signing_key_from_jwt(token)
                claims = jwt.decode(
                    token,
                    key.key,
                    algorithms=["RS256"],
                    issuer=self.issuer,
                    audience=self.audience,
                    options={"require": ["exp", "iss", "aud", "sub", "scope"]},
                )
            except jwt.PyJWKClientConnectionError as exc:
                raise ServiceUnavailable("Identity service unavailable") from exc
            except (jwt.PyJWTError, TypeError, ValueError) as exc:
                raise Unauthorized() from exc
        scopes = claims.get("scope", [])
        if isinstance(scopes, str):
            scopes = scopes.split()
        audiences = claims.get("aud")
        if isinstance(audiences, str):
            audiences = [audiences]
        now = time.time()
        exp = claims.get("exp")
        nbf = claims.get("nbf", 0)
        if (
            claims.get("iss") != self.issuer
            or not isinstance(audiences, list)
            or self.audience not in audiences
            or not isinstance(scopes, list)
            or self.scope not in scopes
            or type(exp) not in (float, int)
            or not exp > now
            or type(nbf) not in (float, int)
            or not nbf <= now
            or not valid_subject(claims.get("sub"))
        ):
            raise Unauthorized()
        return claims["sub"]
