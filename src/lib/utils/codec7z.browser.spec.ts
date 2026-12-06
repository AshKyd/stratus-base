import { beforeAll, describe, expect, test } from 'vitest';
import { SevenZipReader, SevenZipWriter } from './codec7z.ts';
import { configureWasm } from './wasmConfig.ts';

// Runs the real js7z wasm in Chromium, through the per-run worker (js7zWorkerRun.ts).
// `/wasm/single` is the folder `npm run setup:js7z` writes at the package root, served by Vite.
// The test page isn't cross-origin isolated, so this covers the single-threaded build only.

const PASSWORD = 'browser-spec-password';
const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

async function extractAll(archive: Uint8Array): Promise<Map<string, string>> {
	const reader = new SevenZipReader(PASSWORD);
	await reader.appendChunk(archive);
	const files = new Map<string, string>();
	for await (const { path, data } of reader.extract()) files.set(path, decode(data));
	return files;
}

describe('codec7z in a browser', () => {
	let archive: Uint8Array;

	beforeAll(async () => {
		configureWasm({ baseUrl: '/wasm', threads: 'single' });
		const writer = new SevenZipWriter(PASSWORD);
		await writer.write({ path: 'note.md', data: encode('# Hello') });
		await writer.write({ path: 'Notes/nested.md', data: encode('Nested') });
		archive = await writer.finalize();
	});

	test('round-trips an encrypted archive and drops the padding file', async () => {
		const files = await extractAll(archive);
		expect(Object.fromEntries(files)).toEqual({
			'note.md': '# Hello',
			'Notes/nested.md': 'Nested'
		});
	});

	// Before each run had its own worker, back-to-back runs exhausted wasm memory in Chrome.
	test('extracts 40 archives in a row', async () => {
		const runs = Array.from({ length: 40 }, (_, index) => index);
		const fileCounts = await runs.reduce(
			async (previous, _index) => [...(await previous), (await extractAll(archive)).size],
			Promise.resolve([] as number[])
		);
		expect(fileCounts.every((count) => count === 2)).toBe(true);
	});
});
