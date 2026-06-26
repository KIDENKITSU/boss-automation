"""
进度持久化模块 - SQLite 数据库
=================================
记录岗位分析结果、候选人筛选状态、收藏进度。
支持断点续跑 — 重新运行时会自动跳过已处理的记录。

表结构:
  - jobs: 岗位分析结果
  - candidates: 候选人筛选与收藏状态
  - run_log: 运行日志（简要）
"""

import sqlite3
import json
import os
from datetime import datetime
from pathlib import Path
from typing import Optional


DB_PATH = Path(__file__).resolve().parent.parent / "data" / "progress.db"


def get_connection() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(DB_PATH))
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    """初始化数据库表结构（幂等操作）"""
    conn = get_connection()
    cur = conn.cursor()

    cur.execute("""
        CREATE TABLE IF NOT EXISTS jobs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            region TEXT NOT NULL,
            job_title TEXT,
            view_count INTEGER DEFAULT 0,
            rank INTEGER,
            url TEXT,
            created_at TEXT DEFAULT (datetime('now', 'localtime'))
        )
    """)

    cur.execute("""
        CREATE TABLE IF NOT EXISTS candidates (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            job_id INTEGER REFERENCES jobs(id),
            name TEXT,
            profile_url TEXT,
            info_json TEXT,              -- 简历原始信息 JSON
            education_ok INTEGER DEFAULT 0,
            english_ok INTEGER DEFAULT 0,
            age_ok INTEGER DEFAULT 0,
            target_group_ok INTEGER DEFAULT 0,
            status TEXT DEFAULT 'pending', -- pending | eligible | rejected | bookmarked
            reject_reason TEXT,
            bookmarked_at TEXT,
            created_at TEXT DEFAULT (datetime('now', 'localtime'))
        )
    """)

    cur.execute("""
        CREATE TABLE IF NOT EXISTS run_state (
            key TEXT PRIMARY KEY,
            value TEXT
        )
    """)

    cur.execute("""
        CREATE TABLE IF NOT EXISTS run_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            started_at TEXT NOT NULL,
            ended_at TEXT,
            phases_completed TEXT DEFAULT '',
            total_bookmarked INTEGER DEFAULT 0,
            risk_level TEXT DEFAULT 'normal',
            status TEXT DEFAULT 'running',
            error_message TEXT,
            created_at TEXT DEFAULT (datetime('now', 'localtime'))
        )
    """)

    conn.commit()
    conn.close()


# ========== Job CRUD ==========

def save_jobs(jobs: list[dict]):
    """批量保存岗位（先清空旧数据）"""
    conn = get_connection()
    cur = conn.cursor()
    cur.execute("DELETE FROM jobs")
    for j in jobs:
        cur.execute(
            "INSERT INTO jobs (region, job_title, view_count, rank, url) VALUES (?, ?, ?, ?, ?)",
            (j["region"], j.get("job_title", ""), j.get("view_count", 0),
             j.get("rank", 0), j.get("url", ""))
        )
    conn.commit()
    conn.close()


def clear_jobs():
    """清空岗位缓存，避免本次分析失败后继续使用旧数据。"""
    conn = get_connection()
    conn.execute("DELETE FROM jobs")
    conn.commit()
    conn.close()


def clear_unbookmarked_candidates():
    """清空未收藏候选缓存，保留已经确认收藏的历史记录。"""
    conn = get_connection()
    conn.execute("DELETE FROM candidates WHERE status != 'bookmarked'")
    conn.commit()
    conn.close()


def get_top_jobs(limit: int = 10) -> list[dict]:
    """获取 Top N 岗位"""
    conn = get_connection()
    rows = conn.execute(
        "SELECT * FROM jobs ORDER BY rank ASC LIMIT ?", (limit,)
    ).fetchall()
    conn.close()
    return [dict(r) for r in rows]


def get_job_count() -> int:
    conn = get_connection()
    count = conn.execute("SELECT COUNT(*) FROM jobs").fetchone()[0]
    conn.close()
    return count


# ========== Candidate CRUD ==========

def save_candidate(job_id: int, name: str, profile_url: str, info: dict,
                   education_ok: bool, english_ok: bool, age_ok: bool,
                   target_group_ok: bool, status: str, reject_reason: str = ""):
    """保存一个候选人的筛选结果"""
    conn = get_connection()
    conn.execute(
        """INSERT INTO candidates
           (job_id, name, profile_url, info_json, education_ok, english_ok,
            age_ok, target_group_ok, status, reject_reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (job_id, name, profile_url, json.dumps(info, ensure_ascii=False),
         int(education_ok), int(english_ok), int(age_ok), int(target_group_ok),
         status, reject_reason)
    )
    conn.commit()
    conn.close()


def get_eligible_candidates(job_id: int, limit: int = 60) -> list[dict]:
    """获取指定岗位下待收藏的候选人"""
    conn = get_connection()
    rows = conn.execute(
        """SELECT * FROM candidates
           WHERE job_id = ? AND status = 'eligible'
           LIMIT ?""",
        (job_id, limit)
    ).fetchall()
    conn.close()
    return [dict(r) for r in rows]


def get_bookmarked_count_for_job(job_id: int) -> int:
    """获取该岗位已收藏数"""
    conn = get_connection()
    count = conn.execute(
        "SELECT COUNT(*) FROM candidates WHERE job_id = ? AND status = 'bookmarked'",
        (job_id,)
    ).fetchone()[0]
    conn.close()
    return count


def get_eligible_count_for_job(job_id: int) -> int:
    """获取该岗位符合条件的人数"""
    conn = get_connection()
    count = conn.execute(
        "SELECT COUNT(*) FROM candidates WHERE job_id = ? AND status = 'eligible'",
        (job_id,)
    ).fetchone()[0]
    conn.close()
    return count


def mark_as_bookmarked(candidate_id: int):
    """标记候选人为已收藏"""
    conn = get_connection()
    conn.execute(
        "UPDATE candidates SET status = 'bookmarked', bookmarked_at = ? WHERE id = ?",
        (datetime.now().strftime("%Y-%m-%d %H:%M:%S"), candidate_id)
    )
    conn.commit()
    conn.close()


def get_total_bookmarked_today() -> int:
    """获取今天已收藏总数"""
    conn = get_connection()
    today = datetime.now().strftime("%Y-%m-%d")
    count = conn.execute(
        "SELECT COUNT(*) FROM candidates WHERE status = 'bookmarked' AND bookmarked_at LIKE ?",
        (today + "%",)
    ).fetchone()[0]
    conn.close()
    return count


def candidate_exists(job_id: int, profile_url: str) -> bool:
    """检查候选人是否已处理过（通过 profile_url 去重）"""
    conn = get_connection()
    row = conn.execute(
        "SELECT id FROM candidates WHERE job_id = ? AND profile_url = ?",
        (job_id, profile_url)
    ).fetchone()
    conn.close()
    return row is not None


# ========== Run State ==========

def get_state(key: str) -> Optional[str]:
    conn = get_connection()
    row = conn.execute("SELECT value FROM run_state WHERE key = ?", (key,)).fetchone()
    conn.close()
    return row["value"] if row else None


def set_state(key: str, value: str):
    conn = get_connection()
    conn.execute(
        "INSERT OR REPLACE INTO run_state (key, value) VALUES (?, ?)",
        (key, value)
    )
    conn.commit()
    conn.close()


# ========== Run History ==========

def start_run(risk_level: str = "normal") -> int:
    """开始一次新的运行，返回 run_id"""
    conn = get_connection()
    cur = conn.execute(
        "INSERT INTO run_history (started_at, risk_level, status) VALUES (?, ?, 'running')",
        (datetime.now().strftime("%Y-%m-%d %H:%M:%S"), risk_level)
    )
    conn.commit()
    run_id = cur.lastrowid
    conn.close()
    return run_id


def end_run(run_id: int, phases_completed: str = "", total_bookmarked: int = 0,
            status: str = "completed", error_message: str = ""):
    """结束当前运行"""
    conn = get_connection()
    conn.execute(
        """UPDATE run_history
           SET ended_at = ?, phases_completed = ?, total_bookmarked = ?,
               status = ?, error_message = ?
           WHERE id = ?""",
        (datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
         phases_completed, total_bookmarked, status, error_message, run_id)
    )
    conn.commit()
    conn.close()


def get_last_run() -> Optional[dict]:
    """获取最近一次运行记录"""
    conn = get_connection()
    row = conn.execute(
        "SELECT * FROM run_history ORDER BY id DESC LIMIT 1"
    ).fetchone()
    conn.close()
    return dict(row) if row else None


def get_run_stats() -> dict:
    """获取运行统计"""
    conn = get_connection()
    total = conn.execute("SELECT COUNT(*) FROM run_history").fetchone()[0]
    completed = conn.execute(
        "SELECT COUNT(*) FROM run_history WHERE status = 'completed'"
    ).fetchone()[0]
    failed = conn.execute(
        "SELECT COUNT(*) FROM run_history WHERE status = 'failed'"
    ).fetchone()[0]
    total_bookmarked = conn.execute(
        "SELECT COALESCE(SUM(total_bookmarked), 0) FROM run_history"
    ).fetchone()[0]
    conn.close()

    return {
        "total_runs": total,
        "completed": completed,
        "failed": failed,
        "total_bookmarked": total_bookmarked,
    }
