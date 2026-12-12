// Talks to the Foundry Local daemon. No `vscode` import here on purpose —
// everything below is plain Node so selfcheck.ts can exercise it.
//
// Verified against Foundry Local CLI 0.10.3. Note that the published REST
// reference is stale: this build serves /v1/* and /status only. The documented
// /openai/* and /foundry/list routes 404, so model management goes via the CLI.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** The AI Toolkit serves the same /v1 API on a fixed port; the CLI picks a random one. */
const AITK_DEFAULT_PORT = 5272;

/**
 * Both spellings, because a dual-stack box may resolve `localhost` to ::1 while
 * the server only listens on IPv4 (or the reverse).
 */
const AITK_HOSTS = ['127.0.0.1', 'localhost'];

// ---------------------------------------------------------------- CLI lookup

/**
 * winget installs `foundry.exe`, but a shim install can leave a `.cmd` instead.
 * Since Node 18.20 a `.cmd`/`.bat` cannot be spawned without `shell: true`
 * (it throws EINVAL), so the real executable is tried first and the shim is
 * only used as a fallback — see execCli.
 */
const CLI_CANDIDATES =
	process.platform === 'win32'
		? ['foundry.exe', 'foundry.cmd', 'foundry.bat', 'foundry']
		: ['foundry'];

let cliOverride: string | undefined;
let resolvedCli: string | undefined;

/** Escape hatch for a CLI that isn't on PATH — common on Windows, where VS Code
 *  keeps the pre-install PATH until it's restarted. */
export function setCliPath(value: string | undefined): void {
	cliOverride = value?.trim() || undefined;
	resolvedCli = undefined;
}

function candidates(): string[] {
	return cliOverride ? [cliOverride] : CLI_CANDIDATES;
}

/** A `.cmd`/`.bat` shim only runs through a shell, which means quoting matters. */
function needsShell(bin: string): boolean {
	return process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
}

function quote(arg: string): string {
	return `"${arg.replace(/(["\\])/g, '\\$1')}"`;
}

/**
 * Model ids reach a shell on Windows shim installs and a terminal in the manage
 * command, so validate before either. Catalog ids look like
 * `qwen2.5-0.5b-instruct-generic-gpu:4`.
 */
export function assertSafeModelId(id: string): string {
	if (!/^[A-Za-z0-9._:-]+$/.test(id)) {
		throw new Error(`Refusing to pass an unexpected model id to the CLI: ${JSON.stringify(id)}`);
	}
	return id;
}

/** Spawn the CLI, trying each candidate name until one exists. */
async function execCli(
	args: string[],
	timeout: number
): Promise<{ stdout: string; stderr: string }> {
	let lastError: unknown;
	for (const bin of resolvedCli ? [resolvedCli] : candidates()) {
		try {
			const shell = needsShell(bin);
			const result = await run(shell ? quote(bin) : bin, shell ? args.map(quote) : args, {
				timeout,
				shell,
				windowsHide: true,
				maxBuffer: 16 * 1024 * 1024, // the full catalog is large
			});
			resolvedCli = bin;
			return result;
		} catch (err: any) {
			// Keep trying other spellings only when this one doesn't exist.
			if (err?.code !== 'ENOENT' && err?.code !== 'EACCES' && err?.code !== 'EINVAL') {
				throw err;
			}
			lastError = err;
		}
	}
	throw lastError ?? new Error('The `foundry` CLI was not found on PATH.');
}

/** The command line to show a user, e.g. in a terminal. */
export function cliCommandLine(args: string[]): string {
	const bin = resolvedCli ?? cliOverride ?? 'foundry';
	return [/\s/.test(bin) ? quote(bin) : bin, ...args].join(' ');
}

/** Per-platform install hint. Foundry Local supports Windows, macOS and Linux. */
export function installHint(): string {
	switch (process.platform) {
		case 'win32':
			return 'Install it with `winget install Microsoft.FoundryLocal`, then restart VS Code so it picks up the new PATH.';
		case 'darwin':
			return 'Install it with `brew tap microsoft/foundrylocal && brew install foundrylocal`.';
		default:
			return (
				'Download the Linux asset from https://github.com/microsoft/Foundry-Local/releases ' +
				'and put `foundry` on PATH, or set `foundryLocal.cliPath`. You can also skip the CLI ' +
				'entirely by pointing `foundryLocal.endpoint` at an already-running server.'
			);
	}
}

export interface Model {
	/** The id accepted by /v1/chat/completions, e.g. `qwen2.5-0.5b-instruct-generic-gpu`. */
	id: string;
	/** Short alias, e.g. `qwen2.5-0.5b`. */
	alias?: string;
	device?: string;
	supportsToolCalling?: boolean;
	/** True when the model accepts image input (`inputModalities` includes `image`). */
	supportsVision?: boolean;
	cached?: boolean;
	fileSizeMb?: number;
	/** Total context window in tokens, from `foundry model info`. */
	contextLength?: number;
}

export type OaiContentPart =
	| { type: 'text'; text: string }
	| { type: 'image_url'; image_url: { url: string } };

export interface OaiMessage {
	role: 'system' | 'user' | 'assistant' | 'tool';
	content: string | OaiContentPart[] | null;
	tool_call_id?: string;
	tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
}

/** Flatten tool calls/results into plain text for servers that reject structured tool history. */
export function stripToolHistory(messages: OaiMessage[]): OaiMessage[] {
	const out: OaiMessage[] = [];
	for (const m of messages) {
		if (m.role === 'tool') {
			out.push({ role: 'user', content: `Tool result:\n${typeof m.content === 'string' ? m.content : ''}` });
		} else if (m.tool_calls?.length) {
			const calls = m.tool_calls.map((c) => `Called ${c.function.name}(${c.function.arguments})`).join('\n');
			const text = typeof m.content === 'string' ? m.content : '';
			out.push({ role: 'assistant', content: [text, calls].filter(Boolean).join('\n') });
		} else {
			out.push(m);
		}
	}
	return out;
}

// ---------------------------------------------------------------- CLI

/** Run `foundry ... -o json`. Returns undefined if the CLI is absent or errors. */
async function cliJson<T>(args: string[], timeout = 60_000): Promise<T | undefined> {
	try {
		const { stdout } = await execCli([...args, '-o', 'json'], timeout);
		return JSON.parse(stdout) as T;
	} catch {
		return undefined;
	}
}

export async function cliAvailable(): Promise<boolean> {
	return (await cliJson<unknown>(['server', 'status'], 10_000)) !== undefined;
}

// ---------------------------------------------------------------- endpoint

async function alive(base: string): Promise<boolean> {
	try {
		return (await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(1500) })).ok;
	} catch {
		return false;
	}
}

interface ServerStatus {
	running: boolean;
	webUrls?: string[];
}

let cached: string | undefined;

/**
 * Resolve the server base URL. The CLI binds a fresh random port on every start,
 * so this has to be discovered rather than configured.
 */
export async function discoverEndpoint(configured?: string): Promise<string> {
	if (configured) {
		return configured.replace(/\/+$/, '');
	}
	if (cached && (await alive(cached))) {
		return cached;
	}

	let status = await cliJson<ServerStatus>(['server', 'status'], 15_000);
	if (!status?.running) {
		// First start also downloads execution providers, which is slow.
		await cliJson(['server', 'start'], 600_000);
		status = await cliJson<ServerStatus>(['server', 'status'], 15_000);
	}

	const url = status?.webUrls?.[0];
	if (!url) {
		throw new Error(`Foundry Local is not reachable. ${installHint()}`);
	}
	return (cached = url.replace(/\/+$/, ''));
}

/** Resolve the separate, fixed-port Foundry Toolkit server without using the CLI. */
export async function discoverToolkitEndpoint(): Promise<string> {
	for (const host of AITK_HOSTS) {
		const endpoint = `http://${host}:${AITK_DEFAULT_PORT}`;
		if (await alive(endpoint)) {
			return endpoint;
		}
	}
	throw new Error('Foundry Toolkit is not running on port 5272.');
}

/** Called after a request fails, so the next one re-discovers a restarted daemon. */
export function forgetEndpoint(): void {
	cached = undefined;
}

// ---------------------------------------------------------------- models

interface V1Models {
	data: { id: string; parent?: string }[];
}

interface CliModels {
	models: { id: string; alias?: string; displayName?: string; type?: string; device?: string; cached?: boolean; fileSizeMb?: number; supportsToolCalling?: boolean }[];
}

/**
 * Downloaded models available for chat.
 *
 * /v1/models is the source of truth because it also works for an AI Toolkit
 * server with no CLI installed, but it omits capabilities — so enrich from the
 * CLI when it's there. Getting `supportsToolCalling` wrong breaks agent mode.
 */
export async function listModels(base: string): Promise<Model[]> {
	const res = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(30_000) });
	if (!res.ok) {
		throw new Error(`GET ${base}/v1/models -> ${res.status}`);
	}
	const { data } = (await res.json()) as V1Models;

	const cli = await cliJson<CliModels>(['model', 'list', '--cached']);
	// /v1 ids carry a `:version` suffix; the CLI's `displayName` doesn't, so key on the stripped form.
	const meta = new Map(cli?.models.map((m) => [stripVersion(m.displayName ?? m.id), m]) ?? []);

	// `model list` omits the context length; only `model info` reports it.
	const contextLengths = new Map<string, number | undefined>();
	const vision = new Map<string, boolean>();
	await Promise.all(
		[...new Set([...meta.values()].map((m) => m.alias).filter((a): a is string => !!a))].map(async (alias) => {
			const info = await cliJson<{
				model?: { contextLength?: number; variants?: { displayName?: string }[] };
				inputModalities?: string[];
			}>(['model', 'info', assertSafeModelId(alias)], 15_000);
			for (const v of info?.model?.variants ?? []) {
				if (v.displayName) {
					contextLengths.set(v.displayName, info?.model?.contextLength);
					vision.set(v.displayName, info?.inputModalities?.includes('image') ?? false);
				}
			}
		})
	);

	return data
		.filter((m) => {
			if (!cli) {
				return true;
			}
			// /v1/models lists the whole catalog; the CLI knows which are downloaded.
			const type = meta.get(stripVersion(m.id))?.type;
			return type !== undefined && /chat|multimodal|unknown/i.test(type); // hide whisper / embedding models
		})
		.map((m) => {
			const extra = meta.get(stripVersion(m.id));
			return {
				id: m.id,
				alias: m.parent ?? extra?.alias,
				device: extra?.device,
				supportsToolCalling: extra?.supportsToolCalling ?? false,
				cached: true,
				fileSizeMb: extra?.fileSizeMb,
				supportsVision: vision.get(stripVersion(m.id)) ?? false,
				contextLength: contextLengths.get(stripVersion(m.id)),
			};
		});
}

/** Full catalog, including models that aren't downloaded yet. CLI only. */
export async function listCatalog(): Promise<Model[]> {
	const cli = await cliJson<CliModels>(['model', 'list', '--type', 'chat'], 120_000);
	if (!cli) {
		throw new Error(`The \`foundry\` CLI is required to browse the model catalog. ${installHint()}`);
	}
	return cli.models.map((m) => ({
		id: m.displayName ?? stripVersion(m.id),
		alias: m.alias,
		device: m.device,
		supportsToolCalling: m.supportsToolCalling,
		cached: m.cached,
		fileSizeMb: m.fileSizeMb,
	}));
}

export function stripVersion(id: string): string {
	return id.replace(/:\d+$/, '');
}

/**
 * Page a model into the daemon. Idempotent; slow the first time.
 *
 * There is no HTTP route for this on 0.10.3, so the CLI is the only way. A
 * plain AI Toolkit server with no CLI installed can therefore only use models
 * that something else already loaded.
 */
export async function loadModel(id: string): Promise<void> {
	try {
		await execCli(['model', 'load', assertSafeModelId(id)], 600_000);
	} catch (err: any) {
		const detail = String(err?.stderr || err?.message || err).trim();
		throw new Error(
			`Could not load ${id}. Foundry Local only answers for models that are resident in ` +
				`memory, and loading needs the \`foundry\` CLI. ${installHint()} ${detail}`
		);
	}
}

/**
 * No tokenizer endpoint exists on 0.10.3 (it 404s), and the models here span
 * several tokenizers anyway. Four characters per token is the usual estimate.
 */
export function estimateTokens(text: string): number {
	return Math.ceil(text.length / 4);
}

// ---------------------------------------------------------------- streaming

export interface ToolCallDelta {
	index: number;
	id?: string;
	function?: { name?: string; arguments?: string };
}

export interface ChatChunk {
	choices?: {
		delta?: {
			content?: string | null;
			reasoning_content?: string | null;
			reasoning?: string | null;
			tool_calls?: ToolCallDelta[];
		};
		finish_reason?: string | null;
	}[];
	error?: { message?: string } | string;
}

/** Split an SSE byte stream into `data:` payloads. */
export async function* sseData(stream: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
	const decoder = new TextDecoder();
	let buf = '';
	for await (const chunk of stream) {
		buf += decoder.decode(chunk, { stream: true });
		let nl: number;
		while ((nl = buf.indexOf('\n')) >= 0) {
			const line = buf.slice(0, nl).trim();
			buf = buf.slice(nl + 1);
			if (line.startsWith('data:')) {
				yield line.slice(5).trim();
			}
		}
	}
}

export async function* streamChat(
	base: string,
	body: object,
	signal: AbortSignal
): AsyncGenerator<ChatChunk> {
	const res = await fetch(`${base}/v1/chat/completions`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ ...body, stream: true }),
		signal,
	});
	if (!res.ok || !res.body) {
		// The body carries the OpenAI-shaped error, including "model is not loaded".
		const text = await res.text().catch(() => '');
		let detail = text;
		try {
			detail = JSON.parse(text)?.error?.message ?? text;
		} catch {
			/* not JSON */
		}
		throw new Error(detail || `Foundry Local returned ${res.status}`);
	}
	for await (const data of sseData(res.body as unknown as AsyncIterable<Uint8Array>)) {
		if (data === '[DONE]') {
			return;
		}
		try {
			yield JSON.parse(data) as ChatChunk;
		} catch {
			// keep-alive comments and other non-JSON frames
		}
	}
}

/**
 * OpenAI streams tool calls as fragments keyed by `index`; the name and the
 * JSON arguments both arrive a few characters at a time.
 */
export class ToolCallAccumulator {
	private readonly calls: { id: string; name: string; args: string }[] = [];

	push(deltas: ToolCallDelta[] | undefined): void {
		for (const d of deltas ?? []) {
			const call = (this.calls[d.index] ??= { id: '', name: '', args: '' });
			if (d.id) {
				call.id = d.id;
			}
			if (d.function?.name) {
				call.name += d.function.name;
			}
			if (d.function?.arguments) {
				call.args += d.function.arguments;
			}
		}
	}

	finish(): { callId: string; name: string; input: object }[] {
		return this.calls
			.filter((c) => c?.name)
			.map((c) => ({ callId: c.id || c.name, name: c.name, input: safeParse(c.args) }));
	}
}

function safeParse(json: string): object {
	try {
		const v = JSON.parse(json || '{}');
		return v && typeof v === 'object' ? v : {};
	} catch {
		return {}; // small models emit malformed argument JSON; an empty call beats a crash
	}
}

// ---------------------------------------------------------------- messages

/**
 * Duck-typed on purpose: matches vscode's LanguageModelTextPart / ToolCallPart /
 * ToolResultPart without importing `vscode`, so this stays testable.
 */
export interface VsMessage {
	readonly role: number; // LanguageModelChatMessageRole: User = 1, Assistant = 2
	readonly content: readonly unknown[];
}

export function toOpenAiMessages(messages: readonly VsMessage[]): OaiMessage[] {
	const out: OaiMessage[] = [];

	for (const message of messages) {
		const role = message.role === 2 ? 'assistant' : 'user';
		let text = '';
		let toolCalls: OaiMessage['tool_calls'];
		let images: string[] = [];

		const flush = () => {
			if (images.length && !toolCalls) {
				const content: OaiContentPart[] = images.map((url) => ({ type: 'image_url', image_url: { url } }));
				if (text) {
					content.unshift({ type: 'text', text });
				}
				out.push({ role, content });
			} else if (text || toolCalls) {
				out.push({ role, content: text || null, ...(toolCalls && { tool_calls: toolCalls }) });
			}
			text = '';
			toolCalls = undefined;
			images = [];
		};

		for (const part of message.content as any[]) {
			if (typeof part?.value === 'string') {
				text += part.value;
			} else if (typeof part?.mimeType === 'string' && part.mimeType.startsWith('image/') && part.data instanceof Uint8Array) {
				images.push(`data:${part.mimeType};base64,${Buffer.from(part.data).toString('base64')}`);
			} else if (part?.callId && typeof part.name === 'string') {
				(toolCalls ??= []).push({
					id: part.callId,
					type: 'function',
					function: { name: part.name, arguments: JSON.stringify(part.input ?? {}) },
				});
			} else if (part?.callId && Array.isArray(part.content)) {
				// A tool result must be its own message, ordered after the call it answers.
				flush();
				out.push({
					role: 'tool',
					tool_call_id: part.callId,
					content: part.content.map((p: any) => (typeof p?.value === 'string' ? p.value : '')).join(''),
				});
			}
		}
		flush();
	}
	return out;
}
