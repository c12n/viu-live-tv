"use strict";
/* Viu Live TV PWA | Copyright (c) 2026 c12n Apps | MIT License */

const $ = (id) => document.getElementById(id);
const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem("viu_" + key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch (e) { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem("viu_" + key, JSON.stringify(value)); } catch (e) {}
  },
  remove(key) { try { localStorage.removeItem("viu_" + key); } catch (e) {} }
};

const state = {
  token: store.get("token", null),
  username: store.get("username", ""),
  account: null,
  channels: [],
  tags: [],
  category: "FAVORITES",
  search: "",
  favorites: new Set(store.get("favorites", [])),
  favOrder: store.get("fav_order", []),
  recents: store.get("recents", []),
  recentAt: store.get("recent_at", {}),
  current: null,
  lastChannelId: null,
  streamUrl: null,
  hls: null,
  sleepTimer: null,
  loading: false,
  playSeq: 0,
  retryTimer: null,
  isLeaving: false,
  lastFullscreenExit: 0,
  sessionGen: 0,
  favGen: 0,
  sleepPaused: false,
  searchTimer: null
};

const settings = {
  theme: store.get("theme", "auto"),
  accent: store.get("accent", "#e50914"),
  xlarge: store.get("xlarge", false),
  alwaysProxy: store.get("always_proxy", false)
};

/* ---------- helpers ---------- */
function esc(text) {
  return String(text == null ? "" : text)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function decodeEntities(text) {
  if (!text) return "";
  const el = document.createElement("textarea");
  el.innerHTML = text;
  return el.value;
}
let toastTimer = null;
function toast(message) {
  const el = $("toast");
  const host = document.fullscreenElement || document.webkitFullscreenElement || $("app");
  if (el.parentElement !== host) host.appendChild(el);
  el.textContent = message;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 3200);
}
function show(viewId) {
  for (const id of ["login-view", "main-view", "guide-view", "player-view", "settings-view"]) {
    $(id).classList.toggle("hidden", id !== viewId);
  }
}

/* EPG dates: "yyyy-MM-dd HH:mm:ss" with a per-programme timezone offset. */
function parseEpgDate(raw, tz) {
  if (!raw) return null;
  const text = String(raw).trim();
  if (/[+-]\d{2}:?\d{2}$|Z$/i.test(text)) {
    const parsed = new Date(text);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  const m = text.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (m) {
    const offset = tzOffsetMinutes(tz);
    if (offset !== null) {
      return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) - offset * 60000);
    }
    return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  }
  const asNumber = Number(text);
  if (!Number.isNaN(asNumber) && asNumber > 0) {
    return new Date(text.length >= 12 ? asNumber : asNumber * 1000);
  }
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}
function tzOffsetMinutes(tz) {
  if (!tz) return null;
  const s = String(tz).toUpperCase().replace("GMT", "").replace("UTC", "").trim();
  if (!s) return 0;
  const m = s.match(/^([+-])(\d{1,2})(?::?(\d{2}))?$/);
  if (!m) return null;
  const sign = m[1] === "-" ? -1 : 1;
  return sign * (parseInt(m[2], 10) * 60 + parseInt(m[3] || "0", 10));
}
function fmtTime(date) {
  if (!date) return "";
  return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function normalizeChannel(raw) {
  const schedule = Array.isArray(raw.schedule) ? raw.schedule.map((p) => ({
    name: decodeEntities(p.name || p.title || "No programme info"),
    description: decodeEntities(p.description || p.desc || ""),
    start: parseEpgDate(p.timestart || p.start || p.start_time, p.timezone || p.tz),
    end: parseEpgDate(p.timeend || p.end || p.end_time || p.stop, p.timezone || p.tz)
  })) : [];
  schedule.sort((a, b) => (a.start || 0) - (b.start || 0));
  return {
    id: Number(raw.stream_id != null ? raw.stream_id : raw.id),
    num: raw.num != null ? Number(raw.num) : null,
    name: decodeEntities(raw.name || raw.title || "Channel"),
    icon: raw.stream_icon || raw.icon || raw.logo || "",
    tags: String(raw.tags || ""),
    currentShow: decodeEntities(raw.current_show || ""),
    schedule
  };
}
function nowProgramme(channel, at) {
  const now = at || new Date();
  const live = channel.schedule.find((p) => p.start && p.end && now >= p.start && now < p.end);
  if (live) return live;
  const started = channel.schedule.filter((p) => p.start && !p.end && p.start <= now);
  return started.length ? started[started.length - 1] : null;
}
function nextProgramme(channel, at) {
  const now = at || new Date();
  return channel.schedule.find((p) => p.start && p.start > now) || null;
}
function nowText(channel) {
  const prog = nowProgramme(channel);
  if (prog && prog.name) return prog.name;
  return channel.currentShow || "No programme info";
}
function categorySet(channel) {
  return new Set(channel.tags.split(",").map((t) =>
    t.trim().toUpperCase().replace(/\s+/g, "_")).filter(Boolean));
}
function isSports(channel) {
  return channel.tags.toUpperCase().includes("SPORT");
}

/* ---------- API through the same-origin proxy ---------- */
async function api(path, options) {
  options = options || {};
  options.headers = Object.assign({}, options.headers);
  if (state.token) options.headers["X-Viu-Token"] = state.token;
  if (!options.signal && window.AbortSignal && AbortSignal.timeout) {
    options.signal = AbortSignal.timeout(30000);
  }
  const resp = await fetch(path, options);
  const text = (await resp.text()).replace(/^\ufeff/, "");
  if (text.trim().toLowerCase() === "expired") {
    const err = new Error("Your Viu session has expired. Sign in again.");
    err.expired = true;
    throw err;
  }
  let data = null;
  try { data = JSON.parse(text); } catch (e) { /* plain text */ }
  if (!resp.ok) {
    const clean = text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    throw new Error((data && data.message) || clean.slice(0, 160) ||
      ("Server error " + resp.status));
  }
  if (data === null) throw new Error(text.trim() || "Unexpected server response.");
  if (data && !Array.isArray(data) && String(data.error) === "4") {
    const err = new Error("Your Viu session has expired. Sign in again.");
    err.expired = true;
    throw err;
  }
  return data;
}
const tokenQuery = () => ""; /* token travels in the X-Viu-Token header */
async function ensureStreamHandle() {
  if (state.streamHandle && state.streamHandleExp > Date.now() + 60000) return;
  const data = await api("/proxy/stream-handle");
  state.streamHandle = data.handle;
  state.streamHandleExp = Date.now() + (data.ttl || 1800) * 1000;
}

async function login(user, password) {
  const data = await api("/proxy/authenticate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user, password })
  });
  if (String(data.error) !== "0" || !data.token) {
    throw new Error(data.message || "Sign in failed. Check your username and password.");
  }
  state.token = data.token;
  state.username = user;
  store.set("token", state.token);
  store.set("username", user);
}

async function loadAccount() {
  const data = await api("/proxy/account");
  if (String(data.error) === "4") {
    const err = new Error("Your Viu session has expired. Sign in again.");
    err.expired = true;
    throw err;
  }
  state.account = data;
  return data;
}
function premiumActive(account) {
  if (!account) return false;
  if (String(account.Your_Premium_Status || "").toUpperCase() === "ACTIVE") return true;
  const expiry = account.Premium_Expires_on ? parseEpgDate(account.Premium_Expires_on) : null;
  return !!(expiry && !Number.isNaN(expiry.getTime()) && expiry > new Date());
}

async function loadChannels() {
  const gen = state.sessionGen;
  const tags = await api("/proxy/tags");
  if (gen !== state.sessionGen) return;
  state.tags = (Array.isArray(tags) ? tags : [])
    .filter((t) => t && t.parameter_name)
    .map((t) => ({ name: t.displayname || t.parameter_name, param: t.parameter_name }));
  const all = await api("/proxy/epg?tag=ALL");
  if (gen !== state.sessionGen) return;
  if (!Array.isArray(all) || !all.length) throw new Error("The server returned an empty channel list.");
  const byId = new Map();
  for (const raw of all) {
    const channel = normalizeChannel(raw);
    if (channel.id && !byId.has(channel.id)) byId.set(channel.id, channel);
  }
  state.channels = Array.from(byId.values()).sort((a, b) =>
    (a.num == null ? 1e9 : a.num) - (b.num == null ? 1e9 : b.num) ||
    a.name.localeCompare(b.name));
  await reconcileFavorites();
}

async function reconcileFavorites() {
  const gen = state.sessionGen;
  const favGen = state.favGen;
  try {
    const server = await api("/proxy/epg?tag=FAVORITES");
    if (gen !== state.sessionGen || favGen !== state.favGen) return;
    if (Array.isArray(server)) {
      const serverIds = new Set();
      for (const raw of server) {
        const id = Number(raw.stream_id != null ? raw.stream_id : raw.id);
        if (id) serverIds.add(id);
      }
      state.favorites = serverIds;
      state.favOrder = state.favOrder.filter((id) => serverIds.has(id));
      for (const id of serverIds) {
        if (!state.favOrder.includes(id)) state.favOrder.push(id);
      }
      saveFavorites();
      renderList();
    }
  } catch (e) { /* local favorites still work */ }
}
function saveFavorites() {
  store.set("favorites", Array.from(state.favorites));
  store.set("fav_order", state.favOrder);
}
async function toggleFavorite(channel) {
  state.favGen++;
  const gen = state.sessionGen;
  const nowFavorite = !state.favorites.has(channel.id);
  if (nowFavorite) {
    state.favorites.add(channel.id);
    if (!state.favOrder.includes(channel.id)) state.favOrder.push(channel.id);
  } else {
    state.favorites.delete(channel.id);
    state.favOrder = state.favOrder.filter((id) => id !== channel.id);
  }
  saveFavorites();
  renderList();
  updatePlayerFav();
  try {
    const data = await api("/proxy/favorite?action=" + (nowFavorite ? "save" : "remove"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stream_id: channel.id, title_id: 0, title_type: 0 })
    });
    if (data && data.error != null && String(data.error) !== "0") {
      toast("Saved on this device. Server sync failed.");
    }
  } catch (e) {
    if (e.expired && gen === state.sessionGen) {
      signOut(false);
      showLogin("Your Viu session has expired. Sign in again.");
    } else {
      toast("Saved on this device. Server sync failed.");
    }
  }
}

/* ---------- rendering ---------- */
function channelById(id) {
  return state.channels.find((c) => c.id === id) || null;
}
function visibleChannels() {
  const query = state.search.trim().toLowerCase();
  let list;
  if (state.category === "FAVORITES") {
    const ordered = [];
    for (const id of state.favOrder) {
      const channel = channelById(id);
      if (channel && state.favorites.has(id)) ordered.push(channel);
    }
    for (const channel of state.channels) {
      if (state.favorites.has(channel.id) && !ordered.includes(channel)) ordered.push(channel);
    }
    list = ordered;
  } else if (state.category === "RECENT") {
    list = state.recents.map(channelById).filter(Boolean);
  } else if (state.category === "ALL") {
    list = state.channels;
  } else {
    list = state.channels.filter((c) => categorySet(c).has(
      state.category.trim().toUpperCase().replace(/\s+/g, "_")));
  }
  if (query) {
    list = state.channels.filter((c) =>
      c.name.toLowerCase().includes(query) ||
      nowText(c).toLowerCase().includes(query) ||
      c.schedule.some((p) => p.name.toLowerCase().includes(query)));
  }
  return list;
}

function renderCategories() {
  const bar = $("category-bar");
  const base = [
    { name: "Favorites", param: "FAVORITES" },
    { name: "Recent", param: "RECENT" },
    { name: "All Channels", param: "ALL" }
  ];
  const seen = new Set(base.map((b) => b.param));
  const rest = state.tags.filter((t) => !seen.has(t.param.toUpperCase()));
  bar.innerHTML = base.concat(rest).map((t) =>
    '<button type="button" role="tab" aria-selected="' +
    (state.category === t.param) + '" class="cat-chip' +
    (state.category === t.param ? " active" : "") +
    '" data-cat="' + esc(t.param) + '">' + esc(t.name) + "</button>"
  ).join("");
  bar.querySelectorAll(".cat-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      state.category = chip.dataset.cat;
      renderCategories();
      renderList();
      $("content").scrollTop = 0;
      const again = bar.querySelector('[data-cat="' + state.category.replace(/"/g, "") + '"]');
      if (again) again.focus();
    });
  });
}

function progressHtml(channel) {
  const prog = nowProgramme(channel);
  if (!prog || !prog.start || !prog.end || prog.end <= prog.start) return "";
  const pct = Math.min(100, Math.max(0,
    (Date.now() - prog.start.getTime()) / (prog.end - prog.start) * 100));
  return '<div class="progress"><div style="width:' + pct.toFixed(1) + '%"></div></div>';
}
function endsText(channel) {
  const prog = nowProgramme(channel);
  if (!prog || !prog.end) return "";
  const mins = Math.max(0, Math.round((prog.end - Date.now()) / 60000));
  return "Ends " + fmtTime(prog.end) + (mins ? " | " + mins + " min left" : "");
}

function renderJumpBack() {
  const wrap = $("jump-back");
  const recentId = state.recents[0];
  const channel = recentId ? channelById(recentId) : null;
  const watchedAt = recentId ? state.recentAt[recentId] : null;
  const prog = channel ? nowProgramme(channel) : null;
  const fresh = watchedAt && (Date.now() - watchedAt) < 3 * 3600 * 1000;
  const enoughLeft = prog && prog.end && (prog.end - Date.now()) > 5 * 60000;
  if (!channel || !fresh || !enoughLeft || state.search || state.category !== "FAVORITES") {
    wrap.classList.add("hidden");
    wrap.innerHTML = "";
    return;
  }
  wrap.classList.remove("hidden");
  wrap.innerHTML =
    '<button type="button" class="jump-card" id="jump-card">' +
    (channel.icon ? '<img src="' + esc(channel.icon) + '" alt="" loading="lazy">' : "") +
    '<span class="channel-main"><span class="channel-name">Jump back in: ' + esc(channel.name) +
    '</span><span class="channel-now">' + esc(nowText(channel)) + " | " + esc(endsText(channel)) +
    "</span></span></button>";
  $("jump-card").addEventListener("click", () => playChannel(channel));
}

function renderSports() {
  const wrap = $("sports-rail");
  if (state.search || state.category !== "FAVORITES") {
    wrap.classList.add("hidden");
    wrap.innerHTML = "";
    return;
  }
  const sports = state.channels.filter((c) => isSports(c) && nowProgramme(c)).slice(0, 24);
  if (!sports.length) {
    wrap.classList.add("hidden");
    wrap.innerHTML = "";
    return;
  }
  wrap.classList.remove("hidden");
  wrap.innerHTML = '<h2 class="section-title">Live Sports Now</h2><div class="rail">' +
    sports.map((c) =>
      '<button type="button" class="rail-card" data-play="' + c.id + '">' +
      (c.icon ? '<img src="' + esc(c.icon) + '" alt="" loading="lazy">' : "") +
      '<div class="name">' + esc(c.name) + '<span class="live-badge">LIVE</span></div>' +
      '<div class="now">' + esc(nowText(c)) + "</div>" + progressHtml(c) + "</button>"
    ).join("") + "</div>";
  wrap.querySelectorAll("[data-play]").forEach((el) => {
    el.addEventListener("click", () => {
      const channel = channelById(Number(el.dataset.play));
      if (channel) playChannel(channel);
    });
  });
}

function renderList() {
  renderJumpBack();
  renderSports();
  const list = visibleChannels();
  const wrap = $("channel-list");
  $("empty").classList.toggle("hidden", list.length > 0);
  if (!list.length) {
    $("empty-text").textContent = state.category === "FAVORITES" && !state.search
      ? "No favorites yet. Tap the star on any channel, or pick a category above."
      : "No channels found.";
  }
  wrap.innerHTML = list.map((c) => {
    const next = nextProgramme(c);
    return '<div class="channel-row" data-row="' + c.id + '">' +
      '<button type="button" class="channel-play" data-play="' + c.id + '" aria-label="Play ' + esc(c.name) + '">' +
      (c.icon ? '<img class="logo" src="' + esc(c.icon) + '" alt="" loading="lazy">' : '<span class="logo logo-fallback" aria-hidden="true"></span>') +
      '<div class="channel-main"><div class="channel-name">' + esc(c.name) + "</div>" +
      '<div class="channel-now">' + esc(nowText(c)) + "</div>" +
      (next ? '<div class="channel-next">Next: ' + esc(next.name) + " at " + fmtTime(next.start) + "</div>" : "") +
      progressHtml(c) + "</div>" +
      '<span class="ends">' + esc(endsText(c)) + "</span></button>" +
      '<button type="button" class="fav-btn' + (state.favorites.has(c.id) ? " on" : "") +
      '" data-fav="' + c.id + '" aria-pressed="' + state.favorites.has(c.id) +
      '" aria-label="Favorite ' + esc(c.name) + '">' +
      (state.favorites.has(c.id) ? "★" : "☆") + "</button></div>";
  }).join("");
  wrap.querySelectorAll("[data-play]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const channel = channelById(Number(btn.dataset.play));
      if (channel) playChannel(channel);
    });
  });
  wrap.querySelectorAll("[data-fav]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.fav;
      const channel = channelById(Number(id));
      if (channel) await toggleFavorite(channel);
      const again = document.querySelector('[data-fav="' + id + '"]');
      if (again) again.focus();
    });
  });
}

function setStatus(text) {
  const el = $("status");
  if (!text) {
    el.classList.add("hidden");
    el.textContent = "";
  } else {
    el.classList.remove("hidden");
    el.textContent = text;
  }
}

async function refreshGuide(announce) {
  if (state.loading) return;
  const gen = state.sessionGen;
  state.loading = true;
  setStatus("Loading channels and programme guide...");
  try {
    await loadAccount();
    if (gen !== state.sessionGen) return;
    await loadChannels();
    if (gen !== state.sessionGen) return;
    if (!["FAVORITES", "RECENT", "ALL"].includes(state.category) &&
        !state.tags.some((t) => t.param === state.category)) {
      state.category = "FAVORITES";
    }
    renderCategories();
    renderList();
    setStatus("");
    if (!premiumActive(state.account)) {
      setStatus("Your Viu VIP subscription is not active. Renew at viu.to, then refresh.");
    } else if (announce) {
      toast(state.channels.length.toLocaleString() + " channels loaded");
    }
  } catch (err) {
    if (gen !== state.sessionGen) return;
    if (err.expired) {
      signOut(false);
      showLogin("Your Viu session has expired. Sign in again.");
    } else {
      setStatus("Could not load the guide: " + err.message);
    }
  } finally {
    if (gen === state.sessionGen) state.loading = false;
  }
}

/* ---------- guide grid ---------- */
function renderGuide() {
  const start = new Date();
  start.setTime(now.getTime() - 15 * 60000);
  const windowMs = 6 * 3600 * 1000;
  const end = new Date(start.getTime() + windowMs);
  $("guide-clock").textContent = fmtTime(new Date()) + " | next 6 hours";
  const channels = visibleChannels();
  $("guide-grid").innerHTML = channels.map((c) => {
    const progs = c.schedule.filter((p) => p.start && p.end && p.end > start && p.start < end);
    const blocks = progs.map((p) => {
      const left = Math.max(0, (p.start - start) / windowMs * 100);
      const width = Math.min(100 - left, Math.max(2, (Math.min(p.end, end) - Math.max(p.start, start)) / windowMs * 100));
      const live = Date.now() >= p.start && Date.now() < p.end;
      return '<button type="button" class="guide-prog' + (live ? " live" : "") +
        '" data-play="' + c.id + '" style="left:' + left.toFixed(2) + "%;width:" +
        width.toFixed(2) + '%" title="' + esc(p.name) + '">' + esc(p.name) +
        '<span class="t">' + fmtTime(p.start) + " to " + fmtTime(p.end) + "</span></button>";
    }).join("");
    return '<div class="guide-row"><button type="button" class="guide-chan" data-play="' + c.id + '">' +
      (c.icon ? '<img src="' + esc(c.icon) + '" alt="" loading="lazy">' : "") +
      "<span>" + esc(c.name) + '</span></button><div class="guide-track">' + blocks + "</div></div>";
  }).join("") || '<p class="muted">No guide data for this list yet.</p>';
  $("guide-grid").querySelectorAll("[data-play]").forEach((el) => {
    el.addEventListener("click", () => {
      const channel = channelById(Number(el.dataset.play));
      if (channel) playChannel(channel);
    });
  });
}

/* ---------- player ---------- */
function recordRecent(channel) {
  state.recents = [channel.id].concat(state.recents.filter((id) => id !== channel.id)).slice(0, 12);
  state.recentAt[channel.id] = Date.now();
  store.set("recents", state.recents);
  store.set("recent_at", state.recentAt);
}
function updatePlayerInfo() {
  const channel = state.current;
  if (!channel) return;
  $("player-channel").textContent = channel.name;
  $("player-now").textContent = nowText(channel);
  const next = nextProgramme(channel);
  $("player-next").textContent = next
    ? "Next: " + next.name + " at " + fmtTime(next.start) + " | " + endsText(channel)
    : endsText(channel);
  const prog = nowProgramme(channel);
  const pct = prog && prog.start && prog.end && prog.end > prog.start
    ? Math.min(100, Math.max(0, (Date.now() - prog.start) / (prog.end - prog.start) * 100))
    : 0;
  $("player-progress").style.width = pct + "%";
  if ("mediaSession" in navigator) {
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: nowText(channel),
        artist: channel.name,
        album: "Viu Live TV",
        artwork: channel.icon ? [{ src: channel.icon }] : []
      });
    } catch (e) { /* bad artwork must not block playback */ }
  }
  updatePlayerFav();
}
function updatePlayerFav() {
  if (!state.current) return;
  $("player-fav").textContent = state.favorites.has(state.current.id)
    ? "★ Favorite" : "☆ Favorite";
  $("player-fav").setAttribute("aria-pressed", state.favorites.has(state.current.id));
}
function proxiedStream(url) {
  return "/proxy/stream?url=" + encodeURIComponent(url) +
    "&t=" + encodeURIComponent(state.streamHandle || "");
}
function stopPlayback() {
  const video = $("video");
  state.playSeq++;
  if (state.retryTimer) { clearTimeout(state.retryTimer); state.retryTimer = null; }
  if (state.hls) { state.hls.destroy(); state.hls = null; }
  video.onerror = null;
  video.onplaying = null;
  video.pause();
  video.removeAttribute("src");
  video.load();
}
function attachStream(url, useProxy, attempt, seq) {
  const video = $("video");
  const source = useProxy ? proxiedStream(url) : url;
  if (state.hls) { state.hls.destroy(); state.hls = null; }
  let settled = false;
  const stallTimer = setTimeout(() => {
    if (seq === state.playSeq && !state.sleepPaused &&
        !$("player-loading").classList.contains("hidden")) {
      fail("The stream took too long to start.");
    }
  }, 25000);
  const fail = (message) => {
    if (settled || seq !== state.playSeq || state.sleepPaused) return;
    settled = true;
    clearTimeout(stallTimer);
    showOverlayButtons();
    if (!useProxy) {
      $("player-loading-text").textContent = "Trying the stream proxy...";
      ensureStreamHandle().then(() => {
        if (seq === state.playSeq) attachStream(url, true, attempt, seq);
      }).catch(() => {
        $("player-loading").classList.add("hidden");
        $("player-error-text").textContent = "This channel could not be played right now.";
        $("player-error").classList.remove("hidden");
      });
    } else if (attempt < 3) {
      $("player-loading-text").textContent =
        "Reconnecting (" + (attempt + 1) + " of 3)...";
      state.retryTimer = setTimeout(async () => {
        if (!state.current || seq !== state.playSeq || state.sleepPaused) return;
        if (attempt === 1) {
          try {
            const links = await api("/proxy/links/" + state.current.id);
            const fresh = links.live_link || links.link || links.url || links.stream_url;
            if (fresh && seq === state.playSeq) {
              state.streamUrl = fresh;
              attachStream(fresh, true, attempt + 1, seq);
              return;
            }
          } catch (e) { /* fall through to the old URL */ }
        }
        if (state.current && seq === state.playSeq) {
          attachStream(url, true, attempt + 1, seq);
        }
      }, [2000, 5000, 10000][attempt]);
    } else {
      $("player-loading").classList.add("hidden");
      $("player-error-text").textContent =
        message || "This channel could not be played right now.";
      $("player-error").classList.remove("hidden");
    }
  };
  video.onerror = () => fail("This channel could not be played right now.");
  video.onplaying = () => {
    settled = false; /* later drops must reconnect too */
    attempt = 0;
    clearTimeout(stallTimer);
    if (state.retryTimer) { clearTimeout(state.retryTimer); state.retryTimer = null; }
    if (state.current && seq === state.playSeq) recordRecent(state.current);
    $("player-loading").classList.add("hidden");
    $("player-error").classList.add("hidden");
  };
  const isSafari = /^((?!chrome|chromium|android).)*safari/i.test(navigator.userAgent);
  if (isSafari && video.canPlayType("application/vnd.apple.mpegurl")) {
    video.src = source;
    video.play().catch((err) => {
      if (seq !== state.playSeq || state.sleepPaused) return;
      $("player-loading").classList.add("hidden");
      if (err && err.name === "NotAllowedError") toast("Press play to start the channel");
    });
  } else if (window.Hls && Hls.isSupported()) {
    const hls = new Hls({ liveSyncDurationCount: 3, maxBufferLength: 30 });
    state.hls = hls;
    hls.on(Hls.Events.ERROR, (event, data) => {
      if (data && data.fatal) fail("This channel could not be played right now.");
    });
    hls.loadSource(source);
    hls.attachMedia(video);
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      if (seq === state.playSeq && !state.sleepPaused) {
        video.play().catch((err) => {
          if (seq !== state.playSeq) return;
          $("player-loading").classList.add("hidden");
          if (err && err.name === "NotAllowedError") toast("Press play to start the channel");
        });
      }
    });
  } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
    video.src = source;
    video.play().catch((err) => {
      if (seq !== state.playSeq || state.sleepPaused) return;
      $("player-loading").classList.add("hidden");
      if (err && err.name === "NotAllowedError") toast("Press play to start the channel");
    });
  } else {
    settled = true;
    $("player-loading").classList.add("hidden");
    $("player-error-text").textContent = "This browser cannot play live HLS streams.";
    $("player-error").classList.remove("hidden");
  }
}
async function playChannel(channel) {
  if (state.current && state.current.id !== channel.id) {
    state.lastChannelId = state.current.id;
  } else {
    const prev = state.recents.find((id) => id !== channel.id);
    if (prev) state.lastChannelId = prev;
  }
  stopPlayback();
  state.streamUrl = null;
  state.sleepPaused = false;
  state.current = channel;
  const seq = ++state.playSeq;
  if ($("player-view").classList.contains("hidden")) {
    try { history.pushState({ viuView: "player" }, ""); } catch (e) {}
  }
  show("player-view");
  showOverlayButtons();
  updatePlayerInfo();
  $("player-error").classList.add("hidden");
  $("player-loading").classList.remove("hidden");
  $("player-loading-text").textContent = "Loading " + channel.name + "...";
  $("audio-only").classList.add("hidden");
  $("player-audio").textContent = "Audio Only";
  $("audio-logo").classList.toggle("hidden", !channel.icon);
  if (channel.icon) $("audio-logo").src = channel.icon;
  $("video").classList.remove("hidden");
  try {
    const links = await api("/proxy/links/" + channel.id);
    if (seq !== state.playSeq) return; /* switched or left meanwhile */
    const url = links.live_link || links.link || links.url || links.stream_url;
    if (!url || (links.error && String(links.error) !== "0")) {
      throw new Error(links.message || "No playable link for this channel.");
    }
    state.streamUrl = url;
    if (links.is_favorite != null) {
      const fav = links.is_favorite === true || links.is_favorite === 1 ||
        String(links.is_favorite).toLowerCase() === "true";
      if (fav && !state.favorites.has(channel.id)) {
        state.favorites.add(channel.id);
        saveFavorites();
        updatePlayerFav();
      }
    }
    const needsProxy = settings.alwaysProxy || url.startsWith("http://");
    if (needsProxy) await ensureStreamHandle();
    if (seq !== state.playSeq) return;
    attachStream(url, needsProxy, 0, seq);
  } catch (err) {
    if (seq !== state.playSeq) return;
    if (err.expired) {
      signOut(false);
      showLogin("Your Viu session has expired. Sign in again.");
      return;
    }
    $("player-loading").classList.add("hidden");
    $("player-error-text").textContent = err.message;
    $("player-error").classList.remove("hidden");
  }
}
/* Full screen across engines: Chromium (Android, Android TV, desktop),
   Gecko (Firefox desktop and Android) and WebKit (Safari iOS and macOS,
   older Android WebViews). iPhone Safari has no element full screen, so
   it falls back to the video element's own full screen. */
function fullscreenElement() {
  const video = $("video");
  if (video && video.webkitDisplayingFullscreen) return video;
  return document.fullscreenElement || document.webkitFullscreenElement ||
    document.mozFullScreenElement || document.msFullscreenElement || null;
}
async function toggleFullscreen() {
  const video = $("video");
  const stage = $("player-stage");
  try {
    if (fullscreenElement()) {
      const exit = document.exitFullscreen || document.webkitExitFullscreen ||
        document.mozCancelFullScreen || document.msExitFullscreen;
      if (exit) await exit.call(document);
      if (screen.orientation && screen.orientation.unlock) {
        try { screen.orientation.unlock(); } catch (e) {}
      }
      return;
    }
    const request = stage.requestFullscreen || stage.webkitRequestFullscreen ||
      stage.mozRequestFullScreen || stage.msRequestFullscreen;
    if (request) {
      const result = request.call(stage);
      if (result && result.catch) await result;
    } else if (video.webkitEnterFullscreen) {
      video.webkitEnterFullscreen();
      return;
    } else if (video.requestFullscreen) {
      await video.requestFullscreen();
    } else {
      toast("Full screen is not available in this browser");
      return;
    }
    /* Phones: rotate to landscape with the video where allowed. */
    if (screen.orientation && screen.orientation.lock) {
      screen.orientation.lock("landscape").catch(() => {});
    }
  } catch (e) {
    try {
      if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
      else toast("Full screen could not start");
    } catch (e2) { toast("Full screen could not start"); }
  }
}
function syncFullscreenButton() {
  const active = !!fullscreenElement();
  if (!active) {
    state.lastFullscreenExit = Date.now();
    if (screen.orientation && screen.orientation.unlock) {
      try { screen.orientation.unlock(); } catch (e) {}
    }
  }
  const btn = $("player-fullscreen");
  btn.setAttribute("aria-label", active ? "Exit full screen" : "Full screen");
  btn.title = active ? "Exit full screen" : "Full screen";
  const chip = $("player-fullscreen-chip");
  if (chip) chip.textContent = active ? "Exit Full Screen" : "Full Screen";
}
/* Overlay buttons fade out after a few seconds of watching and come
   back on tap, mouse move or remote/key press. They stay while paused,
   loading, on error, or while one of them has remote focus. */
let overlayTimer = null;
function showOverlayButtons() {
  const stage = $("player-stage");
  stage.classList.remove("controls-hidden");
  clearTimeout(overlayTimer);
  overlayTimer = setTimeout(hideOverlayButtons, 3000);
}
function hideOverlayButtons() {
  if ($("player-view").classList.contains("hidden")) return;
  const video = $("video");
  const focused = document.activeElement;
  const focusVisible = focused && focused.matches &&
    focused.matches(":focus-visible");
  if (video.paused ||
      (focusVisible && (focused === $("player-fullscreen") ||
        focused === $("player-back-overlay"))) ||
      !$("player-loading").classList.contains("hidden") ||
      !$("player-error").classList.contains("hidden")) {
    overlayTimer = setTimeout(hideOverlayButtons, 3000);
    return;
  }
  $("player-stage").classList.add("controls-hidden");
}
function leavePlayer() {
  if (state.isLeaving) return;
  state.isLeaving = true;
  if (history.state && history.state.viuView === "player") {
    history.back(); /* popstate handler finishes the job */
    return;
  }
  finishLeavePlayer();
}
function finishLeavePlayer() {
  state.isLeaving = false;
  clearTimeout(overlayTimer);
  if (fullscreenElement()) toggleFullscreen();
  stopPlayback();
  state.current = null;
  clearSleepTimer();
  show("main-view");
  renderList();
  const row = state.lastChannelId &&
    document.querySelector('[data-play="' + state.lastChannelId + '"]');
  if (row) row.focus();
}
function clearSleepTimer() {
  if (state.sleepTimer) clearTimeout(state.sleepTimer);
  state.sleepTimer = null;
  $("player-sleep").value = "0";
}

/* ---------- auth screens ---------- */
function showLogin(error) {
  show("login-view");
  const errEl = $("login-error");
  if (error) {
    errEl.textContent = error;
    errEl.classList.remove("hidden");
  } else {
    errEl.classList.add("hidden");
  }
  if (state.username) $("login-user").value = state.username;
  const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  const standalone = window.matchMedia("(display-mode: standalone)").matches ||
    window.navigator.standalone;
  $("ios-install-note").classList.toggle("hidden", !(isIos && !standalone));
}
function signOut(announce) {
  state.sessionGen++;
  state.loading = false;
  state.category = "FAVORITES";
  state.tags = [];
  $("channel-list").innerHTML = "";
  $("category-bar").innerHTML = "";
  stopPlayback();
  clearSleepTimer();
  clearTimeout(overlayTimer);
  state.current = null;
  state.lastChannelId = null;
  state.streamUrl = null;
  state.streamHandle = null;
  state.streamHandleExp = 0;
  state.search = "";
  $("search").value = "";
  state.favorites = new Set();
  state.favOrder = [];
  state.recents = [];
  state.recentAt = {};
  store.remove("favorites");
  store.remove("fav_order");
  store.remove("recents");
  store.remove("recent_at");
  state.token = null;
  state.account = null;
  state.channels = [];
  store.remove("token");
  if (announce) toast("Signed out");
  showLogin("");
}
function enterApp() {
  state.sessionGen++;
  show("main-view");
  renderCategories();
  refreshGuide(false);
}

/* ---------- settings ---------- */
function applySettings() {
  const root = document.documentElement;
  const dark = settings.theme === "dark" ||
    (settings.theme === "auto" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches);
  root.dataset.theme = dark ? "dark" : "light";
  root.style.setProperty("--accent", settings.accent);
  root.style.setProperty("--on-accent",
    settings.accent.toLowerCase() === "#e50914" ? "#ffffff" : "#111116");
  document.body.classList.toggle("xlarge", !!settings.xlarge);
  document.querySelector('meta[name="theme-color"]').setAttribute(
    "content", dark ? "#0b0b10" : "#f2f2f7");
  $("set-theme").value = settings.theme;
  $("set-accent").value = settings.accent;
  $("set-xlarge").checked = !!settings.xlarge;
  $("set-proxy").checked = !!settings.alwaysProxy;
}
function renderAccount() {
  const account = state.account;
  $("account-line").textContent = account
    ? "Signed in as " + (account.Username || state.username)
    : "Signed in as " + state.username;
  $("premium-line").textContent = account
    ? (premiumActive(account)
        ? "VIP active" + (account.Premium_Expires_on
            ? " until " + account.Premium_Expires_on : "")
        : "VIP is not active. Renew at viu.to.")
    : "";
}

/* ---------- install prompt ---------- */
let installPrompt = null;
window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  installPrompt = event;
  $("install-btn").classList.remove("hidden");
  $("install-btn-2").classList.remove("hidden");
});
async function promptInstall() {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice;
  installPrompt = null;
  $("install-btn").classList.add("hidden");
  $("install-btn-2").classList.add("hidden");
}

/* ---------- wiring ---------- */
function init() {
  applySettings();
  const schemeQuery = window.matchMedia("(prefers-color-scheme: dark)");
  if (schemeQuery.addEventListener) schemeQuery.addEventListener("change", applySettings);
  else if (schemeQuery.addListener) schemeQuery.addListener(applySettings);

  $("login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const btn = $("login-btn");
    btn.disabled = true;
    btn.textContent = "Signing in...";
    $("login-error").classList.add("hidden");
    try {
      await login($("login-user").value.trim(), $("login-pass").value);
      $("login-pass").value = "";
      enterApp();
    } catch (err) {
      showLogin(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = "Sign In";
    }
  });
  $("install-btn").addEventListener("click", promptInstall);
  $("install-btn-2").addEventListener("click", promptInstall);

  $("search").addEventListener("input", (event) => {
    clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(() => {
      state.search = event.target.value;
      renderList();
    }, 180);
  });
  setInterval(() => {
    if (!$("main-view").classList.contains("hidden") && state.channels.length) renderList();
    if (!$("guide-view").classList.contains("hidden")) renderGuide();
  }, 60000);
  window.addEventListener("storage", (event) => {
    let newToken = null;
    try { newToken = event.newValue ? JSON.parse(event.newValue) : null; } catch (e) {}
    if (event.key === "viu_token" && newToken !== state.token) {
      state.sessionGen++;
      stopPlayback();
      state.current = null;
      state.token = newToken;
      if (state.token) enterApp();
      else showLogin("");
    }
  });
  $("refresh-btn").addEventListener("click", () => refreshGuide(true));
  $("guide-btn").addEventListener("click", () => {
    if (state.searchTimer) {
      clearTimeout(state.searchTimer);
      state.searchTimer = null;
      state.search = $("search").value;
      renderList();
    }
    try { history.pushState({ viuView: "guide" }, ""); } catch (e) {}
    renderGuide(); show("guide-view");
  });
  $("guide-back").addEventListener("click", () => {
    if (history.state && history.state.viuView === "guide") history.back();
    else show("main-view");
  });
  $("settings-btn").addEventListener("click", () => {
    try { history.pushState({ viuView: "settings" }, ""); } catch (e) {}
    renderAccount(); show("settings-view");
  });
  $("settings-back").addEventListener("click", () => {
    if (history.state && history.state.viuView === "settings") history.back();
    else show("main-view");
  });
  $("sign-out").addEventListener("click", () => signOut(true));

  $("player-fullscreen").addEventListener("click", toggleFullscreen);
  for (const eventName of ["pointerdown", "touchstart", "mousemove"]) {
    $("player-stage").addEventListener(eventName, showOverlayButtons, { passive: true });
  }
  $("video").addEventListener("playing", showOverlayButtons);
  $("video").addEventListener("pause", showOverlayButtons);
  $("player-fullscreen-chip").addEventListener("click", toggleFullscreen);
  $("video").addEventListener("dblclick", (event) => {
    event.preventDefault();
    toggleFullscreen();
  });
  $("video").addEventListener("webkitendfullscreen", syncFullscreenButton);
  $("video").addEventListener("webkitbeginfullscreen", syncFullscreenButton);
  $("player-stage").addEventListener("focusin", showOverlayButtons);
  for (const eventName of ["fullscreenchange", "webkitfullscreenchange",
      "mozfullscreenchange", "MSFullscreenChange"]) {
    document.addEventListener(eventName, syncFullscreenButton);
  }
  $("player-back").addEventListener("click", leavePlayer);
  $("player-back-overlay").addEventListener("click", leavePlayer);
  window.addEventListener("popstate", () => {
    if (!$("player-view").classList.contains("hidden")) finishLeavePlayer();
    else if (!$("guide-view").classList.contains("hidden") ||
             !$("settings-view").classList.contains("hidden")) show("main-view");
  });
  $("player-error-back").addEventListener("click", leavePlayer);
  $("player-retry").addEventListener("click", () => {
    if (state.current) playChannel(state.current);
  });
  $("player-fav").addEventListener("click", () => {
    if (state.current) toggleFavorite(state.current);
  });
  $("player-last").addEventListener("click", () => {
    const last = state.lastChannelId ? channelById(state.lastChannelId) : null;
    if (last) playChannel(last);
    else toast("No previous channel yet");
  });
  $("player-pip").addEventListener("click", async () => {
    const video = $("video");
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else if (video.requestPictureInPicture) await video.requestPictureInPicture();
      else if (video.webkitSetPresentationMode) {
        video.webkitSetPresentationMode(
          video.webkitPresentationMode === "picture-in-picture"
            ? "inline" : "picture-in-picture");
      }
      else toast("Picture in Picture is not available in this browser");
    } catch (e) { toast("Picture in Picture could not start"); }
  });
  const video = $("video");
  if (window.WebKitPlaybackTargetAvailabilityEvent) {
    video.addEventListener("webkitplaybacktargetavailabilitychanged", (event) => {
      $("player-airplay").classList.toggle("hidden", event.availability !== "available");
    });
  }
  $("player-airplay").addEventListener("click", () => {
    if (video.webkitShowPlaybackTargetPicker) video.webkitShowPlaybackTargetPicker();
  });
  $("player-audio").addEventListener("click", () => {
    const overlay = $("audio-only");
    const turningOn = overlay.classList.contains("hidden");
    overlay.classList.toggle("hidden", !turningOn);
    if (state.current && state.current.icon) $("audio-logo").src = state.current.icon;
    $("player-audio").textContent = turningOn ? "Show Video" : "Audio Only";
  });
  $("player-sleep").addEventListener("change", (event) => {
    const minutes = Number(event.target.value);
    if (state.sleepTimer) clearTimeout(state.sleepTimer);
    state.sleepTimer = null;
    if (minutes > 0) {
      state.sleepTimer = setTimeout(() => {
        state.sleepPaused = true;
        if (state.retryTimer) { clearTimeout(state.retryTimer); state.retryTimer = null; }
        state.playSeq++;
        $("video").pause();
        toast("Sleep timer finished");
        clearSleepTimer();
      }, minutes * 60000);
      toast("Sleep timer set for " + minutes + " minutes");
    }
  });
  $("player-external").addEventListener("change", async (event) => {
    const choice = event.target.value;
    event.target.value = "";
    if (!choice || !state.streamUrl) return;
    const url = state.streamUrl;
    if (choice === "copy") {
      try {
        await navigator.clipboard.writeText(url);
        toast("Stream URL copied");
      } catch (e) { toast("Copy failed in this browser"); }
    } else if (choice === "vlc") {
      window.location.href = "vlc-x-callback://x-callback-url/stream?url=" +
        encodeURIComponent(url);
    } else if (choice === "infuse") {
      window.location.href = "infuse://x-callback-url/play?url=" +
        encodeURIComponent(url);
    } else if (choice === "outplayer") {
      window.location.href = "outplayer://" + url.replace(/^https?:\/\//, "");
    }
  });

  $("set-theme").addEventListener("change", (e) => {
    settings.theme = e.target.value; store.set("theme", settings.theme); applySettings();
  });
  $("set-accent").addEventListener("change", (e) => {
    settings.accent = e.target.value; store.set("accent", settings.accent); applySettings();
  });
  $("set-xlarge").addEventListener("change", (e) => {
    settings.xlarge = e.target.checked; store.set("xlarge", settings.xlarge); applySettings();
  });
  $("set-proxy").addEventListener("change", (e) => {
    settings.alwaysProxy = e.target.checked;
    store.set("always_proxy", settings.alwaysProxy);
  });

  document.addEventListener("keydown", (event) => {
    const backKeys = ["BrowserBack", "GoBack", "XF86Back", "Escape"];
    const backCodes = [4, 27, 461, 10009];
    let isBack = backKeys.includes(event.key) || backCodes.includes(event.keyCode);
    if (isBack && event.repeat) isBack = false;
    if (isBack && Date.now() - state.lastFullscreenExit < 400 &&
        !$("player-view").classList.contains("hidden")) isBack = false;
    if (isBack) {
      if (fullscreenElement()) {
        event.preventDefault();
        toggleFullscreen();
        return;
      }
      if (!$("player-view").classList.contains("hidden")) {
        event.preventDefault();
        leavePlayer();
        return;
      }
      if (!$("guide-view").classList.contains("hidden") ||
          !$("settings-view").classList.contains("hidden")) {
        event.preventDefault();
        const view = history.state && history.state.viuView;
        if (view === "guide" || view === "settings") history.back();
        else show("main-view");
        return;
      }
      return;
    }
    if ($("player-view").classList.contains("hidden")) return;
    showOverlayButtons();
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName)) return;
    if (event.key.toLowerCase() === "f") toggleFullscreen();
    if (event.key.toLowerCase() === "l") $("player-last").click();
    if (event.key.toLowerCase() === "m") $("video").muted = !$("video").muted;
  });

  setInterval(() => {
    if (!$("player-view").classList.contains("hidden")) updatePlayerInfo();
  }, 30000);

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }

  if (state.token) enterApp();
  else showLogin("");
}
document.addEventListener("DOMContentLoaded", init);
