import { describe, expect, it } from "bun:test";
import {
	ArchiveError,
	encodeArchive,
	openArchive,
	readArchiveEntries,
	updateArchive,
	type WritableArchiveFormat,
} from "../../src/ar";
import { crc32 } from "../../src/ar/checksums";
import { gzipCompress, gzipDecompress } from "../../src/ar/codecs/gzip";
import { zstdCompress, zstdDecompress } from "../../src/ar/codecs/zstd";
import { indexOfBytes } from "../helpers/uutils1-archive";
import { arFixture } from "./fixtures";

const decoder = new TextDecoder();
const FORMATS: WritableArchiveFormat[] = ["zip", "tar", "tar.gz", "tar.zst", "asar"];
const MAX_OUTPUT = 1024 * 1024;

async function readText(format: WritableArchiveFormat, bytes: Uint8Array, memberPath: string): Promise<string> {
	const archive = await openArchive({ bytes, format });
	return decoder.decode((await archive.readFile(memberPath)).bytes);
}

/** Metadata of every indexed entry except `skip`, for comparing an archive before and after an update. */
async function metadataExcept(format: WritableArchiveFormat, bytes: Uint8Array, skip: string): Promise<unknown[]> {
	const archive = await openArchive({ bytes, format });
	return [...archive.indexEntries()]
		.filter(entry => entry.path !== skip)
		.map(({ path, isDirectory, size, mode, mtimeMs, storage }) => ({
			path,
			isDirectory,
			size,
			mode,
			mtimeMs,
			linkTarget: storage?.type === "link" ? storage.targetPath : undefined,
		}));
}

interface TarHeader {
	type?: string;
	size?: number;
	mode?: number;
	link?: string;
}

function tarHeader(name: string, { type = "0", size = 0, mode = 0o644, link = "" }: TarHeader = {}): Buffer {
	const header = Buffer.alloc(512);
	const octal = (value: number, offset: number, length: number) =>
		header.write(`${value.toString(8).padStart(length - 1, "0")}\0`, offset);
	header.write(name, 0);
	octal(mode, 100, 8);
	octal(501, 108, 8);
	octal(20, 116, 8);
	octal(size, 124, 12);
	octal(1_600_000_000, 136, 12);
	header.write(type, 156);
	header.write(link, 157);
	header.write("ustar\x0000", 257);
	header.write("alice", 265);
	header.write("staff", 297);
	header.fill(0x20, 148, 156);
	const checksum = header.reduce((sum, byte) => sum + byte, 0);
	header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148);
	return header;
}

function tarFile(name: string, text: string, header: TarHeader = {}): Buffer {
	const payload = Buffer.alloc(Math.ceil(text.length / 512) * 512);
	payload.write(text);
	return Buffer.concat([tarHeader(name, { ...header, size: text.length }), payload]);
}

const LONG_PATH = `long/${"n".repeat(145)}`;
/** One buffer per tar member, in archive order. */
const TAR_MEMBERS: Record<string, Buffer> = {
	directory: tarHeader("bin/", { type: "5", mode: 0o755 }),
	script: tarFile("bin/run.sh", "old script\n", { mode: 0o755 }),
	symlink: tarHeader("run", { type: "2", mode: 0o777, link: "bin/run.sh" }),
	dangling: tarHeader("dangling", { type: "2", mode: 0o777, link: "missing" }),
	source: tarFile("source.txt", "shared\n", { mode: 0o600 }),
	hardLink: tarHeader("hard.txt", { type: "1", mode: 0o600, link: "source.txt" }),
	empty: tarHeader("empty/", { type: "5", mode: 0o700 }),
	long: Buffer.concat([
		tarFile("PaxHeaders/long", `160 path=${LONG_PATH}\n9 size=5\n`, { type: "x" }),
		tarFile("truncated", "long\n"),
	]),
};
const TAR_END = Buffer.alloc(1024);
const TAR_FIXTURE = Buffer.concat([...Object.values(TAR_MEMBERS), TAR_END]);

interface TarCodec {
	format: WritableArchiveFormat;
	pack(tar: Uint8Array): Promise<Uint8Array>;
	unpack(bytes: Uint8Array): Promise<Uint8Array>;
}

const TAR_CODECS: TarCodec[] = [
	{ format: "tar", pack: async tar => tar, unpack: async bytes => bytes },
	{ format: "tar.gz", pack: gzipCompress, unpack: bytes => gzipDecompress(bytes, MAX_OUTPUT) },
	{ format: "tar.zst", pack: zstdCompress, unpack: bytes => zstdDecompress(bytes, MAX_OUTPUT) },
];

describe.each(TAR_CODECS)("updateArchive on $format", ({ format, pack, unpack }) => {
	/** Updates the fixture and returns the bytes that took the place of `oldMember` (or of nothing, at the end). */
	async function update(memberPath: string, content: string, oldMember?: Buffer) {
		const updated = await updateArchive(format, await pack(TAR_FIXTURE), memberPath, content);
		const tar = Buffer.from(await unpack(updated));
		const start = oldMember ? TAR_FIXTURE.indexOf(oldMember) : TAR_FIXTURE.length - TAR_END.length;
		const after = TAR_FIXTURE.subarray(start + (oldMember?.length ?? 0));
		expect(tar.subarray(0, start).equals(TAR_FIXTURE.subarray(0, start))).toBe(true);
		expect(tar.subarray(tar.length - after.length).equals(after)).toBe(true);
		expect(await readText(format, updated, memberPath)).toBe(content);
		return { updated, written: tar.subarray(start, tar.length - after.length) };
	}

	it("adds a member and leaves every other record as stored", async () => {
		const before = Date.now();
		const { updated } = await update("docs/new.txt", "new\n");
		const node = (await openArchive({ bytes: updated, format })).getNode("docs/new.txt");
		expect(node?.mode).toBe(0o644);
		expect(node?.mtimeMs).toBeGreaterThanOrEqual(before - 1000);
	});

	it("replaces a member in place, keeping its mode and owner", async () => {
		const { updated, written } = await update("bin/run.sh", "new script\n".repeat(100), TAR_MEMBERS.script);
		const old = TAR_MEMBERS.script!;
		expect(written.subarray(0, 124).equals(old.subarray(0, 124))).toBe(true);
		expect(written.subarray(257, 345).equals(old.subarray(257, 345))).toBe(true);
		const mtimeMs = (await openArchive({ bytes: updated, format })).getNode("bin/run.sh")?.mtimeMs;
		expect(mtimeMs).toBeGreaterThan(1_600_000_000_000);
	});

	it("keeps a hard link readable when its source is replaced", async () => {
		const { updated } = await update("source.txt", "changed\n", TAR_MEMBERS.source);
		expect(await readText(format, updated, "hard.txt")).toBe("changed\n");
	});

	it("turns a replaced symlink or hard link into a regular file", async () => {
		const { updated } = await update("run", "plain\n", TAR_MEMBERS.symlink);
		expect((await openArchive({ bytes: updated, format })).getNode("run")?.mode).toBe(0o644);
		expect(await readText(format, updated, "bin/run.sh")).toBe("old script\n");
		await update("dangling", "found\n", TAR_MEMBERS.dangling);
		await update("hard.txt", "own content\n", TAR_MEMBERS.hardLink);
	});

	it("does not apply the replaced member's PAX size to the new content", async () => {
		await update(LONG_PATH, "longer than before\n", TAR_MEMBERS.long);
	});
});

describe("updateArchive on tar", () => {
	it("removes every older duplicate of a replaced member", async () => {
		const tar = Buffer.concat([tarFile("a", "first"), tarFile("b", "other"), tarFile("a", "second"), TAR_END]);
		const updated = await updateArchive("tar", tar, "a", "third");
		expect(updated.byteLength).toBe(tar.length - 1024);
		expect(indexOfBytes(updated, "first")).toBe(-1);
		expect(indexOfBytes(updated, "second")).toBe(-1);
		expect(await readText("tar", updated, "a")).toBe("third");
		expect(await readText("tar", updated, "b")).toBe("other");
	});

	it("is not affected by a global PAX path", async () => {
		const original = await arFixture("tar-pax-global.tar");
		const literal = await readText("tar", original, "literal.txt");
		const updated = await updateArchive(
			"tar",
			await updateArchive("tar", original, "new.txt", "new"),
			"global.txt",
			"replaced",
		);
		expect(await readText("tar", updated, "new.txt")).toBe("new");
		expect(await readText("tar", updated, "global.txt")).toBe("replaced");
		expect(await readText("tar", updated, "literal.txt")).toBe(literal);
	});
});

interface ZipMember {
	name: string;
	text: string;
	mode: number;
	flags?: number;
	comment?: Buffer;
	localExtra?: Buffer;
	centralExtra?: Buffer;
}

const NO_BYTES = Buffer.alloc(0);

/** A stored-only ZIP with `prefix` bytes in front that its offsets do not count. */
function zipFixture(members: readonly ZipMember[], comment: string, prefix = ""): Buffer {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const member of members) {
		const { name, text, mode, flags = 0, comment = NO_BYTES } = member;
		const { localExtra = NO_BYTES, centralExtra = NO_BYTES } = member;
		const data = Buffer.from(text);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(flags, 6);
		local.writeUInt16LE(0x6000, 10);
		local.writeUInt16LE(0x5021, 12);
		local.writeUInt32LE(crc32(data), 14);
		local.writeUInt32LE(data.length, 18);
		local.writeUInt32LE(data.length, 22);
		local.writeUInt16LE(name.length, 26);
		local.writeUInt16LE(localExtra.length, 28);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE((3 << 8) | 20, 4);
		local.copy(central, 6, 4, 30);
		central.writeUInt16LE(centralExtra.length, 30);
		central.writeUInt16LE(comment.length, 32);
		central.writeUInt32LE((mode << 16) >>> 0, 38);
		central.writeUInt32LE(offset, 42);
		locals.push(local, Buffer.from(name), localExtra, data);
		centrals.push(central, Buffer.from(name), centralExtra, comment);
		offset += local.length + name.length + localExtra.length + data.length;
	}
	const directory = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(members.length, 8);
	end.writeUInt16LE(members.length, 10);
	end.writeUInt32LE(directory.length, 12);
	end.writeUInt32LE(offset, 16);
	end.writeUInt16LE(comment.length, 20);
	return Buffer.concat([Buffer.from(prefix), ...locals, directory, end, Buffer.from(comment)]);
}

function extraField(id: number, data: readonly number[]): Buffer<ArrayBuffer> {
	const field = Buffer.alloc(4 + data.length);
	field.writeUInt16LE(id, 0);
	field.writeUInt16LE(data.length, 2);
	field.set(data, 4);
	return field;
}

function uint32(value: number): number[] {
	const bytes = Buffer.alloc(4);
	bytes.writeUInt32LE(value);
	return [...bytes];
}

/** The extra fields and the UTF-8 comment stored for `name`. */
function zipMetadata(bytes: Uint8Array, name: string) {
	const zip = Buffer.from(bytes);
	const directoryStart = zip.readUInt32LE(zip.lastIndexOf("PK\x05\x06") + 16);
	const central = zip.indexOf(name, directoryStart) - 46;
	expect(zip.readUInt16LE(central + 8) & 0x0800).toBe(0x0800);
	const centralExtraStart = central + 46 + name.length;
	const commentStart = centralExtraStart + zip.readUInt16LE(central + 30);
	const local = zip.readUInt32LE(central + 42);
	const localExtraStart = local + 30 + name.length;
	return {
		centralExtra: zip.subarray(centralExtraStart, commentStart),
		comment: zip.toString("utf8", commentStart, commentStart + zip.readUInt16LE(central + 32)),
		localExtra: zip.subarray(localExtraStart, localExtraStart + zip.readUInt16LE(local + 28)),
	};
}

const ZIP_MEMBERS: ZipMember[] = [
	{ name: "run.sh", text: "old secret script\n", mode: 0o100755 },
	{ name: "link", text: "run.sh", mode: 0o120777 },
	{ name: "empty/", text: "", mode: 0o040700 },
	{ name: "notes.txt", text: "notes\n", mode: 0o100600 },
];

describe.each(["", "#!/bin/sh\nexit 0\n"])("updateArchive on zip with prefix %j", prefix => {
	const original = zipFixture(ZIP_MEMBERS, "archive comment", prefix);

	it.each(["new.txt", "run.sh", "link"])("writes %s and keeps the other members", async memberPath => {
		const content = "written content that is longer than any old member\n";
		const updated = await updateArchive("zip", original, memberPath, content);
		expect(await readText("zip", updated, memberPath)).toBe(content);
		expect(await readText("zip", updated, "notes.txt")).toBe("notes\n");
		expect(await metadataExcept("zip", updated, memberPath)).toEqual(
			await metadataExcept("zip", original, memberPath),
		);
		const node = (await openArchive({ bytes: updated, format: "zip" })).getNode(memberPath);
		expect(node?.mode).toBe(memberPath === "run.sh" ? 0o100755 : 0o100644);
		expect(node?.mtimeMs).toBeGreaterThan(Date.now() - 60_000);
		expect(indexOfBytes(updated, prefix)).toBe(0);
		expect(Buffer.from(updated).toString("latin1").endsWith("archive comment")).toBe(true);
	});

	it("does not leave the overwritten content in the file", async () => {
		expect(indexOfBytes(original, "old secret script")).toBeGreaterThan(0);
		const updated = await updateArchive("zip", original, "run.sh", "replaced\n");
		expect(indexOfBytes(updated, "old secret script")).toBe(-1);
	});
});

describe("updateArchive on zip", () => {
	it("removes the data descriptor along with the member it belongs to", async () => {
		const updated = await updateArchive("zip", await arFixture("zip-descriptor.zip"), "descriptor.txt", "x");
		expect(updated.byteLength).toBe((await encodeArchive("zip", [["descriptor.txt", "x"]])).byteLength);
		expect(await readText("zip", updated, "descriptor.txt")).toBe("x");
	});

	it("keeps ZIP64 members readable", async () => {
		const updated = await updateArchive("zip", await arFixture("zip-zip64.zip"), "new.txt", "new");
		expect(await readText("zip", updated, "zip64.txt")).toBe("zip64 payload\n");
		expect(await readText("zip", updated, "new.txt")).toBe("new");
	});

	const OLD_TIME = uint32(1_600_000_000);
	const owner = extraField(0x7875, [1, 4, ...uint32(501), 4, ...uint32(20)]);
	const unrelated = extraField(0xcafe, [1, 2, 3]);
	const tail: ZipMember = { name: "tail.txt", text: "tail\n", mode: 0o100600 };

	it("keeps a replaced member's comment and owner, and renews its time", async () => {
		const original = zipFixture(
			[
				{
					name: "run.sh",
					text: "old",
					mode: 0o100755,
					comment: Buffer.from("kept"),
					localExtra: Buffer.concat([unrelated, extraField(0x5455, [3, ...OLD_TIME, ...OLD_TIME]), owner]),
					centralExtra: Buffer.concat([extraField(0x5455, [3, ...OLD_TIME]), unrelated, owner]),
				},
				tail,
			],
			"",
		);
		const before = Math.floor(Date.now() / 1000);
		const updated = await updateArchive("zip", original, "run.sh", "new content");
		const { localExtra, centralExtra, comment } = zipMetadata(updated, "run.sh");
		const seconds = centralExtra.readUInt32LE(5);
		expect(seconds).toBeGreaterThanOrEqual(before);
		expect(seconds).toBeLessThanOrEqual(Date.now() / 1000);
		const expected = Buffer.concat([extraField(0x5455, [1, ...uint32(seconds)]), owner]);
		expect(centralExtra).toEqual(expected);
		expect(localExtra).toEqual(expected);
		expect(comment).toBe("kept");
		expect(await readText("zip", updated, "run.sh")).toBe("new content");
		expect(await readText("zip", updated, "tail.txt")).toBe("tail\n");
	});

	it("renews the times Finder and Windows store, without changing the input", async () => {
		const id = [0xf5, 0x01, 0x14, 0x00];
		const original = zipFixture(
			[
				{
					name: "run.sh",
					text: "old",
					mode: 0o100755,
					localExtra: extraField(0x5855, [...OLD_TIME, ...OLD_TIME, ...id]),
					centralExtra: extraField(0x000a, [0, 0, 0, 0, 1, 0, 24, 0, ...Buffer.alloc(24, 1)]),
				},
				tail,
			],
			"",
		);
		const input = Buffer.from(original);
		const updated = await updateArchive("zip", original, "run.sh", "new content");
		const { localExtra, centralExtra } = zipMetadata(updated, "run.sh");
		const time = uint32(centralExtra.readUInt32LE(5));
		expect(centralExtra).toEqual(extraField(0x5455, [1, ...time]));
		expect(localExtra).toEqual(extraField(0x5855, [...time, ...time, ...id]));
		expect(original.equals(input)).toBe(true);
	});

	const legacyComment = Buffer.from("caf\xe9", "latin1");
	const unicodeComment = (checksum: number) => extraField(0x6375, [1, ...uint32(checksum), ...Buffer.from("日本語")]);
	it.each<[string, Partial<ZipMember>, string]>([
		["CP-1252", { comment: legacyComment }, "café"],
		["UTF-8", { comment: Buffer.from("日本語"), flags: 0x0800 }, "日本語"],
		["unflagged UTF-8", { comment: Buffer.from("日本語") }, "日本語"],
		["Unicode extra", { comment: legacyComment, centralExtra: unicodeComment(crc32(legacyComment)) }, "日本語"],
		["stale Unicode extra", { comment: legacyComment, centralExtra: unicodeComment(1) }, "café"],
		["too long as UTF-8", { comment: Buffer.alloc(40_000, 0xe9) }, ""],
	])("stores a %s comment as UTF-8", async (_label, metadata, expected) => {
		const original = zipFixture([{ name: "run.sh", text: "old", mode: 0o100755, ...metadata }, tail], "");
		const updated = await updateArchive("zip", original, "run.sh", "new");
		expect(zipMetadata(updated, "run.sh").comment).toBe(expected);
		expect(await readText("zip", updated, "tail.txt")).toBe("tail\n");
	});

	it("copies what parses of a malformed local extra field", async () => {
		const overlong = extraField(0x7855, [1, 2, 3, 4]);
		overlong.writeUInt16LE(500, 2);
		const localExtra = Buffer.concat([owner, overlong]);
		const original = zipFixture([{ name: "run.sh", text: "old", mode: 0o100755, localExtra }, tail], "");
		const updated = await updateArchive("zip", original, "run.sh", "new");
		expect(zipMetadata(updated, "run.sh").localExtra).toEqual(owner);
		expect(await readText("zip", updated, "run.sh")).toBe("new");
	});
});

/** Frames an ASAR header the way Electron does. */
function asarFixture(files: Record<string, unknown>, payload: string): Uint8Array {
	const json = Buffer.from(JSON.stringify({ files }));
	const padded = Math.ceil(json.length / 4) * 4;
	const bytes = Buffer.alloc(16 + padded + payload.length);
	bytes.writeUInt32LE(4, 0);
	bytes.writeUInt32LE(8 + padded, 4);
	bytes.writeUInt32LE(4 + padded, 8);
	bytes.writeUInt32LE(json.length, 12);
	json.copy(bytes, 16);
	bytes.write(payload, 16 + padded);
	return bytes;
}

interface AsarNode {
	size?: number;
	offset?: string;
	unpacked?: boolean;
	executable?: boolean;
	integrity?: { algorithm: string; hash: string; blockSize: number; blocks: string[] };
	files?: Record<string, AsarNode>;
}

/** The root nodes and the payload area of an ASAR. */
function parseAsar(bytes: Uint8Array): { files: Record<string, AsarNode>; payload: string } {
	const asar = Buffer.from(bytes);
	const header: { files: Record<string, AsarNode> } = JSON.parse(
		asar.toString("utf8", 16, 16 + asar.readUInt32LE(12)),
	);
	return { files: header.files, payload: asar.toString("utf8", 8 + asar.readUInt32LE(4)) };
}

function integrityOf(content: string, blocks: readonly string[]) {
	const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
	return { algorithm: "SHA256", hash: sha256(content), blockSize: 4, blocks: blocks.map(sha256) };
}

describe("updateArchive on asar", () => {
	const original = asarFixture(
		{
			tool: { size: 4, offset: "0", executable: true },
			alias: { link: "tool" },
			empty: { files: {} },
			native: { size: 9, unpacked: true, executable: true },
			tail: { size: 4, offset: "4", executable: true },
		},
		"tooltail",
	);

	it.each(["lib/new.js", "tool"])("writes %s and keeps the other header nodes", async memberPath => {
		const updated = await updateArchive("asar", original, memberPath, "longer content");
		expect(await readText("asar", updated, memberPath)).toBe("longer content");
		expect(await readText("asar", updated, "tail")).toBe("tail");
		const others = await metadataExcept("asar", updated, memberPath);
		expect(others).toEqual(expect.arrayContaining(await metadataExcept("asar", original, memberPath)));
		expect(indexOfBytes(updated, '"native":{"size":9,"unpacked":true,"executable":true}')).toBeGreaterThan(0);
		const tool = (await openArchive({ bytes: updated, format: "asar" })).getNode("tool");
		expect(tool?.mode).toBe(0o100755);
	});

	const checked = asarFixture({ app: { size: 3, offset: "0", integrity: integrityOf("old", ["old"]) } }, "old");

	it.each<[string, string[]]>([
		["abcdefghij", ["abcd", "efgh", "ij"]],
		["abcdefgh", ["abcd", "efgh"]],
		["", [""]],
	])("renews the integrity record for content %j", async (content, blocks) => {
		const updated = await updateArchive("asar", checked, "app", content);
		expect(parseAsar(updated).files.app?.integrity).toEqual(integrityOf(content, blocks));
		expect(await readText("asar", updated, "app")).toBe(content);
	});

	it("gives an added member an integrity record only when the archive uses them", async () => {
		const withRecords = parseAsar(await updateArchive("asar", checked, "new", "added"));
		expect(withRecords.files.new?.integrity).toEqual(integrityOf("added", ["adde", "d"]));
		const without = parseAsar(await updateArchive("asar", original, "new", "added"));
		expect(without.files.new).toEqual({ size: 5, offset: "8" });
	});

	it.each([
		["a replaced unpacked member", "native", true],
		["a member added under an unpacked directory", "addons/lib/new.node", false],
	])("hands over the content of %s instead of packing it", async (_label, memberPath, executable) => {
		const { files } = parseAsar(original);
		const archive = asarFixture({ ...files, addons: { files: {}, unpacked: true } }, "tooltail");
		const received: [string, boolean][] = [];
		const updated = parseAsar(
			await updateArchive("asar", archive, memberPath, "outside", {
				onUnpackedMember: (content, isExecutable) => received.push([decoder.decode(content), isExecutable]),
			}),
		);
		expect(received).toEqual([["outside", executable]]);
		expect(updated.payload).toBe("tooltail");
		expect(updated.files.tail).toEqual(files.tail!);
		const node = executable ? updated.files.native : updated.files.addons?.files?.lib?.files?.["new.node"];
		expect(node).toEqual({ size: 7, unpacked: true, ...(executable && { executable }) });

		const refused = updateArchive("asar", archive, memberPath, "outside");
		await expect(refused).rejects.toBeInstanceOf(ArchiveError);
		await expect(refused).rejects.toThrow(/stored outside the archive/);
	});
});

describe.each(FORMATS)("updateArchive guards for %s", format => {
	const create = () =>
		encodeArchive(format, [
			["file.txt", "file"],
			["dir/inner.txt", "inner"],
		]);

	it("adds, then replaces, among existing members", async () => {
		const added = await updateArchive(format, await create(), "dir/new.txt", "one");
		const replaced = await updateArchive(format, added, "file.txt", "two");
		const contents = [...(await readArchiveEntries({ bytes: replaced, format }))].map(([name, bytes]) => [
			name,
			decoder.decode(bytes),
		]);
		expect(contents.sort()).toEqual([
			["dir/inner.txt", "inner"],
			["dir/new.txt", "one"],
			["file.txt", "two"],
		]);
	});

	it.each<[string, RegExp]>([
		["file.txt/child", /not a directory/],
		["dir", /is a directory/],
		["../escape.txt", /unsafe/],
		["/absolute.txt", /unsafe/],
	])("refuses to write %s", async (memberPath, message) => {
		const pending = updateArchive(format, await create(), memberPath, "x");
		await expect(pending).rejects.toBeInstanceOf(ArchiveError);
		await expect(pending).rejects.toThrow(message);
	});

	it("rejects truncated input and archives over the memory limit", async () => {
		const archive = await create();
		const truncated = archive.subarray(0, Math.floor(archive.byteLength / 3));
		await expect(updateArchive(format, truncated, "new.txt", "x")).rejects.toBeInstanceOf(ArchiveError);
		const limits = { maxInMemorySize: 64 };
		await expect(updateArchive(format, archive, "new.txt", "x", { limits })).rejects.toBeInstanceOf(ArchiveError);
	});
});

it("refuses to write through a symlinked directory", async () => {
	const tar = Buffer.concat([
		tarHeader("bin/", { type: "5", mode: 0o755 }),
		tarHeader("alias", { type: "2", link: "bin" }),
		TAR_END,
	]);
	await expect(updateArchive("tar", tar, "alias/new.txt", "x")).rejects.toThrow(/is a symlink/);
});

it.each<WritableArchiveFormat>(["zip", "tar", "asar"])("does not grow a %s on repeated updates", async format => {
	const first = await updateArchive(format, await encodeArchive(format, [["other", "o"]]), "same.txt", "content");
	let current = first;
	for (let index = 0; index < 3; index++) current = await updateArchive(format, current, "same.txt", "content");
	expect(current.byteLength).toBe(first.byteLength);
});
