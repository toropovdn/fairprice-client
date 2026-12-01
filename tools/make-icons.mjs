// Значок fairprice: рисунок, который отдаёт и PNG (Chromium), и SVG (Firefox).
//
// Зачем свой растеризатор, а не картинка из редактора: в этом каталоге нет ни PIL, ни
// ImageMagick, ни rsvg, а главное — рисунок должен быть воспроизводимым. Иконка из
// бинарного файла живёт своей жизнью: её нельзя пересобрать, нельзя объяснить в ревью,
// а правку в 2 пикселя не видно в диффе. Здесь же вся геометрия — это строки кода.
//
// Почему две формы файлов, а не одна:
//   * Chrome значок в SVG НЕ принимает — в справке сказано прямо: «WebP and SVG files are
//     not supported» (developer.chrome.com, документация по manifest/icons);
//   * Firefox принимает: «You can use SVG, and the browser scales your icon appropriately»
//     (MDN, manifest.json/icons), размеры при этом в манифесте всё равно указываются.
// Поэтому Chrome получает четыре PNG, Firefox — вектор, а PNG остаются в сборке у обоих.
//
// Как рисовать заново:  node tools/make-icons.mjs            (выбранный вариант в src/icons)
//                        node tools/make-icons.mjs --variant 5 --out /tmp/иное
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const U = 128; // дизайнерская сетка: все координаты ниже — в ней, 0..128
const SS = 4;  // подвыборка на пиксель: даёт гладкий край без библиотек
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
export const CHOSEN = 3; // вариант, выбранный владельцем 01.12.2026

// ---------- PNG ----------
const CRC = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
const crc32 = (buf) => { let c = ~0; for (const b of buf) c = CRC[(c ^ b) & 255] ^ (c >>> 8); return ~c >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, crc]);
}
// Кодировщик сознательно без сжатия с потерями и без палитры: RGBA, 8 бит на канал.
export function encodePNG(w, h, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  const stride = w * 4;
  const raw = Buffer.alloc(h * (stride + 1));
  for (let y = 0; y < h; y++) { raw[y * (stride + 1)] = 0; rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride); }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- цвета ----------
const COL = Object.freeze({
  navy: [16, 35, 59, 255], blue: [47, 111, 235, 255], amber: [245, 159, 0, 255], white: [255, 255, 255, 255],
});
const hex = (c) => '#' + c.slice(0, 3).map((v) => v.toString(16).padStart(2, '0')).join('');
const round = (n) => Math.round(n * 1000) / 1000;

// ---------- фигуры: у каждой есть и проверка «точка внутри», и своя запись в SVG ----------
const poly = (points, color, { rot = 0, ox = 64, oy = 64 } = {}) => ({
  color,
  test(x, y) {
    if (rot) { const c = Math.cos(-rot), s = Math.sin(-rot), dx = x - ox, dy = y - oy; const nx = ox + dx * c - dy * s, ny = oy + dx * s + dy * c; x = nx; y = ny; }
    let inside = false;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const [xi, yi] = points[i], [xj, yj] = points[j];
      if (((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)) inside = !inside;
    }
    return inside;
  },
  svg: `<polygon points="${points.map(([x, y]) => `${x},${y}`).join(' ')}" fill="${hex(color)}"${rot ? ` transform="rotate(${round((rot * 180) / Math.PI)} ${ox} ${oy})"` : ''}/>`,
});
const circle = (cx, cy, r, color) => ({ color, test: (x, y) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r, svg: `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${hex(color)}"/>` });
const ring = (cx, cy, R, r, color) => ({
  color,
  test: (x, y) => { const d2 = (x - cx) ** 2 + (y - cy) ** 2; return d2 <= R * R && d2 >= r * r; },
  svg: `<circle cx="${cx}" cy="${cy}" r="${round((R + r) / 2)}" fill="none" stroke="${hex(color)}" stroke-width="${round(R - r)}"/>`,
});
const rrect = (x, y, w, h, rx, color) => ({
  color,
  test(px, py) {
    const x1 = x + w, y1 = y + h;
    if (px < x || px > x1 || py < y || py > y1) return false;
    const cx = Math.min(Math.max(px, x + rx), x1 - rx), cy = Math.min(Math.max(py, y + rx), y1 - rx);
    return (px - cx) ** 2 + (py - cy) ** 2 <= rx * rx;
  },
  svg: `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${hex(color)}"/>`,
});
const capsule = (x1, y1, x2, y2, r, color) => ({
  color,
  test(x, y) {
    const dx = x2 - x1, dy = y2 - y1, L2 = dx * dx + dy * dy;
    let t = L2 ? ((x - x1) * dx + (y - y1) * dy) / L2 : 0; t = Math.min(1, Math.max(0, t));
    return (x - (x1 + t * dx)) ** 2 + (y - (y1 + t * dy)) ** 2 <= r * r;
  },
  svg: `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${hex(color)}" stroke-width="${round(2 * r)}" stroke-linecap="round"/>`,
});
// Ярлык: тело + носик, дырка-пимпочка вырезается правилом evenodd. Основание носика заходит
// внутрь тела намеренно: без перекрытия у скруглённого угла остаётся щель и носик выглядит
// оторванным (проверено картой пикселей в текстовом виде — глазами иконку не проверить).
const tagBody = (color, { hole = [46, 64, 8.5] } = {}) => ({
  color,
  test(x, y) {
    if (!(rrect(24, 24, 88, 80, 16, color).test(x, y) || poly([[30, 26], [6, 64], [30, 102]], color).test(x, y))) return false;
    return (x - hole[0]) ** 2 + (y - hole[1]) ** 2 > hole[2] * hole[2];
  },
  // Путь собран из трёх подпутей с правилом nonzero (по умолчанию): тело и носик намотаны
  // в одну сторону и потому складываются в объединение, а дырка намотана в обратную и
  // потому вычитается. С evenodd перекрытие тела с носиком стало бы дыркой — так и выглядел
  // бы «оторванный носик», от которого избавлялись в растре.
  svg: `<path fill="${hex(color)}" d="M40 24H96A16 16 0 0 1 112 40V88A16 16 0 0 1 96 104H40A16 16 0 0 1 24 88V40A16 16 0 0 1 40 24Z M30 26L30 102L6 64Z M${hole[0]} ${round(hole[1] - hole[2])}A${hole[2]} ${hole[2]} 0 1 0 ${hole[0]} ${round(hole[1] + hole[2])}A${hole[2]} ${hole[2]} 0 1 0 ${hole[0]} ${round(hole[1] - hole[2])}Z"/>`,
});
const tagHalf = (color, side) => ({
  color,
  test(x, y) {
    if (side === 'left' ? x > 68 : x < 68) return false;
    if (!(rrect(24, 24, 88, 80, 16, color).test(x, y) || poly([[30, 26], [6, 64], [30, 102]], color).test(x, y))) return false;
    return (x - 46) ** 2 + (y - 64) ** 2 > 8.5 * 8.5;
  },
  svg: null, // половинку ярлыка в SVG не выражаю без clipPath, а нужного варианта среди выбранных нет
});

// ---------- растеризация ----------
export function render(scene, size, subsample = SS) {
  const out = Buffer.alloc(size * size * 4);
  const k = U / size;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let ar = 0, ag = 0, ab = 0, aa = 0;
      for (let sy = 0; sy < subsample; sy++) {
        for (let sx = 0; sx < subsample; sx++) {
          const x = (px + (sx + 0.5) / subsample) * k, y = (py + (sy + 0.5) / subsample) * k;
          let col = null;
          for (const s of scene) if (s.test(x, y)) col = s.color;
          if (col) { const a = col[3] / 255; ar += col[0] * a; ag += col[1] * a; ab += col[2] * a; aa += a; }
        }
      }
      const i = (py * size + px) * 4;
      if (aa > 0) {
        out[i] = Math.round(ar / aa); out[i + 1] = Math.round(ag / aa); out[i + 2] = Math.round(ab / aa);
        out[i + 3] = Math.round((aa / (subsample * subsample)) * 255);
      }
    }
  }
  return out;
}

export function toSvg(scene, size = U) {
  const parts = [];
  for (const s of scene) {
    if (!s.svg) throw new Error('фигуру нельзя записать в SVG: нет описания — молча рисовать не то нельзя');
    parts.push('  ' + s.svg);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${U} ${U}" width="${size}" height="${size}">\n${parts.join('\n')}\n</svg>\n`;
}

// ---------- варианты ----------
const upArrow = (color, cx = 82) => [
  capsule(cx, 92, cx, 62, 7, color), capsule(cx, 46, cx - 16, 65, 7, color), capsule(cx, 46, cx + 16, 65, 7, color),
];
const notEqual = (color, { cx = 64, cy = 64, half = 26, r = 7.5 } = {}) => [
  capsule(cx - half, cy + 16, cx + half, cy + 16, r, color),
  capsule(cx - half, cy - 16, cx + half, cy - 16, r, color),
  capsule(cx - half + 2, cy + 30, cx + half - 2, cy - 30, r, color),
];
const chevronUp = (color, cx = 56, cy = 54, w = 11, h = 10, r = 5.5) => [
  capsule(cx, cy - h, cx - w, cy + h * 0.4, r, color), capsule(cx, cy - h, cx + w, cy + h * 0.4, r, color),
];

export const VARIANTS = Object.freeze([
  { id: 1, name: 'ярлык + стрелка вверх', scene: [tagBody(COL.navy), ...upArrow(COL.white)] },
  { id: 2, name: 'знак «не равно» на плашке', scene: [rrect(8, 8, 112, 112, 26, COL.blue), ...notEqual(COL.white)] },
  {
    id: 3, name: 'три столбика цен', // ← выбран владельцем 01.12.2026
    scene: [rrect(8, 8, 112, 112, 26, COL.navy),
      rrect(37, 70, 16, 28, 8, COL.white), rrect(56, 38, 16, 60, 8, COL.amber), rrect(75, 56, 16, 42, 8, COL.white)],
  },
  { id: 4, name: 'лупа + проверка', scene: [ring(56, 54, 36, 22, COL.blue), capsule(80, 78, 100, 98, 12, COL.blue), ...chevronUp(COL.navy)] },
  { id: 5, name: 'ярлык из двух половин', scene: [tagHalf(COL.navy, 'left'), tagHalf(COL.amber, 'right')] },
  { id: 6, name: 'ярлык + «не равно»', scene: [tagBody(COL.blue), ...notEqual(COL.white, { cx: 80, cy: 64, half: 20, r: 6.5 })] },
]);

export const SIZES = Object.freeze([16, 32, 48, 128]);

function parseArgs(argv) {
  const args = { variant: CHOSEN, out: path.join(ROOT, 'src', 'icons'), quiet: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--variant') args.variant = Number(argv[++i]);
    else if (argv[i] === '--out') args.out = argv[++i];
    else if (argv[i] === '--quiet') args.quiet = true;
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const variant = VARIANTS.find((v) => v.id === args.variant);
  if (!variant) throw new Error(`варианта ${args.variant} нет; есть ${VARIANTS.map((v) => v.id).join(', ')}`);
  fs.mkdirSync(args.out, { recursive: true });
  const written = [];
  for (const size of SIZES) {
    const file = path.join(args.out, `icon-${size}.png`);
    fs.writeFileSync(file, encodePNG(size, size, render(variant.scene, size)));
    written.push(`icon-${size}.png`);
  }
  const svgFile = path.join(args.out, 'icon.svg');
  fs.writeFileSync(svgFile, toSvg(variant.scene));
  written.push('icon.svg');
  if (!args.quiet) {
    console.log(`вариант ${variant.id} («${variant.name}») → ${args.out}`);
    console.log('записано: ' + written.join(', '));
  }
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) main();
