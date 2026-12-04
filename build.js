// Сборка сайта на Vercel:
//  1) копирует index.html в папку public;
//  2) из каждого фото в photos/ делает две версии:
//     - photos-thumb/ — лёгкая (для карточек в каталоге),
//     - photos/       — крупная, в хорошем качестве (для страницы товара и увеличения);
//  3) создаёт photos-manifest.json (какие фото относятся к какому артикулу).
const fs = require('fs');
const path = require('path');

let sharp = null;
try { sharp = require('sharp'); } catch (e) { console.warn('sharp не найден — фото копируются без уменьшения'); }

const OUT = 'public';
const EXT = /\.(jpe?g|png|webp|tiff?)$/i;
const THUMB_WIDTH = 640;   // ширина превью для каталога (WebP)
const FULL_WIDTH = 2400;   // максимальная ширина крупной версии
const CONCURRENCY = 4;

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
fs.copyFileSync('index.html', path.join(OUT, 'index.html'));

// Известные артикулы берём из таблицы товаров, зашитой в index.html:
// так номер находится в имени файла как угодно (35422_wall, 35422-rapport, Aura 35422 и т.д.)
// Ключ артикула (так же, как на сайте): "CO 1001" -> "CO1001", "2401-1 RTE" -> "2401-1"
function artKey(a) { const m = a.match(/^(\S+)\s+(\d\S*)/); return m ? m[1] + m[2] : a.split(/\s+/)[0]; }
const known = new Map(); // артикул в нижнем регистре -> артикул как в таблице
try {
  const html = fs.readFileSync('index.html', 'utf8');
  const raw = JSON.parse(html.match(/const RAW=(\{[\s\S]*?\});\n/)[1]);
  raw.r.forEach(r => { if (r[2]) { const a = artKey(r[2]); known.set(a.toLowerCase(), a); } });
  console.log('Известных артикулов в таблице:', known.size);
} catch (e) { console.warn('Не удалось прочитать таблицу артикулов из index.html:', e.message); }

function lookup(t) {                              // 35422-rapport -> 35422
  while (t) {
    if (known.has(t.toLowerCase())) return known.get(t.toLowerCase());
    const cut = t.replace(/-[^-]*$/, '');
    if (cut === t) break;
    t = cut;
  }
  return null;
}
function findArticles(text) {
  const tokens = text.split(/[^A-Za-z0-9\u0400-\u04FF-]+/).filter(Boolean);
  const found = new Set();
  for (let i = 0; i < tokens.length; i++) {
    // сначала пробуем склеить два соседних слова: "VE 1001" -> "VE1001", "CO 1001" -> "CO1001"
    const pair = i + 1 < tokens.length ? lookup(tokens[i] + tokens[i + 1]) : null;
    if (pair) { found.add(pair); i++; continue; }
    const hit = lookup(tokens[i]);
    if (hit) found.add(hit);
  }
  if (!found.size) tokens.filter(t => /\d/.test(t)).forEach(t => found.add(t)); // запасной вариант
  return [...found];
}

// Клей и грунтовки: у них нет артикула, поэтому фото подбираются по названию
// (бренд + тип + размер, например "Kleo Extra 12", "primer_50", "Спец-Флизелин 35").
const glue = []; // { name, nums:[число], words:[варианты слов] }
try {
  const html = fs.readFileSync('index.html', 'utf8');
  const raw = JSON.parse(html.match(/const RAW=(\{[\s\S]*?\});\n/)[1]);
  const CYR = {                                  // русские слова из названия и их латинские варианты
    'универсальный': ['универсальный', 'универсал', 'universal'],
    'флизелин': ['флизелин', 'fliz', 'fleece', 'спец'],
    'премиум': ['премиум', 'premium'],
    'стык': ['стык', 'joint', 'seam'],
    'стеклообои': ['стеклообои', 'стекло', 'glass']
  };
  const ALIAS = { mini: ['mini', 'extra'] };      // Mini 12 раньше назывался Extra 12
  raw.r.forEach(r => {
    const brand = raw.b[r[0]].split('/').pop().trim();
    if (r[2] || (brand !== 'Kleo' && brand !== 'Quelyd')) return;
    const name = raw.c[r[1]];
    const low = name.toLowerCase().replace(/ё/g, 'е');
    const m = low.match(/(\d+)\s*(?:м²|m|г)(?![a-zа-я0-9])/);
    const words = [];
    (low.match(/[a-z]{3,}/g) || []).filter(w => w !== 'kleo').forEach(w => words.push(...(ALIAS[w] || [w])));
    Object.entries(CYR).forEach(([w, variants]) => { if (low.includes(w)) words.push(...variants); });
    if (m && words.length) glue.push({ name, brand: brand.toLowerCase(), num: m[1], words });
  });
} catch (e) { console.warn('Не удалось прочитать список клея:', e.message); }

function findGlue(text) {
  const low = text.toLowerCase().replace(/ё/g, 'е');
  const nums = (low.match(/\d+/g) || []);
  const hits = [];
  for (const g of glue) {
    if (!nums.includes(g.num)) continue;
    if (!g.words.some(w => low.includes(w))) continue;
    hits.push(g.name);
  }
  return hits;
}

const manifest = {};
const covers = {};      // обложки каталогов: имя каталога -> [{ b: бренд, p: путь }]
const jobs = [];
const glueLog = {};
const coverLog = [];
const norm = t => String(t).toLowerCase().replace(/ё/g, 'е').replace(/[^a-z0-9а-я]+/g, '');

function toJpg(rel) { return rel.replace(EXT, '.jpg'); }

function addPhoto(rel) {
  const parts = rel.split('/');
  
  const base = parts[parts.length - 1].replace(EXT, '');
  // Обложка каталога: файл лежит в папке каталога и называется как эта папка (Aura/Aura.jpg)
  if (parts.length >= 2) {
    const parent = parts[parts.length - 2];
    if (norm(base) && norm(base) === norm(parent)) {   // имя файла должно совпадать с именем папки целиком
      const key = norm(parent);
      (covers[key] = covers[key] || []).push({ b: parts.length >= 3 ? norm(parts[0]) : '', p: 'photos/' + toJpg(rel) });
      coverLog.push(rel);
      return;
    }
  }
  const interior = parts.some(x => /интерьер|interior/i.test(x)) || /interior/i.test(base);
  const cleaned = base.replace(/interior\s*image/i, ' ').replace(/\([^)]*\)/g, ' ');
  const rank = interior ? 3 : /rapport/i.test(base) ? 2 : /wall|square/i.test(base) ? 1 : 0; // обои/ornament, wall/square, rapport, интерьер
  const keys = findArticles(cleaned).filter(a => known.has(a.toLowerCase()));
  const looksGlue = /kleo|quelyd|клей|клеи|грунт|glue|primer/i.test(rel);
  const glueHits = (looksGlue || !keys.length) ? findGlue(rel.replace(/\.[^.]+$/, '')) : [];
  if (glueHits.length) {
    for (const g of glueHits) {
      (manifest[g] = manifest[g] || []).push({ path: 'photos/' + toJpg(rel), rank });
      (glueLog[g] = glueLog[g] || []).push(rel);
    }
    return;
  }
  for (const art of findArticles(cleaned)) {
    (manifest[art] = manifest[art] || []).push({ path: 'photos/' + toJpg(rel), rank });
  }
}

function walk(dir, rel) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    const r = rel ? rel + '/' + e.name : e.name;
    if (e.isDirectory()) walk(full, r);
    else if (EXT.test(e.name)) { addPhoto(r); jobs.push({ src: full, rel: toJpg(r) }); }
  }
}
walk('photos', '');

async function processOne({ src, rel }) {
  const fullDest = path.join(OUT, 'photos', rel);
  const thumbDest = path.join(OUT, 'photos-thumb', rel.replace(/\.jpg$/, '.webp'));
  fs.mkdirSync(path.dirname(fullDest), { recursive: true });
  fs.mkdirSync(path.dirname(thumbDest), { recursive: true });
  try {
    if (!sharp) throw new Error('no sharp');
    // Оригинал читается один раз: сначала крупная версия, превью делается уже из неё (так быстрее)
    const fullBuf = await sharp(src, { failOn: 'none' }).rotate()
      .resize({ width: FULL_WIDTH, withoutEnlargement: true })
      .jpeg({ quality: 84, progressive: true }).toBuffer();
    fs.writeFileSync(fullDest, fullBuf);
    await sharp(fullBuf).resize({ width: THUMB_WIDTH, withoutEnlargement: true })
      .webp({ quality: 72, effort: 3 }).toFile(thumbDest);
  } catch (err) {
    console.warn('Не удалось обработать', src, '-', err.message, '(копирую как есть)');
    fs.copyFileSync(src, fullDest);
    fs.copyFileSync(src, thumbDest);
  }
}

async function main() {
  let next = 0, done = 0;
  async function worker() {
    while (next < jobs.length) {
      const job = jobs[next++];
      await processOne(job);
      if (++done % 50 === 0) console.log(`Обработано фото: ${done}/${jobs.length}`);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const result = {};
  for (const [key, arr] of Object.entries(manifest)) {
    const seen = new Set();
    result[key] = arr
      .filter(x => !seen.has(x.path) && seen.add(x.path))
      .sort((a, b) => (a.rank - b.rank) || a.path.localeCompare(b.path, 'ru', { numeric: true }))
      .map(x => x.path);
  }
  if (Object.keys(covers).length) result.__covers__ = covers;
  fs.writeFileSync(path.join(OUT, 'photos-manifest.json'), JSON.stringify(result));
  console.log('Обложек каталогов найдено:', coverLog.length);
  coverLog.forEach(c => console.log('  обложка:', c));
  console.log('Фото обработано:', jobs.length, '| позиций с фото:', Object.keys(result).length);
  console.log('--- Клей и грунтовки: какое фото к какой карточке ---');
  for (const g of glue) console.log((glueLog[g.name] ? 'OK   ' : 'нет  ') + g.name + (glueLog[g.name] ? '  <-  ' + glueLog[g.name].join(', ') : ''));
}
main().catch(e => { console.error(e); process.exit(1); });
