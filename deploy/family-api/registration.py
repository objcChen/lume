"""Invite-gated registration for the Lume deployment."""

from hmac import compare_digest
import json
import re
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from flask import request

SIGNUP_PATH = "/v1/signup"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def create_user(account, password):
    form = urlencode(
        {"email": account, "password": password, "client_id": "notesnook"}
    ).encode()
    upstream = Request(
        "http://notesnook-server:5264/users",
        data=form,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    opener = build_opener(ProxyHandler({}), NoRedirect())
    try:
        try:
            response = opener.open(upstream, timeout=12)
        except HTTPError as error:
            response = error
        with response:
            if response.status not in (200, 400, 409):
                return {"error": "注册服务暂不可用，请稍后重试。"}, 503
            return json.loads(response.read(65536)), response.status
    except (URLError, OSError, ValueError):
        return {"error": "注册服务暂不可用，请稍后重试。"}, 503


def register_signup(app, invite_code):
    expected = invite_code.encode()

    @app.post(SIGNUP_PATH)
    def signup():
        request.max_content_length = 4096
        headers = {"Cache-Control": "no-store"}
        if not expected:
            return {"error": "注册暂未开放。"}, 503, headers
        code = request.form.get("code", "").encode()
        if not compare_digest(expected, code):
            return {"error": "邀请码无效。"}, 403, headers
        username = request.form.get("username", "").strip().lower()
        if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{2,31}", username, re.ASCII):
            return {"error": "用户名须为 3–32 位字母、数字、下划线或连字符，且以字母或数字开头。"}, 400, headers
        password = request.form.get("password", "")
        if not 16 <= len(password) <= 512:
            return {"error": "密码格式无效。"}, 400, headers
        body, status = create_user(f"{username}@accounts.lume.objchen.cn", password)
        return body, status, headers
