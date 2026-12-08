import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = dirname(HERE);
const entry = join(HERE, "src", "app.js");
const cssPath = join(HERE, "src", "style.css");
const logoPath = join(PLUGIN_ROOT, "assets", "logo.svg");
const outFile = join(HERE, "dist", "app.html");

const res = await build({
  entryPoints: [entry],
  bundle: true,
  format: "esm",
  minify: true,
  write: false,
  target: ["es2022"]
});

const js = res.outputFiles[0].text.replace(/<\/script>/gi, "<\\/script>");
const css = readFileSync(cssPath, "utf8");
const logoSvg = readFileSync(logoPath, "utf8");

const splashCss = `
#anti-splash {
  position: fixed;
  inset: 0;
  z-index: 9999;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  background: radial-gradient(circle at 50% 35%, #162231 0%, #0b1119 72%, #070b11 100%);
  color: #e6f4ff;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  transition: opacity 0.22s ease, transform 0.22s ease;
}
#anti-splash.fade-out {
  opacity: 0;
  transform: scale(1.015);
  pointer-events: none;
}
.anti-splash-logo {
  width: 84px;
  height: 84px;
  filter: drop-shadow(0 12px 28px rgba(64, 214, 255, 0.22));
}
.anti-splash-logo #anti-code-mark {
  animation: antiFloat 2.2s ease-in-out infinite;
  transform-origin: 64px 58px;
}
.anti-splash-logo #anti-orbit-front {
  animation: antiOrbitGlow 2.2s ease-in-out infinite;
}
@keyframes antiFloat {
  0%, 100% { transform: translateY(0px); }
  50% { transform: translateY(-4.5px); }
}
@keyframes antiOrbitGlow {
  0%, 100% { opacity: 0.85; }
  50% { opacity: 1; filter: drop-shadow(0 0 6px #70f0ff); }
}
.anti-splash-title {
  font-size: 16px;
  font-weight: 700;
  letter-spacing: 0.08em;
  background: linear-gradient(180deg, #f3fbff 0%, #9dc2d6 55%, #5c7f96 100%);
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
}
.anti-splash-bar {
  width: 140px;
  height: 3px;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.2);
  overflow: hidden;
}
.anti-splash-bar > i {
  display: block;
  width: 48%;
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, #38bdf8, #70f0ff, #d4fcff);
  animation: antiSlide 1.1s ease-in-out infinite;
}
@keyframes antiSlide {
  0% { transform: translateX(-110%); }
  100% { transform: translateX(240%); }
}
.anti-splash-sub {
  font-size: 11.5px;
  color: #8aa2b8;
  letter-spacing: 0.02em;
}
`;

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Anti-IDE</title>
  <style>${splashCss}${css}</style>
</head>
<body>
  <div id="anti-splash">
    <div class="anti-splash-logo">${logoSvg}</div>
    <div class="anti-splash-title">ANTI-IDE</div>
    <div class="anti-splash-bar"><i></i></div>
    <div class="anti-splash-sub">正在连接工作区与代码引擎…</div>
  </div>
  <div id="app"></div>
  <script type="module">${js}</script>
</body>
</html>
`;

mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, html, "utf8");
console.log(`Built ${outFile} (${(Buffer.byteLength(html) / 1024).toFixed(1)} KB)`);
