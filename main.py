#!/usr/bin/env python3
"""
BOSS直聘 招聘端自动化筛选与收藏系统 — 主入口 v2.1
====================================================
自动化流程：
  预检 → 阶段0(登录) → 阶段1(分析) → 阶段2(筛选) → 阶段3(收藏) → 阶段4(报告)

用法:
  python main.py                     # 全流程
  python main.py --phase 1           # 单阶段
  python main.py --resume            # 断点续跑
  python main.py --dry-run           # 测试
  python main.py --risk conservative # 保守模式
"""

import argparse
import asyncio
import json
import logging
import sys
from pathlib import Path
from datetime import datetime

if sys.platform == 'win32':
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding='utf-8', errors='replace')
        except Exception:
            pass

import yaml

PROJECT_ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(PROJECT_ROOT))

from src.browser import launch_browser, save_session, close_browser
from src.auth import ensure_logged_in
from src.storage import init_db, get_state, set_state, get_top_jobs, get_eligible_count_for_job, start_run, end_run, clear_jobs, clear_unbookmarked_candidates
from src.job_analyzer import analyze_jobs
from src.candidate_search import search_and_filter
from src.bookmarker import bookmark_candidates
from src.humanizer import is_safe_hour, wait_until_safe_hour
from src.pipeline import Pipeline, PipelineCancel
from src.health import run_health_checks, print_health_report
from src.templates import TemplateManager
from src.page_guard import PageBlockedError, assert_not_blocked
from src.extension_export import export_candidates_for_extension


# ========== 配置加载 ==========

def load_config(path=None):
    if path is None:
        path = PROJECT_ROOT / "config.yaml"
    with open(path, "r", encoding="utf-8") as f:
        return yaml.safe_load(f)


# ========== 日志 ==========

def setup_logging(config):
    log_cfg = config.get("logging", {})
    level = getattr(logging, log_cfg.get("level", "INFO").upper(), logging.INFO)
    log_file = PROJECT_ROOT / log_cfg.get("file", "logs/run.log")
    log_file.parent.mkdir(parents=True, exist_ok=True)
    fmt = log_cfg.get("format", "%(asctime)s [%(levelname)s] %(name)s: %(message)s")
    logging.basicConfig(
        level=level, format=fmt,
        handlers=[logging.FileHandler(log_file, encoding="utf-8"), logging.StreamHandler(sys.stdout)]
    )
    return logging.getLogger(__name__)


# ========== 风险等级 ==========

RISK_PROFILES = {
    "conservative": {
        "daily_max": 50, "max_per_location": 20, "max_pages_per_location": 3,
        "delay_min": 5.0, "delay_max": 10.0, "batch_size": 10,
        "batch_rest_min": 30, "batch_rest_max": 60,
        "safe_hours_enforced": True, "api_only": True, "stop_on_captcha": True,
    },
    "normal": {
        "daily_max": 200, "max_per_location": 60, "max_pages_per_location": 8,
        "delay_min": 3.0, "delay_max": 8.0, "batch_size": 18,
        "batch_rest_min": 20, "batch_rest_max": 40,
        "safe_hours_enforced": False, "api_only": False, "stop_on_captcha": True,
    },
    "aggressive": {
        "daily_max": 500, "max_per_location": 100, "max_pages_per_location": 15,
        "delay_min": 1.0, "delay_max": 3.0, "batch_size": 30,
        "batch_rest_min": 5, "batch_rest_max": 15,
        "safe_hours_enforced": False, "api_only": False, "stop_on_captcha": False,
    },
}


def apply_risk_profile(config, risk_level):
    profile = RISK_PROFILES.get(risk_level, RISK_PROFILES["normal"])
    bc = config.setdefault("bookmark", {})
    sc = config.setdefault("search", {})
    sf = config.setdefault("safety", {})
    bc.update({k: profile[k] for k in ["daily_max", "max_per_location", "batch_size"] if k in profile})
    bc["batch_rest_seconds_min"] = profile["batch_rest_min"]
    bc["batch_rest_seconds_max"] = profile["batch_rest_max"]
    bc["action_delay_seconds_min"] = profile["delay_min"]
    bc["action_delay_seconds_max"] = profile["delay_max"]
    sc["max_pages_per_location"] = profile["max_pages_per_location"]
    sf["stop_on_captcha"] = profile["stop_on_captcha"]
    config["_risk_api_only"] = profile["api_only"]
    config["_risk_safe_hours_enforced"] = profile["safe_hours_enforced"]


# ========== 进度事件 ==========

def emit_progress(phase, event, detail=None):
    p = PROJECT_ROOT / "data" / "progress_events.jsonl"
    p.parent.mkdir(parents=True, exist_ok=True)
    try:
        with open(p, "a", encoding="utf-8") as f:
            f.write(json.dumps({"ts": datetime.now().isoformat(), "phase": phase, "event": event, "detail": detail or {}}, ensure_ascii=False) + "\n")
    except Exception:
        pass


# ========== 各阶段实现 ==========

async def phase_0_login(config, logger):
    """阶段 0：登录 — 打开浏览器，等待用户手动登录"""
    logger.info("阶段 0：登录认证")
    emit_progress(0, "login_start")
    print("  正在启动浏览器...")
    browser, context, page = await launch_browser(config)
    print("  浏览器就绪")

    logged_in = await check_and_save_login(page, context, config, logger)
    if logged_in:
        print("  ✅ 已处于登录态！")
        return browser, context, page, True

    print("\n┌──────────────────────────────────────────────┐")
    print("│  Chrome/Edge 浏览器已打开                    │")
    print("│  请在浏览器中登录 zhipin.com                 │")
    print("│  登录完成后，告诉我，我运行下一步            │")
    print("└──────────────────────────────────────────────┘")
    return browser, context, page, False


async def check_and_save_login(page, context, config, logger):
    """检查登录状态，如已登录则保存 session"""
    import os as _os
    from src.auth import _verify_login
    from src.browser import save_session
    if await _verify_login(page):
        browser_cfg = config.get("browser", {})
        sp = browser_cfg.get("session_file", "./data/session.json")
        if not _os.path.isabs(sp):
            sp = str(PROJECT_ROOT / sp)
        await save_session(context, sp)
        set_state("phase_0", "completed")
        set_state("last_login", datetime.now().isoformat())
        emit_progress(0, "login_success")
        logger.info("✅ 阶段 0 完成")
        return True
    return False


async def phase_1_analyze(config, page, storage, logger, pipeline):
    """阶段 1：岗位分析"""
    logger.info("阶段 1：岗位流量分析")
    emit_progress(1, "analysis_start")
    pipeline.update_progress("analyzing_jobs", 0, 0)
    clear_jobs()
    clear_unbookmarked_candidates()
    set_state("top_jobs_json", "")
    jobs = await analyze_jobs(page, config, storage)
    if jobs:
        set_state("phase_1", "completed")
        set_state("top_jobs_json", json.dumps(jobs, ensure_ascii=False))
        emit_progress(1, "analysis_complete", {"count": len(jobs)})
        logger.info(f"✅ 阶段 1 完成：{len(jobs)} 个岗位")
    else:
        logger.warning("⚠️ 阶段 1：无数据")
        set_state("phase_1", "failed")
        emit_progress(1, "analysis_empty")
    return jobs


async def phase_2_search(config, page, storage, logger, dry_run, pipeline):
    """阶段 2：搜索筛选"""
    logger.info("阶段 2：候选人搜索与筛选")
    emit_progress(2, "search_start")
    await assert_not_blocked(page, "阶段2开始前")
    jobs = get_top_jobs(10)
    if not jobs:
        cached = get_state("top_jobs_json")
        if cached:
            jobs = json.loads(cached)
            logger.info("从缓存恢复岗位数据")
        else:
            logger.error("❌ 无岗位数据")
            return 0

    max_per = config.get("bookmark", {}).get("max_per_location", 60)
    if dry_run:
        logger.info("🧪 测试模式：1地区，2页")
        jobs = jobs[:1]
        config["search"]["max_pages_per_location"] = 2

    total = 0
    for idx, job in enumerate(jobs):
        await pipeline.wait_if_paused()
        if pipeline.should_cancel:
            raise PipelineCancel("阶段2被取消")
        jid = job.get("id") or job.get("rank", 0)
        region = job.get("region", "?")
        existing = get_eligible_count_for_job(jid)
        if existing >= max_per:
            logger.info(f"  [{region}] 已有 {existing}，跳过")
            total += existing
            continue
        pipeline.update_progress(f"searching {region}", idx + 1, len(jobs), {"region": region, "eligible_sofar": total})
        await assert_not_blocked(page, f"阶段2搜索前 {region}")
        total += await search_and_filter(page, job, config, storage)
        if total >= config.get("bookmark", {}).get("daily_max", 200):
            logger.info("达到每日上限，停止搜索")
            break

    set_state("phase_2", "completed")
    emit_progress(2, "search_complete", {"total": total})
    logger.info(f"✅ 阶段 2 完成：{total} 人符合条件")
    return total


async def phase_3_bookmark(config, page, storage, logger, dry_run, pipeline):
    """阶段 3：批量收藏"""
    logger.info("阶段 3：批量收藏")
    emit_progress(3, "bookmark_start")
    await assert_not_blocked(page, "阶段3开始前")
    if dry_run:
        logger.info("🧪 测试模式：最多3人")
        config["bookmark"]["max_per_location"] = 3
        config["bookmark"]["daily_max"] = 3
        config.setdefault("safety", {})["safe_hours"] = []
    result = await bookmark_candidates(page, config, storage)
    if result["success"] > 0:
        set_state("phase_3", "completed")
        emit_progress(3, "bookmark_complete", result)
        logger.info(f"✅ 阶段 3 完成：收藏 {result['success']} 人")
    else:
        logger.warning(f"⚠️ 阶段 3：收藏 {result['success']}，失败 {result['failed']}")
        emit_progress(3, "bookmark_partial", result)
    return result


async def phase_4_report(config, storage, logger):
    """阶段 4：报告"""
    logger.info("阶段 4：生成报告")
    emit_progress(4, "report_start")
    jobs = get_top_jobs(10)
    lines = [
        "# BOSS直聘自动化筛选报告",
        f"\n生成时间：{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}",
        "\n---", "\n## Top 10 高流量岗位",
        "\n| 排名 | 地区 | 岗位名 | 浏览量 |",
        "|------|------|--------|--------|",
    ]
    for j in jobs:
        lines.append(f"| {j.get('rank','-')} | {j.get('region','?')} | {j.get('job_title','?')} | {j.get('view_count',0)} |")
    lines.extend(["\n---", "\n## 候选人筛选汇总", "\n| 地区 | 符合条件 | 已收藏 |", "|------|----------|--------|"])
    for j in jobs:
        jid = j["id"]
        lines.append(f"| {j.get('region','?')} | {get_eligible_count_for_job(jid)} | {storage.get_bookmarked_count_for_job(jid)} |")
    today = storage.get_total_bookmarked_today()
    stats = storage.get_run_stats()
    lines.extend([
        "\n---", "\n## 运行统计", "\n| 指标 | 值 |", "|------|----|",
        f"| 今日收藏 | {today} |", f"| 历史总运行 | {stats['total_runs']} |",
        f"| 完成/失败 | {stats['completed']} / {stats['failed']} |",
        f"| 历史总收藏 | {stats['total_bookmarked']} |",
        "\n---", "\n*报告由 boss-automation v2.1 自动生成*",
    ])
    path = PROJECT_ROOT / "logs" / f"report_{datetime.now().strftime('%Y%m%d_%H%M%S')}.md"
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    print("\n".join(lines))
    print(f"\n📄 报告已保存: {path}")
    emit_progress(4, "report_complete", {"path": str(path)})
    logger.info(f"✅ 阶段 4 完成")


# ========== 主函数 ==========

async def main():
    parser = argparse.ArgumentParser(description="BOSS直聘 招聘端自动化筛选与收藏系统 v2.1")
    parser.add_argument("--phase", type=int, choices=[0, 1, 2, 3, 4])
    parser.add_argument("--resume", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--config", type=str, default=None)
    parser.add_argument("--no-safe-check", action="store_true")
    parser.add_argument("--risk", type=str, choices=["conservative", "normal", "aggressive"], default=None)
    parser.add_argument("--skip-health", action="store_true")
    parser.add_argument("--preview-templates", action="store_true")
    parser.add_argument("--stats", action="store_true")
    parser.add_argument(
        "--pause-before-bookmark",
        "--skip-bookmark",
        dest="skip_bookmark",
        action="store_true",
        help="暂停阶段3收藏，导出候选人给浏览器扩展处理",
    )
    parser.add_argument("--run-bookmark", action="store_true", help="忽略配置中的阶段3暂停设置，继续使用 Python 执行收藏")
    parser.add_argument("--extension-export", type=str, default=None, help="扩展候选人 JSON 导出路径")
    parser.add_argument("--extension-limit", type=int, default=None, help="导出给扩展的候选人数")
    args = parser.parse_args()

    config = load_config(args.config)
    config["_dry_run"] = args.dry_run
    logger = setup_logging(config)

    if args.stats:
        import src.storage as _s
        init_db()
        s = _s.get_run_stats()
        print(f"\n📊 历史统计: 总运行 {s['total_runs']} | 完成 {s['completed']} | 失败 {s['failed']} | 收藏 {s['total_bookmarked']}")
        last = _s.get_last_run()
        if last:
            print(f"   最近: {last.get('started_at','?')} | 状态 {last.get('status','?')} | 收藏 {last.get('total_bookmarked',0)}")
        return

    risk = args.risk or config.get("risk_level", "normal")
    apply_risk_profile(config, risk)

    print(f"\n{'='*60}")
    print(f"  BOSS直聘 招聘端自动化筛选与收藏系统 v2.1")
    print(f"  风险等级: {risk.upper()}" + ("  🧪 测试模式" if args.dry_run else ""))
    print(f"{'='*60}")

    if not args.skip_health:
        sp = config.get("browser", {}).get("session_file", "./data/session.json")
        all_ok, checks = run_health_checks(config, str(PROJECT_ROOT / sp) if sp.startswith(".") else sp)
        if not print_health_report(checks) and not all_ok:
            sys.exit(1)
    else:
        print("  ⏭️ 跳过预检\n")

    if args.preview_templates:
        TemplateManager(config).preview_all()
        return

    init_db()
    run_id = start_run(risk)
    logger.info(f"数据库就绪 (run_id={run_id})")

    import src.storage as storage
    pipeline = Pipeline(storage)

    sf = config.get("safety", {})
    sh = sf.get("safe_hours", [])
    if config.get("_risk_safe_hours_enforced") or risk == "conservative":
        if sh and not args.no_safe_check and not is_safe_hour(sh):
            print("⏰ 保守模式：不在安全时段")
            if input("继续？(y/n): ").strip().lower() != "y":
                await wait_until_safe_hour(sh)

    # 确定阶段
    if args.phase is not None:
        phases = [args.phase]
    elif args.resume:
        lp = get_state("last_completed_phase")
        start = int(lp) + 1 if lp else 1
        phases = list(range(start, 5))
        print(f"📌 断点续跑：从阶段 {start} 开始")
    else:
        phases = [0, 1, 2, 3, 4]

    emit_progress(-99, "run_start", {"risk": risk, "dry": args.dry_run, "phases": phases, "run_id": run_id})

    browser = None
    context = None
    page = None

    try:
        # 不使用闭包循环，直接展开每个阶段（避免 closure 变量捕获 bug）
        for _phase in phases:
            set_state("current_phase", str(_phase))

            # ---- 阶段 0 ----
            if _phase == 0:
                browser, context, page, logged_in = await phase_0_login(config, logger)
                if not logged_in:
                    print("\n⚠️ 需要登录。请在已打开的浏览器中登录并切换到 BOSS 招聘端，然后重新运行。")
                    if browser:
                        browser._keep_open = True
                    end_run(run_id, "0", 0, "pending_login")
                    return  # 退出，不继续后续阶段
                else:
                    print("  ✅ 登录态确认，继续后续阶段")

            # ---- 阶段 1 ----
            elif _phase == 1:
                if page is None:
                    browser, context, page, logged_in = await phase_0_login(config, logger)
                    if not logged_in:
                        if browser:
                            browser._keep_open = True
                        end_run(run_id, "1", 0, "pending_login")
                        return
                jobs = await pipeline.run_phase(1, "岗位流量分析",
                    lambda: phase_1_analyze(config, page, storage, logger, pipeline))
                if not jobs:
                    logger.warning("岗位分析未获取数据，停止后续筛选，避免在错误页面继续刷新。")
                    end_run(run_id, "1", storage.get_total_bookmarked_today(), "failed", "no_jobs")
                    return
                set_state("last_completed_phase", "1")

            # ---- 阶段 2 ----
            elif _phase == 2:
                if page is None:
                    browser, context, page, logged_in = await phase_0_login(config, logger)
                    if not logged_in:
                        if browser:
                            browser._keep_open = True
                        end_run(run_id, "2", 0, "pending_login")
                        return
                searched = await pipeline.run_phase(2, "候选人搜索与筛选",
                    lambda: phase_2_search(config, page, storage, logger, args.dry_run, pipeline))
                if not searched:
                    logger.warning("阶段2未筛选出候选人，停止收藏阶段。")
                    if 3 in phases:
                        end_run(run_id, "2", storage.get_total_bookmarked_today(), "failed", "no_candidates")
                        return
                set_state("last_completed_phase", "2")

            # ---- 阶段 3 ----
            elif _phase == 3:
                pause_for_extension = (
                    args.skip_bookmark
                    or (
                        config.get("bookmark", {}).get("pause_for_extension", False)
                        and not args.run_bookmark
                    )
                )
                if pause_for_extension:
                    export_limit = args.extension_limit or (3 if args.dry_run else config.get("bookmark", {}).get("daily_max", 200))
                    export_path, export_count = export_candidates_for_extension(export_limit, args.extension_export)
                    print("\n⏸️ 阶段 3 已暂停：不执行自动收藏")
                    print(f"   已导出 {export_count} 个候选人给扩展: {export_path}")
                    set_state("phase_3", "paused_for_extension")
                    set_state("last_extension_export", str(export_path))
                    emit_progress(3, "bookmark_paused_for_extension", {"path": str(export_path), "count": export_count})
                    set_state("last_completed_phase", "3")
                    continue
                if page is None:
                    browser, context, page, logged_in = await phase_0_login(config, logger)
                    if not logged_in:
                        if browser:
                            browser._keep_open = True
                        end_run(run_id, "3", 0, "pending_login")
                        return
                await pipeline.run_phase(3, "批量收藏",
                    lambda: phase_3_bookmark(config, page, storage, logger, args.dry_run, pipeline))
                set_state("last_completed_phase", "3")

            # ---- 阶段 4 ----
            elif _phase == 4:
                await pipeline.run_phase(4, "生成报告",
                    lambda: phase_4_report(config, storage, logger))
                set_state("last_completed_phase", "4")

        # 成功
        completed = ",".join(str(p) for p in phases)
        today = storage.get_total_bookmarked_today()
        end_run(run_id, completed, today, "completed")
        print(f"\n{'='*60}\n  ✅ 所有阶段执行完毕！\n{'='*60}")

    except KeyboardInterrupt:
        print("\n⚠️  用户中断，进度已保存（可用 --resume 续跑）")
        set_state("last_completed_phase", str(_phase - 1 if _phase > 0 else 0))
        end_run(run_id, str(_phase), storage.get_total_bookmarked_today(), "failed", "user_interrupt")

    except PipelineCancel:
        print("\n🛑 流水线已取消")
        set_state("last_completed_phase", str(_phase - 1 if _phase > 0 else 0))
        end_run(run_id, str(_phase), storage.get_total_bookmarked_today(), "cancelled")

    except PageBlockedError as e:
        logger.warning(f"⛔ 页面需要人工处理: {e}")
        print(f"\n⛔ 页面需要人工处理: {e}")
        print("   请在浏览器中完成验证/登录，并停留在 BOSS 招聘端后重新运行。")
        if browser:
            browser._keep_open = True
        end_run(run_id, str(_phase) if '_phase' in dir() else "0", storage.get_total_bookmarked_today(), "blocked", str(e)[:200])

    except Exception as e:
        logger.error(f"❌ 运行出错: {e}", exc_info=True)
        print(f"\n❌ 运行出错: {e}")
        print("   详情请查看 logs/run.log")
        end_run(run_id, str(_phase) if '_phase' in dir() else "0", storage.get_total_bookmarked_today(), "failed", str(e)[:200])

    finally:
        emit_progress(-99, "run_end")
        if context:
            await save_session(context)
        if browser:
            await close_browser(browser)
            logger.info("浏览器已关闭")


if __name__ == "__main__":
    asyncio.run(main())
