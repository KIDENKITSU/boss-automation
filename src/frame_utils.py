"""
BOSS 页面业务 iframe 工具。

BOSS 招聘端主页面常只包含左侧导航和顶部账号栏，真实推荐/搜索/职位内容在
`/web/frame/...` iframe 中。所有业务内容读取都应优先使用这些 frame。
"""

import asyncio
from dataclasses import dataclass
from typing import Any

from playwright.async_api import Page, Frame


MENU_HINTS = (
    "职位管理",
    "推荐牛人",
    "牛人管理",
    "工具箱",
    "招聘规范",
    "账号权益",
)

BUSINESS_URL_HINTS = (
    "/web/frame/",
    "/web/geek/",
    "/web/chat/geek",
    "/web/chat/job",
)

BUSINESS_TEXT_HINTS = (
    "活跃",
    "在线",
    "本科",
    "硕士",
    "博士",
    "经验",
    "岁",
    "收藏",
    "沟通",
    "搜索",
    "筛选",
    "职位",
)


@dataclass
class FrameSummary:
    index: int
    url: str
    name: str
    text_length: int
    text_preview: str
    score: int


def is_probably_menu_text(text: str) -> bool:
    stripped = (text or "").strip()
    return bool(stripped) and len(stripped) < 180 and sum(1 for h in MENU_HINTS if h in stripped) >= 3


async def _safe_frame_text(frame: Frame | Page, limit: int = 1200) -> str:
    try:
        return await frame.evaluate(
            """(limit) => document.body ? (document.body.innerText || '').slice(0, limit) : ''""",
            limit,
        )
    except Exception:
        return ""


async def _safe_has_visible_input(frame: Frame | Page) -> bool:
    try:
        return bool(await frame.evaluate("""
            () => Array.from(document.querySelectorAll('input, textarea')).some(el => {
                const style = window.getComputedStyle(el);
                const rect = el.getBoundingClientRect();
                const type = (el.getAttribute('type') || '').toLowerCase();
                return type !== 'hidden'
                    && style.display !== 'none'
                    && style.visibility !== 'hidden'
                    && rect.width > 10
                    && rect.height > 10;
            })
        """))
    except Exception:
        return False


async def summarize_frames(page: Page) -> list[FrameSummary]:
    summaries: list[FrameSummary] = []
    targets: list[Frame | Page] = [page] + list(page.frames)
    seen = set()
    for target in targets:
        url = getattr(target, "url", "") or ""
        name = getattr(target, "name", "") or ""
        key = (url, name)
        if key in seen:
            continue
        seen.add(key)
        text = await _safe_frame_text(target, limit=500)
        text_len = len(text)
        score = _score_frame(url, name, text, await _safe_has_visible_input(target))
        summaries.append(
            FrameSummary(
                index=len(summaries),
                url=url,
                name=name,
                text_length=text_len,
                text_preview=" ".join(text.split())[:160],
                score=score,
            )
        )
    summaries.sort(key=lambda item: item.score, reverse=True)
    return summaries


def _score_frame(url: str, name: str, text: str, has_input: bool) -> int:
    lower_url = (url or "").lower()
    score = 0
    if any(h in lower_url for h in BUSINESS_URL_HINTS):
        score += 100
    if "frame" in (name or "").lower():
        score += 25
    if text:
        score += min(len(text), 600) // 10
    if has_input:
        score += 60
    if any(h in text for h in BUSINESS_TEXT_HINTS):
        score += 30
    if is_probably_menu_text(text):
        score -= 80
    if lower_url.startswith(("about:", "chrome:", "edge:", "devtools:")):
        score -= 100
    return score


async def get_business_context(
    page: Page,
    timeout: int = 30,
    min_text_length: int = 1,
    purpose: str = "业务区域",
    url_must_contain: str | None = None,
    url_must_not_contain: str | None = None,
) -> Frame | Page | None:
    """选择最像业务内容的 frame；找不到时返回 None。"""
    deadline = asyncio.get_running_loop().time() + timeout
    last_summaries: list[FrameSummary] = []

    while asyncio.get_running_loop().time() < deadline:
        summaries = await summarize_frames(page)
        last_summaries = summaries
        for summary in summaries:
            if url_must_contain and url_must_contain not in summary.url:
                continue
            if url_must_not_contain and url_must_not_contain in summary.url:
                continue
            if summary.score < 40:
                continue
            if summary.text_length < min_text_length:
                continue
            target = _find_target_by_summary(page, summary)
            if target:
                return target
        await asyncio.sleep(0.5)

    print_frame_diagnostics(last_summaries, f"{purpose} 未找到稳定 iframe")
    return None


def _find_target_by_summary(page: Page, summary: FrameSummary) -> Frame | Page | None:
    if summary.url == page.url and not summary.name:
        return page
    for frame in page.frames:
        if (frame.url or "") == summary.url and (frame.name or "") == summary.name:
            return frame
    return None


async def evaluate_in_business_context(
    page: Page,
    script: str,
    arg: Any = None,
    timeout: int = 30,
    min_text_length: int = 1,
    purpose: str = "业务区域",
    url_must_contain: str | None = None,
    url_must_not_contain: str | None = None,
) -> Any:
    """在业务 frame 中执行 JS；frame detach 时会重选并重试。"""
    last_error: Exception | None = None
    for _ in range(max(1, timeout * 2)):
        target = await get_business_context(
            page,
            timeout=1,
            min_text_length=min_text_length,
            purpose=purpose,
            url_must_contain=url_must_contain,
            url_must_not_contain=url_must_not_contain,
        )
        if not target:
            await asyncio.sleep(0.5)
            continue
        try:
            if arg is None:
                return await target.evaluate(script)
            return await target.evaluate(script, arg)
        except Exception as e:
            last_error = e
            if "detached" not in str(e).lower() and "destroyed" not in str(e).lower():
                raise
            await asyncio.sleep(0.5)
    if last_error:
        raise last_error
    raise TimeoutError(f"{purpose} 执行超时")


def print_frame_diagnostics(summaries: list[FrameSummary], title: str = "frame 诊断"):
    print(f"   🧭 {title}:")
    if not summaries:
        print("      未发现 frame")
        return
    for item in summaries[:6]:
        print(
            f"      score={item.score:<4} len={item.text_length:<4} "
            f"name={item.name or '-'} url={item.url[:90]} text={item.text_preview[:80]}"
        )
