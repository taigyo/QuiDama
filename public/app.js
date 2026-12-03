"use strict";
// クイズで騙して脱出だ（旧仮題：むしくいブラフ）オンライン版クライアント
// 状態はすべてサーバー（Durable Object）から届く view を描画するだけ。
// デザインは DESIGN_UI.md「漂着レターと海図のデスク」準拠。
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

let ws = null;
let view = null;
let myName = localStorage.getItem("mb_name") || "";
let roomCode = "";
let lastError = "";
let lastStructureKey = null;
let lastLetterKey = null;
let forceNextRender = false;
let phaseEndsAtSeen = null;
let phaseDurationMs = 0;
let connecting = false;

/* 発表の段階表示：0=問題公開 1=正解発表 2=選択発表 3=点数表示（スコア反映） */
let revealStage = 3;
let heldScores = null; // 発表の段階表示が終わるまで保留するスコア表示
let revealTimers = [];
let finalFanfareDone = false;

/* ---------- 効果音：外部ファイルを使わず WebAudio で合成する ----------
   紙・インク・波の世界観に寄せた小さな音だけ。オン/オフは localStorage に保存。 */
const SFX = (() => {
  let ctx = null, master = null;
  let enabled = true;
  try { enabled = localStorage.getItem("mb_sfx") !== "off"; } catch { /* 保存不可なら既定オン */ }
  function ac() {
    if (typeof window === "undefined" || !(window.AudioContext || window.webkitAudioContext)) return null;
    if (!ctx) {
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      master = ctx.createGain();
      master.gain.value = 0.45;
      master.connect(ctx.destination);
    }
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    return ctx;
  }
  function tone({ type = "sine", f0 = 440, f1 = null, t = 0.15, vol = 0.2, delay = 0 } = {}) {
    const c = ac(); if (!c) return;
    const t0 = c.currentTime + delay;
    const o = c.createOscillator(), g = c.createGain();
    o.type = type;
    o.frequency.setValueAtTime(f0, t0);
    if (f1) o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t0 + t);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + t);
    o.connect(g); g.connect(master);
    o.start(t0); o.stop(t0 + t + 0.05);
  }
  function noise({ t = 0.2, vol = 0.15, delay = 0, freq = 1200, q = 0.8, type = "bandpass" } = {}) {
    const c = ac(); if (!c) return;
    const t0 = c.currentTime + delay;
    const len = Math.max(1, Math.floor(c.sampleRate * t));
    const buf = c.createBuffer(1, len, c.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    const src = c.createBufferSource(); src.buffer = buf;
    const f = c.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = q;
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + t);
    src.connect(f); f.connect(g); g.connect(master);
    src.start(t0);
  }
  const sounds = {
    click() { tone({ type: "triangle", f0: 640, f1: 420, t: 0.06, vol: 0.14 }); },
    select() { tone({ type: "triangle", f0: 520, f1: 800, t: 0.09, vol: 0.16 }); },
    bottle() { // コルクが抜けるポン＋波の音
      tone({ type: "sine", f0: 260, f1: 980, t: 0.09, vol: 0.22 });
      noise({ t: 0.8, vol: 0.07, freq: 480, type: "lowpass", delay: 0.08 });
    },
    intro() { tone({ type: "triangle", f0: 392, t: 0.12, vol: 0.14 }); tone({ type: "triangle", f0: 587, t: 0.18, vol: 0.14, delay: 0.1 }); },
    ink() { noise({ t: 0.22, vol: 0.12, freq: 2100 }); tone({ type: "sine", f0: 880, f1: 1320, t: 0.1, vol: 0.06 }); },
    stamp() { noise({ t: 0.1, vol: 0.28, freq: 260, type: "lowpass" }); tone({ type: "sine", f0: 150, f1: 55, t: 0.2, vol: 0.32 }); },
    timeout() { tone({ type: "square", f0: 233, t: 0.11, vol: 0.09 }); tone({ type: "square", f0: 233, t: 0.16, vol: 0.09, delay: 0.15 }); },
    good() { [659, 784, 1046].forEach((f, i) => tone({ type: "triangle", f0: f, t: 0.16, vol: 0.15, delay: i * 0.07 })); },
    scoreUp() { tone({ type: "triangle", f0: 784, t: 0.1, vol: 0.13 }); tone({ type: "triangle", f0: 1175, t: 0.16, vol: 0.13, delay: 0.08 }); },
    bad() { tone({ type: "sine", f0: 294, f1: 130, t: 0.38, vol: 0.18 }); },
    fanfare() { [523, 523, 523, 659, 784, 1046].forEach((f, i) => tone({ type: "triangle", f0: f, t: i === 5 ? 0.42 : 0.15, vol: 0.16, delay: i * 0.11 })); },
  };
  return {
    play(name) { if (!enabled) return; try { if (sounds[name]) sounds[name](); } catch { /* 音が出なくても進行は止めない */ } },
    get enabled() { return enabled; },
    toggle() {
      enabled = !enabled;
      try { localStorage.setItem("mb_sfx", enabled ? "on" : "off"); } catch { /* 保存できなくても切替は効く */ }
      return enabled;
    },
  };
})();

// 接続先は同オリジン固定（フロントとAPIは1つのWorker）
function apiBase() { return location.protocol.startsWith("http") ? location.origin : ""; }
// 単位の表示：自由記述オンのときは一切付けない。オフの数値問題だけ付ける
function unitSuf() {
  if (!view || !view.question) return "";
  return (view.question.answerType === "number" && !view.freeText) ? (view.question.unit || "") : "";
}

function renderEntry(errorMsg) {
  connecting = false;
  heldScores = null;
  document.body.classList.remove("qphase");
  document.body.classList.add("at-entry");
  $("#scores").innerHTML = "";
  $("#main").innerHTML = `
    <div class="paper" style="--tilt:-0.6deg">
    <div class="hero-scene"><img class="hero-img" src="assets/island.webp" alt=""><img class="hero-bottle" src="assets/bottle.webp" alt=""></div>
    <span class="phase-tag">漂流者への手紙</span>
    <p class="story">嵐で船を失った3人が流れ着いた無人島。浜辺に届くボトルの手紙には、虫食いの問題が書かれている。<br>
    <span class="hand">「一番点数の高い者が、島から帰れる」</span></p>
    <div class="row"><label>名前：<input type="text" id="nameInput" value="${esc(myName)}" maxlength="12" placeholder="名前"></label></div>
    <hr style="border-color:rgba(34,48,58,.35)">
    <div class="row"><button id="createBtn">部屋を作る</button></div>
    <div class="row"><label>部屋コード：<input type="text" id="codeInput" class="code" maxlength="4" placeholder="ABCD"></label>
      <button class="sub" id="joinBtn">部屋に入る</button></div>
    ${savedSeat() ? `<div class="row"><button class="sub" id="rejoinBtn">前回の部屋（${esc(savedSeat().code)}）に戻る</button></div>` : ""}
    <div class="err">${esc(errorMsg || "")}</div>
    <div id="entryBusy" hidden><span class="busy-dots"><i></i><i></i><i></i></span></div>
    <p class="note">問題出典：Quiz Works（quiz-works.com）／ Wikidata</p>
    </div>`;
  // 接続中は全ボタンを無効化し、読み込み中であることをドットで示す（連打で二重送信しない）
  const setBusy = (on) => {
    connecting = on;
    for (const id of ["#createBtn", "#joinBtn", "#rejoinBtn", "#nameInput", "#codeInput"]) {
      const el = $(id); if (el) el.disabled = on;
    }
    const b = $("#entryBusy"); if (b) b.hidden = !on;
  };
  $("#createBtn").onclick = async () => {
    if (connecting) return;
    const name = $("#nameInput").value.trim(); if (!name) return renderEntry("名前が未入力");
    myName = name; localStorage.setItem("mb_name", name);
    setBusy(true);
    try {
      const res = await fetch(apiBase() + "/api/rooms", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) });
      const data = await res.json();
      connect(data.code);
    } catch (e) { renderEntry("部屋を作れなかった"); }
  };
  $("#joinBtn").onclick = () => {
    if (connecting) return;
    const name = $("#nameInput").value.trim(); if (!name) return renderEntry("名前が未入力");
    const code = $("#codeInput").value.trim().toUpperCase(); if (code.length !== 4) return renderEntry("コードは4文字");
    myName = name; localStorage.setItem("mb_name", name);
    setBusy(true);
    connect(code);
  };
  const rejoinBtn = $("#rejoinBtn");
  if (rejoinBtn) rejoinBtn.onclick = () => {
    if (connecting) return;
    const seat = savedSeat(); if (!seat) return;
    if (!myName) return renderEntry("名前が未入力");
    setBusy(true);
    connect(seat.code);
  };
}

let retryCount = 0;
function savedSeat() { try { return JSON.parse(localStorage.getItem("mb_seat") || "null"); } catch { return null; } }
function connect(code) {
  roomCode = code;
  const seat = savedSeat();
  const token = seat && seat.code === code ? seat.token : null;
  const sock = new WebSocket(location.origin.replace(/^http/, "ws") + "/api/rooms/" + code + "/ws");
  ws = sock;
  sock.onopen = () => sock.send(JSON.stringify({ type: "join", name: myName, token }));
  sock.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "joined") { localStorage.setItem("mb_seat", JSON.stringify({ code: roomCode, token: msg.token })); }
    if (msg.type === "state") { lastError = ""; retryCount = 0; handleState(msg.view); }
    if (msg.type === "error") {
      lastError = msg.message;
      if (!view) renderEntry(msg.message);
      else { forceNextRender = true; renderWithPreserve(); }
    }
  };
  sock.onclose = () => {
    if (ws !== sock) return; // 既に張り直し済み
    if (!view) { renderEntry("接続できなかった"); return; } // ロビー到達前に切れたら入口に戻す
    if (retryCount < 10) {
      retryCount++;
      lastError = "再接続中…";
      forceNextRender = true; renderWithPreserve();
      setTimeout(() => { if (ws === sock) connect(roomCode); }, 2000);
    } else {
      lastError = "接続が切れた";
      forceNextRender = true; renderWithPreserve();
    }
  };
}
const send = (obj) => ws && ws.readyState === 1 && ws.send(JSON.stringify(obj));

/* ---------- 演出カード（挟み画面）のキュー ----------
   問題導入（ボトル）／タイムオーバー／結果発表を順番に全面表示する。
   クリックで現在のカードを飛ばせる。 */
let fxQueue = [], fxBusy = false, fxTimer = null, fxWaiters = [];
function fxCard(html, ms, kind) { fxQueue.push({ html, ms, kind }); pumpFx(); }
function pumpFx() {
  if (fxBusy) return;
  const ov = $("#fxOverlay");
  const item = fxQueue.shift();
  if (!item) {
    if (ov) ov.hidden = true;
    const w = fxWaiters; fxWaiters = [];
    w.forEach(f => f());
    return;
  }
  fxBusy = true;
  if (ov) { ov.innerHTML = item.html; ov.hidden = false; }
  if (item.kind) SFX.play(item.kind);
  fxTimer = setTimeout(endFxCard, item.ms);
}
function endFxCard() {
  if (fxTimer) { clearTimeout(fxTimer); fxTimer = null; }
  fxBusy = false;
  pumpFx();
}
function whenFxEmpty(fn) { if (!fxBusy && fxQueue.length === 0) fn(); else fxWaiters.push(fn); }
function clearFx() { fxQueue = []; fxWaiters = []; if (fxTimer) { clearTimeout(fxTimer); fxTimer = null; } fxBusy = false; const ov = $("#fxOverlay"); if (ov) ov.hidden = true; }
function questionIntroHTML(v) {
  return `<img class="fx-bottle" src="assets/bottle.webp" alt=""><div class="intro-word small">第 ${v.qIndex + 1} 問</div>`;
}
function timeoutCardHTML() { return `<div class="intro-word timeout">タイムオーバー！</div>`; }
function revealIntroHTML(v) {
  const stake = (v.reveal ? v.reveal.snapCount : 0) + 1;
  return `<div class="intro-word">結果発表</div><span class="stake-badge intro-stake">×${stake}</span>`;
}
/* ステーク表示「正解 +N点 ／ 不正解 −N点」：WILD数で数字の色・大きさ・揺れが段階的に増す。
   誰がWILDしたかはプレイヤー状態一覧の印で分かるので、ここには宣言者名を出さない
   （同じ情報は1か所だけ）。ステーク自体は選択肢作り・投票どちらのフェーズでも常設する */
function stakeLineHTML(v) {
  const w = v.snapCount || 0, n = w + 1;
  return `<div class="stake-line wild-${w}" id="stakeLine" data-w="${w}">
    <span class="stake-part">正解 <b class="stake-num">+${n}点</b></span><span class="stake-sep">／</span><span class="stake-part">不正解 <b class="stake-num">−${n}点</b></span>
  </div>`;
}
/* ステーク表示をその場で最新化する。WILDが増えたら跳ねさせ、他人のWILDなら朱印音も鳴らす
   （自分のWILDはトグルの stampFx で既に鳴っているので二重に鳴らさない） */
function syncStake(v, prevCount) {
  const line = $("#stakeLine");
  if (!line) return;
  const w = v.snapCount || 0, n = w + 1;
  const shownW = Number(line.dataset.w || 0); // 楽観的更新で表示済みなら二重に演出しない
  line.className = "stake-line wild-" + w;
  line.dataset.w = w;
  line.querySelectorAll(".stake-num").forEach((el, i) => { el.textContent = (i === 0 ? "+" : "−") + n + "点"; });
  if (typeof prevCount === "number" && w > prevCount && w > shownW) {
    line.classList.remove("bump");
    void line.offsetWidth;
    line.classList.add("bump");
    const lastSnapper = (v.snappers || [])[v.snappers.length - 1];
    const myNameNow = v.players && v.players[v.you] ? v.players[v.you].name : null;
    if (lastSnapper !== myNameNow) SFX.play("stamp");
  }
}

/* WILDを押した瞬間の朱印エフェクト：トグルが叩きつけられ、画面が小さく揺れる */
function stampFx(el) {
  SFX.play("stamp");
  if (el) {
    el.classList.remove("stamp-hit");
    void el.offsetWidth; // アニメーションを再生し直す
    el.classList.add("stamp-hit");
  }
  document.body.classList.remove("shake");
  void document.body.offsetWidth;
  document.body.classList.add("shake");
  setTimeout(() => document.body.classList.remove("shake"), 350);
}

/* ---------- 再描画の抑制 ----------
   構造キー（フェーズ・自分の状態・選択肢・スコア等）が同じなら全体描画はしない。
   構造が同じフェーズ内の軽い変化（ロビー設定・自分の投票・スナップ切替）は
   DOMを作り直さず、その場で値とクラスだけを差し替える（patchInPlace）。
   文字あけ（自分の openedPos の変化）はレターの文字と残りドットだけ差分更新する */
function structureKeyOf(v) {
  return JSON.stringify([
    v.phase, v.qIndex, v.you, v.isHost, lastError,
    v.players.map(p => p.name + ":" + p.score).join(","),
    v.setting, v.freeText, v.totalQ, v.mix, v.itemPerQuestion,
    v.myLie, v.mySnap, v.myVote,
    v.snapCount,
    v.options ? v.options.map(o => o.text + (o.mine ? "!" : "")).join("|") : "",
    v.reveal ? v.reveal.answerText + JSON.stringify(v.reveal.deltas) + "/" + (v.reveal.snappers || []).join(",") : "",
    v.ranking ? v.ranking.map(p => p.name + p.score).join(",") : "",
    v.lastDeltas ? v.lastDeltas.join(",") : "",
  ]);
}
function letterKeyOf(v) {
  if (!v.question) return "";
  return v.qIndex + "/" + (v.question.hiddenPos || []).join(".") + "/" + (v.question.openedPos || []).join(".") + "/" + (v.itemsLeft ?? "");
}
function optionsSig(v) { return v.options ? v.options.map(o => o.text + (o.mine ? "!" : "")).join("|") : ""; }
/* 同じフェーズ・同じ問題のまま、その場で差し替えられる変化かどうか */
function canPatch(prev, v) {
  if (!prev || prev.phase !== v.phase || prev.qIndex !== v.qIndex) return false;
  if (v.phase === "lobby") return true;
  if (v.phase === "lie") return (prev.myLie ?? null) === (v.myLie ?? null);
  if (v.phase === "vote") return optionsSig(prev) === optionsSig(v);
  return false;
}
function patchInPlace(prev, v) {
  if (v.phase === "lobby") {
    renderScores(); // 参加者の増減はポイント欄にも反映する（#main は作り直さない）
    const lp = $("#lobbyPlayers");
    if (lp) lp.textContent = `参加者（${v.players.length} / 3）：${v.players.map(p => p.name).join("、")}`;
    const ss = $("#settingsSummary");
    if (ss) ss.textContent = "対戦設定：" + settingsSummary();
    if (v.isHost) {
      // ホストが操作中のセレクトは邪魔しない（フォーカス中は値を書き換えない）
      const setVal = (id, val) => { const el = $(id); if (el && document.activeElement !== el) el.value = String(val); };
      setVal("#setSetting", v.setting);
      setVal("#setFree", v.freeText ? "on" : "off");
      setVal("#setTotalQ", v.totalQ);
      setVal("#setMix", v.mix);
      setVal("#setItem", v.itemPerQuestion);
      const b = $("#startBtn"); if (b) b.disabled = v.players.length !== 3;
    }
    const le = $("#lobbyErr"); if (le) le.textContent = lastError || "";
  }
  if (v.phase === "lie") {
    updateDynamic();
    const st = $("#snapToggle");
    if (st) st.classList.toggle("on", !!v.mySnap);
    syncStake(v, prev ? prev.snapCount : undefined); // 誰かのWILDを即座に反映する
  }
  if (v.phase === "vote") {
    syncStake(v, prev ? prev.snapCount : undefined);
    document.querySelectorAll("#panel .opt").forEach(b => {
      const i = Number(b.dataset.i);
      b.classList.toggle("sel", v.myVote === i);
      b.disabled = v.myVote !== null && v.myVote !== undefined ? true : !!v.options[i].mine;
    });
  }
  syncOpenDiff();
}
function handleState(v) {
  const prev = view;
  view = v;
  connecting = false;
  if (v.phaseEndsAt && v.phaseEndsAt !== phaseEndsAtSeen) {
    phaseEndsAtSeen = v.phaseEndsAt;
    phaseDurationMs = Math.max(1000, v.phaseEndsAt - Date.now());
  }
  if (!v.phaseEndsAt) phaseEndsAtSeen = null;
  /* フェーズ遷移時の演出：タイムオーバー判定はサーバーのフラグ（自動補完があったか）で行う。
     提出数では判定しない（最後の提出は同フェーズの view に現れず、必ず誤判定するため） */
  if (prev && prev.phase !== v.phase) {
    if (prev.phase === "lie" && v.phase === "vote" && v.lieTimedOut) fxCard(timeoutCardHTML(), 1100, "timeout");
    if (prev.phase === "vote" && v.phase === "reveal") {
      heldScores = prev.players.map(p => ({ name: p.name, score: p.score }));
      revealStage = 0;
      if (v.voteTimedOut) fxCard(timeoutCardHTML(), 1100, "timeout");
      fxCard(revealIntroHTML(v), 1200, "intro");
      whenFxEmpty(startRevealStages);
    }
    if (v.phase === "lie" && (prev.phase === "lobby" || prev.phase === "reveal")) fxCard(questionIntroHTML(v), 1200, "bottle");
    if (prev.phase === "reveal" && v.phase !== "reveal") { heldScores = null; revealStage = 3; clearRevealTimers(); }
    if (v.phase !== "final") finalFanfareDone = false;
  }
  const sk = structureKeyOf(v);
  if (!forceNextRender && sk === lastStructureKey) {
    updateDynamic(); // カウント等の差分だけ
    const lk = letterKeyOf(v);
    if (lk !== lastLetterKey) { lastLetterKey = lk; syncOpenDiff(); }
    return;
  }
  if (!forceNextRender && canPatch(prev, v)) {
    patchInPlace(prev, v);
    lastStructureKey = sk;
    lastLetterKey = letterKeyOf(v);
    return;
  }
  forceNextRender = false;
  renderWithPreserve();
  syncStake(v, prev ? prev.snapCount : undefined); // 全体描画の経路でもWILD増加の演出を出す
  lastStructureKey = structureKeyOf(view);
  lastLetterKey = letterKeyOf(view);
}
/* 文字あけの差分更新：開いた文字の span と残りドットだけを書き換える */
function syncOpenDiff() {
  const slot = $("#letterSlot");
  if (slot && view && view.question) syncLetter(slot);
  updateItemsDots();
}
function updateItemsDots() {
  const row = $("#itemsRow");
  if (!row || !view) return;
  const left = view.itemsLeft ?? 0;
  row.querySelectorAll(".dot").forEach((d, i) => d.classList.toggle("on", i < left));
  const num = $("#itemsLeftNum");
  if (num) num.textContent = left;
  row.classList.toggle("empty", left <= 0);
}
function updateDynamic() {
  syncStatusList(view); // 送信・WILDの状態変化をプレイヤー一覧へその場で反映する
}
/* 発表の段階表示：問題公開→正解発表→選択発表→点数表示。
   もったいぶって間を取り、タップで次の段階へ進める */
function clearRevealTimers() { revealTimers.forEach(t => clearTimeout(t)); revealTimers = []; }
function stageAfter(fn, ms) { revealTimers.push(setTimeout(fn, ms)); }
function startRevealStages() {
  if (!view || view.phase !== "reveal" || revealStage !== 0) return;
  stageAfter(() => setRevealStage(1), 1500); // 問題公開：汚れのない全文をまず読ませる
}
function setRevealStage(n) {
  if (!view || view.phase !== "reveal") return;
  revealStage = n;
  const wrap = $(".reveal-wrap");
  if (wrap) {
    wrap.classList.toggle("ans", n >= 1);
    wrap.classList.toggle("opts", n >= 2);
    wrap.classList.toggle("scored", n >= 3);
  }
  if (n === 1) { SFX.play("good"); stageAfter(() => setRevealStage(2), 1600); }
  else if (n === 2) { const rows = view.reveal ? view.reveal.options.length : 4; stageAfter(() => setRevealStage(3), 400 + rows * 550); }
  else if (n === 3) applyRevealScores();
}
function advanceRevealStage() {
  clearRevealTimers();
  if (revealStage < 3) setRevealStage(revealStage + 1);
}
function applyRevealScores() {
  clearRevealTimers();
  if (!view || view.phase !== "reveal") return;
  revealStage = 3;
  const myDelta = view.lastDeltas ? view.lastDeltas[view.you] : 0;
  heldScores = null;
  renderScores();
  const wrap = $(".reveal-wrap");
  if (wrap) wrap.classList.add("ans", "opts", "scored");
  if (myDelta > 0) SFX.play("scoreUp"); else if (myDelta < 0) SFX.play("bad");
}
/* 再描画しても入力中の嘘・フォーカス・スクロールを失わない */
function renderWithPreserve() {
  const inp = $("#lieInput");
  let saved = null;
  if (inp) saved = { value: inp.value, s: inp.selectionStart, e: inp.selectionEnd, focus: document.activeElement === inp };
  const sy = window.scrollY;
  render();
  const ni = $("#lieInput");
  if (saved && ni && !ni.disabled) {
    ni.value = saved.value;
    if (saved.focus) { ni.focus(); try { ni.setSelectionRange(saved.s, saved.e); } catch { /* 数値欄等 */ } }
  }
  window.scrollTo(0, sy);
}
/* 制限時間：選択肢作り欄の上のバーに大きな秒数＋太いバー。250msごとにこの要素だけを更新する。
   バーはフェーズごとにデッキ／投票シーンの中へ描かれるので、その都度DOMから探す */
setInterval(() => {
  const bar = $("#timerbar"), t = $("#timerText"), f = $("#timerFill");
  if (!bar) return;
  if (!view || !view.phaseEndsAt) { bar.hidden = true; }
  else {
    bar.hidden = false;
    const left = Math.max(0, view.phaseEndsAt - Date.now());
    if (t) t.textContent = Math.ceil(left / 1000);
    if (f) f.style.width = (phaseDurationMs ? Math.max(0, Math.min(100, left / phaseDurationMs * 100)) : 0) + "%";
    bar.classList.toggle("low", left <= 10000);
  }
}, 250);
function timerHTML() {
  return `<div id="timerbar" hidden><div class="timer-num"><span id="timerText"></span><small>秒</small></div><div class="tbar big"><div class="tbar-fill" id="timerFill"></div></div></div>`;
}

/* ---------- プレイヤー状態一覧（選択肢作り画面） ----------
   各プレイヤーの行に「送信」と「WILD」の小さな朱印を置き、状態が起きた瞬間に
   スタンプがバンッと付く。スコアの帰還レースとは役割を分ける（レース＝点数、一覧＝今の問題の状態）。
   変化の検出は前回同期した状態との差分で行い、全体再描画の経路でもアニメーションが付くようにする */
let statusPrev = null; // {q, sub:[], snp:[]}
function statusFlags(v) {
  const sub = v.submitted || v.players.map((p, i) => (i === v.you ? v.myLie != null : false));
  const snp = v.snapFlags || v.players.map(p => (v.snappers || []).includes(p.name));
  return { sub, snp };
}
function statusListHTML(v) {
  const { sub, snp } = statusFlags(v);
  return `<div class="status-list" id="statusList">` + v.players.map((p, i) => `
    <div class="p-row ${sub[i] ? "done" : ""} ${i === v.you ? "me" : ""}" data-i="${i}">
      <span class="p-name">${esc(p.name)}</span>
      <span class="p-stamps"><span class="p-stamp done-stamp ${sub[i] ? "on" : ""}">送信</span><span class="p-stamp wild-stamp ${snp[i] ? "on" : ""}">WILD</span></span>
    </div>`).join("") + `</div>`;
}
function syncStatusList(v) {
  const list = $("#statusList");
  if (!list || !v || v.phase !== "lie") return;
  const { sub, snp } = statusFlags(v);
  const prev = statusPrev && statusPrev.q === v.qIndex ? statusPrev : null;
  list.querySelectorAll(".p-row").forEach(row => {
    const i = Number(row.dataset.i);
    const dEl = row.querySelector(".done-stamp"), wEl = row.querySelector(".wild-stamp");
    if (dEl) {
      if (sub[i] && !dEl.classList.contains("on")) {
        dEl.classList.add("on");
        row.classList.add("done");
        if (prev && !prev.sub[i]) { dEl.classList.add("just"); if (i !== v.you) SFX.play("stamp"); }
      } else if (!sub[i] && dEl.classList.contains("on")) { dEl.classList.remove("on"); row.classList.remove("done"); }
    }
    if (wEl) {
      if (snp[i] && !wEl.classList.contains("on")) {
        wEl.classList.add("on");
        if (prev && !prev.snp[i]) wEl.classList.add("just"); // 音は syncStake 側で鳴る
      } else if (!snp[i] && wEl.classList.contains("on")) wEl.classList.remove("on");
    }
  });
  statusPrev = { q: v.qIndex, sub: sub.slice(), snp: snp.slice() };
}

/* スコアの数字は前回表示からカウントアップ／ダウンさせる */
let shownScores = null;
function animatePt(i, from, to) {
  const el = document.querySelector(`#scores .pt[data-i="${i}"]`);
  if (!el || typeof requestAnimationFrame !== "function") return;
  const t0 = performance.now(), dur = 650;
  const step = (now) => {
    if (!el.isConnected) return;
    const k = Math.min(1, (now - t0) / dur);
    el.textContent = Math.round(from + (to - from) * (1 - Math.pow(1 - k, 3)));
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
// 帰還レースの絵：帆船（プレイヤー）／島（スタート）／灯台（ゴール）。絵文字は使わず SVG で作る
const BOAT_SVG = `<svg class="boat-svg" viewBox="0 0 64 46" aria-hidden="true"><path class="sail-main" d="M34 5 L34 27 L53 27 Z"/><path class="sail-jib" d="M29 11 L29 27 L14 27 Z"/><rect x="31" y="3" width="2.4" height="26" fill="#22303a"/><path class="flag" d="M33.5 3.5 L45 6.5 L33.5 9.5 Z"/><path d="M7 31 L57 31 L50.5 41 L13.5 41 Z" fill="#22303a"/></svg>`;
const ISLAND_SVG = `<svg viewBox="0 0 60 64" aria-hidden="true"><path d="M4 55 Q30 45 56 55 Q30 61 4 55 Z" fill="#e3d3a4"/><path d="M31 48 Q29 34 24 25" fill="none" stroke="#175263" stroke-width="3.4" stroke-linecap="round"/><path d="M24 25 Q14 16 6 19 M24 25 Q22 12 14 8 M24 25 Q30 12 40 11 M24 25 Q36 20 44 24" fill="none" stroke="#175263" stroke-width="3.4" stroke-linecap="round"/><circle cx="28" cy="29" r="2.8" fill="#22303a"/></svg>`;
const LIGHTHOUSE_SVG = `<svg viewBox="0 0 48 64" aria-hidden="true"><path d="M30 15 L47 9 L47 25 Z" fill="#f2e7c9" opacity=".35"/><path d="M15 58 L20.5 24 L27.5 24 L33 58 Z" fill="#f2e7c9"/><path d="M18.6 37 L29.4 37 L30.8 45 L17.2 45 Z" fill="#b23a1e"/><rect x="19.5" y="15" width="9" height="9" fill="#22303a"/><rect x="17" y="12" width="14" height="3.4" fill="#b23a1e"/><path d="M5 58 Q24 51 43 58 L43 63 L5 63 Z" fill="#22303a"/></svg>`;

let prevRacePos = null; // 船の前回位置（%）。再描画時もここから滑らせることでアニメーションを切らない
function renderScores() {
  if (!view) { $("#scores").innerHTML = ""; shownScores = null; prevRacePos = null; return; }
  const players = heldScores || view.players;
  const deltas = heldScores ? null : view.lastDeltas;
  const targets = players.map(p => p.score);
  const from = shownScores;
  const canAnim = typeof requestAnimationFrame === "function";
  // 点数→位置の換算（相対方式）：最低点=7%・最高点=90%。同点なら全船スタートに集合し、
  // マイナス点でもスタートより後ろには行かない。首位が位置で一目瞭然になる
  const mn = Math.min(...targets);
  const mx = Math.max(...targets);
  const posOf = (s) => (mx === mn ? 7 : 7 + ((s - mn) / (mx - mn)) * 83);
  const hasLead = targets.some((t) => t < mx);
  const isFinal = view.phase === "final";
  const topUnique = targets.filter((t) => t === mx).length === 1;
  // 最終結果では勝者の船だけゴール（93%）に寄せる
  const pos = players.map((p, i) => (isFinal && topUnique && targets[i] === mx ? 93 : posOf(targets[i])));
  const winFx = isFinal && topUnique; // 最終結果の勝利演出（灯台の光＋波紋）は単独首位のときだけ
  $("#scores").innerHTML = `<div class="race${winFx ? " final-win" : ""}">${winFx ? '<div class="beam" aria-hidden="true"></div>' : ""}<div class="race-mark start">${ISLAND_SVG}</div><div class="race-mark goal">${LIGHTHOUSE_SVG}</div><div class="race-lanes">` + players.map((p, i) => `
      <div class="lane">
        <div class="boat ${i === view.you ? "me" : ""} ${hasLead && targets[i] === mx ? "lead" : ""} ${isFinal && topUnique && targets[i] === mx ? "goal lit" : ""} ${pos[i] > 55 ? "flip" : ""}" data-i="${i}" data-pos="${pos[i]}" style="left:${prevRacePos && prevRacePos[i] != null ? prevRacePos[i] : pos[i]}%">
          <span class="boat-bob">${BOAT_SVG}</span>${isFinal && topUnique && targets[i] === mx ? '<span class="ripples" aria-hidden="true"><i></i><i></i><i></i></span>' : ""}
          <span class="boat-tag"><span class="b-name">${esc(p.name)}</span><span class="b-score"><span class="pt" data-i="${i}">${canAnim && from && from[i] != null ? from[i] : p.score}</span><span class="unit">点</span></span><span class="delta">${deltas ? (deltas[i] > 0 ? '<span class="plus">+' + deltas[i] + "</span>" : deltas[i] < 0 ? '<span class="minus">' + deltas[i] + "</span>" : "") : ""}</span>${isFinal && topUnique && targets[i] === mx ? '<span class="mini-stamp">帰還</span>' : ""}</span>
        </div>
      </div>`).join("") + `</div></div>`;
  shownScores = targets.slice();
  const newPos = pos.slice();
  if (canAnim && prevRacePos) requestAnimationFrame(() => {
    document.querySelectorAll("#scores .boat").forEach((b) => { b.style.left = b.dataset.pos + "%"; });
  });
  prevRacePos = newPos;
  if (canAnim && from) targets.forEach((t, i) => { if (from[i] != null && from[i] !== t) animatePt(i, from[i], t); });
}
/* ボトルレター：問題文は独立した手紙として提示する。
   文字は1文字ずつ span にし、隠れ文字は直接クリックで開けられるようにする。
   ボトル自体は問題の導入カード（fxOverlay）で見せる。 */
function letterHTML() {
  const q = view.question;
  const faintSet = new Set(q.faintPos || []);
  const hiddenSet = new Set(q.hiddenPos || []);
  const openedSet = new Set(q.openedPos || []);
  const body = [...q.text].map((ch, i) => {
    if (hiddenSet.has(i)) return `<span class="h" data-i="${i}" data-pos="${i}">■</span>`;
    if (openedSet.has(i)) return `<span class="opened" data-i="${i}">${esc(ch)}</span>`;
    if (faintSet.has(i)) return `<span class="faint" data-i="${i}">${esc(ch)}</span>`;
    return `<span data-i="${i}">${esc(ch)}</span>`;
  }).join("");
  return `<div class="letter-wrap">
    <div class="letter damage-${q.damage}${(view.itemPerQuestion ?? 0) > 0 ? " with-tag" : ""}" style="--tilt:${tiltFor(view.qIndex)}deg">
      <div class="letter-inner">
        <div class="qhead">第 ${view.qIndex + 1} 問 / ${view.totalQ}<span class="diff">${q.diff}</span>
        <span class="dmg">損傷：${q.damageLabel}</span>
        <span class="note">隠し ${Math.round(q.rate * 100)}%</span></div>
        <div class="qtext${(view.itemsLeft ?? 0) <= 0 ? " noitems" : ""}">${body}</div>
      </div>
      ${itemsTagHTML()}
      <div class="stains stain-${q.damage}"></div>
    </div>
  </div>`;
}
/* 文字修復の残り表示はレター右上に貼った紙タグとして出す（問題文の右上）。
   選択肢作りフェーズの間だけ見せ、投票では隠す（出し入れは syncLetter 側でも同期する） */
function itemsTagHTML() {
  const row = itemsDotsHTML();
  if (!row) return "";
  return `<div class="items-tag${view.phase !== "lie" ? " off" : ""}" id="itemsTag">${row}</div>`;
}
/* 問題レターはその問題の間は作り直さない：初回だけ #letterSlot に構築し、
   以降は開けた文字だけを差分で書き換える（他人の送信でチラつかせない） */
let letterMountQ = -1;
function mountLetter() {
  const slot = $("#letterSlot");
  if (!slot || !view.question) return;
  if (letterMountQ !== view.qIndex) {
    slot.innerHTML = letterHTML();
    letterMountQ = view.qIndex;
    const qt = slot.querySelector(".qtext");
    if (qt) qt.addEventListener("click", (ev) => {
      const el = ev.target.closest(".h");
      if (!el || !view || !view.question) return;
      if (view.phase !== "lie") return; // 文字修復は選択肢作り画面だけ（投票では開けない）
      const pos = Number(el.dataset.pos);
      if ((view.itemsLeft ?? 0) > 0 && view.question.hiddenPos.includes(pos)) { SFX.play("ink"); send({ type: "openChar", pos }); }
    });
  } else {
    syncLetter(slot);
  }
}
function syncLetter(slot) {
  const q = view.question;
  if (!q) return;
  const chars = [...q.text];
  const hiddenSet = new Set(q.hiddenPos || []);
  const openedSet = new Set(q.openedPos || []);
  slot.querySelectorAll(".qtext span[data-i]").forEach(sp => {
    const i = Number(sp.dataset.i);
    if (hiddenSet.has(i)) {
      if (!sp.classList.contains("h")) { sp.className = "h"; sp.textContent = "■"; sp.dataset.pos = i; }
    } else if (openedSet.has(i)) {
      // 開いた文字にはインクが滲むエフェクトを付ける
      if (!sp.classList.contains("opened")) { sp.className = "opened just-opened"; sp.textContent = chars[i]; }
    }
  });
  const qt = slot.querySelector(".qtext");
  if (qt) {
    qt.classList.toggle("noitems", (view.itemsLeft ?? 0) <= 0);
    qt.classList.toggle("novote", view.phase !== "lie"); // 投票フェーズでは■を押せない見た目にする
  }
  const tag = slot.querySelector("#itemsTag");
  if (tag) tag.classList.toggle("off", view.phase !== "lie"); // 文字修復タグは選択肢作り画面だけ
}
/* 発表用レター：損傷が晴れて全文が出る */
function revealLetterHTML() {
  const r = view.reveal;
  return `<div class="letter-wrap">
    <div class="letter" style="--tilt:${tiltFor(view.qIndex)}deg">
      <div class="letter-inner">
        <div class="qhead">第 ${view.qIndex + 1} 問</div>
        <div class="qtext">${esc(r.text)}</div>
      </div>
    </div>
  </div>`;
}
/* 文字修復の残り：ラベル＋大きめのドット＋「あとN」の数字で一目で分かるようにする
   （レター右上の紙タグの中身として出す。開ける操作は ■ の直接クリック。
    使い切ったら行ごと薄くして無効を伝える） */
function itemsDotsHTML() {
  const total = view.itemPerQuestion ?? 0;
  if (total <= 0) return "";
  const left = view.itemsLeft ?? 0;
  let dots = "";
  for (let i = 0; i < total; i++) dots += `<span class="dot ${i < left ? "on" : ""}"></span>`;
  return `<div class="items-row ${left <= 0 ? "empty" : ""}" id="itemsRow"><span class="items-label">文字修復</span><span class="items-dots">${dots}</span><span class="items-count">あと<b id="itemsLeftNum">${left}</b></span></div>`;
}
function tiltFor(i) { return (((i * 37) % 5) - 2) * 0.6; }

/* 嘘・投票フェーズの土台：レター置き場と操作パネルを用意し、
   レターは問題ごとに1回だけ構築する（制限時間バー・ステークは各フェーズのパネル側に置く） */
function mountQuestionFrame() {
  const m = $("#main");
  if (!$("#letterSlot")) { m.innerHTML = `<div id="letterSlot"></div><div id="panel"></div>`; letterMountQ = -1; }
  mountLetter();
  return $("#panel");
}
/* WILDトグル（入力欄の左）：押した瞬間に見た目とステーク表示と自分の状態行を先に更新し、
   サーバー状態が届いたら syncStake / syncStatusList で最終同期する */
function bindSnapToggle(done) {
  const t = $("#snapToggle");
  if (!t || done) return;
  t.onclick = (ev) => {
    const on = !view.mySnap;
    const btn = ev.currentTarget;
    btn.classList.toggle("on", on); // 先に目で見て分かるようにする
    if (on) stampFx(btn);
    // ステーク表示もサーバー往復を待たず即座に段階を上げる（最終的にはサーバー状態で同期される）
    const myNameNow = view.players[view.you].name;
    const snappers = (view.snappers || []).filter(nm => nm !== myNameNow);
    if (on) snappers.push(myNameNow);
    syncStake({ snapCount: snappers.length, snappers, players: view.players, you: view.you }, view.snapCount || 0);
    // 自分の状態行の WILD 印も即座に付ける
    const wEl = document.querySelector(`#statusList .p-row[data-i="${view.you}"] .wild-stamp`);
    if (wEl) { wEl.classList.toggle("on", on); if (on) wEl.classList.add("just"); }
    if (statusPrev) statusPrev.snp[view.you] = on;
    send({ type: "snap", on });
  };
}
function settingsSummary() {
  return `見える文字量「${esc(view.setting)}」／自由記述 ${view.freeText ? "オン" : "オフ"}／問題数 ${view.totalQ}問／難易度 ${esc(view.mix)}／文字修復 1問${view.itemPerQuestion}回`;
}
function render() {
  renderScores();
  const m = $("#main");
  if (!view) return;
  document.body.classList.remove("at-entry");
  document.body.classList.toggle("qphase", ["lie", "vote"].includes(view.phase));
  const err = lastError ? `<div class="err">${esc(lastError)}</div>` : "";
  if (view.phase === "lobby") {
    const sel = (id, cur, opts) => `<select id="${id}">${opts.map(o => `<option value="${o}" ${String(o) === String(cur) ? "selected" : ""}>${o}</option>`).join("")}</select>`;
    m.innerHTML = `<div class="paper" style="--tilt:0.5deg">
      <span class="phase-tag">ロビー</span>
      <p>部屋コード</p><div class="roomcode">${roomCode}</div>
      <p id="lobbyPlayers">参加者（${view.players.length} / 3）：${view.players.map(p => esc(p.name)).join("、")}</p>
      ${view.isHost ? `
      <div class="row"><label>見える文字量：${sel("setSetting", view.setting, ["おまかせ", "よく見える", "見えにくい"])}</label>
      <label>自由記述：<select id="setFree"><option value="on" ${view.freeText ? "selected" : ""}>オン</option><option value="off" ${!view.freeText ? "selected" : ""}>オフ</option></select></label></div>
      <div class="row"><label>問題数：${sel("setTotalQ", view.totalQ, [4, 8, 12])}</label>
      <label>難易度：${sel("setMix", view.mix, ["やさしい", "ふつう", "難しい"])}</label>
      <label>文字修復（1問）：${sel("setItem", view.itemPerQuestion, [0, 1, 2, 3, 5])}</label></div>
      <div class="row"><button id="startBtn" ${view.players.length !== 3 ? "disabled" : ""}>ボトルを開ける</button></div>`
        : `<p class="note" id="settingsSummary">対戦設定：${settingsSummary()}</p>`}<div class="err" id="lobbyErr">${esc(lastError)}</div></div>`;
    if (view.isHost) {
      const apply = () => send({ type: "settings", setting: $("#setSetting").value, freeText: $("#setFree").value === "on", totalQ: Number($("#setTotalQ").value), mix: $("#setMix").value, itemPerQuestion: Number($("#setItem").value) });
      for (const id of ["#setSetting", "#setFree", "#setTotalQ", "#setMix", "#setItem"]) $(id).onchange = apply;
      const b = $("#startBtn"); if (b) b.onclick = () => send({ type: "start" });
    }
    return;
  }
  if (view.phase === "lie") {
    const done = view.myLie !== null && view.myLie !== undefined;
    const word = view.question.answerType === "word";
    const freeInput = word || view.freeText;
    const panel = mountQuestionFrame();
    panel.innerHTML = `<div class="deck">
      <div class="deck-status stake-sea">${timerHTML()}<div class="deck-stake">${stakeLineHTML(view)}</div></div>
      ${statusListHTML(view)}
      <div class="row deck-row">
      <button id="snapToggle" class="snap-toggle ${view.mySnap ? "on" : ""}" ${done ? "disabled" : ""} aria-label="WILD">WILD</button>
      ${freeInput
        ? `<input type="text" id="lieInput" placeholder="選択肢" ${done ? "disabled" : ""}>`
        : `<input type="number" id="lieInput" placeholder="選択肢の数字" ${done ? "disabled" : ""}><span style="color:var(--paper)">${view.question.unit}</span>`}
      <button id="lieBtn" ${done ? "disabled" : ""}>${done ? "送信済み" : "選択肢を送信"}</button></div>
      ${done ? `<p class="note">あなたの選択肢：${esc(view.myLie)}${unitSuf()}</p>` : ""}${err}</div>`;
    bindSnapToggle(done);
    syncStatusList(view);
    if (!done) {
      $("#lieBtn").onclick = () => send({ type: "lie", value: $("#lieInput").value, snap: !!view.mySnap });
    }
    return;
  }
  if (view.phase === "vote") {
    const panel = mountQuestionFrame();
    const voted = view.myVote !== null && view.myVote !== undefined;
    panel.innerHTML = `<div class="vote-scene">
      <div class="vote-status stake-sea">${timerHTML()}<div class="vote-stake">${stakeLineHTML(view)}</div></div>
      <span class="phase-tag">投票</span>
      <div class="opts-grid">${view.options.map((o, i) => `<button class="opt ${voted && view.myVote === i ? "sel" : ""}" data-i="${i}" style="--d:${(i * 0.09).toFixed(2)}s" ${o.mine || voted ? "disabled" : ""}>${esc(o.text)}${unitSuf()}${o.mine ? "（あなたの選択肢）" : ""}</button>`).join("")}</div>
      ${err}</div>`;
    panel.querySelectorAll(".opt").forEach(b => {
      b.onclick = () => {
        send({ type: "vote", option: Number(b.dataset.i) });
        // 送信と同時に選択状態だけをその場で差し替える（リストは作り直さない）
        panel.querySelectorAll(".opt").forEach(x => { x.classList.toggle("sel", x === b); x.disabled = true; });
      };
    });
    return;
  }
  if (view.phase === "reveal") {
    const r = view.reveal;
    const truthCount = r.options.filter(o => o.truth).length;
    const name = (o) => o.author === -1 ? "正解" : o.truth ? `正解（${esc(view.players[o.author].name)} の選択肢）` : esc(view.players[o.author].name) + " の選択肢";
    const pname = (i) => esc(view.players[i].name);
    const rSuf = view.freeText ? "" : r.unit;
    const stageCls = "staged" + (revealStage >= 1 ? " ans" : "") + (revealStage >= 2 ? " opts" : "") + (revealStage >= 3 ? " scored" : "");
    m.innerHTML = `<div class="reveal-wrap ${stageCls}">${revealLetterHTML()}
    <div class="paper" id="revealPaper" style="--tilt:${tiltFor(view.qIndex)}deg">
      <span class="phase-tag">発表</span>
      <div class="reveal-answer">
        <span class="stamp seikai">正解</span>
        <div class="reveal-ans">${esc(r.answerText)}${rSuf}</div>
        ${truthCount > 1 ? `<div class="hand">正解が${truthCount}つあった</div>` : ""}
        <div class="snap-line"><span class="stake-badge">×${r.snapCount + 1}</span>${r.snappers.map(n => `<span class="snap-chip">${esc(n)}<span class="mini-stamp">WILD</span></span>`).join("")}</div>
      </div>
      <div class="reveal-opts">
      ${r.options.map((o, i) => `<div class="ropt ${o.truth ? "truth" : ""}" style="--d:${(i * 0.55).toFixed(2)}s">
        <div class="ropt-left"><div class="ropt-text">${esc(o.text)}${rSuf}</div><div class="ropt-who">${name(o)}</div></div>
        <div class="ropt-right">${o.voters.length ? o.voters.map(p => `<span class="voter-chip">${pname(p)}</span>`).join("") : '<span class="voter-none">誰も選ばず</span>'}</div>
      </div>`).join("")}
      </div>
      ${view.isHost ? `<div class="row next-row"><button id="nextBtn">${view.qIndex + 1 >= view.totalQ ? "結果を見る" : "次の問題へ"}</button></div>` : ""}${err}</div></div>`;
    const b = $("#nextBtn"); if (b) b.onclick = () => send({ type: "next" });
    // タップで段階表示を次の段階へ進める（カード表示中はそちらが優先）
    const rp = $("#revealPaper");
    if (rp) rp.onclick = () => { if (!fxBusy && revealStage < 3) advanceRevealStage(); };
    return;
  }
  if (view.phase === "final") {
    const top = view.ranking[0];
    const soleWin = top && (view.ranking.length < 2 || view.ranking[1].score < top.score); // 単独首位がいるか
    const iWin = soleWin && top.idx === view.you;
    if (!finalFanfareDone) {
      finalFanfareDone = true;
      SFX.play("fanfare");
      if (soleWin) setTimeout(() => SFX.play("stamp"), 1150); // 船がドックした頃に「帰還」の大スタンプが落ちる音
    }
    const pod = (p, rank, cls) => p ? `<div class="pod ${cls}"><div class="pod-rank">${rank}位</div><div class="pod-name">${esc(p.name)}</div><div class="pod-score">${p.score}<span class="unit">点</span></div></div>` : "";
    m.innerHTML = `<div class="paper" style="--tilt:0.8deg">
      <span class="phase-tag">試合結果</span>
      <div class="verdict ${iWin ? "win" : "lose"}">${iWin ? "脱出成功！" : "脱出失敗…"}</div>
      <div class="podium">
        <div class="pod-1">${pod(view.ranking[0], 1, "first")}${soleWin ? '<span class="stamp big podium-stamp slam">帰還</span>' : ""}</div>
        <div class="pod-rest">${pod(view.ranking[1], 2, "rest")}${pod(view.ranking[2], 3, "rest")}</div>
      </div>
      ${view.isHost ? `<div class="row"><button id="restartBtn">もう一試合</button></div>` : ""}${err}
      <p class="note">問題出典：Quiz Works（quiz-works.com）／ Wikidata</p></div>`;
    const b = $("#restartBtn"); if (b) b.onclick = () => send({ type: "restart" });
    return;
  }
}

document.addEventListener("DOMContentLoaded", () => {
  const ov = $("#fxOverlay");
  if (ov) ov.addEventListener("click", endFxCard);
  // 音のオン/オフ（画面隅の小さなボタン。状態は SFX 側で保存される）
  const sb = $("#sfxBtn");
  if (sb) {
    const sync = () => sb.classList.toggle("off", !SFX.enabled);
    sync();
    sb.addEventListener("click", () => { SFX.toggle(); sync(); if (SFX.enabled) SFX.play("click"); });
  }
  // ボタン全般のクリック音（選択肢は選択音、スナップは朱印音が別に鳴る）
  document.addEventListener("click", (e) => {
    const b = e.target.closest ? e.target.closest("button") : null;
    if (!b || b.disabled || b.id === "snapToggle" || b.id === "sfxBtn") return;
    SFX.play(b.classList.contains("opt") ? "select" : "click");
  });
});
renderEntry();
