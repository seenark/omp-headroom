import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

type MockContext = {
	hasUI: boolean;
	ui: {
		theme: { symbol(key: string): string };
		notify(...args: unknown[]): void;
		confirm(title: string, message: string): Promise<boolean>;
		setWidget(
			key: string,
			content: RegisteredWidget["content"] | undefined,
			options?: { placement?: string },
		): void;
	};
	getContextUsage(): undefined;
	model: undefined;
};

type ExtensionHandler = (event: unknown, context: MockContext) => unknown | Promise<unknown>;
type CommandCompletion = { value: string; label: string };
type CommandRegistration = {
	handler(args: string, context: MockContext): unknown | Promise<unknown>;
	getArgumentCompletions?(argumentPrefix: string): CommandCompletion[] | null;
};

interface RegisteredWidget {
	key: string;
	content: (tui: unknown, theme: unknown) => { render(width: number): readonly string[] };
	placement: string | undefined;
}


describe("OMP Headroom extension", () => {
	it("registers replacement commands and renders a right-aligned widget", async () => {
		const previousEnabled = process.env.PI_HEADROOM_ENABLED;
		process.env.PI_HEADROOM_ENABLED = "0";
		try {
			// Dynamic import is intentional: the runtime reads configuration at module initialization.
			const { default: headroomExtension } = await import(`./index.ts?smoke=${Date.now()}`);
			const handlers = new Map<string, ExtensionHandler>();
			const commands = new Map<string, CommandRegistration>();
			let widget: RegisteredWidget | undefined;
			const cleared: string[] = [];
			const extensionApi = {
				on(event: string, handler: ExtensionHandler) {
					handlers.set(event, handler);
				},
				registerCommand(name: string, config: CommandRegistration) {
					commands.set(name, config);
				},
			};
			headroomExtension(extensionApi as unknown as ExtensionAPI);

			expect([...commands.keys()]).toEqual(["headroom", "headroom-health"]);
			expect(handlers.has("context")).toBe(true);
			expect(handlers.has("session_start")).toBe(true);
			expect(handlers.has("session_shutdown")).toBe(true);

			const context: MockContext = {
				hasUI: true,
				ui: {
					theme: { symbol: (key: string) => (key === "status.disabled" ? "D" : "?") },
					notify() {},
					confirm: async () => false,
					setWidget(key, content, options) {
						if (content) widget = { key, content, placement: options?.placement };
						else cleared.push(key);
					},
				},
				getContextUsage() {
					return undefined;
				},
				model: undefined,
			};
			await commands.get("headroom")?.handler("off", context);

			await handlers.get("session_start")?.({}, context);
			expect(widget?.key).toBe("headroom");
			expect(widget?.placement).toBe("belowEditor");
			const component = widget?.content({}, context.ui.theme);
			const rendered = component?.render(40)[0] ?? "";
			expect(rendered).toHaveLength(40);
			expect(rendered.endsWith("D Headroom off")).toBe(true);

			await handlers.get("session_shutdown")?.({}, context);
			expect(cleared).toEqual(["headroom"]);
		} finally {
			if (previousEnabled === undefined) delete process.env.PI_HEADROOM_ENABLED;
			else process.env.PI_HEADROOM_ENABLED = previousEnabled;
		}
	});
	it("completes and runs init without overwriting declined files", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-headroom-index-init-"));
		const previousEnabled = process.env.PI_HEADROOM_ENABLED;
		process.env.PI_HEADROOM_ENABLED = "0";
		try {
			const initPaths = {
				config: path.join(root, "config", "settings.json"),
				display: path.join(root, "display", "display-config.json"),
				glyphs: path.join(root, "glyphs"),
			};
			const { default: headroomExtension } = await import(`./index.ts?init=${Date.now()}`);
			const commands = new Map<string, CommandRegistration>();
			const extensionApi = {
				on() {},
				registerCommand(name: string, config: CommandRegistration) {
					commands.set(name, config);
				},
			};
			headroomExtension(extensionApi as unknown as ExtensionAPI, { initPaths });
			const command = commands.get("headroom");
			expect(command).toBeDefined();

			const notifications: Array<{ message: string; type: string | undefined }> = [];
			const confirmations: Array<{ title: string; message: string }> = [];
			let overwrite = false;
			const context: MockContext = {
				hasUI: false,
				ui: {
					theme: { symbol: (key: string) => (key === "status.success" ? "S" : "") },
					notify(message: string, type?: string) {
						notifications.push({ message, type });
					},
					async confirm(title: string, message: string) {
						confirmations.push({ title, message });
						return overwrite;
					},
					setWidget() {},
				},
				getContextUsage() {
					return undefined;
				},
				model: undefined,
			};

			expect(command?.getArgumentCompletions?.("in")?.map((item) => item.value)).toEqual(["init"]);
			expect(command?.getArgumentCompletions?.("init ")?.map((item) => item.value)).toEqual([
				"config",
				"display",
				"glyphs",
				"all",
			]);
			await command?.handler("init invalid", context);
			expect(notifications[0]).toEqual({
				message: "Usage: /headroom [on|off|status|health|stats|init [config|display|glyphs|all]]",
				type: "warning",
			});

			await command?.handler("init", context);
			const files = [
				initPaths.config,
				initPaths.display,
				...["off", "remote-blocked", "starting", "offline", "idle", "online", "compressed"].map((state) =>
					path.join(initPaths.glyphs, `${state}.txt`),
				),
			];
			expect(files.every((file) => fs.existsSync(file))).toBe(true);
			const before = files.map((file) => fs.readFileSync(file, "utf8"));

			await command?.handler("init", context);
			expect(confirmations).toHaveLength(9);
			expect(confirmations[0]).toEqual({
				title: "Overwrite Headroom file?",
				message: `${files[0]} already exists. Overwrite it?`,
			});
			expect(files.map((file) => fs.readFileSync(file, "utf8"))).toEqual(before);
			expect(notifications.some(({ message, type }) => type === "info" && message.includes("Created (9)"))).toBe(true);
			expect(notifications.some(({ message, type }) => type === "warning" && message.includes("Skipped (9)"))).toBe(true);
		} finally {
			if (previousEnabled === undefined) delete process.env.PI_HEADROOM_ENABLED;
			else process.env.PI_HEADROOM_ENABLED = previousEnabled;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
