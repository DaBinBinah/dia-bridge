import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { pathToFileURL } from "node:url"

const exec = promisify(execFile)
const MAX_INPUT = 1024 * 1024
const RENDER_TIMEOUT_MS = process.platform === "win32" ? 20000 : 8000

async function browserBinary() {
  const candidates = process.platform === "darwin"
    ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
       "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]
    : process.platform === "win32"
      ? [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA]
        .filter(Boolean).flatMap(root => ["Google/Chrome/Application/chrome.exe",
          "Microsoft/Edge/Application/msedge.exe"].map(bin => path.join(root, bin)))
      : ["/usr/bin/chromium", "/usr/bin/google-chrome"]
  for (const bin of candidates) {
    try { await fs.access(bin, fs.constants.X_OK); return bin } catch {}
  }
}

// Parse into an inert template. Render ONLY the illustration as an SVG image:
// image mode disables scripts, external resources, navigation and user interaction.
// Never navigate a browser to the generated document or use a signed-in profile.
function wrapper(html) {
  return `<!doctype html><meta charset=utf-8>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-preview'">
<style>*{margin:0}body{display:grid;place-items:center;height:100vh;background:white}img{width:100%;height:100vh;object-fit:contain}</style>
<img><script nonce="preview">
const t=document.createElement("template");
t.innerHTML=new TextDecoder().decode(Uint8Array.from(atob("${Buffer.from(html).toString("base64")}"), c=>c.charCodeAt(0)));
const svg=t.content.querySelector("svg");
if(svg){
  const style=document.createElementNS("http://www.w3.org/2000/svg","style");
  style.textContent=Array.from(t.content.querySelectorAll("style"),s=>s.textContent).join("\\n");
  svg.prepend(style);
  document.querySelector("img").src="data:image/svg+xml;charset=utf-8,"+encodeURIComponent(new XMLSerializer().serializeToString(svg));
}
</script>`
}

export async function htmlPreview(file, { signal, deadlineMs = Date.now() + RENDER_TIMEOUT_MS,
  cache = path.join(os.homedir(), ".cache", "dia-bridge", "previews") } = {}) {
  if (!/\.html?$/i.test(file) || deadlineMs - Date.now() < 1000) return
  const fh = await fs.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
  let html
  try {
    const stat = await fh.stat()
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > MAX_INPUT) return
    const buf = Buffer.alloc(stat.size)
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
    if (bytesRead !== buf.length) return
    html = buf.toString("utf8")
  } finally { await fh.close() }
  if (!/<svg[\s>]/i.test(html)) return
  const bin = await browserBinary()
  if (!bin) return
  await fs.mkdir(cache, { recursive: true, mode: 0o700 })
  const page = wrapper(html)
  const output = path.join(cache, `${createHash("sha256").update(page).digest("hex")}.png`)
  try { if ((await fs.lstat(output)).isFile()) return output } catch {}
  const tmp = await fs.mkdtemp(path.join(cache, "render-"))
  try {
    const input = path.join(tmp, "preview.html")
    const png = path.join(tmp, "preview.png")
    await fs.writeFile(input, page, { mode: 0o600 })
    await exec(bin, ["--headless", "--disable-gpu", "--disable-extensions", "--disable-background-networking",
      "--no-first-run", "--no-default-browser-check", `--user-data-dir=${path.join(tmp, "profile")}`,
      "--window-size=1000,780", "--hide-scrollbars", "--virtual-time-budget=1000",
      `--screenshot=${png}`, pathToFileURL(input).href], {
      signal, timeout: Math.max(1, Math.min(RENDER_TIMEOUT_MS, deadlineMs - Date.now())), windowsHide: true,
    })
    await fs.rename(png, output)
    return output
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
}
