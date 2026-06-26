"""
消息模板系统 (Message Template System)
=========================================
借鉴 wensia/boss-zhipin-automation 的模板管理功能。
支持变量替换的消息模板，为未来自动打招呼功能奠定基础。

当前用途:
  - 加载和管理打招呼消息模板
  - 变量替换预览
  - 模板有效性检查

未来扩展:
  - 多模板按条件自动选择
  - AI 生成个性化招呼语
"""

import re
from typing import Optional
from pathlib import Path


class MessageTemplate:
    """
    消息模板 — 支持变量替换。

    可用变量:
      {name}        — 候选人姓名
      {job_title}   — 岗位名称
      {region}      — 工作地区
      {education}   — 最高学历
      {greeting}    — 时间段问候语（自动：早上好/下午好/晚上好）
    """

    # 已知的有效变量
    VALID_VARS = {"name", "job_title", "region", "education", "greeting"}

    def __init__(self, name: str, content: str, description: str = ""):
        self.name = name
        self.content = content
        self.description = description

    def validate(self) -> tuple[bool, str]:
        """
        验证模板是否有效。
        - 不能为空
        - 变量必须合法
        """
        if not self.content.strip():
            return False, "模板内容为空"

        # 提取所有 {xxx} 变量
        vars_used = set(re.findall(r'\{(\w+)\}', self.content))
        unknown = vars_used - self.VALID_VARS
        if unknown:
            return False, f"未知变量: {', '.join(unknown)}（可用: {', '.join(sorted(self.VALID_VARS))}）"

        return True, "OK"

    def render(self, **kwargs) -> str:
        """
        渲染模板：用实际值替换变量。

        Args:
            name: 候选人姓名
            job_title: 岗位名称
            region: 工作地区
            education: 最高学历
            greeting: 时间段问候语（可选，自动生成）
        """
        # 自动生成时间段问候语
        if "greeting" not in kwargs:
            from datetime import datetime
            hour = datetime.now().hour
            if 5 <= hour < 9:
                kwargs["greeting"] = "早上好"
            elif 9 <= hour < 12:
                kwargs["greeting"] = "上午好"
            elif 12 <= hour < 14:
                kwargs["greeting"] = "中午好"
            elif 14 <= hour < 18:
                kwargs["greeting"] = "下午好"
            else:
                kwargs["greeting"] = "晚上好"

        result = self.content
        for var_name, value in kwargs.items():
            result = result.replace(f"{{{var_name}}}", str(value or ""))

        return result

    def preview(self) -> str:
        """用示例值生成预览"""
        return self.render(
            name="张同学",
            job_title="英语教师",
            region="上海",
            education="本科",
        )

    def to_dict(self) -> dict:
        return {
            "name": self.name,
            "content": self.content,
            "description": self.description,
        }


class TemplateManager:
    """
    模板管理器 — 加载和管理多个消息模板。

    从 config.yaml 的 templates 段加载:
      templates:
        default: "你好{name}..."
        formal: "尊敬的{name}..."
        items:
          - name: "quick"
            content: "..."
            description: "..."
    """

    def __init__(self, config: dict):
        tpl_cfg = config.get("templates", {})
        self._templates: dict[str, MessageTemplate] = {}

        # 从配置加载
        items = tpl_cfg.get("items", [])

        # 兼容简单格式: templates.default / templates.formal
        for key in ["default", "formal", "casual"]:
            content = tpl_cfg.get(key, "")
            if content:
                items.insert(0, {
                    "name": key,
                    "content": content,
                    "description": f"预设模板 - {key}",
                })

        for item in items:
            name = item.get("name", "")
            content = item.get("content", "")
            desc = item.get("description", "")
            if name and content:
                tpl = MessageTemplate(name, content, desc)
                valid, msg = tpl.validate()
                if valid:
                    self._templates[name] = tpl

        # 如果没有配置模板，使用内置默认
        if not self._templates:
            self._templates["default"] = MessageTemplate(
                name="default",
                content="{greeting}，看到你的简历很适合我们{region}的{job_title}岗位，方便聊一下吗？",
                description="内置默认模板",
            )

    def get(self, name: str = "default") -> Optional[MessageTemplate]:
        """获取指定模板"""
        return self._templates.get(name)

    def list_templates(self) -> list[dict]:
        """列出所有模板"""
        return [t.to_dict() for t in self._templates.values()]

    def render(self, name: str = "default", **kwargs) -> str:
        """渲染指定模板"""
        tpl = self.get(name)
        if tpl is None:
            # 回退到 default
            tpl = self.get("default")
        if tpl is None:
            return f"你好{kwargs.get('name', '')}，有兴趣看看我们的{kwargs.get('job_title', '')}岗位吗？"
        return tpl.render(**kwargs)

    def preview_all(self):
        """打印所有模板预览"""
        print("\n📝 消息模板预览:")
        print("-" * 40)
        for name, tpl in self._templates.items():
            print(f"  [{name}] {tpl.description}")
            print(f"  预览: {tpl.preview()}")
            print()
