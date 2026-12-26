if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js');
}

const canvas = document.getElementById('gameCanvas');
const ctx = canvas.getContext('2d');
ctx.imageSmoothingEnabled = false;

var bgm = new Audio();
bgm.loop = true;
bgm.preload = 'none'; // 再生開始まで読み込まない

let bgmNoticeTimer = null;
function showBgmNotice(message) {
    const notice = document.getElementById('bgmNotice');
    if (!notice) return;
    notice.innerText = message;
    notice.style.display = 'block';
    clearTimeout(bgmNoticeTimer);
    bgmNoticeTimer = setTimeout(() => { notice.style.display = 'none'; }, 4000);
}
// 選択中のBGMを再生する。形式未対応（Oggが一部ブラウザで再生不可等）や
// 再生失敗時はユーザーに通知する。
function playBgm() {
    const src = bgm.getAttribute('src') || '';
    const mime = /\.(ogg|oga)$/i.test(src) ? 'audio/ogg'
        : /\.m4a$/i.test(src) ? 'audio/mp4'
        : /\.mp3$/i.test(src) ? 'audio/mpeg' : '';
    if (mime && bgm.canPlayType(mime) === '') {
        showBgmNotice('BGMを再生できませんでした（このブラウザでは形式が未対応の可能性があります）');
        return;
    }
    const promise = bgm.play();
    if (promise) {
        promise.catch(e => {
            // ポーズ等で中断された場合は通知しない
            if (e && e.name === 'AbortError') return;
            console.error("BGM play failed:", e);
            showBgmNotice('BGMを再生できませんでした（このブラウザでは形式が未対応の可能性があります）');
        });
    }
}

let bgmVolume = 0.5;
// スコアとは別の通貨「シャード」。リロールとドクトリン購入に使う
// （スコアを使うと記録狙いと強化が競合するため分離した）。
let shards = 0;
const rerollCost = 8; // シャード

// --- 記録と設定の保存（localStorage） ---
const SAVE_KEY = 'ipsmm.save.v1';
let records = { highScore: 0, longestSurvivalFrames: 0, totalBossDefeated: 0, maxLevel: 1, timeAttackBest: 0, bestBuild: '' };
let settings = { bgm: null, volume: 0.5, muted: false, shake: 1, invert: 1, flash: 1 };
let newRecordThisRun = false;
function loadSaveData() {
    try {
        const raw = localStorage.getItem(SAVE_KEY);
        if (!raw) return;
        const data = JSON.parse(raw);
        if (data.records) records = Object.assign(records, data.records);
        if (data.settings) settings = Object.assign(settings, data.settings);
    } catch (e) { /* 保存データが壊れていてもゲームは続行する */ }
}
function saveGameData() {
    try {
        localStorage.setItem(SAVE_KEY, JSON.stringify({ records, settings }));
    } catch (e) { /* プライベートモード等では保存できないだけ */ }
}
loadSaveData();
bgmVolume = typeof settings.volume === 'number' ? settings.volume : 0.5;

// --- ランキング（Firebase Realtime Database、無料Sparkプラン） ---
// SDKが読めない・接続できない場合はランキングを出さないだけで、ゲームはそのまま動く。
const FIREBASE_CONFIG = {
    apiKey: "AIzaSyCjr3RT7q3wjoy5ca6ZFbITTGQJ4d_q-aM",
    authDomain: "xmax-timer.firebaseapp.com",
    databaseURL: "https://xmax-timer-default-rtdb.asia-southeast1.firebasedatabase.app",
    projectId: "xmax-timer",
    storageBucket: "xmax-timer.firebasestorage.app",
    messagingSenderId: "245448058244",
    appId: "1:245448058244:web:b07bc683f3198fe8d869d1"
};
const NICKNAME_KEY = 'ipsmm.nickname';
const SUBMITTED_BEST_KEY = 'ipsmm.submittedBest'; // {score, key} 自己ベスト送信済み記録
const SCORE_MAX = 999999999; // 簡易な不正対策としての上限（上手い人が旧上限999万に当たったため引き上げ）
function formatScore(value) {
    return Math.floor(value || 0).toLocaleString('ja-JP');
}
// 一般敵の弾幕はプレイヤーの強さ（calculatePlayerPowerLevel、初期値約1.6）に比例して濃くなる。
// 序盤は従来通り、強くなるほど発射頻度と弾速が上がり、上限で止まる。係数は調整ポイント。
const ENEMY_BULLET_BASE_POWER = 2;    // これ以下の強さでは従来通り
const ENEMY_BULLET_FREQ_PER_POWER = 0.06;
const ENEMY_BULLET_FREQ_MAX = 2.5;    // 発射頻度は最大2.5倍
const ENEMY_BULLET_SPEED_PER_POWER = 0.03;
const ENEMY_BULLET_SPEED_MAX = 1.8;   // 弾速は最大1.8倍
function enemyBulletPressure() {
    const excess = Math.max(0, calculatePlayerPowerLevel() - ENEMY_BULLET_BASE_POWER);
    // 終盤圧力の上限はSTORM LEVELと呪いで段階的に緩める（頭打ちで終わらなくなるのを防ぐ）
    const storm = typeof stormLevel === 'function' ? stormLevel() : 1;
    const curse = typeof curseLevel === 'number' ? curseLevel : 0;
    const freqMax = Math.min(4.5, ENEMY_BULLET_FREQ_MAX + (storm - 1) * 0.4 + curse * 0.15);
    const speedMax = Math.min(2.6, ENEMY_BULLET_SPEED_MAX + (storm - 1) * 0.15 + curse * 0.05);
    return {
        freq: Math.min(freqMax, 1 + excess * ENEMY_BULLET_FREQ_PER_POWER),
        speed: Math.min(speedMax, 1 + excess * ENEMY_BULLET_SPEED_PER_POWER)
    };
}
// --- シーズン／モード／リスク報酬の状態 ---
// Firebaseルールは scores パスのみ読み書き可のため、シーズン・部門は
// パスではなくエントリの season / mode フィールドで分離する。
function currentSeasonId(date) {
    const d = date || new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}
let rankingView = 'season';   // 'season'（今月）/ 'hall'（殿堂=歴代）/ 'timeAttack'（10分TA）
let runMode = 'normal';       // 'normal' / 'timeAttack'
let runInterrupted = false;   // 中断セーブから再開したランか
let curseLevel = 0;           // 呪いの段数（敵強化と引き換えにスコア倍率UP）
let grazeBonus = 0;           // グレイズで貯まるスコア倍率ボーナス（最大+1.0、時間で減衰）
let grazeCount = 0;
let lastDamageFrame = 0;      // ノーダメージ継続ボーナス用
const TIME_ATTACK_FRAMES = 60 * 60 * 10; // 10分
function setRankingView(view) {
    rankingView = view;
    renderRankings();
}
function setRunMode(mode) {
    runMode = mode;
    updateModeButtons();
}
function updateModeButtons() {
    const n = document.getElementById('modeNormalButton');
    const t = document.getElementById('modeTimeAttackButton');
    if (n) n.classList.toggle('active', runMode === 'normal');
    if (t) t.classList.toggle('active', runMode === 'timeAttack');
}
// 送信・表示用のビルド要約（ドクトリン／進化／主要アップグレード）
function buildSummary() {
    const doctrine = doctrinePool.find(d => d.id === player.doctrine);
    const counts = {};
    player.acquiredUpgrades.forEach(u => { counts[u.name] = (counts[u.name] || 0) + 1; });
    const top = Object.keys(counts).sort((a, b) => counts[b] - counts[a]).slice(0, 5)
        .map(n => counts[n] > 1 ? `${n}x${counts[n]}` : n);
    const parts = [];
    if (doctrine) parts.push(doctrine.name);
    const syn = activeSynergyNames();
    if (syn.length) parts.push(syn.join('+'));
    if (top.length) parts.push(top.join(' / '));
    return parts.join(' | ').slice(0, 140);
}
let scoresRef = null;
let rankingEntries = [];
let bestScoreBeforeRun = 0;      // このランの開始時点の自己最高記録
let pendingScoreEntry = null;    // 送信待ちの記録 {score, survivalSec, level, boss}
let submittedScoreThisRun = -1;  // このランで送信済みのスコア
let submittedEntryKey = null;    // 送信済みエントリのキー（復活後に伸びたら同じ行を更新）
let scoreSubmitting = false;

function sanitizeNickname(raw) {
    const name = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
    return [...name].slice(0, 12).join('') || 'NO NAME';
}
function validRankingEntry(e) {
    return !!e && typeof e === 'object'
        && typeof e.name === 'string' && e.name.trim().length > 0
        && Number.isFinite(e.score) && e.score >= 0 && e.score <= SCORE_MAX;
}
function entrySeason(e) {
    if (typeof e.season === 'string' && /^\d{4}-\d{2}$/.test(e.season)) return e.season;
    if (Number.isFinite(e.createdAt)) return currentSeasonId(new Date(e.createdAt));
    return '';
}
function entryMode(e) { return e.mode === 'timeAttack' ? 'timeAttack' : 'normal'; }
// 表示部門で絞り、同じニックネームは最高記録だけ残す
function filteredRankingEntries() {
    const season = currentSeasonId();
    const filtered = rankingEntries.filter(e => {
        if (rankingView === 'timeAttack') return entryMode(e) === 'timeAttack';
        if (entryMode(e) !== 'normal') return false;
        return rankingView === 'hall' || entrySeason(e) === season;
    });
    const byName = new Map();
    filtered.forEach(e => {
        const key = sanitizeNickname(e.name).toLowerCase();
        if (!byName.has(key) || e.score > byName.get(key).score) byName.set(key, e);
    });
    return [...byName.values()].sort((a, b) => b.score - a.score);
}
function rankingTitleText() {
    if (rankingView === 'hall') return '殿堂（歴代）';
    if (rankingView === 'timeAttack') return '10分タイムアタック';
    return `今月のランキング（${currentSeasonId()}）`;
}
function ownNickname() {
    try { return sanitizeNickname(localStorage.getItem(NICKNAME_KEY) || ''); }
    catch (e) { return 'NO NAME'; }
}
function isOwnEntry(e) {
    if (e.key && (e.key === submittedEntryKey || e.key === loadSubmittedBest().key)) return true;
    const own = ownNickname();
    return own !== 'NO NAME' && sanitizeNickname(e.name).toLowerCase() === own.toLowerCase();
}
function rankingGapText(entries) {
    const ownBest = entries.filter(isOwnEntry).reduce((m, e) => Math.max(m, e.score), 0);
    const reference = ownBest || (rankingView === 'timeAttack'
        ? Math.floor(records.timeAttackBest || 0) : Math.floor(records.highScore || 0));
    if (!reference || entries.length === 0) return '';
    const above = entries.filter(e => e.score > reference && !isOwnEntry(e));
    if (above.length === 0) return '現在1位です';
    const target = above[above.length - 1];
    return `次の順位（${sanitizeNickname(target.name)}）まであと ${formatScore(target.score - reference + 1)} 点`;
}
function formatEntryDate(e) {
    if (!Number.isFinite(e.createdAt)) return '';
    const d = new Date(e.createdAt);
    return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}
function renderRankingList(el, limit, gapEl, titleEl) {
    if (!el) return;
    if (titleEl) titleEl.textContent = rankingTitleText() + ' TOP ' + limit;
    const entries = filteredRankingEntries();
    el.textContent = '';
    if (entries.length === 0) {
        el.textContent = 'まだ記録がありません';
    } else {
        entries.slice(0, limit).forEach((entry, i) => {
            const row = document.createElement('div');
            row.className = 'ranking-row' + (isOwnEntry(entry) ? ' own' : '');
            const main = document.createElement('div');
            main.className = 'ranking-main';
            const rank = document.createElement('span');
            rank.className = 'ranking-rank';
            rank.textContent = (i + 1) + '.';
            const name = document.createElement('span');
            name.className = 'ranking-name';
            name.textContent = sanitizeNickname(entry.name); // textContentなのでHTMLは効かない
            const scoreEl = document.createElement('span');
            scoreEl.className = 'ranking-score';
            scoreEl.textContent = formatScore(entry.score);
            main.append(rank, name, scoreEl);
            row.appendChild(main);
            const subParts = [];
            if (Number.isFinite(entry.survivalSec)) {
                const m = Math.floor(entry.survivalSec / 60);
                subParts.push(`${m}:${String(entry.survivalSec % 60).padStart(2, '0')}`);
            }
            if (Number.isFinite(entry.boss)) subParts.push(`BOSS ${entry.boss}`);
            if (Number.isFinite(entry.level)) subParts.push(`LV ${entry.level}`);
            const date = formatEntryDate(entry);
            if (date) subParts.push(date);
            if (entry.interrupted) subParts.push('中断あり');
            if (typeof entry.build === 'string' && entry.build) subParts.push(entry.build.slice(0, 140));
            if (subParts.length) {
                const sub = document.createElement('div');
                sub.className = 'ranking-sub';
                sub.textContent = subParts.join(' / ');
                row.appendChild(sub);
            }
            el.appendChild(row);
        });
    }
    if (gapEl) gapEl.textContent = rankingGapText(entries);
}
function renderRankings() {
    document.querySelectorAll('.ranking-tab').forEach(tab => {
        tab.classList.toggle('active', tab.dataset.ranking === rankingView);
    });
    renderRankingList(document.getElementById('rankingList'), 10,
        document.getElementById('rankingGap'), document.getElementById('rankingTitle'));
    renderRankingList(document.getElementById('gameOverRankingList'), 5,
        document.getElementById('gameOverRankingGap'), document.getElementById('gameOverRankingTitle'));
}
function hideRankings() {
    ['rankingBox', 'gameOverRankingBox'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.style.display = 'none';
    });
    const form = document.getElementById('scoreSubmit');
    if (form) form.style.display = 'none';
    const bestForm = document.getElementById('bestSubmit');
    if (bestForm) bestForm.style.display = 'none';
    const unavailable = document.getElementById('rankingUnavailable');
    if (unavailable) unavailable.style.display = 'block';
}
// ホームの別画面（ランキング／設定）の開閉。
// ホーム自体は開始ボタンまでスクロールなしで届く構成にし、
// ランキングと設定はここから開く。
function openRankingMenu() {
    document.getElementById('rankingMenu').style.display = 'flex';
    document.getElementById('settingsMenu').style.display = 'none';
    updateBestSubmit();
    renderRankings();
}
function openSettingsMenu() {
    document.getElementById('settingsMenu').style.display = 'flex';
    document.getElementById('rankingMenu').style.display = 'none';
}
function closeHomePanels() {
    document.getElementById('rankingMenu').style.display = 'none';
    document.getElementById('settingsMenu').style.display = 'none';
}
function initRanking() {
    try {
        if (typeof firebase === 'undefined' || !firebase.initializeApp || !firebase.database) { hideRankings(); return; }
        if (!firebase.apps || firebase.apps.length === 0) firebase.initializeApp(FIREBASE_CONFIG);
        scoresRef = firebase.database().ref('scores');
    } catch (e) {
        scoresRef = null;
        hideRankings();
        return;
    }
    ['rankingBox', 'gameOverRankingBox'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.style.display = 'block';
    });
    const unavailable = document.getElementById('rankingUnavailable');
    if (unavailable) unavailable.style.display = 'none';
    // 上位50件を取って、妥当なものだけスコア順に並べ直す
    const onScores = snapshot => {
        const entries = [];
        snapshot.forEach(child => {
            const value = child.val();
            if (validRankingEntry(value)) entries.push(Object.assign({ key: child.key }, value));
        });
        entries.sort((a, b) => b.score - a.score);
        rankingEntries = entries;
        renderRankings();
    };
    const onScoresError = () => {
        // 読めなければランキング自体を隠す（ゲームは続行）
        scoresRef = null;
        hideRankings();
    };
    scoresRef.orderByChild('score').limitToLast(200).on('value', onScores, () => {
        // インデックス未定義等でクエリが使えない場合は全件取得に切り替える
        scoresRef.on('value', onScores, onScoresError);
    });
    let savedNickname = '';
    try { savedNickname = localStorage.getItem(NICKNAME_KEY) || ''; } catch (e) { /* 保存できなくても続行 */ }
    [['nicknameInput', submitScore], ['bestNicknameInput', submitBestScore]].forEach(([id, onEnter]) => {
        const input = document.getElementById(id);
        if (!input) return;
        input.value = savedNickname;
        input.addEventListener('keydown', e => {
            e.stopPropagation();
            if (e.key === 'Enter') onEnter();
        });
    });
    document.querySelectorAll('.ranking-tab').forEach(tab => {
        tab.addEventListener('click', () => setRankingView(tab.dataset.ranking));
    });
    updateModeButtons();
    updateContinueButton();
    const button = document.getElementById('scoreSubmitButton');
    if (button) button.addEventListener('click', submitScore);
    const bestButton = document.getElementById('bestSubmitButton');
    if (bestButton) bestButton.addEventListener('click', submitBestScore);
    updateBestSubmit();
}
// ニックネームを保存し、ホーム／ゲームオーバー両方の入力欄に反映する
function saveNickname(nickname) {
    const value = nickname === 'NO NAME' ? '' : nickname;
    try { localStorage.setItem(NICKNAME_KEY, value); } catch (e) { /* 保存できなくても送信はする */ }
    ['nicknameInput', 'bestNicknameInput'].forEach(id => {
        const input = document.getElementById(id);
        if (input) input.value = value;
    });
}
function loadSubmittedBest() {
    try {
        const data = JSON.parse(localStorage.getItem(SUBMITTED_BEST_KEY) || 'null');
        if (data && Number.isFinite(data.score)) {
            return { score: data.score, key: typeof data.key === 'string' ? data.key : null };
        }
    } catch (e) { /* 壊れていれば未送信として扱う */ }
    return { score: 0, key: null };
}
function saveSubmittedBest(scoreValue, key) {
    try {
        localStorage.setItem(SUBMITTED_BEST_KEY, JSON.stringify({ score: scoreValue, key: key || null }));
    } catch (e) { /* 保存できなくても送信自体は完了している */ }
}
// ホーム画面の自己ベスト送信フォームの表示を更新する。
// 自己ベストが無い／ランキングに接続できないときは出さない。
// 送信済みと同じスコアならフォームの代わりに「送信済み」と出す（重複送信防止）。
function updateBestSubmit() {
    const box = document.getElementById('bestSubmit');
    if (!box) return;
    const best = Math.min(Math.floor(records.highScore) || 0, SCORE_MAX);
    if (!scoresRef || best <= 0) {
        box.style.display = 'none';
        return;
    }
    box.style.display = 'block';
    const label = document.getElementById('bestSubmitLabel');
    if (label) label.textContent = `自己ベスト ${formatScore(best)} をランキングに送信`;
    const submitted = loadSubmittedBest();
    const alreadySubmitted = submitted.score >= best;
    const form = document.getElementById('bestSubmitForm');
    if (form) form.style.display = alreadySubmitted ? 'none' : 'block';
    const status = document.getElementById('bestSubmitStatus');
    if (status && alreadySubmitted) status.textContent = '送信済みです';
    const button = document.getElementById('bestSubmitButton');
    if (button) button.disabled = alreadySubmitted || scoreSubmitting;
}
function submitBestScore() {
    if (!scoresRef || scoreSubmitting) return;
    const best = Math.min(Math.floor(records.highScore) || 0, SCORE_MAX);
    if (best <= 0) return;
    const submitted = loadSubmittedBest();
    if (submitted.score >= best) { updateBestSubmit(); return; }
    const input = document.getElementById('bestNicknameInput');
    const status = document.getElementById('bestSubmitStatus');
    const button = document.getElementById('bestSubmitButton');
    const nickname = sanitizeNickname(input ? input.value : '');
    saveNickname(nickname);
    // 生存時間・レベル・ボス数は保存済みの自己記録（各項目のベスト）を使う
    const entry = {
        name: nickname,
        score: best,
        survivalSec: Math.max(0, Math.floor((records.longestSurvivalFrames || 0) / 60)),
        level: Math.max(1, Math.floor(records.maxLevel) || 1),
        boss: Math.max(0, Math.floor(records.totalBossDefeated) || 0),
        season: currentSeasonId(),
        mode: 'normal',
        build: typeof records.bestBuild === 'string' ? records.bestBuild.slice(0, 140) : '',
        interrupted: false,
        createdAt: Date.now()
    };
    scoreSubmitting = true;
    if (button) button.disabled = true;
    if (status) status.textContent = '送信中…';
    // 以前に送った自己ベストの行があれば、同じ行を更新して重複させない
    const ref = submitted.key ? scoresRef.child(submitted.key) : scoresRef.push();
    ref.set(entry).then(() => {
        saveSubmittedBest(entry.score, ref.key);
        scoreSubmitting = false;
        if (status) status.textContent = '送信しました';
        updateBestSubmit();
    }).catch(() => {
        scoreSubmitting = false;
        if (button) button.disabled = false;
        if (status) status.textContent = '送信できませんでした。もう一度お試しください';
    });
}
// ゲームオーバー時に送信フォームを出す（自己最高記録の更新でなくてもよい）。
// NEW RECORD表示は自己ベスト更新時のみ（gameover処理側）。
function prepareScoreSubmit(survivalFrames) {
    const form = document.getElementById('scoreSubmit');
    if (!form) return;
    const canSubmit = !isTutorialMode && score > 0;
    if (canSubmit) {
        pendingScoreEntry = {
            score: Math.min(Math.floor(score), SCORE_MAX),
            survivalSec: Math.max(0, Math.floor(survivalFrames / 60)),
            level: Math.max(1, Math.floor(player.level)),
            boss: Math.max(0, Math.floor(bossDefeatedCount)),
            season: currentSeasonId(),
            mode: runMode,
            build: buildSummary(),
            interrupted: !!runInterrupted
        };
    }
    // 同じランで送信済みのスコア以下なら出さない（重複送信防止）。
    // 復活して記録が伸びた場合は pendingScoreEntry が上回るので再び出て、
    // submitScore側で同じ行（submittedEntryKey）を更新する。
    const show = !!scoresRef && canSubmit && pendingScoreEntry
        && pendingScoreEntry.score > submittedScoreThisRun;
    form.style.display = show ? 'block' : 'none';
    if (show) {
        const status = document.getElementById('scoreSubmitStatus');
        if (status) status.textContent = '';
        const button = document.getElementById('scoreSubmitButton');
        if (button) button.disabled = false;
    }
}
function submitScore() {
    if (!scoresRef || !pendingScoreEntry || scoreSubmitting) return;
    if (pendingScoreEntry.score <= submittedScoreThisRun) return;
    const input = document.getElementById('nicknameInput');
    const status = document.getElementById('scoreSubmitStatus');
    const button = document.getElementById('scoreSubmitButton');
    const nickname = sanitizeNickname(input ? input.value : '');
    saveNickname(nickname);
    const entry = Object.assign({}, pendingScoreEntry, {
        name: nickname,
        createdAt: Date.now()
    });
    scoreSubmitting = true;
    if (button) button.disabled = true;
    if (status) status.textContent = '送信中…';
    // 復活して記録が伸びた場合は、同じ行を更新して重複させない
    const ref = submittedEntryKey ? scoresRef.child(submittedEntryKey) : scoresRef.push();
    ref.set(entry).then(() => {
        submittedEntryKey = ref.key;
        submittedScoreThisRun = entry.score;
        // 自己ベストそのものを送った場合は、ホーム画面から重複送信させない
        if (entry.mode === 'normal' && entry.score >= Math.floor(records.highScore)) {
            saveSubmittedBest(entry.score, ref.key);
            updateBestSubmit();
        }
        scoreSubmitting = false;
        if (status) status.textContent = '送信しました';
        const form = document.getElementById('scoreSubmit');
        if (form) form.style.display = 'none';
    }).catch(() => {
        scoreSubmitting = false;
        if (button) button.disabled = false;
        if (status) status.textContent = '送信できませんでした。もう一度お試しください';
    });
}

// --- 効果音（Web Audio合成、音源ファイルなし） ---
let seContext = null;
function initSe() {
    if (!seContext) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC) seContext = new AC();
    }
    if (seContext && seContext.state === 'suspended') seContext.resume();
}
function playSe(type) {
    if (!seContext || bgm.muted || bgmVolume <= 0) return;
    const notes = {
        playerHit: [160, 70, 0.18, 'sawtooth'],
        levelUp: [660, 990, 0.22, 'square'],
        bossWarning: [220, 220, 0.4, 'sawtooth'],
        qte: [880, 1320, 0.25, 'square'],
        bossDown: [520, 90, 0.7, 'triangle'],
        upgrade: [740, 1100, 0.15, 'square'],
        doctrine: [440, 880, 0.2, 'triangle'],
        revive: [330, 990, 0.5, 'triangle']
    }[type];
    if (!notes) return;
    try {
        const t = seContext.currentTime;
        const osc = seContext.createOscillator();
        const gain = seContext.createGain();
        osc.type = notes[3];
        osc.frequency.setValueAtTime(notes[0], t);
        osc.frequency.exponentialRampToValueAtTime(Math.max(30, notes[1]), t + notes[2]);
        gain.gain.setValueAtTime(0.12 * bgmVolume, t);
        gain.gain.exponentialRampToValueAtTime(0.001, t + notes[2]);
        osc.connect(gain).connect(seContext.destination);
        osc.start(t);
        osc.stop(t + notes[2] + 0.02);
    } catch (e) { /* SEが鳴らなくてもゲームは続行する */ }
}

var gameState = 'start';
var frameCount = 0; // 60fps換算フレーム数（実時間ベースで小数も取る）
// --- フレームレート非依存化 ---
// 既存の定数は全て「60fpsでの1フレームあたり」の値なので、
// dtScale（60fps=1、120Hz=0.5）を掛けて実時間に換算する。
let dtScale = 1;
let lastFrameTimestamp = null;
// frameCount が interval の倍数を跨いだフレームだけ true（旧 frameCount % interval === 0 の置換）
function everyFrames(interval) {
    if (!(interval > 0)) return false;
    return Math.floor(frameCount / interval) !== Math.floor((frameCount - dtScale) / interval);
}
// 毎フレーム確率 p で起きる事象を実時間換算する
function chancePerFrame(p) {
    return Math.random() < 1 - Math.pow(1 - p, dtScale);
}
// 毎フレーム n 個生成するものを実時間換算した個数（端数は確率で丸める）
function scaledCount(n) {
    const expected = n * dtScale;
    return Math.floor(expected) + (Math.random() < expected % 1 ? 1 : 0);
}
var score = 0;
var isTutorialMode = false;
var tutorialStep = 0;
var tutorialTimer = 0;
let gameTimeDifficulty = 0;
let runStartFrame = 0;
let pendingLevelUps = 0;      // 連続レベルアップの待ち行列
let pendingBossRewards = 0;   // ボス撃破報酬の待ち行列
let bossWarningPlayed = false;
let nextFormationFrame = 60 * 30;
let formationNotice = '';
let formationNoticeTimer = 0;
let pendingEnvironment = null; // 環境イベントの予告中 {type, timer}
const uiCache = {};            // updateUIのDOM書き換え間引き用

// --- 軽量化用ヘルパー ---
// splice()は後続要素の詰め直しで要素数に比例するコストがかかるため、
// 削除はインプレース圧縮（順序維持）かswap-remove（順序不問）で行う。
function compactInPlace(arr, keep) {
    let w = 0;
    for (let r = 0; r < arr.length; r++) {
        if (keep(arr[r])) arr[w++] = arr[r];
    }
    arr.length = w;
    return arr;
}
function swapRemove(arr, i) {
    arr[i] = arr[arr.length - 1];
    arr.pop();
}
// パーティクル総数上限（終盤の物量で描画・更新が際限なく重くなるのを防ぐ）。
// テキストは別枠で数え、ダメージ数字の上限判定もカウンタで行う（全走査しない）。
const PARTICLE_MAX = 400;
const PARTICLE_TEXT_MAX = 24;
let particleTextCount = 0;
function pushParticle(particle) {
    if (particle.isText) {
        if (particleTextCount >= PARTICLE_TEXT_MAX) return false;
        particleTextCount++;
    } else if (particles.length - particleTextCount >= PARTICLE_MAX) {
        return false;
    }
    particles.push(particle);
    return true;
}
// シールド位置は描画と当たり判定2か所で使うため、フレーム内で1回だけ計算する
let shieldPosCacheFrame = -1;
let shieldPosCache = [];
function shieldPositions() {
    if (shieldPosCacheFrame === frameCount) return shieldPosCache;
    shieldPosCacheFrame = frameCount;
    shieldPosCache = [];
    if (player.doctrine === 'shield') {
        for (let i = 0; i < player.shieldCount; i++) {
            const angle = (frameCount * 0.05) + (i * Math.PI * 2 / player.shieldCount);
            shieldPosCache.push({
                x: player.x + Math.cos(angle) * 30,
                y: player.y + Math.sin(angle) * 30
            });
        }
    }
    return shieldPosCache;
}
// ボス参照のキャッシュ（毎フレームenemies.findしない）
let cachedBoss = null;
function currentBoss() {
    if (cachedBoss && !cachedBoss.dead && enemies.includes(cachedBoss)) return cachedBoss;
    cachedBoss = enemies.find(e => e.isBoss && !e.dead) || null;
    return cachedBoss;
}
// ガーディアン一覧は当たり判定の冒頭で1回だけ作る（命中ごとの全走査をやめる）
const frameGuardians = [];

const enemyTypes = {
    normal: 'GUNNER',
    charger: 'CHARGER',
    rare: 'RARE',
    sniper: 'SNIPER',
    splitter: 'SPLITTER',
    guardian: 'GUARDIAN',
    fragment: 'FRAGMENT',
    aegis: 'AEGIS',
    jammer: 'JAMMER',
    seeker: 'SEEKER'
};
const bossTypes = [
    { id: 'core', name: 'TIMING CORE', color: '#fff' },
    { id: 'laser', name: 'LASER DREADNOUGHT', color: '#ffe066' },
    { id: 'summoner', name: 'VOID SUMMONER', color: '#9cffd9' },
    { id: 'storm', name: 'SPIRAL STORM', color: '#ff9cf3' }
];
let currentEnvironment = null;
let nextEnvironmentFrame = 60 * 25;
let meteors = [];
let runStats = createRunStats();

// ボス戦関連の変数
var isBossActive = false;
var bossDefeatedCount = 0;
var timeToNextBoss = 60 * 60; // 60秒 (60fps換算)
let bossWarningTimer = 0;

// 新しいエフェクト用の変数
let screenShake = { magnitude: 0, duration: 0 };
let hitStopTimer = 0;
let shockwaves = [];

function createRunStats() {
    return {
        enemiesKilled: 0,
        damageTaken: 0,
        maxLevel: 1,
        upgradesChosen: 0,
        bossesByType: {},
        enemiesByType: {},
        bossScore: 0,      // スコア内訳（ボス由来）
        mobScore: 0,       // スコア内訳（雑魚由来）
        maxMultiplier: 1   // 到達した最大スコア倍率
    };
}

// --- 難易度フェーズ（STORM LEVEL）と終盤オーバードライブ ---
// 10分（ボス10体）ごとにフェーズが上がり、敵構成とボス間隔が変わる。
// 目標はラン長20分前後への収束。係数はすべて調整ポイント。
function elapsedSeconds() { return Math.max(0, (frameCount - runStartFrame) / 60); }
function stormLevel() {
    const byTime = Math.floor(elapsedSeconds() / 600);
    const byBoss = Math.floor(bossDefeatedCount / 10);
    return 1 + Math.max(byTime, byBoss);
}
function overdriveMinutes() { return Math.max(0, elapsedSeconds() / 60 - 30); }
// 30分以降、敵HPが指数的に伸びる
function overdriveHpFactor() {
    return Math.min(24, Math.exp(overdriveMinutes() * 0.09));
}
// 回復量の逓減（経過時間＋オーバードライブ）
function healFactor() {
    const base = 1 / (1 + elapsedSeconds() / 60 / 25);
    return Math.max(0.12, base * Math.exp(-overdriveMinutes() * 0.06));
}
function healPlayer(amount) {
    player.hp = Math.min(player.maxHp, player.hp + amount * healFactor());
}
// ボス間隔: 60秒 → 45秒 → 30秒
function bossIntervalFrames() {
    const storm = stormLevel();
    return 60 * (storm >= 3 ? 30 : storm === 2 ? 45 : 60);
}
// --- スコア倍率（リスク報酬） ---
// ノーダメージ継続＋グレイズ＋呪いで倍率が付く。短時間の攻めでも競えるように。
function currentScoreMultiplier() {
    const noDamageSec = Math.max(0, (frameCount - lastDamageFrame) / 60);
    const noDamageBonus = Math.min(0.5, noDamageSec / 120);
    const mult = (1 + curseLevel * 0.25) * (1 + grazeBonus + noDamageBonus);
    return Math.min(4, mult);
}
function addScore(base, isBoss) {
    const gained = Math.round(base * currentScoreMultiplier());
    score += gained;
    if (isBoss) runStats.bossScore += gained; else runStats.mobScore += gained;
    runStats.maxMultiplier = Math.max(runStats.maxMultiplier, currentScoreMultiplier());
    return gained;
}

const input = { x: canvas.width / 2, y: canvas.height - 50 };
const keys = { w: false, a: false, s: false, d: false };
var player = {
    x: 120, y: 280, w: 8, h: 8,
    hp: 100, maxHp: 100,
    level: 1, xp: 0, nextLevelXp: 10,
    bulletCount: 1, fireRate: 20, damage: 15,
    bulletSpeed: 5, bulletSize: 3, spread: 0.1, pierce: 0,
    agility: 0.2, xpGainMultiplier: 1.0, critChance: 0.05, critDamage: 1.5,
    baseColor: '#0ff', // 元の色を保持
    doctrine: null,
    doctrineKillCount: 0,
    hasInversionPulse: false,
    hasExplosionEnlarge: false,
    reflectCount: 1, curveRate: 0.04, shieldCount: 2,
    critExplosion: false, stasisPulse: false,
    shotCount: 0,
    nextExplosiveShot: Math.floor(3 + Math.random() * 8),
    acquiredUpgrades: [],
    canRevive: true,
    invincibilityTimer: 0
};

var bullets = [];
var enemies = [];
var particles = [];
var xpGems = [];
var enemyBullets = [];
var slashes = [];
let screenInvertTimer = 0;
let pulseTimer = 0;
let nextPulseTime = 0;
let stars = [];
for(let i=0; i<50; i++) {
    stars.push({
        x: Math.random() * canvas.width,
        y: Math.random() * canvas.height,
        speed: 0.5 + Math.random() * 2,
        baseColor: Math.random() > 0.8 ? '#fff' : '#555'
    });
}

const tutorialSteps = [
    {
        message: "WELCOME TO INFINITY PIXEL STORM!\nLET'S LEARN THE BASICS.",
        check: () => frameCount > 180, // 3 seconds
    },
    {
        message: "DRAG or use WASD/ARROWS to MOVE.",
        check: () => {
            const dx = player.x - (canvas.width / 2);
            const dy = player.y - (canvas.height - 50);
            return Math.sqrt(dx*dx + dy*dy) > 40;
        }
    },
    {
        message: "GOOD. ATTACKS ARE AUTOMATIC.\nENEMIES ARE APPROACHING!",
        action: () => {
             for(let i=0; i<3; i++) {
                 enemies.push({
                     x: 40 + i*80, y: -20, w: 16, h: 16, hp: 5, speed: 0.5,
                     sway: 0, offset: 0, fireRate: 1000, baseColor: '#0ff'
                 });
             }
        },
        check: () => score >= 300
    },
    {
        message: "COLLECT GREEN XP GEMS\nTO LEVEL UP!",
        check: () => player.level > 1
    },
    {
        message: "LEVELING UP LETS YOU CHOOSE UPGRADES.\nSELECT ONE TO CONTINUE.",
        check: () => gameState === 'playing' && player.level > 1
    },
    {
        message: "WATCH OUT FOR RED CHARGERS!\nTHEY ARE FAST!",
        action: () => {
            enemies.push({
                x: canvas.width / 2, y: -20, w: 20, h: 20, hp: 5,
                speed: 2, sway: 0, offset: 0, fireRate: 1000,
                baseColor: '#f00', isCharger: true, chargeTimer: 60
            });
        },
        check: () => enemies.length === 0 && score >= 400
    },
    {
        message: "BOSS APPROACHING! BOSSES HAVE SPECIAL MECHANICS.\nFIRST, THE TIMING CORE.",
        action: () => {
            spawnBoss();
            if (enemies[0]) {
                enemies[0].hp = 100000; 
                enemies[0].timingCore.state = 'active';
                enemies[0].timingCore.timer = 999;
            }
        },
        check: () => enemies[0] && enemies[0].timingCoreSuccess
    },
    {
        message: "EXCELLENT! NEXT: QUICK TAP.\nTAP THE 'TAP!' PROMPT OR PRESS SPACE!",
        action: () => {
            if (enemies[0]) {
                enemies[0].quickTap.state = 'active';
                enemies[0].quickTap.timer = 999;
                enemies[0].quickTap.x = canvas.width / 2;
                enemies[0].quickTap.y = canvas.height / 2;
            }
        },
        check: () => enemies[0] && enemies[0].quickTapSuccess
    },
    {
        message: "BEWARE OF THE LASER!\nMOVE AWAY FROM THE LINE!",
        action: () => {
            if (enemies[0]) {
                enemies[0].laserState = 'aiming';
                enemies[0].laserTimer = 60;
                enemies[0].laserTargetX = player.x;
                enemies[0].laserTargetY = player.y;
            }
        },
        check: () => enemies[0] && enemies[0].laserState === 'firing'
    },
    {
        message: "STAY OUT OF THE BEAM!",
        check: () => enemies[0] && enemies[0].laserState === 'idle'
    },
    {
        message: "NOW, FINISH THE BOSS!",
        action: () => {
            if (enemies[0]) {
                enemies[0].hp = 1000;
            }
        },
        check: () => !isBossActive && bossDefeatedCount > 0
    },
    {
        message: "TUTORIAL COMPLETE!\nPREPARE FOR THE REAL STORM.",
        check: () => true,
    }
];

const upgradePool = [
    { name: "MULTI SHOT", desc: "弾数が+1増える", apply: () => { player.bulletCount++; player.spread += 0.05; }, sacrifice: () => { player.bulletCount--; player.spread -= 0.05; } },
    { name: "RAPID FIRE", desc: "連射速度UP", apply: () => { player.fireRate = Math.max(2, player.fireRate * 0.85); }, sacrifice: () => { player.fireRate /= 0.85; } }, // 連射上限設定
    { name: "BIGGER BULLET", desc: "弾サイズと威力UP", apply: () => { player.bulletSize += 1.5; player.damage *= 1.4; }, sacrifice: () => { player.bulletSize -= 1.5; player.damage /= 1.4; } },
    { name: "WIDE SPREAD", desc: "攻撃範囲が広がる", apply: () => { player.spread += 0.25; player.bulletCount++; }, sacrifice: () => { player.spread -= 0.25; player.bulletCount--; } },
    { name: "PIERCING", desc: "弾が敵を貫通する", apply: () => { player.pierce++; player.damage *= 0.9; }, sacrifice: () => { player.pierce--; player.damage /= 0.9; } },
    { name: "VIT UP", desc: "最大HP+50＆HP50%回復", apply: () => { player.maxHp += 50; player.hp = Math.min(player.maxHp, player.hp + player.maxHp * 0.5); }, sacrifice: () => { player.maxHp -= 50; player.hp = Math.min(player.hp, player.maxHp); } },
    { name: "CHAOS BEAM", desc: "制御不能な高威力弾", apply: () => { player.damage *= 1.8; player.spread += 0.4; player.bulletCount += 2; }, sacrifice: () => { player.damage /= 1.8; player.spread -= 0.4; player.bulletCount -= 2; } },
    { name: "AGILITY UP", desc: "移動の追従性がUP", apply: () => { player.agility = Math.min(1.0, player.agility + 0.08); }, sacrifice: () => { player.agility -= 0.08; } },
    { name: "BULLET SPEED UP", desc: "弾の速度がUP", apply: () => { player.bulletSpeed += 1.5; }, sacrifice: () => { player.bulletSpeed -= 1.5; } },
    { name: "LEARNING", desc: "取得経験値が15%UP", apply: () => { player.xpGainMultiplier += 0.15; }, sacrifice: () => { player.xpGainMultiplier -= 0.15; } },
    { name: "CRITICAL HIT", desc: "クリティカル率+5%", apply: () => { player.critChance += 0.05; }, sacrifice: () => { player.critChance -= 0.05; } },
    { name: "CRITICAL DAMAGE", desc: "クリティカルダメージ+50%", apply: () => { player.critDamage += 0.5; }, sacrifice: () => { player.critDamage -= 0.5; } },
    { name: "INV PULSE", desc: "敵をスロー＆画面反転", apply: () => { player.hasInversionPulse = true; }, sacrifice: () => { if (!player.acquiredUpgrades.some(u => u.name === "INV PULSE")) player.hasInversionPulse = false; } },
    { name: "EXPLOSION", desc: "数発に1回、着弾時に爆発する", apply: () => { player.hasExplosionEnlarge = true; }, sacrifice: () => { if (!player.acquiredUpgrades.some(u => u.name === "EXPLOSION")) player.hasExplosionEnlarge = false; } }
];

const doctrinePool = [
    { id: 'reflect', name: "REFLECT", desc: "自弾の画面枠での一回反射" },
    { id: 'curve', name: "CURVE", desc: "自弾のカーブ" },
    { id: 'shield', name: "SHIELD", desc: "自機の周りをまわる2つの盾" },
    { id: 'heal', name: "HEAL", desc: "敵を5体倒したら欠損HPの一部を回復（終盤ほど逓減）" },
    { id: 'lastStand', name: "LAST STAND", desc: "HPが低いほど攻撃速度&会心率UP" }
];
const doctrineCost = 15; // シャード

// --- ビルド進化（シナジー） ---
// 特定のアップグレード／ドクトリンの組み合わせでだけ出現する。
function upgradeCount(name) {
    return player.acquiredUpgrades.filter(u => u.name === name).length;
}
const evolutionPool = [
    { name: "MIRROR PIERCE", desc: "進化: 反射が2回になる",
      requires: () => player.doctrine === 'reflect' && upgradeCount('PIERCING') >= 1,
      apply: () => { player.reflectCount = 2; } },
    { name: "CRIT EXPLOSION", desc: "進化: 爆発がクリティカルする",
      requires: () => player.hasExplosionEnlarge && upgradeCount('CRITICAL HIT') >= 2,
      apply: () => { player.critExplosion = true; } },
    { name: "VORTEX CURVE", desc: "進化: カーブが強くなり弾数+1",
      requires: () => player.doctrine === 'curve' && upgradeCount('MULTI SHOT') >= 2,
      apply: () => { player.curveRate = 0.09; player.bulletCount++; } },
    { name: "STASIS PULSE", desc: "進化: 反転中、敵全体に継続ダメージ",
      requires: () => player.hasInversionPulse && upgradeCount('AGILITY UP') >= 1,
      apply: () => { player.stasisPulse = true; } },
    { name: "AEGIS SHIELD", desc: "進化: 盾が3つになる",
      requires: () => player.doctrine === 'shield' && upgradeCount('VIT UP') >= 1,
      apply: () => { player.shieldCount = 3; } },
    { name: "DESPERATE CRIT", desc: "進化: 背水の陣の会心率上昇が倍になる",
      requires: () => player.doctrine === 'lastStand' && upgradeCount('CRITICAL DAMAGE') >= 1,
      apply: () => { player.desperateCrit = true; } }
];
function availableEvolutions() {
    return evolutionPool.filter(ev => ev.requires() && upgradeCount(ev.name) === 0);
}
function activeSynergyNames() {
    return evolutionPool.filter(ev => upgradeCount(ev.name) > 0).map(ev => ev.name);
}

// アップグレードカード用の現在値表示
function upgradeInfoText(upg) {
    const n = upgradeCount(upg.name);
    const cur = {
        'MULTI SHOT': `弾数 ${player.bulletCount}→${player.bulletCount + 1}`,
        'RAPID FIRE': `連射間隔 ${player.fireRate.toFixed(1)}→${Math.max(2, player.fireRate * 0.85).toFixed(1)}`,
        'BIGGER BULLET': `威力 ${player.damage.toFixed(1)}→${(player.damage * 1.4).toFixed(1)}`,
        'WIDE SPREAD': `弾数 ${player.bulletCount}→${player.bulletCount + 1}`,
        'PIERCING': `貫通 ${player.pierce}→${player.pierce + 1}`,
        'VIT UP': `最大HP ${player.maxHp}→${player.maxHp + 50}`,
        'CHAOS BEAM': `威力 ${player.damage.toFixed(1)}→${(player.damage * 1.8).toFixed(1)}`,
        'AGILITY UP': `追従 ${player.agility.toFixed(2)}→${Math.min(1, player.agility + 0.08).toFixed(2)}`,
        'BULLET SPEED UP': `弾速 ${player.bulletSpeed.toFixed(1)}→${(player.bulletSpeed + 1.5).toFixed(1)}`,
        'LEARNING': `経験値倍率 x${player.xpGainMultiplier.toFixed(2)}→x${(player.xpGainMultiplier + 0.15).toFixed(2)}`,
        'CRITICAL HIT': `会心率 ${Math.round(player.critChance * 100)}%→${Math.round((player.critChance + 0.05) * 100)}%`,
        'CRITICAL DAMAGE': `会心倍率 x${player.critDamage.toFixed(1)}→x${(player.critDamage + 0.5).toFixed(1)}`
    }[upg.name];
    const parts = [];
    if (n > 0) parts.push(`取得済み x${n}`);
    if (cur) parts.push(cur);
    return parts.join(' / ');
}

// 取得時の実変化量を記録して適用する。復活時の犠牲で
// 「上限で頭打ちだった分まで逆算して取得前より弱くなる」問題を防ぐ。
const SNAPSHOT_STATS = ['bulletCount','fireRate','damage','bulletSize','spread','pierce',
    'maxHp','agility','bulletSpeed','xpGainMultiplier','critChance','critDamage',
    'reflectCount','curveRate','shieldCount'];
function applyUpgrade(upg) {
    const before = {};
    SNAPSHOT_STATS.forEach(k => { before[k] = player[k]; });
    upg.apply();
    const deltas = {};
    SNAPSHOT_STATS.forEach(k => { if (player[k] !== before[k]) deltas[k] = player[k] - before[k]; });
    const record = Object.assign({}, upg, { _deltas: deltas });
    player.acquiredUpgrades.push(record);
    return record;
}
function sacrificeUpgrade(record) {
    if (record._deltas) {
        Object.keys(record._deltas).forEach(k => { player[k] -= record._deltas[k]; });
    } else if (record.sacrifice) {
        record.sacrifice();
    }
    // 下限・上限でクランプ（取得前より弱くならないように）
    player.bulletCount = Math.max(1, player.bulletCount);
    player.pierce = Math.max(0, player.pierce);
    player.fireRate = Math.min(20, Math.max(2, player.fireRate));
    player.agility = Math.min(1.0, Math.max(0.2, player.agility));
    player.maxHp = Math.max(50, player.maxHp);
    player.hp = Math.min(player.hp, player.maxHp);
    player.damage = Math.max(1, player.damage);
    player.bulletSize = Math.max(1, player.bulletSize);
    player.critChance = Math.max(0.05, player.critChance);
    player.critDamage = Math.max(1.5, player.critDamage);
    player.reflectCount = Math.max(1, player.reflectCount);
    player.shieldCount = Math.max(2, player.shieldCount);
    // ON/OFF型と進化フラグは、他に取得が残っていなければ戻す
    if (!player.acquiredUpgrades.some(u => u.name === 'INV PULSE')) player.hasInversionPulse = false;
    if (!player.acquiredUpgrades.some(u => u.name === 'EXPLOSION')) player.hasExplosionEnlarge = false;
    if (!player.acquiredUpgrades.some(u => u.name === 'CRIT EXPLOSION')) player.critExplosion = false;
    if (!player.acquiredUpgrades.some(u => u.name === 'STASIS PULSE')) player.stasisPulse = false;
    if (!player.acquiredUpgrades.some(u => u.name === 'DESPERATE CRIT')) player.desperateCrit = false;
}

// 取得済みビルドの表示（ポーズ／レベルアップ画面）
function updateBuildDisplay() {
    const doctrine = doctrinePool.find(d => d.id === player.doctrine);
    const counts = {};
    player.acquiredUpgrades.forEach(u => { counts[u.name] = (counts[u.name] || 0) + 1; });
    const list = Object.keys(counts).map(n => counts[n] > 1 ? `${n} x${counts[n]}` : n).join(' / ') || '-';
    const synergies = activeSynergyNames().join(' / ') || '-';
    const text =
        `LV ${player.level} / 弾数 ${player.bulletCount} / 連射 ${player.fireRate.toFixed(1)} / 威力 ${player.damage.toFixed(1)}` +
        ` / 会心 ${Math.round(player.critChance * 100)}% x${player.critDamage.toFixed(1)} / 貫通 ${player.pierce}` +
        `<br>DOCTRINE: ${doctrine ? doctrine.name : '-'} / SYNERGY: ${synergies}` +
        `<br>BUILD: ${list}`;
    ['buildDisplay', 'pauseBuildDisplay'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.innerHTML = text;
    });
}

// --- 色調変換関数 ---
// ボス戦中は強制的にグレー階調の色を返す
function getColor(originalColor, type = 'normal') {
    if (!isBossActive) return originalColor;

    // タイプに応じてグレーの色味を変える
    switch(type) {
        case 'player': return '#fff'; // プレイヤーは白
        case 'pBullet': return '#ccc'; // プレイヤー弾は明るいグレー
        case 'enemy': return '#888';  // 敵は中間グレー
        case 'boss': return '#fff';   // ボスは白（目立たせる）
        case 'eBullet': return '#555'; // 敵弾は暗いグレー
        case 'xp': return '#aaa';      // XPはやや明るいグレー
        case 'bg': return '#222';      // 背景（星など）
        case 'particle': return '#999';
        default: return '#888';
    }
}

function updateInputPosition(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    input.x = (clientX - rect.left) * (canvas.width / rect.width);
    input.y = (clientY - rect.top) * (canvas.height / rect.height);
}
window.addEventListener('mousemove', e => { if(gameState === 'playing') updateInputPosition(e.clientX, e.clientY); });
// タッチは相対ドラッグ: 最初のタッチ位置を基準に、指の移動量だけ自機が動く。
// 指の真下に自機が来ないので隠れないし、タッチした瞬間に跳ばない。
let touchAnchor = null;
window.addEventListener('touchmove', e => {
    // メニュー表示中はスクロールを止めない（止めるとスマホで下が見えない）
    if (gameState !== 'playing') return;
    e.preventDefault();
    if (!touchAnchor) return;
    const rect = canvas.getBoundingClientRect();
    const t = e.touches[0];
    input.x = touchAnchor.inputX + (t.clientX - touchAnchor.clientX) * (canvas.width / rect.width);
    input.y = touchAnchor.inputY + (t.clientY - touchAnchor.clientY) * (canvas.height / rect.height);
}, {passive: false});
window.addEventListener('touchend', () => { touchAnchor = null; });
window.addEventListener('touchcancel', () => { touchAnchor = null; });

function handleTap(clientX, clientY, isKeyboard = false) {
    if (gameState !== 'playing') return;

    // タップ座標をキャンバス座標へ変換（キーボード入力時は判定なし）
    let tapX = null, tapY = null;
    if (!isKeyboard) {
        const rect = canvas.getBoundingClientRect();
        tapX = (clientX - rect.left) * (canvas.width / rect.width);
        tapY = (clientY - rect.top) * (canvas.height / rect.height);
    }

    enemies.forEach(e => {
        if (e.isBoss && e.quickTap && e.quickTap.state === 'active') {
            const qte = e.quickTap;
            // 'TAP!' プロンプト付近をタップした場合のみ成功とする
            if (!isKeyboard) {
                const dx = tapX - qte.x;
                const dy = tapY - qte.y;
                const tapRadius = Math.max(qte.radius || 40, 40) + 10;
                if (dx * dx + dy * dy > tapRadius * tapRadius) return;
            }
            e.hp -= 800 * (bossDefeatedCount + 1);
            addDamageText(e, 800 * (bossDefeatedCount + 1), true);
            playSe('qte');
            e.quickTapSuccess = true; // For tutorial
            qte.state = 'cooldown';
            qte.timer = 180 + Math.random() * 120;
            
            triggerScreenShake(20, 30);
            triggerHitStop(10);
            screenInvertTimer = 8;
            
            const angle1 = Math.random() * Math.PI;
            const dist = 60;
            triggerSlash(
                e.x - Math.cos(angle1) * dist, e.y - Math.sin(angle1) * dist,
                e.x + Math.cos(angle1) * dist, e.y + Math.sin(angle1) * dist
            );
            const angle2 = angle1 + Math.PI/2 + (Math.random()-0.5);
            triggerSlash(
                e.x - Math.cos(angle2) * dist, e.y - Math.sin(angle2) * dist,
                e.x + Math.cos(angle2) * dist, e.y + Math.sin(angle2) * dist
            );
            
            createParticles(e.x, e.y, '#fff', 30);
            
            for(let i=0; i<3; i++) {
                pushParticle({
                    x: e.x + (Math.random()-0.5)*40, y: e.y + (Math.random()-0.5)*40,
                    vx: (Math.random()-0.5)*2, vy: (Math.random()-0.5)*2,
                    life: 1.0, size: 0, baseColor: '#fff', isText: true, text: 'SLASH!'
                });
            }
        }
    });
}

window.addEventListener('mousedown', e => {
    initSe();
    handleTap(e.clientX, e.clientY);
});
window.addEventListener('touchstart', e => {
    const t = e.touches[0];
    initSe();
    if (gameState !== 'playing') { touchAnchor = null; return; }
    touchAnchor = { clientX: t.clientX, clientY: t.clientY, inputX: input.x, inputY: input.y };
    handleTap(t.clientX, t.clientY);
});

window.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
        togglePause();
    }
    if (e.key === ' ' || e.code === 'Space') {
        if (gameState === 'playing') {
            handleTap(0, 0, true);
            e.preventDefault();
        }
    }
    const arrowMap = { ArrowUp: 'w', ArrowLeft: 'a', ArrowDown: 's', ArrowRight: 'd' };
    if (arrowMap[e.key]) {
        keys[arrowMap[e.key]] = true;
        e.preventDefault(); // ページスクロール防止
    } else if (keys.hasOwnProperty(e.key.toLowerCase())) {
        keys[e.key.toLowerCase()] = true;
    }
});
window.addEventListener('keyup', e => {
    const arrowMap = { ArrowUp: 'w', ArrowLeft: 'a', ArrowDown: 's', ArrowRight: 'd' };
    if (arrowMap[e.key]) {
        keys[arrowMap[e.key]] = false;
    } else if (keys.hasOwnProperty(e.key.toLowerCase())) {
        keys[e.key.toLowerCase()] = false;
    }
});


// タブを離れたら自動ポーズ＋キー状態リセット（BGM鳴りっぱなし・キー入りっぱなし防止）
function clearKeys() { Object.keys(keys).forEach(k => { keys[k] = false; }); }
document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
        clearKeys();
        touchAnchor = null;
        if (gameState === 'playing') togglePause();
    }
});
window.addEventListener('blur', () => {
    clearKeys();
    touchAnchor = null;
    if (gameState === 'playing') togglePause();
});

function startGame(tutorial = false) {
    closeHomePanels();
    document.getElementById('startMenu').style.display = 'none';
    clearRunSave();
    resetGameData();
    if (tutorial) {
        isTutorialMode = true;
        tutorialStep = 0;
        tutorialTimer = 0;
        timeToNextBoss = 999999; // チュートリアル中は自然にボスを出さない
        if (tutorialSteps[0].action) tutorialSteps[0].action();
    }

    initSe();
    const bgmSelect = document.getElementById('bgmSelect');
    settings.bgm = bgmSelect.value;
    saveGameData();
    bgm.src = bgmSelect.value;
    bgm.volume = bgmVolume;
    playBgm();

    gameState = 'playing';
    loop();
}
function resetGame() {
    document.getElementById('gameOverMenu').style.display = 'none';
    document.getElementById('pauseMenu').style.display = 'none';
    clearRunSave();
    resetGameData(); // 内部でbgm.pause()が呼ばれる

    // BGMを再度選択して再生
    const bgmSelect = document.getElementById('bgmSelect');
    bgm.src = bgmSelect.value;
    // updateVolumeを呼び出して音量とミュート状態を正しく適用する
    updateVolume(bgmVolume, bgm.muted);
    playBgm();

    gameState = 'playing';
    loop();
}
function resetGameData() {
    bgm.pause();

    player.x = canvas.width/2; player.y = canvas.height - 50;
    player.hp = 100; player.maxHp = 100;
    player.level = 1; player.xp = 0; player.nextLevelXp = 10;
    player.bulletCount = 1; player.fireRate = 20;
    player.damage = 15; player.bulletSize = 3; player.spread = 0.1; player.pierce = 0;
    player.bulletSpeed = 5; player.agility = 0.2; player.xpGainMultiplier = 1.0; player.critChance = 0.05; player.critDamage = 1.5;
    player.doctrine = null; player.doctrineKillCount = 0;
    player.hasInversionPulse = false; player.hasExplosionEnlarge = false; player.shotCount = 0;
    player.reflectCount = 1; player.curveRate = 0.04; player.shieldCount = 2;
    player.critExplosion = false; player.stasisPulse = false; player.desperateCrit = false;
    player.nextExplosiveShot = Math.floor(3 + Math.random() * 8);
    player.acquiredUpgrades = [];
    player.canRevive = true;
    player.invincibilityTimer = 0;
    bullets = []; enemies = []; particles = []; particleTextCount = 0; xpGems = []; enemyBullets = []; cachedBoss = null;
    score = 0; shards = 0; frameCount = 0; runStartFrame = 0; gameTimeDifficulty = 0;
    curseLevel = 0; grazeBonus = 0; grazeCount = 0; lastDamageFrame = 0; runInterrupted = false;
    pendingLevelUps = 0; pendingBossRewards = 0; bossWarningPlayed = false;
    nextFormationFrame = 60 * 30; formationNotice = ''; formationNoticeTimer = 0;
    newRecordThisRun = false;
    bestScoreBeforeRun = records.highScore;
    pendingScoreEntry = null;
    submittedScoreThisRun = -1;
    submittedEntryKey = null;
    input.x = canvas.width / 2; input.y = canvas.height - 50;
    clearKeys();
    currentEnvironment = null; pendingEnvironment = null; nextEnvironmentFrame = 60 * 25; meteors = [];
    runStats = createRunStats();
    isTutorialMode = false;
    tutorialStep = 0;
    tutorialTimer = 0;
    // ボス関連リセット
    isBossActive = false; bossDefeatedCount = 0; timeToNextBoss = bossIntervalFrames(); bossWarningTimer = 0;
    pulseTimer = 0; nextPulseTime = 0;
    resetBossEffects();
    updateUI();
}

// ボス戦エフェクトの切り替え
function setBossEffects(active) {
    const container = document.getElementById('gameContainer');
    const warning = document.getElementById('bossWarning');
    if (active) {
        canvas.style.backgroundColor = '#111'; // 少し明るい黒
        container.style.setProperty('--glow-color', 'rgba(255, 255, 255, 0.3)');
        warning.style.display = 'none'; // 警告は消す
        triggerScreenShake(15, 60);
    } else {
        canvas.style.backgroundColor = '#000';
        container.style.setProperty('--glow-color', 'rgba(0, 255, 255, 0.2)');
        warning.style.display = 'none';
    }
}
function resetBossEffects() { setBossEffects(false); }

const environmentNames = {
    meteor: 'METEOR SHOWER', gravity: 'GRAVITY SHIFT', repair: 'REPAIR FIELD',
    nebula: 'BONUS NEBULA (XP x2)', slow: 'SLOW FIELD'
};
function startEnvironmentEvent() {
    if (isBossActive || isTutorialMode) return;
    const roll = Math.random();
    const type = roll < 0.30 ? 'meteor' : roll < 0.55 ? 'gravity'
        : roll < 0.75 ? 'repair' : roll < 0.90 ? 'nebula' : 'slow';
    // いきなり始まらず、3秒前に予告する
    pendingEnvironment = { type, timer: 60 * 3 };
}
function activateEnvironmentEvent(type) {
    currentEnvironment = {
        type,
        timer: type === 'repair' ? 60 * 10 : 60 * 12,
        x: type === 'repair' ? 35 + Math.random() * (canvas.width - 70) : 0,
        y: type === 'repair' ? 110 + Math.random() * 120 : 0,
        drift: type === 'gravity' ? (Math.random() < 0.5 ? -1 : 1) * (1.2 + Math.random() * 0.8) : 0
    };
    meteors = [];
}

function updateEnvironmentEvent() {
    if (pendingEnvironment) {
        if (isBossActive) { pendingEnvironment = null; }
        else {
            pendingEnvironment.timer -= dtScale;
            if (pendingEnvironment.timer <= 0) {
                activateEnvironmentEvent(pendingEnvironment.type);
                pendingEnvironment = null;
            }
        }
    }
    if (!currentEnvironment && !pendingEnvironment && frameCount >= nextEnvironmentFrame && !isBossActive && !isTutorialMode) {
        startEnvironmentEvent();
    }
    if (!currentEnvironment) return;

    currentEnvironment.timer -= dtScale;
    if (currentEnvironment.type === 'gravity') {
        input.x += currentEnvironment.drift * dtScale;
    } else if (currentEnvironment.type === 'repair') {
        const dx = player.x - currentEnvironment.x;
        const dy = player.y - currentEnvironment.y;
        if (Math.sqrt(dx * dx + dy * dy) < 28 && everyFrames(20)) {
            healPlayer(2);
            createParticles(player.x, player.y, '#0f0', 2);
        }
    } else if (currentEnvironment.type === 'meteor') {
        if (everyFrames(14)) {
            meteors.push({
                x: Math.random() * canvas.width,
                y: -10,
                vx: (Math.random() - 0.5) * 1.2,
                vy: 3.5 + Math.random() * 1.8,
                size: 5 + Math.random() * 5
            });
        }
    } else if (currentEnvironment.type === 'nebula' && everyFrames(6)) {
        pushParticle({
            x: Math.random() * canvas.width, y: Math.random() * canvas.height,
            vx: 0, vy: 0.4, life: 0.8, size: 2, baseColor: '#c77dff'
        });
    }

    for (let i = meteors.length - 1; i >= 0; i--) {
        const m = meteors[i];
        m.x += m.vx * dtScale;
        m.y += m.vy * dtScale;
        if (rectIntersect(player.x, player.y, 6, m.x, m.y, m.size, m.size)) {
            applyPlayerDamage(10);
            triggerScreenShake(6, 10);
            triggerShockwave(m.x, m.y);
            createParticles(m.x, m.y, '#f80', 10);
            swapRemove(meteors, i);
        } else if (m.y > canvas.height + 20) {
            swapRemove(meteors, i);
        }
    }

    if (currentEnvironment.timer <= 0 || isBossActive) {
        currentEnvironment = null;
        meteors = [];
        nextEnvironmentFrame = frameCount + 60 * (22 + Math.random() * 16);
    }
}

function drawEnvironmentEvent() {
    if (currentEnvironment && currentEnvironment.type === 'nebula') {
        ctx.fillStyle = 'rgba(150, 80, 255, 0.10)';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    if (currentEnvironment && currentEnvironment.type === 'slow') {
        ctx.fillStyle = 'rgba(60, 120, 255, 0.12)';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    if (!currentEnvironment) return;
    if (currentEnvironment.type === 'gravity') {
        ctx.fillStyle = 'rgba(255, 235, 59, 0.1)';
        for (let y = 20; y < canvas.height; y += 24) {
            const x = currentEnvironment.drift > 0 ? 8 : canvas.width - 8;
            ctx.fillRect(x, y, currentEnvironment.drift > 0 ? 10 : -10, 2);
        }
    } else if (currentEnvironment.type === 'repair') {
        ctx.strokeStyle = 'rgba(0, 255, 120, 0.8)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(currentEnvironment.x, currentEnvironment.y, 28 + Math.sin(frameCount * 0.08) * 3, 0, Math.PI * 2);
        ctx.stroke();
        ctx.fillStyle = 'rgba(0, 255, 120, 0.15)';
        ctx.fillRect(currentEnvironment.x - 3, currentEnvironment.y - 12, 6, 24);
        ctx.fillRect(currentEnvironment.x - 12, currentEnvironment.y - 3, 24, 6);
    }

    ctx.fillStyle = '#f80';
    meteors.forEach(m => {
        ctx.fillRect(m.x - m.size / 2, m.y - m.size / 2, m.size, m.size);
        ctx.fillStyle = 'rgba(255, 235, 59, 0.7)';
        ctx.fillRect(m.x - 1, m.y - m.size, 2, m.size);
        ctx.fillStyle = '#f80';
    });
}


function loop(timestamp) {
    if (gameState !== 'playing') {
        lastFrameTimestamp = null;
        return;
    }
    requestAnimationFrame(loop);

    // delta time（秒）。タブ復帰等の大きな跳びは 0.05 秒でクランプする
    let dt;
    if (typeof timestamp === 'number' && lastFrameTimestamp !== null) {
        dt = (timestamp - lastFrameTimestamp) / 1000;
        lastFrameTimestamp = timestamp;
    } else {
        dt = 1 / 60;
        lastFrameTimestamp = typeof timestamp === 'number' ? timestamp : null;
    }
    dt = Math.min(Math.max(dt, 0), 0.05);
    dtScale = dt * 60;

    ctx.save();
    updateScreenShake();

    // 背景色もボス戦かどうかで変える
    ctx.fillStyle = isBossActive ? '#111' : '#000';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    if (hitStopTimer > 0) {
        hitStopTimer -= dtScale;
    } else {
        updateGameLogic();
        updateTutorial();
    }
    drawGame();
    drawShockwaves();
    
    // 画面反転演出 (描画の最後に適用)
    if ((screenInvertTimer > 0 || pulseTimer > 0) && settings.invert > 0) {
        ctx.globalCompositeOperation = 'difference';
        ctx.globalAlpha = settings.invert;
        ctx.fillStyle = 'white';
        ctx.fillRect(-50, -50, canvas.width + 100, canvas.height + 100);
        ctx.globalAlpha = 1.0;
        ctx.globalCompositeOperation = 'source-over';
        if (screenInvertTimer > 0) screenInvertTimer -= dtScale;
    }

    ctx.restore();
    
    if (Math.floor((frameCount + dtScale) / 60) !== Math.floor(frameCount / 60)) gameTimeDifficulty++;
    frameCount += dtScale;
}

function updateGameLogic() {
    // Keyboard input
    if (keys.w) input.y -= 5 * dtScale;
    if (keys.a) input.x -= 5 * dtScale;
    if (keys.s) input.y += 5 * dtScale;
    if (keys.d) input.x += 5 * dtScale;

    // Gamepad input
    const gamepads = navigator.getGamepads();
    if (gamepads[0]) {
        const gamepad = gamepads[0];
        const deadzone = 0.2;
        if (Math.abs(gamepad.axes[0]) > deadzone) {
            input.x += gamepad.axes[0] * 5 * dtScale;
        }
        if (Math.abs(gamepad.axes[1]) > deadzone) {
            input.y += gamepad.axes[1] * 5 * dtScale;
        }
    }
    updateEnvironmentEvent();
    grazeBonus = Math.max(0, grazeBonus - dtScale * 0.0006); // グレイズ倍率はゆっくり減衰
    if (!isTutorialMode && everyFrames(300)) saveRunState(); // 中断セーブ（5秒ごと）
    if (runMode === 'timeAttack' && !isTutorialMode
        && frameCount - runStartFrame >= TIME_ATTACK_FRAMES && player.hp > 0) {
        finishRun(true);
        return;
    }

    // Clamp input to screen
    input.x = Math.max(0, Math.min(canvas.width, input.x));
    input.y = Math.max(0, Math.min(canvas.height, input.y));

    const slowFieldFactor = (currentEnvironment && currentEnvironment.type === 'slow') ? 0.65 : 1;
    const agilityFactor = (1 - Math.pow(1 - player.agility, dtScale)) * slowFieldFactor;
    player.x += (input.x - player.x) * agilityFactor;
    player.y += (input.y - player.y) * agilityFactor;
    player.x = Math.max(player.w, Math.min(canvas.width - player.w, player.x));
    player.y = Math.max(player.h, Math.min(canvas.height - player.h, player.y));

    stars.forEach(star => {
        star.y += (star.speed + (gameTimeDifficulty * 0.02)) * dtScale;
        if(star.y > canvas.height) { star.y = 0; star.x = Math.random() * canvas.width; }
    });

    // --- 攻撃速度計算 (背水の陣) ---
    let effectiveFireRate = player.fireRate;
    if (player.doctrine === 'lastStand') {
        const hpRatio = player.hp / player.maxHp;
        effectiveFireRate = player.fireRate * (0.4 + 0.6 * hpRatio); // HP低で最大2.5倍速
    }
    if (everyFrames(Math.max(1, Math.floor(effectiveFireRate)))) spawnPlayerBullets();

    // --- 反転の衝動管理 ---
    if (!isBossActive && player.hasInversionPulse) {
        if (pulseTimer <= 0) {
            if (nextPulseTime === 0) {
                nextPulseTime = frameCount + 300 + Math.random() * 1200;
            }
            if (frameCount >= nextPulseTime) {
                pulseTimer = 900; // 15秒
                nextPulseTime = frameCount + 900 + 600 + Math.random() * 1800;
            }
        }
    }
    if (pulseTimer > 0) pulseTimer -= dtScale;

    // --- ボス出現管理 ---
    const storm = stormLevel(); // フレーム内で1回だけ計算して使い回す
    if (!isBossActive) {
        timeToNextBoss -= dtScale;
        if (timeToNextBoss <= 180 && timeToNextBoss > 0) { // 残り3秒で警告
             const warning = document.getElementById('bossWarning');
             warning.style.display = 'block';
             warning.style.animation = settings.flash > 0 ? '' : 'none';
             if (!bossWarningPlayed) { bossWarningPlayed = true; playSe('bossWarning'); }
        }
        if (timeToNextBoss <= 0) {
            spawnBoss();
            // STORM LEVEL 3以降はボス2体同時出現を混ぜる
            if (!isTutorialMode && storm >= 3 && Math.random() < 0.35) {
                spawnBoss({ additional: true, xOffset: Math.random() < 0.5 ? -55 : 55 });
                formationNotice = 'DOUBLE BOSS!';
                formationNoticeTimer = 60 * 2.5;
            }
        }
        // ボスがいない時だけ雑魚スポーン。
        // 出現間隔の下限はSTORM LEVEL・呪い・オーバードライブで段階的に下げる。
        const spawnFloor = Math.max(7, 18 - (storm - 1) * 3 - curseLevel - Math.floor(overdriveMinutes() / 5));
        const spawnRate = Math.max(spawnFloor, 60 - gameTimeDifficulty * 0.6);
        if (everyFrames(Math.floor(spawnRate))) {
            if (!isTutorialMode) spawnEnemy();
        }
        // 編隊出現（序盤25〜40秒ごと、フェーズが上がるほど頻繁に）
        if (!isTutorialMode && frameCount >= nextFormationFrame) {
            spawnFormation();
            const baseGap = Math.max(12, 25 - (storm - 1) * 4);
            nextFormationFrame = frameCount + 60 * (baseGap + Math.random() * 15);
        }
    }

    if (formationNoticeTimer > 0) formationNoticeTimer -= dtScale;
    updateEntities();
    checkCollisions();
    if (everyFrames(6)) updateUI(); // HUD文字列生成は6フレームに1回で十分
    if (gameState === 'playing' && !isBossActive && pendingLevelUps === 0 && pendingBossRewards > 0 && player.hp > 0) {
        showBossRewardMenu();
    }
    
    if (player.invincibilityTimer > 0) player.invincibilityTimer -= dtScale;

    if (player.hp <= 0 && gameState === 'playing') {
        finishRun(false);
    }
}

// ラン終了（死亡／タイムアタック時間切れ共通）
function finishRun(timeUp) {
    if (gameState !== 'playing') return;
    gameState = 'gameover';
    document.getElementById('upgradeMenu').style.display = 'none';
    clearRunSave();
    const survivalFrames = frameCount - runStartFrame;
    if (runMode === 'timeAttack') {
        newRecordThisRun = score > (records.timeAttackBest || 0);
        records.timeAttackBest = Math.max(records.timeAttackBest || 0, score);
    } else {
        newRecordThisRun = score > bestScoreBeforeRun;
        if (score >= records.highScore) records.bestBuild = buildSummary();
        records.highScore = Math.max(records.highScore, score);
        records.longestSurvivalFrames = Math.max(records.longestSurvivalFrames, survivalFrames);
        records.maxLevel = Math.max(records.maxLevel, player.level);
    }
    saveGameData();
    updateStartMenuRecords();
    const newRecordEl = document.getElementById('newRecordDisplay');
    if (newRecordEl) newRecordEl.style.display = newRecordThisRun ? 'block' : 'none';
    document.querySelector('#gameOverDefault h1').innerText = timeUp ? 'TIME UP!' : 'GAME OVER';
    document.getElementById('finalScoreScore').innerText = "SCORE: " + formatScore(score);
    document.getElementById('finalScoreBoss').innerText = "BOSS DEFEATED: " + bossDefeatedCount;
    updateFinalResultDetails();
    // 送信部門に合わせてランキング表示を切り替える
    setRankingView(runMode === 'timeAttack' ? 'timeAttack' : 'season');
    prepareScoreSubmit(survivalFrames);
    const reviveBtn = document.getElementById('reviveButton');
    if (!timeUp && player.canRevive && player.acquiredUpgrades.length > 0) {
        reviveBtn.style.display = 'inline-block';
    } else {
        reviveBtn.style.display = 'none';
    }
    document.getElementById('gameOverMenu').style.display = 'flex';
    resetBossEffects();
}

function drawBossBackground() {
    const gridSize = 20;
    const speed = 0.5;
    ctx.strokeStyle = '#333';
    ctx.lineWidth = 1;
    
    // 描画負荷を少しでも下げるためにパスをまとめる
    ctx.beginPath();
    
    const offsetX = (frameCount * speed) % gridSize;
    for (let x = -offsetX; x < canvas.width; x += gridSize) {
        ctx.moveTo(x, 0);
        ctx.lineTo(x, canvas.height);
    }
    
    const offsetY = (frameCount * speed * 1.5) % gridSize;
    for (let y = -offsetY; y < canvas.height; y += gridSize) {
        ctx.moveTo(0, y);
        ctx.lineTo(canvas.width, y);
    }
    ctx.stroke();
}

function drawPlayer(x, y, alpha = 1.0) {
    if (player.invincibilityTimer > 0 && settings.flash > 0 && Math.floor(frameCount / 5) % 2 === 0) return;

    const w = player.w;
    const h = player.h;
    const color = getColor(player.baseColor, 'player');
    ctx.save();
    ctx.globalAlpha = alpha;

    // Rocket body
    ctx.fillStyle = color;
    ctx.fillRect(x - w / 4, y - h / 4, w / 2, h / 2 + 2);
    
    // Nose cone
    ctx.beginPath();
    ctx.moveTo(x, y - h / 4 - 4);
    ctx.lineTo(x - w / 4, y - h / 4);
    ctx.lineTo(x + w / 4, y - h / 4);
    ctx.fill();
    
    // Side fins
    ctx.fillRect(x - w / 2, y + h / 4, w / 4, h / 4);
    ctx.fillRect(x + w / 4, y + h / 4, w / 4, h / 4);
    
    // Engine flame
    if (alpha > 0.5 && frameCount % 4 < 2) {
        ctx.fillStyle = '#f80';
        ctx.fillRect(x - 1, y + h / 2, 2, 3);
    }
    
    ctx.restore();
}

function drawGame() {
    // ボス戦かどうかで背景描画を切り替え
    if (isBossActive) {
        drawBossBackground();
    } else {
        stars.forEach(s => {
            ctx.fillStyle = getColor(s.baseColor, 'bg');
            ctx.fillRect(s.x, s.y, 1, 1);
        });
    }
    drawEnvironmentEvent();

    // プレイヤー
    drawPlayer(player.x, player.y);

    if (player.doctrine === 'shield') {
        ctx.fillStyle = getColor('#0ff', 'player');
        for (const sp of shieldPositions()) {
            ctx.fillRect(sp.x - 4, sp.y - 4, 8, 8);
        }
    }
    // 残像はボス戦中は表示しない（視認性のため）
    if (!isBossActive) {
        drawPlayer(player.x, player.y + 5, 0.3);
    }

    // プレイヤー弾
    ctx.fillStyle = getColor('#ffeb3b', 'pBullet');
    bullets.forEach(b => ctx.fillRect(b.x - b.size/2, b.y - b.size/2, b.size, b.size));

    // 敵弾
    ctx.fillStyle = getColor('#f0f', 'eBullet');
    enemyBullets.forEach(b => ctx.fillRect(b.x - 2, b.y - 2, 4, 4));

    // 敵とボス
    enemies.forEach(e => {
        // ボスか雑魚かで色タイプを変える
        const colorType = e.isBoss ? 'boss' : 'enemy';
        let drawColor = getColor(e.baseColor, colorType);
        
        // 突撃準備中の敵は色を点滅させる (ボス戦以外)
        if (!isBossActive && e.isCharger && e.chargeTimer > 0 && settings.flash > 0 && Math.floor(e.chargeTimer/10) % 2 === 0) {
             drawColor = '#fff'; // 点滅色
        }
        if (e.enemyType === 'sniper' && e.aimTimer > 0 && settings.flash > 0 && Math.floor(e.aimTimer / 8) % 2 === 0) {
            drawColor = '#fff';
        }

        ctx.fillStyle = drawColor;
        if (e.isRare || e.enemyType === 'guardian') {
            ctx.beginPath();
            ctx.arc(e.x, e.y, e.w/2, 0, Math.PI * 2);
            ctx.fill();
        } else {
            ctx.fillRect(e.x - e.w/2, e.y - e.h/2, e.w, e.h);
        }
        
        // 顔（ボス戦中は少し暗く）
        ctx.fillStyle = isBossActive ? '#333' : '#000';
        ctx.fillRect(e.x - e.w/5, e.y - e.h/4, e.w/12, e.h/4);
        ctx.fillRect(e.x + e.w/12, e.y - e.h/4, e.w/12, e.h/4);
        if (e.isBoss && e.bossName) {
            ctx.strokeStyle = '#fff';
            ctx.lineWidth = 2;
            if (e.bossType === 'laser') {
                ctx.beginPath();
                ctx.moveTo(e.x - e.w * 0.42, e.y);
                ctx.lineTo(e.x + e.w * 0.42, e.y);
                ctx.stroke();
            } else if (e.bossType === 'summoner') {
                for (let i = 0; i < 3; i++) {
                    const a = frameCount * 0.04 + i * Math.PI * 2 / 3;
                    ctx.fillRect(e.x + Math.cos(a) * e.w * 0.45 - 3, e.y + Math.sin(a) * e.h * 0.45 - 3, 6, 6);
                }
            } else if (e.bossType === 'storm') {
                ctx.beginPath();
                ctx.moveTo(e.x - e.w * 0.3, e.y - e.h * 0.3);
                ctx.lineTo(e.x + e.w * 0.3, e.y + e.h * 0.3);
                ctx.moveTo(e.x + e.w * 0.3, e.y - e.h * 0.3);
                ctx.lineTo(e.x - e.w * 0.3, e.y + e.h * 0.3);
                ctx.stroke();
            }
            ctx.fillStyle = '#fff';
            ctx.font = 'bold 8px "M PLUS 1 Code"';
            ctx.textAlign = 'center';
            ctx.fillText(e.bossName, e.x, e.y + e.h / 2 + 10);
            ctx.textAlign = 'left';
        }

        // レア敵（シルクハット）の追加装飾
        if (e.isRare) {
            ctx.fillStyle = isBossActive ? '#444' : '#333';
            // つば
            ctx.fillRect(e.x - e.w * 0.7, e.y - e.h * 0.5, e.w * 1.4, e.h * 0.15);
            // 山
            ctx.fillRect(e.x - e.w * 0.4, e.y - e.h * 1.0, e.w * 0.8, e.h * 0.6);
        }
        if (e.enemyType === 'splitter') {
            ctx.strokeStyle = isBossActive ? '#ccc' : '#ffeb3b';
            ctx.lineWidth = 1;
            ctx.strokeRect(e.x - e.w/2 + 3, e.y - e.h/2 + 3, e.w - 6, e.h - 6);
        }
        if (e.enemyType === 'guardian') {
            ctx.strokeStyle = isBossActive ? '#aaa' : '#0ff';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.arc(e.x, e.y, 38 + Math.sin(frameCount * 0.08) * 2, 0, Math.PI * 2);
            ctx.stroke();
        }
        if (e.enemyType === 'aegis' && e.shieldHp > 0) {
            ctx.strokeStyle = isBossActive ? '#ddd' : '#b39ddb';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.arc(e.x, e.y, e.w * 0.75 + Math.sin(frameCount * 0.1) * 1.5, 0, Math.PI * 2);
            ctx.stroke();
        }
        if (e.enemyType === 'jammer') {
            ctx.strokeStyle = isBossActive ? '#bbb' : '#ff8a65';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.arc(e.x, e.y, 55 * (1 - Math.max(0, e.jamTimer) / 150 * 0.3), 0, Math.PI * 2);
            ctx.stroke();
        }
        if (e.enemyType === 'seeker') {
            ctx.fillStyle = isBossActive ? '#fff' : '#f48fb1';
            ctx.fillRect(e.x - 2, e.y - e.h / 2 - 4, 4, 4);
        }
        if (e.enemyType === 'sniper' && e.aimTimer > 0) {
            ctx.beginPath();
            ctx.moveTo(e.x, e.y);
            ctx.lineTo(player.x, player.y);
            ctx.strokeStyle = `rgba(255, 235, 59, ${0.15 + (60 - e.aimTimer) / 120})`;
            ctx.lineWidth = 1;
            ctx.stroke();
        }
        
        // --- タイミングコアの描画 ---
        if (e.isBoss && e.timingCore.state !== 'inactive' && e.timingCore.state !== 'cooldown') {
            const core = e.timingCore;
            ctx.beginPath();
            ctx.arc(core.x, core.y, core.radius, 0, Math.PI * 2);
            if (core.state === 'active') {
                ctx.fillStyle = `rgba(255, 255, 255, ${0.5 + Math.sin(frameCount*0.5)*0.5})`;
                ctx.strokeStyle = '#fff';
                ctx.lineWidth = 3;
            } else { // charging
                ctx.fillStyle = 'rgba(255, 255, 255, 0.2)';
                ctx.strokeStyle = `rgba(255, 255, 255, ${Math.floor(frameCount/5)%2 ? 0.8 : 0.3})`;
                ctx.lineWidth = 2;
            }
            ctx.fill();
            ctx.stroke();
        }

        // --- レーザーの描画 ---
        if (e.isBoss) {
            if (e.laserState === 'aiming') {
                ctx.beginPath();
                ctx.moveTo(e.x, e.y);
                ctx.lineTo(e.laserTargetX, e.laserTargetY);
                ctx.strokeStyle = `rgba(255, 255, 255, ${Math.floor(frameCount/3)%2 ? 0.5 : 0.2})`;
                ctx.lineWidth = 1;
                ctx.stroke();
            } else if (e.laserState === 'firing') {
                const dx = e.laserTargetX - e.x;
                const dy = e.laserTargetY - e.y;
                const len = Math.sqrt(dx*dx + dy*dy);
                const endX = e.x + (dx/len) * 1000;
                const endY = e.y + (dy/len) * 1000;

                ctx.beginPath();
                ctx.moveTo(e.x, e.y);
                ctx.lineTo(endX, endY);
                ctx.strokeStyle = 'rgba(255, 255, 255, 0.8)';
                ctx.lineWidth = 8 + Math.sin(e.laserTimer * 0.2) * 6;
                ctx.stroke();
                // さらに中心線を足してコアっぽさを出す
                ctx.strokeStyle = '#fff';
                ctx.lineWidth = 2;
                ctx.stroke();
            }
        }
    });

    // ボスHPバー（フェーズ2の境界に目盛り）
    const boss = currentBoss();
    if (boss && boss.maxHp > 0) {
        const barW = canvas.width - 40;
        const barX = 20, barY = 40;
        const ratio = Math.max(0, Math.min(1, boss.hp / boss.maxHp));
        ctx.fillStyle = 'rgba(0, 0, 0, 0.7)';
        ctx.fillRect(barX - 1, barY - 1, barW + 2, 8);
        ctx.fillStyle = boss.phase2 ? '#f00' : '#fff';
        ctx.fillRect(barX, barY, barW * ratio, 6);
        ctx.fillStyle = '#ffeb3b';
        ctx.fillRect(barX + barW / 2, barY - 1, 1, 8); // 50%目盛り
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = 1;
        ctx.strokeRect(barX, barY, barW, 6);
        ctx.fillStyle = '#fff';
        ctx.font = 'bold 8px "M PLUS 1 Code"';
        ctx.textAlign = 'center';
        ctx.fillText(`${boss.bossName}${boss.phase2 ? ' - PHASE 2' : ''}  ${Math.ceil(Math.max(0, boss.hp))}/${Math.ceil(boss.maxHp)}`,
            canvas.width / 2, barY - 3);
        ctx.textAlign = 'left';
    }

    ctx.fillStyle = getColor('#0f0', 'xp');
    xpGems.forEach(g => {
        const gemSize = g.size || 4;
        ctx.fillRect(g.x - gemSize / 2, g.y - gemSize / 2, gemSize, gemSize);
    });

    particles.forEach(p => {
        ctx.globalAlpha = p.life;
        if (p.isText) {
            ctx.fillStyle = p.textColor || '#fff';
            ctx.font = `bold ${p.fontSize || 12}px "M PLUS 1 Code"`;
            ctx.textAlign = 'center';
            ctx.fillText(p.text, p.x, p.y);
            ctx.textAlign = 'left';
        } else {
            ctx.fillStyle = getColor(p.baseColor, 'particle');
            ctx.fillRect(p.x, p.y, p.size, p.size);
        }
    });
    ctx.globalAlpha = 1.0;

    // --- スラッシュエフェクトの描画 ---
    for (let i = slashes.length - 1; i >= 0; i--) {
        const s = slashes[i];
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = 4 * s.life;
        ctx.beginPath();
        ctx.moveTo(s.x1, s.y1);
        ctx.lineTo(s.x2, s.y2);
        ctx.stroke();
        s.life -= 0.05 * dtScale;
        if (s.life <= 0) swapRemove(slashes, i);
    }

    // --- Quick Tap (QTE) UIの描画 ---
    enemies.forEach(e => {
        if (e.isBoss && e.quickTap && e.quickTap.state === 'active') {
            const qte = e.quickTap;
            const progress = qte.timer / 100; // 1.0 -> 0
            
            ctx.strokeStyle = '#fff';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.arc(qte.x, qte.y, 10 + progress * 40, 0, Math.PI * 2);
            ctx.stroke();
            
            ctx.fillStyle = '#fff';
            ctx.font = 'bold 16px "M PLUS 1 Code"';
            ctx.textAlign = 'center';
            ctx.fillText('TAP! or SPACE!', qte.x, qte.y + 6);
        }
    });

    // --- ボス戦時のビネットエフェクト ---
    if (isBossActive) drawVignette();
}

// ビネットは強さを0.05刻みに量子化し、オフスクリーン画像を使い回す
// （毎フレームのグラデーション生成＋全画面塗りを避ける）
const vignetteCache = new Map();
function drawVignette() {
    const strength = Math.round((0.4 + Math.sin(frameCount * 0.03) * 0.3) * 20) / 20; // 0.1 to 0.7
    const key = canvas.width + 'x' + canvas.height + ':' + strength;
    let img = vignetteCache.get(key);
    if (!img) {
        img = document.createElement('canvas');
        img.width = canvas.width;
        img.height = canvas.height;
        const g = img.getContext('2d');
        const gradient = g.createRadialGradient(
            canvas.width / 2, canvas.height / 2, canvas.width / 3,
            canvas.width / 2, canvas.height / 2, canvas.width / 1.2
        );
        gradient.addColorStop(0, 'rgba(0, 0, 0, 0)');
        gradient.addColorStop(1, `rgba(0, 0, 0, ${strength})`);
        g.fillStyle = gradient;
        g.fillRect(0, 0, canvas.width, canvas.height);
        if (vignetteCache.size >= 32) vignetteCache.clear();
        vignetteCache.set(key, img);
    }
    ctx.drawImage(img, 0, 0);
}

function updateEntities() {
    const slowFactor = (pulseTimer > 0 ? 0.5 : 1.0)
        * ((currentEnvironment && currentEnvironment.type === 'slow') ? 0.6 : 1.0);
    const step = slowFactor * dtScale; // スロー効果込みの実時間ステップ
    const bulletPressure = enemyBulletPressure(); // 一般敵の弾幕の濃さ（プレイヤーの強さ比例）
    compactInPlace(enemies, e => !e.dead);
    const enemyFireFloor = Math.max(9, 20 - (stormLevel() - 1) * 3 - curseLevel); // 敵ごとに再計算しない
    for (let i = bullets.length - 1; i >= 0; i--) {
        let b = bullets[i];
        
        if (player.doctrine === 'curve') {
            const angle = player.curveRate * dtScale;
            const nx = b.vx * Math.cos(angle) - b.vy * Math.sin(angle);
            const ny = b.vx * Math.sin(angle) + b.vy * Math.cos(angle);
            b.vx = nx; b.vy = ny;
        }

        b.x += b.vx * dtScale; b.y += b.vy * dtScale;

        if (player.doctrine === 'reflect' && (b.reflectsLeft === undefined ? player.reflectCount : b.reflectsLeft) > 0) {
            if (b.x < 0 || b.x > canvas.width) {
                b.vx *= -1;
                b.x = Math.max(0, Math.min(canvas.width, b.x));
                b.reflectsLeft = (b.reflectsLeft === undefined ? player.reflectCount : b.reflectsLeft) - 1;
            } else if (b.y < 0 || b.y > canvas.height) {
                b.vy *= -1;
                b.y = Math.max(0, Math.min(canvas.height, b.y));
                b.reflectsLeft = (b.reflectsLeft === undefined ? player.reflectCount : b.reflectsLeft) - 1;
            }
        }

        if (b.y < -50 || b.x < -50 || b.x > canvas.width + 50 || b.y > canvas.height + 50) swapRemove(bullets, i);
    }
    for (let i = enemyBullets.length - 1; i >= 0; i--) {
        let b = enemyBullets[i];
        if (b.homing && b.homingTimer > 0) {
            b.homingTimer -= step;
            const speed = Math.hypot(b.vx, b.vy) || 1;
            const cur = Math.atan2(b.vy, b.vx);
            const want = Math.atan2(player.y - b.y, player.x - b.x);
            let turn = want - cur;
            while (turn > Math.PI) turn -= Math.PI * 2;
            while (turn < -Math.PI) turn += Math.PI * 2;
            const maxTurn = 0.022 * step;
            const next = cur + Math.max(-maxTurn, Math.min(maxTurn, turn));
            b.vx = Math.cos(next) * speed;
            b.vy = Math.sin(next) * speed;
        }
        b.x += b.vx * step; b.y += b.vy * step;
        if (b.y > canvas.height + 10 || b.x < -10 || b.x > canvas.width + 10) swapRemove(enemyBullets, i);
    }

    if (pulseTimer > 0 && player.stasisPulse && everyFrames(30)) {
        enemies.forEach(e => {
            if (e.dead) return;
            e.hp -= player.damage * 0.5;
            if (e.hp <= 0) killEnemy(e);
        });
    }
    for (let i = enemies.length - 1; i >= 0; i--) {
        let e = enemies[i];
        if (e.dead) continue;
        
        if (e.isBoss) {
            // HP50%以下でフェーズ2: 速く・激しくなる
            if (!e.phase2 && e.maxHp > 0 && e.hp <= e.maxHp / 2) {
                e.phase2 = true;
                triggerScreenShake(12, 30);
                triggerShockwave(e.x, e.y);
                playSe('bossWarning');
                pushParticle({
                    x: e.x, y: e.y - 30, vx: 0, vy: -0.6, life: 1.6, size: 0,
                    baseColor: '#f00', isText: true, text: 'PHASE 2!', textColor: '#f00', fontSize: 16
                });
            }
            // ボスの動き：ゆっくり降りてきて左右に動く
            if (e.y < 60) e.y += 0.5 * step;
            const bossMoveSpeed = (e.bossType === 'laser' ? 1.2 : e.bossType === 'storm' ? 3 : 2) * (e.phase2 ? 1.35 : 1);
            e.x += Math.sin(frameCount * 0.02) * bossMoveSpeed * step;

            // 新しいオーラエフェクト
            if (everyFrames(4)) { // 頻度を調整
                const angle = Math.random() * Math.PI * 2;
                const radius = Math.max(e.w, e.h) / 1.5; // オーラの広がりを調整
                pushParticle({
                    x: e.x + Math.cos(angle) * radius * (0.5 + Math.random() * 0.5), 
                    y: e.y + Math.sin(angle) * radius * (0.5 + Math.random() * 0.5), 
                    vx: (Math.random() - 0.5) * 0.5, // 動きは控えめに
                    vy: (Math.random() - 0.5) * 0.5,
                    life: 0.5, // 短命
                    size: Math.random() * 2 + 1, 
                    baseColor: '#fff'
                });
            }

            // --- Quick Tap (QTE) Logic ---
            const qte = e.quickTap;
            if (qte) {
                qte.timer -= step;
                if (qte.timer <= 0) {
                    if (qte.state === 'inactive') {
                        qte.state = 'active';
                        qte.timer = 100; // 約1.6秒の猶予
                        qte.x = 40 + Math.random() * (canvas.width - 80);
                        qte.y = 80 + Math.random() * (canvas.height - 160);
                    } else if (qte.state === 'active') {
                        // 時間切れ
                        qte.state = 'cooldown';
                        qte.timer = 240 + Math.random() * 240;
                    } else {
                        // クールダウン終了
                        qte.state = 'inactive';
                        qte.timer = 180 + Math.random() * 180;
                    }
                }
            }

            // --- タイミングコアのロジック ---
            const core = e.timingCore;
            core.timer -= step;
            if (core.timer <= 0) {
                switch (core.state) {
                    case 'inactive':
                        core.state = 'charging';
                        core.timer = 120; // 2秒チャージ
                        core.x = e.x + (Math.random() - 0.5) * e.w * 0.5;
                        core.y = e.y + (Math.random() - 0.5) * e.h * 0.5;
                        break;
                    case 'charging':
                        core.state = 'active';
                        core.timer = 35; // 約0.58秒の攻撃チャンス
                        break;
                    case 'active': // 時間切れ
                        core.state = 'cooldown';
                        core.timer = 180; // 3秒クールダウン
                        // ペナルティ攻撃
                        for(let j=0; j<12; j++) {
                            let angle = Math.atan2(player.y - e.y, player.x - e.x) + (Math.random()-0.5)*0.5;
                            enemyBullets.push({ x: e.x, y: e.y, vx: Math.cos(angle)*5, vy: Math.sin(angle)*5 });
                        }
                        break;
                    case 'cooldown':
                        core.state = 'inactive';
                        core.timer = 120;
                        break;
                }
            }
            
            // --- スパイラル攻撃のロジック ---
            e.spiralAttack.timer -= step;
            if (e.spiralAttack.timer <= 0 && !e.spiralAttack.active) {
                e.spiralAttack.active = true;
                e.spiralAttack.timer = e.bossType === 'storm' ? 240 : 180; // 攻撃時間
            }
            if (e.spiralAttack.active) {
                if (e.spiralAttack.timer <= 0) {
                    e.spiralAttack.active = false;
                    e.spiralAttack.timer = e.bossType === 'storm' ? 220 : 400; // クールダウン
                } else {
                    if (everyFrames(e.bossType === 'storm' ? 2 : 3)) {
                       const speed = e.bossType === 'storm' ? 3 : 2.5;
                       const spiralWays = (e.bossType === 'storm' ? 4 : 2) + (e.phase2 ? 1 : 0);
                       for(let i = 0; i < spiralWays; i++) {
                           const angle = e.spiralAttack.angle + (Math.PI * 2 / spiralWays) * i;
                           enemyBullets.push({ 
                               x: e.x, y: e.y, 
                               vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed 
                           });
                       }
                       e.spiralAttack.angle += e.bossType === 'storm' ? 0.28 : 0.2; // 少しずつ角度をずらす
                    }
                }
            }

            // --- レーザー攻撃のロジック ---
            e.laserTimer -= step;
            if (e.laserTimer <= 0 && e.laserState === 'idle') {
                e.laserState = 'aiming';
                e.laserTimer = (e.bossType === 'laser' ? 55 : 90) * (e.phase2 ? 0.75 : 1); // エイミング
                e.laserTargetX = player.x;
                e.laserTargetY = player.y;
            } else if (e.laserState === 'aiming') {
                if (e.laserTimer <= 0) {
                    e.laserState = 'firing';
                    e.laserTimer = e.bossType === 'laser' ? 155 : 120; // 発射
                }
            } else if (e.laserState === 'firing') {
                // レーザー発射中にパーティクルを発生させて迫力を出す
                const lerpAmount = Math.random();
                createParticles(
                    e.x + (e.laserTargetX - e.x) * lerpAmount,
                    e.y + (e.laserTargetY - e.y) * lerpAmount,
                    '#fff', scaledCount(2)
                );
                if (e.laserTimer <= 0) {
                    e.laserState = 'idle';
                    e.laserTimer = e.bossType === 'laser' ? 170 : 300; // クールダウン
                }
            }

            if (e.summonAttack) {
                e.summonAttack.timer -= step;
                if (e.summonAttack.timer <= 0) {
                    const summonCount = (e.bossType === 'summoner' ? 4 : 1) + (e.phase2 ? 2 : 0);
                    for (let s = 0; s < summonCount; s++) {
                        enemies.push({
                            x: 20 + Math.random() * (canvas.width - 40), y: -15,
                            w: 12, h: 12,
                            hp: 12 * (1 + bossDefeatedCount * 0.2),
                            speed: 1.2 + Math.random() * 0.6,
                            sway: 1.5, offset: Math.random() * 100,
                            fireRate: 999,
                            baseColor: '#9cffd9',
                            enemyType: 'fragment',
                            isCharger: false,
                            isRare: false,
                            chargeTimer: 0,
                            aimTimer: 0,
                            isFragment: true
                        });
                    }
                    createParticles(e.x, e.y, '#9cffd9', 12);
                    e.summonAttack.timer = (e.bossType === 'summoner' ? 170 : 520) * (e.phase2 ? 0.75 : 1);
                }
            }

            // ボスの攻撃パターン（インフレする）
            const effectiveBossFireRate = Math.floor(e.fireRate / slowFactor);
            if (everyFrames(effectiveBossFireRate)) {
                createParticles(e.x, e.y, '#fff', 5); // 弾発射時にもエフェクト
                // 放射状攻撃
                const ways = (e.bossType === 'storm' ? 12 : 8) + bossDefeatedCount * 2 + (e.phase2 ? 2 : 0);
                for(let j=0; j<ways; j++) {
                    let angle = (Math.PI * 2 / ways) * j + frameCount*0.01;
                    enemyBullets.push({ x: e.x, y: e.y, vx: Math.cos(angle)*3, vy: Math.sin(angle)*3 });
                }
                // プレイヤー狙い撃ちも混ぜる
                if (bossDefeatedCount > 1) {
                     let angle = Math.atan2(player.y - e.y, player.x - e.x);
                     enemyBullets.push({ x: e.x, y: e.y, vx: Math.cos(angle)*4, vy: Math.sin(angle)*4 });
                }
            }
        } else if (e.enemyType === 'sniper') {
            e.y += e.y < 70 ? e.speed * step : Math.sin(frameCount * 0.05 + e.offset) * 0.3 * step;
            e.aimTimer -= step;
            if (e.aimTimer <= 0) {
                const angle = Math.atan2(player.y - e.y, player.x - e.x);
                // スナイパーは元々弾が速いので、弾速の上乗せは半分だけ効かせる
                const bulletSpeed = 5.2 * (1 + (bulletPressure.speed - 1) * 0.5);
                enemyBullets.push({ x: e.x, y: e.y, vx: Math.cos(angle) * bulletSpeed, vy: Math.sin(angle) * bulletSpeed });
                createParticles(e.x, e.y, '#ffeb3b', 4);
                e.aimTimer = Math.max(30, (95 - gameTimeDifficulty * 2) / bulletPressure.freq);
            }
        } else if (e.enemyType === 'seeker') {
            e.y += e.speed * 0.8 * step;
            e.x += Math.sin(frameCount * 0.04 + e.offset) * e.sway * step;
            e.aimTimer -= step;
            if (e.aimTimer <= 0 && e.y > 0 && e.y < canvas.height - 60) {
                const angle = Math.atan2(player.y - e.y, player.x - e.x);
                const bulletSpeed = 1.7 * bulletPressure.speed;
                enemyBullets.push({ x: e.x, y: e.y, vx: Math.cos(angle) * bulletSpeed,
                    vy: Math.sin(angle) * bulletSpeed, homing: true, homingTimer: 150 });
                createParticles(e.x, e.y, '#f48fb1', 4);
                e.aimTimer = Math.max(45, 130 / bulletPressure.freq);
            }
        } else if (e.enemyType === 'jammer') {
            e.y += e.speed * 0.7 * step;
            e.x += Math.sin(frameCount * 0.03 + e.offset) * e.sway * step;
            e.jamTimer -= step;
            if (e.jamTimer <= 0) {
                // 周囲の自弾を消す（火力で押し切れない圧力）
                let erased = 0;
                compactInPlace(bullets, b => {
                    const dx = b.x - e.x, dy = b.y - e.y;
                    if (dx * dx + dy * dy < 55 * 55) { erased++; return false; }
                    return true;
                });
                if (erased > 0) {
                    triggerShockwave(e.x, e.y);
                    createParticles(e.x, e.y, '#ff8a65', 8);
                }
                e.jamTimer = 150;
            }
        } else if (e.enemyType === 'guardian') {
            e.y += e.speed * 0.75 * step;
            e.x += Math.sin(frameCount * 0.035 + e.offset) * e.sway * step;
            if (everyFrames(35)) createParticles(e.x, e.y, '#0ff', 2);
        } else if (e.isCharger) {
            // 反射神経要素：突撃タイプの敵
            if (e.chargeTimer > 0) {
                e.chargeTimer -= step; // 溜め中
                e.y += 0.5 * step; // 少しずつ降りる
            } else {
                // 突撃開始！
                e.y += e.speed * 5 * step; // 通常の5倍速
            }
        } else {
            // 通常の敵
            e.y += e.speed * step;
            e.x += Math.sin(frameCount * 0.05 + e.offset) * e.sway * step;
            const effectiveEnemyFireRate = Math.max(enemyFireFloor, Math.floor(e.fireRate / slowFactor / bulletPressure.freq));
            if (everyFrames(effectiveEnemyFireRate) && e.y < canvas.height - 50) {
                let angle = Math.atan2(player.y - e.y, player.x - e.x);
                const bulletSpeed = 2 * bulletPressure.speed;
                enemyBullets.push({ x: e.x, y: e.y, vx: Math.cos(angle) * bulletSpeed, vy: Math.sin(angle) * bulletSpeed });
            }
        }

        if (e.y > canvas.height + 50) swapRemove(enemies, i);
    }

    for (let i = xpGems.length - 1; i >= 0; i--) {
        let g = xpGems[i]; g.y += 1 * step;
        let dx = player.x - g.x, dy = player.y - g.y;
        if (dx*dx + dy*dy < 50 * 50) {
            const magnetFactor = 1 - Math.pow(1 - 0.15, step);
            g.x += dx * magnetFactor; g.y += dy * magnetFactor;
        }
        if (g.y > canvas.height) swapRemove(xpGems, i);
    }
    for (let i = particles.length - 1; i >= 0; i--) {
        let p = particles[i]; p.x += p.vx * dtScale; p.y += p.vy * dtScale; p.life -= 0.05 * dtScale;
        if (p.life <= 0) {
            if (p.isText) particleTextCount--;
            swapRemove(particles, i);
        }
    }
}

function checkCollisions() {
    frameGuardians.length = 0;
    for (const e of enemies) {
        if (!e.dead && e.enemyType === 'guardian') frameGuardians.push(e);
    }
    for (let i = bullets.length - 1; i >= 0; i--) {
        const b = bullets[i];
        if (b.dead) continue;
        for (let j = enemies.length - 1; j >= 0; j--) {
            const e = enemies[j];
            if (e.dead) continue;
            if (rectIntersect(b.x, b.y, b.size, e.x, e.y, e.w, e.h)) {
                let finalDamage = player.damage * (b.isExplosive ? 3.0 : 1.0); // 爆発弾は直撃ダメージ3倍
                let isCritical = false;
                let effectiveCritChance = player.critChance;
                if (player.doctrine === 'lastStand') {
                    const hpRatio = player.hp / player.maxHp;
                    effectiveCritChance = player.critChance + (1.0 - hpRatio) * (player.desperateCrit ? 0.8 : 0.4);
                }
                if (Math.random() < effectiveCritChance) {
                    finalDamage *= player.critDamage;
                    isCritical = true;
                }
                if (!e.isBoss && e.enemyType !== 'guardian' && isProtectedByGuardian(e)) {
                    finalDamage *= 0.45;
                }
                if (e.shieldHp > 0) {
                    // AEGISのシールドが先にダメージを受ける
                    const absorbed = Math.min(e.shieldHp, finalDamage);
                    e.shieldHp -= absorbed;
                    finalDamage -= absorbed;
                    if (e.shieldHp <= 0) {
                        triggerShockwave(e.x, e.y);
                        createParticles(e.x, e.y, '#b39ddb', 12);
                    }
                }
                e.hp -= finalDamage;
                if (e.isBoss) addDamageText(e, finalDamage, isCritical);

                if (isCritical) {
                    createParticles(e.x, e.y, '#ffeb3b', 15); // クリティカルヒットエフェクト
                    triggerHitStop(3);
                } else {
                    createParticles(e.x, e.y, isBossActive ? '#fff' : e.baseColor, 2);
                }
                
                if (b.isExplosive) {
                    triggerShockwave(b.x, b.y);
                    createParticles(b.x, b.y, '#ffeb3b', 15);
                    triggerScreenShake(8, 10);
                    // AOE Damage
                    for (let k = enemies.length - 1; k >= 0; k--) {
                        const otherE = enemies[k];
                        if (otherE.dead) continue;
                        const dx = otherE.x - b.x;
                        const dy = otherE.y - b.y;
                        if (dx*dx + dy*dy < 60 * 60) { // 範囲を40から60へ拡大
                            let aoeDamage = player.damage * 1.5;
                            let aoeCrit = false;
                            if (player.critExplosion && Math.random() < effectiveCritChance) {
                                aoeDamage *= player.critDamage;
                                aoeCrit = true;
                            }
                            otherE.hp -= aoeDamage;
                            if (otherE.isBoss) addDamageText(otherE, aoeDamage, aoeCrit);
                            if (otherE.hp <= 0) killEnemy(otherE);
                        }
                    }
                    b.dead = true;
                }

                if (b.pierce <= 0) b.dead = true; else b.pierce--;
                if (e.hp <= 0) killEnemy(e);
                if (b.dead) break; // 死んだ弾は残りの敵を判定しない
            }
        }
    }
    compactInPlace(bullets, b => !b.dead);

    let hit = false;
    for (let j = enemies.length - 1; j >= 0; j--) {
        const e = enemies[j];
        if (e.dead) continue;
        if (rectIntersect(player.x, player.y, 4, e.x, e.y, e.w, e.h)) hit = true;

        if (player.doctrine === 'shield') {
            for (const sp of shieldPositions()) {
                if (rectIntersect(sp.x, sp.y, 8, e.x, e.y, e.w, e.h)) {
                    e.hp -= player.damage * 0.1 * dtScale;
                    if (e.hp <= 0) killEnemy(e);
                }
            }
        }
        
        // --- タイミングコアとの当たり判定 ---
        if (e.isBoss && e.timingCore.state === 'active') {
            const core = e.timingCore;
            const dx = player.x - core.x;
            const dy = player.y - core.y;
            const coreRange = player.w/2 + core.radius;
            if (dx*dx + dy*dy < coreRange * coreRange) {
                // 成功！
                e.hp -= 500 * (bossDefeatedCount + 1);
                addDamageText(e, 500 * (bossDefeatedCount + 1), true);
                playSe('qte');
                e.timingCoreSuccess = true; // For tutorial
                core.state = 'cooldown';
                core.timer = 240; // 4秒の長めのクールダウン
                triggerScreenShake(10, 30);
                triggerHitStop(15);
                triggerShockwave(core.x, core.y);
                createParticles(core.x, core.y, '#fff', 30);
                // 成功したのでペナルティ攻撃はなし
            }
        }
        
        // --- レーザーとの当たり判定 ---
        if (e.isBoss && e.laserState === 'firing') {
            // 点と線の距離で簡易的に判定
            const A = e.laserTargetY - e.y;
            const B = e.x - e.laserTargetX;
            const C = -A * e.x - B * e.y;
            const dist = Math.abs(A * player.x + B * player.y + C) / Math.sqrt(A * A + B * B);
            if (dist < player.w/2 + 2) { // 2はレーザーの幅の半分（おおよそ）
                hit = true;
            }
        }
    }
    for (let j = enemyBullets.length - 1; j >= 0; j--) {
        const b = enemyBullets[j];
        // グレイズ: 敵弾をかすめるとスコア倍率が貯まる（1発につき1回）
        if (!b.grazed && gameState === 'playing') {
            const gdx = b.x - player.x, gdy = b.y - player.y;
            const gd2 = gdx * gdx + gdy * gdy;
            if (gd2 < 20 * 20 && gd2 > 7 * 7) {
                b.grazed = true;
                grazeCount++;
                grazeBonus = Math.min(1, grazeBonus + 0.02);
                if (grazeCount % 10 === 0) {
                    pushParticle({ x: player.x, y: player.y - 14, vx: 0, vy: -0.8,
                        life: 0.9, size: 0, baseColor: '#0ff', isText: true,
                        text: 'GRAZE x' + currentScoreMultiplier().toFixed(2), textColor: '#0ff', fontSize: 10 });
                }
            }
        }
        if (rectIntersect(player.x, player.y, 4, b.x, b.y, 4, 4)) {
            hit = true;
            swapRemove(enemyBullets, j);
            continue;
        }

        if (player.doctrine === 'shield') {
            for (const sp of shieldPositions()) {
                if (rectIntersect(sp.x, sp.y, 8, b.x, b.y, 4, 4)) {
                    swapRemove(enemyBullets, j);
                    createParticles(sp.x, sp.y, '#fff', 2);
                    break;
                }
            }
        }
    }

    if (hit) applyPlayerDamage(isBossActive ? 15 : 5); // ボス戦中は被ダメUP

    for (let i = xpGems.length - 1; i >= 0; i--) {
        const g = xpGems[i];
        const gemSize = g.size || 4;
        if (rectIntersect(player.x, player.y, 20, g.x, g.y, gemSize, gemSize)) {
            swapRemove(xpGems, i);
            addXp(g.val);
        }
    }
}

// 中心座標での当たり判定に修正
function rectIntersect(x1, y1, s1, x2, y2, w2, h2) {
    return x2 - w2/2 < x1 + s1/2 && x2 + w2/2 > x1 - s1/2 &&
           y2 - h2/2 < y1 + s1/2 && y2 + h2/2 > y1 - s1/2;
}

function addDamageText(e, amount, isCritical) {
    if (particleTextCount > 14) return;
    pushParticle({
        x: e.x + (Math.random() - 0.5) * 30, y: e.y - e.h / 2 - 4,
        vx: 0, vy: -0.7, life: 1.0, size: 0, baseColor: '#fff',
        isText: true, text: String(Math.round(amount)),
        textColor: isCritical ? '#ffeb3b' : '#fff',
        fontSize: isCritical ? 14 : 10
    });
}

function applyPlayerDamage(amount) {
    if (player.invincibilityTimer > 0) return;
    lastDamageFrame = frameCount;
    grazeBonus *= 0.5;
    player.hp -= amount;
    playSe('playerHit');
    runStats.damageTaken += amount;
    createParticles(player.x, player.y, '#f00', 5);
    if (player.hp < 0) player.hp = 0;
    player.invincibilityTimer = Math.max(player.invincibilityTimer, 20);
}

function isProtectedByGuardian(target) {
    for (const e of frameGuardians) {
        if (e.dead) continue;
        const dx = target.x - e.x;
        const dy = target.y - e.y;
        if (dx * dx + dy * dy < 42 * 42) return true;
    }
    return false;
}

function spawnPlayerBullets() {
    player.shotCount++;
    const count = player.bulletCount;
    let isExplosive = false;
    if (player.hasExplosionEnlarge && player.shotCount >= player.nextExplosiveShot) {
        isExplosive = true;
        player.nextExplosiveShot = player.shotCount + Math.floor(3 + Math.random() * 8);
    }
    
    for (let i = 0; i < count; i++) {
        let angleOffset = (i - (count - 1) / 2) * player.spread;
        if (count > 30) angleOffset += (Math.random() - 0.5) * 0.5;
        let angle = -Math.PI / 2 + angleOffset; 
        bullets.push({
            x: player.x, y: player.y,
            vx: Math.cos(angle) * player.bulletSpeed, vy: Math.sin(angle) * player.bulletSpeed,
            size: isExplosive ? player.bulletSize * 2 : player.bulletSize, 
            pierce: player.pierce, dead: false,
            reflected: false, reflectsLeft: player.reflectCount,
            isExplosive: isExplosive
        });
    }
}

// プレイヤーの総合的な強さを計算する関数
function calculatePlayerPowerLevel() {
    // DPS (Damage Per Second) を基準に計算
    const bulletsPerSecond = 60 / player.fireRate;
    // クリティカルヒットによるダメージ期待値を計算に含める
    const critMultiplier = 1 + (player.critChance * (player.critDamage - 1));
    const dps = player.damage * player.bulletCount * bulletsPerSecond * critMultiplier;

    // 貫通性能も加味
    const pierceMultiplier = 1 + (player.pierce * 0.5);
    
    // 弾速も攻撃性能として少し加味（速い弾は当たりやすい）
    const bulletSpeedMultiplier = 1 + (player.bulletSpeed - 5) * 0.02; // 基準値5からの増加分を評価

    const offensivePower = dps * pierceMultiplier * bulletSpeedMultiplier;

    // 生存性（HPと回避能力）も影響させる
    // Agilityの価値をHP換算で評価。基本値0.2で元の計算式とおおよそ同等になるように調整
    const defensivePower = player.maxHp * (1.5 + player.agility * 2.5);

    const powerLevel = offensivePower + defensivePower;

    // ゲームバランスのために数値を調整
    return powerLevel / 150; 
}

// ボススポーン関数
function spawnBoss(options = {}) {
    isBossActive = true;
    bossWarningPlayed = false;
    setBossEffects(true);

    if (!options.additional) {
        // 既存の敵と弾を一掃
        enemies = []; enemyBullets = [];
    }
    const bossIndex = bossDefeatedCount + (options.additional ? 1 : 0);

    const powerLevel = calculatePlayerPowerLevel();
    const bossInfo = bossTypes[bossIndex % bossTypes.length];
    // プレイヤーのパワーレベルに基づいてボスを強化
    // 最低限の強さは保証しつつ、青天井に強くなるように調整. 係数を増やしてよりチャレンジングに
    const hpMultiplier = (1 + (bossDefeatedCount * 0.2) + powerLevel * 0.6)
        * Math.min(12, Math.exp(overdriveMinutes() * 0.05)) * (1 + curseLevel * 0.08);
    const sizeMultiplier = 1 + (bossDefeatedCount * 0.1) + (powerLevel / 10); // 15から10へ
    const attackMultiplier = 1 + (bossDefeatedCount * 0.2) + (powerLevel / 7); // 10から7へ
    // XP報酬もボスの強さに合わせる。hpMultiplierには撃破数・プレイヤーパワー・
    // オーバードライブ・呪いが入っている。比例させるとレベルアップでさらに
    // ボスが強くなる循環が強すぎるため、平方根で逓減させつつボス番号でも伸ばす。
    // 初回は従来どおり合計1000XP前後。
    const xpReward = Math.round(1000
        * Math.sqrt(Math.max(1, hpMultiplier / 2))
        * (1 + bossIndex * 0.08));

    enemies.push({
        x: canvas.width / 2 + (options.xOffset || 0), y: -50,
        w: Math.min(120, 50 * sizeMultiplier), // サイズ上限
        h: Math.min(120, 50 * sizeMultiplier),
        hp: 1500 * hpMultiplier * (bossInfo.id === 'summoner' ? 0.85 : 1),
        maxHp: 1500 * hpMultiplier * (bossInfo.id === 'summoner' ? 0.85 : 1),
        phase2: false,
        fireRate: Math.max(5, (bossInfo.id === 'storm' ? 22 : 30) / attackMultiplier), // 連射速度上限
        baseColor: bossInfo.color,
        isBoss: true,
        bossType: bossInfo.id,
        bossName: bossInfo.name,
        xpReward: xpReward,

       timingCore: {
            state: 'inactive', // 'inactive', 'charging', 'active', 'cooldown'
            timer: bossInfo.id === 'core' ? 130 : 200, // 次のアクションまでの時間
            x: canvas.width / 2, // 初期位置
            y: 100,
            radius: bossInfo.id === 'core' ? 18 : 14
        },
        // レーザー攻撃用のプロパティ
        laserState: 'idle', // 'idle', 'aiming', 'firing'
        laserTimer: bossInfo.id === 'laser' ? 120 : 240,
        laserTargetX: 0,
        laserTargetY: 0,
        // 新しいスパイラル攻撃用のプロパティ
        spiralAttack: {
            timer: bossInfo.id === 'storm' ? 70 : 150, // 開始までの時間
            angle: 0,
            active: false
        },
        summonAttack: {
            timer: bossInfo.id === 'summoner' ? 150 : 420
        },
        // Quick Tap (QTE) 用のプロパティ
        quickTap: {
            state: 'inactive', // 'inactive', 'active', 'cooldown'
            timer: bossInfo.id === 'core' ? 220 + Math.random() * 220 : 360 + Math.random() * 300,
            x: 0,
            y: 0,
            radius: 40
        }
    });
}

function spawnEnemy(overrides = {}) {
    // 難易度は線形ではなく逓減させる（後半に崩壊しないように）
    const diff = (1 + Math.pow(gameTimeDifficulty, 0.75) * 0.35)
        * overdriveHpFactor() * (1 + curseLevel * 0.08);
    // 10%の確率で「突撃タイプ（反射神経要素）」をスポーン
    const isCharger = overrides.isCharger !== undefined ? overrides.isCharger
        : Math.random() < Math.min(0.22, 0.1 + (gameTimeDifficulty * 0.002));
    // 3%の確率でレア敵（シルクハット）をスポーン (突撃タイプではない場合)
    const isRare = overrides.isRare !== undefined ? overrides.isRare
        : (!isCharger && Math.random() < 0.03);
    const specialRoll = Math.random();
    let enemyType = isCharger ? 'charger' : 'normal';
    const storm = stormLevel();
    if (overrides.enemyType) enemyType = overrides.enemyType;
    else if (!isCharger && !isRare && gameTimeDifficulty >= 2) {
        // STORM LEVELが上がると質の違う敵が混ざる（シールド持ち／自弾消し／ホーミング）
        let cursor = 0;
        const table = [
            ['sniper', Math.min(0.11, 0.04 + gameTimeDifficulty * 0.004)],
            ['splitter', Math.min(0.11, 0.05 + gameTimeDifficulty * 0.002)],
            ['guardian', Math.min(0.07, 0.03 + gameTimeDifficulty * 0.001)],
            ['aegis', storm >= 2 ? Math.min(0.12, 0.05 + (storm - 2) * 0.02) : 0],
            ['jammer', storm >= 2 ? Math.min(0.09, 0.04 + (storm - 2) * 0.015) : 0],
            ['seeker', storm >= 3 ? Math.min(0.12, 0.05 + (storm - 3) * 0.02) : 0]
        ];
        for (const [type, prob] of table) {
            cursor += prob;
            if (specialRoll < cursor) { enemyType = type; break; }
        }
    }
    
    let w = 16 + Math.random()*10;
    let h = 16 + Math.random()*10;
    let hp = (isCharger ? 5 : 10) * diff;
    let baseColor = isCharger ? '#f00' : `hsl(${Math.random()*360}, 70%, 50%)`;

    if (isRare) {
        w = 18; h = 18; // 以前より少し小さめに調整
        hp = 100 * diff; // HP多め
        baseColor = '#AA00AA';
    }
    if (enemyType === 'sniper') {
        w = 14; h = 22;
        hp = 18 * diff;
        baseColor = '#ffeb3b';
    } else if (enemyType === 'splitter') {
        w = 24; h = 18;
        hp = 26 * diff;
        baseColor = '#00e676';
    } else if (enemyType === 'guardian') {
        w = 22; h = 22;
        hp = 45 * diff;
        baseColor = '#00bcd4';
    } else if (enemyType === 'aegis') {
        w = 20; h = 20;
        hp = 22 * diff;
        baseColor = '#b39ddb';
    } else if (enemyType === 'jammer') {
        w = 18; h = 18;
        hp = 30 * diff;
        baseColor = '#ff8a65';
    } else if (enemyType === 'seeker') {
        w = 16; h = 16;
        hp = 20 * diff;
        baseColor = '#f48fb1';
    }

    const enemy = {
        x: Math.max(12, Math.min(canvas.width - 12, overrides.x !== undefined ? overrides.x : Math.random() * (canvas.width - 20) + 10)),
        y: overrides.y !== undefined ? overrides.y : -20,
        w: w, h: h,
        hp: hp * (overrides.hpScale || 1),
        speed: overrides.speed !== undefined ? overrides.speed
            : 1 + Math.random() + Math.min(1.5, gameTimeDifficulty * 0.01),
        sway: overrides.sway !== undefined ? overrides.sway : Math.random() * 2,
        offset: Math.random() * 100,
        fireRate: Math.max(Math.max(24, 45 - (storm - 1) * 5 - curseLevel * 2), 120 - gameTimeDifficulty),
        baseColor: baseColor,
        enemyType: isRare ? 'rare' : enemyType,
        isCharger: isCharger,
        isRare: isRare,
        chargeTimer: isCharger ? 90 : 0, // 90フレーム(1.5秒)溜める
        aimTimer: enemyType === 'sniper' ? 70 : enemyType === 'seeker' ? 80 : 0,
        shieldHp: enemyType === 'aegis' ? 30 * diff : 0,
        jamTimer: enemyType === 'jammer' ? 90 : 0,
        isFragment: false
    };
    enemies.push(enemy);
    return enemy;
}

// 敵の編隊出現: 横一列 / V字 / 両端挟撃 / ガーディアン護衛
function spawnFormation() {
    const patterns = ['line', 'v', 'pincer', 'escort'];
    const pattern = patterns[Math.floor(Math.random() * patterns.length)];
    const cx = 50 + Math.random() * (canvas.width - 100);
    if (pattern === 'line') {
        for (let i = 0; i < 5; i++) {
            spawnEnemy({ x: 30 + i * ((canvas.width - 60) / 4), y: -20, enemyType: 'normal', sway: 0, speed: 1.1 });
        }
        formationNotice = 'FORMATION: LINE';
    } else if (pattern === 'v') {
        for (let i = -2; i <= 2; i++) {
            spawnEnemy({ x: cx + i * 34, y: -20 - Math.abs(i) * 26, enemyType: 'normal', sway: 0.4, speed: 1.2 });
        }
        formationNotice = 'FORMATION: V';
    } else if (pattern === 'pincer') {
        spawnEnemy({ x: 18, y: -20, isCharger: true, enemyType: 'charger' });
        spawnEnemy({ x: canvas.width - 18, y: -20, isCharger: true, enemyType: 'charger' });
        spawnEnemy({ x: cx, y: -50, enemyType: 'sniper' });
        formationNotice = 'FORMATION: PINCER';
    } else {
        spawnEnemy({ x: cx, y: -30, enemyType: 'guardian' });
        [-36, 36].forEach(dx => {
            spawnEnemy({ x: cx + dx, y: -20, enemyType: 'normal', sway: 0.3 });
            spawnEnemy({ x: cx + dx, y: -60, enemyType: 'normal', sway: 0.3 });
        });
        formationNotice = 'FORMATION: ESCORT';
    }
    formationNoticeTimer = 60 * 2.5;
}

function killEnemy(e) {
    if (e.dead) return;
    e.dead = true;
    const killedType = e.isBoss ? (e.bossType || 'core') : (e.enemyType || 'normal');
    runStats.enemiesKilled++;
    runStats.enemiesByType[killedType] = (runStats.enemiesByType[killedType] || 0) + 1;
    
    if (player.doctrine === 'heal') {
        player.doctrineKillCount++;
        if (player.doctrineKillCount >= 5) {
            player.doctrineKillCount = 0;
            healPlayer((player.maxHp - player.hp) / 2);
            createParticles(player.x, player.y, '#0f0', 15);
            pushParticle({
                x: player.x, y: player.y - 20,
                vx: 0, vy: -1,
                life: 1.0, size: 0, baseColor: '#0f0', isText: true, text: 'HEAL!'
            });
        }
    }

    if (e.isBoss) {
        // ボス撃破時処理（2体同時の場合は残りがいる間ボス戦を続ける）
        bossDefeatedCount++;
        runStats.bossesByType[e.bossType || 'core'] = (runStats.bossesByType[e.bossType || 'core'] || 0) + 1;
        const remainingBoss = enemies.some(other => other !== e && other.isBoss && !other.dead);
        if (!remainingBoss) {
            isBossActive = false;
            timeToNextBoss = bossIntervalFrames();
            bossWarningPlayed = false;
            setBossEffects(false); // 色を戻す
        }
        shards += 30;
        records.totalBossDefeated++;
        saveGameData();
        playSe('bossDown');
        if (!isTutorialMode) pendingBossRewards++;
        // 大量のXP（ご褒美ドロップは画面中央に出す。画面端で倒すと取れないため）
        // 合計XPは出現時に決めたボスの強さ比例。個数は最大40個までに抑え、
        // それ以上は1個あたりの価値と大きさで伸ばして終盤に重くならないようにする。
        const totalXp = e.xpReward
            || Math.max(1000, Math.round(1000 * Math.sqrt((e.maxHp || 3000) / 3000)));
        const rewardTier = Math.max(0, Math.floor(Math.log2(totalXp / 1000)));
        const gemCount = Math.min(40, 20 + rewardTier * 2);
        const gemSize = Math.min(8, 4 + rewardTier);
        const gemSpread = 40 + Math.min(20, rewardTier * 2);
        for (let i = 0; i < gemCount; i++) xpGems.push({
            x: canvas.width / 2 + (Math.random() - 0.5) * gemSpread,
            y: canvas.height / 2 + (Math.random() - 0.5) * gemSpread,
            val: totalXp / gemCount,
            size: gemSize
        });
        // ボススコアは線形化（旧: 撃破数の二乗で長さ競争になっていた）。
        // 倍率（ノーダメージ／グレイズ／呪い）が腕前側の差になる。
        addScore(8000 + 2000 * (bossDefeatedCount - 1), true);
        createParticles(e.x, e.y, '#fff', 50); // 派手な爆発
    } else {
        if (e.enemyType === 'splitter' && !e.isFragment) {
            for (let i = 0; i < 2; i++) {
                enemies.push({
                    x: e.x + (i === 0 ? -8 : 8), y: e.y,
                    w: 10, h: 10,
                    hp: Math.max(4, 8 * (1 + gameTimeDifficulty * 0.08)),
                    speed: 1.7 + Math.random(),
                    sway: 1.2, offset: Math.random() * 100,
                    fireRate: 999,
                    baseColor: '#69f0ae',
                    enemyType: 'fragment',
                    isCharger: false,
                    isRare: false,
                    chargeTimer: 0,
                    aimTimer: 0,
                    isFragment: true
                });
            }
            triggerShockwave(e.x, e.y);
        }
        createParticles(e.x, e.y, isBossActive ? '#fff' : e.baseColor, 10);
        addScore(e.isRare ? 500 : e.enemyType === 'guardian' || e.enemyType === 'aegis'
            || e.enemyType === 'jammer' || e.enemyType === 'seeker' ? 250 : 100, false);
        shards += e.isRare ? 8 : e.enemyType === 'guardian' ? 3
            : e.enemyType === 'splitter' ? 2 : e.isFragment ? 0 : 1;
        xpGems.push({ x: e.x, y: e.y, val: 5 + (gameTimeDifficulty * 0.8) });
    }
}

function createParticles(x, y, color, count) {
    const room = PARTICLE_MAX - (particles.length - particleTextCount);
    if (room <= 0) return;
    count = Math.min(count, room);
    for(let i=0; i<count; i++) {
        pushParticle({
            x: x, y: y, vx: (Math.random() - 0.5) * 5, vy: (Math.random() - 0.5) * 5,
            life: 1.0, size: Math.random() * 3 + 1, baseColor: color
        });
    }
}

function addXp(amount) {
    const nebulaFactor = (currentEnvironment && currentEnvironment.type === 'nebula') ? 2 : 1;
    player.xp += amount * player.xpGainMultiplier * nebulaFactor;
    // 大量のXPでもレベルアップを1回で打ち切らず、キューに積んで連続選択させる
    while (player.xp >= player.nextLevelXp) {
        player.xp -= player.nextLevelXp;
        player.level++;
        runStats.maxLevel = Math.max(runStats.maxLevel, player.level);
        player.nextLevelXp = Math.floor(player.nextLevelXp * 1.25 + 20);
        pendingLevelUps++;
    }
    if (pendingLevelUps > 0 && gameState === 'playing') {
        playSe('levelUp');
        showUpgradeMenu();
    }
}

// レベルアップとボス報酬の待ち行列を順に処理し、無ければゲーム再開
function processPendingMenus() {
    if (pendingLevelUps > 0) { showUpgradeMenu(); return; }
    if (pendingBossRewards > 0) { showBossRewardMenu(); return; }
    document.getElementById('upgradeMenu').style.display = 'none';
    gameState = 'playing';
    loop();
}

function formatRunTime(frames) {
    const totalSeconds = Math.floor(frames / 60);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

function getTopEnemyType() {
    let topType = '-';
    let topCount = 0;
    Object.keys(runStats.enemiesByType).forEach(type => {
        if (type === 'core' || type === 'laser' || type === 'summoner' || type === 'storm') return;
        if (runStats.enemiesByType[type] > topCount) {
            topType = enemyTypes[type] || type.toUpperCase();
            topCount = runStats.enemiesByType[type];
        }
    });
    return topCount > 0 ? `${topType} x${topCount}` : '-';
}

function updateFinalResultDetails() {
    const details = document.getElementById('finalResultDetails');
    const bossNames = {};
    bossTypes.forEach(b => { bossNames[b.id] = b.name; });
    const defeatedBosses = Object.keys(runStats.bossesByType)
        .map(type => `${bossNames[type] || type}: ${runStats.bossesByType[type]}`)
        .join(' / ') || '-';
    const survivalMin = Math.max(1 / 60, (frameCount - runStartFrame) / 3600);
    const rows = [
        ['MODE', runMode === 'timeAttack' ? '10分タイムアタック' : '通常' + (runInterrupted ? '（中断あり）' : '')],
        ['BEST SCORE', formatScore(runMode === 'timeAttack' ? (records.timeAttackBest || 0) : records.highScore)],
        ['SURVIVAL', formatRunTime(frameCount - runStartFrame)],
        ['LONGEST', formatRunTime(records.longestSurvivalFrames)],
        ['TOTAL BOSS', records.totalBossDefeated],
        ['SCORE内訳', `ボス ${formatScore(runStats.bossScore)} / 雑魚 ${formatScore(runStats.mobScore)}`],
        ['ペース', `${formatScore(score / survivalMin)}点/分 / ボス${(bossDefeatedCount / survivalMin * 10).toFixed(1)}体/10分`],
        ['最大倍率', 'x' + runStats.maxMultiplier.toFixed(2) + `（グレイズ${grazeCount} / 呪い${curseLevel}）`],
        ['STORM LEVEL', stormLevel()],
        ['SHARDS LEFT', shards],
        ['SYNERGY', activeSynergyNames().join(' / ') || '-'],
        ['MAX LV', runStats.maxLevel],
        ['UPGRADES', runStats.upgradesChosen],
        ['KILLS', Math.max(0, runStats.enemiesKilled - bossDefeatedCount)],
        ['TOP TARGET', getTopEnemyType()],
        ['DAMAGE TAKEN', Math.floor(runStats.damageTaken)],
        ['BOSS TYPES', defeatedBosses]
    ];
    details.innerHTML = rows.map(([label, value]) =>
        `<div class="result-row"><span class="result-label">${label}</span><span>${value}</span></div>`
    ).join('');
}

function showUpgradeMenu() {
    gameState = 'upgrade';
    saveRunState();
    const menu = document.getElementById('upgradeMenu');
    const container = document.getElementById('cardsContainer');
    container.innerHTML = '';
    menu.style.display = 'flex';
    document.getElementById('upgradeTitle').innerText =
        pendingLevelUps > 1 ? `LEVEL UP! (あと${pendingLevelUps}回)` : 'LEVEL UP!';
    updateDoctrinesUI();
    updateBuildDisplay();

    // ON/OFF型（INV PULSE / EXPLOSION）は取得済みなら抽選から外す
    const pool = upgradePool.filter(upg =>
        !((upg.name === 'INV PULSE' && player.hasInversionPulse) ||
          (upg.name === 'EXPLOSION' && player.hasExplosionEnlarge)));
    const picks = [];
    // 進化条件を満たしていれば1枠を進化カードにする（狙って組めるように）
    const evolutions = availableEvolutions();
    if (evolutions.length > 0) {
        picks.push(evolutions[Math.floor(Math.random() * evolutions.length)]);
    }
    while (picks.length < 3 && pool.length > 0) {
        const idx = Math.floor(Math.random() * pool.length);
        picks.push(pool.splice(idx, 1)[0]);
    }
    picks.forEach(upg => {
        const card = document.createElement('div');
        card.className = 'card';
        const info = upgradeInfoText(upg);
        card.innerHTML = `<h3>${upg.name}</h3><p>${upg.desc}</p>` +
            (info ? `<p style="color:#0ff; margin-top:4px;">${info}</p>` : '');
        card.onclick = () => {
            applyUpgrade(upg);
            runStats.upgradesChosen++;
            pendingLevelUps = Math.max(0, pendingLevelUps - 1);
            playSe('upgrade');
            updateUI();
            processPendingMenus();
        };
        container.appendChild(card);
    });

    const rerollBtn = document.getElementById('rerollButton');
    rerollBtn.style.display = '';
    rerollBtn.innerText = `REROLL (◆${rerollCost})`;
    rerollBtn.onclick = () => {
        if (shards >= rerollCost) {
            shards -= rerollCost;
            updateUI();
            showUpgradeMenu();
        }
    };
    rerollBtn.disabled = shards < rerollCost;
}

// ボス撃破報酬の3択
function showBossRewardMenu() {
    gameState = 'upgrade';
    saveRunState();
    const menu = document.getElementById('upgradeMenu');
    const container = document.getElementById('cardsContainer');
    container.innerHTML = '';
    menu.style.display = 'flex';
    document.getElementById('upgradeTitle').innerText = 'BOSS REWARD!';
    updateDoctrinesUI();
    updateBuildDisplay();
    document.getElementById('rerollButton').style.display = 'none';

    const rewards = [
        { name: 'FULL REPAIR', desc: overdriveMinutes() > 0 ? 'HPを回復する（オーバードライブ中は逓減）' : 'HPを全回復する',
          apply: () => { healPlayer(player.maxHp - player.hp); } },
        { name: 'SHARD CACHE', desc: 'シャード+40',
          apply: () => { shards += 40; } },
        { name: 'RARE UPGRADE', desc: 'ランダムな強化を2つ得る',
          apply: () => {
              const pool = upgradePool.filter(upg =>
                  !((upg.name === 'INV PULSE' && player.hasInversionPulse) ||
                    (upg.name === 'EXPLOSION' && player.hasExplosionEnlarge)));
              for (let i = 0; i < 2 && pool.length > 0; i++) {
                  const upg = pool.splice(Math.floor(Math.random() * pool.length), 1)[0];
                  applyUpgrade(upg);
                  runStats.upgradesChosen++;
              }
          } }
    ];
    const unownedDoctrines = doctrinePool.filter(d => d.id !== player.doctrine);
    if (unownedDoctrines.length > 0) {
        rewards.push({ name: 'FREE DOCTRINE', desc: 'ランダムなドクトリンを無料で装備',
            apply: () => {
                const doc = unownedDoctrines[Math.floor(Math.random() * unownedDoctrines.length)];
                player.doctrine = doc.id;
                player.doctrineKillCount = 0;
            } });
    }
    // 呪い（リスク報酬）を必ず1枠提示し、残り2枠を通常報酬から選ぶ
    const picks = [{
        name: 'CURSE +' + (curseLevel + 1),
        desc: `敵が強くなる代わりにスコア倍率+25%（現在 x${(1 + curseLevel * 0.25).toFixed(2)}）`,
        apply: () => { curseLevel++; }
    }];
    while (picks.length < 3 && rewards.length > 0) {
        picks.push(rewards.splice(Math.floor(Math.random() * rewards.length), 1)[0]);
    }
    picks.forEach(reward => {
        const card = document.createElement('div');
        card.className = 'card';
        card.innerHTML = `<h3>${reward.name}</h3><p>${reward.desc}</p>`;
        card.onclick = () => {
            reward.apply();
            pendingBossRewards = Math.max(0, pendingBossRewards - 1);
            playSe('upgrade');
            updateUI();
            processPendingMenus();
        };
        container.appendChild(card);
    });
}

function showReviveConfirm() {
    document.getElementById('gameOverDefault').style.display = 'none';
    document.getElementById('reviveConfirm').style.display = 'block';
}

function cancelRevive() {
    document.getElementById('reviveConfirm').style.display = 'none';
    document.getElementById('gameOverDefault').style.display = 'flex';
}

function confirmRevive() {
    if (player.acquiredUpgrades.length === 0) {
        // 万が一スキルがない場合はそのまま復活（基本ありえないがセーフティとして）
        document.getElementById('sacrificeMessage').innerText = "犠牲にするスキルがありませんでした。";
    } else {
        // オーバードライブ（30分以降）では犠牲が増える
        const sacrificeCount = Math.min(player.acquiredUpgrades.length,
            1 + Math.floor(overdriveMinutes() / 10));
        const names = [];
        for (let i = 0; i < sacrificeCount; i++) {
            const idx = Math.floor(Math.random() * player.acquiredUpgrades.length);
            const sacrificed = player.acquiredUpgrades.splice(idx, 1)[0];
            sacrificeUpgrade(sacrificed);
            names.push(sacrificed.name);
        }
        document.getElementById('sacrificeMessage').innerText =
            `スキル「${names.join('」「')}」が犠牲になりました。`;
    }

    document.getElementById('reviveConfirm').style.display = 'none';
    document.getElementById('reviveResult').style.display = 'block';
}

function executeRevive() {
    document.getElementById('gameOverMenu').style.display = 'none';
    document.getElementById('reviveResult').style.display = 'none';
    document.getElementById('gameOverDefault').style.display = 'flex'; // 次回のために戻しておく

    player.hp = player.maxHp;
    playSe('revive');
    player.canRevive = false;
    player.invincibilityTimer = 180;
    
    // 周囲をクリア
    enemies = [];
    enemyBullets = [];

    // ボス戦中だった場合は再生成する
    if (isBossActive) {
        spawnBoss();
    }
    
    gameState = 'playing';
    loop();
}

function togglePause() {
    if (gameState === 'playing') {
        saveRunState();
        gameState = 'paused';
        clearKeys();
        bgm.pause();
        updateBuildDisplay();
        document.getElementById('pauseMenu').style.display = 'flex';
    } else if (gameState === 'paused') {
        resumeGame();
    }
}

function resumeGame() {
    gameState = 'playing';
    document.getElementById('pauseMenu').style.display = 'none';
    if (bgm.getAttribute('src')) playBgm();
    loop();
}

function updateDoctrinesUI() {
    const container = document.getElementById('doctrinesContainer');
    container.innerHTML = '<div style="font-size: 10px; color: #0ff; margin-bottom: 5px;">DOCTRINES</div>';
    
    doctrinePool.forEach(doc => {
        const div = document.createElement('div');
        const isActive = player.doctrine === doc.id;
        div.className = 'doctrine-card' + (isActive ? ' active' : '');
        div.innerHTML = `<h4>${doc.name}</h4><p>${doc.desc}</p><div style="color: #ffeb3b; font-size: 8px; margin-top: 2px;">${isActive ? 'ACTIVE' : '◆' + doctrineCost}</div>`;
        if (isActive) div.style.opacity = '0.6';
        div.onclick = (e) => {
            e.stopPropagation();
            buyDoctrine(doc.id);
        };
        container.appendChild(div);
    });
}

function buyDoctrine(id) {
    if (player.doctrine === id) return; // 装備中ドクトリンの再購入防止
    if (shards >= doctrineCost) {
        shards -= doctrineCost;
        player.doctrine = id;
        player.doctrineKillCount = 0;
        playSe('doctrine');
        updateUI();
        updateDoctrinesUI();
        updateBuildDisplay();
    }
}

// --- エフェクト関数群 ---
function triggerScreenShake(magnitude, duration) {
    screenShake.magnitude = magnitude * settings.shake;
    screenShake.duration = settings.shake > 0 ? duration : 0;
}
function updateScreenShake() {
    if (screenShake.duration > 0) {
        screenShake.duration -= dtScale;
        const sx = (Math.random() - 0.5) * screenShake.magnitude;
        const sy = (Math.random() - 0.5) * screenShake.magnitude;
        ctx.translate(sx, sy);
    }
}
function triggerHitStop(duration) {
    hitStopTimer = duration;
}
function triggerShockwave(x, y) {
    shockwaves.push({ x, y, radius: 0, alpha: 1 });
}
function triggerSlash(x1, y1, x2, y2) {
    slashes.push({ x1, y1, x2, y2, life: 1.0 });
}
function drawShockwaves() {
    for (let i = shockwaves.length - 1; i >= 0; i--) {
        const sw = shockwaves[i];
        sw.radius += 4 * dtScale;
        sw.alpha -= 0.025 * dtScale;
        if (sw.alpha <= 0) {
            swapRemove(shockwaves, i);
        } else {
            ctx.beginPath();
            ctx.arc(sw.x, sw.y, sw.radius, 0, Math.PI * 2);
            ctx.strokeStyle = `rgba(255, 255, 255, ${sw.alpha})`;
            ctx.lineWidth = 3;
            ctx.stroke();
        }
    }
}

function updateTutorial() {
    if (!isTutorialMode) {
        document.getElementById('tutorialOverlay').style.display = 'none';
        return;
    }

    const overlay = document.getElementById('tutorialOverlay');
    const msgBox = document.getElementById('tutorialMessage');
    
    if (tutorialStep < tutorialSteps.length) {
        overlay.style.display = 'block';
        const step = tutorialSteps[tutorialStep];
        msgBox.innerText = step.message;

        if (step.check()) {
            tutorialStep++;
            tutorialTimer = 0;
            if (tutorialStep < tutorialSteps.length && tutorialSteps[tutorialStep].action) {
                tutorialSteps[tutorialStep].action();
            }
        }
    } else {
        // Tutorial finished
        tutorialTimer += dtScale;
        if (tutorialTimer > 180) { // 3 seconds after last step
            isTutorialMode = false;
            timeToNextBoss = bossIntervalFrames(); // Reset boss timer to normal
            overlay.style.display = 'none';
        }
    }
}

function setUiText(id, text) {
    if (uiCache[id] === text) return;
    uiCache[id] = text;
    const el = document.getElementById(id);
    if (el) el.innerText = text;
}
function updateUI() {
    setUiText('scoreDisplay', `SCORE: ${formatScore(score)}`);
    setUiText('shardDisplay', `SHARDS: ◆${shards}`);
    setUiText('hpDisplay', `HP: ${Math.floor(player.hp)}/${player.maxHp}`);

    const xpPercent = Math.floor((player.xp / player.nextLevelXp) * 100);
    setUiText('levelDisplay', `LV: ${player.level} (${xpPercent}%)`);

    const critChance = Math.round(player.critChance * 100);
    setUiText('critDisplay', `CRIT: ${critChance}% (x${player.critDamage.toFixed(1)})`);

    setUiText('stormDisplay',
        `STORM ${stormLevel()} / x${currentScoreMultiplier().toFixed(2)}` +
        (curseLevel > 0 ? ` / CURSE ${curseLevel}` : '') +
        (overdriveMinutes() > 0 ? ' / OVERDRIVE' : ''));
    // ボスまでの残り時間を秒で表示
    const secondsToBoss = Math.max(0, Math.ceil(timeToNextBoss / 60));
    if (runMode === 'timeAttack' && !isTutorialMode) {
        const remain = Math.max(0, TIME_ATTACK_FRAMES - (frameCount - runStartFrame));
        setUiText('bossTimerDisplay',
            `TIME ${formatRunTime(remain)}` + (isBossActive ? ' / BOSS FIGHT!' : ` / NEXT BOSS: ${secondsToBoss}`));
    } else {
        setUiText('bossTimerDisplay', isBossActive ? "BOSS FIGHT!" : `NEXT BOSS: ${secondsToBoss}`);
    }
    const bossTimerColor = (timeToNextBoss < 180 && !isBossActive) ? '#f00' : '#fff';
    if (uiCache.bossTimerColor !== bossTimerColor) {
        uiCache.bossTimerColor = bossTimerColor;
        document.getElementById('bossTimerDisplay').style.color = bossTimerColor;
    }
    let eventText = '';
    if (pendingEnvironment) {
        eventText = `WARNING: ${environmentNames[pendingEnvironment.type]} IN ${Math.ceil(pendingEnvironment.timer / 60)}`;
    } else if (currentEnvironment) {
        eventText = `${environmentNames[currentEnvironment.type]}: ${Math.ceil(currentEnvironment.timer / 60)}`;
    } else if (formationNoticeTimer > 0) {
        eventText = formationNotice;
    }
    setUiText('eventDisplay', eventText);
}

// --- 中断セーブ・再開 ---
// 敵・弾の配置は保存せず、再開時はクリアな画面から（ボス戦中ならボス再出現）。
// 再開したランはランキングに「中断あり」マークが付く。
const RUN_SAVE_KEY = 'ipsmm.runSave.v1';
function saveRunState() {
    if (isTutorialMode || gameState === 'start' || gameState === 'gameover') return;
    try {
        const data = {
            version: 1,
            savedAt: Date.now(),
            runMode, score, shards,
            frameCount, runStartFrame, gameTimeDifficulty,
            bossDefeatedCount, timeToNextBoss, isBossActive,
            curseLevel, grazeBonus, grazeCount,
            pendingLevelUps, pendingBossRewards,
            submittedScoreThisRun, submittedEntryKey,
            runStats,
            player: {
                hp: player.hp, maxHp: player.maxHp, level: player.level,
                xp: player.xp, nextLevelXp: player.nextLevelXp,
                bulletCount: player.bulletCount, fireRate: player.fireRate,
                damage: player.damage, bulletSpeed: player.bulletSpeed,
                bulletSize: player.bulletSize, spread: player.spread,
                pierce: player.pierce, agility: player.agility,
                xpGainMultiplier: player.xpGainMultiplier,
                critChance: player.critChance, critDamage: player.critDamage,
                doctrine: player.doctrine, doctrineKillCount: player.doctrineKillCount,
                hasInversionPulse: player.hasInversionPulse,
                hasExplosionEnlarge: player.hasExplosionEnlarge,
                reflectCount: player.reflectCount, curveRate: player.curveRate,
                shieldCount: player.shieldCount, critExplosion: player.critExplosion,
                stasisPulse: player.stasisPulse, desperateCrit: !!player.desperateCrit,
                canRevive: player.canRevive,
                acquiredNames: player.acquiredUpgrades.map(u => u.name)
            }
        };
        localStorage.setItem(RUN_SAVE_KEY, JSON.stringify(data));
    } catch (e) { /* 保存できなくてもゲームは続行する */ }
}
function loadRunSave() {
    try {
        const data = JSON.parse(localStorage.getItem(RUN_SAVE_KEY) || 'null');
        if (data && data.version === 1 && data.player) return data;
    } catch (e) { /* 壊れていれば無しとして扱う */ }
    return null;
}
function clearRunSave() {
    try { localStorage.removeItem(RUN_SAVE_KEY); } catch (e) { /* 無視 */ }
    updateContinueButton();
}
function updateContinueButton() {
    const btn = document.getElementById('continueButton');
    if (!btn) return;
    const data = loadRunSave();
    if (!data) { btn.style.display = 'none'; return; }
    const sec = Math.max(0, Math.floor(((data.frameCount || 0) - (data.runStartFrame || 0)) / 60));
    btn.style.display = 'block';
    btn.innerText = `続きから（${data.runMode === 'timeAttack' ? '10分TA' : '通常'} ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')} / ${formatScore(data.score || 0)}点）`;
}
function continueRun() {
    const data = loadRunSave();
    if (!data) { updateContinueButton(); return; }
    closeHomePanels();
    document.getElementById('startMenu').style.display = 'none';
    resetGameData();
    runMode = data.runMode === 'timeAttack' ? 'timeAttack' : 'normal';
    updateModeButtons();
    score = data.score || 0;
    shards = data.shards || 0;
    frameCount = data.frameCount || 0;
    runStartFrame = data.runStartFrame || 0;
    gameTimeDifficulty = data.gameTimeDifficulty || 0;
    bossDefeatedCount = data.bossDefeatedCount || 0;
    timeToNextBoss = data.timeToNextBoss || bossIntervalFrames();
    curseLevel = data.curseLevel || 0;
    grazeBonus = data.grazeBonus || 0;
    grazeCount = data.grazeCount || 0;
    lastDamageFrame = frameCount;
    pendingLevelUps = data.pendingLevelUps || 0;
    pendingBossRewards = data.pendingBossRewards || 0;
    submittedScoreThisRun = typeof data.submittedScoreThisRun === 'number' ? data.submittedScoreThisRun : -1;
    submittedEntryKey = data.submittedEntryKey || null;
    if (data.runStats) runStats = Object.assign(createRunStats(), data.runStats);
    Object.assign(player, data.player);
    // 取得済みアップグレードは名前から復元（実変化量は復元できないため
    // 復活時の犠牲は各アップグレードの sacrifice 定義で戻す）
    const poolByName = {};
    upgradePool.concat(evolutionPool).forEach(u => { poolByName[u.name] = u; });
    player.acquiredUpgrades = (data.player.acquiredNames || [])
        .filter(name => poolByName[name])
        .map(name => Object.assign({}, poolByName[name]));
    player.invincibilityTimer = 180;
    runInterrupted = true;
    bestScoreBeforeRun = records.highScore;
    initSe();
    const bgmSelect = document.getElementById('bgmSelect');
    bgm.src = bgmSelect.value;
    bgm.volume = bgmVolume;
    playBgm();
    if (data.isBossActive) spawnBoss();
    updateUI();
    if (pendingLevelUps > 0 || pendingBossRewards > 0) {
        processPendingMenus();
    } else {
        gameState = 'playing';
        loop();
    }
}
function suspendRunToHome() {
    saveRunState();
    document.getElementById('pauseMenu').style.display = 'none';
    closeHomePanels();
    document.getElementById('startMenu').style.display = 'flex';
    bgm.pause();
    gameState = 'start';
    updateStartMenuRecords();
    updateContinueButton();
}

function updateStartMenuRecords() {
    const el = document.getElementById('bestDisplay');
    if (!el) return;
    const parts = [];
    if (records.highScore > 0) {
        parts.push(`BEST: ${formatScore(records.highScore)} / LONGEST: ${formatRunTime(records.longestSurvivalFrames)} / TOTAL BOSS: ${records.totalBossDefeated}`);
    }
    if (records.timeAttackBest > 0) parts.push(`10分TA BEST: ${formatScore(records.timeAttackBest)}`);
    el.innerText = parts.join(' / ');
    updateBestSubmit();
}

// --- 音量管理 ---
const volumeSlider = document.getElementById('volumeSlider');
const volumeValue = document.getElementById('volumeValue');
const muteButton = document.getElementById('muteButton');

function updateVolume(volume, muted) {
    // グローバル変数と実際のaudioオブジェクトの両方を更新
    bgmVolume = volume;
    bgm.volume = bgmVolume;
    bgm.muted = muted;
    settings.volume = volume;
    settings.muted = muted;
    saveGameData();

    // UIの更新
    volumeSlider.value = bgmVolume;
    volumeValue.innerText = `${Math.round(bgmVolume * 100)}%`;
    volumeSlider.disabled = bgm.muted;
    muteButton.innerText = bgm.muted ? 'UNMUTE' : 'MUTE';
}

volumeSlider.addEventListener('input', e => {
    // スライダーを動かしたらミュートは解除する
    const newVolume = parseFloat(e.target.value);
    updateVolume(newVolume, false);
});

muteButton.addEventListener('click', () => {
    // ミュート状態をトグルする
    updateVolume(bgmVolume, !bgm.muted);
});

// 保存済み設定を復元して初期UI状態を設定
(function applySavedSettings() {
    const bgmSelect = document.getElementById('bgmSelect');
    if (settings.bgm && [...bgmSelect.options].some(o => o.value === settings.bgm)) {
        bgmSelect.value = settings.bgm;
    }
    bgmSelect.addEventListener('change', () => {
        settings.bgm = bgmSelect.value;
        saveGameData();
    });
    document.querySelectorAll('.effectSelect').forEach(sel => {
        const key = sel.dataset.effect;
        if (settings[key] !== undefined) sel.value = String(settings[key]);
        sel.addEventListener('change', () => {
            settings[key] = parseFloat(sel.value);
            // スタート／ポーズ両方のセレクトを同期
            document.querySelectorAll(`.effectSelect[data-effect="${key}"]`)
                .forEach(other => { other.value = sel.value; });
            saveGameData();
        });
    });
    updateStartMenuRecords();
    initRanking();
})();
updateVolume(bgmVolume, !!settings.muted);

window.addEventListener('load', () => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('tutorial') === 'true') {
        startGame(true);
    }
});

document.getElementById('startMenu').style.display = 'flex';
