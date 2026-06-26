"""
候选人搜索与筛选模块 v3.0
==========================
使用页面 DOM 交互（不使用 API），避免触发 BOSS JS 反爬检测。
"""

import asyncio
import json
from typing import Optional
from playwright.async_api import Page
from urllib.parse import urlparse, parse_qs

from src.filters import CandidateFilter
from src.humanizer import random_delay, action_delay, micro_pause
from src.page_guard import assert_not_blocked, wait_for_stable_page
from src.page_actions import click_first_visible, fill_text_and_enter
from src.frame_utils import (
    evaluate_in_business_context,
    get_business_context,
    print_frame_diagnostics,
    summarize_frames,
)


async def search_and_filter(
    page: Page,
    job: dict,
    config: dict,
    storage,
) -> int:
    """对单个地区搜索并筛选候选人"""
    job_id = job.get("id") or job.get("rank", 0)
    region = job.get("region", "未知")
    job_title = job.get("job_title", "未知岗位")

    search_cfg = config.get("search", {})
    max_pages = search_cfg.get("max_pages_per_location", 8)
    max_per_location = config.get("bookmark", {}).get("max_per_location", 60)
    candidates_per_page = search_cfg.get("candidates_per_page", 15)

    print(f"\n  🔍 地区: {region} | 岗位: {job_title}")
    print(f"  " + "-" * 50)

    filt = CandidateFilter(config)

    # 只在必要时导航一次到招聘端
    recruit_home = config.get("urls", {}).get("recruit_home", "https://www.zhipin.com/web/chat/recommend")
    if "web/chat" not in page.url:
        print(f"    📍 进入招聘端...")
        try:
            await page.goto(recruit_home, wait_until="domcontentloaded", timeout=20000)
            await asyncio.sleep(5)
        except Exception as e:
            print(f"    ⚠️ 导航失败: {e}")
            return 0
    else:
        print(f"    📍 已在招聘端，跳过导航")
    await assert_not_blocked(page, "阶段2进入搜索前")

    # 低干扰路径：当前页面已经是「推荐牛人」业务区时，直接读取推荐接口，
    # 不再点击搜索，避免页面回到原始界面反复刷新。
    rec_count = await _try_recommend_candidates(
        page,
        job,
        config,
        storage,
        filt,
        max_per_location,
        max_pages=max_pages,
        page_size=candidates_per_page,
    )
    if rec_count is not None:
        return rec_count

    # Step 1: 点击 "搜索" 进入搜索页
    search_query = f"{region} {job_title}"
    ok = await _go_to_search_page(page, search_query)
    if not ok:
        print(f"    ⚠️ 无法进入搜索页面")
        return 0

    eligible_count = 0
    processed_count = 0

    for page_num in range(1, max_pages + 1):
        if eligible_count >= max_per_location:
            print(f"    ✅ 已达到 {max_per_location} 人上限")
            break

        print(f"    📄 第 {page_num} 页...")
        await asyncio.sleep(3)

        # 提取当前页候选人
        candidates = await _extract_candidates_dom(page)
        if not candidates:
            print(f"    ⚠️ 当前页无候选人数据")
            has_next = await _go_to_next_page(page)
            if not has_next:
                break
            continue

        print(f"    当前页 {len(candidates)} 人，逐人筛选...")

        for idx, candidate in enumerate(candidates):
            profile_url = candidate.get("url", "")

            # 去重
            if profile_url and storage.candidate_exists(job_id, profile_url):
                continue

            if eligible_count >= max_per_location:
                break

            # DOM 方式获取详情信息
            detail_info = {
                "name": candidate.get("name", "未知"),
                "profile_url": profile_url,
                "education_text": candidate.get("text", ""),
                "full_text": candidate.get("text", ""),
            }

            processed_count += 1

            # 评估
            result = filt.evaluate(detail_info)

            # 保存
            storage.save_candidate(
                job_id=job_id,
                name=candidate.get("name", "未知"),
                profile_url=profile_url,
                info=detail_info,
                education_ok=result.get("education_ok", False),
                english_ok=result.get("english_ok", False),
                age_ok=result.get("age_ok", False),
                target_group_ok=result.get("target_group_ok", False),
                status="eligible" if result["eligible"] else "rejected",
                reject_reason=result.get("reject_reason", ""),
            )

            if result["eligible"]:
                eligible_count += 1
                print(f"      ✅ #{idx+1} {candidate.get('name', '?')} → 符合 (累计 {eligible_count})")
            else:
                reason = result.get("reject_reason", "未知")[:50]
                print(f"      ❌ #{idx+1} {candidate.get('name', '?')} → {reason}")

            await action_delay(1, 3)

        # 翻页
        if eligible_count < max_per_location and page_num < max_pages:
            has_next = await _go_to_next_page(page)
            if not has_next:
                print(f"    ⛔ 没有更多页面了")
                break
            await random_delay(2, 4)

    print(f"    📊 [{region}] 总结: 处理 {processed_count} 人, 符合 {eligible_count} 人")
    return eligible_count


# ========== 推荐牛人 API 低干扰提取 ==========

async def _try_recommend_candidates(
    page: Page,
    job: dict,
    config: dict,
    storage,
    filt: CandidateFilter,
    max_per_location: int,
    max_pages: int = 2,
    page_size: int = 15,
) -> int | None:
    """从当前推荐牛人 frame 的接口提取候选人；不可用时返回 None。"""
    job_id = job.get("id") or job.get("rank", 0)
    job_url = job.get("url") or ""
    if "/web/frame/recommend/" not in job_url and not config.get("_dry_run"):
        return None

    max_pages = max(1, int(max_pages or 1))
    page_size = max(1, int(page_size or 15))
    target_count = max(max_per_location, page_size)

    try:
        data = await evaluate_in_business_context(
            page,
            """
            async ({ jobUrl, maxPages, targetCount }) => {
                const current = new URL(location.href);
                const fromJob = jobUrl ? new URL(jobUrl, location.href) : current;
                let jobId = fromJob.searchParams.get('jobid') || current.searchParams.get('jobid') || '';
                if (!jobId || jobId === 'null') {
                    const resources = performance.getEntriesByType('resource').map(e => e.name);
                    for (const item of resources.reverse()) {
                        const m = item.match(/[?&]jobId=([^&]+)/);
                        if (m && m[1] && m[1] !== 'null') {
                            jobId = decodeURIComponent(m[1]);
                            break;
                        }
                    }
                }
                if (!jobId || jobId === 'null') {
                    return { ok: false, reason: 'no_job_id', frameUrl: location.href };
                }
                const collected = [];
                const seen = new Set();
                const pages = [];
                let lastError = null;
                let emptyStreak = 0;
                const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

                for (let page = 1; page <= maxPages && collected.length < targetCount; page += 1) {
                    const endpoint = `/wapi/zpjob/rec/geek/list?age=16,-1&activation=0&recentNotView=0&gender=0&exchangeResumeWithColleague=0&degree=0&intention=0&experience=0&salary=0&jobId=${encodeURIComponent(jobId)}&page=${page}&coverScreenMemory=0&cardType=0`;
                    let resp, text, parsed = null;
                    try {
                        resp = await fetch(endpoint, {
                            credentials: 'include',
                            headers: {
                                'Accept': 'application/json, text/plain, */*',
                                'X-Requested-With': 'XMLHttpRequest',
                                'Referer': location.href,
                            },
                        });
                        text = await resp.text();
                        try { parsed = JSON.parse(text); } catch(e) {}
                    } catch (e) {
                        lastError = String(e && e.message ? e.message : e);
                        break;
                    }

                    if (!resp.ok || !parsed) {
                        lastError = `page=${page} status=${resp.status} text=${(text || '').slice(0, 180)}`;
                        break;
                    }

                    const list = (((parsed || {}).zpData || {}).geekList) || [];
                    let added = 0;
                    for (let i = 0; i < list.length; i += 1) {
                        const item = list[i];
                        const card = item.geekCard || {};
                        const id = item.encryptGeekId || card.encryptGeekId || card.encGeekId || '';
                        const sid = card.securityId || item.securityId || '';
                        const key = `${id}|${sid}`;
                        if (!id || !sid || seen.has(key)) continue;
                        seen.add(key);
                        collected.push({
                            ...item,
                            __recommendPage: page,
                            __recommendPageIndex: i + 1,
                        });
                        added += 1;
                    }

                    pages.push({ page, status: resp.status, count: list.length, added });
                    if (!list.length || added === 0) emptyStreak += 1;
                    else emptyStreak = 0;
                    if (emptyStreak >= 2) break;
                    if (list.length < 3) break;
                    await sleep(550 + Math.floor(Math.random() * 450));
                }

                return {
                    ok: collected.length > 0,
                    frameUrl: location.href,
                    jobId,
                    data: { zpData: { geekList: collected } },
                    pages,
                    lastError
                };
            }
            """,
            arg={"jobUrl": job_url, "maxPages": max_pages, "targetCount": target_count},
            timeout=max(20, max_pages * 5),
            min_text_length=100,
            purpose="推荐牛人接口",
            url_must_contain="/web/frame/recommend/",
        )
    except Exception as e:
        print(f"    ⚠️ 推荐牛人接口不可用: {e}")
        return None

    if not data or not data.get("ok") or not isinstance(data.get("data"), dict):
        print(f"    ⚠️ 推荐牛人接口无有效数据: {(data or {}).get('reason') or (data or {}).get('lastError') or (data or {}).get('text')}")
        return None

    geek_list = ((data.get("data") or {}).get("zpData") or {}).get("geekList") or []
    if not geek_list:
        print("    ⚠️ 推荐牛人接口返回空列表")
        return None

    page_summary = ", ".join(
        f"p{p.get('page')}:{p.get('added')}/{p.get('count')}"
        for p in (data.get("pages") or [])[:max_pages]
    )
    print(f"    ✅ 推荐牛人接口: {len(geek_list)} 人 (jobId={data.get('jobId')}; {page_summary})")

    eligible_count = 0
    processed_count = 0
    seen_keys: set[str] = set()
    for idx, item in enumerate(geek_list):
        if eligible_count >= max_per_location:
            break

        candidate = _parse_recommend_candidate(item, fallback_job_id=data.get("jobId", ""))
        if not candidate:
            continue

        profile_url = candidate["profile_url"]
        dedupe_key = f"{candidate.get('encryptGeekId', '')}|{candidate.get('securityId', '')}"
        if dedupe_key in seen_keys:
            continue
        seen_keys.add(dedupe_key)
        if profile_url and storage.candidate_exists(job_id, profile_url):
            continue

        processed_count += 1
        detail_info = {
            "name": candidate["name"],
            "profile_url": profile_url,
            "education_text": candidate["text"],
            "full_text": candidate["text"],
            "encryptGeekId": candidate.get("encryptGeekId", ""),
            "geekId": candidate.get("encryptGeekId", ""),
            "securityId": candidate.get("securityId", ""),
            "source": "recommend_api",
            "recommend_job_id": data.get("jobId", ""),
            "recommend_frame_url": data.get("frameUrl", ""),
            "recommend_pages": data.get("pages", []),
            "recommend_index": idx + 1,
            "recommend_page": candidate.get("recommendPage", ""),
            "recommend_page_index": candidate.get("recommendPageIndex", ""),
        }
        result = filt.evaluate(detail_info)

        storage.save_candidate(
            job_id=job_id,
            name=candidate["name"],
            profile_url=profile_url,
            info=detail_info,
            education_ok=result.get("education_ok", False),
            english_ok=result.get("english_ok", False),
            age_ok=result.get("age_ok", False),
            target_group_ok=result.get("target_group_ok", False),
            status="eligible" if result["eligible"] else "rejected",
            reject_reason=result.get("reject_reason", ""),
        )

        if result["eligible"]:
            eligible_count += 1
            print(f"      ✅ 推荐 #{idx+1} {candidate['name']} → 符合 (累计 {eligible_count})")
        else:
            print(f"      ❌ 推荐 #{idx+1} {candidate['name']} → {result.get('reject_reason', '')[:50]}")

        await action_delay(0.5, 1.5)

    print(f"    📊 推荐牛人总结: 处理 {processed_count} 人, 符合 {eligible_count} 人")
    return eligible_count


def _parse_recommend_candidate(item: dict, fallback_job_id: str = "") -> dict | None:
    card = item.get("geekCard") or {}
    encrypt_geek_id = item.get("encryptGeekId") or card.get("encryptGeekId") or card.get("encGeekId") or ""
    security_id = card.get("securityId") or item.get("securityId") or ""
    name = card.get("geekName") or item.get("geekName") or ""
    if not encrypt_geek_id or not security_id or not name:
        return None

    parts = [
        name,
        card.get("activeTimeDesc") or item.get("activeTimeDesc") or "",
        card.get("ageDesc") or "",
        card.get("geekWorkYear") or "",
        card.get("geekDegree") or "",
        card.get("expectLocationName") or "",
        card.get("expectPositionName") or "",
        (card.get("geekDesc") or {}).get("content") or "",
        (card.get("middleContent") or {}).get("content") or "",
    ]
    for edu in card.get("geekEdus") or []:
        parts.extend([
            edu.get("school") or "",
            edu.get("major") or "",
            edu.get("degreeName") or "",
            edu.get("startDate") or "",
            edu.get("endDate") or "",
        ])
    for work in (card.get("geekWorks") or [])[:3]:
        parts.extend([
            work.get("company") or "",
            work.get("positionName") or "",
            work.get("workPerformance") or "",
        ])
    text = "\n".join(str(p) for p in parts if p)

    encrypt_job_id = card.get("encryptJobId") or fallback_job_id or ""
    profile_url = (
        "https://www.zhipin.com/web/chat/geek"
        f"?geekId={encrypt_geek_id}&securityId={security_id}&jobId={encrypt_job_id}&source=recommend"
    )
    return {
        "name": name,
        "profile_url": profile_url,
        "text": text,
        "encryptGeekId": encrypt_geek_id,
        "securityId": security_id,
        "recommendPage": item.get("__recommendPage", ""),
        "recommendPageIndex": item.get("__recommendPageIndex", ""),
    }


# ========== 搜索页面导航 ==========

async def _go_to_search_page(page: Page, query: str) -> bool:
    """通过侧边栏点击「搜索」，输入查询词，进入搜索结果页"""
    # 点击侧边栏 "搜索"
    search_sidebar_selectors = [
        "text=搜索",
        "span:has-text('搜索')",
        "a:has-text('搜索')",
        "li:has-text('搜索')",
        "[class*='menu']:has-text('搜索')",
        "[class*='sidebar']:has-text('搜索')",
        "[class*='nav']:has-text('搜索')",
    ]
    for sel in search_sidebar_selectors:
        try:
            el = await page.wait_for_selector(sel, timeout=3000)
            if el:
                await el.evaluate(
                    """el => {
                        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
                        const rect = el.getBoundingClientRect();
                        const opts = {
                            bubbles: true, cancelable: true, view: window, button: 0,
                            clientX: rect.left + rect.width / 2,
                            clientY: rect.top + rect.height / 2,
                        };
                        for (const type of ['mouseover', 'mousemove', 'mousedown', 'mouseup', 'click']) {
                            el.dispatchEvent(new MouseEvent(type, opts));
                        }
                    }"""
                )
                print(f"   ✅ 点击「搜索」成功")
                try:
                    await wait_for_stable_page(page, timeout=20, min_text_length=50, where="进入搜索页")
                except TimeoutError as e:
                    print(f"   ⚠️ 搜索页加载超时: {e}")

                # 查找搜索输入框并填入关键词
                target = await get_business_context(page, timeout=20, min_text_length=1, purpose="搜索页")
                if not target:
                    print_frame_diagnostics(await summarize_frames(page), "搜索页 frame 状态")
                    print("   ⚠️ 点击搜索后没有稳定业务 iframe")
                    return False
                input_selectors = [
                    'input[placeholder*="搜索"]',
                    'input[placeholder*="牛人"]',
                    'input[placeholder*="职位"]',
                    'input[class*="search"]',
                    'input[type="text"]:not([readonly])',
                    'input:not([type="hidden"]):not([readonly])',
                    'textarea:not([readonly])',
                ]
                filled, used_selector = await fill_text_and_enter(
                    target,
                    input_selectors,
                    query,
                    timeout_per_selector=3000,
                    where="搜索输入",
                )
                if filled:
                    try:
                        await get_business_context(page, timeout=30, min_text_length=80, purpose="搜索结果页")
                    except TimeoutError as e:
                        print(f"   ⚠️ 搜索结果加载超时: {e}")
                        return False
                    print(f"   ✅ 搜索: {query} ({used_selector})")
                    return True
                print("   ⚠️ 点击搜索后没有找到搜索输入框，停止本轮搜索")
                return False
        except Exception:
            continue

    print("   ⚠️ 未找到搜索入口")
    return False


# ========== DOM 提取 ==========

async def _extract_candidates_dom(page: Page) -> list[dict]:
    """从 DOM 提取候选人列表 — 排除侧边栏，只取主内容区"""
    candidates = []
    try:
        raw = await evaluate_in_business_context(page, """
            async () => {
                const results = new Map();
                const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
                const skipWords = ['牛人管理', '职位管理', '沟通', '道具', '工具箱', 'VIP', '权益', '客服', '规范', '礼'];

                function sidebarElements() {
                    const sidebar = document.querySelector(
                        '[class*="sidebar"], [class*="menu"], [class*="nav-left"], ' +
                        '[class*="side"], [class*="aside"], [class*="sider"]'
                    );
                    return sidebar ? new Set(Array.from(sidebar.querySelectorAll('*'))) : new Set();
                }

                function mainRoot() {
                    return document.querySelector(
                        '[class*="content"], [class*="main"], [class*="page"], ' +
                        '[class*="right"], [class*="body"], main, #app > div:not([class*="menu"])'
                    ) || document.body;
                }

                function addCandidate(name, url, text) {
                    name = String(name || '').trim().replace(/\\s+/g, ' ').substring(0, 30);
                    text = String(text || '').trim();
                    if (!name || name === 'unknown') return;
                    if (skipWords.some(w => name.includes(w)) && name.length < 10) return;
                    let href = String(url || '').trim();
                    if (href) {
                        try { href = new URL(href, location.href).href; } catch (_) {}
                    }
                    const key = href || `${name}|${text.slice(0, 80)}`;
                    if (!results.has(key)) {
                        results.set(key, { name, url: href, text: text.substring(0, 1000) });
                    }
                }

                function parseOnce() {
                    const side = sidebarElements();
                    const roots = [document, mainRoot()].filter(Boolean);
                    for (const root of roots) {
                        root.querySelectorAll('a[href*="geek"]').forEach(a => {
                            if (side.has(a)) return;
                            const text = (a.innerText || a.textContent || '').trim();
                            if (text.length < 5) return;
                            const name = text.split('\\n')[0].trim();
                            addCandidate(name, a.href, text);
                        });
                    }

                    document.querySelectorAll('[class*="card"], [class*="item"], [class*="geek"]').forEach(el => {
                        if (side.has(el)) return;
                        const text = (el.innerText || el.textContent || '').trim();
                        if (text.length > 8) {
                            const link = el.querySelector('a[href*="geek"]');
                            const name = text.split('\\n')[0].trim();
                            if (link) addCandidate(name, link.href, text);
                        }
                        try {
                            const vm = el.__vue__ || el.__vue_app__ || null;
                            const d = (vm && (vm.data || vm.$data || vm._data)) || {};
                            const name = d.geekName || d.name || d.realName || '';
                            const geekId = d.geekId || d.encryptGeekId || d.encGeekId || '';
                            const securityId = d.securityId || '';
                            if (name && name.length < 20) {
                                const qs = new URLSearchParams();
                                if (geekId) qs.set('geekId', geekId);
                                if (securityId) qs.set('securityId', securityId);
                                addCandidate(name, geekId ? `https://www.zhipin.com/web/chat/geek?${qs.toString()}` : '', JSON.stringify(d));
                            }
                        } catch(e) {}
                    });
                }

                function scrollTargets() {
                    const out = [document.scrollingElement || document.documentElement];
                    document.querySelectorAll('[class*="list"], [class*="content"], [class*="main"], [class*="scroll"]').forEach(el => {
                        const style = getComputedStyle(el);
                        const rect = el.getBoundingClientRect();
                        if (rect.width < 240 || rect.height < 240) return;
                        if (!/(auto|scroll)/.test(`${style.overflowY} ${style.overflow}`)) return;
                        if (el.scrollHeight > el.clientHeight + 80) out.push(el);
                    });
                    return Array.from(new Set(out));
                }

                let stableRounds = 0;
                let prevCount = 0;
                for (let round = 0; round < 5; round += 1) {
                    parseOnce();
                    if (results.size === prevCount) stableRounds += 1;
                    else stableRounds = 0;
                    prevCount = results.size;
                    if (stableRounds >= 2) break;
                    for (const target of scrollTargets()) {
                        target.scrollTo({ top: target.scrollHeight, behavior: 'instant' });
                    }
                    await sleep(700 + Math.floor(Math.random() * 350));
                }
                parseOnce();
                return Array.from(results.values());
            }
        """)

        for item in raw:
            name = item.get("name", "").strip()
            url = item.get("url", "").strip()
            if name and name != "unknown":
                candidates.append(item)

        if not candidates:
            text = await evaluate_in_business_context(
                page,
                "() => document.body ? document.body.innerText.substring(0, 800) : ''",
                timeout=5,
                min_text_length=1,
                purpose="候选人列表文本",
            )
            print(f"    🔍 页面内容({len(text)}字): {text[:200]}")

    except Exception as e:
        print(f"    ⚠️ DOM 提取错误: {e}")

    print(f"    DOM: 找到 {len(candidates)} 个候选人")
    return candidates


# ========== 翻页 ==========

async def _go_to_next_page(page: Page) -> bool:
    """点击下一页"""
    next_selectors = [
        "text=下一页",
        ".ui-icon-arrow-right",
        "[class*='next']:not([class*='disabled'])",
        "button:has-text('下一页')",
        "li:has-text('下一页')",
        "a:has-text('下一页')",
    ]
    for sel in next_selectors:
        try:
            target = await get_business_context(page, timeout=5, min_text_length=1, purpose="下一页")
            if not target:
                return False
            btn = await target.wait_for_selector(sel, timeout=2000, state="visible")
            if not btn:
                continue
            is_disabled = await btn.evaluate(
                "el => el.classList.contains('disabled') || el.getAttribute('disabled') !== null"
            )
            if not is_disabled:
                ok, _, _ = await click_first_visible(
                    target,
                    [sel],
                    timeout_per_selector=1000,
                    settle_ms=800,
                    where="下一页",
                )
                if ok:
                    await asyncio.sleep(3)
                    return True
        except Exception:
            continue
    return False
