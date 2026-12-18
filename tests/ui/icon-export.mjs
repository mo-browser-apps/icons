// Run against the real Chromium renderer: ICON_PROVIDER=mock npm run dev -- --automation
// Then: node tests/ui/icon-export.mjs [output-directory]
// No image API calls; native export uses an automatically answered save dialog.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { PNG } from "pngjs"
import { agent, mobrowser } from "../helpers/mobrowser-cli.mjs"

const output = path.resolve(process.argv[2] ?? mkdtempSync(path.join(tmpdir(), "moicons-export-")))
mkdirSync(output, { recursive: true })
const evaluate = (expression) => agent("eval", "--expr", expression).value
const readPng = (file) => PNG.sync.read(readFileSync(file))

function inspect({ width, height, data }) {
  const pixel = (x, y) => {
    const offset = (y * width + x) * 4
    return Array.from(data.subarray(offset, offset + 4))
  }
  let partial = 0, borderMax = 0
  let minX = width, minY = height, maxX = -1, maxY = -1
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const alpha = data[(y * width + x) * 4 + 3]
      if (alpha > 0 && alpha < 255) partial++
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) borderMax = Math.max(borderMax, alpha)
      if (alpha === 255) {
        minX = Math.min(minX, x); minY = Math.min(minY, y)
        maxX = Math.max(maxX, x); maxY = Math.max(maxY, y)
      }
    }
  }
  const midX = Math.floor(width / 2)
  return {
    width, height, partial, borderMax, opaqueBounds: [minX, minY, maxX, maxY],
    corners: [pixel(0, 0)[3], pixel(width - 1, 0)[3], pixel(0, height - 1)[3], pixel(width - 1, height - 1)[3]],
    center: pixel(midX, Math.floor(height / 2)),
    topShadow: pixel(midX, Math.floor(height * 0.09))[3],
    bottomShadow: pixel(midX, Math.floor(height * 0.92))[3],
  }
}

// Generate the master in the renderer once. Read exported PNGs directly from disk.
const prepared = evaluate(`(async () => {
  const { prepareIcon } = await import('/lib/prepare-icon.ts');
  const make = (w, h, color) => {
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = color; ctx.fillRect(0, 0, w, h);
    return { canvas, ctx };
  };
  const pixels = async (url) => {
    const bitmap = await createImageBitmap(await (await fetch(url)).blob());
    const { canvas, ctx } = make(bitmap.width, bitmap.height, 'transparent');
    ctx.drawImage(bitmap, 0, 0); bitmap.close();
    return { width: canvas.width, height: canvas.height,
      data: ctx.getImageData(0, 0, canvas.width, canvas.height).data };
  };
  const solid=make(1024,1024,'#4a90d2').canvas.toDataURL();
  const finished=await prepareIcon(solid);
  window.__iconExportTest = { finished };
  const rectangle=make(1600,800,'#4a90d2');
  rectangle.ctx.fillStyle='#ff0000';
  rectangle.ctx.beginPath(); rectangle.ctx.arc(800,400,180,0,Math.PI*2); rectangle.ctx.fill();
  const rectPixels=await pixels(await prepareIcon(rectangle.canvas.toDataURL()));
  const redAt=(x,y)=>rectPixels.data[(y*1024+x)*4]>240 && rectPixels.data[(y*1024+x)*4+1]<10;
  let redWidth=0,redHeight=0;
  for(let i=0;i<1024;i++) { if(redAt(i,512)) redWidth++; if(redAt(512,i)) redHeight++; }
  let rejectsInvalid=false;
  try { await prepareIcon('data:image/png;base64,aW52YWxpZA=='); } catch { rejectsInvalid=true; }
  return {solid,finished,redWidth,redHeight,rejectsInvalid};
})()`)

const master = PNG.sync.read(Buffer.from(prepared.finished.split(",")[1], "base64"))
const masterStats = inspect(master)
assert.equal(masterStats.width, 1024)
assert.equal(masterStats.height, 1024)
assert.deepEqual(masterStats.corners, [0, 0, 0, 0])
assert.equal(masterStats.borderMax, 0, "shadow must fade out before the canvas edge")
assert.deepEqual(masterStats.opaqueBounds, [100, 100, 923, 923])
assert.deepEqual(masterStats.center, [74, 144, 210, 255], "preserve artwork colors")
assert.ok(masterStats.partial > 1000, "antialiasing and a soft shadow must survive")
assert.ok(masterStats.bottomShadow > masterStats.topShadow, "shadow is offset downward")
assert.ok(Math.abs(prepared.redWidth - prepared.redHeight) <= 1, "rectangular input must not stretch the subject")
assert.ok(prepared.rejectsInvalid, "reject invalid image data")
writeFileSync(path.join(output, "before.png"), Buffer.from(prepared.solid.split(",")[1], "base64"))
writeFileSync(path.join(output, "after.png"), Buffer.from(prepared.finished.split(",")[1], "base64"))

// Export the same master through the real main-process service for both targets.
const exportPath = path.join(output, "Regression.icns")
const icoPath = path.join(output, "Regression.ico")
for (const [format, target] of [["ICNS", exportPath], ["ICO", icoPath]]) {
  agent("answer-dialog", "--path", target)
  const saved = evaluate(`(async () => {
    const {ipc}=await import('/gen/ipc.ts');
    const {IconFormat}=await import('/gen/app.ts');
    const bytes=new Uint8Array(await (await fetch(window.__iconExportTest.finished)).arrayBuffer());
    return await ipc.app.SaveIcon({imageData:bytes, historyId:"", format:IconFormat.${format}});
  })()`)
  assert.equal(saved.canceled, false)
  assert.equal(saved.iconPath, target)
}

const iconset = path.join(output, "Regression.iconset")
const files = readdirSync(iconset).filter((name) => name.endsWith(".png"))
assert.equal(files.length, 10)
const representations = []
for (const file of files) {
  const match = file.match(/^icon_(\d+)x\d+(@2x)?\.png$/)
  assert.ok(match)
  const expectedSize = Number(match[1]) * (match[2] ? 2 : 1)
  const stats = inspect(readPng(path.join(iconset, file)))
  assert.equal(stats.width, expectedSize, file)
  assert.equal(stats.height, expectedSize, file)
  assert.deepEqual(stats.corners, [0, 0, 0, 0], file)
  assert.equal(stats.center[3], 255, file)
  assert.ok(stats.partial > 0, file)
  representations.push({ file, ...stats })
}

// MoBrowser independently decodes the containers and all required representations.
for (const [format, target] of [["ico", icoPath], ["icns", exportPath], ["iconset", iconset]]) {
  mobrowser("icon", "--validate", "--targets", format, "--source", target)
}
const ico = readFileSync(icoPath)
assert.equal(ico.readUInt16LE(4), 10)
const sizes = [256, 128, 96, 64, 48, 40, 32, 24, 20, 16]
for (const [i, size] of sizes.entries()) {
  const entry = 6 + i * 16
  assert.equal(ico[entry] || 256, size)
  assert.equal(ico[entry + 1] || 256, size)
  const start = ico.readUInt32LE(entry + 12)
  const frame = ico.subarray(start, start + ico.readUInt32LE(entry + 8))
  if (size === 256) {
    const expected = PNG.sync.read(readFileSync(path.join(iconset, "icon_256x256.png")))
    assert.deepEqual(PNG.sync.read(frame).data, expected.data)
    continue
  }
  const stride = Math.ceil(size / 32) * 4
  const maskStart = 40 + size * size * 4
  assert.equal(frame.readUInt32LE(8), size * 2)
  assert.equal(frame.length, maskStart + stride * size)
  let partialAlpha = false
  for (let row = 0; row < size; row++) for (let x = 0; x < size; x++) {
    const alpha = frame[40 + 4 * (row * size + x) + 3]
    const masked = !!(frame[maskStart + row * stride + (x >> 3)] & (0x80 >> (x % 8)))
    assert.equal(masked, alpha === 0)
    if (alpha > 0 && alpha < 255) partialAlpha = true
  }
  assert.ok(partialAlpha, `${size}px frame preserves translucent edges`)
  // Compare the bottom-up bitmap with the independent, top-down PNG in the iconset.
  if (size === 16 || size === 32) {
    const {data} = PNG.sync.read(readFileSync(path.join(iconset, `icon_${size}x${size}.png`)))
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const src = 4 * (y * size + x), dst = 40 + 4 * ((size - 1 - y) * size + x)
      assert.deepEqual([...frame.subarray(dst, dst + 4)], [data[src+2], data[src+1], data[src], data[src+3]])
    }
  }
}

if (process.platform === "darwin") {
  const extracted = path.join(output, "Roundtrip.iconset")
  execFileSync("iconutil", ["-c", "iconset", exportPath, "-o", extracted])
  for (const file of files) {
    const a = readPng(path.join(iconset, file)), b = readPng(path.join(extracted, file))
    assert.equal(a.width, b.width, file)
    assert.equal(a.height, b.height, file)
    let color = 0
    for (let i = 0; i < a.data.length; i += 4) {
      const alpha = a.data[i + 3]
      assert.equal(alpha, b.data[i + 3], `${file}: ICNS must preserve alpha exactly`)
      for (let c = 0; c < 3; c++) {
        color = Math.max(color, Math.abs(a.data[i + c] - b.data[i + c]) * alpha / 255)
      }
    }
    // Apple can round the small RGB/mask entries during alpha conversion.
    const tolerance = file === "icon_16x16.png" || file === "icon_32x32.png" ? 1 : 0
    assert.ok(color <= tolerance, `${file}: visible color drift ${color}`)
  }
}
assert.deepEqual(readPng(path.join(iconset, "icon_512x512@2x.png")).data, master.data,
  "the 1024px export must match the prepared preview exactly")
writeFileSync(path.join(output, "checks.json"), JSON.stringify({master:masterStats,representations}, null, 2))
console.log(`PASS: mask, margins, shadow, aspect ratio, invalid input, multi-size ICO and ICNS exports, transparency and preview equality.\nArtifacts: ${output}`)
