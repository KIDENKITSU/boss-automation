const STATE_KEY = "favoriteHelperState";
const EXT_VERSION = "0.7.35";
const STOP_KEY = "favoriteHelperStopRequested";
const LICENSE_KEY = "favoriteHelperLicense";
const DEVICE_KEY = "favoriteHelperDeviceId";
const LICENSE_REFRESH_KEY = "favoriteHelperLicenseRefresh";
const LICENSE_API_BASE = "https://api.sxhrhelper.asia";
const LICENSE_REFRESH_COOLDOWN_STEPS_MS = [30 * 1000, 60 * 1000, 5 * 60 * 1000];
const DEFAULT_LIVE_LIMIT = 10;
const MAX_LIVE_LIMIT = 100;
const MAX_LIVE_REFRESHES = 30;
const BOSS_INTERACTION_URL = "https://www.zhipin.com/web/chat/interaction";

const GREET_CONFIG = {
  minIntervalMs: 1000,
  maxIntervalMs: 2000,
  maxScrollRounds: 240
};

const LIVE_FILTER_CONFIG = {
  maxPages: 1,
  maxDomScrolls: 1000,
  minAge: 21,
  maxAge: 43,
  educationKeywords: [
    "统招", "全日制", "本科", "学士", "硕士", "博士", "研究生", "MBA", "EMBA"
  ],
  englishKeywords: [
    "英语六级", "CET-6", "CET6", "大学英语六级", "英语四级", "专四", "专八",
    "TEM-4", "TEM-8", "英语专业八级", "英语专业四级", "雅思", "IELTS",
    "托福", "TOEFL", "BEC", "商务英语", "PTE", "多邻国", "Duolingo",
    "中级口译", "高级口译", "口译", "翻译资格", "CATTI", "留学", "海归",
    "海外", "国外", "英语专业", "英文专业", "翻译专业", "商务英语专业",
    "英语母语", "全英文", "双语"
  ],
  scoreThresholds: {
    "雅思": 6.0,
    "IELTS": 6.0,
    "托福": 85,
    "TOEFL": 85,
    "PTE": 60,
    "多邻国": 105,
    "Duolingo": 105,
    "六级": 425,
    "CET-6": 425,
    "CET6": 425
  }
};

const DEFAULT_STATE = {
  version: EXT_VERSION,
  running: false,
  stopped: false,
  status: "idle",
  message: "等待导入",
  total: 0,
  done: 0,
  success: 0,
  failed: 0,
  pending: 0,
  blocked: false,
  paused: false,
  targetJob: null,
  currentName: "",
  logs: []
};

let stopRequested = false;
let pauseRequested = false;

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return false;

  if (message.type === "GET_STATE") {
    getStateWithLicense().then(sendResponse);
    return true;
  }

  if (message.type === "CHECK_LICENSE") {
    checkLicense({ refresh: true }).then((license) => {
      sendResponse({ ok: !!license.active, license, reason: license.reason || "" });
    }).catch((error) => {
      sendResponse({ ok: false, reason: error && error.message ? error.message : String(error) });
    });
    return true;
  }

  if (message.type === "ACTIVATE_LICENSE") {
    activateLicense(message.licenseKey).then((license) => {
      sendResponse({ ok: !!license.active, license, reason: license.reason || "" });
    }).catch((error) => {
      sendResponse({ ok: false, reason: error && error.message ? error.message : String(error) });
    });
    return true;
  }

  if (message.type === "REFRESH_LICENSE") {
    manualRefreshLicense().then((license) => {
      sendResponse({ ok: !!license.active, license, reason: license.reason || "" });
    }).catch((error) => {
      sendResponse({ ok: false, reason: error && error.message ? error.message : String(error) });
    });
    return true;
  }

  if (message.type === "STOP") {
    stopRequested = true;
    pauseRequested = false;
    appendLog("收到停止请求");
    chrome.storage.local.set({ [STOP_KEY]: true }).then(() => (
      patchState({ running: false, stopped: true, paused: false, status: "stopped", message: "已停止", currentName: "" })
    )).then(sendResponse);
    return true;
  }

  if (message.type === "PAUSE_LIVE") {
    pauseLiveRun().then(sendResponse).catch((error) => {
      sendResponse({ ok: false, error: error && error.message ? error.message : String(error) });
    });
    return true;
  }

  if (message.type === "RESUME_LIVE") {
    runWithLicenseGate(resumeLiveRun).then(sendResponse).catch(async (error) => {
      const text = error && error.message ? error.message : String(error);
      await patchState({
        running: false,
        status: "error",
        blocked: true,
        message: text
      });
      sendResponse({ ok: false, error: text });
    });
    return true;
  }

  if (message.type === "LIVE_PROGRESS") {
    updateLiveProgress(message.data || {}).then(sendResponse).catch((error) => {
      sendResponse({ ok: false, error: error && error.message ? error.message : String(error) });
    });
    return true;
  }

  if (message.type === "DIAGNOSE") {
    diagnoseActivePage().then(sendResponse).catch(async (error) => {
      const text = error && error.message ? error.message : String(error);
      await appendLog(`诊断异常: ${text}`);
      sendResponse({ ok: false, error: text });
    });
    return true;
  }

  if (message.type === "GET_RECOMMEND_JOBS") {
    collectRecommendJobsFromActivePage().then(sendResponse).catch(async (error) => {
      const text = error && error.message ? error.message : String(error);
      await appendLog(`读取岗位异常: ${text}`);
      sendResponse({ ok: false, error: text, jobs: [] });
    });
    return true;
  }

  if (message.type === "START") {
    const items = Array.isArray(message.items) ? message.items : [];
    runWithLicenseGate(() => runQueue(items)).then(sendResponse).catch(async (error) => {
      const text = error && error.message ? error.message : String(error);
      await patchState({
        running: false,
        status: "error",
        blocked: true,
        message: text
      });
      sendResponse({ ok: false, error: text });
    });
    return true;
  }

  if (message.type === "START_LIVE") {
    const limit = normalizeLiveLimit(message.limit);
    const targetJob = normalizeTargetJob(message.targetJob);
    runWithLicenseGate(() => runLiveRecommend(limit, targetJob)).then(sendResponse).catch(async (error) => {
      const text = error && error.message ? error.message : String(error);
      await patchState({
        running: false,
        status: "error",
        blocked: true,
        message: text
      });
      sendResponse({ ok: false, error: text });
    });
    return true;
  }

  if (message.type === "START_GREET") {
    const limit = normalizeLiveLimit(message.limit);
    runWithLicenseGate(() => runGreetFavorites(limit)).then(sendResponse).catch(async (error) => {
      const text = error && error.message ? error.message : String(error);
      await patchState({
        running: false,
        status: "error",
        blocked: true,
        message: text
      });
      sendResponse({ ok: false, error: text });
    });
    return true;
  }

  return false;
});

async function runQueue(items) {
  if (!items.length) {
    await patchState({ ...DEFAULT_STATE, status: "empty", message: "候选人列表为空" });
    return { ok: false, error: "empty" };
  }

  stopRequested = false;
  await chrome.storage.local.set({ [STOP_KEY]: false });
  await patchState({
    ...DEFAULT_STATE,
    running: true,
    status: "running",
    message: "运行中",
    total: items.length,
    logs: []
  });
  await appendLog(`开始处理 ${items.length} 个候选人`);
  await appendLog(`扩展版本 ${EXT_VERSION}`);

  const tab = await getActiveBossTab();
  if (!tab || tab.id == null) {
    await blockRun("请先打开一个 BOSS 招聘端标签页");
    return { ok: false, error: "no_boss_tab" };
  }

  for (let index = 0; index < items.length; index += 1) {
    if (stopRequested) {
      await patchState({ running: false, stopped: true, status: "stopped", message: "已停止" });
      return { ok: true, stopped: true };
    }

    const item = items[index] || {};
    const name = item.name || `候选人 ${index + 1}`;
    const url = favoriteEntryUrl(item);
    if (!url) {
      await appendLog(`${name}: 缺少详情链接，跳过`);
      await increment({ done: 1, failed: 1 });
      continue;
    }

    await patchState({ currentName: name, message: `打开 ${name}` });
    await appendLog(`${name}: 打开${item.recommendUrl ? "推荐列表" : "详情页"}`);

    try {
      await chrome.tabs.update(tab.id, { url, active: true });
      await waitForTabComplete(tab.id, 25000);
      await delay(1800);
      if (stopRequested) {
        await patchState({ running: false, stopped: true, status: "stopped", message: "已停止" });
        return { ok: true, stopped: true };
      }

      const active = await chrome.tabs.get(tab.id);
      await appendLog(`${name}: 当前页面 ${shortUrl(active.url || "")}`);

      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        func: favoriteInPage,
        args: [item]
      });
      const value = pickFrameResult(results, "favorite");

      if (value.blocked) {
        await blockRun(`${name}: ${value.reason || "页面需要人工处理"}`);
        return { ok: false, blocked: true, reason: value.reason };
      }

      if (value.ok) {
        await appendLog(`${name}: 收藏成功${value.method ? ` (${value.method})` : ""}`);
        if (value.detail) await appendLog(`${name}: ${value.detail}`);
        await increment({ done: 1, success: 1 });
      } else if (value.pendingVerify) {
        await appendLog(`${name}: 待核验 - ${value.reason || "接口返回成功但页面未确认"}`);
        if (value.detail) await appendLog(`${name}: ${value.detail}`);
        await increment({ done: 1, pending: 1 });
      } else {
        await appendLog(`${name}: 收藏失败 - ${value.reason || "未找到确认态"}`);
        if (value.detail) await appendLog(`${name}: ${value.detail}`);
        await increment({ done: 1, failed: 1 });
      }

      await delay(2600 + Math.floor(Math.random() * 1800));
    } catch (error) {
      await appendLog(`${name}: 异常 - ${error && error.message ? error.message : String(error)}`);
      await increment({ done: 1, failed: 1 });
    }
  }

  const state = await getState();
  await patchState({
    running: false,
    status: "done",
    message: `完成：成功 ${state.success}，待核验 ${state.pending}，失败 ${state.failed}`,
    currentName: ""
  });
  await appendLog("队列完成");
  return { ok: true };
}

async function runLiveRecommend(rawLimit, targetJob = null, resume = null) {
  const limit = normalizeLiveLimit(rawLimit);
  stopRequested = false;
  pauseRequested = false;
  await chrome.storage.local.set({ [STOP_KEY]: false });
  const resumeData = resume && typeof resume === "object" ? resume : {};
  const base = {
    success: Math.max(0, Number(resumeData.success || 0) || 0),
    failed: Math.max(0, Number(resumeData.failed || 0) || 0),
    pending: Math.max(0, Number(resumeData.pending || 0) || 0),
    done: Math.max(0, Number(resumeData.done || 0) || 0),
    scanned: Math.max(0, Number(resumeData.scanned || 0) || 0),
    eligible: Math.max(0, Number(resumeData.eligible || 0) || 0)
  };
  const isResume = !!resumeData.resume;
  await patchState({
    ...(isResume ? {} : DEFAULT_STATE),
    running: true,
    paused: false,
    stopped: false,
    status: "running",
    message: isResume ? `继续打招呼中：成功 ${base.success}/${limit}` : "实时打招呼中",
    total: limit,
    done: base.done,
    success: base.success,
    failed: base.failed,
    pending: base.pending,
    targetJob,
    ...(isResume ? {} : { logs: [] })
  });
  await appendLog(isResume
    ? `继续实时筛选并打招呼：目标 ${limit}，已成功 ${base.success}，剩余 ${Math.max(0, limit - base.success)}`
    : `开始实时筛选并打招呼 ${limit} 个候选人`);
  await appendLog(`扩展版本 ${EXT_VERSION}`);
  if (targetJob && targetJob.city) {
    await appendLog(`目标岗位城市: ${targetJob.city}${targetJob.title ? ` | ${targetJob.title}` : ""}${targetJob.jobId ? ` | ${targetJob.jobId}` : ""}`);
  }

  const tab = await getActiveBossTab();
  if (!tab || tab.id == null) {
    await blockRun("请先打开一个 BOSS 招聘端推荐页");
    return { ok: false, error: "no_boss_tab" };
  }

  if (targetJob && (targetJob.jobId || targetJob.city || targetJob.title)) {
    const switched = await ensureRecommendJobSelected(tab.id, targetJob, { reason: "start" });
    if (!switched.ok) {
      await blockRun(switched.reason || "未能切换到目标岗位");
      return { ok: false, blocked: true, reason: switched.reason || "switch_job_failed" };
    }
    if (stopRequested || pauseRequested) {
      return pauseRequested
        ? pauseLiveState(limit, targetJob, base)
        : stopLiveState(base);
    }
  }

  const aggregate = { ...base };
  const processedKeys = new Set();
  let refreshes = 0;
  let noProgressRefreshes = 0;
  let lastValue = null;

  for (let batch = 1; aggregate.success < limit; batch += 1) {
    if (stopRequested || pauseRequested) {
      return pauseRequested
        ? pauseLiveState(limit, targetJob, aggregate)
        : stopLiveState(aggregate);
    }

    if (targetJob && (targetJob.jobId || targetJob.city || targetJob.title)) {
      const switched = await ensureRecommendJobSelected(tab.id, targetJob, { reason: `batch-${batch}` });
      if (!switched.ok) {
        await blockRun(switched.reason || "目标岗位校验失败");
        return { ok: false, blocked: true, reason: switched.reason || "switch_job_failed", ...aggregate };
      }
      if (stopRequested || pauseRequested) {
        return pauseRequested
          ? pauseLiveState(limit, targetJob, aggregate)
          : stopLiveState(aggregate);
      }
    }

    const remaining = limit - aggregate.success;
    const value = await executeLiveRecommendBatch(tab.id, {
      batch,
      remaining,
      totalTarget: limit,
      aggregate,
      processedKeys,
      targetJob
    });
    lastValue = value;

    if (value.stopped) {
      addAggregateDelta(aggregate, value);
      return pauseRequested
        ? pauseLiveState(limit, targetJob, aggregate)
        : stopLiveState(aggregate);
    }

    if (!value.liveMode) {
      await blockRun(`实时脚本没有返回有效结果: ${value.reason || value.error || "no_live_result"}`);
      return { ok: false, error: value.reason || value.error || "no_live_result", ...aggregate };
    }

    await appendLog(`实时选中frame: ${shortUrl(value.url || "") || "未知"}; 扫描 ${value.scanned || 0}; 符合 ${value.eligible || 0}; 批次 ${batch}`);
    await appendLogs(value.logs || []);

    if (value.blocked) {
      await blockRun(value.reason || "页面需要人工处理");
      return { ok: false, blocked: true, reason: value.reason, ...aggregate };
    }

    addAggregateDelta(aggregate, value);
    for (const key of value.processedKeys || []) {
      processedKeys.add(key);
      if (processedKeys.size > 6000) {
        processedKeys.delete(processedKeys.values().next().value);
      }
    }

    await patchState({
      done: aggregate.done,
      success: aggregate.success,
      failed: aggregate.failed,
      pending: aggregate.pending,
      message: `实时打招呼中：成功 ${aggregate.success}/${limit}`,
      currentName: ""
    });

    if (stopRequested || pauseRequested) {
      return pauseRequested
        ? pauseLiveState(limit, targetJob, aggregate)
        : stopLiveState(aggregate);
    }
    if (aggregate.success >= limit) break;
    if (!value.needsRefresh) break;

    const batchProgress = (value.done || 0) + (value.scanned || 0) + (value.success || 0) + (value.failed || 0) + (value.pending || 0);
    noProgressRefreshes = batchProgress > 0 ? 0 : noProgressRefreshes + 1;
    if (noProgressRefreshes >= 2) {
      await appendLog("刷新后仍未发现新候选人，停止补扫");
      break;
    }
    if (refreshes >= MAX_LIVE_REFRESHES) {
      await appendLog(`已达到最大刷新次数 ${MAX_LIVE_REFRESHES}，停止补扫`);
      break;
    }

    refreshes += 1;
    await appendLog(`当前岗位推荐列表到底但未满目标，刷新页面获取更多牛人 (${refreshes}/${MAX_LIVE_REFRESHES})`);
    await patchState({ message: `刷新推荐页补扫：打招呼成功 ${aggregate.success}/${limit}` });
    try {
      await reloadTabAndWait(tab.id, 30000);
      if (stopRequested) {
        return stopLiveState(aggregate);
      }
      if (pauseRequested) {
        return pauseLiveState(limit, targetJob, aggregate);
      }
      await delay(2200 + Math.floor(Math.random() * 1200));
      if (stopRequested) {
        return stopLiveState(aggregate);
      }
      if (pauseRequested) {
        return pauseLiveState(limit, targetJob, aggregate);
      }
      if (targetJob && (targetJob.jobId || targetJob.city || targetJob.title)) {
        const switched = await ensureRecommendJobSelected(tab.id, targetJob, { reason: `refresh-${refreshes}` });
        if (!switched.ok) {
          await blockRun(switched.reason || "刷新后未能切回目标岗位");
          return { ok: false, blocked: true, reason: switched.reason || "switch_job_after_refresh_failed", ...aggregate };
        }
        if (stopRequested || pauseRequested) {
          return pauseRequested
            ? pauseLiveState(limit, targetJob, aggregate)
            : stopLiveState(aggregate);
        }
      }
    } catch (error) {
      await appendLog(`刷新推荐页失败: ${error && error.message ? error.message : String(error)}`);
      break;
    }
  }

  const success = aggregate.success;
  const failed = aggregate.failed;
  const pending = aggregate.pending;
  const done = aggregate.done;
  await patchState({
    running: false,
    paused: false,
    stopped: false,
    status: success > 0 ? "done" : "blocked",
    blocked: success === 0,
    message: `实时打招呼完成：成功 ${success}，待核验 ${pending}，失败 ${failed}`,
    done,
    success,
    failed,
    pending,
    currentName: ""
  });
  await appendLog("实时打招呼队列完成");
  return { ok: success > 0, ...(lastValue || {}), ...aggregate };
}

async function runGreetFavorites(rawLimit) {
  const limit = normalizeLiveLimit(rawLimit);
  stopRequested = false;
  await chrome.storage.local.set({ [STOP_KEY]: false });
  await patchState({
    ...DEFAULT_STATE,
    running: true,
    status: "running",
    message: "打招呼测试中",
    total: limit,
    logs: []
  });
  await appendLog(`开始打招呼测试 ${limit} 个候选人`);
  await appendLog(`扩展版本 ${EXT_VERSION}`);

  const tab = await prepareInteractionPage();
  if (!tab || tab.id == null) {
    await blockRun("未能打开 BOSS 招聘端互动/收藏牛人页");
    return { ok: false, error: "no_boss_tab" };
  }

  const value = await executeGreetBatch(tab.id, { limit });
  if (value.stopped || stopRequested) {
    await patchState({
      running: false,
      stopped: true,
      status: "stopped",
      message: "已停止",
      done: value.done || 0,
      success: value.success || 0,
      failed: value.failed || 0,
      pending: value.pending || 0,
      currentName: ""
    });
    await appendLog("打招呼队列已停止");
    return { ok: true, stopped: true, ...value };
  }

  if (!value.greetMode) {
    await blockRun(`打招呼脚本没有返回有效结果: ${value.reason || value.error || "no_greet_result"}`);
    return { ok: false, error: value.reason || value.error || "no_greet_result" };
  }

  await appendLog(`打招呼选中frame: ${shortUrl(value.url || "") || "未知"}; 扫描 ${value.scanned || 0}; 成功 ${value.success || 0}`);
  await appendLogs(value.logs || []);

  if (value.blocked) {
    await blockRun(value.reason || "页面需要人工处理");
    return { ok: false, blocked: true, reason: value.reason, ...value };
  }

  const success = value.success || 0;
  const failed = value.failed || 0;
  const pending = value.pending || 0;
  const done = value.done || 0;
  await patchState({
    running: false,
    status: success > 0 ? "done" : "blocked",
    blocked: success === 0,
    message: `打招呼完成：成功 ${success}，待核验 ${pending}，失败 ${failed}`,
    done,
    success,
    failed,
    pending,
    currentName: ""
  });
  await appendLog("打招呼队列完成");
  return { ok: success > 0, ...value };
}

async function executeGreetBatch(tabId, options) {
  const active = await chrome.tabs.get(tabId);
  await appendLog(`打招呼页面 ${shortUrl(active.url || "")}`);

  const frames = await getTabFrames(tabId);
  const frameSummary = frames
    .slice(0, 8)
    .map((frame) => `${frame.frameId}:${shortUrl(frame.url || "")}`)
    .join(" | ");
  await appendLog(`打招呼frame检测: ${frames.length} 个${frameSummary ? `; ${frameSummary}` : ""}`);

  const args = [{
    limit: options.limit,
    baseDone: 0,
    baseSuccess: 0,
    baseFailed: 0,
    basePending: 0,
    config: GREET_CONFIG
  }];

  let results = [];
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: greetFavoritedCandidates,
      args
    });
    await appendLog(`打招呼注入结果: ${summarizeInjectionResults(results)}`);
  } catch (error) {
    await appendLog(`打招呼注入失败: ${error && error.message ? error.message : String(error)}`);
  }

  return pickFrameResult(results, "greet");
}

async function executeLiveRecommendBatch(tabId, options) {
  const active = await chrome.tabs.get(tabId);
  await appendLog(`实时模式页面 ${shortUrl(active.url || "")}`);

  const frames = await getTabFrames(tabId);
  const recommendFrames = frames.filter((frame) => String(frame.url || "").includes("/web/frame/recommend"));
  const frameSummary = frames
    .slice(0, 6)
    .map((frame) => `${frame.frameId}:${shortUrl(frame.url || "")}`)
    .join(" | ");
  await appendLog(`frame检测: ${frames.length} 个; 推荐frame ${recommendFrames.length}${frameSummary ? `; ${frameSummary}` : ""}`);

  const target = recommendFrames.length
    ? { tabId, frameIds: recommendFrames.map((frame) => frame.frameId) }
    : { tabId, allFrames: true };
  if (recommendFrames.length) {
    try {
      const probe = await chrome.scripting.executeScript({
        target,
        func: liveFrameProbe
      });
      await appendLog(`frame probe: ${summarizeProbeResults(probe)}`);
    } catch (error) {
      await appendLog(`frame probe失败: ${error && error.message ? error.message : String(error)}`);
    }
  }

  const args = [{
    limit: options.remaining,
    totalTarget: options.totalTarget,
    baseDone: options.aggregate.done,
    baseSuccess: options.aggregate.success,
    baseFailed: options.aggregate.failed,
    basePending: options.aggregate.pending,
    processedKeys: Array.from(options.processedKeys),
    batch: options.batch,
    filterConfig: LIVE_FILTER_CONFIG,
    targetJob: options.targetJob || null
  }];

  let results = [];
  let targetLabel = recommendFrames.length ? "recommendFrame" : "allFrames";
  try {
    results = await chrome.scripting.executeScript({
      target,
      func: liveFavoriteInRecommendPool,
      args
    });
    await appendLog(`注入结果(${targetLabel}): ${summarizeInjectionResults(results)}`);
  } catch (error) {
    await appendLog(`注入失败(${targetLabel}): ${error && error.message ? error.message : String(error)}`);
  }

  let value = pickFrameResult(results, "live");
  if (!value.liveMode && recommendFrames.length) {
    targetLabel = "allFramesFallback";
    try {
      results = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: liveFavoriteInRecommendPool,
        args
      });
      await appendLog(`注入结果(${targetLabel}): ${summarizeInjectionResults(results)}`);
      value = pickFrameResult(results, "live");
    } catch (error) {
      await appendLog(`注入失败(${targetLabel}): ${error && error.message ? error.message : String(error)}`);
    }
  }
  return value;
}

function normalizeLiveLimit(value) {
  const text = String(value ?? "").trim();
  const parsed = text ? Number(text) : DEFAULT_LIVE_LIMIT;
  const count = Number.isFinite(parsed) ? Math.floor(parsed) : DEFAULT_LIVE_LIMIT;
  return Math.max(1, Math.min(MAX_LIVE_LIMIT, count));
}

async function runWithLicenseGate(work) {
  const license = await checkLicense({ refresh: true });
  if (!license.active) {
    const reason = license.reason || "未激活";
    await patchState({
      ...DEFAULT_STATE,
      status: "blocked",
      blocked: true,
      message: `需要激活：${reason}`,
      logs: [`授权检查失败：${reason}`]
    });
    return { ok: false, blocked: true, error: "license_required", reason };
  }
  return work();
}

async function getStateWithLicense() {
  const state = await getState();
  const license = await checkLicense({ refresh: false });
  const refreshState = await getLicenseRefreshState();
  license.refresh_locked_until = refreshState.nextAllowedAt || 0;
  return { ...state, runtimeVersion: EXT_VERSION, license };
}

async function getDeviceId() {
  const existing = await chrome.storage.local.get(DEVICE_KEY);
  if (existing && typeof existing[DEVICE_KEY] === "string" && existing[DEVICE_KEY]) {
    return existing[DEVICE_KEY];
  }
  const id = crypto && crypto.randomUUID
    ? crypto.randomUUID()
    : `device-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await chrome.storage.local.set({ [DEVICE_KEY]: id });
  return id;
}

async function getStoredLicense() {
  const data = await chrome.storage.local.get(LICENSE_KEY);
  return data && data[LICENSE_KEY] && typeof data[LICENSE_KEY] === "object"
    ? data[LICENSE_KEY]
    : {};
}

async function saveLicense(license) {
  await chrome.storage.local.set({ [LICENSE_KEY]: license || {} });
  return license || {};
}

async function activateLicense(licenseKey) {
  const key = String(licenseKey || "").trim();
  if (!key) return { active: false, reason: "请先粘贴爱发电订单号" };
  const deviceId = await getDeviceId();
  try {
    const data = await postLicenseApi("/activate", {
      out_trade_no: key,
      device_id: deviceId,
      browser: detectBrowser(),
      extension_version: EXT_VERSION
    });
    if (!data || !data.active) {
      return saveLicense({
        active: false,
        reason: normalizeLicenseReason(data && data.reason ? data.reason : data && data.error ? data.error : "激活失败"),
        checked_at: Date.now()
      });
    }
    return saveLicense({
      active: true,
      license_key: data.license_key || key,
      order_no: data.order_no || key,
      plan: data.plan || "",
      expires_at: data.expires_at || "",
      token: data.token || "",
      features: data.features || [],
      checked_at: Date.now()
    });
  } catch (error) {
    const apiReason = error && error.apiReason ? normalizeLicenseReason(error.apiReason) : "";
    return saveLicense({
      ...(await getStoredLicense()),
      active: false,
      reason: apiReason || `授权服务器不可达：${error && error.message ? error.message : String(error)}`,
      checked_at: Date.now()
    });
  }
}

async function checkLicense(options = {}) {
  const stored = await getStoredLicense();
  if (!options.refresh) return normalizeStoredLicense(stored);

  const deviceId = await getDeviceId();
  try {
    const data = await postLicenseApi("/entitlement", {
      device_id: deviceId,
      token: stored.token || ""
    });
    if (!data || !data.active) {
      return saveLicense({
        active: false,
        reason: normalizeLicenseReason(data && data.reason ? data.reason : data && data.error ? data.error : "未激活"),
        checked_at: Date.now()
      });
    }
    return saveLicense({
      active: true,
      license_key: data.license_key || stored.license_key || "",
      plan: data.plan || stored.plan || "",
      expires_at: data.expires_at || stored.expires_at || "",
      token: data.token || stored.token || "",
      features: data.features || stored.features || [],
      checked_at: Date.now()
    });
  } catch (error) {
    const apiReason = error && error.apiReason ? normalizeLicenseReason(error.apiReason) : "";
    return saveLicense({
      ...stored,
      active: false,
      reason: apiReason || `授权服务器不可达：${error && error.message ? error.message : String(error)}`,
      checked_at: Date.now()
    });
  }
}

async function manualRefreshLicense() {
  const refreshState = await getLicenseRefreshState();
  const now = Date.now();
  if (refreshState.nextAllowedAt && refreshState.nextAllowedAt > now) {
    const stored = normalizeStoredLicense(await getStoredLicense());
    const remainingText = formatDurationText(refreshState.nextAllowedAt - now);
    return {
      ...stored,
      reason: stored.active
        ? stored.reason || ""
        : `重新检测过于频繁，请 ${remainingText}后再试`,
      refresh_locked_until: refreshState.nextAllowedAt
    };
  }

  const license = await checkLicense({ refresh: true });
  const nextAttemptCount = Math.max(0, Number(refreshState.attemptCount || 0) || 0) + 1;
  const cooldownMs = nextLicenseRefreshCooldownMs(nextAttemptCount);
  const nextAllowedAt = Date.now() + cooldownMs;
  await chrome.storage.local.set({ [LICENSE_REFRESH_KEY]: { nextAllowedAt, attemptCount: nextAttemptCount } });
  return { ...license, refresh_locked_until: nextAllowedAt, refresh_attempt_count: nextAttemptCount };
}

async function getLicenseRefreshState() {
  const data = await chrome.storage.local.get(LICENSE_REFRESH_KEY);
  const value = data && data[LICENSE_REFRESH_KEY] && typeof data[LICENSE_REFRESH_KEY] === "object"
    ? data[LICENSE_REFRESH_KEY]
    : {};
  let nextAllowedAt = Number(value.nextAllowedAt || 0) || 0;
  const attemptCount = Math.max(0, Number(value.attemptCount || 0) || 0);
  const legacyTooLong = nextAllowedAt > Date.now() + LICENSE_REFRESH_COOLDOWN_STEPS_MS[0]
    && !Object.prototype.hasOwnProperty.call(value, "attemptCount");
  if (legacyTooLong) {
    nextAllowedAt = Date.now() + LICENSE_REFRESH_COOLDOWN_STEPS_MS[0];
    await chrome.storage.local.set({ [LICENSE_REFRESH_KEY]: { nextAllowedAt, attemptCount: 1 } });
    return { nextAllowedAt, attemptCount: 1 };
  }
  return { nextAllowedAt, attemptCount };
}

function nextLicenseRefreshCooldownMs(attemptCount) {
  const index = Math.max(0, Math.min(LICENSE_REFRESH_COOLDOWN_STEPS_MS.length - 1, Number(attemptCount || 1) - 1));
  return LICENSE_REFRESH_COOLDOWN_STEPS_MS[index];
}

function formatDurationText(ms) {
  const seconds = Math.max(1, Math.ceil(Number(ms || 0) / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} 分钟`;
}

function normalizeStoredLicense(license) {
  if (!license || !license.active) {
    return {
      active: false,
      reason: license && license.reason ? license.reason : "付款后粘贴爱发电订单号激活"
    };
  }
  if (license.expires_at) {
    const expires = Date.parse(license.expires_at);
    if (Number.isFinite(expires) && expires <= Date.now()) {
      return { ...license, active: false, reason: "授权已过期" };
    }
  }
  return license;
}

async function postLicenseApi(path, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const resp = await fetch(`${LICENSE_API_BASE}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
      signal: controller.signal
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok) {
      const reason = data && (data.reason || data.error || data.message);
      const error = new Error(reason || `HTTP ${resp.status}`);
      error.apiReason = reason || "";
      error.httpStatus = resp.status;
      throw error;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function normalizeLicenseReason(reason) {
  const text = String(reason || "");
  const map = {
    license_not_found: "授权不存在",
    license_inactive: "授权未启用",
    license_expired: "授权已过期",
    order_not_found: "未收到这笔爱发电订单，请确认付款成功或稍后再试",
    order_not_paid: "订单尚未支付成功",
    invalid_order_no: "订单号格式不正确",
    order_already_activated_on_other_device: "这笔订单已绑定其他设备",
    device_limit_reached: "授权已绑定其他设备",
    missing_device_id: "缺少设备码",
    missing_order_no_or_device_id: "缺少订单号或设备码",
    missing_license_key_or_device_id: "缺少订单号或设备码"
  };
  return map[text] || text || "未激活";
}

function detectBrowser() {
  const ua = navigator.userAgent || "";
  if (/Edg\//.test(ua)) return "edge";
  if (/Chrome\//.test(ua)) return "chrome";
  return "chromium";
}

async function getTabFrames(tabId) {
  try {
    if (!chrome.webNavigation || !chrome.webNavigation.getAllFrames) return [];
    const frames = await chrome.webNavigation.getAllFrames({ tabId });
    return Array.isArray(frames) ? frames : [];
  } catch (_) {
    return [];
  }
}

function summarizeInjectionResults(results) {
  if (!Array.isArray(results)) return "非数组结果";
  if (!results.length) return "0 个结果";
  return results.map((item, index) => {
    const frameId = item && item.frameId != null ? item.frameId : index;
    const value = item && item.result;
    if (!value) return `${frameId}: no_result`;
    const bits = [
      `${frameId}:`,
      value.greetMode ? "greet" : value.liveMode ? "live" : "result",
      `ok=${value.ok ? 1 : 0}`,
      `scan=${value.scanned ?? "-"}`,
      `fit=${value.eligible ?? "-"}`,
      value.blocked ? "blocked=1" : "",
      value.isRecommendFrame ? "recommend=1" : "",
      value.isInteractionFrame ? "interaction=1" : "",
      value.pageAccepted ? "page=1" : "",
      value.url ? shortUrl(value.url) : "",
      value.reason ? `reason=${String(value.reason).slice(0, 80)}` : "",
      value.error ? `error=${String(value.error).slice(0, 80)}` : ""
    ].filter(Boolean);
    return bits.join(" ");
  }).join(" | ").slice(0, 1200);
}

function summarizeProbeResults(results) {
  if (!Array.isArray(results)) return "非数组结果";
  if (!results.length) return "0 个结果";
  return results.map((item, index) => {
    const frameId = item && item.frameId != null ? item.frameId : index;
    const value = item && item.result;
    if (!value) return `${frameId}: no_result`;
    return `${frameId}: url=${shortUrl(value.url || "")} text=${value.textLength ?? "-"} cardLike=${value.cardLike ?? "-"} body=${value.hasBody ? 1 : 0}`;
  }).join(" | ").slice(0, 800);
}

function liveFrameProbe() {
  const body = document.body;
  return {
    url: location.href,
    path: location.pathname,
    hasBody: !!body,
    textLength: body ? (body.innerText || "").length : 0,
    cardLike: document.querySelectorAll("li,[class*='card'],[class*='geek'],[class*='recommend']").length
  };
}

async function collectRecommendJobsInPage() {
  const jobs = [];
  const dropdownOpenDebug = [];
  const currentJob = currentJobFromTopDropdown();
  try {
    const apiJobs = await fetchRecommendJobsFromApi();
    if (apiJobs.length) {
      jobs.push(...apiJobs);
      dropdownOpenDebug.push(`api jobs=${apiJobs.length}`);
    } else {
      dropdownOpenDebug.push("api jobs=0");
    }
  } catch (error) {
    dropdownOpenDebug.push(`api error=${String(error && error.message ? error.message : error).slice(0, 120)}`);
  }
  let dropdownOpened = false;
  try {
    dropdownOpened = await openTopJobDropdown();
    if (dropdownOpened) {
      await sleep(650);
      jobs.push(...collectJobsFromOpenJobDropdown());
    }
    if (!jobs.length && isTopJobDropdownVisible()) {
      dropdownOpened = true;
      jobs.push(...collectJobsFromOpenJobDropdown());
    }
  } catch (_) {}
  if (jobs.length && currentJob) jobs.unshift(currentJob);
  const dropdownClickTarget = topJobDropdownClickTarget();
  const dedupedJobs = dedupeJobChoices(jobs).slice(0, 120);
  return {
    ok: dedupedJobs.length > 0,
    url: location.href,
    isRecommendFrame: location.pathname.includes("/web/frame/recommend"),
    dropdownOpened,
    currentJob,
    dropdownClickTarget,
    panelDebug: dropdownPanelDebug(),
    dropdownOpenDebug,
    panelJobs: collectPanelJobsForReturn(),
    jobs: dedupedJobs
  };

  function topJobDropdownClickTarget() {
    const trigger = findTopJobDropdownTrigger();
    if (!trigger) return null;
    const rect = trigger.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    return {
      x: Math.round(x),
      y: Math.round(y),
      rect: {
        left: Math.round(rect.left),
        top: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height)
      },
      text: cleanJobText(elementLabel(trigger)).slice(0, 120)
    };
  }

  async function fetchRecommendJobsFromApi() {
    const endpoints = [
      "/wapi/zprecruit/position/list?page=1&pageSize=100&status=1",
      "/wapi/zprecruit/position/list?page=1&pageSize=100",
      "/wapi/zprecruit/job/list?page=1&pageSize=100",
      "/wapi/zprecruit/chat/job/list?page=1&pageSize=100",
      "/wapi/zprecruit/recruit/job/list?page=1&pageSize=100"
    ];
    for (const endpoint of endpoints) {
      try {
        const resp = await fetch(endpoint, {
          credentials: "include",
          headers: {
            "Accept": "application/json, text/plain, */*",
            "X-Requested-With": "XMLHttpRequest",
            "Referer": location.href
          }
        });
        const raw = await resp.text();
        let data = null;
        try { data = JSON.parse(raw); } catch (_) {}
        const parsed = parseJobsFromAny(data);
        if (parsed.length) return parsed.map((job) => ({ ...job, source: endpoint }));
      } catch (_) {}
    }
    return [];
  }

  async function openTopJobDropdown() {
    if (isTopJobDropdownVisible()) return true;
    const trigger = findTopJobDropdownTrigger();
    if (trigger) {
      dropdownOpenDebug.push(`trigger ${elementDebug(trigger)}`);
      await clickDropdownTriggerElement(trigger, (text) => dropdownOpenDebug.push(text), isTopJobDropdownVisible);
      dropdownOpenDebug.push(`trigger result=${isTopJobDropdownVisible() ? 1 : 0}`);
      if (isTopJobDropdownVisible()) return true;
      await forceOpenVueJobDropdown(trigger, (text) => dropdownOpenDebug.push(text), isTopJobDropdownVisible);
      dropdownOpenDebug.push(`force-trigger result=${isTopJobDropdownVisible() ? 1 : 0}`);
      if (isTopJobDropdownVisible()) return true;
    }
    return clickTopJobDropdownFallback();
  }

  function isTopJobDropdownVisible() {
    return findJobDropdownPanels().length > 0;
  }

  async function clickTopJobDropdownFallback() {
    const nav = findRecommendNavRow();
    dropdownOpenDebug.push(`nav ${nav ? `centerY=${Math.round(nav.centerY)} right=${Math.round(nav.right)} words=${Array.from(nav.words || []).join("/")}` : "not_found"}`);
    const y = nav ? Math.round(nav.centerY) : (location.pathname.includes("/web/frame/recommend") ? 42 : 108);
    const basePoints = [0.52, 0.58, 0.64, 0.70, 0.76, 0.82].map((ratio) => Math.round(window.innerWidth * ratio));
    const navPoints = nav ? [nav.right + 180, nav.right + 260, nav.right + 360, nav.right + 480].map((x) => Math.round(x)) : [];
    const points = Array.from(new Set([...basePoints, ...navPoints]
      .filter((x) => x > 0 && x < window.innerWidth - 12)));
    for (const x of points) {
      const el = clickableAncestorAtPoint(x, y);
      dropdownOpenDebug.push(`point ${x},${y} => ${el ? elementDebug(el) : "none"}`);
      if (!el) continue;
      clickElement(el);
      await sleep(220);
      dropdownOpenDebug.push(`point ${x},${y} result=${isTopJobDropdownVisible() ? 1 : 0}`);
      if (isTopJobDropdownVisible()) return true;
    }
    return false;
  }

  function elementDebug(el) {
    if (!el) return "none";
    const rect = el.getBoundingClientRect();
    const text = cleanJobText(elementLabel(el)).slice(0, 60);
    const cls = String(el.className || "").slice(0, 80);
    const role = el.getAttribute && String(el.getAttribute("role") || "");
    return `<${String(el.tagName || "").toLowerCase()}> text="${text}" role="${role}" class="${cls}" rect=${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)}x${Math.round(rect.height)}`;
  }

  async function clickDropdownTriggerElement(el, debug, isOpen) {
    const rect = el.getBoundingClientRect();
    const points = [
      [rect.left + rect.width * 0.18, rect.top + rect.height / 2],
      [rect.left + rect.width * 0.50, rect.top + rect.height / 2],
      [rect.left + rect.width * 0.84, rect.top + rect.height / 2],
      [rect.right - 14, rect.top + rect.height / 2]
    ];
    for (const [x, y] of points) {
      const rawTarget = document.elementFromPoint(Math.round(x), Math.round(y));
      const target = clickableAncestorAtPoint(Math.round(x), Math.round(y)) || rawTarget || el;
      debug && debug(`trigger-point ${Math.round(x)},${Math.round(y)} => raw ${elementDebug(rawTarget)} target ${elementDebug(target)}`);
      clickElementAt(rawTarget || target, x, y);
      if (target && target !== rawTarget) clickElementAt(target, x, y);
      if (el && el !== target) clickElementAt(el, x, y);
      clickElementAt(el, x, y);
      triggerKeyboardOpen(el, x, y);
      await sleep(420);
      debug && debug(`trigger-point ${Math.round(x)},${Math.round(y)} result=${isOpen() ? 1 : 0}`);
      if (isOpen()) return true;
    }
    return false;
  }

  async function forceOpenVueJobDropdown(trigger, debug, isOpen) {
    const root = trigger && trigger.closest
      ? (trigger.closest(".job-selecter-wrap,.ui-dropmenu,[class*='job-selecter'],[class*='dropmenu']") || trigger)
      : trigger;
    const label = root && root.querySelector
      ? (root.querySelector(".ui-dropmenu-label,[class*='label']") || root)
      : root;
    const arrow = root && root.querySelector
      ? (root.querySelector(".ui-dropmenu-drop-arrow,[class*='arrow'],svg,i") || null)
      : null;
    const targets = [label, root, arrow, trigger].filter(Boolean);
    for (const target of targets) {
      const rect = target.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      const points = [
        [rect.left + Math.min(rect.width * 0.5, rect.width - 8), rect.top + rect.height / 2],
        [rect.right - 10, rect.top + rect.height / 2]
      ];
      for (const [x, y] of points) {
        debug && debug(`force ${Math.round(x)},${Math.round(y)} => ${elementDebug(target)}`);
        for (const type of ["pointerover", "pointerenter", "pointermove", "pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
          const EventCtor = type.startsWith("pointer") && typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
          try {
            target.dispatchEvent(new EventCtor(type, {
              bubbles: true,
              cancelable: true,
              composed: true,
              view: window,
              clientX: x,
              clientY: y,
              pointerId: 1,
              pointerType: "mouse",
              isPrimary: true,
              button: 0,
              buttons: /down/.test(type) ? 1 : 0
            }));
          } catch (_) {}
        }
        try { if (typeof target.click === "function") target.click(); } catch (_) {}
        triggerKeyboardOpen(target, x, y);
        await sleep(520);
        debug && debug(`force result=${isOpen() ? 1 : 0}`);
        if (isOpen()) return true;
      }
    }
    return false;
  }

  function clickableAncestorAtPoint(x, y) {
    let el = document.elementFromPoint(x, y);
    for (let depth = 0; el && depth < 6; depth += 1, el = el.parentElement) {
      const cls = String(el.className || "");
      const role = el.getAttribute && String(el.getAttribute("role") || "");
      if (/^(BUTTON|A)$/i.test(el.tagName || "") || role === "button" || /select|job|position|dropdown|current|filter/.test(cls)) return el;
    }
    return document.elementFromPoint(x, y);
  }

  function triggerKeyboardOpen(el, x, y) {
    if (!el) return;
    if (!el.hasAttribute("tabindex")) {
      try { el.setAttribute("tabindex", "0"); } catch (_) {}
    }
    if (typeof el.focus === "function") {
      try { el.focus({ preventScroll: true }); } catch (_) { try { el.focus(); } catch (_) {} }
    }
    for (const type of ["mouseenter", "mouseover", "focus", "focusin"]) {
      const EventCtor = type.startsWith("mouse") ? MouseEvent : FocusEvent;
      try {
        el.dispatchEvent(new EventCtor(type, {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX: x,
          clientY: y
        }));
      } catch (_) {}
    }
    for (const key of ["Enter", " ", "ArrowDown"]) {
      for (const type of ["keydown", "keyup"]) {
        el.dispatchEvent(new KeyboardEvent(type, {
          bubbles: true,
          cancelable: true,
          key,
          code: key === " " ? "Space" : key,
          keyCode: key === "Enter" ? 13 : key === " " ? 32 : 40,
          which: key === "Enter" ? 13 : key === " " ? 32 : 40
        }));
      }
    }
  }

  function findTopJobDropdownTrigger() {
    const nav = findRecommendNavRow();
    const structural = nav ? findJobDropdownTriggerBesideNav(nav) : null;
    if (structural) return structural;
    const inRecommendFrame = location.pathname.includes("/web/frame/recommend");
    const topMin = inRecommendFrame ? 0 : 65;
    const topMax = inRecommendFrame ? 78 : 160;
    const nodes = Array.from(document.querySelectorAll("button,a,span,div,[role='button'],[class*='select'],[class*='job'],[class*='position']"))
      .filter(isVisibleLoose)
      .map((el) => ({ el, text: cleanJobText(elementLabel(el)), rect: el.getBoundingClientRect() }))
      .filter((item) => {
        if (item.rect.top < topMin || item.rect.top > topMax) return false;
        if (item.rect.left < window.innerWidth * 0.42 || item.rect.width < 280 || item.rect.width > 860) return false;
        if (item.rect.height < 28 || item.rect.height > 80) return false;
        if (!item.text || item.text.length < 8 || item.text.length > 180) return false;
        if (/推荐牛人|精选|最新|筛选|城市|请输入职位名称|调整顺序|职位管理|牛人管理|客服|权益/.test(item.text)) return false;
        return scoreTopJobTrigger(item) >= 45;
      });
    nodes.sort((a, b) => scoreTopJobTrigger(b) - scoreTopJobTrigger(a));
    return nodes[0] ? nodes[0].el : null;
  }

  function findRecommendNavRow() {
    const nodes = Array.from(document.querySelectorAll("button,a,span,div,li"))
      .filter(isVisibleLoose)
      .map((el) => ({ el, text: cleanJobText(elementLabel(el)), rect: el.getBoundingClientRect() }))
      .filter((item) => /推荐|精选|最新/.test(item.text)
        && item.text.length <= 12
        && item.rect.left < window.innerWidth * 0.5
        && item.rect.width <= 120);
    const groups = [];
    for (const item of nodes) {
      const centerY = item.rect.top + item.rect.height / 2;
      let group = groups.find((entry) => Math.abs(entry.centerY - centerY) < 12);
      if (!group) {
        group = { centerY, left: item.rect.left, right: item.rect.right, words: new Set(), count: 0 };
        groups.push(group);
      }
      group.left = Math.min(group.left, item.rect.left);
      group.right = Math.max(group.right, item.rect.right);
      group.count += 1;
      if (item.text.includes("推荐")) group.words.add("推荐");
      if (item.text.includes("精选")) group.words.add("精选");
      if (item.text.includes("最新")) group.words.add("最新");
    }
    groups.sort((a, b) => (b.words.size * 10 + b.count) - (a.words.size * 10 + a.count));
    return groups.find((group) => group.words.size >= 2) || groups[0] || null;
  }

  function findJobDropdownTriggerBesideNav(nav) {
    const nodes = Array.from(document.querySelectorAll("button,a,span,div,[role='button'],[class*='select'],[class*='job'],[class*='position']"))
      .filter(isVisibleLoose)
      .map((el) => ({ el, text: cleanJobText(elementLabel(el)), rect: el.getBoundingClientRect() }))
      .filter((item) => {
        const centerY = item.rect.top + item.rect.height / 2;
        if (Math.abs(centerY - nav.centerY) > 24) return false;
        if (item.rect.left <= nav.right + 20) return false;
        if (item.rect.width < 160 || item.rect.width > 900 || item.rect.height < 20 || item.rect.height > 90) return false;
        if (!item.text || item.text.length < 6 || item.text.length > 220) return false;
        if (/推荐|精选|最新|筛选|城市|职位管理|牛人管理|请输入职位名称|调整顺序|权益/.test(item.text)) return false;
        return hasSalaryText(item.text) || /[_｜|]\s*[一-龥]{2,8}(?:市)?/.test(item.text) || /[一-龥]{8,}/.test(item.text);
      });
    nodes.sort((a, b) => {
      const score = (item) => {
        let value = 0;
        if (hasSalaryText(item.text)) value += 50;
        if (/[_｜|]\s*[一-龥]{2,8}(?:市)?/.test(item.text)) value += 25;
        value += Math.min(30, item.rect.width / 20);
        value -= Math.abs((item.rect.top + item.rect.height / 2) - nav.centerY);
        return value;
      };
      return score(b) - score(a);
    });
    return nodes[0] ? nodes[0].el : null;
  }

  function scoreTopJobTrigger(item) {
    let score = 0;
    const text = item.text;
    const rect = item.rect;
    if (rect.top >= 76 && rect.top <= 140) score += 30;
    if (rect.left >= window.innerWidth * 0.45) score += 35;
    if (rect.width >= 420 && rect.width <= 760) score += 25;
    if (hasSalaryText(text)) score += 45;
    if (/[_｜|]\s*[一-龥]{2,8}(?:市)?(?:\s|$)/.test(text)) score += 20;
    if (/[一-龥]{6,}/.test(text)) score += 10;
    if (/[_｜|]/.test(text)) score += 10;
    return score;
  }

  function collectJobsFromOpenJobDropdown() {
    const panels = findJobDropdownPanels();
    const out = [];
    for (const panel of panels) {
      const items = collectJobDropdownItems(panel);
      out.push(...items);
      out.push(...collectJobDropdownLines(panel));
      out.push(...collectJobDropdownTextFallback(panel));
    }
    return out;
  }

  function findJobDropdownPanels() {
    const inRecommendFrame = location.pathname.includes("/web/frame/recommend");
    const topMin = inRecommendFrame ? 28 : 80;
    const topMax = inRecommendFrame ? 260 : 360;
    const nodes = Array.from(document.querySelectorAll("div,ul,section,[role='listbox'],[class*='dropdown'],[class*='select'],[class*='popover'],[class*='popper'],[class*='menu']"))
      .filter(isVisibleLoose)
      .map((el) => ({ el, text: cleanJobText(el.innerText || el.textContent || ""), rect: el.getBoundingClientRect() }))
      .filter((item) => {
        const { rect, text } = item;
        if (rect.top < topMin || rect.top > topMax || rect.left < 260 || rect.width < 220 || rect.width > 980) return false;
        if (rect.height < 50 || rect.height > 760) return false;
        if (!text || text.length < 20) return false;
        if (/请输入职位名称|调整顺序/.test(text)) return true;
        if (item.rect.top <= topMin + 40 && (text.match(salaryPattern()) || []).length >= 2) return true;
        return false;
      });
    nodes.sort((a, b) => {
      const score = (item) => {
        let value = 0;
        if (/请输入职位名称/.test(item.text)) value += 40;
        if (/调整顺序/.test(item.text)) value += 25;
        value += Math.min(50, (item.text.match(salaryPattern()) || []).length * 12);
        value -= Math.abs(item.rect.top - 180) / 20;
        return value;
      };
      return score(b) - score(a);
    });
    return nodes.slice(0, 3).map((item) => item.el);
  }

  function dropdownPanelDebug() {
    return findJobDropdownPanels().slice(0, 2).map((panel) => {
      const rect = panel.getBoundingClientRect();
      const text = cleanJobText(panel.innerText || panel.textContent || "");
      const rowCount = collectDropdownRows(panel).length;
      const splitCount = splitJobDropdownText(text).filter(isJobDropdownItemText).length;
      return `panel rect=${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)}x${Math.round(rect.height)} rows=${rowCount} split=${splitCount} text=${text.slice(0, 160)}`;
    });
  }

  function collectPanelJobsForReturn() {
    const out = [];
    const seen = new Set();
    for (const panel of findJobDropdownPanels()) {
      const text = cleanJobText(panel.innerText || panel.textContent || "");
      for (const line of splitJobDropdownText(text)) {
        const itemText = cleanJobText(line);
        if (!isJobDropdownItemText(itemText)) continue;
        const key = itemText.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        const parsed = parseJobDropdownText(itemText);
        out.push({
          id: `panel|${itemText}`,
          jobId: "",
          city: parsed.city,
          title: parsed.title,
          label: itemText.slice(0, 110),
          source: "dropdown_text"
        });
      }
    }
    return out.slice(0, 120);
  }

  function collectJobDropdownItems(panel) {
    const selectors = "li,div,p,span,a,[role='option'],[class*='item'],[class*='option']";
    const nodes = Array.from(panel.querySelectorAll(selectors));
    const out = [];
    const seen = new Set();
    const rows = collectDropdownRows(panel);
    if (rows.length) {
      for (const row of rows) {
        const key = row.text.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        const parsed = parseJobDropdownText(row.text);
        out.push(makeJob({
          jobId: row.jobId,
          city: parsed.city,
          title: parsed.title,
          label: row.text.slice(0, 110),
          source: "dropdown"
        }));
      }
      return out;
    }
    for (const el of nodes) {
      if (!isVisibleLoose(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 180 || rect.height < 18 || rect.height > 78) continue;
      const text = cleanJobText(el.innerText || el.textContent || el.getAttribute("title") || el.getAttribute("aria-label") || "");
      if (!isJobDropdownItemText(text)) continue;
      const key = text.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const href = el.href || el.getAttribute("href") || "";
      const jobId = sanitizeJobId(extractJobIdFromElement(el) || extractJobIdFromUrl(href));
      for (const part of splitJobDropdownText(text)) {
        if (!isJobDropdownItemText(part)) continue;
        const parsed = parseJobDropdownText(part);
        out.push(makeJob({
          jobId,
          city: parsed.city,
          title: parsed.title,
          label: part.slice(0, 110),
          source: "dropdown"
        }));
      }
    }
    return out;
  }

  function collectDropdownRows(panel) {
    const panelRect = panel.getBoundingClientRect();
    const nodes = Array.from(panel.querySelectorAll("li,a,[role='option'],[class*='item'],[class*='option'],div"))
      .filter(isVisibleLoose)
      .map((el) => {
        const rect = el.getBoundingClientRect();
        const text = cleanJobText(el.innerText || el.textContent || el.getAttribute("title") || el.getAttribute("aria-label") || "");
        const href = el.href || el.getAttribute("href") || "";
        return { el, rect, text, href };
      })
      .filter((item) => {
        if (item.rect.width < Math.min(220, panelRect.width * 0.45)) return false;
        if (item.rect.height < 22 || item.rect.height > 96) return false;
        if (item.rect.top < panelRect.top - 2 || item.rect.bottom > panelRect.bottom + 2) return false;
        return isJobDropdownItemText(item.text);
      });
    nodes.sort((a, b) => {
      if (Math.abs(a.rect.top - b.rect.top) > 4) return a.rect.top - b.rect.top;
      return b.text.length - a.text.length;
    });
    const rows = [];
    for (const item of nodes) {
      const existing = rows.find((row) => Math.abs(row.rect.top - item.rect.top) < 10);
      if (existing) {
        if (item.text.length > existing.text.length) {
          existing.el = item.el;
          existing.rect = item.rect;
          existing.text = item.text;
          existing.href = item.href;
        }
        continue;
      }
      rows.push({
        el: item.el,
        rect: item.rect,
        text: item.text,
        href: item.href,
        jobId: sanitizeJobId(extractJobIdFromUrl(item.href))
      });
    }
    return rows;
  }

  function collectJobDropdownLines(panel) {
    const raw = String(panel.innerText || panel.textContent || "");
    const lines = splitJobDropdownText(raw)
      .map((line) => cleanJobText(line))
      .filter(Boolean);
    const out = [];
    const seen = new Set();
    for (const line of lines) {
      if (!isJobDropdownItemText(line)) continue;
      const key = line.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const parsed = parseJobDropdownText(line);
      out.push(makeJob({
        jobId: "",
        city: parsed.city,
        title: parsed.title,
        label: line.slice(0, 110),
        source: "dropdown"
      }));
    }
    return out;
  }

  function collectJobDropdownTextFallback(panel) {
    const text = cleanJobText(panel.innerText || panel.textContent || "");
    const out = [];
    const seen = new Set();
    for (const line of splitJobDropdownText(text)) {
      const itemText = cleanJobText(line);
      if (!isJobDropdownItemText(itemText)) continue;
      const key = itemText.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const parsed = parseJobDropdownText(itemText);
      out.push(makeJob({
        jobId: "",
        city: parsed.city,
        title: parsed.title,
        label: itemText.slice(0, 110),
        source: "dropdown_text"
      }));
    }
    return out;
  }

  function isJobDropdownItemText(text) {
    const t = cleanJobText(text);
    if (!t || t.length < 8 || t.length > 220) return false;
    if (/请输入职位名称|调整顺序|推荐牛人|职位管理|牛人管理|筛选|搜索|权益/.test(t)) return false;
    if (!hasSalaryText(t)) return false;
    if ((t.match(salaryPattern()) || []).length > 1) return false;
    if (/岁|本科|硕士|博士|工作经历|教育经历|优势|刚刚活跃|在线|离职|到岗/.test(t)) return false;
    return true;
  }

  function hasSalaryText(text) {
    return salaryPattern().test(String(text || ""));
  }

  function salaryPattern() {
    return /(?:\d{2,6}(?:-\d{2,6})?元\/(?:月|天|时|小时)|(?:^|[\s_｜|])\d+(?:\.\d+)?[Kk](?:-\d+(?:\.\d+)?[Kk]?)?(?:\/(?:月|天|时|小时))?(?=\s|$)|面议)/g;
  }

  function splitJobDropdownText(raw) {
    const text = cleanJobText(String(raw || "").replace(/\r/g, "\n"));
    const salaryMatches = Array.from(text.matchAll(salaryPattern()));
    const bySalary = [];
    let start = 0;
    for (const match of salaryMatches) {
      const end = match.index + match[0].length;
      const chunk = cleanJobText(text.slice(start, end)
        .replace(/^(请输入职位名称|调整顺序)\s*/g, "")
        .replace(/^[-_｜|·\s]+/g, ""));
      if (chunk) bySalary.push(chunk);
      start = end;
    }
    if (bySalary.length) return bySalary;
    const matches = Array.from(text.matchAll(/(?:^|\s)((?:兼职|全职|实习)[\s\S]*?)(?=\s(?:兼职|全职|实习)(?:·|[:：]|【|[一-龥A-Za-z])|\s调整顺序|$)/g))
      .map((match) => cleanJobText(match[1]))
      .filter(Boolean);
    if (matches.length) return matches;
    return String(raw || "")
      .replace(/\r/g, "\n")
      .replace(/调整顺序/g, "\n调整顺序\n")
      .split(/\n+/)
      .map((line) => cleanJobText(line))
      .filter(Boolean);
  }

  function parseJobDropdownText(text) {
    let t = cleanJobText(text);
    const beforeSalary = cleanJobText(t.replace(salaryTailPattern(), ""));
    const city = cleanCityText(
      (beforeSalary.match(/[_｜|]\s*([一-龥]{2,8})(?:市)?$/) || ["", ""])[1]
      || (beforeSalary.match(/\s([一-龥]{2,8})(?:市)?$/) || ["", ""])[1]
      || extractCityFromText(t)
    );
    let title = beforeSalary || t;
    if (city) {
      title = title.replace(new RegExp(`[_｜|\\s]*${city}(?:市)?$`), "");
    }
    return { city, title: cleanJobText(title) };
  }

  function salaryTailPattern() {
    return /(?:\d{2,6}(?:-\d{2,6})?元\/(?:月|天|时|小时)|(?:^|[\s_｜|])\d+(?:\.\d+)?[Kk](?:-\d+(?:\.\d+)?[Kk]?)?(?:\/(?:月|天|时|小时))?(?=\s|$)|面议).*$/;
  }

  function currentJobFromTopDropdown() {
    const trigger = findTopJobDropdownTrigger();
    if (!trigger) return null;
    const text = cleanJobText(elementLabel(trigger));
    if (!text) return null;
    const parsed = parseJobDropdownText(text);
    return makeJob({ city: parsed.city, title: parsed.title, label: text.slice(0, 110), source: "current" });
  }

  function parseJobsFromAny(data) {
    const out = [];
    const seen = new Set();
    walk(data, (item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return;
      const title = pick(item, ["positionName", "jobName", "jobTitle", "title", "name", "position"]);
      const city = pick(item, ["cityName", "areaName", "city", "locationName", "areaDistrict", "districtName", "region"]);
      const jobId = sanitizeJobId(pick(item, ["encryptJobId", "encryptId", "encrypt_job_id", "encryptIdStr"]))
        || sanitizeJobId(pick(item, ["jobId", "jobid", "positionId", "id"]));
      if (!jobId && !title) return;
      const cleanTitle = cleanJobText(title);
      const cleanCity = cleanCityText(city) || extractCityFromText(`${city} ${title}`);
      if (!cleanTitle && !cleanCity) return;
      const key = `${jobId || ""}|${cleanCity}|${cleanTitle}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(makeJob({ jobId, city: cleanCity, title: cleanTitle, source: "api" }));
    });
    return out;
  }

  function walk(value, visit, depth = 0) {
    if (depth > 6 || value == null) return;
    if (Array.isArray(value)) {
      value.slice(0, 300).forEach((item) => walk(item, visit, depth + 1));
      return;
    }
    if (typeof value !== "object") return;
    visit(value);
    Object.keys(value).slice(0, 80).forEach((key) => walk(value[key], visit, depth + 1));
  }

  function collectJobsFromDom() {
    const out = [];
    const selectors = [
      "a[href*='jobid=']",
      "a[href*='jobId=']",
      "[data-jobid]",
      "[data-job-id]",
      "[data-job]",
      "[class*='job']",
      "[class*='position']",
      "[class*='select'] li",
      "[class*='dropdown'] li",
      "[role='option']",
      "li",
      "button",
      "a"
    ];
    const nodes = Array.from(new Set(selectors.flatMap((selector) => Array.from(document.querySelectorAll(selector)))));
    for (const el of nodes) {
      if (!isVisibleLoose(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 32 || rect.height < 14) continue;
      if (rect.top > Math.max(window.innerHeight + 260, 1100) || rect.bottom < -80) continue;
      const text = cleanJobText(el.innerText || el.textContent || "");
      const meta = `${text} ${String(el.getAttribute("title") || "")} ${String(el.getAttribute("aria-label") || "")} ${String(el.className || "")}`;
      if (!looksLikeJobText(meta)) continue;
      if (/推荐牛人|职位管理|牛人管理|沟通|互动|搜索|筛选|登录|客服|权益|全部职位|发布职位|刷新/.test(text) && text.length < 18) continue;
      const href = el.href || el.getAttribute("href") || "";
      const jobId = sanitizeJobId(extractJobIdFromElement(el) || extractJobIdFromUrl(href));
      const city = cleanCityText(extractCityFromText(text));
      const title = extractTitleFromJobText(text, city);
      if (!jobId && !city && !title) continue;
      out.push(makeJob({ jobId, city, title, label: text.slice(0, 80), source: "dom" }));
    }
    return out;
  }

  function currentJobFromUrlAndText() {
    const jobId = sanitizeJobId(extractJobIdFromUrl(location.href));
    const text = cleanJobText(document.body ? document.body.innerText || "" : "");
    const lines = text.split(/\s+/).filter(Boolean).slice(0, 80);
    const joined = lines.join(" ");
    const city = extractCityFromText(joined);
    let title = "";
    for (const line of lines) {
      if (/兼职|全职|教师|老师|助教|英语|绘本|课程|客服|销售|运营|岗位|职位/.test(line) && !/职位管理|推荐牛人|牛人管理|招聘规范|账号权益/.test(line)) {
        title = extractTitleFromJobText(line, city);
        if (title) break;
      }
    }
    if (!jobId && !city && !title) return null;
    return makeJob({ jobId, city: cleanCityText(city), title, source: "current" });
  }

  function makeJob(job) {
    const city = cleanCityText(job.city || "");
    const title = cleanJobText(job.title || "");
    const jobId = String(job.jobId || "").trim();
    const label = cleanJobText(job.label || [city, title].filter(Boolean).join(" | ") || jobId);
    return {
      id: jobId || `${city}|${title}|${label}`,
      jobId,
      city,
      title,
      label,
      source: job.source || ""
    };
  }

  function dedupeJobChoices(items) {
    const out = [];
    const seen = new Set();
    for (const raw of items || []) {
      if (!raw) continue;
      const job = makeJob(raw);
      if (!job.jobId && !job.city && !job.title && !job.label) continue;
      const key = (job.jobId && raw.source !== "dropdown" && raw.source !== "dropdown_text" ? `id:${job.jobId}` : `txt:${job.label || `${job.city}|${job.title}`}`).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(job);
    }
    return out.sort((a, b) => `${a.city}${a.title}${a.label}`.localeCompare(`${b.city}${b.title}${b.label}`, "zh-Hans-CN"));
  }

  function pick(item, keys) {
    for (const key of keys) {
      const value = item && item[key];
      if (value != null && String(value).trim()) return String(value).trim();
    }
    return "";
  }

  function extractJobIdFromElement(el) {
    const attrs = ["data-jobid", "data-job-id", "data-job", "data-id", "jobid", "jobId"];
    for (const attr of attrs) {
      const value = el.getAttribute && el.getAttribute(attr);
      if (value && sanitizeJobId(value)) return sanitizeJobId(value);
    }
    return "";
  }

  function extractJobIdFromUrl(url) {
    try {
      const params = new URL(url, location.origin).searchParams;
      return sanitizeJobId(params.get("jobid") || params.get("jobId") || "");
    } catch (_) {
      const match = String(url || "").match(/[?&](?:jobid|jobId)=([^&#]+)/);
      return match ? sanitizeJobId(decodeURIComponent(match[1])) : "";
    }
  }

  function looksLikeJobText(text) {
    const t = cleanJobText(text);
    if (!t || t.length > 220) return false;
    return /兼职|全职|实习|社招|校招|教师|老师|助教|英语|绘本|课程|客服|销售|运营|岗位|职位|发布|招聘|在招|城市|地区|[一-龥]{2,}(?:市|区|县)/.test(t);
  }

  function extractCityFromText(text) {
    const t = cleanJobText(text);
    const direct = t.match(/(?:^|\s|[|·_\-（(])([一-龥]{2,8})(?:市|区|县)?(?:\s|[|·_\-）)]|$)/);
    if (direct && !/职位|岗位|招聘|推荐|牛人|管理|客服|权益|工具|英语|教师|老师|助教|课程|兼职|全职/.test(direct[1])) return direct[1];
    const labeled = t.match(/(?:城市|地区|工作地|工作城市)[:：\s]*([一-龥]{2,8})/);
    return labeled ? labeled[1] : "";
  }

  function extractTitleFromJobText(text, city) {
    let t = cleanJobText(text);
    if (city) t = t.replace(new RegExp(city, "g"), " ");
    t = t.replace(/\b\d+(?:-\d+)?[Kk]\b|\d+-\d+元\/月|面议|刚刚活跃|今日活跃|最近活跃|在招|招聘中|已发布|发布中/g, " ");
    t = t.replace(/城市|地区|工作地|工作城市|职位|岗位|推荐牛人|牛人/g, " ");
    t = cleanJobText(t);
    const parts = t.split(/\s+|[|]/).filter((part) => part && !/^\d+$/.test(part));
    const hit = parts.find((part) => /兼职|全职|教师|老师|助教|英语|绘本|课程|客服|销售|运营/.test(part));
    return cleanJobText(hit || parts[0] || "");
  }

  function cleanCityText(value) {
    return cleanJobText(value).replace(/市$|区$|县$/g, "");
  }

  function cleanJobText(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function sanitizeJobId(value) {
    const text = String(value || "").trim();
    if (!/^[A-Za-z0-9_-]{8,}$/.test(text)) return "";
    if (!/[A-Za-z]/.test(text)) return "";
    return text;
  }

  function isVisibleLoose(el) {
    if (!el) return false;
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== "none"
      && style.visibility !== "hidden"
      && rect.width > 0
      && rect.height > 0;
  }

  function elementLabel(el) {
    if (!el) return "";
    return [
      el.innerText || el.textContent || "",
      el.getAttribute("title") || "",
      el.getAttribute("aria-label") || ""
    ].join(" ").replace(/\s+/g, " ").trim();
  }

  function clickElement(el) {
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const x = rect.left + Math.min(Math.max(rect.width / 2, 4), Math.max(4, rect.width - 4));
    const y = rect.top + Math.min(Math.max(rect.height / 2, 4), Math.max(4, rect.height - 4));
    clickElementAt(el, x, y);
  }

  function clickElementAt(el, x, y) {
    if (!el) return;
    if (typeof el.focus === "function") {
      try { el.focus({ preventScroll: true }); } catch (_) { try { el.focus(); } catch (_) {} }
    }
    const pointerTypes = ["pointerover", "pointerenter", "pointermove", "pointerdown", "pointerup"];
    for (const type of pointerTypes) {
      const EventCtor = typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
      el.dispatchEvent(new EventCtor(type, {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: x,
        clientY: y,
        pointerId: 1,
        pointerType: "mouse",
        isPrimary: true,
        button: 0,
        buttons: type === "pointerdown" ? 1 : 0
      }));
    }
    for (const type of ["mouseover", "mousemove", "mousedown", "mouseup", "click"]) {
      el.dispatchEvent(new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: x,
        clientY: y,
        button: 0,
        buttons: type === "mousedown" ? 1 : 0
      }));
    }
    if (typeof el.click === "function") el.click();
  }
}

async function selectRecommendJobInPage(targetJob) {
  const job = normalizeJob(targetJob);
  if (!job) return { ok: true, clicked: false, reason: "未选择目标岗位" };
  const current = currentRecommendJobId();
  if (job.jobId && current && current === job.jobId) {
    return { ok: true, clicked: false, reason: "目标岗位已选中", currentJobId: current };
  }

  const currentTopJob = currentJobFromTopDropdown();
  if (!job.jobId && currentTopJob && scoreCandidate({ text: currentTopJob.label || `${currentTopJob.city || ""} ${currentTopJob.title || ""}` }, job) >= 70) {
    return {
      ok: true,
      clicked: false,
      selected: true,
      reason: "target job already selected by top label",
      currentJobId: current,
      targetText: currentTopJob.label || ""
    };
  }

  await tryOpenJobDropdown();
  await sleep(650);
  resetJobDropdownPanelsToTop();
  await sleep(260);
  const found = await findTargetJobCandidateInDropdown(job);
  const candidates = found.candidates || [];
  const target = found.target;

  if (!target || !target.el) {
    return {
      ok: false,
      clicked: false,
      reason: `未找到目标岗位入口: ${job.label || `${job.city} ${job.title}` || job.jobId}; best=${found.bestScore || 0}; bestText=${found.bestText || ""}; candidates=${candidates.length}; rounds=${found.scrollRounds || 0}`,
      currentJobId: current,
      candidateCount: candidates.length,
      scrollRounds: found.scrollRounds || 0,
      bestScore: found.bestScore || 0,
      bestText: found.bestText || ""
    };
  }

  target.el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  await sleep(120);
  clickElement(target.el);
  await sleep(1200);
  return {
    ok: true,
    clicked: true,
    reason: `已点击岗位 ${target.text.slice(0, 80)}`,
    currentJobId: current,
    targetJobId: job.jobId || "",
    targetText: target.text.slice(0, 120)
  };

  async function findTargetJobCandidateInDropdown(targetJob) {
    let best = null;
    let bestScore = 0;
    let lastRound = 0;
    let allCandidates = [];
    const globalSeen = new Set();
    for (let pass = 0; pass < 2; pass += 1) {
      if (pass > 0) {
        resetJobDropdownPanelsToTop();
        await sleep(280);
      }
      const seen = new Set();
      for (let round = 0; round < 10; round += 1) {
        lastRound = Math.max(lastRound, round + pass * 10);
        const currentCandidates = collectClickableJobCandidates();
        for (const item of currentCandidates) {
          const key = cleanText(`${item.text}|${item.href || ""}|${item.jobId || ""}`);
          if (seen.has(key)) continue;
          seen.add(key);
          if (!globalSeen.has(key)) {
            globalSeen.add(key);
            allCandidates.push(item);
          }
          const score = scoreCandidate(item, targetJob);
          if (score > bestScore) {
            bestScore = score;
            best = item;
          }
          if (isExactTargetCandidate(item, targetJob, score)) {
            return { target: item, candidates: allCandidates, scrollRounds: round + pass * 10, bestScore: score };
          }
        }

        const scrolled = scrollJobDropdownPanels(round);
        if (!scrolled) break;
        await sleep(320);
      }
      if (bestScore >= 62) break;
    }
    return {
      target: bestScore >= 62 ? best : null,
      candidates: allCandidates,
      scrollRounds: lastRound,
      bestScore,
      bestText: best && best.text ? best.text.slice(0, 120) : ""
    };
  }

  function isExactTargetCandidate(item, targetJob, score) {
    if (targetJob.jobId) {
      return (item.jobId && item.jobId === targetJob.jobId)
        || (item.href && item.href.includes(encodeURIComponent(targetJob.jobId)));
    }
    const text = cleanText(`${item.text || ""} ${item.href || ""}`);
    const parsed = parseJobDropdownText(item.text || "");
    const cityOk = !targetJob.city || text.includes(targetJob.city) || parsed.city === targetJob.city;
    const titleOk = !targetJob.title || fuzzyJobTextMatch(text, targetJob.title) || fuzzyJobTextMatch(parsed.title, targetJob.title);
    const labelOk = !targetJob.label || fuzzyJobTextMatch(text, targetJob.label);
    return score >= 62 && cityOk && (titleOk || labelOk || score >= 85);
  }

  function scrollJobDropdownPanels(round) {
    const panels = findJobDropdownPanels();
    const targets = collectJobDropdownScrollTargets(panels);
    let moved = false;
    let wheelSent = false;
    for (const panel of targets) {
      const before = panel.scrollTop || 0;
      const max = Math.max(0, (panel.scrollHeight || 0) - (panel.clientHeight || 0));
      const rect = panel.getBoundingClientRect();
      const wheelX = Math.round(rect.left + Math.min(Math.max(rect.width * 0.5, 20), Math.max(20, rect.width - 20)));
      const wheelY = Math.round(rect.top + Math.min(Math.max(rect.height * 0.5, 20), Math.max(20, rect.height - 20)));
      if (max > before + 4) {
        panel.scrollTop = Math.min(max, before + Math.max(180, Math.floor((panel.clientHeight || 280) * 0.82)));
        panel.dispatchEvent(new Event("scroll", { bubbles: true }));
        moved = moved || panel.scrollTop !== before;
      }
      if (round < 8) {
        panel.dispatchEvent(new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          clientX: wheelX,
          clientY: wheelY,
          deltaY: 420,
          deltaMode: 0
        }));
        wheelSent = true;
      }
    }
    return moved || (wheelSent && round < 8);
  }

  function resetJobDropdownPanelsToTop() {
    const panels = findJobDropdownPanels();
    const targets = collectJobDropdownScrollTargets(panels);
    for (const panel of targets) {
      try {
        if (panel.scrollTop !== 0) {
          panel.scrollTop = 0;
          panel.dispatchEvent(new Event("scroll", { bubbles: true }));
        }
        const rect = panel.getBoundingClientRect();
        panel.dispatchEvent(new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          clientX: Math.round(rect.left + Math.max(20, rect.width * 0.5)),
          clientY: Math.round(rect.top + Math.max(20, rect.height * 0.5)),
          deltaY: -900,
          deltaMode: 0
        }));
      } catch (_) {}
    }
  }

  function collectJobDropdownScrollTargets(panels) {
    const out = [];
    const seen = new Set();
    for (const panel of panels) {
      const nodes = [
        panel,
        ...Array.from(panel.querySelectorAll("div,ul,section,[class*='scroll'],[class*='list'],[class*='menu']"))
      ];
      for (const node of nodes) {
        if (!node || seen.has(node) || !isVisibleLoose(node)) continue;
        seen.add(node);
        const style = getComputedStyle(node);
        const overflow = `${style.overflowY || ""} ${style.overflow || ""}`;
        const max = (node.scrollHeight || 0) - (node.clientHeight || 0);
        if (max > 4 || /auto|scroll|overlay/.test(overflow)) out.push(node);
      }
      if (!out.includes(panel)) out.push(panel);
    }
    return out;
  }

  function currentJobFromTopDropdown() {
    const trigger = findTopJobDropdownTrigger();
    if (!trigger) return null;
    const text = cleanText(elementLabel(trigger));
    if (!text) return null;
    const parsed = parseJobDropdownText(text);
    return {
      city: parsed.city,
      title: parsed.title,
      label: text
    };
  }

  function collectClickableJobCandidates() {
    const panels = findJobDropdownPanels();
    const rowCandidates = panels.flatMap((panel) => collectDropdownRows(panel))
      .map((row) => ({
        el: row.el,
        text: row.text,
        href: row.href,
        jobId: row.jobId,
        rect: row.rect
      }));
    if (rowCandidates.length) return rowCandidates;
    const nodes = Array.from(new Set(panels.flatMap((panel) => (
      Array.from(panel.querySelectorAll("li,div,p,span,a,[role='option'],[class*='item'],[class*='option']"))
    ))));
    const out = [];
    for (const el of nodes) {
      if (!isVisibleLoose(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 180 || rect.height < 18 || rect.height > 78) continue;
      const text = cleanText(el.innerText || el.textContent || el.getAttribute("title") || el.getAttribute("aria-label") || "");
      const href = el.href || el.getAttribute("href") || "";
      const meta = cleanText(`${text} ${href} ${String(el.className || "")}`);
      const jobId = sanitizeJobId(extractJobIdFromElement(el) || extractJobIdFromUrl(href));
      if (!isJobDropdownItemText(meta)) continue;
      for (const part of splitJobDropdownText(text)) {
        if (!isJobDropdownItemText(part)) continue;
        out.push({ el, text: part, href, jobId, rect });
      }
    }
    out.push(...collectPanelTextLineCandidates(panels));
    return out;
  }

  function collectDropdownRows(panel) {
    const panelRect = panel.getBoundingClientRect();
    const nodes = Array.from(panel.querySelectorAll("li,a,[role='option'],[class*='item'],[class*='option'],div"))
      .filter(isVisibleLoose)
      .map((el) => {
        const rect = el.getBoundingClientRect();
        const text = cleanText(el.innerText || el.textContent || el.getAttribute("title") || el.getAttribute("aria-label") || "");
        const href = el.href || el.getAttribute("href") || "";
        return { el, rect, text, href };
      })
      .filter((item) => {
        if (item.rect.width < Math.min(220, panelRect.width * 0.45)) return false;
        if (item.rect.height < 22 || item.rect.height > 96) return false;
        if (item.rect.top < panelRect.top - 2 || item.rect.bottom > panelRect.bottom + 2) return false;
        return isJobDropdownItemText(item.text);
      });
    nodes.sort((a, b) => {
      if (Math.abs(a.rect.top - b.rect.top) > 4) return a.rect.top - b.rect.top;
      return b.text.length - a.text.length;
    });
    const rows = [];
    for (const item of nodes) {
      const existing = rows.find((row) => Math.abs(row.rect.top - item.rect.top) < 10);
      if (existing) {
        if (item.text.length > existing.text.length) {
          existing.el = item.el;
          existing.rect = item.rect;
          existing.text = item.text;
          existing.href = item.href;
        }
        continue;
      }
      rows.push({
        el: item.el,
        rect: item.rect,
        text: item.text,
        href: item.href,
        jobId: sanitizeJobId(extractJobIdFromUrl(item.href))
      });
    }
    return rows;
  }

  function collectPanelTextLineCandidates(panels) {
    const out = [];
    const seen = new Set();
    for (const panel of panels) {
      const lines = splitJobDropdownText(panel.innerText || panel.textContent || "")
        .map((line) => cleanText(line))
        .filter(Boolean);
      for (const line of lines) {
        if (!isJobDropdownItemText(line)) continue;
        const key = line.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        const el = findClickableNodeForText(panel, line) || panel;
        out.push({
          el,
          text: line,
          href: "",
          jobId: "",
          rect: el.getBoundingClientRect()
        });
      }
    }
    return out;
  }

  function findClickableNodeForText(panel, text) {
    const nodes = Array.from(panel.querySelectorAll("li,div,p,span,a,[role='option'],[class*='item'],[class*='option']"))
      .filter(isVisibleLoose)
      .filter((el) => cleanText(el.innerText || el.textContent || "").includes(text));
    nodes.sort((a, b) => {
      const ar = a.getBoundingClientRect();
      const br = b.getBoundingClientRect();
      const as = Math.abs((cleanText(a.innerText || a.textContent || "").length || 0) - text.length) + ar.height / 10;
      const bs = Math.abs((cleanText(b.innerText || b.textContent || "").length || 0) - text.length) + br.height / 10;
      return as - bs;
    });
    return nodes[0] || null;
  }

  async function tryOpenJobDropdown() {
    if (findJobDropdownPanels().length) return true;
    const trigger = findTopJobDropdownTrigger();
    if (trigger) {
      await clickDropdownTriggerElement(trigger, null, () => findJobDropdownPanels().length > 0);
      if (findJobDropdownPanels().length) return true;
      await forceOpenVueJobDropdown(trigger, null, () => findJobDropdownPanels().length > 0);
      if (findJobDropdownPanels().length) return true;
    }
    return clickTopJobDropdownFallback();
  }

  async function clickTopJobDropdownFallback() {
    const nav = findRecommendNavRow();
    const y = nav ? Math.round(nav.centerY) : (location.pathname.includes("/web/frame/recommend") ? 42 : 108);
    const basePoints = [0.52, 0.58, 0.64, 0.70, 0.76, 0.82].map((ratio) => Math.round(window.innerWidth * ratio));
    const navPoints = nav ? [nav.right + 180, nav.right + 260, nav.right + 360, nav.right + 480].map((x) => Math.round(x)) : [];
    const points = Array.from(new Set([...basePoints, ...navPoints]
      .filter((x) => x > 0 && x < window.innerWidth - 12)));
    for (const x of points) {
      const el = clickableAncestorAtPoint(x, y);
      if (!el) continue;
      clickElement(el);
      await sleep(220);
      if (findJobDropdownPanels().length > 0) return true;
    }
    return false;
  }

  function clickableAncestorAtPoint(x, y) {
    let el = document.elementFromPoint(x, y);
    for (let depth = 0; el && depth < 6; depth += 1, el = el.parentElement) {
      const cls = String(el.className || "");
      const role = el.getAttribute && String(el.getAttribute("role") || "");
      if (/^(BUTTON|A)$/i.test(el.tagName || "") || role === "button" || /select|job|position|dropdown|current|filter/.test(cls)) return el;
    }
    return document.elementFromPoint(x, y);
  }

  function triggerKeyboardOpen(el, x, y) {
    if (!el) return;
    if (!el.hasAttribute("tabindex")) {
      try { el.setAttribute("tabindex", "0"); } catch (_) {}
    }
    if (typeof el.focus === "function") {
      try { el.focus({ preventScroll: true }); } catch (_) { try { el.focus(); } catch (_) {} }
    }
    for (const type of ["mouseenter", "mouseover", "focus", "focusin"]) {
      const EventCtor = type.startsWith("mouse") ? MouseEvent : FocusEvent;
      try {
        el.dispatchEvent(new EventCtor(type, {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX: x,
          clientY: y
        }));
      } catch (_) {}
    }
    for (const key of ["Enter", " ", "ArrowDown"]) {
      for (const type of ["keydown", "keyup"]) {
        el.dispatchEvent(new KeyboardEvent(type, {
          bubbles: true,
          cancelable: true,
          key,
          code: key === " " ? "Space" : key,
          keyCode: key === "Enter" ? 13 : key === " " ? 32 : 40,
          which: key === "Enter" ? 13 : key === " " ? 32 : 40
        }));
      }
    }
  }

  async function clickDropdownTriggerElement(el, debug, isOpen) {
    const rect = el.getBoundingClientRect();
    const points = [
      [rect.left + rect.width * 0.18, rect.top + rect.height / 2],
      [rect.left + rect.width * 0.50, rect.top + rect.height / 2],
      [rect.left + rect.width * 0.84, rect.top + rect.height / 2],
      [rect.right - 14, rect.top + rect.height / 2]
    ];
    for (const [x, y] of points) {
      const rawTarget = document.elementFromPoint(Math.round(x), Math.round(y));
      const target = clickableAncestorAtPoint(Math.round(x), Math.round(y)) || rawTarget || el;
      debug && debug(`trigger-point ${Math.round(x)},${Math.round(y)} => ${elementDebug(target)}`);
      clickElementAt(rawTarget || target, x, y);
      if (target && target !== rawTarget) clickElementAt(target, x, y);
      if (el && el !== target) clickElementAt(el, x, y);
      clickElementAt(el, x, y);
      triggerKeyboardOpen(el, x, y);
      await sleep(420);
      debug && debug(`trigger-point ${Math.round(x)},${Math.round(y)} result=${isOpen() ? 1 : 0}`);
      if (isOpen()) return true;
    }
    return false;
  }

  async function forceOpenVueJobDropdown(trigger, debug, isOpen) {
    const root = trigger && trigger.closest
      ? (trigger.closest(".job-selecter-wrap,.ui-dropmenu,[class*='job-selecter'],[class*='dropmenu']") || trigger)
      : trigger;
    const label = root && root.querySelector
      ? (root.querySelector(".ui-dropmenu-label,[class*='label']") || root)
      : root;
    const arrow = root && root.querySelector
      ? (root.querySelector(".ui-dropmenu-drop-arrow,[class*='arrow'],svg,i") || null)
      : null;
    const targets = [label, root, arrow, trigger].filter(Boolean);
    for (const target of targets) {
      const rect = target.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      const points = [
        [rect.left + Math.min(rect.width * 0.5, rect.width - 8), rect.top + rect.height / 2],
        [rect.right - 10, rect.top + rect.height / 2]
      ];
      for (const [x, y] of points) {
        debug && debug(`force ${Math.round(x)},${Math.round(y)} => ${elementDebug(target)}`);
        for (const type of ["pointerover", "pointerenter", "pointermove", "pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
          const EventCtor = type.startsWith("pointer") && typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
          try {
            target.dispatchEvent(new EventCtor(type, {
              bubbles: true,
              cancelable: true,
              composed: true,
              view: window,
              clientX: x,
              clientY: y,
              pointerId: 1,
              pointerType: "mouse",
              isPrimary: true,
              button: 0,
              buttons: /down/.test(type) ? 1 : 0
            }));
          } catch (_) {}
        }
        try { if (typeof target.click === "function") target.click(); } catch (_) {}
        triggerKeyboardOpen(target, x, y);
        await sleep(520);
        debug && debug(`force result=${isOpen() ? 1 : 0}`);
        if (isOpen()) return true;
      }
    }
    return false;
  }

  function findTopJobDropdownTrigger() {
    const nav = findRecommendNavRow();
    const structural = nav ? findJobDropdownTriggerBesideNav(nav) : null;
    if (structural) return structural;
    const inRecommendFrame = location.pathname.includes("/web/frame/recommend");
    const topMin = inRecommendFrame ? 0 : 65;
    const topMax = inRecommendFrame ? 78 : 160;
    const nodes = Array.from(document.querySelectorAll("button,a,span,div,[role='button'],[class*='select'],[class*='job'],[class*='position']"))
      .filter(isVisibleLoose)
      .map((el) => ({ el, text: cleanText(elementLabel(el)), rect: el.getBoundingClientRect() }))
      .filter((item) => {
        if (item.rect.top < topMin || item.rect.top > topMax) return false;
        if (item.rect.left < window.innerWidth * 0.42 || item.rect.width < 280 || item.rect.width > 860) return false;
        if (item.rect.height < 28 || item.rect.height > 80) return false;
        if (!item.text || item.text.length < 8 || item.text.length > 180) return false;
        if (/推荐牛人|精选|最新|筛选|城市|请输入职位名称|调整顺序|职位管理|牛人管理|客服|权益/.test(item.text)) return false;
        return scoreTopJobTrigger(item) >= 45;
      });
    nodes.sort((a, b) => scoreTopJobTrigger(b) - scoreTopJobTrigger(a));
    return nodes[0] ? nodes[0].el : null;
  }

  function findRecommendNavRow() {
    const nodes = Array.from(document.querySelectorAll("button,a,span,div,li"))
      .filter(isVisibleLoose)
      .map((el) => ({ el, text: cleanText(elementLabel(el)), rect: el.getBoundingClientRect() }))
      .filter((item) => /推荐|精选|最新/.test(item.text)
        && item.text.length <= 12
        && item.rect.left < window.innerWidth * 0.5
        && item.rect.width <= 120);
    const groups = [];
    for (const item of nodes) {
      const centerY = item.rect.top + item.rect.height / 2;
      let group = groups.find((entry) => Math.abs(entry.centerY - centerY) < 12);
      if (!group) {
        group = { centerY, left: item.rect.left, right: item.rect.right, words: new Set(), count: 0 };
        groups.push(group);
      }
      group.left = Math.min(group.left, item.rect.left);
      group.right = Math.max(group.right, item.rect.right);
      group.count += 1;
      if (item.text.includes("推荐")) group.words.add("推荐");
      if (item.text.includes("精选")) group.words.add("精选");
      if (item.text.includes("最新")) group.words.add("最新");
    }
    groups.sort((a, b) => (b.words.size * 10 + b.count) - (a.words.size * 10 + a.count));
    return groups.find((group) => group.words.size >= 2) || groups[0] || null;
  }

  function findJobDropdownTriggerBesideNav(nav) {
    const nodes = Array.from(document.querySelectorAll("button,a,span,div,[role='button'],[class*='select'],[class*='job'],[class*='position']"))
      .filter(isVisibleLoose)
      .map((el) => ({ el, text: cleanText(elementLabel(el)), rect: el.getBoundingClientRect() }))
      .filter((item) => {
        const centerY = item.rect.top + item.rect.height / 2;
        if (Math.abs(centerY - nav.centerY) > 24) return false;
        if (item.rect.left <= nav.right + 20) return false;
        if (item.rect.width < 160 || item.rect.width > 900 || item.rect.height < 20 || item.rect.height > 90) return false;
        if (!item.text || item.text.length < 6 || item.text.length > 220) return false;
        if (/推荐|精选|最新|筛选|城市|职位管理|牛人管理|请输入职位名称|调整顺序|权益/.test(item.text)) return false;
        return hasSalaryText(item.text) || /[_｜|]\s*[一-龥]{2,8}(?:市)?/.test(item.text) || /[一-龥]{8,}/.test(item.text);
      });
    nodes.sort((a, b) => {
      const score = (item) => {
        let value = 0;
        if (hasSalaryText(item.text)) value += 50;
        if (/[_｜|]\s*[一-龥]{2,8}(?:市)?/.test(item.text)) value += 25;
        value += Math.min(30, item.rect.width / 20);
        value -= Math.abs((item.rect.top + item.rect.height / 2) - nav.centerY);
        return value;
      };
      return score(b) - score(a);
    });
    return nodes[0] ? nodes[0].el : null;
  }

  function scoreTopJobTrigger(item) {
    let score = 0;
    const text = item.text;
    const rect = item.rect;
    if (rect.top >= 76 && rect.top <= 140) score += 30;
    if (rect.left >= window.innerWidth * 0.45) score += 35;
    if (rect.width >= 420 && rect.width <= 760) score += 25;
    if (hasSalaryText(text)) score += 45;
    if (/[_｜|]\s*[一-龥]{2,8}(?:市)?(?:\s|$)/.test(text)) score += 20;
    if (/[一-龥]{6,}/.test(text)) score += 10;
    if (/[_｜|]/.test(text)) score += 10;
    return score;
  }

  function findJobDropdownPanels() {
    const inRecommendFrame = location.pathname.includes("/web/frame/recommend");
    const topMin = inRecommendFrame ? 28 : 80;
    const topMax = inRecommendFrame ? 260 : 360;
    const nodes = Array.from(document.querySelectorAll("div,ul,section,[role='listbox'],[class*='dropdown'],[class*='select'],[class*='popover'],[class*='popper'],[class*='menu']"))
      .filter(isVisibleLoose)
      .map((el) => ({ el, text: cleanText(el.innerText || el.textContent || ""), rect: el.getBoundingClientRect() }))
      .filter((item) => {
        const { rect, text } = item;
        if (rect.top < topMin || rect.top > topMax || rect.left < 260 || rect.width < 220 || rect.width > 980) return false;
        if (rect.height < 50 || rect.height > 760) return false;
        if (!text || text.length < 20) return false;
        if (/请输入职位名称|调整顺序/.test(text)) return true;
        if (item.rect.top <= topMin + 40 && (text.match(salaryPattern()) || []).length >= 2) return true;
        return false;
      });
    nodes.sort((a, b) => {
      const score = (item) => {
        let value = 0;
        if (/请输入职位名称/.test(item.text)) value += 40;
        if (/调整顺序/.test(item.text)) value += 25;
        value += Math.min(50, (item.text.match(salaryPattern()) || []).length * 12);
        value -= Math.abs(item.rect.top - 180) / 20;
        return value;
      };
      return score(b) - score(a);
    });
    return nodes.slice(0, 3).map((item) => item.el);
  }

  function isJobDropdownItemText(text) {
    const t = cleanText(text);
    if (!t || t.length < 8 || t.length > 220) return false;
    if (/请输入职位名称|调整顺序|推荐牛人|职位管理|牛人管理|筛选|搜索|权益/.test(t)) return false;
    if (!hasSalaryText(t)) return false;
    if ((t.match(salaryPattern()) || []).length > 1) return false;
    if (/岁|本科|硕士|博士|工作经历|教育经历|优势|刚刚活跃|在线|离职|到岗/.test(t)) return false;
    return true;
  }

  function hasSalaryText(text) {
    return salaryPattern().test(String(text || ""));
  }

  function salaryPattern() {
    return /(?:\d{2,6}(?:-\d{2,6})?元\/(?:月|天|时|小时)|(?:^|[\s_｜|])\d+(?:\.\d+)?[Kk](?:-\d+(?:\.\d+)?[Kk]?)?(?:\/(?:月|天|时|小时))?(?=\s|$)|面议)/g;
  }

  function splitJobDropdownText(raw) {
    const text = cleanText(String(raw || "").replace(/\r/g, "\n"));
    const salaryMatches = Array.from(text.matchAll(salaryPattern()));
    const bySalary = [];
    let start = 0;
    for (const match of salaryMatches) {
      const end = match.index + match[0].length;
      const chunk = cleanText(text.slice(start, end)
        .replace(/^(请输入职位名称|调整顺序)\s*/g, "")
        .replace(/^[-_｜|·\s]+/g, ""));
      if (chunk) bySalary.push(chunk);
      start = end;
    }
    if (bySalary.length) return bySalary;
    const matches = Array.from(text.matchAll(/(?:^|\s)((?:兼职|全职|实习)[\s\S]*?)(?=\s(?:兼职|全职|实习)(?:·|[:：]|【|[一-龥A-Za-z])|\s调整顺序|$)/g))
      .map((match) => cleanText(match[1]))
      .filter(Boolean);
    if (matches.length) return matches;
    return String(raw || "")
      .replace(/\r/g, "\n")
      .replace(/调整顺序/g, "\n调整顺序\n")
      .split(/\n+/)
      .map((line) => cleanText(line))
      .filter(Boolean);
  }

  function parseJobDropdownText(text) {
    let t = cleanText(text);
    const beforeSalary = cleanText(t.replace(salaryTailPattern(), ""));
    const city = cleanText(
      (beforeSalary.match(/[_｜|]\s*([一-龥]{2,8})(?:市)?$/) || ["", ""])[1]
      || (beforeSalary.match(/\s([一-龥]{2,8})(?:市)?$/) || ["", ""])[1]
      || ""
    ).replace(/市$|区$|县$/g, "");
    let title = beforeSalary || t;
    if (city) title = title.replace(new RegExp(`[_｜|\\s]*${city}(?:市)?$`), "");
    return { city, title: cleanText(title) };
  }

  function salaryTailPattern() {
    return /(?:\d{2,6}(?:-\d{2,6})?元\/(?:月|天|时|小时)|(?:^|[\s_｜|])\d+(?:\.\d+)?[Kk](?:-\d+(?:\.\d+)?[Kk]?)?(?:\/(?:月|天|时|小时))?(?=\s|$)|面议).*$/;
  }

  function scoreCandidate(item, target) {
    const text = cleanText(`${item.text} ${item.href || ""}`);
    const parsed = parseJobDropdownText(item.text || "");
    let score = 0;
    if (target.city && (text.includes(target.city) || parsed.city === target.city)) score += 45;
    if (target.title && (fuzzyJobTextMatch(text, target.title) || fuzzyJobTextMatch(parsed.title, target.title))) score += 45;
    if (target.label && fuzzyJobTextMatch(text, target.label)) score += 30;
    if (item.jobId && target.jobId && item.jobId === target.jobId) score += 100;
    if (/推荐牛人|职位管理|牛人管理|沟通|筛选|搜索|发布职位/.test(text)) score -= 60;
    return score;
  }

  function fuzzyJobTextMatch(text, target) {
    const left = compactJobText(text);
    const right = compactJobText(target);
    if (!right) return true;
    if (!left) return false;
    if (left.includes(right) || right.includes(left)) return true;
    const tokens = compactJobTokens(target)
      .split(/[\s_｜|·【】\[\]（）()、，,;；:：!！]+/)
      .map((part) => compactJobText(part))
      .filter((part) => part.length >= 2 && !/^\d+$/.test(part) && !/元|月|天|时|小时/.test(part));
    if (!tokens.length) return false;
    const hits = tokens.filter((part) => left.includes(part)).length;
    return hits >= Math.min(2, tokens.length) || hits / tokens.length >= 0.5;
  }

  function compactJobTokens(value) {
    const raw = cleanText(value);
    const normalized = typeof raw.normalize === "function" ? raw.normalize("NFKC") : raw;
    return normalized
      .replace(/[|｜¦]/g, " ")
      .replace(/[\u3010\u3011\u300C\u300D\u300E\u300F\u300A\u300B\u3008\u3009\[\]{}()（）]/g, " ");
  }

  function compactJobText(value) {
    const raw = cleanText(value);
    const normalized = typeof raw.normalize === "function" ? raw.normalize("NFKC") : raw;
    return normalized
      .replace(/[|｜¦]/g, "")
      .replace(/[｜|]/g, "")
      .replace(/[【】\[\]（）()《》<>〈〉]/g, "")
      .replace(/[·•、，,;；:：!！\-_—~～\s]/g, "")
      .replace(/(?:\d{2,6}(?:-\d{2,6})?元\/(?:月|天|时|小时)|\d+(?:\.\d+)?[Kk](?:-\d+(?:\.\d+)?[Kk]?)?(?:\/(?:月|天|时|小时))?|面议).*$/g, "");
  }

  function normalizeJob(value) {
    if (!value || typeof value !== "object") return null;
    const out = {
      jobId: sanitizeJobId(value.jobId || value.encryptJobId || ""),
      city: cleanText(value.city || value.region || value.location || ""),
      title: cleanText(value.title || value.jobTitle || value.name || ""),
      label: cleanText(value.label || "")
    };
    return (out.jobId || out.city || out.title || out.label) ? out : null;
  }

  function currentRecommendJobId() {
    try {
      const params = new URL(location.href).searchParams;
      return sanitizeJobIdInPage(params.get("jobid") || params.get("jobId") || "");
    } catch (_) {
      return "";
    }
  }

  function extractJobIdFromElement(el) {
    const attrs = ["data-jobid", "data-job-id", "data-job", "data-id", "jobid", "jobId"];
    for (const attr of attrs) {
      const value = el.getAttribute && el.getAttribute(attr);
      if (value && sanitizeJobId(value)) return sanitizeJobId(value);
    }
    return "";
  }

  function extractJobIdFromUrl(url) {
    try {
      const params = new URL(url, location.origin).searchParams;
      return sanitizeJobId(params.get("jobid") || params.get("jobId") || "");
    } catch (_) {
      const match = String(url || "").match(/[?&](?:jobid|jobId)=([^&#]+)/);
      return match ? sanitizeJobId(decodeURIComponent(match[1])) : "";
    }
  }

  function looksLikeJobChoice(text) {
    const t = cleanText(text);
    if (!t || t.length > 220) return false;
    return /兼职|全职|实习|社招|校招|教师|老师|助教|英语|绘本|课程|客服|销售|运营|岗位|职位|发布|招聘|在招|城市|地区|[一-龥]{2,}(?:市|区|县)/.test(t);
  }

  function elementLabel(el) {
    if (!el) return "";
    return [
      el.innerText || el.textContent || "",
      el.getAttribute("title") || "",
      el.getAttribute("aria-label") || ""
    ].join(" ").replace(/\s+/g, " ").trim();
  }

  function clickElement(el) {
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const x = rect.left + Math.min(Math.max(rect.width / 2, 4), Math.max(4, rect.width - 4));
    const y = rect.top + Math.min(Math.max(rect.height / 2, 4), Math.max(4, rect.height - 4));
    clickElementAt(el, x, y);
  }

  function clickElementAt(el, x, y) {
    if (!el) return;
    if (typeof el.focus === "function") {
      try { el.focus({ preventScroll: true }); } catch (_) { try { el.focus(); } catch (_) {} }
    }
    const pointerTypes = ["pointerover", "pointerenter", "pointermove", "pointerdown", "pointerup"];
    for (const type of pointerTypes) {
      const EventCtor = typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
      el.dispatchEvent(new EventCtor(type, {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: x,
        clientY: y,
        pointerId: 1,
        pointerType: "mouse",
        isPrimary: true,
        button: 0,
        buttons: type === "pointerdown" ? 1 : 0
      }));
    }
    for (const type of ["mouseover", "mousemove", "mousedown", "mouseup", "click"]) {
      el.dispatchEvent(new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: x,
        clientY: y,
        button: 0,
        buttons: type === "mousedown" ? 1 : 0
      }));
    }
    if (typeof el.click === "function") el.click();
  }

  function isVisibleLoose(el) {
    if (!el) return false;
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== "none"
      && style.visibility !== "hidden"
      && rect.width > 0
      && rect.height > 0;
  }

  function cleanText(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function sanitizeJobId(value) {
    const text = String(value || "").trim();
    if (!/^[A-Za-z0-9_-]{8,}$/.test(text)) return "";
    if (!/[A-Za-z]/.test(text)) return "";
    return text;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

function normalizeTargetJob(job) {
  if (!job || typeof job !== "object") return null;
  const text = (value) => String(value || "").trim();
  const out = {
    id: text(job.id || job.jobId || job.value),
    jobId: sanitizeRecommendJobId(job.jobId || job.encryptJobId || ""),
    city: text(job.city || job.region || job.location),
    title: text(job.title || job.jobTitle || job.name),
    label: text(job.label)
  };
  if (!out.label) out.label = [out.city, out.title].filter(Boolean).join(" | ") || out.jobId;
  return (out.jobId || out.city || out.title || out.label) ? out : null;
}

function sanitizeRecommendJobId(value) {
  const text = String(value || "").trim();
  if (!/^[A-Za-z0-9_-]{8,}$/.test(text)) return "";
  if (!/[A-Za-z]/.test(text)) return "";
  return text;
}

async function collectRecommendJobsFromActivePage() {
  const tab = await getActiveBossTab();
  if (!tab || tab.id == null) {
    await appendLog("读取岗位失败: 没有 BOSS 标签页");
    return { ok: false, error: "no_boss_tab", jobs: [] };
  }
  await chrome.tabs.update(tab.id, { active: true });
  const currentUrl = String(tab.url || "");
  if (!currentUrl.includes("/web/chat/recommend")) {
    await appendLog(`打开推荐牛人页读取岗位: ${shortUrl(currentUrl) || "当前页"}`);
    await chrome.tabs.update(tab.id, { url: "https://www.zhipin.com/web/chat/recommend", active: true });
    await waitForTabComplete(tab.id, 30000).catch(() => {});
    await delay(1800);
  }

  let results = await executeRecommendJobsCollectionScript(tab.id);
  let allValues = (Array.isArray(results) ? results : [])
    .map((item, index) => ({
      frameId: item && item.frameId != null ? item.frameId : index,
      ...((item && item.result) || {})
    }))
    .filter(Boolean);
  let values = allValues
    .filter((value) => value && value.dropdownOpened);
  let rawJobs = values.flatMap((value) => {
    const fromJobs = Array.isArray(value.jobs)
      ? value.jobs.filter((job) => job && (job.source === "dropdown" || job.source === "dropdown_text" || job.source === "current"))
      : [];
    const fromPanel = Array.isArray(value.panelJobs)
      ? value.panelJobs.filter((job) => job && job.source === "dropdown_text")
      : [];
    return [...fromJobs, ...fromPanel];
  });
  let jobs = dedupeJobs(rawJobs);
  if (!jobs.length) {
    const realClick = await openRecommendJobDropdownWithDebugger(tab.id, allValues);
    if (realClick.ok) {
      await appendLog(`岗位下拉真实点击: ${realClick.detail}`);
      await delay(900);
      results = await executeRecommendJobsCollectionScript(tab.id);
      allValues = (Array.isArray(results) ? results : [])
        .map((item, index) => ({
          frameId: item && item.frameId != null ? item.frameId : index,
          ...((item && item.result) || {})
        }))
        .filter(Boolean);
      values = allValues.filter((value) => value && value.dropdownOpened);
      rawJobs = values.flatMap((value) => {
        const fromJobs = Array.isArray(value.jobs)
          ? value.jobs.filter((job) => job && (job.source === "dropdown" || job.source === "dropdown_text" || job.source === "current"))
          : [];
        const fromPanel = Array.isArray(value.panelJobs)
          ? value.panelJobs.filter((job) => job && job.source === "dropdown_text")
          : [];
        return [...fromJobs, ...fromPanel];
      });
      jobs = dedupeJobs(rawJobs);
    } else if (realClick.reason) {
      await appendLog(`岗位下拉真实点击失败: ${realClick.reason}`);
    }
  }
  const current = values.find((value) => value.currentJob && (value.currentJob.jobId || value.currentJob.city || value.currentJob.title));
  if (current && current.currentJob) {
    const currentJob = normalizeTargetJob(current.currentJob);
    if (currentJob && !jobs.some((job) => sameJobChoice(job, currentJob))) jobs.unshift(currentJob);
  }

  let debug = values.flatMap((value) => Array.isArray(value.panelDebug) ? value.panelDebug : []).slice(0, 2);
  let openDebug = allValues.flatMap((value) => Array.isArray(value.dropdownOpenDebug) ? value.dropdownOpenDebug : []).slice(0, 18);
  await appendLog(`读取岗位: ${jobs.length} 个${jobs.length ? `；${jobs.slice(0, 6).map((job) => job.label || `${job.city} ${job.title}`).join(" / ")}` : ""}`);
  if (rawJobs.length !== jobs.length || rawJobs.length) await appendLog(`岗位去重诊断: raw=${rawJobs.length} dedupe=${jobs.length}`);
  if (openDebug.length) await appendLog(`自动下拉诊断: ${openDebug.join(" || ").slice(0, 4000)}`);
  if (debug.length) await appendLog(`岗位下拉诊断: ${debug.join(" || ")}`);
  if (!jobs.length) {
    return { ok: false, error: "未从顶部岗位下拉读取到岗位，请确认当前在推荐牛人页，并手动点开顶部岗位下拉后再试", jobs: [] };
  }
  return { ok: true, jobs };
}

async function executeRecommendJobsCollectionScript(tabId) {
  try {
    return await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: "MAIN",
      func: collectRecommendJobsInPage
    });
  } catch (_) {
    return chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: collectRecommendJobsInPage
    });
  }
}

async function openRecommendJobDropdownWithDebugger(tabId, allValues) {
  const frameValue = (allValues || []).find((value) => value
    && value.dropdownClickTarget
    && value.isRecommendFrame
    && /\/web\/frame\/recommend/.test(String(value.url || "")))
    || (allValues || []).find((value) => value && value.dropdownClickTarget && value.isRecommendFrame);
  if (!frameValue || !frameValue.dropdownClickTarget) {
    return { ok: false, reason: "未找到推荐 iframe 内的岗位下拉坐标" };
  }

  const rectResult = await chrome.scripting.executeScript({
    target: { tabId },
    func: getRecommendIframeRectsInTopPage
  }).catch((error) => ([{ result: { error: error && error.message ? error.message : String(error) } }]));
  const rects = rectResult && rectResult[0] && Array.isArray(rectResult[0].result)
    ? rectResult[0].result
    : [];
  const iframeRect = rects.find((rect) => /\/web\/frame\/recommend/.test(String(rect.src || ""))) || rects[0];
  if (!iframeRect) {
    return { ok: false, reason: "未找到推荐 iframe 外层坐标" };
  }

  const target = frameValue.dropdownClickTarget;
  const rect = target.rect || {};
  const innerY = Math.round(Number(target.y || 0));
  const centerX = Number(target.x || 0);
  const left = Number(rect.left || 0);
  const width = Number(rect.width || 0);
  const innerXs = width > 40
    ? [
        left + width * 0.18,
        left + width * 0.38,
        centerX,
        left + width * 0.68,
        Math.max(left + 12, left + width - 18)
      ]
    : [centerX];
  const points = Array.from(new Set(innerXs
    .map((value) => Math.round(Number(value || 0)))
    .filter((value) => Number.isFinite(value) && value > 0)));
  if (!points.length || !Number.isFinite(innerY) || innerY <= 0) {
    return { ok: false, reason: `岗位下拉坐标异常 x=${points.join("/")} y=${innerY}` };
  }

  const attempts = [];
  for (const innerX of points) {
    const x = Math.round(Number(iframeRect.left || 0) + innerX);
    const y = Math.round(Number(iframeRect.top || 0) + innerY);
    const clicked = await dispatchDebuggerMouseClick(tabId, x, y);
    attempts.push(`${x},${y}/inner=${innerX},${innerY}${clicked.ok ? "" : `:${clicked.reason || "fail"}`}`);
    if (!clicked.ok) continue;
    await delay(550);
    const verify = await probeRecommendJobDropdownOpen(tabId);
    if (verify.opened || verify.jobCount > 0) {
      return {
        ok: true,
        detail: `${x},${y}; iframe=${Math.round(iframeRect.left)},${Math.round(iframeRect.top)}; inner=${innerX},${innerY}; verify jobs=${verify.jobCount} opened=${verify.opened ? 1 : 0}`
      };
    }
    attempts.push(`verify jobs=${verify.jobCount} opened=${verify.opened ? 1 : 0}`);
  }
  return { ok: false, reason: `真实点击后岗位下拉未展开: ${attempts.join(" | ").slice(0, 700)}` };
}

async function probeRecommendJobDropdownOpen(tabId) {
  const results = await executeRecommendJobsCollectionScript(tabId).catch(() => []);
  const values = (Array.isArray(results) ? results : [])
    .map((item) => item && item.result)
    .filter(Boolean);
  return summarizeDropdownProbeValues(values);
}

function summarizeDropdownProbeValues(values) {
  const jobCount = values.reduce((sum, value) => {
    const jobs = Array.isArray(value.jobs)
      ? value.jobs.filter((job) => job && /dropdown|current/.test(String(job.source || ""))).length
      : 0;
    const panelJobs = Array.isArray(value.panelJobs) ? value.panelJobs.length : 0;
    return sum + Math.max(jobs, panelJobs);
  }, 0);
  return {
    opened: values.some((value) => value && value.dropdownOpened),
    jobCount
  };
}

function getRecommendIframeRectsInTopPage() {
  return Array.from(document.querySelectorAll("iframe"))
    .map((iframe) => {
      const rect = iframe.getBoundingClientRect();
      return {
        src: iframe.getAttribute("src") || iframe.src || "",
        left: Math.round(rect.left),
        top: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        visible: rect.width > 0 && rect.height > 0
      };
    })
    .filter((item) => item.visible && item.width > 200 && item.height > 200);
}

async function dispatchDebuggerMouseClick(tabId, x, y) {
  const target = { tabId };
  let attached = false;
  try {
    await chrome.debugger.attach(target, "1.3");
    attached = true;
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x,
      y,
      button: "none",
      clickCount: 0
    });
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      buttons: 1,
      clickCount: 1
    });
    await delay(80);
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      buttons: 0,
      clickCount: 1
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error && error.message ? error.message : String(error) };
  } finally {
    if (attached) {
      try { await chrome.debugger.detach(target); } catch (_) {}
    }
  }
}

async function ensureRecommendJobSelected(tabId, targetJob, options = {}) {
  const job = normalizeTargetJob(targetJob);
  if (!job) return { ok: true, reason: "no_target_job" };

  const beforeFrames = await getTabFrames(tabId);
  if (beforeFrames.some((frame) => recommendFrameMatchesJob(frame.url, job))) {
    await appendLog(`目标岗位已就绪: ${job.label || job.city || job.jobId}`);
    return { ok: true, reason: "already_selected" };
  }

  let results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: selectRecommendJobInPage,
    args: [job]
  }).catch((error) => ([{ result: { ok: false, reason: error && error.message ? error.message : String(error) } }]));
  let values = (Array.isArray(results) ? results : [])
    .map((item) => item && item.result)
    .filter(Boolean);
  let best = values.find((value) => value.ok && value.clicked)
    || values.find((value) => value.ok)
    || values.find((value) => value.reason)
    || { ok: false, reason: "岗位切换脚本没有返回结果" };

  if (!best.ok) {
    const probeResults = await executeRecommendJobsCollectionScript(tabId);
    const allValues = (Array.isArray(probeResults) ? probeResults : [])
      .map((item, index) => ({
        frameId: item && item.frameId != null ? item.frameId : index,
        ...((item && item.result) || {})
      }))
      .filter(Boolean);
    const probeState = summarizeDropdownProbeValues(allValues);
    if (probeState.opened || probeState.jobCount > 0) {
      await appendLog(`岗位切换探测已打开下拉: jobs=${probeState.jobCount} opened=${probeState.opened ? 1 : 0}`);
      results = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: selectRecommendJobInPage,
        args: [job]
      }).catch((error) => ([{ result: { ok: false, reason: error && error.message ? error.message : String(error) } }]));
      values = (Array.isArray(results) ? results : [])
        .map((item) => item && item.result)
        .filter(Boolean);
      best = values.find((value) => value.ok && value.clicked)
        || values.find((value) => value.ok)
        || values.find((value) => value.reason)
        || { ok: false, reason: "岗位切换脚本没有返回结果" };
    }
  }

  if (!best.ok) {
    const probeResults = await executeRecommendJobsCollectionScript(tabId);
    const allValues = (Array.isArray(probeResults) ? probeResults : [])
      .map((item, index) => ({
        frameId: item && item.frameId != null ? item.frameId : index,
        ...((item && item.result) || {})
      }))
      .filter(Boolean);
    const realClick = await openRecommendJobDropdownWithDebugger(tabId, allValues);
    if (realClick.ok) {
      await appendLog(`岗位切换下拉真实点击: ${realClick.detail}`);
      await delay(900);
      results = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: selectRecommendJobInPage,
        args: [job]
      }).catch((error) => ([{ result: { ok: false, reason: error && error.message ? error.message : String(error) } }]));
      values = (Array.isArray(results) ? results : [])
        .map((item) => item && item.result)
        .filter(Boolean);
      best = values.find((value) => value.ok && value.clicked)
        || values.find((value) => value.ok)
        || values.find((value) => value.reason)
        || { ok: false, reason: "岗位切换脚本没有返回结果" };
    } else if (realClick.reason) {
      await appendLog(`岗位切换下拉真实点击失败: ${realClick.reason}`);
    }
  }

  if (best.ok && best.selected) {
    await appendLog(`target job already selected: ${job.label || job.city || job.jobId}`);
    return { ok: true, reason: "already_selected_by_label" };
  }

  if (best.ok && best.clicked) {
    await appendLog(`切换目标岗位: ${job.label || job.city || job.jobId}${options.reason ? ` (${options.reason})` : ""}`);
    await delay(1800);
    if (job.jobId) await waitForRecommendJobFrame(tabId, job, 10000);
    else await delay(1800);
    return { ok: true, reason: "switched" };
  }

  const afterFrames = await getTabFrames(tabId);
  if (afterFrames.some((frame) => recommendFrameMatchesJob(frame.url, job))) {
    await appendLog(`目标岗位已就绪: ${job.label || job.city || job.jobId}`);
    return { ok: true, reason: "matched_after_probe" };
  }

  if (job.jobId) {
    const directUrl = `https://www.zhipin.com/web/frame/recommend/?jobid=${encodeURIComponent(job.jobId)}&status=0&filterParams=&t=&inspectFilterGuide=`;
    await appendLog(`岗位点击未命中，尝试直接打开目标推荐页: ${job.label || job.jobId}`);
    await chrome.tabs.update(tabId, { url: directUrl, active: true });
    await waitForTabComplete(tabId, 15000).catch(() => {});
    await delay(1200);
    const directFrames = await getTabFrames(tabId);
    const active = await chrome.tabs.get(tabId).catch(() => null);
    if ((active && recommendFrameMatchesJob(active.url, job)) || directFrames.some((frame) => recommendFrameMatchesJob(frame.url, job))) {
      return { ok: true, reason: "direct_open" };
    }
  }

  return {
    ok: false,
    reason: best.reason || `未能切换到目标岗位: ${job.label || job.city || job.jobId}`
  };
}

async function waitForRecommendJobFrame(tabId, targetJob, timeoutMs) {
  const deadline = Date.now() + Math.max(1000, timeoutMs || 8000);
  while (Date.now() < deadline) {
    if (stopRequested) return false;
    const frames = await getTabFrames(tabId);
    if (frames.some((frame) => recommendFrameMatchesJob(frame.url, targetJob))) return true;
    await delay(350);
  }
  return false;
}

function recommendFrameMatchesJob(url, targetJob) {
  const job = normalizeTargetJob(targetJob);
  if (!job || !job.jobId || !url || !String(url).includes("/web/frame/recommend")) return false;
  try {
    const params = new URL(String(url)).searchParams;
    const current = params.get("jobid") || params.get("jobId") || "";
    return !!current && current === job.jobId;
  } catch (_) {
    return String(url).includes(`jobid=${encodeURIComponent(job.jobId)}`)
      || String(url).includes(`jobId=${encodeURIComponent(job.jobId)}`);
  }
}

function dedupeJobs(jobs) {
  const out = [];
  const seen = new Set();
  for (const raw of jobs || []) {
    const job = normalizeTargetJob(raw);
    if (!job) continue;
    const key = (job.jobId ? `id:${job.jobId}` : `txt:${job.city}|${job.title}|${job.label}`).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(job);
  }
  return out;
}

function sameJobChoice(a, b) {
  const left = normalizeTargetJob(a);
  const right = normalizeTargetJob(b);
  if (!left || !right) return false;
  if (left.jobId && right.jobId) return left.jobId === right.jobId;
  return `${left.city}|${left.title}|${left.label}` === `${right.city}|${right.title}|${right.label}`;
}

async function diagnoseActivePage() {
  const tab = await getActiveBossTab();
  if (!tab || tab.id == null) {
    await appendLog("诊断失败: 没有 BOSS 标签页");
    return { ok: false, error: "no_boss_tab" };
  }

  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id, allFrames: true },
    func: diagnoseCurrentPage
  });
  const value = pickFrameResult(results, "diagnose");
  if (!value.ok) {
    await appendLog(`诊断失败: ${value.error || "未知错误"}`);
    return value;
  }

  await appendLog(`诊断: ${value.path} | ${value.pageKind} | 文本 ${value.textLength}`);
  if (value.recommendProbe) {
    await appendLog(`诊断: 推荐接口 ${value.recommendProbe}`);
  }
  if (value.blockers && value.blockers.length) {
    await appendLog(`诊断: 页面阻断 ${value.blockers.join(", ")}`);
  }
  await appendLog(`诊断: 候选人详情区 ${value.hasCandidateScope ? "存在" : "未发现"}`);
  if (value.favoriteLike && value.favoriteLike.length) {
    await appendLog(`诊断: 收藏相关元素 ${value.favoriteLike.map((x) => x.text || x.selector).join(" / ")}`);
  } else {
    await appendLog("诊断: 未发现可信收藏按钮");
  }
  return value;
}

async function getActiveBossTab() {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (active && active.url && active.url.includes("zhipin.com")) return active;

  const bossTabs = await chrome.tabs.query({ url: "https://www.zhipin.com/*" });
  return bossTabs.find((tab) => tab.url && tab.url.includes("/web/chat/"))
    || bossTabs.find((tab) => tab.url && tab.url.includes("/web/geek/"))
    || bossTabs[0]
    || null;
}

async function prepareInteractionPage() {
  await patchState({ message: "正在打开互动/收藏牛人页" });
  let tab = await getActiveBossTab();
  if (!tab || tab.id == null) {
    tab = await chrome.tabs.create({ url: BOSS_INTERACTION_URL, active: true });
    await appendLog("已新建 BOSS 互动页");
  } else {
    await chrome.tabs.update(tab.id, { active: true });
    const currentUrl = String(tab.url || "");
    if (!currentUrl.includes("/web/chat/interaction")) {
      await appendLog(`跳转到互动页: ${shortUrl(currentUrl) || "当前页"}`);
      await chrome.tabs.update(tab.id, { url: BOSS_INTERACTION_URL, active: true });
    } else {
      await appendLog("已在互动页，准备检测收藏牛人列表");
    }
  }

  try {
    await waitForTabComplete(tab.id, 30000);
  } catch (error) {
    await appendLog(`互动页主页面等待超时: ${error && error.message ? error.message : String(error)}`);
  }
  await delay(900);

  const tabReady = await selectFavoriteInteractionTab(tab.id);
  if (tabReady.ok) {
    await appendLog(tabReady.detail || "已切换到收藏牛人");
  } else if (tabReady.reason) {
    await appendLog(`切换收藏牛人提示: ${tabReady.reason}`);
  }
  await delay(900);

  const ready = await waitForInteractionFrame(tab.id, 18000);
  if (!ready.ok) {
    await blockRun(ready.reason || "互动页加载失败，请确认已登录 BOSS 招聘端");
    return null;
  }
  await appendLog(`互动页就绪: ${ready.detail}`);
  return chrome.tabs.get(tab.id);
}

async function selectFavoriteInteractionTab(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: clickFavoriteInteractionTab
    });
    const values = (Array.isArray(results) ? results : [])
      .map((item) => item && item.result)
      .filter(Boolean);
    const clicked = values.find((value) => value.ok && value.clicked)
      || values.find((value) => value.ok)
      || values.find((value) => value.reason);
    return clicked || { ok: false, reason: "页面脚本没有返回切换结果" };
  } catch (error) {
    return { ok: false, reason: error && error.message ? error.message : String(error) };
  }
}

async function waitForInteractionFrame(tabId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastSummary = "";
  let retryClickAt = Date.now() + 1800;
  while (Date.now() < deadline) {
    if (stopRequested) return { ok: false, reason: "已停止" };
    const frames = await getTabFrames(tabId);
    const interaction = frames.find((frame) => isUsableInteractionFrameUrl(String(frame.url || "")));
    if (interaction) {
      return { ok: true, detail: `${interaction.frameId}:${shortUrl(interaction.url || "")}` };
    }
    if (Date.now() >= retryClickAt) {
      await selectFavoriteInteractionTab(tabId);
      retryClickAt = Date.now() + 2500;
    }
    lastSummary = frames
      .slice(0, 6)
      .map((frame) => `${frame.frameId}:${shortUrl(frame.url || "")}`)
      .join(" | ");
    await delay(450);
  }
  return {
    ok: false,
    reason: `未检测到收藏牛人互动 iframe，请确认页面已登录并能打开“互动/收藏牛人”；frames=${lastSummary || "无"}`
  };
}

function isUsableInteractionFrameUrl(url) {
  if (!url.includes("/web/frame/recommend/interaction")) return false;
  try {
    const params = new URL(url).searchParams;
    const status = params.get("status");
    const jobId = params.get("jobid") || params.get("jobId");
    if (!status || status === "null" || !jobId || jobId === "null") return false;
    return true;
  } catch (_) {
    return !/status=null|jobid=null|jobId=null/i.test(url);
  }
}

function clickFavoriteInteractionTab() {
  if (!location.href.includes("zhipin.com")) {
    return { ok: false, reason: `不是 BOSS 页面: ${location.href}` };
  }
  const path = location.pathname;
  if (path.includes("/web/frame/recommend/interaction")) {
    return { ok: true, clicked: false, reason: "已在互动 iframe" };
  }
  const text = document.body ? document.body.innerText || "" : "";
  const tab = findClickableByText("收藏牛人");
  if (!tab) {
    return { ok: false, reason: `未找到“收藏牛人”tab; path=${path}; text=${String(text).slice(0, 80)}` };
  }
  clickElement(tab);
  return { ok: true, clicked: true, detail: `已点击“收藏牛人”tab: ${describeElement(tab)}` };

  function findClickableByText(targetText) {
    const nodes = Array.from(document.querySelectorAll("button,a,span,div,li,[role='button'],[class*='tab'],[class*='menu']"));
    const candidates = [];
    for (const el of nodes) {
      if (!isVisibleLoose(el)) continue;
      const label = normalizeText(el.innerText || el.textContent || "");
      if (label !== targetText) continue;
      const clickable = el.closest("button,a,[role='button'],li,[class*='tab'],[class*='menu']") || el;
      const rect = clickable.getBoundingClientRect();
      if (rect.width < 24 || rect.height < 16 || rect.width > 240 || rect.height > 80) continue;
      let score = 0;
      if (rect.top < 260) score += 30;
      if (clickable.getAttribute("role") === "button") score += 15;
      if (/tab|menu|nav/i.test(classText(clickable))) score += 10;
      candidates.push({ el: clickable, score });
    }
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0] ? candidates[0].el : null;
  }

  function clickElement(el) {
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const rect = el.getBoundingClientRect();
    const cx = rect.left + Math.max(1, rect.width / 2);
    const cy = rect.top + Math.max(1, rect.height / 2);
    const opts = { bubbles: true, cancelable: true, view: window, button: 0, clientX: cx, clientY: cy };
    ["mouseover", "mousemove", "mousedown", "mouseup", "click"].forEach((type) => {
      el.dispatchEvent(new MouseEvent(type, opts));
    });
    try {
      if (typeof el.click === "function") el.click();
    } catch (_) {}
  }

  function describeElement(el) {
    const rect = el.getBoundingClientRect();
    const label = normalizeText(el.innerText || el.textContent || "");
    return `<${el.tagName.toLowerCase()}> text="${label.slice(0, 30)}" rect=${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)}x${Math.round(rect.height)}`;
  }

  function normalizeText(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function classText(el) {
    const value = el && el.className;
    if (!value) return "";
    if (typeof value === "string") return value;
    if (typeof value.baseVal === "string") return value.baseVal;
    return String(value);
  }

  function isVisibleLoose(el) {
    if (!el) return false;
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== "none"
      && style.visibility !== "hidden"
      && rect.width > 0
      && rect.height > 0;
  }
}

function waitForTabComplete(tabId, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error("页面加载超时"));
    }, timeoutMs);

    function finish() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }

    function listener(updatedTabId, changeInfo) {
      if (updatedTabId !== tabId || changeInfo.status !== "complete") return;
      finish();
    }

    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId).then((tab) => {
      if (tab.status === "complete") finish();
    }).catch(() => {});
  });
}

function reloadTabAndWait(tabId, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const stopPoll = setInterval(() => {
      if (!stopRequested) return;
      finish();
    }, 300);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      clearInterval(stopPoll);
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error("页面刷新超时"));
    }, timeoutMs);

    function finish() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(stopPoll);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }

    function listener(updatedTabId, changeInfo) {
      if (updatedTabId !== tabId || changeInfo.status !== "complete") return;
      finish();
    }

    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.reload(tabId, {}, () => {
      const err = chrome.runtime.lastError;
      if (!err) return;
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(stopPoll);
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error(err.message || String(err)));
    });
  });
}

function pickFrameResult(results, mode) {
  const values = (Array.isArray(results) ? results : [])
    .map((item) => item && item.result)
    .filter(Boolean);
  if (!values.length) {
    return mode === "diagnose"
      ? { ok: false, error: "no_result" }
      : { ok: false, reason: "页面脚本没有返回结果" };
  }

  if (mode === "live") {
    const liveValues = values.filter((value) => value && value.liveMode);
    const withCards = liveValues
      .filter((value) => (value.scanned || 0) > 0 || (value.eligible || 0) > 0 || value.success || value.failed || value.pending || value.done)
      .sort((a, b) => ((b.eligible || 0) - (a.eligible || 0)) || ((b.scanned || 0) - (a.scanned || 0)));
    const live = withCards[0]
      || liveValues.find((value) => value.isRecommendFrame && !value.blocked)
      || liveValues[0]
      || values.find((value) => value.isRecommendFrame && !value.blocked);
    if (live) return live;
  }

  if (mode === "greet") {
    const greetValues = values.filter((value) => value && value.greetMode);
    const useful = greetValues
      .filter((value) => (value.scanned || 0) > 0 || value.success || value.failed || value.pending || value.done || value.blocked)
      .sort((a, b) => ((b.success || 0) - (a.success || 0)) || ((b.scanned || 0) - (a.scanned || 0)));
    const interaction = greetValues.find((value) => value.isInteractionFrame && value.pageAccepted && !value.blocked)
      || greetValues.find((value) => value.isInteractionFrame && !value.blocked)
      || greetValues.find((value) => value.isInteractionFrame);
    const greet = useful.find((value) => value.isInteractionFrame)
      || interaction
      || useful[0]
      || greetValues.find((value) => value.pageAccepted && !value.blocked)
      || greetValues[0];
    if (greet) return greet;
  }

  const recommend = values.find((value) => value.isRecommendFrame)
    || values.find((value) => value.pageKind === "推荐牛人frame")
    || values.find((value) => value.url && value.url.includes("/web/frame/recommend"));
  if (recommend) return recommend;

  const useful = values.find((value) => value.ok || value.blocked || value.pendingVerify)
    || values.find((value) => value.hasCandidateScope)
    || values.find((value) => value.textLength > 200);
  return useful || values[0];
}

async function getState() {
  const data = await chrome.storage.local.get(STATE_KEY);
  return { ...DEFAULT_STATE, ...(data[STATE_KEY] || {}) };
}

async function patchState(patch) {
  const current = await getState();
  const next = { ...current, ...patch, version: EXT_VERSION };
  await chrome.storage.local.set({ [STATE_KEY]: next });
  return next;
}

async function increment(delta) {
  const current = await getState();
  await patchState({
    done: current.done + (delta.done || 0),
    success: current.success + (delta.success || 0),
    failed: current.failed + (delta.failed || 0),
    pending: current.pending + (delta.pending || 0)
  });
}

async function updateLiveProgress(data) {
  const current = await getState();
  if (!current.running || current.status !== "running") {
    return { ok: true, skipped: true };
  }

  const readCount = (key, fallback) => {
    const value = Number(data[key]);
    return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback;
  };
  const total = Math.max(readCount("total", current.total || DEFAULT_LIVE_LIMIT), current.total || 0);
  const done = Math.max(readCount("done", current.done || 0), current.done || 0);
  const success = Math.max(readCount("success", current.success || 0), current.success || 0);
  const failed = Math.max(readCount("failed", current.failed || 0), current.failed || 0);
  const pending = Math.max(readCount("pending", current.pending || 0), current.pending || 0);
  const message = typeof data.message === "string" && data.message
    ? data.message
    : `实时处理中 ${done}/${total || DEFAULT_LIVE_LIMIT}`;
  const logLine = typeof data.logLine === "string" ? data.logLine.trim() : "";
  const logs = logLine
    ? [...(current.logs || []), `${new Date().toLocaleTimeString()} ${logLine}`].slice(-100)
    : current.logs;

  const next = await patchState({
    total: total || current.total || DEFAULT_LIVE_LIMIT,
    done,
    success,
    failed,
    pending,
    currentName: typeof data.currentName === "string" ? data.currentName : current.currentName,
    message,
    logs,
    status: "running"
  });
  return { ok: true, done: next.done, success: next.success, failed: next.failed, pending: next.pending };
}

async function pauseLiveRun() {
  pauseRequested = true;
  stopRequested = false;
  await chrome.storage.local.set({ [STOP_KEY]: true });
  await appendLog("收到暂停请求");
  const current = await getState();
  const total = normalizeLiveLimit(current.total || DEFAULT_LIVE_LIMIT);
  const success = Math.max(0, Number(current.success || 0) || 0);
  const next = await patchState({
    running: false,
    paused: success < total,
    stopped: false,
    status: success >= total ? "done" : "paused",
    message: success >= total ? `实时打招呼完成：成功 ${success}/${total}` : `已暂停：成功 ${success}/${total}`,
    currentName: "",
    targetJob: normalizeTargetJob(current.targetJob) || null
  });
  return { ok: true, paused: next.paused, success: next.success || 0, total: next.total || total };
}

async function resumeLiveRun() {
  const current = await getState();
  if (current.running) return { ok: true, running: true };
  if (current.status !== "paused" && !current.paused) {
    return { ok: false, reason: "当前没有可继续的暂停任务" };
  }
  const total = normalizeLiveLimit(current.total || DEFAULT_LIVE_LIMIT);
  const success = Math.max(0, Number(current.success || 0) || 0);
  if (success >= total) {
    await patchState({
      running: false,
      paused: false,
      status: "done",
      message: `实时打招呼完成：成功 ${success}/${total}`,
      currentName: ""
    });
    return { ok: true, done: true };
  }
  const targetJob = normalizeTargetJob(current.targetJob) || null;
  await appendLog(`继续任务：目标 ${total}，已成功 ${success}，将重新校验目标岗位`);
  return runLiveRecommend(total, targetJob, {
    resume: true,
    done: current.done,
    success: current.success,
    failed: current.failed,
    pending: current.pending,
    scanned: current.scanned,
    eligible: current.eligible
  });
}

async function pauseLiveState(total, targetJob, aggregate) {
  await patchState({
    running: false,
    paused: aggregate.success < total,
    stopped: false,
    status: aggregate.success >= total ? "done" : "paused",
    message: aggregate.success >= total
      ? `实时打招呼完成：成功 ${aggregate.success}/${total}`
      : `已暂停：成功 ${aggregate.success}/${total}`,
    total,
    done: aggregate.done,
    success: aggregate.success,
    failed: aggregate.failed,
    pending: aggregate.pending,
    scanned: aggregate.scanned,
    eligible: aggregate.eligible,
    targetJob,
    currentName: ""
  });
  await appendLog(`实时打招呼已暂停：成功 ${aggregate.success}/${total}`);
  return { ok: true, paused: aggregate.success < total, ...aggregate };
}

async function stopLiveState(aggregate) {
  await patchState({
    running: false,
    paused: false,
    stopped: true,
    status: "stopped",
    message: "已停止",
    done: aggregate.done,
    success: aggregate.success,
    failed: aggregate.failed,
    pending: aggregate.pending,
    currentName: ""
  });
  await appendLog("实时队列已停止");
  return { ok: true, stopped: true, ...aggregate };
}

function addAggregateDelta(aggregate, value) {
  aggregate.success += value.success || 0;
  aggregate.failed += value.failed || 0;
  aggregate.pending += value.pending || 0;
  aggregate.done += value.done || 0;
  aggregate.scanned += value.scanned || 0;
  aggregate.eligible += value.eligible || 0;
}

async function appendLog(line) {
  const current = await getState();
  const logs = [...(current.logs || []), `${new Date().toLocaleTimeString()} ${line}`].slice(-100);
  await patchState({ logs });
}

async function appendLogs(lines) {
  const clean = Array.isArray(lines)
    ? lines.map((line) => String(line || "").trim()).filter(Boolean)
    : [];
  if (!clean.length) return;
  const current = await getState();
  const now = new Date().toLocaleTimeString();
  const logs = [
    ...(current.logs || []),
    ...clean.map((line) => `${now} ${line}`)
  ].slice(-100);
  await patchState({ logs });
}

async function blockRun(message) {
  await appendLog(`暂停: ${message}`);
  await patchState({
    running: false,
    blocked: true,
    status: "blocked",
    message,
    currentName: ""
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shortUrl(url) {
  if (!url) return "";
  try {
    const u = new URL(url);
    const qs = u.search ? `${u.search.slice(0, 80)}${u.search.length > 80 ? "..." : ""}` : "";
    return `${u.pathname}${qs}`;
  } catch (_) {
    return url.slice(0, 120);
  }
}

function favoriteEntryUrl(item) {
  return item.recommendUrl || item.recommend_url || item.profileUrl || item.profile_url || "";
}

async function greetFavoritedCandidates(options) {
  try {
  const logs = [];
  const rawLimitText = String((options || {}).limit ?? "").trim();
  const rawLimit = rawLimitText ? Number(rawLimitText) : 10;
  const limit = Math.max(1, Math.min(100, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 10));
  const baseDone = Math.max(0, Number((options || {}).baseDone || 0) || 0);
  const baseSuccess = Math.max(0, Number((options || {}).baseSuccess || 0) || 0);
  const baseFailed = Math.max(0, Number((options || {}).baseFailed || 0) || 0);
  const basePending = Math.max(0, Number((options || {}).basePending || 0) || 0);
  const cfg = (options || {}).config || {};
  const maxScrollRounds = Math.max(20, Math.min(1000, Number(cfg.maxScrollRounds || 240) || 240));
  let lastGreetClickAt = 0;
  let nextGreetClickAt = 0;
  const baseResult = () => ({
    greetMode: true,
    url: location.href,
    isInteractionFrame: location.pathname.includes("/web/frame/recommend/interaction"),
    pageAccepted: !!isFavoritedCandidatePage().ok,
    scanned: 0,
    eligible: 0
  });

  function emitGreetProgress(payload) {
    try {
      if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) return;
      chrome.runtime.sendMessage({
        type: "LIVE_PROGRESS",
        data: {
          total: limit,
          ...payload
        }
      }, () => {
        try {
          void chrome.runtime.lastError;
        } catch (_) {}
      });
    } catch (_) {}
  }

  function emitGreetLog(line, payload = {}) {
    logs.push(line);
    emitGreetProgress({
      done: baseDone + Number(payload.done || 0),
      success: baseSuccess + Number(payload.success || 0),
      failed: baseFailed + Number(payload.failed || 0),
      pending: basePending + Number(payload.pending || 0),
      currentName: payload.currentName || "",
      message: line,
      logLine: line
    });
  }

  async function shouldStopGreetRun() {
    try {
      if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return false;
      const data = await chrome.storage.local.get("favoriteHelperStopRequested");
      return !!data.favoriteHelperStopRequested;
    } catch (_) {
      return false;
    }
  }

  const stoppedResult = (partial = {}) => ({
    ...baseResult(),
    stopped: true,
    reason: "用户停止",
    success: 0,
    failed: 0,
    pending: 0,
    done: 0,
    ...partial
  });

  if (!location.href.includes("zhipin.com")) {
    return { ...baseResult(), ok: false, reason: `不是 BOSS 页面: ${location.href}`, logs };
  }
  const blockers = detectBlockers();
  if (blockers.length) {
    return { ...baseResult(), ok: false, blocked: true, reason: `页面需要人工处理: ${blockers.join(", ")}`, logs };
  }
  const pageCheck = isFavoritedCandidatePage();
  if (!pageCheck.ok) {
    return {
      ...baseResult(),
      ok: false,
      reason: pageCheck.reason,
      logs: [`页面样本: ${normalizeText((document.body && document.body.innerText) || "").slice(0, 120)}`]
    };
  }

  logs.push(`打招呼模式 target=${limit}; 间隔 ${randomGreetIntervalPreview()}; ${pageCheck.reason}`);
  const filterResult = await applyPendingCommunicationFilter();
  if (filterResult.stopped) return stoppedResult(filterResult);
  if (filterResult.blocked) {
    return { ...baseResult(), ok: false, blocked: true, reason: filterResult.reason, logs };
  }
  logs.push(filterResult.detail || "沟通状态筛选已切到待沟通");

  const runResult = await scanAndGreetVisibleCandidates();
  return {
    ...baseResult(),
    ok: runResult.success > 0,
    blocked: !!runResult.blocked,
    reason: runResult.reason || "",
    success: runResult.success,
    failed: runResult.failed,
    pending: runResult.pending,
    done: runResult.done,
    scanned: runResult.scanned,
    eligible: runResult.eligible,
    logs
  };

  async function scanAndGreetVisibleCandidates() {
    let success = 0;
    let failed = 0;
    let pending = 0;
    let done = 0;
    let scanned = 0;
    let eligible = 0;
    let noNewRounds = 0;
    const processed = new Set();

    const pushProgress = (message, currentName = "") => {
      emitGreetProgress({
        done: baseDone + done,
        success: baseSuccess + success,
        failed: baseFailed + failed,
        pending: basePending + pending,
        currentName,
        message
      });
    };

    pushProgress(`打招呼中：成功 ${baseSuccess + success}/${limit}`);
    for (let round = 0; success < limit && round < maxScrollRounds; round += 1) {
      if (await shouldStopGreetRun()) {
        return stoppedResult({ success, failed, pending, done, scanned, eligible });
      }
      const residueDialog = await closeRecoverableGreetDialog();
      if (residueDialog.closed) {
        emitGreetLog(`已关闭残留弹窗 - ${residueDialog.reason}`, { done, success, failed, pending });
      }
      const currentBlockers = detectBlockers();
      if (currentBlockers.length) {
        return {
          blocked: true,
          reason: `页面需要人工处理: ${currentBlockers.join(", ")}`,
          success,
          failed,
          pending,
          done,
          scanned,
          eligible
        };
      }
      const pageStillOk = isFavoritedCandidatePage();
      if (!pageStillOk.ok) {
        return {
          blocked: true,
          reason: `当前已离开互动/收藏牛人页: ${pageStillOk.reason}`,
          success,
          failed,
          pending,
          done,
          scanned,
          eligible
        };
      }

      const candidates = collectVisibleGreetCandidates(processed);
      if (candidates.length) {
        noNewRounds = 0;
        eligible += candidates.length;
        const candidate = candidates[0];
        processed.add(candidate.key);
        scanned += 1;
        done += 1;
        pushProgress(`${candidate.name}: 点击沟通`, candidate.name);
        emitGreetLog(`${candidate.name}: 准备点击 - ${describeElement(candidate.button)}`, { done, success, failed, pending, currentName: candidate.name });

        const result = await clickGreetCandidate(candidate);
        if (result.stopped) {
          return stoppedResult({ success, failed, pending, done, scanned, eligible });
        }
        if (result.blocked) {
          if (result.pendingVerify) pending += 1;
          else failed += 1;
          pushProgress(`${candidate.name}: 暂停`, candidate.name);
          return {
            blocked: true,
            reason: result.reason || "页面需要人工处理",
            success,
            failed,
            pending,
            done,
            scanned,
            eligible
          };
        }
        if (result.ok) {
          success += 1;
          emitGreetLog(`${candidate.name}: 沟通成功 - ${result.reason || "已点击"}`, { done, success, failed, pending, currentName: candidate.name });
        } else if (result.pendingVerify) {
          pending += 1;
          emitGreetLog(`${candidate.name}: 已点击但待核验 - ${result.reason || "未看到确认态"}`, { done, success, failed, pending, currentName: candidate.name });
        } else {
          failed += 1;
          emitGreetLog(`${candidate.name}: 沟通失败 - ${result.reason || "未知原因"}`, { done, success, failed, pending, currentName: candidate.name });
        }
        pushProgress(`打招呼中：成功 ${baseSuccess + success}/${limit}`, candidate.name);
        await sleep(80 + Math.floor(Math.random() * 120));
        continue;
      }

      const moved = scrollDownOneScreen();
      if (!moved) {
        noNewRounds += 1;
      } else {
        noNewRounds = Math.max(0, noNewRounds - 1);
      }
      if (noNewRounds >= 5) break;
      pushProgress(`继续查找待沟通候选人：成功 ${baseSuccess + success}/${limit}`);
      await sleep(520 + Math.floor(Math.random() * 280));
    }

    if (success < limit) {
      logs.push(`待沟通列表已扫到末尾或暂无更多可点击项，成功 ${success}/${limit}`);
    }
    return { success, failed, pending, done, scanned, eligible };
  }

  async function clickGreetCandidate(candidate) {
    if (await shouldStopGreetRun()) return { stopped: true };
    const button = candidate.button;
    if (!button || !document.contains(button) || !isVisibleLoose(button)) {
      return { ok: false, reason: "沟通按钮已不可见" };
    }
    if (!isClearGreetButton(button)) {
      return { ok: false, reason: `按钮状态已变化: ${elementLabel(button).slice(0, 40)}` };
    }
    const beforeUrl = location.href;
    const waited = await waitForGreetClickSlot();
    if (await shouldStopGreetRun()) return { stopped: true };
    const clickCheck = clickElement(button);
    if (!clickCheck.ok) return clickCheck;
    lastGreetClickAt = Date.now();
    nextGreetClickAt = lastGreetClickAt + randomGreetInterval();
    if (waited > 0) clickCheck.reason = `${clickCheck.reason || "已点击"}; 间隔保护等待 ${waited}ms`;

    const confirmStarted = Date.now();
    const optimisticConfirmMs = 1400;
    const deadline = confirmStarted + 3600;
    let sawNoBlocker = false;
    while (Date.now() < deadline) {
      if (await shouldStopGreetRun()) return { stopped: true };
      const recoverableDialog = await closeRecoverableGreetDialog();
      if (recoverableDialog.found) {
        if (recoverableDialog.closed) {
          return {
            ok: false,
            reason: `${recoverableDialog.reason}; 已自动关闭弹窗`
          };
        }
        return {
          blocked: true,
          reason: `${recoverableDialog.reason}; 未找到可自动关闭按钮，请手动关闭弹窗`
        };
      }
      const blockers = detectBlockers();
      if (blockers.length) {
        return { blocked: true, reason: `页面需要人工处理: ${blockers.join(", ")}` };
      }
      if (location.href !== beforeUrl && !isFavoritedCandidatePage().ok) {
        return {
          blocked: true,
          pendingVerify: true,
          reason: "点击后离开互动/收藏牛人页，已停止继续点击"
        };
      }
      const toast = findSuccessToast();
      if (toast) return { ok: true, reason: `页面提示: ${toast}` };
      if (!document.contains(button) || !isVisibleLoose(button)) {
        return { ok: true, reason: `按钮消失或列表已刷新; ${clickCheck.reason || ""}` };
      }
      const label = elementLabel(button);
      if (/已沟通|沟通中|继续沟通|已打招呼|已发送|聊天/.test(label) && !isClearGreetButton(button)) {
        return { ok: true, reason: `按钮变为 ${label.slice(0, 20)}; ${clickCheck.reason || ""}` };
      }
      if (candidate.card && document.contains(candidate.card)) {
        const cardText = normalizeText(candidate.card.innerText || candidate.card.textContent || "");
        if (/已沟通|沟通中|继续沟通|已打招呼|已发送|聊天/.test(cardText) && !/待沟通/.test(cardText.slice(0, 160))) {
          return { ok: true, reason: `卡片状态已变化; ${clickCheck.reason || ""}` };
        }
      }
      sawNoBlocker = true;
      if (Date.now() - confirmStarted >= optimisticConfirmMs) {
        return { ok: true, reason: `已触发沟通点击，${optimisticConfirmMs}ms 内未见异常; ${clickCheck.reason || ""}` };
      }
      await sleep(180);
    }
    return sawNoBlocker
      ? { pendingVerify: true, reason: `已点击但未看到页面确认态; ${clickCheck.reason || ""}` }
      : { pendingVerify: true, reason: "已点击但未完成确认等待" };
  }

  async function applyPendingCommunicationFilter() {
    if (await shouldStopGreetRun()) return { stopped: true };
    const active = findActivePendingFilter();
    if (active) {
      return { ok: true, detail: "沟通状态已是待沟通" };
    }

    const directPending = findPendingOption();
    if (directPending) {
      clickElement(directPending);
      await sleep(700);
      const confirmed = await clickRequiredFilterConfirm();
      if (!confirmed.ok) {
        return confirmed;
      }
      return { ok: true, detail: `已点击页面筛选项：待沟通；${confirmed.detail}` };
    }

    const filterButton = findCommunicationStatusControl() || findGeneralFilterControl();
    if (!filterButton) {
      return {
        blocked: true,
        reason: "未找到页面自带的“沟通状态/待沟通”筛选入口，请先打开互动/收藏牛人页并展开筛选"
      };
    }
    clickElement(filterButton);
    await sleep(600);

    const pendingOption = findPendingOption();
    if (!pendingOption) {
      return {
        blocked: true,
        reason: "已打开筛选区域，但未找到“待沟通”选项"
      };
    }
    clickElement(pendingOption);
    await sleep(650);
    const confirmed = await clickRequiredFilterConfirm();
    if (!confirmed.ok) {
      return confirmed;
    }
    return { ok: true, detail: `已使用页面筛选：沟通状态=待沟通；${confirmed.detail}` };
  }

  function collectVisibleGreetCandidates(processed) {
    const buttons = findClearGreetButtons();
    const out = [];
    const seenCards = new Set();
    for (const button of buttons) {
      const card = findCandidateCardForGreetButton(button);
      if (!card || seenCards.has(card)) continue;
      seenCards.add(card);
      const text = normalizeText(card.innerText || card.textContent || "");
      const name = extractCandidateNameFromCard(card, text) || `候选人${out.length + 1}`;
      const key = candidateKey(name, text);
      if (processed.has(key)) continue;
      out.push({ button, card, text, name, key });
    }
    out.sort((a, b) => {
      const ar = a.card.getBoundingClientRect();
      const br = b.card.getBoundingClientRect();
      return (ar.top - br.top) || (ar.left - br.left);
    });
    return out;
  }

  function findClearGreetButtons() {
    const selectors = "button,a,span,[role='button'],[title],[aria-label],[class*='btn-greet'],[class*='button-chat'],[class*='greet'],[class*='chat']";
    const seen = new Set();
    const out = [];
    document.querySelectorAll(selectors).forEach((el) => {
      const target = clickableTarget(el);
      if (!target || seen.has(target)) return;
      seen.add(target);
      if (!isVisibleLoose(target)) return;
      if (!isClearGreetButton(target)) return;
      if (isNavigationOrFilterElement(target)) return;
      out.push(target);
    });
    return out;
  }

  function isClearGreetButton(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 18 || rect.height < 16 || rect.width > 180 || rect.height > 80) return false;
    if (el.disabled || el.getAttribute("disabled") !== null || el.getAttribute("aria-disabled") === "true") return false;
    const label = normalizeText(elementLabel(el));
    const directMeta = normalizeText([
      label,
      classText(el),
      el.getAttribute("role") || "",
      el.getAttribute("title") || "",
      el.getAttribute("aria-label") || "",
      el.getAttribute("data-title") || "",
      el.getAttribute("data-tip") || "",
      el.getAttribute("data-tooltip") || "",
      el.getAttribute("data-type") || "",
      el.getAttribute("data-click") || ""
    ].join(" "));
    const positive = /^(沟通|打招呼|立即沟通)$/.test(label)
      || (/btn-greet|button-chat|greet|chat/i.test(directMeta) && /沟通|打招呼|greet|chat/i.test(directMeta));
    const negative = /待沟通|沟通状态|同事沟通|沟通进度|沟通记录|沟通过|已沟通|沟通中|继续沟通|收藏|已收藏|取消收藏|转发|举报|不合适|查看|筛选|全部|新招呼|已回复|约面|交换|电话|微信|批量/i.test(directMeta);
    return positive && !negative;
  }

  function findCandidateCardForGreetButton(button) {
    let best = null;
    let bestScore = 0;
    let node = button;
    for (let depth = 0; node && node !== document.body && depth < 10; depth += 1, node = node.parentElement) {
      if (!isVisibleLoose(node)) continue;
      const rect = node.getBoundingClientRect();
      const text = normalizeText(node.innerText || node.textContent || "");
      if (rect.width < 240 || rect.height < 54) continue;
      if (rect.height > Math.max(620, window.innerHeight * 0.88)) continue;
      if (text.length < 12 || text.length > 2200) continue;
      if (!isInViewport(node)) continue;
      let score = 0;
      if (/岁|本科|硕士|博士|大专|经验|求职|期望|活跃|刚刚|离职|在职|优势|简历|牛人/.test(text)) score += 55;
      if (/沟通|打招呼|待沟通/.test(text)) score += 20;
      if (extractCandidateNameFromCard(node, text)) score += 20;
      if (/收藏|已收藏/.test(text)) score += 8;
      score -= depth * 4;
      if (score > bestScore) {
        best = node;
        bestScore = score;
      }
    }
    return bestScore >= 55 ? best : null;
  }

  function findActivePendingFilter() {
    const nodes = Array.from(document.querySelectorAll("button,a,span,div,[role='button'],[aria-selected],[class*='active'],[class*='selected'],[class*='checked']"));
    return nodes.find((el) => {
      if (!isVisibleLoose(el)) return false;
      const label = normalizeText(elementLabel(el));
      const meta = elementSearchText(el);
      if (label !== "待沟通" && !/^沟通状态[:：]?\s*待沟通$/.test(label)) return false;
      if (/active|selected|checked|current|选中/i.test(meta)) return true;
      const text = normalizeText((el.parentElement && (el.parentElement.innerText || el.parentElement.textContent)) || "");
      return /沟通状态.{0,24}待沟通|待沟通.{0,24}沟通状态/.test(text);
    }) || null;
  }

  function findCommunicationStatusControl() {
    const nodes = Array.from(document.querySelectorAll("button,a,span,div,[role='button'],[class*='select'],[class*='dropdown'],[class*='filter']"));
    const candidates = [];
    for (const el of nodes) {
      if (!isVisibleLoose(el)) continue;
      const label = normalizeText(elementLabel(el));
      const meta = elementSearchText(el);
      if (!/沟通状态|全部沟通|沟通筛选/.test(`${label} ${meta}`)) continue;
      if (/待沟通|沟通中|已沟通/.test(label) && !/沟通状态/.test(label)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 24 || rect.height < 14 || rect.width > 360 || rect.height > 120) continue;
      let score = 0;
      if (/沟通状态/.test(label)) score += 50;
      if (/select|dropdown|filter|筛选/.test(meta)) score += 20;
      if (rect.top < Math.max(360, window.innerHeight * 0.45)) score += 10;
      candidates.push({ el, score });
    }
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0] ? candidates[0].el : null;
  }

  function findGeneralFilterControl() {
    const nodes = Array.from(document.querySelectorAll("button,a,span,div,[role='button']"));
    return nodes.find((el) => {
      if (!isVisibleLoose(el)) return false;
      const label = normalizeText(elementLabel(el));
      const rect = el.getBoundingClientRect();
      return /^(筛选|更多筛选)$/.test(label)
        && rect.top < Math.max(360, window.innerHeight * 0.45)
        && rect.width <= 180
        && rect.height <= 80;
    }) || null;
  }

  function findPendingOption() {
    const nodes = Array.from(document.querySelectorAll("button,a,span,div,li,[role='button'],[role='option'],[role='menuitem']"));
    const candidates = [];
    for (const el of nodes) {
      if (!isVisibleLoose(el)) continue;
      const label = normalizeText(elementLabel(el));
      if (label !== "待沟通") continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 24 || rect.height < 14 || rect.width > 240 || rect.height > 90) continue;
      const meta = elementSearchText(el);
      const parentText = normalizeText((el.parentElement && (el.parentElement.innerText || el.parentElement.textContent)) || "");
      const inFilter = /filter|select|dropdown|popover|popper|menu|option|筛选|选择|下拉/i.test(meta)
        || /沟通状态/.test(parentText);
      if (!inFilter) continue;
      let score = 0;
      if (/role=option|option|menu|dropdown|select|filter|popover|popper/i.test(meta)) score += 30;
      if (/沟通状态/.test(parentText)) score += 35;
      if (rect.top < Math.max(360, window.innerHeight * 0.45)) score += 10;
      candidates.push({ el, score });
    }
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0] ? candidates[0].el : null;
  }

  async function clickRequiredFilterConfirm() {
    const deadline = Date.now() + 4200;
    let lastSeen = "";
    while (Date.now() < deadline) {
      if (await shouldStopGreetRun()) return { stopped: true };
      const confirm = findFilterConfirmButton();
      if (confirm) {
        lastSeen = describeElement(confirm);
        const clicked = clickElement(confirm);
        if (!clicked.ok) {
          return {
            blocked: true,
            reason: `找到筛选确认按钮但点击失败: ${clicked.reason || lastSeen}`
          };
        }
        await sleep(900);
        return {
          ok: true,
          detail: `已点击筛选确认按钮 ${lastSeen}`
        };
      }
      await sleep(180);
    }
    return {
      blocked: true,
      reason: `已选择“待沟通”，但未找到必须点击的筛选确认按钮${lastSeen ? `: ${lastSeen}` : ""}；请手动点确认后重试`
    };
  }

  function findFilterConfirmButton() {
    const nodes = Array.from(document.querySelectorAll("button,a,span,div,[role='button']"));
    const candidates = [];
    for (const el of nodes) {
      if (!isVisibleLoose(el)) continue;
      const label = normalizeText(elementLabel(el));
      if (!/^(确定|确认|完成|应用|查看结果|确定筛选|确认筛选|应用筛选)$/.test(label)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 28 || rect.width > 220 || rect.height < 18 || rect.height > 88) continue;
      const meta = elementSearchText(el);
      const panel = findFilterPanelForConfirm(el);
      const inFilter = /filter|select|dropdown|popover|popper|筛选|选择|下拉|确定|确认|完成|应用|result/i.test(meta)
        || !!panel
        || rect.top < Math.max(560, window.innerHeight * 0.82);
      if (!inFilter) continue;
      let score = 0;
      if (/确认|确定|完成|应用/.test(label)) score += 40;
      if (/筛选|filter|popover|popper|dropdown|select/i.test(meta)) score += 25;
      if (panel) score += 45;
      if (rect.left > window.innerWidth * 0.55 && rect.top > window.innerHeight * 0.55) score += 20;
      if (rect.top > 120) score += 8;
      candidates.push({ el, score });
    }
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0] ? candidates[0].el : null;
  }

  function findFilterPanelForConfirm(el) {
    let node = el;
    for (let depth = 0; node && node !== document.body && depth < 8; depth += 1, node = node.parentElement) {
      if (!isVisibleLoose(node)) continue;
      const rect = node.getBoundingClientRect();
      if (rect.width < 360 || rect.height < 220) continue;
      const text = normalizeText(node.innerText || node.textContent || "");
      if (/求职意向/.test(text) && /收藏时间/.test(text) && /沟通状态/.test(text) && /待沟通/.test(text)) {
        return node;
      }
    }
    return null;
  }

  function isFavoritedCandidatePage() {
    const text = normalizeText((document.body && document.body.innerText) || "");
    const url = location.href;
    const path = location.pathname;
    const isInteractionFrame = /\/web\/frame\/recommend\/interaction/.test(path);
    const hasFavoriteAreaText = /收藏牛人/.test(text);
    const hasFavoriteListText = /沟通状态|待沟通|打招呼|立即沟通|收藏牛人/.test(text);
    const hasPendingFilterText = /沟通状态/.test(text) && /待沟通/.test(text);
    const hasFavoriteUrl = /favorite|collect|collection|interact|interaction|interest|follow/i.test(url);
    const isBossWeb = /\/web\//.test(path);
    if (isInteractionFrame && (hasFavoriteListText || text.length > 80)) {
      return { ok: true, reason: "已识别互动/收藏牛人 iframe" };
    }
    if (/\/web\/(?:frame\/recommend|chat\/recommend)/.test(path)) {
      return { ok: false, reason: "当前是推荐牛人页，不执行打招呼测试" };
    }
    if (hasFavoriteUrl && hasFavoriteListText && isBossWeb) {
      return { ok: true, reason: "已识别收藏牛人相关列表页" };
    }
    if (hasFavoriteAreaText && hasPendingFilterText && isBossWeb) {
      return { ok: true, reason: "已识别互动/收藏牛人页面" };
    }
    return {
      ok: false,
      reason: `请先打开“互动 / 收藏牛人”页面，当前 path=${path || "未知"}`
    };
  }

  function detectBlockers() {
    const text = normalizeText((document.body && document.body.innerText) || "");
    const blockers = [];
    const securityHints = ["安全验证", "身份验证", "验证码", "拖动滑块", "滑块验证", "人机验证", "访问异常", "操作频繁", "环境异常"];
    const loginHints = ["登录/注册", "扫码登录", "登录后继续", "当前登录状态已失效", "求职登录", "注册登录", "请登录"];
    const upperLimitHints = ["今日沟通已达上限", "打招呼次数已达上限", "今日招呼已达上限", "沟通次数已达上限", "已达今日上限"];
    const recruiterHints = ["职位管理", "推荐牛人", "牛人管理", "沟通", "意向沟通", "收藏牛人", "互动"];
    const securitySelectors = [
      ".captcha-box",
      ".verify-box",
      ".geetest_box",
      "#captcha",
      ".yoda-modal",
      ".nc_wrapper",
      "[class*='captcha']",
      "[class*='verify']",
      ".boss-popup-captcha"
    ];
    for (const selector of securitySelectors) {
      const el = document.querySelector(selector);
      if (el && isVisibleLoose(el)) {
        blockers.push("安全验证/验证码");
        break;
      }
    }
    if (securityHints.some((hint) => text.includes(hint))) blockers.push("安全验证/验证码");
    if (upperLimitHints.some((hint) => text.includes(hint))) blockers.push("沟通/打招呼上限");
    if (loginHints.some((hint) => text.includes(hint)) && !recruiterHints.some((hint) => text.includes(hint))) {
      blockers.push("登录失效或待登录");
    }
    return Array.from(new Set(blockers));
  }

  function findSuccessToast() {
    const selectors = [
      "[role='alert']",
      "[class*='toast']",
      "[class*='message']",
      "[class*='notice']",
      "[class*='tips']",
      "[class*='tip']",
      "[class*='notify']"
    ].join(",");
    const nodes = Array.from(document.querySelectorAll(selectors));
    for (const el of nodes) {
      if (!isVisibleLoose(el)) continue;
      const text = normalizeText(el.innerText || el.textContent || "");
      if (!text || text.length > 120) continue;
      if (/(打招呼|沟通|招呼|消息).{0,12}(成功|已发送)|发送成功|已沟通/.test(text)) return text.slice(0, 80);
      if (/验证码|安全验证|登录|上限|频繁/.test(text)) return "";
    }
    return "";
  }

  async function closeRecoverableGreetDialog() {
    const found = findRecoverableGreetDialog();
    if (!found) return { found: false, closed: false, reason: "" };

    const close = findRecoverableDialogClose(found.el);
    if (close) {
      const click = clickElement(close);
      await sleep(280);
      if (!document.contains(found.el) || !isVisibleLoose(found.el) || !isRecoverableGreetText(found.el.innerText || found.el.textContent || "")) {
        return { found: true, closed: true, reason: found.reason };
      }
      pressEscape();
      await sleep(220);
      return {
        found: true,
        closed: !document.contains(found.el) || !isVisibleLoose(found.el),
        reason: `${found.reason}; 关闭按钮=${click.reason || describeElement(close)}`
      };
    }

    pressEscape();
    await sleep(260);
    return {
      found: true,
      closed: !document.contains(found.el) || !isVisibleLoose(found.el),
      reason: `${found.reason}; 未找到明确关闭按钮`
    };
  }

  function findRecoverableGreetDialog() {
    const selectors = [
      "[role='dialog']",
      "[role='alertdialog']",
      ".boss-popup",
      ".dialog-container",
      "[class*='dialog']",
      "[class*='modal']",
      "[class*='popup']",
      "[class*='toast']",
      "[class*='message']",
      "[class*='notice']",
      "[class*='tips']"
    ].join(",");
    const nodes = Array.from(document.querySelectorAll(selectors))
      .filter((el) => isVisibleLoose(el))
      .map((el) => {
        const text = normalizeText(el.innerText || el.textContent || "");
        const rect = el.getBoundingClientRect();
        return { el, text, rect };
      })
      .filter((item) => item.text.length >= 4 && item.text.length <= 800 && item.rect.width >= 80 && item.rect.height >= 30);
    for (const item of nodes) {
      if (!isRecoverableGreetText(item.text)) continue;
      if (/验证码|安全验证|人机验证|登录|扫码|身份验证/.test(item.text)) continue;
      return {
        el: item.el,
        reason: normalizeText(item.text).slice(0, 120)
      };
    }
    return null;
  }

  function isRecoverableGreetText(text) {
    text = normalizeText(text || "");
    return /(岗位|职位|招聘岗位|招聘职位).{0,16}(关闭|已关闭|下线|已下线|暂停|停止|失效|不存在|不可用)|无法沟通|不能沟通|暂不支持沟通|不可沟通|当前.{0,12}(不能|无法).{0,8}沟通|沟通.{0,12}(失败|不可用)/.test(text);
  }

  function findRecoverableDialogClose(dialog) {
    if (!dialog) return null;
    const controls = Array.from(dialog.querySelectorAll("button,a,span,i,[role='button'],[title],[aria-label],[class*='close'],[class*='cancel']"))
      .filter((el) => isVisibleLoose(el));
    const labeled = controls.find((el) => {
      const label = normalizeText(elementLabel(el));
      return /^(知道了|我知道了|确定|确认|关闭|好的|好|取消)$/.test(label);
    });
    if (labeled) return labeled;

    const closeIcon = controls
      .filter((el) => {
        const meta = normalizeText(`${elementLabel(el)} ${classText(el)} ${el.getAttribute("title") || ""} ${el.getAttribute("aria-label") || ""}`);
        if (!/close|cancel|关闭|取消|icon-close/i.test(meta)) return false;
        const rect = el.getBoundingClientRect();
        return rect.width >= 8 && rect.height >= 8 && rect.width <= 80 && rect.height <= 80;
      })
      .sort((a, b) => {
        const ar = a.getBoundingClientRect();
        const br = b.getBoundingClientRect();
        return (br.top - ar.top) || (br.left - ar.left);
      })[0];
    return closeIcon || null;
  }

  function pressEscape() {
    const opts = { bubbles: true, cancelable: true, key: "Escape", code: "Escape", keyCode: 27, which: 27 };
    [document, document.body, window].filter(Boolean).forEach((target) => {
      try {
        target.dispatchEvent(new KeyboardEvent("keydown", opts));
        target.dispatchEvent(new KeyboardEvent("keyup", opts));
      } catch (_) {}
    });
  }

  function scrollDownOneScreen() {
    const targets = scrollTargets();
    let moved = false;
    for (const target of targets) {
      const before = target === window ? window.scrollY : target.scrollTop;
      const delta = Math.max(360, Math.floor(window.innerHeight * 0.72));
      try {
        if (target === window) window.scrollBy({ top: delta, behavior: "instant" });
        else target.scrollBy({ top: delta, behavior: "instant" });
      } catch (_) {
        if (target === window) window.scrollBy(0, delta);
        else target.scrollTop += delta;
      }
      const after = target === window ? window.scrollY : target.scrollTop;
      if (Math.abs(after - before) > 20) moved = true;
      if (moved) break;
    }
    return moved;
  }

  function scrollTargets() {
    const targets = [];
    const doc = document.scrollingElement || document.documentElement;
    if (doc && doc.scrollHeight > doc.clientHeight + 60) targets.push(doc);
    document.querySelectorAll("div,main,section,ul,ol").forEach((el) => {
      if (!isVisibleLoose(el)) return;
      const style = getComputedStyle(el);
      if (!/(auto|scroll)/.test(`${style.overflowY} ${style.overflow}`)) return;
      if (el.scrollHeight > el.clientHeight + 80) targets.push(el);
    });
    targets.sort((a, b) => {
      const ar = a.getBoundingClientRect ? a.getBoundingClientRect() : { width: window.innerWidth, height: window.innerHeight };
      const br = b.getBoundingClientRect ? b.getBoundingClientRect() : { width: window.innerWidth, height: window.innerHeight };
      return (br.width * br.height) - (ar.width * ar.height);
    });
    return Array.from(new Set(targets));
  }

  function clickElement(el) {
    if (!el || !document.contains(el)) return { ok: false, reason: "目标元素不存在" };
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { ok: false, reason: "目标元素不可见" };
    const cx = rect.left + Math.max(1, rect.width / 2);
    const cy = rect.top + Math.max(1, rect.height / 2);
    const top = document.elementFromPoint(cx, cy);
    const clickTarget = top && (el === top || el.contains(top) || top.contains(el)) ? top : el;
    if (top && top !== el && !el.contains(top) && !top.contains(el)) {
      return { ok: false, reason: `点击点被遮挡: ${describeElement(top)}` };
    }
    const mouseOpts = { bubbles: true, cancelable: true, view: window, button: 0, buttons: 1, clientX: cx, clientY: cy };
    const plainMouseOpts = { bubbles: true, cancelable: true, view: window, button: 0, clientX: cx, clientY: cy };
    const targets = Array.from(new Set([clickTarget, el].filter(Boolean)));
    try {
      if (typeof el.focus === "function") el.focus({ preventScroll: true });
    } catch (_) {}
    targets.forEach((target) => {
      try {
        target.dispatchEvent(new PointerEvent("pointerover", { ...mouseOpts, pointerId: 1, pointerType: "mouse", isPrimary: true }));
        target.dispatchEvent(new PointerEvent("pointerenter", { ...mouseOpts, pointerId: 1, pointerType: "mouse", isPrimary: true }));
        target.dispatchEvent(new MouseEvent("mouseover", plainMouseOpts));
        target.dispatchEvent(new MouseEvent("mousemove", plainMouseOpts));
        target.dispatchEvent(new PointerEvent("pointerdown", { ...mouseOpts, pointerId: 1, pointerType: "mouse", isPrimary: true }));
        target.dispatchEvent(new MouseEvent("mousedown", mouseOpts));
        target.dispatchEvent(new PointerEvent("pointerup", { ...plainMouseOpts, pointerId: 1, pointerType: "mouse", isPrimary: true }));
        target.dispatchEvent(new MouseEvent("mouseup", plainMouseOpts));
        target.dispatchEvent(new MouseEvent("click", plainMouseOpts));
      } catch (_) {}
    });
    try {
      if (typeof clickTarget.click === "function") clickTarget.click();
      else if (typeof el.click === "function") el.click();
    } catch (_) {}
    return { ok: true, reason: `点击命中 ${describeElement(clickTarget)}` };
  }

  function clickableTarget(el) {
    if (!el || !el.closest) return null;
    const direct = el.closest("button,a,[role='button']");
    if (direct) return direct;
    return el;
  }

  function isNavigationOrFilterElement(el) {
    const rect = el.getBoundingClientRect();
    const label = normalizeText(elementLabel(el));
    const nav = el.closest("nav,header,aside,[class*='menu'],[class*='nav'],[class*='sidebar'],[class*='tab']");
    if (nav) return true;
    const filter = el.closest("[class*='filter'],[class*='search'],[class*='dropdown'],[class*='select'],[class*='popover'],[class*='popper']");
    if (filter && !/^(沟通|打招呼|立即沟通)$/.test(label)) return true;
    if (rect.top < 220 && /全部|新招呼|沟通中|已沟通|待沟通|筛选|沟通状态|批量/.test(label)) return true;
    return false;
  }

  function isInViewport(el) {
    const rect = el.getBoundingClientRect();
    return rect.bottom > 0
      && rect.right > 0
      && rect.top < window.innerHeight
      && rect.left < window.innerWidth;
  }

  function randomGreetInterval() {
    const min = Math.max(1000, Number(cfg.minIntervalMs || 1000) || 1000);
    const max = Math.max(min, Number(cfg.maxIntervalMs || 2000) || 2000);
    return min + Math.floor(Math.random() * (max - min + 1));
  }

  async function waitForGreetClickSlot() {
    const min = Math.max(1000, Number(cfg.minIntervalMs || 1000) || 1000);
    const minAllowedAt = lastGreetClickAt ? lastGreetClickAt + min : 0;
    const targetAt = Math.max(minAllowedAt, nextGreetClickAt || 0);
    const waitMs = Math.max(0, targetAt - Date.now());
    if (waitMs > 0) await sleep(waitMs);
    return waitMs;
  }

  function randomGreetIntervalPreview() {
    const min = Math.max(1000, Number(cfg.minIntervalMs || 1000) || 1000);
    const max = Math.max(min, Number(cfg.maxIntervalMs || 2000) || 2000);
    return `${min}-${max}ms`;
  }

  function candidateKey(name, text) {
    const cleanName = normalizeText(name || "");
    const compact = normalizeText(text || "").replace(/\s+/g, "");
    return `${cleanName}|${compact.slice(0, 120)}`;
  }

  function extractCandidateNameFromCard(card, text) {
    const nameEl = card.querySelector(".name, [class*='name'], [class*='geek-name'], [class*='user-name']");
    if (nameEl) {
      const value = normalizeText(nameEl.innerText || nameEl.textContent || "");
      if (value && !/面议|薪|元|岁|本科|硕士|博士|在线|活跃|沟通/.test(value) && value.length <= 24) {
        return value;
      }
    }
    return extractCandidateName(text);
  }

  function extractCandidateName(text) {
    const stopWords = /^(收藏|沟通|立即沟通|打招呼|查看|推荐|活跃|在线|刚刚活跃|今日活跃|求职期望|工作经历|教育经历|面议|薪资面议|优势)$/;
    const parts = String(text || "")
      .split(/[\n\r|·]+|\s{2,}/)
      .map((line) => line.trim())
      .filter(Boolean);
    for (const raw of parts.slice(0, 10)) {
      let line = raw.replace(/^\d+\s*/, "").trim();
      line = line.split(/\s+/)[0] || line;
      line = line.replace(/[，,。:：].*$/, "").trim();
      if (!line || stopWords.test(line)) continue;
      if (/面议|薪|元|k|K|\d|岁|年|经验|本科|硕士|博士|在线|活跃|收藏|沟通|查看/.test(line)) continue;
      if (/^[\u4e00-\u9fa5A-Za-z][\u4e00-\u9fa5A-Za-z·._-]{1,20}$/.test(line)) return line;
    }
    const m = String(text || "").match(/(?:面议\s+)?([\u4e00-\u9fa5A-Za-z][\u4e00-\u9fa5A-Za-z·._-]{1,20})\s+(?:\d{1,2}岁|刚刚活跃|在线|本科|硕士|博士)/);
    return m ? m[1] : "";
  }

  function elementSearchText(el) {
    const parts = [];
    let node = el;
    for (let depth = 0; node && depth < 4; depth += 1, node = node.parentElement) {
      const label = elementLabel(node);
      const cls = classText(node);
      parts.push(label, cls, `role=${node.getAttribute("role") || ""}`);
      ["title", "aria-label", "data-title", "data-tip", "data-tooltip", "data-type", "data-click"].forEach((name) => {
        parts.push(node.getAttribute(name) || "");
      });
    }
    return normalizeText(parts.join(" "));
  }

  function elementLabel(el) {
    return [
      el.innerText || el.textContent || "",
      el.getAttribute("title") || "",
      el.getAttribute("aria-label") || ""
    ].join(" ").replace(/\s+/g, " ").trim();
  }

  function classText(el) {
    const value = el && el.className;
    if (!value) return "";
    if (typeof value === "string") return value;
    if (typeof value.baseVal === "string") return value.baseVal;
    return String(value);
  }

  function describeElement(el) {
    const rect = el.getBoundingClientRect();
    const label = elementLabel(el);
    return `<${el.tagName.toLowerCase()}> text="${label.slice(0, 30)}" rect=${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)}x${Math.round(rect.height)}`;
  }

  function normalizeText(text) {
    return String(text || "").replace(/\s+/g, " ").trim();
  }

  function isVisibleLoose(el) {
    if (!el) return false;
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== "none"
      && style.visibility !== "hidden"
      && rect.width > 0
      && rect.height > 0;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  } catch (error) {
    const text = error && (error.stack || error.message) ? (error.stack || error.message) : String(error);
    return {
      greetMode: true,
      ok: false,
      url: location.href,
      scanned: 0,
      eligible: 0,
      success: 0,
      failed: 0,
      pending: 0,
      done: 0,
      reason: text.slice(0, 300),
      logs: [`打招呼脚本异常: ${text.slice(0, 300)}`]
    };
  }
}

async function favoriteInPage(item) {
  let navAborting = false;
  try {
    window.addEventListener("pagehide", () => { navAborting = true; }, { once: true });
  } catch (_) {}

  const name = item && item.name ? item.name : "未知候选人";
  const url = location.href;
  const isRecommendFrame = location.pathname.includes("/web/frame/recommend");
  const blockers = detectBlockers();
  if (!url.includes("zhipin.com")) {
    return { ok: false, blocked: true, reason: `不是 BOSS 页面: ${url}` };
  }
  if (blockers.length) {
    return { ok: false, blocked: true, reason: `页面需要人工处理: ${blockers.join(", ")}` };
  }

  const confirmed = findConfirmElement();
  if (confirmed) {
    return { ok: true, already: true, method: "页面已显示收藏态", detail: describeElement(confirmed) };
  }

  if (isRecommendPage()) {
    const listResult = await favoriteInRecommendList(item);
    if (listResult.ok || listResult.blocked) return listResult;
    return listResult;
  }

  const apiResult = await favoriteByRecruitApi(item);
  if (apiResult.blocked) return apiResult;
  if (apiResult.ok) {
    await sleep(1200);
    if (navAborting) {
      return {
        ok: false,
        pendingVerify: true,
        reason: "接口返回成功后页面发生导航，未能验证",
        detail: apiResult.detail || ""
      };
    }
    const afterApiConfirm = findConfirmElement();
    if (afterApiConfirm) {
      return { ok: true, method: "页面接口+确认态", detail: `${apiResult.detail || ""}; ${describeElement(afterApiConfirm)}` };
    }
    return {
      ok: false,
      pendingVerify: true,
      reason: "接口返回成功，但当前页面没有已收藏确认态",
      detail: `${apiResult.detail || ""}; 页面=${pageKind()}`
    };
  }

  if (!canUseDomFallback()) {
    return {
      ok: false,
      reason: "当前页不是候选人详情区，已禁止 DOM 误点",
      detail: `接口结果: ${apiResult.reason || "不可用"}; 页面=${pageKind()}; URL=${url}`
    };
  }

  const button = findFavoriteButton();
  if (!button) {
    return {
      ok: false,
      reason: "未找到可信的候选人收藏按钮",
      detail: `接口结果: ${apiResult.reason || "不可用"}; 页面=${pageKind()}; 候选人=${name}`
    };
  }

  const clickedInfo = describeElement(button);
  clickElement(button);

  const domResult = await waitForConfirm();
  if (domResult.ok) {
    return { ...domResult, method: "DOM", detail: clickedInfo };
  }
  return { ...domResult, detail: `${clickedInfo}; 接口结果: ${apiResult.reason || "不可用"}` };

  async function favoriteByRecruitApi(candidate) {
    const parsed = parseCandidate(candidate);
    if (!parsed.geekId || !parsed.securityId) {
      return { ok: false, reason: "缺少 geekId/securityId" };
    }

    const attempts = uniqueAttempts([
      { source: parsed.source || "recommend", jobId: parsed.jobId },
      { source: "recommend", jobId: parsed.jobId },
      { source: "0", jobId: parsed.jobId },
      { source: "0", jobId: "" }
    ]);
    const zpToken = readCookie("bst");
    let lastFailure = null;

    for (const attempt of attempts) {
      const form = new URLSearchParams();
      form.set("geekId", parsed.geekId);
      form.set("securityId", parsed.securityId);
      form.set("source", attempt.source);
      if (attempt.jobId) form.set("jobId", attempt.jobId);

      try {
        const resp = await fetch("/wapi/zprecruit/chat/favorite/add", {
          method: "POST",
          credentials: "include",
          headers: {
            "Accept": "application/json, text/plain, */*",
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            "X-Requested-With": "XMLHttpRequest",
            "Referer": location.href,
            ...(zpToken ? { "zp_token": zpToken } : {})
          },
          body: form.toString()
        });
        const raw = await resp.text();
        let data = null;
        try { data = JSON.parse(raw); } catch (_) {}

        if (!resp.ok) {
          if (resp.status === 401 || resp.status === 403) {
            return { ok: false, blocked: true, reason: `接口登录失效 HTTP ${resp.status}` };
          }
          lastFailure = { ok: false, reason: `接口 HTTP ${resp.status}`, detail: raw.slice(0, 200) };
          continue;
        }

        const code = data && (data.code ?? (data.zpData && data.zpData.code));
        const message = data && (data.message || data.msg || (data.zpData && (data.zpData.message || data.zpData.msg)) || "");
        if (code === 0 || code === "0") {
          return {
            ok: true,
            detail: `接口 code=0 source=${attempt.source}${attempt.jobId ? ` jobId=${attempt.jobId}` : ""}${message ? ` msg=${message}` : ""}`
          };
        }
        if (/登录|登陆|认证|验证|captcha|token/i.test(message || raw)) {
          return { ok: false, blocked: true, reason: `接口提示登录/验证问题: ${message || raw.slice(0, 100)}` };
        }
        lastFailure = {
          ok: false,
          reason: `接口业务失败 source=${attempt.source} code=${code ?? "?"}${message ? ` ${message}` : ""}`,
          detail: raw.slice(0, 260)
        };
      } catch (error) {
        lastFailure = { ok: false, reason: `接口异常: ${error && error.message ? error.message : String(error)}` };
      }
    }
    return lastFailure || { ok: false, reason: "接口不可用" };
  }

  function parseCandidate(candidate) {
    candidate = candidate || {};
    const profileUrl = candidate.profileUrl || candidate.profile_url || "";
    let params = new URLSearchParams();
    try { params = new URL(profileUrl || location.href, location.href).searchParams; } catch (_) {}

    const rawSource = params.get("source") || candidate.favoriteSource || candidate.source || "recommend";
    const source = String(rawSource).includes("recommend") ? "recommend" : String(rawSource || "recommend");

    return {
      geekId: params.get("geekId") || candidate.geekId || candidate.encryptGeekId || "",
      securityId: params.get("securityId") || candidate.securityId || "",
      jobId: params.get("jobId") || candidate.bossJobId || candidate.recommendJobId || candidate.recommend_job_id || "",
      source
    };
  }

  function uniqueAttempts(attempts) {
    const seen = new Set();
    return attempts.filter((attempt) => {
      const key = `${attempt.source}|${attempt.jobId || ""}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  async function favoriteInRecommendList(candidate) {
    const parsed = parseCandidate(candidate);
    const probe = await probeRecommendPool(parsed, candidate);
    if (probe.blocked) return probe;
    if (!probe.found) {
      return {
        ok: false,
        reason: "推荐接口已找不到该候选人",
        detail: probe.detail || `geekId=${parsed.geekId || "-"} name=${candidate.name || "-"}`
      };
    }
    if (probe.page && !samePage(candidate.recommendPage, probe.page)) {
      scrollRecommendListToTop();
      await loadRecommendPage(probe.page);
    }
    const found = await findRecommendCard(parsed, candidate);
    if (!found.card) {
      return {
        ok: false,
        reason: "推荐列表未找到候选人卡片",
        detail: `${probe.detail || ""}; ${found.detail || `geekId=${parsed.geekId || "-"} name=${candidate.name || "-"}`}`
      };
    }

    const card = found.card;
    const already = findConfirmElementIn(card);
    if (already) {
      return {
        ok: true,
        already: true,
        method: "推荐列表已收藏",
        detail: `${probe.detail || ""}; ${found.detail}; ${describeElement(already)}`
      };
    }

    const button = findFavoriteButtonInCard(card);
    if (!button) {
      return {
        ok: false,
        reason: "候选人卡片内未找到可信收藏按钮",
        detail: `${probe.detail || ""}; ${found.detail}`
      };
    }

    const clickedInfo = describeElement(button);
    clickElement(button);
    const confirm = await waitForCardConfirm(card);
    if (confirm.blocked) return confirm;
    if (confirm.ok) {
      return {
        ok: true,
        method: "推荐列表DOM",
        detail: `${probe.detail || ""}; ${found.detail}; ${clickedInfo}`
      };
    }

    return {
      ok: false,
      reason: confirm.reason || "点击后未看到已收藏确认态",
      detail: `${probe.detail || ""}; ${found.detail}; ${clickedInfo}`
    };
  }

  async function probeRecommendPool(parsed, candidate) {
    const jobId = parsed.jobId || currentRecommendJobId();
    if (!jobId) {
      return { found: true, detail: "未取得推荐 jobId，跳过接口定位" };
    }
    const targetGeekId = String(parsed.geekId || "");
    const targetName = String(candidate.name || "").trim();
    const startPage = Number(candidate.recommendPage || 0) || 1;
    const pages = uniquePages([startPage, 1, 2, 3, 4, 5, 6]);
    let checked = 0;
    let lastError = "";
    let nearest = "";

    for (const page of pages) {
      const endpoint = `/wapi/zpjob/rec/geek/list?age=16,-1&activation=0&recentNotView=0&gender=0&exchangeResumeWithColleague=0&degree=0&intention=0&experience=0&salary=0&jobId=${encodeURIComponent(jobId)}&page=${page}&coverScreenMemory=0&cardType=0`;
      try {
        const resp = await fetch(endpoint, {
          credentials: "include",
          headers: {
            "Accept": "application/json, text/plain, */*",
            "X-Requested-With": "XMLHttpRequest",
            "Referer": location.href
          }
        });
        const raw = await resp.text();
        let data = null;
        try { data = JSON.parse(raw); } catch (_) {}
        if (!resp.ok) {
          if (resp.status === 401 || resp.status === 403) {
            return { found: false, blocked: true, reason: `推荐接口登录失效 HTTP ${resp.status}` };
          }
          lastError = `p${page} HTTP ${resp.status}`;
          continue;
        }
        const list = (((data || {}).zpData || {}).geekList) || [];
        checked += list.length;
        const names = [];
        for (let i = 0; i < list.length; i += 1) {
          const item = list[i] || {};
          const card = item.geekCard || {};
          const id = item.encryptGeekId || card.encryptGeekId || card.encGeekId || "";
          const name = card.geekName || item.geekName || "";
          if (names.length < 3 && name) names.push(name);
          if ((targetGeekId && id === targetGeekId) || (targetName && name === targetName)) {
            return {
              found: true,
              page,
              index: i + 1,
              detail: `推荐接口命中 p${page}#${i + 1} ${name || targetName}`
            };
          }
        }
        if (!nearest && names.length) nearest = `p${page}示例=${names.join("/")}`;
        if (!list.length) break;
        await sleep(250);
      } catch (error) {
        lastError = `p${page} ${error && error.message ? error.message : String(error)}`;
      }
    }

    return {
      found: false,
      detail: `推荐接口检查 ${checked} 人未命中; ${nearest || lastError || "无列表数据"}`
    };
  }

  function currentRecommendJobId() {
    try {
      const params = new URL(location.href).searchParams;
      return params.get("jobid") || params.get("jobId") || "";
    } catch (_) {
      return "";
    }
  }

  function uniquePages(pages) {
    const seen = new Set();
    return pages.filter((page) => {
      page = Number(page || 0);
      if (!page || seen.has(page)) return false;
      seen.add(page);
      return true;
    });
  }

  function samePage(a, b) {
    if (!a || !b) return true;
    return Number(a) === Number(b);
  }

  async function loadRecommendPage(page) {
    if (!page || page <= 1) return;
    for (let i = 1; i < page; i += 1) {
      const clicked = clickNextRecommendPage();
      if (!clicked) return;
      await sleep(900 + Math.floor(Math.random() * 350));
    }
  }

  function clickNextRecommendPage() {
    const candidates = Array.from(document.querySelectorAll("button,a,li,span"))
      .filter(isVisible)
      .filter((el) => {
        const label = elementLabel(el);
        const cls = String(el.className || "");
        if (/disabled|disable/.test(cls) || el.getAttribute("disabled") !== null) return false;
        return /下一页|next|›|>/.test(label) || /next/.test(cls);
      });
    const btn = candidates[0];
    if (!btn) return false;
    clickElement(btn);
    return true;
  }

  async function findRecommendCard(parsed, candidate) {
    const deadline = Date.now() + 9000;
    let rounds = 0;
    let lastDetail = "";
    while (Date.now() < deadline && rounds < 8) {
      const result = scanRecommendCards(parsed, candidate);
      if (result.card) return result;
      lastDetail = result.detail || lastDetail;
      scrollRecommendList();
      await sleep(650 + Math.floor(Math.random() * 300));
      rounds += 1;
    }
    return { card: null, detail: lastDetail || "扫描推荐列表后未命中" };
  }

  function scanRecommendCards(parsed, candidate) {
    const roots = [
      ...document.querySelectorAll("li, [class*='geek-card'], [class*='card-item'], [class*='card'], [class*='geek-item'], [class*='recommend-item']")
    ].filter(isVisibleLoose);
    const name = String(candidate.name || "").trim();
    const geekId = String(parsed.geekId || "");
    let best = null;
    let bestScore = 0;
    let scanned = 0;

    for (const el of roots) {
      const text = (el.innerText || el.textContent || "").trim();
      if (text.length < 8 || text.length > 2500) continue;
      if (isNavigationOrFilterElement(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 180 || rect.height < 60) continue;
      if (rect.height > Math.max(620, window.innerHeight * 0.82)) continue;
      scanned += 1;
      const html = el.outerHTML || "";
      let score = 0;
      if (name && text.includes(name)) score += 80;
      if (geekId && html.includes(geekId)) score += 120;
      if (/活跃|岁|本科|硕士|博士|经验|求职|期望|在线/.test(text)) score += 20;
      if (/收藏|沟通|查看|简历/.test(text)) score += 10;
      if (rect.width >= 240 && rect.height >= 80) score += 10;
      score -= Math.max(0, Math.floor((rect.height - 240) / 40));
      if (score > bestScore) {
        best = el;
        bestScore = score;
      }
    }

    if (best && bestScore >= 90) {
      best.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      return {
        card: best,
        detail: `推荐卡片命中 score=${bestScore} text="${(best.innerText || "").replace(/\s+/g, " ").slice(0, 80)}"`
      };
    }
    return { card: null, detail: `已扫描 ${scanned} 个候选卡片，最高分 ${bestScore}` };
  }

  function findFavoriteButtonInCard(card) {
    const selectors = [
      "button",
      "a",
      "span",
      "i",
      "svg",
      "[class*='icon']",
      "[class*='btn']",
      "[role='button']",
      "[title]",
      "[aria-label]",
      "[class*='favorite']",
      "[class*='collect']",
      "[class*='bookmark']",
      "[class*='star']"
    ];
    const seen = new Set();
    const candidates = [];
    selectors.forEach((selector) => {
      card.querySelectorAll(selector).forEach((el) => {
        if (seen.has(el)) return;
        seen.add(el);
        if (!isVisible(el)) return;
        if (isNavigationOrFilterElement(el)) return;
        const label = elementLabel(el);
        const className = String(el.className || "");
        const title = String(el.getAttribute("title") || "");
        const aria = String(el.getAttribute("aria-label") || "");
        const rect = el.getBoundingClientRect();
        const cardRect = card.getBoundingClientRect();
        const positive = label === "收藏"
          || title === "收藏"
          || aria === "收藏"
          || /收藏|感兴趣|关注/.test(`${label} ${title} ${aria}`)
          || /favorite|collect|bookmark|star|follow|interest/i.test(className)
          || (rect.width >= 12 && rect.width <= 64 && rect.height >= 12 && rect.height <= 64 && rect.left > cardRect.left + cardRect.width * 0.62);
        const negative = /已收藏|取消收藏|查看全部|暂无|筛选|批量|职位/.test(label)
          || /chat|talk|沟通|message|查看|detail|resume/i.test(`${label} ${title} ${aria} ${className}`)
          || label.length > 16;
        if (!positive || negative) return;
        candidates.push({ el, score: scoreElement(el, rect, label, className) });
      });
    });
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0] ? candidates[0].el : null;
  }

  function findConfirmElementIn(scope) {
    const nodes = scope.querySelectorAll("button,a,span,div,[title],[aria-label]");
    for (const el of nodes) {
      if (!isVisible(el)) continue;
      const label = elementLabel(el);
      const title = String(el.getAttribute("title") || "");
      const aria = String(el.getAttribute("aria-label") || "");
      if (/^(已收藏|取消收藏)$/.test(label) || /已收藏|取消收藏/.test(`${title} ${aria}`)) {
        return el;
      }
    }
    return null;
  }

  async function waitForCardConfirm(card) {
    const started = Date.now();
    while (Date.now() - started < 2800) {
      if (detectBlockers().length) {
        return { ok: false, blocked: true, reason: `页面需要人工处理: ${detectBlockers().join(", ")}` };
      }
      if (findConfirmElementIn(card)) return { ok: true };
      await sleep(140);
    }
    return { ok: false, reason: "点击候选人卡片收藏后未看到确认态" };
  }

  function scrollRecommendList() {
    const targets = [document.scrollingElement || document.documentElement];
    document.querySelectorAll("[class*='list'], [class*='content'], [class*='main'], [class*='scroll']").forEach((el) => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (rect.width < 240 || rect.height < 220) return;
      if (!/(auto|scroll)/.test(`${style.overflowY} ${style.overflow}`)) return;
      if (el.scrollHeight > el.clientHeight + 60) targets.push(el);
    });
    Array.from(new Set(targets)).forEach((target) => {
      target.scrollTo({ top: Math.min(target.scrollTop + Math.max(420, target.clientHeight * 0.8), target.scrollHeight), behavior: "instant" });
    });
  }

  function isRecommendPage() {
    return location.pathname.includes("/web/frame/recommend")
      || location.pathname.includes("/web/chat/recommend")
      || /推荐牛人/.test(document.body ? document.body.innerText || "" : "");
  }

  function canUseDomFallback() {
    if (detectBlockers().length) return false;
    const text = document.body ? document.body.innerText || "" : "";
    if (location.pathname.includes("/web/chat/index") && /暂无牛人|查看全部收藏牛人|全部职位/.test(text)) {
      return false;
    }
    return !!findCandidateScope();
  }

  async function waitForConfirm() {
    const started = Date.now();
    while (Date.now() - started < 3500) {
      const confirmed = findConfirmElement();
      if (confirmed) return { ok: true };
      await sleep(250);
    }
    return { ok: false, reason: "点击后未看到已收藏确认态" };
  }

  function findFavoriteButton() {
    const scope = findCandidateScope();
    if (!scope) return null;
    const selectors = [
      "button",
      "a",
      "span",
      "[role='button']",
      "[title]",
      "[aria-label]",
      "[class*='favorite']",
      "[class*='collect']",
      "[class*='bookmark']",
      "[class*='star']"
    ];
    const seen = new Set();
    const candidates = [];
    selectors.forEach((selector) => {
      scope.querySelectorAll(selector).forEach((el) => {
        if (seen.has(el)) return;
        seen.add(el);
        if (!isVisible(el)) return;
        if (isNavigationOrFilterElement(el)) return;
        const label = elementLabel(el);
        const className = String(el.className || "");
        const title = String(el.getAttribute("title") || "");
        const aria = String(el.getAttribute("aria-label") || "");
        const positive = label === "收藏"
          || title === "收藏"
          || aria === "收藏"
          || /favorite|collect|bookmark|star/i.test(className);
        const negative = /已收藏|取消收藏|查看|全部收藏|收藏牛人|暂无|筛选|批量|职位/.test(label)
          || label.length > 12;
        if (!positive || negative) return;
        const rect = el.getBoundingClientRect();
        candidates.push({ el, score: scoreElement(el, rect, label, className) });
      });
    });
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0] ? candidates[0].el : null;
  }

  function findConfirmElement() {
    const scope = findCandidateScope() || document.body;
    if (!scope) return null;
    const nodes = scope.querySelectorAll("button,a,span,div,[title],[aria-label]");
    for (const el of nodes) {
      if (!isVisible(el)) continue;
      if (isNavigationOrFilterElement(el)) continue;
      const label = elementLabel(el);
      if (/^(已收藏|取消收藏)$/.test(label) || /已收藏|取消收藏/.test(String(el.getAttribute("title") || ""))) {
        return el;
      }
    }
    return null;
  }

  function findCandidateScope() {
    const text = document.body ? document.body.innerText || "" : "";
    const emptyChatFavorite = location.pathname.includes("/web/chat/index") && /暂无牛人|查看全部收藏牛人/.test(text);
    if (emptyChatFavorite) return null;

    const selectors = [
      "[class*='geek-detail']",
      "[class*='resume-detail']",
      "[class*='geek-card']",
      "[class*='resume']",
      "[class*='candidate']",
      "[class*='detail']",
      ".boss-popup",
      ".dialog-container",
      "main"
    ];
    for (const selector of selectors) {
      const nodes = document.querySelectorAll(selector);
      for (const node of nodes) {
        if (!isVisibleLoose(node)) continue;
        const t = node.innerText || node.textContent || "";
        if (t.length < 20) continue;
        if (/收藏|工作经历|教育经历|个人优势|求职期望|沟通|简历|牛人/.test(t)) {
          return node;
        }
      }
    }

    if (/工作经历|教育经历|个人优势|求职期望|简历/.test(text)) return document.body;
    return null;
  }

  function detectBlockers() {
    const text = document.body ? document.body.innerText || "" : "";
    const blockers = [];
    const securityHints = ["安全验证", "身份验证", "验证码", "拖动滑块", "滑块验证", "人机验证", "访问异常", "操作频繁"];
    const loginHints = ["登录/注册", "扫码登录", "登录后继续", "当前登录状态已失效", "求职登录", "注册登录"];
    const recruiterHints = ["职位管理", "推荐牛人", "牛人管理", "沟通", "意向沟通"];
    const securitySelectors = [
      ".captcha-box",
      ".verify-box",
      ".geetest_box",
      "#captcha",
      ".yoda-modal",
      ".nc_wrapper",
      "[class*='captcha']",
      "[class*='verify']",
      ".boss-popup-captcha"
    ];
    for (const selector of securitySelectors) {
      const el = document.querySelector(selector);
      if (el && isVisibleLoose(el)) {
        blockers.push("安全验证/验证码");
        break;
      }
    }
    if (securityHints.some((hint) => text.includes(hint)) && !blockers.includes("安全验证/验证码")) {
      blockers.push("安全验证/验证码");
    }
    if (loginHints.some((hint) => text.includes(hint)) && !recruiterHints.some((hint) => text.includes(hint))) {
      blockers.push("登录失效或待登录");
    }
    return blockers;
  }

  function pageKind() {
    if (location.pathname.includes("/web/chat/index")) return "沟通页";
    if (location.pathname.includes("/web/chat/geek")) return "候选人详情页";
    if (location.pathname.includes("/web/chat/recommend")) return "推荐牛人页";
    return location.pathname || "未知页面";
  }

  function scoreElement(el, rect, label, className) {
    let score = 0;
    const tag = el.tagName.toLowerCase();
    if (tag === "button") score += 35;
    if (el.getAttribute("role") === "button") score += 25;
    if (tag === "a" || tag === "span") score += 10;
    if (label === "收藏") score += 40;
    if (/favorite|collect|bookmark|star/i.test(className)) score += 25;
    if (rect.width <= 220 && rect.height <= 80) score += 15;
    if (rect.top >= 0 && rect.top <= window.innerHeight) score += 10;
    return score;
  }

  function isNavigationOrFilterElement(el) {
    const rect = el.getBoundingClientRect();
    const label = elementLabel(el);
    const selector = [
      "nav",
      "header",
      "aside",
      "[class*='menu']",
      "[class*='nav']",
      "[class*='sidebar']",
      "[class*='tab']",
      "[class*='filter']",
      "[class*='search']",
      "[class*='dropdown']"
    ].join(",");
    if (el.closest(selector)) return true;
    if (rect.top < 240 && /收藏|全部|新招呼|沟通中|已约面|已获取简历|已交换电话|已交换微信/.test(label)) return true;
    if (/全部|新招呼|沟通中|已约面|已获取简历|已交换电话|已交换微信|未读|批量|筛选|全部职位/.test(label)) return true;
    return false;
  }

  function describeElement(el) {
    const rect = el.getBoundingClientRect();
    const label = elementLabel(el);
    return `元素 <${el.tagName.toLowerCase()}> text="${label.slice(0, 40)}" class="${String(el.className || "").slice(0, 80)}" rect=${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)}x${Math.round(rect.height)}`;
  }

  function elementLabel(el) {
    return [
      el.innerText || el.textContent || "",
      el.getAttribute("title") || "",
      el.getAttribute("aria-label") || ""
    ].join(" ").replace(/\s+/g, " ").trim();
  }

  function isVisible(el) {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== "none"
      && style.visibility !== "hidden"
      && rect.width > 0
      && rect.height > 0
      && rect.width * rect.height < 60000;
  }

  function isVisibleLoose(el) {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== "none"
      && style.visibility !== "hidden"
      && rect.width > 0
      && rect.height > 0;
  }

  function clickElement(el) {
    if (!el || !document.contains(el)) return { ok: false, reason: "目标元素不存在" };
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { ok: false, reason: "目标元素不可见" };
    const cx = rect.left + Math.max(1, rect.width / 2);
    const cy = rect.top + Math.max(1, rect.height / 2);
    const top = document.elementFromPoint(cx, cy);
    const clickTarget = top && (el === top || el.contains(top) || top.contains(el)) ? top : el;
    if (top && top !== el && !el.contains(top) && !top.contains(el)) {
      return { ok: false, reason: `点击点被遮挡: ${describeElement(top)}` };
    }
    const mouseOpts = { bubbles: true, cancelable: true, view: window, button: 0, buttons: 1, clientX: cx, clientY: cy };
    const plainMouseOpts = { bubbles: true, cancelable: true, view: window, button: 0, clientX: cx, clientY: cy };
    const targets = Array.from(new Set([clickTarget, el].filter(Boolean)));
    try {
      if (typeof el.focus === "function") el.focus({ preventScroll: true });
    } catch (_) {}
    targets.forEach((target) => {
      try {
        target.dispatchEvent(new PointerEvent("pointerover", { ...mouseOpts, pointerId: 1, pointerType: "mouse", isPrimary: true }));
        target.dispatchEvent(new PointerEvent("pointerenter", { ...mouseOpts, pointerId: 1, pointerType: "mouse", isPrimary: true }));
        target.dispatchEvent(new MouseEvent("mouseover", plainMouseOpts));
        target.dispatchEvent(new MouseEvent("mousemove", plainMouseOpts));
        target.dispatchEvent(new PointerEvent("pointerdown", { ...mouseOpts, pointerId: 1, pointerType: "mouse", isPrimary: true }));
        target.dispatchEvent(new MouseEvent("mousedown", mouseOpts));
        target.dispatchEvent(new PointerEvent("pointerup", { ...plainMouseOpts, pointerId: 1, pointerType: "mouse", isPrimary: true }));
        target.dispatchEvent(new MouseEvent("mouseup", plainMouseOpts));
        target.dispatchEvent(new MouseEvent("click", plainMouseOpts));
      } catch (_) {}
    });
    try {
      if (typeof clickTarget.click === "function") clickTarget.click();
      else if (typeof el.click === "function") el.click();
    } catch (_) {}
    return { ok: true, reason: `点击命中 ${describeElement(clickTarget)}` };
  }

  function hoverElement(el) {
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const rect = el.getBoundingClientRect();
    const cx = rect.left + Math.max(1, rect.width / 2);
    const cy = rect.top + Math.max(1, rect.height / 2);
    const opts = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy };
    ["mouseover", "mouseenter", "mousemove"].forEach((type) => {
      el.dispatchEvent(new MouseEvent(type, opts));
    });
  }

  function readCookie(name) {
    const prefix = `${name}=`;
    return document.cookie.split(";").map((s) => s.trim()).find((s) => s.startsWith(prefix))?.slice(prefix.length) || "";
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

async function liveFavoriteInRecommendPool(options) {
  try {
  const logs = [];
  const rawLimitText = String((options || {}).limit ?? "").trim();
  const rawLimit = rawLimitText ? Number(rawLimitText) : 10;
  const limit = Math.max(1, Math.min(100, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 10));
  const totalTarget = Math.max(limit, Math.min(100, Number((options || {}).totalTarget || limit) || limit));
  const baseDone = Math.max(0, Number((options || {}).baseDone || 0) || 0);
  const baseSuccess = Math.max(0, Number((options || {}).baseSuccess || 0) || 0);
  const baseFailed = Math.max(0, Number((options || {}).baseFailed || 0) || 0);
  const basePending = Math.max(0, Number((options || {}).basePending || 0) || 0);
  const batchIndex = Math.max(1, Number((options || {}).batch || 1) || 1);
  const externalProcessedKeys = Array.isArray((options || {}).processedKeys)
    ? (options || {}).processedKeys.map((key) => String(key || "")).filter(Boolean)
    : [];
  const filterConfig = ((options || {}).filterConfig) || {};
  const targetJob = normalizeTargetJobInPage((options || {}).targetJob || null);
  let lastLiveGreetClickAt = 0;
  let nextLiveGreetClickAt = 0;
  let cachedRecommendScrollTarget = null;
  const maxPages = Math.max(1, Math.min(10, Number(filterConfig.maxPages || 6) || 6));
  const baseResult = () => ({
    liveMode: true,
    url: location.href,
    isRecommendFrame: location.pathname.includes("/web/frame/recommend"),
    scanned: 0,
    eligible: 0
  });
  function emitLiveProgress(payload) {
    try {
      if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) return;
      chrome.runtime.sendMessage({
        type: "LIVE_PROGRESS",
        data: {
          total: totalTarget,
          ...payload
        }
      }, () => {
        try {
          void chrome.runtime.lastError;
        } catch (_) {}
      });
    } catch (_) {}
  }
  async function shouldStopLiveRun() {
    try {
      if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return false;
      const data = await chrome.storage.local.get("favoriteHelperStopRequested");
      return !!data.favoriteHelperStopRequested;
    } catch (_) {
      return false;
    }
  }
  const stoppedResult = (partial = {}) => ({
    stopped: true,
    reason: "用户停止",
    success: 0,
    failed: 0,
    pending: 0,
    done: 0,
    scanned: 0,
    eligible: 0,
    processedKeys: [],
    ...partial
  });
  const blockers = detectBlockers();
  if (!location.href.includes("zhipin.com")) {
    return { ...baseResult(), ok: false, reason: `不是 BOSS 页面: ${location.href}`, logs };
  }
  if (blockers.length) {
    return { ...baseResult(), ok: false, blocked: true, reason: `页面需要人工处理: ${blockers.join(", ")}`, logs };
  }
  if (!isRecommendPage()) {
    return {
      ...baseResult(),
      ok: false,
      reason: `当前不是推荐牛人页: ${location.pathname}`,
      logs
    };
  }

  const jobId = currentRecommendJobId();
  if (targetJob && targetJob.jobId && jobId && targetJob.jobId !== jobId) {
    logs.push(`目标岗位校验失败: 当前 jobId=${jobId}, 目标 jobId=${targetJob.jobId}`);
    return { ...baseResult(), ok: false, blocked: true, reason: "当前推荐页不是所选目标岗位，请重新读取岗位并选择", logs };
  }
  if (targetJob && !targetJob.jobId && (targetJob.city || targetJob.title)) {
    const pageText = normalizeText(document.body ? document.body.innerText || "" : "");
    const cityOk = !targetJob.city || pageText.includes(targetJob.city);
    const titleOk = !targetJob.title || pageText.includes(targetJob.title);
    if ((targetJob.city && !cityOk) || (!targetJob.city && targetJob.title && !titleOk)) {
      logs.push(`目标岗位校验失败: 页面未包含 ${targetJob.city || ""} ${targetJob.title || ""}`);
      return { ...baseResult(), ok: false, blocked: true, reason: "当前推荐页不像所选目标岗位，请重新读取岗位并选择", logs };
    }
  }

  logs.push(`实时模式 jobId=${jobId || "未发现"} mode=DOM`);
  const runResult = await scanAndGreetVisibleCandidates(filterConfig, logs);

  return {
    ok: runResult.success > 0,
    blocked: !!runResult.blocked,
    reason: runResult.reason || "",
    success: runResult.success,
    failed: runResult.failed,
    pending: runResult.pending,
    done: runResult.done,
    needsRefresh: !!runResult.needsRefresh,
    processedKeys: runResult.processedKeys || [],
    liveMode: true,
    scanned: runResult.scanned,
    eligible: runResult.eligible,
    url: location.href,
    isRecommendFrame: location.pathname.includes("/web/frame/recommend"),
    logs
  };

  async function scanAndGreetVisibleCandidates(cfg, logsOut) {
    let success = 0;
    let failed = 0;
    let pending = 0;
    let done = 0;
    let scanned = 0;
    let eligible = 0;
    let noNewRounds = 0;
    const processed = new Set(externalProcessedKeys);
    const localProcessedKeys = [];
    const rejectStats = {};
    const configuredMaxScrolls = Math.max(0, Number(cfg.maxDomScrolls || 0) || 0);
    const scaledMaxScrolls = Math.max(200, limit * 30);
    const maxScrolls = Math.max(10, Math.min(3000, Math.max(configuredMaxScrolls, scaledMaxScrolls)));
    const progressText = () => `${baseSuccess + success}/${totalTarget}`;
    const pushProgress = (message, currentName = "") => {
      emitLiveProgress({
        done: baseDone + done,
        success: baseSuccess + success,
        failed: baseFailed + failed,
        pending: basePending + pending,
        currentName,
        message
      });
    };

    if (await shouldStopLiveRun()) {
      logsOut.push("收到停止请求，已停止实时筛选");
      return stoppedResult({ logs, success, failed, pending, done, scanned, eligible, processedKeys: localProcessedKeys });
    }

    const clearedAtStart = await tryCloseDetailPanel();
    if (!clearedAtStart) {
      pushProgress("实时暂停：请先关闭残留详情弹窗");
      return {
        blocked: true,
        reason: "残留详情弹窗/iframe 无法自动关闭，请手动关闭后重试",
        logs,
        success,
        failed,
        pending,
        done,
        scanned,
        eligible
      };
    }
    const shouldStartAtTop = batchIndex <= 1
      && baseDone === 0
      && baseSuccess === 0
      && externalProcessedKeys.length === 0;
    if (shouldStartAtTop) {
      scrollRecommendListToTop();
      await sleep(320);
    } else {
      await sleep(90);
    }
    pushProgress(`实时打招呼中：已检查 ${baseDone + done} 人，成功 ${progressText()}`);

    for (let round = 0; success < limit && round <= maxScrolls; round += 1) {
      if (await shouldStopLiveRun()) {
        logsOut.push("收到停止请求，已停止实时筛选");
        return stoppedResult({ logs, success, failed, pending, done, scanned, eligible, processedKeys: localProcessedKeys });
      }
      const shouldLogRound = round < 5 || round % 10 === 0;
      const candidates = collectDomRecommendCandidates(cfg, logsOut, shouldLogRound, processed);
      const visibleQueue = candidates.filter((item) => !processed.has(candidateDedupeKey(item)));
      const processedSeen = Number(candidates.processedCardCount || 0);
      const processedOnlyRound = (candidates.length > 0 || processedSeen > 0) && visibleQueue.length === 0;
      const blankRound = candidates.length === 0 && processedSeen === 0;
      if (shouldLogRound || visibleQueue.length) {
        logsOut.push(`DOM实时轮次 ${round + 1}: 当前视口 ${candidates.length} 张候选卡片，未处理 ${visibleQueue.length} 张，已检查 ${baseDone + done} 人，成功 ${progressText()}`);
      }
      if ((shouldLogRound || visibleQueue.length) && candidates.length) {
        logsOut.push(`DOM实时轮次 ${round + 1}: 视口顺序 ${candidates.map((item) => item.name).slice(0, 12).join(" / ")}`);
      }
      if (processedOnlyRound && shouldLogRound) {
        logsOut.push(`DOM实时轮次 ${round + 1}: 当前视口候选人均已处理，快速滚动跳过`);
      }
      pushProgress(`实时轮次 ${round + 1}：已检查 ${baseDone + done} 人，成功 ${progressText()}`);

      let processedThisRound = 0;
      for (const candidate of visibleQueue) {
        if (success >= limit) break;
        if (await shouldStopLiveRun()) {
          logsOut.push("收到停止请求，已停止实时筛选");
          return stoppedResult({ logs, success, failed, pending, done, scanned, eligible, processedKeys: localProcessedKeys });
        }
        const key = candidateDedupeKey(candidate);
        if (processed.has(key)) continue;
        processed.add(key);
        localProcessedKeys.push(key);
        markCandidateCardProcessed(candidate.card, key);
        done += 1;
        scanned += 1;
        processedThisRound += 1;

        if (!candidate.result || !candidate.result.eligible) {
          const reason = candidate.result ? candidate.result.reason : "未通过筛选";
          rememberRejectReason(rejectStats, reason);
          logsOut.push(`${candidate.name}: 筛选未通过 - ${reason}`);
          if (done <= 8 || done % 15 === 0) {
            logsOut.push(`${candidate.name}: 筛选文本 len=${normalizeText(candidate.text || "").length} "${normalizeText(candidate.text || "").slice(0, 120)}"`);
          }
          pushProgress(`已检查 ${baseDone + done} 人，成功 ${progressText()}`, candidate.name);
          continue;
        }
        eligible += 1;

        if (detectBlockers().length) {
          pushProgress(`实时暂停：页面需要人工处理`, candidate.name);
          return { blocked: true, reason: `页面需要人工处理: ${detectBlockers().join(", ")}`, logs, success, failed, pending, done, scanned, eligible, processedKeys: localProcessedKeys };
        }
        if (await shouldStopLiveRun()) {
          logsOut.push("收到停止请求，已停止实时筛选");
          return stoppedResult({ logs, success, failed, pending, done, scanned, eligible, processedKeys: localProcessedKeys });
        }

        pushProgress(`正在打招呼 ${candidate.name}（已检查 ${baseDone + done} 人，成功 ${progressText()}）`, candidate.name);
        logsOut.push(`${candidate.name}: 符合 - ${candidate.result.summary}`);
        const greet = await greetDomCandidate(candidate);
        if (greet.stopped) {
          logsOut.push(`${candidate.name}: 已停止 - ${greet.reason || "用户停止"}`);
          return stoppedResult({ logs, success, failed, pending, done, scanned, eligible, processedKeys: localProcessedKeys });
        }
        if (greet.blocked) {
          logsOut.push(`${candidate.name}: 暂停 - ${greet.reason}`);
          pushProgress(`实时暂停：${candidate.name}`, candidate.name);
          return { blocked: true, reason: greet.reason, logs, success, failed, pending, done, scanned, eligible, processedKeys: localProcessedKeys };
        }
        if (greet.ok) {
          success += 1;
          logsOut.push(`${candidate.name}: 打招呼成功 - ${greet.detail || greet.method || greet.reason || ""}`);
        } else if (greet.pendingVerify) {
          pending += 1;
          logsOut.push(`${candidate.name}: 打招呼待核验 - ${greet.reason || ""}`);
        } else {
          failed += 1;
          logsOut.push(`${candidate.name}: 打招呼失败 - ${greet.reason || "未知"}`);
          if (greet.detail) logsOut.push(`${candidate.name}: ${greet.detail}`);
        }
        pushProgress(`已检查 ${baseDone + done} 人：成功 ${progressText()}，失败 ${baseFailed + failed}，待核验 ${basePending + pending}`, candidate.name);
        await sleep(80 + Math.floor(Math.random() * 140));
      }

      if (success >= limit) break;
      if (Object.keys(rejectStats).length) {
        logsOut.push(`筛选未通过统计: ${formatRejectStats(rejectStats)}`);
      }
      if (processedThisRound === 0) {
        noNewRounds += 1;
      } else {
        noNewRounds = 0;
      }
      pushProgress(`继续扫描推荐列表：已检查 ${baseDone + done} 人，成功 ${progressText()}`);
      if (await shouldStopLiveRun()) {
        logsOut.push("收到停止请求，已停止实时筛选");
        return stoppedResult({ logs, success, failed, pending, done, scanned, eligible, processedKeys: localProcessedKeys });
      }
      const moved = scrollRecommendList();
      if (!moved && noNewRounds >= 2) {
        logsOut.push(`推荐列表已到底且没有新候选人：已检查 ${baseDone + done} 人，成功 ${progressText()}`);
        return { success, failed, pending, done, scanned, eligible, needsRefresh: success < limit, processedKeys: localProcessedKeys };
      }
      if (moved && blankRound && noNewRounds >= 8) {
        logsOut.push(`推荐列表连续 ${noNewRounds} 轮未识别到候选卡片，切换刷新补扫`);
        return { success, failed, pending, done, scanned, eligible, needsRefresh: success < limit, processedKeys: localProcessedKeys };
      }
      await sleep(moved ? (processedOnlyRound ? 35 : 160 + Math.floor(Math.random() * 100)) : 60);
    }

    if (success < limit) {
      logsOut.push(`实时打招呼未凑满目标：已检查 ${baseDone + done} 人，成功 ${progressText()}，推荐池可能已无更多可处理候选人`);
    }
    pushProgress(`实时打招呼完成：已检查 ${baseDone + done} 人，成功 ${progressText()}`);
    return { success, failed, pending, done, scanned, eligible, needsRefresh: success < limit, processedKeys: localProcessedKeys };
  }

  function rememberRejectReason(stats, reason) {
    const text = normalizeText(reason || "未通过筛选");
    const buckets = [
      [/学历关键词未命中/, "学历未命中"],
      [/未找到英语能力关键词/, "英语未命中"],
      [/分数 .*低于阈值/, "英语分数低"],
      [/年龄 .* </, "年龄低于下限"],
      [/年龄 .* >/, "年龄超限"],
      [/未找到年龄信息|年龄无法解析/, "年龄无法确认"]
    ];
    const found = buckets.find(([pattern]) => pattern.test(text));
    const key = found ? found[1] : text.slice(0, 28);
    stats[key] = (stats[key] || 0) + 1;
  }

  function formatRejectStats(stats) {
    return Object.entries(stats)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([key, count]) => `${key} ${count}`)
      .join("; ");
  }

  function collectDomRecommendCandidates(cfg, logsOut, logDetails = true, processedSet = null) {
    const out = [];
    let processedCardCount = 0;
    const seenCards = new Set();
    const seenNames = new Set();
    const cards = findCandidateCardsByText();
    if (logDetails) logsOut.push(`DOM文本候选卡片: ${cards.length} 张`);
    for (const card of cards) {
      if (seenCards.has(card)) continue;
      if (isMarkedProcessedCard(card)) {
        processedCardCount += 1;
        continue;
      }
      if (isInsideOpenedDetailOverlay(card)) continue;
      if (!isInCurrentViewport(card)) continue;
      seenCards.add(card);
      const text = candidateCardText(card);
      const name = extractCandidateNameFromCard(card, text) || `候选人${out.length + 1}`;
      const key = `${name}|${text.slice(0, 80)}`;
      if (processedSet && processedSet.has(candidateDedupeKey({ name, text, card }))) {
        processedCardCount += 1;
        markCandidateCardProcessed(card, key);
        continue;
      }
      if (seenNames.has(key)) continue;
      seenNames.add(key);
      const button = findGreetButton(card);
      const result = evaluateCandidate({ text }, cfg);
      out.push({ name, text, card, button, result, detail: describeCard(card, text) });
    }

    const greetButtons = (out.length || cards.length) ? [] : findPageGreetButtons();
    if (logDetails) logsOut.push(`DOM打招呼按钮候选: ${greetButtons.length} 个`);

    for (const button of greetButtons) {
      const card = findCandidateCardForGreetButtonLive(button);
      if (!card || seenCards.has(card)) continue;
      if (isMarkedProcessedCard(card)) {
        processedCardCount += 1;
        continue;
      }
      if (isInsideOpenedDetailOverlay(card)) continue;
      if (!isInCurrentViewport(card)) continue;
      seenCards.add(card);
      const text = candidateCardText(card);
      if (!text || text.length < 12) continue;
      const name = extractCandidateNameFromCard(card, text) || `候选人${out.length + 1}`;
      const key = `${name}|${text.slice(0, 80)}`;
      if (processedSet && processedSet.has(candidateDedupeKey({ name, text, card }))) {
        processedCardCount += 1;
        markCandidateCardProcessed(card, key);
        continue;
      }
      if (seenNames.has(key)) continue;
      seenNames.add(key);
      const result = evaluateCandidate({ text }, cfg);
      out.push({
        name,
        text,
        card,
        button,
        result,
        detail: describeCard(card, text)
      });
    }

    const result = dedupeDomCandidates(out);
    result.processedCardCount = processedCardCount;
    return result;
  }

  function candidateCardText(card) {
    const text = normalizeText(card ? card.innerText || card.textContent || "" : "");
    if (text.length >= 90 && /岁|本科|硕士|博士|大专|经验|求职|期望|优势/.test(text)) return text;
    const expanded = findLargerCandidateTextScope(card);
    if (!expanded || expanded === card) return text;
    const expandedText = normalizeText(expanded.innerText || expanded.textContent || "");
    if (expandedText.length > text.length && expandedText.length <= 2200) return expandedText;
    return text;
  }

  function findLargerCandidateTextScope(card) {
    if (!card) return null;
    let best = card;
    let bestScore = 0;
    let node = card;
    for (let depth = 0; node && node !== document.body && depth < 6; depth += 1, node = node.parentElement) {
      if (!isVisibleLoose(node)) continue;
      if (isNavigationOrFilterElement(node)) continue;
      if (isInsideOpenedDetailOverlay(node)) continue;
      const rect = node.getBoundingClientRect();
      if (!isInCurrentViewport(node)) continue;
      if (rect.width < 260 || rect.height < 70) continue;
      if (rect.height > Math.max(620, window.innerHeight * 0.9)) continue;
      const text = normalizeText(node.innerText || node.textContent || "");
      if (text.length < 40 || text.length > 2200) continue;
      let score = 0;
      if (/岁|本科|硕士|博士|大专/.test(text)) score += 30;
      if (/期望|优势|工作经历|教育经历|求职/.test(text)) score += 35;
      if (/英语|雅思|托福|六级|四级|专四|专八|海外|双语|翻译/.test(text)) score += 18;
      if (extractCandidateNameFromCard(node, text)) score += 12;
      score -= depth * 3;
      if (score > bestScore) {
        best = node;
        bestScore = score;
      }
    }
    return bestScore >= 45 ? best : card;
  }

  function findPageGreetButtons() {
    const selectors = [
      "button",
      "a",
      "span",
      "[role='button']",
      "[title]",
      "[aria-label]",
      "[class*='btn-greet']",
      "[class*='button-chat']",
      "[class*='greet']",
      "[class*='chat']"
    ].join(",");
    const seen = new Set();
    const out = [];
    document.querySelectorAll(selectors).forEach((el) => {
      const target = el.closest("button,a,[role='button']") || el;
      if (seen.has(target)) return;
      seen.add(target);
      if (!isVisibleLoose(target)) return;
      if (isNavigationOrFilterElement(target)) return;
      if (!isClearLiveGreetButton(target)) return;
      out.push(target);
    });
    return out;
  }

  function findCandidateCardForGreetButtonLive(button) {
    let best = null;
    let bestScore = 0;
    let node = button;
    for (let depth = 0; node && node !== document.body && depth < 10; depth += 1, node = node.parentElement) {
      if (!isVisibleLoose(node)) continue;
      if (isNavigationOrFilterElement(node)) continue;
      const rect = node.getBoundingClientRect();
      if (!isInCurrentViewport(node)) continue;
      if (rect.width < 220 || rect.height < 54) continue;
      if (rect.height > Math.max(620, window.innerHeight * 0.88)) continue;
      const text = normalizeText(node.innerText || node.textContent || "");
      if (text.length < 20 || text.length > 2200) continue;
      let score = 0;
      if (/岁|本科|硕士|博士|大专|经验|求职|期望|在线|活跃|刚刚|沟通|简历|优势/.test(text)) score += 55;
      if (/打招呼|沟通|立即沟通/.test(text)) score += 20;
      if (extractCandidateNameFromCard(node, text)) score += 25;
      if (rect.width >= 260 && rect.height >= 80) score += 12;
      score -= depth * 4;
      score -= Math.max(0, Math.floor((rect.height - 280) / 40));
      if (score > bestScore) {
        best = node;
        bestScore = score;
      }
    }
    return bestScore >= 55 ? best : null;
  }

  async function greetDomCandidate(candidate) {
    if (await shouldStopLiveRun()) {
      return { ok: false, stopped: true, reason: "用户停止" };
    }
    const cleared = await tryCloseDetailPanel();
    if (!cleared) {
      return {
        ok: false,
        blocked: true,
        reason: "残留详情弹窗/iframe 无法自动关闭，请手动关闭后重试"
      };
    }
    const card = candidate.card;
    if (!card || !document.contains(card)) {
      return { ok: false, reason: "候选卡片已从页面移除", detail: candidate.detail || "" };
    }
    const detailResult = await greetFromCandidateDetail(card, candidate);
    if (detailResult.stopped) return detailResult;
    if (detailResult.blocked || detailResult.ok || detailResult.pendingVerify) {
      return {
        ...detailResult,
        detail: `${candidate.detail || ""}; ${detailResult.detail || ""}`
      };
    }
    return {
      ok: false,
      reason: detailResult.reason || "DOM候选卡片和详情内均未找到可信沟通按钮",
      detail: `${candidate.detail || ""}; ${detailResult.detail || ""}; ${describeClickableSamples(card)}`
    };
  }

  async function greetFromCandidateDetail(card, candidate) {
    if (await shouldStopLiveRun()) {
      return { ok: false, stopped: true, reason: "用户停止" };
    }
    await tryCloseDetailPanel();
    const opener = findDetailOpenTarget(card);
    if (!opener) {
      return {
        ok: false,
        reason: "推荐卡片未找到可安全打开详情的位置",
        detail: "详情打开目标: 无"
      };
    }

    const beforeUrl = location.href;
    const openerInfo = describeElement(opener);
    const openClick = await clickCandidateCardBody(card, opener, candidate);
    if (!openClick.ok) {
      return {
        ok: false,
        reason: "未能安全点击候选人卡片打开详情",
        detail: `详情打开目标: ${openerInfo}; ${openClick.reason || ""}`
      };
    }

    const deadline = Date.now() + 4200;
    let lastDetail = "";
    let detailCheckedNoCoworker = false;
    while (Date.now() < deadline) {
      if (await shouldStopLiveRun()) {
        await tryCloseDetailPanel();
        return { ok: false, stopped: true, reason: "用户停止" };
      }
      const recoverableDialog = await closeRecoverableLiveGreetDialog();
      if (recoverableDialog.found) {
        await tryCloseDetailPanel();
        if (recoverableDialog.closed) {
          return { ok: false, reason: `${recoverableDialog.reason}; 已自动关闭弹窗` };
        }
        return { ok: false, blocked: true, reason: `${recoverableDialog.reason}; 未找到可自动关闭按钮，请手动关闭弹窗` };
      }
      const blockers = detectBlockers();
      if (blockers.length) {
        return { ok: false, blocked: true, reason: `页面需要人工处理: ${blockers.join(", ")}` };
      }

      if (detailCheckedNoCoworker) {
        const inlineButton = findGreetButton(card);
        if (inlineButton && isClearLiveGreetButton(inlineButton)) {
          const clickedInfo = describeElement(inlineButton);
          const click = await clickLiveGreetButton(inlineButton) || { ok: true, reason: clickedInfo };
          if (click.stopped) {
            await tryCloseDetailPanel();
            return { ok: false, stopped: true, reason: "用户停止" };
          }
          if (!click.ok) {
            return {
              ok: false,
              reason: `点击沟通按钮失败: ${click.reason || "未知"}`,
              detail: `详情打开目标: ${openerInfo}; ${clickedInfo}`
            };
          }
          const confirm = await waitForGreetConfirm(card, inlineButton, beforeUrl, click.reason || clickedInfo);
          await tryCloseDetailPanel();
          return confirm.ok || confirm.blocked || confirm.pendingVerify
            ? { ...confirm, method: "详情展开后卡片DOM", detail: `详情打开目标: ${openerInfo}; ${clickedInfo}; ${confirm.detail || ""}` }
            : { ...confirm, detail: `详情打开目标: ${openerInfo}; ${clickedInfo}; ${confirm.detail || ""}` };
        }
      }

      const scope = findOpenedDetailScope(card, beforeUrl);
      if (scope) {
        const verify = verifyDetailScopeForCandidate(scope, candidate);
        if (!verify.ok) {
          lastDetail = `详情范围未确认属于当前候选人: ${verify.reason}; ${describeElement(scope)}`;
          const closedWrongDetail = await tryCloseDetailPanel(scope);
          return {
            ok: false,
            reason: "打开了非当前候选人的详情，已关闭并跳过",
            detail: `详情打开目标: ${openerInfo}; ${lastDetail}; 错误详情关闭=${closedWrongDetail ? "是" : "否"}`
          };
        }
        const coworker = hasRecentCoworkerCommunicationRecord(scope, 7);
        if (coworker.found) {
          await tryCloseDetailPanel(scope);
          return {
            ok: false,
            reason: "同事近7天内沟通过，已跳过",
            detail: `详情打开目标: ${openerInfo}; ${coworker.detail || "发现近7天同事沟通记录"}`
          };
        }
        detailCheckedNoCoworker = true;

        const continuedButton = findContinuedCommunicationButton(scope) || findContinuedCommunicationButton(card);
        if (continuedButton) {
          await tryCloseDetailPanel(scope);
          return {
            ok: false,
            reason: "候选人已沟通过，按钮为继续沟通，已跳过",
            detail: `详情打开目标: ${openerInfo}; 详情范围: ${describeElement(scope)}; ${describeElement(continuedButton)}`
          };
        }

        const button = findGreetButtonInDetailScope(scope) || findGreetButton(card);
        if (button && isClearLiveGreetButton(button)) {
          const clickedInfo = describeElement(button);
          const click = await clickLiveGreetButton(button) || { ok: true, reason: clickedInfo };
          if (click.stopped) {
            await tryCloseDetailPanel(scope);
            return { ok: false, stopped: true, reason: "用户停止" };
          }
          if (!click.ok) {
            return {
              ok: false,
              reason: `点击沟通按钮失败: ${click.reason || "未知"}`,
              detail: `详情打开目标: ${openerInfo}; 详情范围: ${describeElement(scope)}; ${clickedInfo}`
            };
          }
          const confirm = await waitForGreetConfirm(scope, button, beforeUrl, click.reason || clickedInfo);
          await tryCloseDetailPanel(scope);
          return confirm.ok || confirm.blocked || confirm.pendingVerify
            ? { ...confirm, method: "详情DOM", detail: `详情打开目标: ${openerInfo}; 详情范围: ${describeElement(scope)}; ${clickedInfo}; ${confirm.detail || ""}` }
            : { ...confirm, detail: `详情打开目标: ${openerInfo}; 详情范围: ${describeElement(scope)}; ${clickedInfo}; ${confirm.detail || ""}` };
        }
        lastDetail = `详情范围: ${describeElement(scope)}; 详情内未发现可信沟通按钮`;
      }

      await sleep(160);
    }

    await tryCloseDetailPanel();
    return {
      ok: false,
      reason: "详情页/侧栏未发现可信沟通按钮",
      detail: `详情打开目标: ${openerInfo}; ${lastDetail || describeOpenedDetailCandidates(card, beforeUrl)}`
    };
  }

  function findPageFavoriteButtons() {
    const selectors = [
      "button",
      "a",
      "span",
      "[role='button']",
      "[title]",
      "[aria-label]",
      "[class*='favorite']",
      "[class*='collect']",
      "[class*='bookmark']",
      "[class*='star']"
    ];
    const seen = new Set();
    const out = [];
    selectors.forEach((selector) => {
      document.querySelectorAll(selector).forEach((el) => {
        if (seen.has(el)) return;
        seen.add(el);
        if (!isVisible(el)) return;
        if (isNavigationOrFilterElement(el)) return;
        const label = elementLabel(el);
        const className = String(el.className || "");
        const title = String(el.getAttribute("title") || "");
        const aria = String(el.getAttribute("aria-label") || "");
        const positive = label === "收藏"
          || title === "收藏"
          || aria === "收藏"
          || /favorite|collect|bookmark|star|follow|interest/i.test(className)
          || (/icon|svg|btn|button/i.test(className) && /收藏|感兴趣|关注|star|collect|favorite/i.test(`${label} ${title} ${aria} ${className}`));
        const negative = /已收藏|取消收藏|查看全部|暂无|筛选|批量|职位|全部收藏|收藏牛人/.test(label)
          || label.length > 18;
        if (!positive || negative) return;
        out.push(el);
      });
    });
    return out;
  }

  function findCandidateCardForButton(button) {
    let best = null;
    let bestScore = 0;
    let node = button;
    for (let depth = 0; node && node !== document.body && depth < 10; depth += 1, node = node.parentElement) {
      if (!isVisibleLoose(node)) continue;
      if (isNavigationOrFilterElement(node)) continue;
      const rect = node.getBoundingClientRect();
      const text = normalizeText(node.innerText || node.textContent || "");
      if (!isInCurrentViewport(node)) continue;
      if (rect.width < 220 || rect.height < 60) continue;
      if (rect.height > Math.max(560, window.innerHeight * 0.78)) continue;
      if (text.length < 20 || text.length > 1800) continue;
      let score = 0;
      if (/岁|本科|硕士|博士|经验|求职|期望|在线|活跃|刚刚|沟通|简历/.test(text)) score += 50;
      if (/收藏/.test(text) || node.querySelector("[title='收藏'],[aria-label='收藏']")) score += 20;
      if (extractCandidateNameFromCard(node, text)) score += 25;
      if (rect.width >= 260 && rect.height >= 80) score += 15;
      score -= depth * 3;
      score -= Math.max(0, Math.floor((rect.height - 260) / 40));
      if (score > bestScore) {
        best = node;
        bestScore = score;
      }
    }
    return bestScore >= 55 ? best : null;
  }

  function findCandidateCardsByText() {
    const sampled = findCandidateCardsByViewportScan();
    if (sampled.length) return sampled;
    const roots = [
      ...document.querySelectorAll("li, [class*='geek-card'], [class*='card-item'], [class*='card'], [class*='geek-item'], [class*='recommend-item']")
    ].filter(isVisibleLoose);
    const out = [];
    for (const el of roots) {
      if (isInsideOpenedDetailOverlay(el)) continue;
      const rect = el.getBoundingClientRect();
      if (!isInCurrentViewport(el)) continue;
      if (rect.width < 220 || rect.height < 60) continue;
      if (rect.height > Math.max(560, window.innerHeight * 0.78)) continue;
      if (isNavigationOrFilterElement(el)) continue;
      const text = normalizeText(el.innerText || el.textContent || "");
      if (text.length < 20 || text.length > 1800) continue;
      if (!/岁|本科|硕士|博士|经验|求职|期望|在线|活跃|刚刚/.test(text)) continue;
      out.push(el);
    }
    return out;
  }

  function findCandidateCardsByViewportScan() {
    if (!document.elementsFromPoint) return [];
    const viewportW = window.innerWidth || document.documentElement.clientWidth || 0;
    const viewportH = window.innerHeight || document.documentElement.clientHeight || 0;
    if (viewportW < 320 || viewportH < 320) return [];
    const xs = [
      Math.floor(viewportW * 0.32),
      Math.floor(viewportW * 0.48),
      Math.floor(viewportW * 0.66),
      Math.floor(viewportW * 0.82)
    ].filter((x) => x > 80 && x < viewportW - 20);
    const startY = 120;
    const endY = Math.max(startY, viewportH - 80);
    const step = Math.max(54, Math.min(112, Math.floor(viewportH / 8)));
    const seen = new Set();
    const out = [];

    for (let y = startY; y <= endY; y += step) {
      for (const x of xs) {
        const stack = document.elementsFromPoint(x, y).slice(0, 8);
        for (const el of stack) {
          const card = findCandidateScopeFromPoint(el);
          if (!card || seen.has(card)) continue;
          seen.add(card);
          out.push(card);
        }
      }
    }

    return out.sort((a, b) => {
      const ar = a.getBoundingClientRect();
      const br = b.getBoundingClientRect();
      return ar.top - br.top || ar.left - br.left;
    });
  }

  function findCandidateScopeFromPoint(el) {
    let best = null;
    let bestScore = 0;
    for (let node = el, depth = 0; node && node !== document.body && depth < 8; depth += 1, node = node.parentElement) {
      if (!isVisibleLoose(node)) continue;
      if (isInsideOpenedDetailOverlay(node)) continue;
      const rect = node.getBoundingClientRect();
      if (!isInCurrentViewport(node)) continue;
      if (rect.width < 220 || rect.height < 60) continue;
      if (rect.height > Math.max(560, window.innerHeight * 0.78)) continue;
      if (isNavigationOrFilterElement(node)) continue;
      const text = normalizeText(node.innerText || node.textContent || "");
      if (text.length < 20 || text.length > 1800) continue;
      if (!isCandidateCardText(text)) continue;
      let score = 0;
      if (/岁|本科|硕士|博士|大专/.test(text)) score += 30;
      if (/经验|求职|期望|优势|活跃|沟通|简历/.test(text)) score += 28;
      if (extractCandidateNameFromCard(node, text)) score += 20;
      if (rect.width >= 520 && rect.height >= 90) score += 15;
      score -= depth * 4;
      score -= Math.max(0, Math.floor((rect.height - 260) / 40));
      if (score > bestScore) {
        best = node;
        bestScore = score;
      }
    }
    return bestScore >= 52 ? best : null;
  }

  function isCandidateCardText(text) {
    const value = normalizeText(text || "");
    if (!/岁|本科|硕士|博士|大专|经验|求职|期望|在线|活跃|刚刚/.test(value)) return false;
    if (/职位管理|推荐牛人|搜索|牛人管理|招聘规范|我的客服|筛选|沟通状态|求职意向/.test(value) && value.length > 260) return false;
    return true;
  }

  function markCandidateCardProcessed(card, key) {
    if (!card) return;
    const rect = card.getBoundingClientRect ? card.getBoundingClientRect() : null;
    if (!rect || rect.width < 220 || rect.height < 50 || rect.height > 420) return;
    try {
      card.__bossHelperProcessedKey = key || "1";
      if (card.dataset) card.dataset.bossHelperProcessed = "1";
    } catch (_) {}
  }

  function isMarkedProcessedCard(el) {
    if (!el) return false;
    for (let node = el; node && node !== document.body; node = node.parentElement) {
      const rect = node.getBoundingClientRect ? node.getBoundingClientRect() : null;
      const isCardSized = rect && rect.width >= 220 && rect.height >= 50 && rect.height <= 420;
      if (isCardSized && (node.__bossHelperProcessedKey || (node.dataset && node.dataset.bossHelperProcessed === "1"))) {
        return true;
      }
      if (!isCardSized && rect && rect.height > 620) break;
    }
    return false;
  }

  async function favoriteDomCandidate(candidate) {
    if (await shouldStopLiveRun()) {
      return { ok: false, stopped: true, reason: "用户停止" };
    }
    const cleared = await tryCloseDetailPanel();
    if (!cleared) {
      return {
        ok: false,
        blocked: true,
        reason: "残留详情弹窗/iframe 无法自动关闭，请手动关闭后重试"
      };
    }
    const card = candidate.card;
    if (!card || !document.contains(card)) {
      return { ok: false, reason: "候选卡片已从页面移除", detail: candidate.detail || "" };
    }
    const already = findConfirmElementIn(card);
    if (already) {
      return {
        ok: true,
        already: true,
        method: "DOM已收藏",
        detail: `${candidate.detail || ""}; ${describeElement(already)}`
      };
    }
    const detailResult = await favoriteFromCandidateDetail(card, candidate);
    if (detailResult.stopped) return detailResult;
    if (detailResult.blocked || detailResult.ok || detailResult.pendingVerify) {
      return {
        ...detailResult,
        detail: `${candidate.detail || ""}; ${detailResult.detail || ""}`
      };
    }
    return {
      ok: false,
      reason: detailResult.reason || "DOM候选卡片和详情内均未找到可信收藏按钮",
      detail: `${candidate.detail || ""}; ${describeRightIconCandidates(card)}; ${detailResult.detail || ""}; ${describeClickableSamples(card)}`
    };
  }

  async function favoriteFromCandidateDetail(card, candidate) {
    if (await shouldStopLiveRun()) {
      return { ok: false, stopped: true, reason: "用户停止" };
    }
    await tryCloseDetailPanel();
    const opener = findDetailOpenTarget(card);
    if (!opener) {
      return {
        ok: false,
        reason: "推荐卡片无收藏入口，且未找到可安全打开详情的位置",
        detail: "详情打开目标: 无"
      };
    }

    const beforeUrl = location.href;
    const openerInfo = describeElement(opener);
    const openClick = await clickCandidateCardBody(card, opener, candidate);
    if (!openClick.ok) {
      return {
        ok: false,
        reason: "未能安全点击候选人卡片打开详情",
        detail: `详情打开目标: ${openerInfo}; ${openClick.reason || ""}`
      };
    }

    const deadline = Date.now() + 3600;
    let lastDetail = "";
    let detailCheckedNoCoworker = false;
    while (Date.now() < deadline) {
      if (await shouldStopLiveRun()) {
        await tryCloseDetailPanel();
        return { ok: false, stopped: true, reason: "用户停止" };
      }
      const blockers = detectBlockers();
      if (blockers.length) {
        return { ok: false, blocked: true, reason: `页面需要人工处理: ${blockers.join(", ")}` };
      }

      const inlineAlready = findConfirmElementIn(card);
      if (inlineAlready) {
        return {
          ok: true,
          already: true,
          method: "详情/卡片已收藏",
          detail: `详情打开目标: ${openerInfo}; ${describeElement(inlineAlready)}`
        };
      }

      if (detailCheckedNoCoworker) {
        const inlineButton = await findFavoriteButtonInCardLive(card);
        if (inlineButton) {
          const clickedInfo = describeElement(inlineButton);
          clickElement(inlineButton);
          const confirm = await waitForCardConfirm(card);
          await tryCloseDetailPanel();
          if (confirm.blocked) return confirm;
          if (confirm.ok) {
            return {
              ok: true,
              method: "详情展开后卡片DOM",
              detail: `详情打开目标: ${openerInfo}; ${clickedInfo}`
            };
          }
          return {
            ok: false,
            reason: confirm.reason || "详情展开后点击收藏未看到确认态",
            detail: `详情打开目标: ${openerInfo}; ${clickedInfo}`
          };
        }
      }

      const scope = findOpenedDetailScope(card, beforeUrl);
      if (scope) {
        const verify = verifyDetailScopeForCandidate(scope, candidate);
        if (!verify.ok) {
          lastDetail = `详情范围未确认属于当前候选人: ${verify.reason}; ${describeElement(scope)}`;
          const closedWrongDetail = await tryCloseDetailPanel(scope);
          return {
            ok: false,
            reason: "打开了非当前候选人的详情，已关闭并跳过",
            detail: `详情打开目标: ${openerInfo}; ${lastDetail}; 错误详情关闭=${closedWrongDetail ? "是" : "否"}`
          };
        }
        const coworker = hasRecentCoworkerCommunicationRecord(scope, 7);
        if (coworker.found) {
          await tryCloseDetailPanel(scope);
          return {
            ok: false,
            reason: "同事近7天内沟通过，已跳过",
            detail: `详情打开目标: ${openerInfo}; ${coworker.detail || "发现近7天同事沟通记录"}`
          };
        }
        detailCheckedNoCoworker = true;
        const already = findConfirmElementIn(scope);
        if (already) {
          await tryCloseDetailPanel(scope);
          return {
            ok: true,
            already: true,
            method: "详情已收藏",
            detail: `详情打开目标: ${openerInfo}; 详情范围: ${describeElement(scope)}; ${describeElement(already)}`
          };
        }

        const button = findFavoriteButtonInDetailScope(scope) || findFavoriteButtonInCard(scope);
        if (button) {
          const clickedInfo = describeElement(button);
          clickElement(button);
          const confirm = await waitForDetailConfirm(scope);
          await tryCloseDetailPanel(scope);
          if (confirm.blocked) return confirm;
          if (confirm.ok) {
            return {
              ok: true,
              method: "详情DOM",
              detail: `详情打开目标: ${openerInfo}; 详情范围: ${describeElement(scope)}; ${clickedInfo}`
            };
          }
          return {
            ok: false,
            reason: confirm.reason || "点击详情收藏后未看到确认态",
            detail: `详情打开目标: ${openerInfo}; 详情范围: ${describeElement(scope)}; ${clickedInfo}`
          };
        }
        lastDetail = `详情范围: ${describeElement(scope)}; 详情内未发现可信收藏按钮`;
      }

      await sleep(160);
    }

    await tryCloseDetailPanel();
    return {
      ok: false,
      reason: "推荐卡片无收藏入口，详情页/侧栏也未发现可信收藏按钮",
      detail: `详情打开目标: ${openerInfo}; ${lastDetail || describeOpenedDetailCandidates(card, beforeUrl)}`
    };
  }

  function findDetailOpenTarget(card) {
    const selectors = [
      ".name",
      "[class*='name']",
      "[class*='geek-name']",
      "[class*='user-name']",
      "[class*='base-info']",
      "[class*='geek-info']",
      "[class*='candidate-info']"
    ];
    for (const selector of selectors) {
      const nodes = Array.from(card.querySelectorAll(selector));
      for (const node of nodes) {
        if (!isVisibleLoose(node)) continue;
        if (isCardActionElement(node)) continue;
        const rect = node.getBoundingClientRect();
        if (rect.width < 10 || rect.height < 10) continue;
        return node;
      }
    }
    const rect = card.getBoundingClientRect();
    const candidates = Array.from(card.querySelectorAll("span,div,p"))
      .filter((el) => isVisibleLoose(el) && !isCardActionElement(el))
      .filter((el) => {
        const r = el.getBoundingClientRect();
        const label = elementLabel(el);
        return r.left < rect.left + rect.width * 0.55
          && r.top < rect.top + rect.height * 0.55
          && r.width >= 24
          && r.height >= 14
          && label.length > 1
          && label.length < 40
          && !/打招呼|沟通|收藏|分析器|进度/.test(label);
      });
    return candidates[0] || null;
  }

  async function clickCandidateCardBody(card, preferred, candidate) {
    card.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    await sleep(160);
    const target = preferred && document.contains(preferred) ? preferred : card;
    const cardRect = card.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    if (cardRect.width <= 0 || cardRect.height <= 0 || targetRect.width <= 0 || targetRect.height <= 0) {
      return { ok: false, reason: "卡片或打开目标不可见" };
    }
    const expectedName = normalizeText(candidate && candidate.name ? candidate.name : "");
    const currentCardText = normalizeText(card.innerText || card.textContent || "");
    if (expectedName && !currentCardText.includes(expectedName)) {
      return {
        ok: false,
        reason: `滚动后卡片已被虚拟列表复用，当前卡片不含姓名 ${expectedName}`
      };
    }
    const cx = Math.min(
      Math.max(targetRect.left + targetRect.width / 2, cardRect.left + 120),
      cardRect.left + Math.max(180, cardRect.width * 0.35)
    );
    const cy = Math.min(
      Math.max(targetRect.top + targetRect.height / 2, cardRect.top + 28),
      cardRect.top + Math.max(42, cardRect.height * 0.45)
    );
    const topElement = document.elementFromPoint(cx, cy);
    if (topElement && !card.contains(topElement) && topElement !== card) {
      return { ok: false, reason: `点击点被其他元素遮挡: ${describeElement(topElement)}` };
    }
    const opts = { bubbles: true, cancelable: true, view: window, button: 0, clientX: cx, clientY: cy };
    ["mouseover", "mousemove", "mousedown", "mouseup", "click"].forEach((type) => {
      target.dispatchEvent(new MouseEvent(type, opts));
      if (target !== card) card.dispatchEvent(new MouseEvent(type, opts));
    });
    return { ok: true, reason: `点击坐标 ${Math.round(cx)},${Math.round(cy)}` };
  }

  function isCardActionElement(el) {
    return !!(el && el.closest && el.closest([
      "[class*='operate']",
      "[class*='action']",
      "[class*='button-chat']",
      "[class*='btn-greet']",
      "[class*='chat-history']",
      "[class*='niurenfenxi']",
      "button"
    ].join(",")));
  }

  function isInsideOpenedDetailOverlay(el) {
    if (!el || !el.closest) return false;
    const overlay = el.closest([
      ".boss-popup",
      ".dialog-container",
      "[class*='drawer']",
      "[class*='popup']",
      "[class*='modal']",
      "[class*='dialog']",
      "[class*='geek-detail']",
      "[class*='resume-detail']",
      "[class*='detail-panel']"
    ].join(","));
    if (!overlay) return false;
    if (!isVisibleLoose(overlay)) return false;
    const text = normalizeText(overlay.innerText || overlay.textContent || "");
    return /其他相似经历的牛人|工作经历|教育经历|个人优势|求职期望|简历|转发|举报|不合适|收藏/.test(text);
  }

  function findOpenedDetailScope(card, beforeUrl) {
    if (location.href !== beforeUrl && document.body && isVisibleLoose(document.body)) {
      return document.body;
    }
    const selectors = [
      ".boss-popup",
      ".dialog-container",
      "[class*='drawer']",
      "[class*='popup']",
      "[class*='modal']",
      "[class*='dialog']",
      "[class*='geek-detail']",
      "[class*='resume-detail']",
      "[class*='detail-panel']",
      "[class*='resume']"
    ];
    let best = null;
    let bestScore = 0;
    for (const selector of selectors) {
      for (const el of document.querySelectorAll(selector)) {
        if (!isVisibleLoose(el)) continue;
        if (el === card || card.contains(el) || el.contains(card)) continue;
        const rect = el.getBoundingClientRect();
        const text = normalizeText(el.innerText || el.textContent || "");
        if (rect.width < 260 || rect.height < 120) continue;
        if (text.length < 40) continue;
        if (!/收藏|工作经历|教育经历|个人优势|求职期望|简历|期望|经历|优势|牛人/.test(text)) continue;
        let score = 0;
        if (/收藏|已收藏|取消收藏/.test(text)) score += 45;
        if (/工作经历|教育经历|个人优势|求职期望|简历/.test(text)) score += 30;
        if (rect.width > 360 && rect.height > 220) score += 20;
        if (score > bestScore) {
          best = el;
          bestScore = score;
        }
      }
    }
    return best;
  }

  function verifyDetailScopeForCandidate(scope, candidate) {
    const scopeText = normalizeText(scope ? scope.innerText || scope.textContent || "" : "");
    const name = normalizeText(candidate && candidate.name ? candidate.name : "");
    if (/其他(?:相似经历|名校毕业|高匹配|推荐)?的牛人/.test(scopeText.slice(0, 120))) {
      return { ok: false, reason: `详情为推荐/相似牛人弹窗; text="${scopeText.slice(0, 80)}"` };
    }
    if (name && scopeText.includes(name)) {
      return { ok: true, reason: `详情含姓名 ${name}` };
    }

    const cardText = normalizeText(candidate && candidate.text ? candidate.text : "");
    const markers = [];
    const age = cardText.match(/\d{1,2}\s*岁/);
    if (age) markers.push(age[0].replace(/\s+/g, ""));
    const degree = cardText.match(/本科|硕士|博士|研究生|大专/);
    if (degree) markers.push(degree[0]);
    const active = cardText.match(/刚刚活跃|今日活跃|3日内活跃|本周活跃|月内活跃|最近关注/);
    if (active) markers.push(active[0]);

    const strongMarkers = markers.filter((marker) => marker && scopeText.includes(marker));
    if (!name && strongMarkers.length >= 2) {
      return { ok: true, reason: `详情命中身份片段 ${strongMarkers.join("/")}` };
    }

    const contentMarkers = extractDetailIdentityMarkers(cardText);
    const matchedContent = contentMarkers.filter((marker) => scopeText.includes(marker));
    const hasDetailActionHeader = /收藏.*转发.*举报.*不合适|收藏.*经历概览/.test(scopeText.slice(0, 160));
    const longMatches = matchedContent.filter((marker) => marker.length >= 5);
    if (hasDetailActionHeader && (matchedContent.length >= 3 || longMatches.length >= 2)) {
      return {
        ok: true,
        reason: `详情命中经历片段 ${matchedContent.slice(0, 5).join("/")}`
      };
    }

    const sample = scopeText.slice(0, 80);
    return {
      ok: false,
      reason: `详情未出现当前姓名${name ? ` ${name}` : ""}; 身份片段 ${strongMarkers.length}/${markers.length}; 经历片段 ${matchedContent.length}/${contentMarkers.length}; text="${sample}"`
    };
  }

  function hasRecentCoworkerCommunicationRecord(scope, days) {
    if (!scope) return { found: false };
    const fullText = normalizeText(scope.innerText || scope.textContent || "");
    const titleIndex = fullText.indexOf("同事沟通进度");
    if (titleIndex < 0) return { found: false };

    const sectionText = fullText.slice(titleIndex, Math.min(fullText.length, titleIndex + 900));
    const beforeTitle = fullText.slice(Math.max(0, titleIndex - 80), titleIndex);
    const hasRecordText = hasCoworkerRecordText(sectionText);
    const onlyLockedPrompt = /合作客户专享|了解同事沟通进度/.test(beforeTitle + sectionText)
      && !hasRecordText;
    if (onlyLockedPrompt) return { found: false };
    if (!hasRecordText) return { found: false };

    const nodes = Array.from(scope.querySelectorAll("div,section,ul,ol,li,p,span"));
    const titleNode = nodes.find((node) => {
      const text = normalizeText(node.innerText || node.textContent || "");
      return text === "同事沟通进度" || /^同事沟通进度$/.test(text);
    });
    const sectionNode = titleNode ? findCommunicationSectionNode(titleNode, scope) : null;
    if (sectionNode) {
      const sectionNodeText = normalizeText(sectionNode.innerText || sectionNode.textContent || "");
      const recent = recentCoworkerCommunicationInText(sectionNodeText, days);
      if (recent.found) {
        return {
          found: true,
          detail: `同事近${days}天内沟通过: ${recent.detail}; ${sectionNodeText.slice(0, 140)}`
        };
      }
      return { found: false };
    }

    const recent = recentCoworkerCommunicationInText(sectionText, days);
    return recent.found
      ? { found: true, detail: `同事近${days}天内沟通过: ${recent.detail}; ${sectionText.slice(0, 140)}` }
      : { found: false };
  }

  function findCommunicationSectionNode(titleNode, scope) {
    let node = titleNode;
    for (let depth = 0; node && node !== scope && depth < 5; depth += 1, node = node.parentElement) {
      const text = normalizeText(node.innerText || node.textContent || "");
      if (text.includes("同事沟通进度") && hasCoworkerRecordText(text)) {
        return node;
      }
    }
    if (titleNode.parentElement) {
      const siblings = Array.from(titleNode.parentElement.children || []);
      const titleIndex = siblings.indexOf(titleNode);
      if (titleIndex >= 0) {
        for (const sibling of siblings.slice(titleIndex, titleIndex + 6)) {
          const text = normalizeText(sibling.innerText || sibling.textContent || "");
          if (/同事沟通进度/.test(text) || hasCoworkerRecordText(text)) {
            return sibling;
          }
        }
      }
    }
    return null;
  }

  function hasCoworkerRecordText(text) {
    return /同事.{0,16}(?:向\s*T\s*A|发起沟通|回复|已沟通|沟通过|发送|联系)|(?:向\s*T\s*A).{0,16}(?:发起沟通|沟通过)|\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2}/i.test(String(text || ""));
  }

  function recentCoworkerCommunicationInText(text, days) {
    text = normalizeText(text || "");
    if (!hasCoworkerRecordText(text)) return { found: false };
    if (/刚刚|刚才|今天|今日|昨天|昨日|前天|本周|这周|近\s*7\s*天|7\s*天内|一周内|周内/.test(text)) {
      return { found: true, detail: "相对时间显示在7天内" };
    }

    const cutoff = Date.now() - Math.max(1, Number(days || 30)) * 24 * 60 * 60 * 1000;
    const dates = extractCommunicationDates(text);
    if (!dates.length) {
      return { found: true, detail: "有沟通记录但未识别到日期，按近期处理" };
    }
    const recent = dates
      .filter((date) => date.getTime() >= cutoff)
      .sort((a, b) => b.getTime() - a.getTime())[0];
    if (!recent) return { found: false };
    return { found: true, detail: `最近沟通 ${formatDateForLog(recent)}` };
  }

  function extractCommunicationDates(text) {
    const out = [];
    const now = new Date();
    const addDate = (year, month, day, hour = 0, minute = 0, assumePast = false) => {
      const date = new Date(Number(year), Number(month) - 1, Number(day), Number(hour) || 0, Number(minute) || 0, 0, 0);
      if (Number.isNaN(date.getTime())) return;
      if (assumePast && date.getTime() > now.getTime() + 24 * 60 * 60 * 1000) {
        date.setFullYear(date.getFullYear() - 1);
      }
      out.push(date);
    };

    String(text || "").replace(/(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:\s+(\d{1,2}):(\d{2}))?/g, (_m, y, mo, d, h, mi) => {
      addDate(y, mo, d, h, mi);
      return _m;
    });
    String(text || "").replace(/(^|[^\d./年-])(\d{1,2})[-/.月](\d{1,2})日?(?:\s+(\d{1,2}):(\d{2}))?/g, (_m, prefix, mo, d, h, mi) => {
      addDate(now.getFullYear(), mo, d, h, mi, true);
      return _m;
    });
    return out;
  }

  function formatDateForLog(date) {
    const pad = (value) => String(value).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  function extractDetailIdentityMarkers(text) {
    const normalized = normalizeText(text);
    const markers = [];
    const stop = /^(面议|期望|优势|工作经历|教育经历|经历概览|刚刚活跃|今日活跃|最近关注|在职|离职|本科|硕士|博士|大专|英语|教师|老师|助教|销售|客服|采购|运营)$/;
    const add = (value) => {
      value = normalizeText(value).replace(/[，。；;、,]/g, "").trim();
      if (!value || value.length < 3 || value.length > 28) return;
      if (stop.test(value)) return;
      if (/^\d{1,2}岁$/.test(value)) return;
      if (!markers.includes(value)) markers.push(value);
    };

    (normalized.match(/(?:19|20)\d{2}(?:\.\d{2})?/g) || []).forEach(add);
    const tokenRe = /[\u4e00-\u9fa5A-Za-z0-9.·（）()/-]{3,28}/g;
    const tokens = normalized.match(tokenRe) || [];
    for (const token of tokens) {
      if (/(公司|大学|学院|学校|机构|中心|平台|教育|科技|电子|咨询|服务|管理|贸易|翻译|设计|研究院|集团|银行|酒店|工作室|有限公司)/.test(token)) {
        add(token);
        continue;
      }
      if (/(英语翻译|英语教师|助教|销售专员|客服专员|采购|店长|运营|人力资源|专员|主管|经理|规划设计|政策研究|市场|公关|广告)/.test(token)) {
        add(token);
      }
    }
    return markers.slice(0, 24);
  }

  function findFavoriteButtonInDetailScope(scope) {
    if (!scope) return null;
    const scopeRect = scope.getBoundingClientRect();
    const selectors = [
      "button",
      "a",
      "span",
      "div",
      "i",
      "svg",
      "[role='button']",
      "[title]",
      "[aria-label]",
      "[class*='favorite']",
      "[class*='collect']",
      "[class*='bookmark']",
      "[class*='star']"
    ];
    const seen = new Set();
    const candidates = [];

    selectors.forEach((selector) => {
      scope.querySelectorAll(selector).forEach((el) => {
        if (seen.has(el)) return;
        seen.add(el);
        if (!isVisible(el)) return;
        const rect = el.getBoundingClientRect();
        const label = elementLabel(el);
        const className = classText(el);
        const meta = `${label} ${className} ${el.getAttribute("title") || ""} ${el.getAttribute("aria-label") || ""}`;
        const exactFavorite = label === "收藏"
          || el.getAttribute("title") === "收藏"
          || el.getAttribute("aria-label") === "收藏";
        const favoriteMeta = /favorite|collect|bookmark|star|follow|interest/i.test(className)
          || /收藏|感兴趣|关注/.test(meta);
        const negative = /已收藏|取消收藏|不感兴趣|不合适|举报|转发|打招呼|沟通|全部收藏|收藏牛人|查看|筛选|批量|职位|chat|greet|report|share/i.test(meta)
          || label.length > 12;
        if ((!exactFavorite && !favoriteMeta) || negative) return;
        if (rect.width < 8 || rect.height < 8 || rect.width > 160 || rect.height > 80) return;

        let score = 0;
        if (exactFavorite) score += 100;
        if (/favorite|collect|bookmark|star/i.test(className)) score += 30;
        if (rect.top <= scopeRect.top + Math.max(180, scopeRect.height * 0.22)) score += 25;
        if (rect.left <= scopeRect.left + Math.max(360, scopeRect.width * 0.45)) score += 10;
        if (/^(button|a)$/i.test(el.tagName)) score += 12;
        if (el.getAttribute("role") === "button") score += 12;
        candidates.push({ el, score });
      });
    });

    candidates.sort((a, b) => b.score - a.score);
    return candidates[0] ? candidates[0].el : null;
  }

  async function waitForDetailConfirm(scope) {
    const started = Date.now();
    while (Date.now() - started < 2800) {
      if (await shouldStopLiveRun()) return { ok: false, stopped: true, reason: "用户停止" };
      if (detectBlockers().length) {
        return { ok: false, blocked: true, reason: `页面需要人工处理: ${detectBlockers().join(", ")}` };
      }
      if (scope) {
        const confirm = findConfirmElementIn(scope);
        if (confirm) return { ok: true, detail: describeElement(confirm) };
      }
      await sleep(140);
    }
    return { ok: false, reason: "点击详情收藏后未看到确认态" };
  }

  async function tryCloseDetailPanel(scope) {
    const overlays = findOpenedDetailOverlays();
    if (!scope && !overlays.length) return true;
    const roots = scope ? [scope, document.body, ...overlays] : [document.body, ...overlays];
    const nodes = [];
    for (const root of roots) {
      if (!root) continue;
      root.querySelectorAll("button,a,span,div,i,svg,[role='button'],[title],[aria-label],[class*='close'],[class*='Close']").forEach((el) => nodes.push(el));
    }
    const close = nodes
      .filter((el) => {
        if (!isVisibleLoose(el)) return false;
        const label = elementLabel(el);
        const cls = classText(el);
        const meta = `${label} ${cls} ${el.getAttribute("title") || ""} ${el.getAttribute("aria-label") || ""}`;
        if (/打招呼|沟通|收藏|举报|转发|不合适|查看|分析器|进度/.test(meta)) return false;
        if (/^(关闭|×|x)$/i.test(label)) return true;
        return /关闭|close|dialog-close|popup-close|icon-close|btn-close/i.test(meta);
      })
      .sort((a, b) => {
        const ar = a.getBoundingClientRect();
        const br = b.getBoundingClientRect();
        return (br.top - ar.top) || (br.left - ar.left);
      })[0];
    if (close) {
      clickElement(close);
      await sleep(220);
    } else {
      pressEscape();
      await sleep(180);
    }
    if (findOpenedDetailOverlays().length) {
      pressEscape();
      await sleep(220);
    }
    return findOpenedDetailOverlays().length === 0;
  }

  function findOpenedDetailOverlays() {
    const selectors = [
      ".boss-popup",
      ".dialog-container",
      "[class*='drawer']",
      "[class*='popup']",
      "[class*='modal']",
      "[class*='dialog']",
      "[class*='geek-detail']",
      "[class*='resume-detail']",
      "[class*='detail-panel']"
    ].join(",");
    return Array.from(document.querySelectorAll(selectors)).filter((el) => {
      if (!isVisibleLoose(el)) return false;
      const rect = el.getBoundingClientRect();
      const text = normalizeText(el.innerText || el.textContent || "");
      if (rect.width < 180 || rect.height < 120) return false;
      return /其他相似经历的牛人|工作经历|教育经历|个人优势|求职期望|简历|转发|举报|不合适|收藏/.test(text)
        || el.querySelector("iframe");
    });
  }

  function pressEscape() {
    const opts = { bubbles: true, cancelable: true, key: "Escape", code: "Escape", keyCode: 27, which: 27 };
    [document, document.body, window].filter(Boolean).forEach((target) => {
      try {
        target.dispatchEvent(new KeyboardEvent("keydown", opts));
        target.dispatchEvent(new KeyboardEvent("keyup", opts));
      } catch (_) {}
    });
  }

  function describeOpenedDetailCandidates(card, beforeUrl) {
    const scopes = [];
    if (location.href !== beforeUrl) scopes.push(`URL已变化: ${location.pathname}`);
    document.querySelectorAll(".boss-popup,.dialog-container,[class*='drawer'],[class*='popup'],[class*='modal'],[class*='dialog'],[class*='detail'],[class*='resume']").forEach((el) => {
      if (!isVisibleLoose(el)) return;
      if (el === card || card.contains(el) || el.contains(card)) return;
      const rect = el.getBoundingClientRect();
      const text = normalizeText(el.innerText || el.textContent || "").slice(0, 60);
      if (rect.width < 160 || rect.height < 80 || text.length < 10) return;
      scopes.push(`<${el.tagName.toLowerCase()}> class="${classText(el).slice(0, 50)}" text="${text}" rect=${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)}x${Math.round(rect.height)}`);
    });
    return `详情候选: ${scopes.slice(0, 6).join(" | ") || "无"}`;
  }

  async function findFavoriteButtonInCardLive(card) {
    const labeled = findFavoriteButtonInCard(card);
    if (labeled) return labeled;

    const icons = collectRightIconCandidates(card);
    const diagnostics = icons.map((icon) => ({ el: icon, context: elementSearchText(icon), tip: "" }));
    card.__bossRightIconDiagnostics = diagnostics;

    for (let i = 0; i < icons.length; i += 1) {
      const icon = icons[i];
      const context = diagnostics[i].context;
      if (isFavoriteLikeText(context) && !isNegativeFavoriteText(context)) return icon;
    }

    for (let i = 0; i < Math.min(icons.length, 5); i += 1) {
      const icon = icons[i];
      hoverElement(icon);
      await sleep(280);
      const tip = collectTooltipText(icon);
      diagnostics[i].tip = tip;
      if (isFavoriteLikeText(tip) && !isNegativeFavoriteText(tip)) return icon;
    }

    return null;
  }

  function collectRightIconCandidates(card) {
    const cardRect = card.getBoundingClientRect();
    const greet = findGreetButton(card);
    const greetRect = greet ? greet.getBoundingClientRect() : null;
    const nodes = Array.from(card.querySelectorAll("svg,i,button,a,[role='button'],[title],[aria-label],[class*='icon'],[class*='btn'],[class*='tool'],[class*='favorite'],[class*='collect'],[class*='bookmark'],[class*='star']"))
      .map((el) => clickableTarget(el, card))
      .filter(Boolean);
    const seen = new Set();
    const out = [];

    for (const el of nodes) {
      if (seen.has(el)) continue;
      seen.add(el);
      if (!isVisibleLoose(el)) continue;
      if (isNavigationOrFilterElement(el)) continue;
      if (greet && (el === greet || greet.contains(el) || el.contains(greet))) continue;
      if (!isPotentialActionControl(el)) continue;

      const rect = el.getBoundingClientRect();
      const context = elementSearchText(el);
      if (rect.width < 8 || rect.height < 8 || rect.width > 96 || rect.height > 96) continue;
      if (greetRect) {
        const cy = rect.top + rect.height / 2;
        const gy = greetRect.top + greetRect.height / 2;
        if (Math.abs(cy - gy) > Math.max(30, greetRect.height * 1.1)) continue;
        if (rect.right > greetRect.left + 8) continue;
        if (rect.left < greetRect.left - 180) continue;
      } else {
        if (rect.left < cardRect.left + cardRect.width * 0.72) continue;
        if (rect.top < cardRect.top - 6 || rect.top > cardRect.top + Math.min(96, cardRect.height * 0.45)) continue;
      }
      out.push(el);
    }

    out.sort((a, b) => {
      const ar = a.getBoundingClientRect();
      const br = b.getBoundingClientRect();
      if (greetRect) {
        return Math.abs(greetRect.left - ar.right) - Math.abs(greetRect.left - br.right);
      }
      return br.left - ar.left;
    });
    return out;
  }

  function clickableTarget(el, card) {
    const direct = el.closest("button,a,[role='button']");
    if (direct && card.contains(direct) && isSmallCardControl(direct, card)) return direct;

    let node = el;
    for (let depth = 0; node && node !== card && depth < 4; depth += 1, node = node.parentElement) {
      if (!card.contains(node)) return null;
      if (isSmallCardControl(node, card) && isPotentialActionControl(node)) {
        const text = elementSearchText(node);
        if (/icon|btn|button|svg|action|operate|tool|favorite|collect|bookmark|star|follow|interest/i.test(text) || /^(svg|i|button|a)$/.test(node.tagName.toLowerCase())) {
          return node;
        }
      }
    }
    return isSmallCardControl(el, card) && isPotentialActionControl(el) ? el : null;
  }

  function isPotentialActionControl(el) {
    if (!el) return false;
    const tag = el.tagName.toLowerCase();
    const meta = [
      classText(el),
      el.getAttribute("role") || "",
      el.getAttribute("title") || "",
      el.getAttribute("aria-label") || "",
      el.getAttribute("data-title") || "",
      el.getAttribute("data-tip") || "",
      el.getAttribute("data-tooltip") || "",
      el.getAttribute("data-type") || ""
    ].join(" ");
    return /^(svg|i|button|a)$/.test(tag)
      || el.getAttribute("role") === "button"
      || /icon|btn|button|tooltip|tool-tip|action|operate|favorite|collect|bookmark|star|follow|interest|svg/i.test(meta)
      || el.getAttribute("tabindex") !== null
      || typeof el.onclick === "function";
  }

  function isSmallCardControl(el, card) {
    if (!el || !card.contains(el)) return false;
    const rect = el.getBoundingClientRect();
    const cardRect = card.getBoundingClientRect();
    return rect.width >= 8
      && rect.height >= 8
      && rect.width <= 96
      && rect.height <= 96
      && rect.left >= cardRect.left + cardRect.width * 0.5
      && rect.top >= cardRect.top - 8
      && rect.bottom <= cardRect.bottom + 8;
  }

  function findGreetButton(card) {
    const nodes = Array.from(card.querySelectorAll("button,a,span,[role='button'],[title],[aria-label],[class*='btn']"));
    const candidates = nodes
      .filter((el) => isVisibleLoose(el) && isClearLiveGreetButton(el))
      .sort((a, b) => scoreLiveGreetButton(b, card) - scoreLiveGreetButton(a, card));
    return candidates[0] || null;
  }

  function findGreetButtonInDetailScope(scope) {
    if (!scope) return null;
    const selectors = [
      "button",
      "a",
      "span",
      "div",
      "[role='button']",
      "[title]",
      "[aria-label]",
      "[class*='btn-greet']",
      "[class*='button-chat']",
      "[class*='greet']",
      "[class*='chat']"
    ].join(",");
    const seen = new Set();
    const candidates = [];
    scope.querySelectorAll(selectors).forEach((el) => {
      const target = el.closest("button,a,[role='button']") || el;
      if (seen.has(target)) return;
      seen.add(target);
      if (!isVisibleLoose(target)) return;
      if (!isClearLiveGreetButton(target)) return;
      candidates.push({ el: target, score: scoreLiveGreetButton(target, scope) });
    });
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0] ? candidates[0].el : null;
  }

  function findContinuedCommunicationButton(scope) {
    if (!scope) return null;
    const selectors = [
      "button",
      "a",
      "span",
      "div",
      "[role='button']",
      "[title]",
      "[aria-label]",
      "[class*='btn-greet']",
      "[class*='button-chat']",
      "[class*='greet']",
      "[class*='chat']"
    ].join(",");
    const seen = new Set();
    const candidates = [];
    scope.querySelectorAll(selectors).forEach((el) => {
      const target = el.closest("button,a,[role='button']") || el;
      if (seen.has(target)) return;
      seen.add(target);
      if (!isVisibleLoose(target)) return;
      if (!isContinuedCommunicationButton(target)) return;
      candidates.push({ el: target, score: scoreLiveGreetButton(target, scope) });
    });
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0] ? candidates[0].el : null;
  }

  function isContinuedCommunicationButton(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 18 || rect.height < 16 || rect.width > 190 || rect.height > 90) return false;
    if (el.disabled || el.getAttribute("disabled") !== null || el.getAttribute("aria-disabled") === "true") return false;
    const label = normalizeText(elementLabel(el));
    const meta = normalizeText([
      label,
      classText(el),
      el.getAttribute("role") || "",
      el.getAttribute("title") || "",
      el.getAttribute("aria-label") || "",
      el.getAttribute("data-title") || "",
      el.getAttribute("data-tip") || "",
      el.getAttribute("data-tooltip") || "",
      el.getAttribute("data-type") || "",
      el.getAttribute("data-click") || ""
    ].join(" "));
    const positive = /^(继续沟通|已沟通|沟通中|已打招呼|已发送)$/.test(label)
      || (/btn-greet|button-chat|greet|chat/i.test(meta) && /继续沟通|已沟通|沟通中|已打招呼|已发送/i.test(meta));
    const negative = /待沟通|沟通状态|同事沟通|沟通进度|沟通记录|沟通过|收藏|已收藏|取消收藏|转发|举报|不合适|查看|筛选|全部|新招呼|已回复|约面|交换|电话|微信|批量|职位管理/i.test(meta);
    return positive && !negative;
  }

  function isClearLiveGreetButton(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 18 || rect.height < 16 || rect.width > 190 || rect.height > 90) return false;
    if (el.disabled || el.getAttribute("disabled") !== null || el.getAttribute("aria-disabled") === "true") return false;
    const label = normalizeText(elementLabel(el));
    const meta = normalizeText([
      label,
      classText(el),
      el.getAttribute("role") || "",
      el.getAttribute("title") || "",
      el.getAttribute("aria-label") || "",
      el.getAttribute("data-title") || "",
      el.getAttribute("data-tip") || "",
      el.getAttribute("data-tooltip") || "",
      el.getAttribute("data-type") || "",
      el.getAttribute("data-click") || ""
    ].join(" "));
    const positive = /^(沟通|打招呼|立即沟通)$/.test(label)
      || (/btn-greet|button-chat|greet|chat/i.test(meta) && /沟通|打招呼|greet|chat/i.test(meta));
    const negative = /待沟通|沟通状态|同事沟通|沟通进度|沟通记录|沟通过|已沟通|沟通中|继续沟通|收藏|已收藏|取消收藏|转发|举报|不合适|查看|筛选|全部|新招呼|已回复|约面|交换|电话|微信|批量|职位管理/i.test(meta);
    return positive && !negative;
  }

  function scoreLiveGreetButton(el, scope) {
    const rect = el.getBoundingClientRect();
    const scopeRect = scope && scope.getBoundingClientRect ? scope.getBoundingClientRect() : { top: 0, left: 0, width: window.innerWidth, height: window.innerHeight };
    const label = normalizeText(elementLabel(el));
    const meta = elementSearchText(el);
    let score = 0;
    if (/^(沟通|打招呼|立即沟通)$/.test(label)) score += 90;
    if (/btn-greet|button-chat/i.test(meta)) score += 30;
    if (/^(button|a)$/i.test(el.tagName)) score += 14;
    if (el.getAttribute("role") === "button") score += 12;
    if (rect.left > scopeRect.left + scopeRect.width * 0.52) score += 12;
    if (rect.top >= scopeRect.top - 8 && rect.top <= scopeRect.top + Math.max(260, scopeRect.height * 0.45)) score += 8;
    if (rect.width >= 48 && rect.height >= 24) score += 8;
    return score;
  }

  async function waitForGreetConfirm(scope, button, beforeUrl, clickDetail) {
    const started = Date.now();
    const optimisticConfirmMs = 1400;
    let sawNoBlocker = false;
    while (Date.now() - started < 4200) {
      if (await shouldStopLiveRun()) return { ok: false, stopped: true, reason: "用户停止" };
      const recoverableDialog = await closeRecoverableLiveGreetDialog();
      if (recoverableDialog.found) {
        if (recoverableDialog.closed) {
          return { ok: false, reason: `${recoverableDialog.reason}; 已自动关闭弹窗`, detail: clickDetail || "" };
        }
        return { ok: false, blocked: true, reason: `${recoverableDialog.reason}; 未找到可自动关闭按钮，请手动关闭弹窗`, detail: clickDetail || "" };
      }
      const blockers = detectBlockers();
      if (blockers.length) {
        return { ok: false, blocked: true, reason: `页面需要人工处理: ${blockers.join(", ")}`, detail: clickDetail || "" };
      }
      const toast = findLiveGreetSuccessToast();
      if (toast) return { ok: true, reason: `页面提示: ${toast}`, detail: clickDetail || "" };
      if (location.href !== beforeUrl && !isRecommendPage()) {
        return {
          ok: false,
          blocked: true,
          pendingVerify: true,
          reason: "点击后离开推荐牛人页，已停止继续点击",
          detail: clickDetail || ""
        };
      }
      if (!button || !document.contains(button) || !isVisibleLoose(button)) {
        return { ok: true, reason: "按钮消失或列表刷新", detail: clickDetail || "" };
      }
      const label = elementLabel(button);
      if (/已沟通|沟通中|继续沟通|已打招呼|已发送|聊天/.test(label) && !isClearLiveGreetButton(button)) {
        return { ok: true, reason: `按钮变为 ${label.slice(0, 20)}`, detail: clickDetail || "" };
      }
      if (scope && document.contains(scope)) {
        const scopeText = normalizeText(scope.innerText || scope.textContent || "");
        if (/已沟通|沟通中|继续沟通|已打招呼|已发送|聊天/.test(scopeText) && !/待沟通/.test(scopeText.slice(0, 180))) {
          return { ok: true, reason: "候选人状态已变化", detail: clickDetail || "" };
        }
      }
      sawNoBlocker = true;
      if (Date.now() - started >= optimisticConfirmMs) {
        return {
          ok: true,
          reason: `已触发沟通点击，${optimisticConfirmMs}ms 内未见异常`,
          detail: clickDetail || ""
        };
      }
      await sleep(180);
    }
    return sawNoBlocker
      ? { ok: false, pendingVerify: true, reason: `已点击但未看到页面确认态; ${clickDetail || ""}` }
      : { ok: false, pendingVerify: true, reason: "已点击但未完成确认等待" };
  }

  function findLiveGreetSuccessToast() {
    const selectors = [
      "[role='alert']",
      "[class*='toast']",
      "[class*='message']",
      "[class*='notice']",
      "[class*='tips']",
      "[class*='tip']",
      "[class*='notify']"
    ].join(",");
    const nodes = Array.from(document.querySelectorAll(selectors));
    for (const el of nodes) {
      if (!isVisibleLoose(el)) continue;
      const text = normalizeText(el.innerText || el.textContent || "");
      if (!text || text.length > 140) continue;
      if (/(打招呼|沟通|招呼|消息).{0,12}(成功|已发送)|发送成功|已沟通/.test(text)) return text.slice(0, 90);
      if (/验证码|安全验证|登录|上限|频繁/.test(text)) return "";
    }
    return "";
  }

  async function closeRecoverableLiveGreetDialog() {
    const found = findRecoverableLiveGreetDialog();
    if (!found) return { found: false, closed: false, reason: "" };

    const close = findRecoverableLiveDialogClose(found.el);
    if (close) {
      const click = clickElement(close);
      await sleep(280);
      if (!document.contains(found.el) || !isVisibleLoose(found.el) || !isRecoverableLiveGreetText(found.el.innerText || found.el.textContent || "")) {
        return { found: true, closed: true, reason: found.reason };
      }
      pressEscape();
      await sleep(220);
      return {
        found: true,
        closed: !document.contains(found.el) || !isVisibleLoose(found.el),
        reason: `${found.reason}; 关闭按钮=${click.reason || describeElement(close)}`
      };
    }

    pressEscape();
    await sleep(260);
    return {
      found: true,
      closed: !document.contains(found.el) || !isVisibleLoose(found.el),
      reason: `${found.reason}; 未找到明确关闭按钮`
    };
  }

  function findRecoverableLiveGreetDialog() {
    const selectors = [
      "[role='dialog']",
      "[role='alertdialog']",
      ".boss-popup",
      ".dialog-container",
      "[class*='dialog']",
      "[class*='modal']",
      "[class*='popup']",
      "[class*='toast']",
      "[class*='message']",
      "[class*='notice']",
      "[class*='tips']"
    ].join(",");
    const nodes = Array.from(document.querySelectorAll(selectors))
      .filter((el) => isVisibleLoose(el))
      .map((el) => {
        const text = normalizeText(el.innerText || el.textContent || "");
        const rect = el.getBoundingClientRect();
        return { el, text, rect };
      })
      .filter((item) => item.text.length >= 4 && item.text.length <= 900 && item.rect.width >= 80 && item.rect.height >= 30);
    for (const item of nodes) {
      if (!isRecoverableLiveGreetText(item.text)) continue;
      if (/验证码|安全验证|人机验证|登录|扫码|身份验证/.test(item.text)) continue;
      return {
        el: item.el,
        reason: normalizeText(item.text).slice(0, 140)
      };
    }
    return null;
  }

  function isRecoverableLiveGreetText(text) {
    text = normalizeText(text || "");
    return /(岗位|职位|招聘岗位|招聘职位).{0,16}(关闭|已关闭|下线|已下线|暂停|停止|失效|不存在|不可用)|无法沟通|不能沟通|暂不支持沟通|不可沟通|当前.{0,12}(不能|无法).{0,8}沟通|沟通.{0,12}(失败|不可用)/.test(text);
  }

  function findRecoverableLiveDialogClose(dialog) {
    if (!dialog) return null;
    const controls = Array.from(dialog.querySelectorAll("button,a,span,i,[role='button'],[title],[aria-label],[class*='close'],[class*='cancel']"))
      .filter((el) => isVisibleLoose(el));
    const labeled = controls.find((el) => {
      const label = normalizeText(elementLabel(el));
      return /^(知道了|我知道了|确定|确认|关闭|好的|好|取消)$/.test(label);
    });
    if (labeled) return labeled;

    const closeIcon = controls
      .filter((el) => {
        const meta = normalizeText(`${elementLabel(el)} ${classText(el)} ${el.getAttribute("title") || ""} ${el.getAttribute("aria-label") || ""}`);
        if (!/close|cancel|关闭|取消|icon-close/i.test(meta)) return false;
        const rect = el.getBoundingClientRect();
        return rect.width >= 8 && rect.height >= 8 && rect.width <= 80 && rect.height <= 80;
      })
      .sort((a, b) => {
        const ar = a.getBoundingClientRect();
        const br = b.getBoundingClientRect();
        return (br.top - ar.top) || (br.left - ar.left);
      })[0];
    return closeIcon || null;
  }

  function randomLiveGreetInterval() {
    const minMs = 1000;
    const maxMs = 2000;
    return minMs + Math.floor(Math.random() * (maxMs - minMs + 1));
  }

  async function waitForLiveGreetClickSlot() {
    const minMs = 1000;
    const minAllowedAt = lastLiveGreetClickAt ? lastLiveGreetClickAt + minMs : 0;
    const targetAt = Math.max(minAllowedAt, nextLiveGreetClickAt || 0);
    const waitMs = Math.max(0, targetAt - Date.now());
    if (waitMs > 0) await sleep(waitMs);
    return waitMs;
  }

  function collectTooltipText(anchor) {
    const selectors = [
      "[role='tooltip']",
      "[class*='tooltip']",
      "[class*='tool-tip']",
      "[class*='popover']",
      "[class*='popper']",
      "[class*='tips']",
      "[class*='tip']"
    ].join(",");
    const parts = [];
    const anchorRect = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null;
    document.querySelectorAll(selectors).forEach((el) => {
      if (!isVisibleLoose(el)) return;
      const rect = el.getBoundingClientRect();
      if (rect.width > 360 || rect.height > 180) return;
      if (anchorRect) {
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const ax = anchorRect.left + anchorRect.width / 2;
        const ay = anchorRect.top + anchorRect.height / 2;
        if (Math.abs(cx - ax) > 260 || Math.abs(cy - ay) > 180) return;
      }
      const text = normalizeText(elementLabel(el));
      if (text && text.length <= 80) parts.push(text);
    });
    return parts.join(" ");
  }

  function isFavoriteLikeText(text) {
    return /收藏|感兴趣|关注|favorite|collect|bookmark|star|interest|follow/i.test(String(text || ""));
  }

  function isNegativeFavoriteText(text) {
    return /已收藏|取消收藏|不感兴趣|不合适|屏蔽|举报|打招呼|沟通|chat|greet|message|talk|block|report|hide|shield/i.test(String(text || ""));
  }

  function elementSearchText(el) {
    const parts = [];
    let node = el;
    for (let depth = 0; node && depth < 4; depth += 1, node = node.parentElement) {
      const rect = node.getBoundingClientRect();
      const tag = node.tagName.toLowerCase();
      const compact = rect.width <= 112 && rect.height <= 112;
      const interactive = tag === "button" || tag === "a" || node.getAttribute("role") === "button";
      const label = elementLabel(node);
      if (node === el || interactive || (compact && label.length <= 40)) {
        parts.push(label);
      }
      parts.push(classText(node));
      ["title", "aria-label", "data-title", "data-tip", "data-tooltip", "data-name", "data-type", "data-click"].forEach((name) => {
        parts.push(node.getAttribute(name) || "");
      });
      if (node.querySelectorAll && (node === el || compact || interactive)) {
        node.querySelectorAll("use").forEach((use) => {
          parts.push(use.getAttribute("href") || use.getAttribute("xlink:href") || "");
        });
      }
      if (depth >= 2 && !compact && !interactive) break;
    }
    return normalizeText(parts.join(" "));
  }

  function classText(el) {
    const value = el && el.className;
    if (!value) return "";
    if (typeof value === "string") return value;
    if (typeof value.baseVal === "string") return value.baseVal;
    return String(value);
  }

  function describeRightIconCandidates(card) {
    const diagnostics = Array.isArray(card.__bossRightIconDiagnostics)
      ? card.__bossRightIconDiagnostics.filter((item) => item && item.el && document.contains(item.el)).slice(0, 8)
      : collectRightIconCandidates(card).slice(0, 8).map((el) => ({ el, context: elementSearchText(el), tip: "" }));
    if (!diagnostics.length) return "右侧图标候选: 无";
    const values = diagnostics.map((item, index) => {
      const el = item.el;
      const rect = el.getBoundingClientRect();
      const text = String(item.context || elementSearchText(el)).slice(0, 80);
      const tip = item.tip ? ` tip="${String(item.tip).slice(0, 60)}"` : "";
      return `#${index + 1}<${el.tagName.toLowerCase()}> text="${text}"${tip} rect=${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)}x${Math.round(rect.height)}`;
    });
    return `右侧图标候选: ${values.join(" | ")}`;
  }

  function normalizeText(text) {
    return String(text || "").replace(/\s+/g, " ").trim();
  }

  function extractCandidateName(text) {
    const stopWords = /^(收藏|沟通|立即沟通|查看|查看简历|推荐|活跃|在线|刚刚活跃|今日活跃|求职期望|工作经历|教育经历|面议|薪资面议|优势|教师|老师)$/;
    const parts = String(text || "")
      .split(/[\n\r|·]+|\s{2,}/)
      .map((line) => line.trim())
      .filter(Boolean);
    for (const raw of parts.slice(0, 8)) {
      let line = raw.replace(/^\d+\s*/, "").trim();
      line = line.split(/\s+/)[0] || line;
      line = line.replace(/[，,。:：].*$/, "").trim();
      if (!line || stopWords.test(line)) continue;
      if (/面议|薪|元|k|K|\d|岁|年|经验|本科|硕士|博士|在线|活跃|收藏|沟通|查看/.test(line)) continue;
      if (/^[\u4e00-\u9fa5A-Za-z][\u4e00-\u9fa5A-Za-z·._-]{1,20}$/.test(line)) return line;
    }
    const m = String(text || "").match(/(?:面议\s+)?([\u4e00-\u9fa5A-Za-z][\u4e00-\u9fa5A-Za-z·._-]{1,20})\s+(?:\d{1,2}岁|刚刚活跃|在线|本科|硕士|博士)/);
    return m ? m[1] : "";
  }

  function extractCandidateNameFromCard(card, text) {
    const nameEl = card.querySelector(".name, [class*='name'], [class*='geek-name'], [class*='user-name']");
    if (nameEl) {
      const value = normalizeText(nameEl.innerText || nameEl.textContent || "");
      if (value && !/面议|薪|元|岁|本科|硕士|博士|在线|活跃/.test(value) && value.length <= 24) {
        return value;
      }
    }
    return extractCandidateName(text);
  }

  function describeCard(card, text) {
    const rect = card.getBoundingClientRect();
    return `DOM卡片 text="${String(text || "").slice(0, 80)}" rect=${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)}x${Math.round(rect.height)}`;
  }

  function dedupeDomCandidates(items) {
    const byKey = new Map();
    for (const item of items) {
      const rect = item.card.getBoundingClientRect();
      const key = candidateDedupeKey(item);
      const prev = byKey.get(key);
      if (!prev) {
        byKey.set(key, item);
        continue;
      }
      const prevRect = prev.card.getBoundingClientRect();
      if ((rect.width * rect.height) > (prevRect.width * prevRect.height)) {
        byKey.set(key, item);
      }
    }
    return Array.from(byKey.values()).sort((a, b) => {
      const ar = a.card.getBoundingClientRect();
      const br = b.card.getBoundingClientRect();
      return ar.top - br.top || ar.left - br.left;
    });
  }

  function candidateDedupeKey(item) {
    const text = normalizeText(item.text || "");
    const name = normalizeText(item.name || extractCandidateName(text) || "");
    const age = (text.match(/\d{1,2}\s*岁/) || [""])[0].replace(/\s+/g, "");
    const degree = (text.match(/本科|硕士|博士|研究生|大专/) || [""])[0];
    const expect = (text.match(/期望\s*([^\s]{2,24})/) || ["", ""])[1];
    const advantage = text.replace(/\s+/g, "").slice(0, 120);
    return `${name}|${age}|${degree}|${expect}|${advantage}`;
  }

  function isInCurrentViewport(el) {
    const rect = el.getBoundingClientRect();
    const viewportH = window.innerHeight || document.documentElement.clientHeight || 0;
    const viewportW = window.innerWidth || document.documentElement.clientWidth || 0;
    return rect.width > 0
      && rect.height > 0
      && rect.bottom > 120
      && rect.top < viewportH - 80
      && rect.right > 120
      && rect.left < viewportW - 20;
  }

  function describeClickableSamples(scope) {
    const samples = [];
    const scopeRect = scope.getBoundingClientRect();
    const nodes = Array.from(scope.querySelectorAll("button,a,span,[role='button'],[title],[aria-label],svg,i,[class*='icon'],[class*='btn']"))
      .sort((a, b) => {
        const ar = a.getBoundingClientRect();
        const br = b.getBoundingClientRect();
        const aRight = ar.left > scopeRect.left + scopeRect.width * 0.55 ? 0 : 1;
        const bRight = br.left > scopeRect.left + scopeRect.width * 0.55 ? 0 : 1;
        return aRight - bRight || br.left - ar.left;
      });
    for (const el of nodes) {
      if (samples.length >= 16) break;
      if (!isVisibleLoose(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 6 || rect.height < 6) continue;
      const label = elementLabel(el);
      const cls = classText(el);
      const title = String(el.getAttribute("title") || "");
      const aria = String(el.getAttribute("aria-label") || "");
      const meta = elementSearchText(el).slice(0, 60);
      samples.push(`<${el.tagName.toLowerCase()}> text="${label.slice(0, 20)}" title="${title.slice(0, 20)}" aria="${aria.slice(0, 20)}" class="${cls.slice(0, 40)}" meta="${meta}" rect=${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)}x${Math.round(rect.height)}`);
    }
    return `卡片可点元素样本: ${samples.join(" | ") || "无"}`;
  }

  async function collectLiveRecommendCandidates(jobId, pages, cfg, logsOut) {
    const out = [];
    const seen = new Set();
    let emptyStreak = 0;
    for (let page = 1; page <= pages && out.length < Math.max(limit * 8, 30); page += 1) {
      const listResult = await fetchRecommendPage(jobId, page);
      if (listResult.blocked) {
        return out;
      }
      if (!listResult.ok) {
        logsOut.push(`推荐接口 p${page} 失败: ${listResult.reason || "未知"}`);
        break;
      }
      logsOut.push(`推荐接口 p${page}: ${listResult.list.length} 人`);
      if (!listResult.list.length) {
        emptyStreak += 1;
        if (emptyStreak >= 2) break;
      } else {
        emptyStreak = 0;
      }
      for (let i = 0; i < listResult.list.length; i += 1) {
        const parsed = parseRecommendItem(listResult.list[i], jobId, page, i + 1);
        if (!parsed) continue;
        const key = `${parsed.geekId}|${parsed.securityId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        parsed.result = evaluateCandidate(parsed, cfg);
        out.push(parsed);
      }
      await sleep(350 + Math.floor(Math.random() * 300));
    }
    return out;
  }

  async function fetchRecommendPage(jobId, page) {
    const endpoint = `/wapi/zpjob/rec/geek/list?age=16,-1&activation=0&recentNotView=0&gender=0&exchangeResumeWithColleague=0&degree=0&intention=0&experience=0&salary=0&jobId=${encodeURIComponent(jobId)}&page=${page}&coverScreenMemory=0&cardType=0`;
    try {
      const resp = await fetch(endpoint, {
        credentials: "include",
        headers: {
          "Accept": "application/json, text/plain, */*",
          "X-Requested-With": "XMLHttpRequest",
          "Referer": location.href
        }
      });
      const raw = await resp.text();
      let data = null;
      try { data = JSON.parse(raw); } catch (_) {}
      if (!resp.ok) {
        if (resp.status === 401 || resp.status === 403) {
          return { ok: false, blocked: true, reason: `推荐接口登录失效 HTTP ${resp.status}` };
        }
        return { ok: false, reason: `HTTP ${resp.status}` };
      }
      return { ok: true, list: (((data || {}).zpData || {}).geekList) || [] };
    } catch (error) {
      return { ok: false, reason: error && error.message ? error.message : String(error) };
    }
  }

  function parseRecommendItem(item, jobId, page, index) {
    const card = (item && item.geekCard) || {};
    const geekId = item.encryptGeekId || card.encryptGeekId || card.encGeekId || "";
    const securityId = card.securityId || item.securityId || "";
    const name = card.geekName || item.geekName || "";
    if (!geekId || !securityId || !name) return null;
    const parts = [
      name,
      card.activeTimeDesc || item.activeTimeDesc || "",
      card.ageDesc || "",
      card.geekWorkYear || "",
      card.geekDegree || "",
      card.expectLocationName || "",
      card.expectPositionName || "",
      ((card.geekDesc || {}).content) || "",
      ((card.middleContent || {}).content) || ""
    ];
    for (const edu of card.geekEdus || []) {
      parts.push(edu.school || "", edu.major || "", edu.degreeName || "", edu.startDate || "", edu.endDate || "");
    }
    for (const work of (card.geekWorks || []).slice(0, 3)) {
      parts.push(work.company || "", work.positionName || "", work.workPerformance || "");
    }
    const text = parts.filter(Boolean).join("\n");
    return {
      name,
      geekId,
      securityId,
      jobId,
      page,
      index,
      source: "recommend",
      text
    };
  }

  function evaluateCandidate(candidate, cfg) {
    const text = String(candidate.text || "");
    const edu = checkEducation(text, cfg);
    const english = checkEnglish(text, cfg);
    const age = checkAge(text, cfg);
    const eligible = edu.ok && english.ok && age.ok;
    const reasons = [];
    if (!edu.ok) reasons.push(edu.reason);
    if (!english.ok) reasons.push(english.reason);
    if (!age.ok) reasons.push(age.reason);
    return {
      eligible,
      reason: reasons.join(" | "),
      summary: [edu.reason, english.reason, age.reason].filter(Boolean).join("; ")
    };
  }

  function checkEducation(text, cfg) {
    const lower = text.toLowerCase();
    const keywords = cfg.educationKeywords || [];
    const ok = keywords.some((kw) => lower.includes(String(kw).toLowerCase()));
    return ok ? { ok: true, reason: "学历达标" } : { ok: false, reason: "学历关键词未命中" };
  }

  function checkEnglish(text, cfg) {
    const lower = text.toLowerCase();
    const keywords = cfg.englishKeywords || [];
    const matched = keywords.filter((kw) => lower.includes(String(kw).toLowerCase()));
    if (!matched.length) return { ok: false, reason: "未找到英语能力关键词" };
    const thresholds = cfg.scoreThresholds || {};
    for (const exam of Object.keys(thresholds)) {
      if (!matched.some((kw) => String(kw).toLowerCase().includes(exam.toLowerCase()))) continue;
      const score = extractScore(text, exam);
      if (score != null && score < Number(thresholds[exam])) {
        return { ok: false, reason: `${exam} 分数 ${score} 低于阈值 ${thresholds[exam]}` };
      }
    }
    return { ok: true, reason: `英语能力: ${matched.slice(0, 3).join(", ")}` };
  }

  function checkAge(text, cfg) {
    const minAge = Number(cfg.minAge || 21);
    const maxAge = Number(cfg.maxAge || 43);
    const match = String(text).match(/(\d{1,2})\s*岁/);
    if (!match) return { ok: false, reason: `未找到年龄信息，无法确认 ${minAge}-${maxAge} 岁` };
    const age = Number(match[1]);
    if (!Number.isFinite(age) || age < 16 || age > 70) return { ok: false, reason: "年龄无法解析" };
    if (age < minAge) return { ok: false, reason: `年龄 ${age} < ${minAge}` };
    if (age > maxAge) return { ok: false, reason: `年龄 ${age} > ${maxAge}` };
    return { ok: true, reason: `年龄 ${age} 在 ${minAge}-${maxAge}` };
  }

  function extractScore(text, exam) {
    const escaped = String(exam).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const patterns = [
      new RegExp(`${escaped}\\s*[:：]?\\s*(\\d+(?:\\.\\d+)?)`, "i"),
      new RegExp(`${escaped}\\s*成绩\\s*[:：]?\\s*(\\d+(?:\\.\\d+)?)`, "i"),
      new RegExp(`(\\d+(?:\\.\\d+)?)\\s*分?\\s*(?:的|，)?\\s*${escaped}`, "i")
    ];
    for (const pattern of patterns) {
      const match = text.match(pattern);
      if (match) return Number(match[1]);
    }
    return null;
  }

  async function favoriteLiveCandidate(candidate, jobId) {
    const parsed = {
      geekId: candidate.geekId,
      securityId: candidate.securityId,
      jobId,
      source: "recommend"
    };
    const found = await findLiveRecommendCard(parsed, candidate);
    if (found.card) {
      const already = findConfirmElementIn(found.card);
      if (already) {
        return {
          ok: true,
          already: true,
          method: "实时推荐列表已收藏",
          detail: `${found.detail}; ${describeElement(already)}`
        };
      }

      const button = await findFavoriteButtonInCardLive(found.card);
      if (button) {
        const clickedInfo = describeElement(button);
        clickElement(button);
        const confirm = await waitForCardConfirm(found.card);
        if (confirm.blocked) return confirm;
        if (confirm.ok) {
          return {
            ok: true,
            method: "实时推荐列表DOM",
            detail: `${found.detail}; ${clickedInfo}`
          };
        }
        return {
          ok: false,
          reason: confirm.reason || "点击推荐卡片收藏后未看到确认态",
          detail: `${found.detail}; ${clickedInfo}`
        };
      }
      return {
        ok: false,
        reason: "实时推荐卡片内未找到可信收藏按钮",
        detail: `${found.detail || ""}; ${describeRightIconCandidates(found.card)}`
      };
    }

    const api = await favoriteByRecruitApi({
      geekId: candidate.geekId,
      securityId: candidate.securityId,
      bossJobId: jobId,
      source: "recommend"
    });
    if (api.blocked) return api;
    if (api.ok) {
      return {
        ok: true,
        method: "实时推荐接口",
        detail: `p${candidate.page}#${candidate.index}; ${api.detail || ""}`
      };
    }
    return {
      ...api,
      detail: `${found.detail || "未找到卡片"}; 接口备用: ${api.detail || api.reason || ""}`
    };
  }

  async function findLiveRecommendCard(parsed, candidate) {
    if (candidate.page && candidate.page > 1) {
      scrollRecommendListToTop();
      await loadRecommendPage(candidate.page);
    }
    const deadline = Date.now() + 9000;
    let rounds = 0;
    let lastDetail = "";
    while (Date.now() < deadline && rounds < 8) {
      const result = scanRecommendCards(parsed, candidate);
      if (result.card) return result;
      lastDetail = result.detail || lastDetail;
      scrollRecommendList();
      await sleep(650 + Math.floor(Math.random() * 300));
      rounds += 1;
    }
    return { card: null, detail: lastDetail || "扫描推荐列表后未命中" };
  }

  function scanRecommendCards(parsed, candidate) {
    const roots = [
      ...document.querySelectorAll("li, [class*='geek-card'], [class*='card-item'], [class*='card'], [class*='geek-item'], [class*='recommend-item']")
    ].filter(isVisibleLoose);
    const name = String(candidate.name || "").trim();
    const geekId = String(parsed.geekId || "");
    let best = null;
    let bestScore = 0;
    let scanned = 0;

    for (const el of roots) {
      const text = (el.innerText || el.textContent || "").trim();
      if (text.length < 8 || text.length > 2500) continue;
      if (isNavigationOrFilterElement(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 180 || rect.height < 60) continue;
      if (rect.height > Math.max(620, window.innerHeight * 0.82)) continue;
      scanned += 1;
      const html = el.outerHTML || "";
      let score = 0;
      if (name && text.includes(name)) score += 80;
      if (geekId && html.includes(geekId)) score += 120;
      if (/活跃|岁|本科|硕士|博士|经验|求职|期望|在线/.test(text)) score += 20;
      if (/收藏|沟通|查看|简历/.test(text)) score += 10;
      if (rect.width >= 240 && rect.height >= 80) score += 10;
      score -= Math.max(0, Math.floor((rect.height - 240) / 40));
      if (score > bestScore) {
        best = el;
        bestScore = score;
      }
    }

    if (best && bestScore >= 90) {
      best.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      return {
        card: best,
        detail: `推荐卡片命中 score=${bestScore} text="${(best.innerText || "").replace(/\s+/g, " ").slice(0, 80)}"`
      };
    }
    return { card: null, detail: `已扫描 ${scanned} 个候选卡片，最高分 ${bestScore}` };
  }

  function findFavoriteButtonInCard(card) {
    const selectors = [
      "button",
      "a",
      "span",
      "[role='button']",
      "[title]",
      "[aria-label]",
      "[class*='favorite']",
      "[class*='collect']",
      "[class*='bookmark']",
      "[class*='star']"
    ];
    const seen = new Set();
    const candidates = [];
    selectors.forEach((selector) => {
      card.querySelectorAll(selector).forEach((el) => {
        if (seen.has(el)) return;
        seen.add(el);
        if (!isVisible(el)) return;
        if (isNavigationOrFilterElement(el)) return;
        const label = elementLabel(el);
        const className = String(el.className || "");
        const title = String(el.getAttribute("title") || "");
        const aria = String(el.getAttribute("aria-label") || "");
        const positive = label === "收藏"
          || title === "收藏"
          || aria === "收藏"
          || /favorite|collect|bookmark|star/i.test(className);
        const negative = /已收藏|取消收藏|查看全部|暂无|筛选|批量|职位/.test(label)
          || label.length > 16;
        if (!positive || negative) return;
        const rect = el.getBoundingClientRect();
        candidates.push({ el, score: scoreElement(el, rect, label, className) });
      });
    });
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0] ? candidates[0].el : null;
  }

  function findConfirmElementIn(scope) {
    const nodes = scope.querySelectorAll("button,a,span,div,[title],[aria-label]");
    for (const el of nodes) {
      if (!isVisible(el)) continue;
      const label = elementLabel(el);
      const title = String(el.getAttribute("title") || "");
      const aria = String(el.getAttribute("aria-label") || "");
      if (/^(已收藏|取消收藏)$/.test(label) || /已收藏|取消收藏/.test(`${title} ${aria}`)) {
        return el;
      }
    }
    return null;
  }

  async function waitForCardConfirm(card) {
    const started = Date.now();
    while (Date.now() - started < 4500) {
      if (await shouldStopLiveRun()) return { ok: false, stopped: true, reason: "用户停止" };
      if (detectBlockers().length) {
        return { ok: false, blocked: true, reason: `页面需要人工处理: ${detectBlockers().join(", ")}` };
      }
      if (findConfirmElementIn(card)) return { ok: true };
      await sleep(250);
    }
    return { ok: false, reason: "点击候选人卡片收藏后未看到确认态" };
  }

  function loadRecommendPage(page) {
    if (!page || page <= 1) return Promise.resolve();
    return (async () => {
      for (let i = 1; i < page; i += 1) {
        const clicked = clickNextRecommendPage();
        if (!clicked) return;
        await sleep(900 + Math.floor(Math.random() * 350));
      }
    })();
  }

  function clickNextRecommendPage() {
    const candidates = Array.from(document.querySelectorAll("button,a,li,span"))
      .filter(isVisible)
      .filter((el) => {
        const label = elementLabel(el);
        const cls = String(el.className || "");
        if (/disabled|disable/.test(cls) || el.getAttribute("disabled") !== null) return false;
        return /下一页|next|›|>/.test(label) || /next/.test(cls);
      });
    const btn = candidates[0];
    if (!btn) return false;
    clickElement(btn);
    return true;
  }

  function scrollRecommendListToTop() {
    const targets = scrollTargets();
    targets.forEach((target) => {
      target.scrollTo({ top: 0, behavior: "instant" });
    });
  }

  function scrollRecommendList() {
    if (cachedRecommendScrollTarget && isUsableScrollTarget(cachedRecommendScrollTarget)) {
      const moved = scrollOneTarget(cachedRecommendScrollTarget);
      if (moved) return true;
      cachedRecommendScrollTarget = null;
    }
    for (const target of scrollTargets()) {
      if (scrollOneTarget(target)) {
        cachedRecommendScrollTarget = target;
        return true;
      }
    }
    return false;
  }

  function scrollOneTarget(target) {
    if (!target || !isUsableScrollTarget(target)) return false;
    const before = target.scrollTop;
    const maxTop = Math.max(0, target.scrollHeight - target.clientHeight);
    if (maxTop - before <= 8) return false;
    const delta = Math.max(360, Math.min(720, Math.floor(target.clientHeight * 0.72)));
    const nextTop = Math.min(before + delta, maxTop);
    target.scrollTo({ top: nextTop, behavior: "instant" });
    return Math.abs(target.scrollTop - before) > 8;
  }

  function isUsableScrollTarget(target) {
    return !!target
      && (target === document.scrollingElement
        || target === document.documentElement
        || target === document.body
        || document.contains(target));
  }

  function scrollTargets() {
    const targets = [];
    const doc = document.scrollingElement || document.documentElement;
    if (doc && doc.scrollHeight > doc.clientHeight + 60) targets.push(doc);
    document.querySelectorAll("[class*='list'], [class*='content'], [class*='main'], [class*='scroll']").forEach((el) => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (rect.width < 240 || rect.height < 220) return;
      if (rect.bottom < 120 || rect.top > window.innerHeight - 80) return;
      if (!/(auto|scroll)/.test(`${style.overflowY} ${style.overflow}`)) return;
      if (el.scrollHeight > el.clientHeight + 60) targets.push(el);
    });
    return Array.from(new Set(targets)).sort((a, b) => scoreScrollTarget(b) - scoreScrollTarget(a));
  }

  function scoreScrollTarget(el) {
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { top: 0, left: 0, width: window.innerWidth, height: window.innerHeight };
    const meta = normalizeText(`${classText(el)} ${el.id || ""} ${el.getAttribute ? el.getAttribute("role") || "" : ""}`);
    let score = 0;
    if (/recommend|geek|card|list|scroll|content|main|牛人|候选/i.test(meta)) score += 35;
    if (el.querySelector && el.querySelector(".name,[class*='geek'],[class*='card'],[class*='recommend-item'],[class*='btn-greet'],[class*='button-chat']")) score += 45;
    if (rect.top < window.innerHeight && rect.bottom > 120) score += 30;
    if (rect.width >= 520 && rect.height >= 360) score += 20;
    score += Math.min(20, Math.floor((el.clientHeight || 0) / 80));
    return score;
  }

  function describeElement(el) {
    const rect = el.getBoundingClientRect();
    const label = elementLabel(el);
    return `元素 <${el.tagName.toLowerCase()}> text="${label.slice(0, 40)}" class="${String(el.className || "").slice(0, 80)}" rect=${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)}x${Math.round(rect.height)}`;
  }

  function scoreElement(el, rect, label, className) {
    let score = 0;
    const tag = el.tagName.toLowerCase();
    if (tag === "button") score += 35;
    if (el.getAttribute("role") === "button") score += 25;
    if (tag === "a" || tag === "span") score += 10;
    if (label === "收藏") score += 40;
    if (/favorite|collect|bookmark|star/i.test(className)) score += 25;
    if (rect.width <= 220 && rect.height <= 80) score += 15;
    if (rect.top >= 0 && rect.top <= window.innerHeight) score += 10;
    return score;
  }

  function isNavigationOrFilterElement(el) {
    const rect = el.getBoundingClientRect();
    const label = elementLabel(el);
    const selector = [
      "nav",
      "header",
      "aside",
      "[class*='menu']",
      "[class*='nav']",
      "[class*='sidebar']",
      "[class*='tab']",
      "[class*='filter']",
      "[class*='search']",
      "[class*='dropdown']"
    ].join(",");
    if (el.closest(selector)) return true;
    if (rect.top < 240 && /收藏|全部|新招呼|沟通中|已约面|已获取简历|已交换电话|已交换微信/.test(label)) return true;
    if (/全部|新招呼|沟通中|已约面|已获取简历|已交换电话|已交换微信|未读|批量|筛选|全部职位/.test(label)) return true;
    return false;
  }

  function elementLabel(el) {
    return [
      el.innerText || el.textContent || "",
      el.getAttribute("title") || "",
      el.getAttribute("aria-label") || ""
    ].join(" ").replace(/\s+/g, " ").trim();
  }

  function isVisible(el) {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== "none"
      && style.visibility !== "hidden"
      && rect.width > 0
      && rect.height > 0
      && rect.width * rect.height < 60000;
  }

  function isVisibleLoose(el) {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== "none"
      && style.visibility !== "hidden"
      && rect.width > 0
      && rect.height > 0;
  }

  function clickElement(el) {
    if (!el || !document.contains(el)) return { ok: false, reason: "目标元素不存在" };
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { ok: false, reason: "目标元素不可见" };
    const cx = rect.left + Math.max(1, rect.width / 2);
    const cy = rect.top + Math.max(1, rect.height / 2);
    const top = document.elementFromPoint(cx, cy);
    const clickTarget = top && (el === top || el.contains(top) || top.contains(el)) ? top : el;
    if (top && top !== el && !el.contains(top) && !top.contains(el)) {
      return { ok: false, reason: `点击点被遮挡: ${describeElement(top)}` };
    }
    const mouseOpts = { bubbles: true, cancelable: true, view: window, button: 0, buttons: 1, clientX: cx, clientY: cy };
    const plainMouseOpts = { bubbles: true, cancelable: true, view: window, button: 0, clientX: cx, clientY: cy };
    const targets = Array.from(new Set([clickTarget, el].filter(Boolean)));
    try {
      if (typeof el.focus === "function") el.focus({ preventScroll: true });
    } catch (_) {}
    targets.forEach((target) => {
      try {
        target.dispatchEvent(new PointerEvent("pointerover", { ...mouseOpts, pointerId: 1, pointerType: "mouse", isPrimary: true }));
        target.dispatchEvent(new PointerEvent("pointerenter", { ...mouseOpts, pointerId: 1, pointerType: "mouse", isPrimary: true }));
        target.dispatchEvent(new MouseEvent("mouseover", plainMouseOpts));
        target.dispatchEvent(new MouseEvent("mousemove", plainMouseOpts));
        target.dispatchEvent(new PointerEvent("pointerdown", { ...mouseOpts, pointerId: 1, pointerType: "mouse", isPrimary: true }));
        target.dispatchEvent(new MouseEvent("mousedown", mouseOpts));
        target.dispatchEvent(new PointerEvent("pointerup", { ...plainMouseOpts, pointerId: 1, pointerType: "mouse", isPrimary: true }));
        target.dispatchEvent(new MouseEvent("mouseup", plainMouseOpts));
        target.dispatchEvent(new MouseEvent("click", plainMouseOpts));
      } catch (_) {}
    });
    try {
      if (typeof clickTarget.click === "function") clickTarget.click();
      else if (typeof el.click === "function") el.click();
    } catch (_) {}
    return { ok: true, reason: `点击命中 ${describeElement(clickTarget)}` };
  }

  async function clickLiveGreetButton(el) {
    if (!el || !document.contains(el)) return { ok: false, reason: "目标元素不存在" };
    if (el.disabled || el.getAttribute("disabled") !== null || el.getAttribute("aria-disabled") === "true") {
      return { ok: false, reason: "沟通按钮不可用" };
    }
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { ok: false, reason: "目标元素不可见" };
    const cx = rect.left + Math.max(2, rect.width / 2);
    const cy = rect.top + Math.max(2, rect.height / 2);
    const top = document.elementFromPoint(cx, cy);
    const covered = top && top !== el && !el.contains(top) && !top.contains(el);
    const actionTargets = collectLiveGreetClickTargets(el);
    if (!actionTargets.length) return { ok: false, reason: "未找到可点击的沟通控件" };
    const waited = await waitForLiveGreetClickSlot();
    if (await shouldStopLiveRun()) return { ok: false, stopped: true, reason: "用户停止" };
    const mouseOpts = { bubbles: true, cancelable: true, view: window, button: 0, buttons: 1, clientX: cx, clientY: cy };
    const plainMouseOpts = { bubbles: true, cancelable: true, view: window, button: 0, clientX: cx, clientY: cy };
    try {
      if (typeof el.focus === "function") el.focus({ preventScroll: true });
    } catch (_) {}
    actionTargets.forEach((target) => {
      try {
        target.dispatchEvent(new PointerEvent("pointerover", { ...mouseOpts, pointerId: 1, pointerType: "mouse", isPrimary: true }));
        target.dispatchEvent(new PointerEvent("pointerenter", { ...mouseOpts, pointerId: 1, pointerType: "mouse", isPrimary: true }));
        target.dispatchEvent(new MouseEvent("mouseover", plainMouseOpts));
        target.dispatchEvent(new MouseEvent("mousemove", plainMouseOpts));
        target.dispatchEvent(new PointerEvent("pointerdown", { ...mouseOpts, pointerId: 1, pointerType: "mouse", isPrimary: true }));
        target.dispatchEvent(new MouseEvent("mousedown", mouseOpts));
        target.dispatchEvent(new PointerEvent("pointerup", { ...plainMouseOpts, pointerId: 1, pointerType: "mouse", isPrimary: true }));
        target.dispatchEvent(new MouseEvent("mouseup", plainMouseOpts));
        target.dispatchEvent(new MouseEvent("click", plainMouseOpts));
      } catch (_) {}
    });
    actionTargets.forEach((target) => {
      try {
        if (typeof target.click === "function") target.click();
      } catch (_) {}
    });
    lastLiveGreetClickAt = Date.now();
    nextLiveGreetClickAt = lastLiveGreetClickAt + randomLiveGreetInterval();
    const waitDetail = waited > 0 ? `; 间隔保护等待 ${waited}ms` : "";
    return {
      ok: true,
      reason: covered
        ? `沟通按钮已直接触发，中心点被遮挡: ${describeElement(top)}${waitDetail}`
        : `沟通按钮已直接触发 ${describeElement(actionTargets[0])}${waitDetail}`
    };
  }

  function collectLiveGreetClickTargets(el) {
    const targets = [];
    const add = (target) => {
      if (!target || targets.includes(target) || !document.contains(target)) return;
      if (!isVisibleLoose(target)) return;
      targets.push(target);
    };
    add(el);
    add(el.closest("button,a,[role='button']"));
    let node = el.parentElement;
    for (let depth = 0; node && node !== document.body && depth < 5; depth += 1, node = node.parentElement) {
      const meta = normalizeText([classText(node), elementLabel(node), node.getAttribute("role") || ""].join(" "));
      if (/btn-greet|btn-doc|button-chat|button-list|operate-side|打招呼|立即沟通|沟通/.test(meta)) {
        add(node);
      }
    }
    return targets;
  }

  function hoverElement(el) {
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const rect = el.getBoundingClientRect();
    const cx = rect.left + Math.max(1, rect.width / 2);
    const cy = rect.top + Math.max(1, rect.height / 2);
    const opts = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy };
    ["mouseover", "mouseenter", "mousemove"].forEach((type) => {
      el.dispatchEvent(new MouseEvent(type, opts));
    });
  }

  async function favoriteByRecruitApi(candidate) {
    const attempts = uniqueAttempts([
      { source: "recommend", jobId: candidate.bossJobId || candidate.jobId || "" },
      { source: "0", jobId: candidate.bossJobId || candidate.jobId || "" },
      { source: "0", jobId: "" }
    ]);
    const zpToken = readCookie("bst");
    let lastFailure = null;

    for (const attempt of attempts) {
      const form = new URLSearchParams();
      form.set("geekId", candidate.geekId || "");
      form.set("securityId", candidate.securityId || "");
      form.set("source", attempt.source);
      if (attempt.jobId) form.set("jobId", attempt.jobId);
      try {
        const resp = await fetch("/wapi/zprecruit/chat/favorite/add", {
          method: "POST",
          credentials: "include",
          headers: {
            "Accept": "application/json, text/plain, */*",
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            "X-Requested-With": "XMLHttpRequest",
            "Referer": location.href,
            ...(zpToken ? { "zp_token": zpToken } : {})
          },
          body: form.toString()
        });
        const raw = await resp.text();
        let data = null;
        try { data = JSON.parse(raw); } catch (_) {}
        if (!resp.ok) {
          if (resp.status === 401 || resp.status === 403) {
            return { ok: false, blocked: true, reason: `接口登录失效 HTTP ${resp.status}` };
          }
          lastFailure = { ok: false, reason: `接口 HTTP ${resp.status}`, detail: raw.slice(0, 200) };
          continue;
        }
        const code = data && (data.code ?? (data.zpData && data.zpData.code));
        const message = data && (data.message || data.msg || (data.zpData && (data.zpData.message || data.zpData.msg)) || "");
        if (code === 0 || code === "0") {
          return {
            ok: true,
            detail: `接口 code=0 source=${attempt.source}${attempt.jobId ? ` jobId=${attempt.jobId}` : ""}${message ? ` msg=${message}` : ""}`
          };
        }
        if (/登录|登陆|认证|验证|captcha|token/i.test(message || raw)) {
          return { ok: false, blocked: true, reason: `接口提示登录/验证问题: ${message || raw.slice(0, 100)}` };
        }
        lastFailure = {
          ok: false,
          reason: `接口业务失败 source=${attempt.source} code=${code ?? "?"}${message ? ` ${message}` : ""}`,
          detail: raw.slice(0, 260)
        };
      } catch (error) {
        lastFailure = { ok: false, reason: `接口异常: ${error && error.message ? error.message : String(error)}` };
      }
    }
    return lastFailure || { ok: false, reason: "接口不可用" };
  }

  function uniqueAttempts(attempts) {
    const seen = new Set();
    return attempts.filter((attempt) => {
      const key = `${attempt.source}|${attempt.jobId || ""}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function currentRecommendJobId() {
    try {
      const params = new URL(location.href).searchParams;
      return params.get("jobid") || params.get("jobId") || "";
    } catch (_) {
      return "";
    }
  }

  function normalizeTargetJobInPage(job) {
    if (!job || typeof job !== "object") return null;
    const text = (value) => String(value || "").trim();
    const out = {
      jobId: sanitizeJobIdInPage(job.jobId || job.encryptJobId || ""),
      city: text(job.city || job.region || job.location),
      title: text(job.title || job.jobTitle || job.name),
      label: text(job.label)
    };
    return (out.jobId || out.city || out.title || out.label) ? out : null;
  }

  function sanitizeJobIdInPage(value) {
    const text = String(value || "").trim();
    if (!/^[A-Za-z0-9_-]{8,}$/.test(text)) return "";
    if (!/[A-Za-z]/.test(text)) return "";
    return text;
  }

  function isRecommendPage() {
    return location.pathname.includes("/web/frame/recommend")
      || location.pathname.includes("/web/chat/recommend")
      || /推荐牛人/.test(document.body ? document.body.innerText || "" : "");
  }

  function detectBlockers() {
    const text = document.body ? document.body.innerText || "" : "";
    const blockers = [];
    const securityHints = ["安全验证", "身份验证", "验证码", "拖动滑块", "滑块验证", "人机验证", "访问异常", "操作频繁", "环境异常"];
    const loginHints = ["登录/注册", "扫码登录", "登录后继续", "当前登录状态已失效", "求职登录", "注册登录"];
    const upperLimitHints = ["今日沟通已达上限", "打招呼次数已达上限", "今日招呼已达上限", "沟通次数已达上限", "已达今日上限"];
    const recruiterHints = ["职位管理", "推荐牛人", "牛人管理", "沟通", "意向沟通", "收藏牛人", "互动"];
    if (securityHints.some((hint) => text.includes(hint))) blockers.push("安全验证/验证码");
    if (upperLimitHints.some((hint) => text.includes(hint))) blockers.push("沟通/打招呼上限");
    if (loginHints.some((hint) => text.includes(hint)) && !recruiterHints.some((hint) => text.includes(hint))) {
      blockers.push("登录失效或待登录");
    }
    return Array.from(new Set(blockers));
  }

  function readCookie(name) {
    const prefix = `${name}=`;
    return document.cookie.split(";").map((s) => s.trim()).find((s) => s.startsWith(prefix))?.slice(prefix.length) || "";
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  } catch (error) {
    const text = error && (error.stack || error.message) ? (error.stack || error.message) : String(error);
    return {
      liveMode: true,
      ok: false,
      error: text.slice(0, 500),
      url: location.href,
      isRecommendFrame: location.pathname.includes("/web/frame/recommend"),
      scanned: 0,
      eligible: 0,
      logs: [`实时脚本异常: ${text.slice(0, 300)}`]
    };
  }
}

async function diagnoseCurrentPage() {
  if (!location.href.includes("zhipin.com")) {
    return { ok: false, error: `不是 BOSS 页面: ${location.href}` };
  }

  const text = document.body ? document.body.innerText || "" : "";
  const scope = findCandidateScope();
  const favoriteLike = collectFavoriteLike(scope || document.body).slice(0, 8);
  const recommendProbe = await probeRecommendSample();
  return {
    ok: true,
    url: location.href,
    isRecommendFrame: location.pathname.includes("/web/frame/recommend"),
    path: location.pathname,
    pageKind: pageKind(),
    textLength: text.length,
    blockers: detectBlockers(),
    hasCandidateScope: !!scope,
    favoriteLike,
    recommendProbe
  };

  function collectFavoriteLike(scopeNode) {
    if (!scopeNode) return [];
    const out = [];
    const seen = new Set();
    const selectors = "button,a,span,[role='button'],[title],[aria-label],[class*='favorite'],[class*='collect'],[class*='bookmark'],[class*='star']";
    scopeNode.querySelectorAll(selectors).forEach((el) => {
      if (seen.has(el)) return;
      seen.add(el);
      if (!isVisible(el)) return;
      const label = elementLabel(el);
      const className = String(el.className || "");
      const looksFavorite = /收藏|favorite|collect|bookmark|star/i.test(`${label} ${className} ${el.getAttribute("title") || ""} ${el.getAttribute("aria-label") || ""}`);
      if (!looksFavorite) return;
      const rect = el.getBoundingClientRect();
      out.push({
        text: label.slice(0, 40),
        selector: el.tagName.toLowerCase(),
        className: className.slice(0, 60),
        top: Math.round(rect.top),
        left: Math.round(rect.left)
      });
    });
    return out;
  }

  function findCandidateScope() {
    const emptyChatFavorite = location.pathname.includes("/web/chat/index") && /暂无牛人|查看全部收藏牛人/.test(text);
    if (emptyChatFavorite) return null;
    const selectors = [
      "[class*='geek-detail']",
      "[class*='resume-detail']",
      "[class*='geek-card']",
      "[class*='resume']",
      "[class*='candidate']",
      "[class*='detail']",
      ".boss-popup",
      ".dialog-container",
      "main"
    ];
    for (const selector of selectors) {
      const nodes = document.querySelectorAll(selector);
      for (const node of nodes) {
        if (!isVisibleLoose(node)) continue;
        const t = node.innerText || node.textContent || "";
        if (t.length < 20) continue;
        if (/收藏|工作经历|教育经历|个人优势|求职期望|沟通|简历|牛人/.test(t)) return node;
      }
    }
    if (/工作经历|教育经历|个人优势|求职期望|简历/.test(text)) return document.body;
    return null;
  }

  function detectBlockers() {
    const blockers = [];
    const securityHints = ["安全验证", "身份验证", "验证码", "拖动滑块", "滑块验证", "人机验证", "访问异常", "操作频繁"];
    const loginHints = ["登录/注册", "扫码登录", "登录后继续", "当前登录状态已失效", "求职登录", "注册登录"];
    const recruiterHints = ["职位管理", "推荐牛人", "牛人管理", "沟通", "意向沟通"];
    if (securityHints.some((hint) => text.includes(hint))) blockers.push("安全验证/验证码");
    if (loginHints.some((hint) => text.includes(hint)) && !recruiterHints.some((hint) => text.includes(hint))) {
      blockers.push("登录失效或待登录");
    }
    return blockers;
  }

  function pageKind() {
    if (location.pathname.includes("/web/chat/index")) return "沟通页";
    if (location.pathname.includes("/web/chat/geek")) return "候选人详情页";
    if (location.pathname.includes("/web/frame/recommend")) return "推荐牛人frame";
    if (location.pathname.includes("/web/chat/recommend")) return "推荐牛人页";
    return location.pathname || "未知页面";
  }

  async function probeRecommendSample() {
    let jobId = "";
    try {
      const params = new URL(location.href).searchParams;
      jobId = params.get("jobid") || params.get("jobId") || "";
    } catch (_) {}
    if (!jobId) return "";
    const chunks = [];
    for (const page of [1, 2, 3]) {
      try {
        const endpoint = `/wapi/zpjob/rec/geek/list?age=16,-1&activation=0&recentNotView=0&gender=0&exchangeResumeWithColleague=0&degree=0&intention=0&experience=0&salary=0&jobId=${encodeURIComponent(jobId)}&page=${page}&coverScreenMemory=0&cardType=0`;
        const resp = await fetch(endpoint, {
          credentials: "include",
          headers: {
            "Accept": "application/json, text/plain, */*",
            "X-Requested-With": "XMLHttpRequest",
            "Referer": location.href
          }
        });
        const raw = await resp.text();
        let data = null;
        try { data = JSON.parse(raw); } catch (_) {}
        const list = (((data || {}).zpData || {}).geekList) || [];
        const names = list.slice(0, 4).map((item) => {
          const card = item.geekCard || {};
          return card.geekName || item.geekName || "";
        }).filter(Boolean);
        chunks.push(`p${page}:${list.length}${names.length ? `(${names.join("/")})` : ""}`);
        if (!list.length) break;
      } catch (error) {
        chunks.push(`p${page}:异常`);
        break;
      }
    }
    return chunks.join(" ");
  }

  function elementLabel(el) {
    return [
      el.innerText || el.textContent || "",
      el.getAttribute("title") || "",
      el.getAttribute("aria-label") || ""
    ].join(" ").replace(/\s+/g, " ").trim();
  }

  function isVisible(el) {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== "none"
      && style.visibility !== "hidden"
      && rect.width > 0
      && rect.height > 0
      && rect.width * rect.height < 60000;
  }

  function isVisibleLoose(el) {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== "none"
      && style.visibility !== "hidden"
      && rect.width > 0
      && rect.height > 0;
  }
}
