import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

const icons = ["apple-touch-icon.png", "icon-192.png", "icon-512.png", "manifest.webmanifest"];
const characters = ["gemini", "chatgpt", "claude", "deepseek", "doubao", "workbuddy",
  "grok", "kimi", "qwen", "glm", "cursor", "terminal"];
const svgMarks = new Set(["claude", "deepseek", "grok", "kimi", "qwen", "glm", "cursor"]);
const themeFiles = [
  "sun.webp", "moon.webp", "glass.webp", "glass-night.webp", "sakura.webp", "sakura-night.webp",
  "bare.webp", "goods.webp", "surprise.webp",
  ...characters.flatMap(name => [
    name + ".webp", name + "-face.webp", name + "-motion.webp",
    name + (svgMarks.has(name) ? "-mark.svg" : "-mark.webp"),
  ]),
];

export default defineConfig(({ mode, command }) => {
  const demo = mode === "demo";
  const env = loadEnv(mode, import.meta.dirname, "POKOPOP_");
  const dir = env.POKOPOP_THEME_DIR || "local-theme";
  if (!/^[a-z0-9_-]+$/i.test(dir)) throw new Error("Expected a single theme directory name");
  const root = resolve(import.meta.dirname, "public");
  const hasArt = !demo && themeFiles.every(file => existsSync(resolve(root, dir, file)));
  return {
    base: "./",
    plugins: [react(), {
      name: "pokopop-public-files",
      apply: "build",
      generateBundle() {
        for (const fileName of icons) {
          this.emitFile({ type: "asset", fileName, source: readFileSync(resolve(root, fileName)) });
        }
        if (hasArt) for (const file of themeFiles) {
          this.emitFile({ type: "asset", fileName: "local-theme/" + file, source: readFileSync(resolve(root, dir, file)) });
        }
      },
    }],
    define: {
      __DECK_ART__: JSON.stringify(hasArt),
      __DECK_ART_DIR__: JSON.stringify(command === "serve" && hasArt ? dir : "local-theme"),
      __OFFLINE_DEMO__: JSON.stringify(demo),
    },
    // A partial or unrelated folder must never leak into a static site or iOS bundle.
    build: { outDir: "dist", copyPublicDir: false },
  };
});
