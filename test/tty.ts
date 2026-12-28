// Loaded before the client in tests, so it takes plain pipes for a terminal.
Object.assign(process.stdin, { isTTY: true, setRawMode: () => process.stdin });
const [columns, rows] = (process.env.SIZE ?? "100x40").split("x").map(Number);
Object.assign(process.stdout, { isTTY: true, columns, rows });
