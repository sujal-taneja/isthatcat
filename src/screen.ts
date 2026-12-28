// Draws the home screen, the help page and the game.
import { canvas, COLORS, kittyImage, shrink } from "./canvas.ts";
import { LANGUAGES, MODE, type Room, STATE } from "./connection.ts";
import { BLUE, choices, clean, config, DIM, drawing, GREEN, picking, RED, sharp, ui, YELLOW } from "./state.ts";

const SIDE = 34;                           // room for players and chat beside the canvas
export const SIZES = [4, 10, 20, 32, 40];
const HELP = [["/like  /dislike", "rate the drawing"], ["/save", "save the drawing as a png"],
	["/mute name", "hide or unhide someone's chat"], ["/kick name", "vote to kick someone"],
	["/copy", "copy the room link"], ["/bell", "your-turn sound on or off"],
	["/next", "find another public room"], ["/leave", "back to the home screen"],
	["up  down", "recall what you typed"], ["page up  page down", "scroll the chat"]];
const HOST_HELP = [["/start  /end", "start or end the game"], ["/set", "list the room settings"],
	["/set time 60", "change a setting"], ["/words cat, dog, ...", "custom words, 10 or more"],
	["/kick name", "kick someone"], ["/ban name", "ban someone"]];

const paint = (code: number, text: string) => code ? `\x1b[${code}m${text}\x1b[0m` : text;

/** Fits everything to the terminal again. */
export function resize() {
	ui.cols = process.stdout.columns || 80;
	ui.rows = process.stdout.rows || 24;
	const tall = ui.cell ? ui.cell[1] / ui.cell[0] : 2;
	const fit = (w: number, h: number) => Math.max(16, Math.floor(Math.min(w, h * tall * 4 / 3)));
	// Players and chat go beside the canvas, or under it when that makes the canvas bigger.
	const beside = fit(ui.cols - SIDE - 3, ui.rows - 4), under = fit(ui.cols - 2, ui.rows - 4 - 9);
	ui.stacked = under > beside;
	ui.cw = ui.stacked ? under : beside;
	ui.ch = Math.max(6, Math.floor(ui.cw * 3 / 4 / tall));
	if(sharp) process.stdout.write("\x1b_Ga=d,d=A,q=2\x1b\\\x1b[2J");
	canvas.stale = ui.dirty = true;
}

const WIDE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303e\uff01-\uff60]|\p{Emoji_Presentation}/u;
const NARROW = /[\uff61-\uffdc]/;           // half-width katakana and hangul

/** How many columns the text takes up. Chinese, Japanese, Korean and emoji take two each. */
function columns(text: string): number {
	if(/^[ -~]*$/.test(text)) return text.length;
	return [...text].reduce((n, c) => n + (/\p{M}/u.test(c) ? 0 : WIDE.test(c) && !NARROW.test(c) ? 2 : 1), 0);
}

/** As much of the start as fits. */
function clip(text: string, width: number): string {
	let used = 0, out = "";
	for(const c of text) {
		used += columns(c);
		if(used > width) break;
		out += c;
	}
	return out;
}

function wrap(text: string, width: number): string[] {
	const out: string[] = [];
	let line = "";
	for(let word of text.split(" ")) {
		while(columns(word) > width) {
			if(line) out.push(line);
			line = "";
			out.push(clip(word, width));
			word = word.slice(out.at(-1)!.length);
		}
		if(line && columns(line) + 1 + columns(word) > width) { out.push(line); line = word; }
		else line = line ? `${line} ${word}` : word;
	}
	return line ? [...out, line] : out;
}

function header(room: Room): string {
	const left = `${room.time}s`;
	const who = clean(room.players.get(room.drawer ?? -1)?.name, 20) || "someone";
	if(!room.connected || room.me === null) return "connecting...";
	switch(room.state) {
		case STATE.WAITING: return "waiting for players...";
		case STATE.STARTING: return "starting soon...";
		case STATE.ROUND: return `round ${room.round}`;
		case STATE.PICKING:
			return picking(room) ? `PICK${room.settings.mode === MODE.COMBINATION ? (ui.firstWord === null ? " FIRST WORD" : " SECOND WORD") : ""}:  ${choices(room).map((w, i) => `${i + 1} ${clean(w, 30)}`).join("   ")}   ${left}`
				: `${who} is choosing a word   ${left}`;
		case STATE.DRAWING: {
			const word = clean(room.word, 60);
			const round = `   round ${room.round}/${room.settings.rounds ?? "?"}`;
			return drawing(room) ? `DRAW: ${word}   ${left}${round}`
				: `${word.includes("_") ? [...word].join(" ") : word}   (${word.split(" ").map((w) => w.length).join(", ")})   ${left}${round}`;
		}
		case STATE.TURN_OVER: return `the word was ${clean(room.word, 60)}`;
		case STATE.GAME_OVER: return "game over";
		case STATE.LOBBY:
			return `room: https://skribbl.io/?${clean(room.id, 20)}${room.isOwner ? "   /start  /set  /copy" : ""}`;
		default: return "";
	}
}

function playerLines(room: Room, max: number): string[] {
	const people = [...room.players.values()].sort((a, b) => b.score - a.score);
	const pad = (name: string) => name + " ".repeat(16 - columns(name));
	const out = people.slice(0, max).map((p) => paint(p.guessed ? GREEN : p.id === room.me ? BLUE : 0,
		`${p.id === room.drawer ? ">" : " "} ${pad(clip(clean(p.name), 16))} ${String(p.score ?? 0).padStart(5)} `
		+ `${ui.muted.has(p.id) ? "muted" : p.guessed ? "ok" : p.id === room.me ? "you" : p.id === room.owner ? "owner" : ""}`.padEnd(5)));
	if(people.length > max) out[max - 1] = paint(DIM, `  +${people.length - max + 1} more`.padEnd(30));
	return out;
}

function chatLines(width: number, max: number): string[] {
	if(width < 4) return [];                   // no room for it
	const all = ui.chat.flatMap((c) => wrap(c.text, width).map((l) => paint(c.tone, l)));
	max = Math.max(1, max);
	ui.scroll = Math.max(0, Math.min(ui.scroll, all.length - max));
	return all.slice(Math.max(0, all.length - max - ui.scroll), all.length - ui.scroll);
}

let small: string[] = [];                  // the canvas in blocks, two to a character

function drawHome() {
	const [skin, eyes, mouth] = config.avatar;
	const line = (i: number, label: string, value: string | number) => ` ${ui.home.row === i ? paint(GREEN, ">") : " "} ${label.padEnd(12)}${value}`;
	const pickable = (i: number, v: string | number) => ui.home.row === i ? `< ${v} >` : `  ${v}`;
	const out = ["", paint(BLUE, "   isthatcat"), paint(DIM, "   unofficial skribbl.io client"), "",
		line(0, "name", config.name + (ui.home.row === 0 ? "_" : "")),
		line(1, "language", pickable(1, LANGUAGES[config.language])),
		line(2, "body", pickable(2, skin + 1)), line(3, "eyes", pickable(3, eyes + 1)), line(4, "mouth", pickable(4, mouth + 1)), "",
		line(5, "play", paint(DIM, "random public room")),
		line(6, "create", paint(DIM, "your own private room")),
		line(7, "join", ui.home.link || ui.home.row === 7 ? ui.home.link + (ui.home.row === 7 ? "_" : "") : paint(DIM, "paste a room link")), "",
		paint(YELLOW, `   ${ui.home.notice}`), "",
		paint(DIM, "   up/down move   left/right change   enter go   esc quit")];
	process.stdout.write(`\x1b[?2026h\x1b[H${out.slice(0, ui.rows).map((l) => `\x1b[0m${l}\x1b[K`).join("\r\n")}\x1b[J\x1b[?2026l`);
	ui.dirty = false;
}

function drawHelp(room: Room) {
	const list = (lines: string[][]) => lines.map(([keys, what]) => `   ${paint(BLUE, keys.padEnd(22))}${what}`);
	const help = room.isOwner ? HELP.filter(([keys]) => keys !== "/kick name") : HELP;
	const out = [` ${clip(header(room), ui.cols - 2)}`, "", ...list(help),
		...(room.isOwner ? ["", "   your room", ...list(HOST_HELP)] : []), "", paint(DIM, "   press any key to go back")];
	process.stdout.write(`\x1b[?2026h\x1b[H${out.slice(0, ui.rows).map((l) => `\x1b[0m${l}\x1b[K`).join("\r\n")}\x1b[J\x1b[?2026l`);
	ui.dirty = false;
}

/** Opening and closing both redraw everything, because the canvas image sits on top of text. */
export function showHelp(on: boolean) {
	ui.helping = on;
	resize();
}

export function render() {
	const { room, cw, ch, cols, rows } = ui;
	if(!room) return drawHome();
	if(ui.helping) return drawHelp(room);
	const image = sharp && canvas.stale ? kittyImage(cw, ch) : "";
	if(!sharp && canvas.stale) small = shrink(cw, ch);
	canvas.stale = false;
	let side: string[] = [];
	const panel = cols - cw - 3;               // all the space beside the canvas
	if(!ui.stacked) {
		side = playerLines(room, Math.max(2, ch - 6));
		side.push(paint(DIM, "─".repeat(Math.max(0, panel))));
		side.push(...chatLines(panel, ch - side.length));
	}
	const urgent = room.state === STATE.DRAWING && room.time <= 10;
	const out = [`\x1b[H\x1b[0m ${paint(urgent ? RED : 0, clip(header(room), cols - 2))}\x1b[K`];
	for(let y = 0; y < ch; y++) {
		let line = sharp ? `\x1b[${cw + 2}G` : " ", prev = "";
		for(let x = 0; x < cw && !sharp; x++) {
			const pair = `\x1b[38;2;${small[y * 2 * cw + x]};48;2;${small[(y * 2 + 1) * cw + x]}m`;
			if(pair !== prev) line += prev = pair;
			line += "▀";
		}
		out.push(`${line}\x1b[0m ${side[y] ?? ""}\x1b[K`);
	}
	const share = room.state === STATE.DRAWING ? Math.min(1, room.time / (room.settings.time || 80)) : 0;
	out.push(` ${paint(share > 0.5 ? GREEN : share > 0.2 ? YELLOW : RED, "━".repeat(Math.max(0, Math.round(cw * share))))}\x1b[K`);
	const backwards = (text: string) => [...text].reverse().join("");
	const entry = backwards(clip(backwards(`${ui.typed}_`), cols - 10));     // the end of it
	const letters = room.state === STATE.DRAWING && room.word !== "???" ? room.word?.length : 0;
	const count = ui.typed && letters && !ui.typed.startsWith("/") ? paint(DIM, `   ${ui.typed.length}/${letters}`) : "";
	if(drawing(room)) {
		out.push(" " + COLORS.map(([r, g, b], i) =>
			`\x1b[48;2;${r};${g};${b};38;2;${r + g + b > 380 ? "0;0;0" : "255;255;255"}m${i === ui.color ? "<>" : "  "}`).join("")
			+ `\x1b[0m  ${ui.tool}${ui.tool === "fill" ? "" : ` ${ui.size + 1}/${SIZES.length}`}\x1b[K`);
		out.push((ui.typing ? ` chat: ${entry}`
			: paint(DIM, " p pen  e eraser  f fill  u undo  x clear  scroll: size  arrows: colour  t chat  esc leave".slice(0, cols - 1))) + "\x1b[K");
	} else {
		out.push(` ${picking(room) ? "press a number to pick your word" : `guess: ${entry}${count}`}\x1b[K`);
		out.push(paint(DIM, " enter to send   /help for commands   esc leave") + "\x1b[K");
	}
	if(ui.stacked) {
		const height = rows - out.length, people = playerLines(room, height), talk = chatLines(cols - 35, height);
		for(let y = 0; y < height; y++) out.push(`${people[y] ?? ""}\x1b[0m\x1b[K\x1b[33G${talk[y] ?? ""}`);
	}
	// Synchronised update, so the terminal never shows half a frame.
	process.stdout.write(`\x1b[?2026h${out.slice(0, rows).join("\r\n")}\x1b[J${image}\x1b[?2026l`);
	ui.dirty = false;
}
