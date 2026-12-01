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
let openMode = false;
let lastError = "";
let lastRenderKey = null;
let forceNextRender = false;
let phaseEndsAtSeen = null;
let phaseDurationMs = 0;

// 接続先は同オリジン固定（フロントとAPIは1つのWorker）
function apiBase() { return location.protocol.startsWith("http") ? location.origin : ""; }
// 単位の表示：自由記述オンのときは一切付けない。オフの数値問題だけ付ける
function unitSuf() {
  if (!view || !view.question) return "";
  return (view.question.answerType === "number" && !view.freeText) ? (view.question.unit || "") : "";
}
const fmtDelta = (d) => (d > 0 ? "+" + d : d < 0 ? String(d) : "±0");

function renderEntry(errorMsg) {
  document.body.classList.remove("qphase");
  $("#scores").innerHTML = "";
  $("#main").innerHTML = `
    <div class="paper" style="--tilt:-0.6deg">
    <img class="hero-img" src="assets/island.webp" alt="">
    <span class="phase-tag">漂流者への手紙</span>
    <p class="story">嵐で船を失った3人が流れ着いた無人島。浜辺に届くボトルの手紙には、虫食いの問題が書かれている。<br>
    <span class="hand">「一番点数の高い者が、島から帰れる」</span></p>
    <div class="row"><label>名前：<input type="text" id="nameInput" value="${esc(myName)}" maxlength="12" placeholder="名前"></label></div>
    <hr style="border-color:rgba(34,48,58,.35)">
    <div class="row"><label>見える文字量：
      <select id="settingSel"><option>おまかせ</option><option>よく見える</option><option>見えにくい</option></select></label>
      <label>自由記述：
      <select id="freeTextSel"><option value="on" selected>オン</option><option value="off">オフ</option></select></label>
      <button id="createBtn">部屋を作る</button></div>
    <div class="row"><label>部屋コード：<input type="text" id="codeInput" class="code" maxlength="4" placeholder="ABCD"></label>
      <button class="sub" id="joinBtn">部屋に入る</button></div>
    ${savedSeat() ? `<div class="row"><button class="sub" id="rejoinBtn">前回の部屋（${esc(savedSeat().code)}）に戻る</button></div>` : ""}
    <div class="err">${esc(errorMsg || "")}</div>
    <p class="note">部屋コードを友達2人に渡す。3人揃えば開始できる。対戦設定はロビーで変えられる。</p>
    <p class="note">問題出典：Quiz Works（quiz-works.com）／ Wikidata</p>
    </div>`;
  $("#createBtn").onclick = async () => {
    const name = $("#nameInput").value.trim(); if (!name) return renderEntry("名前を入れてください");
    myName = name; localStorage.setItem("mb_name", name);
    try {
      const res = await fetch(apiBase() + "/api/rooms", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ setting: $("#settingSel").value, freeText: $("#freeTextSel").value === "on" }) });
      const data = await res.json();
      connect(data.code);
    } catch (e) { renderEntry("部屋を作れませんでした。時間をおいてもう一度。"); }
  };
  $("#joinBtn").onclick = () => {
    const name = $("#nameInput").value.trim(); if (!name) return renderEntry("名前を入れてください");
    const code = $("#codeInput").value.trim().toUpperCase(); if (code.length !== 4) return renderEntry("4文字の部屋コードを入れてください");
    myName = name; localStorage.setItem("mb_name", name);
    connect(code);
  };
  const rejoinBtn = $("#rejoinBtn");
  if (rejoinBtn) rejoinBtn.onclick = () => {
    const seat = savedSeat(); if (!seat) return;
    if (!myName) return renderEntry("名前を入れてください");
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
    if (view && retryCount < 10) {
      retryCount++;
      lastError = "接続が切れました。再接続しています…";
      forceNextRender = true; renderWithPreserve();
      setTimeout(() => { if (ws === sock) connect(roomCode); }, 2000);
    } else if (view) {
      lastError = "接続が切れました。再読み込みしてください。";
      forceNextRender = true; renderWithPreserve();
    }
  };
}
const send = (obj) => ws && ws.readyState === 1 && ws.send(JSON.stringify(obj));

/* ---------- 再描画の抑制：表示が変わらない state では全体を描き直さない ---------- */
function renderKeyOf(v) {
  return JSON.stringify([
    v.phase, v.qIndex, v.you, v.isHost, openMode, lastError,
    v.players.map(p => p.name + ":" + p.score).join(","),
    v.setting, v.freeText, v.totalQ, v.mix, v.itemPerQuestion, v.itemsLeft,
    v.myLie, v.mySnap, v.myVote,
    v.snapCount, (v.snappers || []).join(","),
    v.options ? v.options.map(o => o.text + (o.mine ? "!" : "")).join("|") : "",
    v.question ? v.question.text + "/" + (v.question.hiddenPos || []).join(".") : "",
    v.reveal ? v.reveal.answerText + JSON.stringify(v.reveal.deltas) : "",
    v.ranking ? v.ranking.map(p => p.name + p.score).join(",") : "",
    v.lastDeltas ? v.lastDeltas.join(",") : "",
  ]);
}
function handleState(v) {
  view = v;
  if (v.phaseEndsAt && v.phaseEndsAt !== phaseEndsAtSeen) {
    phaseEndsAtSeen = v.phaseEndsAt;
    phaseDurationMs = Math.max(1000, v.phaseEndsAt - Date.now());
  }
  if (!v.phaseEndsAt) phaseEndsAtSeen = null;
  const key = renderKeyOf(v);
  if (!forceNextRender && key === lastRenderKey) {
    updateDynamic(); // カウント等の差分だけ
    return;
  }
  forceNextRender = false;
  renderWithPreserve();
  lastRenderKey = renderKeyOf(view);
}
function updateDynamic() {
  const c = $("#lieCount");
  if (c && view) c.textContent = `送信 ${view.lieCount} / 3 人`;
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
/* 制限時間：250msごとにタイマー要素だけを更新する（全体再描画はしない） */
setInterval(() => {
  const t = $("#timerText"), f = $("#timerFill");
  if (!t && !f) return;
  if (!view || !view.phaseEndsAt) { if (t) t.textContent = ""; if (f) f.style.width = "0%"; return; }
  const left = Math.max(0, view.phaseEndsAt - Date.now());
  if (t) t.textContent = "残り " + Math.ceil(left / 1000) + " 秒";
  if (f) {
    f.style.width = (phaseDurationMs ? Math.max(0, Math.min(100, left / phaseDurationMs * 100)) : 0) + "%";
    f.style.background = left <= 10000 ? "#b23a1e" : "#175263";
  }
}, 250);

function renderScores() {
  if (!view) { $("#scores").innerHTML = ""; return; }
  $("#scores").innerHTML = `<div class="log-title">航海日誌 ― 帰れるのは一番点数の高い一人だけ</div>` + view.players.map((p, i) => `
    <div class="log-line ${i === view.you ? "me" : ""}">
      <span>${esc(p.name)}</span>
      <span><span class="pt">${p.score}</span> 点 <span class="delta">${view.lastDeltas ? (view.lastDeltas[i] > 0 ? '<span class="plus">+' + view.lastDeltas[i] + "</span>" : view.lastDeltas[i] < 0 ? '<span class="minus">' + view.lastDeltas[i] + "</span>" : "±0") : ""}</span></span>
    </div>`).join("");
}
/* ボトルレター：問題文は独立した手紙として提示する。opts.bottle でボトルの導入を付ける */
function letterHTML(opts = {}) {
  const q = view.question;
  const faintSet = new Set(q.faintPos || []);
  const body = [...q.text].map((ch, i) => {
    if (ch === "■") return `<span class="h" data-pos="${q.hiddenPos.includes(i) ? i : ""}">${ch}</span>`;
    if (faintSet.has(i)) return `<span class="faint">${esc(ch)}</span>`;
    return esc(ch);
  }).join("");
  return `<div class="letter-wrap">
    ${opts.bottle ? '<img class="bottle-img" src="assets/bottle.webp" alt="">' : ""}
    <div class="letter damage-${q.damage}${opts.bottle ? " with-bottle" : ""}" style="--tilt:${tiltFor(view.qIndex)}deg">
      <div class="letter-inner">
        <div class="qhead">第 ${view.qIndex + 1} 問 / ${view.totalQ}<span class="diff">${q.diff}</span>
        <span class="dmg">損傷：${q.damageLabel}</span>
        <span class="note">隠し ${Math.round(q.rate * 100)}%</span><span class="timer" id="timerText"></span></div>
        <div class="tbar"><div class="tbar-fill" id="timerFill"></div></div>
        <div class="qtext">${body}</div>
      </div>
      <div class="stains stain-${q.damage}"></div>
    </div>
  </div>`;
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
function bindOpen() {
  if (!openMode || !view.question) return;
  document.querySelectorAll(".qtext .h").forEach(el => {
    el.onclick = () => { const pos = el.dataset.pos; if (pos !== "") { send({ type: "openChar", pos: Number(pos) }); openMode = false; } };
  });
}
function itemRow() {
  const left = view.itemsLeft ?? 0;
  return `<div class="row"><button class="sub" id="itemBtn" ${left <= 0 ? "disabled" : ""}>文字あけ（あと${left}）${openMode ? "：開けたい ■ をクリック" : ""}</button></div>`;
}
function bindItem() { const b = $("#itemBtn"); if (b) b.onclick = () => { openMode = !openMode; forceNextRender = true; renderWithPreserve(); lastRenderKey = renderKeyOf(view); }; }
function tiltFor(i) { return (((i * 37) % 5) - 2) * 0.6; }

function settingsSummary() {
  return `見える文字量「${esc(view.setting)}」／自由記述 ${view.freeText ? "オン" : "オフ"}／問題数 ${view.totalQ}問／難易度 ${esc(view.mix)}／文字あけ 1問${view.itemPerQuestion}回`;
}
function render() {
  renderScores();
  const m = $("#main");
  if (!view) return;
  document.body.classList.toggle("qphase", ["lie", "vote"].includes(view.phase));
  const err = lastError ? `<div class="err">${esc(lastError)}</div>` : "";
  if (view.phase === "lobby") {
    const sel = (id, cur, opts) => `<select id="${id}">${opts.map(o => `<option value="${o}" ${String(o) === String(cur) ? "selected" : ""}>${o}</option>`).join("")}</select>`;
    m.innerHTML = `<div class="paper" style="--tilt:0.5deg">
      <span class="phase-tag">ロビー</span>
      <p>部屋コード</p><div class="roomcode">${roomCode}</div>
      <p>参加者（${view.players.length} / 3）：${view.players.map(p => esc(p.name)).join("、")}</p>
      ${view.isHost ? `
      <div class="row"><label>見える文字量：${sel("setSetting", view.setting, ["おまかせ", "よく見える", "見えにくい"])}</label>
      <label>自由記述：<select id="setFree"><option value="on" ${view.freeText ? "selected" : ""}>オン</option><option value="off" ${!view.freeText ? "selected" : ""}>オフ</option></select></label></div>
      <div class="row"><label>問題数：${sel("setTotalQ", view.totalQ, [4, 8, 12])}</label>
      <label>難易度：${sel("setMix", view.mix, ["やさしい", "ふつう", "難しい"])}</label>
      <label>文字あけ（1問）：${sel("setItem", view.itemPerQuestion, [0, 1, 2, 3, 5])}</label></div>
      <div class="row"><button id="startBtn" ${view.players.length !== 3 ? "disabled" : ""}>ボトルを開ける（全${view.totalQ}問）</button></div>`
        : `<p class="note">対戦設定：${settingsSummary()}</p><p>ホストの開始を待っています…</p>`}${err}</div>`;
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
    m.innerHTML = `${letterHTML({ bottle: true })}
    <div class="paper" style="--tilt:${tiltFor(view.qIndex)}deg">
      <span class="phase-tag">嘘作り</span>
      <p class="note">${word ? "嘘の言葉を1つ書く。" : freeInput ? "嘘を1つ書く。" : "嘘の数字を書く（単位：" + view.question.unit + "）。"}<span id="lieCount">送信 ${view.lieCount} / 3 人</span></p>
      <div class="row">${freeInput
        ? `<input type="text" id="lieInput" placeholder="嘘" ${done ? "disabled" : ""}>`
        : `<input type="number" id="lieInput" placeholder="嘘の数字" ${done ? "disabled" : ""}><span>${view.question.unit}</span>`}
      <button id="lieBtn" ${done ? "disabled" : ""}>${done ? "送信済み" : "嘘を送信"}</button></div>
      <div class="row"><button id="snapToggle" class="snap-toggle ${view.mySnap ? "on" : ""}" ${done ? "disabled" : ""} aria-label="スナップ">賭</button>
      <span class="note">${done ? (view.mySnap ? "スナップして送信した" : "スナップなしで送信した") : view.mySnap ? "スナップ：賭ける（送信で確定）" : "スナップ：押すと賭ける"}</span></div>
      ${done ? `<p class="note">あなたの嘘：${esc(view.myLie)}${unitSuf()}</p>` : ""}${err}${itemRow()}</div>`;
    if (!done) {
      $("#lieBtn").onclick = () => send({ type: "lie", value: $("#lieInput").value, snap: !!view.mySnap });
      $("#snapToggle").onclick = () => send({ type: "snap", on: !view.mySnap });
    }
    bindItem(); bindOpen();
    return;
  }
  if (view.phase === "vote") {
    m.innerHTML = `${letterHTML()}
    <div class="paper" style="--tilt:${tiltFor(view.qIndex)}deg">
      <span class="phase-tag">投票</span>
      <p class="note">スナップ：${view.snapCount ? view.snappers.join("、") + `（${view.snapCount} 点の大きさ）` : "なし（通常点）"}</p>
      <p>本物はどれ？</p>
      ${view.options.map((o, i) => `<button class="opt" data-i="${i}" style="--rot:${(((i * 37) % 5) - 2) * 0.9}deg" ${o.mine ? "disabled" : ""}>${esc(o.text)}${unitSuf()}${o.mine ? "（あなたの嘘）" : ""}</button>`).join("")}
      ${err}${itemRow()}</div>`;
    m.querySelectorAll(".opt").forEach(b => { b.onclick = () => send({ type: "vote", option: Number(b.dataset.i) }); });
    bindItem(); bindOpen();
    return;
  }
  if (view.phase === "reveal") {
    const r = view.reveal;
    const truthCount = r.options.filter(o => o.truth).length;
    const name = (o) => o.author === -1 ? "正解" : o.truth ? `正解（${esc(view.players[o.author].name)} の嘘）` : esc(view.players[o.author].name) + " の嘘";
    const pname = (i) => esc(view.players[i].name);
    const rSuf = view.freeText ? "" : r.unit;
    m.innerHTML = `${revealLetterHTML()}
    <div class="paper" style="--tilt:${tiltFor(view.qIndex)}deg">
      <span class="phase-tag">発表</span>
      <div class="reveal-answer">
        <span class="stamp seikai">正解</span>
        <div class="reveal-ans">${esc(r.answerText)}${rSuf}</div>
        ${truthCount > 1 ? `<div class="hand">正解が${truthCount}つあった</div>` : ""}
        <p class="note">スナップ ${r.snapCount} 人${r.snappers.length ? "（" + r.snappers.join("、") + "）" : ""}${r.snapCount ? ` ― この問題は ${r.snapCount} 点の大きさ` : ""}</p>
      </div>
      <div class="reveal-opts">
      ${r.options.map(o => `<div class="ropt ${o.truth ? "truth" : ""}">
        <div class="ropt-top"><span class="ropt-text">${esc(o.text)}${rSuf}</span><span class="ropt-who">${name(o)}</span></div>
        <div class="ropt-voters">${o.voters.length ? "選んだ人：" + o.voters.map(pname).join("、") : "誰も選ばず"}</div>
      </div>`).join("")}
      </div>
      <div class="reveal-scores">
      ${r.detail.map(d => `<div class="rscore">
        <span class="rname">${pname(d.player)}</span>
        <span class="chip ${d.voteDelta > 0 ? "plus" : d.voteDelta < 0 ? "minus" : "zero"}">${d.correct ? "正解" : "不正解"} ${fmtDelta(d.voteDelta)}</span>
        <span class="chip ${d.lieDelta > 0 ? "plus" : d.lieDelta < 0 ? "minus" : "zero"}">${d.lieIsTruth ? "正解と同じ嘘" : d.liePickers > 0 ? `嘘が${d.liePickers}人に刺さった ${fmtDelta(d.lieDelta)}` : `嘘は不発 ${fmtDelta(d.lieDelta)}`}</span>
        <span class="chip total ${r.deltas[d.player] > 0 ? "plus" : r.deltas[d.player] < 0 ? "minus" : "zero"}">${fmtDelta(r.deltas[d.player])}</span>
      </div>`).join("")}
      </div>
      ${view.isHost ? `<div class="row"><button id="nextBtn">${view.qIndex + 1 >= view.totalQ ? "結果を見る" : "次の問題へ"}</button></div>` : "<p class='note'>ホストが次へ進めるのを待っています…</p>"}${err}</div>`;
    const b = $("#nextBtn"); if (b) b.onclick = () => send({ type: "next" });
    return;
  }
  if (view.phase === "final") {
    const top = view.ranking[0];
    const iWin = top && top.idx === view.you && (view.ranking.length < 2 || view.ranking[1].score < top.score);
    m.innerHTML = `<div class="paper" style="--tilt:0.8deg">
      <span class="phase-tag">試合結果</span>
      <div class="winner">${iWin ? "あなたの勝ち。島から帰れる。" : "勝者：" + esc(top.name)}</div>
      <div style="text-align:center">${iWin ? '<span class="stamp big">帰還</span>' : '<span class="hand">残された者は島にテントを張って、次のボトルを待つ。</span>'}</div>
      <table style="margin-top:14px">${view.ranking.map((p, i) => `<tr><td>${i + 1} 位</td><td>${esc(p.name)}</td><td>${p.score} 点</td></tr>`).join("")}</table>
      ${view.isHost ? `<div class="row"><button id="restartBtn">もう一試合</button></div>` : "<p class='note'>ホストが再戦を始めるのを待っています…</p>"}${err}
      <p class="note">問題出典：Quiz Works（quiz-works.com）／ Wikidata</p></div>`;
    const b = $("#restartBtn"); if (b) b.onclick = () => send({ type: "restart" });
    return;
  }
}

renderEntry();
