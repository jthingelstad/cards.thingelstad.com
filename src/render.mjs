// Draw a card: Satori lays the element tree out as SVG with the fonts, and
// resvg (WebAssembly, so the same bytes run on this Mac and on Lambda) turns
// that into pixels, and those into a PNG, or a JPEG for a card with a photo.
//
// A photo card as PNG runs 0.6 to 1.5 MB, past Bluesky's 1,000,000-byte limit
// for a link card's image; as a JPEG (jpeg-js, pure JavaScript, quality 82,
// no chroma subsampling, so white type over a photo keeps its edges) it is a
// fifth of that or less. A card of type and flat colour stays PNG, which is
// smaller and sharper there.
//
// The fonts are static Inter (400, 500, 600) and Inter Tight (700, 800) from
// Fontsource 5.3.0, the release the sites' shared/fonts come from, and for
// Things 4 Good's cards its own faces: Courier Prime 400, its jar labels'
// typewriter (since 2026-12-07; Newsreader before), and Hanken Grotesk 500,
// and for Road Sign Math's Overpass 700 and 800 (2026-10-31). Satori reads WOFF but not WOFF2 or variable
// fonts, so the card carries its own static copies (tools/package.mjs puts
// them beside the bundle as fonts/).
//
// Those fonts have no emoji, so Satori asks for each one and gets Twemoji's
// SVG (@twemoji/svg 15.0.0, jdecked's Twemoji, graphics CC-BY 4.0), drawn as
// an image in the line. They sit beside the fonts as emoji/.
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import jpeg from 'jpeg-js';
import satori from 'satori';
import fs from 'node:fs/promises';
import path from 'node:path';
import { HEIGHT, WIDTH } from './card.mjs';

// [name, weight, Fontsource package, style]; the package names the files.
export const FONTS = [
  ['Inter', 400, 'inter'],
  ['Inter', 500, 'inter'],
  ['Inter', 600, 'inter'],
  ['Inter Tight', 700, 'inter-tight'],
  ['Inter Tight', 800, 'inter-tight'],
  ['Courier Prime', 400, 'courier-prime'],
  ['Hanken Grotesk', 500, 'hanken-grotesk'],
  ['Overpass', 700, 'overpass'],
  ['Overpass', 800, 'overpass'],
].flatMap(([name, weight, pkg, style = 'normal']) =>
  ['latin', 'latin-ext', ...(pkg.startsWith('inter') ? ['cyrillic', 'cyrillic-ext', 'greek'] : [])].map((subset) => ({
    name: subset === 'latin' ? name : `${name} ${subset}`,
    family: name,
    weight,
    style,
    pkg,
    file: `${pkg}-${subset}-${weight}-${style}.woff`,
  })),
);

// Satori reads one file for a font name, so each file has its own name, and a
// style that asks for Inter gets the list: Inter, Inter latin-ext, and so on.
// Under one name only the first file was read, and "Łódź" drew as boxes.
const FAMILIES = Object.fromEntries(
  [...new Set(FONTS.map((font) => font.family))].map((family) => [
    family,
    [...new Set(FONTS.filter((font) => font.family === family).map((font) => font.name))].join(', '),
  ]),
);

/** An element tree with every font family spelled out as its files' names. */
export function withFamilies(node) {
  if (Array.isArray(node)) return node.map(withFamilies);
  if (!node?.props) return node;
  const { style, children } = node.props;
  const family = FAMILIES[style?.fontFamily];
  return {
    ...node,
    props: {
      ...node.props,
      ...(family && { style: { ...style, fontFamily: family } }),
      ...(children !== undefined && { children: withFamilies(children) }),
    },
  };
}

const ZWJ = 0x200d;
const VS16 = 0xfe0f;

const svgName = (points) => `${points.map((point) => point.toString(16)).join('-')}.svg`;

/** Twemoji's files to try for an emoji: its code points in hex, without
    U+FE0F unless it is a joined (ZWJ) sequence, the way Twemoji names them;
    then without U+FE0F at all, for the few joined ones Twemoji names bare. */
export function emojiFiles(segment) {
  const points = [...segment].map((c) => c.codePointAt(0));
  const bare = points.filter((point) => point !== VS16);
  return [...new Set([svgName(points.includes(ZWJ) ? points : bare), svgName(bare)])];
}

// An emoji newer than the set draws as nothing rather than a missing-glyph box.
const BLANK = `data:image/svg+xml;base64,${Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36"/>',
).toString('base64')}`;

const emoji = new Map();

/** Satori's loadAdditionalAsset: an emoji's image; nothing for other scripts. */
export function emojiAsset(dir) {
  return async (languageCode, segment) => {
    if (languageCode !== 'emoji') return [];
    const [file, ...rest] = emojiFiles(segment);
    if (!emoji.has(file)) {
      let uri = BLANK;
      for (const name of [file, ...rest]) {
        const data = await fs.readFile(path.join(dir, 'emoji', name)).catch(() => null);
        if (data) {
          uri = `data:image/svg+xml;base64,${data.toString('base64')}`;
          break;
        }
      }
      emoji.set(file, uri);
    }
    return emoji.get(file);
  };
}

let ready;

/** Load the fonts and resvg once per process. dir holds fonts/ and resvg.wasm. */
export function prepare(dir) {
  ready ??= (async () => {
    const [wasm, ...fonts] = await Promise.all([
      fs.readFile(path.join(dir, 'resvg.wasm')),
      ...FONTS.map((font) => fs.readFile(path.join(dir, 'fonts', font.file))),
    ]);
    await initWasm(wasm);
    return FONTS.map((font, i) => ({ name: font.name, weight: font.weight, style: font.style, data: fonts[i] }));
  })();
  ready.catch(() => {
    ready = undefined;
  });
  return ready;
}

const QUALITY = 82;

/** The image for an element tree: a PNG, or with format 'jpeg' a JPEG. */
export async function render(element, dir, { format = 'png' } = {}) {
  const fonts = await prepare(dir);
  const svg = await satori(withFamilies(element), { width: WIDTH, height: HEIGHT, fonts, loadAdditionalAsset: emojiAsset(dir) });
  const resvg = new Resvg(svg, { fitTo: { mode: 'width', value: WIDTH }, font: { loadSystemFonts: false } });
  const image = resvg.render();
  try {
    if (format === 'jpeg') {
      // The card is opaque, so the alpha jpeg-js drops was always 255.
      const { data } = jpeg.encode({ data: image.pixels, width: image.width, height: image.height }, QUALITY);
      return Buffer.from(data);
    }
    return Buffer.from(image.asPng());
  } finally {
    image.free();
    resvg.free();
  }
}
