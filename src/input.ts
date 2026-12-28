// Turns keys, mouse and typed commands into actions.
import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { COLORS, H, apply, pixels, png, replay, W } from "./canvas.ts";
import { type DrawCommand, LANGUAGES, MAX_DRAW, MODE, type Player, type Room, roomCode, type Setting, STATE } from "./connection.ts";
import { resize, showHelp, SIZES } from "./screen.ts";
import { AVATAR, choices, clean, config, DIM, drawing, GREEN, picking, RED, saveConfig, say, sharp, ui, YELLOW } from "./state.ts";

/** What input can ask the app itself to do. */
export interface App {
	connect(where?: { code?: string; create?: boolean }): void;
	leave(): void;
	quit(): void;
}
let app: App;

/** Starts listening to the terminal. */
export function listen(actions: App) {
	app = actions;
	process.stdin.setRawMode(true);
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", input);
}

// What /set allows.
const RANGES: Record<Setting, [low: number, high: number, about: string]> = {
	players: [2, 20, "most players"], time: [15, 240, "seconds to draw"], rounds: [2, 10, "rounds"],
	choices: [1, 5, "words to pick from"], hints: [0, 5, "letters revealed"],
	mode: [0, 2, "normal, hidden or combination"], language: [0, LANGUAGES.length - 1, "word language"],
	custom: [0, 1, "only use /words, 0 or 1"]
};
const NAMES = Object.keys(RANGES) as Setting[];
const MODES = ["normal", "hidden", "combination"];

let keys = "";                             // bytes from the terminal we haven't handled yet
let pasting = false, escAt = 0, lastAt = 0;
let escTimer: NodeJS.Timeout | undefined;
let history: string[] = [], recall = 0;

function push(cmd: DrawCommand) {
	ui.outbox.push(cmd);
	apply(cmd);
	ui.dirty = true;
}

/** Sends what you've drawn, a little at a time. */
export function flush() {
	const { room } = ui;
	if(!ui.outbox.length) return;
	if(room && drawing(room)) room.draw(ui.outbox.splice(0, MAX_DRAW));
	else ui.outbox = [];
}

function undo(room: Room) {
	const start = ui.strokes.pop();
	if(start === undefined) return;
	const unsent = start - room.strokes.length;     // how much of the outbox comes before this stroke
	ui.outbox.length = Math.max(0, unsent);
	if(unsent < 0) room.undo(start);
	replay([...room.strokes, ...ui.outbox]);
}

/** button is the terminal's code: the low bits are which one, 32 means moving, 64 is the wheel. */
function mouse(button: number, mx: number, my: number, up: boolean) {
	const { room } = ui, mine = room !== null && drawing(room);
	if(button & 64) {
		if(!mine && !up) ui.scroll = Math.max(0, ui.scroll + (button & 1 ? -2 : 2));
		if(mine && !up) ui.size = Math.max(0, Math.min(SIZES.length - 1, ui.size + (button & 1 ? -1 : 1)));
		return;
	}
	// With pixel reporting on, positions are pixels, otherwise they are 1-based cells.
	const fx = ui.cell ? mx / ui.cell[0] - 1 : mx - 1.5, fy = ui.cell ? my / ui.cell[1] - 1 : my - 1.5;
	const right = (button & 3) === 2, ink = right || ui.tool === "eraser" ? 0 : ui.color;     // right button erases
	const filling = ui.tool === "fill";
	if((button & 3) === 3 || !mine) { ui.last = null; return; }
	const press = !up && !(button & 32);
	const cx = Math.floor(fx), cy = Math.floor(fy);
	if(cy === ui.ch + 1) {
		if(press && cx >= 0 && cx < COLORS.length * 2) { ui.color = cx >> 1; if(ui.tool === "eraser") ui.tool = "pen"; }
	} else if(fx >= 0 && fx < ui.cw && fy >= 0 && fy < ui.ch) {
		const here: [number, number] = [Math.min(W - 1, Math.round(fx * W / ui.cw)), Math.min(H - 1, Math.round(fy * H / ui.ch))];
		if((button & 3) === 1) {                   // middle click picks up a colour
			if(press) ui.color = pixels[here[1] * W + here[0]];
		} else if(press) {
			ui.strokes.push(room.strokes.length + ui.outbox.length);
			push(filling ? [1, ink, ...here] : [0, ink, SIZES[ui.size], ...here, ...here]);
			ui.last = filling ? null : here;
			lastAt = performance.now();
		} else if(ui.last && (up || performance.now() - lastAt >= 7) && (ui.last[0] !== here[0] || ui.last[1] !== here[1])) {
			// At most ~140 segments a second, which the server's limit can keep up with.
			push([0, ink, SIZES[ui.size], ...ui.last, ...here]);
			ui.last = here;
			lastAt = performance.now();
		}
	} else ui.last = null;
	if(up) ui.last = null;
}

export const settingText = (name: Setting, value = 0): string =>
	(name === "mode" ? MODES[value] : name === "language" ? LANGUAGES[value] : undefined) ?? String(value);

/** Saves the drawing to Pictures, or here if there is no such folder. */
function save(room: Room) {
	const word = /^[\p{L}\p{N} -]+$/u.test(room.word) ? room.word.replaceAll(" ", "-") : "drawing";
	const pictures = join(homedir(), "Pictures"), dir = existsSync(pictures) ? pictures : process.cwd();
	const file = join(dir, `skribbl-${word}-${Date.now()}.png`);
	try { writeFileSync(file, png(), { flag: "wx" }); say(`saved ${file}`, GREEN); }
	catch(e) { say(`couldn't save: ${e instanceof Error ? e.message : e}`, RED); }
}

/** Finds one player by the start of their name. */
function find(room: Room, name: string): Player | undefined {
	const all = [...room.players.values()].filter((p) => p.id !== room.me);
	const low = name.toLowerCase();
	const exact = all.filter((p) => String(p.name).toLowerCase() === low);
	const hits = exact.length ? exact : all.filter((p) => low && String(p.name).toLowerCase().startsWith(low));
	if(hits.length === 1) return hits[0];
	say(hits.length ? `more than one player matches '${name}'` : `no player called '${name}'`, YELLOW);
}

function command(room: Room, text: string) {
	const [, name, rest] = /^\/(\S*)\s*(.*)$/.exec(text)!;
	const no = (why: string) => { say(why, YELLOW); return false; };
	const host = () => room.isOwner || no("only the room's owner can do that");
	const lobby = () => room.state === STATE.LOBBY || no("that only works before the game starts");
	switch(name) {
		case "help": return showHelp(true);
		case "like": case "dislike":
			if(room.state !== STATE.DRAWING || drawing(room)) return say("there's no drawing to rate right now", YELLOW);
			return room.rate(name === "like");
		case "mute": {
			const p = find(room, rest);
			if(!p) return;
			if(!ui.muted.delete(p.id)) ui.muted.add(p.id);
			return say(`${p.name} is ${ui.muted.has(p.id) ? "muted" : "unmuted"}`, DIM);
		}
		case "kick": {
			const p = find(room, rest);
			if(p) room.kick(p);
			return;
		}
		case "ban": {
			const p = host() ? find(room, rest) : undefined;
			if(p) room.ban(p);
			return;
		}
		case "end":
			if(!host()) return;
			return room.state === STATE.LOBBY ? say("no game is running", YELLOW) : room.end();
		case "save": return save(room);
		case "bell":
			config.bell = !config.bell;
			saveConfig();
			return say(`bell is ${config.bell ? "on" : "off"}`, DIM);
		case "leave": return app.leave();
		case "next": app.leave(); return app.connect();
		case "copy": {
			const link = `https://skribbl.io/?${clean(room.id, 20)}`;
			process.stdout.write(`\x1b]52;c;${Buffer.from(link).toString("base64")}\x07`);
			return say(`copied ${link}`, DIM);
		}
		case "set": {
			let [key, value = ""] = rest.toLowerCase().split(/\s+/);
			if(!key) {
				for(const k of NAMES) say(`${k} ${settingText(k, room.settings[k])}  (${RANGES[k][2]})`, DIM);
				return;
			}
			const setting = NAMES.find((k) => k === key);
			if(!setting) return say(`settings are: ${NAMES.join(", ")}`, YELLOW);
			const names = key === "mode" ? MODES : key === "language" ? LANGUAGES : null;
			if(names) value = String(names.indexOf(value));
			if(value === "-1") return say(`${key} can be: ${names?.join(", ")}`, YELLOW);
			const [low, high] = RANGES[setting];
			if(!/^\d+$/.test(value) || +value < low || +value > high) return say(`${key} goes from ${low} to ${high}`, YELLOW);
			if(host() && lobby()) room.set(setting, +value);
			return;
		}
		case "words": {
			const words = rest.split(",").map((w) => w.trim()).filter(Boolean);
			if(words.length < 10) return say("skribbl needs at least 10 words, split by commas", YELLOW);
			ui.customWords = words;
			return say(`${words.length} custom words ready. /set custom 1 uses only these`, DIM);
		}
		case "start":
			if(!host() || !lobby()) return;
			return room.start(ui.customWords);
		default: say(`no command called /${name}, try /help`, YELLOW);
	}
}

function submit(room: Room) {
	const text = clean(ui.typed, 2000).trim();
	ui.typed = "";
	ui.typing = false;
	if(text) history = [...history.filter((h) => h !== text), text].slice(-50);
	recall = history.length;
	ui.scroll = 0;
	if(text.startsWith("/")) command(room, text);
	else if(text) room.chat(text.slice(0, 100));
}

/** A key pressed while in a room. */
function key(room: Room, c: string) {
	const write = () => {
		if(pasting && (c === "\r" || c === "\n")) ui.typed += " ";
		else if(c === "\r" || c === "\n") submit(room);
		else if(c === "\x7f" || c === "\b") ui.typed = [...ui.typed].slice(0, -1).join("");
		else if(clean(c) && ui.typed.length < (ui.typed.startsWith("/words") ? 2000 : 100)) ui.typed += c;
	};
	if(ui.typing) return write();
	if(picking(room)) {
		const i = "12345".indexOf(c);
		if(i < 0 || i >= choices(room).length) return;
		if(room.settings.mode !== MODE.COMBINATION) room.pick(i);
		else if(ui.firstWord === null) ui.firstWord = i;
		else room.pick([ui.firstWord, i]);
	} else if(drawing(room)) {
		if(c === "[") ui.size = Math.max(0, ui.size - 1);
		else if(c === "]") ui.size = Math.min(SIZES.length - 1, ui.size + 1);
		else if(c === "p" || c === "b") ui.tool = "pen";
		else if(c === "e") ui.tool = "eraser";
		else if(c === "f") ui.tool = "fill";
		else if(c === "u") undo(room);
		else if(c === "x") { ui.outbox = []; ui.strokes = []; room.undo(0); replay([]); }
		else if(c === "t" || c === "/") { ui.typing = true; ui.typed = c === "/" ? "/" : ""; }
	} else write();
}

const SPECIAL: Record<string, string> = { A: "up", B: "down", C: "right", D: "left", 5: "pageup", 6: "pagedown" };

/** Arrow and page keys. */
function special(name: string) {
	const { room } = ui, step = ({ up: -1, left: -1, down: 1, right: 1 } as Record<string, number>)[name] ?? 0;
	if(!room) {
		if(name === "up" || name === "down") ui.home.row = (ui.home.row + step + 8) % 8;
		else if(ui.home.row === 1) config.language = (config.language + step + LANGUAGES.length) % LANGUAGES.length;
		else if(ui.home.row >= 2 && ui.home.row <= 4) {
			const i = ui.home.row - 2, n = AVATAR[i];
			config.avatar[i] = (config.avatar[i] + step + n) % n;
		}
	} else if(name === "pageup" || name === "pagedown") ui.scroll = Math.max(0, ui.scroll + (name === "pageup" ? 5 : -5));
	else if(drawing(room) && !ui.typing) {
		if(name === "left" || name === "right") ui.color = (ui.color + step + COLORS.length) % COLORS.length;
		else ui.size = Math.max(0, Math.min(SIZES.length - 1, ui.size - step));
	} else if(name === "up" || name === "down") {
		recall = Math.max(0, Math.min(history.length, recall + step));
		ui.typed = history[recall] ?? "";
	}
}

/** A key pressed on the home screen. */
function homeKey(c: string) {
	const enter = c === "\r" || c === "\n";
	const edit = (text: string, max: number) => c === "\x7f" || c === "\b" ? [...text].slice(0, -1).join("") : clean(c) && text.length < max ? text + c : text;
	if(!enter) {
		ui.home.notice = "";
		if(ui.home.row === 0) config.name = edit(config.name, 20);
		if(ui.home.row === 7) ui.home.link = edit(ui.home.link, 60);
	} else if(pasting) return;
	else if(ui.home.row > 0 && ui.home.row < 5) ui.home.row++;
	else if(!config.name.trim()) { ui.home.row = 0; ui.home.notice = "pick a name first"; }
	else if(ui.home.row === 0) { ui.home.row = 5; ui.home.notice = ""; }
	else if(ui.home.row === 5) app.connect();
	else if(ui.home.row === 6) app.connect({ create: true });
	else {
		const code = roomCode(ui.home.link.trim());
		if(code) app.connect({ code });
		else ui.home.notice = "that doesn't look like a room link";
	}
}

/** Esc drops what you're typing first. Leaving takes a second press, so a slip can't end your game. */
function escape() {
	const { room } = ui;
	if(ui.helping) showHelp(false);
	else if(!room) app.quit();
	else if(ui.typing || ui.typed) { ui.typing = false; ui.typed = ""; }
	else if(Date.now() - escAt < 2000 || room.me === null) app.leave();
	else { escAt = Date.now(); say("press esc again to leave", YELLOW); }
}

/** Works through whatever the terminal sent: mouse reports, special keys, then plain characters. */
function input(data: string) {
	keys += data;
	clearTimeout(escTimer);
	while(keys) {
		const { room } = ui;
		const m = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(keys);
		if(m) { keys = keys.slice(m[0].length); mouse(+m[1], +m[2], +m[3], m[4] === "m"); continue; }
		const size = /^\x1b\[6;(\d+);(\d+)t/.exec(keys);
		if(size) {
			keys = keys.slice(size[0].length);
			if(sharp && +size[1] && +size[2]) { ui.cell = [+size[2], +size[1]]; process.stdout.write("\x1b[?1016h"); resize(); }
			continue;
		}
		if(keys.startsWith("\x1b\x1b")) { keys = keys.slice(1); escape(); continue; }
		// Esc, or the first byte of an arrow key? Over ssh those can arrive apart, so give the rest a moment.
		if(keys === "\x1b") { escTimer = setTimeout(() => { keys = ""; escape(); ui.dirty = true; }, 50); break; }
		if(/^\x1b\[<?[\d;]*$/.test(keys)) break;      // half a sequence, wait for the rest
		const named = /^\x1b(?:\[|O)(?:([ABCD])|(5|6|200|201)~)/.exec(keys);
		if(named) {
			keys = keys.slice(named[0].length);
			if(named[2]?.startsWith("20")) pasting = named[2] === "200";
			else if(ui.helping) showHelp(false);
			else special(SPECIAL[named[1] ?? named[2]]);
			continue;
		}
		if(keys[0] === "\x1b") { keys = keys.replace(/^\x1b(\[[\d;?]*.|O.|.)/s, ""); continue; }
		const c = String.fromCodePoint(keys.codePointAt(0)!);
		keys = keys.slice(c.length);
		if(c === "\x03") return app.quit();
		if(ui.helping) showHelp(false);
		else if(!room) homeKey(c);
		else if(room.connected && room.me !== null) key(room, c);
	}
	ui.dirty = true;
}
