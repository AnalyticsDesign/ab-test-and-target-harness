import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { build } from "esbuild";

const common = { bundle: true, format: "iife", target: "es2020", minify: true, metafile: true };
const hashOf = async (file) => createHash("sha256").update(await readFile(file)).digest("hex").slice(0, 12);
// 読む側が読まれる側のハッシュを焼くので、読まれる側から順に作る: editor → preview → runtime
// ビジュアルエディタは別ファイル。プレビューの別ファイルが `~edit.<n>` のときだけ /s/editor/<hash>.js を読む
const editor = await build({ ...common, entryPoints: ["src/editor/entry.ts"], banner: { js: "/*! wtt-editor */" }, outfile: "dist/editor.iife.js" });
const editorHash = await hashOf("dist/editor.iife.js");
// 決定 50: プレビューは別ファイル。runtime は内容のハッシュ入りの URL で読む(edge は同じ build のハッシュだけを返す = 版が食い違わない)
const preview = await build({
  ...common,
  entryPoints: ["src/preview-entry.ts"],
  banner: { js: "/*! wtt-preview */" },
  outfile: "dist/preview.iife.js",
  define: { __WTT_EDITOR_HASH__: JSON.stringify(editorHash) },
});
const previewHash = await hashOf("dist/preview.iife.js");
const result = await build({
  ...common,
  entryPoints: ["src/index.ts"],
  banner: { js: "/*! wtt-runtime */" }, // bootstrap 結合後の識別 marker(edge テストが検証)
  outfile: "dist/runtime.iife.js",
  define: { __WTT_PREVIEW_HASH__: JSON.stringify(previewHash) },
});
await writeFile("dist/meta.json", JSON.stringify(result.metafile));
await writeFile("dist/preview-meta.json", JSON.stringify(preview.metafile));
await writeFile("dist/editor-meta.json", JSON.stringify(editor.metafile));
await writeFile("dist/preview.hash", previewHash);
await writeFile("dist/editor.hash", editorHash);
console.log(`built dist/runtime.iife.js, dist/preview.iife.js (preview ${previewHash}) and dist/editor.iife.js (editor ${editorHash})`);
