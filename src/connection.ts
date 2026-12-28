// Talks to a skribbl.io room: joins it, keeps track of what's going on, and sends what you do.
// The packet numbers were worked out with help from https://github.com/Skribblers/skribbler
import { EventEmitter } from "node:events";
import { io, type Socket } from "socket.io-client";

const AGENT = "isthatcat/0.1 (unofficial terminal client, played by hand)";

export const STATE = { WAITING: 0, STARTING: 1, ROUND: 2, PICKING: 3, DRAWING: 4, TURN_OVER: 5, GAME_OVER: 6, LOBBY: 7 } as const;

// Both lists are in skribbl's own order, so the position is the id.
export const SETTINGS = ["language", "players", "time", "rounds", "choices", "hints", "mode", "custom"] as const;
export const LANGUAGES = ["english", "german", "bulgarian", "czech", "danish", "dutch", "finnish", "french",
	"estonian", "greek", "hebrew", "hungarian", "italian", "japanese", "korean", "latvian", "macedonian",
	"norwegian", "portuguese", "polish", "romanian", "russian", "serbian", "slovakian", "spanish", "swedish",
	"tagalog", "turkish"];

export const MODE = { NORMAL: 0, HIDDEN: 1, COMBINATION: 2 } as const;
export const MAX_DRAW = 8;                 // the server ignores more draw commands than this in one message

export type State = typeof STATE[keyof typeof STATE];
export type Setting = typeof SETTINGS[number];
/** [0, colour, size, x0, y0, x1, y1] draws a line, [1, colour, x, y] fills. */
export type DrawCommand = number[];
export interface Player { id: number; name: string; score: number; guessed: boolean }
export interface Win { player: Player; points: number }
export interface OpenOptions {
	name: string;
	avatar: number[];
	language?: number;
	code?: string;
	create?: boolean;
	server?: string;           // a fake server, for local tests
}

interface Events {
	joined: [];
	playerJoined: [player: Player];
	playerLeft: [player: Player, reason: number];
	chat: [player: Player, text: string];
	guessed: [player: Player];
	close: [word: string];
	rated: [player: Player, like: boolean];
	owner: [player: Player];
	voteKick: [from: Player, to: Player, votes: number, needed: number];
	setting: [name: Setting, value: number];
	state: [state: State];
	draw: [commands: DrawCommand[]];
	redraw: [];
	turnOver: [won: Win[]];
	startError: [id: number];
	spam: [];
	closed: [why: string];
	change: [];                // after anything at all
}
export type RoomEvent = keyof Events;
export type RoomListener<E extends RoomEvent> = (...args: Events[E]) => void;

// What the server sends. Nothing checks these at runtime, so treat every field as a claim.
type Hint = [position: number, letter: string];
interface UserData { id: number; name?: string; score?: number; guessed?: boolean }
interface TurnData { id?: number; word?: string | number[]; hints?: Hint[]; drawCommands?: DrawCommand[] }
interface StateData { id: State; time: number; data?: unknown }
interface RoomData { id?: string; me: number; owner: number; round: number; settings?: number[]; users?: UserData[]; state?: StateData }

/** The code in a room link, or a bare code. */
export const roomCode = (text: string): string | undefined =>
	/^(?:(?:https?:\/\/)?(?:www\.)?skribbl\.io\/\?)?([A-Za-z0-9_-]{4,16})$/.exec(text)?.[1];

// Packets we send, and packets we get.
const SEND = { KICK: 3, BAN: 4, VOTE_KICK: 5, RATE: 8, SETTING: 12, PICK: 18, DRAW: 19, CLEAR: 20, UNDO: 21,
	START: 22, END: 23, CHAT: 30 } as const;
const GET = { JOINED: 1, LEFT: 2, VOTE_KICK: 5, RATED: 8, ROOM: 10, STATE: 11, SETTING: 12, HINTS: 13, TIME: 14,
	GUESSED: 15, CLOSE: 16, OWNER: 17, DRAW: 19, CLEAR: 20, UNDO: 21, CHAT: 30, START_ERROR: 31, SPAM: 32, RENAMED: 90 } as const;

const JOIN_ERRORS: Record<number, string> = { 1: "room not found", 2: "room is full", 3: "you were kicked recently, wait a bit",
	4: "you're banned from that room", 5: "joining rooms too quickly, wait a bit",
	100: "you're already in that room", 200: "too many connections from your network",
	300: "kicked too many times" };
const KICKED: Record<number, string> = { 1: "you were kicked", 2: "you were banned from that room" };

const list = <T>(value: T[] | undefined): T[] => Array.isArray(value) ? value : [];

export class Room extends EventEmitter<Events> {
	id = "";
	me: number | null = null;    // ids of you, the owner and whoever is drawing
	owner: number | null = null;
	drawer: number | null = null;
	players = new Map<number, Player>();
	settings: Partial<Record<Setting, number>> = {};
	state: State | null = null;
	round = 0;
	word = "";                   // letters you don't know yet are underscores
	choices: string[] = [];      // the words you can pick from
	strokes: DrawCommand[] = []; // every draw command in the current drawing
	#ends = 0;
	#socket: Socket | null = null;
	#stop = new AbortController();

	get connected() { return this.#socket?.connected ?? false; }
	get isOwner() { return this.me !== null && this.me === this.owner; }
	get isDrawer() { return this.me !== null && this.me === this.drawer; }
	get time() { return Math.max(0, Math.ceil((this.#ends - performance.now()) / 1000)); }
	set time(seconds: number) { this.#ends = performance.now() + (Number(seconds) || 0) * 1000; }

	/** Joins the room with that code, a new private room, or any public room. */
	async open({ name, avatar, language = 0, code, create = false, server }: OpenOptions): Promise<void> {
		const options: NonNullable<Parameters<typeof io>[1]> = { transports: ["websocket"], reconnection: false, extraHeaders: { "User-Agent": AGENT } };
		if(!server) {
			const reply = await fetch("https://skribbl.io/api/play", {
				method: "POST",
				headers: { "User-Agent": AGENT },
				body: new URLSearchParams(code ? { id: code } : { lang: String(language) }),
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
		let error: number | undefined, reason: number | undefined;
		const closed = (why?: string) => this.emit("closed",
			why ?? (this.me === null ? "couldn't connect to the room" : "the connection closed"));
		socket.on("connect", () => socket.emit("login",
			{ join: code ?? (create ? 0 : ""), create: create ? 1 : 0, name, lang: String(language), avatar }));
		socket.on("joinerr", (id: number) => { error = id; });
		socket.on("reason", (id: number) => { reason = id; });
		socket.on("disconnect", () => closed(JOIN_ERRORS[error ?? 0] ?? KICKED[reason ?? 0]));
		socket.on("connect_error", () => closed());
		socket.on("data", (packet?: { id: number; data?: unknown }) => {
			if(packet?.data === null) return;
			if(packet) RECEIVE[packet.id]?.(this, packet.data ?? {});
			this.emit("change");
		});
	}

	/** Leaves, even when it is still connecting. */
	close() {
		this.#stop.abort();
		this.#socket?.disconnect();
	}

	#send(id: number, data?: unknown) { if(this.connected) this.#socket?.emit("data", { id, data }); }

	chat(text: string) { this.#send(SEND.CHAT, text); }
	rate(like: boolean) { this.#send(SEND.RATE, like ? 1 : 0); }
	/** One position in choices, or a pair of them in combination mode. */
	pick(choice: number | [number, number]) { this.#send(SEND.PICK, choice); }
	/** The owner kicks, everyone else votes to. */
	kick(player: Player) { this.#send(this.isOwner ? SEND.KICK : SEND.VOTE_KICK, player.id); }
	ban(player: Player) { this.#send(SEND.BAN, player.id); }
	set(name: Setting, value: number) { this.#send(SEND.SETTING, { id: String(SETTINGS.indexOf(name)), val: String(value) }); }
	start(words: string[] = []) { this.#send(SEND.START, words.join(", ")); }
	end() { this.#send(SEND.END); }

	/** At most MAX_DRAW commands at once. */
	draw(commands: DrawCommand[]) {
		this.strokes.push(...commands);
		this.#send(SEND.DRAW, commands);
	}

	/** Goes back to the first `length` commands. */
	undo(length: number) {
		this.strokes.length = Math.min(length, this.strokes.length);
		if(length) this.#send(SEND.UNDO, length);
		else this.#send(SEND.CLEAR);
	}
}

const player = ({ id, name, score, guessed }: UserData): Player => ({ id, name: String(name ?? ""), score: score || 0, guessed: Boolean(guessed) });

/** Fills in letters, given as [position, letter]. */
function reveal(room: Room, hints?: Hint[]) {
	const letters = [...room.word];
	for(const [at, letter] of list(hints)) if(at < letters.length) letters[at] = letter;
	room.word = letters.join("");
}

/** A turn began: the drawer gets the word, everyone else gets how long each part of it is. */
function begin(room: Room, { id, word, hints, drawCommands }: TurnData = {}) {
	room.drawer = id ?? null;
	room.choices = [];
	room.strokes = list(drawCommands);
	if(typeof word === "string") { room.word = word; return; }
	room.word = list(word).map((length) => "_".repeat(Math.max(0, Math.min(100, length)))).join(" ") || "???";     // ??? in hidden mode
	reveal(room, hints);
}

const resetScores = (room: Room) => { for(const p of room.players.values()) p.score = 0; };

// Each handler names the data it expects. `any` is where the server's word is taken for it.
type Handler = (room: Room, data: any) => void;

const ENTER: Partial<Record<State, Handler>> = {
	[STATE.ROUND](room, round: number) {
		room.round = round + 1;
		room.drawer = null;
		if(room.round === 1) resetScores(room);
	},
	[STATE.PICKING](room, data?: { id?: number; words?: string[] }) {
		room.drawer = data?.id ?? null;
		room.choices = list(data?.words);      // only sent to whoever is picking
		room.word = "";
	},
	[STATE.DRAWING]: begin,
	[STATE.TURN_OVER](room, data?: { word?: string; scores?: number[] }) {
		room.word = String(data?.word ?? "");
		for(const p of room.players.values()) p.guessed = false;
		// A flat list of player id, new score, points won this turn.
		const scores = list(data?.scores), won: Win[] = [];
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

const RECEIVE: Record<number, Handler> = {
	[GET.JOINED](room, data: UserData) {
		const p = player(data);
		room.players.set(p.id, p);
		room.emit("playerJoined", p);
	},
	[GET.LEFT](room, { id, reason }: { id: number; reason: number }) {
		const p = room.players.get(id);
		if(p && room.players.delete(id)) room.emit("playerLeft", p, reason);
	},
	[GET.VOTE_KICK](room, data: number[]) {
		const [from, to, votes, needed] = list(data);
		const voter = room.players.get(from), target = room.players.get(to);
		if(voter && target) room.emit("voteKick", voter, target, votes, needed);
	},
	[GET.RATED](room, { id, vote }: { id: number; vote: number }) {
		const p = room.players.get(id);
		if(p) room.emit("rated", p, Boolean(vote));
	},
	[GET.ROOM](room, data: RoomData) {                 // everything about the room, sent once when you join
		const { id = null, time = 0, data: turn } = (data.state ?? {}) as { id?: State; time?: number; data?: TurnData };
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
	[GET.STATE](room, { id, time, data }: StateData) {
		room.state = id;
		room.time = time;
		ENTER[id]?.(room, data);
		room.emit("state", id);
	},
	[GET.SETTING](room, { id, val }: { id: number; val: number | string }) {
		const name = SETTINGS[id];
		if(!name) return;
		room.settings[name] = Number(val);
		room.emit("setting", name, Number(val));
	},
	[GET.HINTS]: reveal,
	[GET.TIME](room, seconds: number) { room.time = seconds; },
	[GET.GUESSED](room, { id, word }: { id: number; word?: string }) {
		const p = room.players.get(id);
		if(!p) return;
		p.guessed = true;
		if(word) room.word = word;             // only sent if it was you
		room.emit("guessed", p);
	},
	[GET.CLOSE](room, word: string) { room.emit("close", word); },
	[GET.OWNER](room, id: number) {
		room.owner = id;
		const p = room.players.get(id);
		if(p) room.emit("owner", p);
	},
	[GET.DRAW](room, commands: DrawCommand[]) {
		room.strokes.push(...list(commands));
		room.emit("draw", list(commands));
	},
	[GET.CLEAR](room) {
		room.strokes = [];
		room.emit("redraw");
	},
	[GET.UNDO](room, length: number) {
		room.strokes = room.strokes.slice(0, length);
		room.emit("redraw");
	},
	[GET.CHAT](room, { id, msg }: { id: number; msg: string }) {
		const p = room.players.get(id);
		if(p) room.emit("chat", p, String(msg));
	},
	[GET.START_ERROR](room, { id }: { id: number }) { room.emit("startError", id); },
	[GET.SPAM](room) { room.emit("spam"); },
	[GET.RENAMED](room, { id, name }: { id: number; name: string }) {
		const p = room.players.get(id);
		if(p) p.name = String(name);
	}
};
