let pollTimer = null;
let followLog = true;
const manifestVersion = chrome.runtime.getManifest().version;
let runtimeVersion = "";
let versionMismatch = false;
let warnedVersionMismatch = false;
let licenseActive = false;
let licenseStatusText = "检查中";
let licenseRefreshLockedUntil = 0;
let recommendJobs = [];
let loadingJobs = false;

const DEFAULT_LIVE_LIMIT = 10;
const MAX_LIVE_LIMIT = 100;

const els = {
  status: document.getElementById("status"),
  version: document.getElementById("version"),
  liveLimitInput: document.getElementById("liveLimitInput"),
  done: document.getElementById("done"),
  success: document.getElementById("success"),
  loadJobsBtn: document.getElementById("loadJobsBtn"),
  jobSelect: document.getElementById("jobSelect"),
  jobHint: document.getElementById("jobHint"),
  liveBtn: document.getElementById("liveBtn"),
  diagnoseBtn: document.getElementById("diagnoseBtn"),
  pauseBtn: document.getElementById("pauseBtn"),
  stopBtn: document.getElementById("stopBtn"),
  followLog: document.getElementById("followLog"),
  log: document.getElementById("log"),
  licenseBadge: document.getElementById("licenseBadge"),
  licenseDetail: document.getElementById("licenseDetail"),
  licenseInput: document.getElementById("licenseInput"),
  activateBtn: document.getElementById("activateBtn"),
  purchaseBtn: document.getElementById("purchaseBtn"),
  refreshLicenseBtn: document.getElementById("refreshLicenseBtn"),
  licenseCooldown: document.getElementById("licenseCooldown")
};

els.loadJobsBtn.addEventListener("click", loadRecommendJobs);
els.liveBtn.addEventListener("click", startLiveRun);
els.diagnoseBtn.addEventListener("click", diagnosePage);
els.pauseBtn.addEventListener("click", togglePauseRun);
els.stopBtn.addEventListener("click", stopRun);
els.activateBtn.addEventListener("click", activateLicense);
els.purchaseBtn.addEventListener("click", openPurchasePage);
els.refreshLicenseBtn.addEventListener("click", refreshLicense);
els.licenseInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    activateLicense();
  }
});
els.followLog.addEventListener("change", () => {
  followLog = els.followLog.checked;
  if (followLog) scrollLogToBottom();
});
els.log.addEventListener("scroll", () => {
  if (isLogNearBottom()) return;
  followLog = false;
  els.followLog.checked = false;
});

els.version.textContent = `v${manifestVersion}`;

refreshState();
pollTimer = setInterval(refreshState, 300);
setInterval(updateLicenseCooldownText, 1000);

async function startLiveRun() {
  if (versionMismatch) {
    appendLocalLog(`扩展版本不一致：弹窗 v${manifestVersion}，后台 v${runtimeVersion || "未知"}；请在扩展管理页重新加载`);
    setStatus("blocked", "请重新加载扩展");
    return;
  }
  if (!await ensureLicensed()) return;

  els.liveBtn.disabled = true;
  els.stopBtn.disabled = false;
  const liveLimit = readLiveLimit();
  const targetJob = selectedJob();
  els.done.textContent = "0";
  els.success.textContent = "0";
  setStatus("running", "实时打招呼中");
  await chrome.runtime.sendMessage({ type: "START_LIVE", limit: liveLimit, targetJob });
  await refreshState();
}

async function togglePauseRun() {
  const text = String(els.pauseBtn.textContent || "");
  els.pauseBtn.disabled = true;
  if (text.includes("继续")) {
    if (!await ensureLicensed()) {
      await refreshState();
      return;
    }
    setStatus("running", "继续打招呼中");
    appendLocalLog("已发送继续请求");
    try {
      await chrome.runtime.sendMessage({ type: "RESUME_LIVE" });
    } catch (error) {
      appendLocalLog(error && error.message ? error.message : String(error));
    } finally {
      await refreshState();
    }
    return;
  }

  setStatus("pausing", "正在暂停");
  appendLocalLog("已发送暂停请求");
  try {
    await chrome.runtime.sendMessage({ type: "PAUSE_LIVE" });
  } catch (error) {
    appendLocalLog(error && error.message ? error.message : String(error));
  } finally {
    await refreshState();
  }
}

async function loadRecommendJobs() {
  loadingJobs = true;
  els.loadJobsBtn.disabled = true;
  els.loadJobsBtn.textContent = "读取中";
  els.jobHint.textContent = "正在读取推荐牛人页顶部岗位...";
  try {
    const result = await chrome.runtime.sendMessage({ type: "GET_RECOMMEND_JOBS" });
    if (!result || !result.ok) {
      recommendJobs = [];
      renderJobOptions();
      const reason = result && (result.error || result.reason) ? (result.error || result.reason) : "读取失败";
      els.jobHint.textContent = reason;
      appendLocalLog(`读取岗位失败: ${reason}`);
      return;
    }
    recommendJobs = Array.isArray(result.jobs) ? result.jobs : [];
    renderJobOptions();
    els.jobHint.textContent = recommendJobs.length
      ? `已读取 ${recommendJobs.length} 个岗位，请选择目标城市岗位。`
      : "未读取到岗位，继续运行会使用当前页面岗位。";
    appendLocalLog(`读取岗位 ${recommendJobs.length} 个`);
  } catch (error) {
    const text = error && error.message ? error.message : String(error);
    els.jobHint.textContent = text;
    appendLocalLog(`读取岗位异常: ${text}`);
  } finally {
    loadingJobs = false;
    els.loadJobsBtn.disabled = false;
    els.loadJobsBtn.textContent = "读取岗位";
  }
}

async function stopRun() {
  els.stopBtn.disabled = true;
  els.pauseBtn.disabled = true;
  setStatus("stopping", "正在停止");
  appendLocalLog("已发送停止请求");
  try {
    await chrome.runtime.sendMessage({ type: "STOP" });
  } catch (error) {
    appendLocalLog(error && error.message ? error.message : String(error));
  } finally {
    await refreshState();
  }
}

async function diagnosePage() {
  els.diagnoseBtn.disabled = true;
  appendLocalLog("开始诊断当前页");
  try {
    await chrome.runtime.sendMessage({ type: "DIAGNOSE" });
    await refreshState();
  } catch (error) {
    appendLocalLog(error && error.message ? error.message : String(error));
  } finally {
    els.diagnoseBtn.disabled = false;
  }
}

async function refreshState() {
  try {
    const state = await chrome.runtime.sendMessage({ type: "GET_STATE" });
    renderState(state || {});
  } catch (error) {
    appendLocalLog(error && error.message ? error.message : String(error));
  }
}

function renderState(state) {
  const status = state.status || "idle";
  const paused = status === "paused" || !!state.paused;
  const shouldStick = followLog && isLogNearBottom();
  runtimeVersion = state.runtimeVersion || state.version || "";
  renderLicense(state.license || {});
  versionMismatch = !!runtimeVersion && runtimeVersion !== manifestVersion;
  if (!versionMismatch) warnedVersionMismatch = false;
  els.version.textContent = versionMismatch
    ? `v${manifestVersion} / 后台 ${runtimeVersion}`
    : `v${manifestVersion}`;
  els.version.classList.toggle("mismatch", versionMismatch);
  setStatus(status, normalizeStatusText(state.message || "准备就绪"));
  els.done.textContent = String(state.done || 0);
  els.success.textContent = String(state.success || 0);
  const running = !!state.running
    && status !== "stopping"
    && status !== "paused"
    && status !== "stopped"
    && status !== "idle"
    && status !== "done"
    && status !== "blocked"
    && status !== "error";
  els.stopBtn.disabled = !(running || paused);
  els.pauseBtn.disabled = !(running || paused) || versionMismatch || !licenseActive;
  els.pauseBtn.textContent = paused ? "继续" : "暂停";
  els.liveBtn.disabled = running || paused || versionMismatch || !licenseActive;
  els.liveLimitInput.disabled = running || paused;
  if ((running || paused) && state.total) {
    els.liveLimitInput.value = String(state.total);
  }
  els.diagnoseBtn.disabled = running;
  els.loadJobsBtn.disabled = running || loadingJobs;
  els.jobSelect.disabled = running || paused;
  els.log.textContent = (state.logs || []).join("\n");
  if (versionMismatch && !warnedVersionMismatch) {
    warnedVersionMismatch = true;
    appendLocalLog(`扩展版本不一致：弹窗 v${manifestVersion}，后台 v${runtimeVersion}；请在 edge://extensions 重新加载`);
  }
  if (shouldStick) scrollLogToBottom();
}

async function activateLicense() {
  const orderNo = String(els.licenseInput.value || "").trim();
  if (!orderNo) {
    renderLicense({ active: false, reason: "请先粘贴爱发电订单号" });
    return;
  }

  els.activateBtn.disabled = true;
  els.activateBtn.textContent = "激活中";
  renderLicense({ active: false, pending: true, reason: "正在连接授权服务器..." });
  try {
    const result = await chrome.runtime.sendMessage({ type: "ACTIVATE_LICENSE", licenseKey: orderNo });
    if (!result || !result.ok) {
      renderLicense({ active: false, reason: result && result.reason ? result.reason : "激活失败" });
      appendLocalLog(`授权激活失败: ${result && result.reason ? result.reason : "未知错误"}`);
      return;
    }
    els.licenseInput.value = "";
    renderLicense(result.license || { active: true });
    appendLocalLog("授权激活成功");
    await refreshState();
  } catch (error) {
    const text = error && error.message ? error.message : String(error);
    renderLicense({ active: false, reason: text });
    appendLocalLog(`授权激活异常: ${text}`);
  } finally {
    els.activateBtn.disabled = false;
    els.activateBtn.textContent = "激活";
  }
}

async function openPurchasePage() {
  try {
    await chrome.tabs.create({ url: "https://ifdian.net/a/sxhrhelper" });
  } catch (error) {
    const text = error && error.message ? error.message : String(error);
    appendLocalLog(`打开购买页失败: ${text}`);
  }
}

async function refreshLicense() {
  els.refreshLicenseBtn.disabled = true;
  els.refreshLicenseBtn.textContent = "检测中";
  renderLicense({ active: licenseActive, pending: true, reason: "正在重新检测授权状态..." });
  try {
    const result = await chrome.runtime.sendMessage({ type: "REFRESH_LICENSE" });
    renderLicense(result && result.license ? result.license : {});
    if (!result || !result.ok) {
      const reason = result && result.reason ? result.reason : "检测失败";
      appendLocalLog(`重新检测授权失败: ${reason}`);
    } else {
      appendLocalLog("重新检测授权成功");
    }
    await refreshState();
  } catch (error) {
    const text = error && error.message ? error.message : String(error);
    renderLicense({ active: false, reason: text });
    appendLocalLog(`重新检测授权异常: ${text}`);
  } finally {
    els.refreshLicenseBtn.textContent = "重新检测";
    updateLicenseCooldownText();
  }
}

async function ensureLicensed() {
  try {
    const result = await chrome.runtime.sendMessage({ type: "CHECK_LICENSE" });
    renderLicense(result && result.license ? result.license : {});
    if (result && result.ok && result.license && result.license.active) return true;
    const reason = result && result.reason ? result.reason : licenseStatusText || "未激活";
    setStatus("blocked", "需要激活");
    appendLocalLog(`未激活，已阻止开始任务: ${reason}`);
    return false;
  } catch (error) {
    const text = error && error.message ? error.message : String(error);
    renderLicense({ active: false, reason: text });
    setStatus("blocked", "授权检查失败");
    appendLocalLog(`授权检查失败: ${text}`);
    return false;
  }
}

function renderLicense(license) {
  licenseActive = !!license.active;
  licenseRefreshLockedUntil = Number(license.refresh_locked_until || license.next_refresh_at || 0) || 0;
  let badgeText = "未激活";
  let badgeClass = "inactive";
  if (license.pending) {
    badgeText = "检查中";
    badgeClass = "pending";
  } else if (licenseActive) {
    badgeText = "已激活";
    badgeClass = "active";
  }

  const detail = licenseActive
    ? `套餐 ${license.plan || "-"}，到期 ${formatExpire(license.expires_at)}`
    : (license.reason || "付款后粘贴爱发电订单号激活");
  licenseStatusText = detail;
  els.licenseBadge.textContent = badgeText;
  els.licenseBadge.className = `licenseBadge ${badgeClass}`;
  els.licenseDetail.textContent = detail;
  updateLicenseCooldownText();
}

function updateLicenseCooldownText() {
  const remainingMs = Math.max(0, licenseRefreshLockedUntil - Date.now());
  const locked = remainingMs > 0;
  const remainingText = formatCooldownText(remainingMs);
  if (els.refreshLicenseBtn) {
    els.refreshLicenseBtn.disabled = locked;
    els.refreshLicenseBtn.textContent = locked ? remainingText : "重新检测";
  }
  if (els.licenseCooldown) {
    els.licenseCooldown.textContent = locked
      ? `重新检测冷却中，约 ${remainingText}后可再次检测。`
      : "";
  }
}

function formatCooldownText(ms) {
  const seconds = Math.max(1, Math.ceil(Number(ms || 0) / 1000));
  if (seconds < 60) return `${seconds}秒`;
  return `${Math.ceil(seconds / 60)}分钟`;
}

function formatExpire(value) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString();
}

function readLiveLimit() {
  const text = String(els.liveLimitInput.value || "").trim();
  const parsed = text ? Number(text) : DEFAULT_LIVE_LIMIT;
  const count = Number.isFinite(parsed) ? Math.floor(parsed) : DEFAULT_LIVE_LIMIT;
  const limit = Math.max(1, Math.min(MAX_LIVE_LIMIT, count));
  els.liveLimitInput.value = String(limit);
  return limit;
}

function renderJobOptions() {
  const previous = els.jobSelect.value;
  els.jobSelect.innerHTML = "";
  const defaultOption = document.createElement("option");
  defaultOption.value = "";
  defaultOption.textContent = "当前页面岗位";
  els.jobSelect.appendChild(defaultOption);

  const groups = new Map();
  for (const job of recommendJobs) {
    const city = cleanText(job.city || "未识别城市");
    if (!groups.has(city)) groups.set(city, []);
    groups.get(city).push(job);
  }

  Array.from(groups.keys()).sort((a, b) => {
    if (a === "未识别城市") return 1;
    if (b === "未识别城市") return -1;
    return a.localeCompare(b, "zh-Hans-CN");
  }).forEach((city) => {
    const optgroup = document.createElement("optgroup");
    optgroup.label = city;
    groups.get(city).forEach((job, index) => {
      const option = document.createElement("option");
      option.value = String(recommendJobs.indexOf(job));
      const title = cleanText(job.title || job.label || "未识别岗位");
      const idTail = job.jobId ? ` · ${String(job.jobId).slice(-6)}` : "";
      option.textContent = `${city} | ${title}${idTail}`;
      optgroup.appendChild(option);
    });
    els.jobSelect.appendChild(optgroup);
  });

  if (previous && Array.from(els.jobSelect.options).some((option) => option.value === previous)) {
    els.jobSelect.value = previous;
  }
}

function selectedJob() {
  const value = String(els.jobSelect.value || "");
  if (!value) return null;
  const index = Number(value);
  if (!Number.isInteger(index) || index < 0 || index >= recommendJobs.length) return null;
  const job = recommendJobs[index] || null;
  if (!job) return null;
  return {
    jobId: cleanText(job.jobId || ""),
    city: cleanText(job.city || ""),
    title: cleanText(job.title || ""),
    label: cleanText(job.label || "")
  };
}

function cleanText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function normalizeStatusText(text) {
  return text === "等待导入" ? "准备就绪" : text;
}

function setStatus(status, text) {
  els.status.className = `status ${status}`;
  els.status.textContent = text;
}

function appendLocalLog(line) {
  const shouldStick = followLog && isLogNearBottom();
  const old = els.log.textContent ? `${els.log.textContent}\n` : "";
  els.log.textContent = `${old}${new Date().toLocaleTimeString()} ${line}`;
  if (shouldStick) scrollLogToBottom();
}

function isLogNearBottom() {
  return els.log.scrollHeight - els.log.scrollTop - els.log.clientHeight < 16;
}

function scrollLogToBottom() {
  els.log.scrollTop = els.log.scrollHeight;
}

window.addEventListener("unload", () => {
  if (pollTimer) clearInterval(pollTimer);
});
