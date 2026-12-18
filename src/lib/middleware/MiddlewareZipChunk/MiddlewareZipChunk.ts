import { mapLimit } from 'async';
import type { StorageBackend, StorageFileInfo, SyncProgress } from '../../types.ts';
import type {
	StratusMiddleware,
	StratusSyncContext,
	StratusMetadata,
	SyncConflict,
	SyncResult,
	ChunkMetadata,
	ConsolidationEstimate
} from '../../StratusBase.ts';
import { SyncConflictError } from '../../StratusBase.ts';
import { SevenZipWriter, SevenZipReader, probeJS7z } from '../../utils/codec7z.ts';
import { normalisePath, isConflictSidecar } from '../../utils/normalisePath.ts';

/**
 * How many chunk downloads may run ahead of the one being decrypted. Decrypting is CPU-bound and
 * downloading is network-bound, so overlapping them hides the round trip per chunk. Capped because
 * every prefetched chunk sits in memory until its turn to be extracted.
 */
export const MAX_PREFETCH_CHUNKS = 4;

/** Shared, mutable progress for one pull (Phase 1) across all chunk downloads. */
interface PullProgress {
	totalBytes: number;
	totalChunks: number;
	completedBytes: number;
	completedChunks: number;
	/** Bytes received so far for each download still running, keyed by chunk path. */
	inFlightLoaded: Map<string, number>;
}

/**
 * Upload files a run may leave behind if it is interrupted: `archive_chunk_NNN.7z.tmp.<lockId>`,
 * plus the fixed `temp_archive_chunk_NNN.7z` / `temp_sync_archive_chunk_NNN.7z` names older
 * versions used.
 */
const LEFTOVER_TEMP_CHUNK_REGEX =
	/^(archive_chunk_\d+\.7z\.tmp\..+|temp_(sync_)?archive_chunk_\d+\.7z)$/;

/**
 * Running upload totals across every chunk written in one run, so progress events show the whole
 * upload rather than 0→100 per archive.
 */
interface UploadTracker {
	totalBytes: number;
	totalChunks: number;
	getCompletedBytes: () => number;
	getCompletedChunks: () => number;
	onChunkComplete: (uploadedBytes: number) => void;
	/** Merged into every progress event, e.g. to report uploads as part of `defragmenting`. */
	progressOverrides?: Partial<SyncProgress>;
}

/** What the remote listing tells us about a chunk, used to decide whether our cached copy is stale. */
interface RemoteChunkInfo {
	path: string;
	size?: number;
	modifiedAt?: Date;
	etag?: string;
}

export interface MiddlewareZipChunkOptions {
	chunkSizeLimit?: number; // Target chunk size limit, default 5MB
	atomic?: boolean; // Perform atomic writes on backend if supported
	password?: string; // Password for AES-256 encryption (required)
}

/** Ordered steps the 7z smoke test walks through, for step-by-step debug logging. */
export type SmokeTestStep =
	| 'load-wasm'
	| 'construct-writer'
	| 'write-entry'
	| 'finalize-archive'
	| 'construct-reader'
	| 'append-chunk'
	| 'extract-archive'
	| 'verify-content';

/** Reports the outcome of a single smoke test step, for external debug logging. */
export type SmokeTestStepReporter = (
	step: SmokeTestStep,
	status: 'start' | 'ok' | 'fail',
	detail?: unknown
) => void;

/**
 * MiddlewareZipChunk splits and appends local changes into zip chunks of a target size (default 5MB).
 * Both local metadata and ZIP archives maintain a mirrored ChunkMetadata structure.
 */
export class MiddlewareZipChunk implements StratusMiddleware {
	private chunkSizeLimit: number;
	private atomic: boolean;
	private password?: string;

	constructor(options: MiddlewareZipChunkOptions = {}) {
		if (!options.password) {
			throw new Error('MiddlewareZipChunk requires a password option for encryption.');
		}
		this.password = options.password;
		this.chunkSizeLimit = options.chunkSizeLimit ?? 5 * 1024 * 1024;
		this.atomic = options.atomic ?? false;
	}

	/**
	 * Checks whether the remote storage contains at least one 7z archive chunk.
	 */
	async isSetUp(context: StratusSyncContext): Promise<boolean> {
		const chunks = await this.listRemoteChunks(context.backend);
		return chunks.length > 0;
	}

	/**
	 * Lists all remote chunks matching archive_chunk_*.7z, sorted numerically.
	 */
	private async listRemoteChunks(
		backend: StorageBackend
	): Promise<(RemoteChunkInfo & { num: number })[]> {
		const files = await backend.listDirectory('/');
		const chunkRegex = /^archive_chunk_(\d+)\.7z$/;
		return files
			.filter((f) => f.type === 'file' && chunkRegex.test(f.name))
			.map((f) => {
				const [, num] = f.name.match(chunkRegex) || [];
				return {
					path: normalisePath(f.path),
					num: Number(num ?? 0),
					size: f.size,
					modifiedAt: f.modifiedAt,
					etag: f.etag
				};
			})
			.sort((a, b) => a.num - b.num);
	}

	/**
	 * Records what the backend reports about a chunk we have just written, so the next sync recognises
	 * our own upload instead of downloading it back.
	 *
	 * `remoteModifiedAt` is deliberately left undefined when the backend gives us no timestamp: stamping
	 * a local `Date.now()` here would make a chunk look permanently newer than the server's own clock,
	 * and `isChunkStale` would then skip it forever.
	 *
	 * @param stat Backend metadata for the uploaded chunk, or null if the backend could not report it.
	 * @param fallbackSize Byte length of the archive we uploaded, used when the backend omits a size.
	 */
	private chunkRemoteInfo(
		stat: StorageFileInfo | null,
		fallbackSize: number
	): Pick<ChunkMetadata, 'remoteModifiedAt' | 'remoteSize' | 'etag'> {
		return {
			remoteModifiedAt: stat?.modifiedAt ? stat.modifiedAt.getTime() : undefined,
			remoteSize: stat?.size ?? fallbackSize,
			etag: stat?.etag
		};
	}

	/**
	 * Decides whether a remote chunk must be re-downloaded.
	 *
	 * Any signal that says "changed" wins, and we only skip when at least one signal is present and
	 * every present signal agrees the chunk is unchanged. No comparable signal at all means download:
	 * a missed download silently loses another client's edits, while a redundant one only costs
	 * bandwidth. This matters because backends vary wildly — GitHub reports no useful timestamp (its
	 * listing hardcodes the epoch to avoid rate limits) and leans entirely on the commit sha, while S3
	 * and Dropbox only resolve timestamps to the second.
	 *
	 * Timestamps are compared to the whole second. S3-compatible stores (R2, MinIO and others) give
	 * milliseconds in a listing but whole seconds in `stat()` (the HTTP `Last-Modified` header), so
	 * the time cached after an upload never equalled the listed one, and every chunk this client
	 * uploaded was downloaded again on its next sync. A real change still shows in the etag or size.
	 */
	private isChunkStale(cached: ChunkMetadata | undefined, remote: RemoteChunkInfo): boolean {
		if (!cached) return true;

		const toSeconds = (ms?: number) => (ms === undefined ? undefined : Math.floor(ms / 1000));
		const comparisons = [
			[cached.etag, remote.etag] as const,
			[cached.remoteSize, remote.size] as const,
			[toSeconds(cached.remoteModifiedAt), toSeconds(remote.modifiedAt?.getTime())] as const
		].filter(([ours, theirs]) => ours !== undefined && theirs !== undefined);

		if (comparisons.length === 0) return true;
		return comparisons.some(([ours, theirs]) => ours !== theirs);
	}

	/**
	 * Smoke test for the 7-Zip implementation. Loads the WASM module, writes a test file
	 * into an archive via `SevenZipWriter`, reads it back through `SevenZipReader`, and
	 * verifies the extracted content matches what was originally written.
	 *
	 * This is **not** part of the sync pipeline — its only purpose is to confirm that the
	 * js7z WASM files resolve and initialise from the path given to `configureWasm`. If this
	 * method throws, that path (or the COOP/COEP headers, for multi-threaded) is likely wrong.
	 *
	 * Pass `onStep` to observe each stage as it happens (e.g. to `console.debug` from a
	 * calling app) — this pinpoints exactly which stage a "wasm module not found" style
	 * failure happens at, rather than only seeing the final rejection.
	 *
	 * @returns `true` if the round-trip succeeded.
	 */
	async smokeTestSevenZip(onStep?: SmokeTestStepReporter): Promise<boolean> {
		const testName = '__smoke_test__.txt';
		const testContent = new TextEncoder().encode('smoke-test-ok');

		const runStep = async <T>(
			step: SmokeTestStep,
			detail: unknown,
			fn: () => Promise<T> | T
		): Promise<T> => {
			onStep?.(step, 'start', detail);
			try {
				const result = await fn();
				onStep?.(step, 'ok', result);
				return result;
			} catch (err) {
				onStep?.(step, 'fail', err);
				throw err;
			}
		};

		// 0. Load the glue and check the wasm file is reachable before touching any wasm code, so a
		// wrong `configureWasm` path is reported up front rather than as a later hang.
		await runStep('load-wasm', undefined, () => probeJS7z());

		// 1. Build archive in memory
		const writer = await runStep(
			'construct-writer',
			undefined,
			() => new SevenZipWriter(this.password)
		);
		await runStep('write-entry', { path: testName, size: testContent.length }, () =>
			writer.write({ path: testName, data: testContent })
		);

		// 2. Finalize with a timeout guard — hangs usually mean the WASM failed to initialise
		const archiveBytes = await runStep('finalize-archive', undefined, () =>
			Promise.race([
				writer.finalize(),
				new Promise<never>((_, reject) =>
					setTimeout(
						() =>
							reject(
								new Error(
									'[7z] finalize timed out after 30s — the js7z wasm module likely failed to instantiate'
								)
							),
						30_000
					)
				)
			])
		);

		// 3. Read back and verify
		const reader = await runStep(
			'construct-reader',
			undefined,
			() => new SevenZipReader(this.password)
		);
		await runStep('append-chunk', { size: archiveBytes.length }, () =>
			reader.appendChunk(archiveBytes)
		);

		const entries = await runStep('extract-archive', undefined, async () => {
			const collected: { path: string; data: Uint8Array }[] = [];
			for await (const entry of reader.extract()) {
				collected.push(entry);
			}
			return collected;
		});

		return runStep('verify-content', { entryCount: entries.length }, () => {
			const match = entries.find(
				(entry) =>
					entry.path === testName &&
					new Uint8Array(entry.data).toString() === testContent.toString()
			);
			if (!match) {
				throw new Error('7z smoke test failed: extracted content mismatch or missing file');
			}
			return true;
		});
	}

	/**
	 * Formats a chunk number as archive_chunk_XXX.7z.
	 */
	private formatChunkPath(num: number): string {
		const padded = String(num).padStart(3, '0');
		return `/archive_chunk_${padded}.7z`;
	}

	/**
	 * Appends the _updates suffix to a filename for conflicts.
	 */
	private appendUpdatesSuffix(filePath: string): string {
		const lastDot = filePath.lastIndexOf('.');
		const lastSlash = filePath.lastIndexOf('/');
		if (lastDot > lastSlash && lastDot !== -1) {
			return filePath.slice(0, lastDot) + '_updates' + filePath.slice(lastDot);
		}
		return filePath + '_updates';
	}

	/**
	 * Decodes 7z bytes into a file content map, keyed by canonical path.
	 *
	 * Archive entry names are stored relative (7z drops a leading slash), so the slash is deliberately
	 * stripped on the way out in `encodeZip` and restored here. `.metadata.json` is the chunk's own
	 * sidecar rather than a synced file, so it keeps its bare name.
	 */
	private async decodeZip(zipBytes: Uint8Array): Promise<Map<string, Uint8Array>> {
		const filesMap = new Map<string, Uint8Array>();
		if (zipBytes.length === 0) {
			return filesMap;
		}
		const reader = new SevenZipReader(this.password);
		await reader.appendChunk(zipBytes);
		for await (const entry of reader.extract()) {
			const filename =
				entry.path === '.metadata.json' ? '.metadata.json' : normalisePath(entry.path);
			filesMap.set(filename, entry.data);
		}
		return filesMap;
	}

	/**
	 * Encodes a file content map into a 7z Uint8Array. See `decodeZip` for why the leading slash is
	 * dropped here and restored on read.
	 */
	private async encodeZip(filesMap: Map<string, Uint8Array>): Promise<Uint8Array> {
		const writer = new SevenZipWriter(this.password);
		for (const [filename, content] of filesMap.entries()) {
			const entryName = filename.startsWith('/') ? filename.slice(1) : filename;
			await writer.write({ path: entryName, data: content });
		}
		return await writer.finalize();
	}

	/**
	 * Extracts and parses chunk metadata from a files map.
	 */
	private parseChunkMetadata(filesMap: Map<string, Uint8Array>): ChunkMetadata {
		const metaBytes = filesMap.get('.metadata.json');
		if (!metaBytes) {
			return { uncompressedSize: 0, files: {}, deleted: [] };
		}
		try {
			const parsed: ChunkMetadata = JSON.parse(new TextDecoder().decode(metaBytes));
			// Archives written by older clients keyed entries without a leading slash — canonicalise on
			// the way in so callers can look entries up by one form only.
			return {
				...parsed,
				files: Object.entries(parsed.files ?? {}).reduce<ChunkMetadata['files']>(
					(acc, [path, entry]) => {
						acc[normalisePath(path)] = entry;
						return acc;
					},
					{}
				),
				deleted: parsed.deleted?.map(normalisePath) ?? []
			};
		} catch {
			return { uncompressedSize: 0, files: {}, deleted: [] };
		}
	}

	/**
	 * Encodes a files map and metadata into a ZIP and writes to the backend.
	 *
	 * When `uploadTracker` is provided, progress is reported as a fraction of the
	 * total upload bytes across **all** chunks being written this sync rather than
	 * 0→100 per individual archive.
	 */
	private async writeChunk(
		context: StratusSyncContext,
		chunkPath: string,
		filesMap: Map<string, Uint8Array>,
		chunkMeta: ChunkMetadata,
		uploadTracker?: UploadTracker
	): Promise<number> {
		const metaContent = new TextEncoder().encode(JSON.stringify(chunkMeta, null, 2));
		filesMap.set('.metadata.json', metaContent);

		const zipBytes = await this.encodeZip(filesMap);
		context.reportProgress({
			phase: 'uploading',
			totalBytes: uploadTracker?.totalBytes ?? zipBytes.length,
			loadedBytes: uploadTracker?.getCompletedBytes() ?? 0,
			totalFiles: uploadTracker?.totalChunks,
			completedFiles: uploadTracker?.getCompletedChunks(),
			currentFile: chunkPath,
			percentage:
				uploadTracker && uploadTracker.totalBytes > 0
					? Math.min(
							99,
							Math.round((uploadTracker.getCompletedBytes() / uploadTracker.totalBytes) * 100)
						)
					: 0,
			message: `Uploading ${chunkPath}...`,
			...uploadTracker?.progressOverrides
		});

		const op = context.backend.writeFile(chunkPath, zipBytes, { atomic: this.atomic });
		op.on('progress', ({ loaded, total }) =>
			this.reportTransfer(
				context,
				'uploading',
				chunkPath,
				loaded,
				total || zipBytes.length,
				uploadTracker
			)
		);

		await op.finished;
		uploadTracker?.onChunkComplete(zipBytes.length);
		return zipBytes.length;
	}

	/**
	 * Reports upload or download progress for one chunk.
	 *
	 * For uploads with an `uploadTracker`, `loaded` and `total` are folded into the
	 * running cross-chunk totals so the progress bar reflects all archives, not just
	 * the one currently being written.
	 */
	private reportTransfer(
		context: StratusSyncContext,
		phase: 'uploading' | 'downloading',
		chunkPath: string,
		loaded: number,
		total: number,
		uploadTracker?: UploadTracker
	): void {
		const verb = phase === 'uploading' ? 'Uploading' : 'Downloading';
		if (uploadTracker && phase === 'uploading') {
			const globalLoaded = uploadTracker.getCompletedBytes() + loaded;
			const globalTotal = uploadTracker.totalBytes;
			context.reportProgress({
				phase,
				totalBytes: globalTotal,
				loadedBytes: globalLoaded,
				totalFiles: uploadTracker.totalChunks,
				completedFiles: uploadTracker.getCompletedChunks(),
				percentage:
					globalTotal > 0 ? Math.min(99, Math.round((globalLoaded / globalTotal) * 100)) : 0,
				currentFile: chunkPath,
				message: `${verb} ${chunkPath}...`,
				...uploadTracker.progressOverrides
			});
		} else {
			context.reportProgress({
				phase,
				totalBytes: total,
				loadedBytes: loaded,
				percentage: total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0,
				currentFile: chunkPath,
				message: `${verb} ${chunkPath}...`
			});
		}
	}

	/**
	 * Downloads the chunk that new changes are appended to. Runs before an upload, so without
	 * progress the bar would sit still while the (up to chunk-size) file comes down.
	 */
	private readActiveChunk(context: StratusSyncContext, chunkPath: string): Promise<Uint8Array> {
		const op = context.backend.readFile(chunkPath);
		op.on('progress', ({ loaded, total }) =>
			this.reportTransfer(context, 'downloading', chunkPath, loaded, total)
		);
		return op.finished;
	}

	/**
	 * Downloads a remote chunk's bytes. Several of these run at once (see `MAX_PREFETCH_CHUNKS`), so
	 * progress is summed across every in-flight download in `pull` rather than tracked per chunk.
	 */
	private async downloadChunk(
		context: StratusSyncContext,
		rc: RemoteChunkInfo,
		pull: PullProgress
	): Promise<Uint8Array> {
		const op = context.backend.readFile(rc.path);

		op.on('progress', ({ loaded }) => {
			pull.inFlightLoaded.set(rc.path, loaded);
			context.reportProgress({
				phase: 'downloading',
				totalBytes: pull.totalBytes,
				loadedBytes: this.pullLoadedBytes(pull),
				totalFiles: pull.totalChunks,
				completedFiles: pull.completedChunks,
				percentage: this.pullPercentage(pull),
				currentFile: rc.path,
				message: `Downloading ${rc.path}...`
			});
		});

		const bytes = await op.finished;
		pull.inFlightLoaded.delete(rc.path);
		pull.completedBytes += rc.size || bytes.length;
		pull.completedChunks++;
		return bytes;
	}

	/** Bytes received so far across finished and in-flight chunk downloads. */
	private pullLoadedBytes(pull: PullProgress): number {
		return [...pull.inFlightLoaded.values()].reduce(
			(sum, loaded) => sum + loaded,
			pull.completedBytes
		);
	}

	private pullPercentage(pull: PullProgress): number {
		if (pull.totalBytes <= 0) return 0;
		return Math.min(100, Math.round((this.pullLoadedBytes(pull) / pull.totalBytes) * 100));
	}

	/**
	 * Decrypts an already downloaded chunk, extracts its entries, and handles conflicts.
	 */
	private async extractChunk(
		context: StratusSyncContext,
		rc: RemoteChunkInfo,
		bytes: Uint8Array,
		metadata: any,
		conflicts: SyncConflict[],
		created: string[],
		updated: string[],
		pull: PullProgress
	): Promise<void> {
		context.reportProgress({
			phase: 'extracting',
			totalBytes: pull.totalBytes,
			loadedBytes: this.pullLoadedBytes(pull),
			totalFiles: pull.totalChunks,
			completedFiles: pull.completedChunks,
			percentage: this.pullPercentage(pull),
			currentFile: rc.path,
			message: `Extracting ${rc.path}...`
		});

		const filesMap = await this.decodeZip(bytes);
		const chunkMeta = this.parseChunkMetadata(filesMap);

		// Store metadata in local cache alongside the freshness signals this listing gave us
		metadata.chunks![rc.path] = {
			...chunkMeta,
			remoteModifiedAt: rc.modifiedAt?.getTime(),
			remoteSize: rc.size ?? bytes.length,
			etag: rc.etag
		};

		// Extract entries
		const entries = Array.from(filesMap.entries()).filter(([name]) => name !== '.metadata.json');
		await Promise.all(
			entries.map(async ([entryPath, content]) => {
				const path = normalisePath(entryPath);
				const localFiles = metadata.files;
				const localFile = localFiles[path];
				const remoteModifiedAt = chunkMeta.files[path]?.modifiedAt ?? Date.now();

				const isLocalModified =
					localFile && (localFile.status === 'dirty' || localFile.status === 'deleted');

				if (!isLocalModified) {
					// Already have this exact version: a chunk can be downloaded again without the file
					// changing (another file in it changed, or the store was consolidated). Reporting it
					// as `updated` would make the app reindex it and close it if open. The chunk's
					// `modifiedAt` is our `localModifiedAt` when we uploaded it, or our
					// `remoteModifiedAt` when we downloaded it before.
					const isUnchanged =
						localFile?.status === 'clean' &&
						localFile.size === content.length &&
						(remoteModifiedAt === localFile.remoteModifiedAt ||
							remoteModifiedAt === localFile.localModifiedAt);
					if (isUnchanged) return;

					// Non-modified locally, safe to extract/lazy-load
					localFiles[path] = {
						path,
						type: 'file',
						size: content.length,
						localModifiedAt: remoteModifiedAt,
						remoteModifiedAt,
						status: 'clean'
					};

					if (context.sparse) {
						await context.deleteLocalFile(path); // Ensure clean OPFS state for lazy load
					} else {
						await context.writeLocalFile(path, content);
					}

					if (!localFile) {
						created.push(path);
					} else {
						updated.push(path);
					}
					return;
				}

				// Conflict check:
				const remoteChanged = remoteModifiedAt > localFile.remoteModifiedAt;
				if (!remoteChanged) {
					// Remote is not newer, keep local changes.
					return;
				}

				const updatesPath = this.appendUpdatesSuffix(path);
				await context.writeLocalFile(updatesPath, content);

				localFiles[path] = {
					...localFile,
					status: 'conflict',
					remoteModifiedAt
				};

				localFiles[updatesPath] = {
					path: updatesPath,
					type: 'file',
					size: content.length,
					localModifiedAt: Date.now(),
					remoteModifiedAt: 0,
					status: 'clean'
				};

				conflicts.push({
					path,
					localModifiedAt: new Date(localFile.localModifiedAt),
					remoteModifiedAt: new Date(remoteModifiedAt),
					type: 'conflict'
				});
			})
		);
	}

	/**
	 * Initialises active chunk cache metadata, downloading if needed.
	 */
	private async initialiseActiveChunk(
		context: StratusSyncContext,
		activeChunkPath: string,
		remoteChunks: RemoteChunkInfo[],
		chunksCache: Record<string, ChunkMetadata>
	): Promise<ChunkMetadata> {
		const cached = chunksCache[activeChunkPath];
		if (cached) {
			return cached;
		}

		// Try downloading metadata of the active chunk if it exists but wasn't in cache
		const remoteActive = remoteChunks.find((c) => c.path === activeChunkPath);
		if (remoteActive) {
			const activeBytes = await this.readActiveChunk(context, activeChunkPath);
			const activeChunk = {
				...this.parseChunkMetadata(await this.decodeZip(activeBytes)),
				remoteModifiedAt: remoteActive.modifiedAt?.getTime(),
				remoteSize: remoteActive.size ?? activeBytes.length,
				etag: remoteActive.etag
			};
			chunksCache[activeChunkPath] = activeChunk;
			return activeChunk;
		}

		// A brand new chunk is deliberately NOT written to the cache: it does not exist remotely yet, so
		// it has no freshness signals, and caching it would make `isChunkStale` compare against nothing.
		// The push path adds the cache entry once the chunk has actually been uploaded.
		return {
			uncompressedSize: 0,
			files: {},
			deleted: []
		};
	}

	/**
	 * Sequentially writes dirty and deleted files across one or more chunks, performing
	 * dynamic chunk rollovers when a chunk size limit is exceeded.
	 *
	 * `uploadTracker` is forwarded to each `flushChunk` call so progress events show
	 * loaded/total across all archives rather than 0→100 per chunk.
	 */
	private async writeChangesToChunks(
		context: StratusSyncContext,
		metadata: any,
		initialChunkNum: number,
		initialChunkPath: string,
		initialChunk: ChunkMetadata,
		remoteChunks: RemoteChunkInfo[],
		dirtyPaths: string[],
		deletedPaths: string[],
		created: string[],
		updated: string[],
		deleted: string[],
		activeConflictSidecars: Set<string> = new Set(),
		stagedChunks?: Array<{
			tempPath: string;
			targetPath: string;
			chunk: ChunkMetadata;
			zipLength: number;
		}>,
		uploadTracker?: UploadTracker
	): Promise<void> {
		const localFiles = metadata.files;

		let currentChunkNum = initialChunkNum;
		let currentChunkPath = initialChunkPath;
		let currentChunk = { ...initialChunk };

		// Ensure internal structures are clean
		currentChunk.files = { ...(currentChunk.files || {}) };
		currentChunk.deleted = [...(currentChunk.deleted || [])];

		let activeExists = remoteChunks.some((c) => c.path === currentChunkPath);

		let filesMap = new Map<string, Uint8Array>();
		if (activeExists) {
			const bytes = await this.readActiveChunk(context, currentChunkPath);
			filesMap = await this.decodeZip(bytes);
		}

		// Deletions accumulate as tombstones so clients that already hold the file in an older chunk
		// learn it is gone.
		const cumulativeDeleted = new Set(currentChunk.deleted);
		deletedPaths.forEach((path) => cumulativeDeleted.add(path));
		// A conflict sidecar that is currently active for this sync is alive, so any prior deletion tombstone must be removed.
		activeConflictSidecars.forEach((path) => cumulativeDeleted.delete(path));

		let hasUnwrittenChanges = false;

		await dirtyPaths.reduce(async (promise, path) => {
			await promise;
			const fileMeta = localFiles[path];
			if (!fileMeta) {
				// The metadata entry vanished between listing and writing; skipping keeps the rest of the
				// sync alive rather than aborting everything mid-upload.
				console.warn(`[MiddlewareZipChunk] skipping dirty path with no metadata entry: ${path}`);
				return;
			}
			const content = await context.readLocalFile(path);

			// If adding this file meets or exceeds the threshold and we already have files in the current chunk, rollover
			const currentSize = currentChunk.uncompressedSize;
			if (
				currentSize + content.length >= this.chunkSizeLimit &&
				(filesMap.size > 0 || Object.keys(currentChunk.files).length > 0)
			) {
				// 1. Write the current chunk to backend
				currentChunk.deleted = Array.from(cumulativeDeleted);
				await this.flushChunk(
					context,
					metadata,
					currentChunkNum,
					currentChunkPath,
					currentChunk,
					filesMap,
					stagedChunks,
					uploadTracker
				);

				// 2. Rollover to new chunk
				currentChunkNum++;
				currentChunkPath = this.formatChunkPath(currentChunkNum);
				currentChunk = {
					uncompressedSize: 0,
					files: {},
					deleted: Array.from(cumulativeDeleted)
				};
				filesMap = new Map<string, Uint8Array>();
				activeExists = false;
				hasUnwrittenChanges = false;
			}

			// Add/overwrite file in the current chunk
			filesMap.set(path, content);

			if (currentChunk.files[path]) {
				updated.push(path);
			} else {
				created.push(path);
			}

			currentChunk.files[path] = {
				size: content.length,
				modifiedAt: fileMeta.localModifiedAt
			};

			localFiles[path] = {
				...fileMeta,
				status: 'clean',
				remoteModifiedAt: Date.now()
			};

			cumulativeDeleted.delete(path);
			currentChunk.deleted = Array.from(cumulativeDeleted);
			currentChunk.uncompressedSize = this.measureUncompressed(filesMap);

			hasUnwrittenChanges = true;
		}, Promise.resolve());

		// Process deleted paths
		deletedPaths.forEach((path) => {
			filesMap.delete(path);
			delete currentChunk.files[path];
			delete localFiles[path];
			deleted.push(path);
			hasUnwrittenChanges = true;
		});

		// Finalize and write the last active chunk
		if (hasUnwrittenChanges || !activeExists) {
			currentChunk.deleted = Array.from(cumulativeDeleted);
			await this.flushChunk(
				context,
				metadata,
				currentChunkNum,
				currentChunkPath,
				currentChunk,
				filesMap,
				stagedChunks,
				uploadTracker
			);
		}
	}

	/** Total uncompressed byte size of a chunk's payload, excluding its own metadata entry. */
	private measureUncompressed(filesMap: Map<string, Uint8Array>): number {
		return Array.from(filesMap.entries())
			.filter(([name]) => name !== '.metadata.json')
			.reduce((acc, [, bytes]) => acc + bytes.length, 0);
	}

	/**
	 * Uploads a chunk under a temp name, swaps it into place, and records the freshness baseline the
	 * next sync compares against. Writing to a temp path first means a failed upload cannot leave a
	 * half-written archive under the real chunk name.
	 */
	private async flushChunk(
		context: StratusSyncContext,
		metadata: any,
		chunkNum: number,
		chunkPath: string,
		chunk: ChunkMetadata,
		filesMap: Map<string, Uint8Array>,
		stagedChunks?: Array<{
			tempPath: string;
			targetPath: string;
			chunk: ChunkMetadata;
			zipLength: number;
		}>,
		uploadTracker?: UploadTracker
	): Promise<void> {
		chunk.uncompressedSize = this.measureUncompressed(filesMap);

		const tempPath = context.lockId
			? `${chunkPath}.tmp.${context.lockId}`
			: `/temp_sync_archive_chunk_${String(chunkNum).padStart(3, '0')}.7z`;
		const zipLength = await this.writeChunk(context, tempPath, filesMap, chunk, uploadTracker);

		if (stagedChunks) {
			stagedChunks.push({
				tempPath,
				targetPath: chunkPath,
				chunk: { ...chunk },
				zipLength
			});
		} else {
			await context.backend.renameFile(tempPath, chunkPath);
			metadata.chunks[chunkPath] = {
				...chunk,
				...this.chunkRemoteInfo(await context.backend.stat(chunkPath), zipLength)
			};
		}
	}

	async sync(context: StratusSyncContext): Promise<SyncResult> {
		const metadata = await context.getLocalMetadata();
		const localFiles = metadata.files;

		// Ensure chunks cache is initialised
		if (!metadata.chunks) {
			metadata.chunks = {};
		}

		const conflicts: SyncConflict[] = [];
		const created: string[] = [];
		const updated: string[] = [];
		const deleted: string[] = [];

		const stagedChunks: Array<{
			tempPath: string;
			targetPath: string;
			chunk: ChunkMetadata;
			zipLength: number;
		}> = [];

		try {
			context.reportProgress({
				phase: 'listing',
				message: 'Checking remote chunks...'
			});

			const remoteChunks = await this.listRemoteChunks(context.backend);

			// ==========================================
			// Phase 1: Pull & Extract (Remote updates)
			// ==========================================
			const chunksToDownload = remoteChunks.filter((rc) =>
				this.isChunkStale(metadata.chunks![rc.path], rc)
			);

			const totalChunks = chunksToDownload.length;
			const totalBytes = chunksToDownload.reduce((acc, c) => acc + (c.size ?? 0), 0);
			const pull: PullProgress = {
				totalBytes,
				totalChunks,
				completedBytes: 0,
				completedChunks: 0,
				inFlightLoaded: new Map()
			};

			if (totalChunks > 0) {
				context.reportProgress({
					phase: 'downloading',
					totalBytes,
					loadedBytes: 0,
					totalFiles: totalChunks,
					completedFiles: 0,
					percentage: 0,
					message: `Downloading ${totalChunks} archive chunk(s)...`
				});
			}

			// Downloads overlap (network-bound) but extraction is strictly in chunk order: later chunks
			// must override earlier ones in metadata, `created`/`updated` and conflict sidecars. Each
			// worker keeps its slot until its extract finishes, so at most MAX_PREFETCH_CHUNKS + 1
			// chunks are in memory: one being decrypted plus the prefetched ones.
			const extractTurns: Array<Promise<void>> = [];
			await mapLimit(
				chunksToDownload.map((rc, index) => ({ rc, index })),
				MAX_PREFETCH_CHUNKS + 1,
				async ({ rc, index }: { rc: RemoteChunkInfo; index: number }) => {
					// mapLimit starts workers in order, so `extractTurns[index - 1]` is always set by now.
					const download = this.downloadChunk(context, rc, pull);
					extractTurns[index] = (async () => {
						const bytes = await download;
						// Rejects if an earlier chunk failed, so this worker stops instead of extracting out of order.
						await extractTurns[index - 1];
						await this.extractChunk(
							context,
							rc,
							bytes,
							metadata,
							conflicts,
							created,
							updated,
							pull
						);
					})();
					await extractTurns[index];
				}
			);

			// ==========================================
			// Phase 2: Apply Cumulative Deletions
			// ==========================================
			let activeChunkNum = 1;
			let activeChunkPath = this.formatChunkPath(activeChunkNum);

			if (remoteChunks.length > 0) {
				const highest = remoteChunks[remoteChunks.length - 1];
				activeChunkNum = highest.num;
				activeChunkPath = highest.path;
			}

			const activeChunk = await this.initialiseActiveChunk(
				context,
				activeChunkPath,
				remoteChunks,
				metadata.chunks
			);

			const activeConflictSidecars = new Set(
				conflicts.map((c) => this.appendUpdatesSuffix(c.path))
			);

			// Apply deletions from active chunk cumulative deleted list
			if (activeChunk.deleted) {
				await Promise.all(
					activeChunk.deleted.map(async (path) => {
						// Do not delete a conflict sidecar that was just generated in Phase 1 for this sync's active conflict!
						if (activeConflictSidecars.has(path)) return;
						const localFile = localFiles[path];
						if (localFile && localFile.status === 'clean') {
							await context.deleteLocalFile(path);
							delete localFiles[path];
							deleted.push(path);
						}
					})
				);
			}

			// ==========================================
			// Phase 3: Push & Append (Local changes)
			// ==========================================
			const dirtyPaths = Object.keys(localFiles).filter(
				(path) => localFiles[path].status === 'dirty'
			);
			const deletedPaths = Object.keys(localFiles).filter(
				(path) => localFiles[path].status === 'deleted'
			);

			if (dirtyPaths.length > 0 || deletedPaths.length > 0) {
				// Estimate how many chunks we'll produce so the upload bar can span all of them.
				// The active chunk already has some uncompressed content, so its available
				// headroom is subtracted before dividing the remaining dirty bytes.
				const totalDirtyBytes = dirtyPaths.reduce((sum, p) => sum + (localFiles[p]?.size ?? 0), 0);
				const existingActiveBytes = activeChunk.uncompressedSize ?? 0;
				const bytesNeedingNewChunks = Math.max(
					0,
					totalDirtyBytes - (this.chunkSizeLimit - existingActiveBytes)
				);
				// +1 for the active chunk itself; extra full chunks round up.
				const estimatedChunks = 1 + Math.ceil(bytesNeedingNewChunks / this.chunkSizeLimit);
				// Use raw uncompressed bytes as the estimate — localFiles[p].size is the
				// pre-compression file size, so this is the most accurate figure we have
				// before the archive is actually built.
				const estimatedUploadBytes = Math.max(totalDirtyBytes, 1);

				let completedUploadBytes = 0;
				let completedUploadChunks = 0;
				const uploadTracker = {
					totalBytes: estimatedUploadBytes,
					totalChunks: estimatedChunks,
					getCompletedBytes: () => completedUploadBytes,
					getCompletedChunks: () => completedUploadChunks,
					onChunkComplete: (uploadedBytes: number) => {
						completedUploadBytes += uploadedBytes;
						completedUploadChunks++;
					}
				};

				await this.writeChangesToChunks(
					context,
					metadata,
					activeChunkNum,
					activeChunkPath,
					activeChunk,
					remoteChunks,
					dirtyPaths,
					deletedPaths,
					created,
					updated,
					deleted,
					activeConflictSidecars,
					stagedChunks,
					uploadTracker
				);
			}

			if (stagedChunks.length > 0) {
				await context.assertLockValid();

				await Promise.all(
					stagedChunks.map(async (staged) => {
						await context.backend.renameFile(staged.tempPath, staged.targetPath);
						const stat = await context.backend.stat(staged.targetPath);
						metadata.chunks[staged.targetPath] = {
							...staged.chunk,
							...this.chunkRemoteInfo(stat, staged.zipLength)
						};
					})
				);
			}

			await context.saveLocalMetadata(metadata);

			context.reportProgress({
				phase: 'complete',
				percentage: 100,
				message: 'Synchronisation complete.'
			});

			if (conflicts.length > 0) {
				throw new SyncConflictError(conflicts);
			}

			return { created, updated, deleted };
		} finally {
			if (stagedChunks.length > 0) {
				await Promise.all(
					stagedChunks.map(async (staged) => {
						try {
							const stat = await context.backend.stat(staged.tempPath);
							if (stat) {
								await context.backend.deleteFile(staged.tempPath);
							}
						} catch {
							// Ignore cleanup errors
						}
					})
				);
			}
		}
	}

	// ==========================================
	// Consolidation (defragmenting)
	// ==========================================

	/**
	 * Groups live files into chunks using the same rule as a sync rollover: start a new chunk when
	 * the next file would reach `chunkSizeLimit` and the current one is not empty. Works on the sizes
	 * in local metadata, so `estimateConsolidation` and `consolidate` always agree.
	 *
	 * Always returns at least one (possibly empty) chunk: an empty store still needs one archive so
	 * `isSetUp()` stays true and its tombstones have somewhere to live.
	 */
	private planChunks(metadata: StratusMetadata): string[][] {
		const livePaths = Object.keys(metadata.files).filter(
			(path) => metadata.files[path].status !== 'deleted'
		);
		const { chunks } = livePaths.reduce<{ chunks: string[][]; size: number }>(
			(plan, path) => {
				const size = metadata.files[path].size ?? 0;
				const current = plan.chunks[plan.chunks.length - 1];
				if (current.length > 0 && plan.size + size >= this.chunkSizeLimit) {
					plan.chunks.push([path]);
					plan.size = size;
					return plan;
				}
				current.push(path);
				plan.size += size;
				return plan;
			},
			{ chunks: [[]], size: 0 }
		);
		return chunks;
	}

	/** See `StratusBase.estimateConsolidation()`. Reads local metadata only. */
	async estimateConsolidation(context: StratusSyncContext): Promise<ConsolidationEstimate> {
		const metadata = await context.getLocalMetadata();
		const plan = this.planChunks(metadata);
		return {
			currentChunks: Object.keys(metadata.chunks ?? {}).length,
			estimatedChunks: plan.length,
			totalBytes: plan.flat().reduce((sum, path) => sum + (metadata.files[path].size ?? 0), 0)
		};
	}

	/** Deletes temp chunk uploads that an interrupted earlier run left on the remote. */
	private async removeLeftoverTempChunks(context: StratusSyncContext): Promise<void> {
		const files = await context.backend.listDirectory('/');
		await Promise.all(
			files
				.filter((file) => file.type === 'file' && LEFTOVER_TEMP_CHUNK_REGEX.test(file.name))
				.map((file) => context.backend.deleteFile(normalisePath(file.path)).catch(() => {}))
		);
	}

	/** Files left in `conflict` status, which `consolidate()` refuses to pack. */
	private unresolvedConflicts(metadata: StratusMetadata): SyncConflict[] {
		return Object.values(metadata.files)
			.filter((file) => file.status === 'conflict')
			.map((file) => ({
				path: file.path,
				localModifiedAt: new Date(file.localModifiedAt),
				remoteModifiedAt: new Date(file.remoteModifiedAt),
				type: 'conflict' as const
			}));
	}

	/**
	 * Repacks every live file into fresh chunks and replaces the old ones. Must run under the sync
	 * lock (`StratusBase.consolidate()` takes it), because chunks other devices append to are deleted.
	 *
	 * The order is chosen so that stopping at any point leaves a valid remote store:
	 * - New chunks are numbered after the current highest one (old 1–12 → new 13–17). Later chunks
	 *   override earlier ones when extracted and the new set holds the newest version of every file,
	 *   so old and new chunks side by side still restore correctly. It is only larger.
	 * - They are uploaded under temp names, then renamed in ascending order, and only then are the
	 *   old chunks deleted. The remote never has zero chunks.
	 * - Every new chunk carries the cumulative tombstones from the old newest chunk, so a device that
	 *   missed a deletion still learns about it.
	 *
	 * Refuses (throws `SyncConflictError`, remote untouched) while any file is in conflict: packing
	 * a conflicted file would push this device's unmerged version as if it were settled.
	 *
	 * @returns The result of the sync it runs first, for the caller to index.
	 */
	async consolidate(context: StratusSyncContext): Promise<SyncResult> {
		const report = (progress: Omit<SyncProgress, 'phase'>) =>
			context.reportProgress({ phase: 'defragmenting', ...progress });

		// --- 1. Tidy up after interrupted runs, then sync ---
		await this.removeLeftoverTempChunks(context);

		report({ step: 'syncing', message: 'Syncing before defragmenting...' });
		const syncResult = await this.sync(context);

		const metadata = await context.getLocalMetadata();
		const conflicts = this.unresolvedConflicts(metadata);
		if (conflicts.length > 0) {
			throw new SyncConflictError(conflicts);
		}

		// --- 2. Plan the new chunk set ---
		const plan = this.planChunks(metadata);
		const remoteChunks = await this.listRemoteChunks(context.backend);
		const highestOld = remoteChunks[remoteChunks.length - 1];
		const firstNewNum = (highestOld?.num ?? 0) + 1;

		const livePaths = new Set(plan.flat());
		const tombstones = (
			highestOld ? (metadata.chunks?.[highestOld.path]?.deleted ?? []) : []
		).filter((path) => !livePaths.has(path));

		const totalBytes = plan.flat().reduce((sum, path) => sum + (metadata.files[path].size ?? 0), 0);
		let completedBytes = 0;
		let completedChunks = 0;
		const uploadTracker: UploadTracker = {
			totalBytes: Math.max(totalBytes, 1),
			totalChunks: plan.length,
			getCompletedBytes: () => completedBytes,
			getCompletedChunks: () => completedChunks,
			onChunkComplete: (uploadedBytes) => {
				completedBytes += uploadedBytes;
				completedChunks++;
			},
			progressOverrides: { phase: 'defragmenting', step: 'uploading' }
		};

		// --- 3. Upload new chunks under temp names ---
		const staged: Array<{
			tempPath: string;
			targetPath: string;
			chunk: ChunkMetadata;
			zipLength: number;
		}> = [];
		const renamedTempPaths = new Set<string>();

		try {
			await plan.reduce(async (previous, paths, index) => {
				await previous;
				const targetPath = this.formatChunkPath(firstNewNum + index);
				const tempPath = `${targetPath}.tmp.${context.lockId || 'consolidate'}`;

				report({
					step: 'packing',
					totalFiles: plan.length,
					completedFiles: index,
					currentFile: targetPath,
					message: `Packing archive ${index + 1} of ${plan.length}...`
				});

				// Files are read one chunk at a time, so only one chunk's worth sits in memory.
				const filesMap = new Map<string, Uint8Array>();
				const chunk: ChunkMetadata = { uncompressedSize: 0, files: {}, deleted: [...tombstones] };
				await paths.reduce(async (previousRead, path) => {
					await previousRead;
					const content = await context.readLocalFile(path);
					filesMap.set(path, content);
					chunk.files[path] = {
						size: content.length,
						modifiedAt: metadata.files[path].localModifiedAt
					};
				}, Promise.resolve());
				chunk.uncompressedSize = this.measureUncompressed(filesMap);

				const zipLength = await this.writeChunk(context, tempPath, filesMap, chunk, uploadTracker);
				staged.push({ tempPath, targetPath, chunk, zipLength });

				// Keep the lock fresh: a large store can take longer than other devices' stale-lock
				// timeout, and they must not take the lock mid-run.
				await context.refreshLock();
			}, Promise.resolve());

			// --- 4. Swap: rename new chunks into place, lowest first ---
			await context.assertLockValid();
			report({
				step: 'swapping',
				totalFiles: plan.length,
				completedFiles: plan.length,
				message: 'Switching to the new archives...'
			});

			const newChunksCache: Record<string, ChunkMetadata> = {};
			await staged.reduce(async (previous, { tempPath, targetPath, chunk, zipLength }) => {
				await previous;
				await context.backend.renameFile(tempPath, targetPath);
				renamedTempPaths.add(tempPath);
				newChunksCache[targetPath] = {
					...chunk,
					...this.chunkRemoteInfo(await context.backend.stat(targetPath), zipLength)
				};
			}, Promise.resolve());

			// --- 5. Delete the old chunks ---
			report({
				step: 'cleaning',
				totalFiles: plan.length,
				completedFiles: plan.length,
				message: 'Removing old archives...'
			});
			const deletions = await Promise.allSettled(
				remoteChunks.map((oldChunk) => context.backend.deleteFile(oldChunk.path))
			);

			// An old chunk that could not be deleted keeps its cache entry. Without one, the next sync
			// would see it as new, download it and extract its older file versions over newer ones.
			// The next consolidate() deletes it.
			const keptOldChunks = remoteChunks.filter(
				(_, index) => deletions[index].status === 'rejected'
			);
			if (keptOldChunks.length > 0) {
				console.warn(
					`[MiddlewareZipChunk] consolidate could not delete old chunks: ${JSON.stringify(keptOldChunks.map((c) => c.path))}`
				);
			}
			const keptCache = Object.fromEntries(
				keptOldChunks
					.filter((oldChunk) => metadata.chunks?.[oldChunk.path])
					.map((oldChunk) => [oldChunk.path, metadata.chunks![oldChunk.path]])
			);

			// Cache entries for chunks that no longer exist are dropped here too.
			metadata.chunks = { ...keptCache, ...newChunksCache };
			await context.saveLocalMetadata(metadata);

			report({
				step: 'cleaning',
				totalFiles: plan.length,
				completedFiles: plan.length,
				percentage: 100,
				message: 'Defragmenting complete.'
			});
			return syncResult;
		} finally {
			// Temp chunks never renamed into place (an upload failed or the lock was lost).
			await Promise.all(
				staged
					.filter(({ tempPath }) => !renamedTempPaths.has(tempPath))
					.map(({ tempPath }) => context.backend.deleteFile(tempPath).catch(() => {}))
			);
		}
	}
}
