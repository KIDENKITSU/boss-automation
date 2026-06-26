"""Export eligible candidates for the browser extension handoff."""

from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from src import storage


PROJECT_ROOT = Path(__file__).resolve().parent.parent


def export_candidates_for_extension(limit: int = 3, output_path: str | None = None) -> tuple[Path, int]:
    """Export eligible candidates as a small JSON handoff file."""
    limit = max(0, int(limit or 0))
    path = Path(output_path) if output_path else PROJECT_ROOT / "exports" / "boss_extension_candidates.json"
    if not path.is_absolute():
        path = PROJECT_ROOT / path
    path.parent.mkdir(parents=True, exist_ok=True)

    items: list[dict] = []
    jobs = storage.get_top_jobs(10)
    for job in jobs:
        if len(items) >= limit:
            break
        remaining = limit - len(items)
        for candidate in storage.get_eligible_candidates(job["id"], limit=remaining):
            info = _safe_json(candidate.get("info_json", "{}"))
            profile_url = _normalize_profile_url(candidate.get("profile_url", ""), info)
            if not profile_url:
                continue
            ids = _candidate_ids(profile_url, info)
            items.append(
                {
                    "candidateId": candidate.get("id"),
                    "name": candidate.get("name", "未知"),
                    "profileUrl": profile_url,
                    "geekId": ids["geek_id"],
                    "securityId": ids["security_id"],
                    "bossJobId": ids["job_id"],
                    "jobId": job.get("id"),
                    "region": job.get("region", ""),
                    "jobTitle": job.get("job_title", ""),
                    "source": _favorite_source(info.get("source", "")),
                    "recommendJobId": info.get("recommend_job_id", ""),
                    "recommendUrl": _recommend_url(job, info, ids["job_id"]),
                    "recommendIndex": info.get("recommend_index", ""),
                    "recommendPage": info.get("recommend_page", ""),
                    "recommendPageIndex": info.get("recommend_page_index", ""),
                    "createdAt": candidate.get("created_at", ""),
                }
            )
            if len(items) >= limit:
                break

    payload = {
        "schema": "boss-favorite-helper-candidates-v1",
        "generatedAt": datetime.now().isoformat(timespec="seconds"),
        "limit": limit,
        "count": len(items),
        "items": items,
    }
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    return path, len(items)


def _safe_json(raw: str) -> dict:
    try:
        data = json.loads(raw or "{}")
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _normalize_profile_url(profile_url: str, info: dict) -> str:
    url = profile_url or info.get("profile_url", "")
    geek_id = info.get("encryptGeekId") or info.get("geekId") or ""
    security_id = info.get("securityId") or ""
    job_id = info.get("recommend_job_id") or ""

    if not url and geek_id and security_id:
        query = urlencode(
            {
                "geekId": geek_id,
                "securityId": security_id,
                "jobId": job_id,
                "source": "recommend",
            }
        )
        return f"https://www.zhipin.com/web/chat/geek?{query}"

    if not url:
        return ""

    parts = urlsplit(url)
    query = dict(parse_qsl(parts.query, keep_blank_values=True))
    if geek_id and not query.get("geekId"):
        query["geekId"] = geek_id
    if security_id and not query.get("securityId"):
        query["securityId"] = security_id
    if job_id and not query.get("jobId"):
        query["jobId"] = job_id
    if not query.get("source"):
        query["source"] = "recommend"
    return urlunsplit((parts.scheme, parts.netloc, parts.path, parts.query and urlencode(query) or urlencode(query), parts.fragment))


def _candidate_ids(profile_url: str, info: dict) -> dict:
    """Extract stable ids for the extension so it does not depend on URL parsing only."""
    query: dict[str, str] = {}
    try:
        query = dict(parse_qsl(urlsplit(profile_url).query, keep_blank_values=True))
    except Exception:
        query = {}
    return {
        "geek_id": query.get("geekId") or info.get("encryptGeekId") or info.get("geekId") or "",
        "security_id": query.get("securityId") or info.get("securityId") or "",
        "job_id": query.get("jobId") or info.get("recommend_job_id") or "",
    }


def _favorite_source(raw: str) -> str:
    source = str(raw or "").strip()
    if "recommend" in source:
        return "recommend"
    return source or "recommend"


def _recommend_url(job: dict, info: dict, job_id: str) -> str:
    """Return the recommendation frame/page URL that still contains the candidate card list."""
    url = info.get("recommend_frame_url") or job.get("url") or ""
    if not url and job_id:
        query = urlencode(
            {
                "jobid": job_id,
                "status": "0",
                "filterParams": "",
                "source": "0",
            }
        )
        url = f"https://www.zhipin.com/web/frame/recommend/?{query}"
    return url
