// Talks to a skribbl.io room: joins it, keeps track of what's going on, and sends what you do.
// The packet numbers were worked out with help from https://github.com/Skribblers/skribbler
import { EventEmitter } from "node:events";
import { io } from "socket.io-client";

const AGENT = "isthatcat/0.1 (unofficial terminal client, played by hand)";

export const STATE = { WAITING: 0, STARTING: 1, ROUND: 2, PICKING: 3, DRAWING: 4, TURN_OVER: 5, GAME_OVER: 6, LOBBY: 7 };

// Both lists are in skribbl's own order, so the position is the id.
export const SETTINGS = ["language", "players", "time", "rounds", "choices", "hints", "mode", "custom"];
export const LANGUAGES = ["english", "german", "bulgarian", "czech", "danish", "dutch", "finnish", "french",
	"estonian", "greek", "hebrew", "hungarian", "italian", "japanese", "korean", "latvian", "macedonian",
	"norwegian", "portuguese", "polish", "romanian", "russian", "serbian", "slovakian", "spanish", "swedish",
	"tagalog", "turkish"];

// Packets we send. The ones we receive are the keys of RECEIVE below.
const SEND = { KICK: 3, BAN: 4, VOTE_KICK: 5, RATE: 8, SETTING: 12, PICK: 18, DRAW: 19, CLEAR: 20, UNDO: 21,
	START: 22, END: 23, CHAT: 30 };

const list = (value) => Array.isArray(value) ? value : [];

/**
 * Events: joined, playerJoined, playerLeft, chat, guessed, close, rated, owner, voteKick, setting, state,
 * draw, redraw, turnOver, startError, spam, closed, and change after anything at all.
 */
export class Room extends EventEmitter {
	id = "";
	me = null;                   // ids of you, the owner and whoever is drawing
	owner = null;
	drawer = null;
	players = new Map();         // id -> { id, name, score, guessed }
	settings = {};
	state = null;
	round = 0;
	word = "";                   // letters you don't know yet are underscores
	choices = [];                // the words you can pick from
	strokes = [];                // every draw command in the current drawing
	#ends = 0;
	#socket = null;
	#stop = new AbortController();

	get connected() { return this.#socket?.connected ?? false; }
	get isOwner() { return this.me !== null && this.me === this.owner; }
	get isDrawer() { return this.me !== null && this.me === this.drawer; }
	get time() { return Math.max(0, Math.ceil((this.#ends - performance.now()) / 1000)); }
	set time(seconds) { this.#ends = performance.now() + (Number(seconds) || 0) * 1000; }

	/** Joins the room with that code, a new private room, or any public room. */
	async open({ name, avatar, language = 0, code, create = false, server }) {
		const options = { transports: ["websocket"], reconnection: false, extraHeaders: { "User-Agent": AGENT } };
		if(!server) {
			const reply = await fetch("https://skribbl.io/api/play", {
				method: "POST",
				headers: { "User-Agent": AGENT },
				body: new URLSearchParams(code ? { id: code } : { lang: language }),
				signal: this.#stop.signal
			});
			if(!reply.ok) throw Error(reply.status === 503 ? "skribbl is busy or down" : `skribbl answered ${reply.status}`);
			// It answers with an address like https://server3.skribbl.io:5003, where the port is really a path.
			const url = new URL(await reply.text());
			server = `${url.protocol}//${url.hostname}`;
			options.path = `/${url.port}`;
		}
		if(this.#stop.signal.aborted) return;

		const socket = this.#socket = io(server, options);
		let error, reason;
		socket.on("connect", () => socket.emit("login",
			{ join: code ?? (create ? 0 : ""), create: create ? 1 : 0, name, lang: String(language), avatar }));
		socket.on("joinerr", (id) => { error = id; });
		socket.on("reason", (id) => { reason = id; });
		socket.on("disconnect", () => this.emit("closed", { error, reason }));
		socket.on("connect_error", () => this.emit("closed", {}));
		socket.on("data", (packet) => {
			if(packet?.data === null) return;
			RECEIVE[packet?.id]?.(this, packet.data ?? {});
			this.emit("change");
		});
	}

	/** Leaves, even when it is still connecting. */
	close() {
		this.#stop.abort();
		this.#socket?.disconnect();
	}

	#send(id, data) { if(this.connected) this.#socket.emit("data", { id, data }); }

	chat(text) { this.#send(SEND.CHAT, text); }
	rate(like) { this.#send(SEND.RATE, like ? 1 : 0); }
	/** One position in choices, or a pair of them in combination mode. */
	pick(choice) { this.#send(SEND.PICK, choice); }
	/** The owner kicks, everyone else votes to. */
	kick(player) { this.#send(this.isOwner ? SEND.KICK : SEND.VOTE_KICK, player.id); }
	ban(player) { this.#send(SEND.BAN, player.id); }
	set(name, value) { this.#send(SEND.SETTING, { id: String(SETTINGS.indexOf(name)), val: String(value) }); }
	start(words = []) { this.#send(SEND.START, words.join(", ")); }
	end() { this.#send(SEND.END); }

	/** The server ignores more than 8 commands at once. */
	draw(commands) {
		this.strokes.push(...commands);
		this.#send(SEND.DRAW, commands);
	}

	/** Goes back to the first `length` commands. */
	undo(length) {
		this.strokes.length = Math.min(length, this.strokes.length);
		if(length) this.#send(SEND.UNDO, length);
		else this.#send(SEND.CLEAR);
	}
}

const player = ({ id, name, score, guessed }) => ({ id, name: String(name ?? ""), score: score || 0, guessed: Boolean(guessed) });

/** Fills in letters, given as [position, letter]. */
function reveal(room, hints) {
	const letters = [...room.word];
	for(const [at, letter] of list(hints)) if(at < letters.length) letters[at] = letter;
	room.word = letters.join("");
}

/** A turn began: the drawer gets the word, everyone else gets how long each part of it is. */
function begin(room, { id, word, hints, drawCommands } = {}) {
	room.drawer = id;
	room.choices = [];
	room.strokes = list(drawCommands);
	if(typeof word === "string") { room.word = word; return; }
	room.word = list(word).map((length) => "_".repeat(length)).join(" ") || "???";     // ??? in hidden mode
	reveal(room, hints);
}

const resetScores = (room) => { for(const p of room.players.values()) p.score = 0; };

const ENTER = {
	[STATE.ROUND](room, round) {
		room.round = round + 1;
		room.drawer = null;
		if(room.round === 1) resetScores(room);
	},
	[STATE.PICKING](room, data) {
		room.drawer = data?.id;
		room.choices = list(data?.words);      // only sent to whoever is picking
		room.word = "";
	},
	[STATE.DRAWING]: begin,
	[STATE.TURN_OVER](room, data) {
		room.word = String(data?.word ?? "");
		for(const p of room.players.values()) p.guessed = false;
		// A flat list of player id, new score, points won this turn.
		const scores = list(data?.scores), won = [];
		for(let i = 0; i + 2 < scores.length; i += 3) {
			const p = room.players.get(scores[i]);
			if(!p) continue;
			p.score = scores[i + 1];
			if(scores[i + 2] > 0) won.push({ player: p, points: scores[i + 2] });
		}
		room.emit("turnOver", won.sort((a, b) => b.points - a.points));
	},
	[STATE.GAME_OVER](room) {
		room.drawer = null;
		room.word = "";
	},
	[STATE.LOBBY](room) {
		room.round = 0;
		room.drawer = null;
		room.strokes = [];
		resetScores(room);
	}
};

const RECEIVE = {
	1(room, data) {
		const p = player(data);
		room.players.set(p.id, p);
		room.emit("playerJoined", p);
	},
	2(room, { id, reason }) {
		const p = room.players.get(id);
		if(room.players.delete(id)) room.emit("playerLeft", p, reason);
	},
	5(room, [from, to, votes, needed]) {
		const voter = room.players.get(from), target = room.players.get(to);
		if(voter && target) room.emit("voteKick", voter, target, votes, needed);
	},
	8(room, { id, vote }) {
		const p = room.players.get(id);
		if(p) room.emit("rated", p, Boolean(vote));
	},
	10(room, data) {                           // everything about the room, sent once when you join
		const { id, time, data: turn } = data.state ?? {};
		room.id = String(data.id ?? "");
		room.me = data.me;
		room.owner = data.owner;
		room.round = data.round + 1;
		room.settings = Object.fromEntries(SETTINGS.map((name, i) => [name, Number(data.settings?.[i])]));
		room.players = new Map(list(data.users).map((p) => [p.id, player(p)]));
		room.state = id;
		room.time = time;
		if(id === STATE.DRAWING) begin(room, turn);
		else room.drawer = turn?.id ?? null;
		room.emit("joined");
	},
	11(room, { id, time, data }) {
		room.state = id;
		room.time = time;
		ENTER[id]?.(room, data);
		room.emit("state", id);
	},
	12(room, { id, val }) {
		const name = SETTINGS[id];
		if(!name) return;
		room.settings[name] = Number(val);
		room.emit("setting", name, Number(val));
	},
	13: reveal,
	14(room, seconds) { room.time = seconds; },
	15(room, { id, word }) {
		const p = room.players.get(id);
		if(!p) return;
		p.guessed = true;
		if(word) room.word = word;             // only sent if it was you
		room.emit("guessed", p);
	},
	16(room, word) { room.emit("close", word); },
	17(room, id) {
		room.owner = id;
		const p = room.players.get(id);
		if(p) room.emit("owner", p);
	},
	19(room, commands) {
		room.strokes.push(...list(commands));
		room.emit("draw", list(commands));
	},
	20(room) {
		room.strokes = [];
		room.emit("redraw");
	},
	21(room, length) {
		room.strokes.length = Math.min(length, room.strokes.length);
		room.emit("redraw");
	},
	30(room, { id, msg }) {
		const p = room.players.get(id);
		if(p) room.emit("chat", p, String(msg));
	},
	31(room, { id }) { room.emit("startError", id); },
	32(room) { room.emit("spam"); },
	90(room, { id, name }) {
		const p = room.players.get(id);
		if(p) p.name = String(name);
	}
};
