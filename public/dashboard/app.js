const state = {
  view: "overview",
  chatId: null,
  taskFilter: "all",
  taskSearch: "",
  pendingForceSubmit: false,
  notifyTimer: null,
  exactTimer: null,
  countdownTimer: null,
  bgWorker: null,
  swReg: null,
  pendingTasksCache: [],
  leadMinutes: 10,
  alertsEnabled: localStorage.getItem("pa_alerts_enabled") !== "false",
  activeAlertTask: null,
  alertQueue: []
};

const NOTIFIED_STORAGE_KEY = "pa_notified_tasks_v1";
const WIN_ALERT_PREF_KEY = "pa_task_win_alert_v1";
const MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"
];

const $ = (id) => document.getElementById(id);

function escapeHtml(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getISTParts(date = new Date()) {
  const ist = new Date(date.getTime() + 330 * 60 * 1000);
  return {
    year: ist.getUTCFullYear(),
    month: ist.getUTCMonth() + 1,
    day: ist.getUTCDate(),
    hour24: ist.getUTCHours(),
    minute: ist.getUTCMinutes(),
    second: ist.getUTCSeconds()
  };
}

function formatIST(iso) {
  if (!iso) return "Unscheduled";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    dateStyle: "medium",
    timeStyle: "short",
    hour12: true
  }).format(d);
}

function formatCountdown(scheduledIso) {
  if (!scheduledIso) return { text: "", due: false };
  const diffMs = new Date(scheduledIso).getTime() - Date.now();
  if (Number.isNaN(diffMs)) return { text: "", due: false };
  if (diffMs <= 0) return { text: "🔔 Due now", due: true };

  const totalSec = Math.floor(diffMs / 1000);
  const days = Math.floor(totalSec / 86400);
  const hrs = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;

  if (days > 0) return { text: `⏱ ${days}d ${hrs}h left`, due: false };
  if (hrs > 0) return { text: `⏱ ${hrs}h ${mins}m left`, due: false };
  return { text: `⏱ ${mins}m ${String(secs).padStart(2, "0")}s left`, due: false };
}

function getNotifiedSet() {
  try {
    const raw = JSON.parse(localStorage.getItem(NOTIFIED_STORAGE_KEY) || "[]");
    return new Set(Array.isArray(raw) ? raw : []);
  } catch {
    return new Set();
  }
}

function saveNotifiedSet(set) {
  try {
    localStorage.setItem(NOTIFIED_STORAGE_KEY, JSON.stringify(Array.from(set).slice(-200)));
  } catch {
    // ignore
  }
}

function clearTaskNotifiedFlag(taskId) {
  const set = getNotifiedSet();
  for (const k of Array.from(set)) {
    if (k.startsWith(`${taskId}:`)) set.delete(k);
  }
  saveNotifiedSet(set);
}

function getWinAlertPrefs() {
  try {
    return JSON.parse(localStorage.getItem(WIN_ALERT_PREF_KEY) || "{}") || {};
  } catch {
    return {};
  }
}

function isTaskWindowsAlertOn(taskId) {
  const prefs = getWinAlertPrefs();
  return prefs[String(taskId)] !== false;
}

function setTaskWindowsAlert(taskId, enabled) {
  try {
    const prefs = getWinAlertPrefs();
    prefs[String(taskId)] = Boolean(enabled);
    localStorage.setItem(WIN_ALERT_PREF_KEY, JSON.stringify(prefs));
  } catch {
    // ignore
  }
}

function playAlertSound() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    [587.33, 880, 1046.5].forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + idx * 0.14);
      gain.gain.setValueAtTime(0.001, now + idx * 0.14);
      gain.gain.exponentialRampToValueAtTime(0.18, now + idx * 0.14 + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.14 + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.14);
      osc.stop(now + idx * 0.14 + 0.36);
    });
  } catch {
    // ignore
  }
}

function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add("hidden"), 3500);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: "include",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !path.startsWith("/api/auth/")) {
    showLogin();
    throw new Error("Session expired");
  }
  if (!res.ok) {
    const err = new Error(data.error || data.message || "Request failed");
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function updateNotifyButton() {
  const btn = $("notify-btn");
  if (!btn) return;
  btn.classList.remove("btn-success", "btn-ghost", "btn-danger", "btn-warning");

  if (!state.alertsEnabled) {
    btn.textContent = "🔕 Alerts Off";
    btn.classList.add("btn-ghost");
    return;
  }

  if (!("Notification" in window)) {
    btn.textContent = "🔔 In-App Alerts";
    btn.classList.add("btn-ghost");
    return;
  }

  if (Notification.permission === "denied") {
    btn.textContent = "🚫 Popups Blocked";
    btn.classList.add("btn-danger");
    return;
  }

  if (Notification.permission === "default") {
    btn.textContent = "🔔 Allow Popups";
    btn.classList.add("btn-warning");
    return;
  }

  btn.textContent = "🔔 Alerts On";
  btn.classList.add("btn-success");
}

async function toggleAlerts() {
  if ("Notification" in window && Notification.permission === "denied") {
    showToast("Chrome blocked notifications! Click the site icon left of the URL -> Notifications -> Allow.");
    return;
  }

  if ("Notification" in window && Notification.permission === "default") {
    state.alertsEnabled = true;
    localStorage.setItem("pa_alerts_enabled", "true");
    await Notification.requestPermission();
    updateNotifyButton();
    if (Notification.permission === "granted") {
      await showDesktopPopup("🔔 Windows Alerts Enabled", "You will now receive bottom-right popups when tasks are due.");
      showToast("Windows desktop popups enabled!");
    } else {
      showToast("Permission not granted for desktop popups.");
    }
    return;
  }

  if (state.alertsEnabled) {
    state.alertsEnabled = false;
    localStorage.setItem("pa_alerts_enabled", "false");
    updateNotifyButton();
    showToast("Dashboard alerts turned OFF.");
    return;
  }

  state.alertsEnabled = true;
  localStorage.setItem("pa_alerts_enabled", "true");
  updateNotifyButton();
  playAlertSound();
  await checkDueBrowserNotifications(true);
  showToast("Dashboard alerts turned ON.");
}

async function showDesktopPopup(title, body, tag = undefined) {
  if (!("Notification" in window) || Notification.permission !== "granted") {
    return false;
  }
  try {
    if (state.swReg && state.swReg.showNotification) {
      await state.swReg.showNotification(title, {
        body,
        tag,
        requireInteraction: true
      });
      return true;
    }
  } catch {
    // fallback to window Notification
  }
  const notif = new Notification(title, {
    body,
    tag,
    requireInteraction: true
  });
  notif.onclick = () => {
    window.focus();
    notif.close();
  };
  return true;
}

function showAlertModal(task) {
  state.activeAlertTask = task;
  $("alert-task-title").textContent = task.title;
  $("alert-task-meta").textContent = `Scheduled for ${formatIST(task.scheduled_at)} (${task.duration_minutes || 30} min)`;
  $("alert-modal-backdrop").classList.remove("hidden");
}

function closeAlertModal() {
  $("alert-modal-backdrop").classList.add("hidden");
  state.activeAlertTask = null;
  if (state.alertQueue.length > 0) {
    showAlertModal(state.alertQueue.shift());
  }
}

async function checkDueBrowserNotifications(forceFetch = false) {
  if (!state.chatId || !state.alertsEnabled) return;
  try {
    if (forceFetch || !state.pendingTasksCache.length) {
      const { tasks } = await api("/api/tasks?status=pending");
      state.pendingTasksCache = tasks || [];
    }

    const tasks = state.pendingTasksCache;
    const nowMs = Date.now();
    const notified = getNotifiedSet();
    let changed = false;
    let soonestDelayMs = Infinity;

    for (const task of tasks) {
      if (!task.scheduled_at) continue;
      const schedMs = new Date(task.scheduled_at).getTime();
      if (Number.isNaN(schedMs)) continue;

      const key = `${task.id}:${task.scheduled_at}`;
      if (notified.has(key)) continue;

      // Fire Windows popup at exact scheduled time (schedMs)
      if (schedMs > nowMs) {
        soonestDelayMs = Math.min(soonestDelayMs, schedMs - nowMs);
        continue;
      }

      if (nowMs >= schedMs && nowMs <= schedMs + 12 * 3600 * 1000) {
        notified.add(key);
        changed = true;
        const winAlertOn = isTaskWindowsAlertOn(task.id);
        if (!winAlertOn) continue;

        playAlertSound();
        await showDesktopPopup(
          "⏰ Scheduled Task Alert",
          `${task.title} — ${formatIST(task.scheduled_at)}`,
          key
        );

        if (!state.activeAlertTask) {
          showAlertModal(task);
        } else {
          state.alertQueue.push(task);
        }
      }
    }

    if (soonestDelayMs < 10 * 60 * 1000) {
      if (state.exactTimer) clearTimeout(state.exactTimer);
      state.exactTimer = setTimeout(() => checkDueBrowserNotifications(false), soonestDelayMs + 200);
    }

    if (changed) saveNotifiedSet(notified);
  } catch {
    // ignore transient poll errors
  }
}

function initBackgroundServices() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker
      .register("/dashboard/sw.js")
      .then((reg) => {
        state.swReg = reg;
      })
      .catch(() => {});
  }

  // Unthrottled Web Worker ticker keeps checking every 2s even when Chrome is behind VS Code
  if (!state.bgWorker && typeof Worker !== "undefined") {
    try {
      const blob = new Blob(
        ["setInterval(() => postMessage('tick'), 2000);"],
        { type: "application/javascript" }
      );
      state.bgWorker = new Worker(URL.createObjectURL(blob));
      state.bgWorker.onmessage = () => checkDueBrowserNotifications(false);
    } catch {
      // fallback to setInterval
    }
  }
}

function startTimers() {
  if (state.notifyTimer) clearInterval(state.notifyTimer);
  if (state.countdownTimer) clearInterval(state.countdownTimer);
  initBackgroundServices();
  updateNotifyButton();
  checkDueBrowserNotifications(true);
  state.notifyTimer = setInterval(() => checkDueBrowserNotifications(true), 15000);

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      checkDueBrowserNotifications(true);
    }
  });

  state.countdownTimer = setInterval(() => {
    const p = getISTParts(new Date());
    const h12 = p.hour24 % 12 || 12;
    const ap = p.hour24 >= 12 ? "PM" : "AM";
    const clockEl = $("live-clock");
    if (clockEl) {
      clockEl.textContent = `${String(h12).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}:${String(p.second).padStart(2, "0")} ${ap} IST`;
    }

    document.querySelectorAll("[data-countdown-for]").forEach((el) => {
      const iso = el.getAttribute("data-countdown-for");
      const info = formatCountdown(iso);
      el.textContent = info.text;
      el.classList.toggle("due", info.due);
    });
  }, 1000);
}

function showLogin(errorMsg = "") {
  $("app-shell").classList.add("hidden");
  $("login-screen").classList.remove("hidden");
  const errEl = $("login-error");
  if (errorMsg) {
    errEl.textContent = errorMsg;
    errEl.classList.remove("hidden");
  } else {
    errEl.classList.add("hidden");
  }
}

function showApp(chatId) {
  state.chatId = chatId;
  const masked = String(chatId || "").length > 4 ? `••••${String(chatId).slice(-4)}` : "Connected";
  $("chat-pill").textContent = `Session ${masked} • IST`;
  $("login-screen").classList.add("hidden");
  $("app-shell").classList.remove("hidden");
  startTimers();
}

async function exchangeToken(token) {
  const res = await api("/api/auth/exchange", {
    method: "POST",
    body: JSON.stringify({ token })
  });
  showApp(res.chatId);
  await renderView();
}

function updateSidebarCounts(pendingCount, ongoingCount) {
  const pEl = $("badge-pending");
  const oEl = $("badge-ongoing");
  if (pEl) {
    pEl.textContent = pendingCount;
    pEl.classList.toggle("hidden", !pendingCount);
  }
  if (oEl) {
    oEl.textContent = ongoingCount;
    oEl.classList.toggle("hidden", !ongoingCount);
  }
}

function renderTaskRow(task) {
  const statusBadge = `<span class="badge badge-${escapeHtml(task.status)}">${escapeHtml(task.status)}</span>`;
  const catBadge = task.category ? `<span class="badge badge-cat">${escapeHtml(task.category)}</span>` : "";

  let scheduleSentence = "No reminder time set";
  let countdownHtml = "";
  if (task.scheduled_at) {
    scheduleSentence = `${escapeHtml(task.title)} is scheduled on ${escapeHtml(formatIST(task.scheduled_at))}`;
    if (task.status === "pending") {
      const cd = formatCountdown(task.scheduled_at);
      countdownHtml = `<span class="countdown-pill ${cd.due ? "due" : ""}" data-countdown-for="${escapeHtml(task.scheduled_at)}">${escapeHtml(cd.text)}</span>`;
    }
  }
  const winOn = task.scheduled_at && isTaskWindowsAlertOn(task.id);
  const winBadge = task.scheduled_at
    ? `<button type="button" class="badge" style="cursor:pointer" data-action="toggle-win-alert" data-id="${task.id}" title="Toggle Windows popup for this task">${winOn ? "🔔 Win Popup On" : "🔕 Win Popup Off"}</button>`
    : "";

  let actions = "";
  if (task.status === "pending") {
    actions = `
      <button class="btn btn-primary btn-sm" data-action="start-task" data-id="${task.id}">▶ Start</button>
      <button class="btn btn-success btn-sm" data-action="complete-task" data-id="${task.id}">✓ Done</button>
      <button class="btn btn-ghost btn-sm" data-action="edit-task" data-id="${task.id}">Edit</button>
      <button class="btn btn-danger btn-sm" data-action="delete-task" data-id="${task.id}">Delete</button>
    `;
  } else if (task.status === "ongoing") {
    actions = `
      <button class="btn btn-success btn-sm" data-action="complete-task" data-id="${task.id}">✓ Complete</button>
      <button class="btn btn-danger btn-sm" data-action="reject-task" data-id="${task.id}">✕ Reject</button>
      <button class="btn btn-ghost btn-sm" data-action="edit-task" data-id="${task.id}">Edit</button>
    `;
  } else {
    actions = `
      <button class="btn btn-ghost btn-sm" data-action="reopen-task" data-id="${task.id}">↻ Reopen</button>
      <button class="btn btn-danger btn-sm" data-action="delete-task" data-id="${task.id}">Delete</button>
    `;
  }

  return `
    <div class="item-row">
      <div class="item-main">
        <div class="item-title">#${task.id} ${escapeHtml(task.title)}</div>
        <div class="item-schedule-line">📅 ${scheduleSentence}</div>
        <div class="item-meta">
          ${statusBadge}${catBadge}${countdownHtml}${winBadge}
          <span>• ${task.duration_minutes || 30} min</span>
          ${task.notes ? `<span>• ${escapeHtml(task.notes)}</span>` : ""}
        </div>
      </div>
      <div class="item-actions">${actions}</div>
    </div>
  `;
}

async function renderOverview() {
  $("page-title").textContent = "Overview";
  const data = await api("/api/overview");
  updateSidebarCounts(data.pendingCount, data.ongoingCount);

  const pendingList = data.pendingTasks || [];
  const ongoingList = data.ongoingTasks || [];
  window._cachedTasks = [...ongoingList, ...pendingList, ...(data.todayTasks || [])];

  $("main-content").innerHTML = `
    <div class="stats-grid">
      <div class="stat-card">
        <div class="stat-label">Pending Tasks</div>
        <div class="stat-value">${data.pendingCount}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Ongoing Tasks</div>
        <div class="stat-value">${data.ongoingCount}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Today's Scheduled</div>
        <div class="stat-value">${data.todayTasks.length}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Weekly Completion</div>
        <div class="stat-value">${data.weeklyStats.completionRate}%</div>
      </div>
    </div>

    <div class="overview-split">
      <div class="panel">
        <div class="panel-header">
          <h3>⏳ Pending Tasks</h3>
          <button class="btn btn-primary btn-sm" id="overview-add-btn">+ Schedule Task</button>
        </div>
        <div class="item-list">
          ${pendingList.length ? pendingList.slice(0, 6).map(renderTaskRow).join("") : '<p class="muted">No pending tasks. Click "+ Schedule Task" to add one.</p>'}
        </div>
      </div>

      <div class="panel">
        <div class="panel-header">
          <h3>🚀 Ongoing Tasks</h3>
        </div>
        <div class="item-list">
          ${ongoingList.length ? ongoingList.map(renderTaskRow).join("") : '<p class="muted">No ongoing tasks yet. Accept a task alert or click "Start" on any pending task.</p>'}
        </div>
      </div>
    </div>
  `;
  $("overview-add-btn")?.addEventListener("click", () => openTaskModal());
}

async function renderStatusView(status, title, emptyMsg) {
  $("page-title").textContent = title;
  const { tasks } = await api(`/api/tasks?status=${encodeURIComponent(status)}`);
  window._cachedTasks = tasks;

  $("main-content").innerHTML = `
    <div class="panel">
      <div class="panel-header">
        <h3>${escapeHtml(title)} (${tasks.length})</h3>
        ${status === "pending" ? '<button class="btn btn-primary btn-sm" id="status-add-btn">+ Schedule Task</button>' : ""}
      </div>
      <div class="item-list">
        ${tasks.length ? tasks.map(renderTaskRow).join("") : `<p class="muted">${escapeHtml(emptyMsg)}</p>`}
      </div>
    </div>
  `;
  $("status-add-btn")?.addEventListener("click", () => openTaskModal());
}

async function renderToday() {
  $("page-title").textContent = "Today's Schedule";
  const overview = await api("/api/overview");
  updateSidebarCounts(overview.pendingCount, overview.ongoingCount);
  const { tasks } = await api(`/api/tasks?date=${encodeURIComponent(overview.todayDate)}`);
  window._cachedTasks = tasks;

  $("main-content").innerHTML = `
    <div class="panel">
      <div class="panel-header">
        <h3>Schedule for ${escapeHtml(overview.todayDate)} (IST)</h3>
        <button class="btn btn-primary btn-sm" id="today-add-btn">+ Schedule Today</button>
      </div>
      <div class="item-list">
        ${tasks.length ? tasks.map(renderTaskRow).join("") : '<p class="muted">No tasks scheduled for today yet. Click "+ Schedule Today" to pick a time.</p>'}
      </div>
    </div>
  `;
  $("today-add-btn")?.addEventListener("click", () => openTaskModal());
}

async function renderAllTasks() {
  $("page-title").textContent = "All Tasks";
  const status = state.taskFilter;
  const qs = new URLSearchParams({ status });
  if (state.taskSearch) qs.set("search", state.taskSearch);

  const { tasks } = await api(`/api/tasks?${qs.toString()}`);
  window._cachedTasks = tasks;

  $("main-content").innerHTML = `
    <div class="panel">
      <div class="filter-bar">
        <select id="tasks-status-filter">
          <option value="all" ${status === "all" ? "selected" : ""}>All statuses</option>
          <option value="pending" ${status === "pending" ? "selected" : ""}>Pending</option>
          <option value="ongoing" ${status === "ongoing" ? "selected" : ""}>Ongoing</option>
          <option value="completed" ${status === "completed" ? "selected" : ""}>Completed</option>
          <option value="rejected" ${status === "rejected" ? "selected" : ""}>Rejected</option>
        </select>
        <input id="tasks-search-input" type="search" placeholder="Search tasks..." value="${escapeHtml(state.taskSearch)}" />
        <button id="tasks-search-btn" class="btn btn-ghost btn-sm">Filter</button>
      </div>
      <div class="item-list">
        ${tasks.length ? tasks.map(renderTaskRow).join("") : '<p class="muted">No matching tasks found.</p>'}
      </div>
    </div>
  `;

  $("tasks-status-filter")?.addEventListener("change", (e) => {
    state.taskFilter = e.target.value;
    renderAllTasks();
  });
  $("tasks-search-btn")?.addEventListener("click", () => {
    state.taskSearch = $("tasks-search-input").value.trim();
    renderAllTasks();
  });
}

async function renderRecurring() {
  $("page-title").textContent = "Recurring Tasks";
  const { recurring } = await api("/api/recurring");

  $("main-content").innerHTML = `
    <div class="panel">
      <div class="panel-header"><h3>Create Recurring Activity</h3></div>
      <form id="rec-form">
        <div class="form-row">
          <div><label>Title</label><input id="rec-title" required placeholder="e.g. Gym workout" /></div>
          <div><label>Time (IST HH:MM)</label><input id="rec-time" type="time" value="07:00" required /></div>
        </div>
        <div class="form-row">
          <div>
            <label>Frequency</label>
            <select id="rec-type">
              <option value="daily">Daily</option>
              <option value="weekly">Weekly (selected weekdays)</option>
              <option value="monthly">Monthly (day of month)</option>
            </select>
          </div>
          <div><label>Days (e.g. mon,wed,fri or 5 for monthly)</label><input id="rec-days" placeholder="mon,wed,fri or 5" /></div>
        </div>
        <div class="form-row">
          <div><label>End Date (optional)</label><input id="rec-end" type="date" /></div>
          <div><label>Duration (min)</label><input id="rec-duration" type="number" value="30" min="5" max="720" /></div>
        </div>
        <button type="submit" class="btn btn-primary" style="margin-top:0.85rem">Add Recurring Task</button>
      </form>
    </div>
    <div class="panel">
      <div class="panel-header"><h3>Your Recurring Schedules</h3></div>
      <div class="item-list">
        ${
          recurring.length
            ? recurring
                .map(
                  (r) => `
                  <div class="item-row">
                    <div class="item-main">
                      <div class="item-title">#${r.id} ${escapeHtml(r.title)}</div>
                      <div class="item-meta">
                        <span class="badge ${r.active ? "badge-completed" : "badge-cancelled"}">${r.active ? "Active" : "Paused"}</span>
                        ${escapeHtml(r.recurrence_type)} ${r.recurrence_days ? `(${escapeHtml(r.recurrence_days)})` : ""} at ${escapeHtml(r.scheduled_time)} IST
                        ${r.end_date ? ` • ends ${escapeHtml(r.end_date)}` : ""}
                      </div>
                    </div>
                    <div class="item-actions">
                      <button class="btn btn-ghost btn-sm" data-action="toggle-rec" data-id="${r.id}" data-active="${r.active ? 0 : 1}">${r.active ? "Pause" : "Resume"}</button>
                      <button class="btn btn-danger btn-sm" data-action="delete-rec" data-id="${r.id}">Delete</button>
                    </div>
                  </div>`
                )
                .join("")
            : '<p class="muted">No recurring tasks configured.</p>'
        }
      </div>
    </div>
  `;

  $("rec-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    await api("/api/recurring", {
      method: "POST",
      body: JSON.stringify({
        title: $("rec-title").value.trim(),
        scheduled_time: $("rec-time").value,
        recurrence_type: $("rec-type").value,
        recurrence_days: $("rec-days").value.trim() || undefined,
        end_date: $("rec-end").value || null,
        duration_minutes: Number($("rec-duration").value) || 30
      })
    });
    showToast("Recurring task created");
    await renderRecurring();
  });
}

async function renderGoals() {
  $("page-title").textContent = "Goals";
  const { goals } = await api("/api/goals");

  $("main-content").innerHTML = `
    <div class="panel">
      <div class="panel-header"><h3>Add Goal</h3></div>
      <form id="goal-form">
        <div class="form-row">
          <div><label>Goal Title</label><input id="goal-title" required placeholder="e.g. Launch Client Portal" /></div>
          <div><label>Target Date (optional)</label><input id="goal-date" type="date" /></div>
        </div>
        <button type="submit" class="btn btn-primary" style="margin-top:0.85rem">Save Goal</button>
      </form>
    </div>
    <div class="panel">
      <div class="panel-header"><h3>Goals</h3></div>
      <div class="item-list">
        ${
          goals.length
            ? goals
                .map(
                  (g) => `
                  <div class="item-row">
                    <div class="item-main">
                      <div class="item-title">#${g.id} ${escapeHtml(g.title)}</div>
                      <div class="item-meta">
                        <span class="badge ${g.status === "completed" ? "badge-completed" : "badge-pending"}">${escapeHtml(g.status)}</span>
                        ${g.target_date ? `Target: ${escapeHtml(g.target_date)}` : "No target date"}
                      </div>
                    </div>
                    <div class="item-actions">
                      ${g.status !== "completed" ? `<button class="btn btn-success btn-sm" data-action="complete-goal" data-id="${g.id}">✓ Complete</button>` : ""}
                      <button class="btn btn-danger btn-sm" data-action="delete-goal" data-id="${g.id}">Delete</button>
                    </div>
                  </div>`
                )
                .join("")
            : '<p class="muted">No goals saved yet.</p>'
        }
      </div>
    </div>
  `;

  $("goal-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    await api("/api/goals", {
      method: "POST",
      body: JSON.stringify({
        title: $("goal-title").value.trim(),
        target_date: $("goal-date").value || null
      })
    });
    showToast("Goal added");
    await renderGoals();
  });
}

function renderAnalyticsCard(title, s) {
  return `
    <div class="panel">
      <div class="panel-header">
        <h3>${title} (${escapeHtml(s.startDate)} – ${escapeHtml(s.endDate)})</h3>
        <strong>${s.completionRate}% completed</strong>
      </div>
      <div class="progress-track"><div class="progress-fill" style="width:${s.completionRate}%"></div></div>
      <div class="stats-grid" style="margin-top:1rem;margin-bottom:0">
        <div><div class="stat-label">Total</div><div class="stat-value">${s.total}</div></div>
        <div><div class="stat-label">Completed</div><div class="stat-value">${s.completed}</div></div>
        <div><div class="stat-label">Missed / Pending</div><div class="stat-value">${s.missed} / ${s.pending}</div></div>
        <div><div class="stat-label">Recurring</div><div class="stat-value">${s.recurringRate}%</div></div>
      </div>
    </div>
  `;
}

async function renderAnalytics() {
  $("page-title").textContent = "Productivity Analytics";
  const data = await api("/api/analytics");
  const cats = Object.entries(data.monthly.byCategory || {});

  $("main-content").innerHTML = `
    ${renderAnalyticsCard("Daily", data.daily)}
    ${renderAnalyticsCard("Weekly", data.weekly)}
    ${renderAnalyticsCard("Monthly", data.monthly)}
    <div class="panel">
      <div class="panel-header"><h3>Monthly Category Breakdown</h3></div>
      ${
        cats.length
          ? cats
              .map(([cat, info]) => {
                const pct = info.total ? Math.round((info.completed / info.total) * 100) : 0;
                return `<div style="margin-bottom:0.75rem">
                  <div style="display:flex;justify-content:space-between">
                    <span>${escapeHtml(cat)}</span>
                    <span class="muted">${info.completed}/${info.total} (${pct}%)</span>
                  </div>
                  <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
                </div>`;
              })
              .join("")
          : '<p class="muted">No categorized tasks yet.</p>'
      }
    </div>
  `;
}

async function renderSettings() {
  $("page-title").textContent = "Settings & Memory";
  const [{ settings }, { memories }] = await Promise.all([
    api("/api/settings"),
    api("/api/memories")
  ]);

  $("main-content").innerHTML = `
    <div class="panel">
      <div class="panel-header"><h3>Reminder &amp; Planner Preferences</h3></div>
      <form id="settings-form">
        <div class="form-row">
          <div><label>Reminder Lead Time (minutes before task)</label><input id="set-lead" type="number" min="0" max="180" value="${settings.reminder_lead_minutes}" /></div>
          <div><label>Default Task Duration (minutes)</label><input id="set-duration" type="number" min="5" max="720" value="${settings.default_task_duration_minutes}" /></div>
        </div>
        <div class="form-row">
          <div><label>Morning Summary Time (IST)</label><input id="set-morning-time" type="time" value="${escapeHtml(settings.morning_summary_time)}" /></div>
          <div><label>11 PM Daily Planner Time (IST)</label><input id="set-planner-time" type="time" value="${escapeHtml(settings.daily_planner_time)}" /></div>
        </div>
        <div class="form-row">
          <div>
            <label>Morning Summary</label>
            <select id="set-morning-on">
              <option value="1" ${settings.morning_summary_enabled ? "selected" : ""}>Enabled</option>
              <option value="0" ${!settings.morning_summary_enabled ? "selected" : ""}>Disabled</option>
            </select>
          </div>
          <div>
            <label>Completion Follow-Ups</label>
            <select id="set-followup-on">
              <option value="1" ${settings.follow_up_enabled ? "selected" : ""}>Enabled</option>
              <option value="0" ${!settings.follow_up_enabled ? "selected" : ""}>Disabled</option>
            </select>
          </div>
        </div>
        <div style="display:flex;gap:0.6rem;flex-wrap:wrap;margin-top:0.9rem">
          <button type="submit" class="btn btn-primary">Save Preferences</button>
          <button type="button" id="test-popup-btn" class="btn btn-ghost">🔔 Test Windows Popup</button>
        </div>
      </form>
    </div>
    <div class="panel">
      <div class="panel-header"><h3>Saved Assistant Memories</h3></div>
      <div class="item-list">
        ${
          memories.length
            ? memories
                .map(
                  (m) => `
                  <div class="item-row">
                    <div class="item-main">
                      <div class="item-title">${escapeHtml(m.memory_key)}</div>
                      <div class="item-meta">${escapeHtml(m.memory_value)}</div>
                    </div>
                    <button class="btn btn-danger btn-sm" data-action="delete-mem" data-key="${escapeHtml(m.memory_key)}">Forget</button>
                  </div>`
                )
                .join("")
            : '<p class="muted">No memories saved yet.</p>'
        }
      </div>
    </div>
  `;

  $("settings-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    await api("/api/settings", {
      method: "PATCH",
      body: JSON.stringify({
        reminder_lead_minutes: Number($("set-lead").value),
        default_task_duration_minutes: Number($("set-duration").value),
        morning_summary_time: $("set-morning-time").value,
        daily_planner_time: $("set-planner-time").value,
        morning_summary_enabled: $("set-morning-on").value === "1",
        follow_up_enabled: $("set-followup-on").value === "1"
      })
    });
    showToast("Settings saved");
  });

  $("test-popup-btn")?.addEventListener("click", async () => {
    playAlertSound();
    if (!("Notification" in window)) {
      showToast("Your browser does not support desktop notifications.");
      return;
    }
    if (Notification.permission === "default") {
      await Notification.requestPermission();
    }
    if (Notification.permission !== "granted") {
      showToast("Blocked by browser! Click the icon next to the URL and set Notifications -> Allow.");
      return;
    }
    const ok = await showDesktopPopup(
      "🔔 Test Desktop Notification",
      "If you see this in the bottom-right corner, Windows popups are working!"
    );
    showToast(ok ? "Test popup sent to Windows!" : "Could not display desktop popup.");
  });
}

async function refreshSidebarCounts() {
  try {
    const data = await api("/api/overview");
    updateSidebarCounts(data.pendingCount, data.ongoingCount);
  } catch {
    // ignore
  }
}

async function renderView() {
  refreshSidebarCounts();
  switch (state.view) {
    case "pending":
      return renderStatusView("pending", "Pending Tasks", "No pending tasks.");
    case "ongoing":
      return renderStatusView("ongoing", "Ongoing Tasks", "No ongoing tasks right now.");
    case "today":
      return renderToday();
    case "completed":
      return renderStatusView("completed", "Completed Tasks", "No completed tasks yet.");
    case "rejected":
      return renderStatusView("rejected", "Rejected Tasks", "No rejected tasks.");
    case "tasks":
      return renderAllTasks();
    case "recurring":
      return renderRecurring();
    case "goals":
      return renderGoals();
    case "analytics":
      return renderAnalytics();
    case "settings":
      return renderSettings();
    default:
      return renderOverview();
  }
}

/* Date/Time Dropdown Helpers */
function initDateTimeDropdowns() {
  const daySel = $("dt-day");
  const monthSel = $("dt-month");
  const yearSel = $("dt-year");
  const hourSel = $("dt-hour");
  const minSel = $("dt-minute");

  daySel.innerHTML = Array.from({ length: 31 }, (_, i) => {
    const v = String(i + 1).padStart(2, "0");
    return `<option value="${v}">${v}</option>`;
  }).join("");

  monthSel.innerHTML = MONTHS.map((name, idx) => {
    const v = String(idx + 1).padStart(2, "0");
    return `<option value="${v}">${name}</option>`;
  }).join("");

  const curYear = getISTParts().year;
  yearSel.innerHTML = [curYear, curYear + 1, curYear + 2]
    .map((y) => `<option value="${y}">${y}</option>`)
    .join("");

  hourSel.innerHTML = Array.from({ length: 12 }, (_, i) => {
    const v = String(i + 1).padStart(2, "0");
    return `<option value="${v}">${v}</option>`;
  }).join("");

  minSel.innerHTML = Array.from({ length: 60 }, (_, i) => {
    const v = String(i).padStart(2, "0");
    return `<option value="${v}">${v}</option>`;
  }).join("");
}

function setDropdownsFromDate(date) {
  const p = getISTParts(date);
  $("dt-day").value = String(p.day).padStart(2, "0");
  $("dt-month").value = String(p.month).padStart(2, "0");
  $("dt-year").value = String(p.year);

  const h12 = p.hour24 % 12 || 12;
  $("dt-hour").value = String(h12).padStart(2, "0");
  $("dt-minute").value = String(p.minute).padStart(2, "0");
  $("dt-ampm").value = p.hour24 >= 12 ? "PM" : "AM";
  updateSchedulePreview();
}

function getSelectedISTIso() {
  if (!$("task-has-schedule").checked) return null;
  const y = $("dt-year").value;
  const m = $("dt-month").value;
  const d = $("dt-day").value;
  let h = Number($("dt-hour").value);
  const min = $("dt-minute").value;
  const ap = $("dt-ampm").value;
  if (ap === "PM" && h < 12) h += 12;
  if (ap === "AM" && h === 12) h = 0;
  return `${y}-${m}-${d}T${String(h).padStart(2, "0")}:${min}:00+05:30`;
}

function updateSchedulePreview() {
  const preview = $("schedule-preview");
  const iso = getSelectedISTIso();
  if (!iso) {
    preview.textContent = "No reminder scheduled.";
    return;
  }
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) {
    preview.textContent = "⚠️ Invalid calendar date.";
    return;
  }
  const cd = formatCountdown(dt.toISOString());
  preview.textContent = `📅 Scheduled for: ${formatIST(dt.toISOString())} (${cd.due ? "Past/Due" : cd.text})`;
}

function openTaskModal(task = null) {
  state.pendingForceSubmit = false;
  $("conflict-warning").classList.add("hidden");
  $("modal-error").classList.add("hidden");
  $("modal-title").textContent = task ? `Edit Task #${task.id}` : "Schedule New Task";
  $("task-id-input").value = task ? task.id : "";
  $("task-title-input").value = task ? task.title : "";

  const hasSched = task ? Boolean(task.scheduled_at) : true;
  $("task-has-schedule").checked = hasSched;
  $("task-win-alert").checked = task ? isTaskWindowsAlertOn(task.id) : true;
  $("task-win-alert").disabled = !hasSched;
  $("schedule-controls").classList.toggle("hidden", !hasSched);

  const defaultDate = task?.scheduled_at
    ? new Date(task.scheduled_at)
    : new Date(Date.now() + 15 * 60 * 1000);
  setDropdownsFromDate(defaultDate);

  $("task-duration-input").value = String(task?.duration_minutes || 30);
  $("task-category-input").value = task?.category || "";
  $("task-notes-input").value = task?.notes || "";
  $("modal-submit").textContent = task ? "Update Task" : "Save & Schedule";
  $("modal-backdrop").classList.remove("hidden");
}

function closeTaskModal() {
  $("modal-backdrop").classList.add("hidden");
}

/* Event Bindings */
initDateTimeDropdowns();

["dt-day", "dt-month", "dt-year", "dt-hour", "dt-minute", "dt-ampm"].forEach((id) => {
  $(id).addEventListener("change", updateSchedulePreview);
});

$("task-has-schedule").addEventListener("change", (e) => {
  $("schedule-controls").classList.toggle("hidden", !e.target.checked);
  $("task-win-alert").disabled = !e.target.checked;
  updateSchedulePreview();
});

$("quick-presets").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-preset]");
  if (!btn) return;
  const p = btn.dataset.preset;
  const now = new Date();
  if (p === "2m") setDropdownsFromDate(new Date(now.getTime() + 2 * 60 * 1000));
  else if (p === "15m") setDropdownsFromDate(new Date(now.getTime() + 15 * 60 * 1000));
  else if (p === "1h") setDropdownsFromDate(new Date(now.getTime() + 60 * 60 * 1000));
  else if (p === "today17") {
    const parts = getISTParts(now);
    const iso = `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}T17:00:00+05:30`;
    setDropdownsFromDate(new Date(iso));
  } else if (p === "tomorrow9") {
    const tom = new Date(now.getTime() + 24 * 3600 * 1000);
    const parts = getISTParts(tom);
    const iso = `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}T09:00:00+05:30`;
    setDropdownsFromDate(new Date(iso));
  }
});

$("task-modal-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const id = $("task-id-input").value;
  const scheduled_at = getSelectedISTIso();
  const errBox = $("modal-error");
  errBox.classList.add("hidden");

  const submitBtn = $("modal-submit");
  const prevBtnText = submitBtn.textContent;
  submitBtn.disabled = true;
  submitBtn.textContent = "Saving...";

  const payload = {
    title: $("task-title-input").value.trim(),
    scheduled_at,
    duration_minutes: Number($("task-duration-input").value) || 30,
    category: $("task-category-input").value || null,
    notes: $("task-notes-input").value.trim() || null,
    force: state.pendingForceSubmit
  };

  const winAlertChecked = $("task-win-alert").checked;
  if (scheduled_at && winAlertChecked && "Notification" in window && Notification.permission === "default") {
    await Notification.requestPermission().catch(() => {});
    updateNotifyButton();
  }

  try {
    if (id) {
      clearTaskNotifiedFlag(id);
      setTaskWindowsAlert(id, winAlertChecked);
      await api(`/api/tasks/${id}`, { method: "PATCH", body: JSON.stringify(payload) });
      showToast("Task updated");
    } else {
      const created = await api("/api/tasks", { method: "POST", body: JSON.stringify(payload) });
      if (created?.task?.id) {
        setTaskWindowsAlert(created.task.id, winAlertChecked);
      }
      showToast(scheduled_at ? `Scheduled for ${formatIST(scheduled_at)}` : "Task created");
    }
    closeTaskModal();
    await renderView();
    await checkDueBrowserNotifications(true);
  } catch (err) {
    if (err.status === 409 && err.data?.conflict) {
      state.pendingForceSubmit = true;
      const box = $("conflict-warning");
      box.textContent =
        "Schedule conflict with: " +
        err.data.conflicts.map((c) => `#${c.id} ${c.title}`).join(", ") +
        '. Click "Keep Both & Save" below to schedule anyway.';
      box.classList.remove("hidden");
      submitBtn.textContent = "Keep Both & Save";
      box.scrollIntoView({ behavior: "smooth", block: "nearest" });
    } else {
      errBox.textContent = `Error: ${err.message || "Could not save task. Please try again."}`;
      errBox.classList.remove("hidden");
      submitBtn.textContent = prevBtnText;
      errBox.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  } finally {
    submitBtn.disabled = false;
  }
});

/* Alert Popup Actions */
$("alert-accept-btn").addEventListener("click", async () => {
  const t = state.activeAlertTask;
  if (!t) return;
  await api(`/api/tasks/${t.id}`, { method: "PATCH", body: JSON.stringify({ status: "ongoing" }) });
  closeAlertModal();
  showToast(`Started "${t.title}" → moved to Ongoing Tasks`);
  await renderView();
});

$("alert-reject-btn").addEventListener("click", async () => {
  const t = state.activeAlertTask;
  if (!t) return;
  await api(`/api/tasks/${t.id}`, { method: "PATCH", body: JSON.stringify({ status: "rejected" }) });
  closeAlertModal();
  showToast(`"${t.title}" moved to Rejected Tasks`);
  await renderView();
});

$("alert-snooze-btn").addEventListener("click", async () => {
  const t = state.activeAlertTask;
  if (!t) return;
  const mins = Number($("alert-snooze-select").value) || 15;
  clearTaskNotifiedFlag(t.id);
  const res = await api(`/api/tasks/${t.id}`, {
    method: "PATCH",
    body: JSON.stringify({ snooze_minutes: mins })
  });
  closeAlertModal();
  showToast(`Rescheduled "${t.title}" to ${formatIST(res.task.scheduled_at)}`);
  await renderView();
});

$("alert-dismiss-btn").addEventListener("click", closeAlertModal);

$("main-content").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-action]");
  if (!btn) return;
  const action = btn.dataset.action;
  const id = btn.dataset.id;

  try {
    if (action === "toggle-win-alert") {
      const next = !isTaskWindowsAlertOn(id);
      setTaskWindowsAlert(id, next);
      if (next && "Notification" in window && Notification.permission === "default") {
        await Notification.requestPermission().catch(() => {});
        updateNotifyButton();
      }
      showToast(next ? `Windows popup turned ON for #${id}` : `Windows popup turned OFF for #${id}`);
    } else if (action === "start-task") {
      await api(`/api/tasks/${id}`, { method: "PATCH", body: JSON.stringify({ status: "ongoing" }) });
      showToast("Moved to Ongoing Tasks");
    } else if (action === "complete-task") {
      await api(`/api/tasks/${id}`, { method: "PATCH", body: JSON.stringify({ status: "completed" }) });
      showToast("Task completed!");
    } else if (action === "reject-task") {
      await api(`/api/tasks/${id}`, { method: "PATCH", body: JSON.stringify({ status: "rejected" }) });
      showToast("Moved to Rejected Tasks");
    } else if (action === "reopen-task") {
      await api(`/api/tasks/${id}`, { method: "PATCH", body: JSON.stringify({ status: "pending" }) });
      showToast("Reopened as Pending");
    } else if (action === "edit-task") {
      const task = (window._cachedTasks || []).find((t) => String(t.id) === String(id));
      if (task) openTaskModal(task);
      return;
    } else if (action === "delete-task") {
      await api(`/api/tasks/${id}`, { method: "DELETE" });
      showToast("Task deleted");
    } else if (action === "toggle-rec") {
      await api(`/api/recurring/${id}`, { method: "PATCH", body: JSON.stringify({ active: btn.dataset.active === "1" }) });
      showToast("Recurring schedule updated");
    } else if (action === "delete-rec") {
      await api(`/api/recurring/${id}`, { method: "DELETE" });
      showToast("Recurring task deleted");
    } else if (action === "complete-goal") {
      await api(`/api/goals/${id}`, { method: "PATCH", body: JSON.stringify({ status: "completed" }) });
      showToast("Goal completed!");
    } else if (action === "delete-goal") {
      await api(`/api/goals/${id}`, { method: "DELETE" });
      showToast("Goal deleted");
    } else if (action === "delete-mem") {
      await api(`/api/memories/${encodeURIComponent(btn.dataset.key)}`, { method: "DELETE" });
      showToast("Memory forgotten");
    }
    await renderView();
  } catch (err) {
    showToast(err.message);
  }
});

$("nav-list").addEventListener("click", async (e) => {
  const btn = e.target.closest(".nav-item");
  if (!btn) return;
  document.querySelectorAll(".nav-item").forEach((n) => n.classList.remove("active"));
  btn.classList.add("active");
  state.view = btn.dataset.view;
  $("sidebar").classList.remove("open");
  await renderView();
});

$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await exchangeToken($("login-token-input").value.trim());
  } catch (err) {
    showLogin(err.message);
  }
});

$("logout-btn").addEventListener("click", async () => {
  if (state.notifyTimer) clearInterval(state.notifyTimer);
  if (state.countdownTimer) clearInterval(state.countdownTimer);
  state.chatId = null;
  await api("/api/auth/logout", { method: "POST" }).catch(() => {});
  showLogin();
});

$("quick-add-btn").addEventListener("click", () => openTaskModal());
$("notify-btn").addEventListener("click", toggleAlerts);
$("refresh-btn").addEventListener("click", () => renderView());
$("modal-close").addEventListener("click", closeTaskModal);
$("modal-cancel").addEventListener("click", closeTaskModal);
$("open-sidebar").addEventListener("click", () => $("sidebar").classList.add("open"));
$("close-sidebar").addEventListener("click", () => $("sidebar").classList.remove("open"));

async function boot() {
  const params = new URLSearchParams(window.location.search);
  const urlToken = params.get("token");
  if (urlToken) {
    window.history.replaceState({}, "", "/dashboard/");
    try {
      await exchangeToken(urlToken);
      return;
    } catch (err) {
      showLogin(err.message);
      return;
    }
  }

  try {
    const me = await api("/api/me");
    showApp(me.chatId);
    await renderView();
  } catch {
    showLogin();
  }
}

boot();
