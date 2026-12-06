import test from 'node:test';
import assert from 'node:assert';
import { isAllocationFailure, runJS7zInWorker } from './js7zWorkerRun.ts';
import type { JS7zJob, JS7zRunResult } from './js7zTypes.ts';

// ==========================================
// Fake Worker: replies with the next scripted message
// ==========================================

type Reply = { result: JS7zRunResult } | { error: { name: string; message: string } };

/** Installs a fake `Worker` that answers each new worker with the next reply in `replies`. */
function installFakeWorker(replies: Reply[]) {
	const stats = { started: 0, terminated: 0 };
	const OriginalWorker = globalThis.Worker;

	class FakeWorker {
		onmessage: ((event: { data: Reply }) => void) | null = null;
		onerror: ((event: unknown) => void) | null = null;
		onmessageerror: (() => void) | null = null;
		#reply: Reply;

		constructor() {
			this.#reply = replies[stats.started++];
		}

		postMessage() {
			setTimeout(() => this.onmessage?.({ data: this.#reply }), 0);
		}

		terminate() {
			stats.terminated++;
		}
	}

	globalThis.Worker = FakeWorker as unknown as typeof Worker;
	return { stats, restore: () => (globalThis.Worker = OriginalWorker) };
}

const job: JS7zJob = {
	inputFiles: [],
	args: ['x', '/in/archive.7z', '-o/out'],
	outputPath: '/out'
};
const success: Reply = {
	result: { exitCode: 0, entries: [{ path: 'note.md', data: new Uint8Array([1, 2, 3]) }] }
};
const allocationFailure: Reply = {
	error: { name: 'RangeError', message: 'WebAssembly.Memory(): could not allocate memory' }
};

// ==========================================
// Tests
// ==========================================

test('isAllocationFailure matches only RangeErrors about memory', () => {
	const rangeError = (message: string) => Object.assign(new Error(message), { name: 'RangeError' });
	assert.ok(isAllocationFailure(rangeError('WebAssembly.Memory(): could not allocate memory')));
	assert.ok(isAllocationFailure(rangeError('out of memory')));
	assert.ok(!isAllocationFailure(rangeError('Invalid array length')));
	assert.ok(!isAllocationFailure(new Error('could not allocate memory')));
});

test('runJS7zInWorker retries allocation failures, then succeeds', async () => {
	const { stats, restore } = installFakeWorker([allocationFailure, allocationFailure, success]);
	try {
		const result = await runJS7zInWorker({
			moduleUrl: 'https://example.test/wasm/multi/js7z.mjs',
			job,
			retryDelaysMs: [1, 1, 1]
		});
		assert.deepStrictEqual(result, success.result);
		assert.strictEqual(stats.started, 3);
		// Every worker is terminated, failed or not.
		assert.strictEqual(stats.terminated, 3);
	} finally {
		restore();
	}
});

test('runJS7zInWorker gives up after the last retry', async () => {
	const { stats, restore } = installFakeWorker([allocationFailure, allocationFailure, success]);
	try {
		await assert.rejects(
			runJS7zInWorker({ moduleUrl: 'https://example.test/js7z.mjs', job, retryDelaysMs: [1] }),
			{ name: 'RangeError', message: /could not allocate memory/ }
		);
		assert.strictEqual(stats.started, 2);
	} finally {
		restore();
	}
});

test('runJS7zInWorker does not retry other errors', async () => {
	const { stats, restore } = installFakeWorker([
		{ error: { name: 'Error', message: '7-Zip WASM aborted: bad password' } },
		success
	]);
	try {
		await assert.rejects(
			runJS7zInWorker({ moduleUrl: 'https://example.test/js7z.mjs', job, retryDelaysMs: [1, 1] }),
			{ message: /bad password/ }
		);
		assert.strictEqual(stats.started, 1);
		assert.strictEqual(stats.terminated, 1);
	} finally {
		restore();
	}
});
