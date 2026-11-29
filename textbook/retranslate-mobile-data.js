const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");

const dir = __dirname;
const sourceFile = path.join(dir, "mobile-data.js");
const backupFile = path.join(dir, "mobile-data-backup.js");
const progressFile = path.join(dir, "retranslate-mobile-data-progress.json");
const endpoint = "https://drivingschool-globaltalk.netlify.app/.netlify/functions/translate";
const deviceId = "dev_0d427ab97bef48329cba32404901b6e8";
const languages = ["vi", "en", "zh", "pt", "id", "ne", "my"];
const testText = "安全を意識した乗り降りと、正しい運転姿勢を身につける。";
const tested = {
  vi: "Hãy học cách lên xuống xe an toàn và phát triển tư thế lái xe đúng cách.",
  en: "Learn safe ways to get in and out of the vehicle, and develop the correct driving posture.",
  zh: "学习安全上下车的方法，并养成正确的驾驶姿势。",
  pt: "Aprenda maneiras seguras de entrar e sair do veículo e desenvolva a postura correta ao dirigir.",
  id: "Pelajari cara aman untuk masuk dan keluar kendaraan, serta kembangkan postur mengemudi yang benar.",
  ne: "गाडी भित्र र बाहिर निस्कने सुरक्षित तरिकाहरू सिक्नुहोस्, र सही ड्राइभिङ मुद्रा विकास गर्नुहोस्।",
  my: "ယာဉ်ပေါ်မှ ဘေးကင်းစွာ ဝင်ထွက်နည်းများကို လေ့လာပြီး မှန်ကန်သော မောင်းနှင်မှုပုံစံကို ပြုစုပျိုးထောင်ပါ။"
};

function loadItems(source) {
  const context = {};
  vm.runInNewContext(source + "\n;globalThis.data = MOBILE_ITEMS;", context, { timeout: 10000 });
  if (!Array.isArray(context.data)) throw new Error("MOBILE_ITEMS を読み取れません。");
  return context.data;
}

function persist(progress) {
  const temp = progressFile + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(progress));
  fs.copyFileSync(temp, progressFile);
  fs.unlinkSync(temp);
}

async function requestTranslation(text) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, target_langs: languages, source_lang: "JA", device_id: deviceId })
  });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(`翻訳API ${response.status}: ${data.error || JSON.stringify(data)}`);
    error.usage = data.usage;
    throw error;
  }
  if (!data.texts || !languages.every(code => typeof data.texts[code] === "string" && data.texts[code].trim())) {
    throw new Error("7言語の翻訳結果が揃いません。");
  }
  return { translations: data.texts, usage: data.usage };
}

async function run() {
  const source = fs.readFileSync(sourceFile, "utf8");
  const sourceHash = crypto.createHash("sha256").update(source).digest("hex");
  const items = loadItems(source);
  const blocks = items.flatMap(item => item.blocks || []);
  const japanese = blocks.flatMap(block => (block.ja || []).map(entry => entry && entry.text).filter(text => typeof text === "string" && text.trim()));
  const unique = [...new Set(japanese)];
  if (items.length !== 38 || japanese.length !== 1740) throw new Error(`対象数が想定と異なるため停止（項目 ${items.length}、日本語文 ${japanese.length}）。`);

  let progress = fs.existsSync(progressFile) ? JSON.parse(fs.readFileSync(progressFile, "utf8")) : null;
  if (progress && progress.sourceHash !== sourceHash) throw new Error("進捗ファイルと元データが一致しません。");
  if (!progress) progress = { sourceHash, cache: { [testText]: tested }, completed: 1 };
  const cache = progress.cache;
  if (!languages.every(code => cache[testText] && cache[testText][code])) throw new Error("先行テストの結果がありません。");
  const pending = unique.filter(text => !cache[text]);
  const plannedChars = pending.reduce((n, text) => n + text.length, 0);
  console.log(JSON.stringify({ items: items.length, blocks: blocks.length, japaneseTexts: japanese.length,
    allTextCharacters: japanese.reduce((n, text) => n + text.length, 0), uniqueTexts: unique.length,
    duplicatesReused: japanese.length - unique.length, requestsRemaining: pending.length,
    additionalCharacters: plannedChars, estimatedUsedAfterRun: 1124 + plannedChars,
    quotaTotal: 60000, estimatedRemaining: 60000 - 1124 - plannedChars }, null, 2));

  if (fs.existsSync(backupFile)) {
    const hash = crypto.createHash("sha256").update(fs.readFileSync(backupFile)).digest("hex");
    if (hash !== sourceHash) throw new Error("指定バックアップ mobile-data-backup.js が元データと異なります。");
  } else {
    fs.copyFileSync(sourceFile, backupFile, fs.constants.COPYFILE_EXCL);
    console.log("バックアップを作成しました: " + backupFile);
  }

  let usage = null;
  let done = 0;
  for (const text of pending) {
    const result = await requestTranslation(text);
    cache[text] = result.translations;
    progress.completed = Object.keys(cache).length;
    progress.updatedAt = new Date().toISOString();
    persist(progress);
    usage = result.usage || usage;
    done++;
    const stillNeeded = unique.filter(value => !cache[value]).reduce((n, value) => n + value.length, 0);
    if (usage && Number.isFinite(usage.totalLimit) && usage.totalLimit - usage.used < stillNeeded) {
      throw new Error(`残り枠が不足するため進捗を保存して停止（未処理 ${stillNeeded} 文字）。`);
    }
    if (done % 10 === 0 || done === pending.length) console.log(`翻訳済み ${Object.keys(cache).length}/${unique.length} 種類`);
  }

  if (unique.some(text => !cache[text] || !languages.every(code => cache[text][code]))) throw new Error("未翻訳文が残っています。元データは更新しません。");
  for (const block of blocks) {
    for (const lang of languages) {
      if (!Array.isArray(block[lang])) block[lang] = [];
      for (let i = 0; i < block.ja.length; i++) {
        const original = block.ja[i];
        if (!original || typeof original.text !== "string" || !original.text.trim()) continue;
        const old = block[lang][i] || {};
        block[lang][i] = { ...old, label: old.label || original.label || "", text: cache[original.text][lang] };
      }
    }
  }
  if (crypto.createHash("sha256").update(fs.readFileSync(sourceFile)).digest("hex") !== sourceHash) throw new Error("処理中に元データが変わったため、上書きせず停止しました。");
  const temp = sourceFile + ".retranslate.tmp";
  fs.writeFileSync(temp, "const MOBILE_ITEMS = " + JSON.stringify(items, null, 2) + ";\n", "utf8");
  fs.renameSync(temp, sourceFile);
  progress.finishedAt = new Date().toISOString();
  progress.finalUsage = usage;
  persist(progress);
  console.log(JSON.stringify({ result: "完了", items: items.length, japaneseTexts: japanese.length,
    uniqueTexts: unique.length, languages, usage, sourceFile, backupFile, progressFile }, null, 2));
}

if (process.argv[2] === "--run") run().catch(error => { console.error(error.message); process.exitCode = 1; });
else console.log("実行: node retranslate-mobile-data.js --run");
