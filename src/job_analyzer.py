"""
岗位分析模块 v2.3
==================
从 BOSS直聘招聘端提取岗位信息，按浏览量排序 Top 10。

v2.3: 更健壮的 SPA 等待、多页面回退、保存调试 HTML、增强文本解析
"""

import asyncio
import re
import json
from pathlib import Path
from playwright.async_api import Page

from src.browser import safe_navigate, wait_for_page_ready
from src.humanizer import random_delay
from src.page_guard import assert_not_blocked, wait_for_stable_page
from src.frame_utils import (
    evaluate_in_business_context,
    get_business_context,
    is_probably_menu_text,
    print_frame_diagnostics,
    summarize_frames,
)


PROJECT_ROOT = Path(__file__).resolve().parent.parent

CITIES = [
    "北京", "上海", "深圳", "广州", "杭州", "成都", "武汉", "南京",
    "苏州", "西安", "长沙", "天津", "重庆", "东莞", "合肥", "郑州",
    "济南", "青岛", "大连", "厦门", "福州", "无锡", "宁波", "佛山",
    "南昌", "南宁", "昆明", "贵阳", "石家庄", "哈尔滨", "长春", "沈阳",
    "太原", "兰州", "海口", "银川", "西宁", "拉萨", "乌鲁木齐",
    "珠海", "惠州", "中山", "常州", "南通", "徐州", "温州", "绍兴",
]

NON_JOB_TEXT_HINTS = (
    "职位管理",
    "推荐牛人",
    "牛人管理",
    "工具箱",
    "招聘规范",
    "我的客服",
    "招聘数据",
    "账号权益",
    "个人中心",
    "升级VIP",
)

RECOMMEND_NON_REGION_HINTS = NON_JOB_TEXT_HINTS + (
    "今日违规公告",
    "违规公告",
    "公告",
    "安全提醒",
    "招聘规范",
    "账号权益",
    "我的客服",
)


async def analyze_jobs(page: Page, config: dict, storage) -> list[dict]:
    """分析岗位流量，返回 Top 10"""
    urls = config.get("urls", {})
    recruit_home = urls.get("recruit_home", "https://www.zhipin.com/web/chat/recommend")

    print("\n📊 阶段 1：岗位流量分析")
    print("-" * 40)

    # 已在招聘端时不主动刷新页面，避免把用户观察到的页面打回初始状态。
    if "zhipin.com/web/chat" in page.url:
        print(f"   已在招聘端: {page.url[:120]}")
    else:
        print(f"   导航: {recruit_home}")
        try:
            await page.goto(recruit_home, wait_until="domcontentloaded", timeout=30000)
        except Exception:
            pass
    try:
        await wait_for_stable_page(
            page,
            timeout=60,
            min_text_length=80,
            require_recruiter=True,
            where="阶段1进入招聘端",
        )
    except TimeoutError as e:
        print(f"   ⚠️ {e}")
        await asyncio.sleep(5)

    current_url = page.url
    print(f"   实际 URL: {current_url[:120]}")
    if "login" in current_url.lower() or "user" in current_url.lower():
        print(f"   ⚠️ 被重定向到登录页")
        return []
    await assert_not_blocked(page, "阶段1岗位分析")

    # 保存并检查页面内容
    await _save_debug_html_async(page)

    # dry-run 优先使用当前已稳定展示的推荐牛人业务区，避免再点击职位管理造成
    # BOSS iframe 反复重载。
    if config.get("_dry_run"):
        fallback_job = await _extract_current_recommend_job(page)
        if fallback_job:
            fallback_job["rank"] = 1
            storage.save_jobs([fallback_job])
            print("   🧪 测试模式使用当前推荐职位，不再跳转职位管理")
            _print_top_jobs([fallback_job])
            return [fallback_job]

    # 关键: BOSS SPA — 需要点击侧边栏 "职位管理" 才能看到岗位列表
    print("   点击「职位管理」...")
    clicked = await _click_sidebar_job_manage(page, timeout=20 if config.get("_dry_run") else 60)
    await _save_debug_html_async(page, suffix="_after_click")
    if not clicked:
        if config.get("_dry_run"):
            fallback_job = await _extract_current_recommend_job(page)
            if fallback_job:
                fallback_job["rank"] = 1
                storage.save_jobs([fallback_job])
                print("   🧪 职位管理未打开，测试模式改用当前推荐职位")
                _print_top_jobs([fallback_job])
                return [fallback_job]
        print("   ⚠️ 未能进入真正的职位列表，停止阶段1，避免在菜单页反复刷新/误解析。")
        return []

    # 策略1: API 提取
    jobs = await _try_api_multi(page, config)
    if jobs:
        print(f"   ✅ API: {len(jobs)} 个岗位")

    # 策略2: 页面文本解析
    if not jobs:
        print("   API 无数据，尝试文本解析...")
        jobs = await _extract_from_full_text(page)

    # 策略3: DOM 扫描
    if not jobs:
        print("   文本解析无数据，DOM 扫描...")
        await _safe_scroll(page)
        jobs = await _extract_generic_dom(page)

    if not jobs:
        _print_diagnostic(page)
        return []

    jobs = _filter_plausible_jobs(jobs)
    if not jobs:
        print("   ⚠️ 解析结果均不像真实岗位，已丢弃。")
        _print_diagnostic(page)
        return []

    # 排序
    jobs.sort(key=lambda j: j.get("view_count", 0), reverse=True)
    top_n = min(10, len(jobs))
    top_jobs = jobs[:top_n]
    for i, j in enumerate(top_jobs):
        j["rank"] = i + 1

    _print_top_jobs(top_jobs)

    to_save = [{
        "region": j["region"], "job_title": j.get("job_title", "未知"),
        "view_count": j.get("view_count", 0), "rank": j["rank"], "url": j.get("url", page.url),
    } for j in top_jobs]
    storage.save_jobs(to_save)
    print(f"\n💾 已保存 {len(to_save)} 条")

    return top_jobs


async def _extract_current_recommend_job(page: Page) -> dict | None:
    """dry-run 兜底：从当前推荐牛人 frame 提取当前职位。"""
    try:
        data = await evaluate_in_business_context(
            page,
            """
            () => {
                const url = location.href;
                const params = new URL(url).searchParams;
                const text = document.body ? document.body.innerText || '' : '';
                const lines = text.split('\\n').map(s => s.trim()).filter(Boolean);
                const badHints = ['违规公告', '今日违规公告', '招聘规范', '账号权益', '我的客服'];
                let title = '';
                for (const line of lines) {
                    const looksSalary = line.includes('元/月') || /\\d+(?:\\.\\d+)?(?:-\\d+(?:\\.\\d+)?)?\\s*[kK]/.test(line);
                    if (looksSalary && !badHints.some(h => line.includes(h))) {
                        title = line;
                        break;
                    }
                }
                let jobId = params.get('jobid') || params.get('jobId') || '';
                if (!jobId || jobId === 'null') {
                    const resources = performance.getEntriesByType('resource').map(e => e.name);
                    for (const item of resources.reverse()) {
                        const m = item.match(/[?&]jobId=([^&]+)/i) || item.match(/[?&]jobid=([^&]+)/i);
                        if (m && m[1] && m[1] !== 'null') {
                            jobId = decodeURIComponent(m[1]);
                            break;
                        }
                    }
                }
                return { url, jobId, lines: lines.slice(0, 12), title };
            }
            """,
            timeout=8,
            min_text_length=20,
            purpose="当前推荐职位",
            url_must_contain="/web/frame/recommend/",
        )
    except Exception:
        return None

    title = (data.get("title") or "").strip()
    job_id = (data.get("jobId") or "").strip()
    if not title or not job_id or _looks_like_non_job_text(title):
        return None

    region = _extract_region_from_recommend_title(title) or "当前推荐"
    for line in data.get("lines") or []:
        if region != "当前推荐":
            break
        if _is_valid_recommend_region_line(line):
            region = line
            break

    return {
        "region": region,
        "job_title": title[:80],
        "view_count": 0,
        "rank": 1,
        "url": data.get("url") or page.url,
        "source": "recommend_frame",
        "recommend_job_id": job_id,
    }


def _looks_like_non_job_text(text: str) -> bool:
    return any(h in (text or "") for h in RECOMMEND_NON_REGION_HINTS)


def _is_valid_recommend_region_line(line: str) -> bool:
    text = (line or "").strip()
    if not 2 <= len(text) <= 10:
        return False
    if not re.fullmatch(r"[\u4e00-\u9fa5]+", text):
        return False
    if any(h in text for h in RECOMMEND_NON_REGION_HINTS):
        return False
    if any(h in text for h in ("推荐", "最新", "筛选", "元/月", "K", "k")):
        return False
    return True


def _extract_region_from_recommend_title(title: str) -> str | None:
    """从推荐页岗位标题中提取城市，避免把公告/菜单行误当地区。"""
    text = (title or "").strip()
    salary_match = re.search(
        r"\d+(?:\.\d+)?(?:-\d+(?:\.\d+)?)?\s*(?:元/月|元/天|元/时|[kK])",
        text,
    )
    before_salary = text[:salary_match.start()].strip() if salary_match else text

    for pattern in (
        r"[_｜|]\s*([\u4e00-\u9fa5]{2,10})\s*$",
        r"\s([\u4e00-\u9fa5]{2,10})\s*$",
    ):
        match = re.search(pattern, before_salary)
        if match:
            candidate = match.group(1).strip()
            if _is_valid_recommend_region_line(candidate):
                return candidate

    for city in CITIES:
        if city in text:
            return city
    return None


def _filter_plausible_jobs(jobs: list[dict]) -> list[dict]:
    """过滤侧边栏/账号信息被误识别成岗位的结果。"""
    filtered = []
    seen = set()
    for job in jobs:
        region = str(job.get("region") or "").strip()
        title = str(job.get("job_title") or "").strip()
        joined = f"{region}\n{title}"
        if not region or region not in CITIES:
            continue
        if not title or len(title) > 80:
            continue
        if any(h in joined for h in NON_JOB_TEXT_HINTS):
            continue
        key = (region, title)
        if key in seen:
            continue
        seen.add(key)
        filtered.append(job)
    return filtered


# ========== 调试工具 ==========

async def _save_debug_html_async(page: Page, suffix: str = ""):
    """异步保存页面文本 + HTML 结构"""
    try:
        text = await page.evaluate(
            "() => (document.body ? document.body.innerText : '') || ''"
        )
        # 也获取 HTML 结构（截取前 8000 字符）
        html = await page.evaluate("""
            () => {
                const main = document.querySelector('main, [class*=\"content\"], [class*=\"main\"], #app');
                const el = main || document.body;
                return el ? el.innerHTML.substring(0, 8000) : '';
            }
        """)
        debug_path = PROJECT_ROOT / "data" / f"page_html_snippet{suffix}.txt"
        debug_path.parent.mkdir(parents=True, exist_ok=True)
        with open(debug_path, "w", encoding="utf-8") as f:
            f.write(f"URL: {page.url}\nText length: {len(text)}\n\n")
            f.write("=== INNER TEXT ===\n")
            f.write(text[:3000])
            f.write("\n\n=== HTML STRUCTURE ===\n")
            f.write(html[:5000])
            f.write("\n\n=== FRAMES ===\n")
            for item in await summarize_frames(page):
                f.write(
                    f"score={item.score} len={item.text_length} name={item.name} "
                    f"url={item.url}\n{item.text_preview}\n\n"
                )
    except Exception:
        pass


# ========== SPA 等待 ==========

async def _wait_for_spa_ready(page: Page, timeout: int = 20) -> bool:
    """等待 SPA 渲染：loading 消失 + 有内容"""
    for i in range(timeout * 2):
        try:
            ok = await page.evaluate("""
                () => {
                    // 检查常见 loading 元素
                    const selectors = ['.page-loading', '.loading', '[class*="loading"]', '[class*="spin"]'];
                    for (const sel of selectors) {
                        const el = document.querySelector(sel);
                        if (el && window.getComputedStyle(el).display !== 'none') return false;
                    }
                    // 检查是否有有意义的内容（文字 > 100 字符）
                    const text = document.body ? document.body.innerText || '' : '';
                    return text.length > 100;
                }
            """)
            if ok:
                print(f"   ✅ SPA 就绪 ({i*0.5:.0f}s)")
                return True
        except Exception:
            pass
        await asyncio.sleep(0.5)

    # 即使超时也检查当前状态
    try:
        text_len = await page.evaluate(
            "() => document.body ? document.body.innerText.length : 0"
        )
        print(f"   ⚠️ SPA 超时 ({timeout}s), 当前文本长度: {text_len}")
    except Exception:
        print(f"   ⚠️ SPA 超时 ({timeout}s)")
    return False


# ========== API 多端点提取 ==========

async def _try_api_multi(page: Page, config: dict) -> list[dict]:
    """尝试多个 BOSS API 端点获取岗位列表"""
    endpoints = [
        # 招聘端职位列表
        "/wapi/zprecruit/position/list?page=1&pageSize=50&status=1",
        "/wapi/zprecruit/position/list?page=1&pageSize=50",
        "/wapi/zprecruit/job/list?page=1&pageSize=50",
        "/wapi/zprecruit/home/index/guess?page=1&pageSize=50",
        # 牛人推荐端的 position
        "/wapi/zpgeek/chat/position/list?page=1&pageSize=50",
        # 另一个可能的端点
        "/wapi/zprecruit/chat/job/list?page=1&pageSize=50",
        "/wapi/zprecruit/recruit/job/list?page=1&pageSize=50",
    ]

    for ep in endpoints:
        try:
            result = await evaluate_in_business_context(page, """
                async ([url]) => {
                    try {
                        const resp = await fetch(url, {
                            credentials: 'include',
                            headers: {
                                'Accept': 'application/json, text/plain, */*',
                                'X-Requested-With': 'XMLHttpRequest',
                                'Referer': location.href,
                            }
                        });
                        const text = await resp.text();
                        try {
                            const data = JSON.parse(text);
                            return { ok: data.code === 0, data: data };
                        } catch(e) {
                            return { ok: false, error: 'parse error: ' + text.substring(0,100) };
                        }
                    } catch(e) {
                        return { ok: false, error: e.message };
                    }
                }
            """, [f"https://www.zhipin.com{ep}"])

            if result.get("ok") and result.get("data"):
                jobs = _parse_api_response(result["data"])
                if jobs:
                    print(f"   ✅ API 端点命中: {ep}")
                    return jobs
                else:
                    print(f"   🔍 API {ep} 返回成功但解析为空")
            else:
                err = result.get("error", "未知")
                print(f"   🔍 {ep}: {err[:80]}")
        except Exception as e:
            print(f"   🔍 {ep}: 异常 {e}")
            continue

    return []


def _parse_api_response(data: dict) -> list[dict]:
    """解析 API 响应，提取岗位列表"""
    zp = data.get("zpData", data)
    items = zp.get("list") or zp.get("positionList") or zp.get("jobList") or zp.get("items") or zp.get("data") or []

    if isinstance(items, dict):
        items = items.get("list") or items.get("items") or []

    if not isinstance(items, list):
        return []

    jobs = []
    for item in items:
        region = (item.get("cityName") or item.get("areaName") or
                  item.get("city") or item.get("areaDistrict") or "")
        title = (item.get("positionName") or item.get("jobName") or
                 item.get("title") or item.get("name") or "")
        views = (item.get("viewCount") or item.get("pv") or
                 item.get("visitCount") or item.get("view") or 0)

        if region or title:
            jobs.append({
                "region": str(region),
                "job_title": str(title) if title else "未知岗位",
                "view_count": int(views) if views else 0,
            })

    return jobs


# ========== 文本解析（兜底方案1）==========

async def _extract_from_full_text(page: Page) -> list[dict]:
    """从整个页面的可见文本中解析岗位数据"""
    # 先保存调试文本
    try:
        text = await evaluate_in_business_context(
            page,
            "() => document.body ? (document.body.innerText || '') : ''",
            timeout=10,
            min_text_length=1,
            purpose="岗位文本解析",
            url_must_contain="/web/frame/job/",
        )
    except Exception:
        return []

    if len(text) < 100 or is_probably_menu_text(text):
        print(f"   ⚠️ 页面文本太短 ({len(text)} 字符)")
        return []

    # 保存调试文件
    try:
        debug_path = PROJECT_ROOT / "data" / "page_html_snippet.txt"
        debug_path.parent.mkdir(parents=True, exist_ok=True)
        with open(debug_path, "w", encoding="utf-8") as f:
            f.write(f"URL: {page.url}\nText length: {len(text)}\n\n{text[:5000]}")
    except Exception:
        pass

    lines = [l.strip() for l in text.split("\n") if l.strip()]
    jobs = _parse_job_lines(lines)

    # 如果没解析到，打印一些文本帮助调试
    if not jobs:
        print(f"   页面文本 ({len(text)} 字符), {len(lines)} 行, 前20行:")
        for i, line in enumerate(lines[:20]):
            print(f"     [{i}] {line[:100]}")
        print(f"   ...(共 {len(lines)} 行)")

    return jobs


def _parse_job_lines(lines: list[str]) -> list[dict]:
    """从文本行中解析岗位"""
    jobs = []
    view_pattern = re.compile(r'(\d+(?:\.\d+)?)\s*万?\s*(?:人?看[过]?|次?查看|浏览)')

    for i, line in enumerate(lines):
        # 检查是否包含城市名
        city = None
        for c in CITIES:
            if c in line:
                city = c
                break
        if not city:
            continue

        # 检查是否包含浏览量
        vm = view_pattern.search(line)
        views = 0
        if vm:
            num = float(vm.group(1))
            views = int(num * 10000) if "万" in vm.group(0) else int(num)

        title = line.replace(city, "").strip()
        # 去除浏览量部分
        title = view_pattern.sub("", title).strip()
        if not title:
            title = lines[i - 1].strip() if i > 0 else "未知岗位"

        jobs.append({
            "region": city,
            "job_title": title[:60],
            "view_count": views,
        })

    return jobs


# ========== 通用 DOM 扫描（兜底方案2）==========

async def _scroll_full(page: Page, config: dict):
    """安全滚动全页"""
    pause = config.get("search", {}).get("page_scroll_pause", 2.0)
    for _ in range(10):
        prev = await page.evaluate("() => document.body ? document.body.innerText.length : 0")
        try:
            await page.evaluate("() => { if(document.body) window.scrollTo(0, document.body.scrollHeight); }")
        except Exception:
            break
        await asyncio.sleep(pause)
        cur = await page.evaluate("() => document.body ? document.body.innerText.length : 0")
        if cur == prev:
            break


async def _extract_generic_dom(page: Page) -> list[dict]:
    """最通用 DOM 扫描：所有有链接的块级元素"""
    try:
        raw = await evaluate_in_business_context(page, """
            () => {
                const results = [];
                // 扫描所有 <a> 标签（岗位通常可点击）
                document.querySelectorAll('a[href]').forEach(a => {
                    const text = (a.innerText || '').trim();
                    if (text.length > 5 && text.length < 200) {
                        results.push({ text, href: a.getAttribute('href') });
                    }
                });
                // 也扫描所有 <li>
                document.querySelectorAll('li').forEach(li => {
                    const text = (li.innerText || '').trim();
                    if (text.length > 10 && text.length < 500) {
                        results.push({ text, href: '' });
                    }
                });
                return results;
            }
        """, url_must_contain="/web/frame/job/")

        jobs = []
        for item in raw:
            text = item.get("text", "")
            jobs.extend(_parse_job_lines([text]))

        # 去重
        seen = set()
        unique = []
        for j in jobs:
            key = f"{j['region']}|{j['job_title']}"
            if key not in seen:
                seen.add(key)
                unique.append(j)
        return unique

    except Exception:
        return []


# ========== 辅助 ==========

# ========== 侧边栏交互 ==========

async def _click_sidebar_job_manage(page: Page, timeout: int = 60) -> bool:
    """在 BOSS SPA 侧边栏中点击「职位管理」，并等待职位列表加载完成"""
    selectors = [
        "text=职位管理",
        "a:has-text('职位管理')",
        "li:has-text('职位管理')",
        "span:has-text('职位管理')",
        "div:has-text('职位管理')",
        "[class*='menu']:has-text('职位管理')",
        "[class*='sidebar']:has-text('职位管理')",
        "[class*='nav']:has-text('职位管理')",
        "[class*='tab']:has-text('职位管理')",
    ]
    for sel in selectors:
        try:
            el = await page.wait_for_selector(sel, timeout=3000)
            if el:
                # 用 JS click 更隐蔽
                await el.evaluate("el => el.click()")
                print(f"   ✅ 点击成功: {sel}")
                try:
                    await page.wait_for_load_state("domcontentloaded", timeout=10000)
                except Exception:
                    pass
                if await _wait_for_job_list(page, timeout=timeout):
                    return True
                print("   ⚠️ 点击后没有加载出职位列表")
                return False
        except Exception:
            continue

    print("   ⚠️ 无法进入职位管理页面")
    return False


async def _wait_for_job_list(page: Page, timeout: int = 60) -> bool:
    """等待职位列表加载完成（不再显示'加载中'，且内容充足）"""
    for i in range(timeout * 2):
        status = await assert_not_blocked(page, "等待职位列表")
        try:
            target = await get_business_context(
                page,
                timeout=1,
                min_text_length=1,
                purpose="职位列表",
                url_must_contain="/web/frame/job/",
            )
            if not target:
                ok = False
            else:
                ok = await target.evaluate("""
                () => {
                    const text = document.body ? document.body.innerText || '' : '';
                    // 检查是否还在加载中
                    if (text.includes('加载中') && text.length < 80) return false;
                    if (text.length < 120) return false;
                    const menuHints = ['职位管理', '推荐牛人', '牛人管理', '工具箱', '招聘规范', '账号权益'];
                    if (text.length < 220 && menuHints.filter(w => text.includes(w)).length >= 3) return false;
                    // 检查是否有职位列表内容（至少包含一些岗位相关文字）
                    const jobHints = ['在招', '招聘中', '职位', '浏览', '沟通', '曝光', '刷新', '编辑', '发布'];
                    if (text.length > 200 && jobHints.some(w => text.includes(w))) return true;
                    // 如果 URL 包含 job/list，看有没有表格/列表
                    const hasTable = !!document.querySelector('table, [class*="table"], [class*="list"], [class*="card"]');
                    if (hasTable && text.length > 100) return true;
                    return false;
                }
            """)
            if ok:
                print(f"   ✅ 职位列表加载完成 ({i*0.5:.0f}s, URL: {page.url})")
                return True
        except Exception:
            pass
        if i > 0 and i % 20 == 0:
            print(f"   ⏳ 等待职位列表加载... {i//2}s (文本 {status.text_length} 字)")
            print_frame_diagnostics(await summarize_frames(page), "当前 frame 状态")
        await asyncio.sleep(0.5)
    print(f"   ⚠️ 职位列表加载超时 ({timeout}s)")
    return False


# ========== 安全滚动 ==========

async def _safe_scroll(page: Page):
    """安全滚动，处理页面跳转"""
    for _ in range(5):
        try:
            await page.evaluate("window.scrollBy(0, 500)")
            await asyncio.sleep(1)
        except Exception:
            break


def _print_diagnostic(page: Page):
    """打印诊断信息"""
    print("⚠️  未提取到岗位数据。")
    print("   诊断建议：")
    print(f"   当前 URL: {page.url}")
    print("   1. 确认浏览器页面有岗位列表可见")
    print("   2. F12 → Network → 搜索 'position' 或 'list' → 查看 API 响应")
    print("   3. 查看 data/page_html_snippet.txt 了解页面实际文本内容")
    print("   4. 检查是否招聘端页面结构已改版")


def _print_top_jobs(jobs):
    print(f"\n{'='*60}")
    print(f"🏆 Top {len(jobs)} 岗位")
    print(f"{'='*60}")
    print(f"{'排名':<6}{'地区':<14}{'岗位名':<24}{'浏览量':>10}")
    print("-" * 56)
    for j in jobs:
        print(f"#{j['rank']:<5}{j['region']:<14}{j['job_title'][:22]:<24}{j['view_count']:>10}")
    print(f"{'='*60}")
