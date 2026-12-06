#!/usr/bin/env python3
"""Generate a detailed AI briefing from the newest PUBG articles.

The briefing is produced in GitHub Actions with a Gemini API key, so no key or
user data ever reaches the browser.  The script downloads the full public text
of the newest articles, sends it to the model, and writes ``news-summary.json``
with an overview, an action list, and a detailed summary per article.

Usage:
    python scripts/summarize_news.py          # generate when the headlines changed
    python scripts/summarize_news.py --check  # generate + validate, do not write
    python scripts/summarize_news.py --force  # regenerate even if up to date

Environment:
    GEMINI_API_KEY   Google AI Studio key (repository secret). When unset the
                     script exits successfully without touching the briefing.
    GEMINI_MODEL     Optional model id. Defaults to gemini-2.5-flash.

The script is deliberately forgiving: a missing key, a rate limit, a failed
article download, or a bad response only logs a warning.  The scheduled news
update must still succeed so ``news.json`` keeps refreshing.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path

# Import the safe Nuxt literal parser from the sibling fetcher.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from fetch_news import LiteralParser, ParseError, fetch, find_matching, parse_bindings  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
NEWS = ROOT / "news.json"
OUT = ROOT / "news-summary.json"
SOURCE = "https://pubg.com/en/news"
SUMMARY_VERSION = 2
HEADLINE_COUNT = 6
MAX_ARTICLE_CHARS = 24000
ACTION_LIMIT = 6
POINT_LIMIT = 5
DEFAULT_MODEL = "gemini-2.5-flash"
ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
USER_AGENT = "SupplyBayNews/1.0 (+https://github.com/yaawaaa/pubg-ive-calc)"

SYSTEM_PROMPT = (
    "You write detailed, factual news digests for players of a PUBG: BATTLEGROUNDS x IVE "
    "fan planning site. You receive the full text of official articles. Never invent facts "
    "that the text does not support, and never mention that you are an AI."
)

USER_PROMPT = """\
Below are the newest official PUBG: BATTLEGROUNDS articles, newest first, with their
full body text.

Write a digest so the reader does not need to open the articles unless they want to
verify a detail. Be specific and concrete: exact dates and times (UTC), reward
amounts, item names, prices, eligibility, draw milestones, deadlines, and steps.

Prioritise what affects a player's plans:
- event rewards, claim windows, and deadlines;
- tickets, BP, G-Coin, Tokens, crates, and draw milestones;
- store prices, bundles, sales periods, and expiry dates;
- patch changes that affect the event, economy, or ways to earn items.

Routine ban lists and generic map-data reports can be covered in one short sentence.
Ignore deep gameplay balance details unless they change what a player can earn or buy.

Return JSON only, with this shape:
{"overview": "4-6 sentences on the most important changes and what they mean", "actions": ["3-6 concrete things to do, with dates where relevant"], "articles": [{"id": 12345, "summary": "4-7 detailed sentences", "points": ["2-5 short, specific facts with dates, amounts, or requirements"]}]}

Rules:
- Include every article id provided, in the same order.
- Each summary must stand on its own and use exact numbers and dates from the text.
- Do not guess. If a detail is not stated, say it is not stated.
- No URLs, no markdown, no filler.
- For a routine article, keep the summary to 1-2 sentences and give 0-2 points.

Articles:
{{ARTICLES}}
"""

RESPONSE_SCHEMA = {
    "type": "OBJECT",
    "properties": {
        "overview": {"type": "STRING"},
        "actions": {"type": "ARRAY", "items": {"type": "STRING"}},
        "articles": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {
                    "id": {"type": "INTEGER"},
                    "summary": {"type": "STRING"},
                    "points": {"type": "ARRAY", "items": {"type": "STRING"}},
                },
                "required": ["id", "summary"],
            },
        },
    },
    "required": ["overview", "articles"],
}


class ArticleText(HTMLParser):
    """Convert article HTML into readable plain text, never executing anything."""

    SKIP = {"script", "style", "noscript", "svg", "iframe", "video", "audio"}
    BLOCK = {
        "p", "div", "section", "article", "header", "footer", "main",
        "h1", "h2", "h3", "h4", "h5", "h6", "li", "tr", "table", "ul", "ol",
        "blockquote", "pre",
    }

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.skip_depth = 0

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP:
            self.skip_depth += 1
            return
        if self.skip_depth:
            return
        if tag == "li":
            self.parts.append("\n- ")
        elif tag in ("td", "th"):
            self.parts.append(" | ")
        elif tag in self.BLOCK:
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag in self.SKIP:
            if self.skip_depth:
                self.skip_depth -= 1
            return
        if self.skip_depth:
            return
        if tag in self.BLOCK:
            self.parts.append("\n")

    def handle_data(self, data):
        if not self.skip_depth:
            self.parts.append(data)

    def text(self) -> str:
        raw = "".join(self.parts)
        lines = [re.sub(r"[ \t\u00a0]+", " ", line).strip() for line in raw.splitlines()]
        return "\n".join(line for line in lines if line)


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def load_json(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


def extract_article(html: str) -> tuple[str, str]:
    """Return (title, plain body text) from a news article page."""
    payload_start = html.find("__NUXT__=")
    if payload_start < 0:
        raise ParseError("no __NUXT__ payload in the article page")
    payload = html[payload_start:]
    bindings = parse_bindings(payload)

    marker = re.search(r"newsDetail\s*:\s*\{", payload)
    if not marker:
        raise ParseError("no newsDetail in the article page")
    start = payload.find("{", marker.start())
    end = find_matching(payload, start, "{", "}")
    detail = LiteralParser(payload[start : end + 1], bindings).parse()
    if not isinstance(detail, dict):
        raise ParseError("article detail was not an object")

    post = detail.get("post")
    if not isinstance(post, dict):
        raise ParseError("article post was not an object")

    title = post.get("title") if isinstance(post.get("title"), str) else ""
    contents = post.get("contents")
    body_html = ""
    if isinstance(contents, list):
        for content in contents:
            if isinstance(content, dict) and isinstance(content.get("content"), str):
                if content["content"].strip():
                    body_html = content["content"]
                    break

    if not body_html:
        raise ParseError("article had no body text")

    parser = ArticleText()
    parser.feed(body_html)
    return title, parser.text()


def article_body(item: dict) -> tuple[str, str]:
    url = item.get("url")
    if not isinstance(url, str) or not url.startswith("https://pubg.com/"):
        url = f"{SOURCE}/{item['id']}"
    title, text = extract_article(fetch(url))
    if not text:
        raise ParseError("article text was empty after parsing")
    return title, text[:MAX_ARTICLE_CHARS]


def collect_articles(items: list[dict]) -> list[dict]:
    """Attach full text where available; keep the headline when a page fails."""
    articles = []
    for item in items[:HEADLINE_COUNT]:
        entry = {
            "id": item["id"],
            "title": item.get("title", ""),
            "category": item.get("category", "news"),
            "published": item.get("published", ""),
            "body": "",
        }
        try:
            title, body = article_body(item)
            if title and not entry["title"]:
                entry["title"] = title
            entry["body"] = body
        except Exception as exc:
            print(f"warning: could not read article {item['id']}: {exc}", file=sys.stderr)
        articles.append(entry)
    return articles


def build_prompt(articles: list[dict]) -> str:
    blocks = []
    for article in articles:
        body = article["body"] or "(The full article text could not be retrieved.)"
        blocks.append(
            f"### ARTICLE {article['id']}\n"
            f"Category: {article['category']}\n"
            f"Published: {article['published']}\n"
            f"Title: {article['title']}\n"
            f"Body:\n{body}\n"
        )
    return USER_PROMPT.replace("{{ARTICLES}}", "\n".join(blocks))


def post_json(url: str, body: dict, api_key: str, attempts: int = 3) -> dict:
    last_error: Exception | None = None
    raw = json.dumps(body).encode("utf-8")

    for attempt in range(1, attempts + 1):
        request = urllib.request.Request(
            url,
            data=raw,
            method="POST",
            headers={
                "Content-Type": "application/json",
                "Accept": "application/json",
                "User-Agent": USER_AGENT,
                "x-goog-api-key": api_key,
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=90) as response:
                return json.loads(response.read().decode("utf-8", "replace"))
        except urllib.error.HTTPError as exc:
            detail = ""
            try:
                detail = exc.read().decode("utf-8", "replace")[:300]
            except Exception:
                pass
            # Retry only on transient failures; auth and bad-request errors are final.
            if exc.code not in (408, 429, 500, 502, 503, 504):
                raise RuntimeError(f"Gemini HTTP {exc.code}: {detail or exc.reason}") from exc
            last_error = RuntimeError(f"Gemini HTTP {exc.code}: {detail or exc.reason}")
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            last_error = exc

        if attempt < attempts:
            time.sleep(2 * attempt)

    raise RuntimeError(f"Gemini request failed: {last_error}")


def extract_text(response: dict) -> str:
    candidates = response.get("candidates")
    if not isinstance(candidates, list) or not candidates:
        raise RuntimeError("Gemini returned no candidates")
    parts = candidates[0].get("content", {}).get("parts", [])
    chunks = []
    for part in parts:
        if not isinstance(part, dict) or part.get("thought"):
            continue
        text = part.get("text")
        if isinstance(text, str):
            chunks.append(text)
    if not chunks:
        raise RuntimeError("Gemini returned an empty response")
    return "".join(chunks).strip()


def parse_briefing(raw: str) -> dict:
    text = raw.strip()
    if text.startswith("```"):
        text = re.sub(r"^```[a-zA-Z]*\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        match = re.search(r"\{.*\}", text, re.DOTALL)
        if not match:
            return {"overview": clean_text(raw, 1600), "articles": []}
        try:
            data = json.loads(match.group(0))
        except json.JSONDecodeError:
            return {"overview": clean_text(raw, 1600), "articles": []}
    return data if isinstance(data, dict) else {}


def clean_text(value, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    text = re.sub(r"\s+", " ", value).strip()
    if len(text) > limit:
        text = text[: limit - 1].rstrip() + "\u2026"
    return text


def sanitize_briefing(data: dict, article_ids: list[int]) -> dict | None:
    overview = clean_text(data.get("overview"), 1600)

    actions = []
    raw_actions = data.get("actions")
    if isinstance(raw_actions, list):
        for action in raw_actions:
            text = clean_text(action, 280)
            if text and text not in actions and len(actions) < ACTION_LIMIT:
                actions.append(text)

    order = {article_id: index for index, article_id in enumerate(article_ids)}
    articles = []
    seen: set[int] = set()
    raw_articles = data.get("articles")
    if isinstance(raw_articles, list):
        for entry in raw_articles:
            if not isinstance(entry, dict):
                continue
            try:
                article_id = int(entry.get("id"))
            except (TypeError, ValueError):
                continue
            if article_id not in order or article_id in seen:
                continue
            summary = clean_text(entry.get("summary"), 1600)
            if not summary:
                continue
            points = []
            raw_points = entry.get("points")
            if isinstance(raw_points, list):
                for point in raw_points:
                    text = clean_text(point, 280)
                    if text and text not in points and len(points) < POINT_LIMIT:
                        points.append(text)
            seen.add(article_id)
            articles.append({"id": article_id, "summary": summary, "points": points})

    articles.sort(key=lambda article: order[article["id"]])
    if not overview and not articles:
        return None
    return {"overview": overview, "actions": actions, "articles": articles}


def summarize(articles: list[dict], model: str, api_key: str) -> dict:
    prompt = build_prompt(articles)

    generation_config = {
        "temperature": 0.3,
        "maxOutputTokens": 5000,
        "responseMimeType": "application/json",
        "responseSchema": RESPONSE_SCHEMA,
    }
    # A digest does not need a reasoning pass; disabling it keeps latency and
    # token use low. Other model ids may not accept the field.
    if "2.5-flash" in model:
        generation_config["thinkingConfig"] = {"thinkingBudget": 0}

    body = {
        "systemInstruction": {"parts": [{"text": SYSTEM_PROMPT}]},
        "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        "generationConfig": generation_config,
    }
    response = post_json(ENDPOINT.format(model=model), body, api_key)
    briefing = parse_briefing(extract_text(response))

    article_ids = [article["id"] for article in articles]
    cleaned = sanitize_briefing(briefing, article_ids)
    if not cleaned:
        raise RuntimeError("Gemini returned an empty briefing")

    return {
        "version": SUMMARY_VERSION,
        "generatedAt": now_iso(),
        "model": model,
        "source": SOURCE,
        "headlineIds": article_ids,
        **cleaned,
    }


def write_atomic(path: Path, data: dict) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(path)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true", help="do not write news-summary.json")
    parser.add_argument("--force", action="store_true", help="regenerate even when up to date")
    args = parser.parse_args()

    news = load_json(NEWS)
    if not isinstance(news, dict) or not isinstance(news.get("items"), list):
        print(f"error: {NEWS} is missing or invalid", file=sys.stderr)
        return 1

    items = [item for item in news["items"] if isinstance(item, dict) and isinstance(item.get("id"), int)]
    items.sort(key=lambda item: item.get("published", ""), reverse=True)
    if not items:
        print("error: news.json has no usable headlines", file=sys.stderr)
        return 1

    model = os.environ.get("GEMINI_MODEL", "").strip() or DEFAULT_MODEL
    headline_ids = [item["id"] for item in items[:HEADLINE_COUNT]]

    existing = load_json(OUT)
    if (
        not args.force
        and isinstance(existing, dict)
        and existing.get("version") == SUMMARY_VERSION
        and existing.get("headlineIds") == headline_ids
        and existing.get("model") == model
        and existing.get("overview")
        and existing.get("articles")
    ):
        print(f"briefing is up to date ({len(headline_ids)} articles, {model})")
        return 0

    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        print("GEMINI_API_KEY is not set; skipping the AI briefing.")
        return 0

    articles = collect_articles(items)
    readable = [article for article in articles if article["body"]]
    if not readable:
        print("warning: no article text could be read; keeping the existing briefing.", file=sys.stderr)
        return 0

    try:
        summary = summarize(articles, model, api_key)
    except Exception as exc:
        print(f"warning: could not generate the AI briefing: {exc}", file=sys.stderr)
        return 0

    print(
        f"generated briefing with {model}: "
        f"{len(summary['articles'])}/{len(articles)} articles, "
        f"{len(summary['actions'])} actions"
    )
    if args.check:
        return 0

    write_atomic(OUT, summary)
    print(f"wrote {OUT}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
