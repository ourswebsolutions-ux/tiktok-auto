'use strict';
// Every saved image is a PNG. ChatGPT normally delivers PNG; a JPEG / WEBP is converted - inside the Chrome tab
// (Chrome decodes every format) or with Electron's own image decoder.

const isPng = (buf) => buf && buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;

async function convertInPage(page, buf) {
  if (!page || typeof page.evaluate !== 'function') return null;
  const b64 = await page.evaluate(async (data) => {
    const bin = atob(data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const bmp = await createImageBitmap(new Blob([bytes]));
    const canvas = new OffscreenCanvas(bmp.width, bmp.height);
    canvas.getContext('2d').drawImage(bmp, 0, 0);
    const out = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
    let s = '';
    for (let i = 0; i < out.length; i += 0x8000) s += String.fromCharCode.apply(null, out.subarray(i, i + 0x8000));
    return btoa(s);
  }, buf.toString('base64')).catch(() => null);
  const png = b64 ? Buffer.from(b64, 'base64') : null;
  return isPng(png) ? png : null;
}

function convertWithElectron(buf) {
  try {
    // eslint-disable-next-line global-require
    const { nativeImage } = require('electron');
    if (!nativeImage) return null;
    const img = nativeImage.createFromBuffer(buf);
    if (img.isEmpty()) return null;
    const png = img.toPNG();
    return isPng(png) ? png : null;
  } catch (_) { return null; }
}

// Returns PNG bytes, or null if the image could not be converted.
async function toPng(buf, page) {
  if (isPng(buf)) return buf;
  return (await convertInPage(page, buf)) || convertWithElectron(buf);
}

module.exports = { toPng, isPng, convertWithElectron };
