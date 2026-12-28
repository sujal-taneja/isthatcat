#!/usr/bin/env node
// Unofficial skribbl.io client for the terminal, played by hand.
//
//   isthatcat                                    home screen
//   isthatcat sujal                              join a random public room
//   isthatcat sujal https://skribbl.io/?AbC123   join a friend's room
//   isthatcat sujal --new                        make a private room
//
// In kitty and Ghostty the canvas is a real image. Elsewhere, or with BLOCKS=1, it is coloured blocks.
import { apply, replay } from "./canvas.ts";
import { Room, type RoomEvent, type RoomListener, roomCode, STATE } from "./connection.ts";
import { flush, listen, settingText } from "./input.ts";
import { render, resize, showHelp } from "./screen.ts";
import { BLUE, clean, config, GREEN, loadConfig, RED, saveConfig, say, sharp, ui, YELLOW } from "./state.ts";

/** Back to the home screen. */
function leave(why = "") {
	const old = ui.room;
	ui.room = null;
	old?.close();
	ui.helping = false;
	ui.home.notice = why;
	ui.home.row = 5;
	ui.typed = "";
	ui.typing = false;
	resize();
}

function connect({ code, create = false }: { code?: string; create?: boolean } = {}) {
	config.name = clean(config.name, 20).trim();
	saveConfig();
	ui.chat = []; ui.muted.clear(); ui.customWords = []; ui.outbox = []; ui.strokes = [];
	ui.typed = ""; ui.typing = false; ui.scroll = 0; ui.home.notice = ""; ui.firstWord = null;
	replay([]);
	const room = ui.room = new Room();
	// A room we already left may still send events. Ignore those.
	const on = <E extends RoomEvent>(event: E, fn: RoomListener<E>) =>
		room.on(event, ((...args: Parameters<RoomListener<E>>) => { if(ui.room === room) fn(...args); }) as any);
	setTimeout(() => { if(ui.room === room && room.me === null) leave("skribbl didn't answer, try again"); }, 15000);

	on("joined", () => {
		replay(room.strokes);
		say("you're in. /help shows commands", GREEN);
		// With a code it doesn't know, skribbl quietly picks a public room instead.
		if(code && room.id !== code) say("that room doesn't exist, so skribbl put you in another one", YELLOW);
	});
	on("playerJoined", (p) => say(`${p.name} joined`, GREEN));
	on("playerLeft", (p, reason) => {
		ui.muted.delete(p.id);
		say(`${p.name} ${["left", "was kicked", "was banned"][reason] ?? "left"}`, RED);
	});
	on("chat", (p, text) => { if(!ui.muted.has(p.id)) say(`${p.name}: ${text}`); });
	on("guessed", (p) => say(`${p.name} guessed it!`, GREEN));
	on("close", (word) => say(`'${word}' is close!`, YELLOW));
	on("rated", (p, like) => say(`${p.name} ${like ? "liked" : "disliked"} the drawing`, like ? GREEN : RED));
	on("owner", (p) => say(`${p.name} owns the room now`, BLUE));
	on("voteKick", (from, to, votes, needed) => say(`${from.name} voted to kick ${to.name} (${votes}/${needed})`, YELLOW));
	on("setting", (name, value) => say(`${name} is now ${settingText(name, value)}`, BLUE));
	on("startError", (id) => say(id === 100 ? "skribbl is about to restart, try again soon" : "you need at least 2 players", YELLOW));
	on("spam", () => say("slow down, skribbl thinks that's spam", YELLOW));
	on("draw", (commands) => commands.forEach(apply));
	on("redraw", () => replay(room.strokes));
	on("turnOver", (won) => {
		say(`the word was ${room.word}`, BLUE);
		if(won.length) say(won.map((w) => `${w.player.name} +${w.points}`).join(", "), BLUE);
	});
	on("state", (state) => {
		if(state === STATE.PICKING || state === STATE.DRAWING) { ui.typing = false; if(room.isDrawer) ui.typed = ""; }
		if(state === STATE.PICKING) {
			ui.firstWord = null;
			if(ui.helping && room.isDrawer) showHelp(false);     // your turn to pick
			if(room.isDrawer && config.bell) process.stdout.write("\x07");
		}
		if(state === STATE.DRAWING) { ui.strokes = []; ui.outbox = []; ui.last = null; ui.tool = "pen"; ui.color = 1; replay(room.strokes); }
		if(state === STATE.GAME_OVER) {
			say("game over", BLUE);
			const all = [...room.players.values()].sort((a, b) => b.score - a.score);
			for(const p of all.slice(0, 3)) {
				const place = 1 + all.findIndex((q) => q.score === p.score);     // ties share a place
				say(`${place}. ${p.name}  ${p.score}`, place === 1 ? YELLOW : 0);
			}
		}
	});
	on("change", () => { ui.dirty = true; });
	on("closed", (why) => leave(why));
	resize();
	room.open({ name: config.name, avatar: config.avatar, language: config.language, code, create,
		server: process.env.TEST_SERVER })     // for local tests against a fake server
		.catch((e) => { if(ui.room === room) leave(`couldn't connect: ${clean(e.message, 100)}`); });
}

let quitting = false;
function quit(why = "") {
	if(quitting) return;
	quitting = true;
	process.stdout.write((sharp ? "\x1b_Ga=d,d=A,q=2\x1b\\\x1b[?1016l" : "") + "\x1b[?1002l\x1b[?1006l\x1b[?2004l\x1b[?7h\x1b[?25h\x1b[?1049l");
	process.stdin.setRawMode(false);
	if(why) process.stderr.write(why + "\n");
	ui.room?.close();
	setTimeout(() => process.exit(why ? 1 : 0), 150);
}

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
loadConfig();

process.on("uncaughtException", (e) => quit(`crashed: ${clean(e?.stack ?? e, 600)}`));
for(const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => quit());

listen({ connect, leave, quit });
process.stdout.on("resize", () => { resize(); if(sharp) process.stdout.write("\x1b[16t"); });
process.stdout.write("\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[?1002h\x1b[?1006h\x1b[?2004h" + (sharp ? "\x1b[16t" : ""));
if(name) {
	config.name = name;
	connect({ code, create: where === "--new" });
} else {
	ui.home.row = config.name ? 5 : 0;
	resize();
}
setInterval(flush, 50);
setInterval(() => { if(ui.dirty && !quitting && !process.stdout.writableNeedDrain) render(); }, 16);
setInterval(() => { ui.dirty = true; }, 500);
