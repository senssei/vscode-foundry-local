// End-to-end check against a real Foundry Local daemon: discovery, model list,
// load-on-demand, and streaming. Run with `npm run live`.
import assert from 'node:assert/strict';
import {
	ToolCallAccumulator,
	discoverEndpoint,
	listModels,
	loadModel,
	streamChat,
	toOpenAiMessages,
} from './foundry.js';

async function main() {
	const base = await discoverEndpoint(process.env.FOUNDRY_ENDPOINT);
	console.log('endpoint:', base);

	const models = await listModels(base);
	console.log('models:', models.map((m) => `${m.alias ?? m.id} [${m.device}${m.supportsToolCalling ? ' tools' : ''}]`).join(', ') || '(none)');
	if (!models.length) {
		console.log('No models downloaded. Run: foundry model download qwen2.5-0.5b');
		return;
	}

	// Some downloaded models can't be loaded by the runtime, so allow an override and prefer tool-capable ones.
	const wanted = process.env.FOUNDRY_MODEL;
	const model =
		models.find((m) => wanted && (m.id === wanted || m.alias === wanted)) ??
		models.find((m) => m.supportsToolCalling) ??
		models[0];
	console.log('using:', model.id);
	const body = {
		model: model.id,
		messages: toOpenAiMessages([{ role: 1, content: [{ value: 'Reply with exactly: PONG' }] }]),
		max_tokens: 10,
	};

	const pump = async () => {
		const tools = new ToolCallAccumulator();
		let text = '';
		let chunks = 0;
		for await (const chunk of streamChat(base, body, AbortSignal.timeout(120_000))) {
			chunks++;
			const delta = chunk.choices?.[0]?.delta;
			text += delta?.content ?? '';
			tools.push(delta?.tool_calls);
		}
		return { text, chunks, calls: tools.finish() };
	};

	// Same "empty stream means not resident" recovery the extension uses.
	let out = { text: '', chunks: 0, calls: [] as ReturnType<ToolCallAccumulator['finish']> };
	try {
		out = await pump();
	} catch (err) {
		assert.equal(out.chunks, 0, `stream died after emitting output: ${err}`);
		console.log(`stream empty (${err}) — loading ${model.id}…`);
	}
	if (out.chunks === 0) {
		await loadModel(model.id);
		out = await pump();
	}

	console.log('response:', JSON.stringify(out.text));
	assert.ok(out.text.trim().length > 0, 'model produced no text');
	console.log('livecheck ok');
}

main().catch((err) => {
	console.error('livecheck FAILED:', err);
	process.exit(1);
});
