#!/usr/bin/env python3
"""Fetch the latest PUBG: BATTLEGROUNDS headlines and write news.json.

The official /en/news page is a Nuxt SSR app: every headline is embedded in the
initial HTML inside the __NUXT__ payload.  We read that payload with a small,
side-effect-free literal parser instead of executing remote JavaScript, then
keep the newest entries across a handful of category pages.

Usage:
    python scripts/fetch_news.py            # live fetch, writes ../news.json
    python scripts/fetch_news.py --check    # fetch + validate, do not write
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "news.json"
BASE = "https://pubg.com/en/news"
FEEDS = [
    BASE,
    BASE + "?category=patch_notes",
    BASE + "?category=notice",
    BASE + "?category=dev_notes",
]
SOURCE = "https://pubg.com/en/news"
MAX_ITEMS = 30
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36 SupplyBayNews/1.0"
)


class ParseError(Exception):
    pass


# ---------------------------------------------------------------------------
# Tiny JavaScript literal parser (objects, arrays, strings, numbers, bindings)
# ---------------------------------------------------------------------------


class LiteralParser:
    """Parse the subset of JS used by the __NUXT__ data blob.

    Values may be string/number/boolean literals, nested objects/arrays, or bare
    identifiers that refer to the IIFE arguments (Nuxt minifies repeated values
    that way).  Anything unknown is treated as None rather than executed.
    """

    def __init__(self, text: str, bindings: dict[str, object] | None = None):
        self.text = text
        self.pos = 0
        self.bindings = bindings or {}

    def parse(self):
        value = self.value()
        self.ws()
        if self.pos != len(self.text):
            raise ParseError(f"unexpected trailing data at {self.pos}")
        return value

    def ws(self) -> None:
        while self.pos < len(self.text) and self.text[self.pos] in " \t\r\n":
            self.pos += 1

    def value(self):
        self.ws()
        if self.pos >= len(self.text):
            raise ParseError("unexpected end of input")
        ch = self.text[self.pos]

        if ch == "{":
            return self.obj()
        if ch == "[":
            return self.arr()
        if ch in "\"'":
            return self.string()
        if ch == "!":
            self.pos += 1
            return not self.value()
        if ch == "-" or ch.isdigit():
            return self.number()
        if ch in ")}],:":
            raise ParseError(f"unexpected {ch!r} at {self.pos}")

        ident = self.identifier()
        if ident == "true":
            return True
        if ident == "false":
            return False
        if ident in ("null", "undefined"):
            return None
        if ident == "void":
            self.value()
            return None
        return self.bindings.get(ident)

    def obj(self) -> dict:
        self.pos += 1  # {
        out: dict = {}
        while True:
            self.ws()
            if self.pos >= len(self.text):
                raise ParseError("unterminated object")
            if self.text[self.pos] == "}":
                self.pos += 1
                return out
            key = self.string() if self.text[self.pos] in "\"'" else self.identifier()
            self.ws()
            if self.pos >= len(self.text) or self.text[self.pos] != ":":
                raise ParseError(f"expected : at {self.pos}")
            self.pos += 1
            out[key] = self.value()
            self.ws()
            if self.pos < len(self.text) and self.text[self.pos] == ",":
                self.pos += 1

    def arr(self) -> list:
        self.pos += 1  # [
        out: list = []
        while True:
            self.ws()
            if self.pos >= len(self.text):
                raise ParseError("unterminated array")
            if self.text[self.pos] == "]":
                self.pos += 1
                return out
            out.append(self.value())
            self.ws()
            if self.pos < len(self.text) and self.text[self.pos] == ",":
                self.pos += 1

    def string(self) -> str:
        quote = self.text[self.pos]
        start = self.pos
        self.pos += 1
        escaped = False
        while self.pos < len(self.text):
            ch = self.text[self.pos]
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == quote:
                self.pos += 1
                raw = self.text[start : self.pos]
                try:
                    return json.loads(raw)
                except json.JSONDecodeError:
                    body = raw[1:-1]
                    body = body.replace("\\'", "'").replace('\\"', '"')
                    return body.encode("utf-8").decode("unicode_escape", "replace")
            self.pos += 1
        raise ParseError("unterminated string")

    def number(self):
        m = re.match(r"-?(?:0[xX][0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)", self.text[self.pos :])
        if not m:
            raise ParseError(f"bad number at {self.pos}")
        raw = m.group(0)
        self.pos += len(raw)
        if raw.lower().startswith(("0x", "-0x")):
            return int(raw, 16)
        return float(raw) if ("." in raw or "e" in raw.lower()) else int(raw)

    def identifier(self) -> str:
        m = re.match(r"[A-Za-z_$][A-Za-z0-9_$]*", self.text[self.pos :])
        if not m:
            raise ParseError(f"expected identifier at {self.pos}")
        self.pos += len(m.group(0))
        return m.group(0)


def find_matching(text: str, start: int, opener: str, closer: str) -> int:
    """Return the index of the closer matching text[start], respecting strings."""
    depth = 0
    quote = None
    escaped = False
    for i in range(start, len(text)):
        ch = text[i]
        if quote:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == quote:
                quote = None
            continue
        if ch in "\"'":
            quote = ch
            continue
        if ch == opener:
            depth += 1
        elif ch == closer:
            depth -= 1
            if depth == 0:
                return i
    raise ParseError(f"no matching {closer}")


def parse_bindings(payload: str) -> dict[str, object]:
    m = re.search(r"\(function\(([^)]*)\)\{", payload)
    if not m:
        raise ParseError("could not find the __NUXT__ function signature")
    params = [p.strip() for p in m.group(1).split(",") if p.strip()]

    # The invocation looks like: (function(a,b){return {...}}(args))
    # so the argument list begins at the last top-level "}(" in the payload.
    call = payload.rfind("}(")
    if call < 0:
        raise ParseError("could not find the __NUXT__ argument list")
    args_start = call + 2

    last = payload.rfind(")")
    if last < 0 or last <= args_start:
        raise ParseError("could not find the end of the argument list")
    args_end = last - 1 if payload[last - 1] == ")" else last
    args_text = payload[args_start:args_end]

    try:
        args = LiteralParser("[" + args_text + "]").parse()
    except ParseError:
        args = []

    if len(args) != len(params):
        return {}
    return dict(zip(params, args))


def extract_posts(html: str) -> list[dict]:
    payload_start = html.find("__NUXT__=")
    if payload_start < 0:
        raise ParseError("no __NUXT__ payload in the page")

    payload = html[payload_start:]
    bindings = parse_bindings(payload)

    marker = html.find("news:{posts:[")
    if marker < 0:
        raise ParseError("no news feed in the page")
    arr_start = html.find("[", marker)
    arr_end = find_matching(html, arr_start, "[", "]")
    array_text = html[arr_start : arr_end + 1]

    posts = LiteralParser(array_text, bindings).parse()
    if not isinstance(posts, list):
        raise ParseError("news feed was not a list")
    return [p for p in posts if isinstance(p, dict) and p.get("postId")]


def fetch(url: str, attempts: int = 3) -> str:
    last_error: Exception | None = None
    for attempt in range(1, attempts + 1):
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": USER_AGENT,
                "Accept": "text/html,application/xhtml+xml",
                "Accept-Language": "en",
                "Accept-Encoding": "identity",
                "Cache-Control": "no-cache",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as res:
                return res.read().decode("utf-8", "replace")
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            last_error = exc
            if attempt < attempts:
                time.sleep(2 * attempt)
    raise RuntimeError(f"failed to fetch {url}: {last_error}")


def clean_category(value) -> str:
    if isinstance(value, str) and re.fullmatch(r"[a-z_]+", value):
        return value
    return "news"


def clean_labels(value) -> list[str]:
    if not isinstance(value, list):
        return []
    labels = []
    for label in value:
        if not isinstance(label, str):
            continue
        if label.startswith("label_"):
            label = label[len("label_") :]
        if label in ("pc", "console", "esports") and label not in labels:
            labels.append(label)
    return labels


def clean_image(post: dict) -> str:
    images = post.get("images")
    if not isinstance(images, list):
        return ""
    for image in images:
        if not isinstance(image, dict):
            continue
        for key in ("thumbUrl", "imageUrl"):
            url = image.get(key)
            if isinstance(url, str) and url.startswith("https://"):
                return url
    return ""


def to_item(post: dict) -> dict | None:
    post_id = post.get("postId")
    title = post.get("title")
    if not isinstance(post_id, int) or post_id <= 0:
        return None
    if not isinstance(title, str) or not title.strip():
        return None

    created = post.get("createdAt") if isinstance(post.get("createdAt"), str) else ""
    published = post.get("displayStartTime")
    if not isinstance(published, str) or not published:
        published = created
    if not published:
        return None

    return {
        "id": post_id,
        "title": re.sub(r"\s+", " ", title).strip(),
        "category": clean_category(post.get("category")),
        "published": published,
        "createdAt": created,
        "labels": clean_labels(post.get("labels")),
        "image": clean_image(post),
        "url": f"https://pubg.com/en/news/{post_id}",
    }


def collect() -> list[dict]:
    seen: set[int] = set()
    items: list[dict] = []
    failures: list[str] = []

    for url in FEEDS:
        try:
            html = fetch(url)
            posts = extract_posts(html)
        except Exception as exc:  # keep going if one category is unavailable
            failures.append(f"{url}: {exc}")
            continue

        for post in posts:
            item = to_item(post)
            if item and item["id"] not in seen:
                seen.add(item["id"])
                items.append(item)

    if failures:
        for failure in failures:
            print(f"warning: {failure}", file=sys.stderr)

    if not items:
        raise RuntimeError("no news items were parsed from any feed")

    items.sort(key=lambda item: item["published"], reverse=True)
    return items[:MAX_ITEMS]


def load_existing() -> dict | None:
    try:
        return json.loads(OUT.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true", help="validate without writing news.json")
    args = parser.parse_args()

    try:
        items = collect()
    except Exception as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    existing = load_existing()
    if existing and existing.get("items") == items:
        print(f"no changes ({len(items)} items)")
        return 0

    data = {
        "updatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "source": SOURCE,
        "items": items,
    }

    print(f"parsed {len(items)} items")
    for item in items[:5]:
        print(f"  {item['published']}  [{item['category']}]  {item['title']}")

    if args.check:
        return 0

    tmp = OUT.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(OUT)
    print(f"wrote {OUT}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
