/**
 * Test that the monkey-patch applies correctly and parallel loading works.
 * Uses a fake extension to verify the loading pipeline.
 */
import { applyPatch } from "../src/patch.js";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import fs from "fs";
import path from "path";
import os from "os";

// Create temp dir with fake extensions
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-turbo-test-"));
const ext1 = path.join(tmpDir, "ext1.ts");
const ext2 = path.join(tmpDir, "ext2.ts");
const ext3 = path.join(tmpDir, "ext3.ts");

fs.writeFileSync(
	ext1,
	`export default function(pi) { pi.on("session_start", () => {}); }`,
);
fs.writeFileSync(
	ext2,
	`export default function(pi) { pi.on("session_start", () => {}); }`,
);
fs.writeFileSync(
	ext3,
	`export default function(pi) { pi.on("session_start", () => {}); }`,
);

// Apply patch
await applyPatch();

// Verify patch is in place
const patched = DefaultResourceLoader.prototype.loadFinalExtensionSet;
console.log(
	"patched:",
	patched.toString().includes("targetedLoadExtensions") ? "YES ✅" : "NO ❌",
);

// Create a loader and test loading
const loader = new DefaultResourceLoader({
	cwd: tmpDir,
	agentDir: path.join(tmpDir, ".pi"),
});

// Call the patched method directly
const result = await loader.loadFinalExtensionSet(
	[ext1, ext2, ext3],
	undefined,
);
console.log("extensions loaded:", result.extensions.length);
console.log("errors:", result.errors.length);
console.log("runtime exists:", !!result.runtime);

// Built-in extension paths (pi >= 0.99 passes `builtin:<name>` paths inside
// extensionPaths): the patched loader must resolve them from the loader's
// builtin registry, not treat them as files.
const builtinLoader = new DefaultResourceLoader({
	cwd: tmpDir,
	agentDir: path.join(tmpDir, ".pi"),
	extensionFactories: [
		{
			name: "turbo-test-builtin",
			builtin: true,
			factory: (pi) => {
				pi.on("session_start", () => {});
			},
		},
	],
});
const builtinResult = await builtinLoader.loadFinalExtensionSet(
	["builtin:turbo-test-builtin", "builtin:does-not-exist", ext1],
	undefined,
);
const loadedPaths = builtinResult.extensions.map((e) => e.path);
const builtinOk =
	loadedPaths.includes("builtin:turbo-test-builtin") &&
	loadedPaths.includes(ext1) &&
	builtinResult.errors.length === 1 &&
	builtinResult.errors[0].path === "builtin:does-not-exist";
console.log(
	"builtin paths:",
	builtinOk
		? "OK ✅ (registry builtin loaded, unknown builtin errors, file ext loaded)"
		: `FAIL ❌ extensions=${JSON.stringify(loadedPaths)} errors=${JSON.stringify(builtinResult.errors)}`,
);

// Replacement semantics (pi >= 0.99): a non-replaceable extension that
// registers the same tool name as a replaceable built-in replaces it.
const replaceLoader = new DefaultResourceLoader({
	cwd: tmpDir,
	agentDir: path.join(tmpDir, ".pi"),
	extensionFactories: [
		{
			name: "turbo-replaceable",
			builtin: true,
			replaceable: true,
			factory: (pi) => {
				pi.registerTool({
					name: "turbo_shared_tool",
					label: "Built-in",
					description: "replaceable builtin tool",
					parameters: { type: "object", properties: {} },
					execute: async () => ({ content: [], details: undefined }),
				});
			},
		},
	],
});
const shadowExt = path.join(tmpDir, "shadow.ts");
fs.writeFileSync(
	shadowExt,
	`export default function(pi) { pi.registerTool({ name: "turbo_shared_tool", label: "Shadow", description: "shadowing tool", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: undefined }) }); }`,
);
const replaceResult = await replaceLoader.loadFinalExtensionSet(
	["builtin:turbo-replaceable", shadowExt],
	undefined,
);
const replacePaths = replaceResult.extensions.map((e) => e.path);
const replaceOk =
	!replacePaths.includes("builtin:turbo-replaceable") &&
	replacePaths.includes(shadowExt) &&
	replaceResult.warnings?.some((w) => w.path === "builtin:turbo-replaceable");
console.log(
	"replaceable omission:",
	replaceOk
		? "OK ✅ (replaceable builtin omitted with warning when shadowed)"
		: `FAIL ❌ extensions=${JSON.stringify(replacePaths)} warnings=${JSON.stringify(replaceResult.warnings)}`,
);

// Cleanup
fs.rmSync(tmpDir, { recursive: true, force: true });

if (
	result.extensions.length === 3 &&
	result.errors.length === 0 &&
	builtinOk &&
	replaceOk
) {
	console.log("\n✅ Patch test passed — 3 extensions loaded in parallel, builtin: paths resolved from registry, replacement semantics intact");
} else {
	console.log("\n❌ Patch test failed");
	process.exit(1);
}
