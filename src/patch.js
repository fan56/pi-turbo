import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { targetedLoadExtensions } from "./targeted-loader.js";
import { recordTiming } from "./timing.js";
import { writeLastRun } from "./last-run.js";
import { applyFooterPatch } from "./footer-patch.js";
import { STATS_SUMMARY } from "./config.js";

// Resolve pi's dist directory (bypasses exports map for internal modules)
const piEntryUrl = import.meta.resolve("@earendil-works/pi-coding-agent");
const piDistDir = path.dirname(fileURLToPath(piEntryUrl));

// Same constant as pi's core/source-info.js BUILTIN_PATH_PREFIX.
const BUILTIN_PATH_PREFIX = "builtin:";

/**
 * Port of pi's omitReplacedExtensions() (resource-loader.js, added in
 * pi 0.99): leave out replaceable extensions (the built-in codemode,
 * tool-search, and mcp extensions) that share a tool, command, or flag
 * name with another extension, and record a warning for replaced
 * `builtin:<name>` extensions. Without this, a third-party MCP/codemode
 * extension would double-load alongside the built-in one.
 */
function omitReplacedBuiltinExtensions(extensions, warnings) {
	const names = (extension) => [
		...[...extension.tools.keys()].map((name) => `tool:${name}`),
		...[...extension.commands.keys()].map((name) => `command:${name}`),
		...[...extension.flags.keys()].map((name) => `flag:${name}`),
	];
	const taken = new Map(
		extensions
			.filter((extension) => !extension.replaceable)
			.flatMap((extension) => names(extension).map((name) => [name, extension])),
	);
	return extensions.filter((extension) => {
		if (!extension.replaceable) return true;
		const replacement = names(extension)
			.map((name) => ({ name, extension: taken.get(name) }))
			.find((value) => value.extension !== undefined);
		if (!replacement) return true;
		if (extension.path.startsWith(BUILTIN_PATH_PREFIX)) {
			const builtinName = extension.path.slice(BUILTIN_PATH_PREFIX.length);
			const [kind, rawName] = replacement.name.split(":", 2);
			const registeredName =
				kind === "command" ? `/${rawName}` : kind === "flag" ? `--${rawName}` : rawName;
			warnings?.push({
				path: extension.path,
				warning: `Extension ${replacement.extension.path} registers ${kind} \`${registeredName}\`, so built-in extension \`${builtinName}\` was not loaded. To use \`${builtinName}\`, run \`pi config\` and make sure it is enabled under Built-in extensions, then disable or remove the existing extension. We recommend only having one or the other loaded at a time.`,
			});
		}
		return false;
	});
}

/**
 * Replicate pi's cli.js bootstrap: process.title, env, warning suppression,
 * and HTTP dispatcher configuration.
 */
export async function initPiEnv() {
	const configUrl = pathToFileURL(path.join(piDistDir, "config.js")).href;
	const { APP_NAME } = await import(configUrl);
	process.title = APP_NAME;
	process.env.PI_CODING_AGENT = "true";
	process.emitWarning = () => {};

	const httpUrl = pathToFileURL(
		path.join(piDistDir, "core/http-dispatcher.js"),
	).href;
	const { configureHttpDispatcher } = await import(httpUrl);
	configureHttpDispatcher();
}

/**
 * Monkey-patch DefaultResourceLoader.prototype.loadFinalExtensionSet
 * to load extensions in parallel chunks instead of serially.
 *
 * Falls back to the original method for the preTrust code path
 * (first-run trust dialog) and on any unexpected error.
 */
export async function applyPatch() {
	try {
		const loaderUrl = pathToFileURL(
			path.join(piDistDir, "core/extensions/loader.js"),
		).href;
		const { loadExtensionsCached, createExtensionRuntime, loadExtensionFromFactory } = await import(
			loaderUrl
		);

		const original = DefaultResourceLoader.prototype.loadFinalExtensionSet;
		if (typeof original !== "function") {
			process.stderr.write(
				"[pi-turbo] loadFinalExtensionSet not found — skipping patch\n",
			);
			return;
		}

		DefaultResourceLoader.prototype.loadFinalExtensionSet = async function (
			extensionPaths,
			preTrustExtensions,
		) {
			// Pre-trust path: keep original behavior (trust dialog + filtered load)
			if (preTrustExtensions) {
				return original.call(this, extensionPaths, preTrustExtensions);
			}

			// PI_TURBO_SERIAL=1 → bypass parallel loading (for A/B baseline)
			if (process.env.PI_TURBO_SERIAL === "1") {
				const t0 = performance.now();
				const result = await original.call(
					this,
					extensionPaths,
					preTrustExtensions,
				);
				const elapsed = performance.now() - t0;
				recordTiming(extensionPaths.length, elapsed);
				if (process.stderr.isTTY) {
					writeLastRun({
						ts: new Date().toISOString(),
						n: extensionPaths.length,
						totalMs: Math.round(elapsed),
						savedMs: 0,
						pct: 0,
						serial: true,
					});
				}
				return result;
			}

			// --- Optimized path: targeted parallel loading ---
			// I/O-bound extensions (e.g. pi-lean-ctx MCP handshake) run in
			// background while CPU-bound extensions load serially.
			//
			// pi >= 0.99 passes enabled built-in extensions as `builtin:<name>`
			// paths inside extensionPaths (e.g. builtin:mcp, builtin:codemode).
			// loadExtensionsCached treats every path as a file, so built-ins
			// must be loaded from the loader's registry instead — mirroring
			// DefaultResourceLoader.loadExtensionPaths() — or they all fail
			// with "Cannot find module .../builtin:<name>".
			const builtinPaths = extensionPaths.filter(
				(p) => typeof p === "string" && p.startsWith(BUILTIN_PATH_PREFIX),
			);
			const normalPaths = extensionPaths.filter(
				(p) => !(typeof p === "string" && p.startsWith(BUILTIN_PATH_PREFIX)),
			);
			const t0 = performance.now();

			let extensionsResult;
			try {
				extensionsResult = await targetedLoadExtensions(
					normalPaths,
					this.cwd,
					this.eventBus,
					loadExtensionsCached,
					createExtensionRuntime,
				);
			} catch (err) {
				process.stderr.write(
					`[pi-turbo] targeted loader failed, falling back to serial: ${err.message}\n`,
				);
				return original.call(this, extensionPaths, preTrustExtensions);
			}

			const elapsed = performance.now() - t0;
			recordTiming(normalPaths.length, elapsed);

			// Built-in extensions (registry-backed, same runtime as normal paths)
			for (const p of builtinPaths) {
				const builtin = this.builtinExtensions?.get(
					p.slice(BUILTIN_PATH_PREFIX.length),
				);
				if (!builtin) {
					extensionsResult.errors.push({
						path: p,
						error: `Unknown built-in extension: ${p}`,
					});
					continue;
				}
				try {
					const extension = await loadExtensionFromFactory(
						builtin.factory,
						this.cwd,
						this.eventBus,
						extensionsResult.runtime,
						p,
					);
					extension.hidden = true;
					extension.replaceable = builtin.replaceable === true;
					extensionsResult.extensions.push(extension);
				} catch (error) {
					extensionsResult.errors.push({
						path: p,
						error: error instanceof Error ? error.message : "failed to load extension",
					});
				}
			}

			// Inline extension factories (same as original; kept last, matching
			// the original's orderedExtensions → inline append order)
			const inlineExtensions = await this.loadExtensionFactories(
				extensionsResult.runtime,
			);
			extensionsResult.extensions.push(...inlineExtensions.extensions);
			extensionsResult.errors.push(...inlineExtensions.errors);

			// Same-name replacement semantics (see omitReplacedBuiltinExtensions
			// above; upstream applies it after inline extensions are appended)
			const replacementWarnings = [];
			extensionsResult.extensions = omitReplacedBuiltinExtensions(
				extensionsResult.extensions,
				replacementWarnings,
			);
			extensionsResult.warnings = [...replacementWarnings];

			// Conflict diagnostics (same as original)
			this.addExtensionConflictDiagnostics(extensionsResult);

			return extensionsResult;
		};

		if (STATS_SUMMARY) {
			process.stderr.write(
				"[pi-turbo] targeted parallel extension loading enabled\n",
			);
		}
	} catch (err) {
		process.stderr.write(
			`[pi-turbo] patch failed, using default loader: ${err.message}\n`,
		);
	}

	// Footer render caching (independent of extension loading patch)
	await applyFooterPatch(piDistDir);
}
