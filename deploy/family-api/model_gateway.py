"""Fixed Android model presets, authenticated by the family API before dispatch."""

import json
import re
from threading import BoundedSemaphore
from urllib.error import HTTPError, URLError
from urllib.request import ProxyHandler, Request, build_opener

from flask import abort, request

from identity import NoRedirect

PROVIDERS = {
    "lume-magpie": ("https://magpie.objchen.cn/v1", "codex/gpt-6.2-sol", "LUME_MAGPIE_KEY"),
    "lume-ds1z": ("http://103.236.73.81:23002/v1", "Workbuddy-deepseek-v4.1-flash", "LUME_DS1Z_KEY"),
}
INLINE_IMAGE = re.compile(r"data:image/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}")
MAX_MESSAGE_CHARS = 400_000
MAX_OUTPUT_TOKENS = 65_536
MAX_RESPONSE_BYTES = 4 * 1024 * 1024
UPSTREAM_TIMEOUT_SECONDS = 150


def chat_payload(body, provider, model):
    if not isinstance(body, dict) or body.get("model") != model:
        abort(400)
    messages = body.get("messages")
    if not isinstance(messages, list) or len(messages) != 2:
        abort(400)
    clean = []
    for message, role in zip(messages, ("system", "user")):
        if not isinstance(message, dict) or message.get("role") != role:
            abort(400)
        content = message.get("content")
        if isinstance(content, str):
            if len(content) > MAX_MESSAGE_CHARS:
                abort(413)
        elif role == "user" and provider == "lume-magpie" and isinstance(content, list) and len(content) == 2:
            text, image = content
            if not isinstance(text, dict) or text.get("type") != "text" or not isinstance(text.get("text"), str) or len(text["text"]) > MAX_MESSAGE_CHARS:
                abort(400)
            if not isinstance(image, dict) or image.get("type") != "image_url" or not isinstance(image.get("image_url"), dict):
                abort(400)
            url = image["image_url"].get("url")
            if not isinstance(url, str) or not INLINE_IMAGE.fullmatch(url):
                abort(400)
            content = [{"type": "text", "text": text["text"]}, {"type": "image_url", "image_url": {"url": url}}]
        else:
            abort(400)
        clean.append({"role": role, "content": content})
    payload = {"model": model, "messages": clean}
    effort = body.get("reasoning_effort")
    if effort is not None and effort not in ("low", "medium", "high"):
        abort(400)
    if effort:
        payload["reasoning_effort"] = effort
    field = "max_completion_tokens" if effort else "max_tokens"
    maximum = body.get(field, 8192)
    if type(maximum) is not int or not 1 <= maximum <= MAX_OUTPUT_TOKENS:
        abort(400)
    payload[field] = maximum
    return payload


def register_models(app, config):
    client = build_opener(ProxyHandler({}), NoRedirect())
    slots = BoundedSemaphore(2)

    @app.get("/v2/models/<provider>/models")
    def managed_models(provider):
        if provider not in PROVIDERS:
            abort(404)
        return {"data": [{"id": PROVIDERS[provider][1]}]}

    @app.post("/v2/models/<provider>/chat/completions")
    def managed_chat(provider):
        if provider not in PROVIDERS:
            abort(404)
        endpoint, model, credential = PROVIDERS[provider]
        key = config.get(credential)
        if not key:
            abort(503)
        request.max_content_length = 7 * 1024 * 1024
        payload = chat_payload(request.get_json(), provider, model)
        upstream = Request(
            endpoint + "/chat/completions", data=json.dumps(payload).encode(),
            headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"},
        )
        if not slots.acquire(blocking=False):
            abort(429)
        try:
            with client.open(upstream, timeout=UPSTREAM_TIMEOUT_SECONDS) as response:
                data = response.read(MAX_RESPONSE_BYTES + 1)
                if len(data) > MAX_RESPONSE_BYTES:
                    abort(502)
                reply = json.loads(data)
                if not isinstance(reply, dict) or not isinstance(reply.get("choices"), list):
                    abort(502)
                return {field: reply[field] for field in ("choices", "usage") if field in reply}
        except HTTPError as exc:
            abort(exc.code if exc.code in (400, 413, 429) else 502)
        except (OSError, URLError, ValueError):
            abort(502)
        finally:
            slots.release()
