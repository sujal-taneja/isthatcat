// The drawing itself: 800x600 pixels, the two tools skribbl has, and the image formats we turn them into.
// Knows nothing about rooms or the screen.
import { crc32, deflateSync } from "node:zlib";
import type { DrawCommand } from "./connection.ts";

export const W = 800, H = 600;             // skribbl's own canvas size
export const COLORS = ["ffffff", "000000", "c1c1c1", "505050", "ef130b", "740b07", "ff7100", "c23800",
	"ffe400", "e8a200", "00cc00", "004619", "00ff91", "00785d", "00b2ff", "00569e", "231fd3",
	"0e0865", "a300ba", "550069", "df69a7", "873554", "ffac8e", "cc774d", "a0522d", "63300d"]
	.map((h) => [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)));

export const pixels = new Uint8Array(W * H);      // colour index per pixel
export const canvas = { stale: true };            // changed since it was last put on screen

function pencil(color: number, size: number, x0: number, y0: number, x1: number, y1: number) {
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

function fill(color: number, x: number, y: number) {
	if(!(x >= 0 && x < W && y >= 0 && y < H)) return;
	const start = Math.floor(y) * W + Math.floor(x), from = pixels[start];
	if(from === color) return;
	const stack = [start];
	while(stack.length) {
		const p = stack.pop()!;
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

/** Runs one draw command. Anything malformed is ignored, since it may come from another player. */
export function apply(cmd: DrawCommand) {
	if(!Array.isArray(cmd) || !cmd.every(Number.isFinite) || !COLORS[cmd[1]]) return;
	if(cmd[0] === 0 && cmd.length >= 7) pencil(cmd[1], Math.min(40, cmd[2]), cmd[3], cmd[4], cmd[5], cmd[6]);
	else if(cmd[0] === 1 && cmd.length >= 4) fill(cmd[1], cmd[2], cmd[3]);
	canvas.stale = true;
}

/** Clears the canvas and draws these commands on it. */
export function replay(strokes: DrawCommand[]) {
	pixels.fill(0);
	canvas.stale = true;
	strokes.forEach(apply);
}

/** Average the 800x600 canvas down to the terminal, so thin lines fade instead of vanishing. */
export function shrink(cw: number, ch: number): string[] {
	const small: string[] = new Array(cw * ch * 2);
	for(let y = 0; y < ch * 2; y++) {
		const y0 = Math.floor(y * H / (ch * 2)), y1 = Math.max(y0 + 1, Math.floor((y + 1) * H / (ch * 2)));
		for(let x = 0; x < cw; x++) {
			const x0 = Math.floor(x * W / cw), x1 = Math.max(x0 + 1, Math.floor((x + 1) * W / cw));
			let r = 0, g = 0, b = 0;
			for(let py = y0; py < y1; py++) for(let px = x0; px < x1; px++) {
				const c = COLORS[pixels[py * W + px]];
				r += c[0]; g += c[1]; b += c[2];
			}
			const n = (y1 - y0) * (x1 - x0);
			small[y * cw + x] = `${Math.round(r / n)};${Math.round(g / n)};${Math.round(b / n)}`;
		}
	}
	return small;
}

/** The whole canvas as a kitty graphics image, scaled by the terminal to cw x ch cells. */
export function kittyImage(cw: number, ch: number): string {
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
	return out;
}

/** The canvas as a palette PNG. */
export function png(): Buffer {
	const chunk = (type: string, data: Buffer) => {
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
	return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", head),
		chunk("PLTE", Buffer.from(COLORS.flat())), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
