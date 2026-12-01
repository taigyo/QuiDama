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

function apiBase() {
  const v = ($("#apiInput") ? $("#apiInput").value.trim() : localStorage.getItem("mb_api") || "").replace(/\/$/, "");
  // 未入力なら同オリジン（フロントとAPIが1つのWorkerで動く統合構成が既定）
  return v || (location.protocol.startsWith("http") ? location.origin : "");
}
// 単位の表示：自由記述オンのときは一切付けない。オフの数値問題だけ付ける
function unitSuf() {
  if (!view || !view.question) return "";
  return (view.question.answerType === "number" && !view.freeText) ? (view.question.unit || "") : "";
}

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
    <div class="row"><label>WorkerのURL：<input type="text" id="apiInput" size="42" value="${esc(localStorage.getItem("mb_api") || (location.protocol.startsWith("http") ? location.origin : ""))}" placeholder="https://quidama.xxx.workers.dev"></label></div>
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
    <p class="note">部屋コードを友達2人に渡す。3人揃えば開始できる。</p>
    <p class="note">問題出典：Quiz Works（quiz-works.com）／ Wikidata</p>
    </div>`;
  $("#createBtn").onclick = async () => {
    const name = $("#nameInput").value.trim(); if (!name) return renderEntry("名前を入れてください");
    myName = name; localStorage.setItem("mb_name", name); localStorage.setItem("mb_api", apiBase());
    try {
      const res = await fetch(apiBase() + "/api/rooms", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ setting: $("#settingSel").value, freeText: $("#freeTextSel").value === "on" }) });
      const data = await res.json();
      connect(data.code);
    } catch (e) { renderEntry("部屋を作れませんでした。WorkerのURLを確認してください。"); }
  };
  $("#joinBtn").onclick = () => {
    const name = $("#nameInput").value.trim(); if (!name) return renderEntry("名前を入れてください");
    const code = $("#codeInput").value.trim().toUpperCase(); if (code.length !== 4) return renderEntry("4文字の部屋コードを入れてください");
    myName = name; localStorage.setItem("mb_name", name); localStorage.setItem("mb_api", apiBase());
    connect(code);
  };
  const rejoinBtn = $("#rejoinBtn");
  if (rejoinBtn) rejoinBtn.onclick = () => {
    const seat = savedSeat(); if (!seat) return;
    if (!myName) return renderEntry("名前を入れてください");
    localStorage.setItem("mb_api", apiBase());
    connect(seat.code);
  };
}

let retryCount = 0;
function savedSeat() { try { return JSON.parse(localStorage.getItem("mb_seat") || "null"); } catch { return null; } }
function connect(code) {
  roomCode = code;
  const base = (localStorage.getItem("mb_api") || "").replace(/\/$/, "") || location.origin;
  const seat = savedSeat();
  const token = seat && seat.code === code ? seat.token : null;
  const sock = new WebSocket(base.replace(/^http/, "ws") + "/api/rooms/" + code + "/ws");
  ws = sock;
  sock.onopen = () => sock.send(JSON.stringify({ type: "join", name: myName, token }));
  sock.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "joined") { localStorage.setItem("mb_seat", JSON.stringify({ code: roomCode, token: msg.token })); }
    if (msg.type === "state") { view = msg.view; lastError = ""; retryCount = 0; render(); }
    if (msg.type === "error") { lastError = msg.message; if (!view) renderEntry(msg.message); else render(); }
  };
  sock.onclose = () => {
    if (ws !== sock) return; // 既に張り直し済み
    if (view && retryCount < 10) {
      retryCount++;
      lastError = "接続が切れました。再接続しています…";
      render();
      setTimeout(() => { if (ws === sock) connect(roomCode); }, 2000);
    } else if (view) {
      lastError = "接続が切れました。再読み込みしてください。";
      render();
    }
  };
}
const send = (obj) => ws && ws.readyState === 1 && ws.send(JSON.stringify(obj));

function renderScores() {
  if (!view) { $("#scores").innerHTML = ""; return; }
  $("#scores").innerHTML = `<div class="log-title">航海日誌 ― 帰れるのは一番点数の高い一人だけ</div>` + view.players.map((p, i) => `
    <div class="log-line ${i === view.you ? "me" : ""}">
      <span>${esc(p.name)}${i === view.you ? "（文字あけ残り " + p.itemsLeft + "）" : ""}</span>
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
    <div class="letter damage-${q.damage}" style="--tilt:${tiltFor(view.qIndex)}deg">
      <div class="letter-inner">
        <div class="qhead">第 ${view.qIndex + 1} 問 / ${view.totalQ}<span class="diff">${q.diff}</span>
        <span class="dmg">損傷：${q.damageLabel}</span>
        <span class="note">隠し ${Math.round(q.rate * 100)}%</span></div>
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
  const left = view.players[view.you] ? view.players[view.you].itemsLeft : 0;
  return `<div class="row"><button class="sub" id="itemBtn" ${left <= 0 ? "disabled" : ""}>文字あけ（残り${left}）${openMode ? "：開けたい ■ をクリック" : ""}</button></div>`;
}
function bindItem() { const b = $("#itemBtn"); if (b) b.onclick = () => { openMode = !openMode; render(); }; }
function tiltFor(i) { return (((i * 37) % 5) - 2) * 0.6; }

function render() {
  renderScores();
  const m = $("#main");
  if (!view) return;
  document.body.classList.toggle("qphase", ["lie", "snap", "vote"].includes(view.phase));
  const err = lastError ? `<div class="err">${esc(lastError)}</div>` : "";
  if (view.phase === "lobby") {
    m.innerHTML = `<div class="paper" style="--tilt:0.5deg">
      <span class="phase-tag">ロビー</span>
      <p>部屋コード</p><div class="roomcode">${roomCode}</div>
      <p>参加者（${view.players.length} / 3）：${view.players.map(p => esc(p.name)).join("、")}</p>
      <p class="note">対戦設定：見える文字量「${esc(view.setting)}」／ 自由記述 ${view.freeText ? "オン" : "オフ"}</p>
      ${view.isHost ? `<div class="row"><button id="startBtn" ${view.players.length !== 3 ? "disabled" : ""}>ボトルを開ける（全8問）</button></div>` : "<p>ホストの開始を待っています…</p>"}${err}</div>`;
    const b = $("#startBtn"); if (b) b.onclick = () => send({ type: "start" });
    return;
  }
  if (view.phase === "lie") {
    const done = view.myLie !== null && view.myLie !== undefined;
    const word = view.question.answerType === "word";
    const freeInput = word || view.freeText;
    m.innerHTML = `${letterHTML({ bottle: true })}
    <div class="paper" style="--tilt:${tiltFor(view.qIndex)}deg">
      <span class="phase-tag">嘘作り</span>
      <p class="note">${word ? "嘘の言葉を1つ書く。" : freeInput ? "嘘を1つ書く。" : "嘘の数字を書く（単位：" + view.question.unit + "）。"}送信 ${view.lieCount} / 3 人</p>
      <div class="row">${freeInput
        ? `<input type="text" id="lieInput" placeholder="嘘" ${done ? "disabled" : ""}>`
        : `<input type="number" id="lieInput" placeholder="嘘の数字" ${done ? "disabled" : ""}><span>${view.question.unit}</span>`}
      <button id="lieBtn" ${done ? "disabled" : ""}>${done ? "送信済み" : "嘘を送信"}</button></div>${err}${itemRow()}</div>`;
    if (!done) $("#lieBtn").onclick = () => send({ type: "lie", value: $("#lieInput").value });
    bindItem(); bindOpen();
    return;
  }
  if (view.phase === "snap") {
    m.innerHTML = `${letterHTML()}
    <div class="paper" style="--tilt:${tiltFor(view.qIndex)}deg">
      <span class="phase-tag">スナップ判定</span>
      <p>賭けるならスナップ。人数 N がこの問題の点の大きさになる。</p>
      <div class="row"><button id="snapBtn" class="${view.mySnap ? "snap-on" : ""}">${view.mySnap ? "スナップ宣言済み（取り消す）" : "スナップする"}</button>
      ${view.mySnap ? '<span class="stamp">賭</span>' : ""}
      <button class="sub" id="passBtn">スナップしない</button></div>
      <p class="note">あなたの嘘：${esc(view.myLie)}${unitSuf()}</p>${err}${itemRow()}</div>`;
    $("#snapBtn").onclick = () => send({ type: "snap", on: !view.mySnap });
    $("#passBtn").onclick = () => send({ type: "snap", on: false });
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
    const name = (o) => o.author === -1 ? "★正解" : o.truth ? `★正解（${esc(view.players[o.author].name)} の嘘）` : esc(view.players[o.author].name) + " の嘘";
    const pname = (i) => esc(view.players[i].name);
    const rSuf = view.freeText ? "" : r.unit;
    m.innerHTML = `${revealLetterHTML()}
    <div class="paper" style="--tilt:${tiltFor(view.qIndex)}deg">
      <span class="phase-tag">発表</span>
      <p class="note">スナップ ${r.snapCount} 人${r.snappers.length ? "（" + r.snappers.join("、") + "）" : ""}</p>
      <p>正解：<b>${esc(r.answerText)}${rSuf}</b>${truthCount > 1 ? ` <span class="hand">正解が${truthCount}つあった</span>` : ""}</p>
      <table><tr><th>選択肢</th><th>正体</th><th>選んだ人</th></tr>
      ${r.options.map(o => `<tr><td>${esc(o.text)}${rSuf}</td><td>${name(o)}</td><td>${o.voters.map(pname).join("、") || "―"}</td></tr>`).join("")}</table>
      <table style="margin-top:10px"><tr><th>プレイヤー</th><th>投票</th><th>嘘</th><th>増減</th></tr>
      ${r.detail.map(d => `<tr><td>${pname(d.player)}</td><td>${d.correct ? "正解" : "不正解"}（${d.voteDelta > 0 ? "+" : ""}${d.voteDelta}）</td><td>騙し ${d.liePickers} 人（${d.lieDelta > 0 ? "+" : ""}${d.lieDelta}）</td><td>${r.deltas[d.player] > 0 ? "+" : ""}${r.deltas[d.player]}</td></tr>`).join("")}</table>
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
