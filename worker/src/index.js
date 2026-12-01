// クイズで騙して脱出だ（旧仮題：むしくいブラフ）オンライン版：Worker エントリ + GameRoom Durable Object
// ルールはローカル試作（../prototype.html 相当）と一致させること。
// 得点・スナップ・虫食い・進行はすべてこのサーバーが権威を持つ。
// スキーマ（bank.json準拠）: {id, cat, diff:easy/normal/hard, fame, text,
//   answerText(単位なし), answerValue, unit, answerType:word/number}
import { QUESTIONS_GZIP_B64 } from "./questions-data.js";

// 問題バンクは gzip+base64 で同梱し、初回利用時に展開する（バンドルサイズ対策）。
// 展開後はモジュール共有の読み取り専用データとして全ルームで使い回す。
let QUESTIONS = [];
let bankPromise = null;
function ensureBank() {
  if (!bankPromise) {
    bankPromise = (async () => {
      const bin = Uint8Array.from(atob(QUESTIONS_GZIP_B64), (c) => c.charCodeAt(0));
      const stream = new Blob([bin]).stream().pipeThrough(new DecompressionStream("gzip"));
      QUESTIONS = JSON.parse(await new Response(stream).text());
      return QUESTIONS;
    })();
  }
  return bankPromise;
}

const CONFIG = {
  questionsPerMatch: { easy: 2, normal: 4, hard: 2 },
  phaseSeconds: { lie: 60, snap: 10, vote: 30 },
  itemsPerMatch: 2,
  hideTiers: [0.5, 0.7, 0.9],
  hideWeights: {
    "おまかせ": [5, 3, 2],
    "よく見える": [7, 3, 0],
    "見えにくい": [0, 5, 5],
  },
  maxPlayers: 3,
  maxNumberPerMatch: 2, // 1試合の数値問題の上限（単語6問以上を保証）
};
const DIFF_LABEL = { easy: "易", normal: "普通", hard: "難" };
const DAMAGES = ["mold", "wet", "fade", "decay"];
const DAMAGE_LABEL = { mold: "カビ", wet: "濡れ", fade: "退色", decay: "劣化" };
function normDiff(d) { return DIFF_LABEL[d] ? d : ({ "易": "easy", "普通": "normal", "難": "hard" }[d] || "normal"); }
function isWord(q) { return q.answerType === "word" || typeof q.answerValue === "string"; }

/* ---------- 表記ゆれの正規化（試作と同一ロジック） ---------- */
function normalizeText(s) {
  let t = String(s ?? "").normalize("NFKC");
  t = t.replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60)); // カタカナ→ひらがな
  t = t.replace(/[\s・･（）()「」『』【】［］\[\]、,，。.!！?？~〜]/g, "");
  return t.toLowerCase();
}
const UNIT_SUFFIXES = ["平方キロメートル", "キロメートル", "センチメートル", "ミリメートル", "メートル", "キログラム", "グラム", "平方メートル", "ヘクタール", "年", "人", "円", "ドル", "ユーロ", "ポンド", "km", "cm", "mm", "kg", "m", "g"];
function normalizeAnswer(input, q) {
  const t = normalizeText(input);
  if (q && !isWord(q)) {
    let stripped = t;
    for (const u of UNIT_SUFFIXES) {
      const nu = normalizeText(u);
      if (nu && stripped.length > nu.length && stripped.endsWith(nu)) { stripped = stripped.slice(0, -nu.length); break; }
    }
    const num = Number(stripped);
    if (stripped !== "" && Number.isFinite(num)) return "n:" + num;
  }
  return "s:" + t;
}
function answerKeys(q) {
  const keys = [normalizeAnswer(q.answerText, q)];
  if (q.reading) {
    for (const r of String(q.reading).split(/[、・/／]/)) {
      const k = normalizeAnswer(r, q);
      if (!keys.includes(k)) keys.push(k);
    }
  }
  return keys;
}
function isTruthText(text, q) { return answerKeys(q).includes(normalizeAnswer(text, q)); }

/* ---------- 共通ユーティリティ（試作と同一ロジック） ---------- */
const rnd = (a, b) => a + Math.random() * (b - a);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
function shuffle(arr) { const a = arr.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
// 嘘プールは回答テキストで重複除去する（同カテゴリ内で1つの答えが多数の問題を占める場合、嘘がその答えに偏るのを防ぐ）
function uniqByAnswer(arr) { const seen = new Set(); const out = []; for (const x of arr) if (!seen.has(x.answerText)) { seen.add(x.answerText); out.push(x); } return out; }
function fmtNum(n) { return Number(n).toLocaleString("ja-JP"); }
function weightedTier(weights) {
  const total = weights.reduce((s, w) => s + w, 0);
  let r = Math.random() * total;
  for (let i = 0; i < weights.length; i++) { r -= weights[i]; if (r <= 0) return CONFIG.hideTiers[i]; }
  return CONFIG.hideTiers[0];
}
const KEEP_CHARS = new Set([..."、。・『』？！（）「」　 "]);
function ensureVisibleRun(hideable, hidden, faint) {
  let run = 0;
  for (const i of hideable) {
    if (!hidden.has(i) && !faint.has(i)) { run++; if (run >= 3) return; } else run = 0;
  }
  if (hideable.length >= 3) {
    const s = Math.floor(Math.random() * (hideable.length - 2));
    for (let k = 0; k < 3; k++) { hidden.delete(hideable[s + k]); faint.delete(hideable[s + k]); }
  }
}
/* 損傷タイプ別：カビ=点々ランダム／濡れ=連続ブロック／退色=半分薄字／劣化=大きな穴＋端欠け */
function makeRedaction(text, rate, damage) {
  const chars = [...text];
  const hideable = [];
  chars.forEach((ch, i) => { if (!KEEP_CHARS.has(ch)) hideable.push(i); });
  const hidden = new Set();
  const faint = new Set();
  const target = Math.round(hideable.length * rate);
  if (damage === "wet") {
    let i = 0;
    while (i < hideable.length && hidden.size < target) {
      const block = Math.min(4 + Math.floor(Math.random() * 5), target - hidden.size);
      for (let k = 0; k < block && i + k < hideable.length; k++) hidden.add(hideable[i + k]);
      i += block + (rate > 0.7 ? 1 : 2 + Math.floor(Math.random() * 3));
    }
  } else if (damage === "decay") {
    const hole = Math.max(3, Math.round(target * 0.5));
    const mid = Math.floor(hideable.length / 2);
    const start = Math.max(0, mid - Math.floor(hole / 2));
    for (let k = 0; k < hole && start + k < hideable.length; k++) hidden.add(hideable[start + k]);
    if (hideable.length > 4) {
      hidden.add(hideable[0]); hidden.add(hideable[hideable.length - 1]);
      if (hideable.length > 8) { hidden.add(hideable[1]); hidden.add(hideable[hideable.length - 2]); }
    }
  } else if (damage === "fade") {
    const nFull = Math.ceil(target / 2);
    let run = 0;
    for (const i of hideable) {
      if (hidden.size >= nFull) break;
      if (run >= 2) { run = 0; continue; }
      if (Math.random() < 0.6) { hidden.add(i); run++; } else run = 0;
    }
    for (const i of shuffle(hideable)) { if (hidden.size >= nFull) break; hidden.add(i); }
    const rest = shuffle(hideable.filter(i => !hidden.has(i)));
    const nFaint = Math.max(0, target - hidden.size);
    rest.slice(0, nFaint).forEach(i => faint.add(i));
  } else {
    if (rate <= 0.5) {
      let run = 0;
      for (const i of hideable) {
        if (run >= 3) { run = 0; continue; }
        if (Math.random() < rate) { hidden.add(i); run++; } else { run = 0; }
      }
    } else {
      const nVisible = Math.max(2, Math.round(hideable.length * (1 - rate)));
      const visible = new Set();
      for (let k = 0; k < nVisible; k++) {
        const lo = Math.floor(hideable.length * k / nVisible);
        const hi = Math.floor(hideable.length * (k + 1) / nVisible);
        if (hi > lo) visible.add(hideable[lo + Math.floor(Math.random() * (hi - lo))]);
      }
      for (const i of hideable) if (!visible.has(i)) hidden.add(i);
    }
  }
  if (damage !== "fade" && hidden.size < target) {
    for (const i of shuffle(hideable.filter(i => !hidden.has(i)))) {
      if (hidden.size >= target) break;
      hidden.add(i);
    }
  }
  if (rate <= 0.5) ensureVisibleRun(hideable, hidden, faint);
  return { chars, hidden: [...hidden], faint: [...faint] };
}
function niceRound(v, unit) {
  if (unit === "年") return Math.round(v);
  const mag = Math.pow(10, Math.max(0, String(Math.floor(Math.abs(v))).length - 2));
  return Math.max(1, Math.round(v / mag) * mag);
}
// 時間切れ・空欄時の自動嘘（試作の Bot 嘘生成と同一方式）。嘘は文字列で持つ。
// 単語問題では同カテゴリの正解プールから引く。
function autoLie(q, taken) {
  if (isWord(q)) {
    const sameCat = shuffle(uniqByAnswer(QUESTIONS.filter(x => x.cat === q.cat && isWord(x) && x.answerText !== q.answerText && !taken.has(x.answerText))));
    if (sameCat.length) return sameCat[0].answerText;
    const anyWord = shuffle(uniqByAnswer(QUESTIONS.filter(x => isWord(x) && x.answerText !== q.answerText && !taken.has(x.answerText))));
    if (anyWord.length) return anyWord[0].answerText;
    return "わからない";
  }
  const ans = q.answerValue;
  for (let t = 0; t < 40; t++) {
    const kind = pick(["close", "close", "mid", "wild"]);
    let v;
    if (q.unit === "年") {
      const off = kind === "close" ? Math.round(rnd(1, 6)) : kind === "mid" ? Math.round(rnd(4, 15)) : Math.round(rnd(10, 35));
      v = ans + (Math.random() < 0.5 ? -off : off);
    } else {
      const f = kind === "close" ? rnd(0.88, 1.12) : kind === "mid" ? rnd(0.65, 1.45) : rnd(0.3, 2.4);
      v = niceRound(ans * f, q.unit);
    }
    if (v !== ans && v > 0 && !taken.has(fmtNum(v))) return fmtNum(v);
  }
  let v = ans + 1;
  while (taken.has(fmtNum(v)) || v === ans) v++;
  return fmtNum(v);
}
// 得点計算（試作の computeDeltas と同一）
// options: [{text, author, truth}]。truth=true の嘘（正解と一致した嘘）を選んだ
// 投票者は正解扱いになり、その嘘の作者には騙し得点は入らず不発ペナルティもない。
function computeDeltas(playerCount, options, votes, snapCount) {
  const N = snapCount;
  const unit = N === 0 ? 1 : N;
  const deltas = Array(playerCount).fill(0);
  const detail = [];
  const isTruth = (o) => !!o && (o.truth !== undefined ? o.truth : o.author === -1);
  for (let p = 0; p < playerCount; p++) {
    const opt = options[votes[p]];
    const correct = isTruth(opt);
    let d = 0;
    if (correct) d += unit; else if (N >= 1) d -= N;
    detail.push({ player: p, correct, voteDelta: d });
    deltas[p] += d;
  }
  for (let p = 0; p < playerCount; p++) {
    const myOpt = options.find(o => o.author === p);
    const myIsTruth = isTruth(myOpt);
    let pickers = 0;
    if (!myIsTruth) {
      for (let v = 0; v < playerCount; v++) if (options[votes[v]] && options[votes[v]].author === p) pickers++;
    }
    let d = 0;
    if (myIsTruth) d = 0;
    else if (pickers > 0) d += unit * pickers;
    else if (N >= 1) d -= N;
    detail[p].liePickers = pickers;
    detail[p].lieDelta = d;
    detail[p].lieIsTruth = myIsTruth;
    deltas[p] += d;
  }
  return { deltas, detail };
}
// 出題：難易度 易2・普通4・難2 を維持しつつ、数値問題は最大2問（単語6問以上）。
// 割当パターンは [易単語, 易数値, 普通単語, 普通数値, 難単語, 難数値]（試作と同一）。
const TYPE_PATTERNS = [
  [2, 0, 3, 1, 1, 1], [1, 1, 4, 0, 1, 1], [2, 0, 4, 0, 0, 2],
  [1, 1, 3, 1, 2, 0], [2, 0, 2, 2, 2, 0], [0, 2, 4, 0, 2, 0],
  [2, 0, 3, 1, 2, 0], [1, 1, 4, 0, 2, 0], [2, 0, 4, 0, 2, 0],
];
function selectQuestions(pool) {
  const diffs = Object.keys(CONFIG.questionsPerMatch);
  const byDT = {};
  for (const d of diffs) {
    const sub = pool.filter(q => normDiff(q.diff) === d);
    byDT[d] = { word: shuffle(sub.filter(isWord)), number: shuffle(sub.filter(q => !isWord(q))) };
  }
  const total = diffs.reduce((s, d) => s + CONFIG.questionsPerMatch[d], 0);
  const maxNum = Math.min(CONFIG.maxNumberPerMatch, total);
  const chosen = [];
  const usable = TYPE_PATTERNS.filter(p =>
    diffs.every((d, i) => byDT[d].word.length >= p[i * 2] && byDT[d].number.length >= p[i * 2 + 1]));
  if (usable.length) {
    const p = pick(usable);
    diffs.forEach((d, i) => {
      chosen.push(...byDT[d].word.splice(0, p[i * 2]));
      chosen.push(...byDT[d].number.splice(0, p[i * 2 + 1]));
    });
  } else {
    let numUsed = 0;
    for (const d of diffs) {
      let need = CONFIG.questionsPerMatch[d];
      const w = byDT[d].word.splice(0, need);
      chosen.push(...w); need -= w.length;
      const nTake = Math.min(need, maxNum - numUsed, byDT[d].number.length);
      chosen.push(...byDT[d].number.splice(0, nTake)); numUsed += nTake; need -= nTake;
      if (need > 0) {
        for (const od of diffs) {
          if (need <= 0) break;
          const extra = byDT[od].word.splice(0, need);
          chosen.push(...extra); need -= extra.length;
        }
      }
    }
  }
  if (chosen.length < total) {
    const rest = shuffle(pool.filter(q => !chosen.includes(q)));
    chosen.push(...rest.slice(0, total - chosen.length));
  }
  let final = shuffle(chosen).slice(0, total);
  let guard = 0;
  while (final.filter(q => !isWord(q)).length > maxNum && guard++ < 20) {
    const numIdx = final.findIndex(q => !isWord(q));
    const rep = pool.find(q => isWord(q) && !final.includes(q));
    if (numIdx < 0 || !rep) break;
    final[numIdx] = rep;
  }
  return final;
}

/* ---------- Worker エントリ ---------- */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function newRoomCode() {
  let s = "";
  for (let i = 0; i < 4; i++) s += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  return s;
}
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS", "Access-Control-Allow-Headers": "Content-Type" };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });

    // 部屋作成: POST /api/rooms {setting, freeText} -> {code}
    if (url.pathname === "/api/rooms" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const setting = CONFIG.hideWeights[body.setting] ? body.setting : "おまかせ";
      const freeText = body.freeText !== false; // 自由記述：既定オン
      const code = newRoomCode();
      const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
      await stub.fetch("https://do/create", { method: "POST", body: JSON.stringify({ setting, freeText }) });
      return Response.json({ code }, { headers: CORS });
    }

    // 部屋への接続・状態取得: /api/rooms/:code[/ws]
    const m = url.pathname.match(/^\/api\/rooms\/([A-Z0-9]{4})(\/ws)?$/);
    if (m) {
      const stub = env.ROOMS.get(env.ROOMS.idFromName(m[1]));
      return stub.fetch(request);
    }
    // API以外は静的アセット（フロント）として配信する
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("not found", { status: 404, headers: CORS });
  },
};

/* ---------- Durable Object: 1部屋 = 1インスタンス ---------- */
export class GameRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.game = null;
    state.blockConcurrencyWhile(async () => {
      this.game = (await state.storage.get("game")) || null;
    });
  }
  async save() { await this.state.storage.put("game", this.game); }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/create") {
      const body = await request.json().catch(() => ({}));
      if (!this.game) {
        this.game = {
          phase: "lobby", setting: body.setting || "おまかせ",
          freeText: body.freeText !== false, // 自由記述：既定オン
          players: [], // {name, score, itemsLeft}
          questions: [], qIndex: 0, cur: null, lastDeltas: null,
        };
        await this.save();
      }
      return Response.json({ ok: true });
    }
    if (url.pathname.endsWith("/ws")) {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
      if (!this.game) { // 作成APIを経由せず直接コードで入ってきた場合も部屋を用意する
        this.game = { phase: "lobby", setting: "おまかせ", freeText: true, players: [], questions: [], qIndex: 0, cur: null, lastDeltas: null };
        await this.save();
      }
      const pair = new WebSocketPair();
      this.state.acceptWebSocket(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    // 状態スナップショット（参加可否の確認用）
    return Response.json({
      phase: this.game ? this.game.phase : "none",
      players: this.game ? this.game.players.length : 0,
    }, { headers: CORS });
  }

  /* ----- 接続管理 ----- */
  attachment(ws) { try { return ws.deserializeAttachment() || {}; } catch { return {}; } }
  sendTo(ws, obj) { try { ws.send(JSON.stringify(obj)); } catch { /* 切断済み */ } }
  broadcast() {
    for (const ws of this.state.getWebSockets()) {
      const att = this.attachment(ws);
      if (att.idx !== undefined) this.sendTo(ws, { type: "state", view: this.viewFor(att.idx) });
    }
  }
  async afterChange() { await this.save(); this.broadcast(); }

  async webSocketMessage(ws, message) {
    await ensureBank();
    let msg;
    try { msg = JSON.parse(message); } catch { return; }
    const g = this.game;
    if (!g) return;
    const att = this.attachment(ws);

    if (msg.type === "join") {
      if (att.idx !== undefined) { this.sendTo(ws, { type: "state", view: this.viewFor(att.idx) }); return; }
      // 再接続：参加時に発行したトークンが一致すれば、満員・試合中でも元の席に戻す。
      // 名前だけでの復帰は認めない（なりすまし防止）。トークンは view には含めず本人のみに渡す。
      if (msg.token) {
        const idx = g.players.findIndex(p => p.token && p.token === String(msg.token));
        if (idx >= 0) {
          ws.serializeAttachment({ idx });
          this.sendTo(ws, { type: "state", view: this.viewFor(idx) });
          this.broadcast();
          return;
        }
      }
      if (g.players.length >= CONFIG.maxPlayers) { this.sendTo(ws, { type: "error", message: "満員です（3人専用）" }); return; }
      const name = String(msg.name || "名無し").slice(0, 12);
      const token = Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, "0")).join("");
      g.players.push({ name, score: 0, itemsLeft: CONFIG.itemsPerMatch, token });
      const idx = g.players.length - 1;
      ws.serializeAttachment({ idx });
      this.sendTo(ws, { type: "joined", token });
      await this.afterChange();
      return;
    }
    const idx = att.idx;
    if (idx === undefined) { this.sendTo(ws, { type: "error", message: "先に参加してください" }); return; }
    const isHost = idx === 0;
    const cur = g.cur;

    switch (msg.type) {
      case "start": {
        if (!isHost || g.phase !== "lobby" || g.players.length !== CONFIG.maxPlayers) return;
        this.startMatch();
        break;
      }
      case "restart": {
        if (!isHost || g.phase !== "final") return;
        this.startMatch();
        break;
      }
      case "lie": {
        if (g.phase !== "lie" || !cur || cur.lies[idx] !== undefined) return;
        let lieText;
        if (isWord(cur.q) || g.freeText) {
          // 自由記述（単語問題は常時、数値問題は自由記述オン時）：単位なしの文字列
          lieText = String(msg.value ?? "").trim();
          if (!lieText) { this.sendTo(ws, { type: "error", message: "嘘を書いてください" }); return; }
        } else {
          const v = Number(msg.value);
          if (!Number.isFinite(v) || v <= 0) { this.sendTo(ws, { type: "error", message: "正の数字を入力してください" }); return; }
          lieText = fmtNum(v);
        }
        // 正解と一致する嘘は送信できる（正解選択肢として扱われる）。
        // 一致しないのに他の人の嘘と同内容（表記ゆれ含む）の場合だけ弾く。
        if (!isTruthText(lieText, cur.q)) {
          const key = normalizeAnswer(lieText, cur.q);
          if (Object.values(cur.lies).some(t => normalizeAnswer(t, cur.q) === key)) {
            this.sendTo(ws, { type: "error", message: "他の人の嘘と同内容です" });
            return;
          }
        }
        cur.lies[idx] = lieText;
        if (Object.keys(cur.lies).length >= CONFIG.maxPlayers) { await this.finishLiePhase(); return; }
        break;
      }
      case "snap": {
        if (g.phase !== "snap" || !cur) return;
        cur.snapDecided[idx] = true;
        if (msg.on) cur.snaps.push(idx); else cur.snaps = cur.snaps.filter(p => p !== idx);
        if (Object.keys(cur.snapDecided).length >= CONFIG.maxPlayers) { await this.finishSnapPhase(); return; }
        break;
      }
      case "vote": {
        if (g.phase !== "vote" || !cur || cur.votes[idx] !== undefined) return;
        const opt = cur.options[msg.option];
        if (!opt || opt.author === idx) { this.sendTo(ws, { type: "error", message: "その選択肢には投票できません" }); return; }
        cur.votes[idx] = msg.option;
        if (Object.keys(cur.votes).length >= CONFIG.maxPlayers) { await this.finishVotePhase(); return; }
        break;
      }
      case "openChar": {
        if (!cur || !["lie", "snap", "vote"].includes(g.phase)) return;
        const player = g.players[idx];
        const pos = Number(msg.pos);
        if (player.itemsLeft > 0 && cur.hidden.includes(pos) && !cur.opened[idx].includes(pos)) {
          cur.opened[idx].push(pos);
          player.itemsLeft--;
        }
        break;
      }
      case "next": {
        if (!isHost || g.phase !== "reveal") return;
        await this.nextQuestion();
        return;
      }
      default: return;
    }
    await this.afterChange();
  }

  async webSocketClose(ws) {
    // 切断しても席とスコアは保持する。再接続はトークン付き join で元の席に戻れる。
    // 本人が戻らない間は alarm のタイムアウトでフェーズが進み、試合は継続する。
    this.broadcast();
  }

  /* ----- フェーズ進行（alarm = タイムアウト処理） ----- */
  async setPhaseTimer() {
    const sec = CONFIG.phaseSeconds[this.game.phase];
    if (sec) await this.state.storage.setAlarm(Date.now() + sec * 1000);
    else await this.state.storage.deleteAlarm();
  }
  async alarm() {
    const g = this.game;
    if (!g) return;
    await ensureBank();
    if (g.phase === "lie") await this.finishLiePhase();
    else if (g.phase === "snap") await this.finishSnapPhase();
    else if (g.phase === "vote") await this.finishVotePhase();
  }

  startMatch() {
    const g = this.game;
    for (const p of g.players) { p.score = 0; p.itemsLeft = CONFIG.itemsPerMatch; }
    g.questions = selectQuestions(QUESTIONS);
    g.qIndex = 0;
    this.startQuestion();
  }
  startQuestion() {
    const g = this.game;
    const q = g.questions[g.qIndex];
    const rate = weightedTier(CONFIG.hideWeights[g.setting]);
    const damage = pick(DAMAGES);
    const red = makeRedaction(q.text, rate, damage);
    g.cur = {
      q, rate, damage, chars: red.chars, hidden: red.hidden, faint: red.faint,
      opened: g.players.map(() => []),
      lies: {}, snaps: [], snapDecided: {}, votes: {}, options: null, result: null,
    };
    g.phase = "lie";
    g.lastDeltas = null;
    this.setPhaseTimer();
  }
  async finishLiePhase() {
    const g = this.game, cur = g.cur;
    if (!cur || g.phase !== "lie") return;
    const taken = new Set([cur.q.answerText, ...Object.values(cur.lies)]);
    for (let p = 0; p < CONFIG.maxPlayers; p++) {
      if (cur.lies[p] === undefined) { cur.lies[p] = autoLie(cur.q, taken); taken.add(cur.lies[p]); }
    }
    g.phase = "snap";
    await this.setPhaseTimer();
    await this.afterChange();
  }
  async finishSnapPhase() {
    const g = this.game, cur = g.cur;
    if (!cur || g.phase !== "snap") return;
    const opts = [{ text: cur.q.answerText, author: -1, truth: true }];
    for (let p = 0; p < CONFIG.maxPlayers; p++) opts.push({ text: cur.lies[p], author: p, truth: isTruthText(cur.lies[p], cur.q) });
    cur.options = shuffle(opts);
    g.phase = "vote";
    await this.setPhaseTimer();
    await this.afterChange();
  }
  async finishVotePhase() {
    const g = this.game, cur = g.cur;
    if (!cur || g.phase !== "vote") return;
    for (let p = 0; p < CONFIG.maxPlayers; p++) {
      if (cur.votes[p] === undefined) {
        const cand = cur.options.map((o, i) => i).filter(i => cur.options[i].author !== p);
        cur.votes[p] = pick(cand);
      }
    }
    const { deltas, detail } = computeDeltas(CONFIG.maxPlayers, cur.options, cur.votes, cur.snaps.length);
    cur.result = { deltas, detail };
    g.lastDeltas = deltas;
    for (let p = 0; p < CONFIG.maxPlayers; p++) g.players[p].score += deltas[p];
    g.phase = "reveal";
    await this.setPhaseTimer();
    await this.afterChange();
  }
  async nextQuestion() {
    const g = this.game;
    g.qIndex++;
    if (g.qIndex >= g.questions.length) {
      g.phase = "final";
      await this.setPhaseTimer();
      await this.afterChange();
    } else {
      this.startQuestion();
      await this.afterChange();
    }
  }

  /* ----- プレイヤー別ビュー（文字あけは自分だけ見える） ----- */
  viewFor(idx) {
    const g = this.game;
    const view = {
      phase: g.phase, setting: g.setting, freeText: g.freeText !== false, you: idx, isHost: idx === 0,
      qIndex: g.qIndex, totalQ: g.questions.length || 8,
      players: g.players.map((p, i) => ({ name: p.name, score: p.score, itemsLeft: p.itemsLeft, isHost: i === 0 })),
      lastDeltas: g.lastDeltas,
    };
    const cur = g.cur;
    if (!cur) return view;
    if (["lie", "snap", "vote"].includes(g.phase)) {
      const opened = new Set(cur.opened[idx] || []);
      const faintSet = new Set(cur.faint || []);
      view.question = {
        diff: DIFF_LABEL[normDiff(cur.q.diff)], rate: cur.rate, unit: cur.q.unit,
        answerType: isWord(cur.q) ? "word" : "number",
        damage: cur.damage, damageLabel: DAMAGE_LABEL[cur.damage],
        text: cur.chars.map((ch, i) => (cur.hidden.includes(i) && !opened.has(i)) ? "■" : ch).join(""),
        hiddenPos: cur.hidden.filter(i => !opened.has(i)),
        faintPos: [...faintSet].filter(i => !opened.has(i)),
      };
      view.myLie = cur.lies[idx] ?? null;
      view.lieCount = Object.keys(cur.lies).length;
      if (g.phase === "snap" || g.phase === "vote") {
        view.mySnap = cur.snaps.includes(idx);
        view.snapCount = cur.snaps.length;
        view.snappers = cur.snaps.map(p => g.players[p].name);
      }
      if (g.phase === "vote") {
        view.options = cur.options.map(o => ({ text: o.text, mine: o.author === idx }));
        view.myVote = cur.votes[idx] ?? null;
      }
    }
    if (g.phase === "reveal" && cur.result) {
      view.reveal = {
        text: cur.q.text, answerText: cur.q.answerText, unit: cur.q.unit,
        snapCount: cur.snaps.length,
        snappers: cur.snaps.map(p => g.players[p].name),
        options: cur.options.map(o => ({
          text: o.text, author: o.author, truth: !!o.truth,
          voters: [0, 1, 2].filter(p => cur.options[cur.votes[p]] === o),
        })),
        votes: cur.votes, deltas: cur.result.deltas, detail: cur.result.detail,
      };
    }
    if (g.phase === "final") {
      view.ranking = g.players.map((p, i) => ({ name: p.name, score: p.score, idx: i })).sort((a, b) => b.score - a.score);
    }
    return view;
  }
}
