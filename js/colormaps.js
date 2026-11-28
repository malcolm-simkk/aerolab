/* AeroLab — colour lookup tables (256 entries, packed as 0xAABBGGRR for ImageData). */
(function (root) {
  'use strict';

  const pack = (r, g, b) => (255 << 24) | (Math.round(b) << 16) | (Math.round(g) << 8) | Math.round(r);
  const clamp01 = (v) => Math.max(0, Math.min(1, v));

  // "Turbo" (Google AI, Apache-2.0) polynomial approximation: speed
  function turbo(t) {
    const r = 0.13572138 + t * (4.6153926 + t * (-42.66032258 + t * (132.13108234 + t * (-152.94239396 + t * 59.28637943))));
    const g = 0.09140261 + t * (2.19418839 + t * (4.84296658 + t * (-14.18503333 + t * (4.27729857 + t * 2.82956604))));
    const b = 0.1066733 + t * (12.64194608 + t * (-60.58204836 + t * (110.36276771 + t * (-89.90310912 + t * 27.34824973))));
    return [clamp01(r) * 255, clamp01(g) * 255, clamp01(b) * 255];
  }

  // Diverging map with a dark centre (reads well on the black tunnel): pressure & vorticity
  const DIV = [[-1, [150, 220, 255]], [-0.55, [40, 120, 225]], [0, [16, 19, 24]], [0.55, [220, 70, 45]], [1, [255, 214, 140]]];
  function diverging(v) {
    for (let k = 0; k < DIV.length - 1; k++) {
      const [a, ca] = DIV[k], [b, cb] = DIV[k + 1];
      if (v <= b) {
        const t = (v - a) / (b - a);
        return ca.map((c, i) => c + (cb[i] - c) * t);
      }
    }
    return DIV[DIV.length - 1][1];
  }

  const speed = new Uint32Array(256), div = new Uint32Array(256);
  const speedCss = [], divCss = [];
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    const a = turbo(0.05 + 0.9 * t);
    const b = diverging(t * 2 - 1);
    speed[i] = pack(...a);
    div[i] = pack(...b);
    if (i % 32 === 0 || i === 255) {
      speedCss.push(`rgb(${a.map(Math.round).join(',')}) ${(t * 100).toFixed(0)}%`);
      divCss.push(`rgb(${b.map(Math.round).join(',')}) ${(t * 100).toFixed(0)}%`);
    }
  }

  root.Colormaps = {
    speed, div, pack,
    css: { speed: `linear-gradient(90deg, ${speedCss.join(',')})`, div: `linear-gradient(90deg, ${divCss.join(',')})` },
  };
})(typeof window !== 'undefined' ? window : globalThis);
