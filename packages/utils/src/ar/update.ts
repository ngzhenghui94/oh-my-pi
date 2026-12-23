import { isRecord } from "../type-guards";
import { type AsarPackedFile, encodeAsarIntegrity, frameAsar, readAsarIndex } from "./asar";
import { readUInt32LE } from "./bytes";
import { gzipCompress, gzipDecompressStream } from "./codecs/gzip";
import { zstdCompress, zstdDecompressStream } from "./codecs/zstd";
import { ensureParentDirectories, upsertArchiveEntry } from "./entries";
import { ArchiveError, toArchiveError } from "./error";
import {
	type ArchiveLimits,
	assertEntryCount,
	assertIndexSize,
	assertInMemorySize,
	DEFAULT_ARCHIVE_LIMITS,
} from "./limits";
import { memberContentToBytes, type OpenArchiveOptions } from "./open";
import { assertArchivePathString, formatArchivePathForError, normalizeArchiveEntryPath } from "./paths";
import { memoryByteSource } from "./source";
import { type ByteRange, concatBytes, encodeTarMember, readTarEntriesFromBuffer, TarRecordLog } from "./tar";
import type { ArchiveIndexEntry, ArchiveMemberContent, WritableArchiveFormat } from "./types";
import {
	CENTRAL_HEADER_SIGNATURE,
	encodeZipMember,
	encodeZipTrailer,
	readZipIndex,
	writeZipLocalOffset,
	type ZipRecord,
	zipComment,
	zipDataEnd,
	zipDescriptorLength,
} from "./zip";

const TAR_BLOCK_SIZE = 512;
/** Header bytes per integrity block: 64 hex digits, two quotes and a comma. */
const ASAR_BLOCK_HASH_SIZE = 67;

export interface UpdateArchiveOptions extends OpenArchiveOptions {
	/**
	 * Receives the content of a member kept outside the archive, at `<archive>.unpacked/<member path>` (ASAR
	 * only). The caller stores it there; without this callback such a write is refused.
	 */
	onUnpackedMember?: (content: Uint8Array, executable: boolean) => void;
}

/** Replace a byte range with `content`; an empty range only inserts. */
interface ByteEdit extends ByteRange {
	content?: Uint8Array;
}

/** `bytes` with the ordered, disjoint `edits` applied, as parts to join. */
function applyEdits(bytes: Uint8Array, edits: readonly ByteEdit[]): Uint8Array[] {
	const parts: Uint8Array[] = [];
	let copied = 0;
	for (const edit of edits) {
		parts.push(bytes.subarray(copied, edit.start));
		if (edit.content) parts.push(edit.content);
		copied = edit.end;
	}
	parts.push(bytes.subarray(copied));
	return parts;
}

/** The ranges of `replaced` that can be cut out of a data area without touching a byte of `kept`. */
function planCuts(kept: readonly ByteRange[], replaced: readonly ByteRange[]): ByteRange[] {
	const cuts: ByteRange[] = [];
	let next = 0;
	let keptEnd = 0;
	for (const range of [...replaced].sort((left, right) => left.start - right.start)) {
		while (next < kept.length && kept[next]!.start <= range.start) keptEnd = Math.max(keptEnd, kept[next++]!.end);
		const overlaps =
			keptEnd > range.start ||
			(cuts.at(-1)?.end ?? 0) > range.start ||
			(next < kept.length && kept[next]!.start < range.end);
		if (!overlaps && range.end > range.start) cuts.push({ start: range.start, end: range.end });
	}
	return cuts;
}

/** Report where each of `kept` (ordered by start) lands once `edits` are applied, when it moves at all. */
function relocate<T extends ByteRange>(
	kept: readonly T[],
	edits: readonly ByteEdit[],
	move: (record: T, start: number) => void,
): void {
	let shift = 0;
	let next = 0;
	for (const record of kept) {
		for (; next < edits.length && edits[next]!.start < record.start; next++) {
			const edit = edits[next]!;
			shift += (edit.content?.byteLength ?? 0) - (edit.end - edit.start);
		}
		if (shift !== 0) move(record, record.start + shift);
	}
}

/** Reject a write that would turn a directory into a file, or place the member under a file or a symlink. */
function assertMemberWritable(entries: readonly ArchiveIndexEntry[], memberPath: string, limits: ArchiveLimits): void {
	const index = new Map<string, ArchiveIndexEntry>();
	for (const entry of entries) upsertArchiveEntry(index, entry);
	ensureParentDirectories(index, limits);

	const label = formatArchivePathForError(memberPath);
	const existing = index.get(memberPath);
	let isDirectory = existing?.isDirectory === true && existing.storage?.type !== "link";
	const childPrefix = `${memberPath}/`;
	for (const entryPath of index.keys()) isDirectory ||= entryPath.startsWith(childPrefix);
	if (isDirectory) throw new ArchiveError(`Cannot write archive member '${label}': it is a directory`);

	let added = existing ? 0 : 1;
	for (let end = memberPath.indexOf("/"); end !== -1; end = memberPath.indexOf("/", end + 1)) {
		const parentPath = memberPath.slice(0, end);
		const parent = index.get(parentPath);
		if (!parent) {
			added++;
		} else if (parent.storage?.type === "link") {
			throw new ArchiveError(
				`Cannot write archive member '${label}': '${formatArchivePathForError(parentPath)}' is a symlink`,
			);
		} else if (!parent.isDirectory) {
			throw new ArchiveError(
				`Cannot write archive member '${label}': '${formatArchivePathForError(parentPath)}' is not a directory`,
			);
		}
	}
	assertEntryCount(index.size + added, limits);
}

async function updateTar(
	archive: Uint8Array,
	memberPath: string,
	payload: Uint8Array,
	limits: ArchiveLimits,
): Promise<Uint8Array> {
	const log = new TarRecordLog();
	assertMemberWritable(await readTarEntriesFromBuffer(archive, { limits }, log), memberPath, limits);
	for (const record of log.records) {
		// Devices and FIFOs are missing from the entries, but still block the path.
		if (!record.isDirectory && memberPath.startsWith(`${record.path}/`)) {
			throw new ArchiveError(
				`Cannot write archive member '${formatArchivePathForError(memberPath)}': '${formatArchivePathForError(record.path)}' is not a directory`,
			);
		}
	}

	const replaced = log.records.filter(record => !record.isDirectory && record.path === memberPath);
	// The first record's position keeps later hard links to the member valid; the last one is the current file.
	const first = replaced[0];
	const last = replaced.at(-1);
	const globalKeys = first?.globalKeys ?? log.appendGlobalKeys;
	for (const key of globalKeys) {
		if (key.startsWith("GNU.sparse.")) {
			throw new ArchiveError("Cannot update a tar whose global PAX header declares sparse members");
		}
	}
	const lastHeader = last?.ranges.at(-1)?.start ?? 0;
	const content = encodeTarMember(
		first?.name ?? memberPath,
		payload,
		Math.floor(Date.now() / 1000),
		globalKeys,
		last && { header: archive.subarray(lastHeader, lastHeader + TAR_BLOCK_SIZE), pax: last.pax },
	);
	const edits: ByteEdit[] = replaced.flatMap(record => record.ranges);
	if (first) {
		const position = first.ranges.length - 1;
		edits[position] = { ...edits[position]!, content };
	} else {
		edits.push({ start: log.appendOffset, end: log.appendOffset, content });
	}
	const updated = concatBytes(applyEdits(archive, edits));
	// Replacing a symlink can break a hard link that resolved through it; fail instead of publishing that.
	await readTarEntriesFromBuffer(updated, { limits });
	return updated;
}

interface ZipData extends ByteRange {
	record: ZipRecord;
}

async function updateZip(
	archive: Uint8Array,
	memberPath: string,
	payload: Uint8Array,
	limits: ArchiveLimits,
): Promise<Uint8Array> {
	const records: ZipRecord[] = [];
	const { entries, info, directory } = await readZipIndex(memoryByteSource(archive), { limits }, records);
	assertMemberWritable(entries, memberPath, limits);
	const directoryEnd = records.at(-1)?.centralEnd ?? 0;
	if (directoryEnd + 4 <= directory.byteLength && readUInt32LE(directory, directoryEnd) === CENTRAL_HEADER_SIGNATURE) {
		throw new ArchiveError("Invalid ZIP archive: central directory holds more records than it declares");
	}

	// An empty directory may declare any offset.
	const dataEnd = records.length === 0 ? info.physicalEnd : info.offset;
	const kept: ZipData[] = [];
	const replaced: ZipData[] = [];
	for (const record of records) {
		const end = zipDataEnd(archive, record, dataEnd);
		if (record.path === memberPath) {
			replaced.push({ record, start: record.localOffset, end: end + zipDescriptorLength(archive, end, record) });
		} else {
			kept.push({ record, start: record.localOffset, end });
		}
	}
	kept.sort((left, right) => left.start - right.start);

	const edits: ByteEdit[] = planCuts(kept, replaced);
	const insertedAt = edits[0]?.start ?? dataEnd;
	const last = replaced.at(-1)?.record;
	const member = await encodeZipMember(
		memberPath,
		payload,
		new Date(),
		insertedAt - info.archiveOffset,
		last?.isRegularFile
			? {
					central: directory.subarray(last.centralStart, last.centralEnd),
					local: archive.subarray(last.localOffset),
				}
			: undefined,
	);
	if (edits[0]) edits[0] = { ...edits[0], content: member.local };
	else edits.push({ start: dataEnd, end: dataEnd, content: member.local });

	const updatedDirectory = new Uint8Array(directory.subarray(0, directoryEnd));
	relocate(kept, edits, ({ record }, start) =>
		writeZipLocalOffset(updatedDirectory, record, start - info.archiveOffset),
	);
	const directoryEdits: ByteEdit[] = replaced.map(({ record }, index) => ({
		start: record.centralStart,
		end: record.centralEnd,
		content: index === 0 ? member.central : undefined,
	}));
	if (replaced.length === 0) directoryEdits.push({ start: directoryEnd, end: directoryEnd, content: member.central });

	const local = concatBytes(applyEdits(archive.subarray(0, dataEnd), edits));
	const central = concatBytes(applyEdits(updatedDirectory, directoryEdits));
	assertIndexSize(central.byteLength, limits, "ZIP central directory");
	const centralOffset = local.byteLength - info.archiveOffset;
	// Every member offset is below the directory's, so this covers them all.
	if (centralOffset >= 0xffffffff) {
		throw new ArchiveError("ZIP archive is too large to write member offsets safely");
	}
	const count = records.length - replaced.length + 1;
	return concatBytes([
		local,
		central,
		encodeZipTrailer(count, central.byteLength, centralOffset, zipComment(archive)),
	]);
}

/** Set an own property even when `name` is `__proto__`. */
function setAsarNode(files: Record<string, unknown>, name: string, node: Record<string, unknown>): void {
	Object.defineProperty(files, name, { value: node, enumerable: true, configurable: true, writable: true });
}

async function updateAsar(
	archive: Uint8Array,
	memberPath: string,
	payload: Uint8Array,
	limits: ArchiveLimits,
	onUnpackedMember: UpdateArchiveOptions["onUnpackedMember"],
): Promise<Uint8Array> {
	const index = await readAsarIndex(memoryByteSource(archive), { limits });
	assertMemberWritable(index.entries, memberPath, limits);
	const names = memberPath.split("/");
	const name = names.pop()!;
	let files = index.files;
	let unpacked = false;
	for (const part of names) {
		if (!Object.hasOwn(files, part)) setAsarNode(files, part, { files: {} });
		const parent = files[part];
		if (!isRecord(parent) || !isRecord(parent.files)) {
			throw new ArchiveError(`Invalid ASAR archive: '${formatArchivePathForError(part)}' is not a directory`);
		}
		unpacked ||= parent.unpacked === true;
		files = parent.files;
	}
	const node: Record<string, unknown> = { size: payload.byteLength };
	let blockSize = index.integrityBlockSize;
	const previous = Object.hasOwn(files, name) ? files[name] : undefined;
	if (isRecord(previous)) {
		unpacked = previous.unpacked === true;
		if (!("link" in previous)) {
			if (previous.executable === true) node.executable = true;
			const { integrity } = previous;
			if (isRecord(integrity) && typeof integrity.blockSize === "number") blockSize = integrity.blockSize;
		}
	}
	if (blockSize !== undefined) {
		// The archive chooses the block size, so a tiny one must be refused before hashing that many blocks.
		assertIndexSize(Math.ceil(payload.byteLength / blockSize) * ASAR_BLOCK_HASH_SIZE, limits, "ASAR header");
		node.integrity = encodeAsarIntegrity(payload, blockSize);
	}

	const data = archive.subarray(index.dataOffset);
	let edits: ByteEdit[] = [];
	if (unpacked) {
		if (!onUnpackedMember) {
			throw new ArchiveError(
				`Cannot write archive member '${formatArchivePathForError(memberPath)}': it is stored outside the archive`,
			);
		}
		node.unpacked = true;
	} else {
		const kept: AsarPackedFile[] = [];
		const replaced: AsarPackedFile[] = [];
		for (const file of index.packed) (file.path === memberPath ? replaced : kept).push(file);
		kept.sort((left, right) => left.start - right.start);

		edits = planCuts(kept, replaced);
		const insertedAt = edits[0]?.start ?? data.byteLength;
		edits[0] = { start: insertedAt, end: edits[0]?.end ?? insertedAt, content: payload };
		relocate(kept, edits, (file, start) => {
			file.node.offset = String(start);
		});
		node.offset = String(insertedAt);
	}
	setAsarNode(files, name, node);

	const updated = frameAsar(index.header, applyEdits(data, edits));
	assertIndexSize(readUInt32LE(updated, 4), limits, "ASAR header");
	if (unpacked) onUnpackedMember?.(payload, node.executable === true);
	return updated;
}

/** Decompress a whole tar stream, bounded by `maxInMemorySize`. */
async function collectBytes(chunks: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
	return concatBytes(await Array.fromAsync(chunks));
}

/**
 * Return `archive` with the file `memberPath` added or replaced and every other member left as stored:
 * modes, owners, times, links and empty directories survive. Refuses a path that is a directory, or that
 * lies under a file or a symlink.
 *
 * A replaced regular file keeps what its format records about it besides content, size and times: in a tar
 * its mode, owner and extended attributes; in a zip its attributes, owner and comment, but no other extra
 * field; in an asar its executable flag and whether it is stored outside the archive (see
 * {@link UpdateArchiveOptions.onUnpackedMember}). A file written to an asar that uses integrity records gets
 * a fresh one.
 */
export async function updateArchive(
	format: WritableArchiveFormat,
	archive: Uint8Array,
	memberPath: string,
	content: ArchiveMemberContent,
	options: UpdateArchiveOptions = {},
): Promise<Uint8Array> {
	const limits = { ...DEFAULT_ARCHIVE_LIMITS, ...options.limits };
	const target = memberPath.replace(/\\/g, "/");
	if (normalizeArchiveEntryPath(target) !== target || /^[A-Za-z]:\//.test(target) || target.includes("\0")) {
		throw new ArchiveError(`Cannot write unsafe archive member path '${formatArchivePathForError(memberPath)}'`);
	}
	assertArchivePathString(target, "member path", limits.maxPathBytes);
	assertInMemorySize(archive.byteLength, limits);
	const payload = await memberContentToBytes(content);
	try {
		let updated: Uint8Array;
		switch (format) {
			case "zip":
				updated = await updateZip(archive, target, payload, limits);
				break;
			case "asar":
				updated = await updateAsar(archive, target, payload, limits, options.onUnpackedMember);
				break;
			case "tar":
				updated = await updateTar(archive, target, payload, limits);
				break;
			case "tar.gz": {
				const tar = await collectBytes(gzipDecompressStream(memoryByteSource(archive), limits.maxInMemorySize));
				updated = await gzipCompress(await updateTar(tar, target, payload, limits));
				break;
			}
			case "tar.zst": {
				const tar = await collectBytes(zstdDecompressStream(memoryByteSource(archive), limits.maxInMemorySize));
				updated = await zstdCompress(await updateTar(tar, target, payload, limits));
				break;
			}
		}
		assertInMemorySize(updated.byteLength, limits);
		return updated;
	} catch (error) {
		throw toArchiveError(error);
	}
}
