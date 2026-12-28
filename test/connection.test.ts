import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { type OpenOptions, Room, roomCode, STATE } from "../src/connection.ts";
import { clean } from "../src/state.ts";
import { ALICE, fakeServer, ME, until } from "./fake.ts";

let server: Awaited<ReturnType<typeof fakeServer>>, room: Room;
afterEach(async () => { room?.close(); await server?.close(); });

async function join(data?: object, options: Partial<OpenOptions> = {}) {
	server = await fakeServer(data);
	room = new Room();
	await room.open({ name: "bob", avatar: [1, 2, 3, -1], server: server.url, ...options });
	await until(() => room.me !== null, "joined");
}
/** Packets arrive in order, so once this one is in, so is everything before it. */
async function settle() {
	room.time = 0;
	server.send(14, 33);
	await until(() => room.time > 0, "server caught up");
}

test("room links and bare codes both work", () => {
	for(const text of ["https://skribbl.io/?AbC12345", "http://www.skribbl.io/?AbC12345", "skribbl.io/?AbC12345", "AbC12345"])
		assert.equal(roomCode(text), "AbC12345", text);
	for(const text of ["", "abc", "https://example.com/?AbC12345", "https://skribbl.io/", "AbC12345 x", "a".repeat(17)])
		assert.equal(roomCode(text), undefined, text);
});

test("text from other players can't drive the terminal", () => {
	assert.equal(clean("\x1b[2Jhi\r\n\x07"), "[2Jhi");
	assert.equal(clean("a\u202eb\u2028c\u200bd"), "abcd");
	assert.equal(clean("héllo 猫 🐱"), "héllo 猫 🐱");
	assert.equal(clean("x".repeat(500)).length, 120);
	assert.equal(clean(undefined), "");
});

test("joining sends who you are and learns who's there", async () => {
	await join({}, { code: "AbCd1234", language: 7 });
	assert.deepEqual(server.login, { join: "AbCd1234", create: 0, name: "bob", lang: "7", avatar: [1, 2, 3, -1] });
	assert.equal(room.id, "AbCd1234");
	assert.deepEqual([...room.players.values()].map((p) => p.name), ["bob", "alice"]);
	assert.equal(room.settings.time, 80);
	assert.equal(room.isOwner, false);
});

test("joining halfway through a turn gets the drawing so far", async () => {
	await join({ state: { id: STATE.DRAWING, time: 40, data: { id: ALICE, word: [3, 4], hints: [[4, "l"]], drawCommands: [[1, 4, 5, 5]] } } });
	assert.equal(room.word, "___ l___");
	assert.equal(room.drawer, ALICE);
	assert.deepEqual(room.strokes, [[1, 4, 5, 5]]);
	assert.ok(room.time > 35 && room.time <= 40);
});

test("a turn where someone else draws", async () => {
	await join();
	const line = [0, 1, 10, 1, 1, 2, 2], heard: string[] = [];
	room.on("chat", (p, text) => heard.push(`${p.name}: ${text}`));
	room.on("turnOver", (won) => heard.push(won.map((w) => `${w.player.name} +${w.points}`).join()));
	server.state(STATE.ROUND, 0);
	server.state(STATE.PICKING, { id: ALICE });
	server.state(STATE.DRAWING, { id: ALICE, word: [3] });
	server.send(13, [[1, "a"]]);
	server.send(19, [line, line, line]);
	server.send(21, 1);
	server.send(30, { id: ALICE, msg: "no hints" });
	server.send(15, { id: ME, word: "cat" });
	await settle();
	assert.equal(room.round, 1);
	assert.equal(room.word, "cat");
	assert.equal(room.strokes.length, 1);
	assert.equal(room.players.get(ME)!.guessed, true);
	server.state(STATE.TURN_OVER, { word: "cat", scores: [ALICE, 60, 60, ME, 230, 230] });
	await settle();
	assert.deepEqual(heard, ["alice: no hints", "bob +230,alice +60"]);
	assert.equal(room.players.get(ME)!.score, 230);
	assert.equal(room.players.get(ME)!.guessed, false);
});

test("a turn where you draw", async () => {
	await join();
	server.state(STATE.PICKING, { id: ME, words: ["cat", "dog", "egg"] });
	await settle();
	assert.deepEqual(room.choices, ["cat", "dog", "egg"]);
	room.pick(0);
	server.state(STATE.DRAWING, { id: ME, word: "cat" });
	await settle();
	assert.ok(room.isDrawer);
	const [a, b] = [[0, 1, 10, 1, 1, 2, 2], [1, 4, 5, 5]];
	room.draw([a, b]);
	room.undo(1);
	assert.deepEqual(room.strokes, [a]);
	room.undo(0);
	await until(() => server.got.length === 4, "4 packets");
	assert.deepEqual(server.got.map((p) => [p.id, p.data]), [[18, 0], [19, [a, b]], [21, 1], [20, undefined]]);
});

test("nonsense from the server doesn't crash it", async () => {
	await join();
	server.state(STATE.DRAWING, { id: ALICE, word: [3] });
	server.send(19, [[1, 4, 5, 5], [1, 6, 5, 5]]);
	for(const length of [-1, 1.5, "x", {}, 1e12]) server.send(21, length);
	server.send(19, "x");
	server.send(13, "x");
	server.send(5, {});
	server.send(5, "x");
	server.state(STATE.DRAWING, { id: ALICE, word: [-1, 1e12, "x", 2] });
	server.send(999, {});
	server.send(30, { id: 77, msg: "nobody" });
	server.send(2, { id: 77, reason: 0 });
	server.send(12, { id: 77, val: 1 });
	server.socket!.emit("data", null);
	server.socket!.emit("data");
	await settle();
	assert.ok(room.connected);
});

test("being turned away says why", async () => {
	server = await fakeServer({}, 2);
	room = new Room();
	const why: string[] = [];
	room.on("closed", (text) => why.push(text));
	await room.open({ name: "bob", avatar: [0, 0, 0, -1], server: server.url });
	await until(() => why.length, "closed");
	assert.deepEqual(why, ["room is full"]);
});
