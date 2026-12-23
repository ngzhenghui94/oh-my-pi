import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "../src/config/settings";
import type { ToolSession } from "../src/tools";
import { WriteTool } from "../src/tools/write";
import * as piUtils from "@oh-my-pi/pi-utils";
import { encodeArchive, openArchive, readArchiveEntries, writeArchive } from "@oh-my-pi/pi-utils/ar";

const workerScript = path.join(import.meta.dir, "fixtures", "archive-write-worker.ts");
const padding = "x".repeat(8 * 1024 * 1024);
let tmp: piUtils.TempDir;
let root: string;

beforeEach(() => {
	tmp = piUtils.TempDir.createSync("omp-archive-write-race-");
	root = tmp.path();
});
afterEach(async () => {
	vi.restoreAllMocks();
	await tmp.remove();
});

async function assertBothMembers(archive: string): Promise<void> {
	const entries = await readArchiveEntries({ path: archive, format: "tar" });
	for (const name of ["a", "b"]) {
		expect(await new Response(entries.get(`${name}.txt`)).text()).toBe(`new ${name}`);
	}
}

function createSession(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => cwd,
		allocateOutputArtifact: async () => ({ id: "1", path: path.join(cwd, "output.log") }),
	};
}

async function runIndependentWriters(...archives: [string, string]): Promise<void> {
	const workers = archives.map((archive, i) =>
		Bun.spawn([process.execPath, workerScript, archive, "ab"[i]], { stdin: "pipe", stdout: "pipe", stderr: "pipe" }),
	);
	try {
		const decoder = new TextDecoder();
		const readers = workers.map(worker => worker.stdout.getReader());
		for (const reader of readers) expect(decoder.decode((await reader.read()).value)).toBe("ready\n");
		for (const worker of workers) {
			worker.stdin.write("go\n");
			worker.stdin.end();
		}
		for (const [index, worker] of workers.entries()) {
			let stdout = "";
			for (let next = await readers[index].read(); !next.done; next = await readers[index].read()) {
				stdout += decoder.decode(next.value);
			}
			const [exit, error] = await Promise.all([worker.exited, new Response(worker.stderr).text()]);
			expect({ exit, stdout, error }).toEqual({ exit: 0, stdout: "success\n", error: "" });
		}
	} finally {
		for (const worker of workers) worker.kill();
	}
}

const archivePath = () => path.join(root, "bundle.tar");
const seed = (archive: string) =>
	writeArchive(archive, "tar", [
		["a.txt", "old a"],
		["b.txt", "old b"],
		["padding", padding],
	]);

describe("archive member write to an existing archive", () => {
	it("keeps the archive's permissions and its other members' modes", async () => {
		const archive = path.join(root, "private.zip");
		const bytes = Buffer.from(await encodeArchive("zip", [["run.sh", "script"]]));
		// Unix mode in the central record's external attributes.
		bytes.writeUInt32LE((0o100755 << 16) >>> 0, bytes.indexOf("PK\x01\x02") + 38);
		await fs.writeFile(archive, bytes);
		await fs.chmod(archive, 0o600);

		await new WriteTool(createSession(root)).execute("add", { path: `${archive}:new.txt`, content: "new" });

		const reader = await openArchive(archive);
		expect(reader.getNode("run.sh")?.mode).toBe(0o100755);
		expect(await new Response((await reader.readFile("new.txt")).bytes).text()).toBe("new");
		if (process.platform !== "win32") expect((await fs.stat(archive)).mode & 0o777).toBe(0o600);
		expect((await fs.readdir(root)).filter(name => name.includes(".tmp-"))).toEqual([]);
	});
});

describe("write to an asar member stored under .unpacked", () => {
	const OLD_CONTENT = "old tool\n";

	/** An asar whose only member, `bin/tool`, lives outside it. */
	async function seedUnpackedAsar(): Promise<{ archive: string; bytes: Buffer; toolPath: string }> {
		const json = Buffer.from(
			JSON.stringify({ files: { bin: { files: { tool: { size: OLD_CONTENT.length, unpacked: true } } } } }),
		);
		const padded = Math.ceil(json.length / 4) * 4;
		const bytes = Buffer.alloc(16 + padded);
		bytes.writeUInt32LE(4, 0);
		bytes.writeUInt32LE(8 + padded, 4);
		bytes.writeUInt32LE(4 + padded, 8);
		bytes.writeUInt32LE(json.length, 12);
		json.copy(bytes, 16);
		const archive = path.join(root, "app.asar");
		await fs.writeFile(archive, bytes);
		return { archive, bytes, toolPath: path.join(`${archive}.unpacked`, "bin", "tool") };
	}

	/** Everything beside the archive except the lock file some platforms leave. */
	const rootFiles = async () => (await fs.readdir(root)).filter(name => !name.endsWith(".lock")).sort();

	const writeTool = (archive: string) =>
		new WriteTool(createSession(root)).execute("write", {
			path: `${archive}:bin/tool`,
			content: "new tool content\n",
		});

	it("updates the file and the archive header, keeping the file's mode", async () => {
		const { archive, toolPath } = await seedUnpackedAsar();
		await fs.mkdir(path.dirname(toolPath), { recursive: true });
		await fs.writeFile(toolPath, OLD_CONTENT);
		await fs.chmod(toolPath, 0o750);

		await writeTool(archive);

		expect(await Bun.file(toolPath).text()).toBe("new tool content\n");
		if (process.platform !== "win32") expect((await fs.stat(toolPath)).mode & 0o777).toBe(0o750);
		const member = await (await openArchive(archive)).readFile("bin/tool");
		expect(await new Response(member.bytes).text()).toBe("new tool content\n");
		expect(await fs.readdir(path.dirname(toolPath))).toEqual(["tool"]);
		expect(await rootFiles()).toEqual(["app.asar", "app.asar.unpacked"]);
	});

	it.skipIf(process.platform === "win32").each(["", "bin", "bin/tool"])(
		"refuses to write when .unpacked/%s is a symlink",
		async linked => {
			const { archive, bytes } = await seedUnpackedAsar();
			const outside = path.join(root, "outside");
			await fs.mkdir(path.join(outside, "bin"), { recursive: true });
			await fs.writeFile(path.join(outside, "bin", "tool"), OLD_CONTENT);
			const link = path.join(`${archive}.unpacked`, linked);
			await fs.mkdir(path.dirname(link), { recursive: true });
			await fs.symlink(path.join(outside, linked), link);

			await expect(writeTool(archive)).rejects.toThrow(/is a symlink/);

			expect((await fs.readdir(outside, { recursive: true })).sort()).toEqual(["bin", "bin/tool"]);
			expect(await Bun.file(path.join(outside, "bin", "tool")).text()).toBe(OLD_CONTENT);
			expect(bytes.equals(await fs.readFile(archive))).toBe(true);
			expect(await rootFiles()).toEqual(["app.asar", "app.asar.unpacked", "outside"]);
		},
	);

	it.each([true, false])("undoes the file when the archive cannot be published (file existed: %p)", async existed => {
		const { archive, bytes, toolPath } = await seedUnpackedAsar();
		await fs.mkdir(path.dirname(toolPath), { recursive: true });
		if (existed) await fs.writeFile(toolPath, OLD_CONTENT);
		const realArchive = await fs.realpath(archive);
		const rename = fs.rename;
		let contentAtFailure: string | undefined;
		vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
			// Programs run the file from here, so the old one stays until the new one takes its place.
			if (path.basename(String(to)) === "tool")
				expect(await Bun.file(toolPath).exists()).toBe(existed || !!contentAtFailure);
			if (to === realArchive) {
				contentAtFailure = await Bun.file(toolPath).text();
				throw new Error("archive is locked");
			}
			await rename(from, to);
		});

		await expect(writeTool(archive)).rejects.toThrow("archive is locked");

		expect(contentAtFailure).toBe("new tool content\n");
		expect(await fs.readdir(path.dirname(toolPath))).toEqual(existed ? ["tool"] : []);
		if (existed) expect(await Bun.file(toolPath).text()).toBe(OLD_CONTENT);
		expect(bytes.equals(await fs.readFile(archive))).toBe(true);
		expect(await rootFiles()).toEqual(["app.asar", "app.asar.unpacked"]);
	});
});

describe("concurrent archive member writes", () => {
	it.each<[string, () => Promise<[string, string]>]>([
		[
			"an existing archive",
			async () => {
				await seed(archivePath());
				return [archivePath(), archivePath()];
			},
		],
		["a missing archive", async () => [path.join(root, "new", "bundle.tar"), path.join(root, "new", "bundle.tar")]],
		[
			"an archive reached through a directory symlink",
			async () => {
				await seed(archivePath());
				if (process.platform === "win32") return [archivePath(), archivePath()];
				await fs.symlink(root, path.join(root, "alias"), "dir");
				return [archivePath(), path.join(root, "alias", "bundle.tar")];
			},
		],
	])("preserves both updates from independent processes on %s", async (_label, prepare) => {
		const [archive, alias] = await prepare();
		await runIndependentWriters(archive, alias);
		await assertBothMembers(archive);
	});

	it("serializes distinct WriteTool instances in one process", async () => {
		const archive = archivePath();
		await seed(archive);
		const session = createSession(root);
		await Promise.all(
			["a", "b"].map(name =>
				new WriteTool(session).execute(name, { path: `${archive}:${name}.txt`, content: `new ${name}` }),
			),
		);
		await assertBothMembers(archive);
	});

	it("does not publish a canceled write after a contended lock is released", async () => {
		const archive = path.join(root, "bundle.tar");
		await writeArchive(archive, "tar", [["a.txt", "original"]]);
		const lock = await piUtils.acquireFileLock(archive);
		const entered = Promise.withResolvers<void>();
		const finished = Promise.withResolvers<void>();
		const withFileLock = piUtils.withFileLock;
		vi.spyOn(piUtils, "withFileLock").mockImplementation(async (filePath, fn, options) => {
			entered.resolve();
			try {
				return await withFileLock(filePath, fn, options);
			} finally {
				finished.resolve();
			}
		});
		try {
			const controller = new AbortController();
			const pending = new WriteTool(createSession(root)).execute(
				"canceled",
				{ path: `${archive}:a.txt`, content: "canceled" },
				controller.signal,
			);
			await entered.promise;
			controller.abort();
			await expect(pending).rejects.toThrow();
		} finally {
			lock.release();
		}
		// The real lock attempt must settle before checking disk: untilAborted
		// rejects its caller before an uncanceled waiter would stop running.
		await finished.promise;
		const entries = await readArchiveEntries({ path: archive, format: "tar" });
		expect(await new Response(entries.get("a.txt")).text()).toBe("original");
	});
});
