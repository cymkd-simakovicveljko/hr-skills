import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";

// Shows the skills of the hr-skills MCP server: /hr-skills for the user, a list in the system prompt
// for the model. Uses omp's own connection, so address and login come from mcp.json.
const SERVER = "hr-skills";
const TIMEOUT_MS = 5000;

interface Skill {
	name: string;
	qualifiedName: string;
	selector: string;
	description: string;
	uri: string;
	manual: boolean;
}

interface LoadedSkill {
	uri: string;
	instructions: string;
	resources: { uri: string }[];
}

function withTimeout<T>(work: Promise<T>): Promise<T> {
	const { promise, reject } = Promise.withResolvers<never>();
	const timer = setTimeout(() => reject(new Error(`no answer in ${TIMEOUT_MS / 1000} s`)), TIMEOUT_MS);
	return Promise.race([work, promise]).finally(() => clearTimeout(timer));
}

async function connect() {
	const manager = await MCPManager.load();
	// Worker threads get a proxy without raw requests; the main session has the manager itself.
	if (!(manager instanceof MCPManager)) throw new Error("MCP is off in this session");
	// session_start runs before omp has read mcp.json, so the server can be unknown for a moment.
	const deadline = Date.now() + TIMEOUT_MS - 500;
	while (true) {
		try {
			return await manager.waitForConnection(SERVER);
		} catch (error) {
			if (Date.now() > deadline) throw error;
			await Bun.sleep(100);
		}
	}
}

async function fetchSkills(): Promise<Skill[]> {
	const { transport } = await connect();
	// skills/list, not the list_skills tool: only it returns disable-model-invocation.
	const { skills } = await transport.request<{ skills: { uri: string; frontmatter: Record<string, unknown> }[] }>(
		"skills/list",
		{},
	);
	const byName = Map.groupBy(skills, s => s.frontmatter.name);
	return skills
		.map(({ uri, frontmatter }) => {
			const name = String(frontmatter.name);
			// skill://<catalog>/<revision>/<path>/SKILL.md — keep the path escaped for command input.
			const [, , catalog, , ...path] = uri.split("/");
			const qualifiedName = `${catalog}/${path.slice(0, -1).join("/")}`;
			return {
				name,
				qualifiedName,
				selector: byName.get(frontmatter.name)!.length > 1 ? qualifiedName : name,
				description: String(frontmatter.description),
				uri,
				manual: frontmatter["disable-model-invocation"] === true,
			};
		})
		.sort((a, b) => a.name.localeCompare(b.name));
}

async function loadSkill(uri: string): Promise<LoadedSkill> {
	const { transport } = await connect();
	const result = await transport.request<{ isError?: boolean; structuredContent: LoadedSkill }>("tools/call", {
		name: "load_skill",
		arguments: { uri },
	});
	if (result.isError) throw new Error("the server refused the skill");
	return result.structuredContent;
}

function promptBlock(skills: Skill[]): string {
	// The long revision prefix is the same for a whole catalog, so write it once.
	const groups = Map.groupBy(
		skills.filter(s => !s.manual),
		s => s.uri.split("/", 4).join("/"),
	);
	const lists = [...groups].map(([prefix, group]) =>
		[
			`URI: ${prefix}/<path>/SKILL.md`,
			...group.map(s => `- ${s.uri.slice(prefix.length + 1).replace(/\/SKILL\.md$/, "")}: ${s.description}`),
		].join("\n"),
	);
	return [
		"<hr-skills>",
		"Company skills on the hr-skills MCP server. When one matches the task, load it with the server's load_skill tool before you start. Your local skills win when both fit.",
		...lists,
		"</hr-skills>",
	].join("\n");
}

function skillMessage(skill: Skill, loaded: LoadedSkill, task: string): string {
	const parts = [
		`[IMPORTANT: User invoked the "${skill.name}" skill from hr-skills; follow its instructions. Full skill below.]`,
		loaded.instructions,
	];
	if (loaded.resources.length > 0) {
		parts.push(
			`Supporting files. Read one with the hr-skills read_skill_resource tool only when needed:\n${loaded.resources.map(r => `- ${r.uri}`).join("\n")}`,
		);
	}
	if (task) parts.push(`User: ${task}`);
	return parts.join("\n\n");
}

export default function (pi: ExtensionAPI) {
	let listing: Promise<Skill[] | undefined> = Promise.resolve(undefined);
	let known: Skill[] = [];

	function refresh(ctx: ExtensionContext) {
		listing = withTimeout(fetchSkills()).then(
			skills => (known = skills),
			error => {
				ctx.ui.notify(`hr-skills: list not available (${error.message})`, "warning");
				return undefined;
			},
		);
		return listing;
	}

	function start(_event: unknown, ctx: ExtensionContext) {
		if (ctx.agent.kind === "main") void refresh(ctx);
	}
	pi.on("session_start", start);
	pi.on("session_switch", start);

	pi.on("before_agent_start", async event => {
		const skills = await listing;
		if (skills?.length) return { systemPrompt: [...event.systemPrompt, promptBlock(skills)] };
	});

	pi.registerCommand("hr-skills", {
		description: "List the company skills, or run one: /hr-skills <name> [task]",
		getArgumentCompletions: prefix =>
			known
				.filter(s => s.name.startsWith(prefix) || s.selector.startsWith(prefix))
				.map(s => ({ value: `${s.selector} `, label: s.selector, description: s.description })),
		handler: async (args, ctx) => {
			const skills = (await listing) ?? (await refresh(ctx));
			if (!skills) return;

			const [, name = "", rest = ""] = args.trim().match(/^(\S+)\s*([\s\S]*)$/) ?? [];
			const matches = skills.filter(s => s.name === name || s.qualifiedName === name);
			// Only an unknown name is part of the task.
			const task = matches.length ? rest : args.trim();
			let skill = matches.length === 1 ? matches[0] : undefined;
			if (!skill) {
				const choices = matches.length ? matches : skills;
				const title = matches.length
					? `Choose "${name}"`
					: `${name ? `No skill "${name}". ` : ""}HR skills (${skills.length})`;
				// OMP returns the row text. Keep the whole selector unique even on narrow terminals.
				const nameWidth = Math.max(...choices.map(s => s.selector.length)) + 2;
				const rowWidth = Math.max(nameWidth, (process.stdout.columns ?? 100) - 12);
				const rows = choices.map(s => (s.selector.padEnd(nameWidth) + s.description).slice(0, rowWidth).trimEnd());
				const picked = await ctx.ui.select(title, rows);
				skill = picked === undefined ? undefined : choices[rows.indexOf(picked)];
				if (!skill) return;
			}

			try {
				const loaded = await withTimeout(loadSkill(skill.uri));
				pi.sendMessage(
					{
						customType: "skill-prompt", // omp's own type: drawn as a skill card, not as the full text
						content: skillMessage(skill, loaded, task),
						display: true,
						details: {
							name: skill.name,
							path: loaded.uri,
							args: task || undefined,
							prompt: `/hr-skills ${skill.selector}${task ? ` ${task}` : ""}`,
						},
						attribution: "user",
					},
					{ triggerTurn: true },
				);
			} catch (error) {
				ctx.ui.notify(`hr-skills: ${skill.name} not loaded (${(error as Error).message})`, "error");
			}
		},
	});
}
