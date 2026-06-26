"""
流水线状态机 (Pipeline State Machine)
======================================
借鉴 boss-mcp-assistant 的 pipeline run 生命周期模式。
管理每个阶段的运行状态，支持暂停/恢复/取消。

状态流转:
  pending → running → completed
  pending → running → failed
  pending → running → paused → running → ...
  pending → running → cancelled

使用方式:
  pipeline = Pipeline(storage)
  async with pipeline.phase(1, "岗位流量分析"):
      await analyze_jobs(...)
  # 自动处理状态的保存和恢复
"""

import asyncio
import json
import signal
from datetime import datetime
from enum import Enum
from typing import Optional, Callable, Awaitable


class PhaseStatus(Enum):
    PENDING = "pending"
    RUNNING = "running"
    PAUSED = "paused"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELLED = "cancelled"


class PipelineCancel(Exception):
    """流水线被取消"""
    pass


class PipelinePause(Exception):
    """流水线被暂停（内部使用）"""
    pass


class Pipeline:
    """
    流水线状态机。

    Attributes:
        current_phase: 当前阶段编号 (0-4)
        phase_status: 当前阶段状态
        should_pause: 暂停标志
        should_cancel: 取消标志
        progress: 当前进度信息
    """

    def __init__(self, storage):
        self._storage = storage
        self.current_phase: int = 0
        self.phase_status: PhaseStatus = PhaseStatus.PENDING
        self.should_pause: bool = False
        self.should_cancel: bool = False
        self.progress: dict = {}
        self._health_check_cb: Optional[Callable[[], Awaitable[dict]]] = None

        # 从数据库恢复上次状态
        self._restore()

    # ========== 状态持久化 ==========

    def _save_state(self):
        """持久化当前状态到 run_state"""
        self._storage.set_state("pipeline_phase", str(self.current_phase))
        self._storage.set_state("pipeline_status", self.phase_status.value)
        self._storage.set_state("pipeline_progress", json.dumps(self.progress, ensure_ascii=False))
        self._storage.set_state("pipeline_updated", datetime.now().isoformat())

    def _restore(self):
        """从数据库恢复状态"""
        try:
            phase = self._storage.get_state("pipeline_phase")
            if phase:
                self.current_phase = int(phase)
            status = self._storage.get_state("pipeline_status")
            if status:
                self.phase_status = PhaseStatus(status)
            progress = self._storage.get_state("pipeline_progress")
            if progress:
                self.progress = json.loads(progress)
        except Exception:
            pass

    # ========== 控制方法 ==========

    def pause(self):
        """请求暂停（当前操作完成后生效）"""
        self.should_pause = True
        print("\n⏸️  收到暂停请求，将在当前操作完成后暂停...")

    def resume(self):
        """恢复暂停"""
        self.should_pause = False
        self.phase_status = PhaseStatus.RUNNING
        self._save_state()
        print("\n▶️  已恢复运行")

    def cancel(self):
        """请求取消"""
        self.should_cancel = True
        print("\n🛑 收到取消请求，将在当前操作完成后停止...")

    def is_running(self) -> bool:
        return self.phase_status == PhaseStatus.RUNNING

    def is_paused(self) -> bool:
        return self.phase_status == PhaseStatus.PAUSED

    def set_health_check_callback(self, cb: Callable[[], Awaitable[dict]]):
        """设置健康检查回调"""
        self._health_check_cb = cb

    # ========== 阶段执行 ==========

    async def run_phase(
        self,
        phase_num: int,
        phase_name: str,
        func: Callable[[], Awaitable],
        health_check_interval: int = 300,
    ):
        """
        在流水线中运行一个阶段。

        Args:
            phase_num: 阶段编号
            phase_name: 阶段名称
            func: 异步执行函数
            health_check_interval: 健康检查间隔（秒，默认5分钟）
        """
        self.current_phase = phase_num
        self.phase_status = PhaseStatus.RUNNING
        self.should_cancel = False
        self._save_state()

        print(f"\n{'='*50}")
        print(f"📌 阶段 {phase_num}: {phase_name}")
        print(f"{'='*50}")

        try:
            # 启动健康检查后台任务
            health_task = None
            if self._health_check_cb:
                health_task = asyncio.create_task(
                    self._health_monitor(health_check_interval)
                )

            # 执行阶段主逻辑
            result = await func()

            # 停止健康检查
            if health_task:
                health_task.cancel()
                try:
                    await health_task
                except asyncio.CancelledError:
                    pass

            if self.should_cancel:
                self.phase_status = PhaseStatus.CANCELLED
                self._save_state()
                raise PipelineCancel(f"阶段 {phase_num} 被取消")

            self.phase_status = PhaseStatus.COMPLETED
            self._save_state()
            print(f"✅ 阶段 {phase_num} 完成")
            return result

        except PipelineCancel:
            self.phase_status = PhaseStatus.CANCELLED
            self._save_state()
            raise

        except Exception as e:
            self.phase_status = PhaseStatus.FAILED
            self.progress["error"] = str(e)
            self._save_state()
            print(f"❌ 阶段 {phase_num} 失败: {e}")
            raise

    async def _health_monitor(self, interval: int):
        """后台健康检查"""
        while True:
            await asyncio.sleep(interval)
            if self._health_check_cb:
                try:
                    result = await self._health_check_cb()
                    if not result.get("ok", True):
                        print(f"\n⚠️  健康检查失败: {result.get('reason', '未知')}")
                        print(f"   建议操作: {result.get('suggested_action', '检查浏览器窗口')}")
                        self.should_pause = True

                    if self.should_pause and self.phase_status == PhaseStatus.RUNNING:
                        self.phase_status = PhaseStatus.PAUSED
                        self._save_state()
                        print("⏸️  因健康检查失败自动暂停，请手动处理后输入 'resume' 继续...")

                        # 等待恢复
                        while self.should_pause and not self.should_cancel:
                            await asyncio.sleep(2)

                        if not self.should_cancel:
                            self.resume()
                except asyncio.CancelledError:
                    break
                except Exception:
                    pass

    async def wait_if_paused(self):
        """如果被暂停，阻塞等待恢复"""
        while self.should_pause and not self.should_cancel:
            await asyncio.sleep(1)

    # ========== 进度报告 ==========

    def update_progress(self, step: str, current: int = 0, total: int = 0, extra: dict = None):
        """更新进度信息"""
        self.progress = {
            "step": step,
            "current": current,
            "total": total,
            "updated": datetime.now().isoformat(),
        }
        if extra:
            self.progress.update(extra)
        self._save_state()

    def status_report(self) -> dict:
        """生成状态报告"""
        return {
            "phase": self.current_phase,
            "status": self.phase_status.value,
            "progress": self.progress,
            "paused": self.should_pause,
            "cancelled": self.should_cancel,
        }
