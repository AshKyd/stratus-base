import type { JS7zFactory, JS7zJob, JS7zRunResult } from './js7zTypes.ts';

// Every 7-Zip command runs in its own short-lived dedicated worker, which is terminated when the
// command ends.
//
// Why: a js7z instance can't be reused (js7z refuses a second `callMain`), so every archive needs
// a fresh instance. The multi-threaded build reserves 2 GiB of shared memory per instance and runs
// up to one pthread worker per core on it. Left in the long-lived stratus worker, that memory is
// only released after a GC there plus the teardown of every pthread worker, and a sync starts new
// instances faster than that, until Chrome fails with "WebAssembly.Memory(): could not allocate
// memory". Terminating the run worker also ends its pthread workers, so the memory goes with it.
//
// The worker is built from a `blob:` URL rather than a separate worker file, so consumers'
// bundlers don't need to handle a worker inside this dependency. A CSP needs `worker-src blob:`.

// ==========================================
// The job itself (shared by the run worker and in-thread callers)
// ==========================================

/**
 * Runs one 7-Zip command in a fresh js7z instance and reads its output back.
 *
 * Must stay SELF-CONTAINED: it is also sent to the run worker as source text via `toString()`,
 * so it can't use imports, outer variables or other helpers from this file.
 */
export async function runJS7zJob(
	factory: JS7zFactory,
	moduleUrl: string | undefined,
	{ inputFiles, args, outputPath }: JS7zJob
): Promise<JS7zRunResult> {
	// The glue can't reliably find its wasm itself in a worker (its location is the worker's),
	// so point at it explicitly, next to the glue file.
	const js7z = await factory(
		moduleUrl ? { locateFile: (file: string) => new URL(file, moduleUrl).href } : {}
	);
	const fs = js7z.FS;

	fs.mkdir('/in');
	fs.mkdir('/out');
	inputFiles.forEach(({ path, data }) => {
		const parentDir = path.slice(0, path.lastIndexOf('/'));
		// createPath ignores folders that already exist.
		if (parentDir) fs.createPath('/', parentDir.slice(1), true, true);
		fs.writeFile(path, data);
	});

	const exitCode = await new Promise<number>((resolve, reject) => {
		js7z.onExit = resolve;
		js7z.onAbort = (reason?: string) =>
			reject(new Error(`7-Zip WASM aborted: ${reason ?? 'unknown'}`));
		js7z.callMain(args);
	});
	if (exitCode !== 0) return { exitCode, entries: [] };

	// ---- Read the output back ----

	const listFiles = (path: string): string[] =>
		fs.isDir(fs.stat(path).mode)
			? fs
					.readdir(path)
					.filter((name) => name !== '.' && name !== '..')
					.flatMap((name) => listFiles(`${path}/${name}`))
			: [path];

	const outputIsDir = fs.isDir(fs.stat(outputPath).mode);
	const relativeTo = outputIsDir
		? `${outputPath}/`
		: outputPath.slice(0, outputPath.lastIndexOf('/') + 1);

	return {
		exitCode,
		entries: listFiles(outputPath).map((fullPath) => ({
			path: fullPath.slice(relativeTo.length),
			// `FS.readFile` returns a new, plain (non-shared) Uint8Array, not a view of the wasm
			// heap, so the run worker can transfer it back without another copy.
			data: fs.readFile(fullPath)
		}))
	};
}

// ==========================================
// Run worker
// ==========================================

/** Module source for the run worker: loads the glue, runs one job, posts the result back. */
const RUN_WORKER_SOURCE = `
const runJS7zJob = ${runJS7zJob.toString()};

const describeError = (error) => ({
	name: error?.name ?? 'Error',
	message: String(error?.message ?? error)
});

self.onmessage = ({ data: { moduleUrl, job } }) =>
	import(moduleUrl)
		.catch((cause) => {
			throw new Error(
				'Could not load the js7z wasm from ' + moduleUrl + ' (' + describeError(cause).message + '). ' +
					'Call configureWasm({ baseUrl }) with the folder you published the wasm files to.'
			);
		})
		.then(({ default: factory }) => runJS7zJob(factory, moduleUrl, job))
		.then((result) => self.postMessage({ result }, result.entries.map((entry) => entry.data.buffer)))
		.catch((error) => self.postMessage({ error: describeError(error) }));
`;

/** One blob URL for the life of the page/worker; it is tiny, so it is never revoked. */
let runWorkerUrl: string | undefined;

/** Message the run worker posts back: a result, or an error as plain `{ name, message }`. */
type RunWorkerReply = { result: JS7zRunResult } | { error: { name: string; message: string } };

/** Runs one job in a new worker and always terminates it, whatever the outcome. */
function runOnceInWorker(moduleUrl: string, job: JS7zJob): Promise<JS7zRunResult> {
	runWorkerUrl ??= URL.createObjectURL(new Blob([RUN_WORKER_SOURCE], { type: 'text/javascript' }));
	const worker = new Worker(runWorkerUrl, { type: 'module', name: 'js7z-run' });

	return new Promise<JS7zRunResult>((resolve, reject) => {
		worker.onmessage = ({ data }: MessageEvent<RunWorkerReply>) => {
			if ('result' in data) return resolve(data.result);
			// Rebuild the error so `name` survives: the retry below keys off `RangeError`.
			reject(Object.assign(new Error(data.error.message), { name: data.error.name }));
		};
		worker.onerror = (event) => {
			event.preventDefault();
			reject(new Error(`js7z run worker failed: ${event.message || 'unknown error'}`));
		};
		worker.onmessageerror = () => reject(new Error('js7z run worker sent an unreadable reply'));
		// Inputs are copied, not transferred: a retry needs them again.
		worker.postMessage({ moduleUrl, job });
	}).finally(() => worker.terminate());
}

// ==========================================
// Retry while the last run's memory is still held
// ==========================================

/**
 * Waits between retries after an allocation failure, in ms. There is no browser API that says a
 * terminated worker's memory has been released, so a run that starts right after the previous
 * one can briefly find the address space still taken.
 */
export const ALLOCATION_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1000, 2000, 4000];

/**
 * True for the browser's "can't reserve wasm memory" error (Chrome: `could not allocate memory`,
 * Firefox/Safari: `out of memory`). Only this error is worth retrying; 7-Zip errors are not.
 */
export const isAllocationFailure = (error: unknown): boolean =>
	error instanceof Error &&
	error.name === 'RangeError' &&
	/allocate memory|out of memory/i.test(error.message);

const wait = (delayMs: number) => new Promise((resolve) => setTimeout(resolve, delayMs));

/**
 * Runs one 7-Zip command in its own worker, retrying with growing delays when the browser can't
 * allocate the wasm memory yet. Any other error is thrown straight away.
 */
export async function runJS7zInWorker({
	moduleUrl,
	job,
	retryDelaysMs = ALLOCATION_RETRY_DELAYS_MS
}: {
	/** URL of the js7z glue (`…/single/js7z.mjs` or `…/multi/js7z.mjs`). */
	moduleUrl: string;
	job: JS7zJob;
	retryDelaysMs?: readonly number[];
}): Promise<JS7zRunResult> {
	const attempt = (retryIndex: number): Promise<JS7zRunResult> =>
		runOnceInWorker(moduleUrl, job).catch(async (error: unknown) => {
			const delayMs = retryDelaysMs[retryIndex];
			if (!isAllocationFailure(error) || delayMs === undefined) throw error;

			console.debug('[js7z] retrying', JSON.stringify({ attempt: retryIndex + 1, delayMs }));
			await wait(delayMs);
			return attempt(retryIndex + 1);
		});

	return attempt(0);
}
