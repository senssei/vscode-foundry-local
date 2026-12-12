import * as vscode from 'vscode';
import {
	Model,
	OaiMessage,
	ToolCallAccumulator,
	assertSafeModelId,
	cliAvailable,
	cliCommandLine,
	discoverEndpoint,
	discoverToolkitEndpoint,
	estimateTokens,
	forgetEndpoint,
	installHint,
	listCatalog,
	listModels,
	loadModel,
	setCliPath,
	stripToolHistory,
	streamChat,
	toOpenAiMessages,
} from './foundry.js';

const CLI_VENDOR = 'foundry-local';
const TOOLKIT_VENDOR = 'foundry-toolkit';

function config() {
	return vscode.workspace.getConfiguration('foundryLocal');
}

function endpoint(): Promise<string> {
	return discoverEndpoint(config().get<string>('endpoint')?.trim() || undefined);
}

class FoundryLocalProvider implements vscode.LanguageModelChatProvider {
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChangeLanguageModelChatInformation = this.changed.event;

	constructor(
		private readonly resolveEndpoint: () => Promise<string>,
		private readonly canLoadModels: boolean,
		private readonly sourceLabel: string
	) {}

	refresh(): void {
		forgetEndpoint();
		this.changed.fire();
	}

	private lastKnown: vscode.LanguageModelChatInformation[] = [];

	async provideLanguageModelChatInformation(
		options: { silent: boolean }
	): Promise<vscode.LanguageModelChatInformation[]> {
		let models: Model[];
		try {
			models = await listModels(await this.resolveEndpoint());
		} catch (err) {
			if (!options.silent) {
				vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
			}
			// A transient failure (daemon restarting, slow CLI) must not unregister
			// models, or sessions that reference them fail with "no longer registered".
			return this.lastKnown;
		}

		// 0 means "use the context length the CLI reports for each model".
		const inputOverride = config().get<number>('maxInputTokens', 0);
		const maxOutputTokens = config().get<number>('maxOutputTokens', 4096);

		return (this.lastKnown = models.map((m) => {
			const fromModel = m.contextLength ? Math.max(m.contextLength - maxOutputTokens, 1024) : undefined;
			const maxInputTokens = inputOverride > 0 ? inputOverride : fromModel ?? 32768;
			return {
				id: m.id,
				name: m.alias ?? m.id,
				family: m.alias ?? m.id,
				version: '1.0.0',
				detail: m.device,
				tooltip: `${m.id} — runs locally via ${this.sourceLabel}`,
				maxInputTokens,
				maxOutputTokens,
				capabilities: { imageInput: m.supportsVision ?? false, toolCalling: m.supportsToolCalling ?? false },
			};
		}));
	}

	async provideLanguageModelChatResponse(
		model: vscode.LanguageModelChatInformation,
		messages: readonly vscode.LanguageModelChatRequestMessage[],
		options: vscode.ProvideLanguageModelChatResponseOptions,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		token: vscode.CancellationToken
	): Promise<void> {
		const base = await this.resolveEndpoint();
		const body: Record<string, unknown> = {
			model: model.id,
			messages: toOpenAiMessages(messages),
			max_tokens: model.maxOutputTokens,
			...options.modelOptions,
			...(options.tools?.length && {
				tools: options.tools.map((t) => ({
					type: 'function',
					function: { name: t.name, description: t.description, parameters: t.inputSchema ?? {} },
				})),
				tool_choice:
					options.toolMode === vscode.LanguageModelChatToolMode.Required ? 'required' : 'auto',
			}),
		};

		const controller = new AbortController();
		const cancel = token.onCancellationRequested(() => controller.abort());

		// The daemon unloads idle models, and asking a streaming endpoint for a
		// model that isn't resident yields 200 + an empty stream that just dies —
		// no error message ever arrives. So an empty result is the only signal we
		// get. Retrying is safe precisely because nothing reached the user yet;
		// once any chunk has been emitted a retry would duplicate output instead.
		const emitted = { chunks: 0 };
		try {
			try {
				await this.pump(base, body, progress, controller.signal, emitted);
			} catch (err) {
				if (emitted.chunks > 0 || token.isCancellationRequested) {
					throw err;
				}
				// Some models are listed as tool-capable but publish no tool markers, so
				// the server rejects the whole request. Answer without tools instead.
				if (body.tools && /tool/i.test(err instanceof Error ? err.message : String(err))) {
					delete body.tools;
					delete body.tool_choice;
					body.messages = stripToolHistory(body.messages as OaiMessage[]);
					await this.pump(base, body, progress, controller.signal, emitted);
				}
			}
			if (this.canLoadModels && emitted.chunks === 0 && !token.isCancellationRequested) {
				await vscode.window.withProgress(
					{ location: vscode.ProgressLocation.Notification, title: `Loading ${model.name}…` },
					() => loadModel(model.id)
				);
				await this.pump(base, body, progress, controller.signal, emitted);
			}
			if (emitted.chunks === 0 && !token.isCancellationRequested) {
				throw new Error(
					`${model.name} returned no output. The prompt (plus tools) may exceed its context window — ` +
						'try a new chat, fewer tools, or lower "foundryLocal.maxOutputTokens".'
				);
			}
		} catch (err) {
			if (token.isCancellationRequested) {
				return;
			}
			forgetEndpoint(); // the daemon may have restarted on a new port
			throw err;
		} finally {
			cancel.dispose();
		}
	}

	private async pump(
		base: string,
		body: object,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		signal: AbortSignal,
		emitted: { chunks: number }
	): Promise<void> {
		const tools = new ToolCallAccumulator();
		let reasoning = '';
		let reported = false;
		for await (const chunk of streamChat(base, body, signal)) {
			if (chunk.error) {
				throw new Error(typeof chunk.error === 'string' ? chunk.error : chunk.error.message ?? 'Foundry Local error');
			}
			const delta = chunk.choices?.[0]?.delta;
			if (delta?.content) {
				emitted.chunks++;
				reported = true;
				progress.report(new vscode.LanguageModelTextPart(delta.content));
			}
			reasoning += delta?.reasoning_content ?? delta?.reasoning ?? '';
			if (delta?.tool_calls?.length) {
				emitted.chunks++;
			}
			tools.push(delta?.tool_calls);
		}
		for (const call of tools.finish()) {
			reported = true;
			progress.report(new vscode.LanguageModelToolCallPart(call.callId, call.name, call.input));
		}
		// Reasoning models can spend the whole output budget thinking; showing
		// that beats VS Code's opaque "empty response" failure.
		if (!reported && reasoning) {
			emitted.chunks++;
			progress.report(new vscode.LanguageModelTextPart(reasoning));
			reported = true;
		}
		if (!reported && emitted.chunks > 0) {
			throw new Error('The model returned no output.');
		}
	}

	async provideTokenCount(
		_model: vscode.LanguageModelChatInformation,
		text: string | vscode.LanguageModelChatRequestMessage
	): Promise<number> {
		if (typeof text === 'string') {
			return estimateTokens(text);
		}
		return estimateTokens(
			toOpenAiMessages([text])
				.map((m) => m.content ?? '')
				.join('')
		);
	}
}

/** Download a catalog model, then let VS Code re-read the model list. */
async function manage(provider: FoundryLocalProvider): Promise<void> {
	if (!(await cliAvailable())) {
		vscode.window.showErrorMessage(
			`The \`foundry\` CLI is required to download models. ${installHint()} ` +
				'If it is installed elsewhere, set `foundryLocal.cliPath`.'
		);
		return;
	}

	const catalog = await vscode.window.withProgress(
		{ location: vscode.ProgressLocation.Notification, title: 'Loading Foundry Local catalog…' },
		() => listCatalog()
	);

	const pick = await vscode.window.showQuickPick(
		catalog.map((m) => ({
			label: m.alias ?? m.id,
			description: [
				m.cached ? '$(check) downloaded' : m.fileSizeMb && `${(m.fileSizeMb / 1024).toFixed(1)} GB`,
				m.device,
				m.supportsToolCalling ? 'tools' : undefined,
			]
				.filter(Boolean)
				.join('  ·  '),
			detail: m.id,
			id: m.id,
		})),
		{ title: 'Foundry Local models', placeHolder: 'Pick a model to download' }
	);
	if (!pick) {
		return;
	}

	// `foundry model download` renders its own progress bar, so just show it.
	// Works the same in cmd, PowerShell and any POSIX shell.
	const term = vscode.window.createTerminal('Foundry Local');
	term.show();
	term.sendText(cliCommandLine(['model', 'download', assertSafeModelId(pick.id)]));

	if (
		(await vscode.window.showInformationMessage(
			`Downloading ${pick.label} in the terminal.`,
			'Refresh models'
		))
	) {
		provider.refresh();
	}
}

export function activate(context: vscode.ExtensionContext): void {
	const cliProvider = new FoundryLocalProvider(endpoint, true, 'Foundry Local CLI');
	const toolkitProvider = new FoundryLocalProvider(discoverToolkitEndpoint, false, 'Foundry Toolkit');
	setCliPath(config().get<string>('cliPath'));

	context.subscriptions.push(
		vscode.lm.registerLanguageModelChatProvider(CLI_VENDOR, cliProvider),
		vscode.lm.registerLanguageModelChatProvider(TOOLKIT_VENDOR, toolkitProvider),
		vscode.commands.registerCommand('foundryLocal.manage', () => manage(cliProvider)),
		vscode.workspace.onDidChangeConfiguration((e) => {
			if (e.affectsConfiguration('foundryLocal')) {
				setCliPath(config().get<string>('cliPath'));
				cliProvider.refresh();
				toolkitProvider.refresh();
			}
		})
	);
}
