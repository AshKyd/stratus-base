// Minimal typings for the parts of the js7z (7-Zip 25.01) Emscripten module we use.
// Source: https://github.com/GMH-Code/JS7z — license in licenses/7-zip-LICENSE.txt.

export interface JS7zFS {
	mkdir(path: string): void;
	createPath(parent: string, path: string, canOwn: boolean, canWrite: boolean): void;
	writeFile(path: string, data: Uint8Array): void;
	readFile(path: string): Uint8Array;
	readdir(path: string): string[];
	stat(path: string): { mode: number };
	isDir(mode: number): boolean;
	unlink(path: string): void;
}

export interface JS7zInstance {
	FS: JS7zFS;
	callMain(args: string[]): unknown;
	onExit?: (code: number) => void;
	onAbort?: (reason?: string) => void;
}

export type JS7zFactory = (moduleArg?: Record<string, unknown>) => Promise<JS7zInstance>;

/** A file in the js7z virtual filesystem, by absolute (`/in/…`) or relative path. */
export interface JS7zFile {
	path: string;
	data: Uint8Array;
}

/** One 7-Zip command run against a fresh js7z instance. */
export interface JS7zJob {
	/** Files written into the virtual filesystem before the command runs, by absolute path. */
	inputFiles: JS7zFile[];
	/** 7-Zip CLI arguments, e.g. `['x', '/in/archive.7z', '-o/out']`. */
	args: string[];
	/**
	 * What to read back after a clean exit: a directory (every file under it, paths relative to
	 * it) or a single file (returned under its base name).
	 */
	outputPath: string;
}

export interface JS7zRunResult {
	exitCode: number;
	/** Output files. Empty when `exitCode` is non-zero. */
	entries: JS7zFile[];
}
