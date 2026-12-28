// The whole client, run the way a person would, against the pretend server.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { STATE } from "../src/connection.ts";
import { ALICE, fakeServer, ME, runClient, settings, until } from "./fake.ts";

let server: Awaited<ReturnType<typeof fakeServer>> | undefined, client: ReturnType<typeof runClient>;
afterEach(async () => { await client.close(); await server?.close(); server = undefined; });

async function play(env?: Record<string, string>, room?: object) {
	server = await fakeServer(room);
	client = runClient(["bob", "AbCd1234"], { TEST_SERVER: server.url, ...env });
	await client.shows("you're in");
	return server;
}
// At 100x40 the canvas is 72x27 characters, from the second column and row.
const mouse = (x: number, y: number, button = 0, end = "M") => `\x1b[<${button};${x};${y}${end}`;
const click = (x: number, y: number) => mouse(x, y) + mouse(x, y, 0, "m");

test("chat goes both ways, and can't drive the terminal", async () => {
	const server = await play();
	server.send(30, { id: ALICE, msg: "hi\x1b[2J\x1b]0;owned\x07 bob" });
	await client.shows("alice: hi[2J]0;owned bob");
	assert.ok(!client.out.includes("\x1b[2J") && !client.out.includes("\x1b]0;"));
	client.type("is it a cat\r");
	await until(() => server.sent(30).length, "chat sent");
	assert.deepEqual(server.sent(30), ["is it a cat"]);
});

test("your turn: pick, draw, change colour, fill, undo", async () => {
	const server = await play();
	server.state(STATE.PICKING, { id: ME, words: ["cat", "dog", "egg"] });
	await client.shows("1 cat   2 dog   3 egg");
	client.type("9");                        // not a word
	client.type("2");
	await until(() => server.sent(18).length, "word picked");
	assert.deepEqual(server.sent(18), [1]);
	server.state(STATE.DRAWING, { id: ME, word: "dog" });
	await client.shows("DRAW: dog");

	client.type(click(38, 15));              // the middle of the canvas
	await until(() => server.sent(19).length === 1, "dot sent");
	assert.deepEqual(server.sent(19)[0], [[0, 1, 10, 406, 300, 406, 300]]);

	client.type(click(2 + 4 * 2, 30) + "f" + click(3, 3));     // red, then fill
	await until(() => server.sent(19).length === 2, "fill sent");
	assert.deepEqual(server.sent(19)[1], [[1, 4, 17, 33]]);

	client.type("u");
	await until(() => server.sent(21).length, "undo sent");
	assert.deepEqual(server.sent(21), [1]);
	client.type("u");
	await until(() => server.got.at(-1)!.id === 20, "clear sent");
});

test("a fast stroke arrives without gaps", async () => {
	const server = await play();
	server.state(STATE.DRAWING, { id: ME, word: "dog" });
	await client.shows("DRAW: dog");
	client.type(mouse(5, 5));
	for(let x = 6; x <= 45; x++) {
		client.type(mouse(x, 5, 32));
		await new Promise((r) => setTimeout(r, 2));
	}
	client.type(mouse(46, 5, 0, "m"));
	await until(() => server.sent(19).flat().at(-1)?.[5] === 494, "the end of the stroke");
	const line = server.sent(19).flat();
	for(let i = 1; i < line.length; i++) assert.deepEqual(line[i].slice(3, 5), line[i - 1].slice(5, 7));
});

test("a burst goes out in order, 8 commands at a time", async () => {
	const server = await play();
	server.state(STATE.DRAWING, { id: ME, word: "dog" });
	await client.shows("DRAW: dog");
	const columns = Array.from({ length: 20 }, (_, i) => i + 5);
	client.type(columns.map((x) => click(x, 5)).join(""));
	await until(() => server.sent(19).flat().length === 20, "20 dots");
	assert.deepEqual(server.sent(19).map((commands) => commands.length), [8, 8, 4]);
	const xs = server.sent(19).flat().map((c) => c[3]);
	assert.deepEqual(xs, xs.toSorted((a, b) => a - b));
});

test("combination mode picks one word, then the other", async () => {
	const server = await play({}, { settings: settings.with(6, 2) });
	server.state(STATE.PICKING, { id: ME, words: ["red", "blue", "cat", "dog"] });
	await client.shows("PICK FIRST WORD:  1 red   2 blue");
	client.type("2");
	await client.shows("PICK SECOND WORD:  1 cat   2 dog");
	client.type("1");
	await until(() => server.sent(18).length, "words picked");
	assert.deepEqual(server.sent(18), [[1, 0]]);
});

test("in kitty the canvas is an image and the mouse is exact", async () => {
	const server = await play({ TERM: "xterm-kitty" });
	assert.match(client.out, /\x1b_Ga=T,f=24/);
	client.type("\x1b[6;20;10t");            // a character is 10x20 pixels
	await until(() => client.out.includes("\x1b[?1016h"), "asked for pixels");
	server.state(STATE.DRAWING, { id: ME, word: "dog" });
	await client.shows("DRAW: dog");
	client.type(click(10 + 180, 20 + 135));  // a quarter of the way in, both ways
	await until(() => server.sent(19).length, "dot sent");
	assert.deepEqual(server.sent(19)[0], [[0, 1, 10, 200, 150, 200, 150]]);
});

test("an unknown room code gets a warning", async () => {
	await play({}, { id: "Other123" });
	await client.shows("that room doesn't exist, so skribbl put you in another one");
});

test("leaving takes two presses, and quitting gives the terminal back", async () => {
	await play();
	client.type("\x1b");
	await client.shows("press esc again to leave");
	client.type("\x1b");
	await client.shows("random public room");
	client.type("\x1b");
	await until(() => client.code !== null, "quit");
	assert.equal(client.code, 0);
	for(const off of ["?1002l", "?1006l", "?2004l", "?25h", "?1049l"]) assert.ok(client.out.includes(`\x1b[${off}`), off);
});

test("bad arguments print the usage", async () => {
	client = runClient(["bob", "https://example.com"]);
	await until(() => client.code !== null, "stopped");
	assert.equal(client.code, 2);
	assert.match(client.err, /^usage: isthatcat/);
});

for(const SIZE of ["35x40", "20x30", "18x10", "5x3", "1x1"]) test(`a ${SIZE} terminal neither hangs nor crashes`, async () => {
	const own = server = await fakeServer();
	client = runClient(["bob", "AbCd1234"], { TEST_SERVER: own.url, SIZE });
	await until(() => own.login, "joined");
	own.send(30, { id: ALICE, msg: "a few words and averyveryveryverylongone" });
	own.state(STATE.DRAWING, { id: ME, word: "dog" });
	await new Promise((r) => setTimeout(r, 200));
	client.type("\x03");
	await until(() => client.code !== null, "quit");
	assert.equal(client.err, "");
	assert.equal(client.code, 0);
});

test("an arrow key that arrives in two pieces isn't esc", async () => {
	const server = await play();
	client.type("first\r");
	await until(() => server.sent(30).length, "chat sent");
	client.type("\x1b");
	await new Promise((r) => setTimeout(r, 10));
	client.type("[A");
	await client.shows("guess: first_");
	assert.ok(!client.screen.includes("press esc again"));
});

test("undo drops what wasn't sent yet instead of rushing it out", async () => {
	const server = await play();
	server.state(STATE.DRAWING, { id: ME, word: "dog" });
	await client.shows("DRAW: dog");
	client.type(Array.from({ length: 20 }, (_, i) => click(i + 5, 5)).join("") + "uuu");
	await new Promise((r) => setTimeout(r, 400));
	assert.deepEqual(server.got.map((p) => [p.id, p.data.length]), [[19, 8], [19, 8], [19, 1]]);
});

test("undo takes back a stroke that is only half sent", async () => {
	const server = await play();
	server.state(STATE.DRAWING, { id: ME, word: "dog" });
	await client.shows("DRAW: dog");
	client.type(click(5, 5) + mouse(5, 9));
	for(let x = 6; x <= 45; x++) {
		client.type(mouse(x, 9, 32));
		await new Promise((r) => setTimeout(r, 2));
	}
	client.type("u" + click(5, 15));
	await until(() => server.got.at(-1)!.id === 19 && server.sent(21).length, "undo, then the next dot");
	// What everyone else sees now: the first dot, then the new one.
	let seen: number[][] = [];
	for(const { id, data } of server.got) seen = id === 21 ? seen.slice(0, data) : [...seen, ...data];
	assert.deepEqual(seen.map((c) => c[4]), [78, 300]);
});

test("wide letters wrap instead of running off the edge", async () => {
	const server = await play(), text = "これは猫ですか".repeat(8);
	server.send(30, { id: ALICE, msg: text });
	await client.shows("alice:");
	const lines = client.screen.split("\n").map((l) => l.match(/[ぁ-ん猫]+/)?.[0] ?? "");
	assert.equal(lines.join(""), text);
	assert.ok(lines.every((l) => l.length * 2 <= 65), "too wide");
});

test("being interrupted gives the terminal back too", async () => {
	await play();
	client.kill("SIGINT");
	await until(() => client.code !== null, "quit");
	assert.equal(client.code, 0);
	assert.ok(client.out.includes("\x1b[?1049l"));
});
