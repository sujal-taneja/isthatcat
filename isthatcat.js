#!/usr/bin/env node
// Unofficial skribbl.io client for the terminal, played by hand.
//
//   node isthatcat.js                                    home screen
//   node isthatcat.js sujal                              join a random public room
//   node isthatcat.js sujal https://skribbl.io/?AbC123   join a friend's room
//   node isthatcat.js sujal --new                        make a private room
//
// In kitty and Ghostty the canvas is a real image. Elsewhere, or with BLOCKS=1, it is coloured blocks.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { Client, GameState, Language, Packets, SettingsMaxValue, SettingsMinValue } from "skribbler";

const W = 800, H = 600;                    // skribbl's own canvas size
const SIDE = 34;
const SIZES = [4, 10, 20, 32, 40];
const COLORS = ["ffffff", "000000", "c1c1c1", "505050", "ef130b", "740b07", "ff7100", "c23800",
	"ffe400", "e8a200", "00cc00", "004619", "00ff91", "00785d", "00b2ff", "00569e", "231fd3",
	"0e0865", "a300ba", "550069", "df69a7", "873554", "ffac8e", "cc774d", "a0522d", "63300d"]
	.map((h) => [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)));
const JOIN_ERRORS = { 1: "room not found", 2: "room is full", 3: "you were kicked recently, wait a bit",
	4: "you're banned from that room", 5: "joining rooms too quickly, wait a bit",
	100: "you're already in that room", 200: "too many connections from your network",
	300: "kicked too many times" };

// Text from other players: drop control characters so it can't drive the terminal.
const clean = (text, limit = 120) =>
	String(text ?? "").replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "").slice(0, limit);

// name: [setting id, key in client.settings, what it means]
const SETTINGS = { players: [1, "maxPlayers", "most players"], time: [2, "maxDrawTime", "seconds to draw"],
	rounds: [3, "maxRounds", "rounds"], choices: [4, "wordCount", "words to pick from"],
	hints: [5, "maxHints", "letters revealed"],
	mode: [6, "wordMode", "normal, hidden or combination"], language: [0, "language", "word language"], custom: [7, "useCustomWords", "only use /words, 0 or 1"] };
const MODES = ["normal", "hidden", "combination"];
const LANGUAGES = Object.keys(Language).map((l) => l.toLowerCase());
const HELP = [["/like  /dislike", "rate the drawing"], ["/save", "save the drawing as a png"],
	["/mute name", "hide or unhide someone's chat"], ["/kick name", "vote to kick someone"],
	["/copy", "copy the room link"], ["/bell", "your-turn sound on or off"],
	["/next", "find another public room"], ["/leave", "back to the home screen"],
	["up  down", "recall what you typed"], ["page up  page down", "scroll the chat"]];
const HOST_HELP = [["/start  /end", "start or end the game"], ["/set", "list the room settings"],
	["/set time 60", "change a setting"], ["/words cat, dog, ...", "custom words, 10 or more"],
	["/kick name", "kick someone"], ["/ban name", "ban someone"]];
const CONFIG = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "isthatcat.json");
// Theme colours, so it matches your terminal.
const RED = 31, GREEN = 32, YELLOW = 33, BLUE = 34, DIM = 90;
const paint = (code, text) => code ? `\x1b[${code}m${text}\x1b[0m` : text;

// ------------------------------------------------------------------ canvas

const pixels = new Uint8Array(W * H);      // colour index per pixel

function pencil(color, size, x0, y0, x1, y1) {
	const r = Math.max(1, size / 2), r2 = r * r;
	const steps = Math.min(2000, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / Math.min(1, r / 2)));
	for(let i = 0; i <= steps; i++) {
		const t = steps ? i / steps : 0;
		const cx = x0 + (x1 - x0) * t, cy = y0 + (y1 - y0) * t;
		for(let y = Math.max(0, Math.ceil(cy - r)); y <= Math.min(H - 1, cy + r); y++) {
			const half = Math.sqrt(Math.max(0, r2 - (y - cy) ** 2));
			const a = Math.max(0, Math.ceil(cx - half)), b = Math.min(W - 1, Math.floor(cx + half));
			if(a <= b) pixels.fill(color, y * W + a, y * W + b + 1);
		}
	}
}

function fill(color, x, y) {
	if(!(x >= 0 && x < W && y >= 0 && y < H)) return;
	const start = Math.floor(y) * W + Math.floor(x), from = pixels[start];
	if(from === color) return;
	const stack = [start];
	while(stack.length) {
		const p = stack.pop();
		if(pixels[p] !== from) continue;
		const row = p - (p % W);
		let a = p, b = p;
		while(a > row && pixels[a - 1] === from) a--;
		while(b < row + W - 1 && pixels[b + 1] === from) b++;
		pixels.fill(color, a, b + 1);
		for(const near of [a - W, a + W]) {
			if(near < 0 || near >= W * H) continue;
			for(let q = near, end = near + b - a, open = false; q <= end; q++) {
				if(pixels[q] !== from) open = false;
				else if(!open) { stack.push(q); open = true; }
			}
		}
	}
}

function apply(cmd) {
	if(!Array.isArray(cmd) || !cmd.every(Number.isFinite) || !COLORS[cmd[1]]) return;
	if(cmd[0] === 0 && cmd.length >= 7) pencil(cmd[1], Math.min(40, cmd[2]), cmd[3], cmd[4], cmd[5], cmd[6]);
	else if(cmd[0] === 1 && cmd.length >= 4) fill(cmd[1], cmd[2], cmd[3]);
	stale = true;
}

function replay() {
	pixels.fill(0);
	stale = true;
	client?.canvas.drawCommands.forEach(apply);
}

// ------------------------------------------------------------------ state

let client = null, cols, rows, cw, ch, small = [], stale = true, dirty = true, quitting = false;
let helping = false, stacked = false, typing = false, escAt = 0, customWords = [];
let scroll = 0, history = [], recall = 0, pasting = false, firstWord = null;
let home = { row: 0, link: "", notice: "" };   // the home screen, shown while there is no client
const roll = (n) => Math.floor(Math.random() * n);
const config = { name: "", language: 0, avatar: [roll(26), roll(57), roll(51), -1], bell: true };
const muted = new Set();
let chat = [], typed = "", color = 1, size = 1, tool = "pen", last = null, keys = "";
let outbox = [], strokes = [], lastAt = 0;
const sharp = !process.env.BLOCKS && /kitty|ghostty/i.test(`${process.env.TERM} ${process.env.TERM_PROGRAM}`);
let cell = null;                           // [width, height] of a character in pixels, once the terminal says

const say = (text, tone = 0) => { chat = [...chat, { text: clean(text, 200), tone }].slice(-200); dirty = true; };
const drawing = () => client?.connected && client.canvas.canDraw && client.state === GameState.START_DRAW;
const picking = () => client?.state === GameState.USER_PICKING_WORD && client.availableWords?.length > 0;

function resize() {
	cols = process.stdout.columns || 80;
	rows = process.stdout.rows || 24;
	const tall = cell ? cell[1] / cell[0] : 2;
	const fit = (w, h) => Math.max(16, Math.floor(Math.min(w, h * tall * 4 / 3)));
	// Players and chat go beside the canvas, or under it when that makes the canvas bigger.
	const beside = fit(cols - SIDE - 3, rows - 4), under = fit(cols - 2, rows - 4 - 9);
	stacked = under > beside;
	cw = stacked ? under : beside;
	ch = Math.max(6, Math.floor(cw * 3 / 4 / tall));
	if(sharp) process.stdout.write("\x1b_Ga=d,d=A,q=2\x1b\\\x1b[2J");
	stale = dirty = true;
}

/** Average the 800x600 canvas down to the terminal, so thin lines fade instead of vanishing. */
function shrink() {
	small = new Array(cw * ch * 2);
	for(let y = 0; y < ch * 2; y++) {
		const y0 = Math.floor(y * H / (ch * 2)), y1 = Math.floor((y + 1) * H / (ch * 2));
		for(let x = 0; x < cw; x++) {
			const x0 = Math.floor(x * W / cw), x1 = Math.floor((x + 1) * W / cw);
			let r = 0, g = 0, b = 0;
			for(let py = y0; py < y1; py++) for(let px = x0; px < x1; px++) {
				const c = COLORS[pixels[py * W + px]];
				r += c[0]; g += c[1]; b += c[2];
			}
			const n = (y1 - y0) * (x1 - x0);
			small[y * cw + x] = `${Math.round(r / n)};${Math.round(g / n)};${Math.round(b / n)}`;
		}
	}
	stale = false;
}

/** The whole canvas as a kitty graphics image, scaled by the terminal to cw x ch cells. */
function picture() {
	const rgb = Buffer.allocUnsafe(W * H * 3);
	for(let i = 0, o = 0; i < pixels.length; i++) {
		const c = COLORS[pixels[i]];
		rgb[o++] = c[0]; rgb[o++] = c[1]; rgb[o++] = c[2];
	}
	const data = deflateSync(rgb, { level: 1 }).toString("base64");
	let out = "\x1b[2;2H";
	for(let i = 0; i < data.length; i += 4096) {
		const head = i ? "" : `a=T,f=24,o=z,s=${W},v=${H},i=1,p=1,c=${cw},r=${ch},C=1,q=2,`;
		out += `\x1b_G${head}m=${i + 4096 < data.length ? 1 : 0};${data.slice(i, i + 4096)}\x1b\\`;
	}
	stale = false;
	return out;
}

function wrap(text, width) {
	const out = [];
	let line = "";
	for(let word of text.split(" ")) {
		while(word.length > width) { if(line) out.push(line); line = ""; out.push(word.slice(0, width)); word = word.slice(width); }
		if(line && line.length + 1 + word.length > width) { out.push(line); line = word; }
		else line = line ? `${line} ${word}` : word;
	}
	return line ? [...out, line] : out;
}

function header() {
	const left = `${Math.max(0, client.time || 0)}s`;
	const who = clean(client.players.get(client.drawerId)?.name, 20) || "someone";
	if(!client.connected || client.userId === null) return "connecting...";
	switch(client.state) {
		case GameState.WAITING_FOR_PLAYERS: return "waiting for players...";
		case GameState.GAME_STARTING_SOON: return "starting soon...";
		case GameState.CURRENT_ROUND: return `round ${client.round}`;
		case GameState.USER_PICKING_WORD:
			return picking() ? `PICK${client.settings?.wordMode === 2 ? (firstWord === null ? " FIRST WORD" : " SECOND WORD") : ""}:  ${choices().map((w, i) => `${i + 1} ${clean(w, 30)}`).join("   ")}   ${left}`
				: `${who} is choosing a word   ${left}`;
		case GameState.START_DRAW: {
			const word = clean(client.word, 60);
			const round = `   round ${client.round}/${client.settings?.maxRounds ?? "?"}`;
			return drawing() ? `DRAW: ${word}   ${left}${round}`
				: `${word.includes("_") ? [...word].join(" ") : word}   (${word.split(" ").map((w) => w.length).join(", ")})   ${left}${round}`;
		}
		case GameState.DRAW_RESULTS: return `the word was ${clean(client.word, 60)}`;
		case GameState.GAME_RESULTS: return "game over";
		case GameState.PRIVATE_LOBBY_SETUP:
			return `room: https://skribbl.io/?${clean(client.lobbyId, 20)}${client.isHost ? "   /start  /set  /copy" : ""}`;
		default: return "";
	}
}

function playerLines(max) {
	const people = [...client.players.values()].sort((a, b) => b.score - a.score);
	const out = people.slice(0, max).map((p) => paint(p.guessed ? GREEN : p.id === client.userId ? BLUE : 0,
		`${p.id === client.drawerId ? ">" : " "} ${clean(p.name, 16).padEnd(16)} ${String(p.score ?? 0).padStart(5)} `
		+ `${muted.has(p.id) ? "muted" : p.guessed ? "ok" : p.id === client.userId ? "you" : p.id === client.ownerId ? "owner" : ""}`.padEnd(5)));
	if(people.length > max) out[max - 1] = paint(DIM, `  +${people.length - max + 1} more`.padEnd(30));
	return out;
}

function chatLines(width, max) {
	const all = chat.flatMap((c) => wrap(c.text, width).map((l) => paint(c.tone, l)));
	max = Math.max(1, max);
	scroll = Math.max(0, Math.min(scroll, all.length - max));
	return all.slice(Math.max(0, all.length - max - scroll), all.length - scroll);
}

/** The words on offer. Combination mode offers two halves, picked one after the other. */
function choices() {
	const all = client.availableWords ?? [];
	if(client.settings?.wordMode !== 2) return all;
	return firstWord === null ? all.slice(0, all.length / 2) : all.slice(all.length / 2);
}

function drawHome() {
	const [skin, eyes, mouth] = config.avatar;
	const line = (i, label, value) => ` ${home.row === i ? paint(GREEN, ">") : " "} ${label.padEnd(12)}${value}`;
	const pickable = (i, v) => home.row === i ? `< ${v} >` : `  ${v}`;
	const out = ["", paint(BLUE, "   isthatcat"), paint(DIM, "   unofficial skribbl.io client"), "",
		line(0, "name", config.name + (home.row === 0 ? "_" : "")),
		line(1, "language", pickable(1, LANGUAGES[config.language])),
		line(2, "body", pickable(2, skin + 1)), line(3, "eyes", pickable(3, eyes + 1)), line(4, "mouth", pickable(4, mouth + 1)), "",
		line(5, "play", paint(DIM, "random public room")),
		line(6, "create", paint(DIM, "your own private room")),
		line(7, "join", home.link || home.row === 7 ? home.link + (home.row === 7 ? "_" : "") : paint(DIM, "paste a room link")), "",
		paint(YELLOW, `   ${home.notice}`), "",
		paint(DIM, "   up/down move   left/right change   enter go   esc quit")];
	process.stdout.write(`\x1b[?2026h\x1b[H${out.slice(0, rows).map((l) => `\x1b[0m${l}\x1b[K`).join("\r\n")}\x1b[J\x1b[?2026l`);
	dirty = false;
}

function drawHelp() {
	const list = (rows) => rows.map(([keys, what]) => `   ${paint(BLUE, keys.padEnd(22))}${what}`);
	const help = client.isHost ? HELP.filter(([keys]) => keys !== "/kick name") : HELP;
	const out = [` ${header().slice(0, cols - 2)}`, "", ...list(help),
		...(client.isHost ? ["", "   your room", ...list(HOST_HELP)] : []), "", paint(DIM, "   press any key to go back")];
	process.stdout.write(`\x1b[?2026h\x1b[H${out.slice(0, rows).map((l) => `\x1b[0m${l}\x1b[K`).join("\r\n")}\x1b[J\x1b[?2026l`);
	dirty = false;
}

/** Opening and closing both redraw everything, because the canvas image sits on top of text. */
function showHelp(on) {
	helping = on;
	resize();
}

function render() {
	if(!client) return drawHome();
	if(helping) return drawHelp();
	const image = sharp && stale ? picture() : "";
	if(!sharp && stale) shrink();
	let side = [];
	const panel = cols - cw - 3;               // all the space beside the canvas
	if(!stacked) {
		side = playerLines(Math.max(2, ch - 6));
		side.push(paint(DIM, "─".repeat(panel)));
		side.push(...chatLines(panel, ch - side.length));
	}
	const urgent = client.state === GameState.START_DRAW && client.time <= 10;
	const out = [`\x1b[H\x1b[0m ${paint(urgent ? RED : 0, header().slice(0, cols - 2))}\x1b[K`];
	for(let y = 0; y < ch; y++) {
		let line = sharp ? `\x1b[${cw + 2}G` : " ", prev = "";
		for(let x = 0; x < cw && !sharp; x++) {
			const pair = `\x1b[38;2;${small[y * 2 * cw + x]};48;2;${small[(y * 2 + 1) * cw + x]}m`;
			if(pair !== prev) line += prev = pair;
			line += "▀";
		}
		out.push(`${line}\x1b[0m ${side[y] ?? ""}\x1b[K`);
	}
	const share = client.state === GameState.START_DRAW ? Math.min(1, client.time / (client.settings?.maxDrawTime || 80)) : 0;
	out.push(` ${paint(share > 0.5 ? GREEN : share > 0.2 ? YELLOW : RED, "━".repeat(Math.max(0, Math.round(cw * share))))}\x1b[K`);
	const entry = `${typed}_`.slice(-(cols - 10));
	const letters = client.state === GameState.START_DRAW && client.word !== "???" ? client.word?.length : 0;
	const count = typed && letters && !typed.startsWith("/") ? paint(DIM, `   ${typed.length}/${letters}`) : "";
	if(drawing()) {
		out.push(" " + COLORS.map(([r, g, b], i) =>
			`\x1b[48;2;${r};${g};${b};38;2;${r + g + b > 380 ? "0;0;0" : "255;255;255"}m${i === color ? "<>" : "  "}`).join("")
			+ `\x1b[0m  ${tool}${tool === "fill" ? "" : ` ${size + 1}/${SIZES.length}`}\x1b[K`);
		out.push((typing ? ` chat: ${entry}`
			: paint(DIM, " p pen  e eraser  f fill  u undo  x clear  scroll: size  arrows: colour  t chat  esc leave".slice(0, cols - 1))) + "\x1b[K");
	} else {
		out.push(` ${picking() ? "press a number to pick your word" : `guess: ${entry}${count}`}\x1b[K`);
		out.push(paint(DIM, " enter to send   /help for commands   esc leave") + "\x1b[K");
	}
	if(stacked) {
		const height = rows - out.length, people = playerLines(height), talk = chatLines(cols - 35, height);
		for(let y = 0; y < height; y++) out.push(`${people[y] ?? ""}\x1b[0m\x1b[33G${talk[y] ?? ""}\x1b[K`);
	}
	// Synchronised update, so the terminal never shows half a frame.
	process.stdout.write(`\x1b[?2026h${out.slice(0, rows).join("\r\n")}\x1b[J${image}\x1b[?2026l`);
	dirty = false;
}

// ------------------------------------------------------------------ input

function push(cmd) {
	outbox.push(cmd);
	apply(cmd);
	dirty = true;
}

/** The server takes at most 8 draw commands per message. */
function flush() {
	if(!outbox.length) return;
	if(drawing()) client.canvas.draw(outbox.splice(0, 8));
	else outbox = [];
}

function undo() {
	while(outbox.length) flush();
	const start = strokes.pop();
	if(start === undefined) return;
	if(start === 0) client.canvas.clear();
	else {
		client.canvas.drawCommands.splice(start);
		client.sendPacket(Packets.UNDO, start);
	}
	replay();
}

function mouse(button, mx, my, up) {
	if(button & 64) {
		if(!drawing() && !up) scroll = Math.max(0, scroll + (button & 1 ? -2 : 2));
		if(drawing() && !up) size = Math.max(0, Math.min(SIZES.length - 1, size + (button & 1 ? -1 : 1)));
		return;
	}
	// With pixel reporting on, positions are pixels, otherwise they are 1-based cells.
	const fx = cell ? mx / cell[0] - 1 : mx - 1.5, fy = cell ? my / cell[1] - 1 : my - 1.5;
	const right = (button & 3) === 2, ink = right || tool === "eraser" ? 0 : color;     // right button erases
	const filling = tool === "fill";
	if((button & 3) === 3 || !drawing()) { last = null; return; }
	const press = !up && !(button & 32);
	const cx = Math.floor(fx), cy = Math.floor(fy);
	if(cy === ch + 1) {
		if(press && cx >= 0 && cx < COLORS.length * 2) { color = cx >> 1; if(tool === "eraser") tool = "pen"; }
	} else if(fx >= 0 && fx < cw && fy >= 0 && fy < ch) {
		const here = [Math.round(fx * W / cw), Math.round(fy * H / ch)];
		if((button & 3) === 1) {                   // middle click picks up a colour
			if(press) color = pixels[Math.min(H - 1, here[1]) * W + Math.min(W - 1, here[0])];
		} else if(press) {
			strokes.push(client.canvas.drawCommands.length + outbox.length);
			push(filling ? [1, ink, ...here] : [0, ink, SIZES[size], ...here, ...here]);
			last = filling ? null : here;
			lastAt = performance.now();
		} else if(last && (up || performance.now() - lastAt >= 7) && (last[0] !== here[0] || last[1] !== here[1])) {
			// At most ~140 segments a second, which the server's limit can keep up with.
			push([0, ink, SIZES[size], ...last, ...here]);
			last = here;
			lastAt = performance.now();
		}
	} else last = null;
	if(up) last = null;
}

const settingText = (name, value) =>
	(name === "mode" ? MODES[value] : name === "language" ? LANGUAGES[value] : undefined) ?? String(Number(value));

function saveConfig() {
	try {
		mkdirSync(dirname(CONFIG), { recursive: true });
		writeFileSync(CONFIG, JSON.stringify(config, null, 2) + "\n");
	} catch { /* only a convenience, the game works without it */ }
}

/** Writes the canvas as a palette PNG. */
function save() {
	const chunk = (type, data) => {
		const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8);
		out.writeUInt32BE(data.length);
		body.copy(out, 4);
		out.writeUInt32BE(crc32(body), body.length + 4);
		return out;
	};
	const head = Buffer.alloc(13);
	head.writeUInt32BE(W, 0);
	head.writeUInt32BE(H, 4);
	head.set([8, 3, 0, 0, 0], 8);
	const raw = Buffer.alloc((W + 1) * H);     // each row starts with filter type 0
	for(let y = 0; y < H; y++) raw.set(pixels.subarray(y * W, (y + 1) * W), y * (W + 1) + 1);
	const png = Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", head),
		chunk("PLTE", Buffer.from(COLORS.flat())), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
	const word = /^[\p{L}\p{N} -]+$/u.test(client.word ?? "") ? client.word.replaceAll(" ", "-") : "drawing";
	const pictures = join(homedir(), "Pictures"), dir = existsSync(pictures) ? pictures : process.cwd();
	const file = join(dir, `skribbl-${word}-${Date.now()}.png`);
	try { writeFileSync(file, png, { flag: "wx" }); say(`saved ${file}`, GREEN); }
	catch(e) { say(`couldn't save: ${e.message}`, RED); }
}

/** Finds one player by the start of their name. */
function find(name) {
	const all = [...client.players.values()].filter((p) => p.id !== client.userId);
	const low = name.toLowerCase();
	const exact = all.filter((p) => String(p.name).toLowerCase() === low);
	const hits = exact.length ? exact : all.filter((p) => low && String(p.name).toLowerCase().startsWith(low));
	if(hits.length === 1) return hits[0];
	say(hits.length ? `more than one player matches '${name}'` : `no player called '${name}'`, YELLOW);
}

function command(text) {
	const [, name, rest] = /^\/(\S*)\s*(.*)$/.exec(text);
	const host = () => client.isHost || say("only the room's owner can do that", YELLOW);
	const lobby = () => client.state === GameState.PRIVATE_LOBBY_SETUP || say("that only works before the game starts", YELLOW);
	switch(name) {
		case "help": return showHelp(true);
		case "like": case "dislike":
			if(client.state !== GameState.START_DRAW || drawing()) return say("there's no drawing to rate right now", YELLOW);
			return client.vote(name === "like" ? 1 : 0);
		case "mute": {
			const p = find(rest);
			if(!p) return;
			if(!muted.delete(p.id)) muted.add(p.id);
			return say(`${p.name} is ${muted.has(p.id) ? "muted" : "unmuted"}`, DIM);
		}
		case "kick": {
			const p = find(rest);
			return p && (client.isHost ? p.kick() : p.votekick());
		}
		case "ban": {
			const p = host() && find(rest);
			return p && p.ban();
		}
		case "end":
			return host() && (client.state === GameState.PRIVATE_LOBBY_SETUP ? say("no game is running", YELLOW) : client.endGame());
		case "save": return save();
		case "bell":
			config.bell = !config.bell;
			saveConfig();
			return say(`bell is ${config.bell ? "on" : "off"}`, DIM);
		case "leave": return leave();
		case "next": leave(); return connect();
		case "copy": {
			const link = `https://skribbl.io/?${clean(client.lobbyId, 20)}`;
			process.stdout.write(`\x1b]52;c;${Buffer.from(link).toString("base64")}\x07`);
			return say(`copied ${link}`, DIM);
		}
		case "set": {
			let [key, value = ""] = rest.toLowerCase().split(/\s+/);
			const found = Object.hasOwn(SETTINGS, key) ? SETTINGS[key] : null;
			if(!key) {
				for(const [k, [, field, about]] of Object.entries(SETTINGS)) say(`${k} ${settingText(k, client.settings[field])}  (${about})`, DIM);
				return;
			}
			if(!found) return say(`settings are: ${Object.keys(SETTINGS).join(", ")}`, YELLOW);
			const names = key === "mode" ? MODES : key === "language" ? LANGUAGES : null;
			if(names) value = String(names.indexOf(value));
			if(value === "-1") return say(`${key} can be: ${names.join(", ")}`, YELLOW);
			const [id] = found, low = SettingsMinValue[id], high = SettingsMaxValue[id];
			if(!/^\d+$/.test(value) || +value < low || +value > high) return say(`${key} goes from ${low} to ${high}`, YELLOW);
			return host() && lobby() && client.updateSetting(id, value);
		}
		case "words": {
			const words = rest.split(",").map((w) => w.trim()).filter(Boolean);
			if(words.length < 10) return say("skribbl needs at least 10 words, split by commas", YELLOW);
			customWords = words;
			return say(`${words.length} custom words ready. /set custom 1 uses only these`, DIM);
		}
		case "start":
			if(!host() || !lobby()) return;
			client.startGame(customWords).then((e) => {
				if(e !== "OK") say(e.reason === 100 ? "skribbl is about to restart, try again soon" : "you need at least 2 players", YELLOW);
			}).catch(() => {});
			return;
		default: say(`no command called /${name}, try /help`, YELLOW);
	}
}

function submit() {
	const text = clean(typed, 2000).trim();
	typed = "";
	typing = false;
	if(text) history = [...history.filter((h) => h !== text), text].slice(-50);
	recall = history.length;
	scroll = 0;
	if(text.startsWith("/")) command(text);
	else if(text) client.sendMessage(text.slice(0, 100));
}

function key(c) {
	const write = () => {
		if(pasting && (c === "\r" || c === "\n")) typed += " ";
		else if(c === "\r" || c === "\n") submit();
		else if(c === "\x7f" || c === "\b") typed = [...typed].slice(0, -1).join("");
		else if(clean(c) && typed.length < (typed.startsWith("/words") ? 2000 : 100)) typed += c;
	};
	if(typing) return write();
	if(picking()) {
		const i = "12345".indexOf(c);
		if(i < 0 || i >= choices().length) return;
		if(client.settings?.wordMode !== 2) client.selectWord(i);
		else if(firstWord === null) firstWord = i;
		else client.sendPacket(Packets.SELECT_WORD, [firstWord, i]);
	} else if(drawing()) {
		if(c === "[") size = Math.max(0, size - 1);
		else if(c === "]") size = Math.min(SIZES.length - 1, size + 1);
		else if(c === "p" || c === "b") tool = "pen";
		else if(c === "e") tool = "eraser";
		else if(c === "f") tool = "fill";
		else if(c === "u") undo();
		else if(c === "x") { outbox = []; strokes = []; client.canvas.clear(); replay(); }
		else if(c === "t" || c === "/") { typing = true; typed = c === "/" ? "/" : ""; }
	} else write();
}

/** Arrow and page keys. */
function special(name) {
	const step = { up: -1, left: -1, down: 1, right: 1 }[name] ?? 0;
	if(!client) {
		if(name === "up" || name === "down") home.row = (home.row + step + 8) % 8;
		else if(home.row === 1) config.language = (config.language + step + LANGUAGES.length) % LANGUAGES.length;
		else if(home.row >= 2 && home.row <= 4) {
			const i = home.row - 2, n = [26, 57, 51][i];
			config.avatar[i] = (config.avatar[i] + step + n) % n;
		}
	} else if(name === "pageup" || name === "pagedown") scroll = Math.max(0, scroll + (name === "pageup" ? 5 : -5));
	else if(drawing() && !typing) {
		if(name === "left" || name === "right") color = (color + step + COLORS.length) % COLORS.length;
		else size = Math.max(0, Math.min(SIZES.length - 1, size - step));
	} else if(name === "up" || name === "down") {
		recall = Math.max(0, Math.min(history.length, recall + step));
		typed = history[recall] ?? "";
	}
}

function homeKey(c) {
	const enter = c === "\r" || c === "\n";
	const edit = (text, max) => c === "\x7f" || c === "\b" ? [...text].slice(0, -1).join("") : clean(c) && text.length < max ? text + c : text;
	if(!enter) {
		home.notice = "";
		if(home.row === 0) config.name = edit(config.name, 20);
		if(home.row === 7) home.link = edit(home.link, 60);
	} else if(pasting) return;
	else if(home.row > 0 && home.row < 5) home.row++;
	else if(!config.name.trim()) { home.row = 0; home.notice = "pick a name first"; }
	else if(home.row === 0) { home.row = 5; home.notice = ""; }
	else if(home.row === 5) connect();
	else if(home.row === 6) connect({ create: true });
	else {
		const code = roomCode(home.link.trim());
		if(code) connect({ code });
		else home.notice = "that doesn't look like a room link";
	}
}

/** Esc drops what you're typing first. Leaving takes a second press, so a slip can't end your game. */
function escape() {
	if(helping) showHelp(false);
	else if(!client) quit();
	else if(typing || typed) { typing = false; typed = ""; }
	else if(Date.now() - escAt < 2000 || client.userId === null) leave();
	else { escAt = Date.now(); say("press esc again to leave", YELLOW); }
}

function input(data) {
	keys += data;
	while(keys && !quitting) {
		const m = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(keys);
		if(m) { keys = keys.slice(m[0].length); mouse(+m[1], +m[2], +m[3], m[4] === "m"); continue; }
		const size = /^\x1b\[6;(\d+);(\d+)t/.exec(keys);
		if(size) {
			keys = keys.slice(size[0].length);
			if(sharp && +size[1] && +size[2]) { cell = [+size[2], +size[1]]; process.stdout.write("\x1b[?1016h"); resize(); }
			continue;
		}
		if(keys === "\x1b") { keys = ""; escape(); break; }
		if(/^\x1b\[<?[\d;]*$/.test(keys)) break;      // half a sequence, wait for the rest
		const named = /^\x1b(?:\[|O)(?:([ABCD])|(5|6|200|201)~)/.exec(keys);
		if(named) {
			keys = keys.slice(named[0].length);
			if(named[2]?.startsWith("20")) pasting = named[2] === "200";
			else if(helping) showHelp(false);
			else special({ A: "up", B: "down", C: "right", D: "left", 5: "pageup", 6: "pagedown" }[named[1] ?? named[2]]);
			continue;
		}
		if(keys[0] === "\x1b") { keys = keys.replace(/^\x1b(\[[\d;?]*.|O.|.)/s, ""); continue; }
		const c = String.fromCodePoint(keys.codePointAt(0));
		keys = keys.slice(c.length);
		if(c === "\x03") return quit();
		if(helping) showHelp(false);
		else if(!client) homeKey(c);
		else if(client.connected && client.userId !== null) key(c);
	}
	dirty = true;
}

function quit(why = "") {
	if(quitting) return;
	quitting = true;
	process.stdout.write((sharp ? "\x1b_Ga=d,d=A,q=2\x1b\\\x1b[?1016l" : "") + "\x1b[?1002l\x1b[?1006l\x1b[?2004l\x1b[?7h\x1b[?25h\x1b[?1049l");
	process.stdin.setRawMode(false);
	if(why) process.stderr.write(why + "\n");
	hangUp(client);
	setTimeout(() => process.exit(why ? 1 : 0), 150);
}

// ------------------------------------------------------------------ rooms

const roomCode = (text) => /^(?:(?:https?:\/\/)?(?:www\.)?skribbl\.io\/\?)?([A-Za-z0-9_-]{4,16})$/.exec(text)?.[1];

function hangUp(c) {
	if(!c) return;
	if(c.socket) { try { c.disconnect(); } catch { /* already gone */ } }
	else {
		// Still looking for a server: hang up as soon as there is a connection to close.
		const wait = setInterval(() => { if(c.socket) { clearInterval(wait); hangUp(c); } }, 50);
		setTimeout(() => clearInterval(wait), 20000);
	}
}

/** Back to the home screen. */
function leave(why = "") {
	const old = client;
	client = null;
	hangUp(old);
	helping = false;
	home.notice = why;
	home.row = 5;
	typed = "";
	typing = false;
	resize();
}

function connect({ code, create = false } = {}) {
	config.name = clean(config.name, 20).trim();
	saveConfig();
	chat = []; muted.clear(); customWords = []; outbox = []; strokes = [];
	typed = ""; typing = false; scroll = 0; home.notice = ""; firstWord = null;
	pixels.fill(0);
	const me = client = new Client({
		name: config.name,
		avatar: [...config.avatar],
		language: config.language,
		lobbyCode: code,
		createPrivateRoom: create,
		serverUrl: process.env.TEST_SERVER,     // for local tests against a fake server
		httpHeaders: { "User-Agent": "isthatcat/0.1 (unofficial terminal client, played by hand)" }
	});
	// A room we already left may still send events. Ignore those.
	const on = (event, fn) => me.on(event, (...args) => { if(client === me) fn(...args); });
	setTimeout(() => { if(client === me && me.userId === null) leave("skribbl didn't answer, try again"); }, 15000);

	on("connect", () => { replay(); say("you're in. /help shows commands", GREEN); });
	on("playerJoin", (p) => say(`${p.name} joined`, GREEN));
	on("playerLeave", ({ player, reason }) => {
		muted.delete(player.id);
		say(`${player.name} ${["left", "was kicked", "was banned"][reason] ?? "left"}`, RED);
	});
	on("text", ({ player, msg }) => { if(!muted.has(player.id)) say(`${player.name}: ${msg}`); });
	on("playerGuessed", ({ player }) => say(`${player.name} guessed it!`, GREEN));
	on("closeWord", (word) => say(`'${word}' is close!`, YELLOW));
	on("vote", ({ player, vote }) => say(`${player.name} ${vote ? "liked" : "disliked"} the drawing`, vote ? GREEN : RED));
	on("newOwner", ({ player }) => say(`${player.name} owns the room now`, BLUE));
	on("votekick", (v) => say(`${v.voter.name} voted to kick ${v.votee.name} (${v.currentVotes}/${v.requiredVotes})`, YELLOW));
	on("draw", (cmds) => cmds.forEach(apply));
	on("clearCanvas", replay);
	on("undo", replay);
	on("stateUpdate", (s) => {
		if([GameState.USER_PICKING_WORD, GameState.START_DRAW].includes(s.state)) { typing = false; if(me.canvas.canDraw) typed = ""; }
		if(s.state === GameState.USER_PICKING_WORD) {
			firstWord = null;
			if(helping && me.canvas.canDraw) showHelp(false);     // your turn to pick
			if(me.canvas.canDraw && config.bell) process.stdout.write("\x07");
		}
		if(s.state === GameState.START_DRAW) { strokes = []; outbox = []; last = null; tool = "pen"; color = 1; replay(); }
		if(s.state === GameState.DRAW_RESULTS) say(`the word was ${s.word}`, BLUE);
		if(s.state === GameState.GAME_RESULTS) {
			say("game over", BLUE);
			const all = [...me.players.values()].sort((a, b) => b.score - a.score);
			for(const p of all.slice(0, 3)) {
				const place = 1 + all.findIndex((q) => q.score === p.score);     // ties share a place
				say(`${place}. ${p.name}  ${p.score}`, place === 1 ? YELLOW : 0);
			}
		}
	});
	on("packet", ({ id, data }) => {
		if(id === Packets.UPDATE_SETTINGS) {
			const name = Object.keys(SETTINGS).find((k) => SETTINGS[k][0] === data.id);
			if(name) say(`${name} is now ${settingText(name, data.val)}`, BLUE);
		}
		if(id === Packets.UPDATE_GAME_STATE && data.id === GameState.DRAW_RESULTS && Array.isArray(data.data?.scores)) {
			// Flat list of player id, new score, points won this turn.
			const list = data.data.scores, won = [];
			for(let i = 0; i + 2 < list.length; i += 3) {
				const p = me.players.get(list[i]);
				if(!p) continue;
				p.score = list[i + 1];
				if(list[i + 2] > 0) won.push([p.name, list[i + 2]]);
			}
			if(won.length) say(won.sort((a, b) => b[1] - a[1]).map(([n, s]) => `${n} +${s}`).join(", "), BLUE);
		}
		if(id === Packets.SPAM_DETECTED) say("slow down, skribbl thinks that's spam", YELLOW);
		dirty = true;
	});
	on("disconnect", (d) => leave(JOIN_ERRORS[d.joinErr]
		?? ({ 1: "you were kicked", 2: "you were banned from that room" })[d.reason] ?? "the connection closed"));
	resize();
}

// ------------------------------------------------------------------ start

const args = process.argv.slice(2);
const [name, where] = args;
const code = where && where !== "--new" ? roomCode(where) : undefined;
if(name?.startsWith("-") || args.length > 2 || (where && where !== "--new" && !code)) {
	console.error("usage: isthatcat [name] [https://skribbl.io/?CODE | --new]");
	process.exit(2);
}
if(!process.stdin.isTTY || !process.stdout.isTTY) {
	console.error("run this in a terminal");
	process.exit(2);
}
try {
	const saved = JSON.parse(readFileSync(CONFIG, "utf8"));
	if(typeof saved.name === "string") config.name = clean(saved.name, 20);
	if(LANGUAGES[saved.language]) config.language = saved.language;
	if(typeof saved.bell === "boolean") config.bell = saved.bell;
	if(Array.isArray(saved.avatar) && [26, 57, 51].every((n, i) => Number.isInteger(saved.avatar[i]) && saved.avatar[i] >= 0 && saved.avatar[i] < n))
		config.avatar = [...saved.avatar.slice(0, 3), -1];
} catch { /* first run */ }

console.log = () => {};                    // the library logs odd packets, which would tear the screen
process.on("unhandledRejection", (e) => {
	if(client && client.userId === null) leave(`couldn't connect: ${clean(e?.message ?? e, 100)}`);
});
process.on("uncaughtException", (e) => quit(`crashed: ${clean(e?.stack ?? e, 600)}`));
for(const s of ["SIGTERM", "SIGHUP"]) process.on(s, () => quit());

process.stdin.setRawMode(true);
process.stdin.setEncoding("utf8");
process.stdin.on("data", input);
process.stdout.on("resize", () => { resize(); if(sharp) process.stdout.write("\x1b[16t"); });
process.stdout.write("\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[?1002h\x1b[?1006h\x1b[?2004h" + (sharp ? "\x1b[16t" : ""));
if(name) {
	config.name = name;
	connect({ code, create: where === "--new" });
} else {
	home.row = config.name ? 5 : 0;
	resize();
}
setInterval(flush, 50);
setInterval(() => { if(dirty && !quitting && !process.stdout.writableNeedDrain) render(); }, 16);
setInterval(() => { dirty = true; }, 500);
