// A pretend skribbl server, and a way to run the whole client against it. Nothing here goes online.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server, type Socket } from "socket.io";
import { STATE } from "../src/connection.ts";

export const ME = 1, ALICE = 2;
export const settings = [0, 8, 80, 3, 3, 2, 0, 0];     // in the order of SETTINGS

/** Waits for something to become true. */
export async function until(ok: () => unknown, what: string) {
	for(const end = Date.now() + 5000; !ok();) {
		if(Date.now() > end) throw Error(`never happened: ${what}`);
		await new Promise((r) => setTimeout(r, 10));
	}
}

/** Lets you in, then only says what a test tells it to, and remembers what it was sent. */
export async function fakeServer(room: object = {}, refuse?: number) {
	const http = createServer(), io = new Server(http);
	const got: { id: number; data?: any }[] = [];
	const server = {
		url: "", got, login: null as any, socket: null as Socket | null,
		send(id: number, data?: unknown) { server.socket!.emit("data", { id, data }); },
		state(id: number, data?: unknown, time = 80) { server.send(11, { id, time, data }); },
		/** The data of every packet with this id. */
		sent: (id: number) => got.filter((p) => p.id === id).map((p) => p.data),
		async close() { await io.close(); }
	};
	io.on("connection", (socket) => {
		server.socket = socket;
		socket.on("data", (packet) => got.push(packet));
		socket.on("login", (login) => {
			server.login = login;
			if(refuse) { socket.emit("joinerr", refuse); socket.disconnect(); return; }
			server.send(10, { id: "AbCd1234", me: ME, owner: ALICE, round: 0, settings,
				users: [{ id: ME, name: login.name, score: 0 }, { id: ALICE, name: "alice", score: 0 }],
				state: { id: STATE.LOBBY, time: 0, data: null }, ...room });
		});
	});
	http.listen(0, "127.0.0.1");
	await once(http, "listening");
	server.url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
	return server;
}

/** Runs the client itself, with pipes dressed up as a terminal, 100x40 unless SIZE says otherwise. */
export function runClient(args: string[], env: Record<string, string> = {}) {
	const home = mkdtempSync(join(tmpdir(), "isthatcat-test-"));
	const child: ChildProcess = spawn(process.execPath,
		["--import", new URL("tty.ts", import.meta.url).href, "src/isthatcat.ts", ...args],
		{ cwd: join(import.meta.dirname, ".."), env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, TERM: "xterm", ...env } });
	const client = {
		out: "", err: "", code: null as number | null,
		/** The last whole frame, without the colours. */
		get screen() {
			const frame = client.out.slice(0, client.out.lastIndexOf("\x1b[?2026l")).split("\x1b[?2026h").at(-1)!;
			return frame.replace(/\x1b_G.*?\x1b\\/gs, "").replace(/\x1b\[[\d;?]*[A-Za-z]/g, "");
		},
		type(keys: string) { child.stdin!.write(keys); },
		kill(signal: NodeJS.Signals) { child.kill(signal); },
		shows: (text: string) => until(() => client.screen.includes(text), `"${text}" on screen, which has:\n${client.screen}`),
		async close() {
			if(client.code === null) { child.kill("SIGKILL"); await until(() => client.code !== null, "client stopped"); }
			rmSync(home, { recursive: true, force: true });
		}
	};
	child.stdout!.setEncoding("utf8").on("data", (d) => { client.out += d; });
	child.stderr!.setEncoding("utf8").on("data", (d) => { client.err += d; });
	child.on("close", (code) => { client.code = code ?? -1; });
	return client;
}
