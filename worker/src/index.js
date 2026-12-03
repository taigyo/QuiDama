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
  phaseSeconds: { lie: 60, vote: 30 }, // スナップは嘘フェーズに統合（独立フェーズ廃止）
  hideTiers: [0.5, 0.7, 0.9],
  hideWeights: {
    "おまかせ": [5, 3, 2],
    "よく見える": [7, 3, 0],
    "見えにくい": [0, 5, 5],
  },
  maxPlayers: 3,
  // 対戦設定（ロビーでホストが変更可）
  totalQChoices: [4, 8, 12],
  defaultTotalQ: 8,
  mixes: { // 難易度配分（易・普通・難の比率）
    "やさしい": { easy: 0.50, normal: 0.35, hard: 0.15 },
    "ふつう": { easy: 0.25, normal: 0.50, hard: 0.25 },
    "難しい": { easy: 0.15, normal: 0.35, hard: 0.50 },
  },
  defaultMix: "やさしい",
  itemChoices: [0, 1, 2, 3, 5], // 文字あけ（1問あたり）
  defaultItemPerQuestion: 3,
};
// 問題数と難易度配分から各難易度の問数を出す（最大剰余法）
function mixCounts(totalQ, mix) {
  const m = CONFIG.mixes[mix] || CONFIG.mixes[CONFIG.defaultMix];
  return largestRemainder(totalQ, [m.easy, m.normal, m.hard]);
}
function largestRemainder(total, weights) {
  const sum = weights.reduce((s, w) => s + w, 0);
  const raw = weights.map(w => total * w / sum);
  const base = raw.map(Math.floor);
  let rem = total - base.reduce((s, v) => s + v, 0);
  const order = raw.map((r, i) => [r - Math.floor(r), i]).sort((a, b) => b[0] - a[0]);
  for (let k = 0; k < order.length && rem > 0; k++, rem--) base[order[k][1]]++;
  return base;
}
// 数値問題の上限：4問→1、8問→1、12問→2（基本は単語問題で構成する）
function maxNumberFor(totalQ) { return totalQ >= 12 ? 2 : 1; }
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
/* ---------- 答えの「単位・前置き」のブレ対策（改修第7弾、試作と同一ロジック） ----------
   問題文が「何＋単位」で聞いているのに正解だけ単位込み（36センチメートル）、
   問題文が「Xの何」で聞いているのに正解が「Xの〜」（文明の黄昏時）だと、
   嘘と形式が揃わず見た目でバレたり、実質同じ嘘が不一致になったりする。
   表示は displayAnswer で整形し、照合は coreKey（単位・前置きを落とした形）でも
   同一視する。どちらも機械的に安全な場合だけ適用し、元のデータは保持する。 */
function askedUnit(q) {
  if (!q || !q.text) return "";
  for (const u of UNIT_SUFFIXES) if (q.text.includes("何" + u)) return u;
  return "";
}
function questionPrefix(q) {
  if (!q || !q.text) return "";
  const m = q.text.match(/([^\s、。・『』「」]{1,16})の何[」』]?(?=[とで？?]|でしょう)/);
  return m ? m[1] + "の" : "";
}
function displayAnswer(q) {
  let a = String(q.answerText ?? "");
  const u = askedUnit(q) || (q.unit && a.endsWith(q.unit) ? q.unit : "");
  if (u && a.length > u.length && a.endsWith(u)) a = a.slice(0, -u.length);
  const p = questionPrefix(q);
  if (p && a.length > p.length && a.startsWith(p)) a = a.slice(p.length);
  return a;
}
function coreKey(text, q) {
  let t = normalizeText(text);
  if (!q) return t;
  const units = new Set();
  const au = askedUnit(q); if (au) units.add(au);
  if (q.unit) units.add(q.unit);
  for (const u of units) {
    const nu = normalizeText(u);
    if (nu && t.length > nu.length && t.endsWith(nu)) { t = t.slice(0, -nu.length); break; }
  }
  const p = questionPrefix(q);
  if (p) {
    const np = normalizeText(p);
    if (np && t.length > np.length && t.startsWith(np)) t = t.slice(np.length);
  }
  return t;
}
function coreAnswerKey(text, q) {
  const core = coreKey(text, q);
  if (!core) return null;
  if (q && !isWord(q)) {
    const num = Number(core);
    if (Number.isFinite(num)) return "n:" + num;
  }
  return "s:" + core;
}
function answerKeys(q) {
  const keys = [];
  const add = (k) => { if (k && !keys.includes(k)) keys.push(k); };
  const variants = [q.answerText];
  if (q.reading) variants.push(...String(q.reading).split(/[、・/／]/));
  for (const v of variants) { add(normalizeAnswer(v, q)); add(coreAnswerKey(v, q)); }
  return keys;
}
function isTruthText(text, q) {
  const keys = answerKeys(q);
  return keys.includes(normalizeAnswer(text, q)) || keys.includes(coreAnswerKey(text, q));
}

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
function setSnap(cur, idx, on) {
  const i = cur.snaps.indexOf(idx);
  if (on && i < 0) cur.snaps.push(idx);
  if (!on && i >= 0) cur.snaps.splice(i, 1);
}
// 得点計算（試作の computeDeltas と同一）
// ステーク（その問題の点の大きさ）＝ スナップ人数＋1。スナップ0人なら大きさ1で
// マイナスなし。スナップが1人以上いれば、不正解・嘘不発にも −ステークが付く。
// options: [{text, author, truth}]。truth=true の嘘（正解と一致した嘘）を選んだ
// 投票者は正解扱いになり、その嘘の作者には騙し得点は入らず不発ペナルティもない。
function computeDeltas(playerCount, options, votes, snapCount) {
  const N = snapCount;
  const unit = N + 1;
  const deltas = Array(playerCount).fill(0);
  const detail = [];
  const isTruth = (o) => !!o && (o.truth !== undefined ? o.truth : o.author === -1);
  for (let p = 0; p < playerCount; p++) {
    const opt = options[votes[p]];
    const correct = isTruth(opt);
    let d = 0;
    if (correct) d += unit; else if (N >= 1) d -= unit;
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
    else if (N >= 1) d -= unit;
    detail[p].liePickers = pickers;
    detail[p].lieDelta = d;
    detail[p].lieIsTruth = myIsTruth;
    deltas[p] += d;
  }
  return { deltas, detail };
}
/* ---------- 出題バランス（2026-12-02 改修第4弾） ----------
   競技クイズの中心は歴史・地理・文学・言葉・科学・社会・芸能・スポーツ等の
   大ジャンルで、「映画監督は誰」のような細分化された人物当ては端役。
   そのため出題は次の優先順で選ぶ：
   1. Quiz Works 出典（競技クイズ文体そのもの。日本語ジャンル名カテゴリ）
   2. Wikidata の中心カテゴリ（首都・国・通貨・山・川・ゲーム発売年 等）
   3. マイナーカテゴリ（director / developer / author_manga / inventor / film）は
      50%の確率で1試合に1問だけ（事前抽選で1問だけ差し込む） */
const MINOR_CATS = new Set(["director", "developer", "author_manga", "inventor", "film"]);
function isQW(q) { return typeof q.id === "string" && q.id.startsWith("qw"); }
function isMinorCat(q) { return MINOR_CATS.has(q.cat); }
function priorityOrdered(list) {
  return [
    ...shuffle(list.filter(isQW)),
    ...shuffle(list.filter(q => !isQW(q) && !isMinorCat(q))),
    ...shuffle(list.filter(isMinorCat)),
  ];
}
// 出題：難易度配分（mix）と問題数に従い、数値問題は上限まで。
// カテゴリ分散：同一カテゴリは1試合に最大2問まで。未使用カテゴリ→1回使用→
// それでも足りない場合のみ上限緩和、の順で貪欲に選ぶ（試作と同一ロジック）。
// gate.minorLeft が尽きたマイナーカテゴリは通常の抽選から外し、
// 最後の手段（小プールで枠が埋まらない時）でのみ使う。
function takeWithCatCap(bucket, n, catCount, used, gate) {
  const out = [];
  const tryTake = (q, ignoreGate) => {
    if (out.length >= n || used.has(q)) return;
    if (!ignoreGate && gate && isMinorCat(q) && gate.minorLeft <= 0) return;
    used.add(q); catCount[q.cat] = (catCount[q.cat] || 0) + 1;
    if (gate && isMinorCat(q)) gate.minorLeft--;
    out.push(q);
  };
  for (const cap of [1, 2, Infinity]) {
    for (const q of bucket) {
      if (out.length >= n) break;
      if ((catCount[q.cat] || 0) < cap) tryTake(q, false);
    }
    if (out.length >= n) break;
  }
  if (out.length < n) {
    for (const q of bucket) { if (out.length >= n) break; tryTake(q, true); }
  }
  return out;
}
function selectQuestions(pool, totalQ = CONFIG.defaultTotalQ, mix = CONFIG.defaultMix) {
  const diffs = ["easy", "normal", "hard"];
  const counts = mixCounts(totalQ, mix);
  const perDiff = { easy: counts[0], normal: counts[1], hard: counts[2] };
  const byDT = {};
  for (const d of diffs) {
    const sub = pool.filter(q => normDiff(q.diff) === d);
    byDT[d] = { word: priorityOrdered(sub.filter(isWord)), number: priorityOrdered(sub.filter(q => !isWord(q))) };
  }
  const maxNum = maxNumberFor(totalQ);
  // 数値の総数：上限いっぱいが基本、たまに減らす（従来パターンの分布に寄せる）
  let targetNum = maxNum;
  if (Math.random() < 0.25) targetNum -= 1;
  if (Math.random() < 0.10) targetNum -= 1;
  targetNum = Math.max(0, Math.min(targetNum, totalQ));
  // 数値配分は在庫連動：単語が不足する難易度には数値を必須配分し、残りを比例配分
  const minNums = diffs.map(d => Math.max(0, perDiff[d] - Math.min(byDT[d].word.length, perDiff[d])));
  const extraArr = largestRemainder(Math.max(0, targetNum - minNums.reduce((s, v) => s + v, 0)), diffs.map(d => perDiff[d]));
  const numAlloc = {};
  diffs.forEach((d, i) => { numAlloc[d] = Math.min(minNums[i] + extraArr[i], byDT[d].number.length, perDiff[d]); });
  const catCount = {};
  const used = new Set();
  const chosen = [];
  const gate = { minorLeft: 0 }; // マイナーは事前抽選の1問だけ。通常抽選には混ぜない
  // マイナーカテゴリの事前抽選：50%の確率で単語問題を1問だけ差し込む
  const preByDiff = { easy: 0, normal: 0, hard: 0 };
  if (Math.random() < 0.5) {
    for (const q of shuffle(pool.filter(x => isWord(x) && isMinorCat(x)))) {
      const d = normDiff(q.diff);
      if (perDiff[d] - preByDiff[d] > 0) {
        chosen.push(q); used.add(q); catCount[q.cat] = 1; preByDiff[d]++;
        break;
      }
    }
  }
  for (const d of diffs) {
    const need = perDiff[d] - preByDiff[d];
    const nums = takeWithCatCap(byDT[d].number, Math.min(numAlloc[d], need), catCount, used, gate);
    const words = takeWithCatCap(byDT[d].word, need - nums.length, catCount, used, gate);
    let got = nums.length + words.length;
    chosen.push(...nums, ...words);
    if (got < need) { // 自分の難易度で足りなければ他難易度の単語→数値の順で借りる
      for (const od of diffs) {
        if (got >= need) break;
        const extra = takeWithCatCap(byDT[od].word, need - got, catCount, used, gate);
        chosen.push(...extra); got += extra.length;
      }
      for (const od of diffs) {
        if (got >= need) break;
        const extra = takeWithCatCap(byDT[od].number, need - got, catCount, used, gate);
        chosen.push(...extra); got += extra.length;
      }
    }
  }
  if (chosen.length < totalQ) { // 最終不足分は残りから（クォータより完走を優先）
    chosen.push(...takeWithCatCap(shuffle(pool.slice()), totalQ - chosen.length, catCount, used, gate));
  }
  let final = shuffle(chosen).slice(0, totalQ);
  // 安全策：数値が上限を超えたら、未選出の単語と入れ替える
  let guard = 0;
  while (final.filter(q => !isWord(q)).length > maxNum && guard++ < 20) {
    const numIdx = final.findIndex(q => !isWord(q));
    const rep = pool.find(q => isWord(q) && !used.has(q));
    if (numIdx < 0 || !rep) break;
    used.add(rep); final[numIdx] = rep;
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
// 対戦設定の検証：不正な値は現行値（fallback）に倒す
function sanitizeSettings(src, cur) {
  const s = { ...cur };
  if (CONFIG.hideWeights[src.setting]) s.setting = src.setting;
  if (typeof src.freeText === "boolean") s.freeText = src.freeText;
  if (CONFIG.totalQChoices.includes(Number(src.totalQ))) s.totalQ = Number(src.totalQ);
  if (CONFIG.mixes[src.mix]) s.mix = src.mix;
  if (CONFIG.itemChoices.includes(Number(src.itemPerQuestion))) s.itemPerQuestion = Number(src.itemPerQuestion);
  return s;
}
function defaultSettings() {
  return { setting: "よく見える", freeText: true, totalQ: CONFIG.defaultTotalQ, mix: CONFIG.defaultMix, itemPerQuestion: CONFIG.defaultItemPerQuestion };
}
function newGame(body = {}) {
  const st = sanitizeSettings(body, defaultSettings());
  return {
    phase: "lobby", ...st,
    players: [], // {name, score, token}
    questions: [], qIndex: 0, cur: null, lastDeltas: null, phaseEndsAt: null,
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });

    // 部屋作成: POST /api/rooms {setting, freeText, totalQ, mix, itemPerQuestion} -> {code}
    // 対戦設定はここでは初期値。確定はロビーでホストが settings で変更する。
    if (url.pathname === "/api/rooms" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const init = sanitizeSettings(body, {});
      const code = newRoomCode();
      const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
      await stub.fetch("https://do/create", { method: "POST", body: JSON.stringify(init) });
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
        this.game = newGame(body);
        await this.save();
      }
      return Response.json({ ok: true });
    }
    if (url.pathname.endsWith("/ws")) {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
      if (!this.game) { // 作成APIを経由せず直接コードで入ってきた場合も部屋を用意する
        this.game = newGame();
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
      if (g.players.length >= CONFIG.maxPlayers) { this.sendTo(ws, { type: "error", message: "満員（3人専用）" }); return; }
      const name = String(msg.name || "名無し").slice(0, 12);
      const token = Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, "0")).join("");
      g.players.push({ name, score: 0, token });
      const idx = g.players.length - 1;
      ws.serializeAttachment({ idx });
      this.sendTo(ws, { type: "joined", token });
      await this.afterChange();
      return;
    }
    const idx = att.idx;
    if (idx === undefined) { this.sendTo(ws, { type: "error", message: "未参加" }); return; }
    const isHost = idx === 0;
    const cur = g.cur;

    switch (msg.type) {
      case "settings": {
        // 対戦設定はロビー中にホストだけが変更できる
        if (!isHost || g.phase !== "lobby") return;
        Object.assign(g, sanitizeSettings(msg, g));
        break;
      }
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
          if (!lieText) { this.sendTo(ws, { type: "error", message: "選択肢が未入力" }); return; }
        } else {
          const v = Number(msg.value);
          if (!Number.isFinite(v) || v <= 0) { this.sendTo(ws, { type: "error", message: "正の数字で" }); return; }
          lieText = fmtNum(v);
        }
        // 正解と一致する嘘は送信できる（正解選択肢として扱われる）。
        // 一致しないのに他の人の嘘と同内容（表記ゆれ含む）の場合だけ弾く。
        if (!isTruthText(lieText, cur.q)) {
          const key = normalizeAnswer(lieText, cur.q);
          if (Object.values(cur.lies).some(t => normalizeAnswer(t, cur.q) === key)) {
            this.sendTo(ws, { type: "error", message: "他の人の選択肢と同内容" });
            return;
          }
        }
        cur.lies[idx] = lieText;
        // スナップは嘘と一緒に確定できる（lie の snap フィールド）
        if (typeof msg.snap === "boolean") setSnap(cur, idx, msg.snap);
        if (Object.keys(cur.lies).length >= CONFIG.maxPlayers) { await this.finishLiePhase(); return; }
        break;
      }
      case "snap": {
        // 嘘フェーズ中のスナップ切り替え（自分の嘘を送信する前だけ変更可）
        if (g.phase !== "lie" || !cur || cur.lies[idx] !== undefined) return;
        setSnap(cur, idx, !!msg.on);
        break;
      }
      case "vote": {
        if (g.phase !== "vote" || !cur || cur.votes[idx] !== undefined) return;
        const opt = cur.options[msg.option];
        if (!opt || opt.author === idx) { this.sendTo(ws, { type: "error", message: "その選択肢は選べない" }); return; }
        cur.votes[idx] = msg.option;
        if (Object.keys(cur.votes).length >= CONFIG.maxPlayers) { await this.finishVotePhase(); return; }
        break;
      }
      case "openChar": {
        // 文字あけは1問につき設定回数まで（問題ごとにリセット）
        if (!cur || !["lie", "vote"].includes(g.phase)) return;
        const pos = Number(msg.pos);
        if (cur.opened[idx].length < g.itemPerQuestion && cur.hidden.includes(pos) && !cur.opened[idx].includes(pos)) {
          cur.opened[idx].push(pos);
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
    if (sec) {
      const at = Date.now() + sec * 1000;
      this.game.phaseEndsAt = at; // クライアントの残り時間表示用
      await this.state.storage.setAlarm(at);
    } else {
      this.game.phaseEndsAt = null;
      await this.state.storage.deleteAlarm();
    }
  }
  async alarm() {
    const g = this.game;
    if (!g) return;
    await ensureBank();
    if (g.phase === "lie") await this.finishLiePhase();
    else if (g.phase === "vote") await this.finishVotePhase();
  }

  startMatch() {
    const g = this.game;
    for (const p of g.players) { p.score = 0; }
    g.questions = selectQuestions(QUESTIONS, g.totalQ, g.mix);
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
      lies: {}, snaps: [], votes: {}, options: null, result: null,
    };
    g.phase = "lie";
    g.lastDeltas = null;
    this.setPhaseTimer();
  }
  async finishLiePhase() {
    const g = this.game, cur = g.cur;
    if (!cur || g.phase !== "lie") return;
    const taken = new Set([cur.q.answerText, ...Object.values(cur.lies)]);
    let autoFilled = 0;
    for (let p = 0; p < CONFIG.maxPlayers; p++) {
      if (cur.lies[p] === undefined) {
        cur.lies[p] = autoLie(cur.q, taken); taken.add(cur.lies[p]);
        setSnap(cur, p, false); // 時間切れの自動嘘はスナップなし扱い
        autoFilled++;
      }
    }
    cur.lieTimedOut = autoFilled > 0; // クライアントのタイムオーバー演出用
    // スナップフェーズは廃止：嘘が揃ったらそのまま選択肢を確定して投票へ
    const opts = [{ text: displayAnswer(cur.q), author: -1, truth: true }];
    for (let p = 0; p < CONFIG.maxPlayers; p++) opts.push({ text: cur.lies[p], author: p, truth: isTruthText(cur.lies[p], cur.q) });
    cur.options = shuffle(opts);
    g.phase = "vote";
    await this.setPhaseTimer();
    await this.afterChange();
  }
  async finishVotePhase() {
    const g = this.game, cur = g.cur;
    if (!cur || g.phase !== "vote") return;
    let autoVotes = 0;
    for (let p = 0; p < CONFIG.maxPlayers; p++) {
      if (cur.votes[p] === undefined) {
        const cand = cur.options.map((o, i) => i).filter(i => cur.options[i].author !== p);
        cur.votes[p] = pick(cand);
        autoVotes++;
      }
    }
    cur.voteTimedOut = autoVotes > 0; // クライアントのタイムオーバー演出用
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
      qIndex: g.qIndex, totalQ: g.questions.length || g.totalQ || CONFIG.defaultTotalQ,
      mix: g.mix || CONFIG.defaultMix, itemPerQuestion: g.itemPerQuestion ?? CONFIG.defaultItemPerQuestion,
      phaseEndsAt: g.phaseEndsAt ?? null,
      players: g.players.map((p, i) => ({ name: p.name, score: p.score, isHost: i === 0 })),
      lastDeltas: g.lastDeltas,
    };
    const cur = g.cur;
    if (!cur) { view.itemsLeft = view.itemPerQuestion; return view; }
    // 文字あけの残り（この問題で自分が使える回数）
    view.itemsLeft = Math.max(0, view.itemPerQuestion - (cur.opened[idx] ? cur.opened[idx].length : 0));
    if (["lie", "vote"].includes(g.phase)) {
      const opened = new Set(cur.opened[idx] || []);
      const faintSet = new Set(cur.faint || []);
      view.question = {
        diff: DIFF_LABEL[normDiff(cur.q.diff)], rate: cur.rate, unit: cur.q.unit,
        answerType: isWord(cur.q) ? "word" : "number",
        damage: cur.damage, damageLabel: DAMAGE_LABEL[cur.damage],
        text: cur.chars.map((ch, i) => (cur.hidden.includes(i) && !opened.has(i)) ? "■" : ch).join(""),
        hiddenPos: cur.hidden.filter(i => !opened.has(i)),
        openedPos: [...opened],
        faintPos: [...faintSet].filter(i => !opened.has(i)),
      };
      view.myLie = cur.lies[idx] ?? null;
      view.lieCount = Object.keys(cur.lies).length;
      // プレイヤー状態一覧用：誰が送信済みか／誰がWILDしたかを全員へ公開する（状態の公開のみ、得点計算には無関係）
      view.submitted = g.players.map((p, i) => cur.lies[i] !== undefined);
      view.snapFlags = g.players.map((p, i) => cur.snaps.includes(i));
      view.mySnap = cur.snaps.includes(idx); // 自分のWILDは常時見える
      // WILDは宣言した瞬間に全員へ公開する（嘘フェーズ中も伏せない）
      view.snapCount = cur.snaps.length;
      view.snappers = cur.snaps.map(p => g.players[p].name);
      if (g.phase === "vote") {
        view.lieTimedOut = !!cur.lieTimedOut;
        view.options = cur.options.map(o => ({ text: o.text, mine: o.author === idx }));
        view.myVote = cur.votes[idx] ?? null;
        view.voteCount = Object.keys(cur.votes).length; // クライアントのタイムオーバー判定用
      }
    }
    if (g.phase === "reveal" && cur.result) {
      view.voteTimedOut = !!cur.voteTimedOut;
      view.reveal = {
        text: cur.q.text, answerText: displayAnswer(cur.q), unit: cur.q.unit,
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
