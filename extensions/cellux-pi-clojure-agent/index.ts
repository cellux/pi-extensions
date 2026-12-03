import { Type } from "typebox";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { discoverClojureProject, type ClojureProject } from "./discovery.js";
import { discoverNreplEndpoint, evalClojureForm, type NreplEndpoint, type NreplMessage } from "./nrepl.js";
import { getDevProcess, getDevProcessLogs, resetDevProcess, startDevProcess, stopDevProcess, type DevProcess } from "./process.js";
import { registerClojureTools } from "./tools.js";
import { registerClojureReaderValidator } from "./validation.js";

const evalParameters = Type.Object({
	code: Type.String({ description: "The arbitrary Clojure form to evaluate, passed unchanged to nREPL." }),
	ns: Type.Optional(Type.String({ description: "Optional namespace in which to evaluate the form." })),},{
});

const startParameters = Type.Object({});

type EvalDetails = {
	ok: boolean;
	project?: string;
	reason?: string;
	error?: string;
	endpoint?: NreplEndpoint;
	code?: string;
	ns?: string;
	value?: string;
	values?: string[];
	out?: string;
	err?: string;
	exception?: string;
	rootException?: string;
	status?: string[];
	messages?: NreplMessage[];
};

type StartDetails = {
	ok: boolean;
	project?: string;
	error?: string;
	alreadyRunning?: boolean;
	pid?: number;
	cwd?: string;
	command?: string[];
	stdoutLog?: string;
	stderrLog?: string;
	nrepl?: NreplEndpoint;
};

type ProcessStatusEntry = {
	liveId?: string;
	header: string;
	summary: string;
	stdout?: string;
	stderr?: string;
	result?: "starting" | "ready" | "error";
	nreplPort?: number;
	error?: string;
};

const PROCESS_STATUS_ENTRY = "cellux-pi-clojure-agent/process-status";
const PROCESS_START_ENTRY = "cellux-pi-clojure-agent/process-start";
const PROCESS_REFRESH_WIDGET = "cellux-pi-clojure-agent/process-refresh";

function formatCommand(command: string[]): string {
	return command
		.map((part) => (/^[A-Za-z0-9_./:=+-]+$/.test(part) ? part : JSON.stringify(part)))
		.join(" ");
}

function projectSummary(project: ClojureProject): string {
	return [
		`Project: ${project.root}`,
		`deps.edn: ${project.depsFile}`,
		`Aliases: ${project.aliases.map((alias) => `:${alias}`).join(", ")}`,
		`:dev main opts: configured in deps.edn`,
	].join("\n");
}

async function start(pi: ExtensionAPI, project: ClojureProject) {
	return startDevProcess(pi, {
		cwd: project.root,
		useLinuxAlias: process.platform === "linux" && project.aliases.includes("linux"),
	});
}

async function endpointForProject(pi: ExtensionAPI, project: ClojureProject) {
	const managed = await getDevProcess(pi);
	if (managed?.cwd === project.root && managed.nrepl) return managed.nrepl;
	return discoverNreplEndpoint(project.root);
}

function lastLines(text: string, limit = 5): string[] {
	const lines = text.replace(/\r/g, "").trimEnd().split("\n");
	return lines.length > limit ? lines.slice(-limit) : lines;
}

export default function celluxPiClojureAgent(pi: ExtensionAPI) {
	const liveProcessEntries = new Map<string, ProcessStatusEntry>();
	const liveProcessEntryRefreshers = new Map<string, () => void>();
	let nextLiveProcessEntryId = 0;

	function renderProcessEntry(entry: ProcessStatusEntry, theme: Parameters<NonNullable<Parameters<ExtensionAPI["registerEntryRenderer"]>[1]>>[2]): Box {
		const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		const renderText = (): string => {
			const current = entry.liveId ? liveProcessEntries.get(entry.liveId) ?? entry : entry;
			const titleColor = current.result === "error" ? "error" : "accent";
			return [
				theme.fg(titleColor, theme.bold(current.header)),
				current.summary,
				current.stdout ? `${theme.fg("muted", theme.bold("stdout"))}\n${lastLines(current.stdout).join("\n")}` : "",
				current.stderr ? `${theme.fg("warning", theme.bold("stderr"))}\n${lastLines(current.stderr).join("\n")}` : "",
				current.result === "ready" && current.nreplPort ? theme.fg("success", `nREPL available on port ${current.nreplPort}.`) : "",
				current.result === "error" ? theme.fg("error", current.error ?? "The Clojure dev process failed to start.") : "",
			].filter(Boolean).join("\n\n");
		};
		const text = new Text(renderText(), 0, 0);
		box.addChild(text);
		if (entry.liveId) {
			liveProcessEntryRefreshers.set(entry.liveId, () => {
				text.setText(renderText());
				box.invalidate();
			});
		}
		return box;
	}

	pi.registerEntryRenderer<ProcessStatusEntry>(PROCESS_STATUS_ENTRY, (entry, _options, theme) => {
		return entry.data ? renderProcessEntry(entry.data, theme) : undefined;
	});
	pi.registerEntryRenderer<ProcessStatusEntry>(PROCESS_START_ENTRY, (entry, _options, theme) => {
		return entry.data ? renderProcessEntry(entry.data, theme) : undefined;
	});

	async function startWithOutput(project: ClojureProject, header: string, ui?: ExtensionUIContext, isTui = false) {
		const entryData: ProcessStatusEntry = {
			liveId: String(++nextLiveProcessEntryId),
			header,
			summary: "Waiting for the Clojure process and nREPL to become ready...",
			result: "starting",
		};
		liveProcessEntries.set(entryData.liveId!, entryData);
		pi.appendEntry<ProcessStatusEntry>(PROCESS_START_ENTRY, entryData);

		const refreshEntry = (): void => {
			if (!ui || !isTui) return;
			// Appended entries have no public update method. An empty, immediately
			// cleared widget requests a TUI render without displaying a widget.
			ui.setWidget(PROCESS_REFRESH_WIDGET, []);
			ui.setWidget(PROCESS_REFRESH_WIDGET, undefined);
		};
		const updateEntry = (update: Partial<ProcessStatusEntry>): void => {
			Object.assign(entryData, update);
			liveProcessEntryRefreshers.get(entryData.liveId!)?.();
			refreshEntry();
		};

		let collecting = true;
		let animationStep = 0;
		const animatedHeader = header.replace(/\.+$/, "");
		const collector = (async () => {
			while (collecting) {
				const processInfo = await getDevProcess(pi);
				const update: Partial<ProcessStatusEntry> = {
					header: `${animatedHeader}${".".repeat((animationStep++ % 3) + 1)}`,
				};
				if (processInfo) {
					const logs = await getDevProcessLogs(pi, processInfo);
					update.stdout = logs.stdout;
					update.stderr = logs.stderr;
				}
				updateEntry(update);
				await new Promise((resolve) => setTimeout(resolve, 250));
			}
		})();

		try {
			const result = await start(pi, project);
			collecting = false;
			await collector;
			const logs = result.logs ?? (result.process ? await getDevProcessLogs(pi, result.process) : { stdout: "", stderr: "" });
			if (result.error) {
				updateEntry({
					summary: "The Clojure dev process did not become ready.",
					stdout: logs.stdout,
					stderr: logs.stderr,
					result: "error",
					error: result.error.split("\n", 1)[0],
				});
			} else if (result.process) {
				updateEntry({
					summary: "Clojure dev process startup complete.",
					stdout: logs.stdout,
					stderr: logs.stderr,
					result: "ready",
					nreplPort: result.process.nrepl?.port,
				});
			}
			return result;
		} catch (error) {
			collecting = false;
			await collector;
			const message = error instanceof Error ? error.message : String(error);
			updateEntry({
				summary: "The Clojure dev process did not become ready.",
				result: "error",
				error: message,
			});
			throw error;
		}
	}

	async function stopWithOutput(): Promise<{ stopped: boolean; pid?: number }> {
		return stopDevProcess(pi);
	}

	async function getDevStatus(): Promise<
		| { running: false; text: string; summary: string }
		| { running: true; text: string; summary: string; processInfo: DevProcess; logs: { stdout: string; stderr: string } }
	> {
		const processInfo = await getDevProcess(pi);
		if (!processInfo) {
			return {
				running: false,
				text: "No Clojure dev process started by this Pi session is running.",
				summary: "No Clojure dev process started by this Pi session is running.",
			};
		}

		const logs = await getDevProcessLogs(pi, processInfo);
		const summary = [
			`Clojure dev process is running (PID ${processInfo.pid}).`,
			`Command: ${formatCommand(processInfo.command)}`,
			`Working directory: ${processInfo.cwd}`,
			`nREPL: 127.0.0.1:${processInfo.nrepl?.port ?? "unknown"}`,
			"Startup and middleware: configured by the :dev alias in deps.edn",
		].join("\n");
		return {
			running: true,
			text: [summary, logs.stderr ? `Recent stderr:\n${logs.stderr}` : ""].filter(Boolean).join("\n\n"),
			summary,
			processInfo,
			logs,
		};
	}

	registerClojureTools(pi);
	registerClojureReaderValidator(pi);

	pi.on("session_shutdown", async () => {
		// The sandbox owns the process and destroys it with the container.
		resetDevProcess();
	});
	pi.registerTool<typeof evalParameters, EvalDetails>({
		name: "clojure_eval",
		label: "Evaluate Clojure Form",
		description:
			"Evaluate an arbitrary Clojure form through the project's nREPL. Discover the nearest deps.edn and .nrepl-port automatically; a live development nREPL must be running first. Return values, stdout, stderr, and exception details.",
		promptSnippet: "Evaluate a Clojure form through the project's nREPL",
		promptGuidelines: [
			"Use clojure_eval for arbitrary Clojure forms instead of invoking a shell Clojure process.",
			"Pass the user's Clojure form unchanged in the code parameter; use ns when evaluation must happen in a specific namespace.",
		],
		parameters: evalParameters,
		renderCall(args, theme) {
			const namespace = args.ns ? ` ns=${args.ns}` : "";
			return new Text(
				theme.fg("toolTitle", theme.bold(`clojure_eval${namespace}`)) +
				`\n${theme.fg("accent", args.code)}`,
				0,
				0,
			);
		},
		async execute(_toolCallId, params, signal) {
			try {
				const project = discoverClojureProject(process.cwd());
				const endpoint = await endpointForProject(pi, project);
				if (!endpoint) {
					return {
						content: [{ type: "text", text: `No live nREPL was found for ${project.root}. Start the development process first.` }],
						details: { ok: false, project: project.root, reason: "nrepl-not-found" },
					};
				}

				const result = await evalClojureForm({
					endpoint,
					code: params.code,
					ns: params.ns,
					signal,
				});
				const output = [
					`nREPL: 127.0.0.1:${endpoint.port}`,
					result.values.length > 0 ? `Value:\n${result.values.join("\\n")}` : "",
					result.out ? `stdout:\n${result.out}` : "",
					result.err ? `stderr:\n${result.err}` : "",
					result.exception ? `Exception:\n${result.exception}` : "",
					result.rootException && result.rootException !== result.exception ? `Root exception:\n${result.rootException}` : "",
					result.values.length === 0 && !result.out && !result.err && !result.exception ? "Evaluation completed without a returned value." : "",
				].filter(Boolean).join("\\n\\n");
				return {
					content: [{ type: "text", text: output }],
					details: { ok: true, project: project.root, endpoint, code: params.code, ns: params.ns, ...result },
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					content: [{ type: "text", text: `Clojure evaluation failed: ${message}` }],
					details: { ok: false, error: message },
				};
			}
		},
	});

	pi.registerTool<typeof startParameters, StartDetails>({
		name: "clojure_start_dev",
		label: "Start Clojure Dev Process",
		description:
			"Discover the nearest deps.edn, verify its conventional :dev alias with nREPL startup configured in :main-opts, and start it as a detached background process. On Linux, the :linux alias is added when it exists. The extension supplies a free localhost port and bind address, verifies nREPL is listening, and writes .nrepl-port for CIDER. Use this when the user asks to start the Clojure dev server or development process.",
		promptSnippet: "Start the project Clojure nREPL development process using the :dev alias",
		promptGuidelines: [
			"Use clojure_start_dev when the user asks to start, boot, or launch the Clojure development server/process.",
			"Do not run a second Clojure dev process if clojure_start_dev reports that one is already running.",
		],
		parameters: startParameters,
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			try {
				const project = discoverClojureProject(process.cwd());
				const result = await startWithOutput(project, "Clojure dev process starting...", ctx.ui, ctx.mode === "tui");
				if (result.error) {
					return {
						content: [{ type: "text", text: `Could not start the Clojure dev process.\n${result.error}\n\n${projectSummary(project)}` }],
						details: { ok: false, project: project.root, error: result.error },
					};
				}

				const processInfo = result.process!;
				const state = result.alreadyRunning ? "was already running" : "was started";
				return {
					content: [
						{
							type: "text",
							text: `${projectSummary(project)}\n\n${formatCommand(processInfo.command)} ${state} in the background (PID ${processInfo.pid}).\nnREPL: 127.0.0.1:${processInfo.nrepl?.port} (port file: ${processInfo.nrepl?.portFile})\nLogs: ${processInfo.stdoutLog} and ${processInfo.stderrLog}\nThe nREPL entry point and middleware are configured by the :dev alias in deps.edn.`,
						},
					],
					details: {
						ok: true,
						alreadyRunning: result.alreadyRunning ?? false,
						pid: processInfo.pid,
						cwd: processInfo.cwd,
						command: processInfo.command,
						stdoutLog: processInfo.stdoutLog,
						stderrLog: processInfo.stderrLog,
						nrepl: processInfo.nrepl,
					},
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					content: [{ type: "text", text: `Could not start the Clojure dev process: ${message}` }],
					details: { ok: false, error: message },
				};
			}
		},
	});

	pi.registerTool({
		name: "clojure_dev_status",
		label: "Clojure Dev Status",
		description: "Report the currently managed background Clojure development process and its recent logs.",
		parameters: Type.Object({}),
		async execute() {
			const status = await getDevStatus();
			return {
				content: [{ type: "text", text: status.text }],
				details: status.running ? { running: true, ...status.processInfo, logs: status.logs } : { running: false },
			};
		},
	});

	pi.registerCommand("clj", {
		description: "Start, stop, restart, or show the status of the project Clojure development process: /clj <start|stop|restart|status>",
		getArgumentCompletions: (prefix) => {
			const commands = ["start", "stop", "restart", "status"].filter((command) => command.startsWith(prefix));
			return commands.length > 0 ? commands.map((command) => ({ value: command, label: command })) : null;
		},
		handler: async (args, ctx) => {
			const command = args.trim();
			if (command !== "start" && command !== "stop" && command !== "restart" && command !== "status") {
				ctx.ui.notify("Usage: /clj <start|stop|restart|status>", "error");
				return;
			}

			try {
				if (command === "status") {
					const status = await getDevStatus();
					if (ctx.mode === "tui") {
						pi.appendEntry<ProcessStatusEntry>(PROCESS_STATUS_ENTRY, {
							header: "Clojure dev process status",
							summary: status.summary,
							stdout: status.running ? status.logs.stdout : undefined,
							stderr: status.running ? status.logs.stderr : undefined,
						});
					} else {
						ctx.ui.notify(status.text, "info");
					}
					return;
				}

				if (command === "stop") {
					const result = await stopWithOutput();
					ctx.ui.notify(
						result.stopped ? `Stopped Clojure dev process PID ${result.pid}.` : "No managed Clojure dev process is running.",
						"info",
					);
					return;
				}

				const project = discoverClojureProject(process.cwd());
				if (command === "restart") await stopWithOutput();

				const header = command === "restart" ? "Clojure dev process restarting..." : "Clojure dev process starting...";
				const result = await startWithOutput(project, header, ctx.ui, ctx.mode === "tui");
				if (result.error) {
					ctx.ui.notify("Clojure dev process failed to start; see the startup box for details.", "error");
					return;
				}
				ctx.ui.notify(
					`Clojure dev process ${command === "restart" ? "restarted" : "running"} as PID ${result.process!.pid}`,
					"info",
				);
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	pi.registerTool({
		name: "clojure_stop_dev",
		label: "Stop Clojure Dev Process",
		description: "Stop the background Clojure development process previously started by this extension.",
		parameters: Type.Object({}),
		async execute(_id, _params, _signal, _onUpdate, _ctx) {
			const result = await stopWithOutput();
			return {
				content: [{ type: "text", text: result.stopped ? `Stopped Clojure dev process PID ${result.pid}.` : "No managed Clojure dev process is running." }],
				details: result,
			};
		},
	});
}
