let candidates = [];
let pollTimer = null;
let followLog = true;
const manifestVersion = chrome.runtime.getManifest().version;
let runtimeVersion = "";
let versionMismatch = false;
let warnedVersionMismatch = false;
let payloadAgeWarning = "";
const DEFAULT_LIVE_LIMIT = 10;
const MAX_LIVE_LIMIT = 100;

const els = {
  fileInput: document.getElementById("fileInput"),
  status: document.getElementById("status"),
  version: document.getElementById("version"),
  liveLimitInput: document.getElementById("liveLimitInput"),
  done: document.getElementById("done"),
  success: document.getElementById("success"),
  candidateList: document.getElementById("candidateList"),
  startBtn: document.getElementById("startBtn"),
  liveBtn: document.getElementById("liveBtn"),
  greetBtn: document.getElementById("greetBtn"),
  diagnoseBtn: document.getElementById("diagnoseBtn"),
  stopBtn: document.getElementById("stopBtn"),
  followLog: document.getElementById("followLog"),
  log: document.getElementById("log")
};

els.fileInput.addEventListener("change", handleFile);
els.startBtn.addEventListener("click", startRun);
els.liveBtn.addEventListener("click", startLiveRun);
els.greetBtn.addEventListener("click", startGreetRun);
els.diagnoseBtn.addEventListener("click", diagnosePage);
els.stopBtn.addEventListener("click", stopRun);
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

async function handleFile(event) {
  const file = event.target.files && event.target.files[0];
  if (!file) return;

  try {
    const text = await file.text();
    const payload = JSON.parse(text);
    candidates = Array.isArray(payload.items) ? payload.items : [];
    payloadAgeWarning = buildPayloadAgeWarning(payload);
    renderCandidates();
    els.startBtn.disabled = candidates.length === 0;
    setStatus("ready", `已导入 ${candidates.length} 人`);
    appendLocalLog(`导入 ${candidates.length} 个候选人`);
    if (payloadAgeWarning) appendLocalLog(payloadAgeWarning);
  } catch (error) {
    candidates = [];
    payloadAgeWarning = "";
    renderCandidates();
    els.startBtn.disabled = true;
    setStatus("blocked", "JSON 解析失败");
    appendLocalLog(error && error.message ? error.message : String(error));
  }
}

async function startRun() {
  if (!candidates.length) return;
  if (versionMismatch) {
    appendLocalLog(`扩展版本不一致：弹窗 v${manifestVersion}，后台 v${runtimeVersion || "未知"}；请在扩展管理页重新加载`);
    setStatus("blocked", "请重新加载扩展");
    return;
  }
  if (payloadAgeWarning) appendLocalLog(payloadAgeWarning);
  els.startBtn.disabled = true;
  els.stopBtn.disabled = false;
  setStatus("running", "运行中");
  await chrome.runtime.sendMessage({ type: "START", items: candidates });
  await refreshState();
}

async function startLiveRun() {
  if (versionMismatch) {
    appendLocalLog(`扩展版本不一致：弹窗 v${manifestVersion}，后台 v${runtimeVersion || "未知"}；请在扩展管理页重新加载`);
    setStatus("blocked", "请重新加载扩展");
    return;
  }
  els.startBtn.disabled = true;
  els.liveBtn.disabled = true;
  els.stopBtn.disabled = false;
  const liveLimit = readLiveLimit();
  els.done.textContent = "0";
  els.success.textContent = "0";
  setStatus("running", "实时打招呼中");
  await chrome.runtime.sendMessage({ type: "START_LIVE", limit: liveLimit });
  await refreshState();
}

async function startGreetRun() {
  if (versionMismatch) {
    appendLocalLog(`扩展版本不一致：弹窗 v${manifestVersion}，后台 v${runtimeVersion || "未知"}；请在扩展管理页重新加载`);
    setStatus("blocked", "请重新加载扩展");
    return;
  }
  els.startBtn.disabled = true;
  els.liveBtn.disabled = true;
  els.greetBtn.disabled = true;
  els.stopBtn.disabled = false;
  const greetLimit = readLiveLimit();
  els.done.textContent = "0";
  els.success.textContent = "0";
  setStatus("running", "打招呼测试中");
  await chrome.runtime.sendMessage({ type: "START_GREET", limit: greetLimit });
  await refreshState();
}

async function stopRun() {
  els.stopBtn.disabled = true;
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
  const shouldStick = followLog && isLogNearBottom();
  runtimeVersion = state.runtimeVersion || state.version || "";
  versionMismatch = !!runtimeVersion && runtimeVersion !== manifestVersion;
  if (!versionMismatch) warnedVersionMismatch = false;
  els.version.textContent = versionMismatch
    ? `v${manifestVersion} / 后台 ${runtimeVersion}`
    : `v${manifestVersion}`;
  els.version.classList.toggle("mismatch", versionMismatch);
  setStatus(status, state.message || "等待导入");
  els.done.textContent = String(state.done || 0);
  els.success.textContent = String(state.success || 0);
  const running = !!state.running && status !== "stopping" && status !== "stopped" && status !== "idle" && status !== "done" && status !== "blocked" && status !== "error";
  els.stopBtn.disabled = !running;
  els.startBtn.disabled = running || candidates.length === 0 || versionMismatch;
  els.liveBtn.disabled = running || versionMismatch;
  els.greetBtn.disabled = running || versionMismatch;
  els.liveLimitInput.disabled = running;
  els.diagnoseBtn.disabled = running;
  els.log.textContent = (state.logs || []).join("\n");
  if (versionMismatch && !warnedVersionMismatch) {
    warnedVersionMismatch = true;
    appendLocalLog(`扩展版本不一致：弹窗 v${manifestVersion}，后台 v${runtimeVersion}；请在 chrome://extensions 重新加载`);
  }
  if (shouldStick) scrollLogToBottom();
}

function renderCandidates() {
  els.done.textContent = "0";
  els.success.textContent = "0";
  els.candidateList.innerHTML = "";

  candidates.forEach((item) => {
    const li = document.createElement("li");
    const strong = document.createElement("strong");
    const span = document.createElement("span");
    strong.textContent = item.name || "未知候选人";
    span.textContent = `${item.region || "未知地区"} | ${item.jobTitle || "未知岗位"}`;
    li.append(strong, span);
    els.candidateList.appendChild(li);
  });
}

function readLiveLimit() {
  const text = String(els.liveLimitInput.value || "").trim();
  const parsed = text ? Number(text) : DEFAULT_LIVE_LIMIT;
  const count = Number.isFinite(parsed) ? Math.floor(parsed) : DEFAULT_LIVE_LIMIT;
  const limit = Math.max(1, Math.min(MAX_LIVE_LIMIT, count));
  els.liveLimitInput.value = String(limit);
  return limit;
}

function buildPayloadAgeWarning(payload) {
  const raw = payload && payload.generatedAt;
  if (!raw) return "";
  const generatedAt = new Date(raw);
  if (Number.isNaN(generatedAt.getTime())) return "";
  const ageMs = Date.now() - generatedAt.getTime();
  const ageSeconds = Math.max(0, Math.round(ageMs / 1000));
  if (ageSeconds < 60) return "";
  const minutes = Math.floor(ageSeconds / 60);
  const seconds = ageSeconds % 60;
  const ageText = minutes > 0 ? `${minutes}分${seconds}秒` : `${seconds}秒`;
  if (ageSeconds >= 180) {
    return `JSON 已生成 ${ageText}，推荐池大概率已刷新；建议重新跑阶段2后立刻导入`;
  }
  return `JSON 已生成 ${ageText}，推荐池可能已变化；建议尽快开始`;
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
