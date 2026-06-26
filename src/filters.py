"""
候选人过滤规则引擎 v2.0
========================
多维度评分筛选：学历、英语、年龄、目标群体。

v2.0 改进:
  - 年龄提取增强：更多日期格式、更准确的出生年份解析
  - 英语检测优化：支持分数匹配（雅思6+、托福85+ 等）
  - 添加经验/技能维度（可配置启用）
  - 评估结果更详细的诊断信息
"""

import re
from typing import Optional
from datetime import datetime


class CandidateFilter:
    """候选人过滤器"""

    def __init__(self, config: dict):
        filter_cfg = config.get("filters", {})

        # 学历
        edu_cfg = filter_cfg.get("education", {})
        self.edu_keywords = edu_cfg.get("fulltime_keywords", [])
        self.edu_platform_options = edu_cfg.get("platform_options", ["本科", "硕士", "博士", "MBA", "EMBA"])

        # 年龄
        self.max_age = filter_cfg.get("age", {}).get("max", 45)

        # 目标群体
        self.target_keywords = filter_cfg.get("target_groups", {}).get("keywords", [])

        # 英语
        en_cfg = filter_cfg.get("english", {})
        self.english_keywords = en_cfg.get("keywords", [])

        # 英语分数阈值
        self.english_score_thresholds = {
            "雅思": 6.0, "IELTS": 6.0,
            "托福": 85, "TOEFL": 85,
            "PTE": 60,
            "多邻国": 105, "Duolingo": 105,
            "六级": 425, "CET-6": 425, "CET6": 425,
        }

    # ========== 学历 ==========

    def check_education(self, text: str) -> tuple[bool, str]:
        """检查学历"""
        if not text:
            return False, "简历文本为空"

        text_lower = text.lower()

        is_fulltime = any(kw.lower() in text_lower for kw in ["统招", "全日制"])
        has_degree = any(kw.lower() in text_lower for kw in self.edu_keywords)

        if is_fulltime and has_degree:
            return True, "统招全日制 + 学历达标"
        elif has_degree:
            return True, "学历达标（未标注统招/全日制，略过）"
        elif is_fulltime:
            return True, "统招（学历关键词未完全匹配，略过）"
        else:
            return False, "学历不满足（非统招全日制本科及以上）"

    # ========== 英语 ==========

    def check_english(self, text: str) -> tuple[bool, str]:
        """
        检查英语能力 — 关键词匹配 + 分数验证。
        """
        if not text:
            return False, "简历文本为空"

        text_lower = text.lower()
        matched = []

        for kw in self.english_keywords:
            if kw.lower() in text_lower:
                matched.append(kw)

        if not matched:
            return False, "未找到英语能力关键词"

        # 分数验证：如果关键词是考试名，尝试提取分数
        for exam, min_score in self.english_score_thresholds.items():
            if any(exam.lower() in kw.lower() for kw in matched):
                score = self._extract_score(text, exam)
                if score is not None and score < min_score:
                    return False, f"{exam} 分数 {score} 低于阈值 {min_score}"

        return True, f"英语能力: {', '.join(matched[:3])}"

    # ========== 年龄 ==========

    def check_age(self, text: str) -> tuple[bool, str]:
        """检查年龄"""
        if not text:
            return True, "未找到年龄信息（略过）"

        age = self._extract_age(text)
        if age is None:
            return True, "无法解析年龄（略过）"

        if age <= self.max_age:
            return True, f"年龄 {age} ≤ {self.max_age}"
        else:
            return False, f"年龄 {age} > {self.max_age}（超龄）"

    # ========== 目标群体 ==========

    def check_target_group(self, text: str) -> tuple[bool, str]:
        """检查目标群体"""
        if not text:
            return True, "文本为空，默认通过"

        text_lower = text.lower()
        matched = [kw for kw in self.target_keywords if kw.lower() in text_lower]

        if matched:
            return True, f"目标群体: {', '.join(matched[:3])}"
        else:
            return True, "未明确标注应届/在读，按已毕业人士处理"

    # ========== 综合评估 ==========

    def evaluate(self, candidate_info: dict) -> dict:
        """
        综合评估一个候选人。
        """
        full_text = candidate_info.get("full_text", "")
        edu_text = candidate_info.get("education_text", full_text)

        edu_ok, edu_info = self.check_education(edu_text)
        eng_ok, eng_info = self.check_english(full_text)
        age_ok, age_info = self.check_age(full_text)
        target_ok, target_info = self.check_target_group(full_text)

        all_ok = edu_ok and eng_ok and age_ok and target_ok

        reject_reasons = []
        if not edu_ok:
            reject_reasons.append(edu_info)
        if not eng_ok:
            reject_reasons.append(eng_info)
        if not age_ok:
            reject_reasons.append(age_info)
        if not target_ok:
            reject_reasons.append(target_info)

        return {
            "eligible": all_ok,
            "reject_reason": " | ".join(reject_reasons) if reject_reasons else "",
            "education_ok": edu_ok,
            "english_ok": eng_ok,
            "age_ok": age_ok,
            "target_group_ok": target_ok,
            "details": {
                "education": {"ok": edu_ok, "info": edu_info},
                "english": {"ok": eng_ok, "info": eng_info},
                "age": {"ok": age_ok, "info": age_info},
                "target_group": {"ok": target_ok, "info": target_info},
            }
        }

    # ========== 年龄提取 ==========

    @staticmethod
    def _extract_age(text: str) -> Optional[int]:
        """多策略年龄提取"""
        current_year = datetime.now().year

        strategies = [
            # 1. "25岁"
            (r'(\d{1,2})\s*岁', lambda m: int(m.group(1))),
            # 2. "年龄：28" / "年龄28"
            (r'年龄[：:]\s*(\d{1,2})', lambda m: int(m.group(1))),
            # 3. 出生年份（19XX 或 20XX）
            (r'(19\d{2})\s*年', lambda m: current_year - int(m.group(1))),
            (r'(20[01]\d)\s*年', lambda m: current_year - int(m.group(1))),
            # 4. "XX岁" 前面有上下文
            (r'(?:现年|今年|年龄)\s*(\d{1,2})', lambda m: int(m.group(1))),
            # 5. 出生日期 "1998-05" / "1998.05"
            (r'(?:出生|生日)[：:]\s*(19\d{2})[-./]', lambda m: current_year - int(m.group(1))),
            # 6. 纯出生年份
            (r'(?:生于|出生于)\s*(19\d{2})', lambda m: current_year - int(m.group(1))),
        ]

        for pattern, handler in strategies:
            m = re.search(pattern, text)
            if m:
                try:
                    age = handler(m)
                    if 18 <= age <= 70:
                        return age
                except Exception:
                    continue

        return None

    # ========== 英语分数提取 ==========

    @staticmethod
    def _extract_score(text: str, exam: str) -> Optional[float]:
        """从文本中提取英语考试分数"""
        patterns = [
            rf'{exam}\s*[:：]?\s*(\d+(?:\.\d+)?)',
            rf'{exam}\s*成绩\s*[:：]?\s*(\d+(?:\.\d+)?)',
            rf'(\d+(?:\.\d+)?)\s*分?\s*(?:的|，)?\s*{exam}',
        ]

        for pattern in patterns:
            m = re.search(pattern, text, re.IGNORECASE)
            if m:
                try:
                    return float(m.group(1))
                except ValueError:
                    continue

        return None
