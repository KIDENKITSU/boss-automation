"""
收藏模块 v2.0
==============
对已筛选为 eligible 的候选人执行批量收藏操作。

v2.0 改进:
  - API 优先：通过 BOSS API POST 收藏（不再开新 Tab 点按钮）
  - 请求锁：确保串行操作，防止并发触发风控
  - 指数退避重试：网络波动自动恢复
  - 每日上限 + 批次休息 + 安全时段检查（保留 v1 全部安全策略）
  - 收藏结果验证：检查 API 返回值确认收藏成功

参考模式来源:
  - boss_batch_push: 请求锁 / FormData 提交 / zp_token 鉴权 / 重试机制
"""

import asyncio
import json
import random
import re
from datetime import datetime
from playwright.async_api import Page

from src.humanizer import (
    random_delay,
    action_delay,
    human_click,
    human_scroll,
    random_browse_behavior,
    is_safe_hour,
    wait_until_safe_hour,
    get_global_lock,
    monitor_session_health,
)
from src.api import BossAPIClient, BossAPIError, AuthExpiredError, RateLimitError, BusinessAPIError
from src.frame_utils import get_business_context
from src.page_actions import click_first_visible, wait_for_any_visible, assert_context_usable
from src.page_guard import PageBlockedError, assert_not_blocked, wait_for_stable_page


# ========== 选择器 ==========
SELECTORS = {
    "bookmark_btn": [
        "text=收藏",
        "[class*='favorite']:not([class*='favorited'])",
        "[class*='bookmark']:not([class*='bookmarked'])",
        "[class*='collect']",
        "[class*='star']:not([class*='stared'])",
        "button:has-text('收藏')",
        "span:has-text('收藏')",
        "[title='收藏']",
    ],
    "bookmarked_confirm": [
        "text=已收藏",
        "[class*='favorited']",
        "[class*='bookmarked']",
        "[class*='stared']",
        "text=取消收藏",
    ],
}


async def bookmark_candidates(page: Page, config: dict, storage) -> dict:
    """
    批量收藏符合条件的候选人。

    Returns:
        {"total": int, "success": int, "failed": int, "skipped": int}
    """
    bookmark_cfg = config.get("bookmark", {})
    safety_cfg = config.get("safety", {})

    daily_max = bookmark_cfg.get("daily_max", 200)
    batch_size = bookmark_cfg.get("batch_size", 18)
    batch_rest_min = bookmark_cfg.get("batch_rest_seconds_min", 20)
    batch_rest_max = bookmark_cfg.get("batch_rest_seconds_max", 40)
    delay_min = bookmark_cfg.get("action_delay_seconds_min", 3)
    delay_max = bookmark_cfg.get("action_delay_seconds_max", 8)
    scroll_prob = bookmark_cfg.get("scroll_probability", 0.3)
    max_per_location = bookmark_cfg.get("max_per_location", 60)

    print("\n⭐ 阶段 3：批量收藏")
    print("-" * 40)

    # 检查每日限额
    already_bookmarked_today = storage.get_total_bookmarked_today()
    remaining_today = daily_max - already_bookmarked_today

    print(f"   今日已收藏: {already_bookmarked_today} / {daily_max}")
    if remaining_today <= 0:
        print(f"   ⚠️ 已达每日上限 ({daily_max})，请明天再运行")
        return {"total": 0, "success": 0, "failed": 0, "skipped": already_bookmarked_today}

    # API 收藏端点在推荐牛人场景中出现过“返回成功但实际未收藏”的假成功。
    # 默认只走可验证的 DOM 点击；确需 API 时可在 config.yaml 打开 bookmark.api_first。
    api = None
    api_available = False
    api_first = bool(bookmark_cfg.get("api_first", False))
    require_dom_verify = bool(bookmark_cfg.get("require_dom_verify", True))
    if api_first:
        api = BossAPIClient(page)
        api_available = await api.ensure_tokens()

    if api_available:
        print(f"   ✅ API 收藏模式就绪（成功后仍需页面验证）")
    else:
        print(f"   ⚠️ 使用 DOM 点击模式（必须验证已收藏状态）")

    # 获取所有岗位
    jobs = storage.get_top_jobs(10)
    if not jobs:
        print("   ⚠️ 未找到岗位数据，请先运行阶段1")
        return {"total": 0, "success": 0, "failed": 0, "skipped": 0}

    total_success = 0
    total_failed = 0
    total_skipped = 0

    lock = get_global_lock()

    for job in jobs:
        job_id = job["id"]
        region = job.get("region", "未知")
        job_title = job.get("job_title", "未知岗位")

        # 检查该岗位已收藏数
        bookmarked_count = storage.get_bookmarked_count_for_job(job_id)
        need_count = max_per_location - bookmarked_count

        if need_count <= 0:
            print(f"\n   [{region}] 已满 {bookmarked_count}/{max_per_location}，跳过")
            total_skipped += bookmarked_count
            continue

        if remaining_today <= 0:
            print(f"   ⚠️ 已达每日上限，停止收藏")
            break

        to_bookmark = min(need_count, remaining_today)
        print(f"\n   📍 {region} | {job_title}")
        print(f"      已收藏 {bookmarked_count}, 还需 {need_count}, 本次最多 {to_bookmark}")

        # 获取待收藏候选人
        candidates = storage.get_eligible_candidates(job_id, limit=to_bookmark)
        if not candidates:
            print(f"      ⚠️ 没有待收藏的候选人（请先运行阶段2）")
            continue

        # 批量收藏
        for batch_start in range(0, len(candidates), batch_size):
            batch = candidates[batch_start:batch_start + batch_size]

            for candidate in batch:
                # 每日限额二次检查
                if storage.get_total_bookmarked_today() >= daily_max:
                    print(f"\n   ⛔ 达到每日上限 ({daily_max})，停止")
                    remaining_today = 0
                    break

                # 安全时段检查
                safe_hours = safety_cfg.get("safe_hours", [])
                if safety_cfg.get("stop_on_captcha", True) and safe_hours:
                    if not is_safe_hour(safe_hours):
                        await wait_until_safe_hour(safe_hours)

                cid = candidate["id"]
                name = candidate.get("name", "未知")
                profile_url = candidate.get("profile_url", "")
                info_json = candidate.get("info_json", "{}")

                await assert_not_blocked(page, f"收藏前主页面检查: {name}")

                # 解析候选人信息获取 geekId
                geek_info = _parse_geek_info(info_json, profile_url)

                # 获取锁
                holder = f"{region}-{name}"
                acquired = await lock.acquire(holder, timeout=60)
                if not acquired:
                    print(f"      ⚠️ 获取锁超时，跳过 {name}")
                    total_failed += 1
                    continue

                try:
                    success = False

                    if api_available and geek_info.get("geek_id"):
                        # ==== API 收藏 ====
                        try:
                            result = await api.favorite_geek(
                                geek_id=geek_info["geek_id"],
                                security_id=geek_info.get("security_id", ""),
                            )
                            api_success = _api_favorite_success(result)
                            if api_success and require_dom_verify:
                                success = await _verify_bookmarked_dom(page, candidate)
                                if not success:
                                    print(f"      ⚠️ API 返回成功但页面未验证，改用 DOM 收藏")
                                    success = await _bookmark_dom(page, candidate)
                            else:
                                success = api_success
                        except AuthExpiredError as e:
                            print(f"      ⚠️ API 登录过期: {_format_api_error(e)}")
                            await api.ensure_tokens()
                            success = False
                        except RateLimitError as e:
                            print(f"      ⚠️ API 频率限制: {_format_api_error(e)}，等待 60 秒...")
                            await asyncio.sleep(60)
                            success = False
                        except BusinessAPIError as e:
                            print(f"      ⚠️ API 业务失败: {_format_api_error(e)}，改用 DOM 收藏")
                            success = await _bookmark_dom(page, candidate)
                        except BossAPIError as e:
                            print(f"      ⚠️ API 调用失败: {_format_api_error(e)}，改用 DOM 收藏")
                            success = await _bookmark_dom(page, candidate)
                    else:
                        # ==== DOM 点击收藏 ====
                        success = await _bookmark_dom(page, candidate)

                    if success:
                        await assert_not_blocked(page, f"收藏后主页面检查: {name}")
                        storage.mark_as_bookmarked(cid)
                        total_success += 1
                        remaining_today -= 1
                        print(f"      ⭐ {name} → 已收藏 ({total_success})")
                    else:
                        total_failed += 1
                        print(f"      ❌ {name} → 收藏失败")

                finally:
                    lock.release()

                # 操作间隔（正态分布 + 微停顿）
                await random_delay(delay_min, delay_max)

                # 随机浏览
                if random.random() < scroll_prob:
                    await random_browse_behavior(page)

            # 批次间休息（含健康检查）
            if batch_start + batch_size < len(candidates) and remaining_today > 0:
                rest_secs = random.uniform(batch_rest_min, batch_rest_max)
                print(f"      ☕ 批次休息 {rest_secs:.0f} 秒...")

                # 每隔一批执行健康检查
                if (batch_start // batch_size) % 2 == 1:
                    health = await monitor_session_health(page)
                    if not health["ok"]:
                        print(f"      ⚠️ 健康检查失败: {health['reason']}")
                        print(f"      💡 建议: {health['suggested_action']}")
                        # 不立即停止，给用户一个处理的机会
                        # 如果连续 2 次检查失败则暂停
                        await asyncio.sleep(5)
                        health2 = await monitor_session_health(page)
                        if not health2["ok"]:
                            print(f"      ⛔ 健康检查连续失败，暂停收藏。请处理后运行 --resume")
                            remaining_today = 0
                            break

                await asyncio.sleep(rest_secs)

        # 地区统计
        final_count = storage.get_bookmarked_count_for_job(job_id)
        print(f"      📊 [{region}] 合计收藏: {final_count}/{max_per_location}")
        # 地区间停留
        await asyncio.sleep(random.uniform(5, 15))

    result = {
        "total": total_success + total_failed,
        "success": total_success,
        "failed": total_failed,
        "skipped": total_skipped,
    }

    print(f"\n{'='*50}")
    print(f"📊 收藏阶段完成:")
    print(f"   成功: {total_success}")
    print(f"   失败: {total_failed}")
    print(f"   跳过: {total_skipped}")
    print(f"   今日已收藏: {storage.get_total_bookmarked_today()} / {daily_max}")
    print(f"{'='*50}")

    return result


async def _bookmark_dom(page: Page, candidate: dict) -> bool:
    """
    DOM 方式收藏（回退方案）。
    在当前页或详情页点击收藏按钮。
    """
    profile_url = candidate.get("profile_url", "")

    try:
        if profile_url and "geek" in profile_url:
            new_page = await page.context.new_page()
            try:
                await new_page.goto(profile_url, wait_until="domcontentloaded", timeout=20000)
                try:
                    await wait_for_stable_page(
                        new_page,
                        timeout=12,
                        min_text_length=40,
                        require_recruiter=False,
                        where=f"打开候选人详情: {candidate.get('name', '未知')}",
                    )
                except TimeoutError:
                    await assert_not_blocked(new_page, f"打开候选人详情: {candidate.get('name', '未知')}")
                    await asyncio.sleep(1.5)
                print(f"      🔎 详情页: {new_page.url[:120]}")
                target = await _candidate_target(new_page, "候选人详情")
                await assert_context_usable(target, "候选人详情")

                if await _has_bookmarked_confirm(target):
                    return True

                if await _click_bookmark_button(target):
                    await asyncio.sleep(2)
                    if await _has_bookmarked_confirm(target):
                        return True
                    print(f"      ⚠️ {candidate.get('name', '未知')} 点击收藏后未看到确认态")
                    return False
            finally:
                await new_page.close()
        else:
            # 当前页尝试
            target = await _candidate_target(page, "当前页收藏")
            await assert_context_usable(target, "当前页收藏")
            if await _has_bookmarked_confirm(target):
                return True
            if await _click_bookmark_button(target):
                await asyncio.sleep(2)
                return await _has_bookmarked_confirm(target)

    except PageBlockedError:
        raise
    except Exception:
        pass

    return False


async def _candidate_target(page: Page, purpose: str):
    """优先在业务 iframe 中定位候选人详情；失败时退回页面本身。"""
    try:
        target = await get_business_context(page, timeout=10, min_text_length=1, purpose=purpose)
        return target or page
    except Exception:
        return page


async def _has_bookmarked_confirm(target) -> bool:
    ok, _selector = await wait_for_any_visible(
        target,
        SELECTORS["bookmarked_confirm"],
        timeout_ms=4500,
        where="收藏确认态",
    )
    return ok


async def _click_bookmark_button(target) -> bool:
    ok, selector, info = await click_first_visible(
        target,
        SELECTORS["bookmark_btn"],
        timeout_per_selector=3000,
        settle_ms=900,
        where="点击收藏",
    )
    if ok:
        print(f"      🖱️ 收藏按钮点击: {selector} {info.get('text', '')[:30]}")
    return ok


async def _verify_bookmarked_dom(page: Page, candidate: dict) -> bool:
    profile_url = candidate.get("profile_url", "")
    if not profile_url or "geek" not in profile_url:
        return False

    check_page = await page.context.new_page()
    try:
        await check_page.goto(profile_url, wait_until="domcontentloaded", timeout=20000)
        try:
            await wait_for_stable_page(
                check_page,
                timeout=12,
                min_text_length=40,
                require_recruiter=False,
                where=f"收藏验证: {candidate.get('name', '未知')}",
            )
        except TimeoutError:
            await assert_not_blocked(check_page, f"收藏验证: {candidate.get('name', '未知')}")
            await asyncio.sleep(1.5)
        target = await _candidate_target(check_page, "收藏验证")
        await assert_context_usable(target, "收藏验证")
        return await _has_bookmarked_confirm(target)
    except Exception:
        return False
    finally:
        await check_page.close()


def _api_favorite_success(result: dict) -> bool:
    if not isinstance(result, dict):
        return False
    if result.get("code") == 0:
        return True
    zp = result.get("zpData")
    return isinstance(zp, dict) and zp.get("code") == 0


def _format_api_error(error: BossAPIError) -> str:
    msg = str(error)
    response = getattr(error, "response", None)
    if response:
        try:
            text = json.dumps(response, ensure_ascii=False, default=str)
        except Exception:
            text = str(response)
        msg = f"{msg}; response={text[:500]}"
    return msg


def _parse_geek_info(info_json: str, profile_url: str) -> dict:
    """从候选人存储信息中提取 geek_id 和 security_id"""
    result = {"geek_id": "", "security_id": ""}

    # 从 profile_url 提取
    if profile_url and "geekId=" in profile_url:
        m = re.search(r'geekId=([^&]+)', profile_url)
        if m:
            result["geek_id"] = m.group(1)
    if profile_url and "securityId=" in profile_url:
        m = re.search(r'securityId=([^&]+)', profile_url)
        if m:
            result["security_id"] = m.group(1)

    # 从存储 JSON 提取
    try:
        if info_json and info_json != "{}":
            info = json.loads(info_json)
            if not result["geek_id"]:
                result["geek_id"] = info.get("encryptGeekId") or info.get("geekId") or ""
            if not result["security_id"]:
                result["security_id"] = info.get("securityId") or ""
    except (json.JSONDecodeError, Exception):
        pass

    return result
