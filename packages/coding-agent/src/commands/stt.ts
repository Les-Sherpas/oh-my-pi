import { Args, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { sttHelp as commandHelp } from "../cli/command-help";
import { runSttCommand, type SttAction } from "../cli/stt-cli";

const ACTIONS: SttAction[] = ["status", "download", "remove", "transcribe"];

export default class Stt extends Command {
	static description = commandHelp.description;
	static args = {
		action: Args.string({ description: "Action to perform", required: true, options: ACTIONS }),
		file: Args.string({ description: "WAV file to transcribe, or - for stdin (transcribe only)", required: false }),
	};

	static flags = {
		json: Flags.boolean({ description: "Machine output: one JSON object per line" }),
		model: Flags.string({ description: "Speech model key (default: fluid-speech-pro)" }),
		language: Flags.string({ description: "Source language code for transcribe (default: automatic)" }),
		verify: Flags.boolean({ description: "status: hash every file against its pinned SHA-256" }),
	};

	static examples = [
		"omp stt status --json",
		"omp stt download --json",
		"omp stt transcribe note.wav --language fr --json",
		"cat note.wav | omp stt transcribe - --json",
		"omp stt remove",
	];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Stt);
		await runSttCommand({
			action: args.action as SttAction,
			file: args.file,
			flags: { json: flags.json, model: flags.model, language: flags.language, verify: flags.verify },
		});
	}
}
