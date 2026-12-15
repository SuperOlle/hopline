import {existsSync, readFileSync, readdirSync, writeFileSync} from "node:fs";
import {basename, dirname, join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import Ajv from "ajv";
import standalone from "ajv/dist/standalone/index.js";
import {build} from "esbuild";
import {schemas} from "./schemas.js";

const root = dirname(fileURLToPath(import.meta.url));
const vendor = resolve(root, "../src/vendor");
const ajv = new Ajv({allErrors: true, ownProperties: true, allowUnionTypes: true, code: {source: true, esm: true}});
for (const [name, schema] of Object.entries(schemas)) ajv.addSchema(schema, name);
const moduleName = "hopline:schema-validators";
const result = await build({
  absWorkingDir: root,
  entryPoints: ["editor.js"],
  outfile: join(vendor, "code-editor.js"),
  globalName: "HoplineCodeEditor",
  format: "iife",
  target: "chrome100",
  bundle: true,
  minify: true,
  write: false,
  metafile: true,
  banner: {js: "/*! Hopline editor bundle. See CODE-EDITOR-LICENSES.txt. */"},
  plugins: [{
    name: "schema-validators",
    setup(builder) {
      builder.onResolve({filter: /^hopline:schema-validators$/}, () => ({path: moduleName, namespace: "schemas"}));
      builder.onLoad({filter: /.*/, namespace: "schemas"}, () => ({
        contents: standalone(ajv, Object.fromEntries(Object.keys(schemas).map(name => [name, name]))),
        resolveDir: root
      }));
    }
  }]
});

const licenses = new Map();
for (const input of Object.keys(result.metafile.inputs)) {
  if (!input.includes("node_modules/")) continue;
  let folder = dirname(resolve(root, input)), manifest;
  while (folder !== dirname(folder)) {
    const file = join(folder, "package.json");
    if (existsSync(file)) {
      manifest = JSON.parse(readFileSync(file, "utf8"));
      if (manifest.name && manifest.version) break;
    }
    folder = dirname(folder);
  }
  if (!manifest?.name || !manifest.version) throw Error("Missing package information for " + input);
  const label = manifest.name + " " + manifest.version;
  if (licenses.has(label)) continue;
  const license = readdirSync(folder).find(name => /^(?:license|licence|copying)(?:\.|$)/i.test(name));
  const licensePath = license ? join(folder, license) : manifest.name === "saxes" ?
    join(root, "SAXES-LICENSE.txt") : null;
  if (!licensePath) throw Error("Missing license for " + label);
  licenses.set(label, readFileSync(licensePath, "utf8").trim());
}
for (const file of result.outputFiles) writeFileSync(file.path, file.contents);
writeFileSync(join(vendor, "CODE-EDITOR-LICENSES.txt"),
  [...licenses].sort(([a], [b]) => a.localeCompare(b)).map(([label, license]) => label + "\n\n" + license).join("\n\n" + "-".repeat(72) + "\n\n") + "\n");
console.log("Built " + basename(result.outputFiles[0].path));
