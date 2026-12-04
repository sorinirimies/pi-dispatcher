/** Reading files for delegation: line counts without loading a big file, binary detection. */
import { open, stat } from "node:fs/promises";
import { extname } from "node:path";

const BINARY_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".tif", ".tiff", ".heic", ".avif", ".pdf", ".zip", ".gz", ".jar", ".class", ".so", ".dylib", ".exe", ".wasm"]);

/** A file with more bytes than this per allowed character cannot fit a worker's input, whatever its encoding. */
export const BYTES_PER_CHAR = 4;

/** An image, an archive, any file with a NUL byte near the start: never "text" for a worker. */
export async function isBinary(path: string): Promise<boolean> {
	if (BINARY_EXTENSIONS.has(extname(path).toLowerCase())) return true;
	const fh = await open(path, "r");
	try {
		const buf = Buffer.alloc(8192);
		const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
		return buf.subarray(0, bytesRead).includes(0);
	} finally {
		await fh.close();
	}
}

/** Lines like `wc -l` plus an unterminated last line, counted in constant memory, stopping once past `cap`. */
export async function countLinesCapped(path: string, cap: number): Promise<{ lines: number; capped: boolean }> {
	const fh = await open(path, "r");
	try {
		const buf = Buffer.allocUnsafe(64 * 1024);
		let newlines = 0;
		let size = 0;
		let last = 0;
		for (;;) {
			const { bytesRead } = await fh.read(buf, 0, buf.length, null);
			if (bytesRead === 0) break;
			size += bytesRead;
			for (let i = 0; i < bytesRead; i++) if (buf[i] === 10) newlines++;
			last = buf[bytesRead - 1]!;
			if (newlines > cap) return { lines: cap, capped: true };
		}
		const lines = size === 0 ? 0 : newlines + (last === 10 ? 0 : 1);
		return lines > cap ? { lines: cap, capped: true } : { lines, capped: false };
	} finally {
		await fh.close();
	}
}

/** Size in bytes of a regular file, or undefined for anything else (missing, a directory, a socket). */
export async function fileSize(path: string): Promise<number | undefined> {
	try {
		const s = await stat(path);
		return s.isFile() ? s.size : undefined;
	} catch {
		return undefined;
	}
}
