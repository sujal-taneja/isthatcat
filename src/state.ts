// Everything the screen, the input and the room share, plus the settings kept between runs.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { LANGUAGES, type DrawCommand, MODE, type Room, STATE } from "./connection.ts";

// Theme colours, so it matches your terminal.
export const RED = 31, GREEN = 32, YELLOW = 33, BLUE = 34, DIM = 90;

/** Is the canvas a real image, or coloured blocks? */
export const sharp = !process.env.BLOCKS && /kitty|ghostty/i.test(`${process.env.TERM} ${process.env.TERM_PROGRAM}`);

export const ui = {
	room: null as Room | null,             // the home screen is shown while there is none
	dirty: true,                           // something changed, so draw a new frame
	helping: false,
	home: { row: 0, link: "", notice: "" },

	// layout, in characters
	cols: 80, rows: 24,
	cw: 16, ch: 6,                         // the canvas
	stacked: false,                        // players and chat go under the canvas, not beside it
	cell: null as [width: number, height: number] | null,     // a character in pixels, once the terminal says

	// chat
	chat: [] as { text: string; tone: number }[],
	scroll: 0,
	typed: "",
	typing: false,                         // chatting while it's your turn to draw
	muted: new Set<number>(),

	// your turn
	customWords: [] as string[],
	firstWord: null as number | null,      // combination mode picks two words
	color: 1,
	size: 1,
	tool: "pen" as "pen" | "eraser" | "fill",
	last: null as [x: number, y: number] | null,     // where the current stroke has got to
	strokes: [] as number[],               // where each of your strokes starts, for undo
	outbox: [] as DrawCommand[]            // drawn here but not sent yet
};

/** Text from other players: drop control characters so it can't drive the terminal. */
export const clean = (text: unknown, limit = 120): string =>
	[...String(text ?? "").replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "")].slice(0, limit).join("");

/** Adds a line to the chat. */
export function say(text: string, tone = 0) {
	ui.chat = [...ui.chat, { text: clean(text, 200), tone }].slice(-200);
	ui.dirty = true;
}

/** Is it your turn, and are you drawing or picking a word? */
export const drawing = (room: Room): boolean => room.connected && room.isDrawer && room.state === STATE.DRAWING;
export const picking = (room: Room): boolean => room.state === STATE.PICKING && room.choices.length > 0;

/** The words on offer. Combination mode offers two halves, picked one after the other. */
export function choices(room: Room): string[] {
	const all = room.choices;
	if(room.settings.mode !== MODE.COMBINATION) return all;
	return ui.firstWord === null ? all.slice(0, all.length / 2) : all.slice(all.length / 2);
}

// ------------------------------------------------------------------ kept between runs

const CONFIG = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "isthatcat.json");
export const AVATAR = [26, 57, 51];        // how many bodies, eyes and mouths there are
export const config = {
	name: "",
	language: 0,
	avatar: [...AVATAR.map((n) => Math.floor(Math.random() * n)), -1],
	bell: true
};

export function loadConfig() {
	try {
		const saved = JSON.parse(readFileSync(CONFIG, "utf8"));
		if(typeof saved.name === "string") config.name = clean(saved.name, 20);
		if(LANGUAGES[saved.language]) config.language = saved.language;
		if(typeof saved.bell === "boolean") config.bell = saved.bell;
		if(Array.isArray(saved.avatar) && AVATAR.every((n, i) => Number.isInteger(saved.avatar[i]) && saved.avatar[i] >= 0 && saved.avatar[i] < n))
			config.avatar = [...saved.avatar.slice(0, 3), -1];
	} catch { /* first run */ }
}

export function saveConfig() {
	try {
		mkdirSync(dirname(CONFIG), { recursive: true });
		writeFileSync(CONFIG, JSON.stringify(config, null, 2) + "\n");
	} catch { /* only a convenience, the game works without it */ }
}
