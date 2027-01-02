import { copyFileSync, globSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

// Only the Node entry points used by our locked versions. No browser distributions,
// CLI (qrcode/bin and yargs), sources, test builds, pnpm links or nested node_modules.
const runtimeFiles = {
  qrcode: ["lib/**/*.js"],
  ws: ["index.js", "wrapper.mjs", "lib/*.js"],
  zod: ["index.js", "v3/**/*.js"],
  dijkstrajs: ["dijkstra.js"],
  pngjs: ["lib/*.js"],
};

export function windowsPackageLayout(root, appDir) {
  const desktop = join(root, "apps", "desktop", "node_modules");
  const protocol = realpathSync(join(desktop, "@vpad", "protocol"));
  const qrcode = realpathSync(join(desktop, "qrcode"));
  const fromQr = createRequire(join(qrcode, "package.json"));
  const sources = {
    "@vpad/protocol": protocol,
    qrcode,
    ws: realpathSync(join(desktop, "ws")),
    zod: realpathSync(join(protocol, "node_modules", "zod")),
    dijkstrajs: dirname(fromQr.resolve("dijkstrajs/package.json")),
    pngjs: dirname(fromQr.resolve("pngjs/package.json")),
  };
  return Object.entries(sources).map(([name, source]) => ({
    name, source, destination: join(appDir, "node_modules", name),
  }));
}

function copy(source, destination) {
  if (!lstatSync(source).isFile()) throw new Error("打包时只允许普通文件");
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(source, destination);
}

function copyBuiltJs(project, output) {
  // Source filenames determine what ships. tsc doesn't remove stale output.
  for (const file of globSync("*.ts", { cwd: join(project, "src") })) {
    if (/\.(?:test|spec|d)\.ts$/.test(file)) continue;
    const js = file.replace(/\.ts$/, ".js");
    copy(join(project, "dist", js), join(output, js));
  }
}

export function copyWindowsRuntimePackages(root, appDir) {
  const layout = windowsPackageLayout(root, appDir);
  for (const { name, source, destination } of layout) {
    const manifest = join(source, "package.json");
    if (JSON.parse(readFileSync(manifest, "utf8")).name !== name) throw new Error("运行包名称不匹配");
    copy(manifest, join(destination, "package.json"));
    if (name === "@vpad/protocol") {
      copyBuiltJs(source, join(destination, "dist"));
      continue;
    }
    const files = globSync([...runtimeFiles[name], "LICENSE*", "license*"], { cwd: source });
    for (const file of new Set(files)) {
      if (/(^|[\\/])(?:node_modules|tests?|__tests__)([\\/]|$)|\.(?:spec|test)\.js$/.test(file)) continue;
      copy(join(source, file), join(destination, file));
    }
  }
  return layout;
}

export function stageWindowsApp(root, appDir) {
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, "package.json"), '{"private":true,"type":"module"}\n');
  for (const file of ["start-desktop.mjs", "desktop-config.mjs"]) {
    copy(join(root, "scripts", file), join(appDir, "scripts", file));
  }
  copyBuiltJs(join(root, "apps", "desktop"), join(appDir, "apps", "desktop", "dist"));
  copyWindowsRuntimePackages(root, appDir);
  // The relative import from start-desktop and desktop's bare package import
  // must reference one ESM instance, even without workspace symlinks.
  const protocol = join(appDir, "packages", "protocol", "dist");
  mkdirSync(protocol, { recursive: true });
  writeFileSync(join(protocol, "index.js"), 'export * from "@vpad/protocol";\n');
}
