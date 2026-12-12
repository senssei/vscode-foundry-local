// Runs inside a real VS Code extension host. Proves the provider is actually
// registered with `vscode.lm` and that a request round-trips through it —
// livecheck.ts only exercises the HTTP layer.
import assert from 'node:assert/strict';
import * as vscode from 'vscode';

export async function run(): Promise<void> {
	const models = await vscode.lm.selectChatModels({ vendor: 'foundry-local' });
	console.log(
		`selectChatModels -> ${models.length}:`,
		models.map((m) => `${m.id} (${m.family}, max ${m.maxInputTokens})`).join(', ')
	);
	assert.ok(models.length > 0, 'provider registered no models — is the Foundry Local daemon running?');

	// Some downloaded models can't be loaded by the runtime. FOUNDRY_MODEL pins one;
	// otherwise the first model that actually answers is enough to prove the round trip.
	const wanted = process.env.FOUNDRY_MODEL;
	const candidates = wanted ? models.filter((m) => m.id === wanted || m.family === wanted) : models;
	assert.ok(candidates.length > 0, `FOUNDRY_MODEL=${wanted} matches no model`);

	const errors: string[] = [];
	for (const model of candidates) {
		console.log('trying:', model.id);
		assert.equal(model.vendor, 'foundry-local');
		assert.ok(model.maxInputTokens > 0);

		const counted = await model.countTokens('hello world');
		console.log('countTokens("hello world") ->', counted);
		assert.ok(counted > 0);

		try {
			const cts = new vscode.CancellationTokenSource();
			const response = await model.sendRequest(
				[vscode.LanguageModelChatMessage.User('Reply with exactly: PONG')],
				{ justification: 'integration test' },
				cts.token
			);

			let text = '';
			for await (const chunk of response.text) {
				text += chunk;
			}
			console.log('sendRequest ->', JSON.stringify(text));
			assert.ok(text.trim().length > 0, 'model streamed no text through vscode.lm');
			console.log('integration ok');
			return;
		} catch (err) {
			errors.push(`${model.id}: ${String(err instanceof Error ? err.message : err).split('\n')[0]}`);
		}
	}
	assert.fail(`no model answered:\n${errors.join('\n')}`);
}
