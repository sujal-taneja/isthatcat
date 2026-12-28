// Loaded before the client in tests, so it takes plain pipes for a terminal.
Object.assign(process.stdin, { isTTY: true, setRawMode: () => process.stdin });
Object.assign(process.stdout, { isTTY: true, columns: 100, rows: 40 });
