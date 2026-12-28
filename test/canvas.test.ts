import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { inflateSync } from "node:zlib";
import { apply, H, kittyImage, pixels, png, replay, shrink, W } from "../src/canvas.ts";

const at = (x: number, y: number) => pixels[y * W + x];
const count = (color: number) => pixels.reduce((n, p) => n + Number(p === color), 0);
const box = [[0, 1, 4, 100, 100, 200, 100], [0, 1, 4, 200, 100, 200, 200], [0, 1, 4, 200, 200, 100, 200], [0, 1, 4, 100, 200, 100, 100]];

beforeEach(() => replay([]));

test("a line reaches both ends and is as thick as its size", () => {
	apply([0, 1, 10, 100, 300, 500, 300]);
	assert.deepEqual([at(100, 300), at(300, 300), at(500, 300)], [1, 1, 1]);
	assert.deepEqual([at(300, 295), at(300, 305)], [1, 1]);
	assert.deepEqual([at(300, 294), at(300, 306), at(94, 300), at(506, 300)], [0, 0, 0, 0]);
});

test("a line off the edge doesn't come back on the other side", () => {
	apply([0, 1, 10, 790, 300, 900, 300]);
	assert.equal(at(W - 1, 300), 1);
	assert.equal(at(0, 300), 0);
	assert.equal(at(0, 301), 0);
});

test("fill stays inside a closed shape", () => {
	box.forEach(apply);
	apply([1, 6, 150, 150]);
	assert.equal(at(150, 150), 6);
	assert.equal(at(50, 50), 0);
	assert.ok(count(6) > 9000 && count(6) < 10000, `filled ${count(6)} pixels`);
});

test("fill gets out through a gap and covers every corner", () => {
	box.slice(1).forEach(apply);
	apply([1, 6, 150, 150]);
	assert.deepEqual([at(0, 0), at(W - 1, 0), at(0, H - 1), at(W - 1, H - 1)], [6, 6, 6, 6]);
	assert.equal(count(0), 0);
});

test("broken commands from other players do nothing", () => {
	const bad: any[] = [null, "x", [], [0], [0, 1, 4, 1, 1], [0, 99, 4, 1, 1, 9, 9], [0, -1, 4, 1, 1, 9, 9],
		[0, 1, 4, NaN, 1, 9, 9], [0, 1, 4, 1, 1, Infinity, 9], [0, 1, "4", 1, 1, 9, 9], [7, 1, 4, 1, 1, 9, 9],
		[1, 6, -1, 5], [1, 6, W, 5], [1, 6, 5, H]];
	for(const cmd of bad) apply(cmd);
	assert.equal(count(0), W * H);
});

test("replay starts from an empty canvas", () => {
	apply([1, 4, 5, 5]);
	replay([[0, 1, 4, 10, 10, 20, 10]]);
	assert.equal(count(4), 0);
	assert.equal(at(15, 10), 1);
});

test("the png holds the drawing", () => {
	apply([0, 1, 10, 100, 300, 500, 300]);
	const file = png();
	assert.equal(file.subarray(1, 4).toString(), "PNG");
	assert.deepEqual([file.readUInt32BE(16), file.readUInt32BE(20)], [W, H]);
	const start = file.indexOf("IDAT"), raw = inflateSync(file.subarray(start + 4, start + 4 + file.readUInt32BE(start - 4)));
	for(let y = 0; y < H; y++) assert.ok(raw.subarray(y * (W + 1) + 1, (y + 1) * (W + 1)).equals(pixels.subarray(y * W, (y + 1) * W)), `row ${y}`);
});

test("the kitty image is the whole canvas, in pieces kitty accepts", () => {
	apply([1, 4, 5, 5]);
	const pieces = [...kittyImage(60, 22).matchAll(/\x1b_G([^;]*);([^\x1b]*)\x1b\\/g)];
	assert.ok(pieces.every((p) => p[2].length <= 4096));
	assert.match(pieces[0][1], /s=800,v=600,.*c=60,r=22/);
	assert.deepEqual(pieces.map((p) => p[1].slice(-1)), pieces.map((_, i) => i < pieces.length - 1 ? "1" : "0"));
	const rgb = inflateSync(Buffer.from(pieces.map((p) => p[2]).join(""), "base64"));
	assert.equal(rgb.length, W * H * 3);
	assert.deepEqual([...rgb.subarray(0, 3)], [0xef, 0x13, 0x0b]);
});

test("in blocks, a thin line fades instead of vanishing", () => {
	apply([0, 1, 4, 0, 300, W, 300]);
	const small = shrink(80, 30);
	assert.equal(small.length, 80 * 30 * 2);
	assert.equal(small[0], "255;255;255");
	assert.ok(small.some((c) => c !== "255;255;255"));
});

test("blocks work in a terminal bigger than the drawing", () => {
	assert.ok(shrink(W + 100, H).every((c) => c === "255;255;255"));
});
