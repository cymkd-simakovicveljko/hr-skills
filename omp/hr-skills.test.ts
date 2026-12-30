import { expect, mock, test } from "bun:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

type Command = Parameters<ExtensionAPI["registerCommand"]>[1];

const skills = ["engineering/review", "finance/review", "engineering/blast-radius"].map(path => ({
	uri: `skill://${path.replace("/", `/${"a".repeat(64)}/`)}/SKILL.md`,
	frontmatter: { name: path.split("/")[1], description: "Review work" },
}));

// The extension normally gets this module from OMP's executable.
mock.module("@oh-my-pi/pi-coding-agent/mcp/manager", () => ({
	MCPManager: class {
		static load() {
			return new this();
		}
		waitForConnection() {
			return { transport: this };
		}
		request(method: string, params: { arguments: { uri: string } }) {
			if (method === "skills/list") return { skills };
			return { structuredContent: { uri: params.arguments.uri, instructions: "Review work", resources: [] } };
		}
	},
}));
// Load only after registering the OMP module that Bun cannot resolve on its own.
const { default: register } = await import("./hr-skills");

test("rewind keeps the remote command, selected catalog and task", async () => {
	let command!: Command;
	const messages: { prompt: string; path: string }[] = [];
	register({
		on() {},
		registerCommand(_name: string, value: Command) {
			command = value;
		},
		sendMessage({ details }: { details: (typeof messages)[number] }) {
			messages.push(details);
		},
	} as unknown as ExtensionAPI);
	const select = mock((_title: string, rows: string[]) => rows.find(row => row.includes("finance/review")));
	const ctx = { ui: { select } } as unknown as Parameters<Command["handler"]>[1];
	await command.handler("blast-radius check login", ctx);
	expect(messages[0]?.prompt).toBe("/hr-skills blast-radius check login");
	await command.handler("review check login", ctx);
	expect(messages[1]).toMatchObject({ path: skills[1]!.uri, prompt: "/hr-skills finance/review check login" });
	await command.handler(messages[1]!.prompt.slice("/hr-skills ".length), ctx);
	expect(messages[2]).toEqual(messages[1]);
	expect(select).toHaveBeenCalledTimes(1);

	select.mockReturnValueOnce(undefined);
	await command.handler("review cancel", ctx);
	expect(messages).toHaveLength(3);
	await command.handler("", ctx);
	expect(messages[3]).toMatchObject({ path: skills[1]!.uri, prompt: "/hr-skills finance/review" });
	await command.handler("unknown task", ctx);
	expect(messages[4]?.prompt).toBe("/hr-skills finance/review unknown task");
});
